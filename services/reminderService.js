const backend = require('./backendService')
const EXPIRY_REMINDER_TEMPLATE_ID = 'rxGJi_mQR7J7n0PiEq0MfZkn0-DEP7O9wXbtCDqzWQ4'
const SUBSCRIPTION_AUTH_RECORD_TYPE = 'subscriptionAuthorization'
const templateCacheByBaseUrl = new Map()
const prefBaseUrlMap = new WeakMap()

const hasBaseUrlApi = () => Boolean(backend && typeof backend.getBaseUrl === 'function')
function safeGetBaseUrl() {
  if (!hasBaseUrlApi()) return ''
  try {
    const url = backend.getBaseUrl()
    return typeof url === 'string' && url ? url : ''
  } catch (_) { return '' }
}

function tagPreferenceMeta(pref, baseUrl, templateId) {
  if (pref && typeof pref === 'object') {
    prefBaseUrlMap.set(pref, {
      baseUrl: typeof baseUrl === 'string' ? baseUrl : '',
      templateId: typeof templateId === 'string' ? templateId : '',
    })
  }
  return pref
}

function getTemplateEntry(baseUrl) {
  const key = (typeof baseUrl === 'string' ? baseUrl : safeGetBaseUrl()) || 'default'
  let entry = templateCacheByBaseUrl.get(key)
  if (!entry) {
    entry = { templateId: '', state: 'idle', requestId: 0 }
    templateCacheByBaseUrl.set(key, entry)
  }
  return entry
}

const isTemplateReady = (baseUrl) => {
  const s = getTemplateEntry(baseUrl).state
  return s === 'ready' || s === 'legacy'
}
const getExpiryTemplateId = (baseUrl) => getTemplateEntry(baseUrl).templateId || EXPIRY_REMINDER_TEMPLATE_ID

function isPreferenceForCurrentEnv(pref) {
  if (!pref || typeof pref !== 'object') return false
  const hasApi = hasBaseUrlApi()
  const currentBaseUrl = hasApi ? safeGetBaseUrl() : ''
  if (hasApi && !currentBaseUrl) return false
  const meta = prefBaseUrlMap.get(pref)
  if (!meta) return true
  if (meta.baseUrl && meta.baseUrl !== currentBaseUrl) return false
  if (meta.templateId) {
    const currentTpl = getExpiryTemplateId(currentBaseUrl || undefined)
    if (currentTpl && currentTpl !== meta.templateId) return false
  }
  return true
}

const isLegacyReminderConfigError = (error, targetBaseUrl = '') => Boolean(
  error && error.statusCode === 200 && error.responseOk === false &&
  error.requestPath === '/personal' && error.requestAction === 'getReminderConfig' &&
  error.code === 'UNKNOWN_ACTION' && (!targetBaseUrl || !error.baseUrl || error.baseUrl === targetBaseUrl),
)

const createReminder = (data, options) =>
  options?.baseUrl ? backend.personal('createReminder', { data }, { baseUrl: options.baseUrl }) : backend.personal('createReminder', { data })

function getCalendarEvents(items) {
  return items.reduce((events, item) => {
    if (item.expireDate) (events[item.expireDate] = events[item.expireDate] || []).push(item)
    return events
  }, {})
}

function prefetchReminderTemplateId(targetBaseUrl = safeGetBaseUrl()) {
  const entry = getTemplateEntry(targetBaseUrl)
  const snapshot = () => ({
    templateId: entry.templateId || EXPIRY_REMINDER_TEMPLATE_ID,
    ready: entry.state === 'ready' || entry.state === 'legacy',
  })
  if (!backend || typeof backend.personal !== 'function' || (hasBaseUrlApi() && !targetBaseUrl)) {
    entry.state = 'idle'
    return Promise.resolve({ templateId: entry.templateId || EXPIRY_REMINDER_TEMPLATE_ID, ready: false })
  }
  const requestId = (entry.requestId || 0) + 1
  entry.requestId = requestId
  if (entry.state !== 'ready' && entry.state !== 'legacy') entry.state = 'pending'

  let req
  try {
    req = Promise.resolve(targetBaseUrl ? backend.personal('getReminderConfig', undefined, { baseUrl: targetBaseUrl }) : backend.personal('getReminderConfig'))
  } catch (error) { req = Promise.reject(error) }

  return req
    .then((config) => {
      if (entry.requestId !== requestId) return snapshot()
      const templateId = typeof config?.templateId === 'string' ? config.templateId.trim() : ''
      if (templateId) { entry.templateId = templateId; entry.state = 'ready'; return { templateId, ready: true } }
      entry.templateId = ''
      entry.state = 'idle'
      return { templateId: EXPIRY_REMINDER_TEMPLATE_ID, ready: false }
    })
    .catch((error) => {
      if (entry.requestId !== requestId) return snapshot()
      if (isLegacyReminderConfigError(error, targetBaseUrl)) {
        entry.templateId = EXPIRY_REMINDER_TEMPLATE_ID
        entry.state = 'legacy'
        return { templateId: EXPIRY_REMINDER_TEMPLATE_ID, ready: true }
      }
      entry.state = 'idle'
      return { templateId: entry.templateId || EXPIRY_REMINDER_TEMPLATE_ID, ready: false }
    })
}

const getSubscribeDecisionStatus = (result = {}) =>
  result.authorized ? 'accepted' : (!result.supported ? 'unsupported' : (result.setting === 'reject' ? 'rejected' : 'failed'))

function recordSubscribeDecision(result = {}, options = {}) {
  const hasApi = hasBaseUrlApi()
  const hasOpt = Boolean(options && Object.prototype.hasOwnProperty.call(options, 'baseUrl'))
  const hasRes = Boolean(result && Object.prototype.hasOwnProperty.call(result, 'baseUrl'))
  const target = hasOpt ? (typeof options.baseUrl === 'string' ? options.baseUrl : '') : (hasRes && typeof result.baseUrl === 'string' ? result.baseUrl : '')
  if (hasApi && (hasOpt || hasRes) && !target) return Promise.reject(new Error('无法确认当前运行环境，已跳过订阅授权记账'))
  const resolved = target || (hasApi ? safeGetBaseUrl() : '')
  if (hasApi && !resolved) return Promise.reject(new Error('无法确认当前运行环境，已跳过订阅授权记账'))
  return createReminder(
    {
      type: SUBSCRIPTION_AUTH_RECORD_TYPE,
      templateId: result.templateId || getExpiryTemplateId(resolved || undefined),
      status: getSubscribeDecisionStatus(result),
      setting: result.setting || '',
      code: result.code || '',
      detail: result.message || result.errMsg || '',
      subscribeMessageAuthorized: Boolean(result.authorized),
    },
    resolved ? { baseUrl: resolved } : undefined,
  )
}

function readWxSubscriptionSetting() {
  if (typeof wx === 'undefined' || typeof wx.getSetting !== 'function') return Promise.resolve(null)
  return new Promise((resolve) => {
    try {
      wx.getSetting({ withSubscriptions: true, success: (res) => resolve(res?.subscriptionsSetting || null), fail: () => resolve(null) })
    } catch (_) { resolve(null) }
  })
}

function prefetchSubscribePreference() {
  const hasApi = hasBaseUrlApi()
  const targetBaseUrl = safeGetBaseUrl()
  const fallback = { supported: false, mainSwitch: true, itemSetting: '', permanentlyRejected: false }
  if (hasApi && !targetBaseUrl) return Promise.resolve({ ...fallback, templateReady: false })
  return Promise.all([prefetchReminderTemplateId(targetBaseUrl), readWxSubscriptionSetting()]).then(([tplRes, subs]) => {
    if (hasApi && safeGetBaseUrl() !== targetBaseUrl) return { ...fallback, templateReady: false }
    const templateId = tplRes.templateId
    const templateReady = Boolean(tplRes?.ready) && isTemplateReady(targetBaseUrl)
    if (!subs) return tagPreferenceMeta({ ...fallback, templateReady }, targetBaseUrl, templateId)
    const mainSwitch = subs.mainSwitch !== false
    const itemSetting = typeof subs.itemSettings?.[templateId] === 'string' ? subs.itemSettings[templateId] : ''
    return tagPreferenceMeta(
      { supported: true, mainSwitch, itemSetting, permanentlyRejected: !mainSwitch || itemSetting === 'reject', templateReady },
      targetBaseUrl, templateId,
    )
  })
}

function requestSubscribeMessage(options = {}) {
  const targetBaseUrl = typeof options?.baseUrl === 'string' ? options.baseUrl : safeGetBaseUrl()
  const baseUrlField = hasBaseUrlApi() || targetBaseUrl ? { baseUrl: targetBaseUrl } : {}
  if (typeof wx === 'undefined' || !wx.requestSubscribeMessage) {
    return Promise.resolve({ supported: false, authorized: false, code: 'UNSUPPORTED', message: '当前微信版本不支持订阅提醒', ...baseUrlField })
  }
  const templateId = (typeof options?.templateId === 'string' && options.templateId) || getExpiryTemplateId(targetBaseUrl || undefined)
  if (!templateId) {
    return Promise.resolve({ supported: false, authorized: false, code: 'TEMPLATE_NOT_CONFIGURED', message: '临期提醒模板 ID 尚未配置', ...baseUrlField })
  }
  return new Promise((resolve) => {
    wx.requestSubscribeMessage({
      tmplIds: [templateId],
      success(res) {
        const setting = res[templateId]
        resolve({ supported: true, authorized: setting === 'accept', setting, templateId, ...baseUrlField, errMsg: res.errMsg || '' })
      },
      fail(error) {
        const errMsg = error?.errMsg || ''
        resolve({ supported: true, authorized: false, templateId, code: 'REQUEST_FAILED', ...baseUrlField, errMsg, message: errMsg || '订阅提醒请求失败' })
      },
    })
  })
}

function runSubscribe(blockingRecord) {
  const hasApi = hasBaseUrlApi()
  const targetBaseUrl = safeGetBaseUrl()
  const opts = hasApi ? { baseUrl: targetBaseUrl } : undefined
  return requestSubscribeMessage({ baseUrl: targetBaseUrl, templateId: getExpiryTemplateId(targetBaseUrl || undefined) }).then((result) => {
    if (!blockingRecord) {
      if (result?.authorized === true && (!hasApi || targetBaseUrl)) recordSubscribeDecision(result, opts).catch(() => {})
      return result
    }
    if (hasApi && !targetBaseUrl) return { ...result, recorded: false }
    return recordSubscribeDecision(result, opts).then((rec) => ({ ...result, recorded: Boolean(rec) })).catch(() => ({ ...result, recorded: false }))
  })
}

module.exports = {
  createReminder,
  getCalendarEvents,
  getCurrentBaseUrl: safeGetBaseUrl,
  getExpiryTemplateId,
  getSubscribeDecisionStatus,
  isPreferenceForCurrentEnv,
  isTemplateReady,
  prefetchSubscribePreference,
  recordSubscribeDecision,
  requestAndRecordSubscribeMessage: () => runSubscribe(true),
  requestSubscribeMessage,
  requestSubscribeNonBlocking: () => runSubscribe(false),
}
