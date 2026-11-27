const assert = require('assert')
const fs = require('fs')
const path = require('path')

const root = path.join(__dirname, '..')
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8')

const aboutTemplate = read('pages/about/about.wxml')
const recipesTemplate = read('pages/recipes/recipes.wxml')
const recipesPage = read('pages/recipes/recipes.js')
const aboutPage = read('pages/about/about.js')
const featuresTemplate = read('pages/features/features.wxml')
const privacyTemplate = read('pages/privacy/privacy.wxml')
const privacyPage = read('pages/privacy/privacy.js')
const sitePrivacyHtml = read('site/privacy/index.html')

// 反馈与隐私红线断言
assert.match(aboutTemplate, /open-type="feedback"/)
assert.match(aboutTemplate, /提交问题反馈/)
assert.match(aboutTemplate, /3 个工作日/)
assert.match(aboutTemplate, /不保证实时回复/)
assert.match(aboutTemplate, /手机号/)
assert.match(aboutTemplate, /身份证/)
assert.match(aboutTemplate, /家庭库存截图/)
assert.match(aboutTemplate, /邀请口令/)
assert.doesNotMatch(aboutTemplate, /open-type="contact"/)
assert.doesNotMatch(recipesTemplate, /open-type="contact"/)
assert.doesNotMatch(aboutTemplate, /私人微信/)
assert.doesNotMatch(aboutPage, /services\//)
assert.match(recipesTemplate, /bindtap="handleOpenAbout"/)
assert.match(recipesTemplate, /bindtap="handleOpenDataManagement"/)

// P0-4 & P0-E 五处统一披露口径断言（腾讯云 / 内存转发 / 原图与原文不保存 / 确认入库）
const disclosures = [
  ['pages/about/about.wxml', aboutTemplate],
  ['pages/features/features.wxml', featuresTemplate],
  ['pages/privacy/privacy.wxml', privacyTemplate],
  ['pages/recipes/recipes.wxml', recipesTemplate],
  ['site/privacy/index.html', sitePrivacyHtml],
]

for (const [label, content] of disclosures) {
  assert.match(content, /单张/, `${label} 必须披露单张包装边界`)
  assert.match(content, /腾讯云/, `${label} 必须披露腾讯云`)
  assert.match(content, /内存转发/, `${label} 必须披露本服务内存转发`)
  assert.match(content, /原图与识别原文均?(不落盘|不保存)/, `${label} 必须披露原图与识别原文不落盘/不保存`)
  assert.match(content, /确认.*(写入库存|写库|入库)/, `${label} 必须披露确认后才入库`)
  assert.doesNotMatch(content, /拍照识别.*尚未开放|不开放拍照识别|CloudBase/i, `${label} 不得残留矛盾旧文案`)
}

assert.match(aboutTemplate, /手动录入/)
assert.match(aboutTemplate, /单件包装.*辅助识别/)
assert.match(aboutTemplate, /条形码扫描.*尚未开放/)
assert.doesNotMatch(aboutTemplate, /一图一件/)

assert.match(featuresTemplate, /拍包装自动填/)
assert.match(featuresTemplate, /库存数据管理/)

assert.match(privacyTemplate, /当前微信账号的身份标识/)
assert.doesNotMatch(privacyTemplate, /openid/i)
assert.doesNotMatch(privacyTemplate, /搜索引擎|AI 系统/)
assert.doesNotMatch(privacyPage, /请在小程序后台配置隐私协议/)
assert.doesNotMatch(recipesPage, /请在小程序后台配置隐私协议/)

console.log('feedback-entry: 55 assertions passed')
