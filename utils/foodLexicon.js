const { addDays, getTodayString } = require('./date')

// 紧凑行表：[品类, 分区, '品名|别名1|别名2:天数 ...']，运行时展开为与旧版逐条一致的完整词库
const BASE_SPEC = [
  ['乳制品', '冷藏', '鲜牛奶|牛奶|纯牛奶:7 酸奶|原味酸奶|低温酸奶:14 奶酪|芝士|奶酪片:30 黄油|动物黄油:60'],
  ['蛋', '冷藏', '鸡蛋|鲜鸡蛋|土鸡蛋:30 鹌鹑蛋|熟鹌鹑蛋:14'],
  ['豆制品', '冷藏', '豆腐|嫩豆腐|北豆腐|盒装豆腐:3 豆干|香干|豆腐干:7 腐竹|干腐竹:180 豆浆|鲜豆浆:2'],
  ['蔬菜', '果蔬抽屉', '生菜|球生菜:4 菠菜|绿叶菠菜:3 油麦菜|油麦:4 小白菜|青菜|上海青:4 娃娃菜|小娃娃菜:7 西兰花|绿花菜:5 花菜|菜花:5 胡萝卜|红萝卜:14 白萝卜|萝卜:14'],
  ['蔬菜', '冷藏', '土豆|马铃薯:30'],
  ['蔬菜', '果蔬抽屉', '番茄|西红柿:7 黄瓜|青瓜:5 茄子|紫茄子:5 青椒|甜椒|彩椒:7'],
  ['蔬菜', '冷藏', '蘑菇|口蘑|白蘑菇:4 香菇|鲜香菇:5 金针菇|金针蘑:5 洋葱|紫洋葱:21 玉米|鲜玉米:5 莲藕|藕:7 冬瓜|切块冬瓜:5 南瓜|贝贝南瓜:14'],
  ['蔬菜', '果蔬抽屉', '香菜|芫荽:3 葱|小葱|香葱:5'],
  ['调料', '冷藏', '姜|生姜:21 蒜|大蒜:30'],
  ['水果', '果蔬抽屉', '苹果|红苹果:21'],
  ['水果', '冷藏', '香蕉|进口香蕉:4'],
  ['水果', '果蔬抽屉', '橙子|脐橙:14 柠檬|黄柠檬:21 葡萄|阳光玫瑰|提子:5'],
  ['水果', '冷藏', '草莓|盒装草莓:3 蓝莓|盒装蓝莓:5'],
  ['水果', '果蔬抽屉', '猕猴桃|奇异果:10'],
  ['水果', '冷藏', '西瓜|切块西瓜:2 哈密瓜|切块哈密瓜:3'],
  ['水果', '果蔬抽屉', '火龙果|红心火龙果:7 芒果|小台芒:5 梨|雪梨|皇冠梨:14'],
  ['肉类', '变温', '鸡胸肉|冷鲜鸡胸|鸡胸:3 鸡腿|琵琶腿:3 鸡翅|翅中|鸡中翅:3 猪肉|猪里脊|五花肉:3 肉末|猪肉末:2 牛肉|牛腩|牛里脊:3 羊肉|羊肉片:3'],
  ['肉类', '冷藏', '火腿|火腿片:7 培根|培根片:7 香肠|腊肠|热狗肠:14'],
  ['水产', '冷冻', '虾仁|冻虾仁:90'],
  ['水产', '变温', '鲜虾|基围虾|大虾:2 三文鱼|三文鱼排:2'],
  ['水产', '冷冻', '鳕鱼|鳕鱼块:90 带鱼|冻带鱼:90'],
  ['水产', '变温', '鲈鱼|鲜鲈鱼:2 蛤蜊|花甲:1 鱿鱼|鱿鱼须:2'],
  ['主食', '冷藏', '米饭|剩米饭:2'],
  ['主食', '冷冻', '馒头|白馒头:5'],
  ['主食', '冷藏', '面包|吐司|全麦面包:5 面条|鲜面条|湿面:5 饺子皮|水饺皮:3 馄饨皮|云吞皮:3 年糕|切片年糕:14 意面|意大利面:180'],
  ['速冻', '冷冻', '速冻水饺|水饺|冻饺子:120 速冻馄饨|冻馄饨:120 汤圆|速冻汤圆:120 包子|速冻包子:90 手抓饼|葱油饼:120 薯条|冷冻薯条:180 冰淇淋|雪糕:180'],
  ['饮料', '门架', '矿泉水|瓶装水:365 可乐|无糖可乐:180 雪碧|柠檬汽水:180 乌龙茶|低糖乌龙茶:180 果汁|橙汁|苹果汁:14 椰子水|椰汁:180 气泡水|苏打水:180'],
  ['调料', '门架', '酱油|生抽|老抽:365 醋|陈醋|米醋:365 蚝油|耗油:180 番茄酱|番茄沙司:90 沙拉酱|蛋黄酱:60 辣椒酱|老干妈:180'],
  ['调料', '冷藏', '火锅底料|麻辣火锅底料:180 咖喱块|咖喱:180'],
]

const EXTRA_SPEC = [
  ['蔬菜', 5, '果蔬抽屉', '空心菜|通菜 苋菜 茼蒿 韭菜 韭黄 芹菜 西芹 茴香菜 苦菊 菜心 芥蓝 芥菜 莴笋 油菜 紫甘蓝 包菜|圆白菜 卷心菜|包心菜 大白菜 甜玉米 山药 红薯 紫薯 芋头 芋艿 魔芋 丝瓜 苦瓜 佛手瓜 西葫芦 秋葵 豇豆 四季豆 荷兰豆 甜豆 毛豆|毛豆仁 豌豆 扁豆 黄豆芽 绿豆芽 海带 海带结 紫菜 木耳|黑木耳 银耳 杏鲍菇 平菇 蟹味菇 白玉菇 茶树菇 猴头菇 竹笋 春笋 冬笋 茭白 藕片 莲子 百合 马蹄|荸荠 荸荠 辣椒|红辣椒 小米椒 杭椒 线椒 彩椒 香椿 蒜苗 蒜苔 洋姜 雪里蕻 酸菜 泡菜 榨菜 萝卜干 橄榄菜 梅干菜 番薯叶 芦笋 牛油果'],
  ['水果', 7, '果蔬抽屉', '车厘子|大樱桃 樱桃 桃子 油桃 黄桃 李子 杏子 杨梅 荔枝 龙眼|鲜桂圆 桂圆 菠萝 凤梨|菠萝 榴莲 山竹 木瓜 椰子 石榴 柚子 蜜柚 柑橘 橘子 金桔 百香果 圣女果|小番茄 无花果 桑葚 蔓越莓 树莓 黑莓 柿子 枇杷 冬枣 红枣 青枣 甘蔗 杨桃 释迦 莲雾 牛油果果肉 椰青 香瓜 甜瓜 柚子肉 冻榴莲'],
  ['肉类', 3, '变温', '排骨 肋排 筒骨 猪蹄 猪肝 猪腰 猪肚 猪耳 猪皮 午餐肉 肥牛|肥牛卷 牛排 牛腱 牛肋条 牛肉卷 牛肉丸 羊排 羊腿 羊肉卷 羊肉串 鸡爪 鸡胗 鸡肝 鸡块 整鸡 鸭肉 鸭腿 鸭胸 鸭翅 鸭脖 鹅肉 鸽子 兔肉 肉丸 鱼丸 贡丸 蟹棒|蟹柳 午餐方腿|方腿 腊肉 腊肠 咸肉 酱牛肉 卤牛肉 烤鸡 烧鸭'],
  ['水产', 2, '变温', '明虾 河虾 皮皮虾 小龙虾 虾滑 扇贝 生蚝|牡蛎 牡蛎 蛏子 蛤蜊肉 青口贝 鲍鱼 螃蟹 梭子蟹 大闸蟹 蟹肉棒 墨鱼|乌贼 章鱼 章鱼足 海参 海蜇 海螺 黄鱼 小黄鱼 鲫鱼 草鱼 鲤鱼 黑鱼 龙利鱼|龙利鱼柳 巴沙鱼 秋刀鱼 鲅鱼 鲳鱼 金枪鱼 银鳕鱼 鱼片 鱼头 鱼籽 鱼豆腐 海鲜丸'],
  ['蛋', 21, '冷藏', '无菌蛋 咸鸭蛋 皮蛋 松花蛋 鸭蛋 鹅蛋 鸡蛋液 蛋挞液'],
  ['豆制品', 7, '冷藏', '豆皮 千张 油豆腐 豆泡 素鸡 素鸭 面筋 烤麸 纳豆 豆腐皮 冻豆腐 内酯豆腐 老豆腐 豆腐丝 豆腐脑'],
  ['乳制品', 14, '冷藏', '低脂牛奶 高钙牛奶 奶粉 淡奶油 炼乳 奶油奶酪 马苏里拉|马苏里拉芝士 芝士碎 奶昔 乳酸菌饮料 酸奶杯 希腊酸奶'],
  ['主食', 5, '冷藏', '白米饭 糙米饭 杂粮饭 粥 米粥 小米粥 八宝粥 馄饨 饺子 面包片 贝果 法棍 欧包 蛋糕 蛋挞 烧饼 油条 花卷 窝头 烙饼 米线 米粉 河粉 凉皮 粉丝 粉条 乌冬面 拉面 刀削面 挂面 馄饨面 炒面 炒饭 寿司饭 饭团'],
  ['速冻', 120, '冷冻', '冻鸡块 冻薯饼 冻玉米粒 冻青豆 冻混合蔬菜 冻西兰花 冻菠菜 冻贝柱 冻虾滑 冻牛排 冻羊肉卷 冻肥牛卷 冻鸡翅 冻鸡米花 冻披萨 冻蛋挞皮 冻包子 冻馒头 冻烧麦 冻春卷 冻云吞 冻年糕 冻鱼丸 冻肉丸'],
  ['饮料', 90, '门架', '咖啡 拿铁 美式咖啡 豆奶 燕麦奶 椰奶 绿茶 红茶 奶茶 酸梅汤 运动饮料 电解质水 苏打汽水 啤酒 白葡萄酒 红葡萄酒 黄酒 米酒 凉茶 乳酸菌 柠檬茶 蜂蜜水 西梅汁 蔬菜汁 苹果醋'],
  ['调料', 180, '门架', '盐 白糖 冰糖 红糖 料酒 白胡椒粉 黑胡椒 花椒 八角 桂皮 香叶 孜然 五香粉 十三香 鸡精 味精 豆瓣酱|郫县豆瓣 甜面酱 黄豆酱 柱候酱 照烧汁 烤肉酱 黑椒汁 芥末酱 芝麻酱 花生酱 腐乳|豆腐乳 虾皮 虾米 海米 木鱼花 昆布 高汤块 浓汤宝|汤块 椰浆'],
  ['其他', 2, '冷藏', '剩菜 炒青菜 红烧肉 炖牛腩 卤味 卤蛋 卤鸡腿 凉拌菜 沙拉 熟牛肉 熟鸡胸 熟虾仁 熟玉米 蒸南瓜 蒸红薯 开封牛奶 开封酸奶 开封果汁 开封罐头 泡发木耳 泡发腐竹 切片水果 洗净草莓 半个西瓜 半颗包菜'],
]

const PINYIN_GROUPS = {
  a: '鹌',
  b: '北菠白卜贝包饼冰碧扁鲍百荸巴鲅杯八布半',
  c: '鹑菜彩葱橙草翅肠茶醋春椿车串蛏鲳',
  d: '低动蛋豆冬冻大带底肚刀淡',
  e: '耳鹅',
  f: '腐番饭佛凤麸粉啡封',
  g: '干瓜菇果瑰冠蛤糕锅甘橄桂柑骨肝根鸽贡高钙挂罐',
  h: '黄盒海花胡红猴哈火皇馄蚝耗蒿茴荷合杭蕻黑河',
  j: '鸡浆椒金姜蕉脊基饺酱韭菊芥豇季结茭荠橘桔腱卷鲫筋菌酒精',
  k: '口矿可咖空苦葵烤昆开颗',
  l: '酪绿兰萝铃莲蓝龙梨冷里腊鲈蜊淋乐拉辣老料喱榄厘李荔榴肋卤蛎螺鲤炼凉',
  m: '麦马蘑米檬玫莓猕密芒末馒面妈魔木梅蜜明牡墨美麻',
  n: '牛奶嫩南柠腩年女纳拿浓',
  o: '藕',
  p: '片苹葡皮瓶泡平排培螃披',
  q: '球青茄脐奇淇泉汽气芹秋枪千切',
  r: '肉仁乳',
  s: '酸士生上薯柿荽蒜三剩司湿速水沙笋山丝手四树石圣扇梭参素碎萨式十烧',
  t: '土萄提桃腿头吐条饨吞汤糖茼甜蹄苔筒兔挞铁',
  w: '味温物娃五围文无乌莴豌丸',
  x: '鲜香小西雪胸虾鳕须心苋杏蟹线咸昔希',
  y: '原油叶洋玉芫阳异羊鱼鱿云意圆椰芋芽银樱杨眼腰鸭液燕盐',
  z: '芝装竹紫针子中猪抓汁榨枝爪胗整章蜇籽张脂孜柱照',
}

const PINYIN_INITIALS = {}
Object.keys(PINYIN_GROUPS).forEach((ch) => {
  Array.from(PINYIN_GROUPS[ch]).forEach((c) => {
    PINYIN_INITIALS[c] = ch
  })
})

const normalizeText = (value) => String(value || '').trim().toLowerCase()

function getPinyinInitials(value) {
  return Array.from(String(value || '').trim())
    .map((ch) => (/[a-z0-9]/i.test(ch) ? ch.toLowerCase() : (PINYIN_INITIALS[ch] || '')))
    .join('')
}

function parseEntryToken(token, category, storageLocation, defaultDays) {
  const [namesPart, daysPart] = token.split(':')
  const [name, ...aliases] = namesPart.split('|')
  return { name, aliases, category, shelfLifeDays: daysPart ? Number(daysPart) : defaultDays, storageLocation }
}

const FOOD_LEXICON = (() => {
  const seen = Object.create(null)
  const raw = []
  BASE_SPEC.forEach(([cat, loc, list]) => {
    list.split(' ').forEach((t) => raw.push(parseEntryToken(t, cat, loc, 0)))
  })
  EXTRA_SPEC.forEach(([cat, days, loc, list]) => {
    list.split(' ').forEach((t) => raw.push(parseEntryToken(t, cat, loc, days)))
  })
  return raw
    .filter((entry) => {
      const key = normalizeText(entry.name)
      if (!key || seen[key]) return false
      seen[key] = true
      return true
    })
    .map((entry) => ({
      ...entry,
      initials: getPinyinInitials(entry.name),
      aliasInitials: entry.aliases.map(getPinyinInitials).filter(Boolean),
    }))
})()

const getEntryTokens = (e) => [e.name, e.initials, ...e.aliases, ...e.aliasInitials].map(normalizeText).filter(Boolean)

function scoreToken(keyword, token) {
  if (!keyword || !token) return 0
  if (token === keyword) return 1000 + token.length
  if (token.startsWith(keyword)) return 700 + keyword.length
  if (keyword.includes(token)) return 400 + token.length
  if (token.includes(keyword)) return 300 + keyword.length
  return 0
}

function rankLexicon(keyword) {
  return FOOD_LEXICON
    .map((entry) => {
      const score = getEntryTokens(entry).reduce((max, t) => Math.max(max, scoreToken(keyword, t)), 0)
      return score ? { entry, score } : null
    })
    .filter(Boolean)
    .sort((a, b) => b.score - a.score)
}

function getFoodSuggestion(name) {
  const keyword = normalizeText(name)
  if (keyword.length < 2) {
    return FOOD_LEXICON.find((e) => getEntryTokens(e).some((t) => t === keyword)) || null
  }
  const best = rankLexicon(keyword)[0]
  return best ? best.entry : null
}

function getFoodSuggestions(name, limit = 8) {
  const keyword = normalizeText(name)
  return keyword ? rankLexicon(keyword).slice(0, limit).map((m) => m.entry) : []
}

function buildFoodDraft(name, options = {}) {
  const s = getFoodSuggestion(name)
  if (!s) return null
  const productionDate = options.productionDate || getTodayString()
  return {
    lexiconName: s.name,
    name: String(name || '').trim() || s.name,
    category: s.category,
    quantity: 1,
    unit: '份',
    productionDate,
    shelfLifeDays: s.shelfLifeDays,
    expireDate: addDays(productionDate, s.shelfLifeDays),
    storageLocation: s.storageLocation,
    note: '',
    source: 'manual',
  }
}

const getStarterFoodEntries = (limit = 48) => FOOD_LEXICON.slice(0, limit)
const getFoodLexiconSamples = (limit = 48) => getStarterFoodEntries(limit).map((e) => buildFoodDraft(e.name)).filter(Boolean)

function getRecommendedStorageLocation(fields = {}) {
  const category = fields.category || ''
  const name = String(fields.name || '')
  const suggestion = getFoodSuggestion(name)
  if (suggestion && suggestion.storageLocation) return suggestion.storageLocation
  if (category === '蔬菜' || category === '水果') return '果蔬抽屉'
  if (category === '饮料' || category === '调料' || /茶|可乐|雪碧|果汁|饮料|矿泉水|汽水|酱油|醋/.test(name)) return '门架'
  if (category === '速冻' || /速冻|冻|冰/.test(name)) return '冷冻'
  if (['肉类', '水产', '肉蛋'].includes(category) && /牛肉|鸡胸|猪肉|虾|鱼/.test(name)) return '冷冻'
  return '冷藏'
}

module.exports = {
  getRecommendedStorageLocation,
  FOOD_LEXICON,
  buildFoodDraft,
  getFoodLexiconSamples,
  getFoodSuggestions,
  getFoodSuggestion,
  getStarterFoodEntries,
}
