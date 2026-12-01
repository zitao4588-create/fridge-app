const assert = require('assert')
const { createWxStorage, readFile, stubModules } = require('./helpers/mpHarness')

const MODS = ['services/backendService.js', 'services/familyService.js', 'services/itemService.js']

function createRuntime() {
  const calls = []
  let familyHandler = () => Promise.reject(new Error('未配置家庭服务响应'))
  let personalItems = []
  let personalError = null
  let personalOverride = null

  global.wx = createWxStorage(new Map(), undefined)
  const backendExports = {
    family(action, payload = {}) {
      calls.push(action)
      return familyHandler({ action, ...payload })
    },
    personal(action, ...rest) {
      if (personalOverride) return personalOverride(action, ...rest)
      if (personalError) return Promise.reject(personalError)
      if (action === 'listItems') return Promise.resolve({ data: personalItems, hasMore: false, revision: '' })
      return Promise.resolve({ data: null })
    },
  }
  stubModules(MODS, { 'services/backendService.js': backendExports })
  return {
    calls,
    familyService: require('../services/familyService'),
    itemService: require('../services/itemService'),
    setFamilyHandler: (h) => { familyHandler = h },
    setPersonalItems: (items) => { personalItems = items },
    setPersonalError: (err) => { personalError = err },
    setPersonalHandler: (h) => { personalOverride = h },
  }
}

const familyState = () => ({ family: { id: 'family-a', status: 'active' }, membership: { id: 'member-a', role: 'editor' } })
const ok = (data) => Promise.resolve(data)
const denied = (code) => Promise.reject(Object.assign(new Error('没有家庭访问权限'), { code }))

async function run() {
  const originalWx = global.wx
  try {
    const indexSrc = readFile('pages/index/index.js')
  const calSrc = readFile('pages/calendar/calendar.js')
  const baseSrc = readFile('utils/inventoryPageBase.js')
  assert.match(indexSrc, /loadItems\(\{ verifyFamilyAccess: true \}\)/)
  assert.match(indexSrc, /createInventoryPageMethods\(/)
  assert.match(calSrc, /loadItems\(\{ verifyFamilyAccess: true \}\)/)
  assert.match(calSrc, /createInventoryPageMethods\(/)
  assert.match(baseSrc, /buildInventoryErrorState\((?:error|viewError), hadSnapshot\)/)
  assert.match(baseSrc, /!inventoryView\.retainSnapshot/)

  const warm = createRuntime()
  warm.familyService.writeCachedFamilyState(familyState())
  warm.setFamilyHandler((d) => ok(d.action === 'listItems' ? [{ _id: 'family-item', name: '家庭牛奶', expireDate: '2026-08-01' }] : null))
  warm.setPersonalItems([{ _id: 'personal-item', name: '个人苹果', expireDate: '2026-08-02' }])
  assert.deepStrictEqual((await warm.itemService.getItems()).map((i) => i._id), ['family-item'])
  const removed = await warm.itemService.getItemsWithFamilyAccessCheckResult()
  assert.deepStrictEqual(removed.items.map((i) => i._id), ['personal-item'])
  assert.strictEqual(removed.permissionState, 'revoked')
  assert.strictEqual(removed.source, 'cloud')
  assert.strictEqual(warm.familyService.readCachedFamilyState(), null)
  assert.deepStrictEqual(warm.calls, ['listItems', 'getFamilyState'])
  assert.strictEqual(warm.familyService.isFamilyAccessRevoked({ code: 'NOT_IN_FAMILY' }), true)
  assert.strictEqual(warm.familyService.isFamilyAccessRevoked({ code: 'FAMILY_UNAVAILABLE' }), true)

  const cold = createRuntime()
  cold.familyService.writeCachedFamilyState(familyState())
  cold.setFamilyHandler(() => denied('NOT_IN_FAMILY'))
  cold.setPersonalItems([{ _id: 'cold-personal', name: '个人面包', expireDate: '2026-08-03' }])
  const coldRes = await cold.itemService.getItemsWithFamilyAccessCheckResult()
  assert.deepStrictEqual(coldRes.items.map((i) => i._id), ['cold-personal'])
  assert.strictEqual(coldRes.permissionState, 'revoked')
  assert.strictEqual(cold.familyService.readCachedFamilyState(), null)

  const timeoutRt = createRuntime()
  timeoutRt.familyService.writeCachedFamilyState(familyState())
  timeoutRt.setFamilyHandler((d) => (d.action === 'listItems' ? ok([{ _id: 'stale-family', name: '旧家庭库存', expireDate: '2026-08-04' }]) : Promise.reject(new Error('request timeout'))))
  await timeoutRt.itemService.getItems()
  await assert.rejects(() => timeoutRt.itemService.getItemsWithFamilyAccessCheck(), (e) => e.inventoryAccessUnverified === true)
  assert.deepStrictEqual(timeoutRt.familyService.readCachedFamilyState(), familyState())
  timeoutRt.setFamilyHandler((d) => ok(d.action === 'getFamilyState' ? familyState() : [{ _id: 'fresh-family', name: '家庭酸奶', expireDate: '2026-08-05' }]))
  timeoutRt.setPersonalItems([{ _id: 'should-not-load', name: '不应读取个人库存', expireDate: '2026-08-05' }])
  const refreshed = await timeoutRt.itemService.getItemsWithFamilyAccessCheckResult()
  assert.deepStrictEqual(refreshed.items.map((i) => i._id), ['fresh-family'])
  assert.strictEqual(refreshed.permissionState, 'valid')
  assert.strictEqual(refreshed.source, 'cloud')
  assert.deepStrictEqual(timeoutRt.calls, ['listItems', 'getFamilyState', 'getFamilyState', 'listItems'])

  const orphan = createRuntime()
  orphan.familyService.writeCachedFamilyState(familyState())
  orphan.setFamilyHandler(() => ok([{ _id: 'orphaned-family', name: '旧家庭鸡蛋', expireDate: '2026-08-06' }]))
  await orphan.itemService.getItems()
  orphan.familyService.writeCachedFamilyState(null)
  orphan.setFamilyHandler(() => ok(null))
  orphan.setPersonalError(new Error('personal database unavailable'))
  await assert.rejects(() => orphan.itemService.getItemsWithFamilyAccessCheck(), (e) => e.inventoryAccessUnverified === true)
  assert.strictEqual(orphan.familyService.readCachedFamilyState(), null)
  assert.deepStrictEqual(orphan.calls, ['listItems', 'getFamilyState'])

  const discovery = createRuntime()
  discovery.setFamilyHandler((d) => ok(d.action === 'getFamilyState' ? familyState() : [{ _id: 'discovered', name: '家庭库存', expireDate: '2026-09-09' }]))
  const [first, second] = await Promise.all([
    discovery.itemService.getItemsWithFamilyAccessCheckResult(),
    discovery.itemService.getItemsWithFamilyAccessCheckResult(),
  ])
  assert.strictEqual(first.items[0]._id, 'discovered')
  assert.deepStrictEqual(first, second)
  assert.deepStrictEqual(discovery.calls, ['getFamilyState', 'listItems'])
  await discovery.itemService.getItemsWithFamilyAccessCheckResult()
  assert.deepStrictEqual(discovery.calls, ['getFamilyState', 'listItems', 'getFamilyState'])

  const unknown = createRuntime()
  unknown.setFamilyHandler(() => Promise.reject(new Error('network unavailable')))
  await assert.rejects(unknown.itemService.getItemsWithFamilyAccessCheckResult(), (e) => e.inventoryAccessUnverified === true)

  const racing = createRuntime()
  racing.familyService.writeCachedFamilyState(familyState())
  let resolveOld
  racing.setFamilyHandler(() => new Promise((r) => { resolveOld = r }))
  const old = racing.itemService.getItemsLoadResult()
  assert.strictEqual(old, racing.itemService.getItemsLoadResult())
  racing.itemService.invalidateItemsCache()
  racing.setFamilyHandler(() => ok([{ _id: 'new', name: '新库存', expireDate: '2026-09-09' }]))
  await racing.itemService.getItemsLoadResult()
  resolveOld([{ _id: 'old', name: '旧库存', expireDate: '2026-09-09' }])
  await assert.rejects(old, (e) => e.code === 'INVENTORY_ACCESS_UNVERIFIED' && e.inventoryAccessUnverified === true)
  assert.strictEqual((await racing.itemService.getItemsLoadResult()).items[0]._id, 'new')

  const writeRace = createRuntime()
  writeRace.familyService.writeCachedFamilyState(familyState())
  let resolveWriteList
  writeRace.setFamilyHandler((d) => (d.action === 'listItems'
    ? new Promise((r) => { resolveWriteList = r })
    : d.action === 'consumeItem' ? ok({ type: 'remove', undoToken: 'ev-write-race' }) : ok(null)))
  const staleByWrite = writeRace.itemService.getItemsLoadResult()
  await writeRace.itemService.consumeItem('f-1')
  resolveWriteList([{ _id: 'f-1', name: '旧行', expireDate: '2026-12-01' }])
  await assert.rejects(staleByWrite, (e) => e.code === 'INVENTORY_REVISION_CHANGED' && e.inventoryAccessUnverified === true)

  const timeoutRace = createRuntime()
  timeoutRace.familyService.writeCachedFamilyState(familyState())
  let resolveInFlight
  timeoutRace.setFamilyHandler((d) => (d.action === 'listItems'
    ? new Promise((r) => { resolveInFlight = r })
    : d.action === 'getFamilyState' ? Promise.reject(new Error('permission check timeout')) : ok(null)))
  const inFlightList = timeoutRace.itemService.getItemsLoadResult({ throwOnRevoked: true })
  await assert.rejects(() => timeoutRace.itemService.getItemsWithFamilyAccessCheckResult({ forceRefresh: true }), (e) => e.inventoryAccessUnverified === true)
  resolveInFlight([{ _id: 'stale-a', name: '旧家庭A牛奶', expireDate: '2026-12-01' }])
  await assert.rejects(inFlightList, (e) => e.code === 'INVENTORY_ACCESS_UNVERIFIED' && e.inventoryAccessUnverified === true && timeoutRace.itemService.isFamilyAccessError(e) === true)

  const cacheHitRace = createRuntime()
  cacheHitRace.familyService.writeCachedFamilyState(familyState())
  cacheHitRace.setFamilyHandler((d) => ok(d.action === 'listItems' ? [{ _id: 'cached-a', name: '家庭A缓存牛奶', expireDate: '2026-12-01' }] : null))
  assert.strictEqual((await cacheHitRace.itemService.getItemsLoadResult()).scope, 'family:family-a')
  const cachedHitP = cacheHitRace.itemService.getItemsLoadResult({ throwOnRevoked: true })
  cacheHitRace.familyService.writeCachedFamilyState(null)
  await assert.rejects(cachedHitP, (e) => e.code === 'INVENTORY_SCOPE_CHANGED' && e.inventoryAccessUnverified === true && e.inventoryAccessRevoked === true)

  const scopeRace = createRuntime()
  scopeRace.familyService.writeCachedFamilyState(familyState())
  let resolveScope
  scopeRace.setFamilyHandler(() => new Promise((r) => { resolveScope = r }))
  const beforeSwitch = scopeRace.itemService.getItemsLoadResult()
  scopeRace.familyService.writeCachedFamilyState({ ...familyState(), family: { id: 'family-b' } })
  resolveScope([])
  await assert.rejects(beforeSwitch, (e) => e.code === 'INVENTORY_SCOPE_CHANGED' && e.inventoryAccessUnverified === true)

  const combinedRace = createRuntime()
  combinedRace.familyService.writeCachedFamilyState(familyState())
  let resolveCombined
  combinedRace.setFamilyHandler(() => new Promise((r) => { resolveCombined = r }))
  const combinedLoad = combinedRace.itemService.getItemsLoadResult({ throwOnRevoked: true })
  combinedRace.itemService.invalidateItemsCache()
  combinedRace.familyService.writeCachedFamilyState(null)
  resolveCombined([{ _id: 'stale-a', name: '旧家庭A食材', expireDate: '2026-12-01' }])
  await assert.rejects(combinedLoad, (e) => e.code === 'INVENTORY_SCOPE_CHANGED' && e.message === '库存归属已变化，请重新读取' && e.inventoryAccessUnverified === true && e.inventoryAccessRevoked === true)

  const personalRace = createRuntime()
  const pResolvers = []
  personalRace.setPersonalHandler((action) => {
    if (action === 'listItems') return new Promise((r) => pResolvers.push(r))
    if (action === 'createItem') return Promise.resolve({ _id: 'p-new' })
    return Promise.resolve({ data: null })
  })
  const pLoad1 = personalRace.itemService.getItemsLoadResult()
  await personalRace.itemService.createItem({ name: '个人牛奶', expireDate: '2026-12-01' })
  pResolvers[0]({ data: [], hasMore: false, revision: '' })
  await assert.rejects(pLoad1, (e) => e.code === 'INVENTORY_REVISION_CHANGED' && e.inventoryAccessUnverified === true)

  const pLoad2 = personalRace.itemService.getItemsLoadResult()
  personalRace.itemService.invalidateItemsCache()
  pResolvers[1]({ data: [], hasMore: false, revision: '' })
  await assert.rejects(pLoad2, (e) => e.code === 'INVENTORY_ACCESS_UNVERIFIED' && e.inventoryAccessUnverified === true)

  const pLoad3 = personalRace.itemService.getItemsLoadResult()
  personalRace.itemService.invalidateItemsCache()
  personalRace.familyService.writeCachedFamilyState(familyState())
  pResolvers[2]({ data: [], hasMore: false, revision: '' })
  await assert.rejects(pLoad3, (e) => e.code === 'INVENTORY_SCOPE_CHANGED' && e.inventoryAccessUnverified === true)

  const stateRace = createRuntime()
  let resolveState
  stateRace.setFamilyHandler(() => new Promise((r) => { resolveState = r }))
  const stateReq = stateRace.familyService.refreshFamilyState()
  stateRace.familyService.writeCachedFamilyState(familyState())
  resolveState(null)
  await assert.rejects(stateReq, (e) => e.code === 'INVENTORY_SCOPE_CHANGED')
  assert.deepStrictEqual(stateRace.familyService.readCachedFamilyState(), familyState())

  const refreshModes = createRuntime()
  refreshModes.familyService.writeCachedFamilyState(familyState())
  const resolvers = []
  refreshModes.setFamilyHandler(() => new Promise((r) => resolvers.push(r)))
  const ordinary = refreshModes.itemService.getItemsLoadResult()
  const forced = refreshModes.itemService.getItemsLoadResult({ forceRefresh: true })
  assert.notStrictEqual(ordinary, forced)
  assert.deepStrictEqual(refreshModes.calls, ['listItems', 'listItems'])
  resolvers.forEach((r) => r([]))
  await Promise.all([ordinary, forced])

  const wp = createRuntime()
  assert.strictEqual(wp.itemService.isFamilyMode(), false)
  assert.strictEqual(wp.itemService.getInventoryScope(), 'personal')
  for (const c of ['NOT_IN_FAMILY', 'FAMILY_UNAVAILABLE', 'INVENTORY_SCOPE_CHANGED']) assert.strictEqual(wp.familyService.isFamilyScopeError({ code: c }), true)
  assert.strictEqual(wp.familyService.isFamilyScopeError({ code: 'ITEM_CHANGED' }), false)
  wp.familyService.writeCachedFamilyState(familyState())
  assert.strictEqual(wp.itemService.isFamilyMode(), true)
  assert.strictEqual(wp.itemService.getInventoryScope(), 'family:family-a')

  const payloads = []
  wp.setFamilyHandler((d) => {
    payloads.push(d)
    if (d.action === 'listItems') return ok([{ _id: 'f1', name: '牛奶', expireDate: '2026-12-01' }])
    if (d.action === 'consumeItem') return ok({ type: 'remove', undoToken: 'ev-1' })
    if (d.action === 'deleteItem') return ok({ deleted: true })
    return ok(null)
  })
  await wp.itemService.consumeItem('f1', 12345)
  assert.strictEqual(payloads.at(-1).expectedUpdatedAt, 12345)
  await wp.itemService.consumeItem('f1')
  assert.strictEqual(Object.hasOwn(payloads.at(-1), 'expectedUpdatedAt'), false)
  await wp.itemService.deleteItem('f1', 67890)
  assert.strictEqual(payloads.at(-1).expectedUpdatedAt, 67890)

  wp.setFamilyHandler(() => denied('ITEM_CHANGED'))
  await assert.rejects(() => wp.itemService.consumeItem('f1', 111), (e) => e.code === 'ITEM_CHANGED' && !e.inventoryAccessUnverified && wp.itemService.isFamilyAccessError(e) === false)
  assert.deepStrictEqual(wp.familyService.readCachedFamilyState(), familyState())

  wp.setFamilyHandler(() => Promise.reject(new Error('network timeout')))
  await assert.rejects(() => wp.itemService.deleteItem('f1', 111), (e) => e.inventoryAccessUnverified === true && wp.itemService.isFamilyAccessError(e) === true)

  wp.setFamilyHandler(() => denied('INVENTORY_SCOPE_CHANGED'))
  await assert.rejects(() => wp.itemService.clearItems(), (e) => e.code === 'INVENTORY_SCOPE_CHANGED' && wp.itemService.isFamilyAccessError(e) === true)
  assert.strictEqual(wp.familyService.readCachedFamilyState(), null)

  const postWrite = createRuntime()
  postWrite.familyService.writeCachedFamilyState(familyState())
  postWrite.setFamilyHandler((d) => ok(d.action === 'listItems' ? [{ _id: 'f1', name: '牛奶', expireDate: '2026-12-01' }] : { type: 'remove', undoToken: 'ev-1' }))
  await postWrite.itemService.getItems()
  await postWrite.itemService.consumeItem('f1')
  postWrite.setFamilyHandler(() => Promise.reject(new Error('listItems timeout')))
  await assert.rejects(() => postWrite.itemService.getItemsLoadResult(), (e) => e.inventoryAccessUnverified === true && postWrite.itemService.isFamilyAccessError(e) === true)

  const mixed = createRuntime()
  mixed.familyService.writeCachedFamilyState(familyState())
  mixed.setFamilyHandler((d) => {
    if (d.action === 'listItems') return ok([{ _id: 'd1', name: '无日期空串', expireDate: '', createdAt: 10 }, { _id: 'd2', name: '无日期空值', expireDate: null, createdAt: 20 }, { _id: 'd3', name: '正常牛奶', expireDate: '2026-12-01', createdAt: 30 }])
    if (d.action === 'getItem') return Promise.reject(new Error('getItem timeout'))
    return ok(null)
  })
  const famLoad = await mixed.itemService.getItemsLoadResult({ forceRefresh: true })
  assert.strictEqual(famLoad.scope, 'family:family-a')
  assert.strictEqual(famLoad.items.length, 3)

  const epochBefore = mixed.itemService.getInventoryAccessEpoch()
  await assert.rejects(() => mixed.itemService.getItemById('d3'), (e) => e.inventoryAccessUnverified === true && mixed.itemService.isFamilyAccessError(e) === true)
  assert.strictEqual(mixed.itemService.getInventoryAccessEpoch(), epochBefore + 1)
  const epochBeforeNf = mixed.itemService.getInventoryAccessEpoch()
  mixed.setFamilyHandler(() => denied('ITEM_NOT_FOUND'))
  await assert.rejects(() => mixed.itemService.getItemById('d3'), (e) => e.code === 'ITEM_NOT_FOUND' && !e.inventoryAccessUnverified && mixed.itemService.isFamilyAccessError(e) === false)
  assert.strictEqual(mixed.itemService.getInventoryAccessEpoch(), epochBeforeNf)

  let personalFetched = false
  const immRevoke = createRuntime()
  immRevoke.familyService.writeCachedFamilyState(familyState())
  immRevoke.setFamilyHandler(() => denied('FAMILY_UNAVAILABLE'))
  immRevoke.setPersonalHandler(() => { personalFetched = true; return Promise.reject(new Error('should not be called')) })
  await assert.rejects(() => immRevoke.itemService.getItemsLoadResult({ throwOnRevoked: true }), (e) => e.code === 'FAMILY_UNAVAILABLE' && e.inventoryAccessRevoked === true && immRevoke.itemService.isFamilyAccessError(e) === true)
  assert.strictEqual(personalFetched, false)
  assert.strictEqual(immRevoke.familyService.readCachedFamilyState(), null)

  const boundClear = createRuntime()
  const famClears = []
  const personalClears = []
  boundClear.setFamilyHandler((d) => { famClears.push(d); return ok({ cleared: true }) })
  boundClear.setPersonalHandler((a, p) => { if (a === 'clearItems') { personalClears.push(p); return ok({ cleared: true }) } return ok({ data: null }) })
  const famB = { family: { id: 'family-b', status: 'active' }, membership: { id: 'member-b', role: 'owner' } }
  boundClear.familyService.writeCachedFamilyState(famB)
  await boundClear.itemService.clearItems('family:family-a')
  assert.strictEqual(famClears.length, 1)
  assert.strictEqual(famClears[0].action, 'clearItems')
  assert.strictEqual(famClears[0].expectedFamilyId, 'family-a')
  assert.strictEqual(personalClears.length, 0)

  boundClear.familyService.writeCachedFamilyState(null)
  await boundClear.itemService.clearItems('family:family-a')
  assert.strictEqual(famClears.length, 2)
  assert.strictEqual(famClears[1].expectedFamilyId, 'family-a')
  assert.strictEqual(personalClears.length, 0)

  boundClear.familyService.writeCachedFamilyState(famB)
  await boundClear.itemService.clearItems('personal')
  assert.strictEqual(personalClears.length, 1)
  assert.strictEqual(famClears.length, 2)

  for (const bad of ['', 'family:']) await assert.rejects(() => boundClear.itemService.clearItems(bad), (e) => e.code === 'INVENTORY_SCOPE_CHANGED')
  assert.strictEqual(famClears.length, 2)
  assert.strictEqual(personalClears.length, 1)

  boundClear.setFamilyHandler(() => denied('INVENTORY_SCOPE_CHANGED'))
  await assert.rejects(() => boundClear.itemService.clearItems('family:family-a'), (e) => e.code === 'INVENTORY_SCOPE_CHANGED')
  assert.strictEqual(boundClear.familyService.readCachedFamilyState().family.id, 'family-b')

  console.log('family-cache-permission: permission, discovery and request race checks passed')
  } finally {
    stubModules(MODS).clear()
    if (originalWx === undefined) delete global.wx
    else global.wx = originalWx
  }
}

run().catch((error) => { console.error(error); process.exitCode = 1 })
