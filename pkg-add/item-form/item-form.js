const itemService = require('../../services/itemService')
const familyService = require('../../services/familyService')
const reminderService = require('../../services/reminderService')
const ocrService = require('../../services/ocrService')
const {
  CATEGORY_OPTIONS,
  normalizeStorageLocation,
  STORAGE_LOCATION_OPTIONS,
} = require('../../utils/constants')
const {
  calculateExpireDate,
  getTodayString,
  isValidDateString,
} = require('../../utils/date')
const {
  getFoodSuggestion,
  getFoodSuggestions,
  getRecommendedStorageLocation,
} = require('../../utils/foodLexicon')
const {
  applyOcrCandidateToForm,
  classifySelectionError,
  normalizeSelectedMedia,
} = require('../../utils/ocrCapture')
const { classifyRecognitionFailure } = require('../../utils/recognitionCandidate')
const { hapticLight, hapticMedium } = require('../../utils/motion')

const PRIMARY_CATEGORIES = ['蔬菜', '水果', '肉类', '蛋', '乳制品', '其他']

const SHELF_LIFE_PRESETS = [
  { label: '3天', days: '3' },
  { label: '7天', days: '7' },
  { label: '15天', days: '15' },
  { label: '1个月', days: '30' },
  { label: '3个月', days: '90' },
  { label: '6个月', days: '180' },
  { label: '1年', days: '365' },
]

const emptyForm = {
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
}

const emptyErrors = {
  name: '',
  quantity: '',
  productionDate: '',
  shelfLifeDays: '',
  expireDate: '',
}

const emptyManualFields = {
  name: false,
  category: false,
  storageLocation: false,
  quantity: false,
  productionDate: false,
  shelfLifeDays: false,
  expireDate: false,
  dateMode: false,
}

const allManualFields = {
  name: true,
  category: true,
  storageLocation: true,
  quantity: true,
  productionDate: true,
  shelfLifeDays: true,
  expireDate: true,
  dateMode: true,
}

const SHARE_TITLE = '冰箱小雷达：记录食材，到期不忘'
const SHARE_PATH = '/pages/index/index'
const SHARE_IMAGE = '/images/mascot/fridge-happy.png'
const RECENT_FOODS_STORAGE_PREFIX = 'fridge_recent_foods_v2'
const RECENT_FOOD_LIMIT = 8
const SUBSCRIBE_PROMPTED_DATE_KEY = 'fridge_subscribe_prompted_date_v1'
const LEXICON_SUGGESTION_LIMIT = 4
const FIELD_ERROR_ORDER = ['name', 'quantity', 'productionDate', 'shelfLifeDays', 'expireDate']
const PRESERVED_COMPAT_FIELDS = ['barcode', 'parseConfidence', 'parseStatus', 'source']

function decodeOptionValue(value) {
  try {
    return decodeURIComponent(value || '')
  } catch (error) {
    return ''
  }
}

function getSafeInventoryScope() {
  try {
    if (itemService && typeof itemService.getInventoryScope === 'function') {
      return itemService.getInventoryScope() || 'personal'
    }
    const state =
      familyService && typeof familyService.readCachedFamilyState === 'function'
        ? familyService.readCachedFamilyState()
        : null
    return state && state.family && state.family.id ? `family:${state.family.id}` : 'personal'
  } catch (error) {
    return 'personal'
  }
}

function buildScopeBannerInfo(isEdit) {
  let familyName = ''
  let memberCount = 0
  try {
    const state =
      familyService && typeof familyService.readCachedFamilyState === 'function'
        ? familyService.readCachedFamilyState()
        : null
    if (state && state.family) {
      familyName = String(state.family.name || '家庭冰箱').trim() || '家庭冰箱'
      const rawCount = Number(
        state.family.memberCount !== undefined
          ? state.family.memberCount
          : Array.isArray(state.members)
            ? state.members.length
            : 0,
      )
      memberCount = Number.isFinite(rawCount) && rawCount > 0 ? rawCount : 0
    }
  } catch (error) {
    familyName = ''
    memberCount = 0
  }
  const prefix = isEdit ? '正在编辑：' : '存入：'
  if (familyName) {
    const suffix = memberCount > 0 ? ` · ${memberCount} 人共享` : ' · 共享'
    return {
      scopeIsFamily: true,
      scopeBannerText: `${prefix}${familyName}${suffix}`,
    }
  }
  return {
    scopeIsFamily: false,
    scopeBannerText: `${prefix}个人冰箱`,
  }
}

function isSafeFamilyAccessError(error) {
  if (!error) return false
  if (itemService && typeof itemService.isFamilyAccessError === 'function') {
    if (itemService.isFamilyAccessError(error)) return true
  }
  const code = String(error.code || '').toUpperCase()
  return (
    code === 'NOT_IN_FAMILY' ||
    code === 'FAMILY_UNAVAILABLE' ||
    code === 'INVENTORY_SCOPE_CHANGED' ||
    Boolean(error.inventoryAccessUnverified)
  )
}

function isItemNotFoundError(error) {
  const code = String((error && error.code) || '').toUpperCase()
  return code === 'ITEM_NOT_FOUND' || code === 'NOT_FOUND'
}

function getReadableErrorMessage(error, fallback = '保存失败，请检查网络后重试') {
  const message = String((error && error.message) || '').trim()
  return message || fallback
}

function isValidOcrCapability(cap) {
  if (!cap || typeof cap !== 'object' || cap.unavailable === true) return false
  return (
    typeof cap.enabled === 'boolean' &&
    typeof cap.configured === 'boolean' &&
    typeof cap.monthlyExhausted === 'boolean' &&
    typeof cap.dailyExhausted === 'boolean'
  )
}

function invokeWxAsync(fn, options = {}) {
  return new Promise((resolve, reject) => {
    let settled = false
    const done = (handler, value) => {
      if (settled) return
      settled = true
      handler(value)
    }
    try {
      const ret = fn({
        ...options,
        success: (res) => done(resolve, res),
        fail: (err) => done(reject, err),
      })
      if (ret && typeof ret.then === 'function') {
        ret.then((res) => done(resolve, res), (err) => done(reject, err))
      }
    } catch (error) {
      done(reject, error)
    }
  })
}

// 严格 fail-closed：仅在明确 needAuthorization === false 或 requirePrivacyAuthorize 成功时放行选图
function ensurePrivacyAuthorized() {
  if (typeof wx === 'undefined' || typeof wx.getPrivacySetting !== 'function') {
    return Promise.resolve({
      authorized: false,
      needsPrivacyAuth: true,
      message: '当前环境无法确认隐私授权状态，请查看隐私指引或直接手动填写',
    })
  }

  return invokeWxAsync(wx.getPrivacySetting)
    .then((setting) => {
      if (!setting || typeof setting !== 'object' || typeof setting.needAuthorization !== 'boolean') {
        return {
          authorized: false,
          needsPrivacyAuth: true,
          message: '未能确认隐私授权状态，请查看隐私指引或直接手动填写',
        }
      }
      if (setting.needAuthorization === false) {
        return { authorized: true, needsPrivacyAuth: false }
      }
      if (typeof wx.requirePrivacyAuthorize !== 'function') {
        return {
          authorized: false,
          needsPrivacyAuth: true,
          message: '尚未同意隐私指引，请先查看隐私指引或直接手动填写',
        }
      }
      return invokeWxAsync(wx.requirePrivacyAuthorize)
        .then(() => ({ authorized: true, needsPrivacyAuth: false }))
        .catch(() => ({
          authorized: false,
          needsPrivacyAuth: true,
          message: '尚未同意隐私指引，请先同意后再拍照，或直接手动填写',
        }))
    })
    .catch(() => ({
      authorized: false,
      needsPrivacyAuth: true,
      message: '暂时无法确认隐私授权状态，可查看隐私指引或直接手动填写',
    }))
}

function buildCategoryView(category, showAll) {
  const expanded = Boolean(showAll) || (Boolean(category) && !PRIMARY_CATEGORIES.includes(category))
  return {
    showAllCategories: expanded,
    visibleCategories: expanded ? CATEGORY_OPTIONS : PRIMARY_CATEGORIES,
  }
}

function getDefaultStorageLocation(options) {
  const value = decodeOptionValue(options.storageLocation || options.location)

  return value ? normalizeStorageLocation(value) : ''
}

function getDefaultCategory(options) {
  const category = decodeOptionValue(options.category)

  return CATEGORY_OPTIONS.includes(category) ? category : ''
}

function getSupportedStorageLocation(location, options) {
  const storageLocation = normalizeStorageLocation(location)

  return options.includes(storageLocation) ? storageLocation : options[0] || '冷藏'
}

function buildRecommendationState(form, smartRecommendEnabled, locationOptions) {
  const hasInput = String(form.name || '').trim() || form.category !== '其他'

  if (!smartRecommendEnabled || !hasInput) {
    return { recommendedStorageLocation: '', showLocationRecommend: false }
  }

  const recommendedStorageLocation = getSupportedStorageLocation(
    getRecommendedStorageLocation(form),
    locationOptions,
  )

  return {
    recommendedStorageLocation,
    ...(recommendedStorageLocation ? { lastRecommendedLocation: recommendedStorageLocation } : {}),
    showLocationRecommend:
      !!recommendedStorageLocation &&
      recommendedStorageLocation !== form.storageLocation,
  }
}

function getComputedExpireDate(form) {
  return calculateExpireDate(form.productionDate, form.shelfLifeDays)
}

function resolveExpireDate(form, dateMode, expireModeDate) {
  return dateMode === 'expire' ? expireModeDate || '' : getComputedExpireDate(form)
}

function getInitialDateMode(form) {
  const computed = getComputedExpireDate(form)

  return computed && computed === form.expireDate ? 'production' : 'expire'
}

function joinHintParts(parts) {
  if (parts.length <= 1) return parts.join('')

  return `${parts.slice(0, -1).join('、')}和${parts[parts.length - 1]}`
}

function clearResolvedErrors(currentErrors, form, dateMode) {
  const next = { ...currentErrors }
  let changed = false

  const name = String(form.name || '').trim()
  if (next.name && name && name.length <= 30) {
    next.name = ''
    changed = true
  }

  if (next.quantity) {
    if (form.quantityTracked !== true) {
      next.quantity = ''
      changed = true
    } else {
      const quantity = Number(form.quantity)
      if (Number.isFinite(quantity) && Number.isInteger(quantity) && quantity > 0) {
        next.quantity = ''
        changed = true
      }
    }
  }

  if (dateMode === 'expire') {
    if (next.productionDate) {
      next.productionDate = ''
      changed = true
    }
    if (next.shelfLifeDays) {
      next.shelfLifeDays = ''
      changed = true
    }
    if (next.expireDate && form.expireDate && isValidDateString(form.expireDate)) {
      next.expireDate = ''
      changed = true
    }
  } else {
    if (next.productionDate && form.productionDate && isValidDateString(form.productionDate)) {
      next.productionDate = ''
      changed = true
    }
    const shelfLifeText = String(
      form.shelfLifeDays === undefined || form.shelfLifeDays === null
        ? ''
        : form.shelfLifeDays,
    ).trim()
    const shelfLifeDays = Number(shelfLifeText)
    if (next.shelfLifeDays && shelfLifeText && Number.isInteger(shelfLifeDays) && shelfLifeDays > 0) {
      next.shelfLifeDays = ''
      changed = true
    }
    if (next.expireDate && getComputedExpireDate(form)) {
      next.expireDate = ''
      changed = true
    }
  }

  return changed ? next : currentErrors
}

function buildLexiconSuggestionChips(inputName) {
  const keyword = String(inputName || '').trim()
  if (!keyword || !/^[a-z0-9]+$/i.test(keyword) || keyword.length < 2) {
    return []
  }
  return getFoodSuggestions(keyword, LEXICON_SUGGESTION_LIMIT).map((entry) => ({
    key: entry.name,
    name: entry.name,
    category: entry.category,
    shelfLifeDays: entry.shelfLifeDays,
    storageLocation: entry.storageLocation,
    label: `${entry.name} · ${entry.category} · ${entry.shelfLifeDays}天`,
  }))
}

function formatLexiconHintText(suggestion, appliedFields, suggested) {
  const applied = []
  if (appliedFields.category) applied.push('品类')
  if (appliedFields.productionDate) applied.push('今天为生产日')
  if (appliedFields.shelfLifeDays) applied.push(`${suggestion.shelfLifeDays}天保质期`)
  if (appliedFields.storageLocation) applied.push(suggestion.storageLocation)

  let lexiconHint = applied.length
    ? `已按「${suggestion.name}」预填${joinHintParts(applied)}`
    : ''

  if (suggested.length) {
    lexiconHint += `${lexiconHint ? '；' : `「${suggestion.name}」`}建议${suggested.join('、')}`
  }

  return lexiconHint
}

function applyLexiconSuggestionToForm(form, suggestion, options = {}) {
  const dateMode = options.dateMode || 'production'
  if (!suggestion) {
    return {
      form,
      lexiconHint: '',
      matched: false,
      dateMode,
      appliedFields: {},
      suggestedFields: {},
      suggestion: null,
    }
  }

  const manual = options.manualFields || emptyManualFields
  const preserveEmptyProductionDate = options.preserveEmptyProductionDate === true
  const suggestedDays = String(suggestion.shelfLifeDays)
  const keepDateFields = dateMode === 'expire' && (manual.expireDate || manual.dateMode)
  const nextForm = {
    ...form,
    ...(options.useSuggestionName ? { name: suggestion.name } : {}),
  }
  const appliedFields = {
    category: false,
    productionDate: false,
    shelfLifeDays: false,
    storageLocation: false,
  }
  const suggestedFields = {
    category: false,
    shelfLifeDays: false,
    storageLocation: false,
  }
  const suggested = []
  let nextDateMode = dateMode

  if (!manual.category) {
    nextForm.category = suggestion.category
    appliedFields.category = true
  } else if (form.category !== suggestion.category) {
    suggested.push(`品类「${suggestion.category}」`)
    suggestedFields.category = true
  }

  if (keepDateFields) {
    if (String(form.shelfLifeDays) !== suggestedDays) {
      suggested.push(`${suggestedDays}天保质期`)
      suggestedFields.shelfLifeDays = true
    }
  } else {
    if (!nextForm.productionDate && !manual.productionDate && !preserveEmptyProductionDate) {
      nextForm.productionDate = options.today || getTodayString()
      appliedFields.productionDate = true
    }

    if (!manual.shelfLifeDays) {
      nextForm.shelfLifeDays = suggestedDays
      appliedFields.shelfLifeDays = true
    } else if (String(form.shelfLifeDays) !== suggestedDays) {
      suggested.push(`${suggestedDays}天保质期`)
      suggestedFields.shelfLifeDays = true
    }

    nextDateMode = 'production'
  }

  if (!manual.storageLocation) {
    nextForm.storageLocation = suggestion.storageLocation
    appliedFields.storageLocation = true
  } else if (
    form.storageLocation !== suggestion.storageLocation &&
    !buildRecommendationState(
      nextForm,
      options.smartRecommendEnabled,
      options.locationOptions || STORAGE_LOCATION_OPTIONS,
    ).showLocationRecommend
  ) {
    suggested.push(`放${suggestion.storageLocation}`)
    suggestedFields.storageLocation = true
  }

  nextForm.expireDate = resolveExpireDate(nextForm, nextDateMode, options.expireModeDate)

  const lexiconHint = formatLexiconHintText(suggestion, appliedFields, suggested)

  return {
    form: nextForm,
    lexiconHint,
    matched: true,
    dateMode: nextDateMode,
    appliedFields,
    suggestedFields,
    suggestion,
  }
}

function buildLexiconState(form, options = {}) {
  const inputName = String(form.name || '').trim()
  const dateMode = options.dateMode || 'production'

  if (!inputName) {
    return {
      form,
      lexiconHint: '',
      lexiconSuggestions: [],
      matched: false,
      dateMode,
      appliedFields: {},
      suggestedFields: {},
      suggestion: null,
    }
  }

  // 纯字母/数字缩写（如 nn / jd）不抢改用户输入，改为下方词库联想胶囊供点选
  if (/^[a-z0-9]+$/i.test(inputName)) {
    return {
      form,
      lexiconHint: '',
      lexiconSuggestions: buildLexiconSuggestionChips(inputName),
      matched: false,
      dateMode,
      appliedFields: {},
      suggestedFields: {},
      suggestion: null,
    }
  }

  const suggestion = getFoodSuggestion(inputName)
  if (!suggestion) {
    return {
      form,
      lexiconHint: '',
      lexiconSuggestions: [],
      matched: false,
      dateMode,
      appliedFields: {},
      suggestedFields: {},
      suggestion: null,
    }
  }

  const applied = applyLexiconSuggestionToForm(form, suggestion, options)
  return {
    ...applied,
    lexiconSuggestions: [],
  }
}

function getRecentFoodsStorageKey(scope) {
  const normalized = String(scope || 'personal').trim() || 'personal'
  return `${RECENT_FOODS_STORAGE_PREFIX}:${normalized}`
}

function readRecentFoods(scope) {
  try {
    const value = wx.getStorageSync(getRecentFoodsStorageKey(scope))
    return Array.isArray(value) ? value : []
  } catch (error) {
    return []
  }
}

function writeRecentFoods(foods, scope) {
  try {
    wx.setStorageSync(getRecentFoodsStorageKey(scope), foods)
  } catch (error) {
    // 本地缓存失败不影响添加食品主流程。
  }
}

function clearRecentFoods(scope) {
  const key = getRecentFoodsStorageKey(scope)
  try {
    if (typeof wx !== 'undefined' && typeof wx.removeStorageSync === 'function') {
      wx.removeStorageSync(key)
    } else if (typeof wx !== 'undefined' && typeof wx.setStorageSync === 'function') {
      wx.setStorageSync(key, [])
    }
  } catch (error) {
    // 清理本地缓存失败不阻塞失权锁停主流程。
  }
}

function getRecentFoodKey(food) {
  return [
    String(food.name || '').trim(),
    food.category || '',
    normalizeStorageLocation(food.storageLocation),
  ].join('|')
}

function getRecentFoodMeta(food) {
  const shelfLifeText = food.shelfLifeDays ? `${food.shelfLifeDays}天` : '手动到期日'
  return `${food.category || '其他'} · ${normalizeStorageLocation(food.storageLocation)} · ${shelfLifeText}`
}

function getRecentFoodList(scope) {
  return readRecentFoods(scope)
    .filter((food) => String(food && food.name ? food.name : '').trim())
    .slice(0, RECENT_FOOD_LIMIT)
    .map((food, index) => ({
      ...food,
      key: `${getRecentFoodKey(food)}-${index}`,
      meta: getRecentFoodMeta(food),
    }))
}

function normalizeRecentFood(form) {
  const name = String(form.name || '').trim()
  const shelfLifeDays = Number(form.shelfLifeDays)

  if (!name) return null

  return {
    name,
    category: form.category || '其他',
    quantityTracked: form.quantityTracked === true,
    quantity: form.quantityTracked === true ? Number(form.quantity) || 1 : 1,
    shelfLifeDays:
      Number.isFinite(shelfLifeDays) && Number.isInteger(shelfLifeDays) && shelfLifeDays > 0
        ? shelfLifeDays
        : '',
    storageLocation: normalizeStorageLocation(form.storageLocation),
    source: 'manual',
    updatedAt: Date.now(),
  }
}

function rememberRecentFood(form, scope) {
  const recentFood = normalizeRecentFood(form)

  if (!recentFood) return

  const recentKey = getRecentFoodKey(recentFood)
  const nextFoods = [recentFood]
    .concat(readRecentFoods(scope).filter((food) => getRecentFoodKey(food) !== recentKey))
    .slice(0, RECENT_FOOD_LIMIT)

  writeRecentFoods(nextFoods, scope)
}

function buildFormFromRecentFood(food, today) {
  const productionDate = today || getTodayString()
  const shelfLifeDays = food.shelfLifeDays ? String(food.shelfLifeDays) : ''
  const expireDate = shelfLifeDays
    ? calculateExpireDate(productionDate, shelfLifeDays)
    : ''

  return {
    ...emptyForm,
    name: food.name || '',
    category: food.category || '其他',
    quantityTracked: food.quantityTracked === true,
    quantity: food.quantity || 1,
    productionDate,
    shelfLifeDays,
    expireDate,
    storageLocation: normalizeStorageLocation(food.storageLocation),
    note: '',
    source: 'manual',
  }
}

function buildFormToSave(form, dateMode) {
  if (dateMode !== 'expire') {
    return { ...form, expireDate: getComputedExpireDate(form) }
  }

  return getComputedExpireDate(form) === form.expireDate
    ? { ...form }
    : { ...form, shelfLifeDays: '' }
}

function readSubscribePromptedDate() {
  try {
    const value = wx.getStorageSync(SUBSCRIBE_PROMPTED_DATE_KEY)
    return typeof value === 'string' ? value : ''
  } catch (error) {
    return ''
  }
}

function writeSubscribePromptedDate(dateString) {
  try {
    wx.setStorageSync(SUBSCRIBE_PROMPTED_DATE_KEY, dateString)
  } catch (error) {
    // 本地缓存失败不影响保存主流程。
  }
}

function deriveOcrAppliedFields(snapshot, applied) {
  const fields = new Set(Array.isArray(applied && applied.appliedFields) ? applied.appliedFields : [])
  const prev = (snapshot && snapshot.form) || {}
  const next = (applied && applied.form) || {}

  if (prev.name !== next.name) fields.add('name')
  if (prev.category !== next.category) fields.add('category')
  if (prev.storageLocation !== next.storageLocation) fields.add('storageLocation')
  if (prev.quantityTracked !== next.quantityTracked || prev.quantity !== next.quantity) {
    fields.add('quantity')
  }
  if (prev.productionDate !== next.productionDate) fields.add('productionDate')
  if (String(prev.shelfLifeDays || '') !== String(next.shelfLifeDays || '')) {
    fields.add('shelfLifeDays')
  }
  if (prev.expireDate !== next.expireDate) fields.add('expireDate')
  if (snapshot && snapshot.dateMode !== applied.dateMode) fields.add('dateMode')

  return fields
}

function formatQuantityForDiff(item) {
  if (item && item.quantityTracked === true) {
    return `记录 ×${Number(item.quantity) || 1}`
  }
  return '不记录数量'
}

function formatDateSettingsForDiff(item) {
  const prod = String((item && item.productionDate) || '').trim()
  const shelf = String(
    item && item.shelfLifeDays !== undefined && item.shelfLifeDays !== null
      ? item.shelfLifeDays
      : '',
  ).trim()
  const expire = String((item && item.expireDate) || '').trim()
  const parts = []
  if (prod) parts.push(`生产 ${prod}`)
  if (shelf) parts.push(`保质 ${shelf}天`)
  parts.push(`到期 ${expire || '未填'}`)
  return parts.join(' / ')
}

function buildConflictDiffItems(latest, draft, dateMode) {
  const effectiveDraft = buildFormToSave(draft || {}, dateMode)
  const pairs = [
    {
      key: 'name',
      label: '食品名称',
      serverValue: String((latest && latest.name) || '').trim() || '未填',
      draftValue: String(effectiveDraft.name || '').trim() || '未填',
    },
    {
      key: 'category',
      label: '品类',
      serverValue: (latest && latest.category) || '其他',
      draftValue: effectiveDraft.category || '其他',
    },
    {
      key: 'storageLocation',
      label: '存放分区',
      serverValue: normalizeStorageLocation(latest && latest.storageLocation),
      draftValue: normalizeStorageLocation(effectiveDraft.storageLocation),
    },
    {
      key: 'quantity',
      label: '数量',
      serverValue: formatQuantityForDiff(latest),
      draftValue: formatQuantityForDiff(effectiveDraft),
    },
    {
      key: 'dateSettings',
      label: '日期设置',
      serverValue: formatDateSettingsForDiff(latest),
      draftValue: formatDateSettingsForDiff(effectiveDraft),
    },
    {
      key: 'note',
      label: '备注',
      serverValue: String((latest && latest.note) || '').trim() || '无',
      draftValue: String(effectiveDraft.note || '').trim() || '无',
    },
  ]

  return pairs.filter((item) => item.serverValue !== item.draftValue)
}

function scrollToSelector(selector) {
  if (typeof wx === 'undefined' || typeof wx.pageScrollTo !== 'function') return
  try {
    wx.pageScrollTo({
      selector,
      duration: 180,
    })
  } catch (error) {
    // 忽略低版本滚动异常
  }
}

function scrollToTop() {
  if (typeof wx === 'undefined' || typeof wx.pageScrollTo !== 'function') return
  try {
    wx.pageScrollTo({
      scrollTop: 0,
      duration: 180,
    })
  } catch (error) {
    // 忽略低版本滚动异常
  }
}

Page({
  data: {
    id: '',
    isEdit: false,
    loadState: 'ready',
    loadErrorMessage: '',
    scopeBannerText: '存入：个人冰箱',
    scopeIsFamily: false,
    scopeLocked: false,
    conflictBanner: false,
    conflictRefreshing: false,
    conflictLatestSummary: '',
    conflictHasLatest: false,
    conflictDiffItems: [],
    saving: false,
    errorShake: false,
    form: { ...emptyForm },
    errors: { ...emptyErrors },
    categoryOptions: CATEGORY_OPTIONS,
    visibleCategories: PRIMARY_CATEGORIES,
    showAllCategories: false,
    locationOptions: STORAGE_LOCATION_OPTIONS,
    shelfLifePresets: SHELF_LIFE_PRESETS,
    smartRecommendEnabled: false,
    hasPresetStorageLocation: false,
    recommendedStorageLocation: '',
    lastRecommendedLocation: '',
    showLocationRecommend: false,
    lexiconHint: '',
    lexiconHintDisplay: '',
    lexiconSuggestions: [],
    ocrVisible: false,
    ocrCapabilityReady: false,
    ocrDisabled: false,
    ocrDisabledReason: '',
    ocrRecognizing: false,
    ocrCanUndo: false,
    ocrBanner: null,
    ocrBannerDisplay: { tone: 'ok', text: '', needsPrivacyAuth: false },
    ocrDateChips: [],
    recentFoods: [],
    dateMode: 'production',
    expireModeDate: '',
    manualFields: { ...emptyManualFields },
    today: getTodayString(),
  },

  onUnload() {
    this.unloaded = true
    this.ocrFlowActive = false
    this.ocrRequestId = (this.ocrRequestId || 0) + 1
    this.loadRequestId = (this.loadRequestId || 0) + 1
    this.submitRequestId = (this.submitRequestId || 0) + 1
    if (this.navigateBackTimer) {
      clearTimeout(this.navigateBackTimer)
      this.navigateBackTimer = null
    }
  },

  onShow() {
    if (!this.initialScope) return
    if (!this.checkScopeConsistency()) return
    if (!this.data.isEdit) {
      this.prefetchSubscribePref()
    }
  },

  onLoad(options = {}) {
    const today = getTodayString()
    this.initialScope = getSafeInventoryScope()
    this.ocrAppliedFields = new Set()
    this.ocrOwnedFields = new Set()
    this.beforeOcrSnapshot = null
    this.ocrAwaitingProductionDate = false
    this.ocrFlowActive = false
    this.latestServerItem = null
    this.submitRequestId = (this.submitRequestId || 0) + 1
    const scopeInfo = buildScopeBannerInfo(Boolean(options.id))

    if (options.id) {
      this.setData({
        id: options.id,
        isEdit: true,
        today,
        loadState: 'loading',
        loadErrorMessage: '',
        scopeLocked: false,
        conflictBanner: false,
        conflictLatestSummary: '',
        conflictHasLatest: false,
        conflictDiffItems: [],
        smartRecommendEnabled: false,
        ocrVisible: false,
        ocrCapabilityReady: true,
        ...scopeInfo,
      })
      wx.setNavigationBarTitle({ title: '编辑食品' })
      this.loadItem(options.id)
      return
    }

    const storageLocation = getDefaultStorageLocation(options)
    const name = decodeOptionValue(options.name)
    const category = getDefaultCategory(options)
    let form = {
      ...emptyForm,
      productionDate: today,
      ...(storageLocation ? { storageLocation } : {}),
      ...(name ? { name } : {}),
      ...(category ? { category } : {}),
    }
    const smartRecommendEnabled = options.smartRecommend === '1'
    const manualFields = {
      ...emptyManualFields,
      name: Boolean(String(name || '').trim()),
      storageLocation: Boolean(storageLocation),
      category: Boolean(category),
    }
    const lexiconState = buildLexiconState(form, {
      today,
      manualFields,
      dateMode: this.data.dateMode,
      expireModeDate: this.data.expireModeDate,
      smartRecommendEnabled,
      locationOptions: this.data.locationOptions,
      preserveEmptyProductionDate: false,
    })

    form = lexiconState.form
    this.lexiconContext = lexiconState.matched
      ? {
          source: 'lexicon',
          suggestion: lexiconState.suggestion,
          appliedFields: { ...lexiconState.appliedFields },
          suggestedFields: { ...lexiconState.suggestedFields },
        }
      : null

    this.setData({
      today,
      loadState: 'ready',
      loadErrorMessage: '',
      scopeLocked: false,
      conflictBanner: false,
      conflictDiffItems: [],
      ocrVisible: false,
      ocrCapabilityReady: false,
      ocrDisabled: false,
      ocrDisabledReason: '',
      ocrCanUndo: false,
      ocrBanner: null,
      ocrDateChips: [],
      ...scopeInfo,
      form,
      errors: { ...emptyErrors },
      manualFields,
      dateMode: lexiconState.dateMode,
      smartRecommendEnabled,
      hasPresetStorageLocation: Boolean(storageLocation),
      lexiconHint: lexiconState.lexiconHint,
      ...(lexiconState.lexiconHint ? { lexiconHintDisplay: lexiconState.lexiconHint } : {}),
      lexiconSuggestions: lexiconState.lexiconSuggestions,
      recentFoods: getRecentFoodList(this.initialScope),
      ...buildCategoryView(form.category, this.data.showAllCategories),
      ...buildRecommendationState(form, smartRecommendEnabled, this.data.locationOptions),
    })

    this.probeOcrCapability()
    this.prefetchSubscribePref()
  },

  probeOcrCapability() {
    if (this.data.isEdit) return Promise.resolve()
    if (!ocrService || typeof ocrService.getOcrCapability !== 'function') {
      this.setData({
        ocrVisible: false,
        ocrCapabilityReady: true,
        ocrDisabled: true,
        ocrDisabledReason: '',
      })
      return Promise.resolve()
    }
    const startBaseUrl =
      typeof ocrService.getCurrentBaseUrl === 'function'
        ? ocrService.getCurrentBaseUrl()
        : ''
    let task
    try {
      task = ocrService.getOcrCapability()
    } catch (error) {
      this.setData({
        ocrVisible: false,
        ocrCapabilityReady: true,
        ocrDisabled: true,
        ocrDisabledReason: '',
      })
      return Promise.resolve()
    }
    return Promise.resolve(task)
      .then((cap) => {
        if (this.unloaded) return
        if (!this.checkScopeConsistency()) return
        const envChanged = Boolean(
          (typeof ocrService.isCapabilityForCurrentEnv === 'function' &&
            !ocrService.isCapabilityForCurrentEnv(cap)) ||
            (startBaseUrl &&
              typeof ocrService.getCurrentBaseUrl === 'function' &&
              ocrService.getCurrentBaseUrl() !== startBaseUrl),
        )
        if (envChanged || !isValidOcrCapability(cap) || !cap.enabled || !cap.configured) {
          this.setData({
            ocrVisible: false,
            ocrCapabilityReady: true,
            ocrDisabled: true,
            ocrDisabledReason: '',
          })
          return
        }
        if (cap.monthlyExhausted) {
          this.setData({
            ocrVisible: true,
            ocrCapabilityReady: true,
            ocrDisabled: true,
            ocrDisabledReason: '本月免费识别额度已用完，请直接手填',
          })
          return
        }
        if (cap.dailyExhausted) {
          this.setData({
            ocrVisible: true,
            ocrCapabilityReady: true,
            ocrDisabled: true,
            ocrDisabledReason: '今日识别次数已用完，明天再试或直接手填',
          })
          return
        }
        this.setData({
          ocrVisible: true,
          ocrCapabilityReady: true,
          ocrDisabled: false,
          ocrDisabledReason: '',
        })
      })
      .catch(() => {
        if (this.unloaded) return
        this.setData({
          ocrVisible: false,
          ocrCapabilityReady: true,
          ocrDisabled: true,
          ocrDisabledReason: '',
        })
      })
  },

  prefetchSubscribePref() {
    if (this.data.isEdit) return Promise.resolve()
    if (!reminderService || typeof reminderService.prefetchSubscribePreference !== 'function') {
      return Promise.resolve()
    }
    const reqId = (this.subscribePrefRequestId || 0) + 1
    this.subscribePrefRequestId = reqId
    const startBaseUrl =
      typeof reminderService.getCurrentBaseUrl === 'function'
        ? reminderService.getCurrentBaseUrl()
        : ''
    let task
    try {
      task = reminderService.prefetchSubscribePreference()
    } catch (error) {
      return Promise.resolve()
    }
    return Promise.resolve(task)
      .then((pref) => {
        if (this.unloaded || reqId !== this.subscribePrefRequestId) return
        const envChanged = Boolean(
          (pref &&
            typeof reminderService.isPreferenceForCurrentEnv === 'function' &&
            !reminderService.isPreferenceForCurrentEnv(pref)) ||
            (startBaseUrl &&
              typeof reminderService.getCurrentBaseUrl === 'function' &&
              reminderService.getCurrentBaseUrl() !== startBaseUrl),
        )
        if (envChanged) {
          this.subscribePref = null
          return
        }
        this.subscribePref = pref || null
      })
      .catch(() => {})
  },

  onShareAppMessage() {
    return {
      title: SHARE_TITLE,
      path: SHARE_PATH,
      imageUrl: SHARE_IMAGE,
    }
  },

  markFieldsManuallyEdited(fields = []) {
    if (!this.ocrAppliedFields) this.ocrAppliedFields = new Set()
    if (!this.ocrOwnedFields) this.ocrOwnedFields = new Set()

    fields.forEach((field) => {
      this.ocrAppliedFields.delete(field)
      this.ocrOwnedFields.delete(field)
    })

    if (
      this.data.ocrCanUndo &&
      this.ocrAppliedFields.size === 0 &&
      (!Array.isArray(this.data.ocrDateChips) || this.data.ocrDateChips.length === 0)
    ) {
      return { ocrCanUndo: false }
    }
    return {}
  },

  buildConflictDiffPatch(form = this.data.form, dateMode = this.data.dateMode) {
    if (!this.latestServerItem || !this.data.conflictBanner) {
      return {}
    }
    const diffItems = buildConflictDiffItems(this.latestServerItem, form, dateMode)
    const summary =
      diffItems.length > 0
        ? `以下 ${diffItems.length} 项与云端最新不一致，请确认处理方式：`
        : '当前草稿已与云端最新一致，可选择采用云端最新或保留并覆盖。'
    return {
      conflictDiffItems: diffItems,
      conflictLatestSummary: summary,
    }
  },

  lockScopeAndPurgeRecent({ clearForm = false } = {}) {
    const staleScope = this.initialScope || getSafeInventoryScope()
    if (staleScope && staleScope !== 'personal') {
      clearRecentFoods(staleScope)
    }
    this.beforeOcrSnapshot = null
    this.ocrAppliedFields = new Set()
    this.ocrOwnedFields = new Set()
    this.ocrAwaitingProductionDate = false
    this.ocrFlowActive = false
    this.ocrRequestId = (this.ocrRequestId || 0) + 1
    this.loadRequestId = (this.loadRequestId || 0) + 1
    this.submitRequestId = (this.submitRequestId || 0) + 1
    if (this.navigateBackTimer) {
      clearTimeout(this.navigateBackTimer)
      this.navigateBackTimer = null
    }
    this.latestServerItem = null
    return {
      saving: false,
      scopeLocked: true,
      conflictBanner: false,
      conflictRefreshing: false,
      conflictHasLatest: false,
      conflictDiffItems: [],
      conflictLatestSummary: '',
      ocrRecognizing: false,
      ocrCanUndo: false,
      ocrDateChips: [],
      recentFoods: [],
      ...(clearForm
        ? {
            form: { ...emptyForm },
            errors: { ...emptyErrors },
            expireModeDate: '',
            loadState: 'error',
            loadErrorMessage: '库存归属或家庭权限已变化，请返回刷新后重试',
          }
        : {}),
    }
  },

  checkScopeConsistency({ clearEditForm = true } = {}) {
    if (this.data.scopeLocked) return false
    if (this.initialScope && getSafeInventoryScope() !== this.initialScope) {
      this.setData(
        this.lockScopeAndPurgeRecent({
          clearForm: clearEditForm && Boolean(this.data.isEdit),
        }),
      )
      return false
    }
    return true
  },

  buildManualHintRefresh(form, touchedFields = []) {
    if (!this.data.lexiconHint || this.data.isEdit) {
      return {}
    }

    const ctx = this.lexiconContext
    if (!ctx) {
      return { lexiconHint: '' }
    }

    if (ctx.source === 'recent') {
      this.lexiconContext = null
      return { lexiconHint: '' }
    }

    const suggestion = ctx.suggestion
    if (!suggestion) {
      this.lexiconContext = null
      return { lexiconHint: '' }
    }

    const nextApplied = { ...ctx.appliedFields }
    const nextSuggested = { ...ctx.suggestedFields }

    touchedFields.forEach((field) => {
      if (field === 'category') {
        nextApplied.category = false
        if (form.category === suggestion.category) nextSuggested.category = false
      }
      if (field === 'storageLocation') {
        nextApplied.storageLocation = false
        if (form.storageLocation === suggestion.storageLocation) {
          nextSuggested.storageLocation = false
        }
      }
      if (field === 'shelfLifeDays') {
        nextApplied.shelfLifeDays = false
        if (String(form.shelfLifeDays) === String(suggestion.shelfLifeDays)) {
          nextSuggested.shelfLifeDays = false
        }
      }
      if (field === 'productionDate') {
        nextApplied.productionDate = false
      }
      if (field === 'expireDate' || field === 'dateMode') {
        nextApplied.productionDate = false
        nextApplied.shelfLifeDays = false
      }
    })

    if (form.category !== suggestion.category) nextApplied.category = false
    if (form.storageLocation !== suggestion.storageLocation) nextApplied.storageLocation = false
    if (String(form.shelfLifeDays) !== String(suggestion.shelfLifeDays)) {
      nextApplied.shelfLifeDays = false
    }

    const suggested = []
    if (nextSuggested.category && form.category !== suggestion.category) {
      suggested.push(`品类「${suggestion.category}」`)
    }
    if (
      nextSuggested.shelfLifeDays &&
      String(form.shelfLifeDays) !== String(suggestion.shelfLifeDays)
    ) {
      suggested.push(`${suggestion.shelfLifeDays}天保质期`)
    }
    const recommendState = buildRecommendationState(
      form,
      this.data.smartRecommendEnabled,
      this.data.locationOptions,
    )
    if (
      nextSuggested.storageLocation &&
      form.storageLocation !== suggestion.storageLocation &&
      !recommendState.showLocationRecommend
    ) {
      suggested.push(`放${suggestion.storageLocation}`)
    }

    const nextHint = formatLexiconHintText(suggestion, nextApplied, suggested)
    this.lexiconContext = nextHint
      ? {
          source: 'lexicon',
          suggestion,
          appliedFields: nextApplied,
          suggestedFields: nextSuggested,
        }
      : null

    return {
      lexiconHint: nextHint,
      ...(nextHint ? { lexiconHintDisplay: nextHint } : {}),
    }
  },

  applyRecommendation(form = this.data.form) {
    const locationOptions = STORAGE_LOCATION_OPTIONS
    const storageLocation = getSupportedStorageLocation(form.storageLocation, locationOptions)
    const nextForm = { ...form, storageLocation }

    this.setData({
      form: nextForm,
      ...buildRecommendationState(nextForm, this.data.smartRecommendEnabled, locationOptions),
    })
  },

  loadItem(id) {
    if (!this.checkScopeConsistency()) return Promise.resolve()
    const reqId = (this.loadRequestId || 0) + 1
    this.loadRequestId = reqId
    const loadAccessEpoch =
      typeof itemService.getInventoryAccessEpoch === 'function'
        ? itemService.getInventoryAccessEpoch()
        : null
    this.setData({ loadState: 'loading', loadErrorMessage: '' })
    wx.showLoading({ title: '读取中' })

    return itemService
      .getItemById(id)
      .then((item) => {
        if (this.unloaded || reqId !== this.loadRequestId) return
        wx.hideLoading()
        if (!this.checkScopeConsistency()) return
        if (
          loadAccessEpoch !== null &&
          typeof itemService.getInventoryAccessEpoch === 'function' &&
          itemService.getInventoryAccessEpoch() !== loadAccessEpoch
        ) {
          this.setData(this.lockScopeAndPurgeRecent({ clearForm: true }))
          return
        }
        if (!item || typeof item !== 'object' || (!item._id && !item.name)) {
          this.setData({
            loadState: 'missing',
            loadErrorMessage: '该食材已被用完或删除',
          })
          return
        }
        const form = {
          ...emptyForm,
          ...item,
          storageLocation: normalizeStorageLocation(item.storageLocation),
          shelfLifeDays: item.shelfLifeDays || '',
        }
        const dateMode = getInitialDateMode(form)
        this.latestServerItem = null

        this.setData({
          loadState: 'ready',
          loadErrorMessage: '',
          scopeLocked: false,
          conflictBanner: false,
          conflictLatestSummary: '',
          conflictHasLatest: false,
          conflictDiffItems: [],
          form,
          errors: { ...emptyErrors },
          dateMode,
          expireModeDate: form.expireDate || '',
          manualFields: { ...allManualFields },
          ...buildCategoryView(form.category, this.data.showAllCategories),
        })
        this.applyRecommendation(form)
      })
      .catch((error) => {
        if (this.unloaded || reqId !== this.loadRequestId) return
        wx.hideLoading()
        if (!this.checkScopeConsistency()) return
        if (
          loadAccessEpoch !== null &&
          typeof itemService.getInventoryAccessEpoch === 'function' &&
          itemService.getInventoryAccessEpoch() !== loadAccessEpoch
        ) {
          this.setData(this.lockScopeAndPurgeRecent({ clearForm: true }))
          return
        }
        if (isItemNotFoundError(error)) {
          this.setData({
            loadState: 'missing',
            loadErrorMessage: '该食材已被用完或删除',
          })
          return
        }
        if (isSafeFamilyAccessError(error)) {
          this.setData(this.lockScopeAndPurgeRecent({ clearForm: true }))
          return
        }
        this.setData({
          loadState: 'error',
          loadErrorMessage: getReadableErrorMessage(error, '读取失败，请检查网络后重试'),
        })
        wx.showToast({ title: '读取失败', icon: 'none' })
      })
  },

  handleRetryLoad() {
    if (!this.data.id || this.data.scopeLocked) return
    if (!this.checkScopeConsistency()) return
    this.loadItem(this.data.id)
  },

  handleNavigateBack() {
    wx.navigateBack()
  },

  handleScopeReturn() {
    wx.navigateBack()
  },

  handleRefreshConflictItem() {
    if (!this.data.id || this.data.conflictRefreshing || this.data.scopeLocked) return
    if (!this.checkScopeConsistency()) return
    const loadAccessEpoch =
      typeof itemService.getInventoryAccessEpoch === 'function'
        ? itemService.getInventoryAccessEpoch()
        : null
    this.setData({ conflictRefreshing: true })
    wx.showLoading({ title: '刷新中' })

    return itemService
      .getItemById(this.data.id)
      .then((latest) => {
        if (this.unloaded) return
        wx.hideLoading()
        if (!this.checkScopeConsistency()) return
        if (
          loadAccessEpoch !== null &&
          typeof itemService.getInventoryAccessEpoch === 'function' &&
          itemService.getInventoryAccessEpoch() !== loadAccessEpoch
        ) {
          this.latestServerItem = null
          this.setData({
            ...this.lockScopeAndPurgeRecent({ clearForm: true }),
            conflictRefreshing: false,
            conflictBanner: false,
            conflictHasLatest: false,
            conflictDiffItems: [],
          })
          return
        }
        if (!latest || typeof latest !== 'object' || (!latest._id && !latest.name)) {
          this.latestServerItem = null
          this.setData({
            conflictRefreshing: false,
            conflictBanner: false,
            conflictHasLatest: false,
            conflictDiffItems: [],
            loadState: 'missing',
            loadErrorMessage: '该食材已被用完或删除',
          })
          return
        }

        // 不偷换草稿 updatedAt：仅暂存服务端最新记录并逐项展示差异，由用户显式决定采用或覆盖
        this.latestServerItem = latest
        const diffItems = buildConflictDiffItems(latest, this.data.form, this.data.dateMode)
        const summary =
          diffItems.length > 0
            ? `以下 ${diffItems.length} 项与云端最新不一致，请确认处理方式：`
            : '云端版本已更新，当前草稿各项与云端一致，可选择采用云端最新或保留并覆盖。'

        this.setData({
          conflictRefreshing: false,
          conflictBanner: true,
          conflictHasLatest: true,
          conflictDiffItems: diffItems,
          conflictLatestSummary: summary,
        })
        wx.showToast({ title: '已拉取云端最新，请比对后选择', icon: 'none' })
      })
      .catch((error) => {
        if (this.unloaded) return
        wx.hideLoading()
        if (!this.checkScopeConsistency()) {
          this.latestServerItem = null
          this.setData({
            conflictRefreshing: false,
            conflictBanner: false,
            conflictHasLatest: false,
            conflictDiffItems: [],
          })
          return
        }
        if (
          loadAccessEpoch !== null &&
          typeof itemService.getInventoryAccessEpoch === 'function' &&
          itemService.getInventoryAccessEpoch() !== loadAccessEpoch
        ) {
          this.latestServerItem = null
          this.setData({
            ...this.lockScopeAndPurgeRecent({ clearForm: true }),
            conflictRefreshing: false,
            conflictBanner: false,
            conflictHasLatest: false,
            conflictDiffItems: [],
          })
          return
        }
        if (isItemNotFoundError(error)) {
          this.latestServerItem = null
          this.setData({
            conflictRefreshing: false,
            conflictBanner: false,
            conflictHasLatest: false,
            conflictDiffItems: [],
            loadState: 'missing',
            loadErrorMessage: '该食材已被用完或删除',
          })
          return
        }
        if (isSafeFamilyAccessError(error)) {
          this.setData(this.lockScopeAndPurgeRecent({ clearForm: true }))
          return
        }
        this.setData({ conflictRefreshing: false })
        wx.showToast({
          title: getReadableErrorMessage(error, '刷新失败，请稍后重试'),
          icon: 'none',
        })
      })
  },

  handleAdoptLatestConflictItem() {
    if (!this.checkScopeConsistency()) return
    const latest = this.latestServerItem
    if (!latest) return
    const form = {
      ...emptyForm,
      ...latest,
      storageLocation: normalizeStorageLocation(latest.storageLocation),
      shelfLifeDays: latest.shelfLifeDays || '',
    }
    const dateMode = getInitialDateMode(form)
    this.latestServerItem = null
    this.setData({
      form,
      dateMode,
      expireModeDate: form.expireDate || '',
      errors: { ...emptyErrors },
      conflictBanner: false,
      conflictLatestSummary: '',
      conflictHasLatest: false,
      conflictDiffItems: [],
      ...buildCategoryView(form.category, this.data.showAllCategories),
      ...buildRecommendationState(
        form,
        this.data.smartRecommendEnabled,
        this.data.locationOptions,
      ),
    })
    wx.showToast({ title: '已采用云端最新', icon: 'none' })
  },

  handleOverwriteWithDraft() {
    if (!this.checkScopeConsistency()) return
    const latest = this.latestServerItem
    if (!latest || this.data.saving || this.data.scopeLocked) return

    const validation = this.validateFormDetail()
    if (validation.message) {
      hapticMedium()
      if (validation.selector) scrollToSelector(validation.selector)
      wx.showToast({ title: validation.message, icon: 'none' })
      return
    }

    const diffItems = buildConflictDiffItems(latest, this.data.form, this.data.dateMode)
    const content = diffItems.length
      ? `将用你的修改覆盖以下云端内容：\n${diffItems
          .map((item) => `${item.label}：${item.serverValue} → ${item.draftValue}`)
          .join('\n')}`
      : '当前草稿与云端内容一致，确认提交以更新版本？'

    const commitOverwrite = () => {
      if (this.unloaded || this.data.saving || this.data.scopeLocked) return
      if (!this.checkScopeConsistency()) return
      const preservedCompat = {}
      PRESERVED_COMPAT_FIELDS.forEach((field) => {
        if (latest[field] !== undefined) {
          preservedCompat[field] = latest[field]
        }
      })
      const nextForm = {
        ...this.data.form,
        ...preservedCompat,
        updatedAt: latest.updatedAt,
      }
      this.setData({ form: nextForm })
      this.submitForm({ keepAdding: false })
    }

    if (typeof wx !== 'undefined' && typeof wx.showModal === 'function') {
      wx.showModal({
        title: '保留我的修改并覆盖',
        content,
        confirmText: '确认覆盖',
        cancelText: '再核对',
        success: (res) => {
          if (res && res.confirm) commitOverwrite()
        },
      })
      return
    }

    commitOverwrite()
  },

  updateFormField(field, value) {
    const form = { ...this.data.form, [field]: value }
    const baseErrors = this.data.errors[field]
      ? { ...this.data.errors, [field]: '' }
      : this.data.errors
    const errors = clearResolvedErrors(baseErrors, form, this.data.dateMode)
    const ocrUndoPatch = this.markFieldsManuallyEdited([field])

    this.setData({
      form,
      errors,
      ...ocrUndoPatch,
      ...this.buildConflictDiffPatch(form, this.data.dateMode),
      ...buildRecommendationState(
        form,
        this.data.smartRecommendEnabled,
        this.data.locationOptions,
      ),
    })
  },

  handleNameInput(event) {
    const rawName = event.detail.value
    const hasName = Boolean(String(rawName || '').trim())
    const ocrUndoPatch = this.markFieldsManuallyEdited(['name'])
    const manualFields = {
      ...this.data.manualFields,
      name: hasName,
    }
    const form = { ...this.data.form, name: rawName }
    const lexiconState = this.data.isEdit
      ? { form, lexiconHint: '', lexiconSuggestions: [], matched: false, dateMode: this.data.dateMode }
      : buildLexiconState(form, {
          today: this.data.today,
          manualFields,
          dateMode: this.data.dateMode,
          expireModeDate: this.data.expireModeDate,
          smartRecommendEnabled: this.data.smartRecommendEnabled,
          locationOptions: this.data.locationOptions,
          preserveEmptyProductionDate: Boolean(this.ocrAwaitingProductionDate),
        })
    const nextForm = lexiconState.form
    const nextDateMode = lexiconState.matched ? lexiconState.dateMode : this.data.dateMode
    const baseErrors = this.data.errors.name
      ? { ...this.data.errors, name: '' }
      : this.data.errors
    const errors = clearResolvedErrors(baseErrors, nextForm, nextDateMode)

    this.lexiconContext = lexiconState.matched
      ? {
          source: 'lexicon',
          suggestion: lexiconState.suggestion,
          appliedFields: { ...lexiconState.appliedFields },
          suggestedFields: { ...lexiconState.suggestedFields },
        }
      : null

    this.setData({
      form: nextForm,
      manualFields,
      errors,
      ...ocrUndoPatch,
      ...this.buildConflictDiffPatch(nextForm, nextDateMode),
      lexiconHint: lexiconState.lexiconHint,
      ...(lexiconState.lexiconHint ? { lexiconHintDisplay: lexiconState.lexiconHint } : {}),
      lexiconSuggestions: lexiconState.lexiconSuggestions || [],
      ...(lexiconState.matched ? { dateMode: lexiconState.dateMode } : {}),
      ...buildCategoryView(nextForm.category, this.data.showAllCategories),
      ...buildRecommendationState(
        nextForm,
        this.data.smartRecommendEnabled,
        this.data.locationOptions,
      ),
    })
  },

  handleLexiconSuggestionTap(event) {
    const chip = this.data.lexiconSuggestions[Number(event.currentTarget.dataset.index)]
    if (!chip) return

    const ocrUndoPatch = this.markFieldsManuallyEdited(['name'])
    const manualFields = {
      ...this.data.manualFields,
      name: true,
    }
    const applied = applyLexiconSuggestionToForm(this.data.form, chip, {
      today: this.data.today,
      manualFields,
      dateMode: this.data.dateMode,
      expireModeDate: this.data.expireModeDate,
      smartRecommendEnabled: this.data.smartRecommendEnabled,
      locationOptions: this.data.locationOptions,
      useSuggestionName: true,
      preserveEmptyProductionDate: Boolean(this.ocrAwaitingProductionDate),
    })
    const nextForm = applied.form
    const nextDateMode = applied.dateMode
    const errors = clearResolvedErrors(this.data.errors, nextForm, nextDateMode)

    this.lexiconContext = {
      source: 'lexicon',
      suggestion: applied.suggestion,
      appliedFields: { ...applied.appliedFields },
      suggestedFields: { ...applied.suggestedFields },
    }
    hapticLight()
    this.setData({
      form: nextForm,
      manualFields,
      dateMode: nextDateMode,
      errors,
      ...ocrUndoPatch,
      ...this.buildConflictDiffPatch(nextForm, nextDateMode),
      lexiconSuggestions: [],
      lexiconHint: applied.lexiconHint,
      ...(applied.lexiconHint ? { lexiconHintDisplay: applied.lexiconHint } : {}),
      ...buildCategoryView(nextForm.category, this.data.showAllCategories),
      ...buildRecommendationState(
        nextForm,
        this.data.smartRecommendEnabled,
        this.data.locationOptions,
      ),
    })
  },

  handleOpenPrivacyContract() {
    if (typeof wx !== 'undefined' && typeof wx.openPrivacyContract === 'function') {
      wx.openPrivacyContract({
        fail: () => {
          wx.showToast({ title: '当前暂时无法打开微信隐私指引，请直接手填', icon: 'none' })
        },
      })
      return
    }
    wx.showToast({ title: '当前版本暂不支持打开隐私指引，请直接手填', icon: 'none' })
  },

  handleUndoOcr() {
    const snapshot = this.beforeOcrSnapshot
    if (!snapshot) return

    const fieldsToRevert = new Set(this.ocrAppliedFields || [])
    const prevOwnedSet = new Set(snapshot.prevOcrOwnedFields || [])
    this.beforeOcrSnapshot = null
    this.ocrAppliedFields = new Set()
    this.ocrFlowActive = false
    this.ocrRequestId = (this.ocrRequestId || 0) + 1

    if (!this.ocrOwnedFields) this.ocrOwnedFields = new Set()
    const syncRestoredOwnership = (field) => {
      if (prevOwnedSet.has(field)) {
        this.ocrOwnedFields.add(field)
      } else {
        this.ocrOwnedFields.delete(field)
      }
    }

    const nextForm = { ...this.data.form }
    const nextManual = { ...this.data.manualFields }
    let nextDateMode = this.data.dateMode
    let nextExpireModeDate = this.data.expireModeDate
    let nextShowAllCategories = this.data.showAllCategories

    if (fieldsToRevert.has('name')) {
      nextForm.name = snapshot.form.name
      nextManual.name = Boolean(snapshot.manualFields.name)
      syncRestoredOwnership('name')
    }

    if (fieldsToRevert.has('category')) {
      nextForm.category = snapshot.form.category
      nextManual.category = Boolean(snapshot.manualFields.category)
      nextShowAllCategories = snapshot.showAllCategories
      syncRestoredOwnership('category')
    }

    if (fieldsToRevert.has('storageLocation')) {
      nextForm.storageLocation = snapshot.form.storageLocation
      nextManual.storageLocation = Boolean(snapshot.manualFields.storageLocation)
      syncRestoredOwnership('storageLocation')
    }

    if (fieldsToRevert.has('quantity')) {
      nextForm.quantityTracked = snapshot.form.quantityTracked
      nextForm.quantity = snapshot.form.quantity
      nextManual.quantity = Boolean(snapshot.manualFields.quantity)
      syncRestoredOwnership('quantity')
    }

    const revertedAnyDate =
      fieldsToRevert.has('dateMode') ||
      fieldsToRevert.has('productionDate') ||
      fieldsToRevert.has('shelfLifeDays') ||
      fieldsToRevert.has('expireDate')

    if (fieldsToRevert.has('dateMode')) {
      nextDateMode = snapshot.dateMode
      nextExpireModeDate = snapshot.expireModeDate
      nextManual.dateMode = Boolean(snapshot.manualFields.dateMode)
      syncRestoredOwnership('dateMode')
    }

    if (fieldsToRevert.has('productionDate')) {
      nextForm.productionDate = snapshot.form.productionDate
      nextManual.productionDate = Boolean(snapshot.manualFields.productionDate)
      syncRestoredOwnership('productionDate')
    }

    if (fieldsToRevert.has('shelfLifeDays')) {
      nextForm.shelfLifeDays = snapshot.form.shelfLifeDays
      nextManual.shelfLifeDays = Boolean(snapshot.manualFields.shelfLifeDays)
      syncRestoredOwnership('shelfLifeDays')
    }

    if (fieldsToRevert.has('expireDate')) {
      nextForm.expireDate = snapshot.form.expireDate
      nextExpireModeDate = snapshot.expireModeDate
      nextManual.expireDate = Boolean(snapshot.manualFields.expireDate)
      syncRestoredOwnership('expireDate')
    }

    if (revertedAnyDate && nextDateMode === 'production') {
      nextForm.expireDate = getComputedExpireDate(nextForm)
    }

    this.ocrAwaitingProductionDate = Boolean(
      snapshot.prevAwaitingProductionDate &&
        nextForm.shelfLifeDays &&
        !nextForm.productionDate &&
        !(nextDateMode === 'expire' && nextForm.expireDate),
    )

    if (this.ocrOwnedFields.size === 0) {
      nextForm.source = snapshot.form.source || 'manual'
    }

    hapticLight()
    this.setData({
      form: nextForm,
      manualFields: nextManual,
      dateMode: nextDateMode,
      expireModeDate: nextExpireModeDate,
      lexiconSuggestions: [],
      errors: clearResolvedErrors(this.data.errors, nextForm, nextDateMode),
      ocrRecognizing: false,
      ocrCanUndo: false,
      ocrBanner: null,
      ocrDateChips: [],
      ...buildCategoryView(nextForm.category, nextShowAllCategories),
      ...buildRecommendationState(
        nextForm,
        this.data.smartRecommendEnabled,
        this.data.locationOptions,
      ),
    })
  },

  handleOcrScanTap() {
    if (
      this.data.isEdit ||
      !this.data.ocrVisible ||
      this.data.ocrDisabled ||
      this.ocrFlowActive ||
      this.data.ocrRecognizing ||
      this.data.saving ||
      this.data.scopeLocked
    ) {
      return Promise.resolve()
    }
    if (!this.checkScopeConsistency()) {
      return Promise.resolve()
    }
    const hasPrevOcrState = () =>
      Boolean(
        (Array.isArray(this.data.ocrDateChips) && this.data.ocrDateChips.length > 0) ||
          this.data.ocrCanUndo,
      )

    if (typeof wx === 'undefined' || typeof wx.chooseMedia !== 'function') {
      const message = '当前微信版本暂不支持选图识别，请手动填写'
      if (hasPrevOcrState()) {
        wx.showToast({ title: message, icon: 'none' })
      } else {
        const banner = { tone: 'warn', text: message, needsPrivacyAuth: false }
        this.setData({ ocrBanner: banner, ocrBannerDisplay: banner, ocrCanUndo: false })
      }
      return Promise.resolve()
    }

    this.ocrFlowActive = true
    const reqId = (this.ocrRequestId || 0) + 1
    this.ocrRequestId = reqId

    return ensurePrivacyAuthorized()
      .then((privacy) => {
        if (this.unloaded || reqId !== this.ocrRequestId) return null
        if (!this.checkScopeConsistency()) return null
        if (!privacy || !privacy.authorized) {
          const message =
            (privacy && privacy.message) ||
            '尚未同意隐私指引，请先同意后再拍照，或直接手动填写'
          if (hasPrevOcrState()) {
            wx.showToast({ title: message, icon: 'none' })
          } else {
            const banner = {
              tone: 'warn',
              text: message,
              needsPrivacyAuth: true,
            }
            this.setData({
              ocrRecognizing: false,
              ocrCanUndo: false,
              ocrBanner: banner,
              ocrBannerDisplay: banner,
            })
          }
          return null
        }

        return invokeWxAsync(wx.chooseMedia, {
          count: 1,
          mediaType: ['image'],
          sourceType: ['album', 'camera'],
          sizeType: ['compressed'],
        })
          .then((rawSelection) => {
            if (this.unloaded || reqId !== this.ocrRequestId) return null
            if (!this.checkScopeConsistency()) return null
            const media = normalizeSelectedMedia(rawSelection)
            if (!media) {
              const message = '未读取到有效包装照片，可重试或直接手动填写'
              if (hasPrevOcrState()) {
                wx.showToast({ title: message, icon: 'none' })
              } else {
                const banner = { tone: 'warn', text: message, needsPrivacyAuth: false }
                this.setData({ ocrBanner: banner, ocrBannerDisplay: banner, ocrCanUndo: false })
              }
              return null
            }

            const startName = this.data.form.name
            this.setData({
              ocrRecognizing: true,
            })

            return ocrService
              .recognizePackageImage(media.tempFilePath)
              .then((review) => {
                if (this.unloaded || reqId !== this.ocrRequestId) return
                if (!this.checkScopeConsistency()) return

                const prevOwned = Array.from(this.ocrOwnedFields || [])
                const snapshot = {
                  form: { ...this.data.form },
                  manualFields: { ...this.data.manualFields },
                  dateMode: this.data.dateMode,
                  expireModeDate: this.data.expireModeDate,
                  showAllCategories: this.data.showAllCategories,
                  prevOcrOwnedFields: prevOwned,
                  prevAwaitingProductionDate: Boolean(this.ocrAwaitingProductionDate),
                }

                const applied = applyOcrCandidateToForm(this.data.form, review, {
                  today: this.data.today,
                  manualFields: this.data.manualFields,
                  ocrAppliedFields: prevOwned,
                  dateMode: this.data.dateMode,
                  expireModeDate: this.data.expireModeDate,
                  hasPresetStorageLocation: this.data.hasPresetStorageLocation,
                })

                const manualNameActive =
                  (this.data.manualFields.name || this.data.form.name !== startName) &&
                  Boolean(String(this.data.form.name || '').trim()) &&
                  !prevOwned.includes('name')
                if (manualNameActive) {
                  applied.form.name = this.data.form.name
                }

                const roundAppliedFields = deriveOcrAppliedFields(snapshot, applied)
                if (manualNameActive) roundAppliedFields.delete('name')

                const hasChips = Array.isArray(applied.ocrDateChips) && applied.ocrDateChips.length > 0
                const noNewAppliedFields =
                  (!Array.isArray(applied.appliedFields) || applied.appliedFields.length === 0) &&
                  roundAppliedFields.size === 0
                if (noNewAppliedFields && !hasChips && hasPrevOcrState()) {
                  this.setData({ ocrRecognizing: false })
                  wx.showToast({ title: '本次未识别到新内容，已保留上次结果', icon: 'none' })
                  return
                }

                const canUndo = roundAppliedFields.size > 0 || hasChips
                this.beforeOcrSnapshot = canUndo ? snapshot : null
                this.ocrAppliedFields = canUndo ? roundAppliedFields : new Set()
                if (!this.ocrOwnedFields) this.ocrOwnedFields = new Set()
                roundAppliedFields.forEach((field) => this.ocrOwnedFields.add(field))

                const hasNewDateBasis =
                  (Array.isArray(applied.appliedFields) &&
                    (applied.appliedFields.includes('productionDate') ||
                      applied.appliedFields.includes('expireDate'))) ||
                  roundAppliedFields.has('productionDate') ||
                  roundAppliedFields.has('expireDate')
                const awaitingProd = Boolean(
                  applied.awaitingProductionDate ||
                    (applied.dateMode === 'production' &&
                      applied.form.shelfLifeDays &&
                      !applied.form.productionDate),
                )
                if (hasNewDateBasis || !this.ocrAwaitingProductionDate) {
                  this.ocrAwaitingProductionDate = awaitingProd
                }

                const errors = clearResolvedErrors(
                  { ...emptyErrors },
                  applied.form,
                  applied.dateMode,
                )

                hapticLight()
                this.setData({
                  ocrRecognizing: false,
                  ocrCanUndo: canUndo,
                  form: applied.form,
                  manualFields: { ...emptyManualFields, ...applied.manualFields },
                  dateMode: applied.dateMode,
                  expireModeDate: applied.expireModeDate,
                  errors,
                  lexiconSuggestions: [],
                  ocrDateChips: applied.ocrDateChips || [],
                  ocrBanner: applied.ocrBanner,
                  ocrBannerDisplay: applied.ocrBanner,
                  ...buildCategoryView(applied.form.category, this.data.showAllCategories),
                  ...buildRecommendationState(
                    applied.form,
                    this.data.smartRecommendEnabled,
                    this.data.locationOptions,
                  ),
                })
              })
              .catch((error) => {
                if (this.unloaded || reqId !== this.ocrRequestId) return
                const classified = classifyRecognitionFailure(error)
                if (classified.cancelled) {
                  this.setData({ ocrRecognizing: false })
                  return
                }
                const needsPrivacyAuth = classified.code === 'privacy_not_ready'
                const banner = {
                  tone: 'error',
                  text: classified.message,
                  ...(needsPrivacyAuth ? { needsPrivacyAuth: true } : {}),
                }
                const quotaPatch =
                  classified.code === 'quota_exhausted'
                    ? { ocrDisabled: true, ocrDisabledReason: '本月免费识别额度已用完，请直接手填' }
                    : classified.code === 'daily_limit'
                      ? { ocrDisabled: true, ocrDisabledReason: '今日识别次数已用完，明天再试或直接手填' }
                      : classified.code === 'feature_disabled'
                        ? { ocrDisabled: true, ocrDisabledReason: '包装识别暂未开启，请直接手填' }
                        : {}
                this.setData({
                  ocrRecognizing: false,
                  ocrBanner: banner,
                  ocrBannerDisplay: banner,
                  ...quotaPatch,
                })
              })
          })
          .catch((error) => {
            if (this.unloaded || reqId !== this.ocrRequestId) return
            const selErr = classifySelectionError(error)
            if (selErr.cancelled) return
            const needsPrivacyAuth = Boolean(
              selErr.needsPrivacyAuth ||
                String((error && (error.errMsg || error.message)) || '')
                  .toLowerCase()
                  .includes('privacy'),
            )
            if (hasPrevOcrState()) {
              if (this.data.ocrRecognizing) {
                this.setData({ ocrRecognizing: false })
              }
              wx.showToast({ title: selErr.message, icon: 'none' })
              return
            }
            const banner = {
              tone: 'warn',
              text: selErr.message,
              ...(needsPrivacyAuth ? { needsPrivacyAuth: true } : {}),
            }
            this.setData({
              ocrRecognizing: false,
              ocrCanUndo: false,
              ocrBanner: banner,
              ocrBannerDisplay: banner,
            })
          })
      })
      .finally(() => {
        if (reqId === this.ocrRequestId) {
          this.ocrFlowActive = false
        }
      })
  },

  handleOcrDateChipTap(event) {
    if (this.data.ocrRecognizing) return
    const chip = this.data.ocrDateChips[Number(event.currentTarget.dataset.index)]
    if (!chip) return

    this.ocrAwaitingProductionDate = false

    if (chip.action === 'pair') {
      const nextForm = {
        ...this.data.form,
        productionDate: chip.productionDate,
        expireDate: chip.expireDate,
      }
      const ocrUndoPatch = this.markFieldsManuallyEdited(['productionDate', 'expireDate', 'dateMode'])
      const banner = {
        tone: 'ok',
        text: `已采用 ${chip.productionDate} 生产、${chip.expireDate} 到期，请核对后保存`,
      }
      this.setData({
        form: nextForm,
        dateMode: 'expire',
        expireModeDate: chip.expireDate,
        ...ocrUndoPatch,
        ...this.buildConflictDiffPatch(nextForm, 'expire'),
        manualFields: {
          ...this.data.manualFields,
          productionDate: true,
          expireDate: true,
          dateMode: true,
        },
        errors: clearResolvedErrors(
          {
            ...this.data.errors,
            productionDate: '',
            shelfLifeDays: '',
            expireDate: '',
          },
          nextForm,
          'expire',
        ),
        ocrDateChips: [],
        ocrBanner: banner,
        ocrBannerDisplay: banner,
      })
      return
    }

    if (chip.action === 'expire') {
      const nextForm = { ...this.data.form, expireDate: chip.value }
      const ocrUndoPatch = this.markFieldsManuallyEdited(['expireDate', 'dateMode'])
      const banner = { tone: 'ok', text: `已将 ${chip.value} 设为过期日期，请核对后保存` }
      this.setData({
        form: nextForm,
        dateMode: 'expire',
        expireModeDate: chip.value,
        ...ocrUndoPatch,
        ...this.buildConflictDiffPatch(nextForm, 'expire'),
        manualFields: { ...this.data.manualFields, expireDate: true, dateMode: true },
        errors: clearResolvedErrors(
          {
            ...this.data.errors,
            productionDate: '',
            shelfLifeDays: '',
            expireDate: '',
          },
          nextForm,
          'expire',
        ),
        ocrBanner: banner,
        ocrBannerDisplay: banner,
      })
      return
    }

    if (chip.action === 'production') {
      const nextForm = { ...this.data.form, productionDate: chip.value }
      nextForm.expireDate = getComputedExpireDate(nextForm)
      const ocrUndoPatch = this.markFieldsManuallyEdited(['productionDate'])
      const banner = {
        tone: 'ok',
        text: nextForm.expireDate
          ? `已将 ${chip.value} 设为生产日，自动算出到期日 ${nextForm.expireDate}`
          : `已将 ${chip.value} 设为生产日，请补充保质期天数`,
      }
      this.setData({
        form: nextForm,
        dateMode: 'production',
        ...ocrUndoPatch,
        ...this.buildConflictDiffPatch(nextForm, 'production'),
        manualFields: { ...this.data.manualFields, productionDate: true },
        errors: clearResolvedErrors(
          {
            ...this.data.errors,
            productionDate: '',
            expireDate: nextForm.expireDate ? '' : this.data.errors.expireDate,
          },
          nextForm,
          'production',
        ),
        ocrBanner: banner,
        ocrBannerDisplay: banner,
      })
    }
  },

  handleRecentTap(event) {
    if (this.data.scopeLocked) return
    if (!this.checkScopeConsistency()) return
    const recentFood = this.data.recentFoods[Number(event.currentTarget.dataset.index)]

    if (!recentFood) return

    this.ocrFlowActive = false
    this.ocrRequestId = (this.ocrRequestId || 0) + 1
    this.beforeOcrSnapshot = null
    this.ocrAppliedFields = new Set()
    this.ocrOwnedFields = new Set()
    this.ocrAwaitingProductionDate = false
    this.lexiconContext = { source: 'recent' }

    const recentForm = buildFormFromRecentFood(recentFood, this.data.today)
    const form = this.data.hasPresetStorageLocation
      ? { ...recentForm, storageLocation: this.data.form.storageLocation }
      : recentForm
    const nextHint = `已按最近常加「${recentFood.name}」预填，可继续修改`
    const nextDateMode = form.shelfLifeDays ? 'production' : 'expire'

    hapticLight()
    this.setData({
      form,
      errors: { ...emptyErrors },
      lexiconHint: nextHint,
      lexiconHintDisplay: nextHint,
      lexiconSuggestions: [],
      ocrRecognizing: false,
      ocrCanUndo: false,
      ocrBanner: null,
      ocrDateChips: [],
      dateMode: nextDateMode,
      expireModeDate: form.expireDate || '',
      manualFields: {
        ...emptyManualFields,
        name: Boolean(form.name),
        category: true,
        storageLocation: true,
        quantity: form.quantityTracked === true,
        shelfLifeDays: Boolean(form.shelfLifeDays),
      },
      ...buildCategoryView(form.category, this.data.showAllCategories),
      ...buildRecommendationState(
        form,
        this.data.smartRecommendEnabled,
        this.data.locationOptions,
      ),
    })
  },

  handleNoteInput(event) {
    this.updateFormField('note', event.detail.value)
  },

  handleQuantityTrackedChange(event) {
    const quantityTracked = event.detail.value === true
    const form = {
      ...this.data.form,
      quantityTracked,
      quantity: quantityTracked ? this.data.form.quantity || 1 : 1,
    }
    const ocrUndoPatch = this.markFieldsManuallyEdited(['quantity'])

    this.setData({
      form,
      manualFields: { ...this.data.manualFields, quantity: true },
      ...ocrUndoPatch,
      ...this.buildConflictDiffPatch(form, this.data.dateMode),
      errors: clearResolvedErrors(
        { ...this.data.errors, quantity: '' },
        form,
        this.data.dateMode,
      ),
    })
  },

  handleQuantityInput(event) {
    const form = { ...this.data.form, quantity: event.detail.value }
    const ocrUndoPatch = this.markFieldsManuallyEdited(['quantity'])
    const errors = clearResolvedErrors(
      this.data.errors.quantity ? { ...this.data.errors, quantity: '' } : this.data.errors,
      form,
      this.data.dateMode,
    )
    this.setData({
      form,
      manualFields: { ...this.data.manualFields, quantity: true },
      ...ocrUndoPatch,
      ...this.buildConflictDiffPatch(form, this.data.dateMode),
      errors,
    })
  },

  handleCategoryTap(event) {
    const { category: byName, index } = event.currentTarget.dataset
    const category = byName || this.data.categoryOptions[Number(index)]
    if (!category) return
    const form = { ...this.data.form, category }
    const hintPatch = this.buildManualHintRefresh(form, ['category'])
    const ocrUndoPatch = this.markFieldsManuallyEdited(['category'])

    this.setData({
      form,
      manualFields: { ...this.data.manualFields, category: true },
      ...ocrUndoPatch,
      ...hintPatch,
      ...this.buildConflictDiffPatch(form, this.data.dateMode),
      ...buildCategoryView(category, this.data.showAllCategories),
      ...buildRecommendationState(
        form,
        this.data.smartRecommendEnabled,
        this.data.locationOptions,
      ),
    })
  },

  handleToggleCategories() {
    const nextShowAll = !this.data.showAllCategories
    this.setData(buildCategoryView(nextShowAll ? '' : this.data.form.category, nextShowAll))
  },

  handleLocationTap(event) {
    const storageLocation = this.data.locationOptions[Number(event.currentTarget.dataset.index)]
    if (!storageLocation) return
    const form = { ...this.data.form, storageLocation }
    const hintPatch = this.buildManualHintRefresh(form, ['storageLocation'])
    const ocrUndoPatch = this.markFieldsManuallyEdited(['storageLocation'])

    this.setData({
      form,
      manualFields: { ...this.data.manualFields, storageLocation: true },
      ...ocrUndoPatch,
      ...hintPatch,
      ...this.buildConflictDiffPatch(form, this.data.dateMode),
      ...buildRecommendationState(
        form,
        this.data.smartRecommendEnabled,
        this.data.locationOptions,
      ),
    })
  },

  handleApplyRecommendedLocation() {
    if (!this.data.showLocationRecommend) {
      return
    }
    const storageLocation = this.data.recommendedStorageLocation

    if (!storageLocation) {
      return
    }

    const form = { ...this.data.form, storageLocation }
    const hintPatch = this.buildManualHintRefresh(form, ['storageLocation'])
    const ocrUndoPatch = this.markFieldsManuallyEdited(['storageLocation'])

    this.setData({
      form,
      manualFields: { ...this.data.manualFields, storageLocation: true },
      showLocationRecommend: false,
      ...ocrUndoPatch,
      ...hintPatch,
      ...this.buildConflictDiffPatch(form, this.data.dateMode),
    })
  },

  handleDateModeTap(event) {
    const dateMode = event.currentTarget.dataset.mode

    if (!dateMode || dateMode === this.data.dateMode) {
      return
    }

    const form = this.data.form
    let expireModeDate = this.data.expireModeDate

    if (dateMode === 'expire' && !expireModeDate) {
      expireModeDate = getComputedExpireDate(form)
    }

    const nextForm = { ...form, expireDate: resolveExpireDate(form, dateMode, expireModeDate) }
    const hintPatch = this.buildManualHintRefresh(nextForm, ['dateMode'])
    const ocrUndoPatch = this.markFieldsManuallyEdited(['dateMode'])

    this.setData({
      dateMode,
      expireModeDate,
      form: nextForm,
      manualFields: { ...this.data.manualFields, dateMode: true },
      ...ocrUndoPatch,
      ...hintPatch,
      ...this.buildConflictDiffPatch(nextForm, dateMode),
      errors: clearResolvedErrors(
        {
          ...this.data.errors,
          productionDate: '',
          shelfLifeDays: '',
          expireDate: '',
        },
        nextForm,
        dateMode,
      ),
    })
  },

  handleShelfLifePresetTap(event) {
    const days = String(event.currentTarget.dataset.days || '').trim()
    if (!days) return
    const form = { ...this.data.form, shelfLifeDays: days }

    if (this.data.dateMode !== 'expire') {
      form.expireDate = getComputedExpireDate(form)
    }

    const hintPatch = this.buildManualHintRefresh(form, ['shelfLifeDays'])
    const ocrUndoPatch = this.markFieldsManuallyEdited(['shelfLifeDays'])
    hapticLight()
    this.setData({
      form,
      manualFields: { ...this.data.manualFields, shelfLifeDays: true },
      ...ocrUndoPatch,
      ...hintPatch,
      ...this.buildConflictDiffPatch(form, this.data.dateMode),
      errors: clearResolvedErrors(
        {
          ...this.data.errors,
          shelfLifeDays: '',
          expireDate: form.expireDate ? '' : this.data.errors.expireDate,
        },
        form,
        this.data.dateMode,
      ),
    })
  },

  handleShelfLifeInput(event) {
    const shelfLifeDays = event.detail.value
    const form = { ...this.data.form, shelfLifeDays }

    if (this.data.dateMode !== 'expire') {
      form.expireDate = getComputedExpireDate(form)
    }

    const hintPatch = this.buildManualHintRefresh(form, ['shelfLifeDays'])
    const ocrUndoPatch = this.markFieldsManuallyEdited(['shelfLifeDays'])

    this.setData({
      form,
      manualFields: { ...this.data.manualFields, shelfLifeDays: true },
      ...ocrUndoPatch,
      ...hintPatch,
      ...this.buildConflictDiffPatch(form, this.data.dateMode),
      errors: clearResolvedErrors(
        {
          ...this.data.errors,
          shelfLifeDays: '',
          expireDate: form.expireDate ? '' : this.data.errors.expireDate,
        },
        form,
        this.data.dateMode,
      ),
    })
  },

  handleDateConfirm(event) {
    const value = event.detail.value
    const target = event.currentTarget.dataset.target

    if (String(value || '').trim()) {
      this.ocrAwaitingProductionDate = false
    }

    if (target === 'production') {
      const form = { ...this.data.form, productionDate: value }

      if (this.data.dateMode !== 'expire') {
        form.expireDate = getComputedExpireDate(form)
      }

      const hintPatch = this.buildManualHintRefresh(form, ['productionDate'])
      const ocrUndoPatch = this.markFieldsManuallyEdited(['productionDate'])

      this.setData({
        form,
        manualFields: { ...this.data.manualFields, productionDate: true },
        ...ocrUndoPatch,
        ...hintPatch,
        ...this.buildConflictDiffPatch(form, this.data.dateMode),
        errors: clearResolvedErrors(
          {
            ...this.data.errors,
            productionDate: '',
            expireDate: form.expireDate ? '' : this.data.errors.expireDate,
          },
          form,
          this.data.dateMode,
        ),
      })
      return
    }

    const form = { ...this.data.form, expireDate: value }
    const hintPatch = this.buildManualHintRefresh(form, ['expireDate'])
    const ocrUndoPatch = this.markFieldsManuallyEdited(['expireDate'])

    this.setData({
      form,
      expireModeDate: value,
      manualFields: { ...this.data.manualFields, expireDate: true },
      ...ocrUndoPatch,
      ...hintPatch,
      ...this.buildConflictDiffPatch(form, this.data.dateMode),
      errors: clearResolvedErrors(
        { ...this.data.errors, expireDate: '' },
        form,
        this.data.dateMode,
      ),
    })
  },

  validateFormDetail() {
    const form = this.data.form
    const errors = { ...emptyErrors }
    const name = String(form.name || '').trim()

    if (!name) {
      errors.name = '请填写食品名称'
    } else if (name.length > 30) {
      errors.name = '食品名称不要超过30个字'
    }

    if (form.quantityTracked === true) {
      const quantity = Number(form.quantity)

      if (!Number.isFinite(quantity) || !Number.isInteger(quantity) || quantity <= 0) {
        errors.quantity = '数量需要是正整数'
      }
    }

    if (this.data.dateMode === 'expire') {
      if (!form.expireDate) {
        errors.expireDate = '请选择过期日期'
      } else if (!isValidDateString(form.expireDate)) {
        errors.expireDate = '过期日期无效，请重新选择'
      }
    } else {
      if (!form.productionDate) {
        errors.productionDate = '请选择生产日期'
      } else if (!isValidDateString(form.productionDate)) {
        errors.productionDate = '生产日期无效，请重新选择'
      }

      const shelfLifeText = String(
        form.shelfLifeDays === undefined || form.shelfLifeDays === null
          ? ''
          : form.shelfLifeDays,
      ).trim()
      const shelfLifeDays = Number(shelfLifeText)

      if (!shelfLifeText) {
        errors.shelfLifeDays = '请填写保质期天数'
      } else if (!Number.isInteger(shelfLifeDays) || shelfLifeDays <= 0) {
        errors.shelfLifeDays = '保质期天数需要是正整数'
      }

      if (!errors.productionDate && !errors.shelfLifeDays && !getComputedExpireDate(form)) {
        errors.expireDate = '请选择过期日期'
      }
    }

    const firstErrorField = FIELD_ERROR_ORDER.find((field) => Boolean(errors[field])) || ''
    const firstError = firstErrorField ? errors[firstErrorField] : ''

    this.setData({
      errors,
      ...(firstError ? { errorShake: !this.data.errorShake } : {}),
    })

    return {
      message: firstError,
      field: firstErrorField,
      selector: firstErrorField ? `#field-${firstErrorField}` : '',
    }
  },

  validateForm() {
    return this.validateFormDetail().message
  },

  handleSubmit() {
    return this.submitForm({ keepAdding: false })
  },

  handleSubmitAndContinue() {
    if (this.data.isEdit) return
    return this.submitForm({ keepAdding: true })
  },

  submitForm({ keepAdding = false } = {}) {
    if (this.data.saving || this.saved || this.data.scopeLocked) return

    // 校验打开期间库存归属是否被切换，防止把家庭草稿误写入个人库
    if (!this.checkScopeConsistency()) {
      scrollToTop()
      wx.showToast({ title: '库存归属已变化，已暂停保存', icon: 'none' })
      return
    }

    const validation = this.validateFormDetail()
    if (validation.message) {
      hapticMedium()
      if (validation.selector) {
        scrollToSelector(validation.selector)
      }
      wx.showToast({ title: validation.message, icon: 'none' })
      return
    }

    // 作废在途 OCR 识别并清理旧日期胶囊
    this.ocrFlowActive = false
    this.ocrRequestId = (this.ocrRequestId || 0) + 1
    const formToSave = buildFormToSave(this.data.form, this.data.dateMode)
    const today = this.data.today || getTodayString()

    // 同步 TAP 手势栈内独立触发一次低打扰订阅，绝不挂起保存完成与续录复位；
    // 模板预取未确认就绪前暂缓订阅，且不耗尽当日提示机会，待后续拿到生效模板后再正常询问
    const alreadyPromptedToday =
      this.subscribePromptedDate === today || readSubscribePromptedDate() === today
    const effectiveSubscribePref =
      this.subscribePref &&
      (typeof reminderService.isPreferenceForCurrentEnv !== 'function' ||
        reminderService.isPreferenceForCurrentEnv(this.subscribePref))
        ? this.subscribePref
        : null
    let templateReady = !(effectiveSubscribePref && effectiveSubscribePref.templateReady === false)
    if (reminderService && typeof reminderService.isTemplateReady === 'function') {
      try {
        templateReady = Boolean(reminderService.isTemplateReady())
      } catch (error) {
        templateReady = false
      }
    }
    const shouldPromptSubscribe =
      !this.data.isEdit &&
      Boolean(formToSave.expireDate) &&
      formToSave.expireDate >= today &&
      templateReady &&
      !(effectiveSubscribePref && effectiveSubscribePref.permanentlyRejected) &&
      !alreadyPromptedToday

    if (shouldPromptSubscribe) {
      this.subscribePromptedDate = today
      writeSubscribePromptedDate(today)
      try {
        if (reminderService && typeof reminderService.requestSubscribeNonBlocking === 'function') {
          Promise.resolve(reminderService.requestSubscribeNonBlocking()).catch(() => {})
        } else if (
          reminderService &&
          typeof reminderService.requestAndRecordSubscribeMessage === 'function'
        ) {
          Promise.resolve(reminderService.requestAndRecordSubscribeMessage()).catch(() => {})
        }
      } catch (error) {
        // 订阅触发异常绝不影响保存主流程
      }
    }

    const submitId = (this.submitRequestId || 0) + 1
    this.submitRequestId = submitId
    const submitScope = this.initialScope || getSafeInventoryScope()

    const isStaleSubmit = () =>
      Boolean(
        this.unloaded ||
          this.data.scopeLocked ||
          submitId !== this.submitRequestId ||
          getSafeInventoryScope() !== submitScope,
      )

    const abortStaleSubmit = () => {
      wx.hideLoading()
      if (this.unloaded) {
        if (submitScope && submitScope !== 'personal' && getSafeInventoryScope() !== submitScope) {
          clearRecentFoods(submitScope)
        }
        return
      }
      if (!this.data.scopeLocked && getSafeInventoryScope() !== submitScope) {
        this.setData(this.lockScopeAndPurgeRecent({ clearForm: Boolean(this.data.isEdit) }))
        return
      }
      this.setData({ saving: false })
    }

    this.setData({
      saving: true,
      ocrRecognizing: false,
      ...(this.data.ocrDateChips.length > 0 ? { ocrDateChips: [] } : {}),
    })

    wx.showLoading({ title: '保存中' })

    const savePromise = this.data.isEdit
      ? itemService.updateItem(this.data.id, formToSave)
      : itemService.createItem(formToSave)

    return savePromise
      .then(() => {
        if (isStaleSubmit()) {
          abortStaleSubmit()
          return
        }
        wx.hideLoading()

        if (!this.data.isEdit) {
          rememberRecentFood(formToSave, submitScope)
        }
        hapticMedium()

        if (keepAdding && !this.data.isEdit) {
          const nextToday = getTodayString()
          const preservedLocation = this.data.form.storageLocation
          const resetForm = {
            ...emptyForm,
            productionDate: nextToday,
            storageLocation: preservedLocation,
          }
          this.beforeOcrSnapshot = null
          this.ocrAppliedFields = new Set()
          this.ocrOwnedFields = new Set()
          this.ocrAwaitingProductionDate = false
          this.lexiconContext = null
          this.setData({
            saving: false,
            today: nextToday,
            form: resetForm,
            errors: { ...emptyErrors },
            manualFields: {
              ...emptyManualFields,
              storageLocation: this.data.hasPresetStorageLocation,
            },
            dateMode: 'production',
            expireModeDate: '',
            lexiconHint: '',
            lexiconSuggestions: [],
            ocrCanUndo: false,
            ocrBanner: null,
            ocrDateChips: [],
            recentFoods: getRecentFoodList(submitScope),
            ...buildCategoryView(resetForm.category, false),
            ...buildRecommendationState(
              resetForm,
              this.data.smartRecommendEnabled,
              this.data.locationOptions,
            ),
          })
          scrollToTop()
          wx.showToast({ title: '已保存，可继续添加', icon: 'success' })
          return
        }

        this.saved = true
        this.latestServerItem = null
        this.setData({
          saving: false,
          conflictBanner: false,
          conflictLatestSummary: '',
          conflictHasLatest: false,
          conflictDiffItems: [],
        })
        wx.showToast({ title: '已保存', icon: 'success' })
        this.navigateBackTimer = setTimeout(() => {
          this.navigateBackTimer = null
          if (
            this.unloaded ||
            this.data.scopeLocked ||
            submitId !== this.submitRequestId ||
            getSafeInventoryScope() !== submitScope
          ) {
            if (!this.unloaded && !this.data.scopeLocked && getSafeInventoryScope() !== submitScope) {
              this.setData(this.lockScopeAndPurgeRecent({ clearForm: Boolean(this.data.isEdit) }))
            }
            return
          }
          wx.navigateBack()
        }, 400)
      })
      .catch((error) => {
        if (isStaleSubmit()) {
          abortStaleSubmit()
          return
        }
        wx.hideLoading()

        if (isSafeFamilyAccessError(error)) {
          this.setData(this.lockScopeAndPurgeRecent({ clearForm: Boolean(this.data.isEdit) }))
          scrollToTop()
          wx.showToast({ title: '权限已变化，已暂停保存', icon: 'none' })
          return
        }

        if (error && error.code === 'ITEM_CHANGED') {
          this.latestServerItem = null
          this.setData({
            saving: false,
            conflictBanner: true,
            conflictRefreshing: false,
            conflictHasLatest: false,
            conflictDiffItems: [],
            conflictLatestSummary: '',
          })
          scrollToTop()
          wx.showToast({ title: '这条食材刚才被更新过，当前修改已保留', icon: 'none' })
          return
        }

        this.setData({ saving: false })
        wx.showToast({
          title: getReadableErrorMessage(error, '保存失败，请检查网络后重试'),
          icon: 'none',
        })
      })
  },
})
