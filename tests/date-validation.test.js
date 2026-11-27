const test = require('node:test')
const assert = require('node:assert/strict')

const dates = require('../utils/date')
const { getExpiryStatus } = require('../utils/status')
const { buildHomeRadar, buildMealRadar, getItemBucket } = require('../utils/mealRadar')

test('parseDate 拒绝不存在的日期，不再进位', () => {
  assert.equal(dates.parseDate('2026-02-31'), null)
  assert.equal(dates.parseDate('2026-13-01'), null)
  assert.equal(dates.parseDate('2026-00-10'), null)
  assert.equal(dates.parseDate('2025-02-29'), null)
  assert.equal(dates.toDateString(dates.parseDate('2028-02-29')), '2028-02-29')
  assert.equal(dates.isValidDateString('2026-02-31'), false)
  assert.equal(dates.isValidDateString('2026-02-28'), true)
})

test('parseDate 对空值、非字符串、格式不规范的旧数据返回 null 而不是抛错', () => {
  for (const value of ['', '   ', null, undefined, 0, 1767225600000, {}, '2026/01/05', 'abc', '2026-01', '2026-01-05T00:00:00Z']) {
    assert.equal(dates.parseDate(value), null, `value=${String(value)}`)
  }
  // 历史数据可能是未补零的日期，仍可解析
  assert.equal(dates.toDateString(dates.parseDate('2026-1-5')), '2026-01-05')
  assert.equal(dates.toDateString(dates.parseDate(' 2026-01-05 ')), '2026-01-05')
})

test('空日期 / 无效日期不算今天到期', () => {
  assert.ok(Number.isNaN(dates.getDaysUntil('')))
  assert.ok(Number.isNaN(dates.getDaysUntil(undefined)))
  assert.ok(Number.isNaN(dates.getDaysUntil('2026-02-31')))
  assert.equal(dates.getDaysUntil(dates.getTodayString()), 0)
})

test('getExpiryStatus 对旧数据安全降级且提供精确 badgeText', () => {
  for (const value of ['', undefined, null, '2026-02-31', 'bad']) {
    const status = getExpiryStatus(value)
    assert.equal(status.key, 'unknown')
    assert.equal(status.label, '日期待补')
    assert.equal(status.badgeText, '日期待补')
    assert.notEqual(status.hint, '今天到期')
    assert.equal(typeof status.className, 'string')
  }
  const todayStatus = getExpiryStatus(dates.getTodayString())
  assert.equal(todayStatus.hint, '今天到期')
  assert.equal(todayStatus.badgeText, '今天到期')

  const overdueStatus = getExpiryStatus(dates.addDays(dates.getTodayString(), -2))
  assert.equal(overdueStatus.key, 'overdue')
  assert.equal(overdueStatus.badgeText, '已过期 2 天')

  assert.equal(getExpiryStatus(dates.addDays(dates.getTodayString(), 1)).badgeText, '剩 1 天')
  assert.equal(getExpiryStatus(dates.addDays(dates.getTodayString(), 3)).badgeText, '剩 3 天')
  assert.equal(getExpiryStatus(dates.addDays(dates.getTodayString(), 10)).badgeText, '剩 10 天')
})

test('mealRadar 分桶不会把空日期算成临期', () => {
  assert.equal(getItemBucket({ expireDate: '' }), 'normal')
  assert.equal(getItemBucket({}), 'normal')
  assert.equal(getItemBucket({ expireDate: dates.getTodayString() }), 'expiring')
})

test('mealRadar 过滤无效日期、消除明早/今日时间矛盾并统一首页与日历档位结论', () => {
  const today = dates.getTodayString()
  const night = new Date('2026-11-26T23:30:00')

  // 真空库：0 分，引导放食材
  const emptyRadar = buildMealRadar([], { now: night })
  assert.equal(emptyRadar.score, 0)
  assert.equal(emptyRadar.statusText, '还没有库存')
  assert.equal(emptyRadar.hasOnlyUnknownDates, false)

  // 仅有无效/空日期食材：不误报「还没有库存」，改为补齐到期日引导
  const invalidOnlyItems = [
    { _id: 'bad-1', name: '旧数据', category: '其他', expireDate: '', storageLocation: '冷藏' },
  ]
  const invalidOnly = buildMealRadar(invalidOnlyItems, { now: night })
  const invalidHome = buildHomeRadar(invalidOnlyItems, { now: night })
  assert.equal(invalidOnly.usableCount, 0)
  assert.equal(invalidOnly.expiringCount, 0)
  assert.equal(invalidOnly.overdueCount, 0)
  assert.equal(invalidOnly.unknownCount, 1)
  assert.equal(invalidOnly.hasOnlyUnknownDates, true)
  assert.equal(invalidOnly.statusText, '有食材缺少到期日')
  assert.equal(invalidOnly.levelTitle, '先补充到期日期')
  assert.equal(invalidOnly.priorityTitle, '优先关注')
  assert.equal(invalidHome.title, '有食材缺少到期日')
  assert.equal(invalidHome.actionText, '先补充到期日期')
  assert.equal(invalidHome.levelClass, invalidOnly.levelClass)

  // 8 件 4 类健康库存（无临期无过期）：稳定 >= 80（high），首页与日历档位完全一致
  const categories = ['蔬菜', '水果', '乳制品', '肉类']
  const abundantFresh = Array.from({ length: 8 }, (_, idx) => ({
    _id: `fresh-${idx}`,
    name: `食材${idx}`,
    category: categories[idx % categories.length],
    expireDate: dates.addDays(today, 12),
    storageLocation: '冷藏',
  }))
  const calendarHigh = buildMealRadar(abundantFresh, { now: night })
  const homeHigh = buildHomeRadar(abundantFresh, { now: night })
  assert.ok(calendarHigh.score >= 80, `期望 >= 80，实际 ${calendarHigh.score}`)
  assert.equal(calendarHigh.levelClass, 'high')
  assert.equal(calendarHigh.verdictClass, 'high')
  assert.equal(homeHigh.levelClass, 'high')

  // 5 件 2 类健康库存（中档 50..79）：首页与日历共享 medium 档位
  const mediumFresh = Array.from({ length: 5 }, (_, idx) => ({
    _id: `med-${idx}`,
    name: `中档食材${idx}`,
    category: idx % 2 === 0 ? '蔬菜' : '水果',
    expireDate: dates.addDays(today, 10),
    storageLocation: '冷藏',
  }))
  const calendarMed = buildMealRadar(mediumFresh, { now: night })
  const homeMed = buildHomeRadar(mediumFresh, { now: night })
  assert.ok(calendarMed.score >= 50 && calendarMed.score < 80)
  assert.equal(calendarMed.levelClass, 'medium')
  assert.equal(calendarMed.verdictClass, 'medium')
  assert.equal(homeMed.levelClass, 'medium')

  // 1 样正常可用食材（低分 < 50、无过期/临期）：首页与日历共享 low 档位，日历不误报「先处理风险」
  const singleFresh = [
    { _id: 'apple', name: '苹果', category: '水果', expireDate: dates.addDays(today, 10), storageLocation: '冷藏' },
  ]
  const calendarSingle = buildMealRadar(singleFresh, { now: night })
  const homeSingle = buildHomeRadar(singleFresh, { now: night })
  assert.ok(calendarSingle.score < 50)
  assert.equal(calendarSingle.levelClass, 'low')
  assert.equal(calendarSingle.verdictClass, 'low')
  assert.equal(calendarSingle.hasOverdue, false)
  assert.equal(calendarSingle.priorityTitle, '优先关注')
  assert.doesNotMatch(calendarSingle.lowRangeText, /先处理风险|先处理过期/)
  assert.equal(homeSingle.levelClass, calendarSingle.levelClass)
  assert.equal(homeSingle.title, '明早库存偏少，顺手补几样')
  assert.equal(homeSingle.actionText, '当前有 1 样可用食材')

  // 临期食材：夜间时段不再出现「今日优先用掉」，priorityItems 保留完整字段
  const expiringItem = {
    _id: 'milk',
    name: '牛奶',
    category: '乳制品',
    expireDate: dates.addDays(today, 1),
    storageLocation: '冷藏',
  }
  const expRadar = buildMealRadar([expiringItem], { now: night })
  assert.equal(expRadar.priorityTitle, '优先用掉这些临期食材')
  assert.deepEqual(expRadar.priorityItems, [
    {
      _id: 'milk',
      name: '牛奶',
      expireDate: expiringItem.expireDate,
      storageLocation: '冷藏',
      bucket: 'expiring',
    },
  ])

  // 过期食材：priorityTitle 为「先处理过期食材」，hasOverdue 为 true，分数/档位锁定 low
  const overdueItem = {
    _id: 'old-milk',
    name: '过期牛奶',
    category: '乳制品',
    expireDate: dates.addDays(today, -1),
    storageLocation: '冷藏',
  }
  const overdueRadar = buildMealRadar([overdueItem], { now: night })
  const overdueHome = buildHomeRadar([overdueItem], { now: night })
  assert.equal(overdueRadar.priorityTitle, '先处理过期食材')
  assert.equal(overdueRadar.hasOverdue, true)
  assert.equal(overdueRadar.levelClass, 'low')
  assert.equal(overdueHome.levelClass, 'low')
  assert.match(overdueRadar.lowRangeText, /先处理过期食材/)
  assert.equal(overdueRadar.priorityItems[0].bucket, 'overdue')
})

test('formatDate / addDays / calculateExpireDate 对无效输入返回空串', () => {
  assert.equal(dates.formatDate('2026-02-31'), '')
  assert.equal(dates.formatDate(''), '')
  assert.equal(dates.addDays('2026-02-31', 1), '')
  assert.equal(dates.addDays('2026-02-28', 1), '2026-03-01')
  assert.equal(dates.calculateExpireDate('2026-01-01', ''), '')
  assert.equal(dates.calculateExpireDate('2026-01-01', '0'), '')
  assert.equal(dates.calculateExpireDate('2026-01-01', '1.5'), '')
  assert.equal(dates.calculateExpireDate('2026-01-01', 'abc'), '')
  assert.equal(dates.calculateExpireDate('', '7'), '')
  assert.equal(dates.calculateExpireDate('2026-02-31', '7'), '')
  assert.equal(dates.calculateExpireDate('2026-01-01', '7'), '2026-01-08')
  assert.equal(dates.calculateExpireDate('2026-01-01', 7), '2026-01-08')
})
