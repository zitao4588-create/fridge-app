const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { once } = require('node:events')
const { createRequire } = require('node:module')

const ROOT = path.resolve(__dirname, '../..')
const readFile = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')
const flush = async (ticks = 25) => { for (let i = 0; i < ticks; i += 1) await Promise.resolve() }
const flushImmediate = () => new Promise((r) => setImmediate(r))
const noop = () => {}

const EMPTY_FORM = Object.freeze({
  name: '', category: '其他', quantityTracked: false, quantity: 1,
  productionDate: '', shelfLifeDays: '', expireDate: '', storageLocation: '冷藏',
  note: '', source: 'manual',
})
const DEFAULT_OCR_CAP_ON = Object.freeze({
  enabled: true, configured: true, monthlyExhausted: false, dailyExhausted: false, dailyRemaining: 15,
})
const DEFAULT_OCR_CAP_OFF = Object.freeze({
  enabled: false, configured: false, monthlyExhausted: false, dailyExhausted: false,
})

const valEvt = (value) => ({ detail: { value } })
const dsEvt = (dataset, detail) => ({ currentTarget: { dataset }, ...(detail ? { detail } : {}) })

function createWxStorage(store = new Map(), fallback = '') {
  return {
    getStorageSync: (k) => (store.has(k) ? store.get(k) : fallback),
    setStorageSync: (k, v) => { store.set(k, v) },
    removeStorageSync: (k) => { store.delete(k) },
  }
}

function createPage(relPath, {
  requireMap = {}, wx = {}, globals = {}, initData, onSetData, getTabBar, getOpenerEventChannel,
} = {}) {
  const filename = path.join(ROOT, relPath)
  const actualRequire = createRequire(filename)
  let definition
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    Page(page) { definition = page },
    require(name) { return Object.prototype.hasOwnProperty.call(requireMap, name) ? requireMap[name] : actualRequire(name) },
    wx: { showToast: noop, showLoading: noop, hideLoading: noop, vibrateShort: noop, ...wx },
    setTimeout: () => 0,
    clearTimeout: noop,
    getApp: () => ({ globalData: {} }),
    ...globals,
  })
  const page = {
    ...definition,
    data: JSON.parse(JSON.stringify(definition.data)),
    setData(patch, done) {
      Object.assign(this.data, patch)
      if (onSetData) onSetData(patch)
      if (done) done()
    },
  }
  if (initData) Object.assign(page.data, initData)
  if (getTabBar) page.getTabBar = getTabBar
  if (getOpenerEventChannel) page.getOpenerEventChannel = getOpenerEventChannel
  return page
}

function createFormPage({
  items = {}, saved = [], opener, storage, itemServiceOverrides = {}, familyState = null,
  reminderServiceOverrides = null, ocrServiceOverrides = null, chooseMediaImpl = null,
  openPrivacyContractImpl = null, getPrivacySettingImpl = ({ success }) => success({ needAuthorization: false }),
  requirePrivacyAuthorizeImpl = null, showModalImpl = null, setTimeoutImpl = null, clearTimeoutImpl = null,
  extraRequire = {},
} = {}) {
  const toasts = []
  const scrolls = []
  const navigateBackCalls = []
  const loadingEvents = []
  const modalCalls = []
  const store = storage || new Map()
  let currentScope = familyState && familyState.family ? `family:${familyState.family.id}` : 'personal'
  let currentFamilyState = familyState

  const page = createPage('pkg-add/item-form/item-form.js', {
    requireMap: {
      '../../services/itemService': {
        createItem: async (form) => { saved.push(form); return { _id: 'synthetic-item' } },
        updateItem: async (id, form) => { saved.push({ id, ...form }); return { _id: id } },
        getItemById: async (id) => items[id],
        getInventoryScope: () => currentScope,
        isFamilyAccessError: (e) => Boolean(e && (['NOT_IN_FAMILY', 'FAMILY_UNAVAILABLE', 'INVENTORY_SCOPE_CHANGED'].includes(e.code) || e.inventoryAccessUnverified)),
        ...itemServiceOverrides,
      },
      '../../services/familyService': { readCachedFamilyState: () => currentFamilyState },
      '../../services/reminderService': reminderServiceOverrides || { requestAndRecordSubscribeMessage: async () => ({ authorized: false }) },
      '../../services/ocrService': ocrServiceOverrides || {
        getOcrCapability: async () => ({ ...DEFAULT_OCR_CAP_OFF }),
        recognizePackageImage: async () => ({}),
      },
      ...extraRequire,
    },
    wx: {
      ...createWxStorage(store, ''),
      setNavigationBarTitle: noop,
      showToast: (a) => toasts.push(a.title),
      showLoading: (a) => loadingEvents.push(`show:${a && a.title}`),
      hideLoading: () => loadingEvents.push('hide'),
      navigateBack: () => navigateBackCalls.push(true),
      showModal: (a) => {
        modalCalls.push(a)
        if (showModalImpl) return showModalImpl(a)
        if (a && a.success) a.success({ confirm: true })
      },
      pageScrollTo: (a) => scrolls.push(a),
      ...(chooseMediaImpl ? { chooseMedia: chooseMediaImpl } : {}),
      ...(openPrivacyContractImpl ? { openPrivacyContract: openPrivacyContractImpl } : {}),
      ...(getPrivacySettingImpl ? { getPrivacySetting: getPrivacySettingImpl } : {}),
      ...(requirePrivacyAuthorizeImpl ? { requirePrivacyAuthorize: requirePrivacyAuthorizeImpl } : {}),
    },
    globals: {
      setTimeout: setTimeoutImpl || ((fn) => { fn(); return 1 }),
      clearTimeout: clearTimeoutImpl || noop,
    },
    getOpenerEventChannel: opener ? () => opener : undefined,
  })
  Object.assign(page, {
    toasts, scrolls, navigateBackCalls, loadingEvents, modalCalls, storage: store,
    setMockScope(scope, fam) { currentScope = scope; currentFamilyState = fam || null },
  })
  return page
}

function stubModules(relPaths, stubs = {}, t = null) {
  const originalWx = global.wx
  const resolved = [...new Set([...relPaths, ...Object.keys(stubs)].map((p) => require.resolve(path.join(ROOT, p))))]
  const prevCache = new Map(resolved.map((id) => [id, require.cache[id]]))
  const clear = () => { for (const p of resolved) delete require.cache[p] }
  clear()
  for (const [rel, exports] of Object.entries(stubs)) {
    const id = require.resolve(path.join(ROOT, rel))
    require.cache[id] = { id, filename: id, loaded: true, exports }
  }
  const restore = () => {
    clear()
    for (const [id, entry] of prevCache) { if (entry) require.cache[id] = entry }
    if (originalWx === undefined) delete global.wx
    else global.wx = originalWx
  }
  if (t && typeof t.after === 'function') t.after(restore)
  return { clear, restore, resolved }
}

async function startAppServer(t, {
  store, exchange = async (code) => code, secret = 'test-session-secret-32-character-min', options,
} = {}) {
  const { createApplication } = require('../../backend/server.cjs')
  const { openStore } = require('../../backend/sqlite-store.cjs')
  const activeStore = store || openStore(':memory:')
  const server = createApplication(activeStore, exchange, secret, options)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    server.closeAllConnections()
    await new Promise((r) => server.close(r))
    if (!store) activeStore.close()
  })
  const origin = `http://127.0.0.1:${server.address().port}`
  const apiBase = `${origin}/fridge-api/v2`
  const postJson = async (subpath, body, token) => {
    const res = await fetch(`${apiBase}${subpath}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    })
    return { status: res.status, body: await res.json() }
  }
  const loginAs = async (code) => (await postJson('/session', { code })).body.data.token
  const makeWxRequest = () => async ({ url, header, method = 'GET', data, success, fail }) => {
    try {
      const u = new URL(url)
      const upper = String(method).toUpperCase()
      const init = { method: upper, headers: header }
      if (upper !== 'GET' && upper !== 'HEAD' && data !== undefined) init.body = JSON.stringify(data)
      const res = await fetch(origin + u.pathname + u.search, init)
      success({ statusCode: res.status, data: await res.json() })
    } catch (e) { fail(e) }
  }
  return { store: activeStore, server, origin, apiBase, postJson, loginAs, makeWxRequest }
}

module.exports = {
  ROOT, readFile, flush, flushImmediate, EMPTY_FORM, DEFAULT_OCR_CAP_ON, DEFAULT_OCR_CAP_OFF,
  valEvt, dsEvt, createWxStorage, createPage, createFormPage, stubModules, startAppServer,
}
