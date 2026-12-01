const test = require('node:test')
const assert = require('node:assert/strict')
const { createPage, dsEvt, flushImmediate, readFile, valEvt } = require('./helpers/mpHarness')

const loadHomePage = (itemService, extra = {}) => createPage('pages/index/index.js', {
  requireMap: { '../../services/itemService': itemService, ...(extra.familyService ? { '../../services/familyService': extra.familyService } : {}) },
  wx: extra.wx,
  globals: extra.globals,
  getTabBar: extra.getTabBar,
})

function createService(consumption) {
  const calls = { consume: [], undo: [] }
  return {
    calls,
    consumeItem: async (id) => { calls.consume.push(id); return consumption },
    undoConsume: async (r) => { calls.undo.push(r) },
    getItemsLoadResult: async () => ({ items: [], source: 'cloud', permissionState: 'personal' }),
  }
}

function openDetail(page, food) {
  page.inventoryLoadRequestId = 1
  page.inventoryItems = [food]
  page.handleFoodTap(dsEvt({ id: food._id }))
}

test('记了数量：按钮语义是数量减 1，剩余数量取自服务返回值而不是本地旧值', async () => {
  const service = createService({ type: 'decrease', undoToken: 'event-1', quantityBefore: 5 })
  const page = loadHomePage(service)
  openDetail(page, { _id: 'milk', name: '牛奶', quantityTracked: true, quantity: 3 })
  assert.equal(page.data.foodDetailVisible, true)
  assert.match(page.data.selectedFood.consumeActionText, /数量减 1/)
  assert.doesNotMatch(page.data.selectedFood.consumeActionText, /[个盒瓶份]/)

  let sharedPathUsed = 0
  const orig = page.consumeFood
  page.consumeFood = function (target) { sharedPathUsed++; return orig.call(this, target) }
  page.handleDetailConsume()
  assert.equal(sharedPathUsed, 1)
  assert.equal(page.data.foodDetailVisible, false)
  assert.equal(page.data.selectedFood, null)
  await flushImmediate()
  assert.deepEqual(service.calls.consume, ['milk'])
  assert.equal(page.data.noticeMessage, '已用掉「牛奶」1，剩余 4')
  assert.equal(page.data.undoConsumeVisible, true)

  page.handleUndoConsume()
  await flushImmediate()
  assert.equal(service.calls.undo.length, 1)
  assert.equal(service.calls.undo[0].undoToken, 'event-1')
  assert.equal(page.data.noticeMessage, '已撤销本次库存变更')
})

test('个人库存：剩余数量来自服务扣减前刚读到的 item', async () => {
  const page = loadHomePage(createService({ type: 'decrease', item: { _id: 'egg', quantityTracked: true, quantity: 7 } }))
  openDetail(page, { _id: 'egg', name: '鸡蛋', quantityTracked: true, quantity: 2 })
  page.handleDetailConsume()
  await flushImmediate()
  assert.equal(page.data.noticeMessage, '已用掉「鸡蛋」1，剩余 6')
})

test('服务没返回可用数量时，不显示可能错误的剩余数字', async () => {
  const page = loadHomePage(createService({ type: 'decrease', undoToken: 'event-2' }))
  openDetail(page, { _id: 'yogurt', name: '酸奶', quantityTracked: true, quantity: 4 })
  page.handleDetailConsume()
  await flushImmediate()
  assert.equal(page.data.noticeMessage, '已用掉「酸奶」，数量减 1')
  assert.doesNotMatch(page.data.noticeMessage, /剩余/)
})

test('没记数量或只剩 1：按钮明确是用完移出', async () => {
  const page = loadHomePage(createService({ type: 'remove', undoToken: 'event-3' }))
  openDetail(page, { _id: 'tofu', name: '豆腐', quantityTracked: false, quantity: 1 })
  assert.match(page.data.selectedFood.consumeActionText, /用完/)
  assert.match(page.data.selectedFood.consumeActionText, /移出/)
  page.handleDetailConsume()
  await flushImmediate()
  assert.equal(page.data.noticeMessage, '已将「豆腐」移出库存')

  const last = loadHomePage(createService({ type: 'remove' }))
  openDetail(last, { _id: 'one', name: '最后一份', quantityTracked: true, quantity: 1 })
  assert.match(last.data.selectedFood.consumeActionText, /移出/)
})

test('消耗进行中或食材已不在当前库存时，详情按钮不重复提交', async () => {
  const service = createService({ type: 'remove' })
  const page = loadHomePage(service)
  openDetail(page, { _id: 'a', name: 'A' })
  page.data.consuming = true
  page.handleDetailConsume()
  assert.equal(page.data.foodDetailVisible, true)
  page.data.consuming = false
  page.inventoryItems = []
  page.handleDetailConsume()
  await flushImmediate()
  assert.equal(service.calls.consume.length, 0)
})

test('详情模板：用掉为主按钮，有可读屏的关闭入口，拖到餐盘手势仍保留', () => {
  const wxml = readFile('pages/index/index.wxml')
  const detail = wxml.slice(wxml.indexOf('<!-- 食品详情 -->'))
  assert.match(detail, /class="detail-btn primary[^"]*"[\s\S]*?bindtap="handleDetailConsume"/)
  assert.ok(detail.indexOf('handleDetailConsume') < detail.indexOf('handleEdit'))
  assert.match(detail, /class="detail-btn danger" bindtap="handleDelete"/)
  assert.match(detail, /bindtap="handleCloseFoodDetail" aria-role="button" aria-label="关闭详情"/)
  for (const pat of [/bindlongpress="handleFoodLongPress"/, /class="consume-tray/, /bindtap="handleZoneSummaryTap"/, /catchtap="handleListConsume"/, /bindtap="handleListRowTap"/]) {
    assert.match(wxml, pat)
  }
})

test('首页乐观锁透传与写失权清屏：updatedAt 透传、家庭失权立即清屏重验、ITEM_CHANGED 刷新库存', async () => {
  const calls = { consume: [], del: [], load: [], toasts: [] }
  let [failConsume, failUndo, failDel] = [null, null, null]
  let clearedBeforeReload = false
  const service = {
    consumeItem: async (...a) => { calls.consume.push(a); if (failConsume) throw failConsume; return { type: 'remove', undoToken: 'u-1' } },
    undoConsume: async () => { if (failUndo) throw failUndo },
    deleteItem: async (...a) => { calls.del.push(a); if (failDel) throw failDel },
    getItemsLoadResult: async (opts) => { calls.load.push({ kind: 'plain', opts }); return { items: [], source: 'cloud', permissionState: 'personal' } },
    getItemsWithFamilyAccessCheckResult: async (opts) => {
      clearedBeforeReload = page.data.inventoryHasSnapshot === false && page.inventoryItems.length === 0
      calls.load.push({ kind: 'verify', opts })
      return { items: [], source: 'cloud', permissionState: 'revoked' }
    },
  }
  const page = loadHomePage(service, { wx: { showToast: (o) => calls.toasts.push(o.title), showModal: (o) => o.success({ confirm: true }) } })
  const food = { _id: 'milk', name: '牛奶', updatedAt: 1700000001 }
  const arm = () => { page.inventoryItems = [food]; page.data.inventoryHasSnapshot = true; clearedBeforeReload = false }

  arm()
  await page.consumeFood(food)
  assert.deepEqual(calls.consume[0], ['milk', 1700000001])

  failConsume = Object.assign(new Error('changed'), { code: 'ITEM_CHANGED' })
  await page.consumeFood(food)
  assert.ok(calls.toasts.includes('数量或状态刚更新，已刷新最新库存'))
  assert.equal(calls.load.at(-1).opts.forceRefresh, true)

  failConsume = Object.assign(new Error('not in family'), { code: 'NOT_IN_FAMILY' })
  arm()
  await page.consumeFood(food)
  assert.equal(clearedBeforeReload, true)
  assert.equal(calls.load.at(-1).kind, 'verify')
  assert.equal(calls.load.at(-1).opts.verifyFamilyAccess, true)
  assert.equal(calls.load.at(-1).opts.forceRefresh, true)

  arm()
  page.lastConsumption = { undoToken: 'u-2' }
  failUndo = Object.assign(new Error('unavailable'), { code: 'FAMILY_UNAVAILABLE' })
  await page.handleUndoConsume()
  assert.equal(clearedBeforeReload, true)

  arm()
  failDel = Object.assign(new Error('unverified'), { inventoryAccessUnverified: true })
  page.confirmDelete('milk', '牛奶')
  await flushImmediate()
  assert.deepEqual(calls.del[0], ['milk', 1700000001])
  assert.equal(clearedBeforeReload, true)
})

test('首页分区统计筛选、搜索防抖预览、列表行详情与 tabBar 隐藏协同', async () => {
  const timers = []
  const tabStates = []
  const items = [
    { _id: 'a', name: '鲜牛奶', category: '乳制品', storageLocation: '冷藏', expireDate: '2020-01-01', quantityTracked: true, quantity: 2 },
    { _id: 'b', name: '全脂酸奶', category: '乳制品', storageLocation: '冷藏', expireDate: '2030-01-01', quantityTracked: false, quantity: 1 },
  ]
  const fakeFamily = { family: { id: 'fam-1', name: '暖暖一家', memberCount: 3 }, membership: { role: 'owner' } }
  let currentFamily = null
  let toastCount = 0
  const loadRes = async () => ({ items, source: 'cloud', permissionState: currentFamily ? 'valid' : 'personal' })
  const page = loadHomePage(
    { getItemsWithFamilyAccessCheckResult: loadRes, getItemsLoadResult: loadRes, consumeItem: async () => ({ type: 'decrease', quantityBefore: 2 }) },
    {
      familyService: { readCachedFamilyState: () => currentFamily },
      wx: { showToast: () => { toastCount += 1 } },
      globals: { setTimeout: (fn) => { timers.push(fn); return timers.length } },
      getTabBar: () => ({ setData: (p) => tabStates.push(p) }),
    },
  )

  await page.loadItems({ verifyFamilyAccess: true })
  assert.equal(page.data.familyEntry.mode, 'personal')
  assert.equal(page.data.familyEntry.badge, '私')
  assert.equal(page.data.familyEntry.title, '个人冰箱')

  currentFamily = fakeFamily
  await page.loadItems({ verifyFamilyAccess: true })
  assert.equal(page.data.familyEntry.mode, 'family')
  assert.equal(page.data.familyEntry.badge, '家')
  assert.equal(page.data.familyEntry.title, '暖暖一家')
  assert.match(page.data.familyEntry.subtitle, /3 人共同管理/)

  page.handleZoneSummaryTap(dsEvt({ zoneKey: 'cold', filter: 'overdue' }))
  assert.equal(page.data.listPanelVisible, true)
  assert.equal(page.data.listPanelGroups[0].items.length, 1)
  assert.equal(page.data.listPanelGroups[0].items[0]._id, 'a')
  assert.equal(tabStates.at(-1).hidden, true)

  page.handleListRowTap(dsEvt({ id: 'a' }))
  assert.equal(page.data.foodDetailVisible, true)
  page.handleCloseFoodDetail()
  assert.equal(page.data.foodDetailVisible, false)
  assert.equal(tabStates.at(-1).hidden, true)
  page.handleCloseListPanel()
  assert.equal(tabStates.at(-1).hidden, false)

  page.handleSearchConfirm()
  assert.equal(page.data.listPanelVisible, false)
  assert.equal(toastCount, 0)
  page.handleSearchInput(valEvt('牛奶'))
  timers.at(-1)()
  assert.equal(page.data.searchPreviewVisible, true)
  assert.equal(page.data.searchMatchCount, 1)
  assert.equal(page.data.searchPreviewItems[0].name, '鲜牛奶')
  page.handleSearchClear()
  assert.equal(page.data.searchPreviewVisible, false)
  assert.equal(page.data.searchKeyword, '')
})

test('首页样板批量添加：首笔失权不等余笔立即清屏，清屏必复位 starterSaving', async () => {
  const calls = { verify: 0, hideLoading: 0 }
  const resolvers = []
  let rejectFirst
  const service = {
    createItem: () => new Promise((res, rej) => { if (!rejectFirst) rejectFirst = rej; else resolvers.push(res) }),
    getItemsWithFamilyAccessCheckResult: async () => { calls.verify += 1; return { items: [], source: 'cloud', permissionState: 'revoked' } },
    getItemsLoadResult: async () => ({ items: [], source: 'cloud', permissionState: 'personal' }),
  }
  const page = loadHomePage(service, { wx: { hideLoading: () => { calls.hideLoading += 1 } } })
  await page.loadItems()
  assert.ok(page.data.starterFoods.length >= 2)
  page.handleStarterTap(dsEvt({ key: page.data.starterFoods[0].key }))
  page.handleStarterTap(dsEvt({ key: page.data.starterFoods[1].key }))

  page.handleStarterSave()
  assert.equal(page.data.starterSaving, true)
  rejectFirst(Object.assign(new Error('not in family'), { code: 'NOT_IN_FAMILY' }))
  await flushImmediate()
  await flushImmediate()
  assert.equal(page.data.starterSaving, false)
  assert.equal(calls.verify, 1)
  resolvers[0]()
  await flushImmediate()
  assert.equal(page.data.starterSaving, false)

  const pendingResolvers = []
  service.createItem = () => new Promise((r) => pendingResolvers.push(r))
  await page.loadItems()
  page.handleStarterTap(dsEvt({ key: page.data.starterFoods[0].key }))
  const hideBefore = calls.hideLoading
  page.handleStarterSave()
  assert.equal(page.data.starterSaving, true)
  page.clearInventorySnapshot()
  assert.equal(page.data.starterSaving, false)
  assert.equal(calls.hideLoading, hideBefore + 1)
  pendingResolvers[0]()
  await flushImmediate()
  assert.equal(page.data.starterSaving, false)
})

test('首页并发整件已被移除（NOT_FOUND/ITEM_NOT_FOUND）提示并强制刷新，家庭核权通过后按同家庭恢复抽屉', async () => {
  const toasts = []
  const loadOpts = []
  let familyState = { family: { id: 'fam-1', name: 'A家', memberCount: 2 }, membership: { role: 'owner' } }
  let permissionState = 'valid'
  let resolveVerify = null
  const items = [{ _id: 'milk', name: '牛奶', category: '乳制品', storageLocation: '冷藏', expireDate: '2030-01-01', updatedAt: 10 }]

  const page = loadHomePage({
    consumeItem: async () => { throw Object.assign(new Error('gone'), { code: 'NOT_FOUND' }) },
    deleteItem: async () => { throw Object.assign(new Error('gone'), { code: 'ITEM_NOT_FOUND' }) },
    getItemsLoadResult: async (opts) => { loadOpts.push(opts); return { items, source: 'cloud', permissionState } },
    getItemsWithFamilyAccessCheckResult: (opts) => {
      loadOpts.push(opts)
      if (resolveVerify === 'defer') return new Promise((r) => { resolveVerify = () => r({ items, source: 'cloud', permissionState }) })
      return Promise.resolve({ items, source: 'cloud', permissionState })
    },
  }, {
    familyService: { readCachedFamilyState: () => familyState },
    wx: { showToast: (o) => toasts.push(o.title), showModal: (o) => o.success({ confirm: true }) },
  })

  await page.loadItems({ verifyFamilyAccess: true })
  await page.consumeFood(page.inventoryItems[0])
  assert.equal(toasts.at(-1), '这条食材刚才已被用完或删除，已为你刷新')
  assert.equal(loadOpts.at(-1).forceRefresh, true)

  page.confirmDelete('milk', '牛奶')
  await flushImmediate()
  assert.equal(toasts.at(-1), '这条食材刚才已被用完或删除，已为你刷新')
  assert.equal(loadOpts.at(-1).forceRefresh, true)

  page.handleZoneSummaryTap(dsEvt({ zoneKey: 'cold', filter: 'all' }))
  assert.equal(page.data.listPanelVisible, true)
  page.handleListPanelScroll({ detail: { scrollTop: 240 } })
  resolveVerify = 'defer'
  page.onShow()
  assert.equal(page.data.inventoryHasSnapshot, false)
  assert.equal(page.data.listPanelVisible, false)
  assert.equal(page.data.listPanelScrollTop, 0)
  resolveVerify()
  await flushImmediate()
  await flushImmediate()
  assert.equal(page.data.listPanelVisible, true)
  assert.equal(page.data.listPanelTitle, '冷藏区')
  assert.equal(page.data.listPanelScrollTop, 240)

  resolveVerify = 'defer'
  page.onShow()
  familyState = { family: { id: 'fam-2', name: 'B家', memberCount: 2 }, membership: { role: 'editor' } }
  resolveVerify()
  await flushImmediate()
  await flushImmediate()
  assert.equal(page.data.listPanelVisible, false)
  assert.equal(page.data.listPanelScrollTop, 0)
})
