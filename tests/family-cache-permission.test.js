const assert = require('assert')
const fs = require('fs')
const path = require('path')

const backendServicePath = require.resolve('../services/backendService')
const familyServicePath = require.resolve('../services/familyService')
const itemServicePath = require.resolve('../services/itemService')

function createRuntime() {
  const storage = new Map()
  const calls = []
  let familyHandler = () => Promise.reject(new Error('未配置家庭服务响应'))
  let personalItems = []
  let personalError = null

  global.wx = {
    getStorageSync(key) {
      return storage.get(key)
    },
    setStorageSync(key, value) {
      storage.set(key, value)
    },
    removeStorageSync(key) {
      storage.delete(key)
    },
  }

  delete require.cache[backendServicePath]
  delete require.cache[familyServicePath]
  delete require.cache[itemServicePath]

  require.cache[backendServicePath] = {
    id: backendServicePath,
    filename: backendServicePath,
    loaded: true,
    exports: {
      family(action, payload = {}) {
        calls.push(action)
        return familyHandler({ action, ...payload })
      },
      personal(action) {
        if (personalError) return Promise.reject(personalError)
        if (action === 'listItems') {
          return Promise.resolve({ data: personalItems, hasMore: false, revision: '' })
        }
        return Promise.resolve({ data: null })
      },
    },
  }

  const familyService = require('../services/familyService')
  const itemService = require('../services/itemService')

  return {
    calls,
    familyService,
    itemService,
    setFamilyHandler(handler) {
      familyHandler = handler
    },
    setPersonalItems(items) {
      personalItems = items
    },
    setPersonalError(error) {
      personalError = error
    },
  }
}

function familyState() {
  return {
    family: { id: 'family-a', status: 'active' },
    membership: { id: 'member-a', role: 'editor' },
  }
}

function ok(data) {
  return Promise.resolve(data)
}

function denied(code) {
  const error = new Error('没有家庭访问权限')
  error.code = code
  return Promise.reject(error)
}

async function run() {
  const indexPageSource = fs.readFileSync(
    path.join(__dirname, '../pages/index/index.js'),
    'utf8',
  )
  const calendarPageSource = fs.readFileSync(
    path.join(__dirname, '../pages/calendar/calendar.js'),
    'utf8',
  )
  assert.match(indexPageSource, /loadItems\(\{ verifyFamilyAccess: true \}\)/)
  assert.match(indexPageSource, /buildInventoryErrorState\((?:error|viewError), hadSnapshot\)/)
  assert.match(calendarPageSource, /loadItems\(\{ verifyFamilyAccess: true \}\)/)
  assert.match(calendarPageSource, /!inventoryView\.retainSnapshot/)

  const warmRuntime = createRuntime()
  warmRuntime.familyService.writeCachedFamilyState(familyState())
  warmRuntime.setFamilyHandler((data) => {
    if (data.action === 'listItems') {
      return ok([{ _id: 'family-item', name: '家庭牛奶', expireDate: '2026-08-01' }])
    }
    return ok(null)
  })
  warmRuntime.setPersonalItems([
    { _id: 'personal-item', name: '个人苹果', expireDate: '2026-08-02' },
  ])

  const cachedFamilyItems = await warmRuntime.itemService.getItems()
  assert.deepStrictEqual(cachedFamilyItems.map((item) => item._id), ['family-item'])

  const removedLoadResult =
    await warmRuntime.itemService.getItemsWithFamilyAccessCheckResult()
  const itemsAfterRemoval = removedLoadResult.items
  assert.deepStrictEqual(itemsAfterRemoval.map((item) => item._id), ['personal-item'])
  assert.strictEqual(removedLoadResult.permissionState, 'revoked')
  assert.strictEqual(removedLoadResult.source, 'cloud')
  assert.strictEqual(warmRuntime.familyService.readCachedFamilyState(), null)
  assert.deepStrictEqual(warmRuntime.calls, ['listItems', 'getFamilyState'])
  assert.strictEqual(
    warmRuntime.familyService.isFamilyAccessRevoked({ code: 'NOT_IN_FAMILY' }),
    true,
  )
  assert.strictEqual(
    warmRuntime.familyService.isFamilyAccessRevoked({ code: 'FAMILY_UNAVAILABLE' }),
    true,
  )

  const coldRuntime = createRuntime()
  coldRuntime.familyService.writeCachedFamilyState(familyState())
  coldRuntime.setFamilyHandler(() => denied('NOT_IN_FAMILY'))
  coldRuntime.setPersonalItems([
    { _id: 'cold-personal', name: '个人面包', expireDate: '2026-08-03' },
  ])

  const coldStartResult =
    await coldRuntime.itemService.getItemsWithFamilyAccessCheckResult()
  const coldStartItems = coldStartResult.items
  assert.deepStrictEqual(coldStartItems.map((item) => item._id), ['cold-personal'])
  assert.strictEqual(coldStartResult.permissionState, 'revoked')
  assert.strictEqual(coldRuntime.familyService.readCachedFamilyState(), null)

  const timeoutRuntime = createRuntime()
  timeoutRuntime.familyService.writeCachedFamilyState(familyState())
  timeoutRuntime.setFamilyHandler((data) => {
    if (data.action === 'listItems') {
      return ok([{ _id: 'stale-family', name: '旧家庭库存', expireDate: '2026-08-04' }])
    }
    return Promise.reject(new Error('request timeout'))
  })

  await timeoutRuntime.itemService.getItems()
  await assert.rejects(
    () => timeoutRuntime.itemService.getItemsWithFamilyAccessCheck(),
    (error) => error.inventoryAccessUnverified === true,
  )
  assert.deepStrictEqual(timeoutRuntime.familyService.readCachedFamilyState(), familyState())

  timeoutRuntime.setFamilyHandler((data) =>
    data.action === 'getFamilyState'
      ? ok(familyState())
      : ok([{ _id: 'fresh-family', name: '家庭酸奶', expireDate: '2026-08-05' }]),
  )
  timeoutRuntime.setPersonalItems([
    { _id: 'should-not-load', name: '不应读取个人库存', expireDate: '2026-08-05' },
  ])
  const refreshedResult =
    await timeoutRuntime.itemService.getItemsWithFamilyAccessCheckResult()
  const refreshedItems = refreshedResult.items
  assert.deepStrictEqual(refreshedItems.map((item) => item._id), ['fresh-family'])
  assert.strictEqual(refreshedResult.permissionState, 'valid')
  assert.strictEqual(refreshedResult.source, 'cloud')
  assert.deepStrictEqual(timeoutRuntime.calls, [
    'listItems',
    'getFamilyState',
    'getFamilyState',
    'listItems',
  ])

  const orphanedCacheRuntime = createRuntime()
  orphanedCacheRuntime.familyService.writeCachedFamilyState(familyState())
  orphanedCacheRuntime.setFamilyHandler(() =>
    ok([{ _id: 'orphaned-family', name: '旧家庭鸡蛋', expireDate: '2026-08-06' }]),
  )
  await orphanedCacheRuntime.itemService.getItems()
  orphanedCacheRuntime.familyService.writeCachedFamilyState(null)
  orphanedCacheRuntime.setFamilyHandler(() => ok(null))
  orphanedCacheRuntime.setPersonalError(new Error('personal database unavailable'))

  await assert.rejects(
    () => orphanedCacheRuntime.itemService.getItemsWithFamilyAccessCheck(),
    (error) => error.inventoryAccessUnverified === true,
  )
  assert.strictEqual(orphanedCacheRuntime.familyService.readCachedFamilyState(), null)
  assert.deepStrictEqual(orphanedCacheRuntime.calls, ['listItems', 'getFamilyState'])

  const discovery = createRuntime()
  discovery.setFamilyHandler((data) => data.action === 'getFamilyState'
    ? ok(familyState())
    : ok([{ _id: 'discovered', name: '家庭库存', expireDate: '2026-09-09' }]))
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
  await assert.rejects(unknown.itemService.getItemsWithFamilyAccessCheckResult(),
    (error) => error.inventoryAccessUnverified === true)

  const racing = createRuntime()
  racing.familyService.writeCachedFamilyState(familyState())
  let resolveOld
  racing.setFamilyHandler(() => new Promise((resolve) => { resolveOld = resolve }))
  const old = racing.itemService.getItemsLoadResult()
  const merged = racing.itemService.getItemsLoadResult()
  assert.strictEqual(old, merged)
  racing.itemService.invalidateItemsCache()
  racing.setFamilyHandler(() => ok([{ _id: 'new', name: '新库存', expireDate: '2026-09-09' }]))
  await racing.itemService.getItemsLoadResult()
  resolveOld([{ _id: 'old', name: '旧库存', expireDate: '2026-09-09' }])
  await assert.rejects(
    old,
    (error) =>
      error.code === 'INVENTORY_ACCESS_UNVERIFIED' &&
      error.inventoryAccessUnverified === true,
  )
  assert.strictEqual((await racing.itemService.getItemsLoadResult()).items[0]._id, 'new')

  // R4-P0-1：正常写操作完成仅递增 writeRevision（不改 accessEpoch），同范围在途读抛 INVENTORY_REVISION_CHANGED
  const writeRace = createRuntime()
  writeRace.familyService.writeCachedFamilyState(familyState())
  let resolveWriteRaceList
  writeRace.setFamilyHandler((data) => {
    if (data.action === 'listItems') {
      return new Promise((resolve) => { resolveWriteRaceList = resolve })
    }
    if (data.action === 'consumeItem') {
      return ok({ type: 'remove', undoToken: 'ev-write-race' })
    }
    return ok(null)
  })
  const staleByWrite = writeRace.itemService.getItemsLoadResult()
  await writeRace.itemService.consumeItem('f-1')
  resolveWriteRaceList([{ _id: 'f-1', name: '旧行', expireDate: '2026-12-01' }])
  await assert.rejects(
    staleByWrite,
    (error) =>
      error.code === 'INVENTORY_REVISION_CHANGED' &&
      error.inventoryAccessUnverified === true,
  )

  // R4-P0-1：并发读取权限超时会递增 accessEpoch，旧成功列表必须落入 INVENTORY_ACCESS_UNVERIFIED 而非 INVENTORY_REVISION_CHANGED
  const timeoutAccessRace = createRuntime()
  timeoutAccessRace.familyService.writeCachedFamilyState(familyState())
  let resolveInFlightList
  timeoutAccessRace.setFamilyHandler((data) => {
    if (data.action === 'listItems') {
      return new Promise((resolve) => { resolveInFlightList = resolve })
    }
    if (data.action === 'getFamilyState') {
      return Promise.reject(new Error('permission check timeout'))
    }
    return ok(null)
  })
  const inFlightSuccessList = timeoutAccessRace.itemService.getItemsLoadResult({ throwOnRevoked: true })
  await assert.rejects(
    () => timeoutAccessRace.itemService.getItemsWithFamilyAccessCheckResult({ forceRefresh: true }),
    (error) => error.inventoryAccessUnverified === true,
  )
  resolveInFlightList([{ _id: 'stale-a', name: '旧家庭A牛奶', expireDate: '2026-12-01' }])
  await assert.rejects(
    inFlightSuccessList,
    (error) =>
      error.code === 'INVENTORY_ACCESS_UNVERIFIED' &&
      error.inventoryAccessUnverified === true &&
      timeoutAccessRace.itemService.isFamilyAccessError(error) === true,
  )

  // R4-P0-1：缓存命中分支返回前若归属已切换，必须拒绝交付旧家庭缓存并抛 INVENTORY_SCOPE_CHANGED
  const cacheHitScopeRace = createRuntime()
  cacheHitScopeRace.familyService.writeCachedFamilyState(familyState())
  cacheHitScopeRace.setFamilyHandler((data) => {
    if (data.action === 'listItems') {
      return ok([{ _id: 'cached-a', name: '家庭A缓存牛奶', expireDate: '2026-12-01' }])
    }
    return ok(null)
  })
  const warmResult = await cacheHitScopeRace.itemService.getItemsLoadResult()
  assert.strictEqual(warmResult.scope, 'family:family-a')
  const cachedHitPromise = cacheHitScopeRace.itemService.getItemsLoadResult({ throwOnRevoked: true })
  cacheHitScopeRace.familyService.writeCachedFamilyState(null)
  await assert.rejects(
    cachedHitPromise,
    (error) =>
      error.code === 'INVENTORY_SCOPE_CHANGED' &&
      error.inventoryAccessUnverified === true &&
      error.inventoryAccessRevoked === true,
  )

  const scopeRace = createRuntime()
  scopeRace.familyService.writeCachedFamilyState(familyState())
  let resolveScope
  scopeRace.setFamilyHandler(() => new Promise((resolve) => { resolveScope = resolve }))
  const beforeSwitch = scopeRace.itemService.getItemsLoadResult()
  scopeRace.familyService.writeCachedFamilyState({ ...familyState(), family: { id: 'family-b' } })
  resolveScope([])
  await assert.rejects(
    beforeSwitch,
    (error) =>
      error.code === 'INVENTORY_SCOPE_CHANGED' &&
      error.inventoryAccessUnverified === true,
  )

  // R3-P0-1：同范围修订号变更与归属变化同时发生时，必须优先抛 INVENTORY_SCOPE_CHANGED 而非 INVENTORY_REVISION_CHANGED
  const combinedRace = createRuntime()
  combinedRace.familyService.writeCachedFamilyState(familyState())
  let resolveCombined
  combinedRace.setFamilyHandler(() => new Promise((resolve) => { resolveCombined = resolve }))
  const combinedLoad = combinedRace.itemService.getItemsLoadResult({ throwOnRevoked: true })
  combinedRace.itemService.invalidateItemsCache()
  combinedRace.familyService.writeCachedFamilyState(null)
  resolveCombined([{ _id: 'stale-a', name: '旧家庭A食材', expireDate: '2026-12-01' }])
  await assert.rejects(
    combinedLoad,
    (error) =>
      error.code === 'INVENTORY_SCOPE_CHANGED' &&
      error.message === '库存归属已变化，请重新读取' &&
      error.inventoryAccessUnverified === true &&
      error.inventoryAccessRevoked === true,
  )

  // 个人态同样区分 INVENTORY_SCOPE_CHANGED、INVENTORY_ACCESS_UNVERIFIED 与 INVENTORY_REVISION_CHANGED
  const personalRace = createRuntime()
  let resolvePersonal1
  let resolvePersonal2
  let resolvePersonal3
  const personalOrig = require.cache[backendServicePath].exports.personal
  let personalReqCount = 0
  require.cache[backendServicePath].exports.personal = (action, ...rest) => {
    if (action === 'listItems') {
      personalReqCount += 1
      if (personalReqCount === 1) {
        return new Promise((resolve) => { resolvePersonal1 = resolve })
      }
      if (personalReqCount === 2) {
        return new Promise((resolve) => { resolvePersonal2 = resolve })
      }
      if (personalReqCount === 3) {
        return new Promise((resolve) => { resolvePersonal3 = resolve })
      }
    }
    if (action === 'createItem') {
      return Promise.resolve({ _id: 'p-new' })
    }
    return personalOrig(action, ...rest)
  }
  const pLoad1 = personalRace.itemService.getItemsLoadResult()
  await personalRace.itemService.createItem({ name: '个人牛奶', expireDate: '2026-12-01' })
  resolvePersonal1({ data: [], hasMore: false, revision: '' })
  await assert.rejects(
    pLoad1,
    (error) =>
      error.code === 'INVENTORY_REVISION_CHANGED' &&
      error.inventoryAccessUnverified === true,
  )
  const pLoad2 = personalRace.itemService.getItemsLoadResult()
  personalRace.itemService.invalidateItemsCache()
  resolvePersonal2({ data: [], hasMore: false, revision: '' })
  await assert.rejects(
    pLoad2,
    (error) =>
      error.code === 'INVENTORY_ACCESS_UNVERIFIED' &&
      error.inventoryAccessUnverified === true,
  )
  const pLoad3 = personalRace.itemService.getItemsLoadResult()
  personalRace.itemService.invalidateItemsCache()
  personalRace.familyService.writeCachedFamilyState(familyState())
  resolvePersonal3({ data: [], hasMore: false, revision: '' })
  await assert.rejects(
    pLoad3,
    (error) =>
      error.code === 'INVENTORY_SCOPE_CHANGED' &&
      error.inventoryAccessUnverified === true,
  )

  const stateRace = createRuntime()
  let resolveState
  stateRace.setFamilyHandler(() => new Promise((resolve) => { resolveState = resolve }))
  const stateRequest = stateRace.familyService.refreshFamilyState()
  stateRace.familyService.writeCachedFamilyState(familyState())
  resolveState(null)
  await assert.rejects(stateRequest, (error) => error.code === 'INVENTORY_SCOPE_CHANGED')
  assert.deepStrictEqual(stateRace.familyService.readCachedFamilyState(), familyState())

  const refreshModes = createRuntime()
  refreshModes.familyService.writeCachedFamilyState(familyState())
  const resolvers = []
  refreshModes.setFamilyHandler(() => new Promise((resolve) => resolvers.push(resolve)))
  const ordinary = refreshModes.itemService.getItemsLoadResult()
  const forced = refreshModes.itemService.getItemsLoadResult({ forceRefresh: true })
  assert.notStrictEqual(ordinary, forced)
  assert.deepStrictEqual(refreshModes.calls, ['listItems', 'listItems'])
  resolvers.forEach((resolve) => resolve([]))
  await Promise.all([ordinary, forced])

  // 家庭写失权判定、scope 工具导出、写操作非业务错误标记 inventoryAccessUnverified，以及删除/消耗可选乐观锁透传
  const writePerm = createRuntime()
  assert.strictEqual(writePerm.itemService.isFamilyMode(), false)
  assert.strictEqual(writePerm.itemService.getInventoryScope(), 'personal')
  assert.strictEqual(writePerm.familyService.isFamilyScopeError({ code: 'NOT_IN_FAMILY' }), true)
  assert.strictEqual(writePerm.familyService.isFamilyScopeError({ code: 'FAMILY_UNAVAILABLE' }), true)
  assert.strictEqual(writePerm.familyService.isFamilyScopeError({ code: 'INVENTORY_SCOPE_CHANGED' }), true)
  assert.strictEqual(writePerm.familyService.isFamilyScopeError({ code: 'ITEM_CHANGED' }), false)

  writePerm.familyService.writeCachedFamilyState(familyState())
  assert.strictEqual(writePerm.itemService.isFamilyMode(), true)
  assert.strictEqual(writePerm.itemService.getInventoryScope(), 'family:family-a')

  const payloads = []
  writePerm.setFamilyHandler((data) => {
    payloads.push(data)
    if (data.action === 'listItems') {
      return ok([{ _id: 'f1', name: '牛奶', expireDate: '2026-12-01' }])
    }
    if (data.action === 'consumeItem') return ok({ type: 'remove', undoToken: 'ev-1' })
    if (data.action === 'deleteItem') return ok({ deleted: true })
    return ok(null)
  })
  await writePerm.itemService.consumeItem('f1', 12345)
  assert.strictEqual(payloads.at(-1).expectedUpdatedAt, 12345)
  await writePerm.itemService.consumeItem('f1')
  assert.strictEqual(Object.prototype.hasOwnProperty.call(payloads.at(-1), 'expectedUpdatedAt'), false)
  await writePerm.itemService.deleteItem('f1', 67890)
  assert.strictEqual(payloads.at(-1).expectedUpdatedAt, 67890)

  // 写操作命中明确业务白名单错误：不标 inventoryAccessUnverified，不清 familyState
  writePerm.setFamilyHandler(() => denied('ITEM_CHANGED'))
  await assert.rejects(
    () => writePerm.itemService.consumeItem('f1', 111),
    (error) =>
      error.code === 'ITEM_CHANGED' &&
      !error.inventoryAccessUnverified &&
      writePerm.itemService.isFamilyAccessError(error) === false,
  )
  assert.deepStrictEqual(writePerm.familyService.readCachedFamilyState(), familyState())

  // 写操作命中网络/超时非业务错误：标 inventoryAccessUnverified = true，isFamilyAccessError 返回 true
  writePerm.setFamilyHandler(() => Promise.reject(new Error('network timeout')))
  await assert.rejects(
    () => writePerm.itemService.deleteItem('f1', 111),
    (error) =>
      error.inventoryAccessUnverified === true &&
      writePerm.itemService.isFamilyAccessError(error) === true,
  )

  // 写操作命中 INVENTORY_SCOPE_CHANGED 且 scope 未变：清空 familyState 缓存并失效库存缓存
  writePerm.setFamilyHandler(() => denied('INVENTORY_SCOPE_CHANGED'))
  await assert.rejects(
    () => writePerm.itemService.clearItems(),
    (error) =>
      error.code === 'INVENTORY_SCOPE_CHANGED' &&
      writePerm.itemService.isFamilyAccessError(error) === true,
  )
  assert.strictEqual(writePerm.familyService.readCachedFamilyState(), null)

  // P0-A：家庭写后补读 listItems 遇到网络/超时异常，必须标记 inventoryAccessUnverified = true 并失效缓存
  const postWriteTimeout = createRuntime()
  postWriteTimeout.familyService.writeCachedFamilyState(familyState())
  postWriteTimeout.setFamilyHandler((data) => {
    if (data.action === 'listItems') return ok([{ _id: 'f1', name: '牛奶', expireDate: '2026-12-01' }])
    return ok({ type: 'remove', undoToken: 'ev-1' })
  })
  await postWriteTimeout.itemService.getItems()
  await postWriteTimeout.itemService.consumeItem('f1')
  postWriteTimeout.setFamilyHandler(() => Promise.reject(new Error('listItems timeout')))
  await assert.rejects(
    () => postWriteTimeout.itemService.getItemsLoadResult(),
    (error) =>
      error.inventoryAccessUnverified === true &&
      postWriteTimeout.itemService.isFamilyAccessError(error) === true,
  )

  // R2-P0-2 & R2-P1-4 & R2-P2-2 & R2-P2-4：
  // 1) decorateItems 对混合 null / '' / 正常 expireDate 排序不抛错；loadResult 返回精确 scope
  const mixedDates = createRuntime()
  mixedDates.familyService.writeCachedFamilyState(familyState())
  mixedDates.setFamilyHandler((data) => {
    if (data.action === 'listItems') {
      return ok([
        { _id: 'd1', name: '无日期空串', expireDate: '', createdAt: 10 },
        { _id: 'd2', name: '无日期空值', expireDate: null, createdAt: 20 },
        { _id: 'd3', name: '正常牛奶', expireDate: '2026-12-01', createdAt: 30 },
      ])
    }
    if (data.action === 'getItem') {
      return Promise.reject(new Error('getItem timeout'))
    }
    return ok(null)
  })
  const familyLoad = await mixedDates.itemService.getItemsLoadResult({ forceRefresh: true })
  assert.strictEqual(familyLoad.scope, 'family:family-a')
  assert.strictEqual(familyLoad.items.length, 3)

  // 2) getItemById 在家庭模式下遇超时必须标 inventoryAccessUnverified = true 且推进 accessEpoch + 失效缓存，ITEM_NOT_FOUND 不标不推进
  const epochBeforeGetItemTimeout = mixedDates.itemService.getInventoryAccessEpoch()
  await assert.rejects(
    () => mixedDates.itemService.getItemById('d3'),
    (error) =>
      error.inventoryAccessUnverified === true &&
      mixedDates.itemService.isFamilyAccessError(error) === true,
  )
  assert.strictEqual(
    mixedDates.itemService.getInventoryAccessEpoch(),
    epochBeforeGetItemTimeout + 1,
    'getItemById 家庭详情超时必须推进 accessEpoch，使待渲染旧缓存失效',
  )
  const epochBeforeNotFound = mixedDates.itemService.getInventoryAccessEpoch()
  mixedDates.setFamilyHandler(() => denied('ITEM_NOT_FOUND'))
  await assert.rejects(
    () => mixedDates.itemService.getItemById('d3'),
    (error) =>
      error.code === 'ITEM_NOT_FOUND' &&
      !error.inventoryAccessUnverified &&
      mixedDates.itemService.isFamilyAccessError(error) === false,
  )
  assert.strictEqual(
    mixedDates.itemService.getInventoryAccessEpoch(),
    epochBeforeNotFound,
    '业务级 ITEM_NOT_FOUND 不应推进 accessEpoch',
  )

  // 3) throwOnRevoked: true 遇 FAMILY_UNAVAILABLE 立即抛 inventoryAccessRevoked，不等待个人补读
  let personalFetched = false
  const immediateRevoke = createRuntime()
  immediateRevoke.familyService.writeCachedFamilyState(familyState())
  immediateRevoke.setFamilyHandler(() => denied('FAMILY_UNAVAILABLE'))
  immediateRevoke.setPersonalError(new Error('should not be called before page clears'))
  const origPersonal = require.cache[backendServicePath].exports.personal
  require.cache[backendServicePath].exports.personal = (...args) => {
    personalFetched = true
    return origPersonal(...args)
  }
  await assert.rejects(
    () => immediateRevoke.itemService.getItemsLoadResult({ throwOnRevoked: true }),
    (error) =>
      error.code === 'FAMILY_UNAVAILABLE' &&
      error.inventoryAccessRevoked === true &&
      immediateRevoke.itemService.isFamilyAccessError(error) === true,
  )
  assert.strictEqual(personalFetched, false, 'throwOnRevoked 必须先抛给页面清屏，不得先挂起等个人补读')
  assert.strictEqual(immediateRevoke.familyService.readCachedFamilyState(), null)

  // R3-P1-1：clearItems(confirmedScope) 严格绑定目标库与 expectedFamilyId，绝不读取可变缓存
  const boundClear = createRuntime()
  const familyClearPayloads = []
  const personalClearActions = []
  boundClear.setFamilyHandler((data) => {
    familyClearPayloads.push(data)
    return ok({ cleared: true })
  })
  const origBoundPersonal = require.cache[backendServicePath].exports.personal
  require.cache[backendServicePath].exports.personal = (action, payload) => {
    if (action === 'clearItems') {
      personalClearActions.push(payload)
      return ok({ cleared: true })
    }
    return origBoundPersonal(action, payload)
  }

  // 即使缓存被改写成 family-b，clearItems('family:family-a') 仍固定发 expectedFamilyId: 'family-a'
  boundClear.familyService.writeCachedFamilyState({
    family: { id: 'family-b', status: 'active' },
    membership: { id: 'member-b', role: 'owner' },
  })
  await boundClear.itemService.clearItems('family:family-a')
  assert.strictEqual(familyClearPayloads.length, 1)
  assert.strictEqual(familyClearPayloads[0].action, 'clearItems')
  assert.strictEqual(familyClearPayloads[0].expectedFamilyId, 'family-a')
  assert.strictEqual(personalClearActions.length, 0)

  // 即使缓存被清空为 null，clearItems('family:family-a') 仍固定走家庭通道并带 expectedFamilyId: 'family-a'
  boundClear.familyService.writeCachedFamilyState(null)
  await boundClear.itemService.clearItems('family:family-a')
  assert.strictEqual(familyClearPayloads.length, 2)
  assert.strictEqual(familyClearPayloads[1].expectedFamilyId, 'family-a')
  assert.strictEqual(personalClearActions.length, 0)

  // 即使缓存指向 family-b，clearItems('personal') 仍固定走个人通道
  boundClear.familyService.writeCachedFamilyState({
    family: { id: 'family-b', status: 'active' },
    membership: { id: 'member-b', role: 'owner' },
  })
  await boundClear.itemService.clearItems('personal')
  assert.strictEqual(personalClearActions.length, 1)
  assert.strictEqual(familyClearPayloads.length, 2)

  // 非法显式 confirmedScope 直接拒绝，不发任何请求
  await assert.rejects(
    () => boundClear.itemService.clearItems(''),
    (error) => error.code === 'INVENTORY_SCOPE_CHANGED',
  )
  await assert.rejects(
    () => boundClear.itemService.clearItems('family:'),
    (error) => error.code === 'INVENTORY_SCOPE_CHANGED',
  )
  assert.strictEqual(familyClearPayloads.length, 2)
  assert.strictEqual(personalClearActions.length, 1)

  // 绑定清空遇 INVENTORY_SCOPE_CHANGED 时，清对应缓存且不误删已切换后的其他家庭状态
  boundClear.setFamilyHandler(() => denied('INVENTORY_SCOPE_CHANGED'))
  await assert.rejects(
    () => boundClear.itemService.clearItems('family:family-a'),
    (error) => error.code === 'INVENTORY_SCOPE_CHANGED',
  )
  assert.strictEqual(boundClear.familyService.readCachedFamilyState().family.id, 'family-b')

  delete require.cache[backendServicePath]
  delete require.cache[familyServicePath]
  delete require.cache[itemServicePath]
  console.log('family-cache-permission: permission, discovery and request race checks passed')
}

run().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
