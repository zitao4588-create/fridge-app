const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createSessionHandlers } = require('./server.cjs')
const { createPersonalHandler } = require('./personal.cjs')
const { openStore } = require('./sqlite-store.cjs')
const { createWxStorage, startAppServer, stubModules } = require('../tests/helpers/mpHarness')

const DEFAULT_TPL = 'rxGJi_mQR7J7n0PiEq0MfZkn0-DEP7O9wXbtCDqzWQ4'

test('frontend services use authenticated HTTP and maintain private state', async (t) => {
  const { store, postJson, makeWxRequest } = await startAppServer(t)
  stubModules(['services/backendService.js', 'services/itemService.js', 'services/familyService.js', 'services/reminderService.js'], {}, t)
  global.wx = {
    getAccountInfoSync: () => ({ miniProgram: { envVersion: 'release' } }),
    ...createWxStorage(new Map(), undefined),
    login: ({ success }) => success({ code: 'fixture-owner' }),
    request: makeWxRequest(),
  }

  const items = require('../services/itemService')
  const family = require('../services/familyService')
  const reminders = require('../services/reminderService')
  const fixture = { name: '仅用于测试', expireDate: '2026-11-24', quantityTracked: true, quantity: 2 }

  assert.deepEqual(await items.getItemsWithFamilyAccessCheck(), [])
  const other = store.collection('items').doc('other-personal')
  other.set({ data: { ...fixture, _openid: 'other-user' } })
  assert.equal(await items.getItemById('other-personal'), null)
  await assert.rejects(items.updateItem('other-personal', fixture), { code: 'NOT_FOUND' })

  const { _id: id } = await items.createItem(fixture)
  assert.equal((await items.getItems({ forceRefresh: true })).length, 1)
  const original = await items.getItemById(id)
  await items.updateItem(id, { ...original, quantity: 3 })
  await assert.rejects(items.updateItem(id, { ...original, note: '旧备注' }), { code: 'ITEM_CHANGED' })
  const consumed = await items.consumeItem(id)
  assert.equal(consumed.item.quantity, 3)
  assert.equal((await items.getItemById(id)).quantity, 2)
  await items.undoConsume(consumed)
  assert.equal((await items.getItemById(id)).quantity, 3)

  assert.equal((await reminders.requestAndRecordSubscribeMessage()).recorded, true)
  assert.equal(store.collection('reminders').where({ _openid: 'fixture-owner' }).get().data[0].status, 'unsupported')
  assert.equal((await family.createFamily('测试家庭')).membership.status, 'active')
  const [existing] = await items.getItemsWithFamilyAccessCheck({ forceRefresh: true })
  assert.equal(existing._id, id)
  assert.equal(existing._openid, undefined)
  assert.equal((await postJson('/personal', { action: 'listItems', offset: 0 })).status, 401)
  assert.equal(other.get().data.quantity, 2)
})

test('multi-page personal inventory detects edits between pages before combining results', (t) => {
  const store = openStore(':memory:')
  t.after(() => store.close())
  const list = createPersonalHandler(store)
  const items = store.collection('items')
  for (let i = 0; i < 101; i++) items.doc('fixture-' + i).set({ data: { _openid: 'owner', name: '测试' } })
  const first = list('owner', { action: 'listItems', pageSize: 100, offset: 0 }).data
  assert.equal(first.data.length, 100)
  assert.equal(first.hasMore, true)
  const second = { action: 'listItems', pageSize: 100, offset: 100, revision: first.revision }
  assert.equal(list('owner', second).data.data.length, 1)
  items.doc('fixture-10').remove()
  assert.equal(list('owner', second).error, 'LIST_CHANGED')
  const refreshed = list('owner', { action: 'listItems', pageSize: 100, offset: 0 }).data
  assert.equal(refreshed.hasMore, false)
  assert.equal(new Set(refreshed.data.map((i) => i._id)).size, 100)
})

test('personal deleteItem/consumeItem enforce optional expectedUpdatedAt and clearItems invalidates personalUndo', (t) => {
  const store = openStore(':memory:')
  t.after(() => store.close())
  const personal = createPersonalHandler(store)
  const { data: created } = personal('owner', { action: 'createItem', item: { name: '酸奶', expireDate: '2026-12-02', quantityTracked: true, quantity: 2 } })
  const { data: otherCreated } = personal('other-user', { action: 'createItem', item: { name: '他人苹果', expireDate: '2026-12-03', quantityTracked: false, quantity: 1 } })
  const otherConsumed = personal('other-user', { action: 'consumeItem', id: otherCreated._id })
  assert.equal(otherConsumed.ok, true)

  const loaded = personal('owner', { action: 'getItem', id: created._id }).data.data
  assert.equal(personal('owner', { action: 'consumeItem', id: created._id, expectedUpdatedAt: loaded.updatedAt - 1 }).error, 'ITEM_CHANGED')
  assert.equal(personal('owner', { action: 'consumeItem', id: created._id, expectedUpdatedAt: null }).error, 'ITEM_CHANGED')
  assert.equal(personal('owner', { action: 'deleteItem', id: created._id, expectedUpdatedAt: loaded.updatedAt - 1 }).error, 'ITEM_CHANGED')
  assert.equal(personal('owner', { action: 'deleteItem', id: created._id, expectedUpdatedAt: null }).error, 'ITEM_CHANGED')

  const consumed = personal('owner', { action: 'consumeItem', id: created._id, expectedUpdatedAt: loaded.updatedAt })
  assert.equal(consumed.ok, true)
  assert.ok(consumed.data.personalUndoToken)
  assert.equal(personal('owner', { action: 'clearItems' }).ok, true)

  const undoResult = personal('owner', { action: 'undoConsume', token: consumed.data.personalUndoToken })
  assert.equal(undoResult.ok, false)
  assert.equal(undoResult.error, 'UNDO_EXPIRED')
  assert.equal(undoResult.message, '库存已清空或撤销时间已过，无法撤销')
  assert.equal(personal('owner', { action: 'listItems', offset: 0 }).data.data.length, 0)
  assert.equal(personal('other-user', { action: 'undoConsume', token: otherConsumed.data.personalUndoToken }).ok, true)
})

test('backendService enforces strict envVersion whitelist and isolates session tokens per baseUrl', async (t) => {
  stubModules(['services/backendService.js'], {}, t)
  let currentEnv = 'develop'
  let throwAccountInfo = false
  const requestedUrls = []
  const sessionCalls = []
  const seenAuthByPath = []
  global.wx = {
    getAccountInfoSync() {
      if (throwAccountInfo) throw new Error('account info failed')
      return currentEnv === 'missing' ? {} : { miniProgram: { envVersion: currentEnv } }
    },
    login: ({ success }) => success({ code: 'code-' + currentEnv }),
    request({ url, header, data, success }) {
      requestedUrls.push(url)
      if (url.endsWith('/session')) {
        sessionCalls.push(url)
        return success({ statusCode: 200, data: { ok: true, data: { token: url.includes('/fridge-review/') ? 'review-token' : 'release-token' } } })
      }
      seenAuthByPath.push({ url, auth: header.Authorization, action: data.action })
      success({ statusCode: 200, data: { ok: true, data: { ok: true } } })
    },
  }
  const backend = require('../services/backendService')

  assert.equal(backend.getBaseUrl(), backend.REVIEW_BASE_URL)
  assert.equal(backend.isReviewEnvironment(), true)
  await backend.ocrCapability()
  assert.deepEqual(seenAuthByPath[0], { url: backend.REVIEW_BASE_URL + '/ocr', auth: 'Bearer review-token', action: 'getCapability' })

  currentEnv = 'trial'
  assert.equal(backend.getBaseUrl(), backend.REVIEW_BASE_URL)
  assert.equal(backend.isReviewEnvironment(), true)
  await backend.personal('listItems', { offset: 0 })
  assert.equal(sessionCalls.length, 1)
  assert.equal(seenAuthByPath[1].url, backend.REVIEW_BASE_URL + '/personal')
  assert.equal(seenAuthByPath[1].auth, 'Bearer review-token')

  currentEnv = 'release'
  assert.equal(backend.getBaseUrl(), backend.RELEASE_BASE_URL)
  assert.equal(backend.isReviewEnvironment(), false)
  await backend.personal('listItems', { offset: 0 })
  assert.equal(sessionCalls.length, 2)
  assert.equal(sessionCalls[1], backend.RELEASE_BASE_URL + '/session')
  assert.equal(seenAuthByPath[2].url, backend.RELEASE_BASE_URL + '/personal')
  assert.equal(seenAuthByPath[2].auth, 'Bearer release-token')

  const [reqBefore, sessBefore] = [requestedUrls.length, sessionCalls.length]
  for (const setup of [
    () => { currentEnv = 'staging' },
    () => { currentEnv = 'missing' },
    () => { throwAccountInfo = true },
    () => { delete global.wx.getAccountInfoSync; assert.equal(backend.isReviewEnvironment(), false) },
  ]) {
    setup()
    assert.throws(() => backend.getBaseUrl(), { code: 'UNKNOWN_ENV_VERSION' })
    await assert.rejects(() => backend.personal('listItems', { offset: 0 }), { code: 'UNKNOWN_ENV_VERSION' })
  }
  assert.equal(requestedUrls.length, reqBefore, '阻断路径不得发出任何 HTTP 请求')
  assert.equal(sessionCalls.length, sessBefore, '阻断路径不得发出任何登录请求')
})

test('personalUndo strips legacy parseRawText/imageCaptureId and respects EXPIRY_REMINDER_TEMPLATE_ID env', (t) => {
  const store = openStore(':memory:')
  const prevEnv = process.env.EXPIRY_REMINDER_TEMPLATE_ID
  t.after(() => {
    store.close()
    if (prevEnv === undefined) delete process.env.EXPIRY_REMINDER_TEMPLATE_ID
    else process.env.EXPIRY_REMINDER_TEMPLATE_ID = prevEnv
  })
  const personal = createPersonalHandler(store)

  store.collection('items').doc('legacy-milk').set({
    data: {
      _openid: 'owner', accessMode: 'personal', name: '旧版牛奶', expireDate: '2026-12-10',
      quantityTracked: true, quantity: 2, updatedAt: 1000,
      parseRawText: 'SENSITIVE_LEGACY_RAW_OCR', imageCaptureId: 'SENSITIVE_CAPTURE_ID',
    },
  })
  const consumed = personal('owner', { action: 'consumeItem', id: 'legacy-milk', expectedUpdatedAt: 1000 })
  assert.equal(consumed.ok, true)
  const undoRecord = store.collection('personalUndo').doc(consumed.data.personalUndoToken).get().data
  assert.equal(Object.hasOwn(undoRecord.before, 'parseRawText'), false)
  assert.equal(Object.hasOwn(undoRecord.before, 'imageCaptureId'), false)
  assert.doesNotMatch(JSON.stringify(undoRecord), /SENSITIVE_LEGACY_RAW_OCR|SENSITIVE_CAPTURE_ID/)

  assert.equal(personal('owner', { action: 'undoConsume', token: consumed.data.personalUndoToken }).ok, true)
  const restored = store.collection('items').doc('legacy-milk').get().data
  assert.equal(restored.quantity, 2)
  assert.equal(Object.hasOwn(restored, 'parseRawText'), false)
  assert.equal(Object.hasOwn(restored, 'imageCaptureId'), false)

  process.env.EXPIRY_REMINDER_TEMPLATE_ID = 'custom-env-template-id'
  assert.equal(personal('owner', { action: 'createReminder', data: { type: 'subscriptionAuthorization', templateId: DEFAULT_TPL, status: 'accepted', setting: 'accept' } }).error, 'INVALID_REMINDER')
  assert.equal(personal('owner', { action: 'createReminder', data: { type: 'subscriptionAuthorization', templateId: 'custom-env-template-id', status: 'accepted', setting: 'accept' } }).ok, true)
})

test('reminderService prefetchSubscribePreference and requestSubscribeNonBlocking', async (t) => {
  const writes = []
  let settingResponse = { subscriptionsSetting: { mainSwitch: true, itemSettings: { [DEFAULT_TPL]: 'reject' } } }
  let subBehavior = 'accept'
  let syncCalled = false

  stubModules(['services/backendService.js', 'services/reminderService.js'], {
    'services/backendService.js': {
      personal(action, payload) {
        if (action === 'getReminderConfig') return Promise.resolve({ templateId: DEFAULT_TPL })
        writes.push({ action, payload })
        return new Promise(() => {})
      },
    },
  }, t)
  global.wx = {
    getSetting: ({ success }) => success(settingResponse),
    requestSubscribeMessage({ tmplIds, success, fail }) {
      syncCalled = true
      if (subBehavior === 'fail') return fail({ errMsg: 'requestSubscribeMessage:fail' })
      success({ [tmplIds[0]]: subBehavior, errMsg: 'requestSubscribeMessage:ok' })
    },
  }
  const reminderService = require('../services/reminderService')

  assert.deepEqual(await reminderService.prefetchSubscribePreference(), {
    supported: true, mainSwitch: true, itemSetting: 'reject', permanentlyRejected: true, templateReady: true,
  })
  settingResponse = { subscriptionsSetting: { mainSwitch: false, itemSettings: {} } }
  assert.equal((await reminderService.prefetchSubscribePreference()).permanentlyRejected, true)
  global.wx.getSetting = () => { throw new Error('boom') }
  assert.equal((await reminderService.prefetchSubscribePreference()).permanentlyRejected, false)

  subBehavior = 'reject'
  const rejPromise = reminderService.requestSubscribeNonBlocking()
  assert.equal(syncCalled, true)
  assert.equal((await rejPromise).authorized, false)
  assert.equal(writes.length, 0)

  subBehavior = 'fail'
  assert.equal((await reminderService.requestSubscribeNonBlocking()).authorized, false)
  assert.equal(writes.length, 0)

  subBehavior = 'accept'
  assert.equal((await reminderService.requestSubscribeNonBlocking()).authorized, true)
  assert.equal(writes.length, 1)
  assert.equal(writes[0].action, 'createReminder')
})

test('R2-P1-6: rotated EXPIRY_REMINDER_TEMPLATE_ID is prefetched and recorded cleanly end-to-end', async (t) => {
  const prevEnv = process.env.EXPIRY_REMINDER_TEMPLATE_ID
  process.env.EXPIRY_REMINDER_TEMPLATE_ID = 'rotated-template-2026-v2'
  t.after(() => {
    if (prevEnv === undefined) delete process.env.EXPIRY_REMINDER_TEMPLATE_ID
    else process.env.EXPIRY_REMINDER_TEMPLATE_ID = prevEnv
  })
  const { store, makeWxRequest } = await startAppServer(t)
  stubModules(['services/backendService.js', 'services/reminderService.js'], {}, t)
  let seenTmplIds = null
  global.wx = {
    getAccountInfoSync: () => ({ miniProgram: { envVersion: 'release' } }),
    login: ({ success }) => success({ code: 'tpl-user-0001' }),
    request: makeWxRequest(),
    getSetting: ({ success }) => success({ subscriptionsSetting: { mainSwitch: true, itemSettings: { 'rotated-template-2026-v2': 'accept' } } }),
    requestSubscribeMessage: ({ tmplIds, success }) => { seenTmplIds = tmplIds; success({ [tmplIds[0]]: 'accept', errMsg: 'requestSubscribeMessage:ok' }) },
  }
  const reminderService = require('../services/reminderService')

  const pref = await reminderService.prefetchSubscribePreference()
  assert.equal(pref.supported, true)
  assert.equal(pref.itemSetting, 'accept')
  assert.equal(pref.templateReady, true)
  assert.equal(reminderService.isTemplateReady(), true)
  assert.equal(reminderService.getExpiryTemplateId(), 'rotated-template-2026-v2')

  const result = await reminderService.requestSubscribeNonBlocking()
  assert.deepEqual(seenTmplIds, ['rotated-template-2026-v2'])
  assert.equal(result.authorized, true)
  await new Promise((r) => setTimeout(r, 40))
  const rows = store.collection('reminders').where({ _openid: 'tpl-user-0001' }).get().data
  assert.equal(rows.length, 1)
  assert.equal(rows[0].templateId, 'rotated-template-2026-v2')
  assert.equal(rows[0].status, 'accepted')
})

test('R3-P1-7: AES-256-GCM session tokens are fully opaque and reject tampering or expiry with 401', async (t) => {
  const syntheticOpenId = 'oSynthetic_PrivateOpenId_987654321'
  const { postJson, loginAs } = await startAppServer(t, { exchange: async () => syntheticOpenId })

  const [token1, token2] = [await loginAs('synthetic_login_code_01'), await loginAs('synthetic_login_code_01')]
  assert.notEqual(token1, token2)
  assert.match(token1, /^v2\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{22}$/)
  assert.equal(token1.includes(syntheticOpenId), false)
  for (const part of token1.split('.')) {
    const utf8 = Buffer.from(part, 'base64url').toString('utf8')
    const latin1 = Buffer.from(part, 'base64url').toString('latin1')
    assert.equal(utf8.includes(syntheticOpenId), false)
    assert.equal(utf8.includes('PrivateOpenId'), false)
    assert.equal(latin1.includes(syntheticOpenId), false)
  }

  const okRes = await postJson('/personal', { action: 'listItems', offset: 0 }, token1)
  assert.equal(okRes.status, 200)
  assert.equal(okRes.body.ok, true)

  const [ver, ivPart, cipherPart, tagPart] = token1.split('.')
  const flipFirst = (v) => (v.startsWith('A') ? 'B' : 'A') + v.slice(1)
  const flipLast = (v) => v.slice(0, -1) + (v.endsWith('A') ? 'B' : 'A')
  const foreignToken = createSessionHandlers('other-session-secret-32-characters!!').issue(syntheticOpenId)
  const legacyV1Fake = `${Buffer.from(JSON.stringify({ openid: syntheticOpenId, expiry: Date.now() + 60_000 })).toString('base64url')}.${'A'.repeat(43)}`

  const realDateNow = Date.now
  let expiredToken
  Date.now = () => realDateNow() - 10_000 - 60 * 60 * 1000
  try { expiredToken = await loginAs('synthetic_login_code_01') } finally { Date.now = realDateNow }

  for (const badToken of [
    `${ver}.${flipFirst(ivPart)}.${cipherPart}.${tagPart}`,
    `${ver}.${ivPart}.${flipFirst(cipherPart)}.${tagPart}`,
    `${ver}.${ivPart}.${cipherPart}.${flipFirst(tagPart)}`,
    `${ver}.${ivPart}.${cipherPart}.${flipLast(tagPart)}`,
    foreignToken, legacyV1Fake, 'v2.invalid.token', expiredToken,
  ]) {
    const res = await postJson('/personal', { action: 'listItems', offset: 0 }, badToken)
    assert.equal(res.status, 401)
    assert.equal(res.body.ok, false)
    assert.equal(res.body.error, 'INVALID_SESSION')
  }
})
