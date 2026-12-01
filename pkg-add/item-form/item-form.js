const itemService = require('../../services/itemService')
const familyService = require('../../services/familyService')
const reminderService = require('../../services/reminderService')
const ocrService = require('../../services/ocrService')
const { CATEGORY_OPTIONS, normalizeStorageLocation, STORAGE_LOCATION_OPTIONS } = require('../../utils/constants')
const { calculateExpireDate, getTodayString, isValidDateString } = require('../../utils/date')
const { getFoodSuggestion, getFoodSuggestions, getRecommendedStorageLocation } = require('../../utils/foodLexicon')
const { applyOcrCandidateToForm, classifySelectionError, normalizeSelectedMedia } = require('../../utils/ocrCapture')
const { classifyRecognitionFailure } = require('../../utils/recognitionCandidate')
const { hapticLight, hapticMedium } = require('../../utils/motion')

const PRIMARY_CATEGORIES = ['蔬菜', '水果', '肉类', '蛋', '乳制品', '其他']
const SHELF_LIFE_PRESETS = [
  { label: '3天', days: '3' }, { label: '7天', days: '7' }, { label: '15天', days: '15' },
  { label: '1个月', days: '30' }, { label: '3个月', days: '90' }, { label: '6个月', days: '180' }, { label: '1年', days: '365' },
]
const emptyForm = {
  name: '', category: '其他', quantityTracked: false, quantity: 1,
  productionDate: '', shelfLifeDays: '', expireDate: '', storageLocation: '冷藏', note: '', source: 'manual',
}
const emptyErrors = { name: '', quantity: '', productionDate: '', shelfLifeDays: '', expireDate: '' }
const MANUAL_FIELD_KEYS = ['name', 'category', 'storageLocation', 'quantity', 'productionDate', 'shelfLifeDays', 'expireDate', 'dateMode']
const buildFlagMap = (keys, value) => {
  const map = {}
  keys.forEach((k) => { map[k] = value })
  return map
}
const emptyManualFields = buildFlagMap(MANUAL_FIELD_KEYS, false)
const allManualFields = buildFlagMap(MANUAL_FIELD_KEYS, true)
const EMPTY_CONFLICT_PATCH = {
  conflictBanner: false, conflictRefreshing: false, conflictLatestSummary: '', conflictHasLatest: false, conflictDiffItems: [],
}
const OCR_UNAVAILABLE_PATCH = { ocrVisible: false, ocrCapabilityReady: true, ocrDisabled: true, ocrDisabledReason: '' }
const OCR_QUOTA_DISABLE_REASONS = {
  quota_exhausted: '本月免费识别额度已用完，请直接手填',
  daily_limit: '今日识别次数已用完，明天再试或直接手填',
  feature_disabled: '包装识别暂未开启，请直接手填',
}

const SHARE_INFO = { title: '冰箱小雷达：记录食材，到期不忘', path: '/pages/index/index', imageUrl: '/images/mascot/fridge-happy.png' }
const RECENT_FOODS_STORAGE_PREFIX = 'fridge_recent_foods_v2'
const RECENT_FOOD_LIMIT = 8
const SUBSCRIBE_PROMPTED_DATE_KEY = 'fridge_subscribe_prompted_date_v1'
const LEXICON_SUGGESTION_LIMIT = 4
const FIELD_ERROR_ORDER = ['name', 'quantity', 'productionDate', 'shelfLifeDays', 'expireDate']
const PRESERVED_COMPAT_FIELDS = ['barcode', 'parseConfidence', 'parseStatus', 'source']

const decodeOptionValue = (v) => { try { return decodeURIComponent(v || '') } catch (_) { return '' } }
const readCachedFamily = () => {
  try { return typeof familyService?.readCachedFamilyState === 'function' ? familyService.readCachedFamilyState() : null }
  catch (_) { return null }
}
function getSafeInventoryScope() {
  try {
    if (typeof itemService?.getInventoryScope === 'function') return itemService.getInventoryScope() || 'personal'
    const state = readCachedFamily()
    return state?.family?.id ? `family:${state.family.id}` : 'personal'
  } catch (_) { return 'personal' }
}

function buildScopeBannerInfo(isEdit) {
  const state = readCachedFamily()
  const prefix = isEdit ? '正在编辑：' : '存入：'
  if (state?.family) {
    const familyName = String(state.family.name || '家庭冰箱').trim() || '家庭冰箱'
    const rawCount = Number(state.family.memberCount !== undefined ? state.family.memberCount : (Array.isArray(state.members) ? state.members.length : 0))
    const suffix = Number.isFinite(rawCount) && rawCount > 0 ? ` · ${rawCount} 人共享` : ' · 共享'
    return { scopeIsFamily: true, scopeBannerText: `${prefix}${familyName}${suffix}` }
  }
  return { scopeIsFamily: false, scopeBannerText: `${prefix}个人冰箱` }
}

const isSafeFamilyAccessError = (error) => Boolean(
  error && (
    (typeof itemService?.isFamilyAccessError === 'function' && itemService.isFamilyAccessError(error)) ||
    ['NOT_IN_FAMILY', 'FAMILY_UNAVAILABLE', 'INVENTORY_SCOPE_CHANGED'].includes(String(error.code || '').toUpperCase()) ||
    error.inventoryAccessUnverified
  ),
)
const isItemNotFoundError = (e) => ['ITEM_NOT_FOUND', 'NOT_FOUND'].includes(String(e?.code || '').toUpperCase())
const getReadableErrorMessage = (e, fallback = '保存失败，请检查网络后重试') => String(e?.message || '').trim() || fallback
const isValidOcrCapability = (cap) => Boolean(
  cap && typeof cap === 'object' && cap.unavailable !== true &&
  typeof cap.enabled === 'boolean' && typeof cap.configured === 'boolean' &&
  typeof cap.monthlyExhausted === 'boolean' && typeof cap.dailyExhausted === 'boolean',
)
const readAccessEpoch = () =>
  typeof itemService?.getInventoryAccessEpoch === 'function' ? itemService.getInventoryAccessEpoch() : null

function invokeWxAsync(fn, options = {}) {
  return new Promise((resolve, reject) => {
    let settled = false
    const done = (handler, value) => { if (!settled) { settled = true; handler(value) } }
    try {
      const ret = fn({ ...options, success: (res) => done(resolve, res), fail: (err) => done(reject, err) })
      if (typeof ret?.then === 'function') ret.then((r) => done(resolve, r), (e) => done(reject, e))
    } catch (error) { done(reject, error) }
  })
}

// 严格 fail-closed：仅在明确 needAuthorization === false 或 requirePrivacyAuthorize 成功时放行选图
function ensurePrivacyAuthorized() {
  const deny = (message) => ({ authorized: false, needsPrivacyAuth: true, message })
  if (typeof wx === 'undefined' || typeof wx.getPrivacySetting !== 'function') {
    return Promise.resolve(deny('当前环境无法确认隐私授权状态，请查看隐私指引或直接手动填写'))
  }
  return invokeWxAsync(wx.getPrivacySetting)
    .then((setting) => {
      if (!setting || typeof setting !== 'object' || typeof setting.needAuthorization !== 'boolean') {
        return deny('未能确认隐私授权状态，请查看隐私指引或直接手动填写')
      }
      if (setting.needAuthorization === false) return { authorized: true, needsPrivacyAuth: false }
      if (typeof wx.requirePrivacyAuthorize !== 'function') {
        return deny('尚未同意隐私指引，请先查看隐私指引或直接手动填写')
      }
      return invokeWxAsync(wx.requirePrivacyAuthorize)
        .then(() => ({ authorized: true, needsPrivacyAuth: false }))
        .catch(() => deny('尚未同意隐私指引，请先同意后再拍照，或直接手动填写'))
    })
    .catch(() => deny('暂时无法确认隐私授权状态，可查看隐私指引或直接手动填写'))
}

function buildCategoryView(category, showAll, { forceCollapsed = false } = {}) {
  const isSecondary = Boolean(category) && !PRIMARY_CATEGORIES.includes(category)
  if (forceCollapsed && !showAll) {
    return { showAllCategories: false, visibleCategories: isSecondary ? [...PRIMARY_CATEGORIES, category] : PRIMARY_CATEGORIES }
  }
  const expanded = Boolean(showAll) || isSecondary
  return { showAllCategories: expanded, visibleCategories: expanded ? CATEGORY_OPTIONS : PRIMARY_CATEGORIES }
}

const getDefaultStorageLocation = (opts) => {
  const v = decodeOptionValue(opts.storageLocation || opts.location)
  return v ? normalizeStorageLocation(v) : ''
}
const getDefaultCategory = (opts) => {
  const c = decodeOptionValue(opts.category)
  return CATEGORY_OPTIONS.includes(c) ? c : ''
}
const getSupportedStorageLocation = (loc, options) => {
  const norm = normalizeStorageLocation(loc)
  return options.includes(norm) ? norm : options[0] || '冷藏'
}

function buildRecommendationState(form, smartRecommendEnabled, locationOptions) {
  if (!smartRecommendEnabled || (!String(form.name || '').trim() && form.category === '其他')) {
    return { recommendedStorageLocation: '', showLocationRecommend: false }
  }
  const recommendedStorageLocation = getSupportedStorageLocation(getRecommendedStorageLocation(form), locationOptions)
  return {
    recommendedStorageLocation,
    ...(recommendedStorageLocation ? { lastRecommendedLocation: recommendedStorageLocation } : {}),
    showLocationRecommend: Boolean(recommendedStorageLocation) && recommendedStorageLocation !== form.storageLocation,
  }
}

const getComputedExpireDate = (form) => calculateExpireDate(form.productionDate, form.shelfLifeDays)
const resolveExpireDate = (form, dateMode, expireModeDate) => (dateMode === 'expire' ? expireModeDate || '' : getComputedExpireDate(form))
const getInitialDateMode = (form) => {
  const computed = getComputedExpireDate(form)
  return computed && computed === form.expireDate ? 'production' : 'expire'
}
const joinHintParts = (parts) => (parts.length <= 1 ? parts.join('') : `${parts.slice(0, -1).join('、')}和${parts[parts.length - 1]}`)

function clearResolvedErrors(currentErrors, form, dateMode) {
  const next = { ...currentErrors }
  let changed = false
  const clearIf = (k, cond) => { if (next[k] && cond) { next[k] = ''; changed = true } }
  const name = String(form.name || '').trim()
  clearIf('name', name && name.length <= 30)
  const qty = Number(form.quantity)
  clearIf('quantity', form.quantityTracked !== true || (Number.isInteger(qty) && qty > 0))
  if (dateMode === 'expire') {
    clearIf('productionDate', true)
    clearIf('shelfLifeDays', true)
    clearIf('expireDate', form.expireDate && isValidDateString(form.expireDate))
  } else {
    clearIf('productionDate', form.productionDate && isValidDateString(form.productionDate))
    const shelfText = String(form.shelfLifeDays ?? '').trim()
    const shelfNum = Number(shelfText)
    clearIf('shelfLifeDays', shelfText && Number.isInteger(shelfNum) && shelfNum > 0)
    clearIf('expireDate', Boolean(getComputedExpireDate(form)))
  }
  return changed ? next : currentErrors
}

function buildLexiconSuggestionChips(inputName) {
  const keyword = String(inputName || '').trim()
  if (!keyword || !/^[a-z0-9]+$/i.test(keyword) || keyword.length < 2) return []
  return getFoodSuggestions(keyword, LEXICON_SUGGESTION_LIMIT).map((entry) => ({
    key: entry.name, name: entry.name, category: entry.category,
    shelfLifeDays: entry.shelfLifeDays, storageLocation: entry.storageLocation,
    label: `${entry.name} · ${entry.category} · ${entry.shelfLifeDays}天`,
  }))
}

function formatLexiconHintText(suggestion, appliedFields, suggested) {
  const applied = [
    appliedFields.category && '品类',
    appliedFields.productionDate && '今天为生产日',
    appliedFields.shelfLifeDays && `${suggestion.shelfLifeDays}天保质期`,
    appliedFields.storageLocation && suggestion.storageLocation,
  ].filter(Boolean)
  let hint = applied.length ? `已按「${suggestion.name}」预填${joinHintParts(applied)}` : ''
  if (suggested.length) hint += `${hint ? '；' : `「${suggestion.name}」`}建议${suggested.join('、')}`
  return hint
}

function applyLexiconSuggestionToForm(form, suggestion, options = {}) {
  const dateMode = options.dateMode || 'production'
  if (!suggestion) return { form, lexiconHint: '', matched: false, dateMode, appliedFields: {}, suggestedFields: {}, suggestion: null }
  const manual = options.manualFields || emptyManualFields
  const suggestedDays = String(suggestion.shelfLifeDays)
  const keepDateFields = dateMode === 'expire' && (manual.expireDate || manual.dateMode)
  const nextForm = { ...form, ...(options.useSuggestionName ? { name: suggestion.name } : {}) }
  const appliedFields = { category: false, productionDate: false, shelfLifeDays: false, storageLocation: false }
  const suggestedFields = { category: false, shelfLifeDays: false, storageLocation: false }
  const suggested = []
  let nextDateMode = dateMode

  if (!manual.category) { nextForm.category = suggestion.category; appliedFields.category = true }
  else if (form.category !== suggestion.category) { suggested.push(`品类「${suggestion.category}」`); suggestedFields.category = true }

  if (keepDateFields) {
    if (String(form.shelfLifeDays) !== suggestedDays) { suggested.push(`${suggestedDays}天保质期`); suggestedFields.shelfLifeDays = true }
  } else {
    if (!nextForm.productionDate && !manual.productionDate && options.preserveEmptyProductionDate !== true) {
      nextForm.productionDate = options.today || getTodayString()
      appliedFields.productionDate = true
    }
    if (!manual.shelfLifeDays) { nextForm.shelfLifeDays = suggestedDays; appliedFields.shelfLifeDays = true }
    else if (String(form.shelfLifeDays) !== suggestedDays) { suggested.push(`${suggestedDays}天保质期`); suggestedFields.shelfLifeDays = true }
    nextDateMode = 'production'
  }

  if (!manual.storageLocation) { nextForm.storageLocation = suggestion.storageLocation; appliedFields.storageLocation = true }
  else if (
    form.storageLocation !== suggestion.storageLocation &&
    !buildRecommendationState(nextForm, options.smartRecommendEnabled, options.locationOptions || STORAGE_LOCATION_OPTIONS).showLocationRecommend
  ) {
    suggested.push(`放${suggestion.storageLocation}`)
    suggestedFields.storageLocation = true
  }

  nextForm.expireDate = resolveExpireDate(nextForm, nextDateMode, options.expireModeDate)
  return { form: nextForm, lexiconHint: formatLexiconHintText(suggestion, appliedFields, suggested), matched: true, dateMode: nextDateMode, appliedFields, suggestedFields, suggestion }
}

function buildLexiconState(form, options = {}) {
  const inputName = String(form.name || '').trim()
  const dateMode = options.dateMode || 'production'
  const empty = (lexiconSuggestions = []) => ({ form, lexiconHint: '', lexiconSuggestions, matched: false, dateMode, appliedFields: {}, suggestedFields: {}, suggestion: null })
  if (!inputName) return empty()
  if (/^[a-z0-9]+$/i.test(inputName)) return empty(buildLexiconSuggestionChips(inputName))
  const suggestion = getFoodSuggestion(inputName)
  return suggestion ? { ...applyLexiconSuggestionToForm(form, suggestion, options), lexiconSuggestions: [] } : empty()
}

const getRecentFoodsStorageKey = (scope) => `${RECENT_FOODS_STORAGE_PREFIX}:${String(scope || 'personal').trim() || 'personal'}`
const readRecentFoods = (scope) => {
  try { const v = wx.getStorageSync(getRecentFoodsStorageKey(scope)); return Array.isArray(v) ? v : [] } catch (_) { return [] }
}
const writeRecentFoods = (foods, scope) => { try { wx.setStorageSync(getRecentFoodsStorageKey(scope), foods) } catch (_) {} }
function clearRecentFoods(scope) {
  const key = getRecentFoodsStorageKey(scope)
  try {
    if (typeof wx?.removeStorageSync === 'function') wx.removeStorageSync(key)
    else if (typeof wx?.setStorageSync === 'function') wx.setStorageSync(key, [])
  } catch (_) {}
}
const getRecentFoodKey = (f) => `${String(f.name || '').trim()}|${f.category || ''}|${normalizeStorageLocation(f.storageLocation)}`
const getRecentFoodList = (scope) => readRecentFoods(scope)
  .filter((f) => String(f?.name || '').trim())
  .slice(0, RECENT_FOOD_LIMIT)
  .map((f, i) => ({
    ...f,
    key: `${getRecentFoodKey(f)}-${i}`,
    meta: `${f.category || '其他'} · ${normalizeStorageLocation(f.storageLocation)} · ${f.shelfLifeDays ? `${f.shelfLifeDays}天` : '手动到期日'}`,
  }))

function rememberRecentFood(form, scope) {
  const name = String(form.name || '').trim()
  if (!name) return
  const days = Number(form.shelfLifeDays)
  const item = {
    name, category: form.category || '其他', quantityTracked: form.quantityTracked === true,
    quantity: form.quantityTracked === true ? Number(form.quantity) || 1 : 1,
    shelfLifeDays: Number.isInteger(days) && days > 0 ? days : '',
    storageLocation: normalizeStorageLocation(form.storageLocation), source: 'manual', updatedAt: Date.now(),
  }
  const key = getRecentFoodKey(item)
  writeRecentFoods([item].concat(readRecentFoods(scope).filter((f) => getRecentFoodKey(f) !== key)).slice(0, RECENT_FOOD_LIMIT), scope)
}

function buildFormFromRecentFood(food, today) {
  const productionDate = today || getTodayString()
  const shelfLifeDays = food.shelfLifeDays ? String(food.shelfLifeDays) : ''
  return {
    ...emptyForm, name: food.name || '', category: food.category || '其他',
    quantityTracked: food.quantityTracked === true, quantity: food.quantity || 1,
    productionDate, shelfLifeDays, expireDate: shelfLifeDays ? calculateExpireDate(productionDate, shelfLifeDays) : '',
    storageLocation: normalizeStorageLocation(food.storageLocation), note: '', source: 'manual',
  }
}

function buildFormToSave(form, dateMode) {
  if (dateMode !== 'expire') return { ...form, expireDate: getComputedExpireDate(form) }
  return getComputedExpireDate(form) === form.expireDate ? { ...form } : { ...form, shelfLifeDays: '' }
}

const readSubscribePromptedDate = () => { try { const v = wx.getStorageSync(SUBSCRIBE_PROMPTED_DATE_KEY); return typeof v === 'string' ? v : '' } catch (_) { return '' } }
const writeSubscribePromptedDate = (d) => { try { wx.setStorageSync(SUBSCRIBE_PROMPTED_DATE_KEY, d) } catch (_) {} }

function deriveOcrAppliedFields(snapshot, applied) {
  const fields = new Set(Array.isArray(applied?.appliedFields) ? applied.appliedFields : [])
  const prev = snapshot?.form || {}
  const next = applied?.form || {}
  for (const k of ['name', 'category', 'storageLocation', 'productionDate', 'expireDate']) {
    if (prev[k] !== next[k]) fields.add(k)
  }
  if (prev.quantityTracked !== next.quantityTracked || prev.quantity !== next.quantity) fields.add('quantity')
  if (String(prev.shelfLifeDays || '') !== String(next.shelfLifeDays || '')) fields.add('shelfLifeDays')
  if (snapshot && snapshot.dateMode !== applied.dateMode) fields.add('dateMode')
  return fields
}

const formatQuantityForDiff = (item) => (item?.quantityTracked === true ? `记录 ×${Number(item.quantity) || 1}` : '不记录数量')
function formatDateSettingsForDiff(item) {
  const parts = []
  const prod = String(item?.productionDate || '').trim()
  const shelf = String(item?.shelfLifeDays ?? '').trim()
  if (prod) parts.push(`生产 ${prod}`)
  if (shelf) parts.push(`保质 ${shelf}天`)
  parts.push(`到期 ${String(item?.expireDate || '').trim() || '未填'}`)
  return parts.join(' / ')
}

function buildConflictDiffItems(latest, draft, dateMode) {
  const eff = buildFormToSave(draft || {}, dateMode)
  return [
    ['name', '食品名称', String(latest?.name || '').trim() || '未填', String(eff.name || '').trim() || '未填'],
    ['category', '品类', latest?.category || '其他', eff.category || '其他'],
    ['storageLocation', '存放分区', normalizeStorageLocation(latest?.storageLocation), normalizeStorageLocation(eff.storageLocation)],
    ['quantity', '数量', formatQuantityForDiff(latest), formatQuantityForDiff(eff)],
    ['dateSettings', '日期设置', formatDateSettingsForDiff(latest), formatDateSettingsForDiff(eff)],
    ['note', '备注', String(latest?.note || '').trim() || '无', String(eff.note || '').trim() || '无'],
  ].filter(([, , s, d]) => s !== d).map(([key, label, serverValue, draftValue]) => ({ key, label, serverValue, draftValue }))
}

const scrollPage = (opts) => {
  if (typeof wx?.pageScrollTo !== 'function') return
  try { wx.pageScrollTo({ duration: 180, ...opts }) } catch (_) {}
}

Page({
  data: {
    id: '', isEdit: false, loadState: 'ready', loadErrorMessage: '',
    scopeBannerText: '存入：个人冰箱', scopeIsFamily: false, scopeLocked: false,
    ...EMPTY_CONFLICT_PATCH, saving: false, errorShake: false,
    form: { ...emptyForm }, errors: { ...emptyErrors },
    categoryOptions: CATEGORY_OPTIONS, visibleCategories: PRIMARY_CATEGORIES, showAllCategories: false,
    locationOptions: STORAGE_LOCATION_OPTIONS, shelfLifePresets: SHELF_LIFE_PRESETS,
    smartRecommendEnabled: false, hasPresetStorageLocation: false,
    recommendedStorageLocation: '', lastRecommendedLocation: '', showLocationRecommend: false,
    lexiconHint: '', lexiconHintDisplay: '', lexiconSuggestions: [],
    ocrVisible: false, ocrCapabilityReady: false, ocrDisabled: false, ocrDisabledReason: '',
    ocrRecognizing: false, ocrCanUndo: false, ocrBanner: null,
    ocrBannerDisplay: { tone: 'ok', text: '', needsPrivacyAuth: false }, ocrDateChips: [],
    recentFoods: [], dateMode: 'production', expireModeDate: '',
    manualFields: { ...emptyManualFields }, today: getTodayString(),
  },

  resetOcrTracking(bumpRequestId = false) {
    this.beforeOcrSnapshot = null
    this.ocrAppliedFields = new Set()
    this.ocrOwnedFields = new Set()
    this.ocrAwaitingProductionDate = false
    this.ocrFlowActive = false
    if (bumpRequestId) this.ocrRequestId = (this.ocrRequestId || 0) + 1
  },

  onUnload() {
    this.unloaded = true
    this.ocrFlowActive = false
    this.ocrRequestId = (this.ocrRequestId || 0) + 1
    this.loadRequestId = (this.loadRequestId || 0) + 1
    this.submitRequestId = (this.submitRequestId || 0) + 1
    if (this.navigateBackTimer) { clearTimeout(this.navigateBackTimer); this.navigateBackTimer = null }
  },

  onShow() {
    if (!this.initialScope || !this.checkScopeConsistency()) return
    if (!this.data.isEdit) this.prefetchSubscribePref()
  },

  onLoad(options = {}) {
    const today = getTodayString()
    this.initialScope = getSafeInventoryScope()
    this.resetOcrTracking(false)
    this.latestServerItem = null
    this.submitRequestId = (this.submitRequestId || 0) + 1
    const scopeInfo = buildScopeBannerInfo(Boolean(options.id))

    if (options.id) {
      this.setData({
        id: options.id, isEdit: true, today, loadState: 'loading', loadErrorMessage: '', scopeLocked: false,
        ...EMPTY_CONFLICT_PATCH, smartRecommendEnabled: false, ocrVisible: false, ocrCapabilityReady: true, ...scopeInfo,
      })
      wx.setNavigationBarTitle({ title: '编辑食品' })
      this.loadItem(options.id)
      return
    }

    const storageLocation = getDefaultStorageLocation(options)
    const name = decodeOptionValue(options.name)
    const category = getDefaultCategory(options)
    let form = {
      ...emptyForm, productionDate: today,
      ...(storageLocation ? { storageLocation } : {}), ...(name ? { name } : {}), ...(category ? { category } : {}),
    }
    const smartRecommendEnabled = options.smartRecommend === '1'
    const manualFields = { ...emptyManualFields, name: Boolean(String(name || '').trim()), storageLocation: Boolean(storageLocation), category: Boolean(category) }
    const lexiconState = buildLexiconState(form, {
      today, manualFields, dateMode: this.data.dateMode, expireModeDate: this.data.expireModeDate,
      smartRecommendEnabled, locationOptions: this.data.locationOptions, preserveEmptyProductionDate: false,
    })
    form = lexiconState.form
    this.lexiconContext = lexiconState.matched
      ? { source: 'lexicon', suggestion: lexiconState.suggestion, appliedFields: { ...lexiconState.appliedFields }, suggestedFields: { ...lexiconState.suggestedFields } }
      : null

    this.setData({
      today, loadState: 'ready', loadErrorMessage: '', scopeLocked: false, ...EMPTY_CONFLICT_PATCH,
      ocrVisible: false, ocrCapabilityReady: false, ocrDisabled: false, ocrDisabledReason: '',
      ocrCanUndo: false, ocrBanner: null, ocrDateChips: [], ...scopeInfo, form,
      errors: { ...emptyErrors }, manualFields, dateMode: lexiconState.dateMode,
      smartRecommendEnabled, hasPresetStorageLocation: Boolean(storageLocation),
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
    if (typeof ocrService?.getOcrCapability !== 'function') { this.setData(OCR_UNAVAILABLE_PATCH); return Promise.resolve() }
    const startBaseUrl = typeof ocrService.getCurrentBaseUrl === 'function' ? ocrService.getCurrentBaseUrl() : ''
    let task
    try { task = ocrService.getOcrCapability() } catch (_) { this.setData(OCR_UNAVAILABLE_PATCH); return Promise.resolve() }
    return Promise.resolve(task)
      .then((cap) => {
        if (this.unloaded || !this.checkScopeConsistency()) return
        const envChanged = Boolean(
          (typeof ocrService.isCapabilityForCurrentEnv === 'function' && !ocrService.isCapabilityForCurrentEnv(cap)) ||
          (startBaseUrl && typeof ocrService.getCurrentBaseUrl === 'function' && ocrService.getCurrentBaseUrl() !== startBaseUrl),
        )
        if (envChanged || !isValidOcrCapability(cap) || !cap.enabled || !cap.configured) { this.setData(OCR_UNAVAILABLE_PATCH); return }
        if (cap.monthlyExhausted) { this.setData({ ocrVisible: true, ocrCapabilityReady: true, ocrDisabled: true, ocrDisabledReason: OCR_QUOTA_DISABLE_REASONS.quota_exhausted }); return }
        if (cap.dailyExhausted) { this.setData({ ocrVisible: true, ocrCapabilityReady: true, ocrDisabled: true, ocrDisabledReason: OCR_QUOTA_DISABLE_REASONS.daily_limit }); return }
        this.setData({ ocrVisible: true, ocrCapabilityReady: true, ocrDisabled: false, ocrDisabledReason: '' })
      })
      .catch(() => { if (!this.unloaded) this.setData(OCR_UNAVAILABLE_PATCH) })
  },

  prefetchSubscribePref() {
    if (this.data.isEdit || typeof reminderService?.prefetchSubscribePreference !== 'function') return Promise.resolve()
    const reqId = (this.subscribePrefRequestId || 0) + 1
    this.subscribePrefRequestId = reqId
    const startBaseUrl = typeof reminderService.getCurrentBaseUrl === 'function' ? reminderService.getCurrentBaseUrl() : ''
    let task
    try { task = reminderService.prefetchSubscribePreference() } catch (_) { return Promise.resolve() }
    return Promise.resolve(task)
      .then((pref) => {
        if (this.unloaded || reqId !== this.subscribePrefRequestId) return
        const envChanged = Boolean(
          (pref && typeof reminderService.isPreferenceForCurrentEnv === 'function' && !reminderService.isPreferenceForCurrentEnv(pref)) ||
          (startBaseUrl && typeof reminderService.getCurrentBaseUrl === 'function' && reminderService.getCurrentBaseUrl() !== startBaseUrl),
        )
        this.subscribePref = envChanged ? null : (pref || null)
      })
      .catch(() => {})
  },

  onShareAppMessage() { return { ...SHARE_INFO } },

  markFieldsManuallyEdited(fields = [], nextDateChips = this.data.ocrDateChips) {
    if (!this.ocrAppliedFields) this.ocrAppliedFields = new Set()
    if (!this.ocrOwnedFields) this.ocrOwnedFields = new Set()
    fields.forEach((f) => { this.ocrAppliedFields.delete(f); this.ocrOwnedFields.delete(f) })
    const chipsLen = Array.isArray(nextDateChips) ? nextDateChips.length : 0
    return this.data.ocrCanUndo && this.ocrAppliedFields.size === 0 && chipsLen === 0 ? { ocrCanUndo: false } : {}
  },

  buildConflictDiffPatch(form = this.data.form, dateMode = this.data.dateMode) {
    if (!this.latestServerItem || !this.data.conflictBanner) return {}
    const diffItems = buildConflictDiffItems(this.latestServerItem, form, dateMode)
    return {
      conflictDiffItems: diffItems,
      conflictLatestSummary: diffItems.length > 0
        ? `以下 ${diffItems.length} 项与云端最新不一致，请确认处理方式：`
        : '当前草稿已与云端最新一致，可选择采用云端最新或保留并覆盖。',
    }
  },

  lockScopeAndPurgeRecent({ clearForm = false } = {}) {
    const staleScope = this.initialScope || getSafeInventoryScope()
    if (staleScope && staleScope !== 'personal') clearRecentFoods(staleScope)
    this.resetOcrTracking(true)
    this.loadRequestId = (this.loadRequestId || 0) + 1
    this.submitRequestId = (this.submitRequestId || 0) + 1
    if (this.navigateBackTimer) { clearTimeout(this.navigateBackTimer); this.navigateBackTimer = null }
    this.latestServerItem = null
    return {
      saving: false, scopeLocked: true, ...EMPTY_CONFLICT_PATCH,
      ocrRecognizing: false, ocrCanUndo: false, ocrDateChips: [], recentFoods: [],
      ...(clearForm ? {
        form: { ...emptyForm }, errors: { ...emptyErrors }, expireModeDate: '',
        loadState: 'error', loadErrorMessage: '库存归属或家庭权限已变化，请返回刷新后重试',
      } : {}),
    }
  },

  checkScopeConsistency({ clearEditForm = true } = {}) {
    if (this.data.scopeLocked) return false
    if (this.initialScope && getSafeInventoryScope() !== this.initialScope) {
      this.setData(this.lockScopeAndPurgeRecent({ clearForm: clearEditForm && Boolean(this.data.isEdit) }))
      return false
    }
    return true
  },

  buildManualHintRefresh(form, touchedFields = []) {
    if (!this.data.lexiconHint || this.data.isEdit) return {}
    const ctx = this.lexiconContext
    if (!ctx) return { lexiconHint: '' }
    if (ctx.source === 'recent' || !ctx.suggestion) { this.lexiconContext = null; return { lexiconHint: '' } }

    const s = ctx.suggestion
    const nextApplied = { ...ctx.appliedFields }
    const nextSuggested = { ...ctx.suggestedFields }
    touchedFields.forEach((field) => {
      if (field === 'category') { nextApplied.category = false; if (form.category === s.category) nextSuggested.category = false }
      if (field === 'storageLocation') { nextApplied.storageLocation = false; if (form.storageLocation === s.storageLocation) nextSuggested.storageLocation = false }
      if (field === 'shelfLifeDays') { nextApplied.shelfLifeDays = false; if (String(form.shelfLifeDays) === String(s.shelfLifeDays)) nextSuggested.shelfLifeDays = false }
      if (field === 'productionDate') nextApplied.productionDate = false
      if (field === 'expireDate' || field === 'dateMode') { nextApplied.productionDate = false; nextApplied.shelfLifeDays = false }
    })
    if (form.category !== s.category) nextApplied.category = false
    if (form.storageLocation !== s.storageLocation) nextApplied.storageLocation = false
    if (String(form.shelfLifeDays) !== String(s.shelfLifeDays)) nextApplied.shelfLifeDays = false

    const suggested = []
    if (nextSuggested.category && form.category !== s.category) suggested.push(`品类「${s.category}」`)
    if (nextSuggested.shelfLifeDays && String(form.shelfLifeDays) !== String(s.shelfLifeDays)) suggested.push(`${s.shelfLifeDays}天保质期`)
    const rec = buildRecommendationState(form, this.data.smartRecommendEnabled, this.data.locationOptions)
    if (nextSuggested.storageLocation && form.storageLocation !== s.storageLocation && !rec.showLocationRecommend) suggested.push(`放${s.storageLocation}`)

    const nextHint = formatLexiconHintText(s, nextApplied, suggested)
    this.lexiconContext = nextHint ? { source: 'lexicon', suggestion: s, appliedFields: nextApplied, suggestedFields: nextSuggested } : null
    return { lexiconHint: nextHint, ...(nextHint ? { lexiconHintDisplay: nextHint } : {}) }
  },

  applyRecommendation(form = this.data.form) {
    const nextForm = { ...form, storageLocation: getSupportedStorageLocation(form.storageLocation, STORAGE_LOCATION_OPTIONS) }
    this.setData({ form: nextForm, ...buildRecommendationState(nextForm, this.data.smartRecommendEnabled, STORAGE_LOCATION_OPTIONS) })
  },

  loadItem(id) {
    if (!this.checkScopeConsistency()) return Promise.resolve()
    const reqId = (this.loadRequestId || 0) + 1
    this.loadRequestId = reqId
    const loadAccessEpoch = readAccessEpoch()
    this.setData({ loadState: 'loading', loadErrorMessage: '' })
    wx.showLoading({ title: '读取中' })

    return itemService.getItemById(id)
      .then((item) => {
        if (this.unloaded || reqId !== this.loadRequestId) return
        wx.hideLoading()
        if (!this.checkScopeConsistency()) return
        if (loadAccessEpoch !== null && readAccessEpoch() !== loadAccessEpoch) {
          this.setData(this.lockScopeAndPurgeRecent({ clearForm: true }))
          return
        }
        if (!item || typeof item !== 'object' || (!item._id && !item.name)) {
          this.setData({ loadState: 'missing', loadErrorMessage: '该食材已被用完或删除' })
          return
        }
        const form = { ...emptyForm, ...item, storageLocation: normalizeStorageLocation(item.storageLocation), shelfLifeDays: item.shelfLifeDays || '' }
        this.latestServerItem = null
        this.setData({
          loadState: 'ready', loadErrorMessage: '', scopeLocked: false, ...EMPTY_CONFLICT_PATCH,
          form, errors: { ...emptyErrors }, dateMode: getInitialDateMode(form),
          expireModeDate: form.expireDate || '', manualFields: { ...allManualFields },
          ...buildCategoryView(form.category, this.data.showAllCategories),
        })
        this.applyRecommendation(form)
      })
      .catch((error) => {
        if (this.unloaded || reqId !== this.loadRequestId) return
        wx.hideLoading()
        if (!this.checkScopeConsistency()) return
        if (loadAccessEpoch !== null && readAccessEpoch() !== loadAccessEpoch) {
          this.setData(this.lockScopeAndPurgeRecent({ clearForm: true }))
          return
        }
        if (isItemNotFoundError(error)) { this.setData({ loadState: 'missing', loadErrorMessage: '该食材已被用完或删除' }); return }
        if (isSafeFamilyAccessError(error)) { this.setData(this.lockScopeAndPurgeRecent({ clearForm: true })); return }
        this.setData({ loadState: 'error', loadErrorMessage: getReadableErrorMessage(error, '读取失败，请检查网络后重试') })
        wx.showToast({ title: '读取失败', icon: 'none' })
      })
  },

  handleRetryLoad() { if (this.data.id && !this.data.scopeLocked && this.checkScopeConsistency()) this.loadItem(this.data.id) },
  handleNavigateBack() { wx.navigateBack() },
  handleScopeReturn() { wx.navigateBack() },

  handleRefreshConflictItem() {
    if (!this.data.id || this.data.conflictRefreshing || this.data.scopeLocked || !this.checkScopeConsistency()) return
    const loadAccessEpoch = readAccessEpoch()
    this.setData({ conflictRefreshing: true })
    wx.showLoading({ title: '刷新中' })

    const resetMissing = () => {
      this.latestServerItem = null
      this.setData({ ...EMPTY_CONFLICT_PATCH, loadState: 'missing', loadErrorMessage: '该食材已被用完或删除' })
    }
    const checkEpochStale = () => {
      if (loadAccessEpoch === null || readAccessEpoch() === loadAccessEpoch) return false
      this.latestServerItem = null
      this.setData({ ...this.lockScopeAndPurgeRecent({ clearForm: true }), ...EMPTY_CONFLICT_PATCH })
      return true
    }

    return itemService.getItemById(this.data.id)
      .then((latest) => {
        if (this.unloaded) return
        wx.hideLoading()
        if (!this.checkScopeConsistency() || checkEpochStale()) return
        if (!latest || typeof latest !== 'object' || (!latest._id && !latest.name)) { resetMissing(); return }
        this.latestServerItem = latest
        const diffItems = buildConflictDiffItems(latest, this.data.form, this.data.dateMode)
        this.setData({
          conflictRefreshing: false, conflictBanner: true, conflictHasLatest: true, conflictDiffItems: diffItems,
          conflictLatestSummary: diffItems.length > 0
            ? `以下 ${diffItems.length} 项与云端最新不一致，请确认处理方式：`
            : '云端版本已更新，当前草稿各项与云端一致，可选择采用云端最新或保留并覆盖。',
        })
        wx.showToast({ title: '已拉取云端最新，请比对后选择', icon: 'none' })
      })
      .catch((error) => {
        if (this.unloaded) return
        wx.hideLoading()
        if (!this.checkScopeConsistency()) { this.latestServerItem = null; this.setData(EMPTY_CONFLICT_PATCH); return }
        if (checkEpochStale()) return
        if (isItemNotFoundError(error)) { resetMissing(); return }
        if (isSafeFamilyAccessError(error)) { this.setData(this.lockScopeAndPurgeRecent({ clearForm: true })); return }
        this.setData({ conflictRefreshing: false })
        wx.showToast({ title: getReadableErrorMessage(error, '刷新失败，请稍后重试'), icon: 'none' })
      })
  },

  handleAdoptLatestConflictItem() {
    if (!this.checkScopeConsistency() || !this.latestServerItem) return
    const latest = this.latestServerItem
    const form = { ...emptyForm, ...latest, storageLocation: normalizeStorageLocation(latest.storageLocation), shelfLifeDays: latest.shelfLifeDays || '' }
    this.latestServerItem = null
    this.setData({
      form, dateMode: getInitialDateMode(form), expireModeDate: form.expireDate || '',
      errors: { ...emptyErrors }, ...EMPTY_CONFLICT_PATCH,
      ...buildCategoryView(form.category, this.data.showAllCategories),
      ...buildRecommendationState(form, this.data.smartRecommendEnabled, this.data.locationOptions),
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
      if (validation.selector) scrollPage({ selector: validation.selector })
      wx.showToast({ title: validation.message, icon: 'none' })
      return
    }
    const diffItems = buildConflictDiffItems(latest, this.data.form, this.data.dateMode)
    const content = diffItems.length
      ? `将用你的修改覆盖以下云端内容：\n${diffItems.map((i) => `${i.label}：${i.serverValue} → ${i.draftValue}`).join('\n')}`
      : '当前草稿与云端内容一致，确认提交以更新版本？'

    const commitOverwrite = () => {
      if (this.unloaded || this.data.saving || this.data.scopeLocked || !this.checkScopeConsistency()) return
      const preserved = {}
      PRESERVED_COMPAT_FIELDS.forEach((f) => { if (latest[f] !== undefined) preserved[f] = latest[f] })
      this.setData({ form: { ...this.data.form, ...preserved, updatedAt: latest.updatedAt } })
      this.submitForm({ keepAdding: false })
    }
    if (typeof wx?.showModal === 'function') {
      wx.showModal({ title: '保留我的修改并覆盖', content, confirmText: '确认覆盖', cancelText: '再核对', success: (res) => { if (res?.confirm) commitOverwrite() } })
      return
    }
    commitOverwrite()
  },

  updateFormField(field, value) {
    const form = { ...this.data.form, [field]: value }
    const baseErrors = this.data.errors[field] ? { ...this.data.errors, [field]: '' } : this.data.errors
    this.setData({
      form, errors: clearResolvedErrors(baseErrors, form, this.data.dateMode),
      ...this.markFieldsManuallyEdited([field]),
      ...this.buildConflictDiffPatch(form, this.data.dateMode),
      ...buildRecommendationState(form, this.data.smartRecommendEnabled, this.data.locationOptions),
    })
  },

  handleNameInput(event) {
    const rawName = event.detail.value
    const manualFields = { ...this.data.manualFields, name: Boolean(String(rawName || '').trim()) }
    const form = { ...this.data.form, name: rawName }
    const lexiconState = this.data.isEdit
      ? { form, lexiconHint: '', lexiconSuggestions: [], matched: false, dateMode: this.data.dateMode }
      : buildLexiconState(form, {
          today: this.data.today, manualFields, dateMode: this.data.dateMode, expireModeDate: this.data.expireModeDate,
          smartRecommendEnabled: this.data.smartRecommendEnabled, locationOptions: this.data.locationOptions,
          preserveEmptyProductionDate: Boolean(this.ocrAwaitingProductionDate),
        })
    const nextForm = lexiconState.form
    const nextDateMode = lexiconState.matched ? lexiconState.dateMode : this.data.dateMode
    const baseErrors = this.data.errors.name ? { ...this.data.errors, name: '' } : this.data.errors
    this.lexiconContext = lexiconState.matched
      ? { source: 'lexicon', suggestion: lexiconState.suggestion, appliedFields: { ...lexiconState.appliedFields }, suggestedFields: { ...lexiconState.suggestedFields } }
      : null
    this.setData({
      form: nextForm, manualFields, errors: clearResolvedErrors(baseErrors, nextForm, nextDateMode),
      ...this.markFieldsManuallyEdited(['name']),
      ...this.buildConflictDiffPatch(nextForm, nextDateMode),
      lexiconHint: lexiconState.lexiconHint,
      ...(lexiconState.lexiconHint ? { lexiconHintDisplay: lexiconState.lexiconHint } : {}),
      lexiconSuggestions: lexiconState.lexiconSuggestions || [],
      ...(lexiconState.matched ? { dateMode: lexiconState.dateMode } : {}),
      ...buildCategoryView(nextForm.category, this.data.showAllCategories),
      ...buildRecommendationState(nextForm, this.data.smartRecommendEnabled, this.data.locationOptions),
    })
  },

  handleLexiconSuggestionTap(event) {
    const chip = this.data.lexiconSuggestions[Number(event.currentTarget.dataset.index)]
    if (!chip) return
    const manualFields = { ...this.data.manualFields, name: true }
    const applied = applyLexiconSuggestionToForm(this.data.form, chip, {
      today: this.data.today, manualFields, dateMode: this.data.dateMode, expireModeDate: this.data.expireModeDate,
      smartRecommendEnabled: this.data.smartRecommendEnabled, locationOptions: this.data.locationOptions,
      useSuggestionName: true, preserveEmptyProductionDate: Boolean(this.ocrAwaitingProductionDate),
    })
    this.lexiconContext = {
      source: 'lexicon', suggestion: applied.suggestion,
      appliedFields: { ...applied.appliedFields }, suggestedFields: { ...applied.suggestedFields },
    }
    hapticLight()
    this.setData({
      form: applied.form, manualFields, dateMode: applied.dateMode,
      errors: clearResolvedErrors(this.data.errors, applied.form, applied.dateMode),
      ...this.markFieldsManuallyEdited(['name']),
      ...this.buildConflictDiffPatch(applied.form, applied.dateMode),
      lexiconSuggestions: [], lexiconHint: applied.lexiconHint,
      ...(applied.lexiconHint ? { lexiconHintDisplay: applied.lexiconHint } : {}),
      ...buildCategoryView(applied.form.category, this.data.showAllCategories),
      ...buildRecommendationState(applied.form, this.data.smartRecommendEnabled, this.data.locationOptions),
    })
  },

  handleOpenPrivacyContract() {
    if (typeof wx?.openPrivacyContract === 'function') {
      wx.openPrivacyContract({ fail: () => wx.showToast({ title: '当前暂时无法打开微信隐私指引，请直接手填', icon: 'none' }) })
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

    const syncOwn = (f) => (prevOwnedSet.has(f) ? this.ocrOwnedFields.add(f) : this.ocrOwnedFields.delete(f))
    const nextForm = { ...this.data.form }
    const nextManual = { ...this.data.manualFields }
    let nextDateMode = this.data.dateMode
    let nextExpireModeDate = this.data.expireModeDate
    let nextShowAll = this.data.showAllCategories

    for (const f of ['name', 'category', 'storageLocation', 'productionDate', 'shelfLifeDays', 'expireDate']) {
      if (!fieldsToRevert.has(f)) continue
      nextForm[f] = snapshot.form[f]
      nextManual[f] = Boolean(snapshot.manualFields[f])
      if (f === 'category') nextShowAll = snapshot.showAllCategories
      if (f === 'expireDate') nextExpireModeDate = snapshot.expireModeDate
      syncOwn(f)
    }
    if (fieldsToRevert.has('quantity')) {
      nextForm.quantityTracked = snapshot.form.quantityTracked
      nextForm.quantity = snapshot.form.quantity
      nextManual.quantity = Boolean(snapshot.manualFields.quantity)
      syncOwn('quantity')
    }
    if (fieldsToRevert.has('dateMode')) {
      nextDateMode = snapshot.dateMode
      nextExpireModeDate = snapshot.expireModeDate
      nextManual.dateMode = Boolean(snapshot.manualFields.dateMode)
      syncOwn('dateMode')
    }
    if (['dateMode', 'productionDate', 'shelfLifeDays', 'expireDate'].some((f) => fieldsToRevert.has(f)) && nextDateMode === 'production') {
      nextForm.expireDate = getComputedExpireDate(nextForm)
    }
    this.ocrAwaitingProductionDate = Boolean(
      snapshot.prevAwaitingProductionDate && nextForm.shelfLifeDays && !nextForm.productionDate && !(nextDateMode === 'expire' && nextForm.expireDate),
    )
    if (this.ocrOwnedFields.size === 0) nextForm.source = snapshot.form.source || 'manual'

    hapticLight()
    this.setData({
      form: nextForm, manualFields: nextManual, dateMode: nextDateMode, expireModeDate: nextExpireModeDate,
      lexiconSuggestions: [], errors: clearResolvedErrors(this.data.errors, nextForm, nextDateMode),
      ocrRecognizing: false, ocrCanUndo: false, ocrBanner: null, ocrDateChips: [],
      ...buildCategoryView(nextForm.category, nextShowAll),
      ...buildRecommendationState(nextForm, this.data.smartRecommendEnabled, this.data.locationOptions),
    })
  },

  handleOcrScanTap() {
    if (
      this.data.isEdit || !this.data.ocrVisible || this.data.ocrDisabled ||
      this.ocrFlowActive || this.data.ocrRecognizing || this.data.saving || this.data.scopeLocked
    ) return Promise.resolve()
    if (!this.checkScopeConsistency()) return Promise.resolve()

    const hasPrevOcrState = () => Boolean(this.data.ocrDateChips?.length || this.data.ocrCanUndo)
    const reportWarn = (text, needsPrivacyAuth = false) => {
      if (hasPrevOcrState()) {
        if (this.data.ocrRecognizing) this.setData({ ocrRecognizing: false })
        wx.showToast({ title: text, icon: 'none' })
      } else {
        const banner = { tone: 'warn', text, ...(needsPrivacyAuth ? { needsPrivacyAuth: true } : { needsPrivacyAuth: false }) }
        this.setData({ ocrRecognizing: false, ocrCanUndo: false, ocrBanner: banner, ocrBannerDisplay: banner })
      }
    }

    if (typeof wx?.chooseMedia !== 'function') {
      reportWarn('当前微信版本暂不支持选图识别，请手动填写')
      return Promise.resolve()
    }

    this.ocrFlowActive = true
    const reqId = (this.ocrRequestId || 0) + 1
    this.ocrRequestId = reqId

    return ensurePrivacyAuthorized()
      .then((privacy) => {
        if (this.unloaded || reqId !== this.ocrRequestId || !this.checkScopeConsistency()) return null
        if (!privacy?.authorized) {
          reportWarn(privacy?.message || '尚未同意隐私指引，请先同意后再拍照，或直接手动填写', true)
          return null
        }

        return invokeWxAsync(wx.chooseMedia, {
          count: 1, mediaType: ['image'], sourceType: ['album', 'camera'], sizeType: ['compressed'],
        })
          .then((rawSelection) => {
            if (this.unloaded || reqId !== this.ocrRequestId || !this.checkScopeConsistency()) return null
            const media = normalizeSelectedMedia(rawSelection)
            if (!media) { reportWarn('未读取到有效包装照片，可重试或直接手动填写'); return null }

            const startName = this.data.form.name
            this.setData({ ocrRecognizing: true })

            return ocrService.recognizePackageImage(media.tempFilePath)
              .then((review) => {
                if (this.unloaded || reqId !== this.ocrRequestId || !this.checkScopeConsistency()) return
                const prevOwned = Array.from(this.ocrOwnedFields || [])
                const snapshot = {
                  form: { ...this.data.form }, manualFields: { ...this.data.manualFields },
                  dateMode: this.data.dateMode, expireModeDate: this.data.expireModeDate,
                  showAllCategories: this.data.showAllCategories, prevOcrOwnedFields: prevOwned,
                  prevAwaitingProductionDate: Boolean(this.ocrAwaitingProductionDate),
                }
                const applied = applyOcrCandidateToForm(this.data.form, review, {
                  today: this.data.today, manualFields: this.data.manualFields, ocrAppliedFields: prevOwned,
                  dateMode: this.data.dateMode, expireModeDate: this.data.expireModeDate,
                  hasPresetStorageLocation: this.data.hasPresetStorageLocation,
                })
                const manualNameActive =
                  (this.data.manualFields.name || this.data.form.name !== startName) &&
                  Boolean(String(this.data.form.name || '').trim()) && !prevOwned.includes('name')
                if (manualNameActive) applied.form.name = this.data.form.name

                const roundApplied = deriveOcrAppliedFields(snapshot, applied)
                if (manualNameActive) roundApplied.delete('name')

                const hasChips = Boolean(applied.ocrDateChips?.length)
                if (!applied.appliedFields?.length && roundApplied.size === 0 && !hasChips && hasPrevOcrState()) {
                  this.setData({ ocrRecognizing: false })
                  wx.showToast({ title: '本次未识别到新内容，已保留上次结果', icon: 'none' })
                  return
                }

                const canUndo = roundApplied.size > 0 || hasChips
                this.beforeOcrSnapshot = canUndo ? snapshot : null
                this.ocrAppliedFields = canUndo ? roundApplied : new Set()
                if (!this.ocrOwnedFields) this.ocrOwnedFields = new Set()
                roundApplied.forEach((f) => this.ocrOwnedFields.add(f))

                const hasDateBasis = ['productionDate', 'expireDate'].some((f) => applied.appliedFields?.includes(f) || roundApplied.has(f))
                const awaitingProd = Boolean(
                  applied.awaitingProductionDate || (applied.dateMode === 'production' && applied.form.shelfLifeDays && !applied.form.productionDate),
                )
                if (hasDateBasis || !this.ocrAwaitingProductionDate) this.ocrAwaitingProductionDate = awaitingProd

                hapticLight()
                this.setData({
                  ocrRecognizing: false, ocrCanUndo: canUndo, form: applied.form,
                  manualFields: { ...emptyManualFields, ...applied.manualFields },
                  dateMode: applied.dateMode, expireModeDate: applied.expireModeDate,
                  errors: clearResolvedErrors({ ...emptyErrors }, applied.form, applied.dateMode),
                  lexiconSuggestions: [], ocrDateChips: applied.ocrDateChips || [],
                  ocrBanner: applied.ocrBanner, ocrBannerDisplay: applied.ocrBanner,
                  ...buildCategoryView(applied.form.category, this.data.showAllCategories),
                  ...buildRecommendationState(applied.form, this.data.smartRecommendEnabled, this.data.locationOptions),
                })
              })
              .catch((error) => {
                if (this.unloaded || reqId !== this.ocrRequestId) return
                const classified = classifyRecognitionFailure(error)
                if (classified.cancelled) { this.setData({ ocrRecognizing: false }); return }
                const banner = { tone: 'error', text: classified.message, ...(classified.code === 'privacy_not_ready' ? { needsPrivacyAuth: true } : {}) }
                const disableReason = OCR_QUOTA_DISABLE_REASONS[classified.code]
                this.setData({
                  ocrRecognizing: false, ocrBanner: banner, ocrBannerDisplay: banner,
                  ...(disableReason ? { ocrDisabled: true, ocrDisabledReason: disableReason } : {}),
                })
              })
          })
          .catch((error) => {
            if (this.unloaded || reqId !== this.ocrRequestId) return
            const selErr = classifySelectionError(error)
            if (selErr.cancelled) return
            const needsPrivacy = Boolean(selErr.needsPrivacyAuth || String(error?.errMsg || error?.message || '').toLowerCase().includes('privacy'))
            reportWarn(selErr.message, needsPrivacy)
          })
      })
      .finally(() => { if (reqId === this.ocrRequestId) this.ocrFlowActive = false })
  },

  handleOcrDateChipTap(event) {
    if (this.data.ocrRecognizing) return
    const chip = this.data.ocrDateChips[Number(event.currentTarget.dataset.index)]
    if (!chip) return
    this.ocrAwaitingProductionDate = false

    const applyChip = (nextForm, dateMode, touched, bannerText, extra = {}, clearErrs = { productionDate: '', shelfLifeDays: '', expireDate: '' }) => {
      const banner = { tone: 'ok', text: bannerText }
      const manualPatch = buildFlagMap(touched, true)
      const nextChips = extra.ocrDateChips !== undefined ? extra.ocrDateChips : this.data.ocrDateChips
      this.setData({
        form: nextForm, dateMode, ...extra,
        ...this.markFieldsManuallyEdited(touched, nextChips),
        ...this.buildConflictDiffPatch(nextForm, dateMode),
        manualFields: { ...this.data.manualFields, ...manualPatch },
        errors: clearResolvedErrors({ ...this.data.errors, ...clearErrs }, nextForm, dateMode),
        ocrBanner: banner, ocrBannerDisplay: banner,
      })
    }

    if (chip.action === 'pair') {
      applyChip(
        { ...this.data.form, productionDate: chip.productionDate, expireDate: chip.expireDate },
        'expire', ['productionDate', 'expireDate', 'dateMode'],
        `已采用 ${chip.productionDate} 生产、${chip.expireDate} 到期，请核对后保存`,
        { expireModeDate: chip.expireDate, ocrDateChips: [] },
      )
    } else if (chip.action === 'expire') {
      applyChip(
        { ...this.data.form, expireDate: chip.value },
        'expire', ['expireDate', 'dateMode'],
        `已将 ${chip.value} 设为过期日期，请核对后保存`,
        { expireModeDate: chip.value },
      )
    } else if (chip.action === 'production') {
      const nextForm = { ...this.data.form, productionDate: chip.value }
      nextForm.expireDate = getComputedExpireDate(nextForm)
      applyChip(
        nextForm, 'production', ['productionDate'],
        nextForm.expireDate ? `已将 ${chip.value} 设为生产日，自动算出到期日 ${nextForm.expireDate}` : `已将 ${chip.value} 设为生产日，请补充保质期天数`,
        {}, { productionDate: '', expireDate: nextForm.expireDate ? '' : this.data.errors.expireDate },
      )
    }
  },

  handleRecentTap(event) {
    if (this.data.scopeLocked || !this.checkScopeConsistency()) return
    const recentFood = this.data.recentFoods[Number(event.currentTarget.dataset.index)]
    if (!recentFood) return
    this.resetOcrTracking(true)
    this.lexiconContext = { source: 'recent' }
    const recentForm = buildFormFromRecentFood(recentFood, this.data.today)
    const form = this.data.hasPresetStorageLocation ? { ...recentForm, storageLocation: this.data.form.storageLocation } : recentForm
    const nextHint = `已按最近常加「${recentFood.name}」预填，可继续修改`
    hapticLight()
    this.setData({
      form, errors: { ...emptyErrors }, lexiconHint: nextHint, lexiconHintDisplay: nextHint, lexiconSuggestions: [],
      ocrRecognizing: false, ocrCanUndo: false, ocrBanner: null, ocrDateChips: [],
      dateMode: form.shelfLifeDays ? 'production' : 'expire', expireModeDate: form.expireDate || '',
      manualFields: {
        ...emptyManualFields, name: Boolean(form.name), category: true, storageLocation: true,
        quantity: form.quantityTracked === true, shelfLifeDays: Boolean(form.shelfLifeDays),
      },
      ...buildCategoryView(form.category, this.data.showAllCategories),
      ...buildRecommendationState(form, this.data.smartRecommendEnabled, this.data.locationOptions),
    })
  },

  handleNoteInput(event) { this.updateFormField('note', event.detail.value) },

  commitManualChange(form, field, extra = {}) {
    const dateMode = extra.dateMode || this.data.dateMode
    this.setData({
      form, manualFields: { ...this.data.manualFields, [field]: true },
      ...this.markFieldsManuallyEdited([field]),
      ...this.buildManualHintRefresh(form, [field]),
      ...this.buildConflictDiffPatch(form, dateMode),
      ...extra,
    })
  },

  handleQuantityTrackedChange(event) {
    const quantityTracked = event.detail.value === true
    const form = { ...this.data.form, quantityTracked, quantity: quantityTracked ? this.data.form.quantity || 1 : 1 }
    this.setData({
      form, manualFields: { ...this.data.manualFields, quantity: true },
      ...this.markFieldsManuallyEdited(['quantity']),
      ...this.buildConflictDiffPatch(form, this.data.dateMode),
      errors: clearResolvedErrors({ ...this.data.errors, quantity: '' }, form, this.data.dateMode),
    })
  },

  handleQuantityInput(event) {
    const form = { ...this.data.form, quantity: event.detail.value }
    const baseErr = this.data.errors.quantity ? { ...this.data.errors, quantity: '' } : this.data.errors
    this.setData({
      form, manualFields: { ...this.data.manualFields, quantity: true },
      ...this.markFieldsManuallyEdited(['quantity']),
      ...this.buildConflictDiffPatch(form, this.data.dateMode),
      errors: clearResolvedErrors(baseErr, form, this.data.dateMode),
    })
  },

  handleCategoryTap(event) {
    const { category: byName, index } = event.currentTarget.dataset
    const category = byName || this.data.categoryOptions[Number(index)]
    if (!category) return
    const form = { ...this.data.form, category }
    this.commitManualChange(form, 'category', {
      ...buildCategoryView(category, this.data.showAllCategories),
      ...buildRecommendationState(form, this.data.smartRecommendEnabled, this.data.locationOptions),
    })
  },

  handleToggleCategories() {
    const nextShowAll = !this.data.showAllCategories
    this.setData(buildCategoryView(this.data.form.category, nextShowAll, { forceCollapsed: !nextShowAll }))
  },

  handleLocationTap(event) {
    const storageLocation = this.data.locationOptions[Number(event.currentTarget.dataset.index)]
    if (!storageLocation) return
    const form = { ...this.data.form, storageLocation }
    this.commitManualChange(form, 'storageLocation', buildRecommendationState(form, this.data.smartRecommendEnabled, this.data.locationOptions))
  },

  handleApplyRecommendedLocation() {
    if (!this.data.showLocationRecommend || !this.data.recommendedStorageLocation) return
    this.commitManualChange({ ...this.data.form, storageLocation: this.data.recommendedStorageLocation }, 'storageLocation', { showLocationRecommend: false })
  },

  handleDateModeTap(event) {
    const dateMode = event.currentTarget.dataset.mode
    if (!dateMode || dateMode === this.data.dateMode) return
    const expireModeDate = dateMode === 'expire' && !this.data.expireModeDate ? getComputedExpireDate(this.data.form) : this.data.expireModeDate
    const nextForm = { ...this.data.form, expireDate: resolveExpireDate(this.data.form, dateMode, expireModeDate) }
    this.commitManualChange(nextForm, 'dateMode', {
      dateMode, expireModeDate,
      errors: clearResolvedErrors({ ...this.data.errors, productionDate: '', shelfLifeDays: '', expireDate: '' }, nextForm, dateMode),
    })
  },

  applyShelfLifeChange(shelfLifeDays, withHaptic) {
    const form = { ...this.data.form, shelfLifeDays }
    if (this.data.dateMode !== 'expire') form.expireDate = getComputedExpireDate(form)
    if (withHaptic) hapticLight()
    this.commitManualChange(form, 'shelfLifeDays', {
      errors: clearResolvedErrors(
        { ...this.data.errors, shelfLifeDays: '', expireDate: form.expireDate ? '' : this.data.errors.expireDate },
        form, this.data.dateMode,
      ),
    })
  },

  handleShelfLifePresetTap(event) {
    const days = String(event.currentTarget.dataset.days || '').trim()
    if (days) this.applyShelfLifeChange(days, true)
  },

  handleShelfLifeInput(event) { this.applyShelfLifeChange(event.detail.value, false) },

  handleDateConfirm(event) {
    const value = event.detail.value
    if (String(value || '').trim()) this.ocrAwaitingProductionDate = false
    if (event.currentTarget.dataset.target === 'production') {
      const form = { ...this.data.form, productionDate: value }
      if (this.data.dateMode !== 'expire') form.expireDate = getComputedExpireDate(form)
      this.commitManualChange(form, 'productionDate', {
        errors: clearResolvedErrors(
          { ...this.data.errors, productionDate: '', expireDate: form.expireDate ? '' : this.data.errors.expireDate },
          form, this.data.dateMode,
        ),
      })
      return
    }
    const form = { ...this.data.form, expireDate: value }
    this.commitManualChange(form, 'expireDate', {
      expireModeDate: value,
      errors: clearResolvedErrors({ ...this.data.errors, expireDate: '' }, form, this.data.dateMode),
    })
  },

  validateFormDetail() {
    const form = this.data.form
    const errors = { ...emptyErrors }
    const name = String(form.name || '').trim()
    if (!name) errors.name = '请填写食品名称'
    else if (name.length > 30) errors.name = '食品名称不要超过30个字'
    if (form.quantityTracked === true) {
      const qty = Number(form.quantity)
      if (!Number.isInteger(qty) || qty <= 0) errors.quantity = '数量需要是正整数'
    }
    if (this.data.dateMode === 'expire') {
      if (!form.expireDate) errors.expireDate = '请选择过期日期'
      else if (!isValidDateString(form.expireDate)) errors.expireDate = '过期日期无效，请重新选择'
    } else {
      if (!form.productionDate) errors.productionDate = '请选择生产日期'
      else if (!isValidDateString(form.productionDate)) errors.productionDate = '生产日期无效，请重新选择'
      const shelfText = String(form.shelfLifeDays ?? '').trim()
      const shelfNum = Number(shelfText)
      if (!shelfText) errors.shelfLifeDays = '请填写保质期天数'
      else if (!Number.isInteger(shelfNum) || shelfNum <= 0) errors.shelfLifeDays = '保质期天数需要是正整数'
      if (!errors.productionDate && !errors.shelfLifeDays && !getComputedExpireDate(form)) errors.expireDate = '请选择过期日期'
    }
    const field = FIELD_ERROR_ORDER.find((f) => Boolean(errors[f])) || ''
    const message = field ? errors[field] : ''
    this.setData({ errors, ...(message ? { errorShake: !this.data.errorShake } : {}) })
    return { message, field, selector: field ? `#field-${field}` : '' }
  },

  validateForm() { return this.validateFormDetail().message },
  handleSubmit() { return this.submitForm({ keepAdding: false }) },
  handleSubmitAndContinue() { if (!this.data.isEdit) return this.submitForm({ keepAdding: true }) },

  submitForm({ keepAdding = false } = {}) {
    if (this.data.saving || this.saved || this.data.scopeLocked) return
    if (!this.checkScopeConsistency()) {
      scrollPage({ scrollTop: 0 })
      wx.showToast({ title: '库存归属已变化，已暂停保存', icon: 'none' })
      return
    }
    const validation = this.validateFormDetail()
    if (validation.message) {
      hapticMedium()
      if (validation.selector) scrollPage({ selector: validation.selector })
      wx.showToast({ title: validation.message, icon: 'none' })
      return
    }

    this.ocrFlowActive = false
    this.ocrRequestId = (this.ocrRequestId || 0) + 1
    const formToSave = buildFormToSave(this.data.form, this.data.dateMode)
    const today = this.data.today || getTodayString()

    // 同步 TAP 手势栈内独立触发一次低打扰订阅；模板未就绪前暂缓且不耗尽当日机会
    const alreadyPromptedToday = this.subscribePromptedDate === today || readSubscribePromptedDate() === today
    const effectivePref =
      this.subscribePref && (typeof reminderService.isPreferenceForCurrentEnv !== 'function' || reminderService.isPreferenceForCurrentEnv(this.subscribePref))
        ? this.subscribePref : null
    let templateReady = !(effectivePref && effectivePref.templateReady === false)
    if (templateReady && typeof reminderService?.isTemplateReady === 'function') {
      try { templateReady = Boolean(reminderService.isTemplateReady()) } catch (_) { templateReady = false }
    }
    const subFn = reminderService?.requestSubscribeNonBlocking || reminderService?.requestAndRecordSubscribeMessage
    if (!this.data.isEdit && formToSave.expireDate && formToSave.expireDate >= today && templateReady && !effectivePref?.permanentlyRejected && !alreadyPromptedToday && typeof subFn === 'function') {
      this.subscribePromptedDate = today
      writeSubscribePromptedDate(today)
      try {
        Promise.resolve(subFn()).catch(() => {})
      } catch (_) {}
    }

    const submitId = (this.submitRequestId || 0) + 1
    this.submitRequestId = submitId
    const submitScope = this.initialScope || getSafeInventoryScope()
    const isStaleSubmit = () => Boolean(this.unloaded || this.data.scopeLocked || submitId !== this.submitRequestId || getSafeInventoryScope() !== submitScope)
    const abortStaleSubmit = () => {
      wx.hideLoading()
      if (this.unloaded) {
        if (submitScope && submitScope !== 'personal' && getSafeInventoryScope() !== submitScope) clearRecentFoods(submitScope)
        return
      }
      if (!this.data.scopeLocked && getSafeInventoryScope() !== submitScope) {
        this.setData(this.lockScopeAndPurgeRecent({ clearForm: Boolean(this.data.isEdit) }))
        return
      }
      this.setData({ saving: false })
    }

    this.setData({ saving: true, ocrRecognizing: false, ...(this.data.ocrDateChips.length > 0 ? { ocrDateChips: [] } : {}) })
    wx.showLoading({ title: '保存中' })
    const savePromise = this.data.isEdit ? itemService.updateItem(this.data.id, formToSave) : itemService.createItem(formToSave)

    return savePromise
      .then(() => {
        if (isStaleSubmit()) { abortStaleSubmit(); return }
        wx.hideLoading()
        if (!this.data.isEdit) rememberRecentFood(formToSave, submitScope)
        hapticMedium()

        if (keepAdding && !this.data.isEdit) {
          const nextToday = getTodayString()
          const resetForm = { ...emptyForm, productionDate: nextToday, storageLocation: this.data.form.storageLocation }
          this.resetOcrTracking(false)
          this.lexiconContext = null
          this.setData({
            saving: false, today: nextToday, form: resetForm, errors: { ...emptyErrors },
            manualFields: { ...emptyManualFields, storageLocation: this.data.hasPresetStorageLocation },
            dateMode: 'production', expireModeDate: '', lexiconHint: '', lexiconSuggestions: [],
            ocrCanUndo: false, ocrBanner: null, ocrDateChips: [],
            recentFoods: getRecentFoodList(submitScope),
            ...buildCategoryView(resetForm.category, false),
            ...buildRecommendationState(resetForm, this.data.smartRecommendEnabled, this.data.locationOptions),
          })
          scrollPage({ scrollTop: 0 })
          wx.showToast({ title: '已保存，可继续添加', icon: 'success' })
          return
        }

        this.saved = true
        this.latestServerItem = null
        this.setData({ saving: false, ...EMPTY_CONFLICT_PATCH })
        wx.showToast({ title: '已保存', icon: 'success' })
        this.navigateBackTimer = setTimeout(() => {
          this.navigateBackTimer = null
          if (isStaleSubmit()) {
            if (!this.unloaded && !this.data.scopeLocked && getSafeInventoryScope() !== submitScope) {
              this.setData(this.lockScopeAndPurgeRecent({ clearForm: Boolean(this.data.isEdit) }))
            }
            return
          }
          wx.navigateBack()
        }, 400)
      })
      .catch((error) => {
        if (isStaleSubmit()) { abortStaleSubmit(); return }
        wx.hideLoading()
        if (isSafeFamilyAccessError(error)) {
          this.setData(this.lockScopeAndPurgeRecent({ clearForm: Boolean(this.data.isEdit) }))
          scrollPage({ scrollTop: 0 })
          wx.showToast({ title: '权限已变化，已暂停保存', icon: 'none' })
          return
        }
        if (error?.code === 'ITEM_CHANGED') {
          this.latestServerItem = null
          this.setData({ saving: false, ...EMPTY_CONFLICT_PATCH, conflictBanner: true })
          scrollPage({ scrollTop: 0 })
          wx.showToast({ title: '这条食材刚才被更新过，当前修改已保留', icon: 'none' })
          return
        }
        this.setData({ saving: false })
        wx.showToast({ title: getReadableErrorMessage(error, '保存失败，请检查网络后重试'), icon: 'none' })
      })
  },
})
