const backend = require('./backendService')
const FAMILY_STATE_STORAGE_KEY = 'fridge_family_state_v2'
const UNSCOPED_ACTIONS = ['getFamilyState', 'getInvitePreview', 'joinFamily', 'createFamily']
let familyStateRevision = 0
let pendingRefresh = null

function callFamilyFunction(action, payload = {}, options = {}) {
  const explicit = typeof options?.expectedFamilyId === 'string' ? options.expectedFamilyId.trim() : ''
  if (explicit) return backend.family(action, { ...payload, expectedFamilyId: explicit })
  const state = readCachedFamilyState()
  const scoped = state && !UNSCOPED_ACTIONS.includes(action)
  return backend.family(action, scoped ? { ...payload, expectedFamilyId: state.family.id } : payload)
}

function readCachedFamilyState() {
  try {
    const state = wx.getStorageSync(FAMILY_STATE_STORAGE_KEY)
    return state?.family && state?.membership ? state : null
  } catch (_) { return null }
}

function writeCachedFamilyState(state, fromRefresh = false) {
  if (!fromRefresh) familyStateRevision += 1
  try {
    if (state?.family && state?.membership) wx.setStorageSync(FAMILY_STATE_STORAGE_KEY, state)
    else wx.removeStorageSync(FAMILY_STATE_STORAGE_KEY)
  } catch (_) {}
}

const isFamilyAccessRevoked = (e) => Boolean(e && (e.code === 'NOT_IN_FAMILY' || e.code === 'FAMILY_UNAVAILABLE'))
const isFamilyScopeError = (e) => Boolean(isFamilyAccessRevoked(e) || e?.code === 'INVENTORY_SCOPE_CHANGED')

function refreshFamilyState() {
  const revision = familyStateRevision
  if (pendingRefresh?.revision === revision) return pendingRefresh.request
  const throwChanged = () => { throw Object.assign(new Error('家庭状态已变化，请重试'), { code: 'INVENTORY_SCOPE_CHANGED' }) }
  const request = callFamilyFunction('getFamilyState')
    .then((state) => {
      if (revision !== familyStateRevision) throwChanged()
      writeCachedFamilyState(state, true)
      return state
    })
    .catch((error) => {
      if (revision !== familyStateRevision) throwChanged()
      if (isFamilyAccessRevoked(error)) writeCachedFamilyState(null)
      throw error
    })
    .finally(() => { if (pendingRefresh?.request === request) pendingRefresh = null })
  pendingRefresh = { revision, request }
  return request
}

const mutateAndCache = (action, payload) =>
  callFamilyFunction(action, payload).then((state) => { writeCachedFamilyState(state); return state })

module.exports = {
  callFamilyFunction,
  createFamily: (name) => mutateAndCache('createFamily', { name }),
  createInvite: () => callFamilyFunction('createInvite'),
  getInvitePreview: (inviteCode) => callFamilyFunction('getInvitePreview', { inviteCode }),
  isFamilyAccessRevoked,
  isFamilyScopeError,
  joinFamily: (inviteCode) => mutateAndCache('joinFamily', { inviteCode }),
  leaveFamily: () => callFamilyFunction('leaveFamily').then(() => { writeCachedFamilyState(null) }),
  readCachedFamilyState,
  refreshFamilyState,
  removeMember: (memberId) => callFamilyFunction('removeMember', { memberId }),
  retryMigration: () => mutateAndCache('retryMigration'),
  revokeInvite: () => callFamilyFunction('revokeInvite'),
  writeCachedFamilyState,
}
