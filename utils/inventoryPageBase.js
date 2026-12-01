const { getConsumptionType, getQuantityAfterConsumption } = require('./inventory')
const {
  buildInventoryErrorState,
  buildInventoryLoadingState,
  buildInventoryResultState,
} = require('./inventoryLoadState')

const ITEM_FORM_URL = '/pkg-add/item-form/item-form'
const SHARE_APP_INFO = Object.freeze({
  title: '冰箱小雷达｜微信里的冰箱食材库存管理小程序',
  path: '/pages/index/index',
  imageUrl: '/images/mascot/fridge-happy.png',
})

const isItemNotFoundError = (error) =>
  Boolean(error && (error.code === 'NOT_FOUND' || error.code === 'ITEM_NOT_FOUND'))

function resolveInventoryScope(result, cachedFamily) {
  if (
    result?.permissionState === 'revoked' ||
    result?.scope === 'personal' ||
    (result?.permissionState === 'personal' && !cachedFamily)
  ) {
    return { scope: 'personal', scopeId: 'personal' }
  }
  if (typeof result?.scope === 'string' && result.scope.startsWith('family:')) {
    return { scope: 'family', scopeId: result.scope }
  }
  if (cachedFamily?.family?.id) return { scope: 'family', scopeId: `family:${cachedFamily.family.id}` }
  if (result?.permissionState === 'valid') return { scope: 'family', scopeId: 'family' }
  return { scope: 'personal', scopeId: 'personal' }
}

function getStatusBadgeText(status) {
  if (!status) return '日期待补'
  if (status.badgeText) return status.badgeText
  if (status.key === 'unknown') return '日期待补'
  if (typeof status.days === 'number' && Number.isFinite(status.days)) {
    if (status.days < 0) return `已过期 ${Math.abs(status.days)} 天`
    return status.days === 0 ? '今天到期' : `剩 ${status.days} 天`
  }
  return status.hint || status.label || '日期待补'
}

function getRemainingQuantity(consumption) {
  if (!consumption || consumption.type !== 'decrease') return null
  const before = Number(consumption.quantityBefore)
  if (Number.isInteger(before) && before > 1) {
    return getQuantityAfterConsumption({ quantityTracked: true, quantity: before })
  }
  const item = consumption.item
  if (item?.quantityTracked === true && getConsumptionType(item) === 'decrease') {
    return getQuantityAfterConsumption(item)
  }
  return null
}

function buildConsumeMessage(consumption, name) {
  if (consumption?.type === 'decrease') {
    const remaining = getRemainingQuantity(consumption)
    return remaining === null ? `已用掉「${name}」，数量减 1` : `已用掉「${name}」1，剩余 ${remaining}`
  }
  return `已将「${name}」移出库存`
}

const buildStats = (items) => ({
  total: items.length,
  expiring: items.filter((item) => item.bucket === 'expiring').length,
  overdue: items.filter((item) => item.bucket === 'overdue').length,
})

function createInventoryPageMethods(deps) {
  const {
    itemService,
    familyService,
    getWx,
    setTimeoutFn,
    clearTimeoutFn,
    buildLoadedPatch,
    buildClearData,
    buildClearedErrorPatch,
    onClearExtra,
    onLoadInvalidated,
    onBeforeMutation,
    onDeleteClosed,
  } = deps

  const readCachedFamilyState = () => {
    try { return typeof familyService?.readCachedFamilyState === 'function' ? familyService.readCachedFamilyState() : null }
    catch (_) { return null }
  }
  const readCurrentInventoryScope = () => {
    try {
      const s = typeof itemService?.getInventoryScope === 'function' ? itemService.getInventoryScope() : ''
      return typeof s === 'string' ? s : ''
    } catch (_) { return '' }
  }
  const readAccessEpoch = () =>
    typeof itemService?.getInventoryAccessEpoch === 'function' ? itemService.getInventoryAccessEpoch() : null

  const isFamilyAccessError = (error) => {
    if (error && (error.code === 'INVENTORY_SCOPE_CHANGED' || error.code === 'INVENTORY_ACCESS_UNVERIFIED')) return true
    if (typeof itemService?.isFamilyAccessError === 'function') return Boolean(itemService.isFamilyAccessError(error))
    return Boolean(
      error && (error.inventoryAccessUnverified || error.inventoryAccessRevoked ||
        ['NOT_IN_FAMILY', 'FAMILY_UNAVAILABLE', 'INVENTORY_SCOPE_CHANGED', 'INVENTORY_ACCESS_UNVERIFIED'].includes(error.code)),
    )
  }

  return {
    isFamilyAccessError,

    setTabBar(patch) {
      const tabBar = typeof this.getTabBar === 'function' && this.getTabBar()
      if (tabBar) tabBar.setData(patch)
    },

    handleListPanelScroll(event) {
      const top = Number(event?.detail?.scrollTop)
      if (Number.isFinite(top) && top >= 0) this.listPanelScrollOffset = top
    },

    noop() {},

    onShareAppMessage() {
      return { ...SHARE_APP_INFO }
    },

    loadItems(options = {}) {
      const prevScope = this.snapshotScope || ''
      if (options.verifyFamilyAccess) {
        const canSilentVerifyPersonal =
          prevScope === 'personal' && this.data.inventoryHasSnapshot === true &&
          !readCachedFamilyState() && options.forceRefresh !== true
        if (!canSilentVerifyPersonal) {
          this.clearInventorySnapshot({
            preservePendingRestore: options.forceRefresh !== true && Boolean(this.pendingPanelRestore),
          })
        }
      }
      const hadSnapshot = this.data.inventoryHasSnapshot === true
      const requestId = (this.inventoryLoadRequestId || 0) + 1
      this.inventoryLoadRequestId = requestId
      this.setData({ loading: true, inventoryView: buildInventoryLoadingState(hadSnapshot) })

      const loadAccessEpoch = readAccessEpoch()
      const loadTask = options.verifyFamilyAccess
        ? itemService.getItemsWithFamilyAccessCheckResult(options)
        : itemService.getItemsLoadResult({ ...options, throwOnRevoked: true })

      return loadTask
        .then((result) => {
          if (requestId !== this.inventoryLoadRequestId) return
          const currentScope = readCurrentInventoryScope()
          const resultScope = typeof result?.scope === 'string' ? result.scope : ''
          const scopeMismatch = Boolean(
            currentScope && ((resultScope && resultScope !== currentScope) ||
              (!resultScope && result?.permissionState === 'valid' && currentScope === 'personal')),
          )
          const currentEpoch = readAccessEpoch()
          const resultEpoch = typeof result?.accessEpoch === 'number' ? result.accessEpoch : null
          const epochMismatch = Boolean(
            currentEpoch !== null && ((resultEpoch !== null && resultEpoch !== currentEpoch) ||
              (resultEpoch === null && !options.verifyFamilyAccess && loadAccessEpoch !== null && loadAccessEpoch !== currentEpoch)),
          )
          if (scopeMismatch || epochMismatch) {
            this.pendingPanelRestore = null
            if (!options.verifyFamilyAccess) {
              if (onLoadInvalidated) onLoadInvalidated.call(this)
              this.clearInventorySnapshot()
              return this.loadItems({ verifyFamilyAccess: true, forceRefresh: true })
            }
            const err = new Error(scopeMismatch ? '库存归属已变化，请重新读取' : '库存权限状态已变化，请重新核验')
            err.code = scopeMismatch ? 'INVENTORY_SCOPE_CHANGED' : 'INVENTORY_ACCESS_UNVERIFIED'
            err.inventoryAccessUnverified = true
            throw err
          }

          const cachedFamily =
            result && (result.permissionState === 'revoked' || result.scope === 'personal') ? null : readCachedFamilyState()
          const { scope: nextScope, scopeId: nextScopeId } = resolveInventoryScope(result, cachedFamily)
          const pendingRestore = this.pendingPanelRestore
          this.pendingPanelRestore = null

          if (prevScope === 'personal' && (nextScope !== 'personal' || result?.permissionState === 'revoked')) {
            this.clearInventorySnapshot()
          }

          const rawItems = (result && result.items) || []
          this.snapshotScope = nextScope
          this.snapshotScopeId = nextScopeId
          const patch = {
            loading: false,
            inventoryHasSnapshot: true,
            inventoryView: buildInventoryResultState(result),
            ...buildLoadedPatch.call(this, rawItems, { result, cachedFamily, nextScope, nextScopeId, pendingRestore }),
          }
          this.setData(patch)
        })
        .catch((error) => {
          if (requestId !== this.inventoryLoadRequestId) return
          this.pendingPanelRestore = null
          if ((this.pendingWriteCount || 0) > 0 && error?.code === 'INVENTORY_REVISION_CHANGED') return
          if (
            !options.verifyFamilyAccess &&
            (error?.inventoryAccessRevoked || error?.code === 'INVENTORY_SCOPE_CHANGED' ||
              error?.code === 'INVENTORY_ACCESS_UNVERIFIED' || isFamilyAccessError(error))
          ) {
            if (onLoadInvalidated) onLoadInvalidated.call(this)
            this.clearInventorySnapshot()
            return this.loadItems({ verifyFamilyAccess: true, forceRefresh: true })
          }
          const viewError =
            isFamilyAccessError(error) && !error?.inventoryAccessUnverified
              ? { ...(error || {}), inventoryAccessUnverified: true }
              : error
          const inventoryView = buildInventoryErrorState(viewError, hadSnapshot)
          const patch = { loading: false, inventoryView, inventoryHasSnapshot: inventoryView.retainSnapshot }
          if (!inventoryView.retainSnapshot) {
            if (onLoadInvalidated) onLoadInvalidated.call(this)
            this.clearInventorySnapshot()
            Object.assign(patch, buildClearedErrorPatch.call(this))
          }
          this.setData(patch)
        })
    },

    clearInventorySnapshot(options = {}) {
      this.snapshotScope = ''
      this.snapshotScopeId = ''
      if (!options.preservePendingRestore) this.pendingPanelRestore = null
      this.listPanelScrollOffset = 0
      this.inventoryItems = []
      this.lastConsumption = null
      this.lastConsumedFoodId = null
      this.pendingWriteCount = 0
      this.clearEpoch = (this.clearEpoch || 0) + 1
      this.mutationRequestId = (this.mutationRequestId || 0) + 1
      if (this.noticeTimer) clearTimeoutFn(this.noticeTimer)
      if (onClearExtra) onClearExtra.call(this, options)
      this.setData({
        inventoryHasSnapshot: false,
        listPanelVisible: false,
        listPanelTitle: '',
        listPanelSubtitle: '',
        listPanelScrollTop: 0,
        consuming: false,
        undoConsumeVisible: false,
        noticeMessage: '',
        noticeDisplay: '',
        ...buildClearData.call(this),
      })
      this.setTabBar({ hidden: false })
    },

    consumeFood(food) {
      if (onBeforeMutation) onBeforeMutation.call(this)
      if (!food || this.data.consuming) return
      const wxApi = getWx()
      const clearEpoch = this.clearEpoch || 0
      const mutationId = (this.mutationRequestId || 0) + 1
      this.mutationRequestId = mutationId
      this.pendingWriteCount = (this.pendingWriteCount || 0) + 1
      this.setData({ consuming: true, undoConsumeVisible: false })
      const task = food.updatedAt === undefined
        ? itemService.consumeItem(food._id)
        : itemService.consumeItem(food._id, food.updatedAt)

      return task
        .then((consumption) => {
          if ((this.clearEpoch || 0) !== clearEpoch) return
          this.pendingWriteCount = Math.max(0, (this.pendingWriteCount || 0) - 1)
          if (mutationId === this.mutationRequestId) {
            this.lastConsumption = consumption
            this.lastConsumedFoodId = food._id
            this.setData({ consuming: false })
            this.showNotice(buildConsumeMessage(consumption, food.name), { undoConsume: true })
          }
          return this.loadItems()
        })
        .catch((error) => {
          if ((this.clearEpoch || 0) !== clearEpoch) return
          this.pendingWriteCount = Math.max(0, (this.pendingWriteCount || 0) - 1)
          if (isFamilyAccessError(error)) {
            this.clearInventorySnapshot()
            return this.loadItems({ verifyFamilyAccess: true, forceRefresh: true })
          }
          if (mutationId !== this.mutationRequestId) return
          this.setData({ consuming: false })
          if (error?.code === 'ITEM_CHANGED') {
            wxApi.showToast({ title: '数量或状态刚更新，已刷新最新库存', icon: 'none' })
            return this.loadItems({ forceRefresh: true })
          }
          if (isItemNotFoundError(error)) {
            wxApi.showToast({ title: '这条食材刚才已被用完或删除，已为你刷新', icon: 'none' })
            return this.loadItems({ forceRefresh: true })
          }
          wxApi.showToast({ title: '库存更新失败', icon: 'none' })
        })
    },

    handleUndoConsume() {
      if (onBeforeMutation) onBeforeMutation.call(this)
      if (!this.lastConsumption || this.data.consuming) return
      if (this.noticeTimer) clearTimeoutFn(this.noticeTimer)
      const wxApi = getWx()
      const clearEpoch = this.clearEpoch || 0
      const mutationId = (this.mutationRequestId || 0) + 1
      this.mutationRequestId = mutationId
      this.pendingWriteCount = (this.pendingWriteCount || 0) + 1
      const target = this.lastConsumption
      this.setData({ consuming: true, undoConsumeVisible: false })

      return itemService.undoConsume(target)
        .then(() => {
          if ((this.clearEpoch || 0) !== clearEpoch) return
          this.pendingWriteCount = Math.max(0, (this.pendingWriteCount || 0) - 1)
          if (mutationId === this.mutationRequestId) {
            this.lastConsumption = null
            this.lastConsumedFoodId = null
            this.setData({ consuming: false })
            this.showNotice('已撤销本次库存变更')
          }
          return this.loadItems()
        })
        .catch((error) => {
          if ((this.clearEpoch || 0) !== clearEpoch) return
          this.pendingWriteCount = Math.max(0, (this.pendingWriteCount || 0) - 1)
          if (isFamilyAccessError(error)) {
            this.clearInventorySnapshot()
            return this.loadItems({ verifyFamilyAccess: true, forceRefresh: true })
          }
          if (mutationId !== this.mutationRequestId) return
          this.lastConsumption = null
          this.lastConsumedFoodId = null
          this.setData({ consuming: false, noticeMessage: '', undoConsumeVisible: false })
          if (error?.code === 'ITEM_CHANGED') {
            wxApi.showToast({ title: '数量或状态刚更新，已刷新最新库存', icon: 'none' })
            return this.loadItems({ forceRefresh: true })
          }
          if (error?.code === 'UNDO_EXPIRED') {
            wxApi.showToast({ title: error.message || '库存已清空或撤销时间已过，无法撤销', icon: 'none' })
            return this.loadItems({ forceRefresh: true })
          }
          wxApi.showToast({ title: '撤销失败，请检查当前库存', icon: 'none' })
        })
    },

    confirmDelete(id, name, updatedAt) {
      if (!id) return
      const wxApi = getWx()
      const matched = (this.inventoryItems || []).find((item) => item._id === id)
      const expectedUpdatedAt =
        updatedAt !== undefined ? updatedAt : (matched?.updatedAt !== undefined ? matched.updatedAt : undefined)

      wxApi.showModal({
        title: '确认删除',
        content: `确定删除「${name}」吗？`,
        confirmText: '删除',
        confirmColor: '#c94238',
        success: (res) => {
          if (!res.confirm) return
          const clearEpoch = this.clearEpoch || 0
          this.pendingWriteCount = (this.pendingWriteCount || 0) + 1
          if (typeof wxApi.showLoading === 'function') wxApi.showLoading({ title: '删除中' })
          const task = expectedUpdatedAt === undefined
            ? itemService.deleteItem(id)
            : itemService.deleteItem(id, expectedUpdatedAt)

          task
            .then(() => {
              if (typeof wxApi.hideLoading === 'function') wxApi.hideLoading()
              if ((this.clearEpoch || 0) !== clearEpoch) return
              this.pendingWriteCount = Math.max(0, (this.pendingWriteCount || 0) - 1)
              if (onDeleteClosed) onDeleteClosed.call(this)
              if (this.data.undoConsumeVisible && this.lastConsumption && this.lastConsumedFoodId !== id) {
                wxApi.showToast({ title: `已删除「${name}」`, icon: 'none' })
              } else {
                this.lastConsumption = null
                this.lastConsumedFoodId = null
                this.showNotice(`已删除「${name}」`)
              }
              return this.loadItems()
            })
            .catch((error) => {
              if (typeof wxApi.hideLoading === 'function') wxApi.hideLoading()
              if ((this.clearEpoch || 0) !== clearEpoch) return
              this.pendingWriteCount = Math.max(0, (this.pendingWriteCount || 0) - 1)
              if (isFamilyAccessError(error)) {
                this.clearInventorySnapshot()
                return this.loadItems({ verifyFamilyAccess: true, forceRefresh: true })
              }
              if (error?.code === 'ITEM_CHANGED') {
                wxApi.showToast({ title: '数量或状态刚更新，已刷新最新库存', icon: 'none' })
                return this.loadItems({ forceRefresh: true })
              }
              if (isItemNotFoundError(error)) {
                if (onDeleteClosed) onDeleteClosed.call(this)
                wxApi.showToast({ title: '这条食材刚才已被用完或删除，已为你刷新', icon: 'none' })
                return this.loadItems({ forceRefresh: true })
              }
              wxApi.showToast({ title: '删除失败', icon: 'none' })
            })
        },
      })
    },

    showNotice(message, options = {}) {
      if (this.noticeTimer) clearTimeoutFn(this.noticeTimer)
      const undoConsumeVisible = options.undoConsume === true
      this.setData({
        noticeMessage: message,
        noticeDisplay: message,
        undoConsumeVisible,
        noticeTick: !this.data.noticeTick,
      })
      this.noticeTimer = setTimeoutFn(() => {
        this.lastConsumption = null
        this.lastConsumedFoodId = null
        this.setData({ noticeMessage: '', undoConsumeVisible: false })
      }, undoConsumeVisible ? 5000 : 2400)
    },
  }
}

module.exports = {
  ITEM_FORM_URL,
  SHARE_APP_INFO,
  buildConsumeMessage,
  buildStats,
  createInventoryPageMethods,
  getStatusBadgeText,
  isItemNotFoundError,
  resolveInventoryScope,
}
