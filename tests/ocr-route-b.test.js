const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const { once } = require('node:events')
const { createRequire } = require('node:module')

const {
  classifyRecognitionFailure,
  sanitizeRecognitionCandidate,
} = require('../utils/recognitionCandidate')
const { extractCandidatePayload } = require('../utils/ocrExtractor')
const {
  applyOcrCandidateToForm,
  buildOcrDateChips,
  classifySelectionError,
} = require('../utils/ocrCapture')
const { buildTc3Headers, createTencentOcrProvider } = require('../backend/ocr/tencent-tc3.cjs')
const {
  createOcrHandler,
  MAX_MONTHLY_LIMIT,
  QUOTA_COLLECTION,
  resolveMonthlyLimit,
} = require('../backend/ocr/handler.cjs')
const {
  createApplication,
  MAX_LIVE_UNSHARED_LIMIT,
  MAX_REVIEW_UNSHARED_LIMIT,
  MAX_UNSHARED_MONTHLY_LIMIT,
  resolveOcrServerConfig,
  verifyDualInstanceOcrConfig,
} = require('../backend/server.cjs')
const { openStore } = require('../backend/sqlite-store.cjs')

const ROOT = path.resolve(__dirname, '..')

// 构造合法最小 PNG 文件头用于后端魔数与体积校验
const MINIMAL_PNG_BASE64 = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
]).toString('base64')

test('继承 Codex 候选安全清洗契约：零 rawText、禁止自动写库、拦截非法日期与多日期冲突', () => {
  const clear = sanitizeRecognitionCandidate({
    fields: {
      name: { value: '鲜牛奶', confidence: 0.96 },
      category: { value: '乳制品', confidence: 0.93 },
      quantity: { value: '2盒', confidence: 0.9 },
      storageLocation: { value: '冷藏区', confidence: 0.91 },
      shelfLifeDays: { value: '7天', confidence: 0.92 },
      productionDate: { value: '2026/11/25', confidence: 0.9 },
      expireDate: { value: '2026-12-02', confidence: 0.94 },
    },
    rawText: '绝不允许透传的原始文本',
  })

  assert.equal(clear.requiresConfirmation, true)
  assert.equal(clear.autoWriteAllowed, false)
  assert.equal(Object.prototype.hasOwnProperty.call(clear, 'rawText'), false)
  assert.equal(clear.fields.name.value, '鲜牛奶')
  assert.equal(clear.fields.quantity.value, 2)
  assert.equal(clear.fields.storageLocation.value, '冷藏')
  assert.equal(clear.fields.shelfLifeDays.value, 7)
  assert.equal(clear.dates.conflict, false)

  // 非法日历（2月31日）直接拒绝
  const invalidCal = sanitizeRecognitionCandidate({
    fields: { name: { value: '豆腐', confidence: 0.9 }, expireDate: { value: '2026-02-31', confidence: 0.95 } },
  })
  assert.equal(invalidCal.dates.expireDate, '')
  assert.ok(invalidCal.warnings.some((w) => w.code === 'date_invalid'))

  // 多到期日冲突或倒置日期：强制置空自动到期日并标记 critical
  const conflict = sanitizeRecognitionCandidate({
    fields: { name: { value: '面包', confidence: 0.9 } },
    dateCandidates: [
      { kind: 'expire', value: '2026-12-01', confidence: 0.9 },
      { kind: 'expire', value: '2026-12-08', confidence: 0.88 },
    ],
  })
  assert.equal(conflict.dates.conflict, true)
  assert.equal(conflict.dates.expireDate, '')
  assert.equal(conflict.attentionLevel, 'critical')

  assert.equal(classifyRecognitionFailure({ errMsg: 'chooseMedia:fail cancel' }).cancelled, true)
  assert.equal(classifyRecognitionFailure({ code: 'QUOTA_MONTHLY_EXHAUSTED' }).code, 'quota_exhausted')
})

test('484 词库联动与中文包装增强：跳过配料表干扰词、跨行继承日期标签、换算中文保质期月数', () => {
  const payload = extractCandidatePayload(
    [
      { text: '配料：生牛乳、白砂糖、草莓果酱、保加利亚乳杆菌', confidence: 0.98 },
      { text: '光明如实低温酸奶', confidence: 0.96 },
      { text: '内装：3盒', confidence: 0.92 },
      { text: '生产日期（见盒盖）', confidence: 0.94 },
      { text: '20261120', confidence: 0.91 },
      { text: '保质期：6个月', confidence: 0.95 },
    ],
    { today: '2026-11-26' },
  )

  assert.equal(payload.fields.name.value, '酸奶')
  assert.equal(payload.fields.category.value, '乳制品')
  assert.equal(payload.fields.quantity.value, '3')
  assert.equal(payload.fields.shelfLifeDays.value, 180)
  assert.deepEqual(payload.dateCandidates, [
    { kind: 'production', value: '2026-11-20', confidence: 0.91 },
  ])

  // 无前缀单独喷码 + 保质期汉字月数（「十二个月」）自动归为生产日推算
  const snackPayload = extractCandidatePayload(
    [
      { text: '哈尔滨风味速冻水饺', confidence: 0.95 },
      { text: '2026/10/15', confidence: 0.89 },
      { text: '保质期：十二个月', confidence: 0.93 },
    ],
    { today: '2026-11-26' },
  )
  assert.equal(snackPayload.fields.name.value, '速冻水饺')
  assert.equal(snackPayload.fields.storageLocation.value, '冷冻')
  assert.equal(snackPayload.fields.shelfLifeDays.value, 360)
  assert.equal(snackPayload.dateCandidates[0].kind, 'production')
})

test('零依赖腾讯云 TC3-HMAC-SHA256 签名确定性与欠费/额度耗尽错误映射', async () => {
  const headers = buildTc3Headers({
    secretId: 'AKID_TEST_EXAMPLE',
    secretKey: 'SECRET_KEY_TEST_EXAMPLE',
    payloadString: '{"ImageBase64":"AAAA"}',
    timestampSeconds: 1764158400,
    host: 'ocr.tencentcloudapi.com',
    service: 'ocr',
    action: 'GeneralBasicOCR',
    version: '2018-11-19',
    region: 'ap-guangzhou',
  })

  assert.match(
    headers.Authorization,
    /^TC3-HMAC-SHA256 Credential=AKID_TEST_EXAMPLE\/2025-11-26\/ocr\/tc3_request, SignedHeaders=content-type;host;x-tc-action, Signature=[0-9a-f]{64}$/,
  )
  assert.equal(headers['X-TC-Action'], 'GeneralBasicOCR')
  assert.equal(headers['X-TC-Version'], '2018-11-19')

  const provider = createTencentOcrProvider({
    secretId: 'AKID_TEST',
    secretKey: 'KEY_TEST',
    fetchImpl: async () => ({
      json: async () => ({
        Response: {
          Error: { Code: 'ResourceUnavailable.InArrears', Message: 'Free pack exhausted' },
        },
      }),
    }),
  })

  await assert.rejects(
    provider.recognize({ imageBase64: MINIMAL_PNG_BASE64 }),
    { code: 'PROVIDER_QUOTA_EXHAUSTED' },
  )
})

test('VPS /fridge-api/v2/ocr 接口：鉴权、闸门、单人日限、月度硬上限、InArrears 熔断与零敏感落盘', async (t) => {
  const store = openStore(':memory:')
  let upstreamCalls = 0
  let forceExhausted = false

  const mockProvider = {
    isConfigured: true,
    async recognize() {
      upstreamCalls += 1
      if (forceExhausted) {
        const err = new Error('PROVIDER_QUOTA_EXHAUSTED')
        err.code = 'PROVIDER_QUOTA_EXHAUSTED'
        throw err
      }
      return {
        provider: 'tencent-general-basic',
        lineCount: 2,
        latencyMs: 12,
        detections: [
          { text: '鲜牛奶', confidence: 0.96 },
          { text: '保质期至 2026-12-03', confidence: 0.94 },
        ],
      }
    },
  }

  const server = createApplication(
    store,
    async (code) => code,
    'test-session-secret-32-character-min',
    {
      ocr: {
        enabled: true,
        provider: mockProvider,
        monthlyLimit: 3,
        dailyUserLimit: 2,
        now: () => new Date('2026-11-26T12:00:00+08:00'),
      },
    },
  )
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    server.closeAllConnections()
    await new Promise((r) => server.close(r))
    store.close()
  })

  const base = `http://127.0.0.1:${server.address().port}/fridge-api/v2`

  // 1) 未登录请求必须返回 401
  const unauth = await fetch(`${base}/ocr`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'extractFoodCandidates', imageBase64: MINIMAL_PNG_BASE64 }),
  })
  assert.equal(unauth.status, 401)

  async function loginAs(code) {
    const res = await fetch(`${base}/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code }),
    })
    return (await res.json()).data.token
  }

  const tokenA = await loginAs('user-alpha-0001')
  const tokenB = await loginAs('user-bravo-0002')

  async function callOcr(token, imageBase64 = MINIMAL_PNG_BASE64) {
    const res = await fetch(`${base}/ocr`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ action: 'extractFoodCandidates', imageBase64 }),
    })
    return res.json()
  }

  // 2) 非图片魔数在进入计数和上游前直接拒绝，不扣额度
  const badImg = await callOcr(tokenA, Buffer.from('not-an-image-at-all-123456').toString('base64'))
  assert.equal(badImg.ok, false)
  assert.equal(badImg.error, 'INVALID_IMAGE')
  assert.equal(upstreamCalls, 0)

  // 3) 用户 A 连续成功 2 次，第 3 次触发单人日限 (dailyUserLimit = 2)
  const ok1 = await callOcr(tokenA)
  assert.equal(ok1.ok, true)
  assert.equal(ok1.data.fields.name.value, '鲜牛奶')
  assert.equal(ok1.data.dates.expireDate, '2026-12-03')
  assert.equal(ok1.data.rawText, undefined)

  const ok2 = await callOcr(tokenA)
  assert.equal(ok2.ok, true)

  const hitDaily = await callOcr(tokenA)
  assert.equal(hitDaily.ok, false)
  assert.equal(hitDaily.error, 'QUOTA_DAILY_EXHAUSTED')
  assert.equal(upstreamCalls, 2)

  // 4) 用户 B 发起第 3 次（达到全局月度上限 monthlyLimit = 3），且模拟上游返回 InArrears 自动熔断
  forceExhausted = true
  const hitUpstreamExhaust = await callOcr(tokenB)
  assert.equal(hitUpstreamExhaust.ok, false)
  assert.equal(hitUpstreamExhaust.error, 'QUOTA_MONTHLY_EXHAUSTED')

  // 5) 后续请求在本地 SQLite 直接熔断拦截，不再请求腾讯云
  forceExhausted = false
  const shortCircuited = await callOcr(tokenB)
  assert.equal(shortCircuited.ok, false)
  assert.equal(shortCircuited.error, 'QUOTA_MONTHLY_EXHAUSTED')
  assert.equal(upstreamCalls, 3)

  // 6) SQLite 数据库内绝不保存任何图片数据、OCR 原文或明文 openid
  const quotaDocs = store.collection(QUOTA_COLLECTION).get().data
  const serialized = JSON.stringify(quotaDocs)
  assert.doesNotMatch(serialized, /user-alpha-0001|user-bravo-0002|鲜牛奶|MINIMAL_PNG/)
})

test('添加页内嵌拍包装流程：预填名称/到期日、双喷码日期胶囊一键落位、取消选图零报错', async () => {
  const filename = path.join(ROOT, 'pkg-add/item-form/item-form.js')
  const actualRequire = createRequire(filename)
  const flush = async () => { for (let i = 0; i < 15; i += 1) await Promise.resolve() }

  let mockOcrResponse = null
  let chooseMediaImpl = async () => ({
    tempFiles: [{ tempFilePath: '/tmp/mock-pack.jpg', size: 42000 }],
  })
  let definition

  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    Page(page) { definition = page },
    require(name) {
      if (name === '../../services/ocrService') {
        return {
          getOcrCapability: async () => ({
            enabled: true,
            configured: true,
            monthlyExhausted: false,
            dailyExhausted: false,
            dailyRemaining: 15,
          }),
          recognizePackageImage: async () => mockOcrResponse,
        }
      }
      if (name === '../../services/itemService') {
        return { createItem: async () => ({ _id: 'new-1' }) }
      }
      if (name === '../../services/reminderService') {
        return { requestAndRecordSubscribeMessage: async () => {} }
      }
      return actualRequire(name)
    },
    wx: {
      getStorageSync: () => [],
      setStorageSync() {},
      setNavigationBarTitle() {},
      showToast() {},
      showLoading() {},
      hideLoading() {},
      vibrateShort() {},
      getPrivacySetting: ({ success }) => success({ needAuthorization: false }),
      chooseMedia: (opts) => chooseMediaImpl(opts),
    },
    setTimeout() { return 1 },
    clearTimeout() {},
  })

  const page = {
    ...definition,
    data: JSON.parse(JSON.stringify(definition.data)),
    setData(patch) { Object.assign(this.data, patch) },
  }
  page.onLoad({ storageLocation: encodeURIComponent('冷藏'), smartRecommend: '1' })
  await flush()

  // 1) 扫描含双未知日期的包装：名称预填，日期冲突展开一键双填胶囊
  mockOcrResponse = sanitizeRecognitionCandidate({
    fields: {
      name: { value: '三文鱼', confidence: 0.95 },
      category: { value: '水产', confidence: 0.95 },
      storageLocation: { value: '变温', confidence: 0.95 },
    },
    dateCandidates: [
      { kind: 'unknown', value: '2026-11-26', confidence: 0.91 },
      { kind: 'unknown', value: '2026-11-28', confidence: 0.90 },
    ],
  })

  await page.handleOcrScanTap()
  await flush()

  assert.equal(page.data.ocrRecognizing, false)
  assert.equal(page.data.form.name, '三文鱼')
  assert.equal(page.data.form.category, '水产')
  assert.equal(page.data.form.storageLocation, '冷藏', '从指定分区进入时保留用户预设分区并触发推荐条')
  assert.equal(page.data.showLocationRecommend, true)
  assert.ok(page.data.ocrDateChips.length >= 3, '双喷码日期应展开快捷点选胶囊')
  assert.equal(page.data.ocrDateChips[0].action, 'pair')

  // 点击第 1 个组合胶囊：一键填入生产日 + 到期日并切换至 expire 模式
  page.handleOcrDateChipTap({ currentTarget: { dataset: { index: 0 } } })
  assert.equal(page.data.dateMode, 'expire')
  assert.equal(page.data.form.productionDate, '2026-11-26')
  assert.equal(page.data.form.expireDate, '2026-11-28')
  assert.equal(page.data.ocrDateChips.length, 0)

  // 2) 用户打开相机/相册后直接点取消：不弹红字错误、不丢失刚才填好的字段
  const prevBanner = page.data.ocrBanner
  chooseMediaImpl = async () => {
    const err = new Error('chooseMedia:fail cancel')
    err.errMsg = 'chooseMedia:fail cancel'
    throw err
  }
  await page.handleOcrScanTap()
  await flush()
  assert.equal(page.data.form.name, '三文鱼')
  assert.deepEqual(page.data.ocrBanner, prevBanner)
})

test('applyOcrCandidateToForm：生产日 + 保质期天数自动切回 production 模式推算到期日', () => {
  const review = sanitizeRecognitionCandidate({
    fields: {
      name: { value: '速冻水饺', confidence: 0.96 },
      category: { value: '速冻', confidence: 0.96 },
      storageLocation: { value: '冷冻', confidence: 0.96 },
      shelfLifeDays: { value: 120, confidence: 0.93 },
      productionDate: { value: '2026-11-01', confidence: 0.92 },
    },
  })

  const next = applyOcrCandidateToForm(
    {
      name: '',
      category: '其他',
      quantityTracked: false,
      quantity: 1,
      productionDate: '',
      shelfLifeDays: '',
      expireDate: '',
      storageLocation: '冷藏',
      note: '',
      source: 'manual',
    },
    review,
    { today: '2026-11-26', hasPresetStorageLocation: false },
  )

  assert.equal(next.dateMode, 'production')
  assert.equal(next.form.productionDate, '2026-11-01')
  assert.equal(next.form.shelfLifeDays, '120')
  assert.equal(next.form.expireDate, '2027-03-01')
  assert.equal(next.form.storageLocation, '冷冻')
})

test('OCR 能力探针 getCapability 不扣额度，且仅 PROVIDER_AUTH_FAILED 回退个人日限而不回退月度硬计数', async (t) => {
  const store = openStore(':memory:')
  let nextErrorCode = ''
  const mockProvider = {
    isConfigured: true,
    async recognize() {
      if (nextErrorCode) {
        const err = new Error(nextErrorCode)
        err.code = nextErrorCode
        throw err
      }
      return {
        provider: 'tencent-general-basic',
        detections: [{ text: '鲜牛奶', confidence: 0.95 }],
      }
    },
  }

  const server = createApplication(
    store,
    async (code) => code,
    'test-session-secret-32-character-min',
    {
      ocr: {
        enabled: true,
        provider: mockProvider,
        monthlyLimit: 5,
        dailyUserLimit: 2,
        now: () => new Date('2026-11-26T12:00:00+08:00'),
      },
    },
  )
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    server.closeAllConnections()
    await new Promise((r) => server.close(r))
    store.close()
  })

  const base = `http://127.0.0.1:${server.address().port}/fridge-api/v2`
  const sessionRes = await fetch(`${base}/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: 'probe-user-0001' }),
  })
  const token = (await sessionRes.json()).data.token
  const postOcr = async (body) => {
    const res = await fetch(`${base}/ocr`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    })
    return res.json()
  }

  // 1) 连续两次 getCapability 均只读不扣额度
  const cap1 = await postOcr({ action: 'getCapability' })
  const cap2 = await postOcr({ action: 'getCapability' })
  assert.deepEqual(cap1, {
    ok: true,
    data: {
      enabled: true,
      configured: true,
      monthlyExhausted: false,
      dailyExhausted: false,
      dailyRemaining: 2,
    },
  })
  assert.deepEqual(cap2, cap1)

  // 2) PROVIDER_AUTH_FAILED 回退当日个人次数（不回退月度 850 硬计数）
  nextErrorCode = 'PROVIDER_AUTH_FAILED'
  const authFail = await postOcr({ action: 'extractFoodCandidates', imageBase64: MINIMAL_PNG_BASE64 })
  assert.equal(authFail.ok, false)
  assert.equal(authFail.error, 'RECOGNITION_FAILED')
  const capAfterAuthFail = await postOcr({ action: 'getCapability' })
  assert.equal(capAfterAuthFail.data.dailyRemaining, 2, '鉴权失败应退回当日个人次数')
  const monthDocAfterAuth = store.collection(QUOTA_COLLECTION).doc('monthly:2026-11').get().data
  assert.equal(monthDocAfterAuth.used, 1, '月度硬计数绝不回退')

  // 3) PROVIDER_TIMEOUT 严禁退回当日次数或月度次数
  nextErrorCode = 'PROVIDER_TIMEOUT'
  const timeoutFail = await postOcr({ action: 'extractFoodCandidates', imageBase64: MINIMAL_PNG_BASE64 })
  assert.equal(timeoutFail.ok, false)
  assert.equal(timeoutFail.error, 'PROVIDER_TIMEOUT')
  const capAfterTimeout = await postOcr({ action: 'getCapability' })
  assert.equal(capAfterTimeout.data.dailyRemaining, 1, '超时绝不退回当日次数')
  assert.equal(store.collection(QUOTA_COLLECTION).doc('monthly:2026-11').get().data.used, 2)
})

test('ocrService：getOcrCapability 兼容旧后端降级 + recognizePackageImage 三档阶梯二次压缩', async (t) => {
  const backendPath = require.resolve('../services/backendService')
  const ocrServicePath = require.resolve('../services/ocrService')
  t.after(() => {
    delete require.cache[backendPath]
    delete require.cache[ocrServicePath]
  })

  const REVIEW_URL = 'https://fridge.playgamelab.cn/fridge-review/v2'
  const RELEASE_URL = 'https://fridge.playgamelab.cn/fridge-api/v2'
  let isReviewEnv = true
  let capHandler = async () => ({
    enabled: false,
    configured: true,
    monthlyExhausted: false,
    dailyExhausted: false,
    dailyRemaining: 10,
  })
  const sentImages = []

  delete require.cache[backendPath]
  delete require.cache[ocrServicePath]
  require.cache[backendPath] = {
    id: backendPath,
    filename: backendPath,
    loaded: true,
    exports: {
      REVIEW_BASE_URL: REVIEW_URL,
      RELEASE_BASE_URL: RELEASE_URL,
      getBaseUrl: () => (isReviewEnv ? REVIEW_URL : RELEASE_URL),
      isReviewEnvironment: () => isReviewEnv,
      ocrCapability: () => capHandler(),
      ocr: async ({ imageBase64 }) => {
        sentImages.push(imageBase64)
        return { ok: true }
      },
    },
  }
  const ocrService = require('../services/ocrService')

  // 明确能力状态原样返回（不信任响应体自报 legacyServer）
  capHandler = async () => ({
    enabled: false,
    configured: true,
    monthlyExhausted: false,
    dailyExhausted: false,
    dailyRemaining: 10,
    legacyServer: true,
  })
  const exact = await ocrService.getOcrCapability()
  assert.equal(exact.enabled, false)
  assert.equal(exact.dailyRemaining, 10)
  assert.equal(exact.legacyServer, undefined)

  // R3-P1-3 & R4-P1-2：仅审核 baseUrl + /ocr getCapability + HTTP 200 + ok: false + INVALID_ACTION 兼容旧审核库 legacyServer: true
  isReviewEnv = true
  capHandler = async () => {
    const err = new Error('操作无效')
    err.code = 'INVALID_ACTION'
    err.statusCode = 200
    err.baseUrl = REVIEW_URL
    err.requestPath = '/ocr'
    err.requestAction = 'getCapability'
    err.responseOk = false
    throw err
  }
  const compat = await ocrService.getOcrCapability()
  assert.deepEqual(compat, {
    enabled: true,
    configured: true,
    monthlyExhausted: false,
    dailyExhausted: false,
    dailyRemaining: null,
    legacyServer: true,
  })

  // /session 返回 200 ok:false INVALID_ACTION 绝不进入旧审核兼容态
  capHandler = async () => {
    const err = new Error('操作无效')
    err.code = 'INVALID_ACTION'
    err.statusCode = 200
    err.baseUrl = REVIEW_URL
    err.requestPath = '/session'
    err.requestAction = ''
    err.responseOk = false
    throw err
  }
  assert.equal((await ocrService.getOcrCapability()).unavailable, true)
  assert.equal((await ocrService.getOcrCapability()).enabled, false)

  // /ocr 缺少明确 ok: false 的畸形错误对象绝不进入旧审核兼容态
  capHandler = async () => {
    const err = new Error('操作无效')
    err.code = 'INVALID_ACTION'
    err.statusCode = 200
    err.baseUrl = REVIEW_URL
    err.requestPath = '/ocr'
    err.requestAction = 'getCapability'
    throw err
  }
  assert.equal((await ocrService.getOcrCapability()).unavailable, true)
  assert.equal((await ocrService.getOcrCapability()).enabled, false)

  // HTTP 404 带 INVALID_ACTION 绝不放行
  capHandler = async () => {
    const err = new Error('操作无效')
    err.code = 'INVALID_ACTION'
    err.statusCode = 404
    err.baseUrl = REVIEW_URL
    err.requestPath = '/ocr'
    err.requestAction = 'getCapability'
    err.responseOk = false
    throw err
  }
  assert.equal((await ocrService.getOcrCapability()).unavailable, true)
  assert.equal((await ocrService.getOcrCapability()).enabled, false)

  // release 环境下即使 HTTP 200 ok:false INVALID_ACTION 也绝不放行
  isReviewEnv = false
  capHandler = async () => {
    const err = new Error('操作无效')
    err.code = 'INVALID_ACTION'
    err.statusCode = 200
    err.baseUrl = RELEASE_URL
    err.requestPath = '/ocr'
    err.requestAction = 'getCapability'
    err.responseOk = false
    throw err
  }
  assert.equal((await ocrService.getOcrCapability()).unavailable, true)
  assert.equal((await ocrService.getOcrCapability()).enabled, false)

  // 缺额度布尔字段的成功响应一律判定 unavailable
  isReviewEnv = true
  capHandler = async () => ({ enabled: true, configured: true })
  assert.equal((await ocrService.getOcrCapability()).unavailable, true)
  assert.equal((await ocrService.getOcrCapability()).enabled, false)

  // 404 / 网络失败 / 格式异常一律返回 unavailable: true 且 enabled: false，绝不盲目放行选图
  capHandler = async () => {
    const err = new Error('not found')
    err.code = 'NOT_FOUND'
    err.statusCode = 404
    throw err
  }
  assert.deepEqual(await ocrService.getOcrCapability(), {
    enabled: false,
    configured: false,
    monthlyExhausted: false,
    dailyExhausted: false,
    dailyRemaining: null,
    unavailable: true,
  })

  capHandler = async () => { throw new Error('network failed') }
  assert.equal((await ocrService.getOcrCapability()).unavailable, true)
  assert.equal((await ocrService.getOcrCapability()).enabled, false)

  capHandler = async () => ({ unexpected: true })
  assert.equal((await ocrService.getOcrCapability()).unavailable, true)
  assert.equal((await ocrService.getOcrCapability()).enabled, false)

  // 阶梯压缩：1280@72 超 380KB -> 960@50 超 380KB -> 800@38 合格
  const tooLargeBase64 = 'A'.repeat(560 * 1024)
  const smallBase64 = 'B'.repeat(40 * 1024)
  const compressCalls = []
  const createWxStub = (sizeByPath) => ({
    compressImage({ src, quality, compressedWidth, success }) {
      compressCalls.push({ src, quality, compressedWidth })
      success({ tempFilePath: `${src}#${compressedWidth}x${quality}` })
    },
    getFileSystemManager() {
      return {
        readFile({ filePath, success }) {
          success({ data: sizeByPath[filePath] || tooLargeBase64 })
        },
      }
    },
  })

  await ocrService.recognizePackageImage('/tmp/big.jpg', {
    wxApi: createWxStub({
      '/tmp/big.jpg#1280x72': tooLargeBase64,
      '/tmp/big.jpg#960x50': tooLargeBase64,
      '/tmp/big.jpg#800x38': smallBase64,
    }),
  })
  assert.deepEqual(compressCalls, [
    { src: '/tmp/big.jpg', quality: 72, compressedWidth: 1280 },
    { src: '/tmp/big.jpg', quality: 50, compressedWidth: 960 },
    { src: '/tmp/big.jpg', quality: 38, compressedWidth: 800 },
  ])
  assert.equal(sentImages.length, 1)
  assert.equal(sentImages[0], smallBase64)

  // 三档全部仍超 380KB 才报 IMAGE_TOO_LARGE
  await assert.rejects(
    ocrService.recognizePackageImage('/tmp/huge.jpg', { wxApi: createWxStub({}) }),
    { code: 'IMAGE_TOO_LARGE' },
  )
})

test('ocrCapture：跨年日期胶囊显示完整年份、保护手填字段、仅保质期不伪造生产日、隐私提示人话化', () => {
  // 1) 同年显示 MM-DD，跨年或非当年显示 YYYY-MM-DD
  const sameYearChips = buildOcrDateChips(
    {
      dates: {
        candidates: [
          { value: '2026-11-20' },
          { value: '2026-12-01' },
        ],
      },
    },
    { today: '2026-11-26' },
  )
  assert.equal(sameYearChips[0].label, '采用 11-20 生产 · 12-01 到期')

  const crossYearChips = buildOcrDateChips(
    {
      dates: {
        candidates: [
          { value: '2026-12-20' },
          { value: '2027-01-10' },
        ],
      },
    },
    { today: '2026-11-26' },
  )
  assert.equal(crossYearChips[0].label, '采用 2026-12-20 生产 · 2027-01-10 到期')
  assert.equal(crossYearChips[1].label, '2026-12-20 设为到期日')

  const nextYearOnlyChips = buildOcrDateChips(
    { dates: { candidates: [{ value: '2027-03-01' }] } },
    { today: '2026-11-26' },
  )
  assert.equal(nextYearOnlyChips[0].label, '2027-03-01 设为到期日')

  // 2) 手填字段保护：不覆盖手填品名/品类/分区/数量/日期/日期模式
  const review = sanitizeRecognitionCandidate({
    fields: {
      name: { value: '酸奶', confidence: 0.95 },
      category: { value: '乳制品', confidence: 0.95 },
      storageLocation: { value: '冷冻', confidence: 0.95 },
      quantity: { value: 4, confidence: 0.92 },
      expireDate: { value: '2026-12-10', confidence: 0.94 },
    },
  })
  const protectedResult = applyOcrCandidateToForm(
    {
      name: '手填有机奶',
      category: '饮品',
      quantityTracked: true,
      quantity: 2,
      productionDate: '2026-11-20',
      shelfLifeDays: '10',
      expireDate: '2026-11-30',
      storageLocation: '冷藏',
      note: '',
      source: 'manual',
    },
    review,
    {
      today: '2026-11-26',
      dateMode: 'production',
      manualFields: {
        name: true,
        category: true,
        storageLocation: true,
        quantity: true,
        dateMode: true,
        productionDate: true,
        shelfLifeDays: true,
        expireDate: true,
      },
    },
  )
  assert.equal(protectedResult.form.name, '手填有机奶')
  assert.equal(protectedResult.form.category, '饮品')
  assert.equal(protectedResult.form.storageLocation, '冷藏')
  assert.equal(protectedResult.form.quantity, 2)
  assert.equal(protectedResult.dateMode, 'production')
  assert.equal(protectedResult.form.expireDate, '2026-11-30')
  assert.ok(protectedResult.skippedFields.includes('name'))
  assert.ok(protectedResult.skippedFields.includes('category'))
  assert.ok(protectedResult.skippedFields.includes('storageLocation'))
  assert.ok(protectedResult.skippedFields.includes('quantity'))
  assert.ok(protectedResult.skippedFields.includes('dateMode'))

  // 3) 仅识别到保质期天数（无生产日与到期日）：绝不偷偷把空 productionDate 填成 today 或伪造 expireDate
  const shelfOnlyReview = sanitizeRecognitionCandidate({
    fields: {
      name: { value: '挂面', confidence: 0.92 },
      shelfLifeDays: { value: 180, confidence: 0.93 },
    },
  })
  const shelfOnlyResult = applyOcrCandidateToForm(
    {
      name: '',
      category: '其他',
      quantityTracked: false,
      quantity: 1,
      productionDate: '',
      shelfLifeDays: '',
      expireDate: '',
      storageLocation: '冷藏',
      note: '',
      source: 'manual',
    },
    shelfOnlyReview,
    { today: '2026-11-26' },
  )
  assert.equal(shelfOnlyResult.form.shelfLifeDays, '180')
  assert.equal(shelfOnlyResult.form.productionDate, '')
  assert.equal(shelfOnlyResult.form.expireDate, '')
  assert.equal(shelfOnlyResult.awaitingProductionDate, true)
  assert.ok(shelfOnlyResult.appliedFields.includes('shelfLifeDays'))
  assert.equal(shelfOnlyResult.ocrBanner.tone, 'warn')
  assert.match(shelfOnlyResult.ocrBanner.text, /已识别保质期 180 天，请点选包装上的生产日期/)

  // 4) 重拍覆盖上轮 OCR 字段（options.ocrAppliedFields），但绝不覆盖用户真手填字段
  const scan1Review = sanitizeRecognitionCandidate({
    fields: {
      name: { value: '鲜牛奶', confidence: 0.95 },
      category: { value: '乳制品', confidence: 0.95 },
      storageLocation: { value: '冷藏', confidence: 0.95 },
      expireDate: { value: '2026-12-03', confidence: 0.95 },
    },
  })
  const afterScan1 = applyOcrCandidateToForm(
    {
      name: '',
      category: '其他',
      quantityTracked: false,
      quantity: 1,
      productionDate: '2026-11-26',
      shelfLifeDays: '',
      expireDate: '',
      storageLocation: '冷藏',
      note: '',
      source: 'manual',
    },
    scan1Review,
    { today: '2026-11-26' },
  )
  assert.ok(afterScan1.appliedFields.includes('name'))
  assert.ok(afterScan1.appliedFields.includes('category'))
  assert.ok(afterScan1.appliedFields.includes('expireDate'))
  assert.ok(afterScan1.appliedFields.includes('dateMode'))

  // 用户在重拍前手改了 category（从 ocrAppliedFields 移出，保持 manualFields.category = true）
  const ocrAppliedAfterEdit = afterScan1.appliedFields.filter((f) => f !== 'category')
  const scan2Review = sanitizeRecognitionCandidate({
    fields: {
      name: { value: '希腊酸奶', confidence: 0.95 },
      category: { value: '速冻', confidence: 0.95 },
      storageLocation: { value: '冷冻', confidence: 0.95 },
      productionDate: { value: '2026-11-20', confidence: 0.94 },
      shelfLifeDays: { value: 14, confidence: 0.94 },
    },
  })
  const afterScan2 = applyOcrCandidateToForm(
    { ...afterScan1.form, category: '饮品' },
    scan2Review,
    {
      today: '2026-11-26',
      dateMode: afterScan1.dateMode,
      expireModeDate: afterScan1.expireModeDate,
      manualFields: { ...afterScan1.manualFields, category: true },
      ocrAppliedFields: ocrAppliedAfterEdit,
    },
  )
  assert.equal(afterScan2.form.name, '希腊酸奶', '上轮 OCR 填入的品名重拍时应可被新照片覆盖')
  assert.equal(afterScan2.form.storageLocation, '冷冻', '上轮 OCR 填入的分区重拍时应可被覆盖')
  assert.equal(afterScan2.form.category, '饮品', '用户手改的品类绝不能被重拍覆盖')
  assert.equal(afterScan2.dateMode, 'production', '上轮 OCR 切换的日期模式应可随新照片切换')
  assert.equal(afterScan2.form.productionDate, '2026-11-20')
  assert.equal(afterScan2.form.shelfLifeDays, '14')
  assert.equal(afterScan2.form.expireDate, '2026-12-04')
  assert.ok(afterScan2.skippedFields.includes('category'))

  // 5) 隐私未授权错误改写为人话并标记 needsPrivacyAuth: true
  const privacyErr = classifySelectionError({ errMsg: 'chooseMedia:fail privacy permission is not authorized' })
  assert.equal(privacyErr.cancelled, false)
  assert.equal(privacyErr.needsPrivacyAuth, true)
  assert.equal(privacyErr.message, '尚未同意隐私指引，请先同意后再拍照，或直接手动填写')
})

test('P0-C：OCR 月限强制钳位 850、校验正整数、支持双实例共享 ocrQuotaStore', async (t) => {
  assert.equal(MAX_MONTHLY_LIMIT, 850)
  assert.equal(resolveMonthlyLimit(900), 850)
  assert.equal(resolveMonthlyLimit('1200'), 850)
  assert.equal(resolveMonthlyLimit(150), 150)
  assert.equal(resolveMonthlyLimit(undefined), 850)
  for (const invalid of [0, -1, 1.5, 'abc', '0']) {
    assert.throws(() => resolveMonthlyLimit(invalid), RangeError)
  }

  // 配置 900 且已用 850 时，探针与识别均必须立即阻断
  const store = openStore(':memory:')
  t.after(() => store.close())
  store.collection(QUOTA_COLLECTION).doc('monthly:2026-11').set({
    data: { month: '2026-11', used: 850, exhausted: false },
  })
  const mockProvider = {
    isConfigured: true,
    async recognize() {
      return { detections: [{ text: '鲜牛奶', confidence: 0.95 }] }
    },
  }
  const clampedHandler = createOcrHandler(store, {
    enabled: true,
    monthlyLimit: 900,
    dailyUserLimit: 15,
    provider: mockProvider,
    now: () => new Date('2026-11-26T12:00:00+08:00'),
  })
  const cap = await clampedHandler('user-1', { action: 'getCapability' })
  assert.equal(cap.data.monthlyExhausted, true)
  const blocked = await clampedHandler('user-1', {
    action: 'extractFoodCandidates',
    imageBase64: MINIMAL_PNG_BASE64,
  })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.error, 'QUOTA_MONTHLY_EXHAUSTED')

  // 双实例共享 ocrQuotaStore：审核与生产业务库隔离，但共用月度额度上限
  const reviewStore = openStore(':memory:')
  const liveStore = openStore(':memory:')
  const sharedQuotaStore = openStore(':memory:')
  t.after(() => {
    reviewStore.close()
    liveStore.close()
    sharedQuotaStore.close()
  })
  const reviewOcr = createOcrHandler(sharedQuotaStore, {
    enabled: true,
    monthlyLimit: 2,
    provider: mockProvider,
    now: () => new Date('2026-11-26T12:00:00+08:00'),
  })
  const liveOcr = createOcrHandler(sharedQuotaStore, {
    enabled: true,
    monthlyLimit: 2,
    provider: mockProvider,
    now: () => new Date('2026-11-26T12:00:00+08:00'),
  })
  assert.equal(
    (await reviewOcr('u-review', { action: 'extractFoodCandidates', imageBase64: MINIMAL_PNG_BASE64 })).ok,
    true,
  )
  assert.equal(
    (await liveOcr('u-live', { action: 'extractFoodCandidates', imageBase64: MINIMAL_PNG_BASE64 })).ok,
    true,
  )
  const third = await liveOcr('u-live', {
    action: 'extractFoodCandidates',
    imageBase64: MINIMAL_PNG_BASE64,
  })
  assert.equal(third.ok, false)
  assert.equal(third.error, 'QUOTA_MONTHLY_EXHAUSTED')
  assert.equal(reviewStore.collection(QUOTA_COLLECTION).get().data.length, 0)
  assert.equal(liveStore.collection(QUOTA_COLLECTION).get().data.length, 0)
})

test('P1-B：ocrExtractor 同行双日期严格按标签与日期位置归类，不互换倒置标签', () => {
  // 生产日晚于到期日（倒置冲突）：绝不能排序互换，应保留真实标签交由 sanitizeRecognitionCandidate 判冲突
  const invertedPayload = extractCandidatePayload(
    [{ text: '生产日期 2026-12-10 保质期至 2026-11-20', confidence: 0.94 }],
    { today: '2026-11-26' },
  )
  assert.deepEqual(invertedPayload.dateCandidates, [
    { kind: 'production', value: '2026-12-10', confidence: 0.94 },
    { kind: 'expire', value: '2026-11-20', confidence: 0.94 },
  ])
  const sanitizedConflict = sanitizeRecognitionCandidate(invertedPayload)
  assert.equal(sanitizedConflict.dates.conflict, true)
  assert.ok(sanitizedConflict.dates.conflictCodes.includes('date_order_conflict'))

  // 到期标签在前、生产标签在后：按文字中先后位置正确对应
  const expireFirstPayload = extractCandidatePayload(
    [{ text: '保质期至 2026-12-10 生产日期 2026-11-20', confidence: 0.93 }],
    { today: '2026-11-26' },
  )
  assert.deepEqual(expireFirstPayload.dateCandidates, [
    { kind: 'expire', value: '2026-12-10', confidence: 0.93 },
    { kind: 'production', value: '2026-11-20', confidence: 0.93 },
  ])
  const sanitizedNormal = sanitizeRecognitionCandidate(expireFirstPayload)
  assert.equal(sanitizedNormal.dates.conflict, false)
  assert.equal(sanitizedNormal.dates.productionDate, '2026-11-20')
  assert.equal(sanitizedNormal.dates.expireDate, '2026-12-10')

  // R2-P1-2：「过期日期」关键词同样被识别为 expire，倒置冲突时不生成重排交换后的假 pair 胶囊
  const guoqiInverted = extractCandidatePayload(
    [{ text: '生产日期 2026-12-10 过期日期 2026-11-20', confidence: 0.94 }],
    { today: '2026-11-26' },
  )
  assert.deepEqual(guoqiInverted.dateCandidates, [
    { kind: 'production', value: '2026-12-10', confidence: 0.94 },
    { kind: 'expire', value: '2026-11-20', confidence: 0.94 },
  ])
  const conflictReview = sanitizeRecognitionCandidate(guoqiInverted)
  assert.equal(conflictReview.dates.conflict, true)
  const conflictChips = buildOcrDateChips(conflictReview, { today: '2026-11-26' })
  assert.ok(conflictChips.length > 0)
  assert.equal(conflictChips.some((c) => c.action === 'pair'), false, '日期倒置冲突绝不生成重排交换后的 pair 胶囊')
  assert.match(conflictChips[0].label, /原识别生产日 12-10/)
  assert.ok(conflictChips.some((c) => /原识别到期日 11-20/.test(c.label)))

  // R2-P1-1：用户手填了生产日 + 保质期，再扫到不一致的过期日时不切模式、不丢保质期，改放候选胶囊供点选
  const conflictingExpireReview = sanitizeRecognitionCandidate({
    fields: {
      name: { value: '鲜牛奶', confidence: 0.95 },
      expireDate: { value: '2026-12-20', confidence: 0.95 },
    },
  })
  const preservedManualDates = applyOcrCandidateToForm(
    {
      name: '',
      category: '其他',
      quantityTracked: false,
      quantity: 1,
      productionDate: '2026-11-20',
      shelfLifeDays: '7',
      expireDate: '2026-11-27',
      storageLocation: '冷藏',
      note: '',
      source: 'manual',
    },
    conflictingExpireReview,
    {
      today: '2026-11-26',
      dateMode: 'production',
      manualFields: { productionDate: true, shelfLifeDays: true },
    },
  )
  assert.equal(preservedManualDates.dateMode, 'production')
  assert.equal(preservedManualDates.form.productionDate, '2026-11-20')
  assert.equal(preservedManualDates.form.shelfLifeDays, '7')
  assert.equal(preservedManualDates.form.expireDate, '2026-11-27')
  assert.equal(preservedManualDates.ocrBanner.tone, 'warn')
  assert.equal(preservedManualDates.ocrDateChips.length, 1)
  assert.equal(preservedManualDates.ocrDateChips[0].action, 'expire')
  assert.equal(preservedManualDates.ocrDateChips[0].value, '2026-12-20')
})

test('R3-P1-3：backendService 与 ocrService 联调严格校验请求路径、动作与 ok:false', async (t) => {
  const originalWx = global.wx
  const backendPath = require.resolve('../services/backendService')
  const ocrServicePath = require.resolve('../services/ocrService')
  t.after(() => {
    delete require.cache[backendPath]
    delete require.cache[ocrServicePath]
    if (originalWx === undefined) delete global.wx
    else global.wx = originalWx
  })

  let envVersion = 'develop'
  let sessionResponse = { statusCode: 200, data: { ok: true, data: { token: 'review-tok' } } }
  let ocrResponse = { statusCode: 200, data: { ok: false, error: 'INVALID_ACTION', message: '操作无效' } }
  let ocrCalled = 0

  global.wx = {
    getAccountInfoSync: () => ({ miniProgram: { envVersion } }),
    login: ({ success }) => success({ code: 'synthetic-code' }),
    request: ({ url, success }) => {
      if (url.endsWith('/session')) {
        success(sessionResponse)
        return
      }
      if (url.endsWith('/ocr')) {
        ocrCalled += 1
        success(ocrResponse)
      }
    },
  }

  const reloadServices = () => {
    delete require.cache[backendPath]
    delete require.cache[ocrServicePath]
    return require('../services/ocrService')
  }

  // 1) /session 返回 HTTP 200 { ok: false, error: 'INVALID_ACTION' }：尚未发 /ocr，绝不能进入 legacyServer
  sessionResponse = { statusCode: 200, data: { ok: false, error: 'INVALID_ACTION', message: '操作无效' } }
  let ocrService = reloadServices()
  const fromSessionErr = await ocrService.getOcrCapability()
  assert.equal(ocrCalled, 0)
  assert.equal(fromSessionErr.unavailable, true)
  assert.equal(fromSessionErr.enabled, false)
  assert.equal(fromSessionErr.legacyServer, undefined)

  // 2) /ocr 返回缺 ok:false 的畸形对象 { error: 'INVALID_ACTION' }：必须判定 unavailable
  sessionResponse = { statusCode: 200, data: { ok: true, data: { token: 'review-tok' } } }
  ocrResponse = { statusCode: 200, data: { error: 'INVALID_ACTION', message: '操作无效' } }
  ocrService = reloadServices()
  const malformedErr = await ocrService.getOcrCapability()
  assert.equal(ocrCalled, 1)
  assert.equal(malformedErr.unavailable, true)
  assert.equal(malformedErr.enabled, false)

  // 3) 审核环境 /ocr getCapability 明确返回 HTTP 200 { ok: false, error: 'INVALID_ACTION' }：进入 legacyServer
  ocrResponse = { statusCode: 200, data: { ok: false, error: 'INVALID_ACTION', message: '操作无效' } }
  const legacyOk = await ocrService.getOcrCapability()
  assert.equal(legacyOk.legacyServer, true)
  assert.equal(legacyOk.enabled, true)

  // 4) 生产环境即使同样回执也绝不进入 legacyServer
  envVersion = 'release'
  const releaseBlocked = await ocrService.getOcrCapability()
  assert.equal(releaseBlocked.unavailable, true)
  assert.equal(releaseBlocked.enabled, false)

  // 5) R4-P1-2：release 发出 /ocr getCapability 后切到 trial 再收到 INVALID_ACTION，必须按发出请求时的 baseUrl 拦截
  let pendingOcrSuccess = null
  global.wx.request = ({ url, success }) => {
    if (url.endsWith('/session')) {
      success({ statusCode: 200, data: { ok: true, data: { token: 'tok-' + envVersion } } })
      return
    }
    if (url.endsWith('/ocr')) {
      pendingOcrSuccess = success
    }
  }
  envVersion = 'release'
  ocrService = reloadServices()
  const releaseToTrialPromise = ocrService.getOcrCapability()
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.ok(pendingOcrSuccess, '应已发出 release /ocr 请求')
  envVersion = 'trial'
  pendingOcrSuccess({
    statusCode: 200,
    data: { ok: false, error: 'INVALID_ACTION', message: '操作无效' },
  })
  const crossEnvResult = await releaseToTrialPromise
  assert.equal(crossEnvResult.unavailable, true)
  assert.equal(crossEnvResult.enabled, false)
  assert.equal(crossEnvResult.legacyServer, undefined)

  // 6) R4-P1-2：trial 发出 /ocr getCapability 后切到 release 再收到成功响应，也必须丢弃不跨环境套用
  pendingOcrSuccess = null
  envVersion = 'trial'
  ocrService = reloadServices()
  const trialToReleasePromise = ocrService.getOcrCapability()
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.ok(pendingOcrSuccess)
  envVersion = 'release'
  pendingOcrSuccess({
    statusCode: 200,
    data: {
      ok: true,
      data: {
        enabled: true,
        configured: true,
        monthlyExhausted: false,
        dailyExhausted: false,
        dailyRemaining: 15,
      },
    },
  })
  const staleTrialCap = await trialToReleasePromise
  assert.equal(staleTrialCap.unavailable, true)
  assert.equal(staleTrialCap.enabled, false)
})

test('R3-P1-4：同行混合标签单日期按紧邻前置标签就近归类并排除指向他处短语，歧义留给用户确认', () => {
  // 1) GPT 复现用例：「保质期 30 天，生产日期见封口，过期日期 2027-03-20」必须识别为 expire: 2027-03-20
  const mixedRedirect = extractCandidatePayload(
    [{ text: '保质期 30 天，生产日期见封口，过期日期 2027-03-20', confidence: 0.95 }],
    { today: '2026-11-26' },
  )
  assert.deepEqual(mixedRedirect.dateCandidates, [
    { kind: 'expire', value: '2027-03-20', confidence: 0.95 },
  ])
  const sanitizedRedirect = sanitizeRecognitionCandidate(mixedRedirect)
  assert.equal(sanitizedRedirect.dates.expireDate, '2027-03-20')
  assert.equal(sanitizedRedirect.dates.productionDate, '')
  assert.equal(sanitizedRedirect.dates.conflict, false)
  const applied = applyOcrCandidateToForm(
    {
      name: '',
      category: '其他',
      quantityTracked: false,
      quantity: 1,
      productionDate: '',
      shelfLifeDays: '',
      expireDate: '',
      storageLocation: '冷藏',
      note: '',
      source: 'manual',
    },
    sanitizedRedirect,
    { today: '2026-11-26' },
  )
  assert.equal(applied.dateMode, 'expire')
  assert.equal(applied.form.expireDate, '2027-03-20', '绝不能把 2027-03-20 当生产日再加 30 天算出 2027-04-19')
  assert.equal(applied.form.productionDate, '')

  // 2) 反向场景：「过期日期见瓶身，生产日期 2026-11-20」与「生产日期 2026-11-20，过期日期见封口」均归为 production
  const expireRedirected = extractCandidatePayload(
    [{ text: '过期日期见瓶身，生产日期 2026-11-20', confidence: 0.94 }],
    { today: '2026-11-26' },
  )
  assert.deepEqual(expireRedirected.dateCandidates, [
    { kind: 'production', value: '2026-11-20', confidence: 0.94 },
  ])

  const expireTrailingRedirect = extractCandidatePayload(
    [{ text: '生产日期 2026-11-20，过期日期见封口', confidence: 0.94 }],
    { today: '2026-11-26' },
  )
  assert.deepEqual(expireTrailingRedirect.dateCandidates, [
    { kind: 'production', value: '2026-11-20', confidence: 0.94 },
  ])

  // 3) 混合歧义用例：并列双标签或双指向他处时必须标 unknown 交用户确认，绝不自动按保质期推算为生产日
  const ambiguousSlash = extractCandidatePayload(
    [{ text: '保质期 30 天，生产日期/过期日期 2026-11-20', confidence: 0.92 }],
    { today: '2026-11-26' },
  )
  assert.deepEqual(ambiguousSlash.dateCandidates, [
    { kind: 'unknown', value: '2026-11-20', confidence: 0.92 },
  ])

  const bothRedirected = extractCandidatePayload(
    [{ text: '生产日期见封口，过期日期见盒盖 2027-03-20', confidence: 0.92 }],
    { today: '2026-11-26' },
  )
  assert.deepEqual(bothRedirected.dateCandidates, [
    { kind: 'unknown', value: '2027-03-20', confidence: 0.92 },
  ])

  const dateBeforeLabels = extractCandidatePayload(
    [{ text: '2026-11-20 生产日期，过期日期见封口', confidence: 0.91 }],
    { today: '2026-11-26' },
  )
  assert.deepEqual(dateBeforeLabels.dateCandidates, [
    { kind: 'unknown', value: '2026-11-20', confidence: 0.91 },
  ])

  // 4) R4-P1-3：GPT R4 实测三行含空格变体「生产日期见瓶身；保质期 至 2027-03-20」必须识别为 expire: 2027-03-20
  const spacedExpire = extractCandidatePayload(
    [
      { text: '鲜牛奶', confidence: 0.96 },
      { text: '保质期 30 天', confidence: 0.95 },
      { text: '生产日期见瓶身；保质期 至 2027-03-20', confidence: 0.95 },
    ],
    { today: '2026-11-26' },
  )
  assert.deepEqual(spacedExpire.dateCandidates, [
    { kind: 'expire', value: '2027-03-20', confidence: 0.95 },
  ])
  const sanitizedSpaced = sanitizeRecognitionCandidate(spacedExpire)
  assert.equal(sanitizedSpaced.dates.expireDate, '2027-03-20')
  assert.equal(sanitizedSpaced.dates.productionDate, '')
  const appliedSpaced = applyOcrCandidateToForm(
    {
      name: '',
      category: '其他',
      quantityTracked: false,
      quantity: 1,
      productionDate: '',
      shelfLifeDays: '',
      expireDate: '',
      storageLocation: '冷藏',
      note: '',
      source: 'manual',
    },
    sanitizedSpaced,
    { today: '2026-11-26' },
  )
  assert.equal(appliedSpaced.dateMode, 'expire')
  assert.equal(appliedSpaced.form.expireDate, '2027-03-20')
  assert.equal(appliedSpaced.form.productionDate, '')

  // 其他空白标签变体同样正确归类
  const spacedValidUntil = extractCandidatePayload(
    [{ text: '生产 日期 见 袋口，有效 期至 2027-04-05', confidence: 0.94 }],
    { today: '2026-11-26' },
  )
  assert.deepEqual(spacedValidUntil.dateCandidates, [
    { kind: 'expire', value: '2027-04-05', confidence: 0.94 },
  ])

  // 5) R4-P1-3：并列双标签紧接两个无中间标签的日期不再硬猜，统一标 unknown 交用户点选胶囊确认
  const compoundTwoDates1 = extractCandidatePayload(
    [{ text: '生产日期/保质期至 2026-11-01 2027-03-20', confidence: 0.94 }],
    { today: '2026-11-26' },
  )
  assert.deepEqual(compoundTwoDates1.dateCandidates, [
    { kind: 'unknown', value: '2026-11-01', confidence: 0.94 },
    { kind: 'unknown', value: '2027-03-20', confidence: 0.94 },
  ])

  const compoundTwoDates2 = extractCandidatePayload(
    [{ text: '生产/过期日期：2026-11-01 2027-03-20', confidence: 0.94 }],
    { today: '2026-11-26' },
  )
  assert.deepEqual(compoundTwoDates2.dateCandidates, [
    { kind: 'unknown', value: '2026-11-01', confidence: 0.94 },
    { kind: 'unknown', value: '2027-03-20', confidence: 0.94 },
  ])

  // 6) R5：GPT R5 实测冒号+至变体与带括号双标签双日期
  const colonUntil = extractCandidatePayload(
    [
      { text: '纯牛奶', confidence: 0.96 },
      { text: '保质期 30天', confidence: 0.95 },
      { text: '生产日期见瓶身；保质期：至 2027-03-20', confidence: 0.95 },
    ],
    { today: '2026-11-26' },
  )
  assert.deepEqual(colonUntil.dateCandidates, [
    { kind: 'expire', value: '2027-03-20', confidence: 0.95 },
  ])
  const sanitizedColonUntil = sanitizeRecognitionCandidate(colonUntil)
  assert.equal(sanitizedColonUntil.dates.expireDate, '2027-03-20')
  assert.equal(sanitizedColonUntil.dates.productionDate, '')

  const parenRedirectColonUntil = extractCandidatePayload(
    [{ text: '生产日期（MFG）见瓶身；保质期：至 2027-03-20', confidence: 0.95 }],
    { today: '2026-11-26' },
  )
  assert.deepEqual(parenRedirectColonUntil.dateCandidates, [
    { kind: 'expire', value: '2027-03-20', confidence: 0.95 },
  ])

  const parenCompoundTwoDates = extractCandidatePayload(
    [{ text: '生产日期（MFG）／到期日期（EXP） 2026-11-01 2027-03-20', confidence: 0.94 }],
    { today: '2026-11-26' },
  )
  assert.deepEqual(parenCompoundTwoDates.dateCandidates, [
    { kind: 'unknown', value: '2026-11-01', confidence: 0.94 },
    { kind: 'unknown', value: '2027-03-20', confidence: 0.94 },
  ])

  // 7) R6/R7：MFD/任意括号（含方括号【】）缩写双标签双日期与「保质期：（至）」多标点变体
  for (const dualLine of [
    '生产日期（MFD）／到期日期（EXP） 2026-11-01 2027-03-20',
    '生产日期（PD）／到期日期（BB） 2026-11-01 2027-03-20',
    '生产日期【PD】／到期日期【BB】 2026-11-01 2027-03-20',
  ]) {
    const parsedDual = extractCandidatePayload(
      [{ text: dualLine, confidence: 0.94 }],
      { today: '2026-11-26' },
    )
    assert.deepEqual(parsedDual.dateCandidates, [
      { kind: 'unknown', value: '2026-11-01', confidence: 0.94 },
      { kind: 'unknown', value: '2027-03-20', confidence: 0.94 },
    ])
    const appliedDual = applyOcrCandidateToForm(
      {
        name: '',
        category: '其他',
        quantityTracked: false,
        quantity: 1,
        productionDate: '',
        shelfLifeDays: '',
        expireDate: '',
        storageLocation: '冷藏',
        note: '',
        source: 'manual',
      },
      sanitizeRecognitionCandidate(parsedDual),
      { today: '2026-11-26' },
    )
    assert.equal(appliedDual.form.expireDate, '', '双标签双日期绝不得自动预填到期日')
  }

  const dualRedirectWithColonBracket = extractCandidatePayload(
    [{ text: '生产日期【PD】见封口；到期日期：【BB】见瓶盖 2026-11-01 2027-03-20', confidence: 0.94 }],
    { today: '2026-11-26' },
  )
  assert.deepEqual(dualRedirectWithColonBracket.dateCandidates, [
    { kind: 'unknown', value: '2026-11-01', confidence: 0.94 },
    { kind: 'unknown', value: '2027-03-20', confidence: 0.94 },
  ])
  const appliedDualRedirect = applyOcrCandidateToForm(
    {
      name: '',
      category: '其他',
      quantityTracked: false,
      quantity: 1,
      productionDate: '',
      shelfLifeDays: '',
      expireDate: '',
      storageLocation: '冷藏',
      note: '',
      source: 'manual',
    },
    sanitizeRecognitionCandidate(dualRedirectWithColonBracket),
    { today: '2026-11-26' },
  )
  assert.equal(appliedDualRedirect.form.expireDate, '')

  // R9：连续两行相反标签头（生产日期见封口 + 到期日期见瓶盖）紧接两行无标签日期，统一标 unknown 不误填到期日
  const splitFourLineDual = extractCandidatePayload(
    [
      { text: '生产日期【PD】见封口', confidence: 0.94 },
      { text: '到期日期：【BB】见瓶盖', confidence: 0.94 },
      { text: '2026-11-01', confidence: 0.93 },
      { text: '2027-03-20', confidence: 0.93 },
    ],
    { today: '2026-11-26' },
  )
  assert.deepEqual(splitFourLineDual.dateCandidates, [
    { kind: 'unknown', value: '2026-11-01', confidence: 0.93 },
    { kind: 'unknown', value: '2027-03-20', confidence: 0.93 },
  ])

  const colonParenUntil = extractCandidatePayload(
    [
      { text: '纯牛奶', confidence: 0.96 },
      { text: '保质期 30天', confidence: 0.95 },
      { text: '生产日期见瓶身；保质期：（至）2027-03-20', confidence: 0.95 },
    ],
    { today: '2026-11-26' },
  )
  assert.deepEqual(colonParenUntil.dateCandidates, [
    { kind: 'expire', value: '2027-03-20', confidence: 0.95 },
  ])
  const sanitizedColonParen = sanitizeRecognitionCandidate(colonParenUntil)
  assert.equal(sanitizedColonParen.dates.expireDate, '2027-03-20')
  assert.equal(sanitizedColonParen.dates.productionDate, '')
})

test('R3-P0-2：resolveOcrServerConfig 强制共享账本或显式角色限额（review<=150 + live<=700 <= 850）', () => {
  assert.equal(MAX_REVIEW_UNSHARED_LIMIT, 150)
  assert.equal(MAX_LIVE_UNSHARED_LIMIT, 700)
  assert.equal(MAX_UNSHARED_MONTHLY_LIMIT, 700)
  assert.ok(MAX_REVIEW_UNSHARED_LIMIT + MAX_LIVE_UNSHARED_LIMIT <= MAX_MONTHLY_LIMIT)

  // 未开启 OCR：无需配共享账本、角色或限额
  const disabled = resolveOcrServerConfig({ FRIDGE_DB: '/tmp/live.sqlite', OCR_ENABLED: 'false' })
  assert.equal(disabled.ocr.enabled, false)

  // 未共享账本且缺少或非法 OCR_INSTANCE_ROLE：一律拒绝启动（彻底封死双库各设 700 突破 850）
  assert.throws(
    () => resolveOcrServerConfig({ FRIDGE_DB: '/tmp/live.sqlite', OCR_ENABLED: 'true' }),
    RangeError,
  )
  assert.throws(
    () => resolveOcrServerConfig({
      FRIDGE_DB: '/tmp/live.sqlite',
      OCR_ENABLED: 'true',
      OCR_MONTHLY_LIMIT: '700',
    }),
    RangeError,
  )
  assert.throws(
    () => resolveOcrServerConfig({
      FRIDGE_DB: '/tmp/review.sqlite',
      OCR_ENABLED: 'true',
      OCR_MONTHLY_LIMIT: '150',
    }),
    RangeError,
  )
  for (const badRole of ['', 'staging', 'REVIEW', 'LIVE', 'constructor']) {
    assert.throws(
      () => resolveOcrServerConfig({
        FRIDGE_DB: '/tmp/review.sqlite',
        OCR_ENABLED: 'true',
        OCR_INSTANCE_ROLE: badRole,
        OCR_MONTHLY_LIMIT: '100',
      }),
      RangeError,
    )
  }

  // review 角色强制上限 150：缺限额、非正整数、151 或 700 均拒绝启动
  for (const badReviewLimit of [undefined, '', '0', '-1', '1.5', '151', '700']) {
    assert.throws(
      () => resolveOcrServerConfig({
        FRIDGE_DB: '/tmp/review.sqlite',
        OCR_ENABLED: 'true',
        OCR_INSTANCE_ROLE: 'review',
        ...(badReviewLimit !== undefined ? { OCR_MONTHLY_LIMIT: badReviewLimit } : {}),
      }),
      RangeError,
    )
  }

  // live 角色强制上限 700：缺限额或超 700 拒绝启动
  for (const badLiveLimit of [undefined, '', '0', '701', '850']) {
    assert.throws(
      () => resolveOcrServerConfig({
        FRIDGE_DB: '/tmp/live.sqlite',
        OCR_ENABLED: 'true',
        OCR_INSTANCE_ROLE: 'live',
        ...(badLiveLimit !== undefined ? { OCR_MONTHLY_LIMIT: badLiveLimit } : {}),
      }),
      RangeError,
    )
  }

  // OCR_QUOTA_DB 指向与 FRIDGE_DB 同一路径（含规范化后同路径）或 ':memory:' 均不视为共享账本
  assert.throws(
    () => resolveOcrServerConfig({
      FRIDGE_DB: '/tmp/live.sqlite',
      OCR_QUOTA_DB: '/tmp/./live.sqlite',
      OCR_ENABLED: 'true',
      OCR_MONTHLY_LIMIT: '850',
    }),
    RangeError,
  )
  assert.throws(
    () => resolveOcrServerConfig({
      FRIDGE_DB: '/tmp/live.sqlite',
      OCR_QUOTA_DB: ':memory:',
      OCR_ENABLED: 'true',
      OCR_MONTHLY_LIMIT: '850',
    }),
    RangeError,
  )

  // 未共享账本且显式匹配角色与限额（review <= 150 / live <= 700）：放行
  const splitProd = resolveOcrServerConfig({
    FRIDGE_DB: '/tmp/live.sqlite',
    OCR_ENABLED: 'true',
    OCR_INSTANCE_ROLE: 'live',
    OCR_MONTHLY_LIMIT: '700',
  })
  assert.equal(splitProd.usesSharedQuotaDb, false)
  assert.equal(splitProd.instanceRole, 'live')
  assert.equal(splitProd.ocr.monthlyLimit, 700)

  const splitReview = resolveOcrServerConfig({
    FRIDGE_DB: '/tmp/review.sqlite',
    OCR_ENABLED: 'true',
    OCR_INSTANCE_ROLE: 'review',
    OCR_MONTHLY_LIMIT: '150',
  })
  assert.equal(splitReview.usesSharedQuotaDb, false)
  assert.equal(splitReview.instanceRole, 'review')
  assert.equal(splitReview.ocr.monthlyLimit, 150)

  // 配置独立共享 OCR_QUOTA_DB：允许上限钳位在 850，无需角色拆分
  const shared = resolveOcrServerConfig({
    FRIDGE_DB: '/tmp/review.sqlite',
    OCR_QUOTA_DB: '/tmp/shared-ocr-quota.sqlite',
    OCR_ENABLED: 'true',
    OCR_MONTHLY_LIMIT: '900',
  })
  assert.equal(shared.usesSharedQuotaDb, true)
  assert.equal(shared.quotaDbPath, '/tmp/shared-ocr-quota.sqlite')
  assert.equal(shared.ocr.monthlyLimit, 850)
})

test('R4-P0-2：符号链接别名拦截与 verifyDualInstanceOcrConfig 双实例联合总额门禁', (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fridge-ocr-cfg-'))
  t.after(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true })
  })

  const reviewDb = path.join(tempRoot, 'review.sqlite')
  const liveDb = path.join(tempRoot, 'live.sqlite')
  const sharedQuotaDb = path.join(tempRoot, 'shared-quota.sqlite')
  const otherQuotaDb = path.join(tempRoot, 'other-quota.sqlite')
  fs.writeFileSync(reviewDb, '')
  fs.writeFileSync(liveDb, '')
  fs.writeFileSync(sharedQuotaDb, '')
  fs.writeFileSync(otherQuotaDb, '')

  // 1) 指向业务库的符号链接（含目录符号链接与悬空符号链接）必须拦截，绝不视为共享账本
  const liveFileSymlink = path.join(tempRoot, 'live-alias.sqlite')
  fs.symlinkSync(liveDb, liveFileSymlink)
  const dirSymlink = path.join(tempRoot, 'dir-alias')
  fs.symlinkSync(tempRoot, dirSymlink)
  const danglingTarget = path.join(tempRoot, 'future-live.sqlite')
  const danglingSymlink = path.join(tempRoot, 'future-alias.sqlite')
  fs.symlinkSync(danglingTarget, danglingSymlink)

  assert.throws(
    () => resolveOcrServerConfig({
      FRIDGE_DB: liveDb,
      OCR_QUOTA_DB: liveFileSymlink,
      OCR_ENABLED: 'true',
      OCR_MONTHLY_LIMIT: '850',
    }),
    RangeError,
  )
  assert.throws(
    () => resolveOcrServerConfig({
      FRIDGE_DB: liveDb,
      OCR_QUOTA_DB: path.join(dirSymlink, 'live.sqlite'),
      OCR_ENABLED: 'true',
      OCR_MONTHLY_LIMIT: '850',
    }),
    RangeError,
  )
  assert.throws(
    () => resolveOcrServerConfig({
      FRIDGE_DB: danglingTarget,
      OCR_QUOTA_DB: danglingSymlink,
      OCR_ENABLED: 'true',
      OCR_MONTHLY_LIMIT: '850',
    }),
    RangeError,
  )

  // 2) 两端分别填不同 OCR_QUOTA_DB（各自 850 合计 1,700）：联合门禁必须拦截
  assert.throws(
    () => verifyDualInstanceOcrConfig(
      { FRIDGE_DB: reviewDb, OCR_QUOTA_DB: sharedQuotaDb, OCR_ENABLED: 'true', OCR_MONTHLY_LIMIT: '850' },
      { FRIDGE_DB: liveDb, OCR_QUOTA_DB: otherQuotaDb, OCR_ENABLED: 'true', OCR_MONTHLY_LIMIT: '850' },
    ),
    RangeError,
  )

  // 3) 两端均声明 live 角色（各 700 合计 1,400）或角色反配：联合门禁必须拦截
  assert.throws(
    () => verifyDualInstanceOcrConfig(
      { FRIDGE_DB: reviewDb, OCR_ENABLED: 'true', OCR_INSTANCE_ROLE: 'live', OCR_MONTHLY_LIMIT: '700' },
      { FRIDGE_DB: liveDb, OCR_ENABLED: 'true', OCR_INSTANCE_ROLE: 'live', OCR_MONTHLY_LIMIT: '700' },
    ),
    RangeError,
  )
  assert.throws(
    () => verifyDualInstanceOcrConfig(
      { FRIDGE_DB: reviewDb, OCR_ENABLED: 'true', OCR_INSTANCE_ROLE: 'live', OCR_MONTHLY_LIMIT: '700' },
      { FRIDGE_DB: liveDb, OCR_ENABLED: 'true', OCR_INSTANCE_ROLE: 'review', OCR_MONTHLY_LIMIT: '150' },
    ),
    RangeError,
  )

  // 4) 一端用共享账本、另一端未用共享账本：联合门禁必须拦截
  assert.throws(
    () => verifyDualInstanceOcrConfig(
      { FRIDGE_DB: reviewDb, OCR_QUOTA_DB: sharedQuotaDb, OCR_ENABLED: 'true', OCR_MONTHLY_LIMIT: '850' },
      { FRIDGE_DB: liveDb, OCR_ENABLED: 'true', OCR_INSTANCE_ROLE: 'live', OCR_MONTHLY_LIMIT: '700' },
    ),
    RangeError,
  )

  // 5) 共享账本指向对端业务库（含通过符号链接）：必须拦截
  assert.throws(
    () => verifyDualInstanceOcrConfig(
      { FRIDGE_DB: reviewDb, OCR_QUOTA_DB: liveFileSymlink, OCR_ENABLED: 'true', OCR_MONTHLY_LIMIT: '850' },
      { FRIDGE_DB: liveDb, OCR_ENABLED: 'false' },
    ),
    RangeError,
  )

  // 6) 正向：两端指向同一真实共享账本（含通过目录符号链接解析到同一文件）-> 通过，总额 <= 850
  const sharedDual = verifyDualInstanceOcrConfig(
    { FRIDGE_DB: reviewDb, OCR_QUOTA_DB: sharedQuotaDb, OCR_ENABLED: 'true', OCR_MONTHLY_LIMIT: '850' },
    {
      FRIDGE_DB: liveDb,
      OCR_QUOTA_DB: path.join(dirSymlink, 'shared-quota.sqlite'),
      OCR_ENABLED: 'true',
      OCR_MONTHLY_LIMIT: '850',
    },
  )
  assert.equal(sharedDual.ok, true)
  assert.equal(sharedDual.mode, 'shared')
  assert.equal(sharedDual.combinedMonthlyLimit, 850)

  // 7) 正向：未共享时 review(<=150) + live(<=700) -> 通过，总额 <= 850
  const splitDual = verifyDualInstanceOcrConfig(
    { FRIDGE_DB: reviewDb, OCR_ENABLED: 'true', OCR_INSTANCE_ROLE: 'review', OCR_MONTHLY_LIMIT: '150' },
    { FRIDGE_DB: liveDb, OCR_ENABLED: 'true', OCR_INSTANCE_ROLE: 'live', OCR_MONTHLY_LIMIT: '700' },
  )
  assert.equal(splitDual.ok, true)
  assert.equal(splitDual.mode, 'split')
  assert.equal(splitDual.combinedMonthlyLimit, 850)

  // 8) R5：相对路径 OCR_QUOTA_DB / FRIDGE_DB、同业务库/目录符号链接、悬空目录链接子文件别名、单端角色错配一律拒绝
  assert.throws(
    () => resolveOcrServerConfig({
      FRIDGE_DB: reviewDb,
      OCR_QUOTA_DB: 'quota.sqlite',
      OCR_ENABLED: 'true',
      OCR_MONTHLY_LIMIT: '850',
    }),
    RangeError,
  )
  assert.throws(
    () => verifyDualInstanceOcrConfig(
      { FRIDGE_DB: reviewDb, OCR_QUOTA_DB: 'quota.sqlite', OCR_ENABLED: 'true', OCR_MONTHLY_LIMIT: '850' },
      { FRIDGE_DB: liveDb, OCR_QUOTA_DB: './quota.sqlite', OCR_ENABLED: 'true', OCR_MONTHLY_LIMIT: '850' },
    ),
    RangeError,
  )
  assert.throws(
    () => verifyDualInstanceOcrConfig(
      { FRIDGE_DB: 'review.sqlite', OCR_ENABLED: 'false' },
      { FRIDGE_DB: liveDb, OCR_ENABLED: 'false' },
    ),
    RangeError,
  )
  // 相同业务库或其目录符号链接别名必须拒绝（即便 OCR 关闭）
  assert.throws(
    () => verifyDualInstanceOcrConfig(
      { FRIDGE_DB: liveDb, OCR_ENABLED: 'false' },
      { FRIDGE_DB: path.join(dirSymlink, 'live.sqlite'), OCR_ENABLED: 'false' },
    ),
    RangeError,
  )
  // 悬空目录符号链接下的子文件别名：指向同一尚未创建的业务库文件必须被拦
  const missingTargetDir = path.join(tempRoot, 'missing-target-dir')
  const danglingDirSymlink = path.join(tempRoot, 'dangling-dir-link')
  fs.symlinkSync(missingTargetDir, danglingDirSymlink)
  assert.throws(
    () => resolveOcrServerConfig({
      FRIDGE_DB: path.join(missingTargetDir, 'live.sqlite'),
      OCR_QUOTA_DB: path.join(danglingDirSymlink, 'live.sqlite'),
      OCR_ENABLED: 'true',
      OCR_MONTHLY_LIMIT: '850',
    }),
    RangeError,
  )
  assert.throws(
    () => verifyDualInstanceOcrConfig(
      { FRIDGE_DB: path.join(danglingDirSymlink, 'shared.sqlite'), OCR_ENABLED: 'false' },
      { FRIDGE_DB: path.join(missingTargetDir, 'shared.sqlite'), OCR_ENABLED: 'false' },
    ),
    RangeError,
  )
  // 单端启用时，审核端声明 live/700 或生产端声明 review/150 必须被拦
  assert.throws(
    () => verifyDualInstanceOcrConfig(
      { FRIDGE_DB: reviewDb, OCR_ENABLED: 'true', OCR_INSTANCE_ROLE: 'live', OCR_MONTHLY_LIMIT: '700' },
      { FRIDGE_DB: liveDb, OCR_ENABLED: 'false' },
    ),
    RangeError,
  )
  assert.throws(
    () => verifyDualInstanceOcrConfig(
      { FRIDGE_DB: reviewDb, OCR_ENABLED: 'false' },
      { FRIDGE_DB: liveDb, OCR_ENABLED: 'true', OCR_INSTANCE_ROLE: 'review', OCR_MONTHLY_LIMIT: '150' },
    ),
    RangeError,
  )

  // 9) R6：POSIX 逐段解析符号链接 + `..`、拦截循环符号链接与共享模式下显式非法角色
  const dirA = path.join(tempRoot, 'dir-a')
  const dirB = path.join(tempRoot, 'dir-b')
  const dirBSub = path.join(dirB, 'sub')
  fs.mkdirSync(dirA, { recursive: true })
  fs.mkdirSync(dirBSub, { recursive: true })
  const quotaInA = path.join(dirA, 'quota.sqlite')
  const quotaInB = path.join(dirB, 'quota.sqlite')
  fs.writeFileSync(quotaInA, '')
  fs.writeFileSync(quotaInB, '')
  const linkAToBSub = path.join(dirA, 'link-to-b-sub')
  fs.symlinkSync(dirBSub, linkAToBSub)

  // A/link-to-b-sub/../quota.sqlite 实际指向 B/quota.sqlite，绝不得与 A/quota.sqlite 误判共享
  const symlinkParentTraversalPath = `${linkAToBSub}${path.sep}..${path.sep}quota.sqlite`
  assert.throws(
    () => verifyDualInstanceOcrConfig(
      {
        FRIDGE_DB: reviewDb,
        OCR_QUOTA_DB: symlinkParentTraversalPath,
        OCR_ENABLED: 'true',
        OCR_MONTHLY_LIMIT: '850',
      },
      {
        FRIDGE_DB: liveDb,
        OCR_QUOTA_DB: quotaInA,
        OCR_ENABLED: 'true',
        OCR_MONTHLY_LIMIT: '850',
      },
    ),
    RangeError,
  )
  // 同一真实文件经 A/link-to-b-sub/../quota.sqlite 与 B/quota.sqlite 指向同一业务库时必须被双库隔离拦截
  assert.throws(
    () => verifyDualInstanceOcrConfig(
      { FRIDGE_DB: symlinkParentTraversalPath, OCR_ENABLED: 'false' },
      { FRIDGE_DB: quotaInB, OCR_ENABLED: 'false' },
    ),
    RangeError,
  )

  // 循环符号链接必须抛出 RangeError
  const loopA = path.join(tempRoot, 'loop-a')
  const loopB = path.join(tempRoot, 'loop-b')
  fs.symlinkSync(loopB, loopA)
  fs.symlinkSync(loopA, loopB)
  assert.throws(
    () => resolveOcrServerConfig({
      FRIDGE_DB: reviewDb,
      OCR_QUOTA_DB: path.join(loopA, 'quota.sqlite'),
      OCR_ENABLED: 'true',
      OCR_MONTHLY_LIMIT: '850',
    }),
    RangeError,
  )

  // 共享账本模式下显式非法 OCR_INSTANCE_ROLE 同样必须拦截
  assert.throws(
    () => resolveOcrServerConfig({
      FRIDGE_DB: reviewDb,
      OCR_QUOTA_DB: sharedQuotaDb,
      OCR_ENABLED: 'true',
      OCR_INSTANCE_ROLE: 'staging',
      OCR_MONTHLY_LIMIT: '850',
    }),
    RangeError,
  )

  // 10) R7：硬链接同 inode 业务库/额度账本别名拦截 + 普通文件后缀 `/.` 或 `/` 拦截
  const liveHardlink = path.join(tempRoot, 'live-hardlink.sqlite')
  fs.linkSync(liveDb, liveHardlink)
  assert.throws(
    () => verifyDualInstanceOcrConfig(
      { FRIDGE_DB: liveHardlink, OCR_ENABLED: 'false' },
      { FRIDGE_DB: liveDb, OCR_ENABLED: 'false' },
    ),
    RangeError,
  )
  assert.throws(
    () => resolveOcrServerConfig({
      FRIDGE_DB: liveDb,
      OCR_QUOTA_DB: liveHardlink,
      OCR_ENABLED: 'true',
      OCR_MONTHLY_LIMIT: '850',
    }),
    RangeError,
  )
  assert.throws(
    () => verifyDualInstanceOcrConfig(
      { FRIDGE_DB: reviewDb, OCR_QUOTA_DB: liveHardlink, OCR_ENABLED: 'true', OCR_MONTHLY_LIMIT: '850' },
      { FRIDGE_DB: liveDb, OCR_ENABLED: 'false' },
    ),
    RangeError,
  )
  assert.throws(
    () => resolveOcrServerConfig({
      FRIDGE_DB: `${liveDb}${path.sep}.`,
      OCR_ENABLED: 'false',
    }),
    RangeError,
  )
  assert.throws(
    () => resolveOcrServerConfig({
      FRIDGE_DB: `${liveDb}${path.sep}`,
      OCR_ENABLED: 'false',
    }),
    RangeError,
  )

  // 11) R8：64 位 BigInt inode 超过 Number.MAX_SAFE_INTEGER 时（如 APFS），两个不同文件绝不得因浮点舍入被误报为同一文件
  const origStatSync = fs.statSync
  t.after(() => {
    fs.statSync = origStatSync
  })
  const realReview = fs.realpathSync(reviewDb)
  const realLive = fs.realpathSync(liveDb)
  fs.statSync = (targetPath, opts) => {
    if (opts && opts.bigint) {
      if (targetPath === realReview) return { dev: 16777234n, ino: 1152921500312611958n }
      if (targetPath === realLive) return { dev: 16777234n, ino: 1152921500312611924n }
    }
    return origStatSync(targetPath, opts)
  }
  const bigIntOk = verifyDualInstanceOcrConfig(
    { FRIDGE_DB: reviewDb, OCR_ENABLED: 'false' },
    { FRIDGE_DB: liveDb, OCR_ENABLED: 'false' },
  )
  assert.equal(bigIntOk.ok, true)
  fs.statSync = origStatSync
})

test('R5：ocrService 返回能力后、item-form 应用前从 trial 切到 release，现代与旧审核回执均不得开启 OCR 入口', async (t) => {
  const originalWx = global.wx
  const backendPath = require.resolve('../services/backendService')
  const ocrServicePath = require.resolve('../services/ocrService')
  t.after(() => {
    delete require.cache[backendPath]
    delete require.cache[ocrServicePath]
    if (originalWx === undefined) delete global.wx
    else global.wx = originalWx
  })

  for (const mode of ['modern', 'legacy']) {
    let envVersion = 'trial'
    global.wx = {
      getAccountInfoSync: () => ({ miniProgram: { envVersion } }),
      login: ({ success }) => success({ code: 'synthetic-code' }),
      request: ({ url, success }) => {
        if (url.endsWith('/session')) {
          success({ statusCode: 200, data: { ok: true, data: { token: 'tok-' + mode } } })
          return
        }
        if (url.endsWith('/ocr')) {
          if (mode === 'modern') {
            success({
              statusCode: 200,
              data: {
                ok: true,
                data: {
                  enabled: true,
                  configured: true,
                  monthlyExhausted: false,
                  dailyExhausted: false,
                  dailyRemaining: 10,
                },
              },
            })
          } else {
            success({
              statusCode: 200,
              data: { ok: false, error: 'INVALID_ACTION', message: '操作无效' },
            })
          }
        }
      },
    }

    delete require.cache[backendPath]
    delete require.cache[ocrServicePath]
    const realOcrService = require('../services/ocrService')

    // 先在 trial 拿到已通过 ocrService 校验的能力对象，再在 item-form 应用前切到 release
    const resolvedCap = await realOcrService.getOcrCapability()
    assert.equal(resolvedCap.enabled, true)

    const deferredCap = new Promise((resolve) => {
      setTimeout(() => {
        envVersion = 'release'
        resolve(resolvedCap)
      }, 0)
    })

    const formFile = path.join(ROOT, 'pkg-add/item-form/item-form.js')
    const formRequire = createRequire(formFile)
    let pageDef = null
    vm.runInNewContext(fs.readFileSync(formFile, 'utf8'), {
      Page(def) { pageDef = def },
      getApp() { return { globalData: {} } },
      require(name) {
        if (name === '../../services/ocrService') {
          return {
            ...realOcrService,
            getOcrCapability: () => deferredCap,
          }
        }
        if (name === '../../services/familyService') {
          return { readCachedFamilyState: () => null }
        }
        if (name === '../../services/itemService') {
          return { getInventoryScope: () => 'personal' }
        }
        if (name === '../../services/reminderService') {
          return { prefetchSubscribePreference: async () => null }
        }
        return formRequire(name)
      },
      wx: {
        getStorageSync: () => null,
        setStorageSync() {},
        removeStorageSync() {},
        showToast() {},
      },
      setTimeout,
      clearTimeout,
    })

    const page = {
      ...pageDef,
      data: JSON.parse(JSON.stringify(pageDef.data)),
      setData(patch) { Object.assign(this.data, patch) },
      initialScope: 'personal',
    }
    await page.probeOcrCapability()
    assert.equal(page.data.ocrVisible, false, `${mode} 回执在切到 release 后绝不得开启表单 OCR 入口`)
    assert.equal(page.data.ocrDisabled, true)
  }
})

test('R6：reminderService 返回 trial 拒绝偏好后、item-form 应用/提交前切到 release，绝不阻塞 release 订阅弹窗', async (t) => {
  const originalWx = global.wx
  const backendPath = require.resolve('../services/backendService')
  const reminderServicePath = require.resolve('../services/reminderService')
  t.after(() => {
    delete require.cache[backendPath]
    delete require.cache[reminderServicePath]
    if (originalWx === undefined) delete global.wx
    else global.wx = originalWx
  })

  let envVersion = 'trial'
  let subscribeCalls = 0
  global.wx = {
    getAccountInfoSync: () => ({ miniProgram: { envVersion } }),
    login: ({ success }) => success({ code: 'synthetic-code' }),
    getSetting: ({ success }) =>
      success({
        subscriptionsSetting: {
          mainSwitch: true,
          itemSettings: {
            'tpl-trial-r6': 'reject',
            'tpl-live-r6': 'accept',
          },
        },
      }),
    requestSubscribeMessage: ({ tmplIds, success }) => {
      subscribeCalls += 1
      success({ [tmplIds[0]]: 'accept', errMsg: 'requestSubscribeMessage:ok' })
    },
    request: ({ url, data, success }) => {
      if (url.endsWith('/session')) {
        success({ statusCode: 200, data: { ok: true, data: { token: 'tok-' + url } } })
        return
      }
      if (url.endsWith('/personal') && data && data.action === 'getReminderConfig') {
        const templateId = url.includes('/fridge-review/') ? 'tpl-trial-r6' : 'tpl-live-r6'
        success({ statusCode: 200, data: { ok: true, data: { templateId } } })
        return
      }
      if (url.endsWith('/personal') && data && data.action === 'createReminder') {
        success({ statusCode: 200, data: { ok: true, data: { _id: 'rem-r6' } } })
      }
    },
  }

  delete require.cache[backendPath]
  delete require.cache[reminderServicePath]
  const realReminderService = require('../services/reminderService')

  // 1) 在 trial 拿到已拒绝的 pref，在 release 也预热生产模板使其就绪
  const trialRejectedPref = await realReminderService.prefetchSubscribePreference()
  assert.equal(trialRejectedPref.permanentlyRejected, true)
  envVersion = 'release'
  const liveReadyPref = await realReminderService.prefetchSubscribePreference()
  assert.equal(liveReadyPref.templateReady, true)
  assert.equal(liveReadyPref.permanentlyRejected, false)

  // 2) 模拟表单在 trial 触发预取并拿到已返回的 trialRejectedPref，但在表单 .then 应用前切到 release
  envVersion = 'trial'
  const deferredPref = new Promise((resolve) => {
    setTimeout(() => {
      envVersion = 'release'
      resolve(trialRejectedPref)
    }, 0)
  })

  const formFile = path.join(ROOT, 'pkg-add/item-form/item-form.js')
  const formRequire = createRequire(formFile)
  let pageDef = null
  vm.runInNewContext(fs.readFileSync(formFile, 'utf8'), {
    Page(def) { pageDef = def },
    getApp() { return { globalData: {} } },
    require(name) {
      if (name === '../../services/reminderService') {
        return {
          ...realReminderService,
          prefetchSubscribePreference: () => deferredPref,
        }
      }
      if (name === '../../services/ocrService') {
        return { getOcrCapability: async () => ({ enabled: false, configured: false }) }
      }
      if (name === '../../services/familyService') {
        return { readCachedFamilyState: () => null }
      }
      if (name === '../../services/itemService') {
        return {
          getInventoryScope: () => 'personal',
          createItem: async () => ({ _id: 'created-r6' }),
        }
      }
      return formRequire(name)
    },
    wx: {
      getStorageSync: () => '',
      setStorageSync() {},
      removeStorageSync() {},
      showToast() {},
      showLoading() {},
      hideLoading() {},
      navigateBack() {},
      vibrateShort() {},
    },
    setTimeout,
    clearTimeout,
  })

  const page = {
    ...pageDef,
    data: JSON.parse(JSON.stringify(pageDef.data)),
    setData(patch) { Object.assign(this.data, patch) },
    initialScope: 'personal',
  }
  await page.prefetchSubscribePref()
  assert.equal(page.subscribePref, null, '跨环境返回的生产/审核偏好绝不得写入表单')

  page.setData({
    today: '2026-11-27',
    dateMode: 'expire',
    form: { ...page.data.form, name: '鲜牛奶', expireDate: '2026-12-05' },
  })
  await page.handleSubmit()
  assert.equal(subscribeCalls, 1, '切到 release 后保存必须正常弹出 1 次订阅弹窗')
})

test('R7：同环境轮换提醒模板后旧表单不再沿用旧模板拒绝偏好，且编辑页详情回执在并发超时后拒绝进入 ready', async (t) => {
  const originalWx = global.wx
  const backendPath = require.resolve('../services/backendService')
  const reminderServicePath = require.resolve('../services/reminderService')
  const familyServicePath = require.resolve('../services/familyService')
  const itemServicePath = require.resolve('../services/itemService')
  t.after(() => {
    delete require.cache[backendPath]
    delete require.cache[reminderServicePath]
    delete require.cache[familyServicePath]
    delete require.cache[itemServicePath]
    if (originalWx === undefined) delete global.wx
    else global.wx = originalWx
  })

  // 1) 同环境（release）轮换模板：tpl-v1 被永久拒绝后轮换为 tpl-v2（允许），旧表单提交须正常弹 1 次订阅弹窗
  let activeTemplate = 'tpl-live-v1'
  let subCalls = 0
  let lastSubTmpl = ''
  global.wx = {
    getAccountInfoSync: () => ({ miniProgram: { envVersion: 'release' } }),
    login: ({ success }) => success({ code: 'synthetic-code' }),
    getSetting: ({ success }) =>
      success({
        subscriptionsSetting: {
          mainSwitch: true,
          itemSettings: { 'tpl-live-v1': 'reject', 'tpl-live-v2': 'accept' },
        },
      }),
    requestSubscribeMessage: ({ tmplIds, success }) => {
      subCalls += 1
      lastSubTmpl = tmplIds[0]
      success({ [tmplIds[0]]: 'accept', errMsg: 'requestSubscribeMessage:ok' })
    },
    request: ({ url, data, success }) => {
      if (url.endsWith('/session')) {
        success({ statusCode: 200, data: { ok: true, data: { token: 'tok-same-env' } } })
        return
      }
      if (url.endsWith('/personal') && data && data.action === 'getReminderConfig') {
        success({ statusCode: 200, data: { ok: true, data: { templateId: activeTemplate } } })
        return
      }
      if (url.endsWith('/personal') && data && data.action === 'createReminder') {
        success({ statusCode: 200, data: { ok: true, data: { _id: 'rem-rot' } } })
      }
    },
  }

  delete require.cache[backendPath]
  delete require.cache[reminderServicePath]
  const realReminder = require('../services/reminderService')

  const formFile = path.join(ROOT, 'pkg-add/item-form/item-form.js')
  const formRequire = createRequire(formFile)
  let pageDef = null
  const loadFormPage = (overrides = {}) => {
    pageDef = null
    vm.runInNewContext(fs.readFileSync(formFile, 'utf8'), {
      Page(def) { pageDef = def },
      getApp() { return { globalData: {} } },
      require(name) {
        if (overrides[name]) return overrides[name]
        if (name === '../../services/reminderService') return realReminder
        if (name === '../../services/ocrService') {
          return { getOcrCapability: async () => ({ enabled: false, configured: false }) }
        }
        if (name === '../../services/familyService') {
          return { readCachedFamilyState: () => null }
        }
        if (name === '../../services/itemService') {
          return {
            getInventoryScope: () => 'personal',
            createItem: async () => ({ _id: 'created-rot' }),
          }
        }
        return formRequire(name)
      },
      wx: {
        getStorageSync: () => '',
        setStorageSync() {},
        removeStorageSync() {},
        showToast() {},
        showLoading() {},
        hideLoading() {},
        navigateBack() {},
        vibrateShort() {},
      },
      setTimeout,
      clearTimeout,
    })
    return {
      ...pageDef,
      data: JSON.parse(JSON.stringify(pageDef.data)),
      setData(patch) { Object.assign(this.data, patch) },
      initialScope: 'personal',
    }
  }

  const addPage = loadFormPage()
  await addPage.prefetchSubscribePref()
  assert.equal(addPage.subscribePref.permanentlyRejected, true)

  // 同环境轮换模板为 tpl-live-v2 并预热就绪
  activeTemplate = 'tpl-live-v2'
  await realReminder.prefetchSubscribePreference()
  assert.equal(realReminder.getExpiryTemplateId(), 'tpl-live-v2')

  addPage.setData({
    today: '2026-11-27',
    dateMode: 'expire',
    form: { ...addPage.data.form, name: '酸奶', expireDate: '2026-12-06' },
  })
  await addPage.handleSubmit()
  assert.equal(subCalls, 1, '同环境轮换新模板后绝不得沿用旧模板拒绝偏好阻塞订阅弹窗')
  assert.equal(lastSubTmpl, 'tpl-live-v2')

  // 1b) R8：仅服务端轮换模板时，已打开的添加页 onShow 回前台自动重新预取并刷新偏好，再提交正常弹 1 次新模板订阅
  activeTemplate = 'tpl-live-v1'
  subCalls = 0
  lastSubTmpl = ''
  const foregroundPage = loadFormPage()
  await foregroundPage.prefetchSubscribePref()
  assert.equal(foregroundPage.subscribePref.permanentlyRejected, true)
  activeTemplate = 'tpl-live-v2'
  foregroundPage.onShow()
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(realReminder.getExpiryTemplateId(), 'tpl-live-v2')
  assert.equal(foregroundPage.subscribePref.permanentlyRejected, false)
  foregroundPage.setData({
    today: '2026-11-27',
    dateMode: 'expire',
    form: { ...foregroundPage.data.form, name: '纯牛奶', expireDate: '2026-12-08' },
  })
  await foregroundPage.handleSubmit()
  assert.equal(subCalls, 1)
  assert.equal(lastSubTmpl, 'tpl-live-v2')

  // 1c) R9：模板已就绪时回前台刷新挂起期间立即保存不降级（仍弹 1 次）；迟到的旧 prefetch 回执不得覆盖新偏好
  let resolveHangingConfig = null
  const origReqForR9 = global.wx.request
  global.wx.request = ({ url, data, success }) => {
    if (url.endsWith('/personal') && data && data.action === 'getReminderConfig') {
      resolveHangingConfig = () =>
        success({ statusCode: 200, data: { ok: true, data: { templateId: 'tpl-live-v2' } } })
      return
    }
    return origReqForR9({ url, data, success })
  }
  subCalls = 0
  const inFlightRefreshPage = loadFormPage()
  inFlightRefreshPage.onShow()
  assert.equal(realReminder.isTemplateReady(), true, '已有就绪模板在回前台刷新在途期间不得瞬间退回未就绪')
  inFlightRefreshPage.setData({
    today: '2026-11-27',
    dateMode: 'expire',
    form: { ...inFlightRefreshPage.data.form, name: '豆浆', expireDate: '2026-12-09' },
  })
  await inFlightRefreshPage.handleSubmit()
  assert.equal(subCalls, 1, '回前台刷新挂起期间立即保存仍须正常触发 1 次订阅')
  if (resolveHangingConfig) resolveHangingConfig()
  global.wx.request = origReqForR9

  let resolveOldPref = null
  let resolveNewPref = null
  let prefCallIndex = 0
  const racePrefPage = loadFormPage({
    '../../services/reminderService': {
      ...realReminder,
      prefetchSubscribePreference: () => {
        prefCallIndex += 1
        return new Promise((resolve) => {
          if (prefCallIndex === 1) resolveOldPref = resolve
          else resolveNewPref = resolve
        })
      },
    },
  })
  const pOld = racePrefPage.prefetchSubscribePref()
  const pNew = racePrefPage.prefetchSubscribePref()
  resolveNewPref({ supported: true, mainSwitch: true, itemSetting: 'reject', permanentlyRejected: true, templateReady: true })
  await pNew
  assert.equal(racePrefPage.subscribePref.permanentlyRejected, true)
  resolveOldPref({ supported: true, mainSwitch: true, itemSetting: 'accept', permanentlyRejected: false, templateReady: true })
  await pOld
  assert.equal(racePrefPage.subscribePref.permanentlyRejected, true, '迟到的旧 prefetch 回执绝不得覆盖已生效的新偏好')

  // 2) 编辑页先发出的 getItemById 在另一笔家庭详情超时后才返回：绝不得进入 ready 或显示旧食材；冲突刷新遇 ITEM_NOT_FOUND 同样锁页清表单
  delete require.cache[backendPath]
  delete require.cache[familyServicePath]
  delete require.cache[itemServicePath]
  const familyStorage = new Map()
  global.wx = {
    ...global.wx,
    getStorageSync: (key) => (familyStorage.has(key) ? familyStorage.get(key) : ''),
    setStorageSync: (key, val) => familyStorage.set(key, val),
    removeStorageSync: (key) => familyStorage.delete(key),
  }
  let resolveFirstGetItem = null
  const mockFamilyState = {
    family: { id: 'fam-edit-r7', name: 'R7测试家', status: 'active' },
    membership: { id: 'm1', role: 'owner' },
  }
  require.cache[backendPath] = {
    id: backendPath,
    filename: backendPath,
    loaded: true,
    exports: {
      personal: async () => ({ data: null }),
      family: (action, payload) => {
        if (action === 'getItem' && payload && payload.itemId === 'item-1') {
          return new Promise((resolve) => {
            resolveFirstGetItem = () =>
              resolve({ _id: 'item-1', name: '旧家庭鲜奶', expireDate: '2026-12-10', storageLocation: '冷藏' })
          })
        }
        return Promise.reject(new Error('network timeout'))
      },
    },
  }
  const realFamilyService = require('../services/familyService')
  const realItemService = require('../services/itemService')
  realFamilyService.writeCachedFamilyState(mockFamilyState)

  const editPage = loadFormPage({
    '../../services/familyService': realFamilyService,
    '../../services/itemService': realItemService,
  })
  editPage.initialScope = 'family:fam-edit-r7'
  editPage.setData({ isEdit: true, id: 'item-1', loadState: 'loading' })

  const loadPromise = editPage.loadItem('item-1')
  // 并发另一笔 getItemById 超时使 accessEpoch 推进
  await assert.rejects(() => realItemService.getItemById('item-timeout'))
  resolveFirstGetItem()
  await loadPromise

  assert.equal(editPage.data.scopeLocked, true, '并发权限超时后迟到的详情回执必须锁页')
  assert.notEqual(editPage.data.loadState, 'ready')
  assert.equal(editPage.data.form.name, '')

  // 3) R8：冲突刷新在途期间并发权限超时，随后冲突刷新收到 ITEM_NOT_FOUND：必须锁页清空旧草稿，绝不得以 scopeLocked=false 留旧草稿进入 missing
  let rejectConflictNotFound = null
  require.cache[backendPath].exports.family = (action, payload) => {
    if (action === 'getItem' && payload && payload.itemId === 'item-conflict') {
      return new Promise((_resolve, reject) => {
        rejectConflictNotFound = () =>
          reject(Object.assign(new Error('not found'), { code: 'ITEM_NOT_FOUND' }))
      })
    }
    return Promise.reject(new Error('network timeout'))
  }
  const conflictEditPage = loadFormPage({
    '../../services/familyService': realFamilyService,
    '../../services/itemService': realItemService,
  })
  conflictEditPage.initialScope = 'family:fam-edit-r7'
  conflictEditPage.setData({
    isEdit: true,
    id: 'item-conflict',
    loadState: 'ready',
    scopeLocked: false,
    form: { ...conflictEditPage.data.form, name: '旧家庭草稿奶', expireDate: '2026-12-10' },
  })
  const conflictRefreshPromise = conflictEditPage.handleRefreshConflictItem()
  await assert.rejects(() => realItemService.getItemById('item-timeout-2'))
  rejectConflictNotFound()
  await conflictRefreshPromise
  assert.equal(conflictEditPage.data.scopeLocked, true)
  assert.equal(conflictEditPage.data.form.name, '')
  assert.notEqual(conflictEditPage.data.loadState, 'missing')
})
