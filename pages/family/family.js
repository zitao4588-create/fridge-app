const familyService = require('../../services/familyService')
const itemService = require('../../services/itemService')
const {
  FAMILY_FAILURE_OUTCOME_KEYS,
  FAMILY_OUTCOME_KEYS,
  buildFamilyOutcome,
  resolveFamilyRecoveryOutcome,
} = require('../../utils/familyOutcome')

const SHARE_IMAGE = '/images/mascot/fridge-happy.png'
const PREPARED_INVITE_STORAGE_PREFIX = 'fridge_family_invite_v1:'
const MAX_INVITE_TTL_MS = 48 * 60 * 60 * 1000
const DEFINITE_INVALID_INVITE_CODES = ['INVITE_EXPIRED', 'INVITE_USED', 'INVALID_INVITE', 'NOT_IN_FAMILY', 'FAMILY_UNAVAILABLE']
const EMPTY_INVITE_PATCH = { inviteVerifying: false, inviteVerifyError: '', inviteCode: '', inviteExpiresText: '', inviteNotice: '' }
const pad = (v) => String(v).padStart(2, '0')

function formatTimestamp(ts, withTime) {
  if (!ts) return ''
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return ''
  return withTime
    ? `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
    : `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} 加入`
}

const decorateFamilyState = (state) => state && ({
  ...state,
  members: Array.isArray(state.members) ? state.members.map((m) => ({ ...m, joinedAtText: formatTimestamp(m.joinedAt, false) })) : [],
})

function isValidInviteCode(raw) {
  if (typeof raw !== 'string') return false
  const code = raw.trim()
  if (!code || code.length > 128) return false
  try { encodeURIComponent(code); return true } catch (_) { return false }
}

const getInviteStorageKey = (id) => `${PREPARED_INVITE_STORAGE_PREFIX}${id}`
const isActiveExpiresAt = (ts, now = Date.now()) => Number.isSafeInteger(ts) && ts > now && ts - now <= MAX_INVITE_TTL_MS

function readCachedInvite(id) {
  if (!id || typeof wx === 'undefined' || typeof wx.getStorageSync !== 'function') return null
  try {
    const cached = wx.getStorageSync(getInviteStorageKey(id))
    const expiresAt = Number(cached?.expiresAt)
    if (cached && isValidInviteCode(cached.inviteCode) && isActiveExpiresAt(expiresAt)) {
      return { inviteCode: cached.inviteCode.trim(), expiresAt, familyName: String(cached.familyName || ''), family: id }
    }
    if (cached && typeof wx.removeStorageSync === 'function') wx.removeStorageSync(getInviteStorageKey(id))
  } catch (_) {}
  return null
}

function writeCachedInvite(id, invite) {
  if (!id || !invite || !isValidInviteCode(invite.inviteCode) || !isActiveExpiresAt(invite.expiresAt)) return
  if (typeof wx === 'undefined' || typeof wx.setStorageSync !== 'function') return
  try {
    wx.setStorageSync(getInviteStorageKey(id), {
      inviteCode: invite.inviteCode.trim(), expiresAt: invite.expiresAt, familyName: invite.familyName || '',
    })
  } catch (_) {}
}

function clearCachedInvite(id) {
  if (!id || typeof wx === 'undefined' || typeof wx.removeStorageSync !== 'function') return
  try { wx.removeStorageSync(getInviteStorageKey(id)) } catch (_) {}
}

const ownerFamilyIdOf = (state) => (state?.family && state?.membership?.role === 'owner' ? state.family.id : '')

Page({
  data: {
    loading: true,
    stateConfirmed: false,
    inviteLoading: false,
    operating: false,
    state: null,
    familyName: '我的家庭',
    ...EMPTY_INVITE_PATCH,
    inviteExpiresDisplay: '',
    pendingInviteCode: '',
    invitePreview: null,
    inviteError: '',
    showCreateAfterInviteError: false,
    guideExpanded: false,
    pageError: '',
    serviceUnavailable: false,
    operationResult: null,
    showGoHomeAction: false,
  },

  onLoad(options = {}) {
    const inviteCode = String(options?.invite || '').trim()
    if (inviteCode) {
      this.setData({ pendingInviteCode: inviteCode, inviteLoading: true, invitePreview: null, inviteError: '', showCreateAfterInviteError: false })
      this.loadInvitePreview(inviteCode)
    }
  },

  onShow() { this.loadState() },
  onPullDownRefresh() { this.loadState().finally(() => wx.stopPullDownRefresh()) },
  onUnload() { clearTimeout(this.inviteTimer) },

  scheduleInviteExpiry(targetId, expiresAt) {
    clearTimeout(this.inviteTimer)
    const now = Date.now()
    if (!Number.isSafeInteger(expiresAt) || expiresAt - now > MAX_INVITE_TTL_MS) return
    this.inviteTimer = setTimeout(() => {
      clearCachedInvite(targetId)
      if (this.preparedInvite?.family === targetId) this.preparedInvite = null
      this.pendingVerifyInvite = null
      this.setData({ inviteCode: '', inviteExpiresText: '' })
    }, Math.max(0, expiresAt - now))
  },

  clearLocalInvite(targetId) {
    const keyId = targetId || this.preparedInvite?.family || ''
    if (keyId) clearCachedInvite(keyId)
    this.preparedInvite = null
    this.pendingVerifyInvite = null
    clearTimeout(this.inviteTimer)
  },

  verifyCachedInvite(ownerId, candidate) {
    const verifyId = (this.cachedInviteVerifyId || 0) + 1
    this.cachedInviteVerifyId = verifyId
    this.pendingVerifyInvite = { ownerId, candidate }
    this.preparedInvite = null
    clearTimeout(this.inviteTimer)
    this.setData({ ...EMPTY_INVITE_PATCH, inviteVerifying: true })

    if (typeof familyService.getInvitePreview !== 'function') {
      this.setData({ ...EMPTY_INVITE_PATCH, inviteVerifyError: '网络异常，暂无法核验邀请' })
      return Promise.resolve()
    }

    return familyService.getInvitePreview(candidate.inviteCode)
      .then((preview) => {
        if (verifyId !== this.cachedInviteVerifyId) return
        if (!this.data.stateConfirmed || ownerFamilyIdOf(this.data.state) !== ownerId) {
          this.setData({ inviteVerifying: false })
          return
        }
        const now = Date.now()
        const familyName = typeof preview?.familyName === 'string' ? preview.familyName.trim() : ''
        const safeExpires = Boolean(preview && Number.isSafeInteger(preview.expiresAt) && preview.expiresAt > 0)
        const exceedsWindow = safeExpires && preview.expiresAt - now > MAX_INVITE_TTL_MS
        const expiresText = safeExpires && !exceedsWindow && preview.expiresAt > now ? formatTimestamp(preview.expiresAt, true) : ''
        if (!familyName || !safeExpires || exceedsWindow || (preview.expiresAt > now && !expiresText)) {
          this.preparedInvite = null
          clearTimeout(this.inviteTimer)
          this.setData({ ...EMPTY_INVITE_PATCH, inviteVerifyError: '暂无法确认邀请状态，请重试核验' })
          return
        }
        if (preview.expiresAt <= now) {
          this.clearLocalInvite(ownerId)
          this.setData({ ...EMPTY_INVITE_PATCH, inviteNotice: '邀请已失效，如需继续邀请请重新生成。' })
          return
        }
        const activeInvite = { inviteCode: candidate.inviteCode, expiresAt: preview.expiresAt, familyName, family: ownerId }
        this.preparedInvite = activeInvite
        this.pendingVerifyInvite = null
        writeCachedInvite(ownerId, activeInvite)
        this.setData({ ...EMPTY_INVITE_PATCH, inviteCode: activeInvite.inviteCode, inviteExpiresText: expiresText, inviteExpiresDisplay: expiresText })
        this.scheduleInviteExpiry(ownerId, preview.expiresAt)
      })
      .catch((error) => {
        if (verifyId !== this.cachedInviteVerifyId) return
        if (error && DEFINITE_INVALID_INVITE_CODES.includes(error.code)) {
          this.clearLocalInvite(ownerId)
          this.setData({ ...EMPTY_INVITE_PATCH, inviteNotice: '邀请已失效，如需继续邀请请重新生成。' })
          return
        }
        this.preparedInvite = null
        clearTimeout(this.inviteTimer)
        this.setData({ ...EMPTY_INVITE_PATCH, inviteVerifyError: '网络异常，暂无法核验邀请' })
      })
  },

  handleRetryInviteVerify() {
    if (this.data.inviteVerifying || this.data.operating || !this.data.stateConfirmed) return
    const ownerId = ownerFamilyIdOf(this.data.state)
    if (!ownerId) return
    const pending = this.pendingVerifyInvite?.ownerId === ownerId ? this.pendingVerifyInvite.candidate : readCachedInvite(ownerId)
    if (!pending) { this.setData({ inviteVerifyError: '', inviteNotice: '' }); return }
    return this.verifyCachedInvite(ownerId, pending)
  },

  loadState() {
    this.cachedInviteVerifyId = (this.cachedInviteVerifyId || 0) + 1
    const prevCandidate = this.preparedInvite
    this.preparedInvite = null
    clearTimeout(this.inviteTimer)
    this.setData({
      loading: true, stateConfirmed: false, inviteVerifying: false, inviteVerifyError: '',
      inviteCode: '', inviteExpiresText: '', pageError: '', serviceUnavailable: false,
    })
    return familyService.refreshFamilyState()
      .then((rawState) => {
        const state = decorateFamilyState(rawState)
        const patch = { state, loading: false, stateConfirmed: true, ...EMPTY_INVITE_PATCH }
        const ownerId = ownerFamilyIdOf(state)
        let candidateInvite = null
        if (ownerId) {
          candidateInvite = prevCandidate?.family === ownerId && prevCandidate.expiresAt > Date.now()
            ? prevCandidate
            : readCachedInvite(ownerId)
          if (candidateInvite) patch.inviteVerifying = true
          else this.clearLocalInvite(ownerId)
        } else {
          this.clearLocalInvite(this.data.state?.family?.id || '')
        }
        if (state?.migrationPending) {
          patch.operationResult = buildFamilyOutcome(FAMILY_OUTCOME_KEYS.MIGRATION_PENDING)
          patch.showGoHomeAction = false
        }
        this.setData(patch)
        if (ownerId && candidateInvite) return this.verifyCachedInvite(ownerId, candidateInvite)
      })
      .catch((error) => {
        const unavailable = error?.code === 'NOT_IN_FAMILY'
        if (unavailable) this.clearLocalInvite(this.data.state?.family?.id || '')
        this.setData({
          state: null, loading: false, stateConfirmed: unavailable,
          inviteVerifying: false, inviteVerifyError: '', inviteCode: '', inviteExpiresText: '',
          ...(unavailable ? { inviteNotice: '' } : {}),
          pageError: unavailable ? '' : error?.message || '家庭服务读取失败',
          serviceUnavailable: error?.code === 'FAMILY_FUNCTION_UNAVAILABLE',
        })
      })
  },

  loadInvitePreview(inviteCode) {
    const reqId = (this.invitePreviewRequestId || 0) + 1
    this.invitePreviewRequestId = reqId
    return familyService.getInvitePreview(inviteCode)
      .then((preview) => {
        if (reqId !== this.invitePreviewRequestId) return
        const familyName = typeof preview?.familyName === 'string' ? preview.familyName.trim() : ''
        const expiresText = isActiveExpiresAt(preview?.expiresAt) ? formatTimestamp(preview.expiresAt, true) : ''
        if (!familyName || !expiresText) {
          this.setData({ inviteLoading: false, invitePreview: null, inviteError: '该邀请已过期或已撤回，请让家人重新发送' })
          return
        }
        this.setData({ inviteLoading: false, inviteError: '', invitePreview: { ...preview, familyName, expiresText } })
      })
      .catch((error) => {
        if (reqId !== this.invitePreviewRequestId) return
        const expired = !error?.code || ['INVITE_EXPIRED', 'INVALID_INVITE', 'INVITE_USED'].includes(error.code)
        this.setData({
          inviteLoading: false, invitePreview: null,
          inviteError: expired ? '该邀请已过期或已撤回，请让家人重新发送' : error.message || '该邀请已过期或已撤回，请让家人重新发送',
        })
      })
  },

  handleRetryState() { if (!this.data.loading && !this.data.operating) return this.loadState() },
  handleFamilyNameInput(event) { this.setData({ familyName: event.detail.value }) },
  handleShowCreateAfterInviteError() { this.setData({ showCreateAfterInviteError: true }) },
  handleToggleGuide() { this.setData({ guideExpanded: !this.data.guideExpanded }) },
  handleGoHome() { wx.switchTab({ url: '/pages/index/index' }) },

  runStateMutation(actionKey, task, successKey, clearInviteInput, clearLoadingOnFinally) {
    this.setData({ operating: true, pageError: '', operationResult: null, showGoHomeAction: false })
    return task()
      .then((rawState) => {
        const state = decorateFamilyState(rawState)
        const pending = Boolean(state?.migrationPending)
        itemService.invalidateItemsCache()
        this.setData({
          state, stateConfirmed: true,
          ...(clearInviteInput ? { pendingInviteCode: '', invitePreview: null, inviteError: '', showCreateAfterInviteError: false } : {}),
          operationResult: buildFamilyOutcome(pending ? FAMILY_OUTCOME_KEYS.MIGRATION_PENDING : successKey),
          showGoHomeAction: !pending,
        })
      })
      .catch((error) => this.recoverFamilyStateAfterFailure(actionKey, error))
      .finally(() => this.setData(clearLoadingOnFinally ? { operating: false, loading: false } : { operating: false }))
  },

  handleCreateFamily() {
    if (this.data.operating || this.data.serviceUnavailable || this.data.loading || this.data.inviteLoading || !this.data.stateConfirmed || this.data.pageError) return
    return this.runStateMutation('create', () => familyService.createFamily(this.data.familyName), FAMILY_OUTCOME_KEYS.CREATED, true, true)
  },

  handleJoinFamily() {
    if (
      !this.data.pendingInviteCode || this.data.operating || this.data.loading || this.data.inviteLoading ||
      !this.data.stateConfirmed || this.data.pageError || this.data.state || !this.data.invitePreview || this.data.invitePreview.alreadyInFamily
    ) return
    return this.runStateMutation('join', () => familyService.joinFamily(this.data.pendingInviteCode), FAMILY_OUTCOME_KEYS.JOINED, true, true)
  },

  handleRetryMigration() {
    if (this.data.operating) return
    return this.runStateMutation('migration', () => familyService.retryMigration(), FAMILY_OUTCOME_KEYS.MIGRATION_COMPLETED, false, false)
  },

  recoverFamilyStateAfterFailure(action, error, context = {}) {
    const prevId = this.data.state?.family?.id || ''
    return familyService.refreshFamilyState()
      .then((rawState) => {
        const state = decorateFamilyState(rawState)
        itemService.invalidateItemsCache()
        const outcomeKey = resolveFamilyRecoveryOutcome(action, state, context)
        const fallbackKey = FAMILY_FAILURE_OUTCOME_KEYS[action] || FAMILY_OUTCOME_KEYS.RESULT_UNKNOWN
        if (!state) this.clearLocalInvite(prevId)
        this.setData({
          state, stateConfirmed: true,
          ...(!state ? EMPTY_INVITE_PATCH : {}),
          pageError: outcomeKey === fallbackKey ? error.message || '家庭操作失败' : '',
          operationResult: buildFamilyOutcome(outcomeKey),
          showGoHomeAction: outcomeKey === FAMILY_OUTCOME_KEYS.MIGRATION_COMPLETED,
        })
      })
      .catch(() => {
        this.setData({
          stateConfirmed: false,
          pageError: error.message || '家庭操作结果暂时无法确认',
          operationResult: buildFamilyOutcome(FAMILY_OUTCOME_KEYS.RESULT_UNKNOWN),
          showGoHomeAction: false,
        })
      })
  },

  async handlePrepareInvite() {
    const ownerId = ownerFamilyIdOf(this.data.state)
    if (!ownerId || !this.data.stateConfirmed || this.data.operating || this.data.inviteVerifying) return
    this.cachedInviteVerifyId = (this.cachedInviteVerifyId || 0) + 1
    this.pendingVerifyInvite = null
    this.setData({ operating: true, pageError: '', inviteNotice: '', inviteVerifyError: '' })
    try {
      const invite = await familyService.createInvite()
      if (!this.data.stateConfirmed || ownerFamilyIdOf(this.data.state) !== ownerId) return
      const inviteCode = isValidInviteCode(invite?.inviteCode) ? invite.inviteCode.trim() : ''
      const familyName = typeof invite?.familyName === 'string' ? invite.familyName.trim() : ''
      const expiresText = isActiveExpiresAt(invite?.expiresAt) ? formatTimestamp(invite.expiresAt, true) : ''
      if (!inviteCode || !familyName || !expiresText) {
        this.clearLocalInvite(ownerId)
        this.setData({ ...EMPTY_INVITE_PATCH, pageError: '邀请信息异常，请重试生成' })
        return
      }
      const prepared = { ...invite, inviteCode, familyName, expiresAt: invite.expiresAt, family: ownerId }
      this.preparedInvite = prepared
      writeCachedInvite(ownerId, prepared)
      this.setData({ ...EMPTY_INVITE_PATCH, inviteCode, inviteExpiresText: expiresText, inviteExpiresDisplay: expiresText })
      this.scheduleInviteExpiry(ownerId, invite.expiresAt)
    } catch (error) {
      this.setData({ pageError: error.message || '邀请生成失败，请重试' })
    } finally {
      this.setData({ operating: false })
    }
  },

  onShareAppMessage() {
    const invite = this.preparedInvite
    if (
      !this.data.stateConfirmed || this.data.inviteVerifying || this.data.inviteVerifyError ||
      !isValidInviteCode(this.data.inviteCode) || !invite || !isValidInviteCode(invite.inviteCode) ||
      typeof invite.familyName !== 'string' || !invite.familyName.trim() ||
      ownerFamilyIdOf(this.data.state) !== invite.family ||
      !isActiveExpiresAt(invite.expiresAt)
    ) {
      return { title: '冰箱小雷达', path: '/pages/index/index', imageUrl: SHARE_IMAGE }
    }
    try {
      return {
        title: `加入「${invite.familyName.trim()}」一起管理冰箱`,
        path: `/pages/family/family?invite=${encodeURIComponent(invite.inviteCode)}`,
        imageUrl: SHARE_IMAGE,
      }
    } catch (_) {
      return { title: '冰箱小雷达', path: '/pages/index/index', imageUrl: SHARE_IMAGE }
    }
  },

  handleRevokeInvite() {
    if (!this.data.inviteCode || this.data.operating) return
    const currentId = this.data.state?.family?.id || ''
    wx.showModal({
      title: '撤回邀请',
      content: '撤回后，刚才分享的邀请码将立即失效。',
      confirmText: '撤回',
      success: (res) => {
        if (!res.confirm) return
        this.cachedInviteVerifyId = (this.cachedInviteVerifyId || 0) + 1
        this.setData({ operating: true, pageError: '', operationResult: null, showGoHomeAction: false })
        familyService.revokeInvite()
          .then(() => {
            this.clearLocalInvite(currentId)
            this.setData({ ...EMPTY_INVITE_PATCH })
            wx.showToast({ title: '邀请已撤回', icon: 'success' })
          })
          .catch((error) => this.setData({ pageError: error.message || '撤回失败' }))
          .finally(() => this.setData({ operating: false }))
      },
    })
  },

  handleRemoveMember(event) {
    const memberId = event.currentTarget.dataset.id
    if (!memberId || this.data.operating) return
    wx.showModal({
      title: '移除家庭成员',
      content: '移除后，该成员将不能继续查看或修改家庭库存；其此前迁入的库存仍留在家庭，不会自动回到个人库存。',
      confirmText: '移除',
      confirmColor: '#c94238',
      success: (res) => {
        if (!res.confirm) return
        this.setData({ operating: true, pageError: '', operationResult: null, showGoHomeAction: false })
        familyService.removeMember(memberId)
          .then((rawState) => this.setData({
            state: decorateFamilyState(rawState),
            operationResult: buildFamilyOutcome(FAMILY_OUTCOME_KEYS.MEMBER_REMOVED),
            showGoHomeAction: false,
          }))
          .catch((error) => this.recoverFamilyStateAfterFailure('remove', error, { memberId }))
          .finally(() => this.setData({ operating: false }))
      },
    })
  },

  handleLeaveFamily() {
    if (!this.data.state || this.data.operating) return
    const isOwner = this.data.state.membership?.role === 'owner'
    if (isOwner && this.data.state.family?.memberCount > 1) return
    const currentId = this.data.state.family?.id || ''
    wx.showModal({
      title: isOwner ? '解散家庭' : '退出家庭',
      content: isOwner
        ? '只有移除其他成员后才能解散。解散后，当前家庭库存会恢复为创建者的个人库存。'
        : '退出后将不能继续访问家庭库存；你此前迁入的库存仍留在家庭，不会自动回到个人库存。',
      confirmText: isOwner ? '解散' : '退出',
      confirmColor: '#c94238',
      success: (res) => {
        if (!res.confirm) return
        this.cachedInviteVerifyId = (this.cachedInviteVerifyId || 0) + 1
        this.setData({ operating: true, pageError: '', operationResult: null, showGoHomeAction: false })
        familyService.leaveFamily()
          .then(() => {
            itemService.invalidateItemsCache()
            this.clearLocalInvite(currentId)
            this.setData({
              state: null, stateConfirmed: true, ...EMPTY_INVITE_PATCH, guideExpanded: false,
              operationResult: buildFamilyOutcome(isOwner ? FAMILY_OUTCOME_KEYS.DISSOLVED : FAMILY_OUTCOME_KEYS.LEFT),
              showGoHomeAction: false,
            })
          })
          .catch((error) => this.recoverFamilyStateAfterFailure(isOwner ? 'dissolve' : 'leave', error))
          .finally(() => this.setData({ operating: false }))
      },
    })
  },
})
