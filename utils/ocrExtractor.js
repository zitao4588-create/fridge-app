const { FOOD_LEXICON } = require('./foodLexicon')

// 进口或英文包装兜底映射，统一对齐现有标准词库名称与分区
const IMPORTED_FOOD_RULES = [
  { pattern: /\bmilk\b/i, name: '鲜牛奶', category: '乳制品', storageLocation: '冷藏', shelfLifeDays: 7 },
  { pattern: /\b(?:yogurt|yoghurt)\b/i, name: '酸奶', category: '乳制品', storageLocation: '冷藏', shelfLifeDays: 14 },
  { pattern: /\bcheese\b/i, name: '奶酪', category: '乳制品', storageLocation: '冷藏', shelfLifeDays: 30 },
  { pattern: /\bbutter\b/i, name: '黄油', category: '乳制品', storageLocation: '冷藏', shelfLifeDays: 60 },
  { pattern: /\begg(?:s)?\b/i, name: '鸡蛋', category: '蛋', storageLocation: '冷藏', shelfLifeDays: 30 },
  { pattern: /\bbread\b/i, name: '面包', category: '主食', storageLocation: '冷藏', shelfLifeDays: 5 },
  { pattern: /\bjuice\b/i, name: '果汁', category: '饮料', storageLocation: '门架', shelfLifeDays: 14 },
  { pattern: /\btofu\b/i, name: '豆腐', category: '豆制品', storageLocation: '冷藏', shelfLifeDays: 3 },
  { pattern: /\bsalmon\b/i, name: '三文鱼', category: '水产', storageLocation: '变温', shelfLifeDays: 2 },
  { pattern: /\bbeef\b/i, name: '牛肉', category: '肉类', storageLocation: '变温', shelfLifeDays: 3 },
  { pattern: /\bchicken\b/i, name: '鸡胸肉', category: '肉类', storageLocation: '变温', shelfLifeDays: 3 },
]

// 过滤配料表、营养表与厂家信息行，避免把「配料：生牛乳、白砂糖」误识别成食材主名称
const NOISE_LINE_PREFIX =
  /^(?:配料表?|成分|原料|辅料|食品添加剂|致敏[原物]?|过敏原|营养成分|生产(?:商|者|企业|地址|许可证)|受?委托|产地|地址|电话|服务热线|执行标准|产品标准|许可证编号|sc\d{6,}|贮存条件|保存(?:条件|方法)|食用方法|温馨提示)/i

const YEAR_FIRST_DATE_PATTERN =
  /(20\d{2})\s*(?:年|[-/.])\s*(1[0-2]|0?[1-9])\s*(?:月|[-/.])\s*(3[01]|[12]\d|0?[1-9])\s*日?(?!\d)/g
const DAY_FIRST_DOT_DATE_PATTERN =
  /(3[01]|[12]\d|0?[1-9])\s*\.\s*(1[0-2]|0?[1-9])\s*\.\s*(20\d{2})(?!\d)/g
const DELIMITED_DATE_PATTERN =
  /(3[01]|[12]\d|0?[1-9])\s*[-/]\s*(3[01]|[12]\d|0?[1-9])\s*[-/]\s*(20\d{2})(?!\d)/g
const COMPACT_DATE_PATTERN =
  /(?<!\d)(20\d{2})(1[0-2]|0[1-9])(3[01]|[12]\d|0[1-9])(?!\d)/g

const CHINESE_NUMBERS = {
  一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
  十一: 11, 十二: 12, 十五: 15, 十八: 18, 二十四: 24, 三十六: 36,
}

// 预构建按词长降序排列的 484 条中文词库索引（长词如「脱脂牛奶」「速冻水饺」优先于短词「奶」「鱼」）
const LEXICON_TOKENS = (() => {
  const list = []
  FOOD_LEXICON.forEach((entry) => {
    const names = [entry.name].concat(Array.isArray(entry.aliases) ? entry.aliases : [])
    names.forEach((token) => {
      const clean = String(token || '').trim()
      if (!clean) return
      list.push({
        token: clean,
        length: clean.length,
        entry,
      })
    })
  })
  return list.sort((a, b) => b.length - a.length)
})()

function normalizeLine(item = {}) {
  let text = String(item.text || '')
  try {
    text = text.normalize('NFKC')
  } catch (error) {
    // 忽略旧环境异常
  }
  return {
    text: text
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 160),
    confidence: Number.isFinite(Number(item.confidence))
      ? Math.max(0, Math.min(1, Number(item.confidence)))
      : null,
  }
}

function formatDateParts(year, month, day) {
  return [
    String(year).padStart(4, '0'),
    String(month).padStart(2, '0'),
    String(day).padStart(2, '0'),
  ].join('-')
}

const PRODUCTION_LABEL_SOURCE =
  '(?:生\\s*产\\s*日\\s*期|生\\s*产\\s*批\\s*号|制\\s*造(?:\\s*日\\s*期)?|包\\s*装\\s*日\\s*期|灌\\s*装(?:\\s*日\\s*期)?|产\\s*期|\\bmfg\\b|\\bmfd\\b|\\bprod\\b|manufacture|生\\s*产(?!\\s*(?:商|者|企\\s*业|许\\s*可|地\\s*址)))'
const EXPIRE_LABEL_SOURCE =
  '(?:有\\s*效\\s*期[\\s:：\\-~～(（\\[【]*至|保\\s*质\\s*期[\\s:：\\-~～(（\\[【]*至|过\\s*期\\s*日\\s*期?|到\\s*期\\s*日\\s*期?|失\\s*效\\s*日\\s*期?|截\\s*止\\s*日\\s*期?|此\\s*日\\s*期\\s*前|过\\s*期|\\bexp\\b|\\bexpiry\\b|\\bexpiration\\b|best\\s*before|best\\s*by|use\\s*by|\\bmhd\\b|parasta\\s*ennen)'

const PRODUCTION_LABEL_PATTERN = new RegExp(PRODUCTION_LABEL_SOURCE, 'i')
const EXPIRE_LABEL_PATTERN = new RegExp(EXPIRE_LABEL_SOURCE, 'i')
const PRODUCTION_LABEL_GLOBAL_PATTERN = new RegExp(PRODUCTION_LABEL_SOURCE, 'gi')
const EXPIRE_LABEL_GLOBAL_PATTERN = new RegExp(EXPIRE_LABEL_SOURCE, 'gi')
const REDIRECT_LABEL_FOLLOW_PATTERN =
  /^\s*(?:[）)\]】]\s*)?[:：]?\s*(?:[（(\[【][^）)\]】\n\d]{1,16}[）)\]】]\s*)?[:：]?\s*[（(\[【]?\s*(?:请?\s*见|详\s*见|印\s*于|标\s*注\s*于|见\s*于|位\s*于|在\s*(?:封\s*口|封\s*边|瓶\s*身|瓶\s*盖|瓶\s*底|瓶\s*肩|盒\s*盖|盒\s*底|盒\s*身|包\s*装|外\s*包\s*装|袋\s*身|袋\s*口|罐\s*底|背\s*面|正\s*面|侧\s*面|底\s*部|顶\s*部|喷\s*码|标\s*贴|标\s*签)|see\s+(?:cap|lid|seal|bottom|back|pack|package|bottle|box|side|top))/i
const AMBIGUOUS_LABEL_CONNECTOR_PATTERN =
  /^(?:[\s()（）\[\]【】:：;；/／、，,.。|｜&和与及或\-~～]|[（(\[【][^）)\]】\n\d]{1,16}[）)\]】])+$/

function classifyDateKind(text) {
  const normalized = String(text || '')
  if (PRODUCTION_LABEL_PATTERN.test(normalized)) {
    return 'production'
  }
  if (EXPIRE_LABEL_PATTERN.test(normalized)) {
    return 'expire'
  }
  return 'unknown'
}

function findLabelMentions(segment, options = {}) {
  const text = String(segment || '')
  const excludeRedirected = options.excludeRedirected !== false
  const mentions = []
  const collect = (pattern, kind) => {
    pattern.lastIndex = 0
    let matched
    while ((matched = pattern.exec(text))) {
      const start = matched.index
      const end = start + matched[0].length
      const after = text.slice(end)
      if (excludeRedirected && REDIRECT_LABEL_FOLLOW_PATTERN.test(after)) {
        continue
      }
      mentions.push({ kind, index: start, end, text: matched[0] })
    }
  }
  collect(PRODUCTION_LABEL_GLOBAL_PATTERN, 'production')
  collect(EXPIRE_LABEL_GLOBAL_PATTERN, 'expire')
  mentions.sort((left, right) => {
    if (left.index !== right.index) return left.index - right.index
    return right.end - left.end
  })
  return mentions
}

function classifyHeaderLineKind(text) {
  const hasProd = PRODUCTION_LABEL_PATTERN.test(text)
  const hasExpire = EXPIRE_LABEL_PATTERN.test(text)
  if (hasProd && hasExpire) {
    const mentions = findLabelMentions(text, { excludeRedirected: true })
    const kinds = new Set(mentions.map((item) => item.kind))
    if (kinds.size === 1) return mentions[0].kind
    return 'unknown'
  }
  return classifyDateKind(text)
}

function classifyPrecedingSegment(segment) {
  const mentions = findLabelMentions(segment, { excludeRedirected: true })
  if (mentions.length === 0) return 'unknown'

  let lastTransition = null
  for (let i = 1; i < mentions.length; i += 1) {
    if (mentions[i - 1].kind !== mentions[i].kind) {
      lastTransition = { earlier: mentions[i - 1], later: mentions[i] }
    }
  }

  if (!lastTransition) {
    return mentions[mentions.length - 1].kind
  }

  const between = String(segment || '').slice(
    lastTransition.earlier.end,
    lastTransition.later.index,
  )
  if (AMBIGUOUS_LABEL_CONNECTOR_PATTERN.test(between)) {
    return 'unknown'
  }
  return mentions[mentions.length - 1].kind
}

function extractDateMatchesFromLineText(text) {
  const raw = []
  let matched

  YEAR_FIRST_DATE_PATTERN.lastIndex = 0
  while ((matched = YEAR_FIRST_DATE_PATTERN.exec(text))) {
    raw.push({
      value: formatDateParts(matched[1], matched[2], matched[3]),
      index: matched.index,
      end: matched.index + matched[0].length,
    })
  }

  DAY_FIRST_DOT_DATE_PATTERN.lastIndex = 0
  while ((matched = DAY_FIRST_DOT_DATE_PATTERN.exec(text))) {
    raw.push({
      value: formatDateParts(matched[3], matched[2], matched[1]),
      index: matched.index,
      end: matched.index + matched[0].length,
    })
  }

  DELIMITED_DATE_PATTERN.lastIndex = 0
  while ((matched = DELIMITED_DATE_PATTERN.exec(text))) {
    const first = Number(matched[1])
    const second = Number(matched[2])
    let month = 0
    let day = 0
    if (first > 12 && second <= 12) {
      day = first
      month = second
    } else if (second > 12 && first <= 12) {
      month = first
      day = second
    }
    if (month && day) {
      raw.push({
        value: formatDateParts(matched[3], month, day),
        index: matched.index,
        end: matched.index + matched[0].length,
      })
    }
  }

  COMPACT_DATE_PATTERN.lastIndex = 0
  while ((matched = COMPACT_DATE_PATTERN.exec(text))) {
    raw.push({
      value: formatDateParts(matched[1], matched[2], matched[3]),
      index: matched.index,
      end: matched.index + matched[0].length,
    })
  }

  raw.sort((left, right) => {
    if (left.index !== right.index) return left.index - right.index
    return right.end - left.end
  })

  const nonOverlapping = []
  let lastEnd = -1
  raw.forEach((item) => {
    if (item.index < lastEnd) return
    lastEnd = item.end
    nonOverlapping.push(item)
  })
  return nonOverlapping
}

function extractDatesFromLineText(text) {
  return Array.from(new Set(extractDateMatchesFromLineText(text).map((item) => item.value)))
}

function findDateCandidates(lines) {
  const candidates = []
  const seen = new Set()
  let pendingHeaderKind = 'unknown'

  const pushCandidate = (kind, value, confidence) => {
    const key = `${kind}:${value}`
    if (seen.has(key)) return
    seen.add(key)
    candidates.push({ kind, value, confidence })
  }

  lines.forEach((line) => {
    const hasProd = PRODUCTION_LABEL_PATTERN.test(line.text)
    const hasExpire = EXPIRE_LABEL_PATTERN.test(line.text)
    const dateMatches = extractDateMatchesFromLineText(line.text)

    if (dateMatches.length === 0) {
      const nextHeaderKind = classifyHeaderLineKind(line.text)
      if (
        pendingHeaderKind !== 'unknown' &&
        nextHeaderKind !== 'unknown' &&
        pendingHeaderKind !== nextHeaderKind
      ) {
        pendingHeaderKind = 'unknown'
      } else {
        pendingHeaderKind = nextHeaderKind
      }
      return
    }

    const inheritedKind = pendingHeaderKind
    pendingHeaderKind = 'unknown'

    // 同一行同时出现生产与到期两类关键词时（无论 1 个还是多个日期）：
    // 不再用整行 classifyDateKind 一刀切，按每个日期前方紧邻片段就近归类并排除「见封口/见瓶身」等指向他处的说明短语；
    // 并列双标签后接两个无中间标签的日期不再凭位置硬猜，统一标 unknown 留给用户点选胶囊确认。
    if (hasProd && hasExpire) {
      let prevEnd = 0
      dateMatches.forEach((match) => {
        const segment = line.text.slice(prevEnd, match.index)
        prevEnd = match.end
        const kind = classifyPrecedingSegment(segment)
        pushCandidate(kind, match.value, line.confidence)
      })
      return
    }

    const ownKind = classifyDateKind(line.text)
    const effectiveKind = ownKind !== 'unknown' ? ownKind : inheritedKind
    const datesInLine = Array.from(new Set(dateMatches.map((item) => item.value)))
    datesInLine.forEach((value) => {
      pushCandidate(effectiveKind, value, line.confidence)
    })
  })

  return candidates
}

function findShelfLifeCandidate(lines) {
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    // 排除「保质期至 / 保质期：至 / 保质期：（至） 2026-12-01」这类具体日期句式
    if (/保\s*质\s*期[\s:：\-~～(（\[【]*至/.test(line.text)) continue

    const numericMatch = line.text.match(
      /保质期\s*(?:[:：为])?\s*(\d{1,4})\s*(个?月|天|日|年)/,
    )
    if (numericMatch) {
      const rawNum = Number(numericMatch[1])
      const unit = numericMatch[2]
      const days = unit === '年' ? rawNum * 365 : unit.includes('月') ? rawNum * 30 : rawNum
      if (days > 0 && days <= 3650) {
        return { value: days, confidence: line.confidence }
      }
    }

    const cnMatch = line.text.match(
      /保质期\s*(?:[:：为])?\s*([一二两三四五六七八九十]{1,3})\s*(个?月|天|日|年)/,
    )
    if (cnMatch && CHINESE_NUMBERS[cnMatch[1]]) {
      const rawNum = CHINESE_NUMBERS[cnMatch[1]]
      const unit = cnMatch[2]
      const days = unit === '年' ? rawNum * 365 : unit.includes('月') ? rawNum * 30 : rawNum
      if (days > 0 && days <= 3650) {
        return { value: days, confidence: line.confidence }
      }
    }
  }
  return undefined
}

function isIngredientNoiseLine(text) {
  if (!text) return true
  if (NOISE_LINE_PREFIX.test(text)) return true
  if (/配料\s*[:：]|成分\s*[:：]|致敏/.test(text)) return true
  return false
}

function findFoodCandidate(lines) {
  let best = null

  lines.forEach((line, index) => {
    if (isIngredientNoiseLine(line.text)) return

    for (let i = 0; i < LEXICON_TOKENS.length; i += 1) {
      const item = LEXICON_TOKENS[i]
      // 单字词（如「葱」「姜」「梨」「蛋」）要求整词或行长较短，避免在广告长句中误命中（如「蛋白质」命中「蛋」）
      if (item.length === 1) {
        if (item.token === '蛋' && /蛋白质|蛋白粉|蛋糕|蛋黄派/.test(line.text)) continue
        if (line.text.length > 8 && line.text !== item.token) continue
      }
      if (line.text.includes(item.token)) {
        const positionBonus = Math.max(0, 12 - index * 2)
        const exactBonus = line.text === item.token ? 25 : 0
        const score = item.length * 20 + exactBonus + positionBonus
        if (!best || score > best.score) {
          best = {
            score,
            confidence: line.confidence,
            entry: item.entry,
          }
        }
        break
      }
    }
  })

  if (best) {
    return {
      name: { value: best.entry.name, confidence: best.confidence },
      category: { value: best.entry.category, confidence: best.confidence },
      storageLocation: { value: best.entry.storageLocation, confidence: best.confidence },
    }
  }

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (isIngredientNoiseLine(line.text)) continue
    const imported = IMPORTED_FOOD_RULES.find((rule) => rule.pattern.test(line.text))
    if (imported) {
      return {
        name: { value: imported.name, confidence: line.confidence },
        category: { value: imported.category, confidence: line.confidence },
        storageLocation: { value: imported.storageLocation, confidence: line.confidence },
      }
    }
  }

  return {}
}

function findQuantityCandidate(lines) {
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const matched = line.text.match(
      /(?:数量|内装|规格)\s*[:：]?\s*(\d{1,3})\s*(?:个|盒|瓶|袋|包|枚|支|pcs?|pieces?)(?!\s*[×xX*])/i,
    )
    if (matched) {
      return {
        value: matched[1],
        confidence: line.confidence,
      }
    }
  }
  return undefined
}

function calculateAverageConfidence(lines) {
  const values = lines
    .map((line) => line.confidence)
    .filter((value) => value !== null)
  if (!values.length) return null
  return values.reduce((sum, value) => sum + value, 0) / values.length
}

function extractCandidatePayload(detections = [], options = {}) {
  const lines = (Array.isArray(detections) ? detections : [])
    .map(normalizeLine)
    .filter((line) => line.text)
  const fields = findFoodCandidate(lines)
  const quantity = findQuantityCandidate(lines)
  const shelfLife = findShelfLifeCandidate(lines)
  if (quantity) fields.quantity = quantity
  if (shelfLife) fields.shelfLifeDays = shelfLife

  let dateCandidates = findDateCandidates(lines)
  const hasExplicitExpireLabel = lines.some((line) => EXPIRE_LABEL_PATTERN.test(line.text))

  // 国内预包装典型组合：包装印有明确「保质期 X天/月」、无任何到期标签干扰且仅喷码了唯一一个不晚于今天的日期时，该喷码即为生产日期
  if (
    shelfLife &&
    !hasExplicitExpireLabel &&
    dateCandidates.length === 1 &&
    dateCandidates[0].kind === 'unknown' &&
    options.today &&
    dateCandidates[0].value <= options.today
  ) {
    dateCandidates = [
      {
        ...dateCandidates[0],
        kind: 'production',
      },
    ]
  }

  return {
    source: 'tencent_general_basic',
    fields,
    dateCandidates,
    providerMeta: {
      lineCount: lines.length,
      averageConfidence: calculateAverageConfidence(lines),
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
