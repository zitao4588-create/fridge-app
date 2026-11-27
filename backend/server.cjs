const { createServer } = require('node:http')
const {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { openStore } = require('./sqlite-store.cjs')
const createFamilyHandler = require('./family/handler.cjs')
const { createPersonalHandler } = require('./personal.cjs')
const {
  createOcrHandler,
  MAX_MONTHLY_LIMIT,
  resolveDailyUserLimit,
  resolveMonthlyLimit,
} = require('./ocr/handler.cjs')

const BASE = '/fridge-api/v2'
const MAX_BODY_BYTES = 32 * 1024
const MAX_OCR_BODY_BYTES = 600 * 1024
const MAX_REVIEW_UNSHARED_LIMIT = 150
const MAX_LIVE_UNSHARED_LIMIT = 700
const MAX_UNSHARED_MONTHLY_LIMIT = MAX_LIVE_UNSHARED_LIMIT
const UNSHARED_LIMIT_BY_ROLE = Object.freeze({
  review: MAX_REVIEW_UNSHARED_LIMIT,
  live: MAX_LIVE_UNSHARED_LIMIT,
})
const APPID = 'wx328e2b87665508e7'
const SESSION_MS = 60 * 60 * 1000

function resolveCanonicalPath(rawPath) {
  const trimmed = String(rawPath || '').trim()
  if (!trimmed || trimmed === ':memory:') return trimmed

  const isAbs = path.isAbsolute(trimmed)
  let baseDir = path.parse(trimmed).root
  let resolvedParts = []
  let queue = []

  if (isAbs) {
    queue = trimmed.slice(baseDir.length).split(path.sep)
  } else {
    const realCwd = fs.realpathSync(process.cwd())
    baseDir = path.parse(realCwd).root
    resolvedParts = realCwd.slice(baseDir.length).split(path.sep).filter(Boolean)
    queue = trimmed.split(path.sep)
  }

  let symlinkHops = 0
  let seenMissing = false
  let lastWasNonDir = false

  while (queue.length > 0) {
    const seg = queue.shift()
    if (!seg) {
      if (lastWasNonDir && queue.length === 0) {
        throw new RangeError('Invalid trailing slash on a non-directory database path')
      }
      continue
    }
    if (seg === '.') {
      if (lastWasNonDir) {
        throw new RangeError('Invalid directory traversal on a non-directory file')
      }
      continue
    }
    if (seg === '..') {
      if (seenMissing || lastWasNonDir) {
        throw new RangeError('Invalid parent directory traversal in database path')
      }
      if (resolvedParts.length > 0) {
        resolvedParts.pop()
      }
      continue
    }
    if (lastWasNonDir) {
      throw new RangeError('Invalid child path beneath a non-directory file')
    }
    resolvedParts.push(seg)
    if (seenMissing) {
      continue
    }
    const candidate = path.join(baseDir, ...resolvedParts)
    let stat
    try {
      stat = fs.lstatSync(candidate)
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        seenMissing = true
        continue
      }
      if (error && error.code === 'ELOOP') {
        throw new RangeError('Symlink loop detected while resolving database path')
      }
      if (error && error.code === 'ENOTDIR') {
        throw new RangeError('Invalid child path beneath a non-directory file')
      }
      throw error
    }
    if (stat.isSymbolicLink()) {
      symlinkHops += 1
      if (symlinkHops > 40) {
        throw new RangeError('Symlink loop detected while resolving database path')
      }
      const linkTarget = fs.readlinkSync(candidate)
      if (!linkTarget) {
        throw new RangeError('Invalid empty symlink target in database path')
      }
      if (path.isAbsolute(linkTarget)) {
        const targetRoot = path.parse(linkTarget).root
        baseDir = targetRoot
        resolvedParts = []
        queue = linkTarget.slice(targetRoot.length).split(path.sep).concat(queue)
      } else {
        resolvedParts.pop()
        queue = linkTarget.split(path.sep).concat(queue)
      }
      seenMissing = false
      lastWasNonDir = false
      continue
    }
    if (!stat.isDirectory()) {
      lastWasNonDir = true
    }
  }

  return path.join(baseDir, ...resolvedParts)
}

function assertAbsoluteDbPath(rawPath, label) {
  const trimmed = String(rawPath || '').trim()
  if (!trimmed || trimmed === ':memory:' || !path.isAbsolute(trimmed)) {
    throw new RangeError(`${label} must be an explicit absolute path`)
  }
  return trimmed
}

function readFileIdentity(canonicalPath) {
  if (!canonicalPath || canonicalPath === ':memory:') return ''
  try {
    const stat = fs.statSync(canonicalPath, { bigint: true })
    if (stat && stat.dev !== undefined && stat.ino !== undefined) {
      return `${stat.dev.toString()}:${stat.ino.toString()}`
    }
  } catch (_error) {
    // 尚未创建的文件按规范路径比对
  }
  return ''
}

function isSameFilePathOrInode(leftPath, leftId, rightPath, rightId) {
  if (!leftPath || !rightPath) return false
  if (leftPath === rightPath) return true
  return Boolean(leftId && rightId && leftId === rightId)
}

function resolveOcrServerConfig(env = {}) {
  const enabled = env.OCR_ENABLED === 'true'
  const fridgeDb = String(env.FRIDGE_DB || '').trim()
  const quotaDbPath = String(env.OCR_QUOTA_DB || '').trim()
  if (enabled && quotaDbPath && quotaDbPath !== ':memory:') {
    if (!path.isAbsolute(quotaDbPath)) {
      throw new RangeError('OCR_QUOTA_DB must be an explicit absolute path when OCR_ENABLED=true')
    }
    if (fridgeDb && fridgeDb !== ':memory:' && !path.isAbsolute(fridgeDb)) {
      throw new RangeError('FRIDGE_DB must be an explicit absolute path when using OCR_QUOTA_DB')
    }
  }
  const canonicalFridgeDbPath = resolveCanonicalPath(fridgeDb)
  const canonicalQuotaDbPath = resolveCanonicalPath(quotaDbPath)
  const fridgeDbIdentity = readFileIdentity(canonicalFridgeDbPath)
  const quotaDbIdentity = readFileIdentity(canonicalQuotaDbPath)
  const usesSharedQuotaDb = Boolean(
    quotaDbPath &&
      quotaDbPath !== ':memory:' &&
      canonicalQuotaDbPath &&
      canonicalQuotaDbPath !== ':memory:' &&
      !isSameFilePathOrInode(
        canonicalQuotaDbPath,
        quotaDbIdentity,
        canonicalFridgeDbPath,
        fridgeDbIdentity,
      ),
  )
  const rawRole = String(env.OCR_INSTANCE_ROLE || '').trim()
  const hasValidRole = Object.prototype.hasOwnProperty.call(UNSHARED_LIMIT_BY_ROLE, rawRole)
  if (enabled && rawRole && !hasValidRole) {
    throw new RangeError(
      `Invalid OCR_INSTANCE_ROLE '${rawRole}' (expected 'review' or 'live')`,
    )
  }
  const rawMonthly = env.OCR_MONTHLY_LIMIT
  const hasExplicitMonthly =
    rawMonthly !== undefined && rawMonthly !== null && String(rawMonthly).trim() !== ''

  let monthlyLimit = resolveMonthlyLimit(rawMonthly)
  if (enabled && !usesSharedQuotaDb) {
    if (!hasValidRole) {
      throw new RangeError(
        "OCR_ENABLED=true without shared OCR_QUOTA_DB requires explicit OCR_INSTANCE_ROLE ('review' or 'live')",
      )
    }
    const roleMaxLimit = UNSHARED_LIMIT_BY_ROLE[rawRole]
    if (!hasExplicitMonthly) {
      throw new RangeError(
        `OCR_ENABLED=true without shared OCR_QUOTA_DB requires explicit OCR_MONTHLY_LIMIT <= ${roleMaxLimit} for role '${rawRole}'`,
      )
    }
    const parsedExplicit = Number(rawMonthly)
    if (
      !Number.isInteger(parsedExplicit) ||
      parsedExplicit <= 0 ||
      parsedExplicit > roleMaxLimit
    ) {
      throw new RangeError(
        `OCR_MONTHLY_LIMIT must be a positive integer <= ${roleMaxLimit} for unshared role '${rawRole}'`,
      )
    }
    monthlyLimit = parsedExplicit
  }

  return {
    quotaDbPath: usesSharedQuotaDb ? quotaDbPath : '',
    canonicalQuotaDbPath: usesSharedQuotaDb ? canonicalQuotaDbPath : '',
    canonicalFridgeDbPath,
    fridgeDbIdentity,
    quotaDbIdentity: usesSharedQuotaDb ? quotaDbIdentity : '',
    usesSharedQuotaDb,
    instanceRole: hasValidRole ? rawRole : '',
    ocr: {
      enabled,
      secretId: env.FRIDGE_SECRET_ID || env.TENCENTCLOUD_SECRET_ID || '',
      secretKey: env.FRIDGE_SECRET_KEY || env.TENCENTCLOUD_SECRET_KEY || '',
      region: env.FRIDGE_OCR_REGION || env.OCR_REGION || 'ap-guangzhou',
      action: env.FRIDGE_OCR_ACTION || 'GeneralBasicOCR',
      monthlyLimit,
      dailyUserLimit: resolveDailyUserLimit(env.OCR_DAILY_USER_LIMIT),
    },
  }
}

function verifyDualInstanceOcrConfig(reviewEnv = {}, liveEnv = {}) {
  assertAbsoluteDbPath(reviewEnv.FRIDGE_DB, 'reviewEnv.FRIDGE_DB')
  assertAbsoluteDbPath(liveEnv.FRIDGE_DB, 'liveEnv.FRIDGE_DB')
  const rawReviewQuota = String(reviewEnv.OCR_QUOTA_DB || '').trim()
  const rawLiveQuota = String(liveEnv.OCR_QUOTA_DB || '').trim()
  if (rawReviewQuota && rawReviewQuota !== ':memory:') {
    assertAbsoluteDbPath(rawReviewQuota, 'reviewEnv.OCR_QUOTA_DB')
  }
  if (rawLiveQuota && rawLiveQuota !== ':memory:') {
    assertAbsoluteDbPath(rawLiveQuota, 'liveEnv.OCR_QUOTA_DB')
  }

  const review = resolveOcrServerConfig(reviewEnv)
  const live = resolveOcrServerConfig(liveEnv)

  if (
    isSameFilePathOrInode(
      review.canonicalFridgeDbPath,
      review.fridgeDbIdentity,
      live.canonicalFridgeDbPath,
      live.fridgeDbIdentity,
    )
  ) {
    throw new RangeError(
      'Review and live FRIDGE_DB must not resolve to the same database file',
    )
  }

  if (review.ocr.enabled && review.instanceRole && review.instanceRole !== 'review') {
    throw new RangeError("reviewEnv must declare OCR_INSTANCE_ROLE='review'")
  }
  if (live.ocr.enabled && live.instanceRole && live.instanceRole !== 'live') {
    throw new RangeError("liveEnv must declare OCR_INSTANCE_ROLE='live'")
  }

  if (!review.ocr.enabled && !live.ocr.enabled) {
    return {
      ok: true,
      mode: 'disabled',
      combinedMonthlyLimit: 0,
      review,
      live,
    }
  }

  if (review.ocr.enabled !== live.ocr.enabled) {
    const active = review.ocr.enabled ? review : live
    const other = review.ocr.enabled ? live : review
    const expectedRole = review.ocr.enabled ? 'review' : 'live'
    if (!active.usesSharedQuotaDb && active.instanceRole !== expectedRole) {
      throw new RangeError(
        `Single-instance unshared OCR requires OCR_INSTANCE_ROLE='${expectedRole}'`,
      )
    }
    if (
      active.usesSharedQuotaDb &&
      isSameFilePathOrInode(
        active.canonicalQuotaDbPath,
        active.quotaDbIdentity,
        other.canonicalFridgeDbPath,
        other.fridgeDbIdentity,
      )
    ) {
      throw new RangeError('OCR_QUOTA_DB must not alias the peer business FRIDGE_DB')
    }
    return {
      ok: true,
      mode: 'single',
      combinedMonthlyLimit: active.ocr.monthlyLimit,
      review,
      live,
    }
  }

  if (review.usesSharedQuotaDb && live.usesSharedQuotaDb) {
    if (review.canonicalQuotaDbPath !== live.canonicalQuotaDbPath) {
      throw new RangeError(
        'Dual-instance OCR with OCR_QUOTA_DB must resolve to the exact same shared quota DB file on both review and live',
      )
    }
    if (
      isSameFilePathOrInode(
        review.canonicalQuotaDbPath,
        review.quotaDbIdentity,
        review.canonicalFridgeDbPath,
        review.fridgeDbIdentity,
      ) ||
      isSameFilePathOrInode(
        live.canonicalQuotaDbPath,
        live.quotaDbIdentity,
        live.canonicalFridgeDbPath,
        live.fridgeDbIdentity,
      )
    ) {
      throw new RangeError('Shared OCR_QUOTA_DB must not alias either business FRIDGE_DB')
    }
    const combinedMonthlyLimit = Math.max(review.ocr.monthlyLimit, live.ocr.monthlyLimit)
    if (combinedMonthlyLimit > MAX_MONTHLY_LIMIT) {
      throw new RangeError(`Shared OCR monthly limit must be <= ${MAX_MONTHLY_LIMIT}`)
    }
    return {
      ok: true,
      mode: 'shared',
      sharedQuotaDbPath: review.canonicalQuotaDbPath,
      combinedMonthlyLimit,
      review,
      live,
    }
  }

  if (review.usesSharedQuotaDb !== live.usesSharedQuotaDb) {
    throw new RangeError(
      'Dual-instance OCR must either share the same OCR_QUOTA_DB on both instances or use split unshared roles on both',
    )
  }

  if (review.instanceRole !== 'review' || live.instanceRole !== 'live') {
    throw new RangeError(
      "Dual-instance unshared OCR requires reviewEnv to declare OCR_INSTANCE_ROLE='review' and liveEnv to declare OCR_INSTANCE_ROLE='live'",
    )
  }

  const combinedMonthlyLimit = review.ocr.monthlyLimit + live.ocr.monthlyLimit
  if (
    review.ocr.monthlyLimit > MAX_REVIEW_UNSHARED_LIMIT ||
    live.ocr.monthlyLimit > MAX_LIVE_UNSHARED_LIMIT ||
    combinedMonthlyLimit > MAX_MONTHLY_LIMIT
  ) {
    throw new RangeError(
      `Combined unshared OCR monthly limits must be <= ${MAX_MONTHLY_LIMIT}`,
    )
  }

  return {
    ok: true,
    mode: 'split',
    combinedMonthlyLimit,
    review,
    live,
  }
}

function respond(res, status, result) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  res.end(JSON.stringify(result))
}

function publicError(status, error, message) {
  return Object.assign(new Error(message), { status, publicCode: error })
}

async function requestBody(req, maxBytes = MAX_BODY_BYTES) {
  if (!String(req.headers['content-type']).startsWith('application/json')) {
    throw publicError(415, 'UNSUPPORTED_TYPE', '请求格式无效')
  }
  if (Number(req.headers['content-length']) > maxBytes) {
    throw publicError(413, 'BODY_TOO_LARGE', '请求内容过长')
  }
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > maxBytes) throw publicError(413, 'BODY_TOO_LARGE', '请求内容过长')
    chunks.push(chunk)
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks))
    if (body && typeof body === 'object' && !Array.isArray(body)) return body
  } catch {}
  throw publicError(400, 'INVALID_BODY', '请求内容无效')
}

function createSessionHandlers(sessionSecret) {
  if (typeof sessionSecret !== 'string' || sessionSecret.length < 32) {
    throw new Error('SESSION_SECRET must be at least 32 characters')
  }
  const key = createHash('sha256')
    .update('fridge-session-v2:' + sessionSecret, 'utf8')
    .digest()
  const aad = Buffer.from('fridge-session-v2', 'utf8')
  return {
    issue(openid) {
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 })
      cipher.setAAD(aad)
      const plaintext = Buffer.from(
        JSON.stringify({ openid, expiry: Date.now() + SESSION_MS }),
        'utf8',
      )
      const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
      const tag = cipher.getAuthTag()
      return [
        'v2',
        iv.toString('base64url'),
        ciphertext.toString('base64url'),
        tag.toString('base64url'),
      ].join('.')
    },
    verify(header) {
      const parts = /^Bearer v2\.([A-Za-z0-9_-]{16})\.([A-Za-z0-9_-]{1,512})\.([A-Za-z0-9_-]{22})$/.exec(
        header || '',
      )
      if (!parts) {
        throw publicError(401, 'INVALID_SESSION', '请重新连接微信')
      }
      try {
        const iv = Buffer.from(parts[1], 'base64url')
        const ciphertext = Buffer.from(parts[2], 'base64url')
        const tag = Buffer.from(parts[3], 'base64url')
        if (
          iv.length !== 12 ||
          tag.length !== 16 ||
          iv.toString('base64url') !== parts[1] ||
          ciphertext.toString('base64url') !== parts[2] ||
          tag.toString('base64url') !== parts[3]
        ) {
          throw new Error('invalid token framing')
        }
        const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 })
        decipher.setAAD(aad)
        decipher.setAuthTag(tag)
        const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()])
        const claims = JSON.parse(plaintext.toString('utf8'))
        if (
          !claims ||
          typeof claims.openid !== 'string' ||
          !claims.openid ||
          typeof claims.expiry !== 'number' ||
          !Number.isFinite(claims.expiry) ||
          claims.expiry <= Date.now()
        ) {
          throw new Error('invalid claims')
        }
        return claims.openid
      } catch (_error) {
        throw publicError(401, 'INVALID_SESSION', '请重新连接微信')
      }
    },
  }
}

function createApplication(store, exchange, sessionSecret, options = {}) {
  const family = createFamilyHandler(store)
  const personal = createPersonalHandler(store)
  const ocrQuotaStore = options.ocrQuotaStore || store
  const ocr = createOcrHandler(ocrQuotaStore, options.ocr || {})
  const sessions = createSessionHandlers(sessionSecret)
  const lanes = new Map([[BASE + '/family', family], [BASE + '/personal', personal]])
  const isOcrRoute = (url) => url === BASE + '/ocr'
  return createServer({ requestTimeout: 20_000, headersTimeout: 8_000 }, async (req, res) => {
    if (req.method === 'GET' && req.url === BASE + '/health') {
      return respond(res, 200, { ok: true })
    }
    if (
      req.method !== 'POST' ||
      (req.url !== BASE + '/session' && !lanes.has(req.url) && !isOcrRoute(req.url))
    ) {
      return respond(res, 404, { ok: false, error: 'NOT_FOUND' })
    }
    try {
      if (req.url === BASE + '/session') {
        const { code } = await requestBody(req)
        if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(code)) {
          throw publicError(400, 'INVALID_CODE', '登录凭证无效')
        }
        const openid = await exchange(code)
        return respond(res, 200, { ok: true, data: { token: sessions.issue(openid) } })
      }
      const openid = sessions.verify(req.headers.authorization)
      const event = await requestBody(
        req,
        isOcrRoute(req.url) ? MAX_OCR_BODY_BYTES : MAX_BODY_BYTES,
      )
      if (typeof event.action !== 'string' || event.action.length > 40) {
        throw publicError(400, 'INVALID_ACTION', '操作无效')
      }
      const result = isOcrRoute(req.url)
        ? await ocr(openid, event)
        : await store.runRequest(() => lanes.get(req.url)(openid, event))
      return respond(res, 200, result)
    } catch (error) {
      if (error.status) {
        return respond(res, error.status, {
          ok: false, error: error.publicCode, message: error.message,
        })
      }
      return respond(res, 503, { ok: false, error: 'SERVICE_UNAVAILABLE', message: '服务暂不可用' })
    }
  })
}

function createWeChatExchange(secret) {
  if (!secret) throw new Error('WX_APPSECRET is required')
  return async (code) => {
    const url = new URL('https://api.weixin.qq.com/sns/jscode2session')
    url.search = new URLSearchParams({ appid: APPID, secret, js_code: code,
      grant_type: 'authorization_code' })
    const wechat = await fetch(url, { signal: AbortSignal.timeout(6000), redirect: 'error' })
    const data = await wechat.json()
    if (!wechat.ok || data.errcode || !/^[A-Za-z0-9_-]{12,128}$/.test(data.openid || '')) {
      throw publicError(401, 'WECHAT_LOGIN_FAILED', '微信登录失败，请重试')
    }
    return data.openid
  }
}

if (require.main === module) {
  const { FRIDGE_DB, SESSION_SECRET, WX_APPSECRET, PORT } = process.env
  if (!FRIDGE_DB || !PORT) throw new Error('FRIDGE_DB and PORT are required')
  const ocrConfig = resolveOcrServerConfig(process.env)
  const store = openStore(FRIDGE_DB)
  const ocrQuotaStore = ocrConfig.usesSharedQuotaDb
    ? openStore(ocrConfig.quotaDbPath)
    : store
  const service = createApplication(
    store,
    createWeChatExchange(WX_APPSECRET),
    SESSION_SECRET,
    {
      ocrQuotaStore,
      ocr: ocrConfig.ocr,
    },
  )
  service.listen(Number(PORT), '127.0.0.1')
}

module.exports = {
  createApplication,
  createSessionHandlers,
  MAX_LIVE_UNSHARED_LIMIT,
  MAX_REVIEW_UNSHARED_LIMIT,
  MAX_UNSHARED_MONTHLY_LIMIT,
  resolveCanonicalPath,
  resolveOcrServerConfig,
  verifyDualInstanceOcrConfig,
}
