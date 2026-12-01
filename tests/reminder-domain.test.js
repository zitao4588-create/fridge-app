const assert = require('assert')
const { classifySendError, getAuthorizationState, hasDailySummaryRecord } = require('../backend/reminders/domain')
const { stubModules } = require('./helpers/mpHarness')

const MODS = ['services/backendService.js', 'services/reminderService.js']
const DEFAULT_TPL = 'rxGJi_mQR7J7n0PiEq0MfZkn0-DEP7O9wXbtCDqzWQ4'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const ok200 = (data) => ({ statusCode: 200, data: { ok: true, data } })

assert.deepStrictEqual(getAuthorizationState([]), { available: false, availableCredits: 0, reason: 'NO_RECORDED_AUTHORIZATION' })
for (const [events, key, expected] of [
  [[{ type: 'subscriptionAuthorization', status: 'accepted', createdAt: 10 }], 'available', true],
  [[{ type: 'subscriptionAuthorization', status: 'accepted', createdAt: 10 }, { type: 'subscriptionAuthorization', status: 'rejected', createdAt: 20 }], 'available', true],
  [[{ type: 'subscriptionAuthorization', status: 'accepted', createdAt: 10 }, { type: 'expirySummary', status: 'sent', createdAt: 20 }], 'available', false],
  [[{ type: 'subscriptionAuthorization', status: 'accepted', createdAt: 10 }, { type: 'subscriptionAuthorization', status: 'accepted', createdAt: 20 }, { type: 'expirySummary', status: 'sent', createdAt: 30 }], 'availableCredits', 1],
  [[{ type: 'expirySummary', status: 'refused', createdAt: 20 }, { type: 'subscriptionAuthorization', status: 'accepted', createdAt: 30 }], 'available', true],
  [[{ type: 'subscriptionAuthorization', status: 'accepted', createdAt: 10 }, { type: 'expirySummary', status: 'refused', createdAt: 20 }], 'available', false],
]) assert.strictEqual(getAuthorizationState(events)[key], expected)

assert.strictEqual(hasDailySummaryRecord([{ type: 'expirySummary', status: 'failed', remindDate: '2026-07-13' }], '2026-07-13'), true)
assert.deepStrictEqual(classifySendError(new Error('errCode: 43101 | user refuse to accept the msg')), {
  detail: 'errCode: 43101 | user refuse to accept the msg',
  status: 'refused', category: 'user', failureCode: 'NO_ACTIVE_GRANT', retryable: false, deliveryOutcome: 'API_REJECTED',
})
assert.strictEqual(classifySendError(new Error('request timeout')).retryable, false)
assert.deepStrictEqual(
  classifySendError(new Error('socket hang up (local port 45009)')),
  { detail: 'socket hang up (local port 45009)', status: 'failed', failureCode: 'SEND_OUTCOME_UNKNOWN', category: 'unknown', retryable: false, deliveryOutcome: 'UNKNOWN' },
)

async function testAuthorizationRecording() {
  const { clear, restore } = stubModules(MODS)
  const writes = []
  let failWrite = false
  try {
    global.wx = {
      getAccountInfoSync: () => ({ miniProgram: { envVersion: 'release' } }),
      login: ({ success }) => success({ code: 'synthetic-code' }),
      request({ url, data, success }) {
        if (url.endsWith('/session')) return success(ok200({ token: 'synthetic-token' }))
        if (failWrite) return success({ statusCode: 500, data: { ok: false, error: 'WRITE_FAILED', message: 'record failed' } })
        writes.push(data)
        success(ok200({ _id: 'authorization_event' }))
      },
      requestSubscribeMessage: ({ tmplIds, success }) => success({ [tmplIds[0]]: 'accept', errMsg: 'requestSubscribeMessage:ok' }),
    }
    clear()
    const reminderService = require('../services/reminderService')
    assert.strictEqual(reminderService.getSubscribeDecisionStatus({ authorized: true }), 'accepted')
    assert.strictEqual(reminderService.getSubscribeDecisionStatus({ supported: true, setting: 'reject' }), 'rejected')

    const res = await reminderService.requestAndRecordSubscribeMessage()
    assert.strictEqual(res.authorized, true)
    assert.strictEqual(res.recorded, true)
    assert.strictEqual(writes.length, 1)
    assert.strictEqual(writes[0].action, 'createReminder')
    assert.strictEqual(writes[0].data.type, 'subscriptionAuthorization')
    assert.strictEqual(writes[0].data.status, 'accepted')
    assert.strictEqual(writes[0].data.subscribeMessageAuthorized, true)

    failWrite = true
    assert.strictEqual((await reminderService.requestAndRecordSubscribeMessage()).recorded, false)
  } finally {
    restore()
  }
}

async function testTemplateReadinessAndBaseUrlIsolation() {
  const { clear, restore } = stubModules(MODS)
  const reload = () => { clear(); return require('../services/reminderService') }
  try {
    let envVersion = 'develop'
    let pendingConfigResolve = null
    let nextSessionResp = null
    let nextConfigMode = 'pending'
    const makeWx = (requestImpl, extra = {}) => ({
      getAccountInfoSync: () => ({ miniProgram: { envVersion } }),
      login: ({ success }) => success({ code: 'code-' + envVersion }),
      getSetting: ({ success }) => success({ subscriptionsSetting: { mainSwitch: true, itemSettings: { 'tpl-review-v2': 'accept' } } }),
      request: requestImpl,
      ...extra,
    })

    global.wx = makeWx(({ url, data, success, fail }) => {
      if (url.endsWith('/session')) {
        if (nextSessionResp) { const r = nextSessionResp; nextSessionResp = null; return success(r) }
        return success(ok200({ token: 'tok-' + envVersion }))
      }
      if (url.endsWith('/personal') && data && data.action === 'getReminderConfig') {
        if (nextConfigMode === 'pending') { pendingConfigResolve = (r) => success(r); return }
        if (nextConfigMode === 'network_fail') return fail(new Error('network down'))
        if (nextConfigMode === 'malformed') return success({ statusCode: 200, data: { error: 'UNKNOWN_ACTION', message: 'malformed' } })
        if (nextConfigMode === 'status503') return success({ statusCode: 503, data: { ok: false, error: 'UNKNOWN_ACTION', message: 'gateway error' } })
        if (nextConfigMode === 'legacy') return success({ statusCode: 200, data: { ok: false, error: 'UNKNOWN_ACTION', message: '旧后端不支持' } })
        success(ok200({ templateId: 'tpl-review-v2' }))
      }
    })
    const reminderService = reload()
    assert.strictEqual(reminderService.isTemplateReady(), false)

    nextConfigMode = 'pending'
    const pendingP = reminderService.prefetchSubscribePreference()
    await sleep(10)
    assert.strictEqual(reminderService.isTemplateReady(), false)
    pendingConfigResolve(ok200({ templateId: 'tpl-review-v2' }))
    const reviewPref = await pendingP
    assert.strictEqual(reviewPref.templateReady, true)
    assert.strictEqual(reviewPref.itemSetting, 'accept')
    assert.strictEqual(reminderService.isTemplateReady(), true)
    assert.strictEqual(reminderService.getExpiryTemplateId(), 'tpl-review-v2')

    envVersion = 'release'
    assert.strictEqual(reminderService.isTemplateReady(), false)
    assert.notStrictEqual(reminderService.getExpiryTemplateId(), 'tpl-review-v2')

    for (const setup of [
      () => { nextSessionResp = { statusCode: 200, data: { ok: false, error: 'UNKNOWN_ACTION', message: 'session error' } } },
      () => { nextConfigMode = 'network_fail' },
      () => { nextConfigMode = 'malformed' },
      () => { nextConfigMode = 'status503' },
    ]) {
      setup()
      assert.strictEqual((await reminderService.prefetchSubscribePreference()).templateReady, false)
      assert.strictEqual(reminderService.isTemplateReady(), false)
    }

    nextConfigMode = 'legacy'
    assert.strictEqual((await reminderService.prefetchSubscribePreference()).templateReady, true)
    assert.strictEqual(reminderService.isTemplateReady(), true)
    assert.strictEqual(reminderService.getExpiryTemplateId(), DEFAULT_TPL)

    envVersion = 'develop'
    assert.strictEqual(reminderService.isTemplateReady(), true)
    assert.strictEqual(reminderService.getExpiryTemplateId(), 'tpl-review-v2')

    const configUrls = []
    const createPosts = []
    let resolveTrialConfig = null
    let resolveSubSheet = null
    global.wx = makeWx(({ url, data, success }) => {
      if (url.endsWith('/session')) return success(ok200({ token: 'tok-' + url }))
      if (url.endsWith('/personal') && data && data.action === 'getReminderConfig') {
        configUrls.push(url)
        if (url.includes('/fridge-review/')) { resolveTrialConfig = () => success(ok200({ templateId: 'tpl-trial-locked' })); return }
        return success(ok200({ templateId: 'tpl-live-locked' }))
      }
      if (url.endsWith('/personal') && data && data.action === 'createReminder') {
        createPosts.push({ url, templateId: data.data.templateId })
        success(ok200({ _id: 'rem-1' }))
      }
    }, { requestSubscribeMessage: ({ tmplIds, success }) => { resolveSubSheet = () => success({ [tmplIds[0]]: 'accept', errMsg: 'requestSubscribeMessage:ok' }) } })
    const isolated = reload()

    envVersion = 'trial'
    const trialP = isolated.prefetchSubscribePreference()
    envVersion = 'release'
    await sleep(10)
    assert.strictEqual(configUrls.length, 1)
    assert.ok(configUrls[0].includes('/fridge-review/'))
    resolveTrialConfig()
    assert.strictEqual((await trialP).templateReady, false)
    assert.strictEqual(isolated.isTemplateReady(), false)
    assert.notStrictEqual(isolated.getExpiryTemplateId(), 'tpl-trial-locked')
    envVersion = 'trial'
    assert.strictEqual(isolated.isTemplateReady(), true)
    assert.strictEqual(isolated.getExpiryTemplateId(), 'tpl-trial-locked')

    envVersion = 'release'
    assert.strictEqual((await isolated.prefetchSubscribePreference()).templateReady, true)
    assert.strictEqual(isolated.getExpiryTemplateId(), 'tpl-live-locked')
    const subP = isolated.requestSubscribeNonBlocking()
    envVersion = 'trial'
    resolveSubSheet()
    assert.strictEqual((await subP).authorized, true)
    await sleep(20)
    assert.strictEqual(createPosts.length, 1)
    assert.ok(createPosts[0].url.includes('/fridge-api/v2/personal'))
    assert.strictEqual(createPosts[0].templateId, 'tpl-live-locked')

    let resolveReleaseConfig = null
    global.wx = makeWx(({ url, data, success }) => {
      if (url.endsWith('/session')) return success(ok200({ token: 'tok-r5-' + url }))
      if (url.endsWith('/personal') && data && data.action === 'getReminderConfig') {
        if (url.includes('/fridge-review/')) return success(ok200({ templateId: 'tpl-trial-ready' }))
        resolveReleaseConfig = () => success(ok200({ templateId: 'tpl-live-rejected' }))
        return
      }
      if (url.endsWith('/personal') && data && data.action === 'createReminder') {
        createPosts.push({ url, templateId: data.data.templateId, status: data.data.status })
        success(ok200({ _id: 'rem-r5' }))
      }
    }, { getSetting: ({ success }) => success({ subscriptionsSetting: { mainSwitch: true, itemSettings: { 'tpl-live-rejected': 'reject' } } }) })
    const r5 = reload()

    envVersion = 'trial'
    assert.strictEqual((await r5.prefetchSubscribePreference()).templateReady, true)
    envVersion = 'release'
    const mixP = r5.prefetchSubscribePreference()
    envVersion = 'trial'
    await sleep(10)
    assert.strictEqual(typeof resolveReleaseConfig, 'function')
    resolveReleaseConfig()
    const mixRes = await mixP
    assert.strictEqual(mixRes.templateReady, false)
    assert.strictEqual(mixRes.permanentlyRejected, false)
    assert.strictEqual(mixRes.itemSetting, '')

    let failSubSheet = null
    let nextTrialTpl = 'tpl-trial-v1'
    global.wx.requestSubscribeMessage = ({ fail }) => { failSubSheet = () => fail({ errMsg: 'requestSubscribeMessage:fail system error' }) }
    global.wx.request = ({ url, data, success }) => {
      if (url.endsWith('/session')) return success(ok200({ token: 'tok-rot' }))
      if (url.endsWith('/personal') && data && data.action === 'getReminderConfig') return success(ok200({ templateId: nextTrialTpl }))
      if (url.endsWith('/personal') && data && data.action === 'createReminder') {
        createPosts.push({ url, templateId: data.data.templateId, status: data.data.status })
        success(ok200({ _id: 'rem-rot' }))
      }
    }
    envVersion = 'trial'
    await r5.prefetchSubscribePreference()
    assert.strictEqual(r5.getExpiryTemplateId(), 'tpl-trial-v1')
    createPosts.length = 0
    const rotFailP = r5.requestAndRecordSubscribeMessage()
    nextTrialTpl = 'tpl-trial-v2'
    await r5.prefetchSubscribePreference()
    assert.strictEqual(r5.getExpiryTemplateId(), 'tpl-trial-v2')
    failSubSheet()
    const rotFailRes = await rotFailP
    assert.strictEqual(rotFailRes.recorded, true)
    assert.strictEqual(rotFailRes.templateId, 'tpl-trial-v1')
    assert.strictEqual(createPosts.length, 1)
    assert.strictEqual(createPosts[0].templateId, 'tpl-trial-v1')
    assert.strictEqual(createPosts[0].status, 'failed')

    createPosts.length = 0
    let acceptUnknownSheet = null
    global.wx.requestSubscribeMessage = ({ tmplIds, success }) => { acceptUnknownSheet = () => success({ [tmplIds[0]]: 'accept', errMsg: 'requestSubscribeMessage:ok' }) }
    envVersion = 'unknown'
    const unkRecP = r5.requestAndRecordSubscribeMessage()
    envVersion = 'release'
    acceptUnknownSheet()
    assert.strictEqual((await unkRecP).recorded, false)
    assert.strictEqual(createPosts.length, 0)

    envVersion = 'unknown'
    const unkNbP = r5.requestSubscribeNonBlocking()
    envVersion = 'release'
    acceptUnknownSheet()
    await unkNbP
    await sleep(20)
    assert.strictEqual(createPosts.length, 0)
  } finally {
    restore()
  }
}

testAuthorizationRecording()
  .then(() => testTemplateReadinessAndBaseUrlIsolation())
  .then(() => { console.log('reminder-domain: authorization and R3-P1-6 template readiness checks passed') })
  .catch((error) => { console.error(error); process.exitCode = 1 })
