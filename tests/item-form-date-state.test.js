const test = require('node:test')
const assert = require('node:assert/strict')

const { addDays, getTodayString } = require('../utils/date')
const {
  DEFAULT_OCR_CAP_ON, createFormPage, dsEvt, flush, readFile, valEvt,
} = require('./helpers/mpHarness')

const loadForm = createFormPage
const today = getTodayString()
const yesterday = addDays(today, -1)
const tomorrow = addDays(today, 1)
const modeEvt = (mode) => dsEvt({ mode })
const dateEvt = (target, value) => dsEvt({ target }, { value })
const idxEvt = (index) => dsEvt({ index })
const daysEvt = (days) => dsEvt({ days: String(days) })
const ocrCapOn = (recognize = async () => ({})) => ({
  getOcrCapability: async () => ({ ...DEFAULT_OCR_CAP_ON }),
  recognizePackageImage: recognize,
})
const mockMedia = (p = '/tmp/mock.jpg') => async () => ({ tempFiles: [{ tempFilePath: p, size: 1000 }] })

test('清空保质期后到期日失效，保存被拦截且错误落在保质期字段并自动滚动定位', async () => {
  const saved = []
  const form = loadForm({ saved })
  form.onLoad({})
  form.handleNameInput(valEvt('牛奶'))
  assert.equal(form.data.form.expireDate, addDays(today, 7))
  form.handleShelfLifeInput(valEvt(''))
  assert.equal(form.data.form.expireDate, '')
  assert.equal(form.validateForm(), '请填写保质期天数')
  assert.equal(form.data.errors.shelfLifeDays, '请填写保质期天数')
  form.handleSubmit()
  await flush()
  assert.equal(saved.length, 0)
  assert.deepEqual(form.toasts, ['请填写保质期天数'])
  assert.equal(form.scrolls.at(-1).selector, '#field-shelfLifeDays')
})

test('保质期填 0 时界面不再显示旧到期日', () => {
  const form = loadForm()
  form.onLoad({})
  form.handleNameInput(valEvt('牛奶'))
  form.handleShelfLifeInput(valEvt('0'))
  assert.equal(form.data.form.expireDate, '')
  assert.equal(form.validateForm(), '保质期天数需要是正整数')
})

test('新增默认生产日为今天；生产日缺失时在生产日字段报错，补齐后立即清除红字', () => {
  const form = loadForm()
  form.onLoad({})
  assert.equal(form.data.form.productionDate, today, '手动新增默认带今天为生产日')
  form.data.form.productionDate = ''
  form.handleNameInput(valEvt('自制酱料'))
  form.handleShelfLifeInput(valEvt('5'))
  assert.equal(form.data.form.expireDate, '')
  assert.equal(form.validateForm(), '请选择生产日期')
  assert.equal(form.data.errors.productionDate, '请选择生产日期')
  form.handleDateConfirm(dateEvt('production', '2026-01-01'))
  assert.equal(form.data.form.expireDate, '2026-01-06')
  assert.equal(form.data.errors.productionDate, '')
  assert.equal(form.validateForm(), '')
})

test('P0-3 Verifier 真机 Bug：空表提交报错后，词库/快捷胶囊自动填值同步清除全部已解决红框红字', () => {
  const form = loadForm()
  form.onLoad({})
  form.data.form.productionDate = ''
  form.handleSubmit()
  assert.equal(form.data.errors.name, '请填写食品名称')
  assert.equal(form.data.errors.productionDate, '请选择生产日期')
  assert.equal(form.data.errors.shelfLifeDays, '请填写保质期天数')
  assert.equal(form.scrolls.at(-1).selector, '#field-name')

  form.handleNameInput(valEvt('牛奶'))
  assert.equal(form.data.form.productionDate, today)
  assert.equal(form.data.form.shelfLifeDays, '7')
  assert.equal(form.data.form.expireDate, addDays(today, 7))
  for (const k of ['name', 'productionDate', 'shelfLifeDays', 'expireDate']) assert.equal(form.data.errors[k], '')

  form.handleShelfLifeInput(valEvt(''))
  assert.equal(form.validateForm(), '请填写保质期天数')
  assert.equal(form.data.errors.shelfLifeDays, '请填写保质期天数')
  form.handleShelfLifePresetTap(daysEvt(30))
  assert.equal(form.data.form.shelfLifeDays, '30')
  assert.equal(form.data.form.expireDate, addDays(today, 30))
  assert.equal(form.data.errors.shelfLifeDays, '')
  assert.equal(form.data.errors.expireDate, '')
})

test('手改品类/分区/保质期后，顶部绿色 lexiconHint 同步刷新或收起已过期推荐内容', () => {
  const form = loadForm()
  form.onLoad({})
  form.handleNameInput(valEvt('番茄'))
  assert.equal(form.data.lexiconHint, '已按「番茄」预填品类、7天保质期和果蔬抽屉')
  form.handleShelfLifeInput(valEvt('15'))
  assert.doesNotMatch(form.data.lexiconHint, /7天保质期/)
  assert.equal(form.data.lexiconHint, '已按「番茄」预填品类和果蔬抽屉')
  form.handleCategoryTap(dsEvt({ category: '其他' }))
  form.handleLocationTap(idxEvt(form.data.locationOptions.indexOf('冷冻')))
  assert.equal(form.data.lexiconHint, '')
})

test('手改保质期为 15 天后再改名称，仍是 15 天', async () => {
  const saved = []
  const form = loadForm({ saved })
  form.onLoad({})
  form.handleNameInput(valEvt('牛奶'))
  form.handleShelfLifeInput(valEvt('15'))
  form.handleNameInput(valEvt('纯牛奶'))
  assert.equal(form.data.form.shelfLifeDays, '15')
  assert.equal(form.data.form.expireDate, addDays(today, 15))
  assert.match(form.data.lexiconHint, /建议7天保质期/)
  assert.doesNotMatch(form.data.lexiconHint, /预填[^；]*7天保质期/)
  form.handleSubmit()
  await flush()
  assert.equal(saved[0].shelfLifeDays, '15')
  assert.equal(saved[0].expireDate, addDays(today, 15))
})

test('手选的品类、分区不被词库覆盖，未动过的字段仍会补全', () => {
  const form = loadForm()
  form.onLoad({})
  form.handleCategoryTap(idxEvt(form.data.categoryOptions.indexOf('其他')))
  form.handleLocationTap(idxEvt(form.data.locationOptions.indexOf('冷冻')))
  form.handleNameInput(valEvt('番茄'))
  assert.equal(form.data.form.category, '其他')
  assert.equal(form.data.form.storageLocation, '冷冻')
  assert.equal(form.data.form.shelfLifeDays, '7')
  assert.match(form.data.lexiconHint, /^已按「番茄」预填7天保质期；建议品类「蔬菜」、放果蔬抽屉$/)
})

test('输入纯字母缩写 nn/jd 不抢改品名，展示可点选词库联想胶囊', () => {
  const form = loadForm()
  form.onLoad({})
  form.handleNameInput(valEvt('nn'))
  assert.equal(form.data.form.name, 'nn', '输入缩写时严禁中途篡改品名')
  assert.ok(form.data.lexiconSuggestions.length > 0)
  assert.equal(form.data.lexiconSuggestions[0].name, '鲜牛奶')
  assert.equal(form.data.lexiconSuggestions[0].label, '鲜牛奶 · 乳制品 · 7天')
  form.handleLexiconSuggestionTap(idxEvt(0))
  assert.equal(form.data.form.name, '鲜牛奶')
  assert.equal(form.data.form.category, '乳制品')
  assert.equal(form.data.form.shelfLifeDays, '7')
  assert.equal(form.data.form.expireDate, addDays(today, 7))
  assert.equal(form.data.lexiconSuggestions.length, 0)
})

test('用户主动切到直接选过期日模式后，词库不再强弹回生产日+保质期模式', () => {
  const form = loadForm()
  form.onLoad({})
  form.handleDateModeTap(modeEvt('expire'))
  assert.equal(form.data.manualFields.dateMode, true)
  form.handleNameInput(valEvt('牛奶'))
  assert.equal(form.data.dateMode, 'expire', '尊重用户主动选定的日期模式')
  assert.equal(form.data.form.category, '乳制品')
})

test('expire 模式下手选的到期日不被保质期或改名清掉', async () => {
  const saved = []
  const form = loadForm({ saved })
  form.onLoad({})
  form.handleNameInput(valEvt('牛奶'))
  form.handleDateModeTap(modeEvt('expire'))
  form.handleDateConfirm(dateEvt('expire', '2026-12-25'))
  assert.equal(form.data.form.expireDate, '2026-12-25')
  form.handleShelfLifeInput(valEvt(''))
  assert.equal(form.data.form.expireDate, '2026-12-25')
  form.handleNameInput(valEvt('纯牛奶'))
  assert.equal(form.data.dateMode, 'expire')
  assert.equal(form.data.form.expireDate, '2026-12-25')
  assert.equal(form.validateForm(), '')
  form.handleSubmit()
  await flush()
  assert.equal(saved[0].expireDate, '2026-12-25')
})

test('两种模式来回切换各自保留有效内容', () => {
  const form = loadForm()
  form.onLoad({})
  form.handleNameInput(valEvt('牛奶'))
  const computed = addDays(today, 7)
  form.handleDateModeTap(modeEvt('expire'))
  assert.equal(form.data.form.expireDate, computed, '首次切到 expire 时带上已算好的日期作为起点')
  form.handleDateConfirm(dateEvt('expire', '2026-12-25'))
  form.handleDateModeTap(modeEvt('production'))
  assert.equal(form.data.form.shelfLifeDays, '7')
  assert.equal(form.data.form.expireDate, computed)
  form.handleShelfLifeInput(valEvt(''))
  assert.equal(form.data.form.expireDate, '')
  form.handleDateModeTap(modeEvt('expire'))
  assert.equal(form.data.form.expireDate, '2026-12-25')
  assert.equal(form.validateForm(), '')
})

test('expire 模式保存时丢弃与到期日对不上的隐藏保质期', async () => {
  const saved = []
  const form = loadForm({ saved })
  form.onLoad({})
  form.handleNameInput(valEvt('牛奶'))
  form.handleDateModeTap(modeEvt('expire'))
  form.handleDateConfirm(dateEvt('expire', '2026-12-25'))
  form.handleSubmit()
  await flush()
  assert.equal(saved[0].shelfLifeDays, '')
  assert.equal(saved[0].expireDate, '2026-12-25')
})

test('入口一：从冷藏分区进入新增，提示与实际选中一致', () => {
  const form = loadForm()
  form.onLoad({ storageLocation: encodeURIComponent('冷藏'), smartRecommend: '1' })
  form.handleNameInput(valEvt('番茄'))
  assert.equal(form.data.form.storageLocation, '冷藏')
  assert.equal(form.data.form.category, '蔬菜')
  assert.doesNotMatch(form.data.lexiconHint, /预填[^；]*果蔬抽屉/)
  assert.equal(form.data.showLocationRecommend, true)
  assert.equal(form.data.recommendedStorageLocation, '果蔬抽屉')
  assert.equal(form.data.lexiconHint, '已按「番茄」预填品类和7天保质期')
  form.handleApplyRecommendedLocation()
  assert.equal(form.data.form.storageLocation, '果蔬抽屉')
  form.handleNameInput(valEvt('西红柿'))
  assert.equal(form.data.form.storageLocation, '果蔬抽屉')
})

test('入口一（无推荐行）：分区未采用时写成建议，手动切到推荐分区后建议消失', () => {
  const form = loadForm()
  form.onLoad({ storageLocation: encodeURIComponent('冷藏'), name: encodeURIComponent('番茄') })
  assert.equal(form.data.form.storageLocation, '冷藏')
  assert.equal(form.data.showLocationRecommend, false)
  assert.equal(form.data.lexiconHint, '已按「番茄」预填品类和7天保质期；建议放果蔬抽屉')
  form.handleLocationTap(idxEvt(form.data.locationOptions.indexOf('果蔬抽屉')))
  assert.equal(form.data.lexiconHint, '已按「番茄」预填品类和7天保质期')
})

test('入口二：通用新增，提示里的分区确实被选中', () => {
  const form = loadForm()
  form.onLoad({})
  form.handleNameInput(valEvt('番茄'))
  assert.equal(form.data.form.storageLocation, '果蔬抽屉')
  assert.equal(form.data.form.category, '蔬菜')
  assert.equal(form.data.form.shelfLifeDays, '7')
  assert.equal(form.data.lexiconHint, '已按「番茄」预填品类、7天保质期和果蔬抽屉')
})

test('入口三：编辑已有食材，回填原值，改名不触发词库', async () => {
  const form = loadForm({
    items: { a: { _id: 'a', name: '番茄', category: '其他', storageLocation: '冷藏', productionDate: '2026-11-01', shelfLifeDays: 10, expireDate: '2026-11-11', quantityTracked: false, quantity: 1, source: 'manual' } },
  })
  form.onLoad({ id: 'a' })
  await flush()
  assert.equal(form.data.loadState, 'ready')
  assert.equal(form.data.dateMode, 'production')
  assert.equal(form.data.form.expireDate, '2026-11-11')
  assert.equal(form.data.form.storageLocation, '冷藏')
  form.handleNameInput(valEvt('西红柿'))
  assert.equal(form.data.lexiconHint, '')
  assert.equal(form.data.form.category, '其他')
  assert.equal(form.data.form.storageLocation, '冷藏')
  assert.equal(form.data.form.shelfLifeDays, 10)
})

test('编辑旧数据：已存到期日与生产日+保质期对不上时，原样以 expire 模式展示', async () => {
  const form = loadForm({
    items: {
      b: { _id: 'b', name: '酸奶', category: '乳制品', storageLocation: '冷藏', productionDate: '2026-11-01', shelfLifeDays: 10, expireDate: '2026-11-20' },
      c: { _id: 'c', name: '旧数据', category: '其他', storageLocation: '保鲜', expireDate: '' },
    },
  })
  form.onLoad({ id: 'b' })
  await flush()
  assert.equal(form.data.dateMode, 'expire')
  assert.equal(form.data.form.expireDate, '2026-11-20')

  const legacy = loadForm({ items: { c: { _id: 'c', name: '旧数据', category: '其他', storageLocation: '保鲜', expireDate: '2026-02-31' } } })
  legacy.onLoad({ id: 'c' })
  await flush()
  assert.equal(legacy.data.dateMode, 'expire')
  assert.equal(legacy.validateForm(), '过期日期无效，请重新选择')
})

test('品类默认展示常用 6 项，展开或词库命中次要品类时自动展示全部 12 项', () => {
  const form = loadForm()
  form.onLoad({})
  assert.equal(form.data.showAllCategories, false)
  assert.equal(form.data.visibleCategories.length, 6)
  form.handleToggleCategories()
  assert.equal(form.data.showAllCategories, true)
  assert.equal(form.data.visibleCategories.length, 12)
  form.handleToggleCategories()
  assert.equal(form.data.showAllCategories, false)
  assert.equal(form.data.visibleCategories.length, 6)
  form.handleNameInput(valEvt('速冻水饺'))
  assert.equal(form.data.form.category, '速冻')
  assert.equal(form.data.showAllCategories, true)
  assert.equal(form.data.visibleCategories.length, 12)
  form.handleCategoryTap(dsEvt({ category: '蔬菜' }))
  assert.equal(form.data.form.category, '蔬菜')
})

test('R2-P0-4 OCR 严格能力校验：默认隐藏、缺字段/伪造 legacyServer/网络失败一律隐藏，合法结构与耗尽态按契约展示', async () => {
  let resolveCap
  let chooseCalls = 0
  const countChoose = async () => { chooseCalls += 1; return { tempFiles: [] } }
  const pendingForm = loadForm({
    ocrServiceOverrides: { getOcrCapability: () => new Promise((r) => { resolveCap = r }), recognizePackageImage: async () => ({}) },
    chooseMediaImpl: countChoose,
  })
  pendingForm.onLoad({})
  assert.equal(pendingForm.data.ocrVisible, false, '初始默认隐藏 OCR 入口')
  assert.equal(pendingForm.data.ocrCapabilityReady, false)
  await pendingForm.handleOcrScanTap()
  assert.equal(chooseCalls, 0, '能力未确认前严禁调用 chooseMedia')

  resolveCap({ ...DEFAULT_OCR_CAP_ON })
  await flush()
  assert.equal(pendingForm.data.ocrVisible, true)
  assert.equal(pendingForm.data.ocrCapabilityReady, true)

  for (const badCap of [
    { enabled: true, configured: true },
    { enabled: true, configured: true, legacyServer: true },
    { enabled: 'true', configured: true, monthlyExhausted: false, dailyExhausted: false },
    { enabled: true, configured: true, monthlyExhausted: false, dailyExhausted: false, unavailable: true },
  ]) {
    const badForm = loadForm({ ocrServiceOverrides: { getOcrCapability: async () => badCap, recognizePackageImage: async () => ({}) }, chooseMediaImpl: countChoose })
    badForm.onLoad({})
    await flush()
    assert.equal(badForm.data.ocrVisible, false, `畸形或不可用能力响应必须隐藏: ${JSON.stringify(badCap)}`)
    await badForm.handleOcrScanTap()
    assert.equal(chooseCalls, 0)
  }

  const rejectedCapForm = loadForm({ ocrServiceOverrides: { getOcrCapability: async () => { throw new Error('network failed') }, recognizePackageImage: async () => ({}) } })
  rejectedCapForm.onLoad({})
  await flush()
  assert.equal(rejectedCapForm.data.ocrVisible, false)
  assert.equal(rejectedCapForm.data.ocrCapabilityReady, true)

  for (const [cap, reason] of [
    [{ enabled: true, configured: true, monthlyExhausted: true, dailyExhausted: false }, '本月免费识别额度已用完，请直接手填'],
    [{ enabled: true, configured: true, monthlyExhausted: false, dailyExhausted: true }, '今日识别次数已用完，明天再试或直接手填'],
  ]) {
    const f = loadForm({ ocrServiceOverrides: { getOcrCapability: async () => cap, recognizePackageImage: async () => ({}) }, chooseMediaImpl: countChoose })
    f.onLoad({})
    await flush()
    assert.equal(f.data.ocrVisible, true)
    assert.equal(f.data.ocrDisabled, true)
    assert.equal(f.data.ocrDisabledReason, reason)
    await f.handleOcrScanTap()
    assert.equal(chooseCalls, 0)
  }
})

test('R2-P0-5 隐私前置检查严格 fail-closed（缺 API / 空对象 {} / 拒绝均阻断选图）+ 全流程在途连点锁', async () => {
  let chooseCalls = 0
  let privacyOpened = 0
  const countChoose = async () => { chooseCalls += 1; return { tempFiles: [] } }

  for (const [extra, checkOpen] of [
    [{ getPrivacySettingImpl: null, openPrivacyContractImpl: () => { privacyOpened += 1 } }, true],
    [{ getPrivacySettingImpl: ({ success }) => success({}) }, false],
    [{ getPrivacySettingImpl: ({ success }) => success({ needAuthorization: true }), requirePrivacyAuthorizeImpl: ({ fail }) => fail({ errMsg: 'requirePrivacyAuthorize:fail' }) }, false],
  ]) {
    const f = loadForm({ ocrServiceOverrides: ocrCapOn(), chooseMediaImpl: countChoose, ...extra })
    f.onLoad({})
    await flush()
    await f.handleOcrScanTap()
    await flush()
    assert.equal(chooseCalls, 0)
    assert.equal(f.data.ocrBanner.needsPrivacyAuth, true)
    if (checkOpen) { f.handleOpenPrivacyContract(); assert.equal(privacyOpened, 1) }
  }

  let privacySettingCalls = 0
  let finishPrivacy
  const lockForm = loadForm({
    ocrServiceOverrides: ocrCapOn(async () => ({ fields: { name: { value: '鲜牛奶', confidence: 0.95 } } })),
    getPrivacySettingImpl: ({ success }) => { privacySettingCalls += 1; finishPrivacy = () => success({ needAuthorization: false }) },
    chooseMediaImpl: async () => { chooseCalls += 1; return { tempFiles: [{ tempFilePath: '/tmp/lock.jpg', size: 1000 }] } },
  })
  lockForm.onLoad({})
  await flush()
  const [p1, p2] = [lockForm.handleOcrScanTap(), lockForm.handleOcrScanTap()]
  assert.equal(privacySettingCalls, 1, '隐私检查在途期连点不得并行触发第二条流程')
  finishPrivacy()
  await Promise.all([p1, p2])
  await flush()
  assert.equal(chooseCalls, 1)
  assert.equal(lockForm.data.form.name, '鲜牛奶')
  assert.equal(lockForm.ocrFlowActive, false, '流程结束后必须释放 ocrFlowActive 锁')
})

test('R2-P1-1 精确字段级撤销保留手改字段，且「扫牛奶→扫菠菜→撤销→再扫鸡蛋」恢复上轮 OCR 来源允许新结果替换', async () => {
  let nextOcr = { fields: { name: { value: '鲜牛奶', confidence: 0.95 }, category: { value: '乳制品', confidence: 0.95 }, expireDate: { value: '2027-01-10', confidence: 0.94 } } }
  const form = loadForm({ ocrServiceOverrides: ocrCapOn(async () => nextOcr), chooseMediaImpl: mockMedia('/tmp/p1.jpg') })
  form.onLoad({})
  await flush()

  await form.handleOcrScanTap()
  await flush()
  assert.equal(form.data.form.name, '鲜牛奶')
  assert.equal(form.data.form.category, '乳制品')

  form.handleNoteInput(valEvt('开封尽快喝完'))
  form.handleLocationTap(idxEvt(form.data.locationOptions.indexOf('门架')))

  nextOcr = { fields: { name: { value: '菠菜', confidence: 0.96 }, category: { value: '蔬菜', confidence: 0.96 }, storageLocation: { value: '果蔬抽屉', confidence: 0.96 }, expireDate: { value: '2027-01-05', confidence: 0.94 } } }
  await form.handleOcrScanTap()
  await flush()
  assert.equal(form.data.form.name, '菠菜')
  assert.equal(form.data.form.category, '蔬菜')
  assert.equal(form.data.form.storageLocation, '门架')
  assert.equal(form.data.form.note, '开封尽快喝完')

  form.handleUndoOcr()
  assert.equal(form.data.form.name, '鲜牛奶')
  assert.equal(form.data.form.category, '乳制品')
  assert.equal(form.data.form.expireDate, '2027-01-10')
  assert.equal(form.data.form.storageLocation, '门架')
  assert.equal(form.data.form.note, '开封尽快喝完')

  nextOcr = { fields: { name: { value: '鸡蛋', confidence: 0.97 }, category: { value: '蛋', confidence: 0.97 }, storageLocation: { value: '冷藏', confidence: 0.95 }, expireDate: { value: '2027-02-01', confidence: 0.95 } } }
  await form.handleOcrScanTap()
  await flush()
  assert.equal(form.data.form.name, '鸡蛋', '撤销后重扫必须能替换回退出来的上轮 OCR 品名')
  assert.equal(form.data.form.category, '蛋', '撤销后重扫必须能替换回退出来的上轮 OCR 品类')
  assert.equal(form.data.form.expireDate, '2027-02-01')
  assert.equal(form.data.form.storageLocation, '门架', '用户真手填的分区仍被严格保护')
  assert.equal(form.data.form.note, '开封尽快喝完')
})

test('R2-P1-2 仅扫到保质期缺生产日后，来回切换日期模式再输品名仍不伪造今天与虚假过期日', async () => {
  const form = loadForm({ ocrServiceOverrides: ocrCapOn(async () => ({ fields: { shelfLifeDays: { value: 180, confidence: 0.94 } } })), chooseMediaImpl: mockMedia('/tmp/shelf.jpg') })
  form.onLoad({})
  await flush()
  await form.handleOcrScanTap()
  await flush()
  assert.equal(form.data.form.shelfLifeDays, '180')
  assert.equal(form.data.form.productionDate, '')
  assert.equal(form.data.form.expireDate, '')

  form.handleDateModeTap(modeEvt('expire'))
  form.handleDateModeTap(modeEvt('production'))
  form.handleNameInput(valEvt('鲜牛奶'))
  assert.equal(form.data.form.category, '乳制品')
  assert.equal(form.data.form.productionDate, '', '来回切模式后词库仍不得伪造今天为生产日')
  assert.equal(form.data.form.expireDate, '', '缺少生产日不得算出虚假过期日')
  assert.equal(form.validateForm(), '请选择生产日期')

  form.handleDateConfirm(dateEvt('production', '2026-10-01'))
  assert.equal(form.data.form.expireDate, '2027-03-30')
  assert.equal(form.validateForm(), '')
})

test('在途 OCR 回执被最近常加作废且清理旧日期胶囊', async () => {
  let resolveLateOcr
  const form = loadForm({
    storage: new Map([['fridge_recent_foods_v2:personal', [{ name: '鸡蛋', category: '蛋', storageLocation: '冷藏', shelfLifeDays: 30 }]]]),
    ocrServiceOverrides: ocrCapOn(() => new Promise((r) => { resolveLateOcr = r })),
    chooseMediaImpl: mockMedia('/tmp/late.jpg'),
  })
  form.onLoad({})
  await flush()
  form.handleNameInput(valEvt('自制果酱'))
  const scanPromise = form.handleOcrScanTap()
  await flush()
  assert.equal(form.data.ocrRecognizing, true)
  form.data.ocrDateChips = [{ key: 'old', label: '旧胶囊' }]
  form.handleRecentTap(idxEvt(0))
  assert.equal(form.data.form.name, '鸡蛋')
  assert.equal(form.data.ocrDateChips.length, 0)
  resolveLateOcr({ fields: { name: { value: '迟到品名', confidence: 0.99 } } })
  await scanPromise
  await flush()
  assert.equal(form.data.form.name, '鸡蛋', '迟到 OCR 回执不得覆盖已切走的表单')
})

test('P1-1 & P1-F 低打扰非阻塞订阅：同步 TAP 触发、挂起订阅不卡死保存/续录、每日仅问一次且编辑/过期/永拒不弹', async () => {
  const storage = new Map()
  let subscribeCalls = 0
  let syncInsideSubmit = false
  let inSubmitCall = false
  const makeReminder = (permanentlyRejected = false, hang = false) => ({
    prefetchSubscribePreference: async () => ({ supported: true, mainSwitch: !permanentlyRejected, itemSetting: permanentlyRejected ? 'reject' : 'accept', permanentlyRejected }),
    requestSubscribeNonBlocking: () => {
      subscribeCalls += 1
      if (inSubmitCall) syncInsideSubmit = true
      return hang ? new Promise(() => {}) : Promise.resolve({ authorized: true })
    },
  })

  const saved = []
  const form1 = loadForm({ saved, storage, reminderServiceOverrides: makeReminder(false, true) })
  form1.onLoad({})
  await flush()
  form1.handleNameInput(valEvt('鲜牛奶'))
  inSubmitCall = true
  form1.handleSubmitAndContinue()
  inSubmitCall = false
  assert.equal(syncInsideSubmit, true, '必须在同步 TAP 调用栈内触发订阅')
  assert.equal(subscribeCalls, 1)
  assert.equal(storage.get('fridge_subscribe_prompted_date_v1'), today)
  await flush()
  assert.equal(saved.length, 1)
  assert.equal(form1.data.saving, false, '订阅挂起时保存成功仍必须立即复位 saving')
  assert.equal(form1.loadingEvents.at(-1), 'hide')
  assert.equal(form1.navigateBackCalls.length, 0, '保存并再加一样不退出页面')
  assert.equal(form1.data.form.name, '')
  assert.equal(form1.data.form.storageLocation, '冷藏', '保持当前分区连续录入')

  form1.handleNameInput(valEvt('鸡蛋'))
  form1.handleSubmit()
  await flush()
  assert.equal(subscribeCalls, 1, '同一天第 2 件绝不重复询问')
  assert.equal(saved.length, 2)

  const fRej = loadForm({ storage: new Map(), reminderServiceOverrides: makeReminder(true) })
  fRej.onLoad({})
  await flush()
  fRej.handleNameInput(valEvt('牛奶'))
  fRej.handleSubmit()
  await flush()
  assert.equal(subscribeCalls, 1, '永久拒绝后不再打扰')

  const fExp = loadForm({ storage: new Map(), reminderServiceOverrides: makeReminder(false) })
  fExp.onLoad({})
  await flush()
  fExp.handleNameInput(valEvt('牛奶'))
  fExp.handleDateModeTap(modeEvt('expire'))
  fExp.handleDateConfirm(dateEvt('expire', yesterday))
  fExp.handleSubmit()
  await flush()
  assert.equal(subscribeCalls, 1, '已过期食材不弹订阅')

  const fEdit = loadForm({
    storage: new Map(),
    items: { e1: { _id: 'e1', name: '鸡蛋', category: '蛋', storageLocation: '冷藏', expireDate: tomorrow, updatedAt: 100 } },
    reminderServiceOverrides: makeReminder(false),
  })
  fEdit.onLoad({ id: 'e1' })
  await flush()
  fEdit.handleSubmit()
  await flush()
  assert.equal(subscribeCalls, 1, '编辑模式绝不弹订阅')
})

test('R2-P1-3 编辑冲突：日期成组对比、草稿编辑实时刷新差异、弹窗列旧→新摘要且覆盖保留隐藏兼容字段', async () => {
  const updatedPayloads = []
  let latestItem = {
    _id: 'c1', name: '牛奶', category: '乳制品', storageLocation: '冷藏', quantityTracked: false, quantity: 1,
    productionDate: '2026-11-01', shelfLifeDays: 7, expireDate: '2026-11-08', note: '原备注', updatedAt: 100,
    barcode: '6901234567890', parseConfidence: 0.92, parseStatus: 'confirmed', source: 'photo',
  }
  let shouldConflict = true
  let modalConfirm = false
  const conflictForm = loadForm({
    showModalImpl: ({ success }) => success({ confirm: modalConfirm }),
    itemServiceOverrides: {
      getItemById: async () => latestItem,
      updateItem: async (id, form) => {
        updatedPayloads.push({ ...form })
        if (shouldConflict) throw Object.assign(new Error('冲突'), { code: 'ITEM_CHANGED' })
        return { _id: id }
      },
    },
  })
  conflictForm.onLoad({ id: 'c1' })
  await flush()
  conflictForm.handleDateModeTap(modeEvt('expire'))
  conflictForm.handleDateConfirm(dateEvt('expire', '2026-12-30'))
  conflictForm.handleNoteInput(valEvt('我的新备注'))
  conflictForm.handleSubmit()
  await flush()
  assert.equal(conflictForm.data.conflictBanner, true)

  latestItem = {
    ...latestItem, storageLocation: '门架', quantityTracked: true, quantity: 2, expireDate: '2026-11-20',
    note: '家人改了备注', barcode: '6909999999999', parseConfidence: 0.98, parseStatus: 'server_reviewed', updatedAt: 200,
  }
  await conflictForm.handleRefreshConflictItem()
  await flush()
  assert.equal(conflictForm.data.form.updatedAt, 100, '刷新严禁偷换草稿 updatedAt')
  const diffKeys = conflictForm.data.conflictDiffItems.map((x) => x.key)
  for (const k of ['dateSettings', 'storageLocation', 'quantity', 'note']) assert.ok(diffKeys.includes(k))

  conflictForm.handleNoteInput(valEvt('家人改了备注'))
  assert.equal(conflictForm.data.conflictDiffItems.some((x) => x.key === 'note'), false, '编辑草稿后冲突对比面板必须实时更新')

  modalConfirm = false
  const prevCount = updatedPayloads.length
  conflictForm.handleOverwriteWithDraft()
  await flush()
  const modalContent = conflictForm.modalCalls.at(-1).content
  assert.match(modalContent, /存放分区：门架 → 冷藏/)
  assert.match(modalContent, /日期设置：/)
  assert.equal(conflictForm.data.form.updatedAt, 100)
  assert.equal(updatedPayloads.length, prevCount)

  modalConfirm = true
  shouldConflict = false
  conflictForm.handleOverwriteWithDraft()
  await flush()
  const saved = updatedPayloads.at(-1)
  assert.equal(saved.updatedAt, 200)
  assert.equal(saved.expireDate, '2026-12-30')
  assert.equal(saved.barcode, '6909999999999')
  assert.equal(saved.parseConfidence, 0.98)
  assert.equal(saved.parseStatus, 'server_reviewed')
  assert.equal(saved.source, 'photo')

  const adoptForm = loadForm({
    itemServiceOverrides: { getItemById: async () => latestItem, updateItem: async () => { throw Object.assign(new Error('冲突'), { code: 'ITEM_CHANGED' }) } },
  })
  adoptForm.onLoad({ id: 'c1' })
  await flush()
  adoptForm.handleNoteInput(valEvt('临时修改'))
  adoptForm.handleSubmit()
  await flush()
  await adoptForm.handleRefreshConflictItem()
  await flush()
  adoptForm.handleAdoptLatestConflictItem()
  assert.equal(adoptForm.data.form.updatedAt, 200)
  assert.equal(adoptForm.data.form.storageLocation, '门架')
  assert.equal(adoptForm.data.conflictBanner, false)
})

test('R2-P1-4 页面恢复 onShow、点最近常加与异步回执前统一核验 initialScope，失权/超时立即清屏并清旧家庭最近常加', async () => {
  const famOf = (id, name, count = 2) => ({ family: { id, name, memberCount: count }, membership: { role: 'member' } })

  const famStorage = new Map([['fridge_recent_foods_v2:family:fam-1', [{ name: '牛排', category: '肉类', storageLocation: '冷冻', shelfLifeDays: 30 }]]])
  const showForm = loadForm({ storage: famStorage, familyState: famOf('fam-1', '小家冰箱', 3) })
  showForm.onLoad({})
  assert.equal(showForm.data.scopeBannerText, '存入：小家冰箱 · 3 人共享')
  assert.equal(showForm.data.recentFoods.length, 1)
  showForm.setMockScope('personal', null)
  showForm.onShow()
  assert.equal(showForm.data.scopeLocked, true)
  assert.equal(showForm.data.recentFoods.length, 0)
  assert.equal(famStorage.has('fridge_recent_foods_v2:family:fam-1'), false)

  const recentStorage = new Map([['fridge_recent_foods_v2:family:fam-2', [{ name: '三文鱼', category: '水产', storageLocation: '变温', shelfLifeDays: 2 }]]])
  const recentForm = loadForm({ storage: recentStorage, familyState: famOf('fam-2', '二号家') })
  recentForm.onLoad({})
  recentForm.setMockScope('personal', null)
  recentForm.handleRecentTap(idxEvt(0))
  assert.equal(recentForm.data.scopeLocked, true)
  assert.equal(recentForm.data.form.name, '', '归属变化时点击最近常加不得填入旧家庭数据')
  assert.equal(recentStorage.has('fridge_recent_foods_v2:family:fam-2'), false)

  const timeoutEditForm = loadForm({
    familyState: famOf('fam-3', '三号家'),
    itemServiceOverrides: { getItemById: async () => { throw Object.assign(new Error('网络超时'), { inventoryAccessUnverified: true }) } },
  })
  timeoutEditForm.onLoad({ id: 'item-timeout' })
  await flush()
  assert.equal(timeoutEditForm.data.scopeLocked, true)
  assert.equal(timeoutEditForm.data.loadState, 'error')
  assert.equal(timeoutEditForm.data.form.name, '')

  let failRefresh = false
  const conflictTimeoutForm = loadForm({
    familyState: famOf('fam-4', '四号家'),
    itemServiceOverrides: {
      getItemById: async () => {
        if (failRefresh) throw Object.assign(new Error('网络超时'), { inventoryAccessUnverified: true })
        return { _id: 'f4', name: '家庭酸奶', category: '乳制品', storageLocation: '冷藏', expireDate: '2027-01-01', updatedAt: 10 }
      },
      updateItem: async () => { throw Object.assign(new Error('冲突'), { code: 'ITEM_CHANGED' }) },
    },
  })
  conflictTimeoutForm.onLoad({ id: 'f4' })
  await flush()
  assert.equal(conflictTimeoutForm.data.form.name, '家庭酸奶')
  conflictTimeoutForm.handleSubmit()
  await flush()
  failRefresh = true
  await conflictTimeoutForm.handleRefreshConflictItem()
  await flush()
  assert.equal(conflictTimeoutForm.data.scopeLocked, true)
  assert.equal(conflictTimeoutForm.data.form.name, '', '失权/超时必须清空编辑页旧家庭数据')
  assert.equal(conflictTimeoutForm.data.loadState, 'error')

  const missingForm = loadForm({ items: {} })
  missingForm.onLoad({ id: 'deleted-1' })
  await flush()
  assert.equal(missingForm.data.loadState, 'missing')

  for (const [msg, expected] of [['网络连接失败，请重试', '网络连接失败，请重试'], ['', '保存失败，请检查网络后重试']]) {
    const f = loadForm({ itemServiceOverrides: { createItem: async () => { throw new Error(msg) } } })
    f.onLoad({})
    f.handleNameInput(valEvt('牛奶'))
    f.handleSubmit()
    await flush()
    assert.equal(f.toasts.at(-1), expected)
  }
})

test('最近常加按库存归属隔离且不带出旧备注；导航标题为「添加食品」', async () => {
  assert.equal(JSON.parse(readFile('pkg-add/item-form/item-form.json')).navigationBarTitleText, '添加食品')
  const storage = new Map()
  const personalForm = loadForm({ storage })
  personalForm.onLoad({})
  personalForm.handleNameInput(valEvt('牛奶'))
  personalForm.handleNoteInput(valEvt('快喝完了'))
  personalForm.handleSubmit()
  await flush()

  const familyForm = loadForm({ storage, familyState: { family: { id: 'fam-9', name: '共享家', memberCount: 2 }, membership: { role: 'owner' } } })
  familyForm.onLoad({})
  assert.equal(familyForm.data.recentFoods.length, 0, '家庭空间不得串出个人最近常加')

  const personalAgain = loadForm({ storage })
  personalAgain.onLoad({})
  assert.equal(personalAgain.data.recentFoods.length, 1)
  personalAgain.handleRecentTap(idxEvt(0))
  assert.equal(personalAgain.data.form.name, '牛奶')
  assert.equal(personalAgain.data.form.note, '', '最近常加严禁带出上次备注')
})

test('R3-P1-4 切模式后重拍仅得品名（含撤销）不解除 ocrAwaitingProductionDate，切回输词库品名仍不补今天', async () => {
  let nextOcr = { fields: { shelfLifeDays: { value: 180, confidence: 0.94 } } }
  const form = loadForm({ ocrServiceOverrides: ocrCapOn(async () => nextOcr), chooseMediaImpl: mockMedia('/tmp/r3-p1-4.jpg') })
  form.onLoad({})
  await flush()

  await form.handleOcrScanTap()
  await flush()
  assert.equal(form.data.form.shelfLifeDays, '180')
  assert.equal(form.data.form.productionDate, '')
  assert.equal(form.data.form.expireDate, '')
  assert.equal(form.ocrAwaitingProductionDate, true)

  form.handleDateModeTap(modeEvt('expire'))
  nextOcr = { fields: { name: { value: '坚果零食', confidence: 0.95 } } }
  await form.handleOcrScanTap()
  await flush()
  assert.equal(form.data.form.name, '坚果零食')
  assert.equal(form.ocrAwaitingProductionDate, true, '仅扫出名称未带回新日期依据时不得解除等待生产日状态')

  form.handleDateModeTap(modeEvt('production'))
  form.handleNameInput(valEvt('鲜牛奶'))
  assert.equal(form.data.form.category, '乳制品')
  assert.equal(form.data.form.productionDate, '', '切回 production 输鲜牛奶仍不得偷偷补今天')
  assert.equal(form.data.form.expireDate, '')
  assert.equal(form.validateForm(), '请选择生产日期')

  form.handleDateModeTap(modeEvt('expire'))
  nextOcr = { fields: { category: { value: '零食', confidence: 0.92 } } }
  await form.handleOcrScanTap()
  await flush()
  form.handleUndoOcr()
  assert.equal(form.ocrAwaitingProductionDate, true, '在 expire 模式撤销非日期扫描时应保留等待生产日状态')
  form.handleDateModeTap(modeEvt('production'))
  form.handleNameInput(valEvt('鲜牛奶'))
  assert.equal(form.data.form.productionDate, '')
  assert.equal(form.validateForm(), '请选择生产日期')

  nextOcr = { fields: { productionDate: { value: '2026-10-01', confidence: 0.96 } } }
  await form.handleOcrScanTap()
  await flush()
  assert.equal(form.ocrAwaitingProductionDate, false)
  assert.equal(form.data.form.productionDate, '2026-10-01')
  assert.equal(form.data.form.expireDate, '2027-03-30')
  assert.equal(form.validateForm(), '')
})

test('R3-P1-5 迟到的「保存并再加一样」与保存/失败回执在失权、切库或卸载后严禁重建已清除的家庭最近常加', async () => {
  const famAKey = 'fridge_recent_foods_v2:family:fam-A'
  const storageA = new Map([[famAKey, [{ name: '牛排', category: '肉类', storageLocation: '冷冻', shelfLifeDays: 30 }]]])
  let resolveCreateA
  const formA = loadForm({
    storage: storageA,
    familyState: { family: { id: 'fam-A', name: '家庭A', memberCount: 3 }, membership: { role: 'member' } },
    itemServiceOverrides: { createItem: () => new Promise((r) => { resolveCreateA = r }) },
  })
  formA.onLoad({})
  assert.equal(formA.data.recentFoods.length, 1)
  formA.handleNameInput(valEvt('鲜牛奶'))
  const saveA = formA.handleSubmitAndContinue()
  assert.equal(formA.data.saving, true)
  formA.setMockScope('personal', null)
  formA.onShow()
  assert.equal(formA.data.scopeLocked, true)
  assert.equal(formA.data.recentFoods.length, 0)
  assert.equal(storageA.has(famAKey), false)
  resolveCreateA({ _id: 'late-a' })
  await saveA
  await flush()
  assert.equal(storageA.has(famAKey), false, '迟到回执绝不得重建已清除的家庭 A 最近常加缓存')
  assert.equal(formA.data.recentFoods.length, 0)
  assert.equal(formA.data.scopeLocked, true)
  assert.equal(formA.data.saving, false)
  assert.equal(formA.loadingEvents.at(-1), 'hide')
  assert.equal(formA.toasts.includes('已保存，可继续添加'), false)

  const famBKey = 'fridge_recent_foods_v2:family:fam-B'
  const storageB = new Map([[famBKey, [{ name: '三文鱼', category: '水产', storageLocation: '变温', shelfLifeDays: 2 }]]])
  let resolveCreateB
  const formB = loadForm({
    storage: storageB,
    familyState: { family: { id: 'fam-B', name: '家庭B', memberCount: 2 }, membership: { role: 'member' } },
    itemServiceOverrides: { createItem: () => new Promise((r) => { resolveCreateB = r }) },
  })
  formB.onLoad({})
  formB.handleNameInput(valEvt('鸡蛋'))
  const saveB = formB.handleSubmit()
  formB.setMockScope('personal', null)
  resolveCreateB({ _id: 'late-b' })
  await saveB
  await flush()
  assert.equal(formB.data.scopeLocked, true)
  assert.equal(formB.data.saving, false)
  assert.equal(formB.data.recentFoods.length, 0)
  assert.equal(storageB.has(famBKey), false)
  assert.equal(formB.navigateBackCalls.length, 0)
  assert.equal(formB.loadingEvents.at(-1), 'hide')

  let rejectUpdateC
  const formC = loadForm({
    familyState: { family: { id: 'fam-C', name: '家庭C', memberCount: 2 }, membership: { role: 'member' } },
    itemServiceOverrides: {
      getItemById: async () => ({ _id: 'c-item', name: '家庭鲜奶', category: '乳制品', storageLocation: '冷藏', expireDate: tomorrow, updatedAt: 10 }),
      updateItem: () => new Promise((_r, rej) => { rejectUpdateC = rej }),
    },
  })
  formC.onLoad({ id: 'c-item' })
  await flush()
  const saveC = formC.handleSubmit()
  formC.setMockScope('personal', null)
  rejectUpdateC(Object.assign(new Error('版本冲突'), { code: 'ITEM_CHANGED' }))
  await saveC
  await flush()
  assert.equal(formC.data.scopeLocked, true)
  assert.equal(formC.data.conflictBanner, false)
  assert.equal(formC.data.form.name, '', '编辑态迟到失败回执遇到范围变化必须清屏')
  assert.equal(formC.data.saving, false)
  assert.equal(formC.loadingEvents.at(-1), 'hide')

  const storageD = new Map()
  let resolveCreateD
  const formD = loadForm({ storage: storageD, itemServiceOverrides: { createItem: () => new Promise((r) => { resolveCreateD = r }) } })
  formD.onLoad({})
  formD.handleNameInput(valEvt('番茄'))
  const saveD = formD.handleSubmit()
  formD.onUnload()
  resolveCreateD({ _id: 'late-d' })
  await saveD
  await flush()
  assert.equal(storageD.has('fridge_recent_foods_v2:personal'), false)
  assert.equal(formD.navigateBackCalls.length, 0)
  assert.equal(formD.loadingEvents.at(-1), 'hide')
})

test('R3-P1-6 模板预取未完成前首次保存暂缓订阅且不耗尽当日提示机会，拿到生效模板后后续保存正常提示', async () => {
  const storage = new Map()
  const saved = []
  let templateReady = false
  let subscribeCalls = 0
  let resolvePrefetch
  const readyPref = { supported: true, mainSwitch: true, itemSetting: 'accept', permanentlyRejected: false, templateReady: true }
  const subStub = () => { subscribeCalls += 1; return Promise.resolve({ authorized: true }) }

  const form = loadForm({
    saved, storage,
    reminderServiceOverrides: {
      isTemplateReady: () => templateReady,
      prefetchSubscribePreference: () => new Promise((r) => { resolvePrefetch = r }),
      requestSubscribeNonBlocking: subStub,
    },
  })
  form.onLoad({})
  form.handleNameInput(valEvt('鲜牛奶'))
  form.handleSubmitAndContinue()
  await flush()
  assert.equal(saved.length, 1)
  assert.equal(subscribeCalls, 0)
  assert.equal(storage.has('fridge_subscribe_prompted_date_v1'), false)
  assert.equal(Boolean(form.subscribePromptedDate), false)

  templateReady = true
  resolvePrefetch(readyPref)
  await flush()
  form.handleNameInput(valEvt('鸡蛋'))
  form.handleSubmit()
  await flush()
  assert.equal(saved.length, 2)
  assert.equal(subscribeCalls, 1)
  assert.equal(storage.get('fridge_subscribe_prompted_date_v1'), today)

  const form2 = loadForm({
    saved, storage,
    reminderServiceOverrides: { isTemplateReady: () => true, prefetchSubscribePreference: async () => readyPref, requestSubscribeNonBlocking: subStub },
  })
  form2.onLoad({})
  await flush()
  form2.handleNameInput(valEvt('番茄'))
  form2.handleSubmit()
  await flush()
  assert.equal(saved.length, 3)
  assert.equal(subscribeCalls, 1)
})

test('R3-P2-1 取消重拍、隐私拒绝或选图前中断保留上一轮 ocrDateChips 与提示条，仅在新识别完成时替换', async () => {
  let privacySettingResult = { needAuthorization: false }
  let privacyAuthorizeShouldFail = false
  let chooseCalls = 0
  let chooseBehavior = 'ok'
  let recognizeImpl = async () => ({
    fields: { name: { value: '三文鱼', confidence: 0.95 } },
    dateCandidates: [{ kind: 'unknown', value: '2026-11-26', confidence: 0.91 }, { kind: 'unknown', value: '2026-11-28', confidence: 0.90 }],
  })
  const form = loadForm({
    ocrServiceOverrides: ocrCapOn((fp) => recognizeImpl(fp)),
    getPrivacySettingImpl: ({ success }) => success(privacySettingResult),
    requirePrivacyAuthorizeImpl: ({ success, fail }) => (privacyAuthorizeShouldFail ? fail({ errMsg: 'requirePrivacyAuthorize:fail' }) : success()),
    chooseMediaImpl: async () => {
      chooseCalls += 1
      if (chooseBehavior === 'cancel') throw Object.assign(new Error('chooseMedia:fail cancel'), { errMsg: 'chooseMedia:fail cancel' })
      return chooseBehavior === 'empty' ? { tempFiles: [] } : { tempFiles: [{ tempFilePath: '/tmp/r3-p2-1.jpg', size: 1000 }] }
    },
  })
  form.onLoad({})
  await flush()
  await form.handleOcrScanTap()
  await flush()
  assert.ok(form.data.ocrDateChips.length >= 4)
  assert.equal(form.data.ocrCanUndo, true)
  const round1Chips = JSON.parse(JSON.stringify(form.data.ocrDateChips))
  const round1Banner = JSON.parse(JSON.stringify(form.data.ocrBanner))

  chooseBehavior = 'cancel'
  await form.handleOcrScanTap()
  await flush()
  assert.deepEqual(form.data.ocrDateChips, round1Chips)
  assert.deepEqual(form.data.ocrBanner, round1Banner)
  assert.equal(form.data.ocrCanUndo, true)
  assert.equal(form.ocrFlowActive, false)

  const callsBeforeDeny = chooseCalls
  privacySettingResult = { needAuthorization: true }
  privacyAuthorizeShouldFail = true
  chooseBehavior = 'ok'
  await form.handleOcrScanTap()
  await flush()
  assert.equal(chooseCalls, callsBeforeDeny)
  assert.deepEqual(form.data.ocrDateChips, round1Chips)
  assert.deepEqual(form.data.ocrBanner, round1Banner)
  assert.equal(form.data.ocrCanUndo, true)
  assert.equal(form.ocrFlowActive, false)

  privacySettingResult = { needAuthorization: false }
  privacyAuthorizeShouldFail = false
  chooseBehavior = 'empty'
  await form.handleOcrScanTap()
  await flush()
  assert.deepEqual(form.data.ocrDateChips, round1Chips)
  assert.deepEqual(form.data.ocrBanner, round1Banner)

  chooseBehavior = 'ok'
  let rejectPendingOcr
  recognizeImpl = () => new Promise((_r, rej) => { rejectPendingOcr = rej })
  const pendingScan = form.handleOcrScanTap()
  await flush()
  assert.equal(form.data.ocrRecognizing, true)
  assert.deepEqual(form.data.ocrDateChips, round1Chips)
  rejectPendingOcr({ errMsg: 'request:fail cancel' })
  await pendingScan
  await flush()
  assert.equal(form.data.ocrRecognizing, false)
  assert.deepEqual(form.data.ocrDateChips, round1Chips)
  assert.deepEqual(form.data.ocrBanner, round1Banner)

  recognizeImpl = async () => ({ fields: { name: { value: '鲜牛奶', confidence: 0.96 }, expireDate: { value: '2027-02-01', confidence: 0.95 } } })
  await form.handleOcrScanTap()
  await flush()
  assert.equal(form.data.form.name, '鲜牛奶')
  assert.equal(form.data.form.expireDate, '2027-02-01')
  assert.equal(form.data.ocrDateChips.length, 0)
})

test('R4-P2-1 保存成功后 400ms 延时 navigateBack 校验提交编号与归属，400ms 内切库阻断返回并锁页清缓存', async () => {
  const famKey = 'fridge_recent_foods_v2:family:fam-delay'
  const storage = new Map()
  const capTimer = (arr) => (fn, ms) => { arr.push({ fn, ms }); return arr.length }

  const s1 = []
  const form = loadForm({
    storage,
    familyState: { family: { id: 'fam-delay', name: '延时校验家', memberCount: 2 }, membership: { role: 'owner' } },
    setTimeoutImpl: capTimer(s1),
  })
  form.onLoad({})
  form.handleNameInput(valEvt('鲜牛奶'))
  await form.handleSubmit()
  await flush()
  assert.equal(s1.length, 1)
  assert.equal(s1[0].ms, 400)
  assert.equal(storage.has(famKey), true)
  assert.equal(form.navigateBackCalls.length, 0)
  form.setMockScope('personal', null)
  s1[0].fn()
  assert.equal(form.navigateBackCalls.length, 0)
  assert.equal(form.data.scopeLocked, true)
  assert.equal(form.data.recentFoods.length, 0)
  assert.equal(storage.has(famKey), false)

  const s2 = []
  const form2 = loadForm({ setTimeoutImpl: capTimer(s2) })
  form2.onLoad({})
  form2.handleNameInput(valEvt('鸡蛋'))
  await form2.handleSubmit()
  await flush()
  assert.equal(s2.length, 1)
  form2.submitRequestId += 1
  s2[0].fn()
  assert.equal(form2.navigateBackCalls.length, 0)

  const s3 = []
  const form3 = loadForm({ setTimeoutImpl: capTimer(s3) })
  form3.onLoad({})
  form3.handleNameInput(valEvt('番茄'))
  await form3.handleSubmit()
  await flush()
  assert.equal(s3.length, 1)
  s3[0].fn()
  assert.equal(form3.navigateBackCalls.length, 1)
})

test('R4-P2-2 重拍识别接口成功返回空候选时保留上一轮候选、撤销态与提示条并轻提示', async () => {
  let nextOcr = {
    fields: { name: { value: '三文鱼', confidence: 0.95 } },
    dateCandidates: [{ kind: 'unknown', value: '2026-11-26', confidence: 0.91 }, { kind: 'unknown', value: '2026-11-28', confidence: 0.90 }],
  }
  const form = loadForm({ ocrServiceOverrides: ocrCapOn(async () => nextOcr), chooseMediaImpl: mockMedia('/tmp/r4-p2-2.jpg') })
  form.onLoad({})
  await flush()
  await form.handleOcrScanTap()
  await flush()
  assert.equal(form.data.form.name, '三文鱼')
  assert.ok(form.data.ocrDateChips.length >= 4)
  assert.equal(form.data.ocrCanUndo, true)
  const round1Chips = JSON.parse(JSON.stringify(form.data.ocrDateChips))
  const round1Banner = JSON.parse(JSON.stringify(form.data.ocrBanner))
  const round1Snapshot = form.beforeOcrSnapshot
  assert.ok(round1Snapshot)

  nextOcr = {}
  await form.handleOcrScanTap()
  await flush()
  assert.equal(form.data.ocrRecognizing, false)
  assert.deepEqual(form.data.ocrDateChips, round1Chips)
  assert.deepEqual(form.data.ocrBanner, round1Banner)
  assert.equal(form.data.ocrCanUndo, true)
  assert.equal(form.beforeOcrSnapshot, round1Snapshot)
  assert.equal(form.toasts.at(-1), '本次未识别到新内容，已保留上次结果')

  form.handleUndoOcr()
  assert.equal(form.data.form.name, '')
  assert.equal(form.data.ocrDateChips.length, 0)
  assert.equal(form.data.ocrCanUndo, false)

  nextOcr = {}
  await form.handleOcrScanTap()
  await flush()
  assert.equal(form.data.ocrBanner.tone, 'warn')
  assert.match(form.data.ocrBanner.text, /未识别到清晰品名或日期/)
})

test('A审/C审回归守护：pair 点选清除残留 ocrCanUndo、次级品类点选后可正常收起、effectivePref.templateReady=false 不被覆盖', async () => {
  const form = loadForm({
    ocrServiceOverrides: ocrCapOn(async () => ({
      dateCandidates: [
        { kind: 'unknown', value: '2026-11-26', confidence: 0.91 },
        { kind: 'unknown', value: '2026-11-28', confidence: 0.90 },
      ],
    })),
    chooseMediaImpl: mockMedia('/tmp/pair-undo.jpg'),
  })
  form.onLoad({})
  await flush()
  await form.handleOcrScanTap()
  await flush()
  assert.equal(form.data.ocrCanUndo, true)
  form.handleOcrDateChipTap(idxEvt(0))
  assert.equal(form.data.ocrDateChips.length, 0)
  assert.equal(form.data.ocrCanUndo, false)

  form.handleNameInput(valEvt('速冻水饺'))
  assert.equal(form.data.form.category, '速冻')
  assert.equal(form.data.showAllCategories, true)
  form.handleToggleCategories()
  assert.equal(form.data.showAllCategories, false)
  assert.ok(form.data.visibleCategories.includes('速冻'))
  assert.equal(form.data.visibleCategories.length, 7)

  let subCalls = 0
  const storage = new Map()
  const fPref = loadForm({
    storage,
    reminderServiceOverrides: {
      isTemplateReady: () => true,
      prefetchSubscribePreference: async () => ({ supported: true, mainSwitch: true, itemSetting: 'accept', permanentlyRejected: false, templateReady: false }),
      requestSubscribeNonBlocking: () => { subCalls += 1; return Promise.resolve({ authorized: true }) },
    },
  })
  fPref.onLoad({})
  await flush()
  fPref.handleNameInput(valEvt('鲜牛奶'))
  await fPref.handleSubmit()
  await flush()
  assert.equal(subCalls, 0)
  assert.equal(storage.has('fridge_subscribe_prompted_date_v1'), false)
})
