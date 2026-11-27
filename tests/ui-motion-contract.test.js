const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { createRequire } = require('node:module')
const { performance } = require('node:perf_hooks')

const ROOT = path.resolve(__dirname, '..')
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')

const WXSS_FILES = [
  'styles/tokens.wxss',
  'app.wxss',
  'custom-tab-bar/index.wxss',
  'pages/index/index.wxss',
  'pages/calendar/calendar.wxss',
  'pages/recipes/recipes.wxss',
  'pages/family/family.wxss',
  'pages/about/about.wxss',
  'pages/features/features.wxss',
  'pages/privacy/privacy.wxss',
  'pages/data-management/data-management.wxss',
  'pkg-add/item-form/item-form.wxss',
]

const WXML_FILES = [
  'custom-tab-bar/index.wxml',
  'pages/index/index.wxml',
  'pages/calendar/calendar.wxml',
  'pages/recipes/recipes.wxml',
  'pages/family/family.wxml',
  'pages/about/about.wxml',
  'pages/features/features.wxml',
  'pages/privacy/privacy.wxml',
  'pages/data-management/data-management.wxml',
  'pkg-add/item-form/item-form.wxml',
]

function srgbToLinear(c) {
  const s = c / 255
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
}

function luminance(hex) {
  const clean = hex.replace('#', '')
  const r = parseInt(clean.slice(0, 2), 16)
  const g = parseInt(clean.slice(2, 4), 16)
  const b = parseInt(clean.slice(4, 6), 16)
  return 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b)
}

function contrastRatio(fg, bg) {
  const l1 = luminance(fg)
  const l2 = luminance(bg)
  const bright = Math.max(l1, l2)
  const dark = Math.min(l1, l2)
  return (bright + 0.05) / (dark + 0.05)
}

test('gemini-frontend-design：严格 3 档正文字号令牌、零深色冗余代码、零 transition:all、去装饰贴纸', () => {
  const appJson = JSON.parse(read('app.json'))
  assert.equal(Boolean(appJson.darkmode), false, '不启用多余深色模式配置')
  assert.equal(Boolean(appJson.themeLocation), false)
  assert.equal(fs.existsSync(path.join(ROOT, 'theme.json')), false)

  for (const file of WXSS_FILES) {
    const css = read(file)
    assert.doesNotMatch(css, /transition\s*:\s*all\b/i, `${file} 禁止使用 transition: all`)
    assert.doesNotMatch(css, /prefers-color-scheme\s*:\s*dark/i, `${file} 不得残留深色模式冗余样式`)

    if (file !== 'styles/tokens.wxss') {
      assert.doesNotMatch(
        css,
        /font-size\s*:\s*(?!\s)(?!var\(--(?:fs-|tab-fs\)))/,
        `${file} 存在未走字号令牌的硬编码字号`,
      )
      if (file !== 'custom-tab-bar/index.wxss') {
        assert.doesNotMatch(
          css,
          /cubic-bezier\(/,
          `${file} 应复用 tokens.wxss 的统一曲线变量`,
        )
      }
    }
  }

  for (const file of WXML_FILES) {
    const wxml = read(file)
    assert.doesNotMatch(wxml, /sparkle\.png|leaf\.png/, `${file} 不应挂载纯装饰贴纸`)
    assert.doesNotMatch(wxml, /hero-kicker|family-kicker|coming-badge/, `${file} 不应保留眉题或伪按钮徽章`)
  }
})

test('浅色对比度、v2 小按钮防拉宽、宽窄屏自适应与减少动态效果全量达标', () => {
  const appJson = JSON.parse(read('app.json'))
  assert.equal(appJson.resizable, true)

  const tokens = read('styles/tokens.wxss')
  const appWxss = read('app.wxss')
  const indexWxss = read('pages/index/index.wxss')
  const tabWxss = read('custom-tab-bar/index.wxss')
  const calWxss = read('pages/calendar/calendar.wxss')
  const formWxss = read('pkg-add/item-form/item-form.wxss')

  assert.match(tokens, /@media\s*\(prefers-reduced-motion:\s*reduce\)/)
  assert.match(tokens, /@media\s*\(min-width:\s*600px\)/)
  assert.match(appWxss, /@media\s*\(min-width:\s*600px\)[\s\S]*?\.page\s*\{[\s\S]*?max-width:\s*680px/)
  assert.match(appWxss, /\.collapse-grid\s*\{[\s\S]*?visibility:\s*hidden/)
  assert.match(indexWxss, /\.search-input\s*\{[\s\S]*?width:\s*100%/)
  assert.match(appWxss, /\.notice\s*\{[\s\S]*?width:\s*fit-content/)
  assert.match(calWxss, /\.range-item\.high\.on/)
  assert.match(calWxss, /\.range-item\.medium\.on/)
  assert.match(calWxss, /\.range-item\.low\.on/)

  const indexWxml = read('pages/index/index.wxml')
  const calWxml = read('pages/calendar/calendar.wxml')
  assert.match(indexWxml, /inventoryView\.key !== 'refreshing'/)
  assert.match(calWxml, /inventoryView\.key !== 'refreshing'/)
  assert.match(indexWxml, /wx:if="\{\{inventoryHasSnapshot\}\}"[\s\S]*?class="family-entry/)
  assert.match(indexWxml, /class="zone-empty[\s\S]*?bindtap="handleZoneAdd"/)
  assert.match(indexWxml, /class="refresh-hint"/)
  assert.match(calWxml, /class="refresh-hint"/)
  assert.match(indexWxml, /bindscroll="handleListPanelScroll"/)
  assert.match(calWxml, /bindscroll="handleListPanelScroll"/)
  assert.match(calWxml, /radar\.hasOnlyUnknownDates/)
  assert.match(calWxml, /这些食材还没有填到期日，补上日期后会自动计算提醒与开饭指数/)
  assert.match(calWxml, /wx:if="\{\{showBackToToday\}\}"/)
  assert.match(calWxml, /class="cal-empty-card/)
  assert.match(calWxml, /bindtap="handlePriorityItemTap"/)

  // 死代码与未绑定字段清理契约
  const calJs = read('pages/calendar/calendar.js')
  assert.doesNotMatch(calJs, /\brenderCalendar\s*\(/)
  assert.doesNotMatch(calJs, /\bupdateSelectedItems\s*\(/)
  assert.match(tabWxss, /--tab-bg:\s*#fffef8/)
  assert.match(tabWxss, /@media\s*\(min-width:\s*600px\)[\s\S]*?--tab-fs:\s*12px/)
  assert.match(formWxss, /\.native-button-small\s*\{[\s\S]*?width:\s*auto\s*!important/)
  assert.match(calWxss, /@media\s*\(min-width:\s*600px\)[\s\S]*?\.orbit-one\s*\{\s*width:\s*122px/)

  // 浅色关键文本及跨月日期、到期圆点对比度核验
  assert.ok(contrastRatio('#253730', '#ffffff') >= 10)
  assert.ok(contrastRatio('#56665d', '#fff6e8') >= 4.5)
  assert.ok(contrastRatio('#6b7871', '#fffdf8') >= 4.5, '跨月日期文字对卡片底对比度 >= 4.5:1')
  assert.ok(contrastRatio('#cc7b10', '#fffdf8') >= 3.0, '到期提示圆点图形对比度 >= 3.0:1')
  assert.ok(contrastRatio('#087a49', '#eaf8ee') >= 4.5)
  assert.ok(contrastRatio('#9a5a0e', '#fff5dc') >= 4.5)
  assert.ok(contrastRatio('#b3392f', '#ffece6') >= 4.5)
  assert.ok(contrastRatio('#ffffff', '#087a49') >= 4.5)
})

test('并发与手势安全：用掉+删除双向顺序均不死锁不丢删不冲掉撤销，touchcancel 悬停餐盘不误扣', async () => {
  const filename = path.join(ROOT, 'pages/index/index.js')
  const actualRequire = createRequire(filename)
  const flush = () => new Promise((r) => setImmediate(r))

  let serverItems = [
    { _id: 'milk', name: '牛奶', category: '乳制品', storageLocation: '冷藏', expireDate: '2028-06-01', quantityTracked: true, quantity: 3 },
    { _id: 'egg', name: '鸡蛋', category: '蛋', storageLocation: '冷藏', expireDate: '2028-06-02', quantityTracked: false, quantity: 1 },
  ]
  let pendingConsume
  let pendingDelete
  const toasts = []
  let definition

  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    Page(page) { definition = page },
    require(name) {
      return name === '../../services/itemService'
        ? {
            consumeItem: (id) => new Promise((resolve) => { pendingConsume = () => {
              const target = serverItems.find((x) => x._id === id)
              const before = target.quantity
              target.quantity -= 1
              resolve({ type: 'decrease', undoToken: 'tok-milk', quantityBefore: before })
            } }),
            undoConsume: async () => {
              const target = serverItems.find((x) => x._id === 'milk')
              if (target) target.quantity += 1
            },
            deleteItem: (id) => new Promise((resolve) => { pendingDelete = () => {
              serverItems = serverItems.filter((x) => x._id !== id)
              resolve()
            } }),
            getItemsLoadResult: async () => ({
              items: JSON.parse(JSON.stringify(serverItems)),
              source: 'cloud',
              permissionState: 'personal',
            }),
            getItemsWithFamilyAccessCheckResult: async () => ({
              items: JSON.parse(JSON.stringify(serverItems)),
              source: 'cloud',
              permissionState: 'personal',
            }),
          }
        : actualRequire(name)
    },
    wx: {
      showToast(opts) { toasts.push(opts.title) },
      showLoading() {},
      hideLoading() {},
      vibrateShort() {},
      showModal(opts) { opts.success({ confirm: true }) },
      createSelectorQuery() {
        const q = {
          select() { return q },
          boundingClientRect(cb) { q.cb = cb; return q },
          exec() { q.cb({ left: 100, right: 260, top: 560, bottom: 680 }) },
        }
        return q
      },
    },
    setTimeout() { return 1 },
    clearTimeout() {},
  })

  const page = {
    ...definition,
    data: JSON.parse(JSON.stringify(definition.data)),
    setData(patch) { Object.assign(this.data, patch) },
  }
  await page.loadItems()
  assert.equal(page.data.itemCount, 2)

  // 场景 A：先发起用掉牛奶，再发起删除鸡蛋；删除先返回 -> 用掉后返回
  page.consumeFood(page.inventoryItems[0])
  assert.equal(page.data.consuming, true)
  page.confirmDelete('egg', '鸡蛋')
  pendingDelete()
  await flush()
  pendingConsume()
  await flush()

  assert.equal(page.data.consuming, false, '删除先返回不得锁死 consuming')
  assert.equal(page.data.undoConsumeVisible, true, '牛奶用掉回执应正常展示撤销入口')
  assert.equal(page.data.itemCount, 1, '鸡蛋已删除、牛奶保留')
  assert.equal(page.inventoryItems[0].quantity, 2)

  // 场景 B：先用掉牛奶返回（撤销条激活中），随后删除另一食材先挂起后返回 -> 不留幽灵项且保留牛奶撤销条
  serverItems.push({ _id: 'tofu', name: '豆腐', category: '豆制品', storageLocation: '冷藏', expireDate: '2028-06-03', quantityTracked: false, quantity: 1 })
  await page.loadItems()
  assert.equal(page.data.itemCount, 2)

  page.consumeFood(page.inventoryItems[0])
  page.confirmDelete('tofu', '豆腐')
  pendingConsume()
  await flush()
  assert.equal(page.data.undoConsumeVisible, true)
  pendingDelete()
  await flush()
  assert.equal(page.data.itemCount, 1, '后返回的删除不得因 loadItems 自增被丢弃')
  assert.equal(page.data.undoConsumeVisible, true, '删除其他食材不得冲掉牛奶的撤销按钮')
  assert.ok(toasts.some((t) => t.includes('已删除「豆腐」')))

  // 场景 C：手指悬停在餐盘热区内收到系统 touchcancel -> 严禁误扣库存
  let cancelConsumed = 0
  page.consumeFood = () => { cancelConsumed++ }
  page.handleFoodTouchStart()
  page.handleFoodLongPress({
    currentTarget: { dataset: { id: 'milk' } },
    touches: [{ clientX: 150, clientY: 620 }],
  })
  assert.equal(page.data.draggingFoodVisible, true)
  page.handleFoodTouchEnd({
    type: 'touchcancel',
    changedTouches: [{ clientX: 150, clientY: 620 }],
  })
  assert.equal(page.data.draggingFoodVisible, false)
  assert.equal(cancelConsumed, 0, 'touchcancel 即使坐标落在餐盘内也不得触发用掉')
})

test('日历交互：单批次提交翻月避免双拍跳高，非跳转切页不重播脉冲', () => {
  const filename = path.join(ROOT, 'pages/calendar/calendar.js')
  const actualRequire = createRequire(filename)
  const scrollCalls = []
  let definition
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    Page(page) { definition = page },
    require(name) {
      return name === '../../services/itemService'
        ? { getItemsWithFamilyAccessCheckResult: async () => ({ items: [], source: 'cloud', permissionState: 'personal' }) }
        : name === '../../services/reminderService'
          ? { getCalendarEvents: () => ({}) }
          : actualRequire(name)
    },
    wx: { pageScrollTo(opts) { scrollCalls.push(opts) } },
    setTimeout(fn) { fn(); return 1 },
    clearTimeout() {},
  })

  const patches = []
  const cal = {
    ...definition,
    data: JSON.parse(JSON.stringify(definition.data)),
    setData(patch, cb) { Object.assign(this.data, patch); patches.push(patch); if (cb) cb() },
  }
  cal.onLoad()
  cal.data.inventoryHasSnapshot = true
  cal.data.year = 2026
  cal.data.monthIndex = 7 // 2026-08
  cal.calendarEvents = { '2026-09-12': [{ _id: 'sep-1', name: '酸奶' }] }

  patches.length = 0
  cal.handleNextMonth()
  assert.equal(patches.length, 1, '翻月应单批次同时提交方向动效与新月份网格')
  assert.ok(Array.isArray(patches[0].days) && patches[0].days.length > 0)
  assert.equal(patches[0].monthMotion, 'next')
  assert.equal(cal.data.selectedDate, '2026-09-12', '翻月应自动选中新月份首个到期日')
  assert.equal(cal.data.selectedItems.length, 1)
  assert.equal(cal.data.showBackToToday, true)

  // 点选跨月灰度日期自动切换月份并联动选中清单
  patches.length = 0
  cal.handleSelectDay({ currentTarget: { dataset: { date: '2026-10-03' } } })
  assert.equal(patches.length, 1)
  assert.equal(cal.data.year, 2026)
  assert.equal(cal.data.monthIndex, 9)
  assert.equal(cal.data.selectedDate, '2026-10-03')
  assert.equal(cal.data.monthMotion, 'next')

  // 手动滚动取消滞后雷达滚动
  assert.equal(typeof cal.onPageScroll, 'function')
  cal.radarScrollTimer = 99
  cal.onPageScroll()
  assert.equal(cal.radarScrollTimer, null)

  cal.scrollToRadar()
  assert.equal(cal.data.radarPulseClass, 'pulse-a')
  assert.equal(scrollCalls.at(-1).duration, 0)
  cal.onHide()
  assert.equal(cal.data.radarPulseClass, '', '离开页面应清除脉冲类名避免下次切页重播')
})

test('日历离页或用户交互彻底作废在途雷达滚动（含 loadItems 未回前离页）', async () => {
  const filename = path.join(ROOT, 'pages/calendar/calendar.js')
  const actualRequire = createRequire(filename)
  const scrollCalls = []
  const timers = []
  let resolveLoad
  const app = { globalData: { scrollToRadar: true } }
  let definition

  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    Page(page) { definition = page },
    getApp() { return app },
    require(name) {
      if (name === '../../services/itemService') {
        return {
          getItemsWithFamilyAccessCheckResult: () => new Promise((resolve) => {
            resolveLoad = () => resolve({ items: [], source: 'cloud', permissionState: 'personal' })
          }),
        }
      }
      if (name === '../../services/reminderService') {
        return { getCalendarEvents: () => ({}) }
      }
      return actualRequire(name)
    },
    wx: {
      pageScrollTo(opts) { scrollCalls.push(opts) },
      showModal() {},
      navigateTo() {},
    },
    setTimeout(fn) { timers.push(fn); return timers.length },
    clearTimeout() {},
  })

  const cal = {
    ...definition,
    data: JSON.parse(JSON.stringify(definition.data)),
    setData(patch) { Object.assign(this.data, patch) },
  }
  cal.onLoad()

  // 场景 A：loadItems 回执到达前离页 -> 回执到达不得创建滚动计时器或调用 pageScrollTo
  app.globalData.scrollToRadar = true
  cal.onShow()
  cal.onHide()
  resolveLoad()
  await new Promise((r) => setImmediate(r))
  assert.equal(timers.length, 0, '离页后旧回执不得新建雷达滚动计时器')
  assert.equal(scrollCalls.length, 0)

  // 场景 B：loadItems 回执到达前用户手动翻月 -> 回执到达不得滚动抢占
  app.globalData.scrollToRadar = true
  cal.onShow()
  cal.handleNextMonth()
  resolveLoad()
  await new Promise((r) => setImmediate(r))
  assert.equal(timers.length, 0, '翻月交互后旧跳转令牌须失效')
  assert.equal(scrollCalls.length, 0)

  // 场景 C：计时器已排入但触发前发生 onPageScroll -> 回调校验令牌失败不得滚动
  app.globalData.scrollToRadar = true
  cal.onShow()
  resolveLoad()
  await new Promise((r) => setImmediate(r))
  assert.equal(timers.length, 1)
  cal.onPageScroll()
  timers[0]()
  assert.equal(scrollCalls.length, 0, '手动滚动后即使定时器回调执行也不得 pageScrollTo')

  // 场景 D：loadItems 在途时用户点击删除弹确认框 / 编辑 / 关闭抽屉 -> 回执到达绝不触发滚动
  for (const trigger of [
    () => cal.handleDelete({ currentTarget: { dataset: { id: 'x1', name: '牛奶' } } }),
    () => cal.handleEdit({ currentTarget: { dataset: { id: 'x1' } } }),
    () => cal.handleCloseListPanel(),
    () => cal.handleUndoConsume(),
    () => cal.consumeFood(null),
  ]) {
    const beforeTimers = timers.length
    app.globalData.scrollToRadar = true
    cal.onShow()
    trigger()
    resolveLoad()
    await new Promise((r) => setImmediate(r))
    assert.equal(timers.length, beforeTimers, '用户操作期间绝不得触发延迟雷达滚动')
    assert.equal(scrollCalls.length, 0)
  }
})

test('长内容与拖拽节流 CPU 基准：200 条库存下连续 touchmove 仅发送微补丁', async () => {
  const indexWxml = read('pages/index/index.wxml')
  assert.match(indexWxml, /transform:\s*translate3d\(\{\{dragX\}\}px,\s*\{\{dragY\}\}px,\s*0\)/)

  const filename = path.join(ROOT, 'pages/index/index.js')
  const actualRequire = createRequire(filename)
  const items200 = Array.from({ length: 200 }, (_, i) => ({
    _id: `item-${i}`,
    name: `测试食材-${i}`,
    category: '蔬菜',
    storageLocation: ['冷藏', '冷冻', '门架', '果蔬抽屉', '变温', '常温'][i % 6],
    expireDate: '2028-06-01',
    quantityTracked: true,
    quantity: (i % 5) + 1,
  }))

  let nowMs = 1000
  let definition
  const sandboxDate = Object.create(Date)
  sandboxDate.now = () => nowMs

  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    Page(page) { definition = page },
    require(name) {
      return name === '../../services/itemService'
        ? { getItemsLoadResult: async () => ({ items: items200, source: 'cloud', permissionState: 'personal' }) }
        : actualRequire(name)
    },
    Date: sandboxDate,
    wx: {
      showToast() {},
      vibrateShort() {},
      createSelectorQuery() {
        const q = {
          select() { return q },
          boundingClientRect(cb) { q.cb = cb; return q },
          exec() { q.cb({ left: 100, right: 260, top: 560, bottom: 680 }) },
        }
        return q
      },
    },
    setTimeout() { return 0 },
    clearTimeout() {},
  })

  const dragPatches = []
  const page = {
    ...definition,
    data: JSON.parse(JSON.stringify(definition.data)),
    setData(patch) { Object.assign(this.data, patch); dragPatches.push(patch) },
  }

  await page.loadItems()
  dragPatches.length = 0
  page.handleFoodTouchStart()
  page.handleFoodLongPress({
    currentTarget: { dataset: { id: 'item-0' } },
    touches: [{ clientX: 60, clientY: 220 }],
  })
  dragPatches.length = 0

  const t0 = performance.now()
  for (let i = 1; i <= 120; i++) {
    nowMs += 4
    page.handleFoodTouchMove({
      touches: [{ clientX: 60 + i, clientY: 220 + i * 3.5 }],
    })
  }
  const elapsedMs = performance.now() - t0
  const maxPatchBytes = Math.max(...dragPatches.map((p) => Buffer.byteLength(JSON.stringify(p))))

  assert.ok(dragPatches.length <= 52, `高频输入受 10ms 节流保护，实测 ${dragPatches.length}`)
  assert.ok(maxPatchBytes <= 80, `拖拽帧只允许发坐标与吸附布尔值，实测最大 ${maxPatchBytes} bytes`)
  assert.ok(elapsedMs / 120 < 0.1)
})
