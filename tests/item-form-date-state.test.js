const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { createRequire } = require('node:module')

const { addDays, getTodayString } = require('../utils/date')

const FORM_PATH = 'pkg-add/item-form/item-form.js'
const DEFAULT_OCR_CAP_ON = {
  enabled: true,
  configured: true,
  monthlyExhausted: false,
  dailyExhausted: false,
  dailyRemaining: 15,
}
const DEFAULT_OCR_CAP_OFF = {
  enabled: false,
  configured: false,
  monthlyExhausted: false,
  dailyExhausted: false,
}

function loadForm({
  items = {},
  saved = [],
  opener,
  storage,
  itemServiceOverrides = {},
  familyState = null,
  reminderServiceOverrides = null,
  ocrServiceOverrides = null,
  chooseMediaImpl = null,
  openPrivacyContractImpl = null,
  getPrivacySettingImpl = ({ success }) => success({ needAuthorization: false }),
  requirePrivacyAuthorizeImpl = null,
  showModalImpl = null,
  setTimeoutImpl = null,
  clearTimeoutImpl = null,
} = {}) {
  const filename = path.resolve(__dirname, '..', FORM_PATH)
  const actualRequire = createRequire(filename)
  const noop = () => {}
  const toasts = []
  const scrolls = []
  const navigateBackCalls = []
  const loadingEvents = []
  const modalCalls = []
  const store = storage || new Map()
  let currentScope = familyState && familyState.family ? `family:${familyState.family.id}` : 'personal'
  let currentFamilyState = familyState

  const replacements = {
    '../../services/itemService': {
      createItem: async (form) => { saved.push(form); return { _id: 'synthetic-item' } },
      updateItem: async (id, form) => { saved.push({ id, ...form }); return { _id: id } },
      getItemById: async (id) => items[id],
      getInventoryScope: () => currentScope,
      isFamilyAccessError: (error) =>
        Boolean(
          error &&
            (['NOT_IN_FAMILY', 'FAMILY_UNAVAILABLE', 'INVENTORY_SCOPE_CHANGED'].includes(error.code) ||
              error.inventoryAccessUnverified),
        ),
      ...itemServiceOverrides,
    },
    '../../services/familyService': {
      readCachedFamilyState: () => currentFamilyState,
    },
    '../../services/reminderService': reminderServiceOverrides || {
      requestAndRecordSubscribeMessage: async () => ({ authorized: false }),
    },
    '../../services/ocrService': ocrServiceOverrides || {
      getOcrCapability: async () => ({ ...DEFAULT_OCR_CAP_OFF }),
      recognizePackageImage: async () => ({}),
    },
  }

  const wx = {
    getStorageSync: (key) => (store.has(key) ? store.get(key) : ''),
    setStorageSync: (key, value) => { store.set(key, value) },
    removeStorageSync: (key) => { store.delete(key) },
    setNavigationBarTitle: noop,
    showToast: (args) => toasts.push(args.title),
    showLoading: (args) => loadingEvents.push(`show:${args && args.title}`),
    hideLoading: () => loadingEvents.push('hide'),
    vibrateShort: noop,
    navigateBack: () => navigateBackCalls.push(true),
    showModal: (args) => {
      modalCalls.push(args)
      if (showModalImpl) return showModalImpl(args)
      if (args && args.success) args.success({ confirm: true })
    },
    pageScrollTo: (args) => scrolls.push(args),
    ...(chooseMediaImpl ? { chooseMedia: chooseMediaImpl } : {}),
    ...(openPrivacyContractImpl ? { openPrivacyContract: openPrivacyContractImpl } : {}),
    ...(getPrivacySettingImpl ? { getPrivacySetting: getPrivacySettingImpl } : {}),
    ...(requirePrivacyAuthorizeImpl ? { requirePrivacyAuthorize: requirePrivacyAuthorizeImpl } : {}),
  }

  let definition
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    Page(page) { definition = page },
    require(name) { return replacements[name] || actualRequire(name) },
    wx,
    setTimeout: setTimeoutImpl || ((fn) => { fn(); return 1 }),
    clearTimeout: clearTimeoutImpl || noop,
  })

  const page = {
    ...definition,
    data: JSON.parse(JSON.stringify(definition.data)),
    setData(patch, done) { Object.assign(this.data, patch); if (done) done() },
  }
  if (opener) page.getOpenerEventChannel = () => opener
  page.toasts = toasts
  page.scrolls = scrolls
  page.navigateBackCalls = navigateBackCalls
  page.loadingEvents = loadingEvents
  page.modalCalls = modalCalls
  page.storage = store
  page.setMockScope = (scope, fam) => {
    currentScope = scope
    currentFamilyState = fam || null
  }
  return page
}

const today = getTodayString()
const yesterday = addDays(today, -1)
const tomorrow = addDays(today, 1)
const nameEvent = (value) => ({ detail: { value } })
const shelfEvent = (value) => ({ detail: { value } })
const modeEvent = (mode) => ({ currentTarget: { dataset: { mode } } })
const dateEvent = (target, value) => ({ currentTarget: { dataset: { target } }, detail: { value } })
const indexEvent = (index) => ({ currentTarget: { dataset: { index } } })
const daysEvent = (days) => ({ currentTarget: { dataset: { days: String(days) } } })
const flush = async () => { for (let i = 0; i < 25; i += 1) await Promise.resolve() }

test('清空保质期后到期日失效，保存被拦截且错误落在保质期字段并自动滚动定位', async () => {
  const saved = []
  const form = loadForm({ saved })
  form.onLoad({})
  form.handleNameInput(nameEvent('牛奶'))
  assert.equal(form.data.form.expireDate, addDays(today, 7))

  form.handleShelfLifeInput(shelfEvent(''))
  assert.equal(form.data.form.expireDate, '')
  const message = form.validateForm()
  assert.equal(message, '请填写保质期天数')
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
  form.handleNameInput(nameEvent('牛奶'))
  form.handleShelfLifeInput(shelfEvent('0'))
  assert.equal(form.data.form.expireDate, '')
  assert.equal(form.validateForm(), '保质期天数需要是正整数')
})

test('新增默认生产日为今天；生产日缺失时在生产日字段报错，补齐后立即清除红字', () => {
  const form = loadForm()
  form.onLoad({})
  assert.equal(form.data.form.productionDate, today, '手动新增默认带今天为生产日')

  form.data.form.productionDate = ''
  form.handleNameInput(nameEvent('自制酱料'))
  form.handleShelfLifeInput(shelfEvent('5'))
  assert.equal(form.data.form.expireDate, '')
  assert.equal(form.validateForm(), '请选择生产日期')
  assert.equal(form.data.errors.productionDate, '请选择生产日期')

  form.handleDateConfirm(dateEvent('production', '2026-01-01'))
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

  form.handleNameInput(nameEvent('牛奶'))
  assert.equal(form.data.form.productionDate, today)
  assert.equal(form.data.form.shelfLifeDays, '7')
  assert.equal(form.data.form.expireDate, addDays(today, 7))
  assert.equal(form.data.errors.name, '')
  assert.equal(form.data.errors.productionDate, '')
  assert.equal(form.data.errors.shelfLifeDays, '')
  assert.equal(form.data.errors.expireDate, '')

  form.handleShelfLifeInput(shelfEvent(''))
  assert.equal(form.validateForm(), '请填写保质期天数')
  assert.equal(form.data.errors.shelfLifeDays, '请填写保质期天数')
  form.handleShelfLifePresetTap(daysEvent(30))
  assert.equal(form.data.form.shelfLifeDays, '30')
  assert.equal(form.data.form.expireDate, addDays(today, 30))
  assert.equal(form.data.errors.shelfLifeDays, '')
  assert.equal(form.data.errors.expireDate, '')
})

test('手改品类/分区/保质期后，顶部绿色 lexiconHint 同步刷新或收起已过期推荐内容', () => {
  const form = loadForm()
  form.onLoad({})
  form.handleNameInput(nameEvent('番茄'))
  assert.equal(form.data.lexiconHint, '已按「番茄」预填品类、7天保质期和果蔬抽屉')

  form.handleShelfLifeInput(shelfEvent('15'))
  assert.doesNotMatch(form.data.lexiconHint, /7天保质期/)
  assert.equal(form.data.lexiconHint, '已按「番茄」预填品类和果蔬抽屉')

  form.handleCategoryTap({ currentTarget: { dataset: { category: '其他' } } })
  form.handleLocationTap(indexEvent(form.data.locationOptions.indexOf('冷冻')))
  assert.equal(form.data.lexiconHint, '')
})

test('手改保质期为 15 天后再改名称，仍是 15 天', async () => {
  const saved = []
  const form = loadForm({ saved })
  form.onLoad({})
  form.handleNameInput(nameEvent('牛奶'))
  form.handleShelfLifeInput(shelfEvent('15'))
  form.handleNameInput(nameEvent('纯牛奶'))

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
  form.handleCategoryTap(indexEvent(form.data.categoryOptions.indexOf('其他')))
  form.handleLocationTap(indexEvent(form.data.locationOptions.indexOf('冷冻')))
  form.handleNameInput(nameEvent('番茄'))

  assert.equal(form.data.form.category, '其他')
  assert.equal(form.data.form.storageLocation, '冷冻')
  assert.equal(form.data.form.shelfLifeDays, '7')
  assert.match(form.data.lexiconHint, /^已按「番茄」预填7天保质期；建议品类「蔬菜」、放果蔬抽屉$/)
})

test('输入纯字母缩写 nn/jd 不抢改品名，展示可点选词库联想胶囊', () => {
  const form = loadForm()
  form.onLoad({})
  form.handleNameInput(nameEvent('nn'))
  assert.equal(form.data.form.name, 'nn', '输入缩写时严禁中途篡改品名')
  assert.ok(form.data.lexiconSuggestions.length > 0)
  assert.equal(form.data.lexiconSuggestions[0].name, '鲜牛奶')
  assert.equal(form.data.lexiconSuggestions[0].label, '鲜牛奶 · 乳制品 · 7天')

  form.handleLexiconSuggestionTap(indexEvent(0))
  assert.equal(form.data.form.name, '鲜牛奶')
  assert.equal(form.data.form.category, '乳制品')
  assert.equal(form.data.form.shelfLifeDays, '7')
  assert.equal(form.data.form.expireDate, addDays(today, 7))
  assert.equal(form.data.lexiconSuggestions.length, 0)
})

test('用户主动切到直接选过期日模式后，词库不再强弹回生产日+保质期模式', () => {
  const form = loadForm()
  form.onLoad({})
  form.handleDateModeTap(modeEvent('expire'))
  assert.equal(form.data.manualFields.dateMode, true)

  form.handleNameInput(nameEvent('牛奶'))
  assert.equal(form.data.dateMode, 'expire', '尊重用户主动选定的日期模式')
  assert.equal(form.data.form.category, '乳制品')
})

test('expire 模式下手选的到期日不被保质期或改名清掉', async () => {
  const saved = []
  const form = loadForm({ saved })
  form.onLoad({})
  form.handleNameInput(nameEvent('牛奶'))
  form.handleDateModeTap(modeEvent('expire'))
  form.handleDateConfirm(dateEvent('expire', '2026-12-25'))
  assert.equal(form.data.form.expireDate, '2026-12-25')

  form.handleShelfLifeInput(shelfEvent(''))
  assert.equal(form.data.form.expireDate, '2026-12-25')

  form.handleNameInput(nameEvent('纯牛奶'))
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
  form.handleNameInput(nameEvent('牛奶'))
  const computed = addDays(today, 7)

  form.handleDateModeTap(modeEvent('expire'))
  assert.equal(form.data.form.expireDate, computed, '首次切到 expire 时带上已算好的日期作为起点')
  form.handleDateConfirm(dateEvent('expire', '2026-12-25'))

  form.handleDateModeTap(modeEvent('production'))
  assert.equal(form.data.form.shelfLifeDays, '7')
  assert.equal(form.data.form.expireDate, computed)

  form.handleShelfLifeInput(shelfEvent(''))
  assert.equal(form.data.form.expireDate, '')

  form.handleDateModeTap(modeEvent('expire'))
  assert.equal(form.data.form.expireDate, '2026-12-25')
  assert.equal(form.validateForm(), '')
})

test('expire 模式保存时丢弃与到期日对不上的隐藏保质期', async () => {
  const saved = []
  const form = loadForm({ saved })
  form.onLoad({})
  form.handleNameInput(nameEvent('牛奶'))
  form.handleDateModeTap(modeEvent('expire'))
  form.handleDateConfirm(dateEvent('expire', '2026-12-25'))
  form.handleSubmit()
  await flush()
  assert.equal(saved[0].shelfLifeDays, '')
  assert.equal(saved[0].expireDate, '2026-12-25')
})

test('入口一：从冷藏分区进入新增，提示与实际选中一致', () => {
  const form = loadForm()
  form.onLoad({ storageLocation: encodeURIComponent('冷藏'), smartRecommend: '1' })
  form.handleNameInput(nameEvent('番茄'))

  assert.equal(form.data.form.storageLocation, '冷藏')
  assert.equal(form.data.form.category, '蔬菜')
  assert.doesNotMatch(form.data.lexiconHint, /预填[^；]*果蔬抽屉/)
  assert.equal(form.data.showLocationRecommend, true)
  assert.equal(form.data.recommendedStorageLocation, '果蔬抽屉')
  assert.equal(form.data.lexiconHint, '已按「番茄」预填品类和7天保质期')

  form.handleApplyRecommendedLocation()
  assert.equal(form.data.form.storageLocation, '果蔬抽屉')
  form.handleNameInput(nameEvent('西红柿'))
  assert.equal(form.data.form.storageLocation, '果蔬抽屉')
})

test('入口一（无推荐行）：分区未采用时写成建议，手动切到推荐分区后建议消失', () => {
  const form = loadForm()
  form.onLoad({ storageLocation: encodeURIComponent('冷藏'), name: encodeURIComponent('番茄') })
  assert.equal(form.data.form.storageLocation, '冷藏')
  assert.equal(form.data.showLocationRecommend, false)
  assert.equal(form.data.lexiconHint, '已按「番茄」预填品类和7天保质期；建议放果蔬抽屉')

  form.handleLocationTap(indexEvent(form.data.locationOptions.indexOf('果蔬抽屉')))
  assert.equal(form.data.lexiconHint, '已按「番茄」预填品类和7天保质期')
})

test('入口二：通用新增，提示里的分区确实被选中', () => {
  const form = loadForm()
  form.onLoad({})
  form.handleNameInput(nameEvent('番茄'))
  assert.equal(form.data.form.storageLocation, '果蔬抽屉')
  assert.equal(form.data.form.category, '蔬菜')
  assert.equal(form.data.form.shelfLifeDays, '7')
  assert.equal(form.data.lexiconHint, '已按「番茄」预填品类、7天保质期和果蔬抽屉')
})

test('入口三：编辑已有食材，回填原值，改名不触发词库', async () => {
  const form = loadForm({
    items: {
      a: {
        _id: 'a', name: '番茄', category: '其他', storageLocation: '冷藏',
        productionDate: '2026-11-01', shelfLifeDays: 10, expireDate: '2026-11-11',
        quantityTracked: false, quantity: 1, source: 'manual',
      },
    },
  })
  form.onLoad({ id: 'a' })
  await flush()
  assert.equal(form.data.loadState, 'ready')
  assert.equal(form.data.dateMode, 'production')
  assert.equal(form.data.form.expireDate, '2026-11-11')
  assert.equal(form.data.form.storageLocation, '冷藏')
  form.handleNameInput(nameEvent('西红柿'))
  assert.equal(form.data.lexiconHint, '')
  assert.equal(form.data.form.category, '其他')
  assert.equal(form.data.form.storageLocation, '冷藏')
  assert.equal(form.data.form.shelfLifeDays, 10)
})

test('编辑旧数据：已存到期日与生产日+保质期对不上时，原样以 expire 模式展示', async () => {
  const form = loadForm({
    items: {
      b: {
        _id: 'b', name: '酸奶', category: '乳制品', storageLocation: '冷藏',
        productionDate: '2026-11-01', shelfLifeDays: 10, expireDate: '2026-11-20',
      },
      c: { _id: 'c', name: '旧数据', category: '其他', storageLocation: '保鲜', expireDate: '' },
    },
  })
  form.onLoad({ id: 'b' })
  await flush()
  assert.equal(form.data.dateMode, 'expire')
  assert.equal(form.data.form.expireDate, '2026-11-20')

  const legacy = loadForm({
    items: { c: { _id: 'c', name: '旧数据', category: '其他', storageLocation: '保鲜', expireDate: '2026-02-31' } },
  })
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

  form.handleNameInput(nameEvent('速冻水饺'))
  assert.equal(form.data.form.category, '速冻')
  assert.equal(form.data.showAllCategories, true)
  assert.equal(form.data.visibleCategories.length, 12)

  form.handleCategoryTap({ currentTarget: { dataset: { category: '蔬菜' } } })
  assert.equal(form.data.form.category, '蔬菜')
})

test('R2-P0-4 OCR 严格能力校验：默认隐藏、缺字段/伪造 legacyServer/网络失败一律隐藏，合法结构与耗尽态按契约展示', async () => {
  let resolveCap
  let chooseCalls = 0
  const pendingForm = loadForm({
    ocrServiceOverrides: {
      getOcrCapability: () => new Promise((resolve) => { resolveCap = resolve }),
      recognizePackageImage: async () => ({}),
    },
    chooseMediaImpl: async () => { chooseCalls += 1; return { tempFiles: [] } },
  })
  pendingForm.onLoad({})
  assert.equal(pendingForm.data.ocrVisible, false, '初始默认隐藏 OCR 入口')
  assert.equal(pendingForm.data.ocrCapabilityReady, false)
  await pendingForm.handleOcrScanTap()
  assert.equal(chooseCalls, 0, '能力未确认前严禁调用 chooseMedia')

  // 合法完整能力确认开启后才展示入口
  resolveCap({ ...DEFAULT_OCR_CAP_ON })
  await flush()
  assert.equal(pendingForm.data.ocrVisible, true)
  assert.equal(pendingForm.data.ocrCapabilityReady, true)

  // 缺少 monthlyExhausted/dailyExhausted 或伪造 legacyServer 均必须拒绝放行
  for (const badCap of [
    { enabled: true, configured: true },
    { enabled: true, configured: true, legacyServer: true },
    { enabled: 'true', configured: true, monthlyExhausted: false, dailyExhausted: false },
    { enabled: true, configured: true, monthlyExhausted: false, dailyExhausted: false, unavailable: true },
  ]) {
    const badForm = loadForm({
      ocrServiceOverrides: {
        getOcrCapability: async () => badCap,
        recognizePackageImage: async () => ({}),
      },
      chooseMediaImpl: async () => { chooseCalls += 1; return { tempFiles: [] } },
    })
    badForm.onLoad({})
    await flush()
    assert.equal(badForm.data.ocrVisible, false, `畸形或不可用能力响应必须隐藏: ${JSON.stringify(badCap)}`)
    await badForm.handleOcrScanTap()
    assert.equal(chooseCalls, 0)
  }

  // 网络异常保持隐藏
  const rejectedCapForm = loadForm({
    ocrServiceOverrides: {
      getOcrCapability: async () => { throw new Error('network failed') },
      recognizePackageImage: async () => ({}),
    },
  })
  rejectedCapForm.onLoad({})
  await flush()
  assert.equal(rejectedCapForm.data.ocrVisible, false)
  assert.equal(rejectedCapForm.data.ocrCapabilityReady, true)

  // 月/日额度耗尽 -> 置灰 + 明确原因 + 阻止选图
  const monthlyForm = loadForm({
    ocrServiceOverrides: {
      getOcrCapability: async () => ({
        enabled: true,
        configured: true,
        monthlyExhausted: true,
        dailyExhausted: false,
      }),
      recognizePackageImage: async () => ({}),
    },
    chooseMediaImpl: async () => { chooseCalls += 1; return { tempFiles: [] } },
  })
  monthlyForm.onLoad({})
  await flush()
  assert.equal(monthlyForm.data.ocrVisible, true)
  assert.equal(monthlyForm.data.ocrDisabled, true)
  assert.equal(monthlyForm.data.ocrDisabledReason, '本月免费识别额度已用完，请直接手填')
  await monthlyForm.handleOcrScanTap()
  assert.equal(chooseCalls, 0)

  const dailyForm = loadForm({
    ocrServiceOverrides: {
      getOcrCapability: async () => ({
        enabled: true,
        configured: true,
        monthlyExhausted: false,
        dailyExhausted: true,
      }),
      recognizePackageImage: async () => ({}),
    },
  })
  dailyForm.onLoad({})
  await flush()
  assert.equal(dailyForm.data.ocrDisabled, true)
  assert.equal(dailyForm.data.ocrDisabledReason, '今日识别次数已用完，明天再试或直接手填')
})

test('R2-P0-5 隐私前置检查严格 fail-closed（缺 API / 空对象 {} / 拒绝均阻断选图）+ 全流程在途连点锁', async () => {
  let chooseCalls = 0
  let privacyOpened = 0

  // 1) 缺 wx.getPrivacySetting -> 严格阻断 chooseMedia
  const missingApiForm = loadForm({
    ocrServiceOverrides: {
      getOcrCapability: async () => ({ ...DEFAULT_OCR_CAP_ON }),
      recognizePackageImage: async () => ({}),
    },
    getPrivacySettingImpl: null,
    chooseMediaImpl: async () => { chooseCalls += 1; return { tempFiles: [] } },
    openPrivacyContractImpl: () => { privacyOpened += 1 },
  })
  missingApiForm.onLoad({})
  await flush()
  await missingApiForm.handleOcrScanTap()
  await flush()
  assert.equal(chooseCalls, 0, '缺失 getPrivacySetting 时严禁放行 chooseMedia')
  assert.equal(missingApiForm.data.ocrBanner.needsPrivacyAuth, true)
  missingApiForm.handleOpenPrivacyContract()
  assert.equal(privacyOpened, 1)

  // 2) getPrivacySetting 返回 {}（缺少 boolean needAuthorization）-> 严格阻断 chooseMedia
  const emptyObjForm = loadForm({
    ocrServiceOverrides: {
      getOcrCapability: async () => ({ ...DEFAULT_OCR_CAP_ON }),
      recognizePackageImage: async () => ({}),
    },
    getPrivacySettingImpl: ({ success }) => success({}),
    chooseMediaImpl: async () => { chooseCalls += 1; return { tempFiles: [] } },
  })
  emptyObjForm.onLoad({})
  await flush()
  await emptyObjForm.handleOcrScanTap()
  await flush()
  assert.equal(chooseCalls, 0, 'getPrivacySetting 返回 {} 时严禁放行 chooseMedia')
  assert.equal(emptyObjForm.data.ocrBanner.needsPrivacyAuth, true)

  // 3) 需要授权且用户拒绝 -> 阻断 chooseMedia，允许手填
  const deniedForm = loadForm({
    ocrServiceOverrides: {
      getOcrCapability: async () => ({ ...DEFAULT_OCR_CAP_ON }),
      recognizePackageImage: async () => ({}),
    },
    getPrivacySettingImpl: ({ success }) => success({ needAuthorization: true }),
    requirePrivacyAuthorizeImpl: ({ fail }) => fail({ errMsg: 'requirePrivacyAuthorize:fail' }),
    chooseMediaImpl: async () => { chooseCalls += 1; return { tempFiles: [] } },
  })
  deniedForm.onLoad({})
  await flush()
  await deniedForm.handleOcrScanTap()
  await flush()
  assert.equal(chooseCalls, 0)
  assert.equal(deniedForm.data.ocrBanner.needsPrivacyAuth, true)

  // 4) 全流程在途锁：隐私检查挂起期间连点两次只触发 1 次隐私检查与 1 次选图，完成后正常释放
  let privacySettingCalls = 0
  let finishPrivacy
  const lockForm = loadForm({
    ocrServiceOverrides: {
      getOcrCapability: async () => ({ ...DEFAULT_OCR_CAP_ON }),
      recognizePackageImage: async () => ({
        fields: { name: { value: '鲜牛奶', confidence: 0.95 } },
      }),
    },
    getPrivacySettingImpl: ({ success }) => {
      privacySettingCalls += 1
      finishPrivacy = () => success({ needAuthorization: false })
    },
    chooseMediaImpl: async () => {
      chooseCalls += 1
      return { tempFiles: [{ tempFilePath: '/tmp/lock.jpg', size: 1000 }] }
    },
  })
  lockForm.onLoad({})
  await flush()
  const p1 = lockForm.handleOcrScanTap()
  const p2 = lockForm.handleOcrScanTap()
  assert.equal(privacySettingCalls, 1, '隐私检查在途期连点不得并行触发第二条流程')
  finishPrivacy()
  await Promise.all([p1, p2])
  await flush()
  assert.equal(chooseCalls, 1)
  assert.equal(lockForm.data.form.name, '鲜牛奶')
  assert.equal(lockForm.ocrFlowActive, false, '流程结束后必须释放 ocrFlowActive 锁')
})

test('R2-P1-1 精确字段级撤销保留手改字段，且「扫牛奶→扫菠菜→撤销→再扫鸡蛋」恢复上轮 OCR 来源允许新结果替换', async () => {
  let nextOcrResponse = {
    fields: {
      name: { value: '鲜牛奶', confidence: 0.95 },
      category: { value: '乳制品', confidence: 0.95 },
      expireDate: { value: '2027-01-10', confidence: 0.94 },
    },
  }
  const form = loadForm({
    ocrServiceOverrides: {
      getOcrCapability: async () => ({ ...DEFAULT_OCR_CAP_ON }),
      recognizePackageImage: async () => nextOcrResponse,
    },
    chooseMediaImpl: async () => ({ tempFiles: [{ tempFilePath: '/tmp/p1.jpg', size: 1000 }] }),
  })
  form.onLoad({})
  await flush()

  // 1) 扫牛奶
  await form.handleOcrScanTap()
  await flush()
  assert.equal(form.data.form.name, '鲜牛奶')
  assert.equal(form.data.form.category, '乳制品')

  // 用户手动补充备注和分区（应始终被保护）
  form.handleNoteInput({ detail: { value: '开封尽快喝完' } })
  form.handleLocationTap(indexEvent(form.data.locationOptions.indexOf('门架')))

  // 2) 扫菠菜（覆盖上轮 OCR 字段，保护手填备注与分区）
  nextOcrResponse = {
    fields: {
      name: { value: '菠菜', confidence: 0.96 },
      category: { value: '蔬菜', confidence: 0.96 },
      storageLocation: { value: '果蔬抽屉', confidence: 0.96 },
      expireDate: { value: '2027-01-05', confidence: 0.94 },
    },
  }
  await form.handleOcrScanTap()
  await flush()
  assert.equal(form.data.form.name, '菠菜')
  assert.equal(form.data.form.category, '蔬菜')
  assert.equal(form.data.form.storageLocation, '门架')
  assert.equal(form.data.form.note, '开封尽快喝完')

  // 3) 撤销识别 -> 还原回牛奶/乳制品，同时恢复其 OCR 来源状态，且不抹掉手填备注与分区
  form.handleUndoOcr()
  assert.equal(form.data.form.name, '鲜牛奶')
  assert.equal(form.data.form.category, '乳制品')
  assert.equal(form.data.form.expireDate, '2027-01-10')
  assert.equal(form.data.form.storageLocation, '门架')
  assert.equal(form.data.form.note, '开封尽快喝完')

  // 4) 再扫鸡蛋 -> 因为牛奶/乳制品恢复为 OCR 来源，新扫描结果应正常替换为鸡蛋/蛋
  nextOcrResponse = {
    fields: {
      name: { value: '鸡蛋', confidence: 0.97 },
      category: { value: '蛋', confidence: 0.97 },
      storageLocation: { value: '冷藏', confidence: 0.95 },
      expireDate: { value: '2027-02-01', confidence: 0.95 },
    },
  }
  await form.handleOcrScanTap()
  await flush()
  assert.equal(form.data.form.name, '鸡蛋', '撤销后重扫必须能替换回退出来的上轮 OCR 品名')
  assert.equal(form.data.form.category, '蛋', '撤销后重扫必须能替换回退出来的上轮 OCR 品类')
  assert.equal(form.data.form.expireDate, '2027-02-01')
  assert.equal(form.data.form.storageLocation, '门架', '用户真手填的分区仍被严格保护')
  assert.equal(form.data.form.note, '开封尽快喝完')
})

test('R2-P1-2 仅扫到保质期缺生产日后，来回切换日期模式再输品名仍不伪造今天与虚假过期日', async () => {
  const form = loadForm({
    ocrServiceOverrides: {
      getOcrCapability: async () => ({ ...DEFAULT_OCR_CAP_ON }),
      recognizePackageImage: async () => ({
        fields: {
          shelfLifeDays: { value: 180, confidence: 0.94 },
        },
      }),
    },
    chooseMediaImpl: async () => ({ tempFiles: [{ tempFilePath: '/tmp/shelf.jpg', size: 1000 }] }),
  })
  form.onLoad({})
  await flush()
  await form.handleOcrScanTap()
  await flush()
  assert.equal(form.data.form.shelfLifeDays, '180')
  assert.equal(form.data.form.productionDate, '')
  assert.equal(form.data.form.expireDate, '')

  // 来回切换日期模式不得解除 ocrAwaitingProductionDate
  form.handleDateModeTap(modeEvent('expire'))
  form.handleDateModeTap(modeEvent('production'))

  // 输入词库命中的「鲜牛奶」仍不得补成今天
  form.handleNameInput(nameEvent('鲜牛奶'))
  assert.equal(form.data.form.category, '乳制品')
  assert.equal(form.data.form.productionDate, '', '来回切模式后词库仍不得伪造今天为生产日')
  assert.equal(form.data.form.expireDate, '', '缺少生产日不得算出虚假过期日')
  assert.equal(form.validateForm(), '请选择生产日期')

  // 真正手动选定生产日期后解除等待并正常算出过期日
  form.handleDateConfirm(dateEvent('production', '2026-10-01'))
  assert.equal(form.data.form.expireDate, '2027-03-30')
  assert.equal(form.validateForm(), '')
})

test('在途 OCR 回执被最近常加作废且清理旧日期胶囊', async () => {
  let resolveLateOcr
  const guardForm = loadForm({
    storage: new Map([
      [
        'fridge_recent_foods_v2:personal',
        [{ name: '鸡蛋', category: '蛋', storageLocation: '冷藏', shelfLifeDays: 30 }],
      ],
    ]),
    ocrServiceOverrides: {
      getOcrCapability: async () => ({ ...DEFAULT_OCR_CAP_ON }),
      recognizePackageImage: () => new Promise((resolve) => { resolveLateOcr = resolve }),
    },
    chooseMediaImpl: async () => ({ tempFiles: [{ tempFilePath: '/tmp/late.jpg', size: 1000 }] }),
  })
  guardForm.onLoad({})
  await flush()
  guardForm.handleNameInput(nameEvent('自制果酱'))
  const scanPromise = guardForm.handleOcrScanTap()
  await flush()
  assert.equal(guardForm.data.ocrRecognizing, true)
  guardForm.data.ocrDateChips = [{ key: 'old', label: '旧胶囊' }]
  guardForm.handleRecentTap(indexEvent(0))
  assert.equal(guardForm.data.form.name, '鸡蛋')
  assert.equal(guardForm.data.ocrDateChips.length, 0)
  resolveLateOcr({
    fields: { name: { value: '迟到品名', confidence: 0.99 } },
  })
  await scanPromise
  await flush()
  assert.equal(guardForm.data.form.name, '鸡蛋', '迟到 OCR 回执不得覆盖已切走的表单')
})

test('P1-1 & P1-F 低打扰非阻塞订阅：同步 TAP 触发、挂起订阅不卡死保存/续录、每日仅问一次且编辑/过期/永拒不弹', async () => {
  const storage = new Map()
  let subscribeCalls = 0
  let syncInsideSubmit = false
  let inSubmitCall = false

  const makeReminder = (permanentlyRejected = false, hangSubscribe = false) => ({
    prefetchSubscribePreference: async () => ({
      supported: true,
      mainSwitch: !permanentlyRejected,
      itemSetting: permanentlyRejected ? 'reject' : 'accept',
      permanentlyRejected,
    }),
    requestSubscribeNonBlocking: () => {
      subscribeCalls += 1
      if (inSubmitCall) syncInsideSubmit = true
      return hangSubscribe ? new Promise(() => {}) : Promise.resolve({ authorized: true })
    },
  })

  const saved = []
  const form1 = loadForm({ saved, storage, reminderServiceOverrides: makeReminder(false, true) })
  form1.onLoad({})
  await flush()
  form1.handleNameInput(nameEvent('鲜牛奶'))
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

  form1.handleNameInput(nameEvent('鸡蛋'))
  form1.handleSubmit()
  await flush()
  assert.equal(subscribeCalls, 1, '同一天第 2 件绝不重复询问')
  assert.equal(saved.length, 2)

  const storage2 = new Map()
  const formRejected = loadForm({ storage: storage2, reminderServiceOverrides: makeReminder(true) })
  formRejected.onLoad({})
  await flush()
  formRejected.handleNameInput(nameEvent('牛奶'))
  formRejected.handleSubmit()
  await flush()
  assert.equal(subscribeCalls, 1, '永久拒绝后不再打扰')

  const storage3 = new Map()
  const formExpired = loadForm({ storage: storage3, reminderServiceOverrides: makeReminder(false) })
  formExpired.onLoad({})
  await flush()
  formExpired.handleNameInput(nameEvent('牛奶'))
  formExpired.handleDateModeTap(modeEvent('expire'))
  formExpired.handleDateConfirm(dateEvent('expire', yesterday))
  formExpired.handleSubmit()
  await flush()
  assert.equal(subscribeCalls, 1, '已过期食材不弹订阅')

  const storage4 = new Map()
  const formEdit = loadForm({
    storage: storage4,
    items: {
      e1: {
        _id: 'e1', name: '鸡蛋', category: '蛋', storageLocation: '冷藏',
        expireDate: tomorrow, updatedAt: 100,
      },
    },
    reminderServiceOverrides: makeReminder(false),
  })
  formEdit.onLoad({ id: 'e1' })
  await flush()
  formEdit.handleSubmit()
  await flush()
  assert.equal(subscribeCalls, 1, '编辑模式绝不弹订阅')
})

test('R2-P1-3 编辑冲突：日期成组对比、草稿编辑实时刷新差异、弹窗列旧→新摘要且覆盖保留隐藏兼容字段', async () => {
  const updatedPayloads = []
  let latestItem = {
    _id: 'c1',
    name: '牛奶',
    category: '乳制品',
    storageLocation: '冷藏',
    quantityTracked: false,
    quantity: 1,
    productionDate: '2026-11-01',
    shelfLifeDays: 7,
    expireDate: '2026-11-08',
    note: '原备注',
    updatedAt: 100,
    barcode: '6901234567890',
    parseConfidence: 0.92,
    parseStatus: 'confirmed',
    source: 'photo',
  }
  let shouldConflict = true
  let modalConfirm = false
  const conflictForm = loadForm({
    showModalImpl: ({ success }) => success({ confirm: modalConfirm }),
    itemServiceOverrides: {
      getItemById: async () => latestItem,
      updateItem: async (id, form) => {
        updatedPayloads.push({ ...form })
        if (shouldConflict) {
          const err = new Error('冲突')
          err.code = 'ITEM_CHANGED'
          throw err
        }
        return { _id: id }
      },
    },
  })
  conflictForm.onLoad({ id: 'c1' })
  await flush()
  conflictForm.handleDateModeTap(modeEvent('expire'))
  conflictForm.handleDateConfirm(dateEvent('expire', '2026-12-30'))
  conflictForm.handleNoteInput({ detail: { value: '我的新备注' } })
  conflictForm.handleSubmit()
  await flush()
  assert.equal(conflictForm.data.conflictBanner, true)

  // 云端更新了分区、数量、到期日、备注以及兼容字段
  latestItem = {
    ...latestItem,
    storageLocation: '门架',
    quantityTracked: true,
    quantity: 2,
    expireDate: '2026-11-20',
    note: '家人改了备注',
    barcode: '6909999999999',
    parseConfidence: 0.98,
    parseStatus: 'server_reviewed',
    source: 'photo',
    updatedAt: 200,
  }
  await conflictForm.handleRefreshConflictItem()
  await flush()
  assert.equal(conflictForm.data.form.updatedAt, 100, '刷新严禁偷换草稿 updatedAt')
  const diffKeys = conflictForm.data.conflictDiffItems.map((x) => x.key)
  assert.ok(diffKeys.includes('dateSettings'), '生产日/保质期/过期日应合并为「日期设置」一组')
  assert.ok(diffKeys.includes('storageLocation'))
  assert.ok(diffKeys.includes('quantity'))
  assert.ok(diffKeys.includes('note'))

  // 实时刷新差异：用户将备注改回与云端一致 -> note 差异行立即消失
  conflictForm.handleNoteInput({ detail: { value: '家人改了备注' } })
  assert.equal(
    conflictForm.data.conflictDiffItems.some((x) => x.key === 'note'),
    false,
    '编辑草稿后冲突对比面板必须实时更新',
  )

  // 点击「保留我的修改并覆盖」：弹窗展示具体字段旧值→新值摘要，取消不提交
  modalConfirm = false
  const prevCount = updatedPayloads.length
  conflictForm.handleOverwriteWithDraft()
  await flush()
  const modalContent = conflictForm.modalCalls.at(-1).content
  assert.match(modalContent, /存放分区：门架 → 冷藏/)
  assert.match(modalContent, /日期设置：/)
  assert.equal(conflictForm.data.form.updatedAt, 100)
  assert.equal(updatedPayloads.length, prevCount)

  // 确认覆盖：携带最新 updatedAt=200 且保留云端兼容字段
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

  // 「采用云端最新」分支
  const adoptForm = loadForm({
    itemServiceOverrides: {
      getItemById: async () => latestItem,
      updateItem: async () => {
        const err = new Error('冲突')
        err.code = 'ITEM_CHANGED'
        throw err
      },
    },
  })
  adoptForm.onLoad({ id: 'c1' })
  await flush()
  adoptForm.handleNoteInput({ detail: { value: '临时修改' } })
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
  // 1) onShow 检测到库存归属变化 -> 立即删旧家庭最近常加并锁停
  const famStorage = new Map([
    [
      'fridge_recent_foods_v2:family:fam-1',
      [{ name: '牛排', category: '肉类', storageLocation: '冷冻', shelfLifeDays: 30 }],
    ],
  ])
  const showForm = loadForm({
    storage: famStorage,
    familyState: {
      family: { id: 'fam-1', name: '小家冰箱', memberCount: 3 },
      membership: { role: 'member' },
    },
  })
  showForm.onLoad({})
  assert.equal(showForm.data.scopeBannerText, '存入：小家冰箱 · 3 人共享')
  assert.equal(showForm.data.recentFoods.length, 1)

  // 模拟在后台切回个人或家庭权限失效后重新切回本页 onShow
  showForm.setMockScope('personal', null)
  showForm.onShow()
  assert.equal(showForm.data.scopeLocked, true)
  assert.equal(showForm.data.recentFoods.length, 0)
  assert.equal(famStorage.has('fridge_recent_foods_v2:family:fam-1'), false)

  // 2) 未触发 onShow 时直接点最近常加 -> 同样拦截并清旧家庭最近常加
  const recentStorage = new Map([
    [
      'fridge_recent_foods_v2:family:fam-2',
      [{ name: '三文鱼', category: '水产', storageLocation: '变温', shelfLifeDays: 2 }],
    ],
  ])
  const recentForm = loadForm({
    storage: recentStorage,
    familyState: {
      family: { id: 'fam-2', name: '二号家', memberCount: 2 },
      membership: { role: 'member' },
    },
  })
  recentForm.onLoad({})
  recentForm.setMockScope('personal', null)
  recentForm.handleRecentTap(indexEvent(0))
  assert.equal(recentForm.data.scopeLocked, true)
  assert.equal(recentForm.data.form.name, '', '归属变化时点击最近常加不得填入旧家庭数据')
  assert.equal(recentStorage.has('fridge_recent_foods_v2:family:fam-2'), false)

  // 3) 编辑页 loadItem 遇家庭 getItem 超时（inventoryAccessUnverified）-> 清空表单并锁停
  const timeoutEditForm = loadForm({
    familyState: {
      family: { id: 'fam-3', name: '三号家', memberCount: 2 },
      membership: { role: 'member' },
    },
    itemServiceOverrides: {
      getItemById: async () => {
        const err = new Error('网络超时')
        err.inventoryAccessUnverified = true
        throw err
      },
    },
  })
  timeoutEditForm.onLoad({ id: 'item-timeout' })
  await flush()
  assert.equal(timeoutEditForm.data.scopeLocked, true)
  assert.equal(timeoutEditForm.data.loadState, 'error')
  assert.equal(timeoutEditForm.data.form.name, '')

  // 4) 编辑冲突刷新遇家庭权限失效/超时 -> 立刻清空表单、清 latestServerItem 并锁停
  let failRefresh = false
  const conflictTimeoutForm = loadForm({
    familyState: {
      family: { id: 'fam-4', name: '四号家', memberCount: 2 },
      membership: { role: 'member' },
    },
    itemServiceOverrides: {
      getItemById: async () => {
        if (failRefresh) {
          const err = new Error('网络超时')
          err.inventoryAccessUnverified = true
          throw err
        }
        return {
          _id: 'f4', name: '家庭酸奶', category: '乳制品', storageLocation: '冷藏',
          expireDate: '2027-01-01', updatedAt: 10,
        }
      },
      updateItem: async () => {
        const err = new Error('冲突')
        err.code = 'ITEM_CHANGED'
        throw err
      },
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

  // 5) 已删除条目 / 普通读取失败 / 普通保存报错透出
  const missingForm = loadForm({ items: {} })
  missingForm.onLoad({ id: 'deleted-1' })
  await flush()
  assert.equal(missingForm.data.loadState, 'missing')

  const readableErrForm = loadForm({
    itemServiceOverrides: {
      createItem: async () => { throw new Error('网络连接失败，请重试') },
    },
  })
  readableErrForm.onLoad({})
  readableErrForm.handleNameInput(nameEvent('牛奶'))
  readableErrForm.handleSubmit()
  await flush()
  assert.equal(readableErrForm.toasts.at(-1), '网络连接失败，请重试')

  const emptyErrForm = loadForm({
    itemServiceOverrides: {
      createItem: async () => { throw new Error('') },
    },
  })
  emptyErrForm.onLoad({})
  emptyErrForm.handleNameInput(nameEvent('牛奶'))
  emptyErrForm.handleSubmit()
  await flush()
  assert.equal(emptyErrForm.toasts.at(-1), '保存失败，请检查网络后重试')
})

test('最近常加按库存归属隔离且不带出旧备注；导航标题为「添加食品」', async () => {
  const formJson = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, '../pkg-add/item-form/item-form.json'), 'utf8'),
  )
  assert.equal(formJson.navigationBarTitleText, '添加食品')

  const storage = new Map()
  const personalForm = loadForm({ storage })
  personalForm.onLoad({})
  personalForm.handleNameInput(nameEvent('牛奶'))
  personalForm.handleNoteInput({ detail: { value: '快喝完了' } })
  personalForm.handleSubmit()
  await flush()

  const familyForm = loadForm({
    storage,
    familyState: { family: { id: 'fam-9', name: '共享家', memberCount: 2 }, membership: { role: 'owner' } },
  })
  familyForm.onLoad({})
  assert.equal(familyForm.data.recentFoods.length, 0, '家庭空间不得串出个人最近常加')

  const personalAgain = loadForm({ storage })
  personalAgain.onLoad({})
  assert.equal(personalAgain.data.recentFoods.length, 1)
  personalAgain.handleRecentTap(indexEvent(0))
  assert.equal(personalAgain.data.form.name, '牛奶')
  assert.equal(personalAgain.data.form.note, '', '最近常加严禁带出上次备注')
})

test('R3-P1-4 切模式后重拍仅得品名（含撤销）不解除 ocrAwaitingProductionDate，切回输词库品名仍不补今天', async () => {
  let nextOcrResponse = {
    fields: {
      shelfLifeDays: { value: 180, confidence: 0.94 },
    },
  }
  const form = loadForm({
    ocrServiceOverrides: {
      getOcrCapability: async () => ({ ...DEFAULT_OCR_CAP_ON }),
      recognizePackageImage: async () => nextOcrResponse,
    },
    chooseMediaImpl: async () => ({ tempFiles: [{ tempFilePath: '/tmp/r3-p1-4.jpg', size: 1000 }] }),
  })
  form.onLoad({})
  await flush()

  // 1) 首轮仅扫出 180 天保质期 -> 进入等待生产日状态
  await form.handleOcrScanTap()
  await flush()
  assert.equal(form.data.form.shelfLifeDays, '180')
  assert.equal(form.data.form.productionDate, '')
  assert.equal(form.data.form.expireDate, '')
  assert.equal(form.ocrAwaitingProductionDate, true)

  // 2) 切到过期日模式，重拍只扫出新名称、未扫出任何日期
  form.handleDateModeTap(modeEvent('expire'))
  nextOcrResponse = {
    fields: {
      name: { value: '坚果零食', confidence: 0.95 },
    },
  }
  await form.handleOcrScanTap()
  await flush()
  assert.equal(form.data.form.name, '坚果零食')
  assert.equal(form.ocrAwaitingProductionDate, true, '仅扫出名称未带回新日期依据时不得解除等待生产日状态')

  // 3) 切回 production 模式并输入词库命中的「鲜牛奶」-> 严禁补今天伪造过期日
  form.handleDateModeTap(modeEvent('production'))
  form.handleNameInput(nameEvent('鲜牛奶'))
  assert.equal(form.data.form.category, '乳制品')
  assert.equal(form.data.form.productionDate, '', '切回 production 输鲜牛奶仍不得偷偷补今天')
  assert.equal(form.data.form.expireDate, '')
  assert.equal(form.validateForm(), '请选择生产日期')

  // 4) 在 expire 模式下重拍仅得品名后再点撤销，切回 production 输「鲜牛奶」仍不补今天
  form.handleDateModeTap(modeEvent('expire'))
  nextOcrResponse = {
    fields: {
      category: { value: '零食', confidence: 0.92 },
    },
  }
  await form.handleOcrScanTap()
  await flush()
  form.handleUndoOcr()
  assert.equal(form.ocrAwaitingProductionDate, true, '在 expire 模式撤销非日期扫描时应保留等待生产日状态')
  form.handleDateModeTap(modeEvent('production'))
  form.handleNameInput(nameEvent('鲜牛奶'))
  assert.equal(form.data.form.productionDate, '')
  assert.equal(form.validateForm(), '请选择生产日期')

  // 5) 真正扫描带回有效生产日期后才解除等待并正常推算过期日
  nextOcrResponse = {
    fields: {
      productionDate: { value: '2026-10-01', confidence: 0.96 },
    },
  }
  await form.handleOcrScanTap()
  await flush()
  assert.equal(form.ocrAwaitingProductionDate, false)
  assert.equal(form.data.form.productionDate, '2026-10-01')
  assert.equal(form.data.form.expireDate, '2027-03-30')
  assert.equal(form.validateForm(), '')
})

test('R3-P1-5 迟到的「保存并再加一样」与保存/失败回执在失权、切库或卸载后严禁重建已清除的家庭最近常加', async () => {
  // 1) 「保存并再加一样」在途时切回个人并触发 onShow 锁页清缓存 -> 迟到成功回执不得重建家庭 A 缓存
  const famAKey = 'fridge_recent_foods_v2:family:fam-A'
  const storageA = new Map([
    [famAKey, [{ name: '牛排', category: '肉类', storageLocation: '冷冻', shelfLifeDays: 30 }]],
  ])
  let resolveCreateA
  const formA = loadForm({
    storage: storageA,
    familyState: {
      family: { id: 'fam-A', name: '家庭A', memberCount: 3 },
      membership: { role: 'member' },
    },
    itemServiceOverrides: {
      createItem: () => new Promise((resolve) => { resolveCreateA = resolve }),
    },
  })
  formA.onLoad({})
  assert.equal(formA.data.recentFoods.length, 1)
  formA.handleNameInput(nameEvent('鲜牛奶'))
  const savePromiseA = formA.handleSubmitAndContinue()
  assert.equal(formA.data.saving, true)

  // 切回个人并触发 onShow -> 锁页并清除家庭 A 最近常加
  formA.setMockScope('personal', null)
  formA.onShow()
  assert.equal(formA.data.scopeLocked, true)
  assert.equal(formA.data.recentFoods.length, 0)
  assert.equal(storageA.has(famAKey), false)

  // 迟到的成功回执到达 -> 严禁写回家庭 A 最近常加或切回续录态
  resolveCreateA({ _id: 'late-a' })
  await savePromiseA
  await flush()
  assert.equal(storageA.has(famAKey), false, '迟到回执绝不得重建已清除的家庭 A 最近常加缓存')
  assert.equal(formA.data.recentFoods.length, 0, '迟到回执绝不得恢复 recentFoods 列表')
  assert.equal(formA.data.scopeLocked, true)
  assert.equal(formA.data.saving, false)
  assert.equal(formA.loadingEvents.at(-1), 'hide')
  assert.equal(formA.toasts.includes('已保存，可继续添加'), false)

  // 2) 未触发 onShow 时范围已漂移，迟到保存成功回执应立刻锁页清旧家庭缓存且不写回 recentFoods
  const famBKey = 'fridge_recent_foods_v2:family:fam-B'
  const storageB = new Map([
    [famBKey, [{ name: '三文鱼', category: '水产', storageLocation: '变温', shelfLifeDays: 2 }]],
  ])
  let resolveCreateB
  const formB = loadForm({
    storage: storageB,
    familyState: {
      family: { id: 'fam-B', name: '家庭B', memberCount: 2 },
      membership: { role: 'member' },
    },
    itemServiceOverrides: {
      createItem: () => new Promise((resolve) => { resolveCreateB = resolve }),
    },
  })
  formB.onLoad({})
  formB.handleNameInput(nameEvent('鸡蛋'))
  const savePromiseB = formB.handleSubmit()
  formB.setMockScope('personal', null)
  resolveCreateB({ _id: 'late-b' })
  await savePromiseB
  await flush()
  assert.equal(formB.data.scopeLocked, true)
  assert.equal(formB.data.saving, false)
  assert.equal(formB.data.recentFoods.length, 0)
  assert.equal(storageB.has(famBKey), false)
  assert.equal(formB.navigateBackCalls.length, 0)
  assert.equal(formB.loadingEvents.at(-1), 'hide')

  // 3) 编辑态在途 updateItem 失败回执遇到范围漂移 -> 立刻锁页清屏且不弹冲突横幅
  let rejectUpdateC
  const formC = loadForm({
    familyState: {
      family: { id: 'fam-C', name: '家庭C', memberCount: 2 },
      membership: { role: 'member' },
    },
    itemServiceOverrides: {
      getItemById: async () => ({
        _id: 'c-item', name: '家庭鲜奶', category: '乳制品', storageLocation: '冷藏',
        expireDate: tomorrow, updatedAt: 10,
      }),
      updateItem: () => new Promise((_resolve, reject) => { rejectUpdateC = reject }),
    },
  })
  formC.onLoad({ id: 'c-item' })
  await flush()
  const savePromiseC = formC.handleSubmit()
  formC.setMockScope('personal', null)
  const conflictErr = new Error('版本冲突')
  conflictErr.code = 'ITEM_CHANGED'
  rejectUpdateC(conflictErr)
  await savePromiseC
  await flush()
  assert.equal(formC.data.scopeLocked, true)
  assert.equal(formC.data.conflictBanner, false)
  assert.equal(formC.data.form.name, '', '编辑态迟到失败回执遇到范围变化必须清屏')
  assert.equal(formC.data.saving, false)
  assert.equal(formC.loadingEvents.at(-1), 'hide')

  // 4) onUnload 作废在途提交，避免卸载后写入最近常加或触发 navigateBack
  const storageD = new Map()
  let resolveCreateD
  const formD = loadForm({
    storage: storageD,
    itemServiceOverrides: {
      createItem: () => new Promise((resolve) => { resolveCreateD = resolve }),
    },
  })
  formD.onLoad({})
  formD.handleNameInput(nameEvent('番茄'))
  const savePromiseD = formD.handleSubmit()
  formD.onUnload()
  resolveCreateD({ _id: 'late-d' })
  await savePromiseD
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

  const reminderStub = {
    isTemplateReady: () => templateReady,
    prefetchSubscribePreference: () =>
      new Promise((resolve) => {
        resolvePrefetch = resolve
      }),
    requestSubscribeNonBlocking: () => {
      subscribeCalls += 1
      return Promise.resolve({ authorized: true })
    },
  }

  const form = loadForm({
    saved,
    storage,
    reminderServiceOverrides: reminderStub,
  })
  form.onLoad({})

  // 1) 模板预取挂起未就绪时首次保存：允许库存保存成功，但不发起订阅、不写入当日已问标记
  form.handleNameInput(nameEvent('鲜牛奶'))
  form.handleSubmitAndContinue()
  await flush()
  assert.equal(saved.length, 1, '模板未就绪时库存保存主流程不得被阻塞')
  assert.equal(subscribeCalls, 0, '模板未就绪时不得使用旧模板发起订阅')
  assert.equal(
    storage.has('fridge_subscribe_prompted_date_v1'),
    false,
    '模板未就绪暂缓订阅时不得耗尽当日提示机会',
  )
  assert.equal(Boolean(form.subscribePromptedDate), false)

  // 2) 模板预取返回就绪后，当日后续保存正常弹出一次订阅并记账当日标记
  templateReady = true
  resolvePrefetch({
    supported: true,
    mainSwitch: true,
    itemSetting: 'accept',
    permanentlyRejected: false,
    templateReady: true,
  })
  await flush()

  form.handleNameInput(nameEvent('鸡蛋'))
  form.handleSubmit()
  await flush()
  assert.equal(saved.length, 2)
  assert.equal(subscribeCalls, 1, '拿齐生效模板后后续保存应正常触发订阅')
  assert.equal(storage.get('fridge_subscribe_prompted_date_v1'), today)

  // 3) 当日已用新模板提示后，再次保存不再重复打扰
  const form2 = loadForm({
    saved,
    storage,
    reminderServiceOverrides: {
      isTemplateReady: () => true,
      prefetchSubscribePreference: async () => ({
        supported: true,
        mainSwitch: true,
        itemSetting: 'accept',
        permanentlyRejected: false,
        templateReady: true,
      }),
      requestSubscribeNonBlocking: () => {
        subscribeCalls += 1
        return Promise.resolve({ authorized: true })
      },
    },
  })
  form2.onLoad({})
  await flush()
  form2.handleNameInput(nameEvent('番茄'))
  form2.handleSubmit()
  await flush()
  assert.equal(saved.length, 3)
  assert.equal(subscribeCalls, 1, '拿齐模板提示过一次后同日不再重复弹窗')
})

test('R3-P2-1 取消重拍、隐私拒绝或选图前中断保留上一轮 ocrDateChips 与提示条，仅在新识别完成时替换', async () => {
  let privacySettingResult = { needAuthorization: false }
  let privacyAuthorizeShouldFail = false
  let chooseCalls = 0
  let chooseBehavior = 'ok'
  let recognizeImpl = async () => ({
    fields: {
      name: { value: '三文鱼', confidence: 0.95 },
    },
    dateCandidates: [
      { kind: 'unknown', value: '2026-11-26', confidence: 0.91 },
      { kind: 'unknown', value: '2026-11-28', confidence: 0.90 },
    ],
  })

  const form = loadForm({
    ocrServiceOverrides: {
      getOcrCapability: async () => ({ ...DEFAULT_OCR_CAP_ON }),
      recognizePackageImage: (filePath) => recognizeImpl(filePath),
    },
    getPrivacySettingImpl: ({ success }) => success(privacySettingResult),
    requirePrivacyAuthorizeImpl: ({ success, fail }) => {
      if (privacyAuthorizeShouldFail) {
        fail({ errMsg: 'requirePrivacyAuthorize:fail' })
      } else {
        success()
      }
    },
    chooseMediaImpl: async () => {
      chooseCalls += 1
      if (chooseBehavior === 'cancel') {
        const err = new Error('chooseMedia:fail cancel')
        err.errMsg = 'chooseMedia:fail cancel'
        throw err
      }
      if (chooseBehavior === 'empty') {
        return { tempFiles: [] }
      }
      return { tempFiles: [{ tempFilePath: '/tmp/r3-p2-1.jpg', size: 1000 }] }
    },
  })

  form.onLoad({})
  await flush()

  // 1) 首轮识别产出多个待确认日期胶囊与提示条
  await form.handleOcrScanTap()
  await flush()
  assert.ok(form.data.ocrDateChips.length >= 4, '首轮应生成多个日期候选胶囊')
  assert.equal(form.data.ocrCanUndo, true)
  const round1Chips = JSON.parse(JSON.stringify(form.data.ocrDateChips))
  const round1Banner = JSON.parse(JSON.stringify(form.data.ocrBanner))

  // 2) 再次选图并点击取消 -> 保留上一轮 ocrDateChips、提示条和撤销态
  chooseBehavior = 'cancel'
  await form.handleOcrScanTap()
  await flush()
  assert.deepEqual(form.data.ocrDateChips, round1Chips, '取消选图必须完整保留上一轮日期候选')
  assert.deepEqual(form.data.ocrBanner, round1Banner, '取消选图必须完整保留上一轮提示条')
  assert.equal(form.data.ocrCanUndo, true)
  assert.equal(form.ocrFlowActive, false)

  // 3) 再次点拍但隐私检查被拒绝 -> 不进入选图，且完整保留上一轮 ocrDateChips 与提示条
  const callsBeforePrivacyDeny = chooseCalls
  privacySettingResult = { needAuthorization: true }
  privacyAuthorizeShouldFail = true
  chooseBehavior = 'ok'
  await form.handleOcrScanTap()
  await flush()
  assert.equal(chooseCalls, callsBeforePrivacyDeny, '隐私拒绝时不得调用 chooseMedia')
  assert.deepEqual(form.data.ocrDateChips, round1Chips, '隐私拒绝必须完整保留上一轮日期候选')
  assert.deepEqual(form.data.ocrBanner, round1Banner, '隐私拒绝必须完整保留上一轮提示条')
  assert.equal(form.data.ocrCanUndo, true)
  assert.equal(form.ocrFlowActive, false)

  // 4) 选图返回空结果中断 -> 仍保留上一轮 ocrDateChips 与提示条
  privacySettingResult = { needAuthorization: false }
  privacyAuthorizeShouldFail = false
  chooseBehavior = 'empty'
  await form.handleOcrScanTap()
  await flush()
  assert.deepEqual(form.data.ocrDateChips, round1Chips, '选图前中断必须保留上一轮日期候选')
  assert.deepEqual(form.data.ocrBanner, round1Banner, '选图前中断必须保留上一轮提示条')

  // 5) 新照片进入识别但识别在途被取消 -> 识别中不提前清空候选，取消后仍完整保留
  chooseBehavior = 'ok'
  let rejectPendingOcr
  recognizeImpl = () =>
    new Promise((_resolve, reject) => {
      rejectPendingOcr = reject
    })
  const pendingScan = form.handleOcrScanTap()
  await flush()
  assert.equal(form.data.ocrRecognizing, true)
  assert.deepEqual(form.data.ocrDateChips, round1Chips, '新照片识别完成前不得提前清空上一轮日期候选')
  rejectPendingOcr({ errMsg: 'request:fail cancel' })
  await pendingScan
  await flush()
  assert.equal(form.data.ocrRecognizing, false)
  assert.deepEqual(form.data.ocrDateChips, round1Chips)
  assert.deepEqual(form.data.ocrBanner, round1Banner)

  // 6) 新照片真正识别完成 -> 才用新结果替换候选与提示条
  recognizeImpl = async () => ({
    fields: {
      name: { value: '鲜牛奶', confidence: 0.96 },
      expireDate: { value: '2027-02-01', confidence: 0.95 },
    },
  })
  await form.handleOcrScanTap()
  await flush()
  assert.equal(form.data.form.name, '鲜牛奶')
  assert.equal(form.data.form.expireDate, '2027-02-01')
  assert.equal(form.data.ocrDateChips.length, 0, '新照片真正识别完成后才替换旧候选')
})

test('R4-P2-1 保存成功后 400ms 延时 navigateBack 校验提交编号与归属，400ms 内切库阻断返回并锁页清缓存', async () => {
  // 1) 400ms 内切库且尚未触发 onShow -> 延时回调拦截 navigateBack，改为锁页并清除旧家庭最近常加
  const famKey = 'fridge_recent_foods_v2:family:fam-delay'
  const storage = new Map()
  const scheduled = []
  const form = loadForm({
    storage,
    familyState: {
      family: { id: 'fam-delay', name: '延时校验家', memberCount: 2 },
      membership: { role: 'owner' },
    },
    setTimeoutImpl: (fn, ms) => {
      scheduled.push({ fn, ms })
      return scheduled.length
    },
  })
  form.onLoad({})
  form.handleNameInput(nameEvent('鲜牛奶'))
  await form.handleSubmit()
  await flush()
  assert.equal(scheduled.length, 1)
  assert.equal(scheduled[0].ms, 400)
  assert.equal(storage.has(famKey), true, '保存成功当刻归属一致，已写入家庭最近常加')
  assert.equal(form.navigateBackCalls.length, 0)

  // 400ms 窗口内切回个人（不触发 onShow）-> 定时器触发时应阻断 navigateBack 并立刻锁页清旧家庭缓存
  form.setMockScope('personal', null)
  scheduled[0].fn()
  assert.equal(form.navigateBackCalls.length, 0, '400ms 内已切库不得执行 navigateBack')
  assert.equal(form.data.scopeLocked, true, '400ms 内已切库应自动锁页')
  assert.equal(form.data.recentFoods.length, 0)
  assert.equal(storage.has(famKey), false, '400ms 内已切库应清除旧家庭最近常加缓存')

  // 2) 400ms 内提交编号被作废（即便未触发 clearTimeout 且归属未变）-> 同样阻断 navigateBack
  const scheduled2 = []
  const form2 = loadForm({
    setTimeoutImpl: (fn, ms) => {
      scheduled2.push({ fn, ms })
      return scheduled2.length
    },
  })
  form2.onLoad({})
  form2.handleNameInput(nameEvent('鸡蛋'))
  await form2.handleSubmit()
  await flush()
  assert.equal(scheduled2.length, 1)
  form2.submitRequestId += 1
  scheduled2[0].fn()
  assert.equal(form2.navigateBackCalls.length, 0, '提交编号变化时不得执行陈旧 navigateBack')

  // 3) 正常 400ms 内无切库/无作废 -> 正常 navigateBack
  const scheduled3 = []
  const form3 = loadForm({
    setTimeoutImpl: (fn, ms) => {
      scheduled3.push({ fn, ms })
      return scheduled3.length
    },
  })
  form3.onLoad({})
  form3.handleNameInput(nameEvent('番茄'))
  await form3.handleSubmit()
  await flush()
  assert.equal(scheduled3.length, 1)
  scheduled3[0].fn()
  assert.equal(form3.navigateBackCalls.length, 1)
})

test('R4-P2-2 重拍识别接口成功返回空候选时保留上一轮候选、撤销态与提示条并轻提示', async () => {
  let nextOcrResponse = {
    fields: {
      name: { value: '三文鱼', confidence: 0.95 },
    },
    dateCandidates: [
      { kind: 'unknown', value: '2026-11-26', confidence: 0.91 },
      { kind: 'unknown', value: '2026-11-28', confidence: 0.90 },
    ],
  }
  const form = loadForm({
    ocrServiceOverrides: {
      getOcrCapability: async () => ({ ...DEFAULT_OCR_CAP_ON }),
      recognizePackageImage: async () => nextOcrResponse,
    },
    chooseMediaImpl: async () => ({ tempFiles: [{ tempFilePath: '/tmp/r4-p2-2.jpg', size: 1000 }] }),
  })
  form.onLoad({})
  await flush()

  // 1) 首轮识别产出名称 + 多个日期候选胶囊 + 撤销态
  await form.handleOcrScanTap()
  await flush()
  assert.equal(form.data.form.name, '三文鱼')
  assert.ok(form.data.ocrDateChips.length >= 4)
  assert.equal(form.data.ocrCanUndo, true)
  const round1Chips = JSON.parse(JSON.stringify(form.data.ocrDateChips))
  const round1Banner = JSON.parse(JSON.stringify(form.data.ocrBanner))
  const round1Snapshot = form.beforeOcrSnapshot
  assert.ok(round1Snapshot)

  // 2) 重拍接口正常返回空候选 {} -> 保留上一轮候选、撤销态、快照与提示条，仅轻提示
  nextOcrResponse = {}
  await form.handleOcrScanTap()
  await flush()
  assert.equal(form.data.ocrRecognizing, false)
  assert.deepEqual(form.data.ocrDateChips, round1Chips, '空候选回执不得清空上一轮日期候选')
  assert.deepEqual(form.data.ocrBanner, round1Banner, '空候选回执不得覆盖上一轮提示条')
  assert.equal(form.data.ocrCanUndo, true, '空候选回执不得清除撤销态')
  assert.equal(form.beforeOcrSnapshot, round1Snapshot, '空候选回执不得丢失上一轮撤销快照')
  assert.equal(form.toasts.at(-1), '本次未识别到新内容，已保留上次结果')

  // 3) 确认上一轮撤销仍可正常工作
  form.handleUndoOcr()
  assert.equal(form.data.form.name, '')
  assert.equal(form.data.ocrDateChips.length, 0)
  assert.equal(form.data.ocrCanUndo, false)

  // 4) 若本来没有任何上一轮结果，首次识别返回空候选仍按原样展示 warn 提示条
  nextOcrResponse = {}
  await form.handleOcrScanTap()
  await flush()
  assert.equal(form.data.ocrBanner.tone, 'warn')
  assert.match(form.data.ocrBanner.text, /未识别到清晰品名或日期/)
})
