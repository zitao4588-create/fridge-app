const RELEASE_BASE_URL = 'https://fridge.playgamelab.cn/fridge-api/v2'
const REVIEW_BASE_URL = 'https://fridge.playgamelab.cn/fridge-review/v2'
const sessionTokens = new Map()
const loginPendingByBaseUrl = new Map()

const unknownEnvError = () => Object.assign(new Error('无法确认当前运行环境，已暂停连接以防写错数据'), { code: 'UNKNOWN_ENV_VERSION' })

function getBaseUrl() {
  if (typeof wx === 'undefined' || typeof wx.getAccountInfoSync !== 'function') throw unknownEnvError()
  let account
  try { account = wx.getAccountInfoSync() } catch (_) { throw unknownEnvError() }
  const envVersion = account?.miniProgram?.envVersion
  if (envVersion === 'release') return RELEASE_BASE_URL
  if (envVersion === 'develop' || envVersion === 'trial') return REVIEW_BASE_URL
  throw unknownEnvError()
}

function isReviewEnvironment() {
  try { return getBaseUrl() === REVIEW_BASE_URL } catch (_) { return false }
}

function request(baseUrl, path, data, bearer, timeout = 12_000) {
  const requestAction = typeof data?.action === 'string' ? data.action : ''
  return new Promise((resolve, reject) => wx.request({
    url: baseUrl + path,
    method: 'POST',
    timeout,
    data,
    header: { 'content-type': 'application/json', ...(bearer ? { Authorization: 'Bearer ' + bearer } : {}) },
    success(response) {
      const body = response?.data && typeof response.data === 'object' ? response.data : {}
      if (response.statusCode === 200 && body.ok === true) return resolve(body.data)
      const error = Object.assign(new Error(body.message || '服务器暂不可用'), {
        code: body.error || 'BACKEND_ERROR', statusCode: response.statusCode,
        baseUrl, requestPath: path, requestAction,
        ...(typeof body.ok === 'boolean' ? { responseOk: body.ok } : {}),
      })
      return reject(error)
    },
    fail() {
      reject(Object.assign(new Error('网络连接失败，请重试'), { baseUrl, requestPath: path, requestAction }))
    },
  }))
}

function acquireSession(baseUrl) {
  const cached = sessionTokens.get(baseUrl)
  if (cached) return Promise.resolve(cached)
  let pending = loginPendingByBaseUrl.get(baseUrl)
  if (!pending) {
    pending = new Promise((resolve, reject) => wx.login({
      success: (res) => (res.code ? resolve(res.code) : reject(new Error('微信登录失败，请重试'))),
      fail: () => reject(new Error('微信登录失败，请重试')),
    }))
      .then((code) => request(baseUrl, '/session', { code }))
      .then((result) => { sessionTokens.set(baseUrl, result.token); return result.token })
      .finally(() => { if (loginPendingByBaseUrl.get(baseUrl) === pending) loginPendingByBaseUrl.delete(baseUrl) })
    loginPendingByBaseUrl.set(baseUrl, pending)
  }
  return pending
}

async function invoke(path, action, args, timeout = 12_000, options = {}) {
  const baseUrl = typeof options?.baseUrl === 'string' && options.baseUrl ? options.baseUrl : getBaseUrl()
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
