const FOOD_DEFAULT_IMAGE = '/images/foods/default.png'
const BUCKET_IMAGES = {
  leafy: '/images/foods/leafy.png', root: '/images/foods/root.png', mushroom: '/images/foods/mushroom.png',
  fruit: '/images/foods/fruit.png', meat: '/images/foods/beef.png', poultry: '/images/foods/chicken.png',
  seafood: '/images/foods/fish.png', shrimp: '/images/foods/shrimp.png', egg: '/images/foods/egg.png',
  dairy: '/images/foods/milk.png', soy: '/images/foods/tofu.png', staple: '/images/foods/rice.png',
  drink: '/images/foods/drink.png', frozen: '/images/foods/frozen.png', seasoning: '/images/foods/seasoning.png',
  other: FOOD_DEFAULT_IMAGE,
}
const CATEGORY_BUCKET = {
  蔬菜: 'leafy', 水果: 'fruit', 肉类: 'meat', 水产: 'seafood', 蛋: 'egg', 乳制品: 'dairy',
  豆制品: 'soy', 主食: 'staple', 饮料: 'drink', 速冻: 'frozen', 调料: 'seasoning', 其他: 'other', 肉蛋: 'meat',
}
const KEYWORD_BUCKETS = [
  ['egg', /鸡蛋|鸭蛋|鹌鹑蛋|咸蛋|松花蛋|皮蛋|蛋/],
  ['soy', /豆腐|豆干|豆皮|腐竹|豆浆|纳豆|千张|素鸡/],
  ['dairy', /牛奶|酸奶|奶酪|芝士|黄油|奶油|淡奶|炼乳|乳|奶/],
  ['shrimp', /虾/],
  ['seafood', /鱼|蟹|贝|蛤|鱿|墨鱼|海鲜|三文|鲈|鳕|鲫|带鱼|黄鱼|扇贝|生蚝|蛏|鲍/],
  ['poultry', /鸡|鸭|鹅|禽/],
  ['meat', /牛|羊|猪|五花|排骨|里脊|培根|火腿|午餐肉|腊肉|肥牛|牛腩|肉/],
  ['mushroom', /香菇|金针|杏鲍|蘑菇|木耳|银耳|菌|菇/],
  ['root', /土豆|马铃薯|萝卜|胡萝卜|山药|莲藕|藕|红薯|地瓜|南瓜|芋|姜|葱|蒜|洋葱/],
  ['leafy', /菜心|青菜|生菜|菠菜|白菜|油麦|香菜|芹菜|韭菜|茼蒿|娃娃菜|西兰花|西蓝花|花菜|芥蓝|叶/],
  ['frozen', /速冻|冷冻|冰淇淋|雪糕|汤圆|冻/],
  ['drink', /果汁|汁|饮料|汽水|可乐|气泡水|椰汁|咖啡|奶茶|茶|啤酒|饮/],
  ['fruit', /苹果|香蕉|橙|橘|葡萄|提子|草莓|蓝莓|莓|梨|桃|西瓜|哈密瓜|芒果|柚|猕猴桃|车厘子|樱桃|菠萝|火龙果|牛油果|柠檬|果/],
  ['staple', /米饭|米|面条|面包|吐司|馒头|包子|饺子|馄饨|粉|米线|河粉|粥|燕麦|麦片|年糕|饼|意面|面/],
  ['seasoning', /酱油|生抽|老抽|蚝油|料酒|味精|鸡精|番茄酱|沙拉酱|醋|盐|糖|酱|油/],
]

function getIngredientVisual(item) {
  if (item && item.source === 'photo' && item.imageFileId) {
    return { type: 'photo', image: String(item.imageFileId || FOOD_DEFAULT_IMAGE), className: 'photo' }
  }
  const name = String((item && item.name) || '').trim().toLowerCase()
  const hit = name && KEYWORD_BUCKETS.find(([, re]) => re.test(name))
  const bucket = (hit && hit[0]) || CATEGORY_BUCKET[(item && item.category) || '其他'] || 'other'
  return { type: 'icon', image: String(BUCKET_IMAGES[bucket] || FOOD_DEFAULT_IMAGE), className: bucket }
}

module.exports = { getIngredientVisual }
