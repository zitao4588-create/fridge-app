const assert = require('assert')
const {
  classifySendError,
  getAuthorizationState,
  hasDailySummaryRecord,
} = require('../backend/reminders/domain')

const backendServicePath = require.resolve('../services/backendService')
const reminderServicePath = require.resolve('../services/reminderService')

assert.deepStrictEqual(getAuthorizationState([]), {
  available: false,
  availableCredits: 0,
  reason: 'NO_RECORDED_AUTHORIZATION',
})
assert.strictEqual(
  getAuthorizationState([
    { type: 'subscriptionAuthorization', status: 'accepted', createdAt: 10 },
  ]).available,
  true,
)
assert.strictEqual(
  getAuthorizationState([
    { type: 'subscriptionAuthorization', status: 'accepted', createdAt: 10 },
    { type: 'subscriptionAuthorization', status: 'rejected', createdAt: 20 },
  ]).available,
  true,
)
assert.strictEqual(
  getAuthorizationState([
    { type: 'subscriptionAuthorization', status: 'accepted', createdAt: 10 },
    { type: 'expirySummary', status: 'sent', createdAt: 20 },
  ]).available,
  false,
)
assert.strictEqual(
  getAuthorizationState([
    { type: 'subscriptionAuthorization', status: 'accepted', createdAt: 10 },
    { type: 'subscriptionAuthorization', status: 'accepted', createdAt: 20 },
    { type: 'expirySummary', status: 'sent', createdAt: 30 },
  ]).availableCredits,
  1,
)
assert.strictEqual(
  getAuthorizationState([
    { type: 'expirySummary', status: 'refused', createdAt: 20 },
    { type: 'subscriptionAuthorization', status: 'accepted', createdAt: 30 },
  ]).available,
  true,
)
assert.strictEqual(
  getAuthorizationState([
    { type: 'subscriptionAuthorization', status: 'accepted', createdAt: 10 },
    { type: 'expirySummary', status: 'refused', createdAt: 20 },
  ]).available,
  false,
)
assert.strictEqual(
  hasDailySummaryRecord(
    [{ type: 'expirySummary', status: 'failed', remindDate: '2026-07-13' }],
    '2026-07-13',
  ),
  true,
)
assert.deepStrictEqual(
  classifySendError(new Error('errCode: 43101 | user refuse to accept the msg')),
  {
    detail: 'errCode: 43101 | user refuse to accept the msg',
    status: 'refused',
    category: 'user',
    failureCode: 'NO_ACTIVE_GRANT',
    retryable: false,
    deliveryOutcome: 'API_REJECTED',
  },
)
assert.strictEqual(
  classifySendError(new Error('request timeout')).retryable,
  false,
)

async function testAuthorizationRecording() {
  const originalWx = global.wx
  const writes = []
  let failWrite = false

  try {
    global.wx = {
      getAccountInfoSync() {
        return { miniProgram: { envVersion: 'release' } }
      },
      login({ success }) {
        success({ code: 'synthetic-code' })
      },
      request({ url, data, success }) {
        if (url.endsWith('/session')) {
          success({ statusCode: 200, data: { ok: true, data: { token: 'synthetic-token' } } })
          return
        }
        if (failWrite) {
          success({ statusCode: 500, data: { ok: false, error: 'WRITE_FAILED', message: 'record failed' } })
          return
        }
        writes.push(data)
        success({ statusCode: 200, data: { ok: true, data: { _id: 'authorization_event' } } })
      },
      requestSubscribeMessage({ tmplIds, success }) {
        success({
          [tmplIds[0]]: 'accept',
          errMsg: 'requestSubscribeMessage:ok',
        })
      },
    }

    delete require.cache[backendServicePath]
    delete require.cache[reminderServicePath]
    const reminderService = require('../services/reminderService')

    assert.strictEqual(
      reminderService.getSubscribeDecisionStatus({ authorized: true }),
      'accepted',
    )
    assert.strictEqual(
      reminderService.getSubscribeDecisionStatus({ supported: true, setting: 'reject' }),
      'rejected',
    )

    const result = await reminderService.requestAndRecordSubscribeMessage()
    assert.strictEqual(result.authorized, true)
    assert.strictEqual(result.recorded, true)
    assert.strictEqual(writes.length, 1)
    assert.strictEqual(writes[0].action, 'createReminder')
    assert.strictEqual(writes[0].data.type, 'subscriptionAuthorization')
    assert.strictEqual(writes[0].data.status, 'accepted')
    assert.strictEqual(writes[0].data.subscribeMessageAuthorized, true)

    failWrite = true
    const unrecorded = await reminderService.requestAndRecordSubscribeMessage()
    assert.strictEqual(unrecorded.recorded, false)
  } finally {
    delete require.cache[backendServicePath]
    delete require.cache[reminderServicePath]
    global.wx = originalWx
  }
}

async function testTemplateReadinessAndBaseUrlIsolation() {
  const originalWx = global.wx

  try {
    let envVersion = 'develop'
    let pendingConfigResolve = null
    let nextSessionResponse = null
    let nextConfigMode = 'pending' // 'pending' | 'ready' | 'network_fail' | 'malformed' | 'legacy'
    let configTemplate = 'tpl-review-v2'

    global.wx = {
      getAccountInfoSync() {
        return { miniProgram: { envVersion } }
      },
      login({ success }) {
        success({ code: 'code-' + envVersion })
      },
      getSetting({ success }) {
        success({
          subscriptionsSetting: {
            mainSwitch: true,
            itemSettings: { 'tpl-review-v2': 'accept' },
          },
        })
      },
      request({ url, data, success, fail }) {
        if (url.endsWith('/session')) {
          if (nextSessionResponse) {
            const resp = nextSessionResponse
            nextSessionResponse = null
            success(resp)
            return
          }
          success({ statusCode: 200, data: { ok: true, data: { token: 'tok-' + envVersion } } })
          return
        }
        if (url.endsWith('/personal') && data && data.action === 'getReminderConfig') {
          if (nextConfigMode === 'pending') {
            pendingConfigResolve = (resp) => success(resp)
            return
          }
          if (nextConfigMode === 'network_fail') {
            fail(new Error('network down'))
            return
          }
          if (nextConfigMode === 'malformed') {
            success({ statusCode: 200, data: { error: 'UNKNOWN_ACTION', message: 'malformed' } })
            return
          }
          if (nextConfigMode === 'legacy') {
            success({ statusCode: 200, data: { ok: false, error: 'UNKNOWN_ACTION', message: '旧后端不支持' } })
            return
          }
          success({ statusCode: 200, data: { ok: true, data: { templateId: configTemplate } } })
        }
      },
    }

    delete require.cache[backendServicePath]
    delete require.cache[reminderServicePath]
    const reminderService = require('../services/reminderService')

    // 1) 初始为 idle（未就绪）
    assert.strictEqual(reminderService.isTemplateReady(), false)

    // 2) getReminderConfig 挂起期间状态为 pending（未就绪），绝不放行旧模板
    nextConfigMode = 'pending'
    const pendingPrefPromise = reminderService.prefetchSubscribePreference()
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.strictEqual(reminderService.isTemplateReady(), false, '挂起期间 isTemplateReady 必须为 false')

    // 3) 审核库返回新模板后置 ready，返回 templateReady: true
    pendingConfigResolve({
      statusCode: 200,
      data: { ok: true, data: { templateId: 'tpl-review-v2' } },
    })
    const reviewPref = await pendingPrefPromise
    assert.strictEqual(reviewPref.templateReady, true)
    assert.strictEqual(reviewPref.itemSetting, 'accept')
    assert.strictEqual(reminderService.isTemplateReady(), true)
    assert.strictEqual(reminderService.getExpiryTemplateId(), 'tpl-review-v2')

    // 4) 切换到生产 baseUrl：模板缓存按 baseUrl 严格隔离，未预取前仍为 idle 且不串用审核模板
    envVersion = 'release'
    assert.strictEqual(reminderService.isTemplateReady(), false)
    assert.notStrictEqual(reminderService.getExpiryTemplateId(), 'tpl-review-v2')

    // 5) /session 返回 UNKNOWN_ACTION 不得误判为旧后端 legacy
    nextSessionResponse = {
      statusCode: 200,
      data: { ok: false, error: 'UNKNOWN_ACTION', message: 'session error' },
    }
    const sessionErrPref = await reminderService.prefetchSubscribePreference()
    assert.strictEqual(sessionErrPref.templateReady, false)
    assert.strictEqual(reminderService.isTemplateReady(), false)

    // 6) 网络异常置 idle（未就绪），绝不回退旧模板耗掉当日机会
    nextConfigMode = 'network_fail'
    const netErrPref = await reminderService.prefetchSubscribePreference()
    assert.strictEqual(netErrPref.templateReady, false)
    assert.strictEqual(reminderService.isTemplateReady(), false)

    // 7) 缺 ok:false 的畸形回执不得进入 legacy
    nextConfigMode = 'malformed'
    const malformedPref = await reminderService.prefetchSubscribePreference()
    assert.strictEqual(malformedPref.templateReady, false)
    assert.strictEqual(reminderService.isTemplateReady(), false)

    // 7b) R4-P1-4：HTTP 503 { ok: false, error: 'UNKNOWN_ACTION' } 绝不得误标为 legacy 就绪
    const origReq = global.wx.request
    global.wx.request = ({ url, data, success, fail }) => {
      if (url.endsWith('/personal') && data && data.action === 'getReminderConfig') {
        success({
          statusCode: 503,
          data: { ok: false, error: 'UNKNOWN_ACTION', message: 'gateway error' },
        })
        return
      }
      return origReq({ url, data, success, fail })
    }
    const status503Pref = await reminderService.prefetchSubscribePreference()
    assert.strictEqual(status503Pref.templateReady, false)
    assert.strictEqual(reminderService.isTemplateReady(), false)
    global.wx.request = origReq

    // 8) 明确收到旧后端 HTTP 200 /personal getReminderConfig ok:false UNKNOWN_ACTION 才回退默认模板并置 legacy
    nextConfigMode = 'legacy'
    const legacyPref = await reminderService.prefetchSubscribePreference()
    assert.strictEqual(legacyPref.templateReady, true)
    assert.strictEqual(reminderService.isTemplateReady(), true)
    assert.strictEqual(
      reminderService.getExpiryTemplateId(),
      'rxGJi_mQR7J7n0PiEq0MfZkn0-DEP7O9wXbtCDqzWQ4',
    )

    // 9) 切回审核 baseUrl，审核库已就绪缓存仍独立保留
    envVersion = 'develop'
    assert.strictEqual(reminderService.isTemplateReady(), true)
    assert.strictEqual(reminderService.getExpiryTemplateId(), 'tpl-review-v2')

    // 10) R4-P1-4：跨环境切换时，预取与订阅授权记账全程绑定发起时的 targetBaseUrl，绝不串写缓存或串发记账
    const configUrls = []
    const createReminderPosts = []
    let resolveTrialConfig = null
    let resolveSubscribeSheet = null
    global.wx.requestSubscribeMessage = ({ tmplIds, success }) => {
      resolveSubscribeSheet = () =>
        success({ [tmplIds[0]]: 'accept', errMsg: 'requestSubscribeMessage:ok' })
    }
    global.wx.request = ({ url, data, success }) => {
      if (url.endsWith('/session')) {
        success({ statusCode: 200, data: { ok: true, data: { token: 'tok-' + url } } })
        return
      }
      if (url.endsWith('/personal') && data && data.action === 'getReminderConfig') {
        configUrls.push(url)
        if (url.includes('/fridge-review/')) {
          resolveTrialConfig = () =>
            success({ statusCode: 200, data: { ok: true, data: { templateId: 'tpl-trial-locked' } } })
          return
        }
        success({ statusCode: 200, data: { ok: true, data: { templateId: 'tpl-live-locked' } } })
        return
      }
      if (url.endsWith('/personal') && data && data.action === 'createReminder') {
        createReminderPosts.push({ url, templateId: data.data.templateId })
        success({ statusCode: 200, data: { ok: true, data: { _id: 'rem-1' } } })
      }
    }

    delete require.cache[backendServicePath]
    delete require.cache[reminderServicePath]
    const isolatedReminder = require('../services/reminderService')

    // 在 trial 发起预取后立即同步切到 release：实际请求必须发往审核库，且回执只写审核缓存，不污染生产缓存
    envVersion = 'trial'
    const trialPrefPromise = isolatedReminder.prefetchSubscribePreference()
    envVersion = 'release'
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.strictEqual(configUrls.length, 1)
    assert.ok(configUrls[0].includes('/fridge-review/'), '预取请求必须发往发起时的审核 baseUrl')
    resolveTrialConfig()
    const trialPrefDone = await trialPrefPromise
    // 当前已切到 release（未预取），release 必须仍未就绪且绝不拿到 tpl-trial-locked
    assert.strictEqual(trialPrefDone.templateReady, false)
    assert.strictEqual(isolatedReminder.isTemplateReady(), false)
    assert.notStrictEqual(isolatedReminder.getExpiryTemplateId(), 'tpl-trial-locked')
    envVersion = 'trial'
    assert.strictEqual(isolatedReminder.isTemplateReady(), true)
    assert.strictEqual(isolatedReminder.getExpiryTemplateId(), 'tpl-trial-locked')

    // 在 release 预取生产模板并触发订阅弹窗，用户点击允许前切到 trial：记账必须严格发往生产 baseUrl
    envVersion = 'release'
    const livePref = await isolatedReminder.prefetchSubscribePreference()
    assert.strictEqual(livePref.templateReady, true)
    assert.strictEqual(isolatedReminder.getExpiryTemplateId(), 'tpl-live-locked')
    const subPromise = isolatedReminder.requestSubscribeNonBlocking()
    envVersion = 'trial'
    resolveSubscribeSheet()
    const subResult = await subPromise
    assert.strictEqual(subResult.authorized, true)
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.strictEqual(createReminderPosts.length, 1)
    assert.ok(
      createReminderPosts[0].url.includes('/fridge-api/v2/personal'),
      '生产模板授权记账必须严格发往生产 baseUrl，绝不串发到审核库',
    )
    assert.strictEqual(createReminderPosts[0].templateId, 'tpl-live-locked')

    // 11) R5：预取 release 期间切到已就绪的 trial，绝不混杂生产模板拒绝态与审核模板就绪态
    let resolveReleaseConfig = null
    let currentSubs = {
      mainSwitch: true,
      itemSettings: { 'tpl-live-rejected': 'reject' },
    }
    global.wx.getSetting = ({ success }) => success({ subscriptionsSetting: currentSubs })
    global.wx.request = ({ url, data, success }) => {
      if (url.endsWith('/session')) {
        success({ statusCode: 200, data: { ok: true, data: { token: 'tok-r5-' + url } } })
        return
      }
      if (url.endsWith('/personal') && data && data.action === 'getReminderConfig') {
        if (url.includes('/fridge-review/')) {
          success({ statusCode: 200, data: { ok: true, data: { templateId: 'tpl-trial-ready' } } })
          return
        }
        resolveReleaseConfig = () =>
          success({ statusCode: 200, data: { ok: true, data: { templateId: 'tpl-live-rejected' } } })
        return
      }
      if (url.endsWith('/personal') && data && data.action === 'createReminder') {
        createReminderPosts.push({ url, templateId: data.data.templateId, status: data.data.status })
        success({ statusCode: 200, data: { ok: true, data: { _id: 'rem-r5' } } })
      }
    }
    delete require.cache[backendServicePath]
    delete require.cache[reminderServicePath]
    const r5Reminder = require('../services/reminderService')

    envVersion = 'trial'
    const trialReadyPref = await r5Reminder.prefetchSubscribePreference()
    assert.strictEqual(trialReadyPref.templateReady, true)

    envVersion = 'release'
    const releaseMixPromise = r5Reminder.prefetchSubscribePreference()
    envVersion = 'trial'
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.strictEqual(typeof resolveReleaseConfig, 'function')
    resolveReleaseConfig()
    const releaseMixResult = await releaseMixPromise
    assert.strictEqual(releaseMixResult.templateReady, false)
    assert.strictEqual(releaseMixResult.permanentlyRejected, false)
    assert.strictEqual(releaseMixResult.itemSetting, '')

    // 12) R5：授权失败期间服务端轮换模板，失败记录必须写入发起时的旧模板 ID
    let failSubscribeSheet = null
    global.wx.requestSubscribeMessage = ({ fail }) => {
      failSubscribeSheet = () => fail({ errMsg: 'requestSubscribeMessage:fail system error' })
    }
    let nextTrialTemplate = 'tpl-trial-v1'
    global.wx.request = ({ url, data, success }) => {
      if (url.endsWith('/session')) {
        success({ statusCode: 200, data: { ok: true, data: { token: 'tok-rot' } } })
        return
      }
      if (url.endsWith('/personal') && data && data.action === 'getReminderConfig') {
        success({ statusCode: 200, data: { ok: true, data: { templateId: nextTrialTemplate } } })
        return
      }
      if (url.endsWith('/personal') && data && data.action === 'createReminder') {
        createReminderPosts.push({ url, templateId: data.data.templateId, status: data.data.status })
        success({ statusCode: 200, data: { ok: true, data: { _id: 'rem-rot' } } })
      }
    }
    envVersion = 'trial'
    await r5Reminder.prefetchSubscribePreference()
    assert.strictEqual(r5Reminder.getExpiryTemplateId(), 'tpl-trial-v1')
    createReminderPosts.length = 0
    const rotatedFailPromise = r5Reminder.requestAndRecordSubscribeMessage()
    nextTrialTemplate = 'tpl-trial-v2'
    await r5Reminder.prefetchSubscribePreference()
    assert.strictEqual(r5Reminder.getExpiryTemplateId(), 'tpl-trial-v2')
    failSubscribeSheet()
    const rotatedFailRes = await rotatedFailPromise
    assert.strictEqual(rotatedFailRes.recorded, true)
    assert.strictEqual(rotatedFailRes.templateId, 'tpl-trial-v1')
    assert.strictEqual(createReminderPosts.length, 1)
    assert.strictEqual(createReminderPosts[0].templateId, 'tpl-trial-v1')
    assert.strictEqual(createReminderPosts[0].status, 'failed')

    // 13) R5：未知环境发起订阅，回执前切到 release，绝不得向 release 发出记账请求
    createReminderPosts.length = 0
    let acceptUnknownSheet = null
    global.wx.requestSubscribeMessage = ({ tmplIds, success }) => {
      acceptUnknownSheet = () =>
        success({ [tmplIds[0]]: 'accept', errMsg: 'requestSubscribeMessage:ok' })
    }
    envVersion = 'unknown'
    const unknownAndRecordPromise = r5Reminder.requestAndRecordSubscribeMessage()
    envVersion = 'release'
    acceptUnknownSheet()
    const unknownAndRecordRes = await unknownAndRecordPromise
    assert.strictEqual(unknownAndRecordRes.recorded, false)
    assert.strictEqual(createReminderPosts.length, 0)

    envVersion = 'unknown'
    const unknownNonBlockingPromise = r5Reminder.requestSubscribeNonBlocking()
    envVersion = 'release'
    acceptUnknownSheet()
    await unknownNonBlockingPromise
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.strictEqual(createReminderPosts.length, 0)
  } finally {
    delete require.cache[backendServicePath]
    delete require.cache[reminderServicePath]
    global.wx = originalWx
  }
}

testAuthorizationRecording()
  .then(() => testTemplateReadinessAndBaseUrlIsolation())
  .then(() => {
    console.log('reminder-domain: authorization and R3-P1-6 template readiness checks passed')
  })
  .catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
