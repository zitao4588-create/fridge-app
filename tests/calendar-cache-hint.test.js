const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { createRequire } = require('node:module')

const ROOT = path.resolve(__dirname, '..')

function loadPage(relative, itemService) {
  const filename = path.join(ROOT, relative)
  const actualRequire = createRequire(filename)
  const replacements = {
    '../../services/itemService': itemService,
    '../../services/reminderService': { getCalendarEvents: () => ({}) },
  }
  let definition
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    Page(page) { definition = page },
    require(name) { return replacements[name] || actualRequire(name) },
    wx: { showToast() {} },
    setTimeout() { return 0 },
    clearTimeout() {},
  })
  const page = {
    ...definition,
    data: JSON.parse(JSON.stringify(definition.data)),
    setData(patch, done) { Object.assign(this.data, patch); if (done) done() },
  }
  Object.assign(page.data, { year: 2026, monthIndex: 10, selectedDate: '2026-11-15' })
  return page
}

const ITEMS = [{ _id: 'a', name: '牛奶', expireDate: '2026-11-20', storageLocation: '冷藏' }]

function serviceWith(verifyResult, plainResult) {
  return {
    getItemsWithFamilyAccessCheckResult: () => verifyResult(),
    getItemsLoadResult: () => (plainResult || verifyResult)(),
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
    await view.loadItems() // 不重新校验权限的刷新失败，保留旧结果
    assert.equal(view.data.inventoryView.key, 'error-stale')
    assert.equal(view.data.inventoryView.showCard, true)
    assert.equal(view.data.inventoryView.canRetry, true)
    assert.equal(view.data.inventoryHasSnapshot, true)
  })

  test(`${label}：家庭权限无法确认时不展示旧的家庭数据`, async () => {
    let unverified = false
    const view = loadPage(page, serviceWith(async () => {
      if (unverified) {
        const error = new Error('timeout')
        error.inventoryAccessUnverified = true
        throw error
      }
      return { items: ITEMS, source: 'cache', permissionState: 'valid' }
    }))
    await view.loadItems({ verifyFamilyAccess: true })
    unverified = true
    await view.loadItems({ verifyFamilyAccess: true })
    assert.equal(view.data.inventoryView.key, 'permission-unverified')
    assert.equal(view.data.inventoryView.showCard, true)
    assert.equal(view.data.inventoryHasSnapshot, false)
    if (page.includes('calendar')) {
      assert.equal(view.inventoryItems.length, 0)
    } else {
      assert.equal(view.inventoryItems.length, 0)
    }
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
    const view = loadPage(page, serviceWith(() => {
      count += 1
      if (count === 1) {
        return Promise.resolve({ items: ITEMS, source: 'cloud', permissionState: 'personal' })
      }
      return new Promise((resolve, reject) => { resolveSecond = { resolve, reject } })
    }))

    await view.loadItems({ verifyFamilyAccess: true })
    assert.equal(view.snapshotScope, 'personal')
    assert.equal(view.data.inventoryHasSnapshot, true)

    const secondLoad = view.loadItems({ verifyFamilyAccess: true })
    assert.equal(view.data.inventoryHasSnapshot, true, '个人态切 Tab 不应同步清空已有快照导致闪骨架屏')
    assert.equal(view.data.inventoryView.key, 'refreshing')

    const err = new Error('unverified')
    err.inventoryAccessUnverified = true
    resolveSecond.reject(err)
    await secondLoad
    assert.equal(view.data.inventoryHasSnapshot, false, '个人态核权失败仍须立即清屏')
    assert.equal(view.inventoryItems.length, 0)
  })

  test(`${label}：家庭态切 Tab 严格同步清屏，无旧快照停留窗口`, async () => {
    let resolveSecond
    let count = 0
    const view = loadPage(page, serviceWith(() => {
      count += 1
      if (count === 1) {
        return Promise.resolve({ items: ITEMS, source: 'cloud', permissionState: 'valid' })
      }
      return new Promise((resolve) => { resolveSecond = resolve })
    }))

    await view.loadItems({ verifyFamilyAccess: true })
    assert.equal(view.snapshotScope, 'family')
    assert.equal(view.data.inventoryHasSnapshot, true)

    const secondLoad = view.loadItems({ verifyFamilyAccess: true })
    assert.equal(view.data.inventoryHasSnapshot, false, '家庭态核权期间必须同步清屏')
    assert.equal(view.inventoryItems.length, 0)

    resolveSecond({ items: ITEMS, source: 'cloud', permissionState: 'valid' })
    await secondLoad
    assert.equal(view.data.inventoryHasSnapshot, true)
  })

  test(`${label}：非核权补读遇家庭失权先立即清屏再补读个人库存，且 snapshotScope/scopeId 保持 personal 一致`, async () => {
    const plainOpts = []
    let resolvePersonalReload = null
    const service = {
      getItemsWithFamilyAccessCheckResult: (opts) => {
        if (opts && opts.forceRefresh) {
          return new Promise((resolve) => {
            resolvePersonalReload = () =>
              resolve({ items: [], source: 'cloud', permissionState: 'revoked', scope: 'personal' })
          })
        }
        return Promise.resolve({ items: ITEMS, source: 'cloud', permissionState: 'valid', scope: 'family:fam-x' })
      },
      getItemsLoadResult: async (opts) => {
        plainOpts.push(opts)
        const err = new Error('family unavailable')
        err.code = 'FAMILY_UNAVAILABLE'
        err.inventoryAccessRevoked = true
        throw err
      },
    }
    const view = loadPage(page, service)
    await view.loadItems({ verifyFamilyAccess: true })
    assert.equal(view.snapshotScope, 'family')
    assert.equal(view.snapshotScopeId, 'family:fam-x')

    // 触发非核权补读：须透传 throwOnRevoked: true，并在个人补读挂起期间立即清屏
    const reloadPromise = view.loadItems()
    await new Promise((r) => setImmediate(r))
    assert.equal(plainOpts[0].throwOnRevoked, true)
    assert.equal(view.data.inventoryHasSnapshot, false, '家庭失权后等待个人补读期间绝不可残留旧家庭行')
    assert.equal(view.inventoryItems.length, 0)

    // 个人补读完成（permissionState: revoked / scope: personal）后归属状态完全统一为 personal
    resolvePersonalReload()
    await reloadPromise
    assert.equal(view.snapshotScope, 'personal')
    assert.equal(view.snapshotScopeId, 'personal')
    assert.equal(view.data.inventoryView.key, 'permission-revoked')
  })

  test(`${label}：家庭归属变化（INVENTORY_SCOPE_CHANGED）遇并发写入挂起必须立即清屏，绝不留旧家庭数据或同步中`, async () => {
    const flush = () => new Promise((r) => setImmediate(r))
    let rejectInflightRefresh = null
    let rejectVerifyRetry = null
    let resolvePendingConsume = null
    let verifyCalls = 0
    const service = {
      getItemsWithFamilyAccessCheckResult: (opts) => {
        verifyCalls += 1
        if (opts && opts.forceRefresh) {
          return new Promise((resolve, reject) => {
            rejectVerifyRetry = reject
          })
        }
        return Promise.resolve({
          items: ITEMS,
          source: 'cloud',
          permissionState: 'valid',
          scope: 'family:fam-a',
        })
      },
      getItemsLoadResult: () =>
        new Promise((resolve, reject) => {
          rejectInflightRefresh = reject
        }),
      consumeItem: () =>
        new Promise((resolve) => {
          resolvePendingConsume = () => resolve({ type: 'remove', undoToken: 'u-stale' })
        }),
    }

    const view = loadPage(page, service)
    await view.loadItems({ verifyFamilyAccess: true })
    assert.equal(view.snapshotScopeId, 'family:fam-a')
    assert.equal(view.data.inventoryHasSnapshot, true)
    assert.equal(view.inventoryItems.length, 1)

    // 复现 GPT R3-P0-1：家庭 A 列表刷新在途 + 一笔用掉请求挂起（pendingWriteCount = 1）
    const refreshPromise = view.loadItems()
    const consumePromise = view.consumeFood(view.inventoryItems[0])
    assert.equal(view.pendingWriteCount, 1)
    assert.equal(view.data.inventoryView.key, 'refreshing')

    // 即使错误文案仍含旧提示，只要错误码是 INVENTORY_SCOPE_CHANGED，也绝不得跳过清屏
    const scopeError = Object.assign(new Error('库存状态已变化，请重试'), {
      code: 'INVENTORY_SCOPE_CHANGED',
      inventoryAccessUnverified: true,
    })
    rejectInflightRefresh(scopeError)
    await flush()

    // 触发权限重验挂起期间就必须已经清屏，绝不能残留家庭 A 食材或 refreshing 状态
    assert.equal(verifyCalls, 2)
    assert.equal(view.data.inventoryHasSnapshot, false, '归属变化后必须立即清屏')
    assert.equal(view.inventoryItems.length, 0)
    assert.equal(view.pendingWriteCount, 0)
    assert.notEqual(view.data.inventoryView.key, 'refreshing')

    // 权限重验仍失败时进入安全无快照态且 loading 复位为 false
    rejectVerifyRetry(
      Object.assign(new Error('库存归属已变化，请重新读取'), {
        code: 'INVENTORY_SCOPE_CHANGED',
        inventoryAccessUnverified: true,
      }),
    )
    await refreshPromise
    assert.equal(view.data.inventoryHasSnapshot, false)
    assert.equal(view.inventoryItems.length, 0)
    assert.equal(view.data.loading, false)
    assert.equal(view.data.inventoryView.key, 'permission-unverified')

    // 挂起的旧写回执迟到返回时受 clearEpoch 拦截，绝不污染已清屏状态
    resolvePendingConsume()
    await consumePromise
    assert.equal(view.data.inventoryHasSnapshot, false)
    assert.equal(view.inventoryItems.length, 0)
    assert.equal(view.data.loading, false)
  })

  test(`${label}：同范围并发写入挂起遇 INVENTORY_REVISION_CHANGED 正常等待写回执重读，不误清屏`, async () => {
    const updatedItems = [
      { _id: 'b', name: '鲜鸡蛋', expireDate: '2026-11-22', storageLocation: '冷藏' },
    ]
    let rejectFirstRefresh = null
    let resolveConsume = null
    let verifyCalls = 0
    let plainCalls = 0
    const service = {
      getItemsWithFamilyAccessCheckResult: async () => {
        verifyCalls += 1
        return {
          items: ITEMS,
          source: 'cloud',
          permissionState: 'valid',
          scope: 'family:fam-a',
        }
      },
      getItemsLoadResult: () => {
        plainCalls += 1
        if (plainCalls === 1) {
          return new Promise((resolve, reject) => {
            rejectFirstRefresh = reject
          })
        }
        return Promise.resolve({
          items: updatedItems,
          source: 'cloud',
          permissionState: 'valid',
          scope: 'family:fam-a',
        })
      },
      consumeItem: () =>
        new Promise((resolve) => {
          resolveConsume = () => resolve({ type: 'remove', undoToken: 'u-ok' })
        }),
    }

    const view = loadPage(page, service)
    await view.loadItems({ verifyFamilyAccess: true })
    assert.equal(verifyCalls, 1)
    assert.equal(view.data.inventoryHasSnapshot, true)
    assert.equal(view.inventoryItems.length, 1)

    // 同范围下列表刷新在途 + 一笔用掉写操作挂起（pendingWriteCount = 1）
    const refreshPromise = view.loadItems()
    const consumePromise = view.consumeFood(view.inventoryItems[0])
    assert.equal(view.pendingWriteCount, 1)

    // 旧列表回执命中同范围修订号变化 INVENTORY_REVISION_CHANGED：不误清屏、不额外触发核权
    rejectFirstRefresh(
      Object.assign(new Error('库存状态已变化，请重试'), {
        code: 'INVENTORY_REVISION_CHANGED',
        inventoryAccessUnverified: true,
      }),
    )
    await refreshPromise
    assert.equal(view.data.inventoryHasSnapshot, true, '同范围并发写期间不得误清屏')
    assert.equal(view.inventoryItems.length, 1)
    assert.equal(view.pendingWriteCount, 1)
    assert.equal(verifyCalls, 1)

    // 待挂起的用掉写回执完成后，自动触发最新列表重读并刷新结果
    resolveConsume()
    await consumePromise
    assert.equal(plainCalls, 2)
    assert.equal(view.pendingWriteCount, 0)
    assert.equal(view.data.loading, false)
    assert.equal(view.data.inventoryHasSnapshot, true)
    assert.equal(view.inventoryItems.length, 1)
    assert.equal(view.inventoryItems[0]._id, 'b')
    assert.equal(view.data.inventoryView.key, 'success')
  })

  test(`${label}：并发权限超时（INVENTORY_ACCESS_UNVERIFIED）即便 pendingWriteCount=1 也必须立即清屏`, async () => {
    const flush = () => new Promise((r) => setImmediate(r))
    let rejectInflightRefresh = null
    let rejectVerifyRetry = null
    let resolvePendingConsume = null
    let verifyCalls = 0
    const service = {
      getItemsWithFamilyAccessCheckResult: (opts) => {
        verifyCalls += 1
        if (opts && opts.forceRefresh) {
          return new Promise((resolve, reject) => {
            rejectVerifyRetry = reject
          })
        }
        return Promise.resolve({
          items: ITEMS,
          source: 'cloud',
          permissionState: 'valid',
          scope: 'family:fam-a',
        })
      },
      getItemsLoadResult: () =>
        new Promise((resolve, reject) => {
          rejectInflightRefresh = reject
        }),
      consumeItem: () =>
        new Promise((resolve) => {
          resolvePendingConsume = () => resolve({ type: 'remove', undoToken: 'u-unverified' })
        }),
    }

    const view = loadPage(page, service)
    await view.loadItems({ verifyFamilyAccess: true })
    assert.equal(view.data.inventoryHasSnapshot, true)
    assert.equal(view.inventoryItems.length, 1)

    const refreshPromise = view.loadItems()
    const consumePromise = view.consumeFood(view.inventoryItems[0])
    assert.equal(view.pendingWriteCount, 1)

    // 并发权限超时产生 INVENTORY_ACCESS_UNVERIFIED：绝不得走等待写回执分支
    rejectInflightRefresh(
      Object.assign(new Error('家庭权限状态待重新确认'), {
        code: 'INVENTORY_ACCESS_UNVERIFIED',
        inventoryAccessUnverified: true,
      }),
    )
    await flush()

    assert.equal(verifyCalls, 2)
    assert.equal(view.data.inventoryHasSnapshot, false, '并发权限超时必须立即清屏')
    assert.equal(view.inventoryItems.length, 0)
    assert.equal(view.pendingWriteCount, 0)
    assert.notEqual(view.data.inventoryView.key, 'refreshing')

    // 重验同样返回 INVENTORY_ACCESS_UNVERIFIED（即便缺布尔标志）：稳定落入安全无快照态
    rejectVerifyRetry(
      Object.assign(new Error('家庭权限状态待重新确认'), {
        code: 'INVENTORY_ACCESS_UNVERIFIED',
      }),
    )
    await refreshPromise
    assert.equal(view.data.inventoryHasSnapshot, false)
    assert.equal(view.inventoryItems.length, 0)
    assert.equal(view.data.loading, false)
    assert.equal(view.data.inventoryView.key, 'permission-unverified')

    resolvePendingConsume()
    await consumePromise
    assert.equal(view.data.inventoryHasSnapshot, false)
    assert.equal(view.inventoryItems.length, 0)
  })

  test(`${label}：缓存命中 family:a 后渲染前 getInventoryScope 已变为 personal，拒绝渲染旧家庭数据并立即清屏`, async () => {
    const flush = () => new Promise((r) => setImmediate(r))
    const familyAOnlyItems = [
      { _id: 'fam-a-only', name: '家庭A鲜奶', expireDate: '2026-11-20', storageLocation: '冷藏' },
    ]
    let currentScope = 'family:a'
    let verifyCalls = 0
    let resolveVerifyRetry = null
    const service = {
      getInventoryScope: () => currentScope,
      getItemsWithFamilyAccessCheckResult: (opts) => {
        verifyCalls += 1
        if (opts && opts.forceRefresh) {
          return new Promise((resolve) => {
            resolveVerifyRetry = () =>
              resolve({
                items: [],
                source: 'cloud',
                permissionState: 'revoked',
                scope: 'personal',
              })
          })
        }
        return Promise.resolve({
          items: ITEMS,
          source: 'cloud',
          permissionState: 'valid',
          scope: 'family:a',
        })
      },
      getItemsLoadResult: () =>
        Promise.resolve({
          items: familyAOnlyItems,
          source: 'cache',
          permissionState: 'valid',
          scope: 'family:a',
        }),
    }

    const view = loadPage(page, service)
    const renderedPatches = []
    const rawSetData = view.setData.bind(view)
    view.setData = function (patch, done) {
      renderedPatches.push(JSON.parse(JSON.stringify(patch)))
      return rawSetData(patch, done)
    }

    await view.loadItems({ verifyFamilyAccess: true })
    assert.equal(view.snapshotScopeId, 'family:a')
    renderedPatches.length = 0

    // 非核权刷新命中 family:a 缓存，但在 .then 渲染微任务执行前归属已切换为 personal
    const refreshPromise = view.loadItems()
    currentScope = 'personal'
    await flush()

    assert.equal(verifyCalls, 2, '渲染前发现归属不一致须立即触发权限复核重拉')
    assert.equal(view.data.inventoryHasSnapshot, false, '必须拒绝渲染家庭 A 缓存并立即清屏')
    assert.equal(view.inventoryItems.length, 0)
    assert.equal(
      JSON.stringify(renderedPatches).includes('家庭A鲜奶'),
      false,
      '任何 setData 补丁都绝不得出现旧家庭 A 食材',
    )

    resolveVerifyRetry()
    await refreshPromise
    assert.equal(view.data.loading, false)
    assert.equal(view.snapshotScope, 'personal')
    assert.equal(view.snapshotScopeId, 'personal')
    assert.equal(view.inventoryItems.length, 0)
    assert.equal(view.data.inventoryView.key, 'permission-revoked')

    // 核权分支若返回 family:a 后渲染前已切 personal，同样拒绝渲染并落入安全清屏态
    currentScope = 'family:a'
    const verifyOnlyPromise = view.loadItems({ verifyFamilyAccess: true })
    currentScope = 'personal'
    await verifyOnlyPromise
    assert.equal(view.data.inventoryHasSnapshot, false)
    assert.equal(view.inventoryItems.length, 0)
    assert.equal(view.data.loading, false)
    assert.equal(view.data.inventoryView.key, 'permission-unverified')
  })

  test(`${label}：R5 同家庭缓存放行后、页面渲染前并发权限超时使 accessEpoch 失效，即便 pendingWriteCount=1 也拒绝渲染并立即清屏`, async () => {
    const flush = () => new Promise((r) => setImmediate(r))
    const staleCachedItems = [
      { _id: 'fam-stale-1', name: '旧家庭缓存奶', expireDate: '2026-11-20', storageLocation: '冷藏' },
    ]
    let currentAccessEpoch = 1
    let verifyCalls = 0
    let rejectVerifyRetry = null
    let resolvePendingConsume = null
    const service = {
      getInventoryScope: () => 'family:a',
      getInventoryAccessEpoch: () => currentAccessEpoch,
      getItemsWithFamilyAccessCheckResult: (opts) => {
        verifyCalls += 1
        if (opts && opts.forceRefresh) {
          return new Promise((resolve, reject) => {
            rejectVerifyRetry = reject
          })
        }
        return Promise.resolve({
          items: ITEMS,
          source: 'cloud',
          permissionState: 'valid',
          scope: 'family:a',
          accessEpoch: currentAccessEpoch,
        })
      },
      getItemsLoadResult: () =>
        Promise.resolve({
          items: staleCachedItems,
          source: 'cache',
          permissionState: 'valid',
          scope: 'family:a',
          accessEpoch: 1,
        }),
      consumeItem: () =>
        new Promise((resolve) => {
          resolvePendingConsume = () => resolve({ type: 'remove', undoToken: 'u-epoch' })
        }),
    }

    const view = loadPage(page, service)
    const renderedPatches = []
    const rawSetData = view.setData.bind(view)
    view.setData = function (patch, done) {
      renderedPatches.push(JSON.parse(JSON.stringify(patch)))
      return rawSetData(patch, done)
    }

    await view.loadItems({ verifyFamilyAccess: true })
    assert.equal(view.data.inventoryHasSnapshot, true)
    assert.equal(view.inventoryItems.length, 1)
    renderedPatches.length = 0

    // 同家庭缓存先通过服务层检查（携带 accessEpoch=1）且页面有 1 笔写操作在途
    const refreshPromise = view.loadItems()
    const consumePromise = view.consumeFood(view.inventoryItems[0])
    assert.equal(view.pendingWriteCount, 1)

    // 在页面 .then 渲染微任务执行前，另一笔读取超时令 accessEpoch 升至 2（家庭 ID 仍为 family:a）
    currentAccessEpoch = 2
    await flush()

    assert.equal(verifyCalls, 2, '渲染前发现 accessEpoch 失效必须立即触发权限重验')
    assert.equal(view.data.inventoryHasSnapshot, false, '必须立即清屏，绝不保留旧家庭缓存')
    assert.equal(view.inventoryItems.length, 0)
    assert.equal(view.pendingWriteCount, 0)
    assert.equal(
      JSON.stringify(renderedPatches).includes('旧家庭缓存奶'),
      false,
      '任何 setData 补丁都绝不得渲染过期的旧家庭缓存食材',
    )

    // 重验权限仍超时失败 -> 保持无快照安全态，且迟到写回执不污染界面
    rejectVerifyRetry(
      Object.assign(new Error('家庭权限状态待重新确认'), {
        code: 'INVENTORY_ACCESS_UNVERIFIED',
        inventoryAccessUnverified: true,
      }),
    )
    await refreshPromise
    assert.equal(view.data.inventoryHasSnapshot, false)
    assert.equal(view.inventoryItems.length, 0)
    assert.equal(view.data.loading, false)
    assert.equal(view.data.inventoryView.key, 'permission-unverified')

    resolvePendingConsume()
    await consumePromise
    assert.equal(view.data.inventoryHasSnapshot, false)
    assert.equal(view.inventoryItems.length, 0)
  })
}

test('日历页：支持直接用掉/5秒撤销、优先食材点选操作、乐观锁与家庭写失权清屏', async () => {
  const calls = { consume: [], undo: [], del: [], verify: 0, toasts: [] }
  let failConsume = null
  const filename = path.join(ROOT, 'pages/calendar/calendar.js')
  const actualRequire = createRequire(filename)
  let serverItems = [
    { _id: 'm1', name: '鲜牛奶', category: '乳制品', storageLocation: '冷藏', expireDate: '2026-11-15', updatedAt: 999, quantityTracked: true, quantity: 2 },
  ]
  const itemService = {
    getItemsWithFamilyAccessCheckResult: async () => {
      calls.verify += 1
      return { items: serverItems.slice(), source: 'cloud', permissionState: 'personal' }
    },
    getItemsLoadResult: async () => ({ items: serverItems.slice(), source: 'cloud', permissionState: 'personal' }),
    consumeItem: async (...args) => {
      calls.consume.push(args)
      if (failConsume) throw failConsume
      serverItems[0].quantity -= 1
      return { type: 'decrease', undoToken: 'cal-u1', quantityBefore: 2 }
    },
    undoConsume: async (record) => {
      calls.undo.push(record)
      serverItems[0].quantity += 1
    },
    deleteItem: async (...args) => {
      calls.del.push(args)
      serverItems = []
    },
  }
  let definition
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    Page(p) { definition = p },
    require(name) {
      if (name === '../../services/itemService') return itemService
      return actualRequire(name)
    },
    wx: {
      showToast(opts) { calls.toasts.push(opts.title) },
      showLoading() {},
      hideLoading() {},
      vibrateShort() {},
      showModal(opts) { opts.success({ confirm: true }) },
    },
    setTimeout() { return 0 },
    clearTimeout() {},
  })
  const cal = {
    ...definition,
    data: JSON.parse(JSON.stringify(definition.data)),
    setData(patch) { Object.assign(this.data, patch) },
  }
  Object.assign(cal.data, { year: 2026, monthIndex: 10, selectedDate: '2026-11-15' })

  await cal.loadItems({ verifyFamilyAccess: true })
  assert.equal(cal.data.selectedItems.length, 1)
  assert.ok(cal.data.selectedItems[0].badgeText)

  // 点击优先食材打开操作弹层
  cal.handlePriorityItemTap({ currentTarget: { dataset: { id: 'm1' } } })
  assert.equal(cal.data.listPanelVisible, true)
  assert.equal(cal.data.listPanelItems[0]._id, 'm1')

  // 行内用掉 + 透传 updatedAt + 撤销
  await cal.consumeFood(cal.inventoryItems[0])
  assert.deepEqual(calls.consume[0], ['m1', 999])
  assert.equal(cal.data.undoConsumeVisible, true)
  assert.equal(cal.data.noticeMessage, '已用掉「鲜牛奶」1，剩余 1')

  await cal.handleUndoConsume()
  assert.equal(calls.undo.length, 1)
  assert.equal(cal.data.noticeMessage, '已撤销本次库存变更')

  // 家庭写失权立即清屏
  failConsume = Object.assign(new Error('not in family'), { code: 'NOT_IN_FAMILY' })
  const verifyBefore = calls.verify
  await cal.consumeFood(cal.inventoryItems[0])
  assert.equal(calls.verify, verifyBefore + 1)

  // 删除透传 updatedAt
  cal.handleDelete({ currentTarget: { dataset: { id: 'm1', name: '鲜牛奶' } } })
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(calls.del[0], ['m1', 999])
})

test('日历页：并发 NOT_FOUND/ITEM_NOT_FOUND 提示并刷新，同家庭核权通过恢复统计抽屉且跨家庭/失权不恢复', async () => {
  const toasts = []
  const loadOpts = []
  let familyState = { family: { id: 'fam-a', name: '甲家', memberCount: 2 }, membership: { role: 'owner' } }
  let permissionState = 'valid'
  let deferResolve = null
  const items = [
    { _id: 'c1', name: '酸奶', category: '乳制品', storageLocation: '冷藏', expireDate: '2026-11-15', updatedAt: 55 },
  ]

  const filename = path.join(ROOT, 'pages/calendar/calendar.js')
  const actualRequire = createRequire(filename)
  let definition
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    Page(p) { definition = p },
    getApp() { return { globalData: {} } },
    require(name) {
      if (name === '../../services/familyService') {
        return { readCachedFamilyState: () => familyState }
      }
      if (name === '../../services/itemService') {
        return {
          consumeItem: async () => { throw Object.assign(new Error('gone'), { code: 'ITEM_NOT_FOUND' }) },
          deleteItem: async () => { throw Object.assign(new Error('gone'), { code: 'NOT_FOUND' }) },
          getItemsLoadResult: async (opts) => {
            loadOpts.push(opts)
            return { items, source: 'cloud', permissionState }
          },
          getItemsWithFamilyAccessCheckResult: (opts) => {
            loadOpts.push(opts)
            if (deferResolve === 'defer') {
              return new Promise((resolve) => {
                deferResolve = () => resolve({ items, source: 'cloud', permissionState })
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

  const cal = {
    ...definition,
    data: JSON.parse(JSON.stringify(definition.data)),
    setData(patch) { Object.assign(this.data, patch) },
  }
  Object.assign(cal.data, { year: 2026, monthIndex: 10, selectedDate: '2026-11-15' })

  await cal.loadItems({ verifyFamilyAccess: true })
  await cal.consumeFood(cal.inventoryItems[0])
  assert.equal(toasts.at(-1), '这条食材刚才已被用完或删除，已为你刷新')
  assert.equal(loadOpts.at(-1).forceRefresh, true)

  cal.handleDelete({ currentTarget: { dataset: { id: 'c1', name: '酸奶' } } })
  await new Promise((r) => setImmediate(r))
  assert.equal(toasts.at(-1), '这条食材刚才已被用完或删除，已为你刷新')
  assert.equal(loadOpts.at(-1).forceRefresh, true)

  // 打开统计抽屉并滚动 -> onShow 同步清屏 -> 同 fam-a 核权通过自动恢复抽屉与滚动位置
  cal.handleStatsTap({ currentTarget: { dataset: { type: 'total' } } })
  assert.equal(cal.data.listPanelVisible, true)
  cal.handleListPanelScroll({ detail: { scrollTop: 185 } })
  deferResolve = 'defer'
  cal.onShow()
  assert.equal(cal.data.inventoryHasSnapshot, false)
  assert.equal(cal.data.listPanelVisible, false)
  assert.equal(cal.data.listPanelScrollTop, 0)
  deferResolve()
  await new Promise((r) => setImmediate(r))
  await new Promise((r) => setImmediate(r))
  assert.equal(cal.data.listPanelVisible, true, '同家庭核权通过应恢复原统计抽屉')
  assert.equal(cal.data.listPanelTitle, '全部库存')
  assert.equal(cal.data.listPanelScrollTop, 185, '同家庭恢复抽屉应同步恢复原滚动位置')

  // 失权回退个人后不恢复原家庭抽屉，且归属修正为 personal
  deferResolve = 'defer'
  cal.onShow()
  familyState = null
  permissionState = 'revoked'
  deferResolve()
  await new Promise((r) => setImmediate(r))
  await new Promise((r) => setImmediate(r))
  assert.equal(cal.data.listPanelVisible, false, '失权后绝不恢复旧家庭抽屉')
  assert.equal(cal.data.listPanelScrollTop, 0)
  assert.equal(cal.snapshotScope, 'personal')
  assert.equal(cal.snapshotScopeId, 'personal')

  // 全无有效日期的库存进入 hasOnlyUnknownDates 引导态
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
