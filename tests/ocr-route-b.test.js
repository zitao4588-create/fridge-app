const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { classifyRecognitionFailure, sanitizeRecognitionCandidate } = require('../utils/recognitionCandidate')
const { extractCandidatePayload } = require('../utils/ocrExtractor')
const { applyOcrCandidateToForm, buildOcrDateChips, classifySelectionError } = require('../utils/ocrCapture')
const { buildTc3Headers, createTencentOcrProvider } = require('../backend/ocr/tencent-tc3.cjs')
const { createOcrHandler, MAX_MONTHLY_LIMIT, QUOTA_COLLECTION, resolveMonthlyLimit } = require('../backend/ocr/handler.cjs')
const {
  MAX_LIVE_UNSHARED_LIMIT, MAX_REVIEW_UNSHARED_LIMIT, MAX_UNSHARED_MONTHLY_LIMIT,
  resolveOcrServerConfig, verifyDualInstanceOcrConfig,
} = require('../backend/server.cjs')
const { openStore } = require('../backend/sqlite-store.cjs')
const {
  EMPTY_FORM, DEFAULT_OCR_CAP_ON, createFormPage, dsEvt, flush, startAppServer, stubModules,
} = require('./helpers/mpHarness')

const MINIMAL_PNG_BASE64 = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
  0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
]).toString('base64')
const NOW_2026_11_26 = () => new Date('2026-11-26T12:00:00+08:00')
const TODAY = '2026-11-26'
const applyEmpty = (review, opts = {}) => applyOcrCandidateToForm({ ...EMPTY_FORM }, review, { today: TODAY, ...opts })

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
  assert.equal(Object.hasOwn(clear, 'rawText'), false)
  assert.equal(clear.fields.name.value, '鲜牛奶')
  assert.equal(clear.fields.quantity.value, 2)
  assert.equal(clear.fields.storageLocation.value, '冷藏')
  assert.equal(clear.fields.shelfLifeDays.value, 7)
  assert.equal(clear.dates.conflict, false)

  const invalidCal = sanitizeRecognitionCandidate({
    fields: { name: { value: '豆腐', confidence: 0.9 }, expireDate: { value: '2026-02-31', confidence: 0.95 } },
  })
  assert.equal(invalidCal.dates.expireDate, '')
  assert.ok(invalidCal.warnings.some((w) => w.code === 'date_invalid'))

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
  const payload = extractCandidatePayload([
    { text: '配料：生牛乳、白砂糖、草莓果酱、保加利亚乳杆菌', confidence: 0.98 },
    { text: '光明如实低温酸奶', confidence: 0.96 },
    { text: '内装：3盒', confidence: 0.92 },
    { text: '生产日期（见盒盖）', confidence: 0.94 },
    { text: '20261120', confidence: 0.91 },
    { text: '保质期：6个月', confidence: 0.95 },
  ], { today: TODAY })
  assert.equal(payload.fields.name.value, '酸奶')
  assert.equal(payload.fields.category.value, '乳制品')
  assert.equal(payload.fields.quantity.value, '3')
  assert.equal(payload.fields.shelfLifeDays.value, 180)
  assert.deepEqual(payload.dateCandidates, [{ kind: 'production', value: '2026-11-20', confidence: 0.91 }])

  const snackPayload = extractCandidatePayload([
    { text: '哈尔滨风味速冻水饺', confidence: 0.95 },
    { text: '2026/10/15', confidence: 0.89 },
    { text: '保质期：十二个月', confidence: 0.93 },
  ], { today: TODAY })
  assert.equal(snackPayload.fields.name.value, '速冻水饺')
  assert.equal(snackPayload.fields.storageLocation.value, '冷冻')
  assert.equal(snackPayload.fields.shelfLifeDays.value, 360)
  assert.equal(snackPayload.dateCandidates[0].kind, 'production')
})

test('零依赖腾讯云 TC3-HMAC-SHA256 签名确定性与欠费/额度耗尽错误映射', async () => {
  const headers = buildTc3Headers({
    secretId: 'AKID_TEST_EXAMPLE', secretKey: 'SECRET_KEY_TEST_EXAMPLE',
    payloadString: '{"ImageBase64":"AAAA"}', timestampSeconds: 1764158400,
    host: 'ocr.tencentcloudapi.com', service: 'ocr',
    action: 'GeneralBasicOCR', version: '2018-11-19', region: 'ap-guangzhou',
  })
  assert.match(headers.Authorization, /^TC3-HMAC-SHA256 Credential=AKID_TEST_EXAMPLE\/2025-11-26\/ocr\/tc3_request, SignedHeaders=content-type;host;x-tc-action, Signature=[0-9a-f]{64}$/)
  assert.equal(headers['X-TC-Action'], 'GeneralBasicOCR')
  assert.equal(headers['X-TC-Version'], '2018-11-19')

  const provider = createTencentOcrProvider({
    secretId: 'AKID_TEST', secretKey: 'KEY_TEST',
    fetchImpl: async () => ({
      json: async () => ({ Response: { Error: { Code: 'ResourceUnavailable.InArrears', Message: 'Free pack exhausted' } } }),
    }),
  })
  await assert.rejects(provider.recognize({ imageBase64: MINIMAL_PNG_BASE64 }), { code: 'PROVIDER_QUOTA_EXHAUSTED' })
})

test('VPS /fridge-api/v2/ocr 接口：鉴权、闸门、单人日限、月度硬上限、InArrears 熔断与零敏感落盘', async (t) => {
  let upstreamCalls = 0
  let forceExhausted = false
  const mockProvider = {
    isConfigured: true,
    async recognize() {
      upstreamCalls += 1
      if (forceExhausted) throw Object.assign(new Error('PROVIDER_QUOTA_EXHAUSTED'), { code: 'PROVIDER_QUOTA_EXHAUSTED' })
      return {
        provider: 'tencent-general-basic', lineCount: 2, latencyMs: 12,
        detections: [{ text: '鲜牛奶', confidence: 0.96 }, { text: '保质期至 2026-12-03', confidence: 0.94 }],
      }
    },
  }
  const { store, postJson, loginAs } = await startAppServer(t, {
    options: { ocr: { enabled: true, provider: mockProvider, monthlyLimit: 3, dailyUserLimit: 2, now: NOW_2026_11_26 } },
  })

  assert.equal((await postJson('/ocr', { action: 'extractFoodCandidates', imageBase64: MINIMAL_PNG_BASE64 })).status, 401)
  const tokenA = await loginAs('user-alpha-0001')
  const tokenB = await loginAs('user-bravo-0002')
  const callOcr = async (tok, img = MINIMAL_PNG_BASE64) => (await postJson('/ocr', { action: 'extractFoodCandidates', imageBase64: img }, tok)).body

  const badImg = await callOcr(tokenA, Buffer.from('not-an-image-at-all-123456').toString('base64'))
  assert.equal(badImg.ok, false)
  assert.equal(badImg.error, 'INVALID_IMAGE')
  assert.equal(upstreamCalls, 0)

  const ok1 = await callOcr(tokenA)
  assert.equal(ok1.ok, true)
  assert.equal(ok1.data.fields.name.value, '鲜牛奶')
  assert.equal(ok1.data.dates.expireDate, '2026-12-03')
  assert.equal(ok1.data.rawText, undefined)
  assert.equal((await callOcr(tokenA)).ok, true)

  const hitDaily = await callOcr(tokenA)
  assert.equal(hitDaily.ok, false)
  assert.equal(hitDaily.error, 'QUOTA_DAILY_EXHAUSTED')
  assert.equal(upstreamCalls, 2)

  forceExhausted = true
  const hitUpstream = await callOcr(tokenB)
  assert.equal(hitUpstream.ok, false)
  assert.equal(hitUpstream.error, 'QUOTA_MONTHLY_EXHAUSTED')

  forceExhausted = false
  const shortCircuited = await callOcr(tokenB)
  assert.equal(shortCircuited.ok, false)
  assert.equal(shortCircuited.error, 'QUOTA_MONTHLY_EXHAUSTED')
  assert.equal(upstreamCalls, 3)

  const serialized = JSON.stringify(store.collection(QUOTA_COLLECTION).get().data)
  assert.doesNotMatch(serialized, /user-alpha-0001|user-bravo-0002|鲜牛奶|MINIMAL_PNG/)
})

test('添加页内嵌拍包装流程：预填名称/到期日、双喷码日期胶囊一键落位、取消选图零报错', async () => {
  let mockOcrResponse = null
  let chooseMediaImpl = async () => ({ tempFiles: [{ tempFilePath: '/tmp/mock-pack.jpg', size: 42000 }] })
  const page = createFormPage({
    ocrServiceOverrides: {
      getOcrCapability: async () => ({ ...DEFAULT_OCR_CAP_ON }),
      recognizePackageImage: async () => mockOcrResponse,
    },
    chooseMediaImpl: (opts) => chooseMediaImpl(opts),
  })
  page.onLoad({ storageLocation: encodeURIComponent('冷藏'), smartRecommend: '1' })
  await flush(15)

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
  await flush(15)

  assert.equal(page.data.ocrRecognizing, false)
  assert.equal(page.data.form.name, '三文鱼')
  assert.equal(page.data.form.category, '水产')
  assert.equal(page.data.form.storageLocation, '冷藏', '从指定分区进入时保留用户预设分区并触发推荐条')
  assert.equal(page.data.showLocationRecommend, true)
  assert.ok(page.data.ocrDateChips.length >= 3, '双喷码日期应展开快捷点选胶囊')
  assert.equal(page.data.ocrDateChips[0].action, 'pair')

  page.handleOcrDateChipTap(dsEvt({ index: 0 }))
  assert.equal(page.data.dateMode, 'expire')
  assert.equal(page.data.form.productionDate, '2026-11-26')
  assert.equal(page.data.form.expireDate, '2026-11-28')
  assert.equal(page.data.ocrDateChips.length, 0)

  const prevBanner = page.data.ocrBanner
  chooseMediaImpl = async () => { throw Object.assign(new Error('chooseMedia:fail cancel'), { errMsg: 'chooseMedia:fail cancel' }) }
  await page.handleOcrScanTap()
  await flush(15)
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
  const next = applyEmpty(review, { hasPresetStorageLocation: false })
  assert.equal(next.dateMode, 'production')
  assert.equal(next.form.productionDate, '2026-11-01')
  assert.equal(next.form.shelfLifeDays, '120')
  assert.equal(next.form.expireDate, '2027-03-01')
  assert.equal(next.form.storageLocation, '冷冻')
})

test('OCR 能力探针 getCapability 不扣额度，且仅 PROVIDER_AUTH_FAILED 回退个人日限而不回退月度硬计数', async (t) => {
  let nextErrorCode = ''
  const mockProvider = {
    isConfigured: true,
    async recognize() {
      if (nextErrorCode) throw Object.assign(new Error(nextErrorCode), { code: nextErrorCode })
      return { provider: 'tencent-general-basic', detections: [{ text: '鲜牛奶', confidence: 0.95 }] }
    },
  }
  const { store, postJson, loginAs } = await startAppServer(t, {
    options: { ocr: { enabled: true, provider: mockProvider, monthlyLimit: 5, dailyUserLimit: 2, now: NOW_2026_11_26 } },
  })
  const token = await loginAs('probe-user-0001')
  const postOcr = async (body) => (await postJson('/ocr', body, token)).body

  const cap1 = await postOcr({ action: 'getCapability' })
  assert.deepEqual(cap1, {
    ok: true,
    data: { enabled: true, configured: true, monthlyExhausted: false, dailyExhausted: false, dailyRemaining: 2 },
  })
  assert.deepEqual(await postOcr({ action: 'getCapability' }), cap1)

  nextErrorCode = 'PROVIDER_AUTH_FAILED'
  const authFail = await postOcr({ action: 'extractFoodCandidates', imageBase64: MINIMAL_PNG_BASE64 })
  assert.equal(authFail.ok, false)
  assert.equal(authFail.error, 'RECOGNITION_FAILED')
  assert.equal((await postOcr({ action: 'getCapability' })).data.dailyRemaining, 2, '鉴权失败应退回当日个人次数')
  assert.equal(store.collection(QUOTA_COLLECTION).doc('monthly:2026-11').get().data.used, 1, '月度硬计数绝不回退')

  nextErrorCode = 'PROVIDER_TIMEOUT'
  const timeoutFail = await postOcr({ action: 'extractFoodCandidates', imageBase64: MINIMAL_PNG_BASE64 })
  assert.equal(timeoutFail.ok, false)
  assert.equal(timeoutFail.error, 'PROVIDER_TIMEOUT')
  assert.equal((await postOcr({ action: 'getCapability' })).data.dailyRemaining, 1, '超时绝不退回当日次数')
  assert.equal(store.collection(QUOTA_COLLECTION).doc('monthly:2026-11').get().data.used, 2)
})

test('ocrService：getOcrCapability 兼容旧后端降级 + recognizePackageImage 三档阶梯二次压缩', async (t) => {
  const REVIEW_URL = 'https://fridge.playgamelab.cn/fridge-review/v2'
  const RELEASE_URL = 'https://fridge.playgamelab.cn/fridge-api/v2'
  let isReviewEnv = true
  let capHandler = async () => ({})
  const sentImages = []

  stubModules(['services/backendService.js', 'services/ocrService.js'], {
    'services/backendService.js': {
      REVIEW_BASE_URL: REVIEW_URL, RELEASE_BASE_URL: RELEASE_URL,
      getBaseUrl: () => (isReviewEnv ? REVIEW_URL : RELEASE_URL),
      isReviewEnvironment: () => isReviewEnv,
      ocrCapability: () => capHandler(),
      ocr: async ({ imageBase64 }) => { sentImages.push(imageBase64); return { ok: true } },
    },
  }, t)
  const ocrService = require('../services/ocrService')

  capHandler = async () => ({ enabled: false, configured: true, monthlyExhausted: false, dailyExhausted: false, dailyRemaining: 10, legacyServer: true })
  const exact = await ocrService.getOcrCapability()
  assert.equal(exact.enabled, false)
  assert.equal(exact.dailyRemaining, 10)
  assert.equal(exact.legacyServer, undefined)

  const makeErr = (props) => Object.assign(new Error('操作无效'), {
    code: 'INVALID_ACTION', statusCode: 200, baseUrl: REVIEW_URL, requestPath: '/ocr', requestAction: 'getCapability', responseOk: false, ...props,
  })
  isReviewEnv = true
  capHandler = async () => { throw makeErr() }
  assert.deepEqual(await ocrService.getOcrCapability(), {
    enabled: true, configured: true, monthlyExhausted: false, dailyExhausted: false, dailyRemaining: null, legacyServer: true,
  })

  for (const [review, fn] of [
    [true, async () => { throw makeErr({ requestPath: '/session', requestAction: '' }) }],
    [true, async () => { throw makeErr({ responseOk: undefined }) }],
    [true, async () => { throw makeErr({ statusCode: 404 }) }],
    [false, async () => { throw makeErr({ baseUrl: RELEASE_URL }) }],
    [true, async () => ({ enabled: true, configured: true })],
    [true, async () => { throw new Error('network failed') }],
    [true, async () => ({ unexpected: true })],
  ]) {
    isReviewEnv = review
    capHandler = fn
    const res = await ocrService.getOcrCapability()
    assert.equal(res.unavailable, true)
    assert.equal(res.enabled, false)
  }

  isReviewEnv = true
  capHandler = async () => { throw Object.assign(new Error('not found'), { code: 'NOT_FOUND', statusCode: 404 }) }
  assert.deepEqual(await ocrService.getOcrCapability(), {
    enabled: false, configured: false, monthlyExhausted: false, dailyExhausted: false, dailyRemaining: null, unavailable: true,
  })

  const tooLargeBase64 = 'A'.repeat(560 * 1024)
  const smallBase64 = 'B'.repeat(40 * 1024)
  const compressCalls = []
  const createWxStub = (sizeByPath) => ({
    compressImage({ src, quality, compressedWidth, success }) {
      compressCalls.push({ src, quality, compressedWidth })
      success({ tempFilePath: `${src}#${compressedWidth}x${quality}` })
    },
    getFileSystemManager: () => ({ readFile: ({ filePath, success }) => success({ data: sizeByPath[filePath] || tooLargeBase64 }) }),
  })
  await ocrService.recognizePackageImage('/tmp/big.jpg', {
    wxApi: createWxStub({ '/tmp/big.jpg#1280x72': tooLargeBase64, '/tmp/big.jpg#960x50': tooLargeBase64, '/tmp/big.jpg#800x38': smallBase64 }),
  })
  assert.deepEqual(compressCalls, [
    { src: '/tmp/big.jpg', quality: 72, compressedWidth: 1280 },
    { src: '/tmp/big.jpg', quality: 50, compressedWidth: 960 },
    { src: '/tmp/big.jpg', quality: 38, compressedWidth: 800 },
  ])
  assert.deepEqual(sentImages, [smallBase64])
  await assert.rejects(ocrService.recognizePackageImage('/tmp/huge.jpg', { wxApi: createWxStub({}) }), { code: 'IMAGE_TOO_LARGE' })
})

test('ocrCapture：跨年日期胶囊显示完整年份、保护手填字段、仅保质期不伪造生产日、隐私提示人话化', () => {
  const chipsOf = (vals) => buildOcrDateChips({ dates: { candidates: vals.map((value) => ({ value })) } }, { today: TODAY })
  assert.equal(chipsOf(['2026-11-20', '2026-12-01'])[0].label, '采用 11-20 生产 · 12-01 到期')
  const cross = chipsOf(['2026-12-20', '2027-01-10'])
  assert.equal(cross[0].label, '采用 2026-12-20 生产 · 2027-01-10 到期')
  assert.equal(cross[1].label, '2026-12-20 设为到期日')
  assert.equal(chipsOf(['2027-03-01'])[0].label, '2027-03-01 设为到期日')

  const review = sanitizeRecognitionCandidate({
    fields: {
      name: { value: '酸奶', confidence: 0.95 }, category: { value: '乳制品', confidence: 0.95 },
      storageLocation: { value: '冷冻', confidence: 0.95 }, quantity: { value: 4, confidence: 0.92 },
      expireDate: { value: '2026-12-10', confidence: 0.94 },
    },
  })
  const protectedRes = applyOcrCandidateToForm(
    { ...EMPTY_FORM, name: '手填有机奶', category: '饮品', quantityTracked: true, quantity: 2, productionDate: '2026-11-20', shelfLifeDays: '10', expireDate: '2026-11-30' },
    review,
    { today: TODAY, dateMode: 'production', manualFields: { name: true, category: true, storageLocation: true, quantity: true, dateMode: true, productionDate: true, shelfLifeDays: true, expireDate: true } },
  )
  assert.equal(protectedRes.form.name, '手填有机奶')
  assert.equal(protectedRes.form.category, '饮品')
  assert.equal(protectedRes.form.storageLocation, '冷藏')
  assert.equal(protectedRes.form.quantity, 2)
  assert.equal(protectedRes.dateMode, 'production')
  assert.equal(protectedRes.form.expireDate, '2026-11-30')
  for (const f of ['name', 'category', 'storageLocation', 'quantity', 'dateMode']) assert.ok(protectedRes.skippedFields.includes(f))

  const shelfOnly = applyEmpty(sanitizeRecognitionCandidate({ fields: { name: { value: '挂面', confidence: 0.92 }, shelfLifeDays: { value: 180, confidence: 0.93 } } }))
  assert.equal(shelfOnly.form.shelfLifeDays, '180')
  assert.equal(shelfOnly.form.productionDate, '')
  assert.equal(shelfOnly.form.expireDate, '')
  assert.equal(shelfOnly.awaitingProductionDate, true)
  assert.ok(shelfOnly.appliedFields.includes('shelfLifeDays'))
  assert.equal(shelfOnly.ocrBanner.tone, 'warn')
  assert.match(shelfOnly.ocrBanner.text, /已识别保质期 180 天，请点选包装上的生产日期/)

  const afterScan1 = applyOcrCandidateToForm(
    { ...EMPTY_FORM, productionDate: TODAY },
    sanitizeRecognitionCandidate({
      fields: { name: { value: '鲜牛奶', confidence: 0.95 }, category: { value: '乳制品', confidence: 0.95 }, storageLocation: { value: '冷藏', confidence: 0.95 }, expireDate: { value: '2026-12-03', confidence: 0.95 } },
    }),
    { today: TODAY },
  )
  for (const f of ['name', 'category', 'expireDate', 'dateMode']) assert.ok(afterScan1.appliedFields.includes(f))

  const afterScan2 = applyOcrCandidateToForm(
    { ...afterScan1.form, category: '饮品' },
    sanitizeRecognitionCandidate({
      fields: { name: { value: '希腊酸奶', confidence: 0.95 }, category: { value: '速冻', confidence: 0.95 }, storageLocation: { value: '冷冻', confidence: 0.95 }, productionDate: { value: '2026-11-20', confidence: 0.94 }, shelfLifeDays: { value: 14, confidence: 0.94 } },
    }),
    {
      today: TODAY, dateMode: afterScan1.dateMode, expireModeDate: afterScan1.expireModeDate,
      manualFields: { ...afterScan1.manualFields, category: true },
      ocrAppliedFields: afterScan1.appliedFields.filter((f) => f !== 'category'),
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
  for (const invalid of [0, -1, 1.5, 'abc', '0']) assert.throws(() => resolveMonthlyLimit(invalid), RangeError)

  const store = openStore(':memory:')
  const reviewStore = openStore(':memory:')
  const liveStore = openStore(':memory:')
  const sharedQuotaStore = openStore(':memory:')
  t.after(() => { store.close(); reviewStore.close(); liveStore.close(); sharedQuotaStore.close() })

  store.collection(QUOTA_COLLECTION).doc('monthly:2026-11').set({ data: { month: '2026-11', used: 850, exhausted: false } })
  const mockProvider = { isConfigured: true, async recognize() { return { detections: [{ text: '鲜牛奶', confidence: 0.95 }] } } }
  const clamped = createOcrHandler(store, { enabled: true, monthlyLimit: 900, dailyUserLimit: 15, provider: mockProvider, now: NOW_2026_11_26 })
  assert.equal((await clamped('user-1', { action: 'getCapability' })).data.monthlyExhausted, true)
  const blocked = await clamped('user-1', { action: 'extractFoodCandidates', imageBase64: MINIMAL_PNG_BASE64 })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.error, 'QUOTA_MONTHLY_EXHAUSTED')

  const sharedOpts = { enabled: true, monthlyLimit: 2, provider: mockProvider, now: NOW_2026_11_26 }
  const reviewOcr = createOcrHandler(sharedQuotaStore, sharedOpts)
  const liveOcr = createOcrHandler(sharedQuotaStore, sharedOpts)
  assert.equal((await reviewOcr('u-review', { action: 'extractFoodCandidates', imageBase64: MINIMAL_PNG_BASE64 })).ok, true)
  assert.equal((await liveOcr('u-live', { action: 'extractFoodCandidates', imageBase64: MINIMAL_PNG_BASE64 })).ok, true)
  const third = await liveOcr('u-live', { action: 'extractFoodCandidates', imageBase64: MINIMAL_PNG_BASE64 })
  assert.equal(third.ok, false)
  assert.equal(third.error, 'QUOTA_MONTHLY_EXHAUSTED')
  assert.equal(reviewStore.collection(QUOTA_COLLECTION).get().data.length, 0)
  assert.equal(liveStore.collection(QUOTA_COLLECTION).get().data.length, 0)
})

test('P1-B：ocrExtractor 同行双日期严格按标签与日期位置归类，不互换倒置标签', () => {
  const inverted = extractCandidatePayload([{ text: '生产日期 2026-12-10 保质期至 2026-11-20', confidence: 0.94 }], { today: TODAY })
  assert.deepEqual(inverted.dateCandidates, [
    { kind: 'production', value: '2026-12-10', confidence: 0.94 },
    { kind: 'expire', value: '2026-11-20', confidence: 0.94 },
  ])
  const sanitizedConflict = sanitizeRecognitionCandidate(inverted)
  assert.equal(sanitizedConflict.dates.conflict, true)
  assert.ok(sanitizedConflict.dates.conflictCodes.includes('date_order_conflict'))

  const expireFirst = extractCandidatePayload([{ text: '保质期至 2026-12-10 生产日期 2026-11-20', confidence: 0.93 }], { today: TODAY })
  assert.deepEqual(expireFirst.dateCandidates, [
    { kind: 'expire', value: '2026-12-10', confidence: 0.93 },
    { kind: 'production', value: '2026-11-20', confidence: 0.93 },
  ])
  const sanitizedNormal = sanitizeRecognitionCandidate(expireFirst)
  assert.equal(sanitizedNormal.dates.conflict, false)
  assert.equal(sanitizedNormal.dates.productionDate, '2026-11-20')
  assert.equal(sanitizedNormal.dates.expireDate, '2026-12-10')

  const guoqiInverted = extractCandidatePayload([{ text: '生产日期 2026-12-10 过期日期 2026-11-20', confidence: 0.94 }], { today: TODAY })
  assert.deepEqual(guoqiInverted.dateCandidates, [
    { kind: 'production', value: '2026-12-10', confidence: 0.94 },
    { kind: 'expire', value: '2026-11-20', confidence: 0.94 },
  ])
  const conflictReview = sanitizeRecognitionCandidate(guoqiInverted)
  assert.equal(conflictReview.dates.conflict, true)
  const conflictChips = buildOcrDateChips(conflictReview, { today: TODAY })
  assert.ok(conflictChips.length > 0)
  assert.equal(conflictChips.some((c) => c.action === 'pair'), false, '日期倒置冲突绝不生成重排交换后的 pair 胶囊')
  assert.match(conflictChips[0].label, /原识别生产日 12-10/)
  assert.ok(conflictChips.some((c) => /原识别到期日 11-20/.test(c.label)))

  const preserved = applyOcrCandidateToForm(
    { ...EMPTY_FORM, productionDate: '2026-11-20', shelfLifeDays: '7', expireDate: '2026-11-27' },
    sanitizeRecognitionCandidate({ fields: { name: { value: '鲜牛奶', confidence: 0.95 }, expireDate: { value: '2026-12-20', confidence: 0.95 } } }),
    { today: TODAY, dateMode: 'production', manualFields: { productionDate: true, shelfLifeDays: true } },
  )
  assert.equal(preserved.dateMode, 'production')
  assert.equal(preserved.form.productionDate, '2026-11-20')
  assert.equal(preserved.form.shelfLifeDays, '7')
  assert.equal(preserved.form.expireDate, '2026-11-27')
  assert.equal(preserved.ocrBanner.tone, 'warn')
  assert.equal(preserved.ocrDateChips.length, 1)
  assert.equal(preserved.ocrDateChips[0].action, 'expire')
  assert.equal(preserved.ocrDateChips[0].value, '2026-12-20')
})

test('R3-P1-3：backendService 与 ocrService 联调严格校验请求路径、动作与 ok:false', async (t) => {
  const { clear } = stubModules(['services/backendService.js', 'services/ocrService.js'], {}, t)
  let envVersion = 'develop'
  let sessionResponse = { statusCode: 200, data: { ok: true, data: { token: 'review-tok' } } }
  let ocrResponse = { statusCode: 200, data: { ok: false, error: 'INVALID_ACTION', message: '操作无效' } }
  let ocrCalled = 0

  global.wx = {
    getAccountInfoSync: () => ({ miniProgram: { envVersion } }),
    login: ({ success }) => success({ code: 'synthetic-code' }),
    request: ({ url, success }) => {
      if (url.endsWith('/session')) return success(sessionResponse)
      if (url.endsWith('/ocr')) { ocrCalled += 1; success(ocrResponse) }
    },
  }
  const reloadOcr = () => { clear(); return require('../services/ocrService') }

  sessionResponse = { statusCode: 200, data: { ok: false, error: 'INVALID_ACTION', message: '操作无效' } }
  let ocrService = reloadOcr()
  const fromSessionErr = await ocrService.getOcrCapability()
  assert.equal(ocrCalled, 0)
  assert.equal(fromSessionErr.unavailable, true)
  assert.equal(fromSessionErr.enabled, false)
  assert.equal(fromSessionErr.legacyServer, undefined)

  sessionResponse = { statusCode: 200, data: { ok: true, data: { token: 'review-tok' } } }
  ocrResponse = { statusCode: 200, data: { error: 'INVALID_ACTION', message: '操作无效' } }
  ocrService = reloadOcr()
  const malformedErr = await ocrService.getOcrCapability()
  assert.equal(ocrCalled, 1)
  assert.equal(malformedErr.unavailable, true)
  assert.equal(malformedErr.enabled, false)

  ocrResponse = { statusCode: 200, data: { ok: false, error: 'INVALID_ACTION', message: '操作无效' } }
  const legacyOk = await ocrService.getOcrCapability()
  assert.equal(legacyOk.legacyServer, true)
  assert.equal(legacyOk.enabled, true)

  envVersion = 'release'
  const releaseBlocked = await ocrService.getOcrCapability()
  assert.equal(releaseBlocked.unavailable, true)
  assert.equal(releaseBlocked.enabled, false)

  let pendingOcrSuccess = null
  global.wx.request = ({ url, success }) => {
    if (url.endsWith('/session')) return success({ statusCode: 200, data: { ok: true, data: { token: 'tok-' + envVersion } } })
    if (url.endsWith('/ocr')) pendingOcrSuccess = success
  }
  for (const [startEnv, switchEnv, payload] of [
    ['release', 'trial', { ok: false, error: 'INVALID_ACTION', message: '操作无效' }],
    ['trial', 'release', { ok: true, data: { ...DEFAULT_OCR_CAP_ON } }],
  ]) {
    pendingOcrSuccess = null
    envVersion = startEnv
    ocrService = reloadOcr()
    const promise = ocrService.getOcrCapability()
    await new Promise((r) => setTimeout(r, 5))
    assert.ok(pendingOcrSuccess)
    envVersion = switchEnv
    pendingOcrSuccess({ statusCode: 200, data: payload })
    const res = await promise
    assert.equal(res.unavailable, true)
    assert.equal(res.enabled, false)
    assert.equal(res.legacyServer, undefined)
  }
})

test('R3-P1-4：同行混合标签单日期按紧邻前置标签就近归类并排除指向他处短语，歧义留给用户确认', () => {
  const cases = [
    [[{ text: '保质期 30 天，生产日期见封口，过期日期 2027-03-20', confidence: 0.95 }], [{ kind: 'expire', value: '2027-03-20', confidence: 0.95 }], { applyExpire: '2027-03-20' }],
    [[{ text: '过期日期见瓶身，生产日期 2026-11-20', confidence: 0.94 }], [{ kind: 'production', value: '2026-11-20', confidence: 0.94 }]],
    [[{ text: '生产日期 2026-11-20，过期日期见封口', confidence: 0.94 }], [{ kind: 'production', value: '2026-11-20', confidence: 0.94 }]],
    [[{ text: '保质期 30 天，生产日期/过期日期 2026-11-20', confidence: 0.92 }], [{ kind: 'unknown', value: '2026-11-20', confidence: 0.92 }]],
    [[{ text: '生产日期见封口，过期日期见盒盖 2027-03-20', confidence: 0.92 }], [{ kind: 'unknown', value: '2027-03-20', confidence: 0.92 }]],
    [[{ text: '2026-11-20 生产日期，过期日期见封口', confidence: 0.91 }], [{ kind: 'unknown', value: '2026-11-20', confidence: 0.91 }]],
    [[{ text: '鲜牛奶', confidence: 0.96 }, { text: '保质期 30 天', confidence: 0.95 }, { text: '生产日期见瓶身；保质期 至 2027-03-20', confidence: 0.95 }], [{ kind: 'expire', value: '2027-03-20', confidence: 0.95 }], { applyExpire: '2027-03-20' }],
    [[{ text: '生产 日期 见 袋口，有效 期至 2027-04-05', confidence: 0.94 }], [{ kind: 'expire', value: '2027-04-05', confidence: 0.94 }]],
    [[{ text: '纯牛奶', confidence: 0.96 }, { text: '保质期 30天', confidence: 0.95 }, { text: '生产日期见瓶身；保质期：至 2027-03-20', confidence: 0.95 }], [{ kind: 'expire', value: '2027-03-20', confidence: 0.95 }], { sanitizeExpire: '2027-03-20' }],
    [[{ text: '生产日期（MFG）见瓶身；保质期：至 2027-03-20', confidence: 0.95 }], [{ kind: 'expire', value: '2027-03-20', confidence: 0.95 }]],
    [[{ text: '纯牛奶', confidence: 0.96 }, { text: '保质期 30天', confidence: 0.95 }, { text: '生产日期见瓶身；保质期：（至）2027-03-20', confidence: 0.95 }], [{ kind: 'expire', value: '2027-03-20', confidence: 0.95 }], { sanitizeExpire: '2027-03-20' }],
  ]
  for (const [lines, expected, check = {}] of cases) {
    const parsed = extractCandidatePayload(lines, { today: TODAY })
    assert.deepEqual(parsed.dateCandidates, expected)
    if (check.applyExpire || check.sanitizeExpire) {
      const san = sanitizeRecognitionCandidate(parsed)
      assert.equal(san.dates.expireDate, check.applyExpire || check.sanitizeExpire)
      assert.equal(san.dates.productionDate, '')
      assert.equal(san.dates.conflict, false)
      if (check.applyExpire) {
        const applied = applyEmpty(san)
        assert.equal(applied.dateMode, 'expire')
        assert.equal(applied.form.expireDate, check.applyExpire)
        assert.equal(applied.form.productionDate, '')
      }
    }
  }

  for (const dualLines of [
    [{ text: '生产日期/保质期至 2026-11-01 2027-03-20', confidence: 0.94 }],
    [{ text: '生产/过期日期：2026-11-01 2027-03-20', confidence: 0.94 }],
    [{ text: '生产日期（MFG）／到期日期（EXP） 2026-11-01 2027-03-20', confidence: 0.94 }],
    [{ text: '生产日期（MFD）／到期日期（EXP） 2026-11-01 2027-03-20', confidence: 0.94 }],
    [{ text: '生产日期（PD）／到期日期（BB） 2026-11-01 2027-03-20', confidence: 0.94 }],
    [{ text: '生产日期【PD】／到期日期【BB】 2026-11-01 2027-03-20', confidence: 0.94 }],
    [{ text: '生产日期【PD】见封口；到期日期：【BB】见瓶盖 2026-11-01 2027-03-20', confidence: 0.94 }],
    [{ text: '生产日期【PD】见封口', confidence: 0.94 }, { text: '到期日期：【BB】见瓶盖', confidence: 0.94 }, { text: '2026-11-01', confidence: 0.93 }, { text: '2027-03-20', confidence: 0.93 }],
  ]) {
    const parsed = extractCandidatePayload(dualLines, { today: TODAY })
    const conf = dualLines.at(-1).confidence
    assert.deepEqual(parsed.dateCandidates, [
      { kind: 'unknown', value: '2026-11-01', confidence: conf },
      { kind: 'unknown', value: '2027-03-20', confidence: conf },
    ])
    assert.equal(applyEmpty(sanitizeRecognitionCandidate(parsed)).form.expireDate, '', '双标签双日期绝不得自动预填到期日')
  }
})

test('R3-P0-2：resolveOcrServerConfig 强制共享账本或显式角色限额（review<=150 + live<=700 <= 850）', () => {
  assert.equal(MAX_REVIEW_UNSHARED_LIMIT, 150)
  assert.equal(MAX_LIVE_UNSHARED_LIMIT, 700)
  assert.equal(MAX_UNSHARED_MONTHLY_LIMIT, 700)
  assert.ok(MAX_REVIEW_UNSHARED_LIMIT + MAX_LIVE_UNSHARED_LIMIT <= MAX_MONTHLY_LIMIT)

  assert.equal(resolveOcrServerConfig({ FRIDGE_DB: '/tmp/live.sqlite', OCR_ENABLED: 'false' }).ocr.enabled, false)

  const invalidConfigs = [
    { FRIDGE_DB: '/tmp/live.sqlite', OCR_ENABLED: 'true' },
    { FRIDGE_DB: '/tmp/live.sqlite', OCR_ENABLED: 'true', OCR_MONTHLY_LIMIT: '700' },
    { FRIDGE_DB: '/tmp/review.sqlite', OCR_ENABLED: 'true', OCR_MONTHLY_LIMIT: '150' },
    ...['', 'staging', 'REVIEW', 'LIVE', 'constructor'].map((r) => ({ FRIDGE_DB: '/tmp/review.sqlite', OCR_ENABLED: 'true', OCR_INSTANCE_ROLE: r, OCR_MONTHLY_LIMIT: '100' })),
    ...[undefined, '', '0', '-1', '1.5', '151', '700'].map((lim) => ({ FRIDGE_DB: '/tmp/review.sqlite', OCR_ENABLED: 'true', OCR_INSTANCE_ROLE: 'review', ...(lim !== undefined ? { OCR_MONTHLY_LIMIT: lim } : {}) })),
    ...[undefined, '', '0', '701', '850'].map((lim) => ({ FRIDGE_DB: '/tmp/live.sqlite', OCR_ENABLED: 'true', OCR_INSTANCE_ROLE: 'live', ...(lim !== undefined ? { OCR_MONTHLY_LIMIT: lim } : {}) })),
    { FRIDGE_DB: '/tmp/live.sqlite', OCR_QUOTA_DB: '/tmp/./live.sqlite', OCR_ENABLED: 'true', OCR_MONTHLY_LIMIT: '850' },
    { FRIDGE_DB: '/tmp/live.sqlite', OCR_QUOTA_DB: ':memory:', OCR_ENABLED: 'true', OCR_MONTHLY_LIMIT: '850' },
  ]
  for (const cfg of invalidConfigs) assert.throws(() => resolveOcrServerConfig(cfg), RangeError)

  const splitProd = resolveOcrServerConfig({ FRIDGE_DB: '/tmp/live.sqlite', OCR_ENABLED: 'true', OCR_INSTANCE_ROLE: 'live', OCR_MONTHLY_LIMIT: '700' })
  assert.equal(splitProd.usesSharedQuotaDb, false)
  assert.equal(splitProd.instanceRole, 'live')
  assert.equal(splitProd.ocr.monthlyLimit, 700)

  const splitReview = resolveOcrServerConfig({ FRIDGE_DB: '/tmp/review.sqlite', OCR_ENABLED: 'true', OCR_INSTANCE_ROLE: 'review', OCR_MONTHLY_LIMIT: '150' })
  assert.equal(splitReview.usesSharedQuotaDb, false)
  assert.equal(splitReview.instanceRole, 'review')
  assert.equal(splitReview.ocr.monthlyLimit, 150)

  const shared = resolveOcrServerConfig({ FRIDGE_DB: '/tmp/review.sqlite', OCR_QUOTA_DB: '/tmp/shared-ocr-quota.sqlite', OCR_ENABLED: 'true', OCR_MONTHLY_LIMIT: '900' })
  assert.equal(shared.usesSharedQuotaDb, true)
  assert.equal(shared.quotaDbPath, '/tmp/shared-ocr-quota.sqlite')
  assert.equal(shared.ocr.monthlyLimit, 850)
})

test('R4-P0-2：符号链接别名拦截与 verifyDualInstanceOcrConfig 双实例联合总额门禁', (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fridge-ocr-cfg-'))
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }))

  const p = (name) => path.join(tempRoot, name)
  const [reviewDb, liveDb, sharedQuotaDb, otherQuotaDb] = ['review.sqlite', 'live.sqlite', 'shared-quota.sqlite', 'other-quota.sqlite'].map(p)
  for (const f of [reviewDb, liveDb, sharedQuotaDb, otherQuotaDb]) fs.writeFileSync(f, '')

  const liveFileSymlink = p('live-alias.sqlite')
  const dirSymlink = p('dir-alias')
  const danglingTarget = p('future-live.sqlite')
  const danglingSymlink = p('future-alias.sqlite')
  const missingTargetDir = p('missing-target-dir')
  const danglingDirSymlink = p('dangling-dir-link')
  const dirA = p('dir-a')
  const dirBSub = path.join(p('dir-b'), 'sub')
  fs.mkdirSync(dirA, { recursive: true })
  fs.mkdirSync(dirBSub, { recursive: true })
  const quotaInA = path.join(dirA, 'quota.sqlite')
  const quotaInB = path.join(p('dir-b'), 'quota.sqlite')
  fs.writeFileSync(quotaInA, '')
  fs.writeFileSync(quotaInB, '')
  const linkAToBSub = path.join(dirA, 'link-to-b-sub')
  const loopA = p('loop-a')
  const loopB = p('loop-b')
  const liveHardlink = p('live-hardlink.sqlite')
  fs.symlinkSync(liveDb, liveFileSymlink)
  fs.symlinkSync(tempRoot, dirSymlink)
  fs.symlinkSync(danglingTarget, danglingSymlink)
  fs.symlinkSync(missingTargetDir, danglingDirSymlink)
  fs.symlinkSync(dirBSub, linkAToBSub)
  fs.symlinkSync(loopB, loopA)
  fs.symlinkSync(loopA, loopB)
  fs.linkSync(liveDb, liveHardlink)
  const symlinkParentTraversalPath = `${linkAToBSub}${path.sep}..${path.sep}quota.sqlite`

  for (const cfg of [
    { FRIDGE_DB: liveDb, OCR_QUOTA_DB: liveFileSymlink, OCR_ENABLED: 'true', OCR_MONTHLY_LIMIT: '850' },
    { FRIDGE_DB: liveDb, OCR_QUOTA_DB: path.join(dirSymlink, 'live.sqlite'), OCR_ENABLED: 'true', OCR_MONTHLY_LIMIT: '850' },
    { FRIDGE_DB: danglingTarget, OCR_QUOTA_DB: danglingSymlink, OCR_ENABLED: 'true', OCR_MONTHLY_LIMIT: '850' },
    { FRIDGE_DB: reviewDb, OCR_QUOTA_DB: 'quota.sqlite', OCR_ENABLED: 'true', OCR_MONTHLY_LIMIT: '850' },
    { FRIDGE_DB: path.join(missingTargetDir, 'live.sqlite'), OCR_QUOTA_DB: path.join(danglingDirSymlink, 'live.sqlite'), OCR_ENABLED: 'true', OCR_MONTHLY_LIMIT: '850' },
    { FRIDGE_DB: reviewDb, OCR_QUOTA_DB: path.join(loopA, 'quota.sqlite'), OCR_ENABLED: 'true', OCR_MONTHLY_LIMIT: '850' },
    { FRIDGE_DB: reviewDb, OCR_QUOTA_DB: sharedQuotaDb, OCR_ENABLED: 'true', OCR_INSTANCE_ROLE: 'staging', OCR_MONTHLY_LIMIT: '850' },
    { FRIDGE_DB: liveDb, OCR_QUOTA_DB: liveHardlink, OCR_ENABLED: 'true', OCR_MONTHLY_LIMIT: '850' },
    { FRIDGE_DB: `${liveDb}${path.sep}.`, OCR_ENABLED: 'false' },
    { FRIDGE_DB: `${liveDb}${path.sep}`, OCR_ENABLED: 'false' },
  ]) assert.throws(() => resolveOcrServerConfig(cfg), RangeError)

  for (const [revCfg, liveCfg] of [
    [{ FRIDGE_DB: reviewDb, OCR_QUOTA_DB: sharedQuotaDb, OCR_ENABLED: 'true', OCR_MONTHLY_LIMIT: '850' }, { FRIDGE_DB: liveDb, OCR_QUOTA_DB: otherQuotaDb, OCR_ENABLED: 'true', OCR_MONTHLY_LIMIT: '850' }],
    [{ FRIDGE_DB: reviewDb, OCR_ENABLED: 'true', OCR_INSTANCE_ROLE: 'live', OCR_MONTHLY_LIMIT: '700' }, { FRIDGE_DB: liveDb, OCR_ENABLED: 'true', OCR_INSTANCE_ROLE: 'live', OCR_MONTHLY_LIMIT: '700' }],
    [{ FRIDGE_DB: reviewDb, OCR_ENABLED: 'true', OCR_INSTANCE_ROLE: 'live', OCR_MONTHLY_LIMIT: '700' }, { FRIDGE_DB: liveDb, OCR_ENABLED: 'true', OCR_INSTANCE_ROLE: 'review', OCR_MONTHLY_LIMIT: '150' }],
    [{ FRIDGE_DB: reviewDb, OCR_QUOTA_DB: sharedQuotaDb, OCR_ENABLED: 'true', OCR_MONTHLY_LIMIT: '850' }, { FRIDGE_DB: liveDb, OCR_ENABLED: 'true', OCR_INSTANCE_ROLE: 'live', OCR_MONTHLY_LIMIT: '700' }],
    [{ FRIDGE_DB: reviewDb, OCR_QUOTA_DB: liveFileSymlink, OCR_ENABLED: 'true', OCR_MONTHLY_LIMIT: '850' }, { FRIDGE_DB: liveDb, OCR_ENABLED: 'false' }],
    [{ FRIDGE_DB: reviewDb, OCR_QUOTA_DB: 'quota.sqlite', OCR_ENABLED: 'true', OCR_MONTHLY_LIMIT: '850' }, { FRIDGE_DB: liveDb, OCR_QUOTA_DB: './quota.sqlite', OCR_ENABLED: 'true', OCR_MONTHLY_LIMIT: '850' }],
    [{ FRIDGE_DB: 'review.sqlite', OCR_ENABLED: 'false' }, { FRIDGE_DB: liveDb, OCR_ENABLED: 'false' }],
    [{ FRIDGE_DB: liveDb, OCR_ENABLED: 'false' }, { FRIDGE_DB: path.join(dirSymlink, 'live.sqlite'), OCR_ENABLED: 'false' }],
    [{ FRIDGE_DB: path.join(danglingDirSymlink, 'shared.sqlite'), OCR_ENABLED: 'false' }, { FRIDGE_DB: path.join(missingTargetDir, 'shared.sqlite'), OCR_ENABLED: 'false' }],
    [{ FRIDGE_DB: reviewDb, OCR_ENABLED: 'true', OCR_INSTANCE_ROLE: 'live', OCR_MONTHLY_LIMIT: '700' }, { FRIDGE_DB: liveDb, OCR_ENABLED: 'false' }],
    [{ FRIDGE_DB: reviewDb, OCR_ENABLED: 'false' }, { FRIDGE_DB: liveDb, OCR_ENABLED: 'true', OCR_INSTANCE_ROLE: 'review', OCR_MONTHLY_LIMIT: '150' }],
    [{ FRIDGE_DB: reviewDb, OCR_QUOTA_DB: symlinkParentTraversalPath, OCR_ENABLED: 'true', OCR_MONTHLY_LIMIT: '850' }, { FRIDGE_DB: liveDb, OCR_QUOTA_DB: quotaInA, OCR_ENABLED: 'true', OCR_MONTHLY_LIMIT: '850' }],
    [{ FRIDGE_DB: symlinkParentTraversalPath, OCR_ENABLED: 'false' }, { FRIDGE_DB: quotaInB, OCR_ENABLED: 'false' }],
    [{ FRIDGE_DB: liveHardlink, OCR_ENABLED: 'false' }, { FRIDGE_DB: liveDb, OCR_ENABLED: 'false' }],
    [{ FRIDGE_DB: reviewDb, OCR_QUOTA_DB: liveHardlink, OCR_ENABLED: 'true', OCR_MONTHLY_LIMIT: '850' }, { FRIDGE_DB: liveDb, OCR_ENABLED: 'false' }],
  ]) assert.throws(() => verifyDualInstanceOcrConfig(revCfg, liveCfg), RangeError)

  const sharedDual = verifyDualInstanceOcrConfig(
    { FRIDGE_DB: reviewDb, OCR_QUOTA_DB: sharedQuotaDb, OCR_ENABLED: 'true', OCR_MONTHLY_LIMIT: '850' },
    { FRIDGE_DB: liveDb, OCR_QUOTA_DB: path.join(dirSymlink, 'shared-quota.sqlite'), OCR_ENABLED: 'true', OCR_MONTHLY_LIMIT: '850' },
  )
  assert.equal(sharedDual.ok, true)
  assert.equal(sharedDual.mode, 'shared')
  assert.equal(sharedDual.combinedMonthlyLimit, 850)

  const splitDual = verifyDualInstanceOcrConfig(
    { FRIDGE_DB: reviewDb, OCR_ENABLED: 'true', OCR_INSTANCE_ROLE: 'review', OCR_MONTHLY_LIMIT: '150' },
    { FRIDGE_DB: liveDb, OCR_ENABLED: 'true', OCR_INSTANCE_ROLE: 'live', OCR_MONTHLY_LIMIT: '700' },
  )
  assert.equal(splitDual.ok, true)
  assert.equal(splitDual.mode, 'split')
  assert.equal(splitDual.combinedMonthlyLimit, 850)

  const origStatSync = fs.statSync
  t.after(() => { fs.statSync = origStatSync })
  const [realReview, realLive] = [fs.realpathSync(reviewDb), fs.realpathSync(liveDb)]
  fs.statSync = (targetPath, opts) => {
    if (opts && opts.bigint) {
      if (targetPath === realReview) return { dev: 16777234n, ino: 1152921500312611958n }
      if (targetPath === realLive) return { dev: 16777234n, ino: 1152921500312611924n }
    }
    return origStatSync(targetPath, opts)
  }
  assert.equal(verifyDualInstanceOcrConfig({ FRIDGE_DB: reviewDb, OCR_ENABLED: 'false' }, { FRIDGE_DB: liveDb, OCR_ENABLED: 'false' }).ok, true)
})

test('R5：ocrService 返回能力后、item-form 应用前从 trial 切到 release，现代与旧审核回执均不得开启 OCR 入口', async (t) => {
  const { clear } = stubModules(['services/backendService.js', 'services/ocrService.js'], {}, t)
  for (const mode of ['modern', 'legacy']) {
    let envVersion = 'trial'
    global.wx = {
      getAccountInfoSync: () => ({ miniProgram: { envVersion } }),
      login: ({ success }) => success({ code: 'synthetic-code' }),
      request: ({ url, success }) => {
        if (url.endsWith('/session')) return success({ statusCode: 200, data: { ok: true, data: { token: 'tok-' + mode } } })
        if (url.endsWith('/ocr')) {
          success({
            statusCode: 200,
            data: mode === 'modern'
              ? { ok: true, data: { ...DEFAULT_OCR_CAP_ON, dailyRemaining: 10 } }
              : { ok: false, error: 'INVALID_ACTION', message: '操作无效' },
          })
        }
      },
    }
    clear()
    const realOcr = require('../services/ocrService')
    const resolvedCap = await realOcr.getOcrCapability()
    assert.equal(resolvedCap.enabled, true)

    const deferredCap = new Promise((resolve) => setTimeout(() => { envVersion = 'release'; resolve(resolvedCap) }, 0))
    const page = createFormPage({
      ocrServiceOverrides: { ...realOcr, getOcrCapability: () => deferredCap },
      reminderServiceOverrides: { prefetchSubscribePreference: async () => null },
      setTimeoutImpl: setTimeout, clearTimeoutImpl: clearTimeout,
    })
    page.initialScope = 'personal'
    await page.probeOcrCapability()
    assert.equal(page.data.ocrVisible, false, `${mode} 回执在切到 release 后绝不得开启表单 OCR 入口`)
    assert.equal(page.data.ocrDisabled, true)
  }
})

test('R6：reminderService 返回 trial 拒绝偏好后、item-form 应用/提交前切到 release，绝不阻塞 release 订阅弹窗', async (t) => {
  const { clear } = stubModules(['services/backendService.js', 'services/reminderService.js'], {}, t)
  let envVersion = 'trial'
  let subscribeCalls = 0
  global.wx = {
    getAccountInfoSync: () => ({ miniProgram: { envVersion } }),
    login: ({ success }) => success({ code: 'synthetic-code' }),
    getSetting: ({ success }) => success({ subscriptionsSetting: { mainSwitch: true, itemSettings: { 'tpl-trial-r6': 'reject', 'tpl-live-r6': 'accept' } } }),
    requestSubscribeMessage: ({ tmplIds, success }) => { subscribeCalls += 1; success({ [tmplIds[0]]: 'accept', errMsg: 'requestSubscribeMessage:ok' }) },
    request: ({ url, data, success }) => {
      if (url.endsWith('/session')) return success({ statusCode: 200, data: { ok: true, data: { token: 'tok-' + url } } })
      if (url.endsWith('/personal') && data && data.action === 'getReminderConfig') {
        return success({ statusCode: 200, data: { ok: true, data: { templateId: url.includes('/fridge-review/') ? 'tpl-trial-r6' : 'tpl-live-r6' } } })
      }
      if (url.endsWith('/personal') && data && data.action === 'createReminder') success({ statusCode: 200, data: { ok: true, data: { _id: 'rem-r6' } } })
    },
  }
  clear()
  const realReminder = require('../services/reminderService')
  const trialRejectedPref = await realReminder.prefetchSubscribePreference()
  assert.equal(trialRejectedPref.permanentlyRejected, true)
  envVersion = 'release'
  const liveReadyPref = await realReminder.prefetchSubscribePreference()
  assert.equal(liveReadyPref.templateReady, true)
  assert.equal(liveReadyPref.permanentlyRejected, false)

  envVersion = 'trial'
  const deferredPref = new Promise((resolve) => setTimeout(() => { envVersion = 'release'; resolve(trialRejectedPref) }, 0))
  const page = createFormPage({
    reminderServiceOverrides: { ...realReminder, prefetchSubscribePreference: () => deferredPref },
    setTimeoutImpl: setTimeout, clearTimeoutImpl: clearTimeout,
  })
  page.initialScope = 'personal'
  await page.prefetchSubscribePref()
  assert.equal(page.subscribePref, null, '跨环境返回的生产/审核偏好绝不得写入表单')
  page.setData({ today: '2026-11-27', dateMode: 'expire', form: { ...page.data.form, name: '鲜牛奶', expireDate: '2026-12-05' } })
  await page.handleSubmit()
  assert.equal(subscribeCalls, 1, '切到 release 后保存必须正常弹出 1 次订阅弹窗')
})

test('R7：同环境轮换提醒模板后旧表单不再沿用旧模板拒绝偏好，且编辑页详情回执在并发超时后拒绝进入 ready', async (t) => {
  const modList = ['services/backendService.js', 'services/reminderService.js', 'services/familyService.js', 'services/itemService.js']
  const { clear } = stubModules(modList, {}, t)

  let activeTemplate = 'tpl-live-v1'
  let subCalls = 0
  let lastSubTmpl = ''
  global.wx = {
    getAccountInfoSync: () => ({ miniProgram: { envVersion: 'release' } }),
    login: ({ success }) => success({ code: 'synthetic-code' }),
    getSetting: ({ success }) => success({ subscriptionsSetting: { mainSwitch: true, itemSettings: { 'tpl-live-v1': 'reject', 'tpl-live-v2': 'accept' } } }),
    requestSubscribeMessage: ({ tmplIds, success }) => { subCalls += 1; lastSubTmpl = tmplIds[0]; success({ [tmplIds[0]]: 'accept', errMsg: 'requestSubscribeMessage:ok' }) },
    request: ({ url, data, success }) => {
      if (url.endsWith('/session')) return success({ statusCode: 200, data: { ok: true, data: { token: 'tok-same-env' } } })
      if (url.endsWith('/personal') && data && data.action === 'getReminderConfig') return success({ statusCode: 200, data: { ok: true, data: { templateId: activeTemplate } } })
      if (url.endsWith('/personal') && data && data.action === 'createReminder') success({ statusCode: 200, data: { ok: true, data: { _id: 'rem-rot' } } })
    },
  }
  clear()
  const realReminder = require('../services/reminderService')
  const makePage = (extra = {}) => {
    const p = createFormPage({ reminderServiceOverrides: realReminder, setTimeoutImpl: setTimeout, clearTimeoutImpl: clearTimeout, ...extra })
    p.initialScope = 'personal'
    return p
  }

  const addPage = makePage()
  await addPage.prefetchSubscribePref()
  assert.equal(addPage.subscribePref.permanentlyRejected, true)
  activeTemplate = 'tpl-live-v2'
  await realReminder.prefetchSubscribePreference()
  assert.equal(realReminder.getExpiryTemplateId(), 'tpl-live-v2')
  addPage.setData({ today: '2026-11-27', dateMode: 'expire', form: { ...addPage.data.form, name: '酸奶', expireDate: '2026-12-06' } })
  await addPage.handleSubmit()
  assert.equal(subCalls, 1, '同环境轮换新模板后绝不得沿用旧模板拒绝偏好阻塞订阅弹窗')
  assert.equal(lastSubTmpl, 'tpl-live-v2')

  activeTemplate = 'tpl-live-v1'
  subCalls = 0
  lastSubTmpl = ''
  const fgPage = makePage()
  await fgPage.prefetchSubscribePref()
  assert.equal(fgPage.subscribePref.permanentlyRejected, true)
  activeTemplate = 'tpl-live-v2'
  fgPage.onShow()
  await new Promise((r) => setTimeout(r, 15))
  assert.equal(realReminder.getExpiryTemplateId(), 'tpl-live-v2')
  assert.equal(fgPage.subscribePref.permanentlyRejected, false)
  fgPage.setData({ today: '2026-11-27', dateMode: 'expire', form: { ...fgPage.data.form, name: '纯牛奶', expireDate: '2026-12-08' } })
  await fgPage.handleSubmit()
  assert.equal(subCalls, 1)
  assert.equal(lastSubTmpl, 'tpl-live-v2')

  let resolveHangingConfig = null
  const origReq = global.wx.request
  global.wx.request = ({ url, data, success }) => {
    if (url.endsWith('/personal') && data && data.action === 'getReminderConfig') {
      resolveHangingConfig = () => success({ statusCode: 200, data: { ok: true, data: { templateId: 'tpl-live-v2' } } })
      return
    }
    return origReq({ url, data, success })
  }
  subCalls = 0
  const inFlightPage = makePage()
  inFlightPage.onShow()
  assert.equal(realReminder.isTemplateReady(), true, '已有就绪模板在回前台刷新在途期间不得瞬间退回未就绪')
  inFlightPage.setData({ today: '2026-11-27', dateMode: 'expire', form: { ...inFlightPage.data.form, name: '豆浆', expireDate: '2026-12-09' } })
  await inFlightPage.handleSubmit()
  assert.equal(subCalls, 1, '回前台刷新挂起期间立即保存仍须正常触发 1 次订阅')
  if (resolveHangingConfig) resolveHangingConfig()
  global.wx.request = origReq

  let resolveOldPref = null
  let resolveNewPref = null
  let prefCallIndex = 0
  const racePrefPage = makePage({
    reminderServiceOverrides: {
      ...realReminder,
      prefetchSubscribePreference: () => new Promise((r) => { prefCallIndex += 1; if (prefCallIndex === 1) resolveOldPref = r; else resolveNewPref = r }),
    },
  })
  const [pOld, pNew] = [racePrefPage.prefetchSubscribePref(), racePrefPage.prefetchSubscribePref()]
  resolveNewPref({ supported: true, mainSwitch: true, itemSetting: 'reject', permanentlyRejected: true, templateReady: true })
  await pNew
  assert.equal(racePrefPage.subscribePref.permanentlyRejected, true)
  resolveOldPref({ supported: true, mainSwitch: true, itemSetting: 'accept', permanentlyRejected: false, templateReady: true })
  await pOld
  assert.equal(racePrefPage.subscribePref.permanentlyRejected, true, '迟到的旧 prefetch 回执绝不得覆盖已生效的新偏好')

  const familyStorage = new Map()
  global.wx = {
    ...global.wx,
    getStorageSync: (k) => (familyStorage.has(k) ? familyStorage.get(k) : ''),
    setStorageSync: (k, v) => familyStorage.set(k, v),
    removeStorageSync: (k) => familyStorage.delete(k),
  }
  let resolveFirstGetItem = null
  const backendExports = {
    personal: async () => ({ data: null }),
    family: (action, payload) => (
      action === 'getItem' && payload && payload.itemId === 'item-1'
        ? new Promise((r) => { resolveFirstGetItem = () => r({ _id: 'item-1', name: '旧家庭鲜奶', expireDate: '2026-12-10', storageLocation: '冷藏' }) })
        : Promise.reject(new Error('network timeout'))
    ),
  }
  stubModules(['services/backendService.js', 'services/familyService.js', 'services/itemService.js'], { 'services/backendService.js': backendExports })
  const realFamily = require('../services/familyService')
  const realItem = require('../services/itemService')
  realFamily.writeCachedFamilyState({ family: { id: 'fam-edit-r7', name: 'R7测试家', status: 'active' }, membership: { id: 'm1', role: 'owner' } })

  const editPage = makePage({ extraRequire: { '../../services/familyService': realFamily, '../../services/itemService': realItem } })
  editPage.initialScope = 'family:fam-edit-r7'
  editPage.setData({ isEdit: true, id: 'item-1', loadState: 'loading' })
  const loadPromise = editPage.loadItem('item-1')
  await assert.rejects(() => realItem.getItemById('item-timeout'))
  resolveFirstGetItem()
  await loadPromise
  assert.equal(editPage.data.scopeLocked, true, '并发权限超时后迟到的详情回执必须锁页')
  assert.notEqual(editPage.data.loadState, 'ready')
  assert.equal(editPage.data.form.name, '')

  let rejectConflictNotFound = null
  backendExports.family = (action, payload) => (
    action === 'getItem' && payload && payload.itemId === 'item-conflict'
      ? new Promise((_r, rej) => { rejectConflictNotFound = () => rej(Object.assign(new Error('not found'), { code: 'ITEM_NOT_FOUND' })) })
      : Promise.reject(new Error('network timeout'))
  )
  const conflictPage = makePage({ extraRequire: { '../../services/familyService': realFamily, '../../services/itemService': realItem } })
  conflictPage.initialScope = 'family:fam-edit-r7'
  conflictPage.setData({ isEdit: true, id: 'item-conflict', loadState: 'ready', scopeLocked: false, form: { ...conflictPage.data.form, name: '旧家庭草稿奶', expireDate: '2026-12-10' } })
  const refreshPromise = conflictPage.handleRefreshConflictItem()
  await assert.rejects(() => realItem.getItemById('item-timeout-2'))
  rejectConflictNotFound()
  await refreshPromise
  assert.equal(conflictPage.data.scopeLocked, true)
  assert.equal(conflictPage.data.form.name, '')
  assert.notEqual(conflictPage.data.loadState, 'missing')
})

test('回归守护：超限数字保质期不阻断同行中文保质期、InArrears 写库失败内存熔断、HTTP 503 非腾讯结构抛上游失败', async (t) => {
  const cnFallback = extractCandidatePayload([
    { text: '保质期15年，开封后保质期七天', confidence: 0.94 },
    { text: '20261130', confidence: 0.91 },
  ], { today: '2026-12-01' })
  assert.equal(cnFallback.fields.shelfLifeDays.value, 7)
  assert.deepEqual(cnFallback.dateCandidates, [{ kind: 'production', value: '2026-11-30', confidence: 0.91 }])

  const db = openStore(':memory:')
  t.after(() => db.close())
  let txCount = 0
  let upstreamCalls = 0
  const rawRunRequest = db.runRequest.bind(db)
  db.runRequest = (fn) => (++txCount === 2 ? Promise.reject(new Error('latch write failed')) : rawRunRequest(fn))
  const provider = createTencentOcrProvider({
    secretId: 'AKID_TEST', secretKey: 'KEY_TEST',
    fetchImpl: async () => { upstreamCalls += 1; return { ok: true, status: 200, json: async () => ({ Response: { Error: { Code: 'ResourceUnavailable.InArrears' } } }) } },
  })
  const origErr = console.error
  console.error = () => {}
  t.after(() => { console.error = origErr })
  const ocr = createOcrHandler(db, { enabled: true, now: () => new Date('2026-12-01T12:00:00+08:00'), provider })
  const ev = { action: 'extractFoodCandidates', imageBase64: MINIMAL_PNG_BASE64 }
  assert.equal((await ocr('u1', ev)).error, 'QUOTA_MONTHLY_EXHAUSTED')
  assert.equal((await ocr('u1', { action: 'getCapability' })).data.monthlyExhausted, true)
  assert.equal((await ocr('u1', ev)).error, 'QUOTA_MONTHLY_EXHAUSTED')
  assert.equal(upstreamCalls, 1)

  const badHttpProvider = createTencentOcrProvider({
    secretId: 'AKID_TEST', secretKey: 'KEY_TEST',
    fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({ message: 'Service Unavailable' }) }),
  })
  await assert.rejects(badHttpProvider.recognize({ imageBase64: MINIMAL_PNG_BASE64 }), { code: 'PROVIDER_REQUEST_FAILED' })
})
