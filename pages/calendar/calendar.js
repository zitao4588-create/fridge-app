const familyService = require('../../services/familyService')
const itemService = require('../../services/itemService')
const reminderService = require('../../services/reminderService')
const { buildMonthDays, formatDate, getMonthTitle, getTodayString, parseDate } = require('../../utils/date')
const { buildInventoryLoadingState } = require('../../utils/inventoryLoadState')
const {
  ITEM_FORM_URL,
  SHARE_APP_INFO,
  buildStats,
  createInventoryPageMethods,
  getStatusBadgeText,
} = require('../../utils/inventoryPageBase')
const { buildMealRadar, getItemBucket } = require('../../utils/mealRadar')
const { hapticLight } = require('../../utils/motion')
const { getExpiryStatus } = require('../../utils/status')

const WEEK_LABELS = ['日', '一', '二', '三', '四', '五', '六']

function decorate(item) {
  const status = getExpiryStatus(item.expireDate)
  return {
    _id: item._id,
    name: item.name,
    category: item.category,
    storageLocation: item.storageLocation,
    expireDate: item.expireDate,
    updatedAt: item.updatedAt,
    quantityTracked: item.quantityTracked === true,
    quantity: item.quantity,
    quantityText: item.quantityTracked === true ? `×${Number(item.quantity) || 1}` : '',
    expireDateText: formatDate(item.expireDate),
    statusLabel: status.label,
    statusHint: status.hint,
    badgeText: getStatusBadgeText(status),
    statusClass: status.className,
    bucket: getItemBucket({ expireDate: item.expireDate }),
  }
}

function calendarRadar(items) {
  const { overdueItems, priorityItems, ...score } = buildMealRadar(items)
  return {
    ...score,
    hasOnlyUnknownDates: Boolean(
      score.hasOnlyUnknownDates ||
        (items.length > 0 && (Number(score.usableCount) || 0) === 0 && (Number(score.overdueCount) || 0) === 0),
    ),
    overdueCount: Number(score.overdueCount) || 0,
    priorityItems: (priorityItems || []).map((item) => ({
      _id: item._id,
      name: item.name,
      expireDate: item.expireDate || '',
      bucket: item.bucket || getItemBucket({ expireDate: item.expireDate }),
    })),
  }
}

function isViewingToday(year, monthIndex, selectedDate, today = getTodayString()) {
  const d = parseDate(today)
  return !d || (year === d.getFullYear() && monthIndex === d.getMonth() && selectedDate === today)
}

function pickDateForMonth(year, monthIndex, events = {}) {
  const today = getTodayString()
  const d = parseDate(today)
  if (d && d.getFullYear() === year && d.getMonth() === monthIndex) return today
  const prefix = `${year}-${String(monthIndex + 1).padStart(2, '0')}-`
  const firstEvent = Object.keys(events || {})
    .filter((dateStr) => dateStr.startsWith(prefix) && (events[dateStr] || []).length > 0)
    .sort()[0]
  return firstEvent || `${prefix}01`
}

const sharedMethods = createInventoryPageMethods({
  itemService,
  familyService,
  getWx: () => wx,
  setTimeoutFn: (...args) => setTimeout(...args),
  clearTimeoutFn: (...args) => clearTimeout(...args),
  onLoadInvalidated() { this.invalidateRadarScroll() },
  onBeforeMutation() { this.invalidateRadarScroll() },
  buildLoadedPatch(rawItems, { result, nextScope, nextScopeId, pendingRestore }) {
    const allItems = rawItems.map(decorate)
    const events = reminderService.getCalendarEvents(allItems)
    this.inventoryItems = allItems
    this.calendarEvents = events
    const patch = {
      stats: buildStats(allItems),
      radar: calendarRadar(rawItems),
      ...this.buildCalendarPatch(this.data.year, this.data.monthIndex, events, this.data.selectedDate),
      selectedDateText: formatDate(this.data.selectedDate),
      selectedItems: events[this.data.selectedDate] || [],
    }

    if (this.data.listPanelVisible && this.panelType) {
      if (this.panelType === 'item') {
        if (allItems.some((item) => item._id === this.panelItemId)) {
          Object.assign(patch, this.buildListPanel('item', allItems, this.panelItemId))
        } else {
          this.panelType = null
          this.panelItemId = null
          this.listPanelScrollOffset = 0
          Object.assign(patch, { listPanelVisible: false, listPanelItems: [], listPanelScrollTop: 0 })
          this.setTabBar({ hidden: false })
        }
      } else {
        Object.assign(patch, this.buildListPanel(this.panelType, allItems))
      }
    } else if (
      pendingRestore?.panelType && nextScope === 'family' &&
      result?.permissionState !== 'revoked' && pendingRestore.scopeId === nextScopeId
    ) {
      const scrollTop = Number(pendingRestore.scrollTop) || 0
      this.panelType = pendingRestore.panelType
      this.panelItemId = null
      this.listPanelScrollOffset = scrollTop
      Object.assign(patch, this.buildListPanel(this.panelType, allItems), { listPanelScrollTop: scrollTop })
      this.setTabBar({ hidden: true })
    }
    return patch
  },
  buildClearData: () => ({
    radarPulseClass: '',
    days: [],
    selectedItems: [],
    stats: buildStats([]),
    radar: calendarRadar([]),
    listPanelItems: [],
  }),
  buildClearedErrorPatch() {
    return {
      stats: buildStats([]),
      radar: calendarRadar([]),
      selectedItems: [],
      ...this.buildCalendarPatch(this.data.year, this.data.monthIndex, {}, this.data.selectedDate),
    }
  },
  onClearExtra() {
    this.panelType = null
    this.panelItemId = null
    this.calendarEvents = {}
    if (this.radarScrollTimer) { clearTimeout(this.radarScrollTimer); this.radarScrollTimer = null }
  },
})

Page({
  data: {
    loading: true,
    inventoryHasSnapshot: false,
    inventoryView: buildInventoryLoadingState(false),
    weekLabels: WEEK_LABELS,
    year: 0,
    monthIndex: 0,
    monthTitle: '',
    showBackToToday: false,
    monthMotion: 'today',
    monthTick: false,
    dayTick: false,
    radarPulseClass: '',
    radarSweepTick: false,
    days: [],
    selectedDate: '',
    selectedDateText: '',
    selectedItems: [],
    stats: { total: 0, expiring: 0, overdue: 0 },
    radar: {
      score: 0,
      hasOnlyUnknownDates: false,
      overdueCount: 0,
      levelTitle: '先放进几样常吃的',
      levelClass: 'low',
      priorityTitle: '优先关注',
      priorityEmptyText: '',
      priorityItems: [],
    },
    listPanelVisible: false,
    listPanelTitle: '',
    listPanelSubtitle: '',
    listPanelItems: [],
    listPanelEmpty: '',
    listPanelScrollTop: 0,
    noticeMessage: '',
    noticeDisplay: '',
    noticeTick: false,
    undoConsumeVisible: false,
    consuming: false,
  },

  ...sharedMethods,

  onLoad() {
    this.pageVisible = true
    const now = new Date()
    this.setData({ year: now.getFullYear(), monthIndex: now.getMonth(), selectedDate: getTodayString(), showBackToToday: false })
  },

  onShow() {
    this.pageVisible = true
    this.setTabBar({ selected: 1, hidden: this.data.listPanelVisible })
    this.pendingPanelRestore =
      this.data.listPanelVisible && this.panelType && this.panelType !== 'item' &&
      this.snapshotScope === 'family' && this.snapshotScopeId
        ? { scopeId: this.snapshotScopeId, panelType: this.panelType, scrollTop: this.listPanelScrollOffset || 0 }
        : null

    const app = getApp()
    const shouldScrollToRadar = Boolean(app?.globalData?.scrollToRadar)
    if (app?.globalData) app.globalData.scrollToRadar = false
    const jumpToken = (this.radarJumpToken || 0) + 1
    this.radarJumpToken = jumpToken

    this.loadItems({ verifyFamilyAccess: true }).then(() => {
      if (shouldScrollToRadar && this.pageVisible === true && jumpToken === this.radarJumpToken) {
        this.scrollToRadar(jumpToken)
      }
    })
  },

  onPageScroll() { this.invalidateRadarScroll() },

  onHide() {
    this.pageVisible = false
    this.invalidateRadarScroll()
    if (this.data.radarPulseClass) this.setData({ radarPulseClass: '' })
  },

  onUnload() {
    this.pageVisible = false
    this.invalidateRadarScroll()
    if (this.noticeTimer) clearTimeout(this.noticeTimer)
  },

  invalidateRadarScroll() {
    this.radarJumpToken = (this.radarJumpToken || 0) + 1
    if (this.radarScrollTimer) { clearTimeout(this.radarScrollTimer); this.radarScrollTimer = null }
  },

  scrollToRadar(token) {
    const expectedToken = token !== undefined ? token : (this.radarJumpToken || 0) + 1
    if (token === undefined) this.radarJumpToken = expectedToken
    if (this.radarScrollTimer) { clearTimeout(this.radarScrollTimer); this.radarScrollTimer = null }
    if (this.pageVisible === false || expectedToken !== this.radarJumpToken) return
    this.radarScrollTimer = setTimeout(() => {
      this.radarScrollTimer = null
      if (this.pageVisible === false || expectedToken !== this.radarJumpToken || !this.data.inventoryHasSnapshot) return
      this.setData({
        radarPulseClass: this.data.radarPulseClass === 'pulse-a' ? 'pulse-b' : 'pulse-a',
        radarSweepTick: !this.data.radarSweepTick,
      })
      if (typeof wx !== 'undefined' && typeof wx.pageScrollTo === 'function') {
        wx.pageScrollTo({ selector: '.meal-radar-card', duration: 0, fail() {} })
      }
    }, 40)
  },

  onPullDownRefresh() {
    this.pendingPanelRestore = null
    this.invalidateRadarScroll()
    this.loadItems({ verifyFamilyAccess: true, forceRefresh: true }).finally(() => wx.stopPullDownRefresh())
  },

  onShareAppMessage() {
    return { ...SHARE_APP_INFO }
  },

  handleInventoryRetry() {
    this.pendingPanelRestore = null
    this.invalidateRadarScroll()
    return this.loadItems({ verifyFamilyAccess: true, forceRefresh: true })
  },

  buildCalendarPatch(year = this.data.year, monthIndex = this.data.monthIndex, events = this.calendarEvents || {}, selectedDate = this.data.selectedDate) {
    const today = getTodayString()
    return {
      monthTitle: getMonthTitle(year, monthIndex),
      showBackToToday: !isViewingToday(year, monthIndex, selectedDate, today),
      days: buildMonthDays(year, monthIndex, events, selectedDate).map((day) => ({ ...day, isToday: day.date === today })),
    }
  },

  applyMonthView(year, monthIndex, selectedDate, monthMotion) {
    const events = this.calendarEvents || {}
    this.setData({
      year, monthIndex, monthMotion,
      monthTick: !this.data.monthTick,
      dayTick: !this.data.dayTick,
      selectedDate,
      selectedDateText: formatDate(selectedDate),
      selectedItems: events[selectedDate] || [],
      ...this.buildCalendarPatch(year, monthIndex, events, selectedDate),
    })
  },

  switchMonth(delta) {
    this.invalidateRadarScroll()
    const d = new Date(this.data.year, this.data.monthIndex + delta, 1)
    const year = d.getFullYear()
    const monthIndex = d.getMonth()
    this.applyMonthView(year, monthIndex, pickDateForMonth(year, monthIndex, this.calendarEvents || {}), delta < 0 ? 'prev' : 'next')
  },

  handlePrevMonth() { this.switchMonth(-1) },
  handleNextMonth() { this.switchMonth(1) },

  handleToday() {
    this.invalidateRadarScroll()
    const now = new Date()
    this.applyMonthView(now.getFullYear(), now.getMonth(), getTodayString(), 'today')
  },

  handleSelectDay(event) {
    this.invalidateRadarScroll()
    const date = event.currentTarget.dataset.date
    if (!date) return
    const parsed = parseDate(date)
    const targetYear = parsed ? parsed.getFullYear() : this.data.year
    const targetMonth = parsed ? parsed.getMonth() : this.data.monthIndex
    const monthChanged = targetYear !== this.data.year || targetMonth !== this.data.monthIndex
    if (!monthChanged && date === this.data.selectedDate) return

    const events = this.calendarEvents || {}
    const patch = {
      dayTick: !this.data.dayTick,
      selectedDate: date,
      selectedDateText: formatDate(date),
      selectedItems: events[date] || [],
      ...this.buildCalendarPatch(targetYear, targetMonth, events, date),
    }
    if (monthChanged) {
      patch.year = targetYear
      patch.monthIndex = targetMonth
      patch.monthMotion = (targetYear * 12 + targetMonth) < (this.data.year * 12 + this.data.monthIndex) ? 'prev' : 'next'
      patch.monthTick = !this.data.monthTick
    }
    this.setData(patch)
  },

  handleGoHome() {
    this.invalidateRadarScroll()
    wx.switchTab({ url: '/pages/index/index' })
  },

  buildListPanel(type, items, itemId) {
    const source = items || this.inventoryItems || []
    if (type === 'item') {
      const matched = source.filter((item) => item._id === itemId)
      return {
        listPanelVisible: true,
        listPanelTitle: matched[0]?.name || '食材处理',
        listPanelSubtitle: '点击行可编辑 · 可直接用掉或删除',
        listPanelItems: matched,
        listPanelEmpty: matched.length ? '' : '该食材已不在当前库存中',
      }
    }
    const matched = type === 'expiring' || type === 'overdue' ? source.filter((item) => item.bucket === type) : source
    const titles = { total: '全部库存', expiring: '临期食品（3天内）', overdue: '已过期食品' }
    return {
      listPanelVisible: true,
      listPanelTitle: titles[type] || titles.total,
      listPanelSubtitle: `${matched.length} 项 · 点行可编辑`,
      listPanelItems: matched,
      listPanelEmpty: matched.length ? '' : '暂无对应食材',
    }
  },

  handleStatsTap(event) {
    this.invalidateRadarScroll()
    const type = event.currentTarget.dataset.type || 'total'
    this.panelType = type
    this.panelItemId = null
    this.listPanelScrollOffset = 0
    this.setData({ ...this.buildListPanel(type, this.inventoryItems || []), listPanelScrollTop: 0 })
    this.setTabBar({ hidden: true })
  },

  handlePriorityItemTap(event) {
    this.invalidateRadarScroll()
    const id = event.currentTarget.dataset.id
    if (!id) return
    if (!(this.inventoryItems || []).some((item) => item._id === id)) {
      wx.navigateTo({ url: `${ITEM_FORM_URL}?id=${id}` })
      return
    }
    this.panelType = 'item'
    this.panelItemId = id
    this.listPanelScrollOffset = 0
    this.setData({ ...this.buildListPanel('item', this.inventoryItems || [], id), listPanelScrollTop: 0 })
    this.setTabBar({ hidden: true })
  },

  handleCloseListPanel() {
    this.invalidateRadarScroll()
    this.panelType = null
    this.panelItemId = null
    this.pendingPanelRestore = null
    this.listPanelScrollOffset = 0
    this.setData({ listPanelVisible: false, listPanelScrollTop: 0 })
    this.setTabBar({ hidden: false })
  },

  handleConsume(event) {
    this.invalidateRadarScroll()
    const food = (this.inventoryItems || []).find((item) => item._id === event.currentTarget.dataset.id)
    if (!food || this.data.consuming) return
    hapticLight()
    this.consumeFood(food)
  },

  handleEdit(event) {
    this.invalidateRadarScroll()
    const id = event.currentTarget.dataset.id
    if (id) wx.navigateTo({ url: `${ITEM_FORM_URL}?id=${id}` })
  },

  handleDelete(event) {
    this.invalidateRadarScroll()
    const { id, name } = event.currentTarget.dataset
    this.confirmDelete(id, name)
  },
})
