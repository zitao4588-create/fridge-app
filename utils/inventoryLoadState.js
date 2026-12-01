const INVENTORY_VIEW_KEYS = Object.freeze({
  LOADING: 'loading',
  REFRESHING: 'refreshing',
  CACHE: 'cache',
  SUCCESS: 'success',
  EMPTY: 'empty',
  PERMISSION_REVOKED: 'permission-revoked',
  PERMISSION_UNVERIFIED: 'permission-unverified',
  ERROR_STALE: 'error-stale',
  ERROR: 'error',
})

const CONFIRMED_PERMISSION_STATES = Object.freeze(['personal', 'valid'])
const stateOf = (key, tone, title, detail, showCard, canRetry, retainSnapshot) => ({
  key, tone, title, detail, showCard, canRetry, retainSnapshot,
})

const buildEmptyState = () =>
  stateOf(INVENTORY_VIEW_KEYS.EMPTY, 'empty', '云端库存为空', '已完成读取，目前没有食材记录，可以从“加食材”开始。', true, false, true)

function buildInventoryLoadingState(hasSnapshot) {
  return hasSnapshot
    ? stateOf(INVENTORY_VIEW_KEYS.REFRESHING, 'info', '正在更新云端库存', '当前显示上次读取结果，更新完成前不代表云端最新状态。', true, false, true)
    : stateOf(INVENTORY_VIEW_KEYS.LOADING, 'info', '正在读取库存', '正在确认家庭权限并读取云端数据，请稍候。', true, false, false)
}

function buildInventoryResultState(result) {
  const items = (result && result.items) || []
  if (result && result.permissionState === 'revoked') {
    return stateOf(INVENTORY_VIEW_KEYS.PERMISSION_REVOKED, 'warning', '家庭权限已失效', '已隐藏旧家庭缓存并切换到个人库存，可重新检查或进入家庭页确认。', true, true, true)
  }
  if (result && result.source === 'cache') {
    if (CONFIRMED_PERMISSION_STATES.includes(result.permissionState)) {
      return items.length === 0
        ? buildEmptyState()
        : stateOf(INVENTORY_VIEW_KEYS.CACHE, 'info', '已显示最近读取的库存', '', false, false, true)
    }
    return stateOf(INVENTORY_VIEW_KEYS.CACHE, 'warning', '当前显示缓存数据', '这不是本次云端读取成功的结果；可下拉刷新或点击重新读取。', true, true, true)
  }
  return items.length === 0
    ? buildEmptyState()
    : stateOf(INVENTORY_VIEW_KEYS.SUCCESS, 'success', '云端库存已更新', '', false, false, true)
}

function buildInventoryErrorState(error, hasSnapshot) {
  const isFamilyAccessError = Boolean(
    error && (error.inventoryAccessUnverified ||
      ['NOT_IN_FAMILY', 'FAMILY_UNAVAILABLE', 'INVENTORY_SCOPE_CHANGED'].includes(error.code)),
  )
  if (isFamilyAccessError) {
    return stateOf(INVENTORY_VIEW_KEYS.PERMISSION_UNVERIFIED, 'error', '家庭权限暂时无法确认', '为避免越权，已隐藏库存数据。请检查网络后重新读取。', true, true, false)
  }
  return hasSnapshot
    ? stateOf(INVENTORY_VIEW_KEYS.ERROR_STALE, 'error', '云端更新失败', '下面保留上次读取结果，不代表云端最新状态。请检查网络后重试。', true, true, true)
    : stateOf(INVENTORY_VIEW_KEYS.ERROR, 'error', '库存读取失败', '没有可安全显示的库存数据，请检查网络后重新读取。', true, true, false)
}

module.exports = {
  INVENTORY_VIEW_KEYS,
  buildInventoryErrorState,
  buildInventoryLoadingState,
  buildInventoryResultState,
}
