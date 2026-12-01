const test = require('node:test')
const assert = require('node:assert/strict')
const { createPage, dsEvt, flushImmediate } = require('./helpers/mpHarness')

const CAL_INIT = { year: 2026, monthIndex: 10, selectedDate: '2026-11-15' }
const ITEMS = [{ _id: 'a', name: '牛奶', expireDate: '2026-11-20', storageLocation: '冷藏' }]

function loadPage(relative, itemService, { familyService, wx, onSetData, stubReminder = true } = {}) {
  return createPage(relative, {
    requireMap: {
      '../../services/itemService': itemService,
      ...(stubReminder ? { '../../services/reminderService': { getCalendarEvents: () => ({}) } } : {}),
      ...(familyService ? { '../../services/familyService': familyService } : {}),
    },
    wx,
    initData: CAL_INIT,
    onSetData,
  })
}

const serviceWith = (verifyResult, plainResult) => ({
  getItemsWithFamilyAccessCheckResult: () => verifyResult(),
  getItemsLoadResult: () => (plainResult || verifyResult)(),
})

function makeConcurrentRaceService(extra = {}) {
  let rejectInflightRefresh = null
  let rejectVerifyRetry = null
  let resolvePendingConsume = null
  let verifyCalls = 0
  const service = {
    getItemsWithFamilyAccessCheckResult: (opts) => {
      verifyCalls += 1
      if (opts && opts.forceRefresh) return new Promise((_r, rej) => { rejectVerifyRetry = rej })
      return Promise.resolve({ items: ITEMS, source: 'cloud', permissionState: 'valid', scope: 'family:fam-a', ...(extra.initialResult || {}) })
    },
    getItemsLoadResult: extra.getItemsLoadResult || (() => new Promise((_r, rej) => { rejectInflightRefresh = rej })),
    consumeItem: () => new Promise((r) => { resolvePendingConsume = () => r({ type: 'remove', undoToken: 'u-race' }) }),
    ...extra.overrides,
  }
  return {
    service,
    get verifyCalls() { return verifyCalls },
    rejectRefresh: (e) => rejectInflightRefresh(e),
    rejectRetry: (e) => rejectVerifyRetry(e),
    finishConsume: () => resolvePendingConsume(),
  }
}

for (const page of ['pages/calendar/calendar.js', 'pages/index/index.js']) {
  const label = page.includes('calendar') ? '日历' : '首页'

  test(`${label}：新鲜缓存（权限已确认）正常切换不显示醒目提示`, async () => {
    for (const permissionState of ['personal', 'valid']) {
      const view = loadPage(page, serviceWith(async () => ({ items: ITEMS, source: 'cache', permissionState })))
      await view.loadItems({ verifyFamilyAccess: true })
      assert.equal(view.data.inventoryView.key, 'cache')
      assert.equal(view.data.inventoryView.showCard, false)
      assert.equal(view.data.inventoryView.canRetry, false)
      assert.equal(view.data.inventoryHasSnapshot, true)
    }
  })

  test(`${label}：真正读取失败只能显示旧数据时，才显示提示和重新读取`, async () => {
    let fail = false
    const view = loadPage(page, serviceWith(async () => {
      if (fail) throw new Error('network failed')
      return { items: ITEMS, source: 'cloud', permissionState: 'personal' }
    }))
    await view.loadItems({ verifyFamilyAccess: true })
    assert.equal(view.data.inventoryView.showCard, false)
    fail = true
    await view.loadItems()
    assert.equal(view.data.inventoryView.key, 'error-stale')
    assert.equal(view.data.inventoryView.showCard, true)
    assert.equal(view.data.inventoryView.canRetry, true)
    assert.equal(view.data.inventoryHasSnapshot, true)
  })

  test(`${label}：家庭权限无法确认时不展示旧的家庭数据`, async () => {
    let unverified = false
    const view = loadPage(page, serviceWith(async () => {
      if (unverified) throw Object.assign(new Error('timeout'), { inventoryAccessUnverified: true })
      return { items: ITEMS, source: 'cache', permissionState: 'valid' }
    }))
    await view.loadItems({ verifyFamilyAccess: true })
    unverified = true
    await view.loadItems({ verifyFamilyAccess: true })
    assert.equal(view.data.inventoryView.key, 'permission-unverified')
    assert.equal(view.data.inventoryView.showCard, true)
    assert.equal(view.data.inventoryHasSnapshot, false)
    assert.equal(view.inventoryItems.length, 0)
  })

  test(`${label}：家庭权限已失效时显示提示`, async () => {
    const view = loadPage(page, serviceWith(async () => ({ items: [], source: 'cache', permissionState: 'revoked' })))
    await view.loadItems({ verifyFamilyAccess: true })
    assert.equal(view.data.inventoryView.key, 'permission-revoked')
    assert.equal(view.data.inventoryView.showCard, true)
  })

  test(`${label}：个人态切 Tab 静默核权不闪骨架屏，但核权失败仍立即清屏`, async () => {
    let resolveSecond
    let count = 0
    const view = loadPage(page, serviceWith(() => (++count === 1
      ? Promise.resolve({ items: ITEMS, source: 'cloud', permissionState: 'personal' })
      : new Promise((resolve, reject) => { resolveSecond = { resolve, reject } }))))
    await view.loadItems({ verifyFamilyAccess: true })
    assert.equal(view.snapshotScope, 'personal')
    assert.equal(view.data.inventoryHasSnapshot, true)
    const secondLoad = view.loadItems({ verifyFamilyAccess: true })
    assert.equal(view.data.inventoryHasSnapshot, true)
    assert.equal(view.data.inventoryView.key, 'refreshing')
    resolveSecond.reject(Object.assign(new Error('unverified'), { inventoryAccessUnverified: true }))
    await secondLoad
    assert.equal(view.data.inventoryHasSnapshot, false)
    assert.equal(view.inventoryItems.length, 0)
  })

  test(`${label}：家庭态切 Tab 严格同步清屏，无旧快照停留窗口`, async () => {
    let resolveSecond
    let count = 0
    const view = loadPage(page, serviceWith(() => (++count === 1
      ? Promise.resolve({ items: ITEMS, source: 'cloud', permissionState: 'valid' })
      : new Promise((r) => { resolveSecond = r }))))
    await view.loadItems({ verifyFamilyAccess: true })
    assert.equal(view.snapshotScope, 'family')
    assert.equal(view.data.inventoryHasSnapshot, true)
    const secondLoad = view.loadItems({ verifyFamilyAccess: true })
    assert.equal(view.data.inventoryHasSnapshot, false)
    assert.equal(view.inventoryItems.length, 0)
    resolveSecond({ items: ITEMS, source: 'cloud', permissionState: 'valid' })
    await secondLoad
    assert.equal(view.data.inventoryHasSnapshot, true)
  })

  test(`${label}：非核权补读遇家庭失权先立即清屏再补读个人库存，且 snapshotScope/scopeId 保持 personal 一致`, async () => {
    const plainOpts = []
    let resolvePersonalReload = null
    const view = loadPage(page, {
      getItemsWithFamilyAccessCheckResult: (opts) => (opts && opts.forceRefresh
        ? new Promise((r) => { resolvePersonalReload = () => r({ items: [], source: 'cloud', permissionState: 'revoked', scope: 'personal' }) })
        : Promise.resolve({ items: ITEMS, source: 'cloud', permissionState: 'valid', scope: 'family:fam-x' })),
      getItemsLoadResult: async (opts) => {
        plainOpts.push(opts)
        throw Object.assign(new Error('family unavailable'), { code: 'FAMILY_UNAVAILABLE', inventoryAccessRevoked: true })
      },
    })
    await view.loadItems({ verifyFamilyAccess: true })
    assert.equal(view.snapshotScope, 'family')
    assert.equal(view.snapshotScopeId, 'family:fam-x')
    const reloadPromise = view.loadItems()
    await flushImmediate()
    assert.equal(plainOpts[0].throwOnRevoked, true)
    assert.equal(view.data.inventoryHasSnapshot, false)
    assert.equal(view.inventoryItems.length, 0)
    resolvePersonalReload()
    await reloadPromise
    assert.equal(view.snapshotScope, 'personal')
    assert.equal(view.snapshotScopeId, 'personal')
    assert.equal(view.data.inventoryView.key, 'permission-revoked')
  })

  test(`${label}：家庭归属变化（INVENTORY_SCOPE_CHANGED）遇并发写入挂起必须立即清屏，绝不留旧家庭数据或同步中`, async () => {
    const race = makeConcurrentRaceService()
    const view = loadPage(page, race.service)
    await view.loadItems({ verifyFamilyAccess: true })
    assert.equal(view.snapshotScopeId, 'family:fam-a')
    assert.equal(view.data.inventoryHasSnapshot, true)
    assert.equal(view.inventoryItems.length, 1)

    const refreshPromise = view.loadItems()
    const consumePromise = view.consumeFood(view.inventoryItems[0])
    assert.equal(view.pendingWriteCount, 1)
    assert.equal(view.data.inventoryView.key, 'refreshing')

    race.rejectRefresh(Object.assign(new Error('库存状态已变化，请重试'), { code: 'INVENTORY_SCOPE_CHANGED', inventoryAccessUnverified: true }))
    await flushImmediate()
    assert.equal(race.verifyCalls, 2)
    assert.equal(view.data.inventoryHasSnapshot, false)
    assert.equal(view.inventoryItems.length, 0)
    assert.equal(view.pendingWriteCount, 0)
    assert.notEqual(view.data.inventoryView.key, 'refreshing')

    race.rejectRetry(Object.assign(new Error('库存归属已变化，请重新读取'), { code: 'INVENTORY_SCOPE_CHANGED', inventoryAccessUnverified: true }))
    await refreshPromise
    assert.equal(view.data.inventoryHasSnapshot, false)
    assert.equal(view.inventoryItems.length, 0)
    assert.equal(view.data.loading, false)
    assert.equal(view.data.inventoryView.key, 'permission-unverified')

    race.finishConsume()
    await consumePromise
    assert.equal(view.data.inventoryHasSnapshot, false)
    assert.equal(view.inventoryItems.length, 0)
    assert.equal(view.data.loading, false)
  })

  test(`${label}：同范围并发写入挂起遇 INVENTORY_REVISION_CHANGED 正常等待写回执重读，不误清屏`, async () => {
    const updatedItems = [{ _id: 'b', name: '鲜鸡蛋', expireDate: '2026-11-22', storageLocation: '冷藏' }]
    let rejectFirstRefresh = null
    let resolveConsume = null
    let verifyCalls = 0
    let plainCalls = 0
    const view = loadPage(page, {
      getItemsWithFamilyAccessCheckResult: async () => { verifyCalls += 1; return { items: ITEMS, source: 'cloud', permissionState: 'valid', scope: 'family:fam-a' } },
      getItemsLoadResult: () => (++plainCalls === 1
        ? new Promise((_r, rej) => { rejectFirstRefresh = rej })
        : Promise.resolve({ items: updatedItems, source: 'cloud', permissionState: 'valid', scope: 'family:fam-a' })),
      consumeItem: () => new Promise((r) => { resolveConsume = () => r({ type: 'remove', undoToken: 'u-ok' }) }),
    })
    await view.loadItems({ verifyFamilyAccess: true })
    assert.equal(verifyCalls, 1)
    assert.equal(view.data.inventoryHasSnapshot, true)
    const refreshPromise = view.loadItems()
    const consumePromise = view.consumeFood(view.inventoryItems[0])
    assert.equal(view.pendingWriteCount, 1)

    rejectFirstRefresh(Object.assign(new Error('库存状态已变化，请重试'), { code: 'INVENTORY_REVISION_CHANGED', inventoryAccessUnverified: true }))
    await refreshPromise
    assert.equal(view.data.inventoryHasSnapshot, true)
    assert.equal(view.inventoryItems.length, 1)
    assert.equal(view.pendingWriteCount, 1)
    assert.equal(verifyCalls, 1)

    resolveConsume()
    await consumePromise
    assert.equal(plainCalls, 2)
    assert.equal(view.pendingWriteCount, 0)
    assert.equal(view.data.loading, false)
    assert.equal(view.data.inventoryHasSnapshot, true)
    assert.equal(view.inventoryItems[0]._id, 'b')
    assert.equal(view.data.inventoryView.key, 'success')
  })

  test(`${label}：并发权限超时（INVENTORY_ACCESS_UNVERIFIED）即便 pendingWriteCount=1 也必须立即清屏`, async () => {
    const race = makeConcurrentRaceService()
    const view = loadPage(page, race.service)
    await view.loadItems({ verifyFamilyAccess: true })
    const refreshPromise = view.loadItems()
    const consumePromise = view.consumeFood(view.inventoryItems[0])
    assert.equal(view.pendingWriteCount, 1)

    race.rejectRefresh(Object.assign(new Error('家庭权限状态待重新确认'), { code: 'INVENTORY_ACCESS_UNVERIFIED', inventoryAccessUnverified: true }))
    await flushImmediate()
    assert.equal(race.verifyCalls, 2)
    assert.equal(view.data.inventoryHasSnapshot, false)
    assert.equal(view.inventoryItems.length, 0)
    assert.equal(view.pendingWriteCount, 0)
    assert.notEqual(view.data.inventoryView.key, 'refreshing')

    race.rejectRetry(Object.assign(new Error('家庭权限状态待重新确认'), { code: 'INVENTORY_ACCESS_UNVERIFIED' }))
    await refreshPromise
    assert.equal(view.data.inventoryHasSnapshot, false)
    assert.equal(view.inventoryItems.length, 0)
    assert.equal(view.data.loading, false)
    assert.equal(view.data.inventoryView.key, 'permission-unverified')

    race.finishConsume()
    await consumePromise
    assert.equal(view.data.inventoryHasSnapshot, false)
    assert.equal(view.inventoryItems.length, 0)
  })

  test(`${label}：缓存命中 family:a 后渲染前 getInventoryScope 已变为 personal，拒绝渲染旧家庭数据并立即清屏`, async () => {
    const familyAOnly = [{ _id: 'fam-a-only', name: '家庭A鲜奶', expireDate: '2026-11-20', storageLocation: '冷藏' }]
    let currentScope = 'family:a'
    let verifyCalls = 0
    let resolveVerifyRetry = null
    const renderedPatches = []
    const view = loadPage(page, {
      getInventoryScope: () => currentScope,
      getItemsWithFamilyAccessCheckResult: (opts) => {
        verifyCalls += 1
        if (opts && opts.forceRefresh) {
          return new Promise((r) => { resolveVerifyRetry = () => r({ items: [], source: 'cloud', permissionState: 'revoked', scope: 'personal' }) })
        }
        return Promise.resolve({ items: ITEMS, source: 'cloud', permissionState: 'valid', scope: 'family:a' })
      },
      getItemsLoadResult: () => Promise.resolve({ items: familyAOnly, source: 'cache', permissionState: 'valid', scope: 'family:a' }),
    }, { onSetData: (p) => renderedPatches.push(JSON.parse(JSON.stringify(p))) })

    await view.loadItems({ verifyFamilyAccess: true })
    assert.equal(view.snapshotScopeId, 'family:a')
    renderedPatches.length = 0

    const refreshPromise = view.loadItems()
    currentScope = 'personal'
    await flushImmediate()
    assert.equal(verifyCalls, 2)
    assert.equal(view.data.inventoryHasSnapshot, false)
    assert.equal(view.inventoryItems.length, 0)
    assert.equal(JSON.stringify(renderedPatches).includes('家庭A鲜奶'), false)

    resolveVerifyRetry()
    await refreshPromise
    assert.equal(view.data.loading, false)
    assert.equal(view.snapshotScope, 'personal')
    assert.equal(view.snapshotScopeId, 'personal')
    assert.equal(view.inventoryItems.length, 0)
    assert.equal(view.data.inventoryView.key, 'permission-revoked')

    currentScope = 'family:a'
    const verifyOnly = view.loadItems({ verifyFamilyAccess: true })
    currentScope = 'personal'
    await verifyOnly
    assert.equal(view.data.inventoryHasSnapshot, false)
    assert.equal(view.inventoryItems.length, 0)
    assert.equal(view.data.loading, false)
    assert.equal(view.data.inventoryView.key, 'permission-unverified')
  })

  test(`${label}：R5 同家庭缓存放行后、页面渲染前并发权限超时使 accessEpoch 失效，即便 pendingWriteCount=1 也拒绝渲染并立即清屏`, async () => {
    const staleCached = [{ _id: 'fam-stale-1', name: '旧家庭缓存奶', expireDate: '2026-11-20', storageLocation: '冷藏' }]
    let currentAccessEpoch = 1
    const renderedPatches = []
    const race = makeConcurrentRaceService({
      initialResult: { scope: 'family:a', accessEpoch: 1 },
      getItemsLoadResult: () => Promise.resolve({ items: staleCached, source: 'cache', permissionState: 'valid', scope: 'family:a', accessEpoch: 1 }),
      overrides: { getInventoryScope: () => 'family:a', getInventoryAccessEpoch: () => currentAccessEpoch },
    })
    const view = loadPage(page, race.service, { onSetData: (p) => renderedPatches.push(JSON.parse(JSON.stringify(p))) })

    await view.loadItems({ verifyFamilyAccess: true })
    assert.equal(view.data.inventoryHasSnapshot, true)
    renderedPatches.length = 0

    const refreshPromise = view.loadItems()
    const consumePromise = view.consumeFood(view.inventoryItems[0])
    assert.equal(view.pendingWriteCount, 1)
    currentAccessEpoch = 2
    await flushImmediate()

    assert.equal(race.verifyCalls, 2)
    assert.equal(view.data.inventoryHasSnapshot, false)
    assert.equal(view.inventoryItems.length, 0)
    assert.equal(view.pendingWriteCount, 0)
    assert.equal(JSON.stringify(renderedPatches).includes('旧家庭缓存奶'), false)

    race.rejectRetry(Object.assign(new Error('家庭权限状态待重新确认'), { code: 'INVENTORY_ACCESS_UNVERIFIED', inventoryAccessUnverified: true }))
    await refreshPromise
    assert.equal(view.data.inventoryHasSnapshot, false)
    assert.equal(view.inventoryItems.length, 0)
    assert.equal(view.data.loading, false)
    assert.equal(view.data.inventoryView.key, 'permission-unverified')

    race.finishConsume()
    await consumePromise
    assert.equal(view.data.inventoryHasSnapshot, false)
    assert.equal(view.inventoryItems.length, 0)
  })
}

test('日历页：支持直接用掉/5秒撤销、优先食材点选操作、乐观锁与家庭写失权清屏', async () => {
  const calls = { consume: [], undo: [], del: [], verify: 0, toasts: [] }
  let failConsume = null
  let serverItems = [{ _id: 'm1', name: '鲜牛奶', category: '乳制品', storageLocation: '冷藏', expireDate: '2026-11-15', updatedAt: 999, quantityTracked: true, quantity: 2 }]
  const cal = loadPage('pages/calendar/calendar.js', {
    getItemsWithFamilyAccessCheckResult: async () => { calls.verify += 1; return { items: serverItems.slice(), source: 'cloud', permissionState: 'personal' } },
    getItemsLoadResult: async () => ({ items: serverItems.slice(), source: 'cloud', permissionState: 'personal' }),
    consumeItem: async (...args) => { calls.consume.push(args); if (failConsume) throw failConsume; serverItems[0].quantity -= 1; return { type: 'decrease', undoToken: 'cal-u1', quantityBefore: 2 } },
    undoConsume: async (r) => { calls.undo.push(r); serverItems[0].quantity += 1 },
    deleteItem: async (...args) => { calls.del.push(args); serverItems = [] },
  }, { stubReminder: false, wx: { showToast: (o) => calls.toasts.push(o.title), showModal: (o) => o.success({ confirm: true }) } })

  await cal.loadItems({ verifyFamilyAccess: true })
  assert.equal(cal.data.selectedItems.length, 1)
  assert.ok(cal.data.selectedItems[0].badgeText)

  cal.handlePriorityItemTap(dsEvt({ id: 'm1' }))
  assert.equal(cal.data.listPanelVisible, true)
  assert.equal(cal.data.listPanelItems[0]._id, 'm1')

  await cal.consumeFood(cal.inventoryItems[0])
  assert.deepEqual(calls.consume[0], ['m1', 999])
  assert.equal(cal.data.undoConsumeVisible, true)
  assert.equal(cal.data.noticeMessage, '已用掉「鲜牛奶」1，剩余 1')

  await cal.handleUndoConsume()
  assert.equal(calls.undo.length, 1)
  assert.equal(cal.data.noticeMessage, '已撤销本次库存变更')

  failConsume = Object.assign(new Error('not in family'), { code: 'NOT_IN_FAMILY' })
  const verifyBefore = calls.verify
  await cal.consumeFood(cal.inventoryItems[0])
  assert.equal(calls.verify, verifyBefore + 1)

  cal.handleDelete(dsEvt({ id: 'm1', name: '鲜牛奶' }))
  await flushImmediate()
  assert.deepEqual(calls.del[0], ['m1', 999])
})

test('日历页：并发 NOT_FOUND/ITEM_NOT_FOUND 提示并刷新，同家庭核权通过恢复统计抽屉且跨家庭/失权不恢复', async () => {
  const toasts = []
  const loadOpts = []
  let familyState = { family: { id: 'fam-a', name: '甲家', memberCount: 2 }, membership: { role: 'owner' } }
  let permissionState = 'valid'
  let deferResolve = null
  const items = [{ _id: 'c1', name: '酸奶', category: '乳制品', storageLocation: '冷藏', expireDate: '2026-11-15', updatedAt: 55 }]

  const cal = loadPage('pages/calendar/calendar.js', {
    consumeItem: async () => { throw Object.assign(new Error('gone'), { code: 'ITEM_NOT_FOUND' }) },
    deleteItem: async () => { throw Object.assign(new Error('gone'), { code: 'NOT_FOUND' }) },
    getItemsLoadResult: async (opts) => { loadOpts.push(opts); return { items, source: 'cloud', permissionState } },
    getItemsWithFamilyAccessCheckResult: (opts) => {
      loadOpts.push(opts)
      if (deferResolve === 'defer') return new Promise((r) => { deferResolve = () => r({ items, source: 'cloud', permissionState }) })
      return Promise.resolve({ items, source: 'cloud', permissionState })
    },
  }, {
    stubReminder: false,
    familyService: { readCachedFamilyState: () => familyState },
    wx: { showToast: (o) => toasts.push(o.title), showModal: (o) => o.success({ confirm: true }) },
  })

  await cal.loadItems({ verifyFamilyAccess: true })
  await cal.consumeFood(cal.inventoryItems[0])
  assert.equal(toasts.at(-1), '这条食材刚才已被用完或删除，已为你刷新')
  assert.equal(loadOpts.at(-1).forceRefresh, true)

  cal.handleDelete(dsEvt({ id: 'c1', name: '酸奶' }))
  await flushImmediate()
  assert.equal(toasts.at(-1), '这条食材刚才已被用完或删除，已为你刷新')
  assert.equal(loadOpts.at(-1).forceRefresh, true)

  cal.handleStatsTap(dsEvt({ type: 'total' }))
  assert.equal(cal.data.listPanelVisible, true)
  cal.handleListPanelScroll({ detail: { scrollTop: 185 } })
  deferResolve = 'defer'
  cal.onShow()
  assert.equal(cal.data.inventoryHasSnapshot, false)
  assert.equal(cal.data.listPanelVisible, false)
  assert.equal(cal.data.listPanelScrollTop, 0)
  deferResolve()
  await flushImmediate()
  await flushImmediate()
  assert.equal(cal.data.listPanelVisible, true)
  assert.equal(cal.data.listPanelTitle, '全部库存')
  assert.equal(cal.data.listPanelScrollTop, 185)

  deferResolve = 'defer'
  cal.onShow()
  familyState = null
  permissionState = 'revoked'
  deferResolve()
  await flushImmediate()
  await flushImmediate()
  assert.equal(cal.data.listPanelVisible, false)
  assert.equal(cal.data.listPanelScrollTop, 0)
  assert.equal(cal.snapshotScope, 'personal')
  assert.equal(cal.snapshotScopeId, 'personal')

  const unknownCal = loadPage('pages/calendar/calendar.js', serviceWith(async () => ({
    items: [
      { _id: 'u1', name: '未填日期豆浆', category: '饮料', storageLocation: '冷藏', expireDate: '' },
      { _id: 'u2', name: '空日期面包', category: '主食', storageLocation: '常温', expireDate: null },
    ],
    source: 'cloud',
    permissionState: 'personal',
  })))
  await unknownCal.loadItems({ verifyFamilyAccess: true })
  assert.equal(unknownCal.data.stats.total, 2)
  assert.equal(unknownCal.data.radar.hasOnlyUnknownDates, true)
})
