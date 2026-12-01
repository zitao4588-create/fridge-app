const { createHash, createHmac } = require('node:crypto')

const PROVIDER_NAME = 'tencent-general-basic'
const DEFAULT_HOST = 'ocr.tencentcloudapi.com'
const DEFAULT_SERVICE = 'ocr'
const DEFAULT_VERSION = '2018-11-19'
const DEFAULT_ACTION = 'GeneralBasicOCR'
const DEFAULT_REGION = 'ap-guangzhou'
const MAX_BASE64_LENGTH = 560 * 1024

const sha256Hex = (msg) => createHash('sha256').update(msg, 'utf8').digest('hex')
const hmacSha256 = (key, msg, enc) => {
  const mac = createHmac('sha256', key).update(msg, 'utf8')
  return enc ? mac.digest(enc) : mac.digest()
}

// 零第三方依赖生成腾讯云 API 3.0 TC3-HMAC-SHA256 签名请求头
function buildTc3Headers({
  secretId, secretKey, payloadString,
  timestampSeconds = Math.floor(Date.now() / 1000),
  host = DEFAULT_HOST, service = DEFAULT_SERVICE, action = DEFAULT_ACTION,
  version = DEFAULT_VERSION, region = DEFAULT_REGION,
}) {
  const date = new Date(timestampSeconds * 1000).toISOString().slice(0, 10)
  const contentType = 'application/json; charset=utf-8'
  const signedHeaders = 'content-type;host;x-tc-action'
  const canonical = ['POST', '/', '', `content-type:${contentType}`, `host:${host}`,
    `x-tc-action:${action.toLowerCase()}`, '', signedHeaders, sha256Hex(payloadString)].join('\n')
  const scope = `${date}/${service}/tc3_request`
  const stringToSign = ['TC3-HMAC-SHA256', String(timestampSeconds), scope, sha256Hex(canonical)].join('\n')
  const signingKey = hmacSha256(hmacSha256(hmacSha256(`TC3${secretKey}`, date), service), 'tc3_request')
  const signature = hmacSha256(signingKey, stringToSign, 'hex')
  return {
    Authorization: `TC3-HMAC-SHA256 Credential=${secretId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    'Content-Type': contentType, Host: host, 'X-TC-Action': action,
    'X-TC-Version': version, 'X-TC-Timestamp': String(timestampSeconds), 'X-TC-Region': region,
  }
}

function createProviderError(code, retryable = false, providerCode = '') {
  return Object.assign(new Error(code), {
    code, retryable,
    providerCode: /^[A-Za-z0-9_.-]{1,120}$/.test(providerCode) ? providerCode : '',
  })
}

function normalizeDetection(item = {}) {
  let text = String(item.DetectedText || '')
  try { text = text.normalize('NFKC') } catch (_) {}
  const num = Number(item.Confidence)
  return {
    text: text.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160),
    confidence: Number.isFinite(num) ? Math.max(0, Math.min(1, num / 100)) : null,
  }
}

const PROVIDER_ERROR_RULES = [
  [['inarrears', 'arrearserror', 'resourceinsufficient', 'resourceunavailable'], 'PROVIDER_QUOTA_EXHAUSTED', false],
  [['authfailure'], 'PROVIDER_AUTH_FAILED', false],
  [['requestlimit', 'limitexceeded'], 'PROVIDER_RATE_LIMITED', true],
  [['timeout', 'abort', 'etimedout', 'econnreset'], 'PROVIDER_TIMEOUT', true],
  [['invalidparam', 'invalidimage', 'failedoperation.image', 'emptyimage'], 'PROVIDER_INVALID_IMAGE', false],
]

function normalizeProviderError(error) {
  if (error?.code && error.providerCode !== undefined) return error
  const providerCode = String(error?.code || error?.name || error?.message || '')
  const lower = providerCode.toLowerCase()
  const hit = PROVIDER_ERROR_RULES.find(([keys]) => keys.some((k) => lower.includes(k)))
  return hit
    ? createProviderError(hit[1], hit[2], providerCode)
    : createProviderError('PROVIDER_REQUEST_FAILED', true, providerCode)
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
      if (!secretId || !secretKey) throw createProviderError('PROVIDER_NOT_CONFIGURED', false)
      const imageBase64 = String(input.imageBase64 || '').trim()
      if (!imageBase64) throw createProviderError('INVALID_IMAGE', false)
      if (imageBase64.length > MAX_BASE64_LENGTH) throw createProviderError('IMAGE_TOO_LARGE', false)

      const payloadString = JSON.stringify({ ImageBase64: imageBase64 })
      const headers = buildTc3Headers({ secretId, secretKey, payloadString, host, action, region })
      const startedAt = Date.now()
      try {
        const httpRes = await fetchImpl(`https://${host}/`, {
          method: 'POST', headers, body: payloadString, redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
        })
        const body = await httpRes.json()
        const response = body?.Response
        if (response?.Error) {
          throw Object.assign(new Error(response.Error.Code || 'PROVIDER_REQUEST_FAILED'), { code: response.Error.Code })
        }
        if (httpRes?.ok === false || (typeof httpRes?.status === 'number' && (httpRes.status < 200 || httpRes.status >= 300)) || !response || typeof response !== 'object') {
          throw createProviderError('PROVIDER_REQUEST_FAILED', true)
        }
        const detections = Array.isArray(response.TextDetections)
          ? response.TextDetections.map(normalizeDetection).filter((item) => item.text)
          : []
        return { provider: PROVIDER_NAME, detections, lineCount: detections.length, latencyMs: Date.now() - startedAt }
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
