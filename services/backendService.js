const RELEASE_BASE_URL = 'https://fridge.playgamelab.cn/fridge-api/v2'
const REVIEW_BASE_URL = 'https://fridge.playgamelab.cn/fridge-review/v2'
const sessionTokens = new Map()
const loginPendingByBaseUrl = new Map()

function createUnknownEnvError() {
  const error = new Error('无法确认当前运行环境，已暂停连接以防写错数据')
  error.code = 'UNKNOWN_ENV_VERSION'
  return error
}

function getBaseUrl() {
  if (typeof wx === 'undefined' || typeof wx.getAccountInfoSync !== 'function') {
    throw createUnknownEnvError()
  }
  let account
  try {
    account = wx.getAccountInfoSync()
  } catch (_error) {
    throw createUnknownEnvError()
  }
  const envVersion = account && account.miniProgram && account.miniProgram.envVersion
  if (envVersion === 'release') return RELEASE_BASE_URL
  if (envVersion === 'develop' || envVersion === 'trial') return REVIEW_BASE_URL
  throw createUnknownEnvError()
}

function isReviewEnvironment() {
  try {
    return getBaseUrl() === REVIEW_BASE_URL
  } catch (_error) {
    return false
  }
}

function request(baseUrl, path, data, bearer, timeout = 12_000) {
  const requestAction =
    data && typeof data === 'object' && typeof data.action === 'string'
      ? data.action
      : ''
  return new Promise((resolve, reject) => wx.request({
    url: baseUrl + path,
    method: 'POST',
    timeout,
    data,
    header: {
      'content-type': 'application/json',
      ...(bearer ? { Authorization: 'Bearer ' + bearer } : {}),
    },
    success(response) {
      const body =
        response && response.data && typeof response.data === 'object'
          ? response.data
          : {}
      if (response.statusCode === 200 && body.ok === true) return resolve(body.data)
      const error = new Error(body.message || '服务器暂不可用')
      error.code = body.error || 'BACKEND_ERROR'
      error.statusCode = response.statusCode
      error.baseUrl = baseUrl
      error.requestPath = path
      error.requestAction = requestAction
      if (typeof body.ok === 'boolean') {
        error.responseOk = body.ok
      }
      return reject(error)
    },
    fail() {
      const error = new Error('网络连接失败，请重试')
      error.baseUrl = baseUrl
      error.requestPath = path
      error.requestAction = requestAction
      reject(error)
    },
  }))
}

function acquireSession(baseUrl) {
  const cached = sessionTokens.get(baseUrl)
  if (cached) return Promise.resolve(cached)
  let pending = loginPendingByBaseUrl.get(baseUrl)
  if (!pending) {
    pending = new Promise((resolve, reject) => wx.login({
      success(result) {
        if (result.code) resolve(result.code)
        else reject(new Error('微信登录失败，请重试'))
      },
      fail() { reject(new Error('微信登录失败，请重试')) },
    }))
      .then((code) => request(baseUrl, '/session', { code }))
      .then((result) => {
        sessionTokens.set(baseUrl, result.token)
        return result.token
      })
      .finally(() => {
        if (loginPendingByBaseUrl.get(baseUrl) === pending) {
          loginPendingByBaseUrl.delete(baseUrl)
        }
      })
    loginPendingByBaseUrl.set(baseUrl, pending)
  }
  return pending
}

async function invoke(path, action, args, timeout = 12_000, options = {}) {
  const baseUrl =
    options && typeof options.baseUrl === 'string' && options.baseUrl
      ? options.baseUrl
      : getBaseUrl()
  const entered = await acquireSession(baseUrl)
  try {
    return await request(baseUrl, path, { ...args, action }, entered, timeout)
  } catch (error) {
    if (error.code !== 'INVALID_SESSION') throw error
    if (sessionTokens.get(baseUrl) === entered) sessionTokens.delete(baseUrl)
    return request(baseUrl, path, { ...args, action }, await acquireSession(baseUrl), timeout)
  }
}

module.exports = {
  RELEASE_BASE_URL,
  REVIEW_BASE_URL,
  getBaseUrl,
  isReviewEnvironment,
  personal: (action, args, options) => invoke('/personal', action, args, 12_000, options),
  family: (action, args, options) => invoke('/family', action, args, 12_000, options),
  ocr: (args, options) => invoke('/ocr', 'extractFoodCandidates', args, 15_000, options),
  ocrCapability: (options) => invoke('/ocr', 'getCapability', {}, 8_000, options),
}
