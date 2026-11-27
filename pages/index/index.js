const familyService = require('../../services/familyService')
const itemService = require('../../services/itemService')
const { CATEGORY_OPTIONS, HOME_ZONE_DEFINITIONS } = require('../../utils/constants')
const { addDays, formatDate, getTodayString } = require('../../utils/date')
const { getStarterFoodEntries } = require('../../utils/foodLexicon')
const {
  getConsumptionType,
  getQuantityAfterConsumption,
} = require('../../utils/inventory')
const {
  buildInventoryErrorState,
  buildInventoryLoadingState,
  buildInventoryResultState,
} = require('../../utils/inventoryLoadState')
const { buildHomeRadar, getItemBucket } = require('../../utils/mealRadar')
const { hapticLight, hapticMedium } = require('../../utils/motion')
const { getExpiryStatus } = require('../../utils/status')
const { getIngredientVisual } = require('../../utils/visualAssets')

const ITEM_FORM_URL = '/pkg-add/item-form/item-form'
const SHARE_TITLE = '冰箱小雷达｜微信里的冰箱食材库存管理小程序'
const SHARE_PATH = '/pages/index/index'
const SHARE_IMAGE = '/images/mascot/fridge-happy.png'
const STARTER_FOOD_LIMIT = 12
const SEARCH_PREVIEW_LIMIT = 5
const SEARCH_DEBOUNCE_MS = 200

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

function buildFamilyEntry(familyState) {
  if (familyState && familyState.family) {
    const memberCount = Number(familyState.family.memberCount)
    const subtitle =
      Number.isFinite(memberCount) && memberCount > 0
        ? `${memberCount} 人共同管理 · 管理成员`
        : '家庭共享中 · 管理成员'
    return {
      mode: 'family',
      badge: '家',
      title: familyState.family.name || '家庭冰箱',
      subtitle,
    }
  }

  return {
    mode: 'personal',
    badge: '私',
    title: '个人冰箱',
    subtitle: '仅自己可见 · 点此开启家人共享',
  }
}

function getZoneDefinition(key) {
  return HOME_ZONE_DEFINITIONS.find((zone) => zone.key === key)
}

function bucketOf(expireDate) {
  return getItemBucket({ expireDate })
}

function decorateItem(item) {
  const status = getExpiryStatus(item.expireDate)
  const thumb = getIngredientVisual(item)
  const badgeText = getStatusBadgeText(status)

  return {
    ...item,
    quantityText:
      item.quantityTracked === true ? `×${Number(item.quantity) || 1}` : '',
    expireDateText: formatDate(item.expireDate),
    statusLabel: status.label,
    statusHint: status.hint,
    badgeText,
    statusClass: status.className,
    bucket: bucketOf(item.expireDate),
    thumbImage: thumb.image,
    thumbType: thumb.type,
  }
}

// 详情面板「用掉」按钮文案：只根据本地数据预告语义，真正结果以服务返回的 type 为准。
function buildConsumeAction(item) {
  if (getConsumptionType(item || {}) === 'decrease') {
    return {
      consumeActionText: '用掉，数量减 1',
      consumeActionLabel: '用掉，数量减 1，可撤销',
    }
  }

  return {
    consumeActionText: '用完，移出库存',
    consumeActionLabel: '用完，把这样食材移出库存，可撤销',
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

function buildStats(items) {
  return {
    total: items.length,
    expiring: items.filter((item) => item.bucket === 'expiring').length,
    overdue: items.filter((item) => item.bucket === 'overdue').length,
  }
}

function buildMood(stats) {
  if (!stats || !stats.total) {
    return {
      mascot: '/images/mascot/fridge-empty.png',
      title: '冰箱还是空的',
      desc: '点下面样板食材快速装满，或选分区手动添加',
    }
  }

  return { mascot: '/images/mascot/fridge-happy.png' }
}

const ZONE_ICONS = {
  cold: '🧊',
  freeze: '❄️',
  door: '🥤',
  produce: '🥬',
  temp: '🌡️',
  ambient: '🍞',
}

function getZoneItems(items, zone) {
  const locations = zone.locations || [zone.location]

  return items.filter((item) => locations.includes(item.storageLocation))
}

function homeRadarView(items) {
  const { levelClass, title, actionText } = buildHomeRadar(items)
  return { levelClass, title, actionText }
}

function buildHomeZones(items) {
  return HOME_ZONE_DEFINITIONS.map((zone) => {
    const zoneItems = getZoneItems(items, zone)
    const expiring = zoneItems.filter((item) => item.bucket === 'expiring').length
    const overdue = zoneItems.filter((item) => item.bucket === 'overdue').length

    return {
      ...zone,
      icon: ZONE_ICONS[zone.theme] || '🍱',
      itemCount: zoneItems.length,
      expiring,
      overdue,
      items: zoneItems.map(
        ({
          _id,
          name,
          quantityText,
          thumbImage,
          bucket,
          statusLabel,
          statusHint,
          badgeText,
          expireDateText,
        }) => ({
          _id,
          name,
          quantityText,
          thumbImage,
          bucket,
          statusLabel,
          statusHint,
          badgeText,
          expireDateText,
        }),
      ),
    }
  })
}

function groupByCategory(items) {
  const groups = items.reduce((acc, item) => {
    const category = item.category || '其他'
    ;(acc[category] = acc[category] || []).push(item)
    return acc
  }, {})

  return Object.keys(groups)
    .sort((left, right) => {
      const leftIndex = CATEGORY_OPTIONS.indexOf(left)
      const rightIndex = CATEGORY_OPTIONS.indexOf(right)
      return (leftIndex < 0 ? 99 : leftIndex) - (rightIndex < 0 ? 99 : rightIndex)
    })
    .map((category) => ({ category, items: groups[category] }))
}

function filterByContext(items, context) {
  if (!context) return items

  if (context.kind === 'search') {
    const keyword = String(context.keyword || '').trim().toLowerCase()
    return items.filter((item) =>
      String(item.name || '').toLowerCase().includes(keyword),
    )
  }

  let pool = items
  if (context.zoneKey) {
    const zone = getZoneDefinition(context.zoneKey)
    if (zone) pool = getZoneItems(items, zone)
  }
  if (context.filter === 'expiring') {
    return pool.filter((item) => item.bucket === 'expiring')
  }
  if (context.filter === 'overdue') {
    return pool.filter((item) => item.bucket === 'overdue')
  }
  return pool
}

function buildSearchPreview(items, rawKeyword) {
  const keyword = String(rawKeyword || '').trim()
  if (!keyword) {
    return {
      searchPreviewVisible: false,
      searchPreviewItems: [],
      searchMatchCount: 0,
    }
  }
  const matched = filterByContext(items || [], { kind: 'search', keyword })
  return {
    searchPreviewVisible: true,
    searchMatchCount: matched.length,
    searchPreviewItems: matched.slice(0, SEARCH_PREVIEW_LIMIT).map(
      ({ _id, name, quantityText, storageLocation, expireDateText, bucket, badgeText }) => ({
        _id,
        name,
        quantityText,
        storageLocation,
        expireDateText,
        bucket,
        badgeText,
      }),
    ),
  }
}

function getStarterKey(entry, index) {
  return `${entry.name}-${index}`
}

function buildStarterFoods(selectedKeys = []) {
  const selectedMap = selectedKeys.reduce((map, key) => {
    map[key] = true
    return map
  }, {})

  return getStarterFoodEntries(STARTER_FOOD_LIMIT).map((entry, index) => {
    const key = getStarterKey(entry, index)

    return {
      ...entry,
      key,
      selected: Boolean(selectedMap[key]),
      meta: `${entry.category} · ${entry.storageLocation} · ${entry.shelfLifeDays}天`,
    }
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
    searchPreviewVisible: false,
    searchPreviewItems: [],
    searchMatchCount: 0,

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

  onShow() {
    this.setTabBar({
      selected: 0,
      hidden: this.data.listPanelVisible || this.data.foodDetailVisible,
    })
    if (
      this.data.listPanelVisible &&
      this.panelContext &&
      this.snapshotScope === 'family' &&
      this.snapshotScopeId
    ) {
      this.pendingPanelRestore = {
        scopeId: this.snapshotScopeId,
        panelContext: { ...this.panelContext },
        scrollTop: this.listPanelScrollOffset || 0,
      }
    } else {
      this.pendingPanelRestore = null
    }
    this.loadItems({ verifyFamilyAccess: true })
  },

  setTabBar(patch) {
    const tabBar = typeof this.getTabBar === 'function' && this.getTabBar()
    if (tabBar) {
      tabBar.setData(patch)
    }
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

        // 个人态静默核权后发现已切入家庭或权限变化时，立即清空旧个人浮层与撤销态
        if (prevScope === 'personal' && (nextScope !== 'personal' || (result && result.permissionState === 'revoked'))) {
          this.clearInventorySnapshot()
        }

        const items = (result && result.items) || []
        const allItems = items.map(decorateItem)
        this.inventoryItems = allItems
        this.snapshotScope = nextScope
        this.snapshotScopeId = nextScopeId
        const patch = {
          itemCount: allItems.length,
          familyEntry: buildFamilyEntry(nextScope === 'personal' ? null : cachedFamily),
          homeMood: buildMood(buildStats(allItems)),
          homeRadar: homeRadarView(allItems),
          homeZones: buildHomeZones(allItems),
          starterFoods: allItems.length ? [] : buildStarterFoods(this.data.selectedStarterKeys),
          loading: false,
          inventoryHasSnapshot: true,
          inventoryView: buildInventoryResultState(result),
        }

        if (allItems.length === 0 && (this.data.searchKeyword || this.data.searchPreviewVisible)) {
          if (this.searchTimer) {
            clearTimeout(this.searchTimer)
            this.searchTimer = null
          }
          Object.assign(patch, {
            searchKeyword: '',
            searchPreviewVisible: false,
            searchPreviewItems: [],
            searchMatchCount: 0,
          })
        } else if (this.data.searchPreviewVisible && this.data.searchKeyword) {
          Object.assign(patch, buildSearchPreview(allItems, this.data.searchKeyword))
        }

        if (this.data.listPanelVisible && this.panelContext) {
          Object.assign(patch, this.buildListPanel(this.panelContext, allItems))
        } else if (
          pendingRestore &&
          pendingRestore.panelContext &&
          nextScope === 'family' &&
          result &&
          result.permissionState !== 'revoked' &&
          pendingRestore.scopeId === nextScopeId
        ) {
          const restoredScrollTop = Number(pendingRestore.scrollTop) || 0
          this.panelContext = pendingRestore.panelContext
          this.listPanelScrollOffset = restoredScrollTop
          Object.assign(patch, this.buildListPanel(this.panelContext, allItems), {
            listPanelScrollTop: restoredScrollTop,
          })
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
          this.clearInventorySnapshot()
          const allItems = []
          Object.assign(patch, {
            itemCount: 0,
            familyEntry: buildFamilyEntry(null),
            homeMood: buildMood(null),
            homeRadar: homeRadarView(allItems),
            homeZones: buildHomeZones(allItems),
          })

          if (this.data.listPanelVisible && this.panelContext) {
            Object.assign(patch, this.buildListPanel(this.panelContext, allItems))
          }
        }

        this.setData(patch)
      })
  },

  handleInventoryRetry() {
    this.pendingPanelRestore = null
    return this.loadItems({ verifyFamilyAccess: true, forceRefresh: true })
  },

  clearInventorySnapshot(options = {}) {
    this.snapshotScope = ''
    this.snapshotScopeId = ''
    if (!options.preservePendingRestore) {
      this.pendingPanelRestore = null
    }
    this.inventoryItems = []
    this.panelContext = null
    this.listPanelScrollOffset = 0
    this.lastConsumption = null
    this.lastConsumedFoodId = null
    this.consumeTrayRect = null
    this.suppressFoodTap = false
    this.pendingWriteCount = 0
    this.clearEpoch = (this.clearEpoch || 0) + 1
    this.starterSaveEpoch = (this.starterSaveEpoch || 0) + 1
    this.mutationRequestId = (this.mutationRequestId || 0) + 1
    if (this.noticeTimer) clearTimeout(this.noticeTimer)
    if (this.searchTimer) {
      clearTimeout(this.searchTimer)
      this.searchTimer = null
    }
    if (this.starterLoadingVisible) {
      this.starterLoadingVisible = false
      if (typeof wx.hideLoading === 'function') wx.hideLoading()
    }
    this.setData({
      inventoryHasSnapshot: false,
      familyEntry: buildFamilyEntry(null),
      itemCount: 0,
      homeZones: [],
      homeRadar: homeRadarView([]),
      homeMood: buildMood(null),
      starterSaving: false,
      searchPreviewVisible: false,
      searchPreviewItems: [],
      searchMatchCount: 0,
      listPanelVisible: false,
      listPanelGroups: [],
      listPanelTitle: '',
      listPanelSubtitle: '',
      listPanelScrollTop: 0,
      selectedFood: null,
      detailViewFood: null,
      foodDetailVisible: false,
      draggingFood: null,
      draggingFoodVisible: false,
      dragOverTray: false,
      consuming: false,
      undoConsumeVisible: false,
      noticeMessage: '',
      noticeDisplay: '',
    })
    this.setTabBar({ hidden: false })
  },

  buildListPanel(context, items) {
    const matched = filterByContext(items || (this.inventoryItems || []), context)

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
    this.setData({
      ...this.buildListPanel(context, (this.inventoryItems || [])),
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
    this.panelContext = null
    this.pendingPanelRestore = null
    this.listPanelScrollOffset = 0
    this.setData({ listPanelVisible: false, listPanelScrollTop: 0 })
    this.setTabBar({ hidden: this.data.foodDetailVisible })
  },

  noop() {},

  handleRadarTap() {
    if (!(this.inventoryItems || []).length) return
    const app = getApp()
    if (app && app.globalData) app.globalData.scrollToRadar = true
    wx.switchTab({ url: '/pages/calendar/calendar' })
  },

  handleFamilyTap() {
    wx.navigateTo({ url: '/pages/family/family' })
  },

  handleZoneAdd(event) {
    const location = encodeURIComponent(event.currentTarget.dataset.location || '')
    wx.navigateTo({
      url: `${ITEM_FORM_URL}?storageLocation=${location}&smartRecommend=1`,
    })
  },

  handleZoneSummaryTap(event) {
    const { zoneKey, filter = 'all' } = event.currentTarget.dataset
    const zone = getZoneDefinition(zoneKey)
    if (!zone) return
    const filterMap = {
      all: { subtitle: '全部库存', emptyText: `${zone.name}暂时没有食材` },
      expiring: { subtitle: '临期食材（3天内）', emptyText: `${zone.name}暂时没有临期食材` },
      overdue: { subtitle: '已过期食材', emptyText: `${zone.name}暂时没有已过期食材` },
    }
    const meta = filterMap[filter] || filterMap.all
    this.openListPanel({
      kind: 'zone',
      zoneKey,
      filter,
      title: zone.name,
      subtitle: meta.subtitle,
      emptyText: meta.emptyText,
    })
  },

  handleSearchInput(event) {
    const value = event.detail.value
    this.setData({ searchKeyword: value })
    if (this.searchTimer) {
      clearTimeout(this.searchTimer)
      this.searchTimer = null
    }
    const keyword = String(value || '').trim()
    if (!keyword) {
      this.setData({
        searchPreviewVisible: false,
        searchPreviewItems: [],
        searchMatchCount: 0,
      })
      return
    }
    this.searchTimer = setTimeout(() => {
      this.searchTimer = null
      this.setData(buildSearchPreview(this.inventoryItems || [], keyword))
    }, SEARCH_DEBOUNCE_MS)
  },

  handleSearchClear() {
    if (this.searchTimer) {
      clearTimeout(this.searchTimer)
      this.searchTimer = null
    }
    if (!this.data.searchKeyword && !this.data.searchPreviewVisible) return
    this.setData({
      searchKeyword: '',
      searchPreviewVisible: false,
      searchPreviewItems: [],
      searchMatchCount: 0,
    })
  },

  handleStarterTap(event) {
    const key = event.currentTarget.dataset.key
    const selectedStarterKeys = this.data.selectedStarterKeys.includes(key)
      ? this.data.selectedStarterKeys.filter((item) => item !== key)
      : this.data.selectedStarterKeys.concat(key)

    this.setData({
      selectedStarterKeys,
      starterFoods: buildStarterFoods(selectedStarterKeys),
    })
  },

  handleStarterSave() {
    if (this.data.starterSaving) return
    const selectedFoods = this.data.starterFoods.filter((item) => item.selected)

    if (selectedFoods.length === 0) {
      return
    }

    const clearEpoch = this.clearEpoch || 0
    const saveEpoch = (this.starterSaveEpoch || 0) + 1
    this.starterSaveEpoch = saveEpoch
    this.setData({ starterSaving: true })
    if (typeof wx.showLoading === 'function') {
      this.starterLoadingVisible = true
      wx.showLoading({ title: '添加中' })
    }

    const hideStarterLoading = () => {
      if (this.starterLoadingVisible) {
        this.starterLoadingVisible = false
        if (typeof wx.hideLoading === 'function') wx.hideLoading()
      }
    }

    let aborted = false
    let settledCount = 0
    let successCount = 0
    let failedCount = 0
    const total = selectedFoods.length

    const isStale = () =>
      aborted ||
      saveEpoch !== this.starterSaveEpoch ||
      (this.clearEpoch || 0) !== clearEpoch

    const finishBatchIfDone = () => {
      if (settledCount < total || isStale()) return
      hideStarterLoading()
      this.setData({
        starterSaving: false,
        selectedStarterKeys: [],
        starterFoods: buildStarterFoods([]),
      })
      this.showNotice(
        failedCount > 0
          ? `已添加 ${successCount} 样，${failedCount} 样失败`
          : `已添加 ${successCount} 样到样板冰箱`,
      )
      this.loadItems()
    }

    selectedFoods.forEach((food) => {
      itemService
        .createItem(buildStarterPayload(food))
        .then(() => {
          if (isStale()) return
          successCount += 1
          settledCount += 1
          finishBatchIfDone()
        })
        .catch((error) => {
          if (isStale()) return
          if (isFamilyAccessError(error)) {
            aborted = true
            hideStarterLoading()
            this.clearInventorySnapshot()
            this.loadItems({ verifyFamilyAccess: true, forceRefresh: true })
            return
          }
          failedCount += 1
          settledCount += 1
          finishBatchIfDone()
        })
    })
  },

  handleSearchConfirm() {
    const keyword = String(this.data.searchKeyword || '').trim()
    if (!keyword) {
      return
    }
    if (this.searchTimer) {
      clearTimeout(this.searchTimer)
      this.searchTimer = null
    }
    this.openListPanel({
      kind: 'search',
      keyword,
      title: '搜索结果',
      subtitle: `关键词「${keyword}」`,
      emptyText: '没有找到相关食材，换个名称试试',
    })
  },

  // 长按拖动后的「吞掉一次点击」只针对同一次触摸：
  // 下一次手势一开始（touchstart）无条件清除，避免把用户下一次正常点击吞掉。
  handleFoodTouchStart() {
    this.suppressFoodTap = false
  },

  handleFoodTap(event) {
    if (this.suppressFoodTap) {
      this.suppressFoodTap = false
      return
    }

    const food = (this.inventoryItems || []).find((item) => item._id === event.currentTarget.dataset.id)
    if (food) {
      const nextSelected = { ...food, ...buildConsumeAction(food) }
      this.setData({
        selectedFood: nextSelected,
        detailViewFood: nextSelected,
        foodDetailVisible: true,
      })
      this.setTabBar({ hidden: true })
    }
  },

  handleListRowTap(event) {
    this.suppressFoodTap = false
    this.handleFoodTap(event)
  },

  handleListConsume(event) {
    const id = event.currentTarget.dataset.id
    const food = (this.inventoryItems || []).find((item) => item._id === id)
    if (!food || this.data.consuming) return
    hapticLight()
    this.consumeFood(food)
  },

  handleFoodLongPress(event) {
    const food = (this.inventoryItems || []).find(
      (item) => item._id === event.currentTarget.dataset.id,
    )
    const point = event.touches && event.touches[0]

    if (!food || !point || this.data.consuming) return

    this.suppressFoodTap = true
    this.lastDragPaint = 0
    hapticLight()
    wx.createSelectorQuery()
      .select('.consume-tray')
      .boundingClientRect((rect) => {
        this.consumeTrayRect = rect || null
      })
      .exec()

    this.setData({
      draggingFood: food,
      draggingFoodVisible: true,
      dragOverTray: false,
      dragX: point.clientX,
      dragY: point.clientY,
    })
  },

  handleFoodTouchMove(event) {
    if (!this.data.draggingFoodVisible) return
    const point = event.touches && event.touches[0]
    if (!point) return

    const rect = this.consumeTrayRect
    const dragOverTray = Boolean(
      rect &&
        point.clientX >= rect.left &&
        point.clientX <= rect.right &&
        point.clientY >= rect.top &&
        point.clientY <= rect.bottom,
    )

    if (dragOverTray && !this.data.dragOverTray) {
      hapticLight()
    }

    const now = Date.now()
    if (now - this.lastDragPaint < 10 && dragOverTray === this.data.dragOverTray) return
    this.lastDragPaint = now
    this.setData({
      dragX: point.clientX,
      dragY: point.clientY,
      dragOverTray,
    })
  },

  handleFoodTouchEnd(event) {
    if (!this.data.draggingFoodVisible) return
    // 系统来电/通知横幅触发 touchcancel 时只清理拖拽浮层，不得当作确认松手误扣库存
    const isCancel = Boolean(event && event.type === 'touchcancel')
    const point = !isCancel && event && event.changedTouches && event.changedTouches[0]
    const food = this.data.draggingFood
    const rect = this.consumeTrayRect
    const droppedInTray = Boolean(
      point &&
        rect &&
        point.clientX >= rect.left &&
        point.clientX <= rect.right &&
        point.clientY >= rect.top &&
        point.clientY <= rect.bottom,
    )

    this.consumeTrayRect = null
    this.setData({
      draggingFood: null,
      draggingFoodVisible: false,
      dragOverTray: false,
    })

    if (droppedInTray && food) {
      hapticMedium()
      this.consumeFood(food)
    }
  },

  consumeFood(food) {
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
        // 剩余数量以服务返回值为准；并发删除期间也必须解锁 consuming 并重拉最新列表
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
    const id = event.currentTarget.dataset.id || (this.data.selectedFood && this.data.selectedFood._id)
    if (!id) return
    this.setData({ foodDetailVisible: false, selectedFood: null })
    wx.navigateTo({ url: `${ITEM_FORM_URL}?id=${id}` })
  },

  handleDelete(event) {
    const { id, name } = event.currentTarget.dataset
    const targetId = id || (this.data.selectedFood && this.data.selectedFood._id)
    const targetName = name || (this.data.selectedFood && this.data.selectedFood.name)
    const matched = (this.inventoryItems || []).find((item) => item._id === targetId)
    const expectedUpdatedAt =
      matched && matched.updatedAt !== undefined
        ? matched.updatedAt
        : this.data.selectedFood && this.data.selectedFood._id === targetId
          ? this.data.selectedFood.updatedAt
          : undefined
    this.confirmDelete(targetId, targetName, expectedUpdatedAt)
  },

  confirmDelete(id, name, updatedAt) {
    if (!id) return
    const matched = (this.inventoryItems || []).find((item) => item._id === id)
    const expectedUpdatedAt =
      updatedAt !== undefined
        ? updatedAt
        : matched && matched.updatedAt !== undefined
          ? matched.updatedAt
          : undefined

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
            this.setData({ foodDetailVisible: false, selectedFood: null })
            this.setTabBar({ hidden: this.data.listPanelVisible })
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
              this.setData({ foodDetailVisible: false, selectedFood: null })
              this.setTabBar({ hidden: this.data.listPanelVisible })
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
