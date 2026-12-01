const familyService = require('../../services/familyService')
const itemService = require('../../services/itemService')
const { CATEGORY_OPTIONS, HOME_ZONE_DEFINITIONS } = require('../../utils/constants')
const { addDays, formatDate, getTodayString } = require('../../utils/date')
const { getStarterFoodEntries } = require('../../utils/foodLexicon')
const { getConsumptionType } = require('../../utils/inventory')
const { buildInventoryLoadingState } = require('../../utils/inventoryLoadState')
const {
  ITEM_FORM_URL,
  SHARE_APP_INFO,
  buildStats,
  createInventoryPageMethods,
  getStatusBadgeText,
} = require('../../utils/inventoryPageBase')
const { buildHomeRadar, getItemBucket } = require('../../utils/mealRadar')
const { hapticLight, hapticMedium } = require('../../utils/motion')
const { getExpiryStatus } = require('../../utils/status')
const { getIngredientVisual } = require('../../utils/visualAssets')

const STARTER_FOOD_LIMIT = 12
const SEARCH_PREVIEW_LIMIT = 5
const SEARCH_DEBOUNCE_MS = 200
const ZONE_ICONS = { cold: '🧊', freeze: '❄️', door: '🥤', produce: '🥬', temp: '🌡️', ambient: '🍞' }
const EMPTY_SEARCH_PATCH = { searchPreviewVisible: false, searchPreviewItems: [], searchMatchCount: 0 }

function buildFamilyEntry(familyState) {
  if (familyState?.family) {
    const count = Number(familyState.family.memberCount)
    return {
      mode: 'family',
      badge: '家',
      title: familyState.family.name || '家庭冰箱',
      subtitle: Number.isFinite(count) && count > 0 ? `${count} 人共同管理 · 管理成员` : '家庭共享中 · 管理成员',
    }
  }
  return { mode: 'personal', badge: '私', title: '个人冰箱', subtitle: '仅自己可见 · 点此开启家人共享' }
}

const getZoneDefinition = (key) => HOME_ZONE_DEFINITIONS.find((zone) => zone.key === key)
const getZoneItems = (items, zone) => {
  const locs = zone.locations || [zone.location]
  return items.filter((item) => locs.includes(item.storageLocation))
}

function decorateItem(item) {
  const status = getExpiryStatus(item.expireDate)
  const thumb = getIngredientVisual(item)
  return {
    ...item,
    quantityText: item.quantityTracked === true ? `×${Number(item.quantity) || 1}` : '',
    expireDateText: formatDate(item.expireDate),
    statusLabel: status.label,
    statusHint: status.hint,
    badgeText: getStatusBadgeText(status),
    statusClass: status.className,
    bucket: getItemBucket({ expireDate: item.expireDate }),
    thumbImage: thumb.image,
    thumbType: thumb.type,
  }
}

const buildConsumeAction = (item) =>
  getConsumptionType(item || {}) === 'decrease'
    ? { consumeActionText: '用掉，数量减 1', consumeActionLabel: '用掉，数量减 1，可撤销' }
    : { consumeActionText: '用完，移出库存', consumeActionLabel: '用完，把这样食材移出库存，可撤销' }

const buildMood = (stats) =>
  !stats?.total
    ? { mascot: '/images/mascot/fridge-empty.png', title: '冰箱还是空的', desc: '点下面样板食材快速装满，或选分区手动添加' }
    : { mascot: '/images/mascot/fridge-happy.png' }

const homeRadarView = (items) => {
  const { levelClass, title, actionText } = buildHomeRadar(items)
  return { levelClass, title, actionText }
}

function buildHomeZones(items) {
  return HOME_ZONE_DEFINITIONS.map((zone) => {
    const zoneItems = getZoneItems(items, zone)
    return {
      ...zone,
      icon: ZONE_ICONS[zone.theme] || '🍱',
      itemCount: zoneItems.length,
      expiring: zoneItems.filter((item) => item.bucket === 'expiring').length,
      overdue: zoneItems.filter((item) => item.bucket === 'overdue').length,
      items: zoneItems.map(({ _id, name, quantityText, thumbImage, bucket, statusLabel, statusHint, badgeText, expireDateText }) => ({
        _id, name, quantityText, thumbImage, bucket, statusLabel, statusHint, badgeText, expireDateText,
      })),
    }
  })
}

function groupByCategory(items) {
  const groups = items.reduce((acc, item) => {
    const cat = item.category || '其他'
    ;(acc[cat] = acc[cat] || []).push(item)
    return acc
  }, {})
  return Object.keys(groups)
    .sort((a, b) => (CATEGORY_OPTIONS.indexOf(a) < 0 ? 99 : CATEGORY_OPTIONS.indexOf(a)) - (CATEGORY_OPTIONS.indexOf(b) < 0 ? 99 : CATEGORY_OPTIONS.indexOf(b)))
    .map((category) => ({ category, items: groups[category] }))
}

function filterByContext(items, context) {
  if (!context) return items
  if (context.kind === 'search') {
    const kw = String(context.keyword || '').trim().toLowerCase()
    return items.filter((item) => String(item.name || '').toLowerCase().includes(kw))
  }
  const zone = context.zoneKey ? getZoneDefinition(context.zoneKey) : null
  const pool = zone ? getZoneItems(items, zone) : items
  if (context.filter === 'expiring' || context.filter === 'overdue') {
    return pool.filter((item) => item.bucket === context.filter)
  }
  return pool
}

function buildSearchPreview(items, rawKeyword) {
  const keyword = String(rawKeyword || '').trim()
  if (!keyword) return { ...EMPTY_SEARCH_PATCH }
  const matched = filterByContext(items || [], { kind: 'search', keyword })
  return {
    searchPreviewVisible: true,
    searchMatchCount: matched.length,
    searchPreviewItems: matched.slice(0, SEARCH_PREVIEW_LIMIT).map(
      ({ _id, name, quantityText, storageLocation, expireDateText, bucket, badgeText }) => ({
        _id, name, quantityText, storageLocation, expireDateText, bucket, badgeText,
      }),
    ),
  }
}

function buildStarterFoods(selectedKeys = []) {
  const selected = new Set(selectedKeys)
  return getStarterFoodEntries(STARTER_FOOD_LIMIT).map((entry, index) => {
    const key = `${entry.name}-${index}`
    return { ...entry, key, selected: selected.has(key), meta: `${entry.category} · ${entry.storageLocation} · ${entry.shelfLifeDays}天` }
  })
}

function buildStarterPayload(entry) {
  const productionDate = getTodayString()
  return {
    name: entry.name,
    category: entry.category,
    quantityTracked: false,
    quantity: 1,
    unit: '',
    productionDate,
    shelfLifeDays: entry.shelfLifeDays,
    expireDate: addDays(productionDate, entry.shelfLifeDays),
    storageLocation: entry.storageLocation,
    note: '样板冰箱快速添加，可按实际情况修改',
    source: 'manual',
  }
}

const isPointInRect = (point, rect) =>
  Boolean(point && rect && point.clientX >= rect.left && point.clientX <= rect.right && point.clientY >= rect.top && point.clientY <= rect.bottom)

const sharedMethods = createInventoryPageMethods({
  itemService,
  familyService,
  getWx: () => wx,
  setTimeoutFn: (...args) => setTimeout(...args),
  clearTimeoutFn: (...args) => clearTimeout(...args),
  buildLoadedPatch(rawItems, { result, cachedFamily, nextScope, nextScopeId, pendingRestore }) {
    const allItems = rawItems.map(decorateItem)
    this.inventoryItems = allItems
    const patch = {
      itemCount: allItems.length,
      familyEntry: buildFamilyEntry(nextScope === 'personal' ? null : cachedFamily),
      homeMood: buildMood(buildStats(allItems)),
      homeRadar: homeRadarView(allItems),
      homeZones: buildHomeZones(allItems),
      starterFoods: allItems.length ? [] : buildStarterFoods(this.data.selectedStarterKeys),
    }

    if (allItems.length === 0 && (this.data.searchKeyword || this.data.searchPreviewVisible)) {
      if (this.searchTimer) { clearTimeout(this.searchTimer); this.searchTimer = null }
      Object.assign(patch, { searchKeyword: '', ...EMPTY_SEARCH_PATCH })
    } else if (this.data.searchPreviewVisible && this.data.searchKeyword) {
      Object.assign(patch, buildSearchPreview(allItems, this.data.searchKeyword))
    }

    if (this.data.listPanelVisible && this.panelContext) {
      Object.assign(patch, this.buildListPanel(this.panelContext, allItems))
    } else if (
      pendingRestore?.panelContext && nextScope === 'family' &&
      result?.permissionState !== 'revoked' && pendingRestore.scopeId === nextScopeId
    ) {
      const scrollTop = Number(pendingRestore.scrollTop) || 0
      this.panelContext = pendingRestore.panelContext
      this.listPanelScrollOffset = scrollTop
      Object.assign(patch, this.buildListPanel(this.panelContext, allItems), { listPanelScrollTop: scrollTop })
      this.setTabBar({ hidden: true })
    }

    if (this.data.foodDetailVisible && this.data.selectedFood) {
      const freshFood = allItems.find((item) => item._id === this.data.selectedFood._id)
      if (freshFood) {
        const nextSelected = { ...freshFood, ...buildConsumeAction(freshFood) }
        patch.selectedFood = nextSelected
        patch.detailViewFood = nextSelected
      } else {
        patch.foodDetailVisible = false
        patch.selectedFood = null
        this.setTabBar({ hidden: Boolean(patch.listPanelVisible || this.data.listPanelVisible) })
      }
    }
    return patch
  },
  buildClearData: () => ({
    familyEntry: buildFamilyEntry(null),
    itemCount: 0,
    homeZones: [],
    homeRadar: homeRadarView([]),
    homeMood: buildMood(null),
    starterSaving: false,
    ...EMPTY_SEARCH_PATCH,
    listPanelGroups: [],
    selectedFood: null,
    detailViewFood: null,
    foodDetailVisible: false,
    draggingFood: null,
    draggingFoodVisible: false,
    dragOverTray: false,
  }),
  buildClearedErrorPatch() {
    return {
      itemCount: 0,
      familyEntry: buildFamilyEntry(null),
      homeMood: buildMood(null),
      homeRadar: homeRadarView([]),
      homeZones: buildHomeZones([]),
    }
  },
  onClearExtra() {
    this.panelContext = null
    this.consumeTrayRect = null
    this.suppressFoodTap = false
    this.starterSaveEpoch = (this.starterSaveEpoch || 0) + 1
    if (this.searchTimer) { clearTimeout(this.searchTimer); this.searchTimer = null }
    if (this.starterLoadingVisible) {
      this.starterLoadingVisible = false
      if (typeof wx.hideLoading === 'function') wx.hideLoading()
    }
  },
  onDeleteClosed() {
    this.setData({ foodDetailVisible: false, selectedFood: null })
    this.setTabBar({ hidden: this.data.listPanelVisible })
  },
})

Page({
  data: {
    loading: true,
    inventoryHasSnapshot: false,
    inventoryView: buildInventoryLoadingState(false),
    familyEntry: buildFamilyEntry(null),
    homeMood: buildMood(null),
    homeRadar: homeRadarView([]),
    itemCount: 0,
    homeZones: [],
    starterFoods: [],
    selectedStarterKeys: [],
    starterSaving: false,
    noticeMessage: '',
    noticeDisplay: '',
    noticeTick: false,
    searchKeyword: '',
    ...EMPTY_SEARCH_PATCH,
    listPanelVisible: false,
    listPanelTitle: '',
    listPanelSubtitle: '',
    listPanelGroups: [],
    listPanelEmpty: '',
    listPanelScrollTop: 0,
    foodDetailVisible: false,
    selectedFood: null,
    detailViewFood: null,
    draggingFood: null,
    draggingFoodVisible: false,
    dragOverTray: false,
    dragX: 0,
    dragY: 0,
    undoConsumeVisible: false,
    consuming: false,
  },

  ...sharedMethods,

  onShow() {
    this.setTabBar({ selected: 0, hidden: this.data.listPanelVisible || this.data.foodDetailVisible })
    this.pendingPanelRestore =
      this.data.listPanelVisible && this.panelContext && this.snapshotScope === 'family' && this.snapshotScopeId
        ? { scopeId: this.snapshotScopeId, panelContext: { ...this.panelContext }, scrollTop: this.listPanelScrollOffset || 0 }
        : null
    this.loadItems({ verifyFamilyAccess: true })
  },

  onUnload() {
    if (this.noticeTimer) clearTimeout(this.noticeTimer)
    if (this.searchTimer) clearTimeout(this.searchTimer)
    if (this.starterLoadingVisible) {
      this.starterLoadingVisible = false
      if (typeof wx.hideLoading === 'function') wx.hideLoading()
    }
  },

  onPullDownRefresh() {
    this.pendingPanelRestore = null
    this.loadItems({ verifyFamilyAccess: true, forceRefresh: true }).finally(() => wx.stopPullDownRefresh())
  },

  onShareAppMessage() {
    return { ...SHARE_APP_INFO }
  },

  handleInventoryRetry() {
    this.pendingPanelRestore = null
    return this.loadItems({ verifyFamilyAccess: true, forceRefresh: true })
  },

  buildListPanel(context, items) {
    const matched = filterByContext(items || this.inventoryItems || [], context)
    return {
      listPanelVisible: true,
      listPanelTitle: context.title,
      listPanelSubtitle: `${context.subtitle} · ${matched.length} 项`,
      listPanelGroups: groupByCategory(matched),
      listPanelEmpty: matched.length ? '' : context.emptyText || '这里暂时没有食材',
    }
  },

  openListPanel(context) {
    this.panelContext = context
    this.listPanelScrollOffset = 0
    this.setData({ ...this.buildListPanel(context, this.inventoryItems || []), listPanelScrollTop: 0 })
    this.setTabBar({ hidden: true })
  },

  handleCloseListPanel() {
    this.panelContext = null
    this.pendingPanelRestore = null
    this.listPanelScrollOffset = 0
    this.setData({ listPanelVisible: false, listPanelScrollTop: 0 })
    this.setTabBar({ hidden: this.data.foodDetailVisible })
  },

  handleRadarTap() {
    if (!(this.inventoryItems || []).length) return
    const app = getApp()
    if (app?.globalData) app.globalData.scrollToRadar = true
    wx.switchTab({ url: '/pages/calendar/calendar' })
  },

  handleFamilyTap() {
    wx.navigateTo({ url: '/pages/family/family' })
  },

  handleZoneAdd(event) {
    const location = encodeURIComponent(event.currentTarget.dataset.location || '')
    wx.navigateTo({ url: `${ITEM_FORM_URL}?storageLocation=${location}&smartRecommend=1` })
  },

  handleZoneSummaryTap(event) {
    const { zoneKey, filter = 'all' } = event.currentTarget.dataset
    const zone = getZoneDefinition(zoneKey)
    if (!zone) return
    const meta = {
      all: { subtitle: '全部库存', emptyText: `${zone.name}暂时没有食材` },
      expiring: { subtitle: '临期食材（3天内）', emptyText: `${zone.name}暂时没有临期食材` },
      overdue: { subtitle: '已过期食材', emptyText: `${zone.name}暂时没有已过期食材` },
    }[filter] || { subtitle: '全部库存', emptyText: `${zone.name}暂时没有食材` }
    this.openListPanel({ kind: 'zone', zoneKey, filter, title: zone.name, ...meta })
  },

  handleSearchInput(event) {
    const value = event.detail.value
    this.setData({ searchKeyword: value })
    if (this.searchTimer) { clearTimeout(this.searchTimer); this.searchTimer = null }
    const keyword = String(value || '').trim()
    if (!keyword) { this.setData({ ...EMPTY_SEARCH_PATCH }); return }
    this.searchTimer = setTimeout(() => {
      this.searchTimer = null
      this.setData(buildSearchPreview(this.inventoryItems || [], keyword))
    }, SEARCH_DEBOUNCE_MS)
  },

  handleSearchClear() {
    if (this.searchTimer) { clearTimeout(this.searchTimer); this.searchTimer = null }
    if (!this.data.searchKeyword && !this.data.searchPreviewVisible) return
    this.setData({ searchKeyword: '', ...EMPTY_SEARCH_PATCH })
  },

  handleStarterTap(event) {
    const key = event.currentTarget.dataset.key
    const keys = this.data.selectedStarterKeys.includes(key)
      ? this.data.selectedStarterKeys.filter((k) => k !== key)
      : this.data.selectedStarterKeys.concat(key)
    this.setData({ selectedStarterKeys: keys, starterFoods: buildStarterFoods(keys) })
  },

  handleStarterSave() {
    if (this.data.starterSaving) return
    const selectedFoods = this.data.starterFoods.filter((item) => item.selected)
    if (!selectedFoods.length) return

    const clearEpoch = this.clearEpoch || 0
    const saveEpoch = (this.starterSaveEpoch || 0) + 1
    this.starterSaveEpoch = saveEpoch
    this.setData({ starterSaving: true })
    if (typeof wx.showLoading === 'function') { this.starterLoadingVisible = true; wx.showLoading({ title: '添加中' }) }

    const hideLoading = () => {
      if (this.starterLoadingVisible) {
        this.starterLoadingVisible = false
        if (typeof wx.hideLoading === 'function') wx.hideLoading()
      }
    }

    let aborted = false
    let settled = 0
    let okCount = 0
    let failCount = 0
    const isStale = () => aborted || saveEpoch !== this.starterSaveEpoch || (this.clearEpoch || 0) !== clearEpoch
    const finishIfDone = () => {
      if (settled < selectedFoods.length || isStale()) return
      hideLoading()
      this.setData({ starterSaving: false, selectedStarterKeys: [], starterFoods: buildStarterFoods([]) })
      this.showNotice(failCount > 0 ? `已添加 ${okCount} 样，${failCount} 样失败` : `已添加 ${okCount} 样到样板冰箱`)
      this.loadItems()
    }

    selectedFoods.forEach((food) => {
      itemService.createItem(buildStarterPayload(food))
        .then(() => { if (!isStale()) { okCount += 1; settled += 1; finishIfDone() } })
        .catch((error) => {
          if (isStale()) return
          if (this.isFamilyAccessError(error)) {
            aborted = true
            hideLoading()
            this.clearInventorySnapshot()
            this.loadItems({ verifyFamilyAccess: true, forceRefresh: true })
            return
          }
          failCount += 1
          settled += 1
          finishIfDone()
        })
    })
  },

  handleSearchConfirm() {
    const keyword = String(this.data.searchKeyword || '').trim()
    if (!keyword) return
    if (this.searchTimer) { clearTimeout(this.searchTimer); this.searchTimer = null }
    this.openListPanel({
      kind: 'search', keyword, title: '搜索结果', subtitle: `关键词「${keyword}」`, emptyText: '没有找到相关食材，换个名称试试',
    })
  },

  handleFoodTouchStart() { this.suppressFoodTap = false },

  handleFoodTap(event) {
    if (this.suppressFoodTap) { this.suppressFoodTap = false; return }
    const food = (this.inventoryItems || []).find((item) => item._id === event.currentTarget.dataset.id)
    if (!food) return
    const nextSelected = { ...food, ...buildConsumeAction(food) }
    this.setData({ selectedFood: nextSelected, detailViewFood: nextSelected, foodDetailVisible: true })
    this.setTabBar({ hidden: true })
  },

  handleListRowTap(event) {
    this.suppressFoodTap = false
    this.handleFoodTap(event)
  },

  handleListConsume(event) {
    const food = (this.inventoryItems || []).find((item) => item._id === event.currentTarget.dataset.id)
    if (!food || this.data.consuming) return
    hapticLight()
    this.consumeFood(food)
  },

  handleFoodLongPress(event) {
    const food = (this.inventoryItems || []).find((item) => item._id === event.currentTarget.dataset.id)
    const point = event.touches?.[0]
    if (!food || !point || this.data.consuming) return
    this.suppressFoodTap = true
    this.lastDragPaint = 0
    hapticLight()
    wx.createSelectorQuery().select('.consume-tray').boundingClientRect((rect) => { this.consumeTrayRect = rect || null }).exec()
    this.setData({ draggingFood: food, draggingFoodVisible: true, dragOverTray: false, dragX: point.clientX, dragY: point.clientY })
  },

  handleFoodTouchMove(event) {
    if (!this.data.draggingFoodVisible) return
    const point = event.touches?.[0]
    if (!point) return
    const dragOverTray = isPointInRect(point, this.consumeTrayRect)
    if (dragOverTray && !this.data.dragOverTray) hapticLight()
    const now = Date.now()
    if (now - this.lastDragPaint < 10 && dragOverTray === this.data.dragOverTray) return
    this.lastDragPaint = now
    this.setData({ dragX: point.clientX, dragY: point.clientY, dragOverTray })
  },

  handleFoodTouchEnd(event) {
    if (!this.data.draggingFoodVisible) return
    const point = event?.type !== 'touchcancel' && event?.changedTouches?.[0]
    const food = this.data.draggingFood
    const dropped = isPointInRect(point, this.consumeTrayRect)
    this.consumeTrayRect = null
    this.setData({ draggingFood: null, draggingFoodVisible: false, dragOverTray: false })
    if (dropped && food) { hapticMedium(); this.consumeFood(food) }
  },

  handleDetailConsume() {
    const selected = this.data.selectedFood
    if (!selected || this.data.consuming) return
    const food = (this.inventoryItems || []).find((item) => item._id === selected._id)
    if (!food) return
    hapticLight()
    this.setData({ foodDetailVisible: false, selectedFood: null })
    this.setTabBar({ hidden: this.data.listPanelVisible })
    this.consumeFood(food)
  },

  handleCloseFoodDetail() {
    this.setData({ foodDetailVisible: false, selectedFood: null })
    this.setTabBar({ hidden: this.data.listPanelVisible })
  },

  handleEdit(event) {
    const id = event.currentTarget.dataset.id || this.data.selectedFood?._id
    if (!id) return
    this.setData({ foodDetailVisible: false, selectedFood: null })
    wx.navigateTo({ url: `${ITEM_FORM_URL}?id=${id}` })
  },

  handleDelete(event) {
    const { id, name } = event.currentTarget.dataset
    const targetId = id || this.data.selectedFood?._id
    const targetName = name || this.data.selectedFood?.name
    const matched = (this.inventoryItems || []).find((item) => item._id === targetId)
    const expectedUpdatedAt =
      matched?.updatedAt !== undefined
        ? matched.updatedAt
        : (this.data.selectedFood?._id === targetId ? this.data.selectedFood.updatedAt : undefined)
    this.confirmDelete(targetId, targetName, expectedUpdatedAt)
  },
})
