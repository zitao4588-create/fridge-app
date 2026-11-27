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
const DEFINITE_INVALID_INVITE_CODES = [
  'INVITE_EXPIRED',
  'INVITE_USED',
  'INVALID_INVITE',
  'NOT_IN_FAMILY',
  'FAMILY_UNAVAILABLE',
]

function formatExpireTime(timestamp) {
  if (!timestamp) return ''
  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return ''
  const pad = (value) => String(value).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function formatJoinedDate(timestamp) {
  if (!timestamp) return ''
  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return ''
  const pad = (value) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} 加入`
}

function decorateFamilyState(state) {
  if (!state) return null
  return {
    ...state,
    members: Array.isArray(state.members)
      ? state.members.map((member) => ({
          ...member,
          joinedAtText: formatJoinedDate(member.joinedAt),
        }))
      : [],
  }
}

function isValidInviteCode(raw) {
  if (typeof raw !== 'string') return false
  const code = raw.trim()
  if (!code || code.length > 128) return false
  try {
    encodeURIComponent(code)
    return true
  } catch (_error) {
    return false
  }
}

function getInviteStorageKey(id) {
  return `${PREPARED_INVITE_STORAGE_PREFIX}${id}`
}

function readCachedInvite(id) {
  if (!id || typeof wx === 'undefined' || typeof wx.getStorageSync !== 'function') {
    return null
  }
  try {
    const cached = wx.getStorageSync(getInviteStorageKey(id))
    const expiresAt = Number(cached && cached.expiresAt)
    const now = Date.now()
    if (
      cached &&
      isValidInviteCode(cached.inviteCode) &&
      Number.isSafeInteger(expiresAt) &&
      expiresAt > now &&
      expiresAt - now <= MAX_INVITE_TTL_MS
    ) {
      return {
        inviteCode: cached.inviteCode.trim(),
        expiresAt,
        familyName: String(cached.familyName || ''),
        family: id,
      }
    }
    if (cached && typeof wx.removeStorageSync === 'function') {
      wx.removeStorageSync(getInviteStorageKey(id))
    }
  } catch (_error) {}
  return null
}

function writeCachedInvite(id, invite) {
  if (!id || !invite || !isValidInviteCode(invite.inviteCode)) return
  const now = Date.now()
  if (
    !Number.isSafeInteger(invite.expiresAt) ||
    invite.expiresAt <= now ||
    invite.expiresAt - now > MAX_INVITE_TTL_MS
  ) {
    return
  }
  if (typeof wx === 'undefined' || typeof wx.setStorageSync !== 'function') return
  try {
    wx.setStorageSync(getInviteStorageKey(id), {
      inviteCode: invite.inviteCode.trim(),
      expiresAt: invite.expiresAt,
      familyName: invite.familyName || '',
    })
  } catch (_error) {}
}

function clearCachedInvite(id) {
  if (!id || typeof wx === 'undefined' || typeof wx.removeStorageSync !== 'function') {
    return
  }
  try {
    wx.removeStorageSync(getInviteStorageKey(id))
  } catch (_error) {}
}

Page({
  data: {
    loading: true,
    stateConfirmed: false,
    inviteLoading: false,
    inviteVerifying: false,
    inviteVerifyError: '',
    operating: false,
    state: null,
    familyName: '我的家庭',
    inviteCode: '',
    inviteExpiresText: '',
    inviteExpiresDisplay: '',
    inviteNotice: '',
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
    const inviteCode = String((options && options.invite) || '').trim()
    if (inviteCode) {
      this.setData({
        pendingInviteCode: inviteCode,
        inviteLoading: true,
        invitePreview: null,
        inviteError: '',
        showCreateAfterInviteError: false,
      })
      this.loadInvitePreview(inviteCode)
    }
  },

  onShow() {
    this.loadState()
  },

  onPullDownRefresh() {
    this.loadState().finally(() => wx.stopPullDownRefresh())
  },

  scheduleInviteExpiry(targetId, expiresAt) {
    clearTimeout(this.inviteTimer)
    const now = Date.now()
    if (!Number.isSafeInteger(expiresAt) || expiresAt - now > MAX_INVITE_TTL_MS) {
      return
    }
    const delay = Math.max(0, expiresAt - now)
    this.inviteTimer = setTimeout(() => {
      clearCachedInvite(targetId)
      if (this.preparedInvite && this.preparedInvite.family === targetId) {
        this.preparedInvite = null
      }
      this.pendingVerifyInvite = null
      this.setData({ inviteCode: '', inviteExpiresText: '' })
    }, delay)
  },

  clearLocalInvite(targetId) {
    const keyId = targetId || (this.preparedInvite && this.preparedInvite.family) || ''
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
    this.setData({
      inviteVerifying: true,
      inviteVerifyError: '',
      inviteCode: '',
      inviteExpiresText: '',
      inviteNotice: '',
    })

    if (typeof familyService.getInvitePreview !== 'function') {
      this.setData({
        inviteVerifying: false,
        inviteVerifyError: '网络异常，暂无法核验邀请',
        inviteCode: '',
        inviteExpiresText: '',
      })
      return Promise.resolve()
    }

    return familyService
      .getInvitePreview(candidate.inviteCode)
      .then((preview) => {
        if (verifyId !== this.cachedInviteVerifyId) return
        const current = this.data.state
        if (
          !this.data.stateConfirmed ||
          !current ||
          !current.family ||
          current.family.id !== ownerId ||
          !current.membership ||
          current.membership.role !== 'owner'
        ) {
          this.setData({ inviteVerifying: false })
          return
        }
        const now = Date.now()
        const hasValidFamilyName = Boolean(
          preview && typeof preview.familyName === 'string' && preview.familyName.trim(),
        )
        const hasSafeExpiresAt = Boolean(
          preview && Number.isSafeInteger(preview.expiresAt) && preview.expiresAt > 0,
        )
        const exceedsWindow = hasSafeExpiresAt && preview.expiresAt - now > MAX_INVITE_TTL_MS
        const expiresText =
          hasSafeExpiresAt && !exceedsWindow && preview.expiresAt > now
            ? formatExpireTime(preview.expiresAt)
            : ''
        if (
          !hasValidFamilyName ||
          !hasSafeExpiresAt ||
          exceedsWindow ||
          (preview.expiresAt > now && !expiresText)
        ) {
          // 空回执、非安全整数或超窗畸形有效期（如 Number.MAX_VALUE）：绝不沿用本机缓存重新开放分享，保留本地记录并提示重试
          this.preparedInvite = null
          clearTimeout(this.inviteTimer)
          this.setData({
            inviteVerifying: false,
            inviteVerifyError: '暂无法确认邀请状态，请重试核验',
            inviteCode: '',
            inviteExpiresText: '',
            inviteNotice: '',
          })
          return
        }
        const expiresAt = preview.expiresAt
        if (expiresAt <= now) {
          this.clearLocalInvite(ownerId)
          this.setData({
            inviteVerifying: false,
            inviteVerifyError: '',
            inviteCode: '',
            inviteExpiresText: '',
            inviteNotice: '邀请已失效，如需继续邀请请重新生成。',
          })
          return
        }
        const activeInvite = {
          inviteCode: candidate.inviteCode,
          expiresAt,
          familyName: preview.familyName.trim(),
          family: ownerId,
        }
        this.preparedInvite = activeInvite
        this.pendingVerifyInvite = null
        writeCachedInvite(ownerId, activeInvite)
        this.setData({
          inviteVerifying: false,
          inviteVerifyError: '',
          inviteCode: activeInvite.inviteCode,
          inviteExpiresText: expiresText,
          inviteExpiresDisplay: expiresText,
          inviteNotice: '',
        })
        this.scheduleInviteExpiry(ownerId, expiresAt)
      })
      .catch((error) => {
        if (verifyId !== this.cachedInviteVerifyId) return
        const isDefiniteInvalid = Boolean(
          error && DEFINITE_INVALID_INVITE_CODES.includes(error.code),
        )
        if (isDefiniteInvalid) {
          this.clearLocalInvite(ownerId)
          this.setData({
            inviteVerifying: false,
            inviteVerifyError: '',
            inviteCode: '',
            inviteExpiresText: '',
            inviteNotice: '邀请已失效，如需继续邀请请重新生成。',
          })
          return
        }
        // 普通网络错误或超时：保留本地记录但暂停分享，提供明确重试核验入口
        this.preparedInvite = null
        clearTimeout(this.inviteTimer)
        this.setData({
          inviteVerifying: false,
          inviteVerifyError: '网络异常，暂无法核验邀请',
          inviteCode: '',
          inviteExpiresText: '',
          inviteNotice: '',
        })
      })
  },

  handleRetryInviteVerify() {
    if (this.data.inviteVerifying || this.data.operating || !this.data.stateConfirmed) return
    const current = this.data.state
    const ownerId =
      current && current.family && current.membership && current.membership.role === 'owner'
        ? current.family.id
        : ''
    if (!ownerId) return
    const pending =
      this.pendingVerifyInvite && this.pendingVerifyInvite.ownerId === ownerId
        ? this.pendingVerifyInvite.candidate
        : readCachedInvite(ownerId)
    if (!pending) {
      this.setData({ inviteVerifyError: '', inviteNotice: '' })
      return
    }
    return this.verifyCachedInvite(ownerId, pending)
  },

  loadState() {
    this.cachedInviteVerifyId = (this.cachedInviteVerifyId || 0) + 1
    const prevCandidate = this.preparedInvite
    this.preparedInvite = null
    clearTimeout(this.inviteTimer)
    this.setData({
      loading: true,
      stateConfirmed: false,
      inviteVerifying: false,
      inviteVerifyError: '',
      inviteCode: '',
      inviteExpiresText: '',
      pageError: '',
      serviceUnavailable: false,
    })
    return familyService
      .refreshFamilyState()
      .then((rawState) => {
        const state = decorateFamilyState(rawState)
        const patch = { state, loading: false, stateConfirmed: true }
        const ownerId =
          state && state.family && state.membership && state.membership.role === 'owner'
            ? state.family.id
            : ''

        let candidateInvite = null
        if (ownerId) {
          candidateInvite =
            prevCandidate &&
            prevCandidate.family === ownerId &&
            prevCandidate.expiresAt > Date.now()
              ? prevCandidate
              : readCachedInvite(ownerId)
          if (!candidateInvite) {
            this.clearLocalInvite(ownerId)
            Object.assign(patch, {
              inviteVerifying: false,
              inviteVerifyError: '',
              inviteCode: '',
              inviteExpiresText: '',
              inviteNotice: '',
            })
          } else {
            Object.assign(patch, {
              inviteVerifying: true,
              inviteVerifyError: '',
              inviteCode: '',
              inviteExpiresText: '',
              inviteNotice: '',
            })
          }
        } else {
          const prevId =
            this.data.state && this.data.state.family ? this.data.state.family.id : ''
          this.clearLocalInvite(prevId)
          Object.assign(patch, {
            inviteVerifying: false,
            inviteVerifyError: '',
            inviteCode: '',
            inviteExpiresText: '',
            inviteNotice: '',
          })
        }

        if (state && state.migrationPending) {
          patch.operationResult = buildFamilyOutcome(
            FAMILY_OUTCOME_KEYS.MIGRATION_PENDING,
          )
          patch.showGoHomeAction = false
        }
        this.setData(patch)

        if (ownerId && candidateInvite) {
          return this.verifyCachedInvite(ownerId, candidateInvite)
        }
      })
      .catch((error) => {
        const unavailable = error.code === 'NOT_IN_FAMILY'
        if (unavailable) {
          const prevId =
            this.data.state && this.data.state.family ? this.data.state.family.id : ''
          this.clearLocalInvite(prevId)
        }
        this.setData({
          state: null,
          loading: false,
          stateConfirmed: unavailable,
          inviteVerifying: false,
          inviteVerifyError: '',
          inviteCode: '',
          inviteExpiresText: '',
          ...(unavailable ? { inviteNotice: '' } : {}),
          pageError: unavailable ? '' : error.message || '家庭服务读取失败',
          serviceUnavailable: error.code === 'FAMILY_FUNCTION_UNAVAILABLE',
        })
      })
  },

  loadInvitePreview(inviteCode) {
    const reqId = (this.invitePreviewRequestId || 0) + 1
    this.invitePreviewRequestId = reqId
    return familyService
      .getInvitePreview(inviteCode)
      .then((preview) => {
        if (reqId !== this.invitePreviewRequestId) return
        const now = Date.now()
        const validExpiresAt = Boolean(
          preview &&
            Number.isSafeInteger(preview.expiresAt) &&
            preview.expiresAt > now &&
            preview.expiresAt - now <= MAX_INVITE_TTL_MS,
        )
        const expiresText = validExpiresAt ? formatExpireTime(preview.expiresAt) : ''
        if (
          !preview ||
          typeof preview.familyName !== 'string' ||
          !preview.familyName.trim() ||
          !validExpiresAt ||
          !expiresText
        ) {
          this.setData({
            inviteLoading: false,
            invitePreview: null,
            inviteError: '该邀请已过期或已撤回，请让家人重新发送',
          })
          return
        }
        this.setData({
          inviteLoading: false,
          inviteError: '',
          invitePreview: {
            ...preview,
            familyName: preview.familyName.trim(),
            expiresText,
          },
        })
      })
      .catch((error) => {
        if (reqId !== this.invitePreviewRequestId) return
        const expiredOrInvalid =
          !error ||
          !error.code ||
          ['INVITE_EXPIRED', 'INVALID_INVITE', 'INVITE_USED'].includes(error.code)
        this.setData({
          inviteLoading: false,
          invitePreview: null,
          inviteError: expiredOrInvalid
            ? '该邀请已过期或已撤回，请让家人重新发送'
            : error.message || '该邀请已过期或已撤回，请让家人重新发送',
        })
      })
  },

  handleRetryState() {
    if (this.data.loading || this.data.operating) return
    return this.loadState()
  },

  handleFamilyNameInput(event) {
    this.setData({ familyName: event.detail.value })
  },

  handleShowCreateAfterInviteError() {
    this.setData({ showCreateAfterInviteError: true })
  },

  handleToggleGuide() {
    this.setData({ guideExpanded: !this.data.guideExpanded })
  },

  handleGoHome() {
    wx.switchTab({ url: '/pages/index/index' })
  },

  handleCreateFamily() {
    if (
      this.data.operating ||
      this.data.serviceUnavailable ||
      this.data.loading ||
      this.data.inviteLoading ||
      !this.data.stateConfirmed ||
      this.data.pageError
    ) {
      return
    }
    this.setData({
      operating: true,
      pageError: '',
      operationResult: null,
      showGoHomeAction: false,
    })
    return familyService
      .createFamily(this.data.familyName)
      .then((rawState) => {
        const state = decorateFamilyState(rawState)
        const pending = Boolean(state && state.migrationPending)
        itemService.invalidateItemsCache()
        this.setData({
          state,
          stateConfirmed: true,
          pendingInviteCode: '',
          invitePreview: null,
          inviteError: '',
          showCreateAfterInviteError: false,
          operationResult: buildFamilyOutcome(
            pending
              ? FAMILY_OUTCOME_KEYS.MIGRATION_PENDING
              : FAMILY_OUTCOME_KEYS.CREATED,
          ),
          showGoHomeAction: !pending,
        })
      })
      .catch((error) => {
        return this.recoverFamilyStateAfterFailure('create', error)
      })
      .finally(() => this.setData({ operating: false, loading: false }))
  },

  handleJoinFamily() {
    if (
      !this.data.pendingInviteCode ||
      this.data.operating ||
      this.data.loading ||
      this.data.inviteLoading ||
      !this.data.stateConfirmed ||
      this.data.pageError ||
      this.data.state ||
      !this.data.invitePreview ||
      this.data.invitePreview.alreadyInFamily
    ) {
      return
    }
    this.setData({
      operating: true,
      pageError: '',
      operationResult: null,
      showGoHomeAction: false,
    })
    return familyService
      .joinFamily(this.data.pendingInviteCode)
      .then((rawState) => {
        const state = decorateFamilyState(rawState)
        const pending = Boolean(state && state.migrationPending)
        itemService.invalidateItemsCache()
        this.setData({
          state,
          stateConfirmed: true,
          invitePreview: null,
          pendingInviteCode: '',
          inviteError: '',
          showCreateAfterInviteError: false,
          operationResult: buildFamilyOutcome(
            pending
              ? FAMILY_OUTCOME_KEYS.MIGRATION_PENDING
              : FAMILY_OUTCOME_KEYS.JOINED,
          ),
          showGoHomeAction: !pending,
        })
      })
      .catch((error) => {
        return this.recoverFamilyStateAfterFailure('join', error)
      })
      .finally(() => this.setData({ operating: false, loading: false }))
  },

  handleRetryMigration() {
    if (this.data.operating) return
    this.setData({
      operating: true,
      pageError: '',
      operationResult: null,
      showGoHomeAction: false,
    })
    return familyService
      .retryMigration()
      .then((rawState) => {
        const state = decorateFamilyState(rawState)
        const pending = Boolean(state && state.migrationPending)
        itemService.invalidateItemsCache()
        this.setData({
          state,
          stateConfirmed: true,
          operationResult: buildFamilyOutcome(
            pending
              ? FAMILY_OUTCOME_KEYS.MIGRATION_PENDING
              : FAMILY_OUTCOME_KEYS.MIGRATION_COMPLETED,
          ),
          showGoHomeAction: !pending,
        })
      })
      .catch((error) =>
        this.recoverFamilyStateAfterFailure('migration', error),
      )
      .finally(() => this.setData({ operating: false }))
  },

  recoverFamilyStateAfterFailure(action, error, context = {}) {
    const prevId =
      this.data.state && this.data.state.family ? this.data.state.family.id : ''
    return familyService
      .refreshFamilyState()
      .then((rawState) => {
        const state = decorateFamilyState(rawState)
        itemService.invalidateItemsCache()
        const outcomeKey = resolveFamilyRecoveryOutcome(action, state, context)
        const fallbackKey =
          FAMILY_FAILURE_OUTCOME_KEYS[action] ||
          FAMILY_OUTCOME_KEYS.RESULT_UNKNOWN

        if (!state) {
          this.clearLocalInvite(prevId)
        }

        this.setData({
          state,
          stateConfirmed: true,
          ...(!state
            ? {
                inviteVerifying: false,
                inviteVerifyError: '',
                inviteCode: '',
                inviteExpiresText: '',
                inviteNotice: '',
              }
            : {}),
          pageError:
            outcomeKey === fallbackKey
              ? error.message || '家庭操作失败'
              : '',
          operationResult: buildFamilyOutcome(outcomeKey),
          showGoHomeAction:
            outcomeKey === FAMILY_OUTCOME_KEYS.MIGRATION_COMPLETED,
        })
      })
      .catch(() => {
        this.setData({
          stateConfirmed: false,
          pageError: error.message || '家庭操作结果暂时无法确认',
          operationResult: buildFamilyOutcome(
            FAMILY_OUTCOME_KEYS.RESULT_UNKNOWN,
          ),
          showGoHomeAction: false,
        })
      })
  },

  async handlePrepareInvite() {
    const state = this.data.state
    if (
      !state ||
      !this.data.stateConfirmed ||
      state.membership.role !== 'owner' ||
      this.data.operating ||
      this.data.inviteVerifying
    ) {
      return
    }
    this.cachedInviteVerifyId = (this.cachedInviteVerifyId || 0) + 1
    this.pendingVerifyInvite = null
    this.setData({ operating: true, pageError: '', inviteNotice: '', inviteVerifyError: '' })
    try {
      const invite = await familyService.createInvite()
      if (
        this.data.state?.family?.id !== state.family.id ||
        !this.data.stateConfirmed ||
        this.data.state?.membership?.role !== 'owner'
      ) {
        return
      }
      const now = Date.now()
      const inviteCode = isValidInviteCode(invite && invite.inviteCode)
        ? invite.inviteCode.trim()
        : ''
      const familyName =
        invite && typeof invite.familyName === 'string' ? invite.familyName.trim() : ''
      const hasValidExpiresAt = Boolean(
        invite &&
          Number.isSafeInteger(invite.expiresAt) &&
          invite.expiresAt > now &&
          invite.expiresAt - now <= MAX_INVITE_TTL_MS,
      )
      const expiresText = hasValidExpiresAt ? formatExpireTime(invite.expiresAt) : ''
      if (!inviteCode || !familyName || !hasValidExpiresAt || !expiresText) {
        this.clearLocalInvite(state.family.id)
        this.setData({
          inviteVerifying: false,
          inviteVerifyError: '',
          inviteCode: '',
          inviteExpiresText: '',
          inviteNotice: '',
          pageError: '邀请信息异常，请重试生成',
        })
        return
      }
      const prepared = {
        ...invite,
        inviteCode,
        familyName,
        expiresAt: invite.expiresAt,
        family: state.family.id,
      }
      this.preparedInvite = prepared
      writeCachedInvite(state.family.id, prepared)
      this.setData({
        inviteVerifying: false,
        inviteVerifyError: '',
        inviteCode,
        inviteExpiresText: expiresText,
        inviteExpiresDisplay: expiresText,
        inviteNotice: '',
      })
      this.scheduleInviteExpiry(state.family.id, invite.expiresAt)
    } catch (error) {
      this.setData({ pageError: error.message || '邀请生成失败，请重试' })
    } finally {
      this.setData({ operating: false })
    }
  },

  onUnload() {
    clearTimeout(this.inviteTimer)
  },

  onShareAppMessage() {
    const invite = this.preparedInvite
    if (
      !this.data.stateConfirmed ||
      this.data.inviteVerifying ||
      this.data.inviteVerifyError ||
      !isValidInviteCode(this.data.inviteCode) ||
      !invite ||
      !isValidInviteCode(invite.inviteCode) ||
      typeof invite.familyName !== 'string' ||
      !invite.familyName.trim() ||
      this.data.state?.membership.role !== 'owner' ||
      invite.family !== this.data.state.family.id ||
      !Number.isSafeInteger(invite.expiresAt) ||
      invite.expiresAt <= Date.now() ||
      invite.expiresAt - Date.now() > MAX_INVITE_TTL_MS
    ) {
      return { title: '冰箱小雷达', path: '/pages/index/index', imageUrl: SHARE_IMAGE }
    }
    try {
      return {
        title: `加入「${invite.familyName.trim()}」一起管理冰箱`,
        path: `/pages/family/family?invite=${encodeURIComponent(invite.inviteCode)}`,
        imageUrl: SHARE_IMAGE,
      }
    } catch (_error) {
      return { title: '冰箱小雷达', path: '/pages/index/index', imageUrl: SHARE_IMAGE }
    }
  },

  handleRevokeInvite() {
    if (!this.data.inviteCode || this.data.operating) return
    const currentId =
      this.data.state && this.data.state.family ? this.data.state.family.id : ''
    wx.showModal({
      title: '撤回邀请',
      content: '撤回后，刚才分享的邀请码将立即失效。',
      confirmText: '撤回',
      success: (res) => {
        if (!res.confirm) return
        this.cachedInviteVerifyId = (this.cachedInviteVerifyId || 0) + 1
        this.setData({ operating: true, pageError: '', operationResult: null, showGoHomeAction: false })
        familyService
          .revokeInvite()
          .then(() => {
            this.clearLocalInvite(currentId)
            this.setData({
              inviteVerifying: false,
              inviteVerifyError: '',
              inviteCode: '',
              inviteExpiresText: '',
              inviteNotice: '',
            })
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
      content:
        '移除后，该成员将不能继续查看或修改家庭库存；其此前迁入的库存仍留在家庭，不会自动回到个人库存。',
      confirmText: '移除',
      confirmColor: '#c94238',
      success: (res) => {
        if (!res.confirm) return
        this.setData({ operating: true, pageError: '', operationResult: null, showGoHomeAction: false })
        familyService
          .removeMember(memberId)
          .then((rawState) =>
            this.setData({
              state: decorateFamilyState(rawState),
              operationResult: buildFamilyOutcome(
                FAMILY_OUTCOME_KEYS.MEMBER_REMOVED,
              ),
              showGoHomeAction: false,
            }),
          )
          .catch((error) =>
            this.recoverFamilyStateAfterFailure('remove', error, { memberId }),
          )
          .finally(() => this.setData({ operating: false }))
      },
    })
  },

  handleLeaveFamily() {
    if (!this.data.state || this.data.operating) return
    const isOwner = this.data.state.membership.role === 'owner'
    if (isOwner && this.data.state.family && this.data.state.family.memberCount > 1) {
      return
    }
    const currentId = this.data.state.family ? this.data.state.family.id : ''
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
        familyService
          .leaveFamily()
          .then(() => {
            itemService.invalidateItemsCache()
            this.clearLocalInvite(currentId)
            this.setData({
              state: null,
              stateConfirmed: true,
              inviteVerifying: false,
              inviteVerifyError: '',
              inviteCode: '',
              inviteExpiresText: '',
              inviteNotice: '',
              guideExpanded: false,
              operationResult: buildFamilyOutcome(
                isOwner
                  ? FAMILY_OUTCOME_KEYS.DISSOLVED
                  : FAMILY_OUTCOME_KEYS.LEFT,
              ),
              showGoHomeAction: false,
            })
          })
          .catch((error) =>
            this.recoverFamilyStateAfterFailure(
              isOwner ? 'dissolve' : 'leave',
              error,
            ),
          )
          .finally(() => this.setData({ operating: false }))
      },
    })
  },
})
