const { test } = require('node:test')
const assert = require('node:assert/strict')
const { once } = require('node:events')
const { createApplication } = require('./server.cjs')
const { openStore } = require('./sqlite-store.cjs')

test('frontend services use authenticated HTTP and maintain private state', async (t) => {
  const store = openStore(':memory:')
  const server = createApplication(store, async (code) => code, 'test-session-secret-32-character-min')
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    store.close()
    delete global.wx
  })
  const base = 'http://127.0.0.1:' + server.address().port
  const cache = new Map()
  global.wx = {
    getAccountInfoSync: () => ({ miniProgram: { envVersion: 'release' } }),
    getStorageSync: (key) => cache.get(key),
    setStorageSync: (key, value) => cache.set(key, value),
    removeStorageSync: (key) => cache.delete(key),
    login: ({ success }) => success({ code: 'fixture-owner' }),
    request: async ({ url, header, method, data, success, fail }) => {
      try {
        const response = await fetch(base + new URL(url).pathname, {
          method, headers: header, body: JSON.stringify(data),
        })
        success({ statusCode: response.status, data: await response.json() })
      } catch (error) {
        fail(error)
      }
    },
  }
  for (const mod of [
    '../services/backendService',
    '../services/itemService',
    '../services/familyService',
    '../services/reminderService',
  ]) {
    delete require.cache[require.resolve(mod)]
  }
  const items = require('../services/itemService')
  const family = require('../services/familyService')
  const reminders = require('../services/reminderService')
  const fixture = { name: '仅用于测试', expireDate: '2026-11-24',
    quantityTracked: true, quantity: 2 }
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

  const record = await reminders.requestAndRecordSubscribeMessage()
  assert.equal(record.recorded, true)
  const [audit] = store.collection('reminders').where({ _openid: 'fixture-owner' }).get().data
  assert.equal(audit.status, 'unsupported')
  const household = await family.createFamily('测试家庭')
  assert.equal(household.membership.status, 'active')
  const [existing] = await items.getItemsWithFamilyAccessCheck({ forceRefresh: true })
  assert.equal(existing._id, id)
  assert.equal(existing._openid, undefined)
  const answer = await fetch(base + '/fridge-api/v2/personal', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'listItems', offset: 0 }),
  })
  assert.equal(answer.status, 401)
  assert.equal(other.get().data.quantity, 2)
})

test('multi-page personal inventory detects edits between pages before combining results', (t) => {
  const store = openStore(':memory:')
  t.after(() => store.close())
  const list = require('./personal.cjs').createPersonalHandler(store)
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
  assert.equal(new Set(refreshed.data.map(item => item._id)).size, 100)
})

test('personal deleteItem/consumeItem enforce optional expectedUpdatedAt and clearItems invalidates personalUndo', (t) => {
  const store = openStore(':memory:')
  t.after(() => store.close())
  const personal = require('./personal.cjs').createPersonalHandler(store)
  const { data: created } = personal('owner', {
    action: 'createItem',
    item: { name: '酸奶', expireDate: '2026-12-02', quantityTracked: true, quantity: 2 },
  })
  const { data: otherCreated } = personal('other-user', {
    action: 'createItem',
    item: { name: '他人苹果', expireDate: '2026-12-03', quantityTracked: false, quantity: 1 },
  })
  const otherConsumed = personal('other-user', { action: 'consumeItem', id: otherCreated._id })
  assert.equal(otherConsumed.ok, true)

  const loaded = personal('owner', { action: 'getItem', id: created._id }).data.data
  assert.equal(
    personal('owner', { action: 'consumeItem', id: created._id, expectedUpdatedAt: loaded.updatedAt - 1 }).error,
    'ITEM_CHANGED',
  )
  assert.equal(
    personal('owner', { action: 'deleteItem', id: created._id, expectedUpdatedAt: loaded.updatedAt - 1 }).error,
    'ITEM_CHANGED',
  )

  const consumed = personal('owner', {
    action: 'consumeItem',
    id: created._id,
    expectedUpdatedAt: loaded.updatedAt,
  })
  assert.equal(consumed.ok, true)
  assert.ok(consumed.data.personalUndoToken)

  // clearItems 同事务作废当前用户全部个人撤销令牌，不影响其他用户
  assert.equal(personal('owner', { action: 'clearItems' }).ok, true)
  const undoResult = personal('owner', { action: 'undoConsume', token: consumed.data.personalUndoToken })
  assert.equal(undoResult.ok, false)
  assert.equal(undoResult.error, 'UNDO_EXPIRED')
  assert.equal(undoResult.message, '库存已清空或撤销时间已过，无法撤销')
  assert.equal(personal('owner', { action: 'listItems', offset: 0 }).data.data.length, 0)
  assert.equal(
    personal('other-user', { action: 'undoConsume', token: otherConsumed.data.personalUndoToken }).ok,
    true,
  )
})

test('backendService enforces strict envVersion whitelist and isolates session tokens per baseUrl', async (t) => {
  const originalWx = global.wx
  const backendPath = require.resolve('../services/backendService')
  t.after(() => {
    delete require.cache[backendPath]
    if (originalWx === undefined) delete global.wx
    else global.wx = originalWx
  })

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
    login({ success }) {
      success({ code: 'code-' + currentEnv })
    },
    request({ url, header, data, success }) {
      requestedUrls.push(url)
      if (url.endsWith('/session')) {
        sessionCalls.push(url)
        const token = url.includes('/fridge-review/') ? 'review-token' : 'release-token'
        success({ statusCode: 200, data: { ok: true, data: { token } } })
        return
      }
      seenAuthByPath.push({ url, auth: header.Authorization, action: data.action })
      success({ statusCode: 200, data: { ok: true, data: { ok: true } } })
    },
  }

  delete require.cache[backendPath]
  const backend = require('../services/backendService')

  assert.equal(backend.getBaseUrl(), backend.REVIEW_BASE_URL)
  assert.equal(backend.isReviewEnvironment(), true)
  await backend.ocrCapability()
  assert.equal(seenAuthByPath[0].url, backend.REVIEW_BASE_URL + '/ocr')
  assert.equal(seenAuthByPath[0].action, 'getCapability')
  assert.equal(seenAuthByPath[0].auth, 'Bearer review-token')

  // trial 必须路由到审核库，且复用 review baseUrl 的会话
  currentEnv = 'trial'
  assert.equal(backend.getBaseUrl(), backend.REVIEW_BASE_URL)
  assert.equal(backend.isReviewEnvironment(), true)
  await backend.personal('listItems', { offset: 0 })
  assert.equal(sessionCalls.length, 1)
  assert.equal(seenAuthByPath[1].url, backend.REVIEW_BASE_URL + '/personal')
  assert.equal(seenAuthByPath[1].auth, 'Bearer review-token')

  // 切换到 release 必须隔离会话，重新向生产库申请 token，绝不复用审核库 token
  currentEnv = 'release'
  assert.equal(backend.getBaseUrl(), backend.RELEASE_BASE_URL)
  assert.equal(backend.isReviewEnvironment(), false)
  await backend.personal('listItems', { offset: 0 })
  assert.equal(sessionCalls.length, 2)
  assert.equal(sessionCalls[1], backend.RELEASE_BASE_URL + '/session')
  assert.equal(seenAuthByPath[2].url, backend.RELEASE_BASE_URL + '/personal')
  assert.equal(seenAuthByPath[2].auth, 'Bearer release-token')

  // 未知 envVersion 或 getAccountInfoSync 抛错：必须抛 UNKNOWN_ENV_VERSION，绝不静默回落生产库
  const reqCountBeforeBlock = requestedUrls.length
  const sessionCountBeforeBlock = sessionCalls.length
  currentEnv = 'staging'
  assert.throws(() => backend.getBaseUrl(), { code: 'UNKNOWN_ENV_VERSION' })
  await assert.rejects(() => backend.personal('listItems', { offset: 0 }), {
    code: 'UNKNOWN_ENV_VERSION',
  })

  currentEnv = 'missing'
  assert.throws(() => backend.getBaseUrl(), { code: 'UNKNOWN_ENV_VERSION' })
  await assert.rejects(() => backend.personal('listItems', { offset: 0 }), {
    code: 'UNKNOWN_ENV_VERSION',
  })

  throwAccountInfo = true
  assert.throws(() => backend.getBaseUrl(), { code: 'UNKNOWN_ENV_VERSION' })
  await assert.rejects(() => backend.personal('listItems', { offset: 0 }), {
    code: 'UNKNOWN_ENV_VERSION',
  })

  // wx 存在但缺失 getAccountInfoSync API 时同样阻断，绝不发出任何登录或业务请求
  delete global.wx.getAccountInfoSync
  assert.equal(backend.isReviewEnvironment(), false)
  assert.throws(() => backend.getBaseUrl(), { code: 'UNKNOWN_ENV_VERSION' })
  await assert.rejects(() => backend.personal('listItems', { offset: 0 }), {
    code: 'UNKNOWN_ENV_VERSION',
  })
  assert.equal(requestedUrls.length, reqCountBeforeBlock, '阻断路径不得发出任何 HTTP 请求')
  assert.equal(sessionCalls.length, sessionCountBeforeBlock, '阻断路径不得发出任何登录请求')
})

test('personalUndo strips legacy parseRawText/imageCaptureId and respects EXPIRY_REMINDER_TEMPLATE_ID env', (t) => {
  const store = openStore(':memory:')
  const prevTemplateEnv = process.env.EXPIRY_REMINDER_TEMPLATE_ID
  t.after(() => {
    store.close()
    if (prevTemplateEnv === undefined) delete process.env.EXPIRY_REMINDER_TEMPLATE_ID
    else process.env.EXPIRY_REMINDER_TEMPLATE_ID = prevTemplateEnv
  })
  const personal = require('./personal.cjs').createPersonalHandler(store)

  // 旧库记录包含历史敏感字段 parseRawText / imageCaptureId：消耗后绝不进入 personalUndo，且撤销仍正常成功并清洗敏感字段
  store.collection('items').doc('legacy-milk').set({
    data: {
      _openid: 'owner',
      accessMode: 'personal',
      name: '旧版牛奶',
      expireDate: '2026-12-10',
      quantityTracked: true,
      quantity: 2,
      updatedAt: 1000,
      parseRawText: 'SENSITIVE_LEGACY_RAW_OCR',
      imageCaptureId: 'SENSITIVE_CAPTURE_ID',
    },
  })
  const consumed = personal('owner', { action: 'consumeItem', id: 'legacy-milk', expectedUpdatedAt: 1000 })
  assert.equal(consumed.ok, true)
  const undoRecord = store.collection('personalUndo').doc(consumed.data.personalUndoToken).get().data
  assert.equal(Object.hasOwn(undoRecord.before, 'parseRawText'), false)
  assert.equal(Object.hasOwn(undoRecord.before, 'imageCaptureId'), false)
  assert.doesNotMatch(JSON.stringify(undoRecord), /SENSITIVE_LEGACY_RAW_OCR|SENSITIVE_CAPTURE_ID/)

  const undone = personal('owner', { action: 'undoConsume', token: consumed.data.personalUndoToken })
  assert.equal(undone.ok, true)
  const restored = store.collection('items').doc('legacy-milk').get().data
  assert.equal(restored.quantity, 2)
  assert.equal(Object.hasOwn(restored, 'parseRawText'), false)
  assert.equal(Object.hasOwn(restored, 'imageCaptureId'), false)

  // EXPIRY_REMINDER_TEMPLATE_ID 环境变量可覆盖默认模板 ID
  process.env.EXPIRY_REMINDER_TEMPLATE_ID = 'custom-env-template-id'
  assert.equal(
    personal('owner', {
      action: 'createReminder',
      data: {
        type: 'subscriptionAuthorization',
        templateId: 'rxGJi_mQR7J7n0PiEq0MfZkn0-DEP7O9wXbtCDqzWQ4',
        status: 'accepted',
        setting: 'accept',
      },
    }).error,
    'INVALID_REMINDER',
  )
  const accepted = personal('owner', {
    action: 'createReminder',
    data: {
      type: 'subscriptionAuthorization',
      templateId: 'custom-env-template-id',
      status: 'accepted',
      setting: 'accept',
    },
  })
  assert.equal(accepted.ok, true)
})

test('reminderService prefetchSubscribePreference and requestSubscribeNonBlocking', async (t) => {
  const originalWx = global.wx
  const backendPath = require.resolve('../services/backendService')
  const reminderPath = require.resolve('../services/reminderService')
  t.after(() => {
    delete require.cache[backendPath]
    delete require.cache[reminderPath]
    if (originalWx === undefined) delete global.wx
    else global.wx = originalWx
  })

  const writes = []
  let settingResponse = {
    subscriptionsSetting: {
      mainSwitch: true,
      itemSettings: { 'rxGJi_mQR7J7n0PiEq0MfZkn0-DEP7O9wXbtCDqzWQ4': 'reject' },
    },
  }
  let subBehavior = 'accept'
  let subscribeCalledSynchronously = false

  global.wx = {
    getSetting({ success }) {
      success(settingResponse)
    },
    requestSubscribeMessage({ tmplIds, success, fail }) {
      subscribeCalledSynchronously = true
      if (subBehavior === 'fail') {
        fail({ errMsg: 'requestSubscribeMessage:fail' })
        return
      }
      success({ [tmplIds[0]]: subBehavior, errMsg: 'requestSubscribeMessage:ok' })
    },
  }

  delete require.cache[backendPath]
  delete require.cache[reminderPath]
  require.cache[backendPath] = {
    id: backendPath,
    filename: backendPath,
    loaded: true,
    exports: {
      personal(action, payload) {
        if (action === 'getReminderConfig') {
          return Promise.resolve({ templateId: 'rxGJi_mQR7J7n0PiEq0MfZkn0-DEP7O9wXbtCDqzWQ4' })
        }
        writes.push({ action, payload })
        return new Promise(() => {}) // 故意挂起，验证非阻塞不会卡住调用方
      },
    },
  }
  const reminderService = require('../services/reminderService')

  // itemSetting === 'reject' -> permanentlyRejected: true
  const rejectedPref = await reminderService.prefetchSubscribePreference()
  assert.deepEqual(rejectedPref, {
    supported: true,
    mainSwitch: true,
    itemSetting: 'reject',
    permanentlyRejected: true,
    templateReady: true,
  })

  // mainSwitch === false -> permanentlyRejected: true
  settingResponse = { subscriptionsSetting: { mainSwitch: false, itemSettings: {} } }
  assert.equal((await reminderService.prefetchSubscribePreference()).permanentlyRejected, true)

  // getSetting 抛错绝不抛出异常
  global.wx.getSetting = () => { throw new Error('boom') }
  assert.equal((await reminderService.prefetchSubscribePreference()).permanentlyRejected, false)

  // requestSubscribeNonBlocking 在同步栈直接调 wx.requestSubscribeMessage，且仅 authorized === true 记账、不阻塞返回
  subBehavior = 'reject'
  subscribeCalledSynchronously = false
  const rejPromise = reminderService.requestSubscribeNonBlocking()
  assert.equal(subscribeCalledSynchronously, true)
  const rejResult = await rejPromise
  assert.equal(rejResult.authorized, false)
  assert.equal(writes.length, 0, '拒绝订阅绝不写 SQLite 垃圾记录')

  subBehavior = 'fail'
  const failResult = await reminderService.requestSubscribeNonBlocking()
  assert.equal(failResult.authorized, false)
  assert.equal(writes.length, 0, '失败订阅绝不写 SQLite 垃圾记录')

  subBehavior = 'accept'
  const accResult = await reminderService.requestSubscribeNonBlocking()
  assert.equal(accResult.authorized, true)
  assert.equal(writes.length, 1, '仅授权成功时后台异步记账且不阻塞返回')
  assert.equal(writes[0].action, 'createReminder')
})

test('R2-P1-6: rotated EXPIRY_REMINDER_TEMPLATE_ID is prefetched and recorded cleanly end-to-end', async (t) => {
  const store = openStore(':memory:')
  const prevTemplateEnv = process.env.EXPIRY_REMINDER_TEMPLATE_ID
  const originalWx = global.wx
  const backendPath = require.resolve('../services/backendService')
  const reminderPath = require.resolve('../services/reminderService')
  process.env.EXPIRY_REMINDER_TEMPLATE_ID = 'rotated-template-2026-v2'
  const server = createApplication(store, async (code) => code, 'test-session-secret-32-character-min')
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    store.close()
    delete require.cache[backendPath]
    delete require.cache[reminderPath]
    if (prevTemplateEnv === undefined) delete process.env.EXPIRY_REMINDER_TEMPLATE_ID
    else process.env.EXPIRY_REMINDER_TEMPLATE_ID = prevTemplateEnv
    if (originalWx === undefined) delete global.wx
    else global.wx = originalWx
  })

  const base = 'http://127.0.0.1:' + server.address().port
  let seenTmplIds = null
  global.wx = {
    getAccountInfoSync: () => ({ miniProgram: { envVersion: 'release' } }),
    login: ({ success }) => success({ code: 'tpl-user-0001' }),
    request: async ({ url, header, method, data, success, fail }) => {
      try {
        const response = await fetch(base + new URL(url).pathname, {
          method, headers: header, body: JSON.stringify(data),
        })
        success({ statusCode: response.status, data: await response.json() })
      } catch (error) {
        fail(error)
      }
    },
    getSetting: ({ success }) => success({
      subscriptionsSetting: {
        mainSwitch: true,
        itemSettings: { 'rotated-template-2026-v2': 'accept' },
      },
    }),
    requestSubscribeMessage: ({ tmplIds, success }) => {
      seenTmplIds = tmplIds
      success({ [tmplIds[0]]: 'accept', errMsg: 'requestSubscribeMessage:ok' })
    },
  }

  delete require.cache[backendPath]
  delete require.cache[reminderPath]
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
  // 等待后台异步 createReminder 完成
  await new Promise((resolve) => setTimeout(resolve, 40))
  const rows = store.collection('reminders').where({ _openid: 'tpl-user-0001' }).get().data
  assert.equal(rows.length, 1)
  assert.equal(rows[0].templateId, 'rotated-template-2026-v2')
  assert.equal(rows[0].status, 'accepted')
})

test('R3-P1-7: AES-256-GCM session tokens are fully opaque and reject tampering or expiry with 401', async (t) => {
  const store = openStore(':memory:')
  const secret = 'test-session-secret-32-character-min'
  const otherSecret = 'other-session-secret-32-characters!!'
  const syntheticOpenId = 'oSynthetic_PrivateOpenId_987654321'
  const server = createApplication(store, async () => syntheticOpenId, secret)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    store.close()
  })

  const base = 'http://127.0.0.1:' + server.address().port + '/fridge-api/v2'
  const issueToken = async () => {
    const res = await fetch(base + '/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'synthetic_login_code_01' }),
    })
    assert.equal(res.status, 200)
    return (await res.json()).data.token
  }

  const token1 = await issueToken()
  const token2 = await issueToken()
  assert.notEqual(token1, token2, '随机 12 字节 IV 必须确保同账号每次签发密文不同')
  assert.match(token1, /^v2\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{22}$/)

  // 逐段解码 token，绝不允许以任何明文或 base64url 形式暴露 openid
  assert.equal(token1.includes(syntheticOpenId), false)
  for (const part of token1.split('.')) {
    const decodedUtf8 = Buffer.from(part, 'base64url').toString('utf8')
    const decodedLatin1 = Buffer.from(part, 'base64url').toString('latin1')
    assert.equal(decodedUtf8.includes(syntheticOpenId), false)
    assert.equal(decodedUtf8.includes('PrivateOpenId'), false)
    assert.equal(decodedLatin1.includes(syntheticOpenId), false)
  }

  const callPersonal = (authHeader) =>
    fetch(base + '/personal', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(authHeader ? { Authorization: authHeader } : {}),
      },
      body: JSON.stringify({ action: 'listItems', offset: 0 }),
    })

  // 正常令牌通过鉴权
  const okRes = await callPersonal('Bearer ' + token1)
  assert.equal(okRes.status, 200)
  assert.equal((await okRes.json()).ok, true)

  // 篡改 IV / 密文 / 认证标签 / 非规范尾位 / 伪造旧版 v1 HMAC 令牌 / 异密钥签发令牌均返回 401 INVALID_SESSION
  const [ver, ivPart, cipherPart, tagPart] = token1.split('.')
  const flipFirstChar = (value) => (value.startsWith('A') ? 'B' : 'A') + value.slice(1)
  const flipLastChar = (value) => value.slice(0, -1) + (value.endsWith('A') ? 'B' : 'A')
  const { createSessionHandlers } = require('./server.cjs')
  const foreignToken = createSessionHandlers(otherSecret).issue(syntheticOpenId)
  const legacyV1Fake =
    Buffer.from(JSON.stringify({ openid: syntheticOpenId, expiry: Date.now() + 60_000 })).toString('base64url') +
    '.' +
    'A'.repeat(43)

  for (const badToken of [
    `${ver}.${flipFirstChar(ivPart)}.${cipherPart}.${tagPart}`,
    `${ver}.${ivPart}.${flipFirstChar(cipherPart)}.${tagPart}`,
    `${ver}.${ivPart}.${cipherPart}.${flipFirstChar(tagPart)}`,
    `${ver}.${ivPart}.${cipherPart}.${flipLastChar(tagPart)}`,
    foreignToken,
    legacyV1Fake,
    'v2.invalid.token',
  ]) {
    const res = await callPersonal('Bearer ' + badToken)
    assert.equal(res.status, 401)
    const body = await res.json()
    assert.equal(body.ok, false)
    assert.equal(body.error, 'INVALID_SESSION')
  }

  // 过期令牌返回 401 INVALID_SESSION
  const realDateNow = Date.now
  const expiredAt = realDateNow() - 10_000
  let expiredToken
  Date.now = () => expiredAt - 60 * 60 * 1000
  try {
    expiredToken = await issueToken()
  } finally {
    Date.now = realDateNow
  }
  const expiredRes = await callPersonal('Bearer ' + expiredToken)
  assert.equal(expiredRes.status, 401)
  const expiredBody = await expiredRes.json()
  assert.equal(expiredBody.ok, false)
  assert.equal(expiredBody.error, 'INVALID_SESSION')
})
