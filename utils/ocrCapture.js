const { calculateExpireDate, getTodayString } = require('./date')
const { normalizeStorageLocation } = require('./constants')
const { sanitizeRecognitionCandidate } = require('./recognitionCandidate')

function normalizeSelectedMedia(result) {
  const files = result && Array.isArray(result.tempFiles) ? result.tempFiles : []
  const firstFile = files[0] || {}
  const tempFilePath = String(firstFile.tempFilePath || '').trim()

  if (!tempFilePath) {
    return null
  }

  const size = Number(firstFile.size)

  return {
    tempFilePath,
    size: Number.isFinite(size) && size >= 0 ? size : 0,
    fileType: 'image',
  }
}

function classifySelectionError(error) {
  const message = String(
    (error && (error.errMsg || error.message)) || '',
  ).toLowerCase()

  if (message.includes('cancel')) {
    return { cancelled: true, message: '' }
  }

  if (
    message.includes('privacy') ||
    message.includes('scope is not declared') ||
    message.includes('api scope is not declared')
  ) {
    return {
      cancelled: false,
      needsPrivacyAuth: true,
      message: '尚未同意隐私指引，请先同意后再拍照，或直接手动填写',
    }
  }

  if (
    message.includes('auth deny') ||
    message.includes('permission denied') ||
    message.includes('authorize:fail') ||
    message.includes('denied')
  ) {
    return {
      cancelled: false,
      needsPrivacyAuth: false,
      message: '未开启相机或相册权限，可在右上角设置开启或手动填写',
    }
  }

  if (message.includes('timeout')) {
    return {
      cancelled: false,
      needsPrivacyAuth: false,
      message: '选图超时，可重试或继续手动填写',
    }
  }

  return {
    cancelled: false,
    needsPrivacyAuth: false,
    message: '未能读取所选图片，可重试或继续手动填写',
  }
}

function formatChipDate(dateValue, useFullYear) {
  return useFullYear ? dateValue : dateValue.slice(5)
}

// 为扫描出的日期构造可一键点选的交互胶囊（解决双喷码日期或未知含义日期无法落位的问题）
function buildOcrDateChips(review = {}, options = {}) {
  const dates = review.dates || {}
  const valid = (dates.candidates || []).filter((item) => item && item.value)
  const conflictCodes = Array.isArray(dates.conflictCodes) ? dates.conflictCodes : []
  const hasOrderConflict = conflictCodes.includes('date_order_conflict')
  const uniqueDates = Array.from(new Set(valid.map((item) => item.value)))
  if (!hasOrderConflict) uniqueDates.sort()
  const currentYear = String(options.today || getTodayString()).slice(0, 4)
  const years = new Set(uniqueDates.map((value) => String(value).slice(0, 4)))
  const useFullYear =
    years.size > 1 ||
    uniqueDates.some((value) => String(value).slice(0, 4) !== currentYear)
  const chips = []

  if (hasOrderConflict) {
    // 识别出的生产日晚于到期日时，绝不重排交换生成虚假 pair 胶囊，保留原始标签与日期值供用户确认
    valid.forEach((candidate) => {
      const display = formatChipDate(candidate.value, useFullYear)
      if (candidate.kind === 'production') {
        chips.push({
          key: `production:${candidate.value}`,
          action: 'production',
          value: candidate.value,
          label: `原识别生产日 ${display}（设为生产日）`,
          primary: false,
        })
        chips.push({
          key: `expire:${candidate.value}`,
          action: 'expire',
          value: candidate.value,
          label: `改用 ${display} 设为到期日`,
          primary: false,
        })
      } else if (candidate.kind === 'expire') {
        chips.push({
          key: `expire:${candidate.value}`,
          action: 'expire',
          value: candidate.value,
          label: `原识别到期日 ${display}（设为到期日）`,
          primary: false,
        })
        chips.push({
          key: `production:${candidate.value}`,
          action: 'production',
          value: candidate.value,
          label: `改用 ${display} 设为生产日`,
          primary: false,
        })
      }
    })
    const deduped = []
    const seenKeys = new Set()
    chips.forEach((chip) => {
      if (seenKeys.has(chip.key)) return
      seenKeys.add(chip.key)
      deduped.push(chip)
    })
    return deduped.slice(0, 5)
  }

  if (uniqueDates.length === 2 && uniqueDates[0] < uniqueDates[1]) {
    const prodDisplay = formatChipDate(uniqueDates[0], useFullYear)
    const expireDisplay = formatChipDate(uniqueDates[1], useFullYear)
    chips.push({
      key: `pair:${uniqueDates[0]}:${uniqueDates[1]}`,
      action: 'pair',
      productionDate: uniqueDates[0],
      expireDate: uniqueDates[1],
      label: `采用 ${prodDisplay} 生产 · ${expireDisplay} 到期`,
      primary: true,
    })
  }

  uniqueDates.forEach((value) => {
    const display = formatChipDate(value, useFullYear)
    chips.push({
      key: `expire:${value}`,
      action: 'expire',
      value,
      label: `${display} 设为到期日`,
      primary: false,
    })
    chips.push({
      key: `production:${value}`,
      action: 'production',
      value,
      label: `${display} 设为生产日`,
      primary: false,
    })
  })

  return chips.slice(0, 5)
}

function toFieldSet(input) {
  if (!input) return new Set()
  if (input instanceof Set) return new Set(input)
  if (Array.isArray(input)) return new Set(input.filter(Boolean))
  if (typeof input === 'object') {
    return new Set(Object.keys(input).filter((key) => Boolean(input[key])))
  }
  return new Set()
}

function applyOcrCandidateToForm(currentForm, rawReview, options = {}) {
  const review = rawReview && rawReview.schemaVersion
    ? rawReview
    : sanitizeRecognitionCandidate(rawReview)
  const today = options.today || getTodayString()
  const hasPresetStorageLocation = options.hasPresetStorageLocation === true
  const manual = options.manualFields || {}
  const prevOcrFields = toFieldSet(options.ocrAppliedFields)
  const nextForm = { ...currentForm }
  const nextManual = { ...manual }
  const appliedParts = []
  const appliedFields = []
  const skippedFields = []
  const skippedLabels = []

  const markApplied = (field) => {
    if (field && !appliedFields.includes(field)) appliedFields.push(field)
  }

  const markSkipped = (field, label, changed = true) => {
    if (!skippedFields.includes(field)) skippedFields.push(field)
    if (changed && label && !skippedLabels.includes(label)) {
      skippedLabels.push(label)
    }
  }

  const isManualProtected = (field) =>
    Boolean(manual[field]) && !prevOcrFields.has(field)

  const existingName = String(currentForm.name || '').trim()
  if (review.fields.name.value) {
    const nameProtected =
      !prevOcrFields.has('name') && (Boolean(manual.name) || Boolean(existingName))
    if (nameProtected) {
      markSkipped('name', '品名', review.fields.name.value !== existingName)
    } else {
      nextForm.name = review.fields.name.value
      markApplied('name')
      appliedParts.push(`「${review.fields.name.value}」`)
    }
  }

  if (review.fields.category.value) {
    if (isManualProtected('category')) {
      markSkipped('category', '品类', review.fields.category.value !== currentForm.category)
    } else {
      nextForm.category = review.fields.category.value
      nextManual.category = true
      markApplied('category')
      appliedParts.push('品类')
    }
  }

  if (review.fields.storageLocation.value) {
    const normalizedLocation = normalizeStorageLocation(review.fields.storageLocation.value)
    const locationProtected =
      !prevOcrFields.has('storageLocation') &&
      (hasPresetStorageLocation || Boolean(manual.storageLocation))
    if (locationProtected) {
      markSkipped(
        'storageLocation',
        '分区',
        normalizedLocation !== normalizeStorageLocation(currentForm.storageLocation),
      )
    } else {
      nextForm.storageLocation = normalizedLocation
      nextManual.storageLocation = true
      markApplied('storageLocation')
      appliedParts.push('分区')
    }
  }

  if (review.fields.quantity.value) {
    if (isManualProtected('quantity')) {
      markSkipped(
        'quantity',
        '数量',
        !currentForm.quantityTracked ||
          Number(currentForm.quantity) !== Number(review.fields.quantity.value),
      )
    } else {
      nextForm.quantityTracked = true
      nextForm.quantity = review.fields.quantity.value
      markApplied('quantity')
      appliedParts.push(`数量 ×${review.fields.quantity.value}`)
    }
  }

  const scannedProd = review.dates.productionDate || ''
  const scannedExpire = review.dates.expireDate || ''
  const scannedShelfDays = review.fields.shelfLifeDays && review.fields.shelfLifeDays.value
    ? String(review.fields.shelfLifeDays.value)
    : ''

  const currentDateMode = options.dateMode || 'production'
  const dateModeProtected = isManualProtected('dateMode')
  const prodProtected = isManualProtected('productionDate')
  const shelfProtected = isManualProtected('shelfLifeDays')
  const expireProtected = isManualProtected('expireDate')
  let nextDateMode = currentDateMode
  let nextExpireModeDate = options.expireModeDate || ''
  let shelfDaysMissingProd = false
  let manualDateGroupConflictExpire = ''

  // 继承 Codex R11 规则并扩展「生产日 + 保质期天数」推算，严格区分用户真手填与上轮 OCR 填入：
  // 1) 明确有到期日且无冲突时，优先切到「直接选过期日」确保原样可见；
  //    但若用户已手填「生产日 + 保质期」且与扫出到期日不一致，绝不自动切模式覆盖手填保质期，改为胶囊供点选；
  // 2) 有生产日 + 保质期天数时，切到「生产日 + 保质期」自动推算到期日；
  // 3) 仅识别到保质期天数时，绝不偷偷补 today 伪造过期日，明确提示用户点选包装生产日期。
  if (scannedExpire && !review.dates.conflict) {
    const hasManualProdShelfGroup = Boolean(
      currentDateMode !== 'expire' &&
        prodProtected &&
        shelfProtected &&
        nextForm.productionDate &&
        nextForm.shelfLifeDays,
    )
    const manualComputedExpire = hasManualProdShelfGroup
      ? calculateExpireDate(nextForm.productionDate, nextForm.shelfLifeDays)
      : ''

    if (hasManualProdShelfGroup) {
      markSkipped('dateMode', '日期方式', false)
      markSkipped('expireDate', '过期日期', scannedExpire !== manualComputedExpire)
      if (scannedExpire !== manualComputedExpire) {
        manualDateGroupConflictExpire = scannedExpire
      }
    } else if (dateModeProtected && currentDateMode !== 'expire') {
      markSkipped('dateMode', '日期方式')
      markSkipped('expireDate', '过期日期', scannedExpire !== nextForm.expireDate)
      if (scannedProd) {
        if (prodProtected) {
          markSkipped('productionDate', '生产日期', scannedProd !== nextForm.productionDate)
        } else {
          nextForm.productionDate = scannedProd
          nextManual.productionDate = true
          markApplied('productionDate')
          appliedParts.push(`生产日 ${scannedProd}`)
        }
      }
      if (scannedShelfDays) {
        if (shelfProtected) {
          markSkipped('shelfLifeDays', '保质期', scannedShelfDays !== String(nextForm.shelfLifeDays || ''))
        } else {
          nextForm.shelfLifeDays = scannedShelfDays
          nextManual.shelfLifeDays = true
          markApplied('shelfLifeDays')
          appliedParts.push(`${scannedShelfDays}天保质期`)
        }
      }
      if (nextForm.productionDate && nextForm.shelfLifeDays) {
        const computed = calculateExpireDate(nextForm.productionDate, nextForm.shelfLifeDays)
        if (computed) {
          nextForm.expireDate = computed
          markApplied('expireDate')
        }
      }
    } else if (expireProtected) {
      markSkipped('expireDate', '过期日期', scannedExpire !== nextForm.expireDate)
      if (scannedProd && prodProtected) {
        markSkipped('productionDate', '生产日期', scannedProd !== nextForm.productionDate)
      }
    } else {
      if (nextDateMode !== 'expire') {
        nextDateMode = 'expire'
        markApplied('dateMode')
      }
      nextExpireModeDate = scannedExpire
      nextForm.expireDate = scannedExpire
      nextManual.expireDate = true
      markApplied('expireDate')
      if (scannedProd && scannedProd <= scannedExpire) {
        if (prodProtected) {
          markSkipped('productionDate', '生产日期', scannedProd !== nextForm.productionDate)
        } else {
          nextForm.productionDate = scannedProd
          nextManual.productionDate = true
          markApplied('productionDate')
        }
      }
      appliedParts.push(`到期日 ${scannedExpire}`)
    }
  } else if (scannedProd && (scannedShelfDays || nextForm.shelfLifeDays) && !review.dates.conflict) {
    const days = shelfProtected
      ? String(nextForm.shelfLifeDays || '')
      : (scannedShelfDays || String(nextForm.shelfLifeDays || ''))
    if (dateModeProtected && currentDateMode === 'expire') {
      markSkipped('dateMode', '日期方式')
      if (prodProtected) {
        markSkipped('productionDate', '生产日期', scannedProd !== nextForm.productionDate)
      }
      if (scannedShelfDays && shelfProtected) {
        markSkipped('shelfLifeDays', '保质期', scannedShelfDays !== String(nextForm.shelfLifeDays || ''))
      }
      const computed = calculateExpireDate(
        prodProtected ? nextForm.productionDate : scannedProd,
        days,
      )
      if (computed) {
        if (expireProtected) {
          markSkipped('expireDate', '过期日期', computed !== nextForm.expireDate)
        } else {
          nextExpireModeDate = computed
          nextForm.expireDate = computed
          nextManual.expireDate = true
          markApplied('expireDate')
          appliedParts.push(`到期日 ${computed}`)
        }
      }
    } else {
      const effectiveProd = prodProtected ? nextForm.productionDate : scannedProd
      if (prodProtected) {
        markSkipped('productionDate', '生产日期', scannedProd !== nextForm.productionDate)
      }
      if (scannedShelfDays && shelfProtected) {
        markSkipped('shelfLifeDays', '保质期', scannedShelfDays !== String(nextForm.shelfLifeDays || ''))
      }
      const computed = calculateExpireDate(effectiveProd, days)
      if (computed) {
        if (nextDateMode !== 'production') {
          nextDateMode = 'production'
          markApplied('dateMode')
        }
        if (!prodProtected) {
          nextForm.productionDate = scannedProd
          nextManual.productionDate = true
          markApplied('productionDate')
        }
        if (scannedShelfDays && !shelfProtected) {
          nextForm.shelfLifeDays = scannedShelfDays
          nextManual.shelfLifeDays = true
          markApplied('shelfLifeDays')
        }
        nextForm.expireDate = computed
        markApplied('expireDate')
        if (!prodProtected && (!shelfProtected || !scannedShelfDays)) {
          appliedParts.push(`生产日 ${scannedProd} 与 ${days}天保质期`)
        } else if (!prodProtected) {
          appliedParts.push(`生产日 ${scannedProd}`)
        } else if (scannedShelfDays && !shelfProtected) {
          appliedParts.push(`${scannedShelfDays}天保质期`)
        }
      }
    }
  } else if (scannedProd && !review.dates.conflict) {
    if (dateModeProtected && currentDateMode === 'expire') {
      markSkipped('dateMode', '日期方式')
      markSkipped('productionDate', '生产日期', scannedProd !== nextForm.productionDate)
    } else if (prodProtected) {
      markSkipped('productionDate', '生产日期', scannedProd !== nextForm.productionDate)
    } else {
      if (nextDateMode !== 'production') {
        nextDateMode = 'production'
        markApplied('dateMode')
      }
      nextForm.productionDate = scannedProd
      nextManual.productionDate = true
      markApplied('productionDate')
      if (nextForm.shelfLifeDays) {
        nextForm.expireDate = calculateExpireDate(scannedProd, nextForm.shelfLifeDays)
        markApplied('expireDate')
      }
      appliedParts.push(`生产日 ${scannedProd}`)
    }
  } else if (scannedShelfDays) {
    if (dateModeProtected && currentDateMode === 'expire') {
      markSkipped('dateMode', '日期方式')
      markSkipped('shelfLifeDays', '保质期', scannedShelfDays !== String(nextForm.shelfLifeDays || ''))
    } else if (shelfProtected) {
      markSkipped('shelfLifeDays', '保质期', scannedShelfDays !== String(nextForm.shelfLifeDays || ''))
    } else {
      if (nextDateMode !== 'production') {
        nextDateMode = 'production'
        markApplied('dateMode')
      }
      nextForm.shelfLifeDays = scannedShelfDays
      nextManual.shelfLifeDays = true
      markApplied('shelfLifeDays')
      const hasConfirmedProductionDate = Boolean(
        nextForm.productionDate &&
          (prodProtected ||
            (!prevOcrFields.has('productionDate') && nextForm.productionDate !== today)),
      )
      if (hasConfirmedProductionDate) {
        nextForm.expireDate = calculateExpireDate(nextForm.productionDate, scannedShelfDays)
        markApplied('expireDate')
      } else {
        if (nextForm.productionDate !== '') {
          nextForm.productionDate = ''
          markApplied('productionDate')
        }
        if (nextForm.expireDate !== '') {
          nextForm.expireDate = ''
          markApplied('expireDate')
        }
        shelfDaysMissingProd = true
      }
      appliedParts.push(`${scannedShelfDays}天保质期`)
    }
  }

  const needsDateDisambiguation = Boolean(
    review.dates.conflict || (!scannedExpire && !scannedProd),
  )
  let ocrDateChips = needsDateDisambiguation ? buildOcrDateChips(review, { today }) : []
  if (manualDateGroupConflictExpire) {
    const currentYear = String(today).slice(0, 4)
    const useFullYear = String(manualDateGroupConflictExpire).slice(0, 4) !== currentYear
    const display = formatChipDate(manualDateGroupConflictExpire, useFullYear)
    ocrDateChips = [
      {
        key: `expire:${manualDateGroupConflictExpire}`,
        action: 'expire',
        value: manualDateGroupConflictExpire,
        label: `改用 ${display} 设为到期日`,
        primary: false,
      },
    ]
  }
  const skippedNote = skippedLabels.length ? `已保留手填的${skippedLabels.join('、')}` : ''
  let bannerTone = 'ok'
  let bannerText = ''

  if (manualDateGroupConflictExpire) {
    bannerTone = 'warn'
    const prefix = appliedParts.length ? `已预填${appliedParts.join('、')}；` : ''
    bannerText = `${prefix}已保留你手填的生产日与保质期，若需改用扫描到的到期日 ${manualDateGroupConflictExpire}，请点选下方候选`
  } else if (appliedParts.length === 0 && ocrDateChips.length === 0) {
    if (skippedNote) {
      bannerTone = 'ok'
      bannerText = `${skippedNote}，未覆盖原有输入`
    } else {
      bannerTone = 'warn'
      bannerText = '未识别到清晰品名或日期，可换角度重拍或直接手填'
    }
  } else if (shelfDaysMissingProd) {
    bannerTone = 'warn'
    const otherApplied = appliedParts.filter((part) => part !== `${scannedShelfDays}天保质期`)
    const prefix = otherApplied.length ? `已预填${otherApplied.join('、')}；` : ''
    const suffix = skippedNote ? `（${skippedNote}）` : ''
    bannerText = `${prefix}已识别保质期 ${scannedShelfDays} 天，请点选包装上的生产日期${suffix}`
  } else if (review.dates.conflict || (ocrDateChips.length > 0 && !scannedExpire && !scannedProd)) {
    bannerTone = 'warn'
    const suffix = skippedNote ? `（${skippedNote}）` : ''
    bannerText = appliedParts.length
      ? `已预填${appliedParts.join('、')}；检测到待确认日期，请点选下方日期候选${suffix}`
      : `检测到包装日期，请在下方点选它是生产日还是过期日${suffix}`
  } else {
    bannerTone = review.attentionLevel === 'warning' && !scannedExpire && !scannedProd ? 'warn' : 'ok'
    bannerText = `已从包装预填${appliedParts.join('、')}${skippedNote ? `；${skippedNote}` : ''}，请核对无误后保存`
  }

  return {
    form: {
      ...nextForm,
      source: appliedParts.length > 0 ? 'photo' : nextForm.source,
    },
    manualFields: nextManual,
    dateMode: nextDateMode,
    expireModeDate: nextExpireModeDate,
    ocrDateChips,
    appliedFields,
    skippedFields,
    awaitingProductionDate: shelfDaysMissingProd,
    ocrBanner: {
      tone: bannerTone,
      text: bannerText,
    },
  }
}

module.exports = {
  applyOcrCandidateToForm,
  buildOcrDateChips,
  classifySelectionError,
  normalizeSelectedMedia,
}
