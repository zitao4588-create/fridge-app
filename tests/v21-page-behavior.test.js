const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { createRequire } = require('node:module')

function pageRuntime(relative, replacements, wx = {}, globals = {}) {
  const filename = path.resolve(__dirname, '..', relative)
  const actualRequire = createRequire(filename)
  let definition
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    Page(page) { definition = page },
    require(name) { return replacements[name] || actualRequire(name) },
    wx, setTimeout, clearTimeout, ...globals,
  })
  return {
    ...definition,
    data: JSON.parse(JSON.stringify(definition.data)),
    setData(patch, done) { Object.assign(this.data, patch); if (done) done() },
  }
}

async function run() {
  let rejectLoad
  const pending = new Promise((_, reject) => { rejectLoad = reject })
  const itemService = { getItemsWithFamilyAccessCheckResult: () => pending }
  const home = pageRuntime('pages/index/index.js', { '../../services/itemService': itemService })
  home.data.inventoryHasSnapshot = true
  home.inventoryItems = [{ _id: 'synthetic-item', name: '合成测试' }]
  Object.assign(home.data, {
    foodDetailVisible: true, selectedFood: home.inventoryItems[0],
    listPanelVisible: true, listPanelGroups: [{ items: home.inventoryItems }],
    draggingFood: home.inventoryItems[0], draggingFoodVisible: true,
    undoConsumeVisible: true,
  })
  home.lastConsumption = { undoToken: 'synthetic-event' }
  const loading = home.loadItems({ verifyFamilyAccess: true })
  assert.equal(home.data.inventoryHasSnapshot, false)
  assert.equal(home.data.foodDetailVisible, false)
  assert.equal(home.data.selectedFood, null)
  assert.equal(home.data.draggingFood, null)
  assert.equal(home.data.listPanelVisible, false)
  assert.equal(home.lastConsumption, null)
  const error = new Error('synthetic permission failure')
  error.inventoryAccessUnverified = true
  rejectLoad(error)
  await loading
  assert.equal(home.data.selectedFood, null)
  assert.equal(home.data.inventoryView.key, 'permission-unverified')

  let resolveConsume
  const delayedConsume = pageRuntime('pages/index/index.js', {
    '../../services/itemService': {
      consumeItem: () => new Promise(resolve => { resolveConsume = resolve }),
      getItemsWithFamilyAccessCheckResult: async () => { throw error },
    },
  })
  delayedConsume.inventoryLoadRequestId = 1
  delayedConsume.consumeFood({ _id: 'synthetic-stale', name: '不应重新显示的食材', quantity: 2 })
  await delayedConsume.loadItems({ verifyFamilyAccess: true })
  resolveConsume({ type: 'decrease', undoToken: 'synthetic-stale-event' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(delayedConsume.data.undoConsumeVisible, false)
  assert.equal(delayedConsume.data.noticeMessage, '')
  assert.equal(delayedConsume.lastConsumption, null)
  assert.equal(delayedConsume.data.consuming, false)

  const rows = Array.from({ length: 100 }, (_, index) => ({
    _id: `synthetic-${index}`, name: '合成牛奶', category: '乳制品',
    expireDate: '2030-01-01', storageLocation: '冷藏', quantity: 3, quantityTracked: true,
  }))
  const loaded = pageRuntime('pages/index/index.js', {
    '../../services/itemService': { getItemsLoadResult: async () => ({ items: rows, source: 'cloud', permissionState: 'personal', scope: 'personal' }) },
  })
  const patches = []
  const originalSetData = loaded.setData
  loaded.setData = function (patch) { patches.push(patch); originalSetData.call(this, patch) }
  await loaded.loadItems()
  assert.equal(loaded.data.itemCount, 100)
  assert.equal(loaded.inventoryItems.length, 100)
  assert.equal(loaded.data.homeZones.reduce((n, zone) => n + zone.items.length, 0), 100)
  assert.ok(patches.every(patch => !Object.hasOwn(patch, 'allItems')))

  // 数据管理页基础清空与归属切换阻断（携带匹配 scope，并严格将 confirmedScope 传入 clearItems）
  let state = null
  let clearCount = 0
  const clearCalls = []
  let dialog
  const management = pageRuntime('pages/data-management/data-management.js', {
    '../../services/familyService': { refreshFamilyState: async () => state },
    '../../services/itemService': {
      getItemsLoadResult: async () => ({
        items: [{ _id: 'item-1' }],
        permissionState: state ? 'valid' : 'personal',
        scope: state ? `family:${state.family.id}` : 'personal',
      }),
      clearItems: async (confirmedScope) => {
        clearCount++
        clearCalls.push(confirmedScope)
      },
    },
  }, { showModal(options) { dialog = options }, showToast() {} })
  await management.loadScope()
  assert.equal(management.data.inventoryScopeText, '当前个人库存 · 共 1 项')
  assert.equal(management.data.canClear, true)
  assert.equal(management.data.scopeError, false)
  assert.match(management.data.clearWarningText, /个人冰箱/)
  assert.doesNotMatch(management.data.clearWarningText, /家庭成员/)
  management.handleClearAll()
  await dialog.success({ confirm: false })
  assert.equal(clearCount, 0)
  await dialog.success({ confirm: true })
  assert.equal(clearCount, 1)
  assert.deepEqual(clearCalls, ['personal'], '个人态清空必须把 confirmedScope="personal" 传入 clearItems')
  assert.equal(management.data.canClear, false)
  assert.equal(management.data.itemCount, 0)
  assert.equal(management.data.emptyHint, '当前库存已经是空的，无需清空')
  state = { family: { id: 'synthetic-family' }, membership: { role: 'editor' } }
  await management.loadScope()
  assert.equal(management.data.canClear, false)
  assert.equal(management.data.scopeError, false)
  state.membership.role = 'owner'
  await management.loadScope()
  assert.match(management.data.clearWarningText, /所有家庭成员/)
  management.handleClearAll()
  await dialog.success({ confirm: true })
  assert.equal(clearCount, 2)
  assert.deepEqual(
    clearCalls,
    ['personal', 'family:synthetic-family'],
    '家庭态清空必须把 confirmedScope="family:synthetic-family" 传入 clearItems',
  )
  assert.equal(management.data.canClear, false)
  assert.equal(management.data.itemCount, 0)
  await management.loadScope()
  management.handleClearAll()
  state = null
  await dialog.success({ confirm: true })
  assert.equal(clearCount, 2, 'changed inventory scope must not clear personal inventory')
  assert.equal(management.data.canClear, false)
  assert.equal(management.data.itemCount, null)
  assert.equal(management.data.scopeError, true)

  // R2-P2-4：缺读取接口时默认收起危险清空入口
  const dmWithoutReader = pageRuntime('pages/data-management/data-management.js', {
    '../../services/familyService': { refreshFamilyState: async () => null },
    '../../services/itemService': { clearItems: async () => {} },
  }, { showModal() {}, showToast() {} })
  await dmWithoutReader.loadScope()
  assert.equal(dmWithoutReader.data.canClear, false)
  assert.equal(dmWithoutReader.data.itemCount, null)
  assert.equal(dmWithoutReader.data.scopeError, true)

  // P2-4 & R2-P2-4：数据管理页精确 familyId 归属校验、计数展示、空库隐藏红卡、家庭 A vs 家庭 B 拦截
  let dmItems = [{ _id: '1' }, { _id: '2' }, { _id: '3' }]
  let dmState = null
  let dmPermissionState = 'personal'
  let dmReturnedScope = 'personal'
  let dmFailFamily = false
  let dmFailItems = false
  let lastLoadOptions = null
  const dmWithCount = pageRuntime('pages/data-management/data-management.js', {
    '../../services/familyService': {
      refreshFamilyState: async () => {
        if (dmFailFamily) throw new Error('network down')
        return dmState
      },
    },
    '../../services/itemService': {
      getItemsLoadResult: async (opts) => {
        lastLoadOptions = opts
        if (dmFailItems) throw new Error('items timeout')
        return { items: dmItems, permissionState: dmPermissionState, scope: dmReturnedScope }
      },
      clearItems: async () => { dmItems = [] },
    },
  }, { showModal(options) { dialog = options }, showToast() {} })
  await dmWithCount.loadScope()
  assert.equal(lastLoadOptions.forceRefresh, true)
  assert.equal(dmWithCount.data.inventoryScopeText, '当前个人库存 · 共 3 项')
  assert.equal(dmWithCount.data.canClear, true)
  assert.equal(dmWithCount.data.emptyHint, '')

  dmItems = []
  await dmWithCount.loadScope()
  assert.equal(dmWithCount.data.inventoryScopeText, '当前个人库存 · 共 0 项')
  assert.equal(dmWithCount.data.canClear, false)
  assert.equal(dmWithCount.data.scopeError, false)
  assert.equal(dmWithCount.data.emptyHint, '当前库存已经是空的，无需清空')

  dmState = { family: { id: 'fam-A' }, membership: { role: 'owner' } }
  dmPermissionState = 'valid'
  dmReturnedScope = 'family:fam-A'
  dmItems = [{ _id: 'a' }, { _id: 'b' }]
  await dmWithCount.loadScope()
  assert.equal(dmWithCount.data.inventoryScopeText, '当前家庭库存 · 共 2 项')
  assert.equal(dmWithCount.data.canClear, true)

  // R2-P2-4 关键拦截：家庭 A 核权却读到家庭 B 列表（同样 permissionState='valid'）-> 绝不混标、收起清空
  dmReturnedScope = 'family:fam-B'
  dmItems = [{ _id: 'b-only' }]
  await dmWithCount.loadScope()
  assert.equal(dmWithCount.data.canClear, false)
  assert.equal(dmWithCount.data.itemCount, null)
  assert.equal(dmWithCount.data.scopeError, true)
  assert.equal(dmWithCount.data.inventoryScopeText, '')
  assert.match(dmWithCount.data.message, /重新读取/)

  // P2-D：读数量期间失权回退 personal/revoked
  dmPermissionState = 'revoked'
  dmReturnedScope = 'personal'
  dmItems = [{ _id: 'personal-only' }]
  await dmWithCount.loadScope()
  assert.equal(dmWithCount.data.canClear, false)
  assert.equal(dmWithCount.data.itemCount, null)
  assert.equal(dmWithCount.data.scopeError, true)
  assert.equal(dmWithCount.data.inventoryScopeText, '')

  // P2-D：读数量失败时收起危险清空按钮
  dmPermissionState = 'valid'
  dmReturnedScope = 'family:fam-A'
  dmFailItems = true
  await dmWithCount.loadScope()
  assert.equal(dmWithCount.data.canClear, false)
  assert.equal(dmWithCount.data.itemCount, null)
  assert.equal(dmWithCount.data.scopeError, true)
  dmFailItems = false

  dmFailFamily = true
  await dmWithCount.loadScope()
  assert.equal(dmWithCount.data.canClear, false)
  assert.equal(dmWithCount.data.itemCount, null)
  assert.equal(dmWithCount.data.scopeError, true)

  // P2-3 & R2-P2-3：家庭共享页邀请竞态、alreadyInFamily 门禁、核验在途禁分享、断网与失效分离
  const sharedStorage = new Map()
  let switchTabUrl = ''
  let familyModalCount = 0
  let rejectInvite
  const pendingInvitePromise = new Promise((_, reject) => { rejectInvite = reject })
  const familyWx = {
    getStorageSync: key => sharedStorage.get(key),
    setStorageSync: (key, val) => sharedStorage.set(key, val),
    removeStorageSync: key => sharedStorage.delete(key),
    switchTab: ({ url }) => { switchTabUrl = url },
    showModal: (opts) => { familyModalCount++; if (opts && opts.success) opts.success({ confirm: true }) },
    showToast() {},
    stopPullDownRefresh() {},
  }
  let joinCalled = 0
  const familyInvitePage = pageRuntime('pages/family/family.js', {
    '../../services/familyService': {
      refreshFamilyState: async () => null,
      getInvitePreview: () => pendingInvitePromise,
      joinFamily: async () => { joinCalled++; return null },
    },
    '../../services/itemService': { invalidateItemsCache() {} },
  }, familyWx)
  familyInvitePage.onLoad({ invite: 'expired-code' })
  assert.equal(familyInvitePage.data.inviteLoading, true)
  await familyInvitePage.loadState()
  familyInvitePage.handleJoinFamily()
  assert.equal(joinCalled, 0, 'inviteLoading 期间禁止触发加入')
  const expiredErr = new Error('邀请已失效')
  expiredErr.code = 'INVITE_EXPIRED'
  rejectInvite(expiredErr)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(familyInvitePage.data.inviteLoading, false)
  assert.equal(familyInvitePage.data.inviteError, '该邀请已过期或已撤回，请让家人重新发送')
  assert.equal(familyInvitePage.data.showCreateAfterInviteError, false)
  familyInvitePage.handleShowCreateAfterInviteError()
  assert.equal(familyInvitePage.data.showCreateAfterInviteError, true)

  // P2-C：invitePreview 返回 alreadyInFamily=true 且独立 refreshFamilyState 超时 -> 绝不允许点击加入
  let blockedJoinCalled = 0
  const alreadyInPage = pageRuntime('pages/family/family.js', {
    '../../services/familyService': {
      refreshFamilyState: async () => { throw new Error('timeout') },
      getInvitePreview: async () => ({ familyName: '别人家', expiresAt: Date.now() + 3600_000, alreadyInFamily: true }),
      joinFamily: async () => { blockedJoinCalled++; return null },
    },
    '../../services/itemService': { invalidateItemsCache() {} },
  }, familyWx)
  alreadyInPage.onLoad({ invite: 'inv-other' })
  await alreadyInPage.loadState()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(alreadyInPage.data.stateConfirmed, false)
  assert.equal(alreadyInPage.data.invitePreview.alreadyInFamily, true)
  alreadyInPage.handleJoinFamily()
  assert.equal(blockedJoinCalled, 0, 'alreadyInFamily 或 state 未核验时绝不能触发加入')

  const futureExpiresAt = Date.now() + 60 * 60 * 1000
  const ownerStateTwo = {
    family: { id: 'fam-cache-1', name: '测试家庭', memberCount: 2 },
    membership: { id: 'm1', role: 'owner', status: 'active' },
    members: [
      { id: 'm1', role: 'owner', label: '我', isSelf: true, joinedAt: Date.UTC(2026, 10, 20, 4, 0, 0) },
      { id: 'm2', role: 'editor', label: '家庭成员 2', isSelf: false, joinedAt: Date.UTC(2026, 10, 21, 4, 0, 0) },
    ],
    migrationPending: false,
  }
  const ownerPage = pageRuntime('pages/family/family.js', {
    '../../services/familyService': {
      refreshFamilyState: async () => ownerStateTwo,
      createInvite: async () => ({ inviteCode: 'inv-live-1', familyName: '测试家庭', expiresAt: futureExpiresAt }),
      getInvitePreview: async () => ({ familyName: '测试家庭', expiresAt: futureExpiresAt, alreadyInFamily: true }),
      revokeInvite: async () => ({ revoked: true }),
      createFamily: async () => ownerStateTwo,
    },
    '../../services/itemService': { invalidateItemsCache() {} },
  }, familyWx)
  await ownerPage.loadState()
  assert.match(ownerPage.data.state.members[0].joinedAtText, /^2026-11-20 加入$/)
  assert.match(ownerPage.data.state.members[1].joinedAtText, /^2026-11-21 加入$/)
  familyModalCount = 0
  ownerPage.handleLeaveFamily()
  assert.equal(familyModalCount, 0, 'memberCount > 1 时创建者点解散不应弹试错窗')
  await ownerPage.handlePrepareInvite()
  assert.equal(ownerPage.data.inviteCode, 'inv-live-1')
  ownerPage.onUnload()

  // R2-P2-3 场景 1：核验在途期间禁止分享（onShareAppMessage 返回首页兜底），核验通过后才恢复分享链接
  let resolveVerify
  const verifyingOwner = pageRuntime('pages/family/family.js', {
    '../../services/familyService': {
      refreshFamilyState: async () => ownerStateTwo,
      getInvitePreview: () => new Promise(resolve => { resolveVerify = resolve }),
    },
    '../../services/itemService': { invalidateItemsCache() {} },
  }, familyWx)
  const loadPromise = verifyingOwner.loadState()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(verifyingOwner.data.inviteVerifying, true)
  assert.equal(verifyingOwner.data.inviteCode, '')
  assert.equal(verifyingOwner.onShareAppMessage().path, '/pages/index/index', '核验在途不得分享未核验邀请')
  resolveVerify({ familyName: '测试家庭', expiresAt: futureExpiresAt, alreadyInFamily: true })
  await loadPromise
  assert.equal(verifyingOwner.data.inviteVerifying, false)
  assert.equal(verifyingOwner.data.inviteCode, 'inv-live-1')
  assert.match(verifyingOwner.onShareAppMessage().path, /\?invite=inv-live-1$/)
  verifyingOwner.onUnload()

  // R2-P2-3 场景 2：普通网络错误保留本机缓存、暂停分享并支持「重试核验」恢复
  let networkDown = true
  const networkErrOwner = pageRuntime('pages/family/family.js', {
    '../../services/familyService': {
      refreshFamilyState: async () => ownerStateTwo,
      getInvitePreview: async () => {
        if (networkDown) throw new Error('网络连接失败，请重试')
        return { familyName: '测试家庭', expiresAt: futureExpiresAt, alreadyInFamily: true }
      },
    },
    '../../services/itemService': { invalidateItemsCache() {} },
  }, familyWx)
  await networkErrOwner.loadState()
  assert.equal(networkErrOwner.data.inviteVerifying, false)
  assert.equal(networkErrOwner.data.inviteCode, '')
  assert.equal(networkErrOwner.data.inviteVerifyError, '网络异常，暂无法核验邀请')
  assert.equal(networkErrOwner.data.inviteNotice, '')
  assert.equal(sharedStorage.has('fridge_family_invite_v1:fam-cache-1'), true, '普通断网不得误删本机缓存')
  assert.equal(networkErrOwner.onShareAppMessage().path, '/pages/index/index')

  networkDown = false
  await networkErrOwner.handleRetryInviteVerify()
  assert.equal(networkErrOwner.data.inviteVerifyError, '')
  assert.equal(networkErrOwner.data.inviteCode, 'inv-live-1')
  assert.match(networkErrOwner.onShareAppMessage().path, /\?invite=inv-live-1$/)
  networkErrOwner.onUnload()

  // R3-P2-2 & R4-P2-3 场景：服务端返回空回执、字段缺失或越界/非安全整数有效期（如 Number.MAX_VALUE / 超 48h）-> 绝不开放分享且不向 setTimeout 传超界值，保留本地记录供重试
  for (const malformedPreview of [
    null,
    undefined,
    {},
    { familyName: '测试家庭' },
    { familyName: '   ', expiresAt: futureExpiresAt },
    { familyName: '测试家庭', expiresAt: Number.NaN },
    { familyName: '测试家庭', expiresAt: Number.MAX_VALUE },
    { familyName: '测试家庭', expiresAt: Date.now() + 49 * 60 * 60 * 1000 },
    { familyName: '测试家庭', expiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000 },
    { familyName: '测试家庭', expiresAt: Date.now() + 1000.5 },
    { familyName: '测试家庭', expiresAt: 0 },
    { expiresAt: futureExpiresAt },
  ]) {
    let returnValid = false
    const scheduledDelays = []
    const malformedOwner = pageRuntime('pages/family/family.js', {
      '../../services/familyService': {
        refreshFamilyState: async () => ownerStateTwo,
        getInvitePreview: async () =>
          returnValid
            ? { familyName: '测试家庭', expiresAt: futureExpiresAt, alreadyInFamily: true }
            : malformedPreview,
      },
      '../../services/itemService': { invalidateItemsCache() {} },
    }, familyWx, {
      setTimeout: (_fn, delay) => {
        scheduledDelays.push(delay)
        return 1
      },
      clearTimeout() {},
    })
    await malformedOwner.loadState()
    assert.equal(malformedOwner.data.inviteVerifying, false)
    assert.equal(malformedOwner.data.inviteCode, '', '空/畸形或超界有效期回执绝不能重新开放分享')
    assert.equal(malformedOwner.data.inviteExpiresText, '', '畸形回执不得写出有效期文本')
    assert.ok(malformedOwner.data.inviteVerifyError, '空/畸形或超界回执必须进入可重试核验错误态')
    assert.equal(scheduledDelays.length, 0, '畸形或超界有效期绝不得向 setTimeout 传入定时值')
    assert.equal(sharedStorage.has('fridge_family_invite_v1:fam-cache-1'), true, '空/畸形回执须保留本机记录供重试')
    assert.equal(malformedOwner.onShareAppMessage().path, '/pages/index/index')

    returnValid = true
    await malformedOwner.handleRetryInviteVerify()
    assert.equal(malformedOwner.data.inviteVerifyError, '')
    assert.equal(malformedOwner.data.inviteCode, 'inv-live-1')
    assert.ok(malformedOwner.data.inviteExpiresText)
    assert.equal(scheduledDelays.length, 1)
    assert.ok(scheduledDelays[0] >= 0 && scheduledDelays[0] <= 48 * 60 * 60 * 1000)
    assert.match(malformedOwner.onShareAppMessage().path, /\?invite=inv-live-1$/)
    malformedOwner.onUnload()
  }

  // R4-P2-3 场景：被邀请方 loadInvitePreview 收到 expiresAt=Number.MAX_VALUE 或超 48h 同样拒收
  const maxValuePreviewPage = pageRuntime('pages/family/family.js', {
    '../../services/familyService': {
      refreshFamilyState: async () => null,
      getInvitePreview: async () => ({ familyName: '测试家庭', expiresAt: Number.MAX_VALUE }),
    },
    '../../services/itemService': { invalidateItemsCache() {} },
  }, familyWx)
  maxValuePreviewPage.onLoad({ invite: 'inv-max-value' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(maxValuePreviewPage.data.invitePreview, null)
  assert.match(maxValuePreviewPage.data.inviteError, /已过期或已撤回/)

  // R3-P2-2 场景：服务端明确返回已过期时间戳 -> 清理本机缓存并提示邀请已失效
  const expiredPreviewOwner = pageRuntime('pages/family/family.js', {
    '../../services/familyService': {
      refreshFamilyState: async () => ownerStateTwo,
      getInvitePreview: async () => ({ familyName: '测试家庭', expiresAt: Date.now() - 1000 }),
    },
    '../../services/itemService': { invalidateItemsCache() {} },
  }, familyWx)
  await expiredPreviewOwner.loadState()
  assert.equal(expiredPreviewOwner.data.inviteCode, '')
  assert.equal(expiredPreviewOwner.data.inviteVerifyError, '')
  assert.equal(sharedStorage.has('fridge_family_invite_v1:fam-cache-1'), false)
  assert.match(expiredPreviewOwner.data.inviteNotice, /邀请已失效/)
  expiredPreviewOwner.onUnload()

  // 恢复本地缓存，供后续 INVITE_USED 场景验证
  sharedStorage.set('fridge_family_invite_v1:fam-cache-1', {
    inviteCode: 'inv-live-1',
    expiresAt: futureExpiresAt,
    familyName: '测试家庭',
  })

  // R2-P2-3 场景 3：服务端明确返回失效码（INVITE_USED / INVITE_EXPIRED 等）-> 删除本机缓存并提示邀请已失效
  const invalidatedOwner = pageRuntime('pages/family/family.js', {
    '../../services/familyService': {
      refreshFamilyState: async () => ownerStateTwo,
      getInvitePreview: async () => {
        const err = new Error('邀请已经被使用')
        err.code = 'INVITE_USED'
        throw err
      },
    },
    '../../services/itemService': { invalidateItemsCache() {} },
  }, familyWx)
  await invalidatedOwner.loadState()
  assert.equal(invalidatedOwner.data.inviteCode, '')
  assert.equal(invalidatedOwner.data.inviteVerifyError, '')
  assert.equal(sharedStorage.has('fridge_family_invite_v1:fam-cache-1'), false)
  assert.match(invalidatedOwner.data.inviteNotice, /邀请已失效/)
  invalidatedOwner.onUnload()

  // 创建成功后支持一键跳转家庭冰箱
  const createdPage = pageRuntime('pages/family/family.js', {
    '../../services/familyService': {
      refreshFamilyState: async () => null,
      createFamily: async () => ({ ...ownerStateTwo, family: { ...ownerStateTwo.family, memberCount: 1 } }),
    },
    '../../services/itemService': { invalidateItemsCache() {} },
  }, familyWx)
  await createdPage.loadState()
  await createdPage.handleCreateFamily()
  assert.equal(createdPage.data.showGoHomeAction, true)
  createdPage.handleGoHome()
  assert.equal(switchTabUrl, '/pages/index/index')

  // R5-P2-3：新生成邀请返回 Number.MAX_VALUE / 超 48h / 浮点 / 0 等畸形有效期时，绝不落缓存或露出分享按钮
  for (const badExpiresAt of [
    Number.MAX_VALUE,
    Date.now() + 48 * 60 * 60 * 1000 + 60_000,
    Date.now() + 3600_000.5,
    0,
    Date.now() - 1000,
  ]) {
    sharedStorage.clear()
    const badCreateInvitePage = pageRuntime('pages/family/family.js', {
      '../../services/familyService': {
        refreshFamilyState: async () => ownerStateTwo,
        createInvite: async () => ({
          inviteCode: 'inv-bad-new',
          familyName: '测试家庭',
          expiresAt: badExpiresAt,
        }),
      },
      '../../services/itemService': { invalidateItemsCache() {} },
    }, familyWx)
    await badCreateInvitePage.loadState()
    await badCreateInvitePage.handlePrepareInvite()
    assert.equal(badCreateInvitePage.data.inviteCode, '', `畸形有效期 ${badExpiresAt} 不得露出邀请码与分享按钮`)
    assert.equal(badCreateInvitePage.data.inviteExpiresText, '')
    assert.match(badCreateInvitePage.data.pageError, /邀请信息异常/)
    assert.equal(sharedStorage.has('fridge_family_invite_v1:fam-cache-1'), false)
    assert.equal(badCreateInvitePage.onShareAppMessage().path, '/pages/index/index')
    badCreateInvitePage.onUnload()
  }

  // R6-P2-3：新生成邀请缺 familyName 或 inviteCode 为孤立代理字符 U+D800 时均拦截且 onShareAppMessage 绝不抛 URIError
  for (const badPayload of [
    { inviteCode: 'inv-no-name', expiresAt: futureExpiresAt },
    { inviteCode: 'inv-blank-name', familyName: '   ', expiresAt: futureExpiresAt },
    { inviteCode: '\uD800', familyName: '测试家庭', expiresAt: futureExpiresAt },
  ]) {
    sharedStorage.clear()
    const invalidPayloadPage = pageRuntime('pages/family/family.js', {
      '../../services/familyService': {
        refreshFamilyState: async () => ownerStateTwo,
        createInvite: async () => badPayload,
      },
      '../../services/itemService': { invalidateItemsCache() {} },
    }, familyWx)
    await invalidPayloadPage.loadState()
    await invalidPayloadPage.handlePrepareInvite()
    assert.equal(invalidPayloadPage.data.inviteCode, '')
    assert.match(invalidPayloadPage.data.pageError, /邀请信息异常/)
    assert.equal(sharedStorage.has('fridge_family_invite_v1:fam-cache-1'), false)
    assert.doesNotThrow(() => {
      assert.equal(invalidPayloadPage.onShareAppMessage().path, '/pages/index/index')
    })
    invalidPayloadPage.onUnload()
  }

  console.log('v2.1 page behavior: permission lifecycle, payload, atomic scope data-management and family UX checks passed')
}

run().catch(error => { console.error(error); process.exitCode = 1 })
