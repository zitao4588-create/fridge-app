const { createHash } = require('node:crypto')
const {
  REMINDER_RECORD_TYPE,
  classifySendError,
  getAuthorizationState,
  hasDailySummaryRecord,
} = require('./domain')

const PAGE_SIZE = 100
const MESSAGE_STATES = ['developer', 'trial', 'formal']
const STABLE_TOKEN_PATH = '/cgi-bin/stable_token'
const SUBSCRIBE_SEND_PATH = '/cgi-bin/message/subscribe/send'
const ALERT_PREFIX = '[ALERT][sendExpiryReminders]'

const pad = (v) => String(v).padStart(2, '0')
const toDateString = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`

function addDays(dateString, days) {
  const p = String(dateString || '').split('-').map(Number)
  if (p.length !== 3 || p.some(Number.isNaN)) return ''
  const d = new Date(p[0], p[1] - 1, p[2])
  d.setDate(d.getDate() + Number(days))
  return toDateString(d)
}

function formatDateForMessage(dateString) {
  const p = String(dateString || '').split('-')
  return p.length === 3 ? `${p[0]}年${p[1]}月${p[2]}日` : String(dateString || '')
}

const trimValue = (v, max) => String(v || '').trim().slice(0, max)

function buildReminderTargets(items) {
  const groups = {}
  for (const item of items) {
    if (item._openid && item._id) (groups[item._openid] = groups[item._openid] || []).push(item)
  }
  return Object.keys(groups).map((openid) => {
    const sorted = groups[openid].slice().sort((a, b) =>
      (a.expireDate || '') !== (b.expireDate || '')
        ? (a.expireDate || '').localeCompare(b.expireDate || '')
        : String(a.name || '').localeCompare(String(b.name || '')),
    )
    const first = sorted[0] || {}
    const names = sorted.map((i) => String(i.name || '').trim()).filter(Boolean)
    return {
      _openid: openid,
      name: names.length === 0 ? '冰箱食材' : names.length === 1 ? names[0] : `${names[0]}等${sorted.length}样`,
      expireDate: first.expireDate || '',
      storageLocation: first.storageLocation || '冰箱',
      itemCount: sorted.length,
      items: sorted,
      itemIds: sorted.map((i) => i._id).filter(Boolean),
      itemNames: sorted.map((i) => i.name || '').filter(Boolean),
    }
  })
}

function buildMessageData(target) {
  const note = target.itemCount > 1
    ? `共${target.itemCount}样临期，打开小程序查看`
    : `${target.storageLocation || '冰箱'} · 请尽快处理`
  return {
    thing6: { value: trimValue(target.name || '冰箱食材', 20) },
    time16: { value: formatDateForMessage(target.expireDate) },
    thing3: { value: trimValue(note, 20) },
  }
}

function markNotSent(error) {
  const wrapped = error instanceof Error ? error : new Error(String(error))
  wrapped.deliveryOutcome = 'NOT_SENT'
  return wrapped
}

function createStore(db) {
  const _ = db.command
  const deliveryId = (target, date) => createHash('sha256').update(`${target._openid}/${date}`).digest('hex')

  async function fetchPaged(collection, query, skip = 0, acc = []) {
    const res = await db.collection(collection).where(query).skip(skip).limit(PAGE_SIZE).get()
    const next = acc.concat(res.data || [])
    return !res.data || res.data.length < PAGE_SIZE ? next : fetchPaged(collection, query, skip + PAGE_SIZE, next)
  }

  function getRecipients(items, onlyRecipient) {
    const activeFamilies = new Set(db.collection('families').where({ status: 'active' }).get().data.map((r) => r._id))
    const members = new Map()
    for (const m of db.collection('familyMembers').where({ status: 'active' }).get().data) {
      if (!activeFamilies.has(m.familyId) || !m.openid) continue
      if (!members.has(m.familyId)) members.set(m.familyId, new Set())
      members.get(m.familyId).add(m.openid)
    }
    const rows = []
    for (const item of items) {
      const list = item.familyId || item.accessMode === 'family' ? members.get(item.familyId) || [] : [item._openid]
      for (const openid of list) {
        if (openid && (!onlyRecipient || openid === onlyRecipient)) rows.push({ ...item, _openid: openid })
      }
    }
    return rows
  }

  function verifyBeforeSend(target, date, endDate) {
    const rows = target.itemIds
      .map((id) => db.collection('items').doc(id).get().data)
      .filter((item) => item && item.expireDate >= date && item.expireDate <= endDate)
    const available = getRecipients(rows, target._openid)
    const claimId = deliveryId(target, date)
    const history = db.collection('reminders').where({ _openid: target._openid }).get().data
    const claim = history.find((r) => r._id === claimId)
    if (!claim || claim.status !== 'sending' || !available.length ||
        !getAuthorizationState(history.filter((r) => r._id !== claimId)).available) {
      const error = markNotSent(new Error('收件权限或库存已变化'))
      error.code = 'TARGET_CHANGED'
      throw error
    }
    Object.assign(target, buildReminderTargets(available)[0])
  }

  return {
    getRecipients,
    verifyBeforeSend,
    async fetchReminderItems(event, today, endDate) {
      const itemId = String((event && event.itemId) || '').trim()
      if (itemId) {
        try {
          const item = (await db.collection('items').doc(itemId).get()).data
          return item ? [item] : []
        } catch (_e) {
          return []
        }
      }
      return fetchPaged('items', { expireDate: _.gte(today).and(_.lte(endDate)) })
    },
    fetchUserReminderRecords: (openid) => fetchPaged('reminders', { _openid: openid }),
    releaseUnsentClaim: (target, date) =>
      db.collection('reminders').where({ _id: deliveryId(target, date), status: 'sending' }).remove(),
    claimDelivery: (target, date) => db.runRequest(() => {
      const ref = db.collection('reminders').doc(deliveryId(target, date))
      const prev = ref.get().data
      if (prev && hasDailySummaryRecord([prev], date)) return false
      ref.set({
        data: {
          _openid: target._openid, type: REMINDER_RECORD_TYPE, remindDate: date,
          status: 'sending', deliveryOutcome: 'UNKNOWN', createdAt: Date.now(),
        },
      })
      return true
    }),
    writeSummaryReminderRecord: (target, remindDate, status, failure = {}) =>
      db.collection('reminders').doc(deliveryId(target, remindDate)).set({
        data: {
          _openid: target._openid, type: REMINDER_RECORD_TYPE, summaryMode: 'daily',
          itemIds: target.itemIds, itemNames: target.itemNames, itemCount: target.itemCount,
          itemName: target.name || '', expireDate: target.expireDate || '', remindDate, status,
          detail: failure.detail || '', failureCode: failure.failureCode || '',
          retryable: Boolean(failure.retryable), deliveryOutcome: failure.deliveryOutcome || '',
          createdAt: Date.now(), updatedAt: Date.now(),
        },
      }),
  }
}

function createTransport({ appId, appSecret, requestJson, verifyTarget }) {
  let tokenPromise = null
  let tokenRequests = 0

  function postWeChat(path, payload) {
    const body = JSON.stringify(payload)
    return requestJson({
      hostname: 'api.weixin.qq.com', path, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    }, body)
  }

  function getAccessToken() {
    if (!tokenPromise) {
      tokenRequests += 1
      tokenPromise = Promise.resolve()
        .then(() => postWeChat(STABLE_TOKEN_PATH, {
          grant_type: 'client_credential', appid: appId, secret: appSecret, force_refresh: false,
        }))
        .then((data) => {
          if (!data || !data.access_token) {
            const err = new Error(`get access_token failed: errCode: ${(data && data.errcode) || 'UNKNOWN'} | errMsg: ${(data && data.errmsg) || ''}`.trim())
            if (data && data.errcode) err.errcode = data.errcode
            throw err
          }
          return data.access_token
        })
        .catch((err) => { throw markNotSent(err) })
    }
    return tokenPromise
  }

  return {
    async send(target, templateId, miniprogramState) {
      const accessToken = await getAccessToken()
      verifyTarget(target)
      const data = await postWeChat(`${SUBSCRIBE_SEND_PATH}?access_token=${encodeURIComponent(accessToken)}`, {
        touser: target._openid, template_id: templateId, page: 'pages/index/index',
        miniprogram_state: miniprogramState, lang: 'zh_CN', data: buildMessageData(target),
      })
      if (!data || data.errcode !== 0) {
        const errcode = data && data.errcode
        const err = new Error(`errCode: ${errcode} | errMsg: ${(data && data.errmsg) || 'send failed'}`)
        if (typeof errcode === 'number' && errcode !== 0) {
          err.errcode = errcode
          err.deliveryOutcome = 'API_REJECTED'
        }
        throw err
      }
      return data
    },
    getState: () => ({ activePath: 'server', fallback: null, tokenRequests }),
  }
}

function countFailure(stats, failure, target) {
  stats[failure.status === 'refused' ? 'refused' : 'failed'] += 1
  if (failure.retryable) stats.retryableFailures += 1
  stats[`failed${failure.category[0].toUpperCase()}${failure.category.slice(1)}`] += 1
  stats.failureCodes[failure.failureCode] = (stats.failureCodes[failure.failureCode] || 0) + 1
  stats.failedItems += target.itemCount
}

async function processTarget({ target, store, transport, templateId, miniprogramState, today, stats, logger }) {
  let records
  try {
    records = await store.fetchUserReminderRecords(target._openid)
  } catch (error) {
    stats.attempted += 1
    countFailure(stats, {
      detail: `read reminder history failed: ${error && error.message ? error.message : error}`,
      status: 'failed', failureCode: 'TRANSIENT_HISTORY_READ_FAILED',
      category: 'transient', retryable: true, deliveryOutcome: 'NOT_SENT',
    }, target)
    logger.error(`${ALERT_PREFIX} REMINDER_HISTORY_UNAVAILABLE`)
    return
  }

  if (hasDailySummaryRecord(records, today)) {
    stats.skipped += 1
    stats.skippedItems += target.itemCount
    return
  }
  if (!getAuthorizationState(records).available) {
    stats.skipped += 1
    stats.skippedNoGrant += 1
    stats.skippedItems += target.itemCount
    return
  }
  if (!await store.claimDelivery(target, today)) {
    stats.skipped += 1
    stats.skippedItems += target.itemCount
    return
  }

  stats.attempted += 1
  try {
    await transport.send(target, templateId, miniprogramState)
  } catch (error) {
    if (error.code === 'TARGET_CHANGED') {
      await store.releaseUnsentClaim(target, today)
      stats.attempted -= 1
      stats.skipped += 1
      stats.skippedItems += target.itemCount
      return
    }
    const failure = classifySendError(error)
    countFailure(stats, failure, target)
    try {
      await store.writeSummaryReminderRecord(target, today, failure.status, failure)
    } catch (writeErr) {
      stats.recordWriteFailures += 1
      logger.error(`${ALERT_PREFIX} failed to persist failure record (${failure.failureCode}): ${writeErr.message}`)
    }
    return
  }

  stats.sent += 1
  stats.sentItems += target.itemCount
  let lastError = null
  for (let i = 0; i < 2; i += 1) {
    try {
      await store.writeSummaryReminderRecord(target, today, 'sent')
      return
    } catch (err) {
      lastError = err
    }
  }
  stats.sentUnrecorded += 1
  stats.recordWriteFailures += 1
  logger.error(`${ALERT_PREFIX} SENT_BUT_UNRECORDED: ${lastError && lastError.message}`)
}

async function runReminders({ event = {}, env = {}, appId = '', db, requestJson, getWXContext, today, logger = console }) {
  const templateId = env.EXPIRY_REMINDER_TEMPLATE_ID
  if (!templateId) {
    return { ok: false, sent: 0, skipped: 0, failed: 0, code: 'TEMPLATE_NOT_CONFIGURED',
      message: '未配置 EXPIRY_REMINDER_TEMPLATE_ID，临期订阅提醒未发送。' }
  }
  const rawDays = Number(env.EXPIRY_REMIND_DAYS || 3)
  const remindDays = Number.isFinite(rawDays) && rawDays > 0 ? Math.min(Math.floor(rawDays), 7) : 3
  const endDate = addDays(today, remindDays)
  const stats = {
    ok: true, sendMode: 'server', sendPath: 'server', fallback: null, tokenRequests: 0,
    targets: 0, attempted: 0, sent: 0, skipped: 0, skippedNoGrant: 0, failed: 0, refused: 0,
    retryableFailures: 0, failedConfig: 0, failedUser: 0, failedTransient: 0, failedUnknown: 0,
    failureCodes: {}, sentUnrecorded: 0, recordWriteFailures: 0, sentItems: 0, skippedItems: 0,
    failedItems: 0, remindDays, dateRange: { today, endDate }, summaryMode: 'daily', alert: '',
  }
  const store = createStore(db)
  const openid = (getWXContext && getWXContext()?.OPENID) || ''

  let dueItems
  try {
    dueItems = await store.fetchReminderItems(event, today, endDate)
  } catch (error) {
    Object.assign(stats, { ok: false, alert: 'ITEM_QUERY_FAILED', code: 'ITEM_QUERY_FAILED' })
    logger.error(`${ALERT_PREFIX} ITEM_QUERY_FAILED: ${error && error.message}`)
    logger.log(JSON.stringify({ event: 'expiry_reminder_summary', ...stats }))
    return stats
  }

  stats.skippedItems = dueItems.filter((item) => !item._openid || !item._id).length
  const targets = buildReminderTargets(store.getRecipients(dueItems, openid))
  stats.targets = targets.length
  const transport = createTransport({
    appId, appSecret: env.WX_APPSECRET || '', requestJson,
    verifyTarget: (target) => store.verifyBeforeSend(target, today, endDate),
  })
  const miniprogramState = MESSAGE_STATES.includes(event && event.miniprogramState) ? event.miniprogramState : 'formal'

  for (const target of targets) {
    try {
      await processTarget({ target, store, transport, templateId, miniprogramState, today, stats, logger })
    } catch (error) {
      stats.failed += 1
      stats.failureCodes.UNEXPECTED_TARGET_ERROR = (stats.failureCodes.UNEXPECTED_TARGET_ERROR || 0) + 1
      logger.error(`${ALERT_PREFIX} unexpected target error: ${error && error.message}`)
    }
  }

  Object.assign(stats, { sendPath: 'server', fallback: null, tokenRequests: transport.getState().tokenRequests })
  const totalFailures = stats.failed + stats.refused
  stats.ok = totalFailures === 0 && stats.sentUnrecorded === 0
  if (stats.attempted > 0 && stats.sent === 0 && totalFailures > 0 && stats.failedConfig === totalFailures) {
    stats.alert = 'ALL_FAILED_CONFIG'
    logger.error(`${ALERT_PREFIX} ALL_FAILED_CONFIG: ${JSON.stringify(stats.failureCodes)}`)
  } else if (stats.failedConfig > 0) {
    stats.alert = 'CONFIG_FAILURES'
    logger.error(`${ALERT_PREFIX} CONFIG_FAILURES: ${JSON.stringify(stats.failureCodes)}`)
  } else if (stats.sentUnrecorded > 0) {
    stats.alert = 'SENT_BUT_UNRECORDED'
  }
  logger.log(JSON.stringify({ event: 'expiry_reminder_summary', ...stats }))
  return stats
}

module.exports = {
  ALERT_PREFIX,
  addDays,
  buildMessageData,
  buildReminderTargets,
  createTransport,
  resolveSendMode: () => 'server',
  runReminders,
}
