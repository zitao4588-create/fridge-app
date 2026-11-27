const { getDaysUntil } = require('./date')

function getItemBucket(item = {}) {
  const days = getDaysUntil(item.expireDate)

  if (days < 0) return 'overdue'
  if (days <= 3) return 'expiring'
  return 'normal'
}

function clampScore(value) {
  return Math.max(0, Math.min(99, Math.round(value)))
}

function getMealRadarLevelClass(score) {
  if (score >= 80) return 'high'
  if (score >= 50) return 'medium'
  return 'low'
}

function getTimeContext(now = new Date()) {
  const hour = now.getHours()

  if (hour >= 5 && hour < 10) {
    return { period: 'morning', shortText: '早上', timeText: '早上先看一眼' }
  }
  if (hour >= 10 && hour < 14) {
    return { period: 'noon', shortText: '午饭前', timeText: '午饭前先安排' }
  }
  if (hour >= 14 && hour < 18) {
    return { period: 'afternoon', shortText: '傍晚', timeText: '傍晚先定下来' }
  }
  if (hour >= 18 && hour < 23) {
    return { period: 'evening', shortText: '晚饭前', timeText: '晚饭前优先处理' }
  }
  return { period: 'night', shortText: '明早', timeText: '明早优先处理' }
}

function sortByExpireDate(items) {
  return items.slice().sort((left, right) => {
    const leftDate = left.expireDate || ''
    const rightDate = right.expireDate || ''

    if (leftDate !== rightDate) {
      return leftDate.localeCompare(rightDate)
    }

    return String(left.name || '').localeCompare(String(right.name || ''))
  })
}

function buildStatusCopy(radar, timeContext) {
  if (radar.overdueCount > 0) {
    return {
      statusText: `已过期 ${radar.overdueCount} 样`,
      levelTitle: `${timeContext.shortText}先确认过期食材`,
      priorityTitle: '先处理过期食材',
      priorityEmptyText: '暂无过期风险。',
    }
  }

  if (radar.expiringCount > 0) {
    return {
      statusText: `临期 ${radar.expiringCount} 样`,
      levelTitle: `${timeContext.shortText}优先安排临期食材`,
      priorityTitle: '优先用掉这些临期食材',
      priorityEmptyText: '暂无临期压力。',
    }
  }

  if (radar.usableCount > 0) {
    if (radar.levelClass === 'high') {
      return {
        statusText: '库存稳定',
        levelTitle: `${timeContext.shortText}库存状态稳定`,
        priorityTitle: '优先关注',
        priorityEmptyText: '暂无临期压力，可以按心情安排一顿。',
      }
    }
    if (radar.levelClass === 'medium') {
      return {
        statusText: '库存尚可',
        levelTitle: `${timeContext.shortText}库存尚可，顺手补 1–2 样`,
        priorityTitle: '优先关注',
        priorityEmptyText: '暂无临期压力，补 1–2 样常吃食材更从容。',
      }
    }
    return {
      statusText: '库存偏少',
      levelTitle: `${timeContext.shortText}库存偏少，顺手补几样`,
      priorityTitle: '优先关注',
      priorityEmptyText: '暂无临期压力，顺手补几样常吃的吧。',
    }
  }

  if (radar.hasOnlyUnknownDates) {
    return {
      statusText: '有食材缺少到期日',
      levelTitle: '先补充到期日期',
      priorityTitle: '优先关注',
      priorityEmptyText: '补齐到期日后，小雷达会为你计算开饭指数。',
    }
  }

  return {
    statusText: '还没有库存',
    levelTitle: '先放进几样常吃的',
    priorityTitle: '优先关注',
    priorityEmptyText: '录入第一批食材后，小雷达会帮你排序。',
  }
}

function buildMealRadar(items = [], options = {}) {
  const timeContext = getTimeContext(options.now || new Date())
  const validItems = items
    .filter((item) => item && !Number.isNaN(getDaysUntil(item.expireDate)))
    .map((item) => ({
      ...item,
      bucket: getItemBucket(item),
    }))
  const unknownCount = items.length - validItems.length
  const hasOnlyUnknownDates = items.length > 0 && validItems.length === 0
  const usable = validItems.filter((item) => item.bucket !== 'overdue')
  const expiringItems = sortByExpireDate(
    validItems.filter((item) => item.bucket === 'expiring'),
  )
  const overdueItems = sortByExpireDate(
    validItems.filter((item) => item.bucket === 'overdue'),
  )
  const usableCount = usable.length
  const expiringCount = expiringItems.length
  const overdueCount = overdueItems.length
  const hasOverdue = overdueCount > 0
  const categoryCount = new Set(
    usable.map((item) => item.category).filter(Boolean),
  ).size

  const inventoryScore = Math.min(usableCount / 8, 1) * 45
  const diversityScore = Math.min(categoryCount / 4, 1) * 25
  const expiryValueScore =
    usableCount === 0
      ? 0
      : expiringCount > 0
        ? Math.min(expiringCount * 5, 15)
        : 15
  const overduePenalty = Math.min(overdueCount * 10, 30)
  const rawScore = inventoryScore + diversityScore + expiryValueScore - overduePenalty
  const score = clampScore(hasOverdue ? Math.min(rawScore, 49) : rawScore)
  const levelClass = getMealRadarLevelClass(score)
  const statusCopy = buildStatusCopy(
    {
      usableCount,
      expiringCount,
      overdueCount,
      score,
      levelClass,
      hasOnlyUnknownDates,
    },
    timeContext,
  )
  const prioritySource = hasOverdue
    ? overdueItems.slice(0, 3)
    : expiringItems.slice(0, 3)
  const priorityItems = prioritySource.map((item) => ({
    _id: item._id,
    name: item.name,
    expireDate: item.expireDate,
    storageLocation: item.storageLocation,
    bucket: item.bucket,
  }))

  const verdictClass = levelClass
  const lowRangeText = hasOverdue
    ? '低 0–49 · 先处理过期食材'
    : hasOnlyUnknownDates
      ? '先补充到期日期后再计算指数'
      : '低 0–49 · 建议优先消化或补货'

  return {
    score,
    levelClass,
    verdictClass,
    hasOverdue,
    hasOnlyUnknownDates,
    lowRangeText,
    unknownCount,
    ...statusCopy,
    period: timeContext.period,
    shortText: timeContext.shortText,
    timeText: timeContext.timeText,
    usableCount,
    expiringCount,
    overdueCount,
    overdueItems,
    priorityItems,
  }
}

function buildHomeRadar(items = [], options = {}) {
  const radar = buildMealRadar(items, options)
  const priorityNames = radar.priorityItems.map((item) => item.name).filter(Boolean)
  const overdueNames = radar.overdueItems.slice(0, 2).map((item) => item.name).filter(Boolean)

  if (radar.overdueCount > 0) {
    return {
      ...radar,
      levelClass: radar.levelClass,
      title: `${radar.shortText}先处理过期风险`,
      actionText: overdueNames.length ? overdueNames.join('、') : '查看已过期清单',
    }
  }

  if (priorityNames.length > 0) {
    return {
      ...radar,
      levelClass: radar.levelClass,
      title: `${radar.shortText}优先安排临期食材`,
      actionText: priorityNames.join('、'),
    }
  }

  if (radar.usableCount > 0) {
    if (radar.levelClass === 'high') {
      return {
        ...radar,
        levelClass: radar.levelClass,
        title: `${radar.shortText}库存稳定，放心开饭`,
        actionText: '暂无临期压力',
      }
    }
    if (radar.levelClass === 'medium') {
      return {
        ...radar,
        levelClass: radar.levelClass,
        title: `${radar.shortText}库存尚可，顺手补 1–2 样`,
        actionText: `当前有 ${radar.usableCount} 样可用食材`,
      }
    }
    return {
      ...radar,
      levelClass: radar.levelClass,
      title: `${radar.shortText}库存偏少，顺手补几样`,
      actionText: `当前有 ${radar.usableCount} 样可用食材`,
    }
  }

  if (radar.hasOnlyUnknownDates) {
    return {
      ...radar,
      levelClass: radar.levelClass,
      title: '有食材缺少到期日',
      actionText: '先补充到期日期',
    }
  }

  return {
    ...radar,
    levelClass: 'high',
    title: '先放进几样常吃的',
    actionText: '从牛奶、鸡蛋、蔬菜开始',
  }
}

module.exports = {
  buildHomeRadar,
  buildMealRadar,
  getTimeContext,
  getItemBucket,
}
