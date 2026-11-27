// Validate the unified Mini Program release in root (or a target directory), with synthetic data and no live network/WeChat calls.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { createRequire } = require('node:module')

const root = path.resolve(process.argv[2] || path.resolve(__dirname, '..'))
const read = file => fs.readFileSync(path.join(root, file), 'utf8')

function resolveTargetBranch(rootDir) {
  if (process.env.RELEASE_TARGET_BRANCH) {
    return String(process.env.RELEASE_TARGET_BRANCH).trim()
  }
  const gitPath = path.join(rootDir, '.git')
  if (!fs.existsSync(gitPath)) return 'unknown'
  try {
    let headFile = path.join(gitPath, 'HEAD')
    if (fs.statSync(gitPath).isFile()) {
      const pointer = fs.readFileSync(gitPath, 'utf8').trim()
      const match = pointer.match(/^gitdir:\s*(.+)$/)
      if (!match) return 'unknown'
      headFile = path.resolve(rootDir, match[1].trim(), 'HEAD')
    }
    if (!fs.existsSync(headFile)) return 'unknown'
    const head = fs.readFileSync(headFile, 'utf8').trim()
    const refMatch = head.match(/^ref:\s*refs\/heads\/(.+)$/)
    return refMatch ? refMatch[1].trim() : 'unknown'
  } catch (_error) {
    return 'unknown'
  }
}

const targetBranch = resolveTargetBranch(root)
// main 与 unknown 永远无条件禁止 OCR/chooseMedia，不受任何环境变量（含 ALLOW_PACKAGING_OCR）覆写。
const FORBIDDEN_OCR_BRANCHES = new Set(['main', 'master', 'unknown', ''])
const allowPackagingOcr =
  !FORBIDDEN_OCR_BRANCHES.has(targetBranch) && targetBranch === 'feat/v24-ocr'

const app = JSON.parse(read('app.json'))
const routes = app.pages.concat(app.subPackages.flatMap(pkg => pkg.pages.map(page => `${pkg.root}/${page}`)))
assert.equal(routes.length, 9)
assert.deepEqual(app.subPackages, [{ root: 'pkg-add', pages: ['item-form/item-form'] }])
for (const route of routes) {
  for (const ext of ['js', 'json', 'wxml', 'wxss']) assert.ok(fs.existsSync(path.join(root, `${route}.${ext}`)), `${route}.${ext}`)
}

assert.equal(Boolean(app.darkmode), false)
assert.equal(Boolean(app.themeLocation), false)
assert.equal(fs.existsSync(path.join(root, 'theme.json')), false)

const RUNTIME_ENTRIES = [
  'app.js',
  'app.json',
  'app.wxss',
  'sitemap.json',
  'project.config.json',
  'custom-tab-bar',
  'images',
  'pages',
  'pkg-add',
  'services',
  'styles',
  'utils',
]

function collectFiles(entry) {
  const full = path.join(root, entry)
  if (!fs.existsSync(full)) return []
  const stat = fs.statSync(full)
  if (stat.isFile()) return [entry]
  return fs.readdirSync(full, { recursive: true })
    .map(rel => path.join(entry, rel))
    .filter(rel => fs.statSync(path.join(root, rel)).isFile())
}

const files = RUNTIME_ENTRIES.flatMap(collectFiles)
let frontBytes = 0
let javascriptCount = 0
for (const file of files) {
  if (file.endsWith('.DS_Store')) continue
  frontBytes += fs.statSync(path.join(root, file)).size
  if (!/\.(js|json|wxml|wxss)$/.test(file)) continue
  const source = read(file)
  if (file.endsWith('.js')) {
    new vm.Script(source, { filename: file })
    javascriptCount++
    assert.doesNotMatch(source, /captureImageService|recognitionService|captureConfirmation|quick-capture|capture-confirm|chooseImage|wx\.cloud/, file)
    if (!allowPackagingOcr || file !== 'pkg-add/item-form/item-form.js') {
      assert.doesNotMatch(source, /chooseMedia/, `${file} (targetBranch=${targetBranch})`)
    }
    for (const [, reference] of source.matchAll(/require\(['"]([^'"]+)['"]\)/g)) {
      assert.ok(reference.startsWith('.'), `Unexpected frontend dependency: ${file}: ${reference}`)
      createRequire(path.join(root, file)).resolve(reference)
    }
  }
  if (file.endsWith('.json')) JSON.parse(source)
  if (file.endsWith('.wxss')) {
    for (const [, reference] of source.matchAll(/@import\s+['"]([^'"]+)['"]/g)) {
      assert.ok(fs.existsSync(path.resolve(path.dirname(path.join(root, file)), reference)), `${file}: ${reference}`)
    }
  }
}

const MAX_PACKAGE_BYTES = 2 * 1024 * 1024
assert.ok(frontBytes < MAX_PACKAGE_BYTES, `Frontend package size must stay under 2MB, got ${frontBytes}`)

const config = JSON.parse(read('project.config.json'))
assert.equal(config.miniprogramRoot, './')
assert.equal(Object.hasOwn(config, 'cloudfunctionRoot'), false)
const ignoredValues = new Set(
  ((config.packOptions && config.packOptions.ignore) || []).map(entry => entry && entry.value),
)
for (const requiredIgnore of ['backend', 'docs', 'site', 'geo', 'tests', 'scripts', '.release']) {
  assert.ok(ignoredValues.has(requiredIgnore), `project.config.json packOptions.ignore missing ${requiredIgnore}`)
}

const backendSource = read('services/backendService.js')
assert.ok(backendSource.includes('https://fridge.playgamelab.cn/fridge-api/v2'))
assert.ok(backendSource.includes('REVIEW_BASE_URL'), 'services/backendService.js must define REVIEW_BASE_URL')
assert.match(backendSource, /['"]trial['"]/, 'services/backendService.js must explicitly route trial to review backend')

const aboutTemplate = read('pages/about/about.wxml')
const featuresTemplate = read('pages/features/features.wxml')
const privacyTemplate = read('pages/privacy/privacy.wxml')
const recipesTemplate = read('pages/recipes/recipes.wxml')

assert.match(aboutTemplate, /open-type="feedback"/)
assert.match(aboutTemplate, /提交问题反馈/)
assert.match(recipesTemplate, /bindtap="handleOpenAbout"/)
assert.match(recipesTemplate, /bindtap="handleOpenDataManagement"/)
assert.doesNotMatch(aboutTemplate, /open-type="contact"/)

const hasOcrService = fs.existsSync(path.join(root, 'services/ocrService.js'))
if (!allowPackagingOcr) {
  assert.equal(
    hasOcrService,
    false,
    `services/ocrService.js is unconditionally forbidden on targetBranch=${targetBranch}`,
  )
}

if (allowPackagingOcr && hasOcrService) {
  const itemFormSource = read('pkg-add/item-form/item-form.js')
  assert.match(itemFormSource, /getPrivacySetting/, 'item-form.js must check getPrivacySetting')
  assert.match(itemFormSource, /requirePrivacyAuthorize/, 'item-form.js must support requirePrivacyAuthorize')
  assert.match(itemFormSource, /function\s+ensurePrivacyAuthorized\s*\(/, 'item-form.js must define ensurePrivacyAuthorized()')

  const scanStart = itemFormSource.indexOf('handleOcrScanTap(')
  assert.ok(scanStart >= 0, 'item-form.js must define handleOcrScanTap()')
  const scanSlice = itemFormSource.slice(scanStart)
  const privacyCallIdx = scanSlice.indexOf('ensurePrivacyAuthorized(')
  const chooseMediaCallIdx = scanSlice.search(/invokeWxAsync\(\s*wx\.chooseMedia|wx\.chooseMedia\s*\(/)
  assert.ok(privacyCallIdx >= 0, 'handleOcrScanTap must invoke ensurePrivacyAuthorized()')
  assert.ok(
    chooseMediaCallIdx > privacyCallIdx,
    'handleOcrScanTap must invoke ensurePrivacyAuthorized() before chooseMedia',
  )

  const sitePrivacyPath = path.join(root, 'site/privacy/index.html')
  assert.ok(
    fs.existsSync(sitePrivacyPath),
    'site/privacy/index.html is mandatory for 5-doc packaging OCR disclosure check',
  )
  const sitePrivacyHtml = fs.readFileSync(sitePrivacyPath, 'utf8')

  const disclosureDocs = [
    ['pages/about/about.wxml', aboutTemplate],
    ['pages/features/features.wxml', featuresTemplate],
    ['pages/privacy/privacy.wxml', privacyTemplate],
    ['pages/recipes/recipes.wxml', recipesTemplate],
    ['site/privacy/index.html', sitePrivacyHtml],
  ]

  for (const [docName, content] of disclosureDocs) {
    assert.doesNotMatch(content, /拍照识别.*尚未开放|不开放拍照识别|CloudBase/i, `${docName} has stale/contradictory copy`)
    assert.match(content, /单张/, `${docName} must disclose 单张 packaging scope`)
    assert.match(content, /腾讯云/, `${docName} must disclose 腾讯云`)
    assert.match(content, /内存转发/, `${docName} must disclose 内存转发`)
    assert.match(content, /原图与识别原文均?(不落盘|不保存)/, `${docName} must disclose no persistence of original image and raw text`)
    assert.match(content, /确认.*(写入库存|写库|入库)/, `${docName} must disclose confirmation before saving`)
  }
  assert.match(featuresTemplate, /拍包装自动填/, 'pages/features/features.wxml must document packaging OCR')
  assert.doesNotMatch(privacyTemplate, /openid/i, 'pages/privacy/privacy.wxml should avoid developer openid jargon')
}

async function verifyBackendRouting() {
  async function probeWx(wxStub) {
    const urls = []
    const mod = { exports: {} }
    vm.runInNewContext(backendSource, {
      module: mod,
      exports: mod.exports,
      wx: {
        login: ({ success }) => success({ code: 'synthetic-code' }),
        request: ({ url, fail }) => {
          urls.push(url)
          fail()
        },
        ...wxStub,
      },
    })
    let error = null
    try {
      await mod.exports.personal('listItems', {})
    } catch (err) {
      error = err
    }
    return { urls, error }
  }

  const releaseProbe = await probeWx({ getAccountInfoSync: () => ({ miniProgram: { envVersion: 'release' } }) })
  assert.ok(
    releaseProbe.urls[0] && releaseProbe.urls[0].startsWith('https://fridge.playgamelab.cn/fridge-api/v2/'),
    `release env must target production API, got ${releaseProbe.urls[0]}`,
  )
  const trialProbe = await probeWx({ getAccountInfoSync: () => ({ miniProgram: { envVersion: 'trial' } }) })
  assert.ok(
    trialProbe.urls[0] && trialProbe.urls[0].startsWith('https://fridge.playgamelab.cn/fridge-review/v2/'),
    `trial env must target review API, got ${trialProbe.urls[0]}`,
  )
  const developProbe = await probeWx({ getAccountInfoSync: () => ({ miniProgram: { envVersion: 'develop' } }) })
  assert.ok(
    developProbe.urls[0] && developProbe.urls[0].startsWith('https://fridge.playgamelab.cn/fridge-review/v2/'),
    `develop env must target review API, got ${developProbe.urls[0]}`,
  )

  for (const [label, stub] of [
    ['unknown envVersion', { getAccountInfoSync: () => ({ miniProgram: { envVersion: 'unknown' } }) }],
    ['missing getAccountInfoSync', {}],
    ['throwing getAccountInfoSync', { getAccountInfoSync: () => { throw new Error('boom') } }],
    ['missing miniProgram structure', { getAccountInfoSync: () => ({}) }],
  ]) {
    const blocked = await probeWx(stub)
    assert.equal(blocked.urls.length, 0, `${label} must emit 0 requests`)
    assert.ok(blocked.error, `${label} must fail explicitly`)
  }
}

function applySetData(target, patch) {
  for (const [key, value] of Object.entries(patch)) {
    if (!key.includes('.')) {
      target[key] = value
      continue
    }
    const parts = key.split('.')
    let cursor = target
    for (let i = 0; i < parts.length - 1; i++) {
      if (!cursor[parts[i]] || typeof cursor[parts[i]] !== 'object') cursor[parts[i]] = {}
      cursor = cursor[parts[i]]
    }
    cursor[parts[parts.length - 1]] = value
  }
}

function loadForm(service, options = {}) {
  const filename = path.join(root, 'pkg-add/item-form/item-form.js')
  const actualRequire = createRequire(filename)
  const storage = new Map()
  let page
  const messages = []
  const wrappedService = {
    isFamilyMode: () => false,
    getInventoryScope: () => 'personal',
    isFamilyAccessError: error =>
      Boolean(
        error &&
          (error.inventoryAccessUnverified ||
            ['NOT_IN_FAMILY', 'FAMILY_UNAVAILABLE', 'INVENTORY_SCOPE_CHANGED'].includes(error.code)),
      ),
    ...service,
  }
  const ocrServiceStub = {
    getOcrCapability: async () => ({
      enabled: true,
      configured: true,
      monthlyExhausted: false,
      dailyExhausted: false,
      dailyRemaining: 15,
    }),
    recognizePackageImage: async () => ({}),
    ...(options.ocrService || {}),
  }
  const wxStub = {
    getStorageSync: key => (storage.has(key) ? storage.get(key) : ''),
    setStorageSync: (key, value) => storage.set(key, value),
    removeStorageSync: key => storage.delete(key),
    setNavigationBarTitle() {},
    showLoading() {},
    hideLoading() {},
    showToast: options => messages.push(options.title),
    navigateBack() {},
    pageScrollTo() {},
    vibrateShort() {},
    getPrivacySetting: ({ success } = {}) => {
      if (typeof success === 'function') success({ needAuthorization: false })
    },
    requirePrivacyAuthorize: ({ success } = {}) => {
      if (typeof success === 'function') success()
    },
    getSetting(opts) {
      if (opts && typeof opts.success === 'function') {
        opts.success({ subscriptionsSetting: { mainSwitch: true } })
      }
    },
  }
  if (options.wx && typeof options.wx === 'object') {
    for (const [key, value] of Object.entries(options.wx)) {
      if (value === undefined) {
        delete wxStub[key]
      } else {
        wxStub[key] = value
      }
    }
  }
  vm.runInNewContext(read('pkg-add/item-form/item-form.js'), {
    Page(definition) { page = definition },
    require(name) {
      if (name === '../../services/itemService') return wrappedService
      if (name === '../../services/familyService') {
        return {
          readCachedFamilyState: () => null,
          isFamilyScopeError: error =>
            Boolean(error && ['NOT_IN_FAMILY', 'FAMILY_UNAVAILABLE', 'INVENTORY_SCOPE_CHANGED'].includes(error.code)),
        }
      }
      if (name === '../../services/ocrService') {
        return ocrServiceStub
      }
      if (name === '../../services/reminderService') {
        return {
          isTemplateReady: () => true,
          prefetchSubscribePreference: async () => ({
            supported: true,
            mainSwitch: true,
            itemSetting: 'accept',
            permanentlyRejected: false,
            templateReady: true,
          }),
          requestSubscribeNonBlocking: async () => ({ authorized: false }),
          requestAndRecordSubscribeMessage: async () => ({ authorized: false }),
        }
      }
      return actualRequire(name)
    },
    wx: wxStub,
    setTimeout: callback => { callback(); return 1 },
    clearTimeout() {},
  })
  page.data = JSON.parse(JSON.stringify(page.data))
  page.setData = (patch, done) => {
    applySetData(page.data, patch)
    if (typeof done === 'function') done()
  }
  return { page, messages }
}

async function verifyOcrPrivacyRuntimeGate() {
  async function runPrivacyScenario(label, wxOverrides) {
    let chooseMediaCalls = 0
    let chooseMediaCountArg = null
    const callOrder = []
    const runtime = loadForm(
      {},
      {
        ocrService: {
          getOcrCapability: async () => ({
            enabled: true,
            configured: true,
            monthlyExhausted: false,
            dailyExhausted: false,
            dailyRemaining: 15,
          }),
        },
        wx: {
          chooseMedia: (opts = {}) => {
            chooseMediaCalls++
            chooseMediaCountArg = opts.count
            callOrder.push('chooseMedia')
            if (typeof opts.fail === 'function') {
              opts.fail({ errMsg: 'chooseMedia:fail cancel' })
            }
          },
          ...wxOverrides(callOrder),
        },
      },
    )
    runtime.page.onLoad({})
    await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(runtime.page.data.ocrCapabilityReady, true, `${label}: ocrCapabilityReady must be true`)
    assert.equal(runtime.page.data.ocrVisible, true, `${label}: ocrVisible must be true`)
    assert.equal(runtime.page.data.ocrDisabled, false, `${label}: ocrDisabled must be false`)
    await runtime.page.handleOcrScanTap()
    return { page: runtime.page, chooseMediaCalls, chooseMediaCountArg, callOrder }
  }

  // 1) 缺失 wx.getPrivacySetting -> 必须拦截，chooseMedia 0 次
  const missingApi = await runPrivacyScenario('missing getPrivacySetting', () => ({
    getPrivacySetting: undefined,
  }))
  assert.equal(missingApi.chooseMediaCalls, 0, 'missing wx.getPrivacySetting must block chooseMedia')

  // 2) wx.getPrivacySetting 回调 {} -> 必须拦截，chooseMedia 0 次
  const emptySetting = await runPrivacyScenario('empty getPrivacySetting result', (callOrder) => ({
    getPrivacySetting: ({ success } = {}) => {
      callOrder.push('getPrivacySetting')
      if (typeof success === 'function') success({})
    },
  }))
  assert.equal(emptySetting.chooseMediaCalls, 0, 'empty getPrivacySetting callback must block chooseMedia')
  assert.deepEqual(emptySetting.callOrder, ['getPrivacySetting'])

  // 3) needAuthorization: true 且 wx.requirePrivacyAuthorize 失败 -> 必须拦截，chooseMedia 0 次
  const rejectedAuth = await runPrivacyScenario('rejected requirePrivacyAuthorize', (callOrder) => ({
    getPrivacySetting: ({ success } = {}) => {
      callOrder.push('getPrivacySetting')
      if (typeof success === 'function') success({ needAuthorization: true })
    },
    requirePrivacyAuthorize: ({ fail } = {}) => {
      callOrder.push('requirePrivacyAuthorize')
      if (typeof fail === 'function') {
        fail({ errMsg: 'requirePrivacyAuthorize:fail privacy permission is not authorized' })
      }
    },
  }))
  assert.equal(rejectedAuth.chooseMediaCalls, 0, 'failed requirePrivacyAuthorize must block chooseMedia')
  assert.deepEqual(rejectedAuth.callOrder, ['getPrivacySetting', 'requirePrivacyAuthorize'])

  // 4) needAuthorization: true 且 wx.requirePrivacyAuthorize 成功 -> 严格按序调用
  const authorized = await runPrivacyScenario('authorized requirePrivacyAuthorize', (callOrder) => ({
    getPrivacySetting: ({ success } = {}) => {
      callOrder.push('getPrivacySetting')
      if (typeof success === 'function') success({ needAuthorization: true })
    },
    requirePrivacyAuthorize: ({ success } = {}) => {
      callOrder.push('requirePrivacyAuthorize')
      if (typeof success === 'function') success()
    },
  }))
  assert.equal(authorized.chooseMediaCalls, 1, 'authorized privacy flow must invoke chooseMedia once')
  assert.equal(authorized.chooseMediaCountArg, 1, 'chooseMedia must restrict count to 1')
  assert.deepEqual(authorized.callOrder, ['getPrivacySetting', 'requirePrivacyAuthorize', 'chooseMedia'])

  // 5) wx.getPrivacySetting 触发 fail 回调 -> 必须拦截，chooseMedia 0 次
  const failedSetting = await runPrivacyScenario('failed getPrivacySetting callback', (callOrder) => ({
    getPrivacySetting: ({ fail } = {}) => {
      callOrder.push('getPrivacySetting')
      if (typeof fail === 'function') fail({ errMsg: 'getPrivacySetting:fail' })
    },
  }))
  assert.equal(failedSetting.chooseMediaCalls, 0, 'failed getPrivacySetting callback must block chooseMedia')
  assert.deepEqual(failedSetting.callOrder, ['getPrivacySetting'])

  // 6) wx.getPrivacySetting 同步抛错 -> 必须拦截，chooseMedia 0 次
  const throwingSetting = await runPrivacyScenario('synchronous throw in getPrivacySetting', (callOrder) => ({
    getPrivacySetting: () => {
      callOrder.push('getPrivacySetting')
      throw new Error('synthetic sync throw')
    },
  }))
  assert.equal(throwingSetting.chooseMediaCalls, 0, 'synchronous throw in getPrivacySetting must block chooseMedia')
  assert.deepEqual(throwingSetting.callOrder, ['getPrivacySetting'])
}

async function run() {
  await verifyBackendRouting()
  if (allowPackagingOcr && hasOcrService) {
    await verifyOcrPrivacyRuntimeGate()
  }

  const saves = []
  const runtime = loadForm({ createItem: async data => saves.push(data), updateItem: async (id, data) => saves.push({ id, ...data }) })
  const { page, messages } = runtime
  page.onLoad({ storageLocation: encodeURIComponent('冷冻') })
  assert.equal(page.data.form.storageLocation, '冷冻')
  page.handleSubmit()
  assert.equal(saves.length, 0)
  assert.equal(messages.at(-1), '请填写食品名称')
  Object.assign(page.data.form, { name: '合成测试食材', expireDate: '2030-01-01', quantityTracked: false })
  page.data.dateMode = 'expire'
  page.data.expireModeDate = page.data.form.expireDate
  page.handleSubmit()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(saves.length, 1)
  assert.equal(saves[0].quantityTracked, false)
  assert.equal(saves[0].source, 'manual')
  assert.equal(page.data.saving, false)
  page.saved = false
  page.data.isEdit = true
  page.data.id = 'synthetic-edit'
  page.data.form.quantityTracked = true
  page.data.form.quantity = 3
  page.handleSubmit()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(saves.length, 2)
  assert.equal(saves[1].id, 'synthetic-edit')
  assert.equal(saves[1].quantity, 3)
  page.data.dateMode = 'production'
  page.data.form.productionDate = '2028-02-28'
  page.handleShelfLifeInput({ detail: { value: '2' } })
  assert.equal(page.data.form.expireDate, '2028-03-01')
  const failed = loadForm({ createItem: async () => { throw new Error('synthetic network error') } })
  Object.assign(failed.page.data.form, { name: '合成失败测试', expireDate: '2030-01-01' })
  failed.page.data.dateMode = 'expire'
  failed.page.data.expireModeDate = failed.page.data.form.expireDate
  failed.page.handleSubmit()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(failed.page.data.saving, false)
  assert.match(String(failed.messages.at(-1) || ''), /保存失败|synthetic network error/)
  console.log(JSON.stringify({
    directory: root,
    targetBranch,
    ocrAllowed: allowPackagingOcr,
    routes: routes.length,
    frontendJavascript: javascriptCount,
    frontendFileBytes: frontBytes,
    checks: allowPackagingOcr
      ? 'syntax, dependencies, routes, package-budget, strict branch-gated packaging OCR scoped to item-form, static + runtime privacy pre-check gate, no wx.cloud, mandatory 5-doc copy/privacy/routing consistency, add/edit/failure/date: PASS'
      : 'syntax, dependencies, routes, package-budget, unconditional no OCR/chooseMedia on target branch, no wx.cloud, routing consistency, add/edit/failure/date: PASS',
  }, null, 2))
}
run().catch(error => { console.error(error); process.exitCode = 1 })
