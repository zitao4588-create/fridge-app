const backendService = require('./backendService')

const MAX_RAW_IMAGE_BYTES = 380 * 1024
const COMPRESS_LADDER = [
  { compressedWidth: 1280, quality: 72 },
  { compressedWidth: 960, quality: 50 },
  { compressedWidth: 800, quality: 38 },
]
const LEGACY_CAPABILITY = Object.freeze({
  enabled: true, configured: true, monthlyExhausted: false, dailyExhausted: false, dailyRemaining: null, legacyServer: true,
})
const UNAVAILABLE_CAPABILITY = Object.freeze({
  enabled: false, configured: false, monthlyExhausted: false, dailyExhausted: false, dailyRemaining: null, unavailable: true,
})
const FALLBACK_REVIEW_BASE_URL = 'https://fridge.playgamelab.cn/fridge-review/v2'
const capabilityBaseUrlMap = new WeakMap()

const makeErr = (code, message) => Object.assign(new Error(message), { code })

function compressForOcr(filePath, wxApi, profile = COMPRESS_LADDER[0]) {
  if (typeof wxApi?.compressImage !== 'function') return Promise.resolve(filePath)
  return new Promise((resolve) => {
    wxApi.compressImage({
      src: filePath, quality: profile.quality, compressedWidth: profile.compressedWidth,
      success: (res) => resolve(res?.tempFilePath || filePath),
      fail: () => resolve(filePath),
    })
  })
}

function readImageAsBase64(filePath, wxApi) {
  return new Promise((resolve, reject) => {
    const fsManager = typeof wxApi?.getFileSystemManager === 'function' ? wxApi.getFileSystemManager() : null
    if (typeof fsManager?.readFile !== 'function') return reject(makeErr('FS_UNAVAILABLE', '当前环境无法读取所选图片，请手动填写'))
    fsManager.readFile({
      filePath, encoding: 'base64',
      success(res) {
        const base64 = String(res?.data || '').trim()
        if (!base64) return reject(makeErr('INVALID_IMAGE', '图片内容为空，请重拍或手动填写'))
        if (Math.floor((base64.length * 3) / 4) > MAX_RAW_IMAGE_BYTES) {
          return reject(makeErr('IMAGE_TOO_LARGE', '图片体积过大，请靠近包装局部重拍或手动填写'))
        }
        resolve(base64)
      },
      fail: () => reject(makeErr('READ_FAILED', '无法读取所选图片，请重拍或手动填写')),
    })
  })
}

function isValidModernCapability(cap) {
  if (!cap || typeof cap !== 'object' || Array.isArray(cap)) return false
  if (typeof cap.enabled !== 'boolean' || typeof cap.configured !== 'boolean' ||
      typeof cap.monthlyExhausted !== 'boolean' || typeof cap.dailyExhausted !== 'boolean') return false
  return cap.dailyRemaining === undefined || cap.dailyRemaining === null ||
    (typeof cap.dailyRemaining === 'number' && Number.isFinite(cap.dailyRemaining))
}

function safeGetBaseUrl() {
  if (typeof backendService.getBaseUrl !== 'function') return ''
  try {
    const url = backendService.getBaseUrl()
    return typeof url === 'string' && url ? url : ''
  } catch (_) { return '' }
}

function tagCapabilityBaseUrl(capability, baseUrl) {
  if (capability && typeof capability === 'object' && baseUrl) capabilityBaseUrlMap.set(capability, baseUrl)
  return capability
}

function isCapabilityForCurrentEnv(capability) {
  if (!capability || typeof capability !== 'object') return false
  if (typeof backendService.getBaseUrl !== 'function') return true
  const currentBaseUrl = safeGetBaseUrl()
  if (!currentBaseUrl) return false
  const tagged = capabilityBaseUrlMap.get(capability) || (typeof capability.baseUrl === 'string' ? capability.baseUrl : '')
  if (tagged) return tagged === currentBaseUrl
  if (capability.legacyServer) return currentBaseUrl === (backendService.REVIEW_BASE_URL || FALLBACK_REVIEW_BASE_URL)
  return true
}

function getOcrCapability() {
  if (typeof backendService.ocrCapability !== 'function') return Promise.resolve({ ...UNAVAILABLE_CAPABILITY })
  const reviewBaseUrl = backendService.REVIEW_BASE_URL || FALLBACK_REVIEW_BASE_URL
  const requestedBaseUrl = safeGetBaseUrl()
  if (typeof backendService.getBaseUrl === 'function' && !requestedBaseUrl) return Promise.resolve({ ...UNAVAILABLE_CAPABILITY })
  return backendService.ocrCapability(requestedBaseUrl ? { baseUrl: requestedBaseUrl } : undefined)
    .then((cap) => {
      if ((requestedBaseUrl && safeGetBaseUrl() !== requestedBaseUrl) || !isValidModernCapability(cap)) {
        return { ...UNAVAILABLE_CAPABILITY }
      }
      return tagCapabilityBaseUrl({
        enabled: cap.enabled, configured: cap.configured, monthlyExhausted: cap.monthlyExhausted,
        dailyExhausted: cap.dailyExhausted, dailyRemaining: typeof cap.dailyRemaining === 'number' ? cap.dailyRemaining : null,
      }, requestedBaseUrl)
    })
    .catch((error) => {
      if (requestedBaseUrl && safeGetBaseUrl() !== requestedBaseUrl) return { ...UNAVAILABLE_CAPABILITY }
      if (
        error && (!requestedBaseUrl || requestedBaseUrl === reviewBaseUrl) &&
        error.baseUrl === reviewBaseUrl && error.requestPath === '/ocr' && error.requestAction === 'getCapability' &&
        error.statusCode === 200 && error.responseOk === false && error.code === 'INVALID_ACTION'
      ) {
        return tagCapabilityBaseUrl({ ...LEGACY_CAPABILITY }, reviewBaseUrl)
      }
      return { ...UNAVAILABLE_CAPABILITY }
    })
}

async function recognizePackageImage(tempFilePath, options = {}) {
  const wxApi = options.wxApi || (typeof wx !== 'undefined' ? wx : null)
  const attempts = typeof wxApi?.compressImage === 'function' ? COMPRESS_LADDER : [COMPRESS_LADDER[0]]
  let imageBase64 = ''
  let lastError = null
  for (let i = 0; i < attempts.length; i += 1) {
    try {
      imageBase64 = await readImageAsBase64(await compressForOcr(tempFilePath, wxApi, attempts[i]), wxApi)
      lastError = null
      break
    } catch (error) {
      lastError = error
      if (error?.code !== 'IMAGE_TOO_LARGE' || i === attempts.length - 1) throw error
    }
  }
  if (lastError) throw lastError
  return backendService.ocr({ imageBase64 })
}

module.exports = {
  COMPRESS_LADDER,
  MAX_RAW_IMAGE_BYTES,
  getCurrentBaseUrl: safeGetBaseUrl,
  getOcrCapability,
  isCapabilityForCurrentEnv,
  recognizePackageImage,
}
