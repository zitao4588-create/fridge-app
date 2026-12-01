const backend = require('./backendService')
const { normalizeStorageLocation } = require('../utils/constants')
const { normalizeQuantityState } = require('../utils/inventory')
const familyService = require('./familyService')

const PAGE_SIZE = 100
const ITEMS_CACHE_TTL = 10 * 1000
const FAMILY_WRITE_ACTIONS = new Set(['createItem', 'updateItem', 'deleteItem', 'consumeItem', 'undoConsume', 'clearItems'])
const FAMILY_BUSINESS_ERROR_CODES = new Set(['ITEM_CHANGED', 'ITEM_NOT_FOUND', 'INVALID_ITEM', 'UNDO_EXPIRED', 'OWNER_ONLY', 'NOT_FOUND'])

let itemsCache = null
let itemsCacheAt = 0
let itemsCacheScope = ''
let writeRevision = 0
let accessEpoch = 0
const pendingLoads = new Map()
const pendingAccessChecks = new Map()

const isFamilyScopeError = (error) =>
  typeof familyService.isFamilyScopeError === 'function'
    ? familyService.isFamilyScopeError(error)
    : Boolean(error && ['NOT_IN_FAMILY', 'FAMILY_UNAVAILABLE', 'INVENTORY_SCOPE_CHANGED'].includes(error.code))

const isFamilyAccessError = (error) =>
  Boolean(isFamilyScopeError(error) || (error && (error.code === 'INVENTORY_ACCESS_UNVERIFIED' || error.inventoryAccessUnverified || error.inventoryAccessRevoked)))

function clearCacheMemory() { itemsCache = null; itemsCacheAt = 0; itemsCacheScope = '' }

function invalidateItemsCache(options = {}) {
  if (options?.reason === 'write') writeRevision += 1
  else accessEpoch += 1
  pendingLoads.clear()
  pendingAccessChecks.clear()
  clearCacheMemory()
}

function makeInventoryError(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, inventoryAccessUnverified: true, ...extra })
}

const isFamilyMode = () => Boolean(familyService.readCachedFamilyState())
const getInventoryScope = () => {
  const state = familyService.readCachedFamilyState()
  return state?.family ? `family:${state.family.id}` : 'personal'
}
const getInventoryAccessEpoch = () => accessEpoch

function writePersonal(action, payload) {
  return backend.personal(action, payload).then(
    (result) => { invalidateItemsCache({ reason: 'write' }); return result },
    (error) => { if (isFamilyScopeError(error)) invalidateItemsCache(); throw error },
  )
}

function callFamilyInventory(action, payload, options = {}) {
  const explicitFamilyId = typeof options?.expectedFamilyId === 'string' ? options.expectedFamilyId.trim() : ''
  const scope = explicitFamilyId ? `family:${explicitFamilyId}` : getInventoryScope()
  return familyService.callFamilyFunction(action, payload, options).catch((error) => {
    if (isFamilyScopeError(error)) {
      if (scope === getInventoryScope()) { familyService.writeCachedFamilyState(null); invalidateItemsCache() }
      else if (explicitFamilyId) {
        if (error?.code === 'NOT_IN_FAMILY') familyService.writeCachedFamilyState(null)
        invalidateItemsCache()
      }
    } else if (FAMILY_WRITE_ACTIONS.has(action) && (!error || !FAMILY_BUSINESS_ERROR_CODES.has(error.code))) {
      invalidateItemsCache()
      if (error && typeof error === 'object') error.inventoryAccessUnverified = true
    }
    throw error
  })
}

const callFamilyWrite = (action, payload, options) =>
  callFamilyInventory(action, payload, options).then((res) => { invalidateItemsCache({ reason: 'write' }); return res })

function cleanItemPayload(payload) {
  const quantityState = normalizeQuantityState(payload)
  const shelfLifeDays = payload.shelfLifeDays === '' || payload.shelfLifeDays === undefined ? undefined : Number(payload.shelfLifeDays)
  return {
    name: String(payload.name || '').trim(),
    category: payload.category || '其他',
    quantityTracked: quantityState.quantityTracked,
    quantity: quantityState.quantity,
    unit: '',
    productionDate: payload.productionDate || '',
    shelfLifeDays: Number.isFinite(shelfLifeDays) && shelfLifeDays > 0 ? shelfLifeDays : undefined,
    expireDate: payload.expireDate || '',
    storageLocation: normalizeStorageLocation(payload.storageLocation),
    note: String(payload.note || '').trim(),
    source: payload.source || 'manual',
    barcode: payload.barcode || '',
    parseConfidence: typeof payload.parseConfidence === 'number' ? payload.parseConfidence : undefined,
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
    return { ...safeItem, ...normalizeQuantityState(safeItem), storageLocation: normalizeStorageLocation(safeItem.storageLocation) }
  }).sort((a, b) => {
    const cmp = String(a.expireDate || '').localeCompare(String(b.expireDate || ''))
    return cmp !== 0 ? cmp : (b.createdAt || 0) - (a.createdAt || 0)
  })
}

function createItem(payload) {
  const now = Date.now()
  const data = { ...cleanItemPayload(payload), accessMode: 'personal', createdAt: now, updatedAt: now }
  if (!data.name || !data.expireDate) return Promise.reject(new Error('食品名称和过期日期不能为空'))
  return isFamilyMode() ? callFamilyWrite('createItem', { item: data }) : writePersonal('createItem', { item: data })
}

function updateItem(id, payload) {
  const data = { ...cleanItemPayload(payload), updatedAt: Date.now() }
  if (!data.name || !data.expireDate) return Promise.reject(new Error('食品名称和过期日期不能为空'))
  const expectedUpdatedAt = payload.updatedAt ?? null
  return isFamilyMode()
    ? callFamilyWrite('updateItem', { itemId: id, item: data, expectedUpdatedAt })
    : writePersonal('updateItem', { id, item: data, expectedUpdatedAt })
}

function deleteItem(id, expectedUpdatedAt) {
  const version = expectedUpdatedAt !== undefined ? { expectedUpdatedAt } : {}
  return isFamilyMode() ? callFamilyWrite('deleteItem', { itemId: id, ...version }) : writePersonal('deleteItem', { id, ...version })
}

function consumeItem(id, expectedUpdatedAt) {
  const version = expectedUpdatedAt !== undefined ? { expectedUpdatedAt } : {}
  return isFamilyMode() ? callFamilyWrite('consumeItem', { itemId: id, ...version }) : writePersonal('consumeItem', { id, ...version })
}

function undoConsume(consumption) {
  if (consumption?.undoToken) return callFamilyWrite('undoConsume', { undoToken: consumption.undoToken })
  if (consumption?.personalUndoToken) return writePersonal('undoConsume', { token: consumption.personalUndoToken })
  return Promise.reject(new Error('没有可撤销的库存操作'))
}

function createStaleLoadError(expectedScope, capturedWriteRevision, capturedAccessEpoch) {
  if (expectedScope !== getInventoryScope()) return makeInventoryError('INVENTORY_SCOPE_CHANGED', '库存归属已变化，请重新读取')
  if (capturedAccessEpoch !== accessEpoch) return makeInventoryError('INVENTORY_ACCESS_UNVERIFIED', '库存权限状态已变化，请重新核验')
  if (capturedWriteRevision !== undefined && capturedWriteRevision !== writeRevision) {
    return makeInventoryError('INVENTORY_REVISION_CHANGED', '库存状态已变化，请重试')
  }
  return null
}

function getItemById(id) {
  const expectedScope = getInventoryScope()
  const capturedAccessEpoch = accessEpoch
  const verifyRead = (item) => {
    const stale = createStaleLoadError(expectedScope, undefined, capturedAccessEpoch)
    if (stale) { stale._staleReadGuard = true; throw stale }
    return item ? stripSensitiveLegacyFields(item) : item
  }
  if (isFamilyMode()) {
    return callFamilyInventory('getItem', { itemId: id })
      .then(verifyRead)
      .catch((error) => {
        if (error?._staleReadGuard) { delete error._staleReadGuard; throw error }
        const stale = createStaleLoadError(expectedScope, undefined, capturedAccessEpoch)
        if (stale) throw stale
        if (!error || (error.code !== 'ITEM_NOT_FOUND' && error.code !== 'NOT_FOUND')) {
          invalidateItemsCache()
          if (error && typeof error === 'object') error.inventoryAccessUnverified = true
        }
        throw error
      })
  }
  return backend.personal('getItem', { id })
    .then((result) => verifyRead(result?.data))
    .catch((error) => { if (error?._staleReadGuard) delete error._staleReadGuard; throw error })
}

function fetchItemsPage(offset, collected, revision, canRetry = true) {
  return backend.personal('listItems', { offset, pageSize: PAGE_SIZE, revision })
    .then((res) => {
      const items = res.data || []
      const nextItems = collected.concat(items)
      return res.hasMore === false || items.length < PAGE_SIZE
        ? nextItems
        : fetchItemsPage(offset + PAGE_SIZE, nextItems, res.revision, false)
    })
    .catch((error) => (canRetry && error.code === 'LIST_CHANGED' ? fetchItemsPage(0, [], undefined, false) : Promise.reject(error)))
}

const fetchPersonalItems = () =>
  fetchItemsPage(0, []).then((items) => decorateItems(items.filter((i) => !i.familyId && i.accessMode !== 'family')))

function createItemsLoadResult(items, source, permissionState, scope, resolvedAccessEpoch = accessEpoch) {
  const resolvedScope = scope || (permissionState === 'personal' || permissionState === 'revoked' ? 'personal' : getInventoryScope())
  return {
    items, source, permissionState, scope: resolvedScope,
    accessEpoch: typeof resolvedAccessEpoch === 'number' ? resolvedAccessEpoch : accessEpoch,
    cachedAt: source === 'cache' ? itemsCacheAt : Date.now(),
  }
}

function writeItemsCache(items, scope) { itemsCache = items; itemsCacheAt = Date.now(); itemsCacheScope = scope; return items }

function handleStaleScopeCache(error, inventoryScope, throwOnRevoked) {
  if (error.code === 'INVENTORY_SCOPE_CHANGED') {
    if (itemsCacheScope === inventoryScope) clearCacheMemory()
    if (throwOnRevoked) error.inventoryAccessRevoked = true
  }
  throw error
}

function getItemsLoadResult(options = {}) {
  const scope = getInventoryScope()
  const capturedWriteRevision = writeRevision
  const capturedAccessEpoch = accessEpoch
  const key = `${scope}:${options.forceRefresh === true}:${options.throwOnRevoked === true}:${capturedAccessEpoch}:${capturedWriteRevision}`
  if (pendingLoads.has(key)) return pendingLoads.get(key)
  const request = loadItemsResult(options, scope, capturedWriteRevision, capturedAccessEpoch)
    .finally(() => { if (pendingLoads.get(key) === request) pendingLoads.delete(key) })
  pendingLoads.set(key, request)
  return request
}

function loadItemsResult(options, inventoryScope, capturedWriteRevision, capturedAccessEpoch) {
  const forceRefresh = options.forceRefresh === true
  const throwOnRevoked = options.throwOnRevoked === true
  const familyMode = isFamilyMode()
  if (!forceRefresh && itemsCache && itemsCacheScope === inventoryScope && Date.now() - itemsCacheAt < ITEMS_CACHE_TTL) {
    return Promise.resolve().then(() => {
      const stale = createStaleLoadError(inventoryScope, capturedWriteRevision, capturedAccessEpoch)
      if (stale) handleStaleScopeCache(stale, inventoryScope, throwOnRevoked)
      if (!itemsCache || itemsCacheScope !== inventoryScope) {
        const err = makeInventoryError('INVENTORY_SCOPE_CHANGED', '库存归属已变化，请重新读取')
        if (throwOnRevoked) err.inventoryAccessRevoked = true
        throw err
      }
      return createItemsLoadResult(itemsCache, 'cache', familyMode ? 'valid' : 'personal', inventoryScope, capturedAccessEpoch)
    })
  }

  if (familyMode) {
    return callFamilyInventory('listItems')
      .then(decorateItems)
      .then((items) => {
        const stale = createStaleLoadError(inventoryScope, capturedWriteRevision, capturedAccessEpoch)
        if (stale) { stale._staleLoadGuard = true; throw stale }
        writeItemsCache(items, inventoryScope)
        return createItemsLoadResult(items, 'cloud', 'valid', inventoryScope, capturedAccessEpoch)
      })
      .catch((error) => {
        if (error?._staleLoadGuard) { delete error._staleLoadGuard; handleStaleScopeCache(error, inventoryScope, throwOnRevoked) }
        if (isFamilyScopeError(error) && throwOnRevoked) {
          invalidateItemsCache()
          if (error && typeof error === 'object') error.inventoryAccessRevoked = true
          throw error
        }
        if (!error || (error.code !== 'NOT_IN_FAMILY' && error.code !== 'FAMILY_UNAVAILABLE')) {
          invalidateItemsCache()
          if (error && typeof error === 'object') error.inventoryAccessUnverified = true
          throw error
        }
        const fbRev = writeRevision
        const fbEpoch = accessEpoch
        return fetchPersonalItems()
          .then((items) => {
            const stale = createStaleLoadError('personal', fbRev, fbEpoch)
            if (stale) { stale._staleLoadGuard = true; throw stale }
            writeItemsCache(items, 'personal')
            return createItemsLoadResult(items, 'cloud', 'revoked', 'personal', fbEpoch)
          })
          .catch((fbErr) => {
            if (fbErr?._staleLoadGuard) { delete fbErr._staleLoadGuard; throw fbErr }
            invalidateItemsCache()
            if (fbErr && typeof fbErr === 'object') fbErr.inventoryAccessUnverified = true
            throw fbErr
          })
      })
  }

  return fetchPersonalItems().then((items) => {
    const stale = createStaleLoadError(inventoryScope, capturedWriteRevision, capturedAccessEpoch)
    if (stale) handleStaleScopeCache(stale, inventoryScope, false)
    writeItemsCache(items, inventoryScope)
    return createItemsLoadResult(items, 'cloud', 'personal', 'personal', capturedAccessEpoch)
  })
}

const getItems = (options = {}) => getItemsLoadResult(options).then((result) => result.items)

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
        return getItemsLoadResult({ ...options, forceRefresh: true }).then((result) => ({ ...result, permissionState: 'revoked' }))
      }
      error.inventoryAccessUnverified = true
      throw error
    })
    .finally(() => { if (pendingAccessChecks.get(key) === request) pendingAccessChecks.delete(key) })
  pendingAccessChecks.set(key, request)
  return request
}

const getItemsWithFamilyAccessCheck = (options = {}) =>
  getItemsWithFamilyAccessCheckResult(options).then((result) => result.items)

function clearItems(confirmedScope) {
  if (confirmedScope !== undefined) {
    if (confirmedScope === 'personal') return writePersonal('clearItems')
    if (typeof confirmedScope === 'string' && confirmedScope.startsWith('family:')) {
      const familyId = confirmedScope.slice('family:'.length).trim()
      if (familyId) return callFamilyWrite('clearItems', {}, { expectedFamilyId: familyId })
    }
    return Promise.reject(makeInventoryError('INVENTORY_SCOPE_CHANGED', '库存归属无效，请重新确认'))
  }
  return isFamilyMode() ? callFamilyWrite('clearItems') : writePersonal('clearItems')
}

module.exports = {
  clearItems, consumeItem, createItem, deleteItem, getInventoryAccessEpoch, getInventoryScope,
  getItemById, getItems, getItemsLoadResult, getItemsWithFamilyAccessCheck,
  getItemsWithFamilyAccessCheckResult, invalidateItemsCache, isFamilyAccessError, isFamilyMode,
  undoConsume, updateItem,
}
