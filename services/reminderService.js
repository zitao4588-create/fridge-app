const backend = require('./backendService')
const EXPIRY_REMINDER_TEMPLATE_ID = 'rxGJi_mQR7J7n0PiEq0MfZkn0-DEP7O9wXbtCDqzWQ4'
const SUBSCRIPTION_AUTH_RECORD_TYPE = 'subscriptionAuthorization'
const templateCacheByBaseUrl = new Map()
const prefBaseUrlMap = new WeakMap()

function safeGetBaseUrl() {
  if (!backend || typeof backend.getBaseUrl !== 'function') {
    return ''
  }
  try {
    const baseUrl = backend.getBaseUrl()
    return typeof baseUrl === 'string' && baseUrl ? baseUrl : ''
  } catch (_error) {
    return ''
  }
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

function isPreferenceForCurrentEnv(pref) {
  if (!pref || typeof pref !== 'object') {
    return false
  }
  const hasBaseUrlApi = Boolean(backend && typeof backend.getBaseUrl === 'function')
  const currentBaseUrl = hasBaseUrlApi ? safeGetBaseUrl() : ''
  if (hasBaseUrlApi && !currentBaseUrl) {
    return false
  }
  const meta = prefBaseUrlMap.get(pref)
  if (meta) {
    if (meta.baseUrl && meta.baseUrl !== currentBaseUrl) {
      return false
    }
    if (meta.templateId) {
      const currentTemplateId = getExpiryTemplateId(currentBaseUrl || undefined)
      if (currentTemplateId && currentTemplateId !== meta.templateId) {
        return false
      }
    }
  }
  return true
}

function getCacheKey(baseUrl) {
  return baseUrl || 'default'
}

function getTemplateEntry(key = getCacheKey(safeGetBaseUrl())) {
  let entry = templateCacheByBaseUrl.get(key)
  if (!entry) {
    entry = { templateId: '', state: 'idle', requestId: 0 }
    templateCacheByBaseUrl.set(key, entry)
  }
  return entry
}

function isLegacyReminderConfigError(error, targetBaseUrl = '') {
  return Boolean(
    error &&
      error.statusCode === 200 &&
      error.responseOk === false &&
      error.requestPath === '/personal' &&
      error.requestAction === 'getReminderConfig' &&
      error.code === 'UNKNOWN_ACTION' &&
      (!targetBaseUrl || !error.baseUrl || error.baseUrl === targetBaseUrl),
  )
}

function createReminder(data, options) {
  if (options && options.baseUrl) {
    return backend.personal('createReminder', { data }, { baseUrl: options.baseUrl })
  }
  return backend.personal('createReminder', { data })
}

function getCalendarEvents(items) {
  return items.reduce((events, item) => {
    if (!item.expireDate) {
      return events
    }

    if (!events[item.expireDate]) {
      events[item.expireDate] = []
    }

    events[item.expireDate].push(item)
    return events
  }, {})
}

function isTemplateReady(baseUrl) {
  const key = getCacheKey(
    typeof baseUrl === 'string' ? baseUrl : safeGetBaseUrl(),
  )
  const entry = getTemplateEntry(key)
  return entry.state === 'ready' || entry.state === 'legacy'
}

function getExpiryTemplateId(baseUrl) {
  const key = getCacheKey(
    typeof baseUrl === 'string' ? baseUrl : safeGetBaseUrl(),
  )
  const entry = getTemplateEntry(key)
  return entry.templateId || EXPIRY_REMINDER_TEMPLATE_ID
}

function prefetchReminderTemplateId(targetBaseUrl = safeGetBaseUrl()) {
  const hasBaseUrlApi = Boolean(backend && typeof backend.getBaseUrl === 'function')
  const cacheKey = getCacheKey(targetBaseUrl)
  const entry = getTemplateEntry(cacheKey)
  if (!backend || typeof backend.personal !== 'function' || (hasBaseUrlApi && !targetBaseUrl)) {
    entry.state = 'idle'
    return Promise.resolve({
      templateId: entry.templateId || EXPIRY_REMINDER_TEMPLATE_ID,
      ready: false,
    })
  }
  const requestId = (entry.requestId || 0) + 1
  entry.requestId = requestId
  if (entry.state !== 'ready' && entry.state !== 'legacy') {
    entry.state = 'pending'
  }
  let requestPromise
  try {
    requestPromise = Promise.resolve(
      targetBaseUrl
        ? backend.personal('getReminderConfig', undefined, { baseUrl: targetBaseUrl })
        : backend.personal('getReminderConfig'),
    )
  } catch (error) {
    requestPromise = Promise.reject(error)
  }
  return requestPromise
    .then((config) => {
      if (entry.requestId !== requestId) {
        return {
          templateId: entry.templateId || EXPIRY_REMINDER_TEMPLATE_ID,
          ready: entry.state === 'ready' || entry.state === 'legacy',
        }
      }
      const templateId =
        config && typeof config.templateId === 'string'
          ? config.templateId.trim()
          : ''
      if (templateId) {
        entry.templateId = templateId
        entry.state = 'ready'
        return { templateId, ready: true }
      }
      entry.templateId = ''
      entry.state = 'idle'
      return { templateId: EXPIRY_REMINDER_TEMPLATE_ID, ready: false }
    })
    .catch((error) => {
      if (entry.requestId !== requestId) {
        return {
          templateId: entry.templateId || EXPIRY_REMINDER_TEMPLATE_ID,
          ready: entry.state === 'ready' || entry.state === 'legacy',
        }
      }
      if (isLegacyReminderConfigError(error, targetBaseUrl)) {
        entry.templateId = EXPIRY_REMINDER_TEMPLATE_ID
        entry.state = 'legacy'
        return { templateId: EXPIRY_REMINDER_TEMPLATE_ID, ready: true }
      }
      entry.state = 'idle'
      return {
        templateId: entry.templateId || EXPIRY_REMINDER_TEMPLATE_ID,
        ready: false,
      }
    })
}

function getSubscribeDecisionStatus(result = {}) {
  if (result.authorized) return 'accepted'
  if (!result.supported) return 'unsupported'
  if (result.setting === 'reject') return 'rejected'
  return 'failed'
}

function recordSubscribeDecision(result = {}, options = {}) {
  const hasBaseUrlApi = Boolean(backend && typeof backend.getBaseUrl === 'function')
  const hasExplicitBaseUrl = Boolean(
    options && Object.prototype.hasOwnProperty.call(options, 'baseUrl'),
  )
  const hasResultBaseUrl = Boolean(
    result && Object.prototype.hasOwnProperty.call(result, 'baseUrl'),
  )
  const explicitBaseUrl =
    hasExplicitBaseUrl && typeof options.baseUrl === 'string'
      ? options.baseUrl
      : ''
  const resultBaseUrl =
    hasResultBaseUrl && typeof result.baseUrl === 'string' ? result.baseUrl : ''
  const hasPinnedBaseUrl = hasExplicitBaseUrl || hasResultBaseUrl
  const targetBaseUrl = hasExplicitBaseUrl ? explicitBaseUrl : resultBaseUrl
  if (hasBaseUrlApi && hasPinnedBaseUrl && !targetBaseUrl) {
    return Promise.reject(new Error('无法确认当前运行环境，已跳过订阅授权记账'))
  }
  const resolvedBaseUrl = targetBaseUrl || (hasBaseUrlApi ? safeGetBaseUrl() : '')
  if (hasBaseUrlApi && !resolvedBaseUrl) {
    return Promise.reject(new Error('无法确认当前运行环境，已跳过订阅授权记账'))
  }
  return createReminder(
    {
      type: SUBSCRIPTION_AUTH_RECORD_TYPE,
      templateId:
        result.templateId || getExpiryTemplateId(resolvedBaseUrl || undefined),
      status: getSubscribeDecisionStatus(result),
      setting: result.setting || '',
      code: result.code || '',
      detail: result.message || result.errMsg || '',
      subscribeMessageAuthorized: Boolean(result.authorized),
    },
    resolvedBaseUrl ? { baseUrl: resolvedBaseUrl } : undefined,
  )
}

function readWxSubscriptionSetting() {
  if (typeof wx === 'undefined' || typeof wx.getSetting !== 'function') {
    return Promise.resolve(null)
  }
  return new Promise((resolve) => {
    try {
      wx.getSetting({
        withSubscriptions: true,
        success(res) {
          resolve((res && res.subscriptionsSetting) || null)
        },
        fail() {
          resolve(null)
        },
      })
    } catch (_error) {
      resolve(null)
    }
  })
}

function prefetchSubscribePreference() {
  const hasBaseUrlApi = Boolean(backend && typeof backend.getBaseUrl === 'function')
  const targetBaseUrl = safeGetBaseUrl()
  const fallback = {
    supported: false,
    mainSwitch: true,
    itemSetting: '',
    permanentlyRejected: false,
  }
  if (hasBaseUrlApi && !targetBaseUrl) {
    return Promise.resolve({ ...fallback, templateReady: false })
  }
  return Promise.all([
    prefetchReminderTemplateId(targetBaseUrl),
    readWxSubscriptionSetting(),
  ]).then(([templateResult, subs]) => {
    if (hasBaseUrlApi && safeGetBaseUrl() !== targetBaseUrl) {
      return { ...fallback, templateReady: false }
    }
    const templateId = templateResult.templateId
    const templateReady =
      Boolean(templateResult && templateResult.ready) &&
      isTemplateReady(targetBaseUrl)
    if (!subs) {
      return tagPreferenceMeta({ ...fallback, templateReady }, targetBaseUrl, templateId)
    }
    const mainSwitch = subs.mainSwitch !== false
    const itemSettings = subs.itemSettings || {}
    const itemSetting =
      typeof itemSettings[templateId] === 'string'
        ? itemSettings[templateId]
        : ''
    return tagPreferenceMeta(
      {
        supported: true,
        mainSwitch,
        itemSetting,
        permanentlyRejected: !mainSwitch || itemSetting === 'reject',
        templateReady,
      },
      targetBaseUrl,
      templateId,
    )
  })
}

function requestSubscribeMessage(options = {}) {
  const hasBaseUrlApi = Boolean(backend && typeof backend.getBaseUrl === 'function')
  const targetBaseUrl =
    options && typeof options.baseUrl === 'string'
      ? options.baseUrl
      : safeGetBaseUrl()
  const baseUrlField = hasBaseUrlApi || targetBaseUrl ? { baseUrl: targetBaseUrl } : {}

  if (typeof wx === 'undefined' || !wx.requestSubscribeMessage) {
    return Promise.resolve({
      supported: false,
      authorized: false,
      code: 'UNSUPPORTED',
      message: '当前微信版本不支持订阅提醒',
      ...baseUrlField,
    })
  }

  const templateId =
    (options && typeof options.templateId === 'string' && options.templateId) ||
    getExpiryTemplateId(targetBaseUrl || undefined)

  if (!templateId) {
    return Promise.resolve({
      supported: false,
      authorized: false,
      code: 'TEMPLATE_NOT_CONFIGURED',
      message: '临期提醒模板 ID 尚未配置',
      ...baseUrlField,
    })
  }

  return new Promise((resolve) => {
    wx.requestSubscribeMessage({
      tmplIds: [templateId],
      success(res) {
        const setting = res[templateId]

        resolve({
          supported: true,
          authorized: setting === 'accept',
          setting,
          templateId,
          ...baseUrlField,
          errMsg: res.errMsg || '',
        })
      },
      fail(error) {
        resolve({
          supported: true,
          authorized: false,
          templateId,
          code: 'REQUEST_FAILED',
          ...baseUrlField,
          errMsg: error && error.errMsg ? error.errMsg : '',
          message: error && error.errMsg ? error.errMsg : '订阅提醒请求失败',
        })
      },
    })
  })
}

function requestSubscribeNonBlocking() {
  const hasBaseUrlApi = Boolean(backend && typeof backend.getBaseUrl === 'function')
  const targetBaseUrl = safeGetBaseUrl()
  const templateId = getExpiryTemplateId(targetBaseUrl || undefined)
  return requestSubscribeMessage({ baseUrl: targetBaseUrl, templateId }).then((result) => {
    if (result && result.authorized === true) {
      if (hasBaseUrlApi && !targetBaseUrl) {
        return result
      }
      recordSubscribeDecision(
        result,
        hasBaseUrlApi ? { baseUrl: targetBaseUrl } : undefined,
      ).catch(() => {})
    }
    return result
  })
}

function requestAndRecordSubscribeMessage() {
  const hasBaseUrlApi = Boolean(backend && typeof backend.getBaseUrl === 'function')
  const targetBaseUrl = safeGetBaseUrl()
  const templateId = getExpiryTemplateId(targetBaseUrl || undefined)
  return requestSubscribeMessage({ baseUrl: targetBaseUrl, templateId }).then((result) => {
    if (hasBaseUrlApi && !targetBaseUrl) {
      return { ...result, recorded: false }
    }
    return recordSubscribeDecision(
      result,
      hasBaseUrlApi ? { baseUrl: targetBaseUrl } : undefined,
    )
      .then((record) => ({ ...result, recorded: Boolean(record) }))
      .catch(() => ({ ...result, recorded: false }))
  })
}

module.exports = {
  createReminder,
  getCalendarEvents,
  getCurrentBaseUrl: safeGetBaseUrl,
  getExpiryTemplateId,
  isPreferenceForCurrentEnv,
  isTemplateReady,
  prefetchSubscribePreference,
  requestSubscribeMessage,
  requestSubscribeNonBlocking,
  getSubscribeDecisionStatus,
  recordSubscribeDecision,
  requestAndRecordSubscribeMessage,
}
