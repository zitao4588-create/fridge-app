const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { performance } = require('node:perf_hooks')
const { ROOT, createPage, dsEvt, flushImmediate, readFile } = require('./helpers/mpHarness')

const WXSS_FILES = [
  'styles/tokens.wxss', 'app.wxss', 'custom-tab-bar/index.wxss', 'pages/index/index.wxss',
  'pages/calendar/calendar.wxss', 'pages/recipes/recipes.wxss', 'pages/family/family.wxss',
  'pages/about/about.wxss', 'pages/features/features.wxss', 'pages/privacy/privacy.wxss',
  'pages/data-management/data-management.wxss', 'pkg-add/item-form/item-form.wxss',
]
const WXML_FILES = [
  'custom-tab-bar/index.wxml', 'pages/index/index.wxml', 'pages/calendar/calendar.wxml',
  'pages/recipes/recipes.wxml', 'pages/family/family.wxml', 'pages/about/about.wxml',
  'pages/features/features.wxml', 'pages/privacy/privacy.wxml',
  'pages/data-management/data-management.wxml', 'pkg-add/item-form/item-form.wxml',
]

const srgbToLinear = (c) => { const s = c / 255; return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4 }
function luminance(hex) {
  const clean = hex.replace('#', '')
  return 0.2126 * srgbToLinear(parseInt(clean.slice(0, 2), 16))
    + 0.7152 * srgbToLinear(parseInt(clean.slice(2, 4), 16))
    + 0.0722 * srgbToLinear(parseInt(clean.slice(4, 6), 16))
}
const contrastRatio = (fg, bg) => {
  const [l1, l2] = [luminance(fg), luminance(bg)]
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}
const mockTrayQuery = () => {
  const q = { select: () => q, boundingClientRect: (cb) => { q.cb = cb; return q }, exec: () => q.cb({ left: 100, right: 260, top: 560, bottom: 680 }) }
  return q
}

test('gemini-frontend-design：严格 3 档正文字号令牌、零深色冗余代码、零 transition:all、去装饰贴纸', () => {
  const appJson = JSON.parse(readFile('app.json'))
  assert.equal(Boolean(appJson.darkmode), false)
  assert.equal(Boolean(appJson.themeLocation), false)
  assert.equal(fs.existsSync(path.join(ROOT, 'theme.json')), false)

  for (const file of WXSS_FILES) {
    const css = readFile(file)
    assert.doesNotMatch(css, /transition\s*:\s*all\b/i, `${file} 禁止使用 transition: all`)
    assert.doesNotMatch(css, /prefers-color-scheme\s*:\s*dark/i, `${file} 不得残留深色模式冗余样式`)
    if (file !== 'styles/tokens.wxss') {
      assert.doesNotMatch(css, /font-size\s*:\s*(?!\s)(?!var\(--(?:fs-|tab-fs\)))/, `${file} 存在未走字号令牌的硬编码字号`)
      if (file !== 'custom-tab-bar/index.wxss') assert.doesNotMatch(css, /cubic-bezier\(/, `${file} 应复用 tokens.wxss 的统一曲线变量`)
    }
  }
  for (const file of WXML_FILES) {
    const wxml = readFile(file)
    assert.doesNotMatch(wxml, /sparkle\.png|leaf\.png/)
    assert.doesNotMatch(wxml, /hero-kicker|family-kicker|coming-badge/)
  }
})

test('浅色对比度、v2 小按钮防拉宽、宽窄屏自适应与减少动态效果全量达标', () => {
  assert.equal(JSON.parse(readFile('app.json')).resizable, true)
  const [tokens, appWxss, indexWxss, tabWxss, calWxss, formWxss, indexWxml, calWxml, calJs] = [
    'styles/tokens.wxss', 'app.wxss', 'pages/index/index.wxss', 'custom-tab-bar/index.wxss',
    'pages/calendar/calendar.wxss', 'pkg-add/item-form/item-form.wxss',
    'pages/index/index.wxml', 'pages/calendar/calendar.wxml', 'pages/calendar/calendar.js',
  ].map(readFile)

  for (const [src, pat] of [
    [tokens, /@media\s*\(prefers-reduced-motion:\s*reduce\)/],
    [tokens, /@media\s*\(min-width:\s*600px\)/],
    [appWxss, /@media\s*\(min-width:\s*600px\)[\s\S]*?\.page\s*\{[\s\S]*?max-width:\s*680px/],
    [appWxss, /\.collapse-grid\s*\{[\s\S]*?visibility:\s*hidden/],
    [appWxss, /\.notice\s*\{[\s\S]*?width:\s*fit-content/],
    [indexWxss, /\.search-input\s*\{[\s\S]*?width:\s*100%/],
    [calWxss, /\.range-item\.high\.on/],
    [calWxss, /\.range-item\.medium\.on/],
    [calWxss, /\.range-item\.low\.on/],
    [calWxss, /@media\s*\(min-width:\s*600px\)[\s\S]*?\.orbit-one\s*\{\s*width:\s*122px/],
    [tabWxss, /--tab-bg:\s*#fffef8/],
    [tabWxss, /@media\s*\(min-width:\s*600px\)[\s\S]*?--tab-fs:\s*12px/],
    [formWxss, /\.native-button-small\s*\{[\s\S]*?width:\s*auto\s*!important/],
    [indexWxml, /inventoryView\.key !== 'refreshing'/],
    [indexWxml, /wx:if="\{\{inventoryHasSnapshot\}\}"[\s\S]*?class="family-entry/],
    [indexWxml, /class="zone-empty[\s\S]*?bindtap="handleZoneAdd"/],
    [indexWxml, /class="refresh-hint"/],
    [indexWxml, /bindscroll="handleListPanelScroll"/],
    [calWxml, /inventoryView\.key !== 'refreshing'/],
    [calWxml, /class="refresh-hint"/],
    [calWxml, /bindscroll="handleListPanelScroll"/],
    [calWxml, /radar\.hasOnlyUnknownDates/],
    [calWxml, /这些食材还没有填到期日，补上日期后会自动计算提醒与开饭指数/],
    [calWxml, /wx:if="\{\{showBackToToday\}\}"/],
    [calWxml, /class="cal-empty-card/],
    [calWxml, /bindtap="handlePriorityItemTap"/],
  ]) assert.match(src, pat)

  assert.doesNotMatch(calJs, /\brenderCalendar\s*\(/)
  assert.doesNotMatch(calJs, /\bupdateSelectedItems\s*\(/)

  for (const [fg, bg, min] of [
    ['#253730', '#ffffff', 10], ['#56665d', '#fff6e8', 4.5], ['#6b7871', '#fffdf8', 4.5],
    ['#cc7b10', '#fffdf8', 3.0], ['#087a49', '#eaf8ee', 4.5], ['#9a5a0e', '#fff5dc', 4.5],
    ['#b3392f', '#ffece6', 4.5], ['#ffffff', '#087a49', 4.5],
  ]) assert.ok(contrastRatio(fg, bg) >= min)
})

test('并发与手势安全：用掉+删除双向顺序均不死锁不丢删不冲掉撤销，touchcancel 悬停餐盘不误扣', async () => {
  let serverItems = [
    { _id: 'milk', name: '牛奶', category: '乳制品', storageLocation: '冷藏', expireDate: '2028-06-01', quantityTracked: true, quantity: 3 },
    { _id: 'egg', name: '鸡蛋', category: '蛋', storageLocation: '冷藏', expireDate: '2028-06-02', quantityTracked: false, quantity: 1 },
  ]
  let pendingConsume
  let pendingDelete
  const toasts = []
  const snapshot = async () => ({ items: JSON.parse(JSON.stringify(serverItems)), source: 'cloud', permissionState: 'personal' })
  const page = createPage('pages/index/index.js', {
    requireMap: {
      '../../services/itemService': {
        consumeItem: (id) => new Promise((r) => { pendingConsume = () => { const t = serverItems.find((x) => x._id === id); const b = t.quantity; t.quantity -= 1; r({ type: 'decrease', undoToken: 'tok-milk', quantityBefore: b }) } }),
        undoConsume: async () => { const t = serverItems.find((x) => x._id === 'milk'); if (t) t.quantity += 1 },
        deleteItem: (id) => new Promise((r) => { pendingDelete = () => { serverItems = serverItems.filter((x) => x._id !== id); r() } }),
        getItemsLoadResult: snapshot,
        getItemsWithFamilyAccessCheckResult: snapshot,
      },
    },
    wx: { showToast: (o) => toasts.push(o.title), showModal: (o) => o.success({ confirm: true }), createSelectorQuery: mockTrayQuery },
    globals: { setTimeout: () => 1 },
  })
  await page.loadItems()
  assert.equal(page.data.itemCount, 2)

  page.consumeFood(page.inventoryItems[0])
  assert.equal(page.data.consuming, true)
  page.confirmDelete('egg', '鸡蛋')
  pendingDelete()
  await flushImmediate()
  pendingConsume()
  await flushImmediate()
  assert.equal(page.data.consuming, false)
  assert.equal(page.data.undoConsumeVisible, true)
  assert.equal(page.data.itemCount, 1)
  assert.equal(page.inventoryItems[0].quantity, 2)

  serverItems.push({ _id: 'tofu', name: '豆腐', category: '豆制品', storageLocation: '冷藏', expireDate: '2028-06-03', quantityTracked: false, quantity: 1 })
  await page.loadItems()
  assert.equal(page.data.itemCount, 2)
  page.consumeFood(page.inventoryItems[0])
  page.confirmDelete('tofu', '豆腐')
  pendingConsume()
  await flushImmediate()
  assert.equal(page.data.undoConsumeVisible, true)
  pendingDelete()
  await flushImmediate()
  assert.equal(page.data.itemCount, 1)
  assert.equal(page.data.undoConsumeVisible, true)
  assert.ok(toasts.some((t) => t.includes('已删除「豆腐」')))

  let cancelConsumed = 0
  page.consumeFood = () => { cancelConsumed++ }
  page.handleFoodTouchStart()
  page.handleFoodLongPress({ currentTarget: { dataset: { id: 'milk' } }, touches: [{ clientX: 150, clientY: 620 }] })
  assert.equal(page.data.draggingFoodVisible, true)
  page.handleFoodTouchEnd({ type: 'touchcancel', changedTouches: [{ clientX: 150, clientY: 620 }] })
  assert.equal(page.data.draggingFoodVisible, false)
  assert.equal(cancelConsumed, 0)
})

test('日历交互：单批次提交翻月避免双拍跳高，非跳转切页不重播脉冲', () => {
  const scrollCalls = []
  const patches = []
  const cal = createPage('pages/calendar/calendar.js', {
    requireMap: {
      '../../services/itemService': { getItemsWithFamilyAccessCheckResult: async () => ({ items: [], source: 'cloud', permissionState: 'personal' }) },
      '../../services/reminderService': { getCalendarEvents: () => ({}) },
    },
    wx: { pageScrollTo: (o) => scrollCalls.push(o) },
    globals: { setTimeout: (fn) => { fn(); return 1 } },
    onSetData: (p) => patches.push(p),
  })
  cal.onLoad()
  Object.assign(cal.data, { inventoryHasSnapshot: true, year: 2026, monthIndex: 7 })
  cal.calendarEvents = { '2026-09-12': [{ _id: 'sep-1', name: '酸奶' }] }

  patches.length = 0
  cal.handleNextMonth()
  assert.equal(patches.length, 1)
  assert.ok(Array.isArray(patches[0].days) && patches[0].days.length > 0)
  assert.equal(patches[0].monthMotion, 'next')
  assert.equal(cal.data.selectedDate, '2026-09-12')
  assert.equal(cal.data.selectedItems.length, 1)
  assert.equal(cal.data.showBackToToday, true)

  patches.length = 0
  cal.handleSelectDay(dsEvt({ date: '2026-10-03' }))
  assert.equal(patches.length, 1)
  assert.equal(cal.data.year, 2026)
  assert.equal(cal.data.monthIndex, 9)
  assert.equal(cal.data.selectedDate, '2026-10-03')
  assert.equal(cal.data.monthMotion, 'next')

  assert.equal(typeof cal.onPageScroll, 'function')
  cal.radarScrollTimer = 99
  cal.onPageScroll()
  assert.equal(cal.radarScrollTimer, null)

  cal.scrollToRadar()
  assert.equal(cal.data.radarPulseClass, 'pulse-a')
  assert.equal(scrollCalls.at(-1).duration, 0)
  cal.onHide()
  assert.equal(cal.data.radarPulseClass, '')
})

test('日历离页或用户交互彻底作废在途雷达滚动（含 loadItems 未回前离页）', async () => {
  const scrollCalls = []
  const timers = []
  let resolveLoad
  const app = { globalData: { scrollToRadar: true } }
  const cal = createPage('pages/calendar/calendar.js', {
    requireMap: {
      '../../services/itemService': {
        getItemsWithFamilyAccessCheckResult: () => new Promise((r) => { resolveLoad = () => r({ items: [], source: 'cloud', permissionState: 'personal' }) }),
      },
      '../../services/reminderService': { getCalendarEvents: () => ({}) },
    },
    wx: { pageScrollTo: (o) => scrollCalls.push(o), showModal() {}, navigateTo() {} },
    globals: { getApp: () => app, setTimeout: (fn) => { timers.push(fn); return timers.length } },
  })
  cal.onLoad()

  for (const act of [
    () => cal.onHide(),
    () => cal.handleNextMonth(),
    () => cal.handleDelete(dsEvt({ id: 'x1', name: '牛奶' })),
    () => cal.handleEdit(dsEvt({ id: 'x1' })),
    () => cal.handleCloseListPanel(),
    () => cal.handleUndoConsume(),
    () => cal.consumeFood(null),
  ]) {
    const before = timers.length
    app.globalData.scrollToRadar = true
    cal.onShow()
    act()
    resolveLoad()
    await flushImmediate()
    assert.equal(timers.length, before)
    assert.equal(scrollCalls.length, 0)
  }

  app.globalData.scrollToRadar = true
  cal.onShow()
  resolveLoad()
  await flushImmediate()
  assert.equal(timers.length, 1)
  cal.onPageScroll()
  timers[0]()
  assert.equal(scrollCalls.length, 0)
})

test('长内容与拖拽节流 CPU 基准：200 条库存下连续 touchmove 仅发送微补丁', async () => {
  assert.match(readFile('pages/index/index.wxml'), /transform:\s*translate3d\(\{\{dragX\}\}px,\s*\{\{dragY\}\}px,\s*0\)/)
  const items200 = Array.from({ length: 200 }, (_, i) => ({
    _id: `item-${i}`, name: `测试食材-${i}`, category: '蔬菜',
    storageLocation: ['冷藏', '冷冻', '门架', '果蔬抽屉', '变温', '常温'][i % 6],
    expireDate: '2028-06-01', quantityTracked: true, quantity: (i % 5) + 1,
  }))
  let nowMs = 1000
  const sandboxDate = Object.create(Date)
  sandboxDate.now = () => nowMs
  const dragPatches = []
  const page = createPage('pages/index/index.js', {
    requireMap: { '../../services/itemService': { getItemsLoadResult: async () => ({ items: items200, source: 'cloud', permissionState: 'personal' }) } },
    wx: { createSelectorQuery: mockTrayQuery },
    globals: { Date: sandboxDate },
    onSetData: (p) => dragPatches.push(p),
  })
  await page.loadItems()
  page.handleFoodTouchStart()
  page.handleFoodLongPress({ currentTarget: { dataset: { id: 'item-0' } }, touches: [{ clientX: 60, clientY: 220 }] })
  dragPatches.length = 0

  const t0 = performance.now()
  for (let i = 1; i <= 120; i++) {
    nowMs += 4
    page.handleFoodTouchMove({ touches: [{ clientX: 60 + i, clientY: 220 + i * 3.5 }] })
  }
  const elapsedMs = performance.now() - t0
  const maxPatchBytes = Math.max(...dragPatches.map((p) => Buffer.byteLength(JSON.stringify(p))))
  assert.ok(dragPatches.length <= 52, `高频输入受 10ms 节流保护，实测 ${dragPatches.length}`)
  assert.ok(maxPatchBytes <= 80, `拖拽帧只允许发坐标与吸附布尔值，实测最大 ${maxPatchBytes} bytes`)
  assert.ok(elapsedMs / 120 < 0.1)
})
