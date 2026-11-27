const familyService = require('../../services/familyService')
const itemService = require('../../services/itemService')
const reminderService = require('../../services/reminderService')
const {
  buildMonthDays,
  formatDate,
  getMonthTitle,
  getTodayString,
  parseDate,
} = require('../../utils/date')
const {
  getConsumptionType,
  getQuantityAfterConsumption,
} = require('../../utils/inventory')
const { getExpiryStatus } = require('../../utils/status')
const {
  buildInventoryErrorState,
  buildInventoryLoadingState,
  buildInventoryResultState,
} = require('../../utils/inventoryLoadState')
const { buildMealRadar, getItemBucket } = require('../../utils/mealRadar')
const { hapticLight } = require('../../utils/motion')

const WEEK_LABELS = ['日', '一', '二', '三', '四', '五', '六']
const ITEM_FORM_URL = '/pkg-add/item-form/item-form'
const SHARE_TITLE = '冰箱小雷达｜微信里的冰箱食材库存管理小程序'
const SHARE_PATH = '/pages/index/index'
const SHARE_IMAGE = '/images/mascot/fridge-happy.png'

function readCachedFamilyState() {
  try {
    if (familyService && typeof familyService.readCachedFamilyState === 'function') {
      return familyService.readCachedFamilyState()
    }
  } catch (error) {
    return null
  }
  return null
}

function readCurrentInventoryScope() {
  try {
    if (itemService && typeof itemService.getInventoryScope === 'function') {
      const scope = itemService.getInventoryScope()
      if (typeof scope === 'string' && scope) return scope
    }
  } catch (error) {
    return ''
  }
  return ''
}

function isFamilyAccessError(error) {
  if (
    error &&
    (error.code === 'INVENTORY_SCOPE_CHANGED' || error.code === 'INVENTORY_ACCESS_UNVERIFIED')
  ) {
    return true
  }
  if (itemService && typeof itemService.isFamilyAccessError === 'function') {
    return Boolean(itemService.isFamilyAccessError(error))
  }
  return Boolean(
    error &&
      (error.inventoryAccessUnverified ||
        error.inventoryAccessRevoked ||
        [
          'NOT_IN_FAMILY',
          'FAMILY_UNAVAILABLE',
          'INVENTORY_SCOPE_CHANGED',
          'INVENTORY_ACCESS_UNVERIFIED',
        ].includes(error.code)),
  )
}

function isItemNotFoundError(error) {
  return Boolean(error && (error.code === 'NOT_FOUND' || error.code === 'ITEM_NOT_FOUND'))
}

function resolveInventoryScope(result, cachedFamily) {
  if (
    (result && result.permissionState === 'revoked') ||
    (result && result.scope === 'personal') ||
    (result && result.permissionState === 'personal' && !cachedFamily)
  ) {
    return { scope: 'personal', scopeId: 'personal' }
  }
  if (result && typeof result.scope === 'string' && result.scope.startsWith('family:')) {
    return { scope: 'family', scopeId: result.scope }
  }
  if (cachedFamily && cachedFamily.family && cachedFamily.family.id) {
    return { scope: 'family', scopeId: `family:${cachedFamily.family.id}` }
  }
  if (result && result.permissionState === 'valid') {
    return { scope: 'family', scopeId: 'family' }
  }
  return { scope: 'personal', scopeId: 'personal' }
}

function getStatusBadgeText(status) {
  if (!status) return '日期待补'
  if (status.badgeText) return status.badgeText
  if (status.key === 'unknown') return '日期待补'
  if (typeof status.days === 'number' && Number.isFinite(status.days)) {
    if (status.days < 0) return `已过期 ${Math.abs(status.days)} 天`
    if (status.days === 0) return '今天到期'
    return `剩 ${status.days} 天`
  }
  return status.hint || status.label || '日期待补'
}

function bucketOf(expireDate) {
  return getItemBucket({ expireDate })
}

function decorate(item) {
  const status = getExpiryStatus(item.expireDate)
  const badgeText = getStatusBadgeText(status)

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
    badgeText,
    statusClass: status.className,
    bucket: bucketOf(item.expireDate),
  }
}

function getRemainingQuantity(consumption) {
  if (!consumption || consumption.type !== 'decrease') return null

  const before = Number(consumption.quantityBefore)
  if (Number.isInteger(before) && before > 1) {
    return getQuantityAfterConsumption({ quantityTracked: true, quantity: before })
  }

  const item = consumption.item
  if (item && item.quantityTracked === true && getConsumptionType(item) === 'decrease') {
    return getQuantityAfterConsumption(item)
  }

  return null
}

function buildConsumeMessage(consumption, name) {
  if (consumption && consumption.type === 'decrease') {
    const remaining = getRemainingQuantity(consumption)
    return remaining === null
      ? `已用掉「${name}」，数量减 1`
      : `已用掉「${name}」1，剩余 ${remaining}`
  }

  return `已将「${name}」移出库存`
}

function calendarRadar(items) {
  const { overdueItems, priorityItems, ...score } = buildMealRadar(items)
  const hasOnlyUnknownDates = Boolean(
    score.hasOnlyUnknownDates ||
      (items.length > 0 &&
        (Number(score.usableCount) || 0) === 0 &&
        (Number(score.overdueCount) || 0) === 0),
  )
  return {
    ...score,
    hasOnlyUnknownDates,
    overdueCount: Number(score.overdueCount) || 0,
    priorityItems: (priorityItems || []).map((item) => ({
      _id: item._id,
      name: item.name,
      expireDate: item.expireDate || '',
      bucket: item.bucket || bucketOf(item.expireDate),
    })),
  }
}

function buildStats(items) {
  return {
    total: items.length,
    expiring: items.filter((item) => item.bucket === 'expiring').length,
    overdue: items.filter((item) => item.bucket === 'overdue').length,
  }
}

function isViewingToday(year, monthIndex, selectedDate, today = getTodayString()) {
  const todayDate = parseDate(today)
  if (!todayDate) return true
  return (
    year === todayDate.getFullYear() &&
    monthIndex === todayDate.getMonth() &&
    selectedDate === today
  )
}

function pickDateForMonth(year, monthIndex, events = {}) {
  const today = getTodayString()
  const todayDate = parseDate(today)
  if (
    todayDate &&
    todayDate.getFullYear() === year &&
    todayDate.getMonth() === monthIndex
  ) {
    return today
  }

  const prefix = `${year}-${String(monthIndex + 1).padStart(2, '0')}-`
  const monthEventDates = Object.keys(events || {})
    .filter((dateStr) => dateStr.startsWith(prefix) && (events[dateStr] || []).length > 0)
    .sort()

  if (monthEventDates.length > 0) {
    return monthEventDates[0]
  }
  return `${prefix}01`
}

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

  onLoad() {
    this.pageVisible = true
    const now = new Date()
    this.setData({
      year: now.getFullYear(),
      monthIndex: now.getMonth(),
      selectedDate: getTodayString(),
      showBackToToday: false,
    })
  },

  onShow() {
    this.pageVisible = true
    this.setTabBar({ selected: 1, hidden: this.data.listPanelVisible })

    if (
      this.data.listPanelVisible &&
      this.panelType &&
      this.panelType !== 'item' &&
      this.snapshotScope === 'family' &&
      this.snapshotScopeId
    ) {
      this.pendingPanelRestore = {
        scopeId: this.snapshotScopeId,
        panelType: this.panelType,
        scrollTop: this.listPanelScrollOffset || 0,
      }
    } else {
      this.pendingPanelRestore = null
    }

    const app = getApp()
    const shouldScrollToRadar = Boolean(app && app.globalData && app.globalData.scrollToRadar)
    if (app && app.globalData) app.globalData.scrollToRadar = false

    const jumpToken = (this.radarJumpToken || 0) + 1
    this.radarJumpToken = jumpToken

    this.loadItems({ verifyFamilyAccess: true }).then(() => {
      if (
        shouldScrollToRadar &&
        this.pageVisible === true &&
        jumpToken === this.radarJumpToken
      ) {
        this.scrollToRadar(jumpToken)
      }
    })
  },

  onPageScroll() {
    this.invalidateRadarScroll()
  },

  onHide() {
    this.pageVisible = false
    this.invalidateRadarScroll()
    if (this.data.radarPulseClass) {
      this.setData({ radarPulseClass: '' })
    }
  },

  onUnload() {
    this.pageVisible = false
    this.invalidateRadarScroll()
    if (this.noticeTimer) clearTimeout(this.noticeTimer)
  },

  invalidateRadarScroll() {
    this.radarJumpToken = (this.radarJumpToken || 0) + 1
    if (this.radarScrollTimer) {
      clearTimeout(this.radarScrollTimer)
      this.radarScrollTimer = null
    }
  },

  scrollToRadar(token) {
    const expectedToken = token !== undefined ? token : (this.radarJumpToken || 0) + 1
    if (token === undefined) {
      this.radarJumpToken = expectedToken
    }
    if (this.radarScrollTimer) {
      clearTimeout(this.radarScrollTimer)
      this.radarScrollTimer = null
    }
    if (this.pageVisible === false || expectedToken !== this.radarJumpToken) return
    this.radarScrollTimer = setTimeout(() => {
      this.radarScrollTimer = null
      if (
        this.pageVisible === false ||
        expectedToken !== this.radarJumpToken ||
        !this.data.inventoryHasSnapshot
      ) {
        return
      }
      const nextPulse = this.data.radarPulseClass === 'pulse-a' ? 'pulse-b' : 'pulse-a'
      this.setData({
        radarPulseClass: nextPulse,
        radarSweepTick: !this.data.radarSweepTick,
      })
      if (typeof wx !== 'undefined' && typeof wx.pageScrollTo === 'function') {
        wx.pageScrollTo({ selector: '.meal-radar-card', duration: 0, fail() {} })
      }
    }, 40)
  },

  setTabBar(patch) {
    const tabBar = typeof this.getTabBar === 'function' && this.getTabBar()
    if (tabBar) {
      tabBar.setData(patch)
    }
  },

  onPullDownRefresh() {
    this.pendingPanelRestore = null
    this.invalidateRadarScroll()
    this.loadItems({ verifyFamilyAccess: true, forceRefresh: true })
      .finally(() => wx.stopPullDownRefresh())
  },

  onShareAppMessage() {
    return {
      title: SHARE_TITLE,
      path: SHARE_PATH,
      imageUrl: SHARE_IMAGE,
    }
  },

  buildCalendarPatch(
    year = this.data.year,
    monthIndex = this.data.monthIndex,
    events = this.calendarEvents || {},
    selectedDate = this.data.selectedDate,
  ) {
    const today = getTodayString()
    const days = buildMonthDays(year, monthIndex, events, selectedDate).map((day) => ({
      ...day,
      isToday: day.date === today,
    }))

    return {
      monthTitle: getMonthTitle(year, monthIndex),
      showBackToToday: !isViewingToday(year, monthIndex, selectedDate, today),
      days,
    }
  },

  loadItems(options = {}) {
    const prevScope = this.snapshotScope || ''
    if (options.verifyFamilyAccess) {
      const canSilentVerifyPersonal =
        prevScope === 'personal' &&
        this.data.inventoryHasSnapshot === true &&
        !readCachedFamilyState() &&
        options.forceRefresh !== true
      if (!canSilentVerifyPersonal) {
        this.clearInventorySnapshot({
          preservePendingRestore: options.forceRefresh !== true && Boolean(this.pendingPanelRestore),
        })
      }
    }
    const hadSnapshot = this.data.inventoryHasSnapshot === true
    const requestId = (this.inventoryLoadRequestId || 0) + 1
    this.inventoryLoadRequestId = requestId
    this.setData({
      loading: true,
      inventoryView: buildInventoryLoadingState(hadSnapshot),
    })

    const loadAccessEpoch =
      typeof itemService.getInventoryAccessEpoch === 'function'
        ? itemService.getInventoryAccessEpoch()
        : null
    const loadTask = options.verifyFamilyAccess
      ? itemService.getItemsWithFamilyAccessCheckResult(options)
      : itemService.getItemsLoadResult({ ...options, throwOnRevoked: true })

    return loadTask
      .then((result) => {
        if (requestId !== this.inventoryLoadRequestId) return
        const currentScope = readCurrentInventoryScope()
        const resultScope = result && typeof result.scope === 'string' ? result.scope : ''
        const scopeMismatch = Boolean(
          currentScope &&
            ((resultScope && resultScope !== currentScope) ||
              (!resultScope && result && result.permissionState === 'valid' && currentScope === 'personal')),
        )
        const currentAccessEpoch =
          typeof itemService.getInventoryAccessEpoch === 'function'
            ? itemService.getInventoryAccessEpoch()
            : null
        const resultAccessEpoch =
          result && typeof result.accessEpoch === 'number' ? result.accessEpoch : null
        const accessEpochMismatch = Boolean(
          currentAccessEpoch !== null &&
            ((resultAccessEpoch !== null && resultAccessEpoch !== currentAccessEpoch) ||
              (resultAccessEpoch === null &&
                !options.verifyFamilyAccess &&
                loadAccessEpoch !== null &&
                loadAccessEpoch !== currentAccessEpoch)),
        )
        if (scopeMismatch || accessEpochMismatch) {
          this.pendingPanelRestore = null
          if (!options.verifyFamilyAccess) {
            this.invalidateRadarScroll()
            this.clearInventorySnapshot()
            return this.loadItems({ verifyFamilyAccess: true, forceRefresh: true })
          }
          const staleError = new Error(
            scopeMismatch ? '库存归属已变化，请重新读取' : '库存权限状态已变化，请重新核验',
          )
          staleError.code = scopeMismatch
            ? 'INVENTORY_SCOPE_CHANGED'
            : 'INVENTORY_ACCESS_UNVERIFIED'
          staleError.inventoryAccessUnverified = true
          throw staleError
        }
        const cachedFamily =
          result && (result.permissionState === 'revoked' || result.scope === 'personal')
            ? null
            : readCachedFamilyState()
        const resolvedScope = resolveInventoryScope(result, cachedFamily)
        const nextScope = resolvedScope.scope
        const nextScopeId = resolvedScope.scopeId
        const pendingRestore = this.pendingPanelRestore
        this.pendingPanelRestore = null

        if (prevScope === 'personal' && (nextScope !== 'personal' || (result && result.permissionState === 'revoked'))) {
          this.clearInventorySnapshot()
        }

        const items = (result && result.items) || []
        const allItems = items.map(decorate)
        const events = reminderService.getCalendarEvents(allItems)
        this.inventoryItems = allItems
        this.calendarEvents = events
        this.snapshotScope = nextScope
        this.snapshotScopeId = nextScopeId
        const patch = {
          stats: buildStats(allItems),
          radar: calendarRadar(items),
          loading: false,
          inventoryHasSnapshot: true,
          inventoryView: buildInventoryResultState(result),
          ...this.buildCalendarPatch(this.data.year, this.data.monthIndex, events, this.data.selectedDate),
          selectedDateText: formatDate(this.data.selectedDate),
          selectedItems: events[this.data.selectedDate] || [],
        }

        if (this.data.listPanelVisible && this.panelType) {
          if (this.panelType === 'item') {
            const found = allItems.find((item) => item._id === this.panelItemId)
            if (found) {
              Object.assign(patch, this.buildListPanel('item', allItems, this.panelItemId))
            } else {
              this.panelType = null
              this.panelItemId = null
              this.listPanelScrollOffset = 0
              patch.listPanelVisible = false
              patch.listPanelItems = []
              patch.listPanelScrollTop = 0
              this.setTabBar({ hidden: false })
            }
          } else {
            Object.assign(patch, this.buildListPanel(this.panelType, allItems))
          }
        } else if (
          pendingRestore &&
          pendingRestore.panelType &&
          nextScope === 'family' &&
          result &&
          result.permissionState !== 'revoked' &&
          pendingRestore.scopeId === nextScopeId
        ) {
          const restoredScrollTop = Number(pendingRestore.scrollTop) || 0
          this.panelType = pendingRestore.panelType
          this.panelItemId = null
          this.listPanelScrollOffset = restoredScrollTop
          Object.assign(patch, this.buildListPanel(this.panelType, allItems), {
            listPanelScrollTop: restoredScrollTop,
          })
          this.setTabBar({ hidden: true })
        }

        this.setData(patch)
      })
      .catch((error) => {
        if (requestId !== this.inventoryLoadRequestId) return
        this.pendingPanelRestore = null
        // 仅当同归属且同权限代次下本页并发写操作在途使缓存修订号变化时，等待写回执触发最新重读；
        // 家庭归属变化（INVENTORY_SCOPE_CHANGED）、权限未确认（INVENTORY_ACCESS_UNVERIFIED）或任何失权异常绝不延迟清屏
        if (
          (this.pendingWriteCount || 0) > 0 &&
          error &&
          error.code === 'INVENTORY_REVISION_CHANGED'
        ) {
          return
        }
        // 非核权补读遇家庭失权、权限未确认或归属变化：先立即清屏，再独立发起权限复核补读，绝不在等待期留旧家庭行
        if (
          !options.verifyFamilyAccess &&
          ((error &&
            (error.inventoryAccessRevoked ||
              error.code === 'INVENTORY_SCOPE_CHANGED' ||
              error.code === 'INVENTORY_ACCESS_UNVERIFIED')) ||
            isFamilyAccessError(error))
        ) {
          this.invalidateRadarScroll()
          this.clearInventorySnapshot()
          return this.loadItems({ verifyFamilyAccess: true, forceRefresh: true })
        }
        const viewError =
          isFamilyAccessError(error) && !(error && error.inventoryAccessUnverified)
            ? { ...(error || {}), inventoryAccessUnverified: true }
            : error
        const inventoryView = buildInventoryErrorState(viewError, hadSnapshot)
        const patch = {
          loading: false,
          inventoryView,
          inventoryHasSnapshot: inventoryView.retainSnapshot,
        }

        if (!inventoryView.retainSnapshot) {
          this.invalidateRadarScroll()
          this.clearInventorySnapshot()
          const allItems = []
          Object.assign(patch, {
            stats: buildStats(allItems),
            radar: calendarRadar(allItems),
            selectedItems: [],
            ...this.buildCalendarPatch(this.data.year, this.data.monthIndex, {}, this.data.selectedDate),
          })

          if (this.data.listPanelVisible && this.panelType) {
            Object.assign(patch, this.buildListPanel(this.panelType, allItems, this.panelItemId))
          }
        }

        this.setData(patch)
      })
  },

  handleInventoryRetry() {
    this.pendingPanelRestore = null
    this.invalidateRadarScroll()
    return this.loadItems({ verifyFamilyAccess: true, forceRefresh: true })
  },

  clearInventorySnapshot(options = {}) {
    this.snapshotScope = ''
    this.snapshotScopeId = ''
    if (!options.preservePendingRestore) {
      this.pendingPanelRestore = null
    }
    this.panelType = null
    this.panelItemId = null
    this.listPanelScrollOffset = 0
    this.inventoryItems = []
    this.calendarEvents = {}
    this.lastConsumption = null
    this.lastConsumedFoodId = null
    this.pendingWriteCount = 0
    this.clearEpoch = (this.clearEpoch || 0) + 1
    this.mutationRequestId = (this.mutationRequestId || 0) + 1
    if (this.radarScrollTimer) {
      clearTimeout(this.radarScrollTimer)
      this.radarScrollTimer = null
    }
    if (this.noticeTimer) clearTimeout(this.noticeTimer)
    this.setData({
      inventoryHasSnapshot: false,
      radarPulseClass: '',
      days: [],
      selectedItems: [],
      stats: buildStats([]),
      radar: calendarRadar([]),
      listPanelVisible: false,
      listPanelItems: [],
      listPanelTitle: '',
      listPanelSubtitle: '',
      listPanelScrollTop: 0,
      consuming: false,
      undoConsumeVisible: false,
      noticeMessage: '',
      noticeDisplay: '',
    })
    this.setTabBar({ hidden: false })
  },

  switchMonth(delta) {
    this.invalidateRadarScroll()
    const date = new Date(this.data.year, this.data.monthIndex + delta, 1)
    const year = date.getFullYear()
    const monthIndex = date.getMonth()
    const events = this.calendarEvents || {}
    const selectedDate = pickDateForMonth(year, monthIndex, events)
    this.setData({
      year,
      monthIndex,
      monthMotion: delta < 0 ? 'prev' : 'next',
      monthTick: !this.data.monthTick,
      dayTick: !this.data.dayTick,
      selectedDate,
      selectedDateText: formatDate(selectedDate),
      selectedItems: events[selectedDate] || [],
      ...this.buildCalendarPatch(year, monthIndex, events, selectedDate),
    })
  },

  handlePrevMonth() {
    this.switchMonth(-1)
  },

  handleNextMonth() {
    this.switchMonth(1)
  },

  handleToday() {
    this.invalidateRadarScroll()
    const now = new Date()
    const year = now.getFullYear()
    const monthIndex = now.getMonth()
    const today = getTodayString()
    const events = this.calendarEvents || {}
    this.setData({
      year,
      monthIndex,
      monthMotion: 'today',
      monthTick: !this.data.monthTick,
      dayTick: !this.data.dayTick,
      selectedDate: today,
      selectedDateText: formatDate(today),
      selectedItems: events[today] || [],
      ...this.buildCalendarPatch(year, monthIndex, events, today),
    })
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
      const currentYM = this.data.year * 12 + this.data.monthIndex
      const targetYM = targetYear * 12 + targetMonth
      patch.year = targetYear
      patch.monthIndex = targetMonth
      patch.monthMotion = targetYM < currentYM ? 'prev' : 'next'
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
      const target = matched[0]
      return {
        listPanelVisible: true,
        listPanelTitle: target ? target.name : '食材处理',
        listPanelSubtitle: '点击行可编辑 · 可直接用掉或删除',
        listPanelItems: matched,
        listPanelEmpty: matched.length ? '' : '该食材已不在当前库存中',
      }
    }

    const matched =
      type === 'expiring'
        ? source.filter((item) => item.bucket === 'expiring')
        : type === 'overdue'
          ? source.filter((item) => item.bucket === 'overdue')
          : source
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
    this.setData({
      ...this.buildListPanel(type, this.inventoryItems || []),
      listPanelScrollTop: 0,
    })
    this.setTabBar({ hidden: true })
  },

  handlePriorityItemTap(event) {
    this.invalidateRadarScroll()
    const id = event.currentTarget.dataset.id
    if (!id) return
    const target = (this.inventoryItems || []).find((item) => item._id === id)
    if (!target) {
      wx.navigateTo({ url: `${ITEM_FORM_URL}?id=${id}` })
      return
    }
    this.panelType = 'item'
    this.panelItemId = id
    this.listPanelScrollOffset = 0
    this.setData({
      ...this.buildListPanel('item', this.inventoryItems || [], id),
      listPanelScrollTop: 0,
    })
    this.setTabBar({ hidden: true })
  },

  handleListPanelScroll(event) {
    const scrollTop = Number(event && event.detail && event.detail.scrollTop)
    if (Number.isFinite(scrollTop) && scrollTop >= 0) {
      this.listPanelScrollOffset = scrollTop
    }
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

  noop() {},

  handleConsume(event) {
    this.invalidateRadarScroll()
    const id = event.currentTarget.dataset.id
    const food = (this.inventoryItems || []).find((item) => item._id === id)
    if (!food || this.data.consuming) return
    hapticLight()
    this.consumeFood(food)
  },

  consumeFood(food) {
    this.invalidateRadarScroll()
    if (!food || this.data.consuming) return

    const clearEpoch = this.clearEpoch || 0
    const mutationId = (this.mutationRequestId || 0) + 1
    this.mutationRequestId = mutationId
    this.pendingWriteCount = (this.pendingWriteCount || 0) + 1
    this.setData({ consuming: true, undoConsumeVisible: false })
    const consumeTask =
      food.updatedAt === undefined
        ? itemService.consumeItem(food._id)
        : itemService.consumeItem(food._id, food.updatedAt)

    return consumeTask
      .then((consumption) => {
        if ((this.clearEpoch || 0) !== clearEpoch) return
        this.pendingWriteCount = Math.max(0, (this.pendingWriteCount || 0) - 1)
        if (mutationId === this.mutationRequestId) {
          this.lastConsumption = consumption
          this.lastConsumedFoodId = food._id
          this.setData({ consuming: false })
          this.showNotice(buildConsumeMessage(consumption, food.name), { undoConsume: true })
        }
        return this.loadItems()
      })
      .catch((error) => {
        if ((this.clearEpoch || 0) !== clearEpoch) return
        this.pendingWriteCount = Math.max(0, (this.pendingWriteCount || 0) - 1)
        if (isFamilyAccessError(error)) {
          this.clearInventorySnapshot()
          return this.loadItems({ verifyFamilyAccess: true, forceRefresh: true })
        }
        if (mutationId === this.mutationRequestId) {
          this.setData({ consuming: false })
          if (error && error.code === 'ITEM_CHANGED') {
            wx.showToast({ title: '数量或状态刚更新，已刷新最新库存', icon: 'none' })
            return this.loadItems({ forceRefresh: true })
          }
          if (isItemNotFoundError(error)) {
            wx.showToast({ title: '这条食材刚才已被用完或删除，已为你刷新', icon: 'none' })
            return this.loadItems({ forceRefresh: true })
          }
          wx.showToast({ title: '库存更新失败', icon: 'none' })
        }
      })
  },

  handleUndoConsume() {
    this.invalidateRadarScroll()
    if (!this.lastConsumption || this.data.consuming) return
    if (this.noticeTimer) clearTimeout(this.noticeTimer)

    const clearEpoch = this.clearEpoch || 0
    const mutationId = (this.mutationRequestId || 0) + 1
    this.mutationRequestId = mutationId
    this.pendingWriteCount = (this.pendingWriteCount || 0) + 1
    const targetConsumption = this.lastConsumption
    this.setData({ consuming: true, undoConsumeVisible: false })
    return itemService
      .undoConsume(targetConsumption)
      .then(() => {
        if ((this.clearEpoch || 0) !== clearEpoch) return
        this.pendingWriteCount = Math.max(0, (this.pendingWriteCount || 0) - 1)
        if (mutationId === this.mutationRequestId) {
          this.lastConsumption = null
          this.lastConsumedFoodId = null
          this.setData({ consuming: false })
          this.showNotice('已撤销本次库存变更')
        }
        return this.loadItems()
      })
      .catch((error) => {
        if ((this.clearEpoch || 0) !== clearEpoch) return
        this.pendingWriteCount = Math.max(0, (this.pendingWriteCount || 0) - 1)
        if (isFamilyAccessError(error)) {
          this.clearInventorySnapshot()
          return this.loadItems({ verifyFamilyAccess: true, forceRefresh: true })
        }
        if (mutationId === this.mutationRequestId) {
          this.lastConsumption = null
          this.lastConsumedFoodId = null
          this.setData({ consuming: false, noticeMessage: '', undoConsumeVisible: false })
          if (error && error.code === 'ITEM_CHANGED') {
            wx.showToast({ title: '数量或状态刚更新，已刷新最新库存', icon: 'none' })
            return this.loadItems({ forceRefresh: true })
          }
          if (error && error.code === 'UNDO_EXPIRED') {
            wx.showToast({ title: error.message || '库存已清空或撤销时间已过，无法撤销', icon: 'none' })
            return this.loadItems({ forceRefresh: true })
          }
          wx.showToast({ title: '撤销失败，请检查当前库存', icon: 'none' })
        }
      })
  },

  handleEdit(event) {
    this.invalidateRadarScroll()
    const id = event.currentTarget.dataset.id
    if (!id) return
    wx.navigateTo({ url: `${ITEM_FORM_URL}?id=${id}` })
  },

  handleDelete(event) {
    this.invalidateRadarScroll()
    const { id, name } = event.currentTarget.dataset
    if (!id) return
    const matched = (this.inventoryItems || []).find((item) => item._id === id)
    const expectedUpdatedAt =
      matched && matched.updatedAt !== undefined ? matched.updatedAt : undefined

    wx.showModal({
      title: '确认删除',
      content: `确定删除「${name}」吗？`,
      confirmText: '删除',
      confirmColor: '#c94238',
      success: (res) => {
        if (!res.confirm) return
        const clearEpoch = this.clearEpoch || 0
        this.pendingWriteCount = (this.pendingWriteCount || 0) + 1
        if (typeof wx.showLoading === 'function') wx.showLoading({ title: '删除中' })
        const deleteTask =
          expectedUpdatedAt === undefined
            ? itemService.deleteItem(id)
            : itemService.deleteItem(id, expectedUpdatedAt)

        deleteTask
          .then(() => {
            if (typeof wx.hideLoading === 'function') wx.hideLoading()
            if ((this.clearEpoch || 0) !== clearEpoch) return
            this.pendingWriteCount = Math.max(0, (this.pendingWriteCount || 0) - 1)
            if (this.data.undoConsumeVisible && this.lastConsumption && this.lastConsumedFoodId !== id) {
              wx.showToast({ title: `已删除「${name}」`, icon: 'none' })
            } else {
              this.lastConsumption = null
              this.lastConsumedFoodId = null
              this.showNotice(`已删除「${name}」`)
            }
            return this.loadItems()
          })
          .catch((error) => {
            if (typeof wx.hideLoading === 'function') wx.hideLoading()
            if ((this.clearEpoch || 0) !== clearEpoch) return
            this.pendingWriteCount = Math.max(0, (this.pendingWriteCount || 0) - 1)
            if (isFamilyAccessError(error)) {
              this.clearInventorySnapshot()
              return this.loadItems({ verifyFamilyAccess: true, forceRefresh: true })
            }
            if (error && error.code === 'ITEM_CHANGED') {
              wx.showToast({ title: '数量或状态刚更新，已刷新最新库存', icon: 'none' })
              return this.loadItems({ forceRefresh: true })
            }
            if (isItemNotFoundError(error)) {
              wx.showToast({ title: '这条食材刚才已被用完或删除，已为你刷新', icon: 'none' })
              return this.loadItems({ forceRefresh: true })
            }
            wx.showToast({ title: '删除失败', icon: 'none' })
          })
      },
    })
  },

  showNotice(message, options = {}) {
    if (this.noticeTimer) clearTimeout(this.noticeTimer)
    const undoConsumeVisible = options.undoConsume === true
    this.setData({
      noticeMessage: message,
      noticeDisplay: message,
      undoConsumeVisible,
      noticeTick: !this.data.noticeTick,
    })
    this.noticeTimer = setTimeout(() => {
      this.lastConsumption = null
      this.lastConsumedFoodId = null
      this.setData({ noticeMessage: '', undoConsumeVisible: false })
    }, undoConsumeVisible ? 5000 : 2400)
  },
})
