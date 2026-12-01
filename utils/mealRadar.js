const { getDaysUntil } = require('./date')

function getItemBucket(item = {}) {
  const days = getDaysUntil(item.expireDate)
  return days < 0 ? 'overdue' : days <= 3 ? 'expiring' : 'normal'
}

const getMealRadarLevelClass = (score) => (score >= 80 ? 'high' : score >= 50 ? 'medium' : 'low')

function getTimeContext(now = new Date()) {
  const h = now.getHours()
  if (h >= 5 && h < 10) return { period: 'morning', shortText: '早上', timeText: '早上先看一眼' }
  if (h >= 10 && h < 14) return { period: 'noon', shortText: '午饭前', timeText: '午饭前先安排' }
  if (h >= 14 && h < 18) return { period: 'afternoon', shortText: '傍晚', timeText: '傍晚先定下来' }
  if (h >= 18 && h < 23) return { period: 'evening', shortText: '晚饭前', timeText: '晚饭前优先处理' }
  return { period: 'night', shortText: '明早', timeText: '明早优先处理' }
}

const sortByExpireDate = (items) =>
  items.slice().sort((a, b) =>
    (a.expireDate || '') !== (b.expireDate || '')
      ? (a.expireDate || '').localeCompare(b.expireDate || '')
      : String(a.name || '').localeCompare(String(b.name || '')),
  )

function buildStatusCopy({ overdueCount, expiringCount, usableCount, levelClass, hasOnlyUnknownDates }, { shortText }) {
  if (overdueCount > 0) {
    return { statusText: `已过期 ${overdueCount} 样`, levelTitle: `${shortText}先确认过期食材`, priorityTitle: '先处理过期食材', priorityEmptyText: '暂无过期风险。' }
  }
  if (expiringCount > 0) {
    return { statusText: `临期 ${expiringCount} 样`, levelTitle: `${shortText}优先安排临期食材`, priorityTitle: '优先用掉这些临期食材', priorityEmptyText: '暂无临期压力。' }
  }
  if (usableCount > 0) {
    const byLevel = {
      high: ['库存稳定', `${shortText}库存状态稳定`, '暂无临期压力，可以按心情安排一顿。'],
      medium: ['库存尚可', `${shortText}库存尚可，顺手补 1–2 样`, '暂无临期压力，补 1–2 样常吃食材更从容。'],
      low: ['库存偏少', `${shortText}库存偏少，顺手补几样`, '暂无临期压力，顺手补几样常吃的吧。'],
    }[levelClass]
    return { statusText: byLevel[0], levelTitle: byLevel[1], priorityTitle: '优先关注', priorityEmptyText: byLevel[2] }
  }
  return hasOnlyUnknownDates
    ? { statusText: '有食材缺少到期日', levelTitle: '先补充到期日期', priorityTitle: '优先关注', priorityEmptyText: '补齐到期日后，小雷达会为你计算开饭指数。' }
    : { statusText: '还没有库存', levelTitle: '先放进几样常吃的', priorityTitle: '优先关注', priorityEmptyText: '录入第一批食材后，小雷达会帮你排序。' }
}

function buildMealRadar(items = [], options = {}) {
  const tc = getTimeContext(options.now || new Date())
  const validItems = items
    .filter((i) => i && !Number.isNaN(getDaysUntil(i.expireDate)))
    .map((i) => ({ ...i, bucket: getItemBucket(i) }))
  const hasOnlyUnknownDates = items.length > 0 && validItems.length === 0
  const usable = validItems.filter((i) => i.bucket !== 'overdue')
  const expiringItems = sortByExpireDate(validItems.filter((i) => i.bucket === 'expiring'))
  const overdueItems = sortByExpireDate(validItems.filter((i) => i.bucket === 'overdue'))
  const [usableCount, expiringCount, overdueCount] = [usable.length, expiringItems.length, overdueItems.length]
  const hasOverdue = overdueCount > 0
  const categoryCount = new Set(usable.map((i) => i.category).filter(Boolean)).size

  const rawScore =
    Math.min(usableCount / 8, 1) * 45 +
    Math.min(categoryCount / 4, 1) * 25 +
    (usableCount === 0 ? 0 : expiringCount > 0 ? Math.min(expiringCount * 5, 15) : 15) -
    Math.min(overdueCount * 10, 30)
  const score = Math.max(0, Math.min(99, Math.round(hasOverdue ? Math.min(rawScore, 49) : rawScore)))
  const levelClass = getMealRadarLevelClass(score)
  const priorityItems = (hasOverdue ? overdueItems : expiringItems).slice(0, 3).map(({ _id, name, expireDate, storageLocation, bucket }) => ({
    _id, name, expireDate, storageLocation, bucket,
  }))

  return {
    score,
    levelClass,
    verdictClass: levelClass,
    hasOverdue,
    hasOnlyUnknownDates,
    lowRangeText: hasOverdue
      ? '低 0–49 · 先处理过期食材'
      : hasOnlyUnknownDates ? '先补充到期日期后再计算指数' : '低 0–49 · 建议优先消化或补货',
    unknownCount: items.length - validItems.length,
    ...buildStatusCopy({ usableCount, expiringCount, overdueCount, levelClass, hasOnlyUnknownDates }, tc),
    ...tc,
    usableCount,
    expiringCount,
    overdueCount,
    overdueItems,
    priorityItems,
  }
}

function buildHomeRadar(items = [], options = {}) {
  const radar = buildMealRadar(items, options)
  const priorityNames = radar.priorityItems.map((i) => i.name).filter(Boolean)
  const overdueNames = radar.overdueItems.slice(0, 2).map((i) => i.name).filter(Boolean)

  if (radar.overdueCount > 0) {
    return { ...radar, title: `${radar.shortText}先处理过期风险`, actionText: overdueNames.length ? overdueNames.join('、') : '查看已过期清单' }
  }
  if (priorityNames.length > 0) {
    return { ...radar, title: `${radar.shortText}优先安排临期食材`, actionText: priorityNames.join('、') }
  }
  if (radar.usableCount > 0) {
    const copy = {
      high: [`${radar.shortText}库存稳定，放心开饭`, '暂无临期压力'],
      medium: [`${radar.shortText}库存尚可，顺手补 1–2 样`, `当前有 ${radar.usableCount} 样可用食材`],
      low: [`${radar.shortText}库存偏少，顺手补几样`, `当前有 ${radar.usableCount} 样可用食材`],
    }[radar.levelClass]
    return { ...radar, title: copy[0], actionText: copy[1] }
  }
  return radar.hasOnlyUnknownDates
    ? { ...radar, title: '有食材缺少到期日', actionText: '先补充到期日期' }
    : { ...radar, levelClass: 'high', title: '先放进几样常吃的', actionText: '从牛奶、鸡蛋、蔬菜开始' }
}

module.exports = { buildHomeRadar, buildMealRadar, getTimeContext, getItemBucket }
