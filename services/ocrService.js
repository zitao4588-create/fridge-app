const backendService = require('./backendService')

const MAX_RAW_IMAGE_BYTES = 380 * 1024
const COMPRESS_LADDER = [
  { compressedWidth: 1280, quality: 72 },
  { compressedWidth: 960, quality: 50 },
  { compressedWidth: 800, quality: 38 },
]
const LEGACY_CAPABILITY = Object.freeze({
  enabled: true,
  configured: true,
  monthlyExhausted: false,
  dailyExhausted: false,
  dailyRemaining: null,
  legacyServer: true,
})
const UNAVAILABLE_CAPABILITY = Object.freeze({
  enabled: false,
  configured: false,
  monthlyExhausted: false,
  dailyExhausted: false,
  dailyRemaining: null,
  unavailable: true,
})

function compressForOcr(filePath, wxApi, profile = COMPRESS_LADDER[0]) {
  if (!wxApi || typeof wxApi.compressImage !== 'function') {
    return Promise.resolve(filePath)
  }

  return new Promise((resolve) => {
    wxApi.compressImage({
      src: filePath,
      quality: profile.quality,
      compressedWidth: profile.compressedWidth,
      success(res) {
        resolve((res && res.tempFilePath) || filePath)
      },
      fail() {
        resolve(filePath)
      },
    })
  })
}

function readImageAsBase64(filePath, wxApi) {
  return new Promise((resolve, reject) => {
    const fsManager =
      wxApi && typeof wxApi.getFileSystemManager === 'function'
        ? wxApi.getFileSystemManager()
        : null

    if (!fsManager || typeof fsManager.readFile !== 'function') {
      const error = new Error('当前环境无法读取所选图片，请手动填写')
      error.code = 'FS_UNAVAILABLE'
      reject(error)
      return
    }

    fsManager.readFile({
      filePath,
      encoding: 'base64',
      success(res) {
        const base64 = String((res && res.data) || '').trim()
        if (!base64) {
          const error = new Error('图片内容为空，请重拍或手动填写')
          error.code = 'INVALID_IMAGE'
          reject(error)
          return
        }
        const approxBytes = Math.floor((base64.length * 3) / 4)
        if (approxBytes > MAX_RAW_IMAGE_BYTES) {
          const error = new Error('图片体积过大，请靠近包装局部重拍或手动填写')
          error.code = 'IMAGE_TOO_LARGE'
          reject(error)
          return
        }
        resolve(base64)
      },
      fail() {
        const error = new Error('无法读取所选图片，请重拍或手动填写')
        error.code = 'READ_FAILED'
        reject(error)
      },
    })
  })
}

function isValidModernCapability(capability) {
  if (!capability || typeof capability !== 'object' || Array.isArray(capability)) {
    return false
  }
  if (
    typeof capability.enabled !== 'boolean' ||
    typeof capability.configured !== 'boolean' ||
    typeof capability.monthlyExhausted !== 'boolean' ||
    typeof capability.dailyExhausted !== 'boolean'
  ) {
    return false
  }
  if (
    capability.dailyRemaining !== undefined &&
    capability.dailyRemaining !== null &&
    (typeof capability.dailyRemaining !== 'number' || !Number.isFinite(capability.dailyRemaining))
  ) {
    return false
  }
  return true
}

const FALLBACK_REVIEW_BASE_URL = 'https://fridge.playgamelab.cn/fridge-review/v2'
const capabilityBaseUrlMap = new WeakMap()

function safeGetBaseUrl() {
  if (typeof backendService.getBaseUrl !== 'function') {
    return ''
  }
  try {
    const baseUrl = backendService.getBaseUrl()
    return typeof baseUrl === 'string' && baseUrl ? baseUrl : ''
  } catch (_error) {
    return ''
  }
}

function tagCapabilityBaseUrl(capability, baseUrl) {
  if (capability && typeof capability === 'object' && baseUrl) {
    capabilityBaseUrlMap.set(capability, baseUrl)
  }
  return capability
}

function isCapabilityForCurrentEnv(capability) {
  if (!capability || typeof capability !== 'object') {
    return false
  }
  const hasBaseUrlApi = typeof backendService.getBaseUrl === 'function'
  if (!hasBaseUrlApi) {
    return true
  }
  const currentBaseUrl = safeGetBaseUrl()
  if (!currentBaseUrl) {
    return false
  }
  const taggedBaseUrl =
    capabilityBaseUrlMap.get(capability) ||
    (typeof capability.baseUrl === 'string' ? capability.baseUrl : '')
  if (taggedBaseUrl) {
    return taggedBaseUrl === currentBaseUrl
  }
  if (capability.legacyServer) {
    const reviewBaseUrl = backendService.REVIEW_BASE_URL || FALLBACK_REVIEW_BASE_URL
    return currentBaseUrl === reviewBaseUrl
  }
  return true
}

function getOcrCapability() {
  if (typeof backendService.ocrCapability !== 'function') {
    return Promise.resolve({ ...UNAVAILABLE_CAPABILITY })
  }
  const reviewBaseUrl = backendService.REVIEW_BASE_URL || FALLBACK_REVIEW_BASE_URL
  const hasBaseUrlApi = typeof backendService.getBaseUrl === 'function'
  const requestedBaseUrl = safeGetBaseUrl()
  if (hasBaseUrlApi && !requestedBaseUrl) {
    return Promise.resolve({ ...UNAVAILABLE_CAPABILITY })
  }
  return backendService
    .ocrCapability(requestedBaseUrl ? { baseUrl: requestedBaseUrl } : undefined)
    .then((capability) => {
      if (requestedBaseUrl && safeGetBaseUrl() !== requestedBaseUrl) {
        return { ...UNAVAILABLE_CAPABILITY }
      }
      if (!isValidModernCapability(capability)) {
        return { ...UNAVAILABLE_CAPABILITY }
      }
      return tagCapabilityBaseUrl(
        {
          enabled: capability.enabled,
          configured: capability.configured,
          monthlyExhausted: capability.monthlyExhausted,
          dailyExhausted: capability.dailyExhausted,
          dailyRemaining:
            typeof capability.dailyRemaining === 'number'
              ? capability.dailyRemaining
              : null,
        },
        requestedBaseUrl,
      )
    })
    .catch((error) => {
      if (requestedBaseUrl && safeGetBaseUrl() !== requestedBaseUrl) {
        return { ...UNAVAILABLE_CAPABILITY }
      }
      if (
        error &&
        (!requestedBaseUrl || requestedBaseUrl === reviewBaseUrl) &&
        error.baseUrl === reviewBaseUrl &&
        error.requestPath === '/ocr' &&
        error.requestAction === 'getCapability' &&
        error.statusCode === 200 &&
        error.responseOk === false &&
        error.code === 'INVALID_ACTION'
      ) {
        return tagCapabilityBaseUrl({ ...LEGACY_CAPABILITY }, reviewBaseUrl)
      }
      return { ...UNAVAILABLE_CAPABILITY }
    })
}

async function recognizePackageImage(tempFilePath, options = {}) {
  const wxApi = options.wxApi || (typeof wx !== 'undefined' ? wx : null)
  const canCompress = Boolean(wxApi && typeof wxApi.compressImage === 'function')
  const attempts = canCompress ? COMPRESS_LADDER : [COMPRESS_LADDER[0]]
  let imageBase64 = ''
  let lastError = null

  for (let i = 0; i < attempts.length; i += 1) {
    const compressedPath = await compressForOcr(tempFilePath, wxApi, attempts[i])
    try {
      imageBase64 = await readImageAsBase64(compressedPath, wxApi)
      lastError = null
      break
    } catch (error) {
      lastError = error
      if (!error || error.code !== 'IMAGE_TOO_LARGE' || i === attempts.length - 1) {
        throw error
      }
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
