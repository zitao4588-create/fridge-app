const familyService = require('../../services/familyService')
const itemService = require('../../services/itemService')

function scopeOf(state) {
  return state && state.family ? `family:${state.family.id}` : 'personal'
}

function buildScopeText(inventoryLabel, itemCount) {
  if (!inventoryLabel) return ''
  return typeof itemCount === 'number'
    ? `${inventoryLabel} · 共 ${itemCount} 项`
    : inventoryLabel
}

Page({
  data: {
    loading: true,
    clearing: false,
    canClear: false,
    isFamily: false,
    scopeError: false,
    itemCount: null,
    inventoryLabel: '',
    inventoryScopeText: '',
    clearWarningText: '',
    emptyHint: '',
    message: '',
  },

  onShow() {
    return this.loadScope()
  },

  loadScope() {
    const seq = (this.loadScopeSeq || 0) + 1
    this.loadScopeSeq = seq
    this.setData({
      loading: true,
      canClear: false,
      isFamily: false,
      scopeError: false,
      itemCount: null,
      inventoryScopeText: '',
      clearWarningText: '',
      emptyHint: '',
      message: '',
    })
    return familyService.refreshFamilyState()
      .then((state) => {
        if (seq !== this.loadScopeSeq) return
        const expectedScope = scopeOf(state)
        const isFamily = Boolean(state && state.family)
        const expectedPermission = isFamily ? 'valid' : 'personal'
        const hasPermission = !state || (state.membership && state.membership.role === 'owner')
        const inventoryLabel = isFamily ? '当前家庭库存' : '当前个人库存'
        const clearWarningText = isFamily
          ? '清空后无法恢复，将同时清空所有家庭成员看到的食材；不会退出或解散家庭。'
          : '清空后无法恢复，将删除你个人冰箱里的全部食材。'

        // 缺少读取接口时默认收起危险清空入口，避免数量未知时盲目放行
        if (!itemService || typeof itemService.getItemsLoadResult !== 'function') {
          this.inventoryScope = ''
          this.setData({
            loading: false,
            canClear: false,
            isFamily: false,
            scopeError: true,
            itemCount: null,
            inventoryLabel: '',
            inventoryScopeText: '',
            clearWarningText: '',
            emptyHint: '',
            message: '暂时无法确认当前库存数量与归属，请重新读取后再操作。',
          })
          return
        }

        return itemService.getItemsLoadResult({ forceRefresh: true })
          .then((res) => {
            if (seq !== this.loadScopeSeq) return
            if (!res || !Array.isArray(res.items)) {
              this.inventoryScope = ''
              this.setData({
                loading: false,
                canClear: false,
                isFamily: false,
                scopeError: true,
                itemCount: null,
                inventoryLabel: '',
                inventoryScopeText: '',
                clearWarningText: '',
                emptyHint: '',
                message: '暂时无法确认当前库存数量，请重新读取后再操作。',
              })
              return
            }

            if (res.scope !== expectedScope || res.permissionState !== expectedPermission) {
              this.inventoryScope = ''
              const revoked = res.permissionState === 'revoked'
              this.setData({
                loading: false,
                canClear: false,
                isFamily: false,
                scopeError: true,
                itemCount: null,
                inventoryLabel: '',
                inventoryScopeText: '',
                clearWarningText: '',
                emptyHint: '',
                message: revoked
                  ? '家庭库存权限刚刚发生变化，已暂停清空。请点击「重新读取」确认最新库存归属。'
                  : '库存归属刚刚发生变化，已暂停清空。请点击「重新读取」确认最新归属。',
              })
              return
            }

            const itemCount = res.items.length
            const isEmpty = itemCount === 0
            this.inventoryScope = expectedScope
            this.setData({
              loading: false,
              isFamily,
              scopeError: false,
              itemCount,
              canClear: Boolean(hasPermission) && !isEmpty,
              inventoryLabel,
              inventoryScopeText: buildScopeText(inventoryLabel, itemCount),
              clearWarningText,
              emptyHint: hasPermission && isEmpty ? '当前库存已经是空的，无需清空' : '',
              message: hasPermission ? '' : '只有家庭创建者可以清空家庭库存。',
            })
          })
          .catch(() => {
            if (seq !== this.loadScopeSeq) return
            this.inventoryScope = ''
            this.setData({
              loading: false,
              canClear: false,
              isFamily: false,
              scopeError: true,
              itemCount: null,
              inventoryLabel: '',
              inventoryScopeText: '',
              clearWarningText: '',
              emptyHint: '',
              message: '暂时无法确认当前库存数量与归属，请重新读取后再操作。',
            })
          })
      })
      .catch(() => {
        if (seq !== this.loadScopeSeq) return
        this.inventoryScope = ''
        this.setData({
          loading: false,
          canClear: false,
          isFamily: false,
          scopeError: true,
          itemCount: null,
          inventoryLabel: '',
          inventoryScopeText: '',
          clearWarningText: '',
          emptyHint: '',
          message: '暂时无法确认库存权限，请重试。',
        })
      })
  },

  handleRetry() {
    return this.loadScope()
  },

  handleClearAll() {
    if (this.data.loading || this.data.clearing || !this.data.canClear) return
    const confirmedScope = this.inventoryScope
    if (!confirmedScope) return
    const modalContent = this.data.isFamily
      ? '将同时清空所有家庭成员看到的食材，无法恢复；不会退出或解散家庭。确定继续？'
      : '将删除你个人冰箱里的全部食材，无法恢复。确定继续？'
    wx.showModal({
      title: `清空${this.data.inventoryLabel}`,
      content: modalContent,
      confirmText: '清空',
      confirmColor: '#c94238',
      success: (result) => {
        if (!result.confirm || this.data.clearing) return
        this.setData({ clearing: true, message: '' })
        return familyService.refreshFamilyState()
          .then((state) => {
            if (
              !confirmedScope ||
              scopeOf(state) !== confirmedScope ||
              (state && (!state.membership || state.membership.role !== 'owner'))
            ) {
              throw new Error('库存归属或权限已变化，请返回后重新确认。')
            }
            return itemService.clearItems(confirmedScope)
          })
          .then(() => {
            this.setData({
              itemCount: 0,
              canClear: false,
              scopeError: false,
              inventoryScopeText: buildScopeText(this.data.inventoryLabel, 0),
              emptyHint: '当前库存已经是空的，无需清空',
              message: '',
            })
            wx.showToast({ title: '已清空', icon: 'success' })
          })
          .catch((error) => {
            this.inventoryScope = ''
            this.setData({
              canClear: false,
              itemCount: null,
              scopeError: true,
              inventoryScopeText: '',
              emptyHint: '',
              message: error.message || '清空未完成，请重新读取后检查库存。',
            })
          })
          .finally(() => this.setData({ clearing: false }))
      },
    })
  },
})
