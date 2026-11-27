const backend = require('./backendService')
const { normalizeStorageLocation } = require('../utils/constants')
const { normalizeQuantityState } = require('../utils/inventory')
const familyService = require('./familyService')

const PAGE_SIZE = 100
// 库存轻缓存：覆盖首页/日历等多页 onShow 的重复全量读取，降低云数据库读次数。
// 所有写操作（增/改/删/清空）都会立即失效缓存，TTL 仅用于兜底跨设备改动。
const ITEMS_CACHE_TTL = 10 * 1000
const FAMILY_WRITE_ACTIONS = new Set([
  'createItem',
  'updateItem',
  'deleteItem',
  'consumeItem',
  'undoConsume',
  'clearItems',
])
const FAMILY_BUSINESS_ERROR_CODES = new Set([
  'ITEM_CHANGED',
  'ITEM_NOT_FOUND',
  'INVALID_ITEM',
  'UNDO_EXPIRED',
  'OWNER_ONLY',
  'NOT_FOUND',
])

let itemsCache = null
let itemsCacheAt = 0
let itemsCacheScope = ''
let writeRevision = 0
let accessEpoch = 0
const pendingLoads = new Map()
const pendingAccessChecks = new Map()

function isFamilyScopeError(error) {
  if (typeof familyService.isFamilyScopeError === 'function') {
    return familyService.isFamilyScopeError(error)
  }
  return Boolean(
    error &&
      (error.code === 'NOT_IN_FAMILY' ||
        error.code === 'FAMILY_UNAVAILABLE' ||
        error.code === 'INVENTORY_SCOPE_CHANGED'),
  )
}

function isFamilyAccessError(error) {
  return Boolean(
    isFamilyScopeError(error) ||
      (error &&
        (error.code === 'INVENTORY_ACCESS_UNVERIFIED' ||
          error.inventoryAccessUnverified ||
          error.inventoryAccessRevoked)),
  )
}

function invalidateItemsCache(options = {}) {
  if (options && options.reason === 'write') {
    writeRevision += 1
  } else {
    accessEpoch += 1
  }
  pendingLoads.clear()
  pendingAccessChecks.clear()
  itemsCache = null
  itemsCacheAt = 0
  itemsCacheScope = ''
}

function writePersonal(action, payload) {
  return backend.personal(action, payload).then(
    (result) => {
      invalidateItemsCache({ reason: 'write' })
      return result
    },
    (error) => {
      if (isFamilyScopeError(error)) {
        invalidateItemsCache()
      }
      throw error
    },
  )
}

function isFamilyMode() {
  return Boolean(familyService.readCachedFamilyState())
}

function getInventoryScope() {
  const state = familyService.readCachedFamilyState()
  return state && state.family ? `family:${state.family.id}` : 'personal'
}

function getInventoryAccessEpoch() {
  return accessEpoch
}

function callFamilyInventory(action, payload, options = {}) {
  const explicitFamilyId =
    options && typeof options.expectedFamilyId === 'string'
      ? options.expectedFamilyId.trim()
      : ''
  const scope = explicitFamilyId ? `family:${explicitFamilyId}` : getInventoryScope()
  return familyService.callFamilyFunction(action, payload, options).catch((error) => {
    if (isFamilyScopeError(error)) {
      if (scope === getInventoryScope()) {
        familyService.writeCachedFamilyState(null)
        invalidateItemsCache()
      } else if (explicitFamilyId) {
        if (error && error.code === 'NOT_IN_FAMILY') {
          familyService.writeCachedFamilyState(null)
        }
        invalidateItemsCache()
      }
    } else if (
      FAMILY_WRITE_ACTIONS.has(action) &&
      (!error || !FAMILY_BUSINESS_ERROR_CODES.has(error.code))
    ) {
      invalidateItemsCache()
      if (error && typeof error === 'object') {
        error.inventoryAccessUnverified = true
      }
    }
    throw error
  })
}

function cleanItemPayload(payload) {
  const quantityState = normalizeQuantityState(payload)
  const shelfLifeDays =
    payload.shelfLifeDays === '' || payload.shelfLifeDays === undefined
      ? undefined
      : Number(payload.shelfLifeDays)

  return {
    name: String(payload.name || '').trim(),
    category: payload.category || '其他',
    quantityTracked: quantityState.quantityTracked,
    quantity: quantityState.quantity,
    // 保留旧字段以兼容历史代码；v2.0 不再让用户填写或展示单位。
    unit: '',
    productionDate: payload.productionDate || '',
    shelfLifeDays:
      Number.isFinite(shelfLifeDays) && shelfLifeDays > 0
        ? shelfLifeDays
        : undefined,
    expireDate: payload.expireDate || '',
    storageLocation: normalizeStorageLocation(payload.storageLocation),
    note: String(payload.note || '').trim(),
    source: payload.source || 'manual',
    barcode: payload.barcode || '',
    parseConfidence:
      typeof payload.parseConfidence === 'number'
        ? payload.parseConfidence
        : undefined,
    parseStatus: payload.parseStatus || '',
  }
}

function stripSensitiveLegacyFields(item = {}) {
  const safeItem = { ...item }
  delete safeItem.parseRawText
  delete safeItem.imageCaptureId
  return safeItem
}

function decorateItems(items) {
  return items.map((item) => {
    const safeItem = stripSensitiveLegacyFields(item)
    const quantityState = normalizeQuantityState(safeItem)
    return {
      ...safeItem,
      ...quantityState,
      storageLocation: normalizeStorageLocation(safeItem.storageLocation),
    }
  }).sort((left, right) => {
    const leftDate = String(left.expireDate || '')
    const rightDate = String(right.expireDate || '')
    if (leftDate !== rightDate) {
      return leftDate.localeCompare(rightDate)
    }

    return (right.createdAt || 0) - (left.createdAt || 0)
  })
}

function createItem(payload) {
  const now = Date.now()
  const data = {
    ...cleanItemPayload(payload),
    accessMode: 'personal',
    createdAt: now,
    updatedAt: now,
  }

  if (!data.name || !data.expireDate) {
    return Promise.reject(new Error('食品名称和过期日期不能为空'))
  }

  if (isFamilyMode()) {
    return callFamilyInventory('createItem', { item: data }).then((res) => {
      invalidateItemsCache({ reason: 'write' })
      return res
    })
  }

  return writePersonal('createItem', { item: data })
}

function updateItem(id, payload) {
  const data = {
    ...cleanItemPayload(payload),
    updatedAt: Date.now(),
  }

  if (!data.name || !data.expireDate) {
    return Promise.reject(new Error('食品名称和过期日期不能为空'))
  }

  if (isFamilyMode()) {
    return callFamilyInventory('updateItem', { itemId: id, item: data, expectedUpdatedAt: payload.updatedAt ?? null }).then((res) => {
      invalidateItemsCache({ reason: 'write' })
      return res
    })
  }

  return writePersonal('updateItem', { id, item: data, expectedUpdatedAt: payload.updatedAt ?? null })
}

function deleteItem(id, expectedUpdatedAt) {
  const versionPayload =
    expectedUpdatedAt !== undefined ? { expectedUpdatedAt } : {}
  if (isFamilyMode()) {
    return callFamilyInventory('deleteItem', {
      itemId: id,
      ...versionPayload,
    }).then((res) => {
      invalidateItemsCache({ reason: 'write' })
      return res
    })
  }

  return writePersonal('deleteItem', { id, ...versionPayload })
}

function consumeItem(id, expectedUpdatedAt) {
  const versionPayload =
    expectedUpdatedAt !== undefined ? { expectedUpdatedAt } : {}
  if (!isFamilyMode()) {
    return writePersonal('consumeItem', { id, ...versionPayload })
  }
  return callFamilyInventory('consumeItem', {
    itemId: id,
    ...versionPayload,
  }).then((res) => {
    invalidateItemsCache({ reason: 'write' })
    return res
  })
}

function undoConsume(consumption) {
  if (consumption && consumption.undoToken) {
    return callFamilyInventory('undoConsume', {
      undoToken: consumption.undoToken,
    }).then((res) => {
      invalidateItemsCache({ reason: 'write' })
      return res
    })
  }
  if (consumption && consumption.personalUndoToken) {
    return writePersonal('undoConsume', { token: consumption.personalUndoToken })
  }
  return Promise.reject(new Error('没有可撤销的库存操作'))
}

function getItemById(id) {
  const expectedScope = getInventoryScope()
  const capturedAccessEpoch = accessEpoch
  const verifyReadStillValid = (item) => {
    if (expectedScope !== getInventoryScope()) {
      const error = new Error('库存归属已变化，请重新读取')
      error.code = 'INVENTORY_SCOPE_CHANGED'
      error.inventoryAccessUnverified = true
      error._staleReadGuard = true
      throw error
    }
    if (capturedAccessEpoch !== accessEpoch) {
      const error = new Error('库存权限状态已变化，请重新核验')
      error.code = 'INVENTORY_ACCESS_UNVERIFIED'
      error.inventoryAccessUnverified = true
      error._staleReadGuard = true
      throw error
    }
    return item ? stripSensitiveLegacyFields(item) : item
  }
  if (isFamilyMode()) {
    return callFamilyInventory('getItem', { itemId: id })
      .then(verifyReadStillValid)
      .catch((error) => {
        if (error && error._staleReadGuard) {
          delete error._staleReadGuard
          throw error
        }
        if (expectedScope !== getInventoryScope()) {
          const scopeError = new Error('库存归属已变化，请重新读取')
          scopeError.code = 'INVENTORY_SCOPE_CHANGED'
          scopeError.inventoryAccessUnverified = true
          throw scopeError
        }
        if (capturedAccessEpoch !== accessEpoch) {
          const epochError = new Error('库存权限状态已变化，请重新核验')
          epochError.code = 'INVENTORY_ACCESS_UNVERIFIED'
          epochError.inventoryAccessUnverified = true
          throw epochError
        }
        if (
          !error ||
          (error.code !== 'ITEM_NOT_FOUND' && error.code !== 'NOT_FOUND')
        ) {
          invalidateItemsCache()
          if (error && typeof error === 'object') {
            error.inventoryAccessUnverified = true
          }
        }
        throw error
      })
  }
  return backend.personal('getItem', { id })
    .then((result) => verifyReadStillValid(result && result.data))
    .catch((error) => {
      if (error && error._staleReadGuard) {
        delete error._staleReadGuard
      }
      throw error
    })
}

function fetchItemsPage(offset, collected, revision, canRetry = true) {
  return backend.personal('listItems', { offset, pageSize: PAGE_SIZE, revision })
    .then((res) => {
      const items = res.data || []
      const nextItems = collected.concat(items)

      if (res.hasMore === false || items.length < PAGE_SIZE) {
        return nextItems
      }

      return fetchItemsPage(offset + PAGE_SIZE, nextItems, res.revision, false)
    })
    .catch(error => {
      if (canRetry && error.code === 'LIST_CHANGED') return fetchItemsPage(0, [], undefined, false)
      throw error
    })
}

function createItemsLoadResult(items, source, permissionState, scope, resolvedAccessEpoch = accessEpoch) {
  const resolvedScope =
    scope ||
    (permissionState === 'personal' || permissionState === 'revoked'
      ? 'personal'
      : getInventoryScope())
  return {
    items,
    source,
    permissionState,
    scope: resolvedScope,
    accessEpoch: typeof resolvedAccessEpoch === 'number' ? resolvedAccessEpoch : accessEpoch,
    cachedAt: source === 'cache' ? itemsCacheAt : Date.now(),
  }
}

function writeItemsCache(items, scope) {
  itemsCache = items
  itemsCacheAt = Date.now()
  itemsCacheScope = scope
  return items
}

function getItemsLoadResult(options = {}) {
  const scope = getInventoryScope()
  const capturedWriteRevision = writeRevision
  const capturedAccessEpoch = accessEpoch
  const key = `${scope}:${options.forceRefresh === true}:${options.throwOnRevoked === true}:${capturedAccessEpoch}:${capturedWriteRevision}`
  if (pendingLoads.has(key)) return pendingLoads.get(key)
  const request = loadItemsResult(
    options,
    scope,
    capturedWriteRevision,
    capturedAccessEpoch,
  ).finally(() => {
    if (pendingLoads.get(key) === request) pendingLoads.delete(key)
  })
  pendingLoads.set(key, request)
  return request
}

function createStaleLoadError(
  expectedScope,
  capturedWriteRevision,
  capturedAccessEpoch,
) {
  if (expectedScope !== getInventoryScope()) {
    const error = new Error('库存归属已变化，请重新读取')
    error.code = 'INVENTORY_SCOPE_CHANGED'
    error.inventoryAccessUnverified = true
    return error
  }
  if (capturedAccessEpoch !== accessEpoch) {
    const error = new Error('库存权限状态已变化，请重新核验')
    error.code = 'INVENTORY_ACCESS_UNVERIFIED'
    error.inventoryAccessUnverified = true
    return error
  }
  if (capturedWriteRevision !== writeRevision) {
    const error = new Error('库存状态已变化，请重试')
    error.code = 'INVENTORY_REVISION_CHANGED'
    error.inventoryAccessUnverified = true
    return error
  }
  return null
}

function loadItemsResult(
  options,
  inventoryScope,
  capturedWriteRevision,
  capturedAccessEpoch,
) {
  const forceRefresh = options.forceRefresh === true
  const familyMode = isFamilyMode()
  const isFresh =
    itemsCache &&
    itemsCacheScope === inventoryScope &&
    Date.now() - itemsCacheAt < ITEMS_CACHE_TTL

  if (!forceRefresh && isFresh) {
    return Promise.resolve().then(() => {
      const staleError = createStaleLoadError(
        inventoryScope,
        capturedWriteRevision,
        capturedAccessEpoch,
      )
      if (staleError) {
        if (staleError.code === 'INVENTORY_SCOPE_CHANGED') {
          if (itemsCacheScope === inventoryScope) {
            itemsCache = null
            itemsCacheAt = 0
            itemsCacheScope = ''
          }
          if (options.throwOnRevoked === true) {
            staleError.inventoryAccessRevoked = true
          }
        }
        throw staleError
      }
      if (!itemsCache || itemsCacheScope !== inventoryScope) {
        const error = new Error('库存归属已变化，请重新读取')
        error.code = 'INVENTORY_SCOPE_CHANGED'
        error.inventoryAccessUnverified = true
        if (options.throwOnRevoked === true) {
          error.inventoryAccessRevoked = true
        }
        throw error
      }
      return createItemsLoadResult(
        itemsCache,
        'cache',
        familyMode ? 'valid' : 'personal',
        inventoryScope,
        capturedAccessEpoch,
      )
    })
  }

  if (familyMode) {
    return callFamilyInventory('listItems')
      .then(decorateItems)
      .then((items) => {
        const staleError = createStaleLoadError(
          inventoryScope,
          capturedWriteRevision,
          capturedAccessEpoch,
        )
        if (staleError) {
          staleError._staleLoadGuard = true
          throw staleError
        }
        writeItemsCache(items, inventoryScope)
        return createItemsLoadResult(
          items,
          'cloud',
          'valid',
          inventoryScope,
          capturedAccessEpoch,
        )
      })
      .catch((error) => {
        if (error && error._staleLoadGuard) {
          delete error._staleLoadGuard
          if (error.code === 'INVENTORY_SCOPE_CHANGED') {
            if (itemsCacheScope === inventoryScope) {
              itemsCache = null
              itemsCacheAt = 0
              itemsCacheScope = ''
            }
            if (options.throwOnRevoked === true) {
              error.inventoryAccessRevoked = true
            }
          }
          throw error
        }
        const isRevokedScopeError = Boolean(
          error &&
            (error.code === 'NOT_IN_FAMILY' ||
              error.code === 'FAMILY_UNAVAILABLE' ||
              error.code === 'INVENTORY_SCOPE_CHANGED'),
        )
        if (isRevokedScopeError && options.throwOnRevoked === true) {
          invalidateItemsCache()
          if (error && typeof error === 'object') {
            error.inventoryAccessRevoked = true
          }
          throw error
        }
        if (!error || (error.code !== 'NOT_IN_FAMILY' && error.code !== 'FAMILY_UNAVAILABLE')) {
          invalidateItemsCache()
          if (error && typeof error === 'object') {
            error.inventoryAccessUnverified = true
          }
          throw error
        }
        const fallbackWriteRevision = writeRevision
        const fallbackAccessEpoch = accessEpoch
        return fetchItemsPage(0, [])
          .then((items) =>
            items.filter((item) => !item.familyId && item.accessMode !== 'family'),
          )
          .then(decorateItems)
          .then((items) => {
            const staleError = createStaleLoadError(
              'personal',
              fallbackWriteRevision,
              fallbackAccessEpoch,
            )
            if (staleError) {
              staleError._staleLoadGuard = true
              throw staleError
            }
            writeItemsCache(items, 'personal')
            return createItemsLoadResult(
              items,
              'cloud',
              'revoked',
              'personal',
              fallbackAccessEpoch,
            )
          })
          .catch((fallbackError) => {
            if (fallbackError && fallbackError._staleLoadGuard) {
              delete fallbackError._staleLoadGuard
              throw fallbackError
            }
            invalidateItemsCache()
            if (fallbackError && typeof fallbackError === 'object') {
              fallbackError.inventoryAccessUnverified = true
            }
            throw fallbackError
          })
      })
  }

  return fetchItemsPage(0, [])
    .then((items) =>
      items.filter((item) => !item.familyId && item.accessMode !== 'family'),
    )
    .then(decorateItems)
    .then((items) => {
      const staleError = createStaleLoadError(
        inventoryScope,
        capturedWriteRevision,
        capturedAccessEpoch,
      )
      if (staleError) {
        if (staleError.code === 'INVENTORY_SCOPE_CHANGED' && itemsCacheScope === inventoryScope) {
          itemsCache = null
          itemsCacheAt = 0
          itemsCacheScope = ''
        }
        throw staleError
      }
      writeItemsCache(items, inventoryScope)
      return createItemsLoadResult(
        items,
        'cloud',
        'personal',
        'personal',
        capturedAccessEpoch,
      )
    })
}

function getItems(options = {}) {
  return getItemsLoadResult(options).then((result) => result.items)
}

function getItemsWithFamilyAccessCheckResult(options = {}) {
  const key = `${getInventoryScope()}:${options.forceRefresh === true}:${accessEpoch}:${writeRevision}`
  if (pendingAccessChecks.has(key)) return pendingAccessChecks.get(key)
  const hadFamily = isFamilyMode() || Boolean(itemsCache && itemsCacheScope.startsWith('family:'))
  const request = familyService.refreshFamilyState()
    .then((state) => getItemsLoadResult(options).then((result) => ({
      ...result,
      permissionState: !state && hadFamily ? 'revoked' : result.permissionState,
    })))
    .catch((error) => {
      invalidateItemsCache()
      if (familyService.isFamilyAccessRevoked(error)) {
        return getItemsLoadResult({ ...options, forceRefresh: true }).then(
          (result) => ({ ...result, permissionState: 'revoked' }),
        )
      }
      error.inventoryAccessUnverified = true
      throw error
    })
    .finally(() => {
      if (pendingAccessChecks.get(key) === request) pendingAccessChecks.delete(key)
    })
  pendingAccessChecks.set(key, request)
  return request
}

function getItemsWithFamilyAccessCheck(options = {}) {
  return getItemsWithFamilyAccessCheckResult(options).then(
    (result) => result.items,
  )
}

function clearItems(confirmedScope) {
  if (confirmedScope !== undefined) {
    if (confirmedScope === 'personal') {
      return writePersonal('clearItems')
    }
    if (typeof confirmedScope === 'string' && confirmedScope.startsWith('family:')) {
      const familyId = confirmedScope.slice('family:'.length).trim()
      if (familyId) {
        return callFamilyInventory(
          'clearItems',
          {},
          { expectedFamilyId: familyId },
        ).then((res) => {
          invalidateItemsCache({ reason: 'write' })
          return res
        })
      }
    }
    const error = new Error('库存归属无效，请重新确认')
    error.code = 'INVENTORY_SCOPE_CHANGED'
    error.inventoryAccessUnverified = true
    return Promise.reject(error)
  }

  if (isFamilyMode()) {
    return callFamilyInventory('clearItems').then((res) => {
      invalidateItemsCache({ reason: 'write' })
      return res
    })
  }

  return writePersonal('clearItems')
}

module.exports = {
  clearItems,
  consumeItem,
  createItem,
  deleteItem,
  getInventoryAccessEpoch,
  getInventoryScope,
  getItemById,
  getItems,
  getItemsLoadResult,
  getItemsWithFamilyAccessCheck,
  getItemsWithFamilyAccessCheckResult,
  invalidateItemsCache,
  isFamilyAccessError,
  isFamilyMode,
  undoConsume,
  updateItem,
}
