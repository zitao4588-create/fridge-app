const assert = require('node:assert/strict')
const { test } = require('node:test')
const { openStore } = require('./sqlite-store.cjs')
const createFamilyHandler = require('./family/handler.cjs')

test('invite, join, migrate, protect, consume, undo, leave and dissolve', async (t) => {
  const database = openStore(':memory:')
  t.after(() => database.close())
  const handler = createFamilyHandler(database)
  const call = (user, action, data) => database.runRequest(() =>
    handler(user, { ...data, action }))
  const success = async (...args) => {
    const result = await call(...args)
    assert.equal(result.ok, true, JSON.stringify(result))
    return result.data
  }
  const fixture = { name: '仅用于测试', expireDate: '2026-11-24',
    quantityTracked: true, quantity: 3, accessMode: 'personal' }
  database.collection('items').doc('before-family').set({
    data: { ...fixture, _openid: 'fixture-owner' },
  })
  const state = await success('fixture-owner', 'createFamily')
  assert.equal(state.membership.status, 'active')
  const { inviteCode } = await success('fixture-owner', 'createInvite')
  assert.equal((await success('fixture-owner', 'createInvite')).inviteCode, inviteCode)
  const joined = await success('fixture-editor', 'joinFamily', { inviteCode })
  assert.equal(joined.family.id, state.family.id)
  assert.equal(joined.membership.role, 'editor')
  assert.equal((await call('fixture-outsider', 'listItems')).error, 'NOT_IN_FAMILY')
  assert.equal((await call('fixture-outsider', 'getItem', { itemId: 'before-family' })).ok, false)
  const items = await success('fixture-editor', 'listItems')
  assert.equal(items[0]._id, 'before-family')
  assert.equal(Object.hasOwn(items[0], '_openid'), false)
  const { _id: itemId } = await success('fixture-editor', 'createItem', { item: fixture })
  const stale = await success('fixture-editor', 'getItem', { itemId })
  const [first, second] = await Promise.all([
    success('fixture-editor', 'consumeItem', { itemId }),
    success('fixture-owner', 'consumeItem', { itemId }),
  ])
  assert.equal((await call('fixture-editor', 'updateItem', { itemId, item: { ...stale, note: '备注' },
    expectedUpdatedAt: stale.updatedAt })).error, 'ITEM_CHANGED')
  assert.equal((await success('fixture-owner', 'getItem', { itemId })).quantity, 1)
  assert.equal(first.quantityBefore, 3)
  assert.equal(second.quantityBefore, 2)
  assert.equal((await call('fixture-editor', 'undoConsume', { undoToken: first.undoToken })).error, 'ITEM_CHANGED')
  assert.equal((await success('fixture-owner', 'undoConsume', { undoToken: second.undoToken })).undone, true)
  assert.equal((await success('fixture-owner', 'getItem', { itemId })).quantity, 2)
  assert.equal((await call('fixture-editor', 'clearItems')).error, 'OWNER_ONLY')
  await success('fixture-owner', 'deleteItem', { itemId })
  assert.equal((await success('fixture-owner', 'listItems')).length, 1)
  assert.equal((await call('fixture-owner', 'clearItems', { expectedFamilyId: 'old-family' })).error, 'INVENTORY_SCOPE_CHANGED')
  const members = database.collection('familyMembers')
  members.doc('pending-member').set({ data: { openid: 'fixture-pending', familyId: state.family.id, status: 'migrating' } })
  await success('fixture-editor', 'leaveFamily')
  assert.equal((await call('fixture-owner', 'leaveFamily')).error, 'OWNER_HAS_MEMBERS')
  assert.equal((await call('fixture-editor', 'deleteItem', { itemId: 'before-family' })).error, 'NOT_IN_FAMILY')
  members.doc('pending-member').update({ data: { status: 'left' } })
  assert.equal((await call('fixture-editor', 'listItems')).error, 'NOT_IN_FAMILY')
  await success('fixture-owner', 'leaveFamily')
  assert.equal((await success('fixture-owner', 'getFamilyState')), null)
  assert.equal((await call('fixture-owner', 'constructor')).error, 'UNKNOWN_ACTION')
  assert.equal((await call('', 'getFamilyState')).error, 'NOT_AUTHENTICATED')
})

test('failing request rolls back writes and following request can proceed', async (t) => {
  const database = openStore(':memory:')
  t.after(() => database.close())
  const doc = database.collection('items').doc('synthetic')
  await assert.rejects(database.runRequest(async () => {
    await database.runTransaction(async () => doc.set({ data: { quantity: 1 } }))
    throw new Error('synthetic failure')
  }), /synthetic failure/)
  assert.equal(doc.get().data, null)
  await database.runRequest(() => doc.set({ data: { quantity: 2 } }))
  assert.equal(doc.get().data.quantity, 2)
})

test('family consumeItem/deleteItem enforce optional expectedUpdatedAt and clearItems invalidates undo tokens', async (t) => {
  const database = openStore(':memory:')
  t.after(() => database.close())
  const handler = createFamilyHandler(database)
  const call = (user, action, data) => database.runRequest(() =>
    handler(user, { ...data, action }))
  const success = async (...args) => {
    const result = await call(...args)
    assert.equal(result.ok, true, JSON.stringify(result))
    return result.data
  }

  await success('owner', 'createFamily', { name: '测试家庭' })
  const { _id: milkId } = await success('owner', 'createItem', {
    item: { name: '鲜牛奶', expireDate: '2026-12-01', quantityTracked: true, quantity: 3 },
  })
  const initial = await success('owner', 'getItem', { itemId: milkId })

  // 过期版本号调用 consumeItem / deleteItem 必须返回 ITEM_CHANGED
  const staleConsume = await call('owner', 'consumeItem', {
    itemId: milkId,
    expectedUpdatedAt: initial.updatedAt - 1,
  })
  assert.equal(staleConsume.ok, false)
  assert.equal(staleConsume.error, 'ITEM_CHANGED')

  const staleDelete = await call('owner', 'deleteItem', {
    itemId: milkId,
    expectedUpdatedAt: initial.updatedAt - 1,
  })
  assert.equal(staleDelete.ok, false)
  assert.equal(staleDelete.error, 'ITEM_CHANGED')

  // 正确版本号消耗成功，并产生一个活跃撤销令牌
  const consumed = await success('owner', 'consumeItem', {
    itemId: milkId,
    expectedUpdatedAt: initial.updatedAt,
  })
  assert.equal(consumed.type, 'decrease')
  assert.ok(consumed.undoToken)

  // 再放一件食材并清掉单件（带正确版本号）
  const { _id: eggId } = await success('owner', 'createItem', {
    item: { name: '鸡蛋', expireDate: '2026-12-05', quantityTracked: false, quantity: 1 },
  })
  const egg = await success('owner', 'getItem', { itemId: eggId })
  await success('owner', 'deleteItem', { itemId: eggId, expectedUpdatedAt: egg.updatedAt })
  assert.equal((await success('owner', 'listItems')).length, 1)

  // 清空家庭库存后，历史 undoToken 同事务作废，不能复活食材
  await success('owner', 'clearItems')
  assert.equal((await success('owner', 'listItems')).length, 0)
  const undoAfterClear = await call('owner', 'undoConsume', { undoToken: consumed.undoToken })
  assert.equal(undoAfterClear.ok, false)
  assert.equal(undoAfterClear.error, 'UNDO_EXPIRED')
  assert.equal((await success('owner', 'listItems')).length, 0)
  const eventDoc = database.collection('inventoryEvents').doc(consumed.undoToken).get().data
  assert.equal(eventDoc.status, 'invalidated')
  assert.ok(typeof eventDoc.invalidatedAt === 'number')

  // R2-P1-5 & R3-P2-3：历史遗留家庭整件撤销事件若 before 含旧敏感字段（全部 4 项），恢复后绝不得重新落盘
  const legacyEventId = 'event_legacy_sensitive_remove'
  const activeFamilyId = (await success('owner', 'getFamilyState')).family.id
  database.collection('inventoryEvents').doc(legacyEventId).set({
    data: {
      familyId: activeFamilyId,
      actorOpenid: 'owner',
      type: 'remove',
      itemId: 'legacy-family-item',
      before: {
        _id: 'legacy-family-item',
        _openid: 'owner',
        familyId: activeFamilyId,
        accessMode: 'family',
        name: '历史家庭牛奶',
        expireDate: '2026-12-10',
        quantityTracked: false,
        quantity: 1,
        parseRawText: 'LEGACY_FAMILY_RAW_OCR',
        imageCaptureId: 'LEGACY_FAMILY_CAPTURE',
        rawText: 'LEGACY_FAMILY_RAW_TEXT',
        imageBase64: 'LEGACY_FAMILY_IMAGE_BASE64',
      },
      after: null,
      status: 'active',
      createdAt: Date.now(),
    },
  })
  await success('owner', 'undoConsume', { undoToken: legacyEventId })
  const restoredFamilyDoc = database.collection('items').doc('legacy-family-item').get().data
  assert.equal(restoredFamilyDoc.name, '历史家庭牛奶')
  assert.equal(Object.hasOwn(restoredFamilyDoc, 'parseRawText'), false)
  assert.equal(Object.hasOwn(restoredFamilyDoc, 'imageCaptureId'), false)
  assert.equal(Object.hasOwn(restoredFamilyDoc, 'rawText'), false)
  assert.equal(Object.hasOwn(restoredFamilyDoc, 'imageBase64'), false)
  assert.doesNotMatch(
    JSON.stringify(restoredFamilyDoc),
    /LEGACY_FAMILY_RAW_OCR|LEGACY_FAMILY_CAPTURE|LEGACY_FAMILY_RAW_TEXT|LEGACY_FAMILY_IMAGE_BASE64/,
  )

  // R3-P1-1：clearItems 事务内核对 expectedFamilyId，持有旧家庭 ID 请求绝不得清空当前家庭 B
  const wrongClear = await call('owner', 'clearItems', { expectedFamilyId: 'family_other_target' })
  assert.equal(wrongClear.ok, false)
  assert.equal(wrongClear.error, 'INVENTORY_SCOPE_CHANGED')
  assert.equal((await success('owner', 'listItems')).length, 1)

  const staleNullConsume = await call('owner', 'consumeItem', { itemId: 'legacy-family-item', expectedUpdatedAt: null })
  assert.equal(staleNullConsume.ok, false)
  assert.equal(staleNullConsume.error, 'ITEM_CHANGED')
})
