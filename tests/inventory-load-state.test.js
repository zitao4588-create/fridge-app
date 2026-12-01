const assert = require('assert')
const fs = require('fs')
const path = require('path')
const {
  INVENTORY_VIEW_KEYS,
  buildInventoryErrorState,
  buildInventoryLoadingState,
  buildInventoryResultState,
} = require('../utils/inventoryLoadState')

const loading = buildInventoryLoadingState(false)
assert.strictEqual(loading.key, INVENTORY_VIEW_KEYS.LOADING)
assert.strictEqual(loading.retainSnapshot, false)

const refreshing = buildInventoryLoadingState(true)
assert.strictEqual(refreshing.key, INVENTORY_VIEW_KEYS.REFRESHING)
assert.strictEqual(refreshing.retainSnapshot, true)

const cache = buildInventoryResultState({
  items: [{ _id: 'cached-item' }],
  source: 'cache',
  permissionState: 'personal',
})
assert.strictEqual(cache.key, INVENTORY_VIEW_KEYS.CACHE)
// 新鲜缓存且权限已确认：正常切换不显示醒目提示，也不需要「重新读取」。
assert.strictEqual(cache.showCard, false)
assert.strictEqual(cache.canRetry, false)
assert.strictEqual(cache.retainSnapshot, true)

const familyCache = buildInventoryResultState({
  items: [{ _id: 'cached-family-item' }],
  source: 'cache',
  permissionState: 'valid',
})
assert.strictEqual(familyCache.key, INVENTORY_VIEW_KEYS.CACHE)
assert.strictEqual(familyCache.showCard, false)

const emptyCache = buildInventoryResultState({
  items: [],
  source: 'cache',
  permissionState: 'personal',
})
assert.strictEqual(emptyCache.key, INVENTORY_VIEW_KEYS.EMPTY)

// 权限状态缺失的缓存不能静默当成最新结果。
const unknownCache = buildInventoryResultState({
  items: [{ _id: 'cached-item' }],
  source: 'cache',
})
assert.strictEqual(unknownCache.key, INVENTORY_VIEW_KEYS.CACHE)
assert.strictEqual(unknownCache.showCard, true)
assert.strictEqual(unknownCache.canRetry, true)

// 家庭权限失效优先于缓存来源。
const revokedCache = buildInventoryResultState({
  items: [{ _id: 'cached-item' }],
  source: 'cache',
  permissionState: 'revoked',
})
assert.strictEqual(revokedCache.key, INVENTORY_VIEW_KEYS.PERMISSION_REVOKED)
assert.strictEqual(revokedCache.showCard, true)

const success = buildInventoryResultState({
  items: [{ _id: 'cloud-item' }],
  source: 'cloud',
  permissionState: 'valid',
})
assert.strictEqual(success.key, INVENTORY_VIEW_KEYS.SUCCESS)
assert.strictEqual(success.showCard, false)

const empty = buildInventoryResultState({
  items: [],
  source: 'cloud',
  permissionState: 'personal',
})
assert.strictEqual(empty.key, INVENTORY_VIEW_KEYS.EMPTY)

const revoked = buildInventoryResultState({
  items: [],
  source: 'cloud',
  permissionState: 'revoked',
})
assert.strictEqual(revoked.key, INVENTORY_VIEW_KEYS.PERMISSION_REVOKED)
assert.match(revoked.title, /家庭权限已失效/)

const permissionError = new Error('request timeout')
permissionError.inventoryAccessUnverified = true
const permissionUnverified = buildInventoryErrorState(permissionError, true)
assert.strictEqual(
  permissionUnverified.key,
  INVENTORY_VIEW_KEYS.PERMISSION_UNVERIFIED,
)
assert.strictEqual(permissionUnverified.retainSnapshot, false)

for (const code of ['NOT_IN_FAMILY', 'FAMILY_UNAVAILABLE', 'INVENTORY_SCOPE_CHANGED']) {
  const scopeError = new Error('scope error')
  scopeError.code = code
  const state = buildInventoryErrorState(scopeError, true)
  assert.strictEqual(state.key, INVENTORY_VIEW_KEYS.PERMISSION_UNVERIFIED)
  assert.strictEqual(state.retainSnapshot, false)
}

const stale = buildInventoryErrorState(new Error('network failed'), true)
assert.strictEqual(stale.key, INVENTORY_VIEW_KEYS.ERROR_STALE)
assert.strictEqual(stale.retainSnapshot, true)
// 真正读取失败、只能展示旧数据时才显示提示和「重新读取」。
assert.strictEqual(stale.showCard, true)
assert.strictEqual(stale.canRetry, true)

const error = buildInventoryErrorState(new Error('network failed'), false)
assert.strictEqual(error.key, INVENTORY_VIEW_KEYS.ERROR)

const root = path.join(__dirname, '..')
const indexPage = fs.readFileSync(path.join(root, 'pages/index/index.js'), 'utf8')
const calendarPage = fs.readFileSync(
  path.join(root, 'pages/calendar/calendar.js'),
  'utf8',
)
const baseController = fs.readFileSync(
  path.join(root, 'utils/inventoryPageBase.js'),
  'utf8',
)
const indexTemplate = fs.readFileSync(
  path.join(root, 'pages/index/index.wxml'),
  'utf8',
)
const calendarTemplate = fs.readFileSync(
  path.join(root, 'pages/calendar/calendar.wxml'),
  'utf8',
)

assert.match(indexPage, /createInventoryPageMethods\(/)
assert.match(calendarPage, /createInventoryPageMethods\(/)
assert.match(indexPage, /Page\(\{[\s\S]*?\.\.\.sharedMethods\b/)
assert.match(calendarPage, /Page\(\{[\s\S]*?\.\.\.sharedMethods\b/)
assert.match(baseController, /getItemsWithFamilyAccessCheckResult\(options\)/)
assert.match(indexPage, /handleInventoryRetry\(\)/)
assert.match(calendarPage, /handleInventoryRetry\(\)/)
assert.match(indexTemplate, /wx:if="{{inventoryHasSnapshot}}"/)
assert.match(calendarTemplate, /<block wx:if="{{inventoryHasSnapshot}}">/)
assert.match(indexTemplate, /bindtap="handleInventoryRetry"/)
assert.match(calendarTemplate, /bindtap="handleInventoryRetry"/)

console.log('inventory-load-state: load, cache, permission and error state checks passed')
