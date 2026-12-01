const { calculateExpireDate, getTodayString } = require('./date')
const { normalizeStorageLocation } = require('./constants')
const { sanitizeRecognitionCandidate } = require('./recognitionCandidate')

const SELECTION_ERROR_RULES = [
  [['cancel'], { cancelled: true, message: '' }],
  [['privacy', 'scope is not declared'], { cancelled: false, needsPrivacyAuth: true, message: '尚未同意隐私指引，请先同意后再拍照，或直接手动填写' }],
  [['auth deny', 'permission denied', 'authorize:fail', 'denied'], { cancelled: false, needsPrivacyAuth: false, message: '未开启相机或相册权限，可在右上角设置开启或手动填写' }],
  [['timeout'], { cancelled: false, needsPrivacyAuth: false, message: '选图超时，可重试或继续手动填写' }],
]

function normalizeSelectedMedia(result) {
  const first = (result && Array.isArray(result.tempFiles) && result.tempFiles[0]) || {}
  const tempFilePath = String(first.tempFilePath || '').trim()
  if (!tempFilePath) return null
  const size = Number(first.size)
  return { tempFilePath, size: Number.isFinite(size) && size >= 0 ? size : 0, fileType: 'image' }
}

function classifySelectionError(error) {
  const msg = String((error && (error.errMsg || error.message)) || '').toLowerCase()
  for (const [tokens, res] of SELECTION_ERROR_RULES) {
    if (tokens.some((t) => msg.includes(t))) return { ...res }
  }
  return { cancelled: false, needsPrivacyAuth: false, message: '未能读取所选图片，可重试或继续手动填写' }
}

const formatChipDate = (dateValue, useFullYear) => (useFullYear ? dateValue : dateValue.slice(5))

function buildOcrDateChips(review = {}, options = {}) {
  const dates = review.dates || {}
  const valid = (dates.candidates || []).filter((item) => item && item.value)
  const hasOrderConflict = Array.isArray(dates.conflictCodes) && dates.conflictCodes.includes('date_order_conflict')
  const uniqueDates = Array.from(new Set(valid.map((item) => item.value)))
  if (!hasOrderConflict) uniqueDates.sort()
  const currentYear = String(options.today || getTodayString()).slice(0, 4)
  const years = new Set(uniqueDates.map((v) => String(v).slice(0, 4)))
  const useFullYear = years.size > 1 || uniqueDates.some((v) => String(v).slice(0, 4) !== currentYear)
  const chips = []

  if (hasOrderConflict) {
    const seen = new Set()
    const pushChip = (action, value, label) => {
      const key = `${action}:${value}`
      if (!seen.has(key)) {
        seen.add(key)
        chips.push({ key, action, value, label, primary: false })
      }
    }
    valid.forEach(({ kind, value }) => {
      const d = formatChipDate(value, useFullYear)
      if (kind === 'production') {
        pushChip('production', value, `原识别生产日 ${d}（设为生产日）`)
        pushChip('expire', value, `改用 ${d} 设为到期日`)
      } else if (kind === 'expire') {
        pushChip('expire', value, `原识别到期日 ${d}（设为到期日）`)
        pushChip('production', value, `改用 ${d} 设为生产日`)
      }
    })
    return chips.slice(0, 5)
  }

  if (uniqueDates.length === 2 && uniqueDates[0] < uniqueDates[1]) {
    const [p, e] = uniqueDates
    chips.push({
      key: `pair:${p}:${e}`, action: 'pair', productionDate: p, expireDate: e,
      label: `采用 ${formatChipDate(p, useFullYear)} 生产 · ${formatChipDate(e, useFullYear)} 到期`,
      primary: true,
    })
  }
  uniqueDates.forEach((value) => {
    const d = formatChipDate(value, useFullYear)
    chips.push({ key: `expire:${value}`, action: 'expire', value, label: `${d} 设为到期日`, primary: false })
    chips.push({ key: `production:${value}`, action: 'production', value, label: `${d} 设为生产日`, primary: false })
  })
  return chips.slice(0, 5)
}

function toFieldSet(input) {
  if (!input) return new Set()
  if (input instanceof Set) return new Set(input)
  if (Array.isArray(input)) return new Set(input.filter(Boolean))
  return typeof input === 'object' ? new Set(Object.keys(input).filter((k) => Boolean(input[k]))) : new Set()
}

function applyOcrCandidateToForm(currentForm, rawReview, options = {}) {
  const review = rawReview && rawReview.schemaVersion ? rawReview : sanitizeRecognitionCandidate(rawReview)
  const today = options.today || getTodayString()
  const manual = options.manualFields || {}
  const prevOcr = toFieldSet(options.ocrAppliedFields)
  const nextForm = { ...currentForm }
  const nextManual = { ...manual }
  const appliedParts = []
  const appliedFields = []
  const skippedFields = []
  const skippedLabels = []

  const markApplied = (field) => { if (field && !appliedFields.includes(field)) appliedFields.push(field) }
  const markSkipped = (field, label, changed = true) => {
    if (!skippedFields.includes(field)) skippedFields.push(field)
    if (changed && label && !skippedLabels.includes(label)) skippedLabels.push(label)
  }
  const isProtected = (field) => Boolean(manual[field]) && !prevOcr.has(field)

  const tryField = (value, field, label, protectedFlag, changed, applyFn, partText) => {
    if (!value) return
    if (protectedFlag) markSkipped(field, label, changed)
    else {
      applyFn(value)
      markApplied(field)
      if (partText) appliedParts.push(partText)
    }
  }

  const existingName = String(currentForm.name || '').trim()
  tryField(
    review.fields.name.value, 'name', '品名',
    !prevOcr.has('name') && (Boolean(manual.name) || Boolean(existingName)),
    review.fields.name.value !== existingName,
    (v) => { nextForm.name = v },
    `「${review.fields.name.value}」`,
  )
  tryField(
    review.fields.category.value, 'category', '品类', isProtected('category'),
    review.fields.category.value !== currentForm.category,
    (v) => { nextForm.category = v; nextManual.category = true }, '品类',
  )
  if (review.fields.storageLocation.value) {
    const loc = normalizeStorageLocation(review.fields.storageLocation.value)
    tryField(
      loc, 'storageLocation', '分区',
      !prevOcr.has('storageLocation') && (options.hasPresetStorageLocation === true || Boolean(manual.storageLocation)),
      loc !== normalizeStorageLocation(currentForm.storageLocation),
      (v) => { nextForm.storageLocation = v; nextManual.storageLocation = true }, '分区',
    )
  }
  tryField(
    review.fields.quantity.value, 'quantity', '数量', isProtected('quantity'),
    !currentForm.quantityTracked || Number(currentForm.quantity) !== Number(review.fields.quantity.value),
    (v) => { nextForm.quantityTracked = true; nextForm.quantity = v },
    `数量 ×${review.fields.quantity.value}`,
  )

  const scannedProd = review.dates.productionDate || ''
  const scannedExpire = review.dates.expireDate || ''
  const scannedShelf = review.fields.shelfLifeDays && review.fields.shelfLifeDays.value ? String(review.fields.shelfLifeDays.value) : ''
  const currentDateMode = options.dateMode || 'production'
  const [modeProt, prodProt, shelfProt, expProt] = ['dateMode', 'productionDate', 'shelfLifeDays', 'expireDate'].map(isProtected)
  let nextDateMode = currentDateMode
  let nextExpireModeDate = options.expireModeDate || ''
  let shelfDaysMissingProd = false
  let manualDateGroupConflictExpire = ''

  const setDateMode = (mode) => { if (nextDateMode !== mode) { nextDateMode = mode; markApplied('dateMode') } }

  if (scannedExpire && !review.dates.conflict) {
    const hasManualGroup = Boolean(currentDateMode !== 'expire' && prodProt && shelfProt && nextForm.productionDate && nextForm.shelfLifeDays)
    if (hasManualGroup) {
      const manualExp = calculateExpireDate(nextForm.productionDate, nextForm.shelfLifeDays)
      markSkipped('dateMode', '日期方式', false)
      markSkipped('expireDate', '过期日期', scannedExpire !== manualExp)
      if (scannedExpire !== manualExp) manualDateGroupConflictExpire = scannedExpire
    } else if (modeProt && currentDateMode !== 'expire') {
      markSkipped('dateMode', '日期方式')
      markSkipped('expireDate', '过期日期', scannedExpire !== nextForm.expireDate)
      tryField(scannedProd, 'productionDate', '生产日期', prodProt, scannedProd !== nextForm.productionDate,
        (v) => { nextForm.productionDate = v; nextManual.productionDate = true }, `生产日 ${scannedProd}`)
      tryField(scannedShelf, 'shelfLifeDays', '保质期', shelfProt, scannedShelf !== String(nextForm.shelfLifeDays || ''),
        (v) => { nextForm.shelfLifeDays = v; nextManual.shelfLifeDays = true }, `${scannedShelf}天保质期`)
      const computed = nextForm.productionDate && nextForm.shelfLifeDays ? calculateExpireDate(nextForm.productionDate, nextForm.shelfLifeDays) : ''
      if (computed) { nextForm.expireDate = computed; markApplied('expireDate') }
    } else if (expProt) {
      markSkipped('expireDate', '过期日期', scannedExpire !== nextForm.expireDate)
      if (scannedProd && prodProt) markSkipped('productionDate', '生产日期', scannedProd !== nextForm.productionDate)
    } else {
      setDateMode('expire')
      nextExpireModeDate = nextForm.expireDate = scannedExpire
      nextManual.expireDate = true
      markApplied('expireDate')
      if (scannedProd && scannedProd <= scannedExpire) {
        tryField(scannedProd, 'productionDate', '生产日期', prodProt, scannedProd !== nextForm.productionDate,
          (v) => { nextForm.productionDate = v; nextManual.productionDate = true })
      }
      appliedParts.push(`到期日 ${scannedExpire}`)
    }
  } else if (scannedProd && (scannedShelf || nextForm.shelfLifeDays) && !review.dates.conflict) {
    const days = shelfProt ? String(nextForm.shelfLifeDays || '') : (scannedShelf || String(nextForm.shelfLifeDays || ''))
    if (prodProt) markSkipped('productionDate', '生产日期', scannedProd !== nextForm.productionDate)
    if (scannedShelf && shelfProt) markSkipped('shelfLifeDays', '保质期', scannedShelf !== String(nextForm.shelfLifeDays || ''))
    const computed = calculateExpireDate(prodProt ? nextForm.productionDate : scannedProd, days)
    if (modeProt && currentDateMode === 'expire') {
      markSkipped('dateMode', '日期方式')
      if (computed) {
        tryField(computed, 'expireDate', '过期日期', expProt, computed !== nextForm.expireDate,
          (v) => { nextExpireModeDate = nextForm.expireDate = v; nextManual.expireDate = true }, `到期日 ${computed}`)
      }
    } else if (computed) {
      setDateMode('production')
      if (!prodProt) { nextForm.productionDate = scannedProd; nextManual.productionDate = true; markApplied('productionDate') }
      if (scannedShelf && !shelfProt) { nextForm.shelfLifeDays = scannedShelf; nextManual.shelfLifeDays = true; markApplied('shelfLifeDays') }
      nextForm.expireDate = computed
      markApplied('expireDate')
      if (!prodProt && (!shelfProt || !scannedShelf)) appliedParts.push(`生产日 ${scannedProd} 与 ${days}天保质期`)
      else if (!prodProt) appliedParts.push(`生产日 ${scannedProd}`)
      else if (scannedShelf && !shelfProt) appliedParts.push(`${scannedShelf}天保质期`)
    }
  } else if (scannedProd && !review.dates.conflict) {
    if (modeProt && currentDateMode === 'expire') {
      markSkipped('dateMode', '日期方式')
      markSkipped('productionDate', '生产日期', scannedProd !== nextForm.productionDate)
    } else if (prodProt) {
      markSkipped('productionDate', '生产日期', scannedProd !== nextForm.productionDate)
    } else {
      setDateMode('production')
      nextForm.productionDate = scannedProd
      nextManual.productionDate = true
      markApplied('productionDate')
      if (nextForm.shelfLifeDays) {
        nextForm.expireDate = calculateExpireDate(scannedProd, nextForm.shelfLifeDays)
        markApplied('expireDate')
      }
      appliedParts.push(`生产日 ${scannedProd}`)
    }
  } else if (scannedShelf) {
    if (modeProt && currentDateMode === 'expire') {
      markSkipped('dateMode', '日期方式')
      markSkipped('shelfLifeDays', '保质期', scannedShelf !== String(nextForm.shelfLifeDays || ''))
    } else if (shelfProt) {
      markSkipped('shelfLifeDays', '保质期', scannedShelf !== String(nextForm.shelfLifeDays || ''))
    } else {
      setDateMode('production')
      nextForm.shelfLifeDays = scannedShelf
      nextManual.shelfLifeDays = true
      markApplied('shelfLifeDays')
      const confirmedProd = Boolean(nextForm.productionDate && (prodProt || (!prevOcr.has('productionDate') && nextForm.productionDate !== today)))
      if (confirmedProd) {
        nextForm.expireDate = calculateExpireDate(nextForm.productionDate, scannedShelf)
        markApplied('expireDate')
      } else {
        if (nextForm.productionDate !== '') { nextForm.productionDate = ''; markApplied('productionDate') }
        if (nextForm.expireDate !== '') { nextForm.expireDate = ''; markApplied('expireDate') }
        shelfDaysMissingProd = true
      }
      appliedParts.push(`${scannedShelf}天保质期`)
    }
  }

  let ocrDateChips = (review.dates.conflict || (!scannedExpire && !scannedProd)) ? buildOcrDateChips(review, { today }) : []
  if (manualDateGroupConflictExpire) {
    const display = formatChipDate(manualDateGroupConflictExpire, String(manualDateGroupConflictExpire).slice(0, 4) !== String(today).slice(0, 4))
    ocrDateChips = [{ key: `expire:${manualDateGroupConflictExpire}`, action: 'expire', value: manualDateGroupConflictExpire, label: `改用 ${display} 设为到期日`, primary: false }]
  }

  const skippedNote = skippedLabels.length ? `已保留手填的${skippedLabels.join('、')}` : ''
  const suffix = skippedNote ? `（${skippedNote}）` : ''
  let bannerTone = 'ok'
  let bannerText = ''

  if (manualDateGroupConflictExpire) {
    bannerTone = 'warn'
    bannerText = `${appliedParts.length ? `已预填${appliedParts.join('、')}；` : ''}已保留你手填的生产日与保质期，若需改用扫描到的到期日 ${manualDateGroupConflictExpire}，请点选下方候选`
  } else if (appliedParts.length === 0 && ocrDateChips.length === 0) {
    bannerTone = skippedNote ? 'ok' : 'warn'
    bannerText = skippedNote ? `${skippedNote}，未覆盖原有输入` : '未识别到清晰品名或日期，可换角度重拍或直接手填'
  } else if (shelfDaysMissingProd) {
    bannerTone = 'warn'
    const other = appliedParts.filter((p) => p !== `${scannedShelf}天保质期`)
    bannerText = `${other.length ? `已预填${other.join('、')}；` : ''}已识别保质期 ${scannedShelf} 天，请点选包装上的生产日期${suffix}`
  } else if (review.dates.conflict || (ocrDateChips.length > 0 && !scannedExpire && !scannedProd)) {
    bannerTone = 'warn'
    bannerText = appliedParts.length
      ? `已预填${appliedParts.join('、')}；检测到待确认日期，请点选下方日期候选${suffix}`
      : `检测到包装日期，请在下方点选它是生产日还是过期日${suffix}`
  } else {
    bannerTone = review.attentionLevel === 'warning' && !scannedExpire && !scannedProd ? 'warn' : 'ok'
    bannerText = `已从包装预填${appliedParts.join('、')}${skippedNote ? `；${skippedNote}` : ''}，请核对无误后保存`
  }

  return {
    form: { ...nextForm, source: appliedParts.length > 0 ? 'photo' : nextForm.source },
    manualFields: nextManual,
    dateMode: nextDateMode,
    expireModeDate: nextExpireModeDate,
    ocrDateChips,
    appliedFields,
    skippedFields,
    awaitingProductionDate: shelfDaysMissingProd,
    ocrBanner: { tone: bannerTone, text: bannerText },
  }
}

module.exports = {
  applyOcrCandidateToForm,
  buildOcrDateChips,
  classifySelectionError,
  normalizeSelectedMedia,
}
