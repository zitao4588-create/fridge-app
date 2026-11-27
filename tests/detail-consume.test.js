const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { createRequire } = require('node:module')

const ROOT = path.resolve(__dirname, '..')

// 用替身加载首页：替换 itemService，计时器只记录不真正等待。
function loadHomePage(itemService, wx = {}) {
  const filename = path.join(ROOT, 'pages/index/index.js')
  const actualRequire = createRequire(filename)
  let definition
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    Page(page) { definition = page },
    require(name) {
      return name === '../../services/itemService' ? itemService : actualRequire(name)
    },
    wx: { showToast() {}, ...wx },
    setTimeout() { return 0 },
    clearTimeout() {},
  })
  return {
    ...definition,
    data: JSON.parse(JSON.stringify(definition.data)),
    setData(patch, done) { Object.assign(this.data, patch); if (done) done() },
  }
}

const flush = () => new Promise((resolve) => setImmediate(resolve))

function createService(consumption) {
  const calls = { consume: [], undo: [] }
  return {
    calls,
    consumeItem: async (id) => { calls.consume.push(id); return consumption },
    undoConsume: async (record) => { calls.undo.push(record) },
    getItemsLoadResult: async () => ({ items: [], source: 'cloud', permissionState: 'personal' }),
  }
}

function openDetail(page, food) {
  page.inventoryLoadRequestId = 1
  page.inventoryItems = [food]
  page.handleFoodTap({ currentTarget: { dataset: { id: food._id } } })
}

test('记了数量：按钮语义是数量减 1，剩余数量取自服务返回值而不是本地旧值', async () => {
  // 本地看到 3，但别人已经改成 5：服务事务内读到 quantityBefore = 5。
  const service = createService({ type: 'decrease', undoToken: 'event-1', quantityBefore: 5 })
  const page = loadHomePage(service)
  const food = { _id: 'milk', name: '牛奶', quantityTracked: true, quantity: 3 }
  openDetail(page, food)

  assert.equal(page.data.foodDetailVisible, true)
  assert.match(page.data.selectedFood.consumeActionText, /数量减 1/)
  assert.doesNotMatch(page.data.selectedFood.consumeActionText, /[个盒瓶份]/)

  let sharedPathUsed = 0
  const originalConsume = page.consumeFood
  page.consumeFood = function (target) { sharedPathUsed++; return originalConsume.call(this, target) }

  page.handleDetailConsume()
  assert.equal(sharedPathUsed, 1, '详情按钮必须走与拖到餐盘相同的 consumeFood')
  assert.equal(page.data.foodDetailVisible, false)
  assert.equal(page.data.selectedFood, null)
  await flush()

  assert.deepEqual(service.calls.consume, ['milk'])
  assert.equal(page.data.noticeMessage, '已用掉「牛奶」1，剩余 4')
  assert.equal(page.data.undoConsumeVisible, true)

  page.handleUndoConsume()
  await flush()
  assert.equal(service.calls.undo.length, 1)
  assert.equal(service.calls.undo[0].undoToken, 'event-1')
  assert.equal(page.data.noticeMessage, '已撤销本次库存变更')
})

test('个人库存：剩余数量来自服务扣减前刚读到的 item', async () => {
  const service = createService({
    type: 'decrease',
    item: { _id: 'egg', quantityTracked: true, quantity: 7 },
  })
  const page = loadHomePage(service)
  openDetail(page, { _id: 'egg', name: '鸡蛋', quantityTracked: true, quantity: 2 })
  page.handleDetailConsume()
  await flush()
  assert.equal(page.data.noticeMessage, '已用掉「鸡蛋」1，剩余 6')
})

test('服务没返回可用数量时，不显示可能错误的剩余数字', async () => {
  const service = createService({ type: 'decrease', undoToken: 'event-2' })
  const page = loadHomePage(service)
  openDetail(page, { _id: 'yogurt', name: '酸奶', quantityTracked: true, quantity: 4 })
  page.handleDetailConsume()
  await flush()
  assert.equal(page.data.noticeMessage, '已用掉「酸奶」，数量减 1')
  assert.doesNotMatch(page.data.noticeMessage, /剩余/)
})

test('没记数量或只剩 1：按钮明确是用完移出', async () => {
  const service = createService({ type: 'remove', undoToken: 'event-3' })
  const page = loadHomePage(service)
  openDetail(page, { _id: 'tofu', name: '豆腐', quantityTracked: false, quantity: 1 })
  assert.match(page.data.selectedFood.consumeActionText, /用完/)
  assert.match(page.data.selectedFood.consumeActionText, /移出/)

  page.handleDetailConsume()
  await flush()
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
  await flush()
  assert.equal(service.calls.consume.length, 0)
})

test('详情模板：用掉为主按钮，有可读屏的关闭入口，拖到餐盘手势仍保留', () => {
  const wxml = fs.readFileSync(path.join(ROOT, 'pages/index/index.wxml'), 'utf8')
  const detail = wxml.slice(wxml.indexOf('<!-- 食品详情 -->'))
  assert.match(detail, /class="detail-btn primary[^"]*"[\s\S]*?bindtap="handleDetailConsume"/)
  assert.ok(
    detail.indexOf('handleDetailConsume') < detail.indexOf('handleEdit'),
    '用掉应排在编辑之前',
  )
  assert.match(detail, /class="detail-btn danger" bindtap="handleDelete"/)
  assert.match(detail, /bindtap="handleCloseFoodDetail" aria-role="button" aria-label="关闭详情"/)
  assert.match(wxml, /bindlongpress="handleFoodLongPress"/)
  assert.match(wxml, /class="consume-tray/)
  assert.match(wxml, /bindtap="handleZoneSummaryTap"/)
  assert.match(wxml, /catchtap="handleListConsume"/)
  assert.match(wxml, /bindtap="handleListRowTap"/)
})

test('首页乐观锁透传与写失权清屏：updatedAt 透传、家庭失权立即清屏重验、ITEM_CHANGED 刷新库存', async () => {
  const calls = { consume: [], del: [], load: [], toasts: [] }
  let failConsumeWith = null
  let failUndoWith = null
  let failDeleteWith = null

  const service = {
    consumeItem: async (...args) => {
      calls.consume.push(args)
      if (failConsumeWith) throw failConsumeWith
      return { type: 'remove', undoToken: 'u-1' }
    },
    undoConsume: async () => {
      if (failUndoWith) throw failUndoWith
    },
    deleteItem: async (...args) => {
      calls.del.push(args)
      if (failDeleteWith) throw failDeleteWith
    },
    getItemsLoadResult: async (opts) => {
      calls.load.push({ kind: 'plain', opts })
      return { items: [], source: 'cloud', permissionState: 'personal' }
    },
    getItemsWithFamilyAccessCheckResult: async (opts) => {
      calls.load.push({ kind: 'verify', opts })
      return { items: [], source: 'cloud', permissionState: 'revoked' }
    },
  }

  const page = loadHomePage(service, {
    showToast(opts) { calls.toasts.push(opts.title) },
    showLoading() {},
    hideLoading() {},
    showModal(opts) { opts.success({ confirm: true }) },
  })
  const food = { _id: 'milk', name: '牛奶', updatedAt: 1700000001 }
  page.inventoryItems = [food]
  page.data.inventoryHasSnapshot = true

  // 1. 透传 updatedAt
  await page.consumeFood(food)
  assert.deepEqual(calls.consume[0], ['milk', 1700000001])

  // 2. ITEM_CHANGED 提示并 forceRefresh
  failConsumeWith = Object.assign(new Error('changed'), { code: 'ITEM_CHANGED' })
  await page.consumeFood(food)
  assert.ok(calls.toasts.includes('数量或状态刚更新，已刷新最新库存'))
  assert.equal(calls.load.at(-1).opts.forceRefresh, true)

  // 3. 家庭写失权（consume）立即清屏并 verifyFamilyAccess + forceRefresh
  failConsumeWith = Object.assign(new Error('not in family'), { code: 'NOT_IN_FAMILY' })
  page.inventoryItems = [food]
  page.data.inventoryHasSnapshot = true
  let clearedBeforeReload = false
  const origVerify = service.getItemsWithFamilyAccessCheckResult
  service.getItemsWithFamilyAccessCheckResult = async (opts) => {
    clearedBeforeReload = page.data.inventoryHasSnapshot === false && page.inventoryItems.length === 0
    return origVerify(opts)
  }
  await page.consumeFood(food)
  assert.equal(clearedBeforeReload, true, '写失权后必须立即清屏再重验权限')
  assert.equal(calls.load.at(-1).kind, 'verify')
  assert.equal(calls.load.at(-1).opts.verifyFamilyAccess, true)
  assert.equal(calls.load.at(-1).opts.forceRefresh, true)

  // 4. 撤销失权同样清屏
  page.inventoryItems = [food]
  page.data.inventoryHasSnapshot = true
  page.lastConsumption = { undoToken: 'u-2' }
  failUndoWith = Object.assign(new Error('unavailable'), { code: 'FAMILY_UNAVAILABLE' })
  clearedBeforeReload = false
  await page.handleUndoConsume()
  assert.equal(clearedBeforeReload, true)

  // 5. 删除透传 updatedAt 且失权清屏
  page.inventoryItems = [food]
  page.data.inventoryHasSnapshot = true
  failDeleteWith = Object.assign(new Error('unverified'), { inventoryAccessUnverified: true })
  clearedBeforeReload = false
  page.confirmDelete('milk', '牛奶')
  await flush()
  assert.deepEqual(calls.del[0], ['milk', 1700000001])
  assert.equal(clearedBeforeReload, true)
})

test('首页分区统计筛选、搜索防抖预览、列表行详情与 tabBar 隐藏协同', async () => {
  const timers = []
  const tabStates = []
  const filename = path.join(ROOT, 'pages/index/index.js')
  const actualRequire = createRequire(filename)
  let definition
  const items = [
    { _id: 'a', name: '鲜牛奶', category: '乳制品', storageLocation: '冷藏', expireDate: '2020-01-01', quantityTracked: true, quantity: 2 },
    { _id: 'b', name: '全脂酸奶', category: '乳制品', storageLocation: '冷藏', expireDate: '2030-01-01', quantityTracked: false, quantity: 1 },
  ]
  const fakeFamilyState = { family: { id: 'fam-1', name: '暖暖一家', memberCount: 3 }, membership: { role: 'owner' } }
  let currentFamily = null
  let toastCount = 0

  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    Page(page) { definition = page },
    require(name) {
      if (name === '../../services/itemService') {
        return {
          getItemsWithFamilyAccessCheckResult: async () => ({
            items,
            source: 'cloud',
            permissionState: currentFamily ? 'valid' : 'personal',
          }),
          getItemsLoadResult: async () => ({
            items,
            source: 'cloud',
            permissionState: currentFamily ? 'valid' : 'personal',
          }),
          consumeItem: async () => ({ type: 'decrease', quantityBefore: 2 }),
        }
      }
      if (name === '../../services/familyService') {
        return { readCachedFamilyState: () => currentFamily }
      }
      return actualRequire(name)
    },
    wx: { showToast() { toastCount += 1 }, vibrateShort() {} },
    setTimeout(fn) { timers.push(fn); return timers.length },
    clearTimeout() {},
  })

  const page = {
    ...definition,
    data: JSON.parse(JSON.stringify(definition.data)),
    setData(patch) { Object.assign(this.data, patch) },
    getTabBar() { return { setData(p) { tabStates.push(p) } } },
  }

  // 个人归属展示
  await page.loadItems({ verifyFamilyAccess: true })
  assert.equal(page.data.familyEntry.mode, 'personal')
  assert.equal(page.data.familyEntry.badge, '私')
  assert.equal(page.data.familyEntry.title, '个人冰箱')

  // 家庭归属展示
  currentFamily = fakeFamilyState
  await page.loadItems({ verifyFamilyAccess: true })
  assert.equal(page.data.familyEntry.mode, 'family')
  assert.equal(page.data.familyEntry.badge, '家')
  assert.equal(page.data.familyEntry.title, '暖暖一家')
  assert.match(page.data.familyEntry.subtitle, /3 人共同管理/)

  // 分区过期筛选抽屉 + 点击行开详情 + 关闭详情时保留 tabBar 隐藏
  page.handleZoneSummaryTap({ currentTarget: { dataset: { zoneKey: 'cold', filter: 'overdue' } } })
  assert.equal(page.data.listPanelVisible, true)
  assert.equal(page.data.listPanelGroups[0].items.length, 1)
  assert.equal(page.data.listPanelGroups[0].items[0]._id, 'a')
  assert.equal(tabStates.at(-1).hidden, true)

  page.handleListRowTap({ currentTarget: { dataset: { id: 'a' } } })
  assert.equal(page.data.foodDetailVisible, true)
  page.handleCloseFoodDetail()
  assert.equal(page.data.foodDetailVisible, false)
  assert.equal(tabStates.at(-1).hidden, true, '列表抽屉仍开启时关闭详情不得露出 tabBar')

  page.handleCloseListPanel()
  assert.equal(tabStates.at(-1).hidden, false)

  // 搜索防抖实时预览与空词温和忽略
  page.handleSearchConfirm()
  assert.equal(page.data.listPanelVisible, false)
  assert.equal(toastCount, 0)

  page.handleSearchInput({ detail: { value: '牛奶' } })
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
    createItem: () => new Promise((resolve, reject) => {
      if (!rejectFirst) {
        rejectFirst = reject
      } else {
        resolvers.push(resolve)
      }
    }),
    getItemsWithFamilyAccessCheckResult: async () => {
      calls.verify += 1
      return { items: [], source: 'cloud', permissionState: 'revoked' }
    },
    getItemsLoadResult: async () => ({ items: [], source: 'cloud', permissionState: 'personal' }),
  }

  const page = loadHomePage(service, {
    showLoading() {},
    hideLoading() { calls.hideLoading += 1 },
  })
  await page.loadItems()
  assert.ok(page.data.starterFoods.length >= 2)
  page.handleStarterTap({ currentTarget: { dataset: { key: page.data.starterFoods[0].key } } })
  page.handleStarterTap({ currentTarget: { dataset: { key: page.data.starterFoods[1].key } } })

  // 发起两笔批量添加：第 1 笔立刻失权，第 2 笔仍挂起
  page.handleStarterSave()
  assert.equal(page.data.starterSaving, true)

  rejectFirst(Object.assign(new Error('not in family'), { code: 'NOT_IN_FAMILY' }))
  await flush()
  await flush()

  assert.equal(page.data.starterSaving, false, '首笔失权须立即复位 starterSaving')
  assert.equal(calls.verify, 1, '首笔失权须立即触发权限重验而不等第 2 笔')

  // 挂起的第 2 笔迟到返回，不得污染状态或二次刷新
  resolvers[0]()
  await flush()
  assert.equal(page.data.starterSaving, false)

  // 正常批量添加中途遇清屏，starterSaving 复位且必须同步关闭原生 showLoading
  const pendingResolvers = []
  service.createItem = () => new Promise((resolve) => pendingResolvers.push(resolve))
  await page.loadItems()
  page.handleStarterTap({ currentTarget: { dataset: { key: page.data.starterFoods[0].key } } })
  const hideBeforeClear = calls.hideLoading
  page.handleStarterSave()
  assert.equal(page.data.starterSaving, true)
  page.clearInventorySnapshot()
  assert.equal(page.data.starterSaving, false, 'clearInventorySnapshot 必须复位 starterSaving')
  assert.equal(calls.hideLoading, hideBeforeClear + 1, '清屏时必须同步关闭样板添加的原生 showLoading')
  pendingResolvers[0]()
  await flush()
  assert.equal(page.data.starterSaving, false)
})

test('首页并发整件已被移除（NOT_FOUND/ITEM_NOT_FOUND）提示并强制刷新，家庭核权通过后按同家庭恢复抽屉', async () => {
  const toasts = []
  const loadOpts = []
  let familyState = { family: { id: 'fam-1', name: 'A家', memberCount: 2 }, membership: { role: 'owner' } }
  let permissionState = 'valid'
  let resolveVerify = null
  const items = [
    { _id: 'milk', name: '牛奶', category: '乳制品', storageLocation: '冷藏', expireDate: '2030-01-01', updatedAt: 10 },
  ]

  const filename = path.join(ROOT, 'pages/index/index.js')
  const actualRequire = createRequire(filename)
  let definition
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    Page(p) { definition = p },
    require(name) {
      if (name === '../../services/familyService') {
        return { readCachedFamilyState: () => familyState }
      }
      if (name === '../../services/itemService') {
        return {
          consumeItem: async () => { throw Object.assign(new Error('gone'), { code: 'NOT_FOUND' }) },
          deleteItem: async () => { throw Object.assign(new Error('gone'), { code: 'ITEM_NOT_FOUND' }) },
          getItemsLoadResult: async (opts) => {
            loadOpts.push(opts)
            return { items, source: 'cloud', permissionState }
          },
          getItemsWithFamilyAccessCheckResult: (opts) => {
            loadOpts.push(opts)
            if (resolveVerify === 'defer') {
              return new Promise((resolve) => {
                resolveVerify = () => resolve({ items, source: 'cloud', permissionState })
              })
            }
            return Promise.resolve({ items, source: 'cloud', permissionState })
          },
        }
      }
      return actualRequire(name)
    },
    wx: {
      showToast(opts) { toasts.push(opts.title) },
      showLoading() {},
      hideLoading() {},
      showModal(opts) { opts.success({ confirm: true }) },
    },
    setTimeout() { return 0 },
    clearTimeout() {},
  })

  const page = {
    ...definition,
    data: JSON.parse(JSON.stringify(definition.data)),
    setData(patch) { Object.assign(this.data, patch) },
  }

  // 1. NOT_FOUND / ITEM_NOT_FOUND 提示并强制刷新
  await page.loadItems({ verifyFamilyAccess: true })
  await page.consumeFood(page.inventoryItems[0])
  assert.equal(toasts.at(-1), '这条食材刚才已被用完或删除，已为你刷新')
  assert.equal(loadOpts.at(-1).forceRefresh, true)

  page.confirmDelete('milk', '牛奶')
  await flush()
  assert.equal(toasts.at(-1), '这条食材刚才已被用完或删除，已为你刷新')
  assert.equal(loadOpts.at(-1).forceRefresh, true)

  // 2. 家庭态打开分区抽屉并滚动 -> onShow 核权期间清屏 -> 同 fam-1 核权通过自动恢复抽屉与滚动位置
  page.handleZoneSummaryTap({ currentTarget: { dataset: { zoneKey: 'cold', filter: 'all' } } })
  assert.equal(page.data.listPanelVisible, true)
  page.handleListPanelScroll({ detail: { scrollTop: 240 } })

  resolveVerify = 'defer'
  page.onShow()
  assert.equal(page.data.inventoryHasSnapshot, false, '家庭态核权期间必须同步清屏')
  assert.equal(page.data.listPanelVisible, false, '核权期间抽屉必须同步收起')
  assert.equal(page.data.listPanelScrollTop, 0)
  resolveVerify()
  await flush()
  await flush()
  assert.equal(page.data.listPanelVisible, true, '同一家庭核权通过后应自动恢复原筛选抽屉')
  assert.equal(page.data.listPanelTitle, '冷藏区')
  assert.equal(page.data.listPanelScrollTop, 240, '同家庭恢复抽屉应同步恢复原滚动位置')

  // 3. 切换为不同家庭 fam-2 时绝不恢复旧家庭抽屉
  resolveVerify = 'defer'
  page.onShow()
  familyState = { family: { id: 'fam-2', name: 'B家', memberCount: 2 }, membership: { role: 'editor' } }
  resolveVerify()
  await flush()
  await flush()
  assert.equal(page.data.listPanelVisible, false, '切换家庭后不得恢复旧抽屉')
  assert.equal(page.data.listPanelScrollTop, 0)
})
