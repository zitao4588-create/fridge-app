const { createHash, createHmac } = require('node:crypto')

const PROVIDER_NAME = 'tencent-general-basic'
const DEFAULT_HOST = 'ocr.tencentcloudapi.com'
const DEFAULT_SERVICE = 'ocr'
const DEFAULT_VERSION = '2018-11-19'
const DEFAULT_ACTION = 'GeneralBasicOCR'
const DEFAULT_REGION = 'ap-guangzhou'
const MAX_BASE64_LENGTH = 560 * 1024

function sha256Hex(message) {
  return createHash('sha256').update(message, 'utf8').digest('hex')
}

function hmacSha256(key, message, encoding) {
  const mac = createHmac('sha256', key)
  mac.update(message, 'utf8')
  return encoding ? mac.digest(encoding) : mac.digest()
}

// 零第三方依赖生成腾讯云 API 3.0 TC3-HMAC-SHA256 签名请求头
function buildTc3Headers({
  secretId,
  secretKey,
  payloadString,
  timestampSeconds = Math.floor(Date.now() / 1000),
  host = DEFAULT_HOST,
  service = DEFAULT_SERVICE,
  action = DEFAULT_ACTION,
  version = DEFAULT_VERSION,
  region = DEFAULT_REGION,
}) {
  const date = new Date(timestampSeconds * 1000).toISOString().slice(0, 10)
  const contentType = 'application/json; charset=utf-8'
  const signedHeaders = 'content-type;host;x-tc-action'
  const canonicalRequest = [
    'POST',
    '/',
    '',
    `content-type:${contentType}`,
    `host:${host}`,
    `x-tc-action:${action.toLowerCase()}`,
    '',
    signedHeaders,
    sha256Hex(payloadString),
  ].join('\n')

  const credentialScope = `${date}/${service}/tc3_request`
  const stringToSign = [
    'TC3-HMAC-SHA256',
    String(timestampSeconds),
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n')

  const secretDate = hmacSha256(`TC3${secretKey}`, date)
  const secretService = hmacSha256(secretDate, service)
  const secretSigning = hmacSha256(secretService, 'tc3_request')
  const signature = hmacSha256(secretSigning, stringToSign, 'hex')

  return {
    Authorization:
      `TC3-HMAC-SHA256 Credential=${secretId}/${credentialScope}, ` +
      `SignedHeaders=${signedHeaders}, Signature=${signature}`,
    'Content-Type': contentType,
    Host: host,
    'X-TC-Action': action,
    'X-TC-Version': version,
    'X-TC-Timestamp': String(timestampSeconds),
    'X-TC-Region': region,
  }
}

function createProviderError(code, retryable = false, providerCode = '') {
  const error = new Error(code)
  error.code = code
  error.retryable = retryable
  error.providerCode = /^[A-Za-z0-9_.-]{1,120}$/.test(providerCode) ? providerCode : ''
  return error
}

function normalizeConfidence(value) {
  const confidence = Number(value)
  if (!Number.isFinite(confidence)) return null
  return Math.max(0, Math.min(1, confidence / 100))
}

function normalizeDetection(item = {}) {
  let text = String(item.DetectedText || '')
  try {
    text = text.normalize('NFKC')
  } catch (error) {
    // 忽略旧环境异常
  }

  return {
    text: text
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 160),
    confidence: normalizeConfidence(item.Confidence),
  }
}

function normalizeProviderError(error) {
  if (error && error.code && error.providerCode !== undefined) return error
  const providerCode = String((error && (error.code || error.name || error.message)) || '')
  const sourceCode = providerCode.toLowerCase()

  if (
    sourceCode.includes('inarrears') ||
    sourceCode.includes('arrearserror') ||
    sourceCode.includes('resourceinsufficient') ||
    sourceCode.includes('resourceunavailable')
  ) {
    return createProviderError('PROVIDER_QUOTA_EXHAUSTED', false, providerCode)
  }
  if (sourceCode.includes('authfailure')) {
    return createProviderError('PROVIDER_AUTH_FAILED', false, providerCode)
  }
  if (sourceCode.includes('requestlimit') || sourceCode.includes('limitexceeded')) {
    return createProviderError('PROVIDER_RATE_LIMITED', true, providerCode)
  }
  if (
    sourceCode.includes('timeout') ||
    sourceCode.includes('abort') ||
    sourceCode.includes('etimedout') ||
    sourceCode.includes('econnreset')
  ) {
    return createProviderError('PROVIDER_TIMEOUT', true, providerCode)
  }
  if (
    sourceCode.includes('invalidparam') ||
    sourceCode.includes('invalidimage') ||
    sourceCode.includes('failedoperation.image') ||
    sourceCode.includes('emptyimage')
  ) {
    return createProviderError('PROVIDER_INVALID_IMAGE', false, providerCode)
  }

  return createProviderError('PROVIDER_REQUEST_FAILED', true, providerCode)
}

function createTencentOcrProvider(options = {}) {
  const secretId = String(options.secretId || '').trim()
  const secretKey = String(options.secretKey || '').trim()
  const region = String(options.region || DEFAULT_REGION).trim()
  const action = String(options.action || DEFAULT_ACTION).trim()
  const host = String(options.host || DEFAULT_HOST).trim()
  const timeoutMs = Number(options.timeoutMs) || 8_000
  const fetchImpl = options.fetchImpl || fetch

  return {
    name: PROVIDER_NAME,
    isConfigured: Boolean(secretId && secretKey),

    async recognize(input = {}) {
      if (!secretId || !secretKey) {
        throw createProviderError('PROVIDER_NOT_CONFIGURED', false)
      }

      const imageBase64 = String(input.imageBase64 || '').trim()
      if (!imageBase64) {
        throw createProviderError('INVALID_IMAGE', false)
      }
      if (imageBase64.length > MAX_BASE64_LENGTH) {
        throw createProviderError('IMAGE_TOO_LARGE', false)
      }

      const payloadString = JSON.stringify({ ImageBase64: imageBase64 })
      const headers = buildTc3Headers({
        secretId,
        secretKey,
        payloadString,
        host,
        action,
        region,
      })
      const startedAt = Date.now()

      try {
        const httpRes = await fetchImpl(`https://${host}/`, {
          method: 'POST',
          headers,
          body: payloadString,
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
        })
        const body = await httpRes.json()
        const response = body && body.Response ? body.Response : {}

        if (response.Error) {
          const upstreamErr = new Error(response.Error.Code || 'PROVIDER_REQUEST_FAILED')
          upstreamErr.code = response.Error.Code
          throw upstreamErr
        }

        const detections = Array.isArray(response.TextDetections)
          ? response.TextDetections.map(normalizeDetection).filter((item) => item.text)
          : []

        return {
          provider: PROVIDER_NAME,
          detections,
          lineCount: detections.length,
          latencyMs: Date.now() - startedAt,
        }
      } catch (error) {
        throw normalizeProviderError(error)
      }
    },
  }
}

module.exports = {
  buildTc3Headers,
  createTencentOcrProvider,
  MAX_BASE64_LENGTH,
  normalizeDetection,
  normalizeProviderError,
  PROVIDER_NAME,
}
