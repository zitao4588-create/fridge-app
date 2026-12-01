const AUTH_RECORD_TYPE = 'subscriptionAuthorization'
const REMINDER_RECORD_TYPE = 'expirySummary'
const FAILURE_CATEGORIES = ['config', 'user', 'transient', 'unknown']
const SAFE_TO_RESEND_OUTCOMES = ['NOT_SENT', 'API_REJECTED']

const ERROR_GROUPS = [
  [['40164'], { category: 'config', failureCode: 'CONFIG_IP_NOT_WHITELISTED' }],
  [['89503', '89506', '89507'], { category: 'config', failureCode: 'CONFIG_IP_NOT_APPROVED' }],
  [['40002', '40013', '40125', '40243', '41002', '41004', '50004'], { category: 'config', failureCode: 'CONFIG_CREDENTIAL_INVALID' }],
  [['50007'], { category: 'config', failureCode: 'CONFIG_ACCOUNT_FROZEN' }],
  [['40037'], { category: 'config', failureCode: 'CONFIG_TEMPLATE_INVALID' }],
  [['43107'], { category: 'config', failureCode: 'CONFIG_TEMPLATE_BANNED' }],
  [['47003'], { category: 'config', failureCode: 'CONFIG_MESSAGE_DATA_INVALID' }],
  [['-604101'], { category: 'config', failureCode: 'CONFIG_CLOUD_OPENAPI_PERMISSION' }],
  [['43101'], { category: 'user', failureCode: 'NO_ACTIVE_GRANT', refused: true }],
  [['40003'], { category: 'user', failureCode: 'USER_INVALID_OPENID' }],
  [['45168'], { category: 'user', failureCode: 'USER_CONTENT_REJECTED' }],
  [['40001', '40014', '42001'], { category: 'transient', failureCode: 'TRANSIENT_ACCESS_TOKEN_INVALID' }],
  [['-1'], { category: 'transient', failureCode: 'TRANSIENT_WECHAT_BUSY' }],
  [['43108'], { category: 'transient', failureCode: 'TRANSIENT_CONCURRENT_SEND' }],
  [['45009', '45011'], { category: 'transient', failureCode: 'TRANSIENT_QUOTA_LIMIT' }],
]
const ERROR_CODE_TABLE = Object.fromEntries(
  ERROR_GROUPS.flatMap(([codes, meta]) => codes.map((code) => [code, meta])),
)

const getRecordTime = (r) => {
  const value = Number(r && (r.createdAt || r.updatedAt))
  return Number.isFinite(value) ? value : 0
}

function hasDailySummaryRecord(records, remindDate) {
  return (records || []).some(
    (r) => r && r.type === REMINDER_RECORD_TYPE && r.remindDate === remindDate &&
      !(r.status === 'failed' && r.retryable === true && SAFE_TO_RESEND_OUTCOMES.includes(r.deliveryOutcome)),
  )
}

function getAuthorizationState(records) {
  const list = records || []
  const resetAt = list.reduce(
    (max, r) => (r && r.type === REMINDER_RECORD_TYPE && r.status === 'refused' ? Math.max(max, getRecordTime(r)) : max),
    0,
  )
  const acceptedCount = list.filter(
    (r) => r && r.type === AUTH_RECORD_TYPE && r.status === 'accepted' && getRecordTime(r) > resetAt,
  ).length
  const sentCount = list.filter(
    (r) => r && r.type === REMINDER_RECORD_TYPE &&
      (r.status === 'sent' || r.status === 'sending' || r.deliveryOutcome === 'UNKNOWN') &&
      getRecordTime(r) > resetAt,
  ).length
  const availableCredits = Math.max(acceptedCount - sentCount, 0)
  if (acceptedCount === 0) {
    return { available: false, availableCredits: 0, reason: resetAt ? 'AUTHORIZATION_RESET_AFTER_REFUSAL' : 'NO_RECORDED_AUTHORIZATION' }
  }
  return availableCredits === 0
    ? { available: false, availableCredits: 0, reason: 'AUTHORIZATION_ALREADY_CONSUMED' }
    : { available: true, availableCredits, reason: 'ACCEPTED_AUTHORIZATION_AVAILABLE' }
}

function extractErrorCode(error) {
  if (!error) return null
  for (const key of ['wxErrorCode', 'errCode', 'errcode']) {
    const value = Number(error[key])
    if (error[key] !== undefined && error[key] !== null && Number.isInteger(value) && value !== 0) return value
  }
  const text = `${error.message || ''} ${error.errMsg || ''}`
  const match = text.match(/err(?:or)?\s*code[":\s]*(-?\d+)/i)
  return match ? Number(match[1]) : null
}

function lookupErrorCode(code, detail) {
  if (code !== null && ERROR_CODE_TABLE[String(code)]) return ERROR_CODE_TABLE[String(code)]
  if (/user refuse to accept/i.test(detail)) return ERROR_CODE_TABLE['43101']
  if (/invalid ip|not in whitelist/i.test(detail)) return ERROR_CODE_TABLE['40164']
  if (/invalid wx openapi access_token/i.test(detail)) return { category: 'config', failureCode: 'CONFIG_CLOUD_OPENAPI_UNAVAILABLE' }
  return null
}

function classifySendError(error) {
  const detail = error && error.message ? error.message : 'send failed'
  const known = lookupErrorCode(extractErrorCode(error), `${detail} ${(error && error.errMsg) || ''}`)
  const reported = error && SAFE_TO_RESEND_OUTCOMES.includes(error.deliveryOutcome) ? error.deliveryOutcome : ''
  const deliveryOutcome = reported || (known ? 'API_REJECTED' : 'UNKNOWN')
  const refused = Boolean(known && known.refused)
  const category = known ? known.category : deliveryOutcome === 'UNKNOWN' ? 'unknown' : 'transient'
  const failureCode = known
    ? known.failureCode
    : deliveryOutcome === 'UNKNOWN'
      ? 'SEND_OUTCOME_UNKNOWN'
      : deliveryOutcome === 'NOT_SENT'
        ? 'TRANSIENT_NOT_SENT'
        : 'TRANSIENT_API_REJECTED'
  return {
    detail,
    status: refused ? 'refused' : 'failed',
    failureCode,
    category,
    retryable: !refused && SAFE_TO_RESEND_OUTCOMES.includes(deliveryOutcome),
    deliveryOutcome,
  }
}

module.exports = {
  AUTH_RECORD_TYPE,
  FAILURE_CATEGORIES,
  REMINDER_RECORD_TYPE,
  classifySendError,
  extractErrorCode,
  getAuthorizationState,
  hasDailySummaryRecord,
  isConfigFailure: (c) => Boolean(c && c.category === 'config'),
}
