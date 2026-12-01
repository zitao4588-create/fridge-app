const assert = require('node:assert/strict')
const { createPage, createWxStorage, flushImmediate } = require('./helpers/mpHarness')

const pageRuntime = (rel, requireMap, wx = {}, globals = {}) =>
  createPage(rel, { requireMap, wx, globals: { setTimeout, clearTimeout, ...globals } })

async function run() {
  let rejectLoad
  const pending = new Promise((_, reject) => { rejectLoad = reject })
  const home = pageRuntime('pages/index/index.js', { '../../services/itemService': { getItemsWithFamilyAccessCheckResult: () => pending } })
  home.data.inventoryHasSnapshot = true
  home.inventoryItems = [{ _id: 'synthetic-item', name: '合成测试' }]
  Object.assign(home.data, {
    foodDetailVisible: true, selectedFood: home.inventoryItems[0],
    listPanelVisible: true, listPanelGroups: [{ items: home.inventoryItems }],
    draggingFood: home.inventoryItems[0], draggingFoodVisible: true, undoConsumeVisible: true,
  })
  home.lastConsumption = { undoToken: 'synthetic-event' }
  const loading = home.loadItems({ verifyFamilyAccess: true })
  assert.equal(home.data.inventoryHasSnapshot, false)
  assert.equal(home.data.foodDetailVisible, false)
  assert.equal(home.data.selectedFood, null)
  assert.equal(home.data.draggingFood, null)
  assert.equal(home.data.listPanelVisible, false)
  assert.equal(home.lastConsumption, null)
  const error = Object.assign(new Error('synthetic permission failure'), { inventoryAccessUnverified: true })
  rejectLoad(error)
  await loading
  assert.equal(home.data.selectedFood, null)
  assert.equal(home.data.inventoryView.key, 'permission-unverified')

  let resolveConsume
  const delayedConsume = pageRuntime('pages/index/index.js', {
    '../../services/itemService': {
      consumeItem: () => new Promise((r) => { resolveConsume = r }),
      getItemsWithFamilyAccessCheckResult: async () => { throw error },
    },
  })
  delayedConsume.inventoryLoadRequestId = 1
  delayedConsume.consumeFood({ _id: 'synthetic-stale', name: '不应重新显示的食材', quantity: 2 })
  await delayedConsume.loadItems({ verifyFamilyAccess: true })
  resolveConsume({ type: 'decrease', undoToken: 'synthetic-stale-event' })
  await flushImmediate()
  assert.equal(delayedConsume.data.undoConsumeVisible, false)
  assert.equal(delayedConsume.data.noticeMessage, '')
  assert.equal(delayedConsume.lastConsumption, null)
  assert.equal(delayedConsume.data.consuming, false)

  const rows = Array.from({ length: 100 }, (_, i) => ({
    _id: `synthetic-${i}`, name: '合成牛奶', category: '乳制品',
    expireDate: '2030-01-01', storageLocation: '冷藏', quantity: 3, quantityTracked: true,
  }))
  const patches = []
  const loaded = createPage('pages/index/index.js', {
    requireMap: { '../../services/itemService': { getItemsLoadResult: async () => ({ items: rows, source: 'cloud', permissionState: 'personal', scope: 'personal' }) } },
    onSetData: (p) => patches.push(p),
  })
  await loaded.loadItems()
  assert.equal(loaded.data.itemCount, 100)
  assert.equal(loaded.inventoryItems.length, 100)
  assert.equal(loaded.data.homeZones.reduce((n, z) => n + z.items.length, 0), 100)
  assert.ok(patches.every((p) => !Object.hasOwn(p, 'allItems')))

  let state = null
  let clearCount = 0
  const clearCalls = []
  let dialog
  const management = pageRuntime('pages/data-management/data-management.js', {
    '../../services/familyService': { refreshFamilyState: async () => state },
    '../../services/itemService': {
      getItemsLoadResult: async () => ({ items: [{ _id: 'item-1' }], permissionState: state ? 'valid' : 'personal', scope: state ? `family:${state.family.id}` : 'personal' }),
      clearItems: async (confirmedScope) => { clearCount++; clearCalls.push(confirmedScope) },
    },
  }, { showModal(opts) { dialog = opts } })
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
  assert.deepEqual(clearCalls, ['personal'])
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
  assert.deepEqual(clearCalls, ['personal', 'family:synthetic-family'])
  assert.equal(management.data.canClear, false)
  assert.equal(management.data.itemCount, 0)
  await management.loadScope()
  management.handleClearAll()
  state = null
  await dialog.success({ confirm: true })
  assert.equal(clearCount, 2)
  assert.equal(management.data.canClear, false)
  assert.equal(management.data.itemCount, null)
  assert.equal(management.data.scopeError, true)

  const dmWithoutReader = pageRuntime('pages/data-management/data-management.js', {
    '../../services/familyService': { refreshFamilyState: async () => null },
    '../../services/itemService': { clearItems: async () => {} },
  }, { showModal() {} })
  await dmWithoutReader.loadScope()
  assert.equal(dmWithoutReader.data.canClear, false)
  assert.equal(dmWithoutReader.data.itemCount, null)
  assert.equal(dmWithoutReader.data.scopeError, true)

  let dmItems = [{ _id: '1' }, { _id: '2' }, { _id: '3' }]
  let dmState = null
  let dmPerm = 'personal'
  let dmScope = 'personal'
  let dmFailFam = false
  let dmFailItems = false
  let lastLoadOpts = null
  const dmWithCount = pageRuntime('pages/data-management/data-management.js', {
    '../../services/familyService': { refreshFamilyState: async () => { if (dmFailFam) throw new Error('network down'); return dmState } },
    '../../services/itemService': {
      getItemsLoadResult: async (opts) => { lastLoadOpts = opts; if (dmFailItems) throw new Error('items timeout'); return { items: dmItems, permissionState: dmPerm, scope: dmScope } },
      clearItems: async () => { dmItems = [] },
    },
  }, { showModal(opts) { dialog = opts } })
  await dmWithCount.loadScope()
  assert.equal(lastLoadOpts.forceRefresh, true)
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
  dmPerm = 'valid'
  dmScope = 'family:fam-A'
  dmItems = [{ _id: 'a' }, { _id: 'b' }]
  await dmWithCount.loadScope()
  assert.equal(dmWithCount.data.inventoryScopeText, '当前家庭库存 · 共 2 项')
  assert.equal(dmWithCount.data.canClear, true)

  for (const [setup, checkMsg] of [
    [() => { dmScope = 'family:fam-B'; dmItems = [{ _id: 'b-only' }] }, true],
    [() => { dmPerm = 'revoked'; dmScope = 'personal'; dmItems = [{ _id: 'personal-only' }] }, false],
    [() => { dmPerm = 'valid'; dmScope = 'family:fam-A'; dmFailItems = true }, false],
    [() => { dmFailItems = false; dmFailFam = true }, false],
  ]) {
    setup()
    await dmWithCount.loadScope()
    assert.equal(dmWithCount.data.canClear, false)
    assert.equal(dmWithCount.data.itemCount, null)
    assert.equal(dmWithCount.data.scopeError, true)
    if (checkMsg) {
      assert.equal(dmWithCount.data.inventoryScopeText, '')
      assert.match(dmWithCount.data.message, /重新读取/)
    }
  }

  const sharedStorage = new Map()
  let switchTabUrl = ''
  let familyModalCount = 0
  let rejectInvite
  const pendingInvitePromise = new Promise((_, rej) => { rejectInvite = rej })
  const familyWx = {
    ...createWxStorage(sharedStorage, undefined),
    switchTab: ({ url }) => { switchTabUrl = url },
    showModal: (opts) => { familyModalCount++; if (opts && opts.success) opts.success({ confirm: true }) },
    stopPullDownRefresh() {},
  }
  const famPage = (famSvc, globals) => pageRuntime('pages/family/family.js', {
    '../../services/familyService': famSvc,
    '../../services/itemService': { invalidateItemsCache() {} },
  }, familyWx, globals)

  let joinCalled = 0
  const invitePage = famPage({ refreshFamilyState: async () => null, getInvitePreview: () => pendingInvitePromise, joinFamily: async () => { joinCalled++; return null } })
  invitePage.onLoad({ invite: 'expired-code' })
  assert.equal(invitePage.data.inviteLoading, true)
  await invitePage.loadState()
  invitePage.handleJoinFamily()
  assert.equal(joinCalled, 0)
  rejectInvite(Object.assign(new Error('邀请已失效'), { code: 'INVITE_EXPIRED' }))
  await flushImmediate()
  assert.equal(invitePage.data.inviteLoading, false)
  assert.equal(invitePage.data.inviteError, '该邀请已过期或已撤回，请让家人重新发送')
  assert.equal(invitePage.data.showCreateAfterInviteError, false)
  invitePage.handleShowCreateAfterInviteError()
  assert.equal(invitePage.data.showCreateAfterInviteError, true)

  let blockedJoinCalled = 0
  const alreadyInPage = famPage({
    refreshFamilyState: async () => { throw new Error('timeout') },
    getInvitePreview: async () => ({ familyName: '别人家', expiresAt: Date.now() + 3600_000, alreadyInFamily: true }),
    joinFamily: async () => { blockedJoinCalled++; return null },
  })
  alreadyInPage.onLoad({ invite: 'inv-other' })
  await alreadyInPage.loadState()
  await flushImmediate()
  assert.equal(alreadyInPage.data.stateConfirmed, false)
  assert.equal(alreadyInPage.data.invitePreview.alreadyInFamily, true)
  alreadyInPage.handleJoinFamily()
  assert.equal(blockedJoinCalled, 0)

  const futureExpiresAt = Date.now() + 3600_000
  const ownerStateTwo = {
    family: { id: 'fam-cache-1', name: '测试家庭', memberCount: 2 },
    membership: { id: 'm1', role: 'owner', status: 'active' },
    members: [
      { id: 'm1', role: 'owner', label: '我', isSelf: true, joinedAt: Date.UTC(2026, 10, 20, 4, 0, 0) },
      { id: 'm2', role: 'editor', label: '家庭成员 2', isSelf: false, joinedAt: Date.UTC(2026, 10, 21, 4, 0, 0) },
    ],
    migrationPending: false,
  }
  const ownerPage = famPage({
    refreshFamilyState: async () => ownerStateTwo,
    createInvite: async () => ({ inviteCode: 'inv-live-1', familyName: '测试家庭', expiresAt: futureExpiresAt }),
    getInvitePreview: async () => ({ familyName: '测试家庭', expiresAt: futureExpiresAt, alreadyInFamily: true }),
    revokeInvite: async () => ({ revoked: true }),
    createFamily: async () => ownerStateTwo,
  })
  await ownerPage.loadState()
  assert.match(ownerPage.data.state.members[0].joinedAtText, /^2026-11-20 加入$/)
  assert.match(ownerPage.data.state.members[1].joinedAtText, /^2026-11-21 加入$/)
  familyModalCount = 0
  ownerPage.handleLeaveFamily()
  assert.equal(familyModalCount, 0)
  await ownerPage.handlePrepareInvite()
  assert.equal(ownerPage.data.inviteCode, 'inv-live-1')
  ownerPage.onUnload()

  let resolveVerify
  const verifyingOwner = famPage({ refreshFamilyState: async () => ownerStateTwo, getInvitePreview: () => new Promise((r) => { resolveVerify = r }) })
  const loadPromise = verifyingOwner.loadState()
  await flushImmediate()
  assert.equal(verifyingOwner.data.inviteVerifying, true)
  assert.equal(verifyingOwner.data.inviteCode, '')
  assert.equal(verifyingOwner.onShareAppMessage().path, '/pages/index/index')
  resolveVerify({ familyName: '测试家庭', expiresAt: futureExpiresAt, alreadyInFamily: true })
  await loadPromise
  assert.equal(verifyingOwner.data.inviteVerifying, false)
  assert.equal(verifyingOwner.data.inviteCode, 'inv-live-1')
  assert.match(verifyingOwner.onShareAppMessage().path, /\?invite=inv-live-1$/)
  verifyingOwner.onUnload()

  let networkDown = true
  const netOwner = famPage({
    refreshFamilyState: async () => ownerStateTwo,
    getInvitePreview: async () => { if (networkDown) throw new Error('网络连接失败，请重试'); return { familyName: '测试家庭', expiresAt: futureExpiresAt, alreadyInFamily: true } },
  })
  await netOwner.loadState()
  assert.equal(netOwner.data.inviteVerifying, false)
  assert.equal(netOwner.data.inviteCode, '')
  assert.equal(netOwner.data.inviteVerifyError, '网络异常，暂无法核验邀请')
  assert.equal(netOwner.data.inviteNotice, '')
  assert.equal(sharedStorage.has('fridge_family_invite_v1:fam-cache-1'), true)
  assert.equal(netOwner.onShareAppMessage().path, '/pages/index/index')
  networkDown = false
  await netOwner.handleRetryInviteVerify()
  assert.equal(netOwner.data.inviteVerifyError, '')
  assert.equal(netOwner.data.inviteCode, 'inv-live-1')
  assert.match(netOwner.onShareAppMessage().path, /\?invite=inv-live-1$/)
  netOwner.onUnload()

  for (const malformed of [
    null, undefined, {}, { familyName: '测试家庭' }, { familyName: '   ', expiresAt: futureExpiresAt },
    { familyName: '测试家庭', expiresAt: Number.NaN }, { familyName: '测试家庭', expiresAt: Number.MAX_VALUE },
    { familyName: '测试家庭', expiresAt: Date.now() + 49 * 3600_000 }, { familyName: '测试家庭', expiresAt: Date.now() + 30 * 86400_000 },
    { familyName: '测试家庭', expiresAt: Date.now() + 1000.5 }, { familyName: '测试家庭', expiresAt: 0 }, { expiresAt: futureExpiresAt },
  ]) {
    let returnValid = false
    const delays = []
    const p = famPage({
      refreshFamilyState: async () => ownerStateTwo,
      getInvitePreview: async () => (returnValid ? { familyName: '测试家庭', expiresAt: futureExpiresAt, alreadyInFamily: true } : malformed),
    }, { setTimeout: (_fn, d) => { delays.push(d); return 1 }, clearTimeout() {} })
    await p.loadState()
    assert.equal(p.data.inviteVerifying, false)
    assert.equal(p.data.inviteCode, '')
    assert.equal(p.data.inviteExpiresText, '')
    assert.ok(p.data.inviteVerifyError)
    assert.equal(delays.length, 0)
    assert.equal(sharedStorage.has('fridge_family_invite_v1:fam-cache-1'), true)
    assert.equal(p.onShareAppMessage().path, '/pages/index/index')
    returnValid = true
    await p.handleRetryInviteVerify()
    assert.equal(p.data.inviteVerifyError, '')
    assert.equal(p.data.inviteCode, 'inv-live-1')
    assert.ok(p.data.inviteExpiresText)
    assert.equal(delays.length, 1)
    assert.ok(delays[0] >= 0 && delays[0] <= 48 * 3600_000)
    assert.match(p.onShareAppMessage().path, /\?invite=inv-live-1$/)
    p.onUnload()
  }

  const maxValPage = famPage({ refreshFamilyState: async () => null, getInvitePreview: async () => ({ familyName: '测试家庭', expiresAt: Number.MAX_VALUE }) })
  maxValPage.onLoad({ invite: 'inv-max-value' })
  await flushImmediate()
  assert.equal(maxValPage.data.invitePreview, null)
  assert.match(maxValPage.data.inviteError, /已过期或已撤回/)

  for (const getInvitePreview of [
    async () => ({ familyName: '测试家庭', expiresAt: Date.now() - 1000 }),
    async () => { throw Object.assign(new Error('邀请已经被使用'), { code: 'INVITE_USED' }) },
  ]) {
    sharedStorage.set('fridge_family_invite_v1:fam-cache-1', { inviteCode: 'inv-live-1', expiresAt: futureExpiresAt, familyName: '测试家庭' })
    const p = famPage({ refreshFamilyState: async () => ownerStateTwo, getInvitePreview })
    await p.loadState()
    assert.equal(p.data.inviteCode, '')
    assert.equal(p.data.inviteVerifyError, '')
    assert.equal(sharedStorage.has('fridge_family_invite_v1:fam-cache-1'), false)
    assert.match(p.data.inviteNotice, /邀请已失效/)
    p.onUnload()
  }

  const createdPage = famPage({ refreshFamilyState: async () => null, createFamily: async () => ({ ...ownerStateTwo, family: { ...ownerStateTwo.family, memberCount: 1 } }) })
  await createdPage.loadState()
  await createdPage.handleCreateFamily()
  assert.equal(createdPage.data.showGoHomeAction, true)
  createdPage.handleGoHome()
  assert.equal(switchTabUrl, '/pages/index/index')

  for (const badPayload of [
    ...[Number.MAX_VALUE, Date.now() + 48 * 3600_000 + 60_000, Date.now() + 3600_000.5, 0, Date.now() - 1000]
      .map((expiresAt) => ({ inviteCode: 'inv-bad-new', familyName: '测试家庭', expiresAt })),
    { inviteCode: 'inv-no-name', expiresAt: futureExpiresAt },
    { inviteCode: 'inv-blank-name', familyName: '   ', expiresAt: futureExpiresAt },
    { inviteCode: '\uD800', familyName: '测试家庭', expiresAt: futureExpiresAt },
  ]) {
    sharedStorage.clear()
    const p = famPage({ refreshFamilyState: async () => ownerStateTwo, createInvite: async () => badPayload })
    await p.loadState()
    await p.handlePrepareInvite()
    assert.equal(p.data.inviteCode, '')
    assert.equal(p.data.inviteExpiresText, '')
    assert.match(p.data.pageError, /邀请信息异常/)
    assert.equal(sharedStorage.has('fridge_family_invite_v1:fam-cache-1'), false)
    assert.doesNotThrow(() => { assert.equal(p.onShareAppMessage().path, '/pages/index/index') })
    p.onUnload()
  }

  console.log('v2.1 page behavior: permission lifecycle, payload, atomic scope data-management and family UX checks passed')
}

run().catch((error) => { console.error(error); process.exitCode = 1 })
