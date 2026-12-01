const { FOOD_LEXICON } = require('./foodLexicon')

// 进口或英文包装兜底映射：[pattern, name, category, storageLocation]
const IMPORTED_FOOD_RULES = [
  [/\bmilk\b/i, '鲜牛奶', '乳制品', '冷藏'],
  [/\b(?:yogurt|yoghurt)\b/i, '酸奶', '乳制品', '冷藏'],
  [/\bcheese\b/i, '奶酪', '乳制品', '冷藏'],
  [/\bbutter\b/i, '黄油', '乳制品', '冷藏'],
  [/\begg(?:s)?\b/i, '鸡蛋', '蛋', '冷藏'],
  [/\bbread\b/i, '面包', '主食', '冷藏'],
  [/\bjuice\b/i, '果汁', '饮料', '门架'],
  [/\btofu\b/i, '豆腐', '豆制品', '冷藏'],
  [/\bsalmon\b/i, '三文鱼', '水产', '变温'],
  [/\bbeef\b/i, '牛肉', '肉类', '变温'],
  [/\bchicken\b/i, '鸡胸肉', '肉类', '变温'],
]

const NOISE_LINE_PREFIX =
  /^(?:配料表?|成分|原料|辅料|食品添加剂|致敏[原物]?|过敏原|营养成分|生产(?:商|者|企业|地址|许可证)|受?委托|产地|地址|电话|服务热线|执行标准|产品标准|许可证编号|sc\d{6,}|贮存条件|保存(?:条件|方法)|食用方法|温馨提示)/i

const DATE_PATTERNS = [
  [/(20\d{2})\s*(?:年|[-/.])\s*(1[0-2]|0?[1-9])\s*(?:月|[-/.])\s*(3[01]|[12]\d|0?[1-9])\s*日?(?!\d)/g, (m) => [m[1], m[2], m[3]]],
  [/(3[01]|[12]\d|0?[1-9])\s*\.\s*(1[0-2]|0?[1-9])\s*\.\s*(20\d{2})(?!\d)/g, (m) => [m[3], m[2], m[1]]],
  [/(3[01]|[12]\d|0?[1-9])\s*[-/]\s*(3[01]|[12]\d|0?[1-9])\s*[-/]\s*(20\d{2})(?!\d)/g, (m) => {
    const a = Number(m[1])
    const b = Number(m[2])
    if (a > 12 && b <= 12) return [m[3], b, a]
    if (b > 12 && a <= 12) return [m[3], a, b]
    return null
  }],
  [/(?<!\d)(20\d{2})(1[0-2]|0[1-9])(3[01]|[12]\d|0[1-9])(?!\d)/g, (m) => [m[1], m[2], m[3]]],
]

const CHINESE_NUMBERS = {
  一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
  十一: 11, 十二: 12, 十五: 15, 十八: 18, 二十四: 24, 三十六: 36,
}

const PRODUCTION_LABEL_SOURCE =
  '(?:生\\s*产\\s*日\\s*期|生\\s*产\\s*批\\s*号|制\\s*造(?:\\s*日\\s*期)?|包\\s*装\\s*日\\s*期|灌\\s*装(?:\\s*日\\s*期)?|产\\s*期|\\bmfg\\b|\\bmfd\\b|\\bprod\\b|manufacture|生\\s*产(?!\\s*(?:商|者|企\\s*业|许\\s*可|地\\s*址)))'
const EXPIRE_LABEL_SOURCE =
  '(?:有\\s*效\\s*期[\\s:：\\-~～(（\\[【]*至|保\\s*质\\s*期[\\s:：\\-~～(（\\[【]*至|过\\s*期\\s*日\\s*期?|到\\s*期\\s*日\\s*期?|失\\s*效\\s*日\\s*期?|截\\s*止\\s*日\\s*期?|此\\s*日\\s*期\\s*前|过\\s*期|\\bexp\\b|\\bexpiry\\b|\\bexpiration\\b|best\\s*before|best\\s*by|use\\s*by|\\bmhd\\b|parasta\\s*ennen)'

const PRODUCTION_LABEL_PATTERN = new RegExp(PRODUCTION_LABEL_SOURCE, 'i')
const EXPIRE_LABEL_PATTERN = new RegExp(EXPIRE_LABEL_SOURCE, 'i')
const PRODUCTION_LABEL_GLOBAL = new RegExp(PRODUCTION_LABEL_SOURCE, 'gi')
const EXPIRE_LABEL_GLOBAL = new RegExp(EXPIRE_LABEL_SOURCE, 'gi')
const REDIRECT_LABEL_FOLLOW_PATTERN =
  /^\s*(?:[）)\]】]\s*)?[:：]?\s*(?:[（(\[【][^）)\]】\n\d]{1,16}[）)\]】]\s*)?[:：]?\s*[（(\[【]?\s*(?:请?\s*见|详\s*见|印\s*于|标\s*注\s*于|见\s*于|位\s*于|在\s*(?:封\s*口|封\s*边|瓶\s*身|瓶\s*盖|瓶\s*底|瓶\s*肩|盒\s*盖|盒\s*底|盒\s*身|包\s*装|外\s*包\s*装|袋\s*身|袋\s*口|罐\s*底|背\s*面|正\s*面|侧\s*面|底\s*部|顶\s*部|喷\s*码|标\s*贴|标\s*签)|see\s+(?:cap|lid|seal|bottom|back|pack|package|bottle|box|side|top))/i
const AMBIGUOUS_LABEL_CONNECTOR_PATTERN =
  /^(?:[\s()（）\[\]【】:：;；/／、，,.。|｜&和与及或\-~～]|[（(\[【][^）)\]】\n\d]{1,16}[）)\]】])+$/

// 按词长降序排列的 484 条中文词库索引
const LEXICON_TOKENS = []
FOOD_LEXICON.forEach((entry) => {
  ;[entry.name, ...(Array.isArray(entry.aliases) ? entry.aliases : [])].forEach((raw) => {
    const token = String(raw || '').trim()
    if (token) LEXICON_TOKENS.push({ token, length: token.length, entry })
  })
})
LEXICON_TOKENS.sort((a, b) => b.length - a.length)

function normalizeLine(item = {}) {
  let text = String(item.text || '')
  try { text = text.normalize('NFKC') } catch (_) {}
  const num = Number(item.confidence)
  return {
    text: text.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160),
    confidence: Number.isFinite(num) ? Math.max(0, Math.min(1, num)) : null,
  }
}

const formatDateParts = (y, m, d) =>
  `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`

function classifyDateKind(text) {
  const s = String(text || '')
  if (PRODUCTION_LABEL_PATTERN.test(s)) return 'production'
  if (EXPIRE_LABEL_PATTERN.test(s)) return 'expire'
  return 'unknown'
}

function findLabelMentions(segment, excludeRedirected = true) {
  const text = String(segment || '')
  const mentions = []
  const collect = (pattern, kind) => {
    pattern.lastIndex = 0
    let m
    while ((m = pattern.exec(text))) {
      const end = m.index + m[0].length
      if (excludeRedirected && REDIRECT_LABEL_FOLLOW_PATTERN.test(text.slice(end))) continue
      mentions.push({ kind, index: m.index, end, text: m[0] })
    }
  }
  collect(PRODUCTION_LABEL_GLOBAL, 'production')
  collect(EXPIRE_LABEL_GLOBAL, 'expire')
  return mentions.sort((a, b) => (a.index - b.index) || (b.end - a.end))
}

function classifyHeaderLineKind(text) {
  if (PRODUCTION_LABEL_PATTERN.test(text) && EXPIRE_LABEL_PATTERN.test(text)) {
    const mentions = findLabelMentions(text, true)
    const kinds = new Set(mentions.map((item) => item.kind))
    return kinds.size === 1 ? mentions[0].kind : 'unknown'
  }
  return classifyDateKind(text)
}

function classifyPrecedingSegment(segment) {
  const mentions = findLabelMentions(segment, true)
  if (!mentions.length) return 'unknown'
  let lastTransition = null
  for (let i = 1; i < mentions.length; i += 1) {
    if (mentions[i - 1].kind !== mentions[i].kind) {
      lastTransition = { earlier: mentions[i - 1], later: mentions[i] }
    }
  }
  if (lastTransition) {
    const between = String(segment || '').slice(lastTransition.earlier.end, lastTransition.later.index)
    if (AMBIGUOUS_LABEL_CONNECTOR_PATTERN.test(between)) return 'unknown'
  }
  return mentions[mentions.length - 1].kind
}

function extractDateMatchesFromLineText(text) {
  const raw = []
  DATE_PATTERNS.forEach(([pattern, toParts]) => {
    pattern.lastIndex = 0
    let m
    while ((m = pattern.exec(text))) {
      const parts = toParts(m)
      if (parts) raw.push({ value: formatDateParts(...parts), index: m.index, end: m.index + m[0].length })
    }
  })
  raw.sort((a, b) => (a.index - b.index) || (b.end - a.end))
  let lastEnd = -1
  return raw.filter((item) => {
    if (item.index < lastEnd) return false
    lastEnd = item.end
    return true
  })
}

function findDateCandidates(lines) {
  const candidates = []
  const seen = new Set()
  let pendingHeaderKind = 'unknown'
  const push = (kind, value, confidence) => {
    const key = `${kind}:${value}`
    if (seen.has(key)) return
    seen.add(key)
    candidates.push({ kind, value, confidence })
  }

  lines.forEach((line) => {
    const dateMatches = extractDateMatchesFromLineText(line.text)
    if (!dateMatches.length) {
      const nextKind = classifyHeaderLineKind(line.text)
      pendingHeaderKind =
        pendingHeaderKind !== 'unknown' && nextKind !== 'unknown' && pendingHeaderKind !== nextKind
          ? 'unknown'
          : nextKind
      return
    }
    const inheritedKind = pendingHeaderKind
    pendingHeaderKind = 'unknown'
    if (PRODUCTION_LABEL_PATTERN.test(line.text) && EXPIRE_LABEL_PATTERN.test(line.text)) {
      let prevEnd = 0
      dateMatches.forEach((match) => {
        const segment = line.text.slice(prevEnd, match.index)
        prevEnd = match.end
        push(classifyPrecedingSegment(segment), match.value, line.confidence)
      })
      return
    }
    const ownKind = classifyDateKind(line.text)
    const effectiveKind = ownKind !== 'unknown' ? ownKind : inheritedKind
    Array.from(new Set(dateMatches.map((m) => m.value))).forEach((v) => push(effectiveKind, v, line.confidence))
  })
  return candidates
}

function toValidShelfLifeDays(rawNum, unit) {
  if (!rawNum) return 0
  const days = unit === '年' ? rawNum * 365 : unit.includes('月') ? rawNum * 30 : rawNum
  return days > 0 && days <= 3650 ? days : 0
}

function findShelfLifeCandidate(lines) {
  for (const line of lines) {
    if (/保\s*质\s*期[\s:：\-~～(（\[【]*至/.test(line.text)) continue
    const numMatch = line.text.match(/保质期\s*(?:[:：为])?\s*(\d{1,4})\s*(个?月|天|日|年)/)
    const numDays = numMatch ? toValidShelfLifeDays(Number(numMatch[1]), numMatch[2]) : 0
    if (numDays) return { value: numDays, confidence: line.confidence }

    const cnMatch = line.text.match(/保质期\s*(?:[:：为])?\s*([一二两三四五六七八九十]{1,3})\s*(个?月|天|日|年)/)
    const cnDays = cnMatch ? toValidShelfLifeDays(CHINESE_NUMBERS[cnMatch[1]], cnMatch[2]) : 0
    if (cnDays) return { value: cnDays, confidence: line.confidence }
  }
  return undefined
}

const isIngredientNoiseLine = (text) =>
  !text || NOISE_LINE_PREFIX.test(text) || /配料\s*[:：]|成分\s*[:：]|致敏/.test(text)

const wrapFoodResult = (name, category, storageLocation, confidence) => ({
  name: { value: name, confidence },
  category: { value: category, confidence },
  storageLocation: { value: storageLocation, confidence },
})

function findFoodCandidate(lines) {
  let best = null
  lines.forEach((line, index) => {
    if (isIngredientNoiseLine(line.text)) return
    for (const item of LEXICON_TOKENS) {
      if (item.length === 1) {
        if (item.token === '蛋' && /蛋白质|蛋白粉|蛋糕|蛋黄派/.test(line.text)) continue
        if (line.text.length > 8 && line.text !== item.token) continue
      }
      if (!line.text.includes(item.token)) continue
      const score = item.length * 20 + (line.text === item.token ? 25 : 0) + Math.max(0, 12 - index * 2)
      if (!best || score > best.score) best = { score, confidence: line.confidence, entry: item.entry }
      break
    }
  })
  if (best) return wrapFoodResult(best.entry.name, best.entry.category, best.entry.storageLocation, best.confidence)

  for (const line of lines) {
    if (isIngredientNoiseLine(line.text)) continue
    const rule = IMPORTED_FOOD_RULES.find(([pattern]) => pattern.test(line.text))
    if (rule) return wrapFoodResult(rule[1], rule[2], rule[3], line.confidence)
  }
  return {}
}

function findQuantityCandidate(lines) {
  for (const line of lines) {
    const m = line.text.match(
      /(?:数量|内装|规格)\s*[:：]?\s*(\d{1,3})\s*(?:个|盒|瓶|袋|包|枚|支|pcs?|pieces?)(?!\s*[×xX*])/i,
    )
    if (m) return { value: m[1], confidence: line.confidence }
  }
  return undefined
}

function extractCandidatePayload(detections = [], options = {}) {
  const lines = (Array.isArray(detections) ? detections : []).map(normalizeLine).filter((l) => l.text)
  const fields = findFoodCandidate(lines)
  const quantity = findQuantityCandidate(lines)
  const shelfLife = findShelfLifeCandidate(lines)
  if (quantity) fields.quantity = quantity
  if (shelfLife) fields.shelfLifeDays = shelfLife

  let dateCandidates = findDateCandidates(lines)
  const hasExplicitExpireLabel = lines.some((l) => EXPIRE_LABEL_PATTERN.test(l.text))
  if (
    shelfLife && !hasExplicitExpireLabel && dateCandidates.length === 1 &&
    dateCandidates[0].kind === 'unknown' && options.today && dateCandidates[0].value <= options.today
  ) {
    dateCandidates = [{ ...dateCandidates[0], kind: 'production' }]
  }

  const confs = lines.map((l) => l.confidence).filter((v) => v !== null)
  return {
    source: 'tencent_general_basic',
    fields,
    dateCandidates,
    providerMeta: {
      lineCount: lines.length,
      averageConfidence: confs.length ? confs.reduce((s, v) => s + v, 0) / confs.length : null,
    },
    requiresConfirmation: true,
    autoWriteAllowed: false,
  }
}

module.exports = {
  extractCandidatePayload,
  findDateCandidates,
  findFoodCandidate,
  findQuantityCandidate,
  findShelfLifeCandidate,
}
