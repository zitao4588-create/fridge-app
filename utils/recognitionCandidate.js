const { CATEGORY_OPTIONS, STORAGE_LOCATION_OPTIONS } = require('./constants')

const CANDIDATE_SCHEMA_VERSION = 1
const LOW_CONFIDENCE_THRESHOLD = 0.7
const MAX_NAME_LENGTH = 30
const DATE_KINDS = ['production', 'expire', 'unknown']
const FIELD_LABELS = { name: '名称', category: '品类', quantity: '数量', storageLocation: '存放分区', shelfLifeDays: '保质期天数' }
const STORAGE_LOCATION_ALIASES = {
  保鲜: '果蔬抽屉', 果蔬: '果蔬抽屉', 果蔬区: '果蔬抽屉', 蔬果区: '果蔬抽屉',
  常温区: '常温', 冷藏区: '冷藏', 冷冻区: '冷冻', 变温区: '变温', 门上储物格: '门架', 冰箱门: '门架',
}

const FAILURE_RULES = [
  [['cancel'], 'user_cancelled', true, false, ''],
  [['privacy', 'scope is not declared'], 'privacy_not_ready', false, false, '图片隐私配置尚未完成，请继续手动填写'],
  [['quota_monthly_exhausted', 'provider_quota_exhausted'], 'quota_exhausted', false, false, '本月免费识别额度已用完，请继续手动填写'],
  [['quota_daily_exhausted'], 'daily_limit', false, false, '今日识别次数已达上限，请继续手动填写'],
  [['disabled', 'feature_off', 'gate_closed', 'not_configured'], 'feature_disabled', false, false, '包装识别暂未开启，请继续手动填写'],
  [['image_too_large'], 'image_too_large', false, true, '图片体积过大，请换一张清晰近景或手动填写'],
  [['timeout'], 'timeout', false, true, '识别超时，可重试或继续手动填写'],
  [['network', 'offline', 'request:fail', '连接失败'], 'network_unavailable', false, true, '网络不稳定，可重试或继续手动填写'],
]

function normalizeText(value) {
  let text = String(value === undefined || value === null ? '' : value)
  try { text = text.normalize('NFKC') } catch (_e) {}
  return text.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim()
}

function normalizeConfidence(value) {
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 && n <= 1 ? n : null
}

function readCandidateField(input) {
  return input && typeof input === 'object' && !Array.isArray(input)
    ? { value: input.value, confidence: normalizeConfidence(input.confidence) }
    : { value: input, confidence: null }
}

function resolveCandidateStatus(rawValue, valid, confidence) {
  if (valid) return confidence !== null && confidence >= LOW_CONFIDENCE_THRESHOLD ? 'candidate' : 'low_confidence'
  return normalizeText(rawValue) ? 'invalid' : 'missing'
}

const rawStr = (v) => String(v === undefined || v === null ? '' : v)

const FIELD_SANITIZERS = {
  name(value) {
    const norm = normalizeText(value)
    const next = norm.slice(0, MAX_NAME_LENGTH)
    return { value: next, valid: Boolean(next), normalized: next !== rawStr(value), issueCode: norm.length > MAX_NAME_LENGTH ? 'name_truncated' : '' }
  },
  category(value) {
    const norm = normalizeText(value)
    const valid = CATEGORY_OPTIONS.includes(norm)
    return { value: valid ? norm : '', valid, normalized: valid && norm !== rawStr(value), issueCode: norm && !valid ? 'category_invalid' : '' }
  },
  storageLocation(value) {
    const norm = normalizeText(value)
    const next = STORAGE_LOCATION_ALIASES[norm] || norm
    const valid = STORAGE_LOCATION_OPTIONS.includes(next)
    return { value: valid ? next : '', valid, normalized: valid && next !== rawStr(value), issueCode: norm && !valid ? 'storage_location_invalid' : '' }
  },
  quantity(value) {
    const norm = normalizeText(value)
    const m = norm.match(/^(\d{1,3})(?:\s*(?:个|盒|瓶|袋|包|斤|克|毫升|份))?$/)
    const qty = m ? Number(m[1]) : NaN
    const valid = Number.isInteger(qty) && qty > 0 && qty <= 999
    return { value: valid ? qty : '', valid, normalized: valid && norm !== String(qty), issueCode: norm && !valid ? 'quantity_invalid' : '' }
  },
  shelfLifeDays(value) {
    const norm = normalizeText(value)
    const m = norm.match(/^(\d{1,4})(?:\s*(?:天|日))?$/)
    const days = m ? Number(m[1]) : NaN
    const valid = Number.isInteger(days) && days > 0 && days <= 3650
    return { value: valid ? days : '', valid, normalized: valid && norm !== String(days), issueCode: norm && !valid ? 'shelf_life_invalid' : '' }
  },
}

function normalizeDateValue(value) {
  const norm = normalizeText(value)
  const m = norm.match(/^(\d{4})(\d{2})(\d{2})$/) ||
    norm.match(/^(\d{4})\s*(?:-|\/|\.|年)\s*(\d{1,2})\s*(?:-|\/|\.|月)\s*(\d{1,2})\s*日?$/)
  if (!m) return { value: '', valid: false, normalized: false, issueCode: norm ? 'date_invalid' : '' }
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])]
  const date = new Date(year, month - 1, day)
  if (year < 2000 || year > 2100 || date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) {
    return { value: '', valid: false, normalized: false, issueCode: 'date_invalid' }
  }
  const str = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
  return { value: str, valid: true, normalized: str !== norm, issueCode: '' }
}

function buildField(field, input) {
  const candidate = readCandidateField(input)
  const sanitized = FIELD_SANITIZERS[field](candidate.value)
  return {
    field, value: sanitized.value, confidence: candidate.confidence,
    status: resolveCandidateStatus(candidate.value, sanitized.valid, candidate.confidence),
    normalized: sanitized.normalized, issueCode: sanitized.issueCode, requiresConfirmation: true,
  }
}

function buildDateCandidate(input, fallbackKind) {
  const candidate = readCandidateField(input)
  const rawKind = normalizeText(input && typeof input === 'object' && !Array.isArray(input) ? (input.kind || fallbackKind) : fallbackKind).toLowerCase()
  const kind = DATE_KINDS.includes(rawKind) ? rawKind : 'unknown'
  const sanitized = normalizeDateValue(candidate.value)
  return {
    kind, value: sanitized.value, confidence: candidate.confidence,
    status: resolveCandidateStatus(candidate.value, sanitized.valid, candidate.confidence),
    normalized: sanitized.normalized, issueCode: sanitized.issueCode, requiresConfirmation: true,
  }
}

function pushWarning(warnings, warning) {
  const key = `${warning.code}:${warning.field || ''}`
  if (!warnings.some((item) => `${item.code}:${item.field || ''}` === key)) warnings.push(warning)
}

function buildDateReview(payload, inputFields, warnings) {
  const raw = []
  if (inputFields.productionDate !== undefined) raw.push(buildDateCandidate(inputFields.productionDate, 'production'))
  if (inputFields.expireDate !== undefined) raw.push(buildDateCandidate(inputFields.expireDate, 'expire'))
  if (Array.isArray(payload.dateCandidates)) payload.dateCandidates.forEach((c) => raw.push(buildDateCandidate(c, 'unknown')))

  const byKey = new Map()
  raw.filter((c) => c.status !== 'missing').forEach((c) => {
    const key = c.value ? `${c.kind}:${c.value}` : `${c.kind}:${c.issueCode}:${c.status}`
    const prev = byKey.get(key)
    if (!prev || (c.confidence ?? -1) > (prev.confidence ?? -1)) byKey.set(key, c)
  })
  const candidates = Array.from(byKey.values())
  const valid = candidates.filter((c) => c.value)

  candidates.forEach((c) => {
    if (c.status === 'invalid') pushWarning(warnings, { code: 'date_invalid', field: c.kind, message: '识别到了无法确认的日期，请手动选择' })
    else if (c.status === 'low_confidence') pushWarning(warnings, { code: 'low_confidence', field: c.kind, message: '日期识别置信度较低，请重点核对' })
  })

  const uniqueByKind = (k) => Array.from(new Set(valid.filter((c) => c.kind === k).map((c) => c.value)))
  const [prodVals, expVals, unkVals] = ['production', 'expire', 'unknown'].map(uniqueByKind)
  const conflictCodes = []
  if (prodVals.length > 1) conflictCodes.push('multiple_production_dates')
  if (expVals.length > 1) conflictCodes.push('multiple_expire_dates')
  if (unkVals.length > 1) conflictCodes.push('multiple_unknown_dates')

  const productionDate = prodVals.length === 1 ? prodVals[0] : ''
  const expireDate = expVals.length === 1 ? expVals[0] : ''
  if (productionDate && expireDate && productionDate > expireDate) conflictCodes.push('date_order_conflict')

  if (unkVals.length === 1) pushWarning(warnings, { code: 'unclassified_date', field: 'date', message: '识别到一个未确定含义的日期，请选择它是生产日期还是到期日' })
  if (valid.length === 0) pushWarning(warnings, { code: 'date_missing', field: 'date', message: '没有可靠日期，请手动填写' })
  if (conflictCodes.length > 0) pushWarning(warnings, { code: 'date_conflict', field: 'date', message: '识别到多个日期或日期顺序冲突，请点选确认' })

  return {
    candidates,
    productionDate: conflictCodes.includes('multiple_production_dates') ? '' : productionDate,
    expireDate: conflictCodes.includes('multiple_expire_dates') ? '' : expireDate,
    unknownDates: unkVals,
    conflict: conflictCodes.length > 0,
    conflictCodes,
    requiresConfirmation: true,
  }
}

function sanitizeRecognitionCandidate(payload = {}) {
  const safe = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {}
  const inputFields = safe.fields && typeof safe.fields === 'object' && !Array.isArray(safe.fields) ? safe.fields : safe
  const fields = {}
  Object.keys(FIELD_SANITIZERS).forEach((k) => {
    fields[k] = buildField(k, inputFields[k])
  })
  const warnings = []

  Object.values(fields).forEach((f) => {
    const label = FIELD_LABELS[f.field] || f.field
    if (f.field === 'name' && f.status === 'missing') pushWarning(warnings, { code: 'name_missing', field: f.field, message: '没有识别到可靠名称，请手动填写' })
    if (f.status === 'low_confidence') pushWarning(warnings, { code: 'low_confidence', field: f.field, message: `${label}识别置信度较低，请重点核对` })
    if (f.status === 'invalid') pushWarning(warnings, { code: f.issueCode || 'candidate_invalid', field: f.field, message: `${label}候选无效，请手动填写` })
    if (f.issueCode === 'name_truncated') pushWarning(warnings, { code: 'name_truncated', field: f.field, message: '名称候选过长，已截断，请核对' })
  })

  const dates = buildDateReview(safe, inputFields, warnings)
  return {
    schemaVersion: CANDIDATE_SCHEMA_VERSION,
    source: 'non_generative_candidate',
    fields,
    dates,
    warnings,
    attentionLevel: dates.conflict ? 'critical' : warnings.length > 0 ? 'warning' : 'review',
    requiresConfirmation: true,
    autoWriteAllowed: false,
    manualFallbackRecommended: !fields.name.value,
  }
}

function classifyRecognitionFailure(error) {
  const combined = `${normalizeText(error && error.code)} ${normalizeText(error && (error.errMsg || error.message))}`.toLowerCase()
  for (const [tokens, code, cancelled, retryable, message] of FAILURE_RULES) {
    if (tokens.some((t) => combined.includes(t))) {
      return { code, cancelled, retryable, fallbackToManual: true, message }
    }
  }
  return { code: 'recognition_failed', cancelled: false, retryable: true, fallbackToManual: true, message: '未识别出清晰包装文字，可重拍或继续手动填写' }
}

module.exports = {
  CANDIDATE_SCHEMA_VERSION,
  classifyRecognitionFailure,
  LOW_CONFIDENCE_THRESHOLD,
  MAX_NAME_LENGTH,
  normalizeDateValue,
  sanitizeRecognitionCandidate,
}
