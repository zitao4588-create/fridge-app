const crypto = require('crypto')
const { isDeepStrictEqual } = require('util')
const { canManageFamily, getConsumeType, getFamilyOwnerOpenid, isInviteUsable } = require('./domain')
const { createCollectionNames, isMissingDocumentError } = require('./collections')

const LOCATIONS = ['冷藏', '冷冻', '门架', '果蔬抽屉', '变温', '常温']
const LOCATION_ALIASES = { 保鲜: '果蔬抽屉', 果蔬: '果蔬抽屉', 果蔬区: '果蔬抽屉', 蔬果区: '果蔬抽屉', 常温区: '常温' }
const SENSITIVE_KEYS = ['parseRawText', 'imageCaptureId', 'rawText', 'imageBase64']
const CLIENT_OMIT_KEYS = [...SENSITIVE_KEYS, '_openid', 'createdByOpenid', 'actorOpenid']

const omitKeys = (obj, keys) => {
  const copy = { ...obj }
  keys.forEach((k) => delete copy[k])
  return copy
}
const fail = (error, message) => { const err = new Error(message); err.code = error; throw err }
const safeName = (value, fallback) => String(value || '').trim().slice(0, 20) || fallback
const randomId = (prefix) => `${prefix}_${crypto.randomBytes(12).toString('hex')}`
const nextUpdatedAt = (prev) => Math.max(Date.now(), (Number(prev) || 0) + 1)

module.exports = function createFamilyHandler(db) {
  const _ = db.command
  const COLLECTIONS = createCollectionNames(process.env.FAMILY_COLLECTION_PREFIX)
  const PAGE_SIZE = 100
  const INVITE_TTL = 24 * 60 * 60 * 1000
  const UNDO_TTL = 10 * 1000

  const getMemberId = (familyId, openid) =>
    `${familyId}_${crypto.createHash('sha256').update(`${familyId}:${openid}`).digest('hex').slice(0, 24)}`

  const normalizeLocation = (value) => {
    const normalized = LOCATION_ALIASES[value] || value
    return LOCATIONS.includes(normalized) ? normalized : '冷藏'
  }

  function cleanItemPayload(payload = {}) {
    const quantityTracked = payload.quantityTracked === true
    const quantity = Number(payload.quantity)
    const shelfLifeDays = Number(payload.shelfLifeDays)
    return {
      name: String(payload.name || '').trim().slice(0, 30),
      category: payload.category || '其他',
      quantityTracked,
      quantity: quantityTracked && Number.isInteger(quantity) && quantity > 0 ? quantity : 1,
      unit: '',
      productionDate: payload.productionDate || '',
      shelfLifeDays: Number.isInteger(shelfLifeDays) && shelfLifeDays > 0 ? shelfLifeDays : undefined,
      expireDate: payload.expireDate || '',
      storageLocation: normalizeLocation(payload.storageLocation),
      note: String(payload.note || '').trim().slice(0, 100),
      source: payload.source || 'manual',
      barcode: payload.barcode || '',
      parseConfidence: typeof payload.parseConfidence === 'number' ? payload.parseConfidence : undefined,
      parseStatus: payload.parseStatus || '',
    }
  }

  function stripSensitiveLegacyFields(item = {}) {
    const safeItem = { ...item }
    delete safeItem.parseRawText
    delete safeItem.imageCaptureId
    delete safeItem.rawText
    delete safeItem.imageBase64
    return safeItem
  }
  const toClientItem = (item) => omitKeys(stripSensitiveLegacyFields(item), ['_openid', 'createdByOpenid', 'actorOpenid'])

  async function fetchAll(collection, where) {
    const rows = []
    for (let offset = 0; ; offset += PAGE_SIZE) {
      const page = (await db.collection(collection).where(where).skip(offset).limit(PAGE_SIZE).get()).data || []
      rows.push(...page)
      if (page.length < PAGE_SIZE) return rows
    }
  }

  async function getDocOrNull(store, collection, id) {
    try {
      return (await store.collection(collection).doc(id).get()).data || null
    } catch (error) {
      if (isMissingDocumentError(error)) return null
      throw error
    }
  }

  async function findMembership(openid, includeMigrating = false) {
    const statuses = includeMigrating ? ['active', 'migrating'] : ['active']
    const res = await db.collection(COLLECTIONS.familyMembers).where({ openid, status: _.in(statuses) }).limit(1).get()
    return (res.data || [])[0] || null
  }

  async function requireActiveFamily(familyId, requireOwner = false) {
    const family = await getDocOrNull(db, COLLECTIONS.families, familyId)
    if (!family || family.status !== 'active') fail('FAMILY_UNAVAILABLE', '家庭已停用')
    if (requireOwner) {
      const ownerOpenid = getFamilyOwnerOpenid(family)
      if (!ownerOpenid) fail('FAMILY_UNAVAILABLE', '家庭创建者信息不完整')
      return { family, ownerOpenid }
    }
    return { family, ownerOpenid: getFamilyOwnerOpenid(family) }
  }

  async function requireMembership(openid) {
    const membership = await findMembership(openid)
    if (!membership) fail('NOT_IN_FAMILY', '你还没有加入家庭')
    await requireActiveFamily(membership.familyId)
    return membership
  }

  async function requireOwner(openid, message) {
    const membership = await requireMembership(openid)
    if (!canManageFamily(membership.role)) fail('OWNER_ONLY', message)
    return membership
  }

  async function requireUsableInvite(inviteCode, now = Date.now()) {
    const code = String(inviteCode || '').trim()
    if (!code) fail('INVALID_INVITE', '邀请信息不完整')
    const invite = await getDocOrNull(db, COLLECTIONS.familyInvites, code)
    if (!invite) fail('INVITE_EXPIRED', '邀请已失效，请让创建者重新邀请')
    const family = await getDocOrNull(db, COLLECTIONS.families, invite.familyId)
    if (!isInviteUsable(invite, family, now)) fail('INVITE_EXPIRED', '邀请已失效，请让创建者重新邀请')
    return { inviteCode: code, invite, family }
  }

  async function migratePersonalItems(openid, familyId, memberId, ownerOpenid) {
    if (!ownerOpenid) fail('FAMILY_UNAVAILABLE', '家庭创建者信息不完整')
    const items = await fetchAll(COLLECTIONS.items, { _openid: openid })
    for (const item of items) {
      if (item.familyId) continue
      await db.collection(COLLECTIONS.items).doc(item._id).update({
        data: { _openid: ownerOpenid, familyId, accessMode: 'family', migratedByMemberId: memberId, updatedAt: Date.now() },
      })
    }
    await db.collection(COLLECTIONS.familyMembers).doc(memberId).update({
      data: { status: 'active', migrationCompletedAt: Date.now() },
    })
  }

  async function getFamilyState(openid) {
    let membership = await findMembership(openid, true)
    if (!membership) return null
    const { family, ownerOpenid } = await requireActiveFamily(membership.familyId, true)

    if (membership.status === 'migrating') {
      try {
        await migratePersonalItems(openid, membership.familyId, membership._id, ownerOpenid)
        membership = await findMembership(openid, true)
      } catch (_) {
        return {
          family: { id: membership.familyId, name: '家庭库存' },
          membership: { id: membership._id, role: membership.role, status: 'migrating' },
          members: [],
          migrationPending: true,
        }
      }
    }

    const members = (await fetchAll(COLLECTIONS.familyMembers, { familyId: membership.familyId, status: 'active' }))
      .sort((a, b) => (a.joinedAt || 0) - (b.joinedAt || 0))
    return {
      family: { id: family._id, name: family.name, memberCount: members.length },
      membership: { id: membership._id, role: membership.role, status: membership.status },
      members: members.map((m, i) => ({
        id: m._id, role: m.role, label: m.openid === openid ? '我' : `家庭成员 ${i + 1}`,
        isSelf: m.openid === openid, joinedAt: m.joinedAt,
      })),
      migrationPending: false,
    }
  }

  async function createFamily(openid, event) {
    if (await findMembership(openid, true)) fail('ALREADY_IN_FAMILY', '每位用户只能加入一个家庭')
    const familyId = randomId('family')
    const memberId = getMemberId(familyId, openid)
    const now = Date.now()
    await db.runTransaction(async (tx) => {
      await tx.collection(COLLECTIONS.families).doc(familyId).set({
        data: { name: safeName(event.name, '我的家庭'), ownerOpenid: openid, inviteVersion: 1, status: 'active', createdAt: now, updatedAt: now },
      })
      await tx.collection(COLLECTIONS.familyMembers).doc(memberId).set({
        data: { familyId, openid, role: 'owner', status: 'migrating', joinedAt: now },
      })
    })
    await migratePersonalItems(openid, familyId, memberId, openid)
    return getFamilyState(openid)
  }

  async function createInvite(openid) {
    const membership = await requireOwner(openid, '只有家庭创建者可以邀请成员')
    const { family } = await requireActiveFamily(membership.familyId)
    const now = Date.now()
    const active = await fetchAll(COLLECTIONS.familyInvites, { familyId: membership.familyId, status: 'active' })
    const existing = active.find((inv) => isInviteUsable(inv, family))
    if (existing) return { inviteCode: existing._id, familyName: family.name, expiresAt: existing.expiresAt }
    const inviteCode = randomId('invite')
    await db.collection(COLLECTIONS.familyInvites).doc(inviteCode).set({
      data: {
        familyId: membership.familyId, inviterOpenid: openid,
        inviteVersion: family.inviteVersion || 1, status: 'active', createdAt: now, expiresAt: now + INVITE_TTL,
      },
    })
    return { inviteCode, familyName: family.name, expiresAt: now + INVITE_TTL }
  }

  async function getInvitePreview(openid, event) {
    const { invite, family } = await requireUsableInvite(event.inviteCode)
    return { familyName: family.name, expiresAt: invite.expiresAt, alreadyInFamily: Boolean(await findMembership(openid, true)) }
  }

  async function revokeInvite(openid) {
    const membership = await requireOwner(openid, '只有家庭创建者可以撤回邀请')
    const now = Date.now()
    await db.collection(COLLECTIONS.familyInvites).where({ familyId: membership.familyId, status: 'active' })
      .update({ data: { status: 'revoked', revokedAt: now } })
    await db.collection(COLLECTIONS.families).doc(membership.familyId)
      .update({ data: { inviteVersion: _.inc(1), updatedAt: now } })
    return { revoked: true }
  }

  async function joinFamily(openid, event) {
    if (await findMembership(openid, true)) fail('ALREADY_IN_FAMILY', '每位用户只能加入一个家庭')
    const now = Date.now()
    const { inviteCode, invite, family } = await requireUsableInvite(event.inviteCode, now)
    const memberId = getMemberId(invite.familyId, openid)
    await db.runTransaction(async (tx) => {
      const latest = (await tx.collection(COLLECTIONS.familyInvites).doc(inviteCode).get()).data
      if (!latest || latest.status !== 'active') fail('INVITE_USED', '邀请已经被使用')
      await tx.collection(COLLECTIONS.familyInvites).doc(inviteCode).update({
        data: { status: 'used', usedByOpenid: openid, usedAt: now },
      })
      await tx.collection(COLLECTIONS.familyMembers).doc(memberId).set({
        data: { familyId: invite.familyId, openid, role: 'editor', status: 'migrating', joinedAt: now },
      })
    })
    await migratePersonalItems(openid, invite.familyId, memberId, getFamilyOwnerOpenid(family))
    return getFamilyState(openid)
  }

  async function retryMigration(openid) {
    const membership = await findMembership(openid, true)
    if (!membership || membership.status !== 'migrating') return getFamilyState(openid)
    const { ownerOpenid } = await requireActiveFamily(membership.familyId)
    await migratePersonalItems(openid, membership.familyId, membership._id, ownerOpenid)
    return getFamilyState(openid)
  }

  async function removeMember(openid, event) {
    const membership = await requireOwner(openid, '只有家庭创建者可以移除成员')
    const target = await getDocOrNull(db, COLLECTIONS.familyMembers, event.memberId)
    if (!target || target.familyId !== membership.familyId || target.status !== 'active') {
      fail('MEMBER_NOT_FOUND', '成员不存在或已经离开')
    }
    if (target.role === 'owner') fail('CANNOT_REMOVE_OWNER', '不能移除家庭创建者')
    await db.collection(COLLECTIONS.familyMembers).doc(target._id).update({
      data: { status: 'removed', removedAt: Date.now(), removedBy: openid },
    })
    return getFamilyState(openid)
  }

  async function leaveFamily(openid) {
    const membership = await requireMembership(openid)
    if (membership.role !== 'owner') {
      await db.collection(COLLECTIONS.familyMembers).doc(membership._id).update({ data: { status: 'left', leftAt: Date.now() } })
      return { left: true }
    }
    const members = await fetchAll(COLLECTIONS.familyMembers, {
      familyId: membership.familyId, status: _.in(['active', 'migrating']),
    })
    if (members.length > 1) fail('OWNER_HAS_MEMBERS', '请先移除其他成员，再解散家庭')
    for (const item of await fetchAll(COLLECTIONS.items, { familyId: membership.familyId })) {
      await db.collection(COLLECTIONS.items).doc(item._id).update({
        data: { _openid: openid, familyId: '', accessMode: 'personal', updatedAt: Date.now() },
      })
    }
    await db.collection(COLLECTIONS.familyMembers).doc(membership._id).update({ data: { status: 'left', leftAt: Date.now() } })
    await db.collection(COLLECTIONS.families).doc(membership.familyId).update({ data: { status: 'archived', archivedAt: Date.now() } })
    return { left: true, dissolved: true }
  }

  async function requireFamilyItem(openid, itemId) {
    const membership = await requireMembership(openid)
    const item = await getDocOrNull(db, COLLECTIONS.items, itemId)
    if (!item || item.familyId !== membership.familyId) fail('ITEM_NOT_FOUND', '食材不存在或没有访问权限')
    return { membership, item }
  }

  async function readTxItemChecked(tx, itemId, familyId, expectedUpdatedAt) {
    const item = (await tx.collection(COLLECTIONS.items).doc(itemId).get()).data
    if (
      !item || item.familyId !== familyId ||
      (expectedUpdatedAt !== undefined && expectedUpdatedAt !== (item.updatedAt ?? null))
    ) {
      fail('ITEM_CHANGED', '库存状态刚刚变化，已为你刷新最新内容')
    }
    return item
  }

  async function listItems(openid) {
    const membership = await requireMembership(openid)
    return (await fetchAll(COLLECTIONS.items, { familyId: membership.familyId })).map(toClientItem)
  }

  async function getItem(openid, event) {
    return toClientItem((await requireFamilyItem(openid, event.itemId)).item)
  }

  async function createItem(openid, event) {
    const membership = await requireMembership(openid)
    const { ownerOpenid } = await requireActiveFamily(membership.familyId, true)
    const item = cleanItemPayload(event.item)
    if (!item.name || !item.expireDate) fail('INVALID_ITEM', '食品名称和过期日期不能为空')
    const now = Date.now()
    const res = await db.collection(COLLECTIONS.items).add({
      data: {
        ...item, _openid: ownerOpenid, familyId: membership.familyId,
        accessMode: 'family', createdByMemberId: membership._id, createdAt: now, updatedAt: now,
      },
    })
    return { _id: res._id }
  }

  async function updateItem(openid, event) {
    const { item: previous } = await requireFamilyItem(openid, event.itemId)
    if (event.expectedUpdatedAt !== (previous.updatedAt ?? null)) {
      fail('ITEM_CHANGED', '库存已变动，请重新打开后核对。当前输入已保留。')
    }
    const item = cleanItemPayload(event.item)
    if (!item.name || !item.expireDate) fail('INVALID_ITEM', '食品名称和过期日期不能为空')
    await db.collection(COLLECTIONS.items).doc(event.itemId).update({
      data: {
        ...Object.fromEntries(Object.entries(item).filter(([k, v]) => v !== undefined && previous[k] !== v)),
        shelfLifeDays: item.shelfLifeDays ?? null,
        updatedAt: nextUpdatedAt(previous.updatedAt),
      },
    })
    return { updated: true }
  }

  async function deleteItem(openid, event) {
    const { membership } = await requireFamilyItem(openid, event.itemId)
    await db.runTransaction(async (tx) => {
      const item = await readTxItemChecked(tx, event.itemId, membership.familyId, event.expectedUpdatedAt)
      await tx.collection(COLLECTIONS.items).doc(item._id).remove()
      await tx.collection(COLLECTIONS.inventoryEvents).doc(randomId('event')).set({
        data: { familyId: membership.familyId, actorOpenid: openid, type: 'delete', itemId: item._id, createdAt: Date.now() },
      })
    })
    return { deleted: true }
  }

  async function consumeItem(openid, event) {
    const { membership } = await requireFamilyItem(openid, event.itemId)
    const eventId = randomId('event')
    return db.runTransaction(async (tx) => {
      const item = await readTxItemChecked(tx, event.itemId, membership.familyId, event.expectedUpdatedAt)
      const quantity = Number(item.quantity)
      const type = getConsumeType(item)
      const updatedAt = nextUpdatedAt(item.updatedAt)
      const after = type === 'decrease' ? { quantity: quantity - 1, updatedAt } : null
      if (type === 'decrease') await tx.collection(COLLECTIONS.items).doc(item._id).update({ data: after })
      else await tx.collection(COLLECTIONS.items).doc(item._id).remove()
      await tx.collection(COLLECTIONS.inventoryEvents).doc(eventId).set({
        data: {
          familyId: membership.familyId, actorOpenid: openid, type, itemId: item._id,
          before: stripSensitiveLegacyFields(item), after, status: 'active', createdAt: Date.now(),
        },
      })
      return { type, undoToken: eventId, itemName: item.name, quantityBefore: quantity }
    })
  }

  async function undoConsume(openid, event) {
    const membership = await requireMembership(openid)
    await db.runTransaction(async (tx) => {
      const record = await getDocOrNull(tx, COLLECTIONS.inventoryEvents, event.undoToken)
      if (
        !record || record.familyId !== membership.familyId || record.actorOpenid !== openid ||
        record.status !== 'active' || Date.now() - record.createdAt > UNDO_TTL
      ) {
        fail('UNDO_EXPIRED', '库存已清空或撤销时间已过，无法撤销')
      }
      const current = await getDocOrNull(tx, COLLECTIONS.items, record.itemId)
      const sanitizedBefore = record.before ? stripSensitiveLegacyFields(record.before) : null
      if (
        !Object.prototype.hasOwnProperty.call(record, 'after') || !sanitizedBefore ||
        !['decrease', 'remove'].includes(record.type) ||
        (record.type === 'decrease'
          ? !record.after || !current || !isDeepStrictEqual(stripSensitiveLegacyFields(current), { ...sanitizedBefore, ...record.after })
          : record.after !== null || current)
      ) {
        fail('ITEM_CHANGED', '库存已被其他操作改变，无法撤销，请刷新后查看')
      }
      const updatedAt = nextUpdatedAt(current && current.updatedAt)
      if (record.type === 'decrease') {
        await tx.collection(COLLECTIONS.items).doc(record.itemId).update({ data: { quantity: sanitizedBefore.quantity, updatedAt } })
      } else {
        const restored = { ...sanitizedBefore, updatedAt }
        delete restored._id
        await tx.collection(COLLECTIONS.items).doc(record.itemId).set({ data: restored })
      }
      await tx.collection(COLLECTIONS.inventoryEvents).doc(record._id).update({ data: { status: 'undone', undoneAt: Date.now() } })
    })
    return { undone: true }
  }

  async function clearItems(openid, event = {}) {
    const membership = await requireOwner(openid, '只有家庭创建者可以清空家庭库存')
    if (event.expectedFamilyId && membership.familyId !== event.expectedFamilyId) {
      fail('INVENTORY_SCOPE_CHANGED', '家庭已变化，请刷新库存')
    }
    const now = Date.now()
    await db.runTransaction(async (tx) => {
      const latest = ((await tx.collection(COLLECTIONS.familyMembers).where({ openid, status: 'active' }).limit(1).get()).data || [])[0]
      if (!latest) fail('NOT_IN_FAMILY', '你还没有加入家庭')
      if (latest.familyId !== membership.familyId || (event.expectedFamilyId && latest.familyId !== event.expectedFamilyId)) {
        fail('INVENTORY_SCOPE_CHANGED', '家庭已变化，请刷新库存')
      }
      if (!canManageFamily(latest.role)) fail('OWNER_ONLY', '只有家庭创建者可以清空家庭库存')
      const familyRes = await tx.collection(COLLECTIONS.families).doc(latest.familyId).get()
      if (!familyRes.data || familyRes.data.status !== 'active') fail('FAMILY_UNAVAILABLE', '家庭已停用')
      await tx.collection(COLLECTIONS.items).where({ familyId: latest.familyId }).remove()
      await tx.collection(COLLECTIONS.inventoryEvents).where({ familyId: latest.familyId, status: 'active' })
        .update({ data: { status: 'invalidated', invalidatedAt: now } })
    })
    return { cleared: true }
  }

  const ACTIONS = {
    getFamilyState, createFamily, createInvite, getInvitePreview, revokeInvite, joinFamily,
    retryMigration, removeMember, leaveFamily, listItems, getItem, createItem, updateItem,
    deleteItem, consumeItem, undoConsume, clearItems,
  }

  return async function runFamilyAction(OPENID, event = {}) {
    if (!OPENID) return { ok: false, error: 'NOT_AUTHENTICATED', message: '无法识别当前微信用户' }
    if (!Object.hasOwn(ACTIONS, event.action)) return { ok: false, error: 'UNKNOWN_ACTION', message: '不支持的家庭操作' }
    try {
      if (event.expectedFamilyId) {
        const membership = await findMembership(OPENID, true)
        if (membership?.familyId !== event.expectedFamilyId) fail('INVENTORY_SCOPE_CHANGED', '家庭已变化，请刷新库存')
      }
      return { ok: true, data: await ACTIONS[event.action](OPENID, event) }
    } catch (error) {
      return { ok: false, error: error.code || 'FAMILY_INVENTORY_ERROR', message: error.message || '家庭库存操作失败' }
    }
  }
}
