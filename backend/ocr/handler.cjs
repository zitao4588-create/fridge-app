const { createHash } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { createTencentOcrProvider, MAX_BASE64_LENGTH } = require('./tencent-tc3.cjs')
const UTILS_BASE = fs.existsSync(path.join(__dirname, '../utils/ocrExtractor.js'))
  ? '../utils'
  : '../../utils'
const { extractCandidatePayload } = require(`${UTILS_BASE}/ocrExtractor`)
const { sanitizeRecognitionCandidate } = require(`${UTILS_BASE}/recognitionCandidate`)

const QUOTA_COLLECTION = 'ocrQuota'
const MAX_MONTHLY_LIMIT = 850 // 预留 150 次安全余量，严防触碰腾讯云 1000 次/月免费包上限
const DEFAULT_MONTHLY_LIMIT = MAX_MONTHLY_LIMIT
const DEFAULT_DAILY_USER_LIMIT = 15
const MAX_IMAGE_BYTES = 400 * 1024

function parsePositiveInteger(value, fallback, label) {
  if (value === undefined || value === null || value === '') return fallback
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new RangeError(`${label} must be a positive integer`)
  }
  return parsed
}

function resolveMonthlyLimit(value) {
  return Math.min(
    MAX_MONTHLY_LIMIT,
    parsePositiveInteger(value, DEFAULT_MONTHLY_LIMIT, 'OCR monthlyLimit'),
  )
}

function resolveDailyUserLimit(value) {
  return parsePositiveInteger(value, DEFAULT_DAILY_USER_LIMIT, 'OCR dailyUserLimit')
}

function shanghaiDateParts(now = new Date()) {
  const shanghaiMs = now.getTime() + 8 * 60 * 60 * 1000
  const iso = new Date(shanghaiMs).toISOString()
  return {
    today: iso.slice(0, 10),
    month: iso.slice(0, 7),
  }
}

function hashOpenId(openid) {
  return createHash('sha256').update(String(openid || ''), 'utf8').digest('hex').slice(0, 24)
}

function stripDataUrlPrefix(raw) {
  return String(raw || '').trim().replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, '')
}

function isSupportedImageBuffer(buf) {
  if (!buf || buf.length < 16) return false
  // JPEG (FF D8 FF), PNG (89 50 4E 47), WebP (RIFF....WEBP)
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true
  if (
    buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
    buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
  ) {
    return true
  }
  return false
}

function failure(code, message) {
  return { ok: false, error: code, message }
}

function createOcrHandler(store, options = {}) {
  const quotaStore = options.quotaStore || store
  const enabled = options.enabled === true
  const monthlyLimit = resolveMonthlyLimit(options.monthlyLimit)
  const dailyUserLimit = resolveDailyUserLimit(options.dailyUserLimit)
  const nowFn = options.now || (() => new Date())
  const provider = options.provider || createTencentOcrProvider(options)

  return async function handleOcr(openid, event = {}) {
    if (event.action === 'getCapability') {
      const configured = Boolean(provider && provider.isConfigured !== false)
      const { today, month } = shanghaiDateParts(nowFn())
      const monthId = `monthly:${month}`
      const userDayId = `daily:${today}:${hashOpenId(openid)}`

      return quotaStore.runRequest(() => {
        const col = quotaStore.collection(QUOTA_COLLECTION)
        const monthDoc = col.doc(monthId).get().data || { used: 0, exhausted: false }
        const dayDoc = col.doc(userDayId).get().data || { used: 0 }
        const monthUsed = Number(monthDoc.used) || 0
        const dayUsed = Number(dayDoc.used) || 0
        const monthlyExhausted = monthDoc.exhausted === true || monthUsed >= monthlyLimit
        const dailyRemaining = Math.max(0, dailyUserLimit - dayUsed)
        const dailyExhausted = dailyRemaining <= 0
        return {
          ok: true,
          data: {
            enabled,
            configured,
            monthlyExhausted,
            dailyExhausted,
            dailyRemaining,
          },
        }
      })
    }
    if (event.action !== 'extractFoodCandidates') {
      return failure('INVALID_ACTION', '操作无效')
    }
    if (!enabled) {
      return failure('RECOGNITION_DISABLED', '包装识别暂未开启，请继续手动填写')
    }
    if (!provider || (provider.isConfigured === false)) {
      return failure('PROVIDER_NOT_CONFIGURED', '包装识别服务尚未配置，请继续手动填写')
    }

    const cleanBase64 = stripDataUrlPrefix(event.imageBase64)
    if (!cleanBase64 || cleanBase64.length > MAX_BASE64_LENGTH || !/^[A-Za-z0-9+/=\r\n]+$/.test(cleanBase64)) {
      return failure(
        cleanBase64.length > MAX_BASE64_LENGTH ? 'IMAGE_TOO_LARGE' : 'INVALID_IMAGE',
        cleanBase64.length > MAX_BASE64_LENGTH
          ? '图片体积过大，请换一张清晰近景或手动填写'
          : '没有收到有效图片，请重试或手动填写',
      )
    }

    const decoded = Buffer.from(cleanBase64, 'base64')
    if (decoded.length > MAX_IMAGE_BYTES || !isSupportedImageBuffer(decoded)) {
      return failure(
        decoded.length > MAX_IMAGE_BYTES ? 'IMAGE_TOO_LARGE' : 'INVALID_IMAGE',
        decoded.length > MAX_IMAGE_BYTES
          ? '图片体积过大，请换一张清晰近景或手动填写'
          : '仅支持常见包装照片格式，请重拍或手动填写',
      )
    }

    const { today, month } = shanghaiDateParts(nowFn())
    const monthId = `monthly:${month}`
    const userDayId = `daily:${today}:${hashOpenId(openid)}`

    // 第一步：在极短 SQLite 事务内原子预占额度，绝不在数据库锁内发起外部网络请求
    const reservation = await quotaStore.runRequest(() => {
      const col = quotaStore.collection(QUOTA_COLLECTION)
      const monthDoc = col.doc(monthId).get().data || { used: 0, exhausted: false }
      if (monthDoc.exhausted === true || (monthDoc.used || 0) >= monthlyLimit) {
        return { allowed: false, code: 'QUOTA_MONTHLY_EXHAUSTED' }
      }

      const dayDoc = col.doc(userDayId).get().data || { used: 0 }
      if ((dayDoc.used || 0) >= dailyUserLimit) {
        return { allowed: false, code: 'QUOTA_DAILY_EXHAUSTED' }
      }

      col.doc(monthId).set({
        data: {
          month,
          used: (monthDoc.used || 0) + 1,
          exhausted: false,
          updatedAt: Date.now(),
        },
      })
      col.doc(userDayId).set({
        data: {
          date: today,
          used: (dayDoc.used || 0) + 1,
          updatedAt: Date.now(),
        },
      })
      return { ok: true, allowed: true }
    })

    if (!reservation.allowed) {
      return reservation.code === 'QUOTA_MONTHLY_EXHAUSTED'
        ? failure('QUOTA_MONTHLY_EXHAUSTED', '本月免费识别额度已用完，请继续手动填写')
        : failure('QUOTA_DAILY_EXHAUSTED', '今日识别次数已达上限，请继续手动填写')
    }

    // 第二步：锁外内存转发识别，原图与 OCR 原文不落盘、不写日志、不返回前端
    try {
      const recognition = await provider.recognize({ imageBase64: cleanBase64 })
      const candidatePayload = extractCandidatePayload(recognition.detections, { today })
      const sanitized = sanitizeRecognitionCandidate(candidatePayload)
      return { ok: true, data: sanitized }
    } catch (error) {
      const code = String((error && error.code) || 'PROVIDER_REQUEST_FAILED')
      if (code === 'PROVIDER_AUTH_FAILED') {
        await quotaStore.runRequest(() => {
          const col = quotaStore.collection(QUOTA_COLLECTION)
          const dayDoc = col.doc(userDayId).get().data
          if (dayDoc) {
            col.doc(userDayId).set({
              data: {
                ...dayDoc,
                date: today,
                used: Math.max(0, (Number(dayDoc.used) || 0) - 1),
                updatedAt: Date.now(),
              },
            })
          }
          return { ok: true }
        }).catch(() => {})
        return failure('RECOGNITION_FAILED', '暂时无法完成包装识别，可重试或继续手动填写')
      }
      if (code === 'PROVIDER_QUOTA_EXHAUSTED') {
        await quotaStore.runRequest(() => {
          const col = quotaStore.collection(QUOTA_COLLECTION)
          const monthDoc = col.doc(monthId).get().data || { used: monthlyLimit }
          col.doc(monthId).set({
            data: {
              ...monthDoc,
              month,
              exhausted: true,
              updatedAt: Date.now(),
            },
          })
          return { ok: true }
        }).catch(() => {})
        return failure('QUOTA_MONTHLY_EXHAUSTED', '本月免费识别额度已用完，请继续手动填写')
      }
      if (code === 'PROVIDER_TIMEOUT') {
        return failure('PROVIDER_TIMEOUT', '识别超时，可重试或继续手动填写')
      }
      if (code === 'PROVIDER_INVALID_IMAGE' || code === 'INVALID_IMAGE') {
        return failure('INVALID_IMAGE', '未能识别该图片，请换一张清晰包装照或手动填写')
      }
      return failure('RECOGNITION_FAILED', '暂时无法完成包装识别，可重试或继续手动填写')
    }
  }
}

module.exports = {
  createOcrHandler,
  DEFAULT_DAILY_USER_LIMIT,
  DEFAULT_MONTHLY_LIMIT,
  MAX_MONTHLY_LIMIT,
  QUOTA_COLLECTION,
  resolveDailyUserLimit,
  resolveMonthlyLimit,
  shanghaiDateParts,
}
