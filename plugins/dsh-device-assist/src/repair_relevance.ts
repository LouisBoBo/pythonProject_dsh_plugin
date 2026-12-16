/**
 * 故障描述 ↔ 知识库根因/方案 相关性门禁。
 * 禁止把与本单描述无关的机械处置当「解决方案」甩给现场。
 */

const PROCESS_ONLY_RE =
  /^(重复开单|重复报修|重复提单|误开|错开|错单|测试单|空单|催单|补单|已修好|已修复|无故障|正常|取消报修|误报)$/

const PROCESS_HINT_RE =
  /重复开单|重复报修|误开单|错开单|测试单|空单|催单|补单|无故障现象|已修好|误报/

const STOP = new Set([
  '导致',
  '造成',
  '进行',
  '检查',
  '如果',
  '以及',
  '或者',
  '然后',
  '可以',
  '需要',
  '出现',
  '故障',
  '设备',
  '问题',
  '异常',
  '情况',
  '无法',
  '已经',
  '严重',
  '综合',
  '分析',
  '建议',
  '更换',
  '维修',
  '处理',
  '复位',
  '测试',
  '确认',
  '本单',
  '当前',
  '返回',
  '相关',
  '无关',
])

function bigrams(s: string): Set<string> {
  const t = String(s || '')
    .toLowerCase()
    .replace(/\s+/g, '')
  const out = new Set<string>()
  if (t.length < 2) {
    if (t) out.add(t)
    return out
  }
  for (let i = 0; i < t.length - 1; i++) out.add(t.slice(i, i + 2))
  return out
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0
  let inter = 0
  for (const x of a) if (b.has(x)) inter++
  return inter / (a.size + b.size - inter)
}

/** 抽 2～6 字中文词块 + 字母数字串，去掉停用 */
export function meaningfulTokens(text: string): Set<string> {
  const s = String(text || '')
  const out = new Set<string>()
  const cjk = s.match(/[\u4e00-\u9fff]{2,6}/g) || []
  for (const w of cjk) {
    if (!STOP.has(w)) out.add(w)
    if (w.length >= 4) {
      for (let i = 0; i <= w.length - 2; i++) {
        const sub = w.slice(i, i + 2)
        if (!STOP.has(sub)) out.add(sub)
      }
    }
  }
  const alnum = s.toLowerCase().match(/[a-z0-9]{2,}/g) || []
  for (const w of alnum) out.add(w)
  return out
}

function tokenOverlap(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0
  let inter = 0
  for (const x of a) if (b.has(x)) inter++
  return inter / Math.min(a.size, b.size)
}

/** 0～1：描述与候选文本相关度 */
export function overlapScore(query: string, candidate: string): number {
  const q = String(query || '').trim()
  const c = String(candidate || '').trim()
  if (!q || !c) return 0
  if (c.includes(q) || q.includes(c)) return 1
  const bj = jaccard(bigrams(q), bigrams(c))
  const tj = tokenOverlap(meaningfulTokens(q), meaningfulTokens(c))
  return Number(Math.max(bj, tj * 0.85, (bj + tj) / 2).toFixed(4))
}

/** 描述偏流程/台账，不是可修的设备故障现象 */
export function isProcessOnlyFaultDesc(faultDesc: string): boolean {
  const t = String(faultDesc || '').trim()
  if (!t) return false
  if (PROCESS_ONLY_RE.test(t)) return true
  if (t.length <= 8 && PROCESS_HINT_RE.test(t)) return true
  return false
}

/**
 * 知识库「未命中 / 不能判定」元话术——不是根因，禁止写入根因排序。
 * 例：知识库中没有…记录、不能直接用于判定、暂无排查步骤。
 */
export function isKbNoHitMeta(line: string): boolean {
  const t = String(line || '').trim()
  if (!t) return true
  if (/知识库中没有|知识库暂无|知识库没有|知识库无/.test(t)) return true
  if (/没有.{0,24}(对应|直接)?(的)?(故障)?记录/.test(t)) return true
  if (/未找到.{0,20}(记录|知识|条目|方案)/.test(t)) return true
  if (/无.{0,8}(相关|对应|针对).{0,24}(知识|记录|条目|方案|步骤)/.test(t)) return true
  if (/暂无.{0,30}(步骤|方案|记录|条目|知识)/.test(t)) return true
  if (/不能直接用于(判定|判断|诊断)/.test(t)) return true
  if (/无法(据此)?(判定|判断|诊断)/.test(t)) return true
  if (/仅供参考.?不能/.test(t)) return true
  return false
}

/** 非可施工步骤：空话、安全提示、声明无步骤等，禁止写入解决方案 */
export function isNonActionableSolution(line: string): boolean {
  const t = String(line || '').trim()
  if (!t) return true
  if (isKbNoHitMeta(t)) return true
  if (/^安全提示/.test(t)) return true
  if (/涉及.{0,16}风险/.test(t) && !/(更换|检修|紧固|清洗|润滑|更换|复位)/.test(t)) {
    return true
  }
  if (/需停机泄压后处理/.test(t) && t.length < 40) return true
  return false
}

export type KbRelevanceAssessment = {
  keepAnalysis: string[]
  keepSolutions: string[]
  relevance: number
  rejected: boolean
  reason: string
}

const MIN_LINE = 0.06
const MIN_KEEP = 0.08

/**
 * 评估知识库分析/方案是否真能对上本单故障描述。
 * - 「没有相关知识」类元话术 → 视为未命中，不进根因/方案
 * - 相关度过低 → 全部丢弃
 */
export function assessKbAgainstFault(
  faultDesc: string,
  analysisLines: string[],
  solutionLines: string[],
): KbRelevanceAssessment {
  const desc = String(faultDesc || '').trim()
  if (!desc) {
    return {
      keepAnalysis: [],
      keepSolutions: [],
      relevance: 0,
      rejected: true,
      reason: 'empty_fault_desc',
    }
  }

  if (isProcessOnlyFaultDesc(desc)) {
    return {
      keepAnalysis: [],
      keepSolutions: [],
      relevance: 0,
      rejected: true,
      reason: 'process_only_desc',
    }
  }

  const rawA = analysisLines.map((l) => String(l || '').trim()).filter(Boolean)
  const rawS = solutionLines.map((l) => String(l || '').trim()).filter(Boolean)
  const substantiveA = rawA.filter((l) => !isKbNoHitMeta(l))
  const substantiveS = rawS.filter((l) => !isNonActionableSolution(l))

  // 全文都是「没有记录 / 不能判定 / 暂无步骤」→ 知识库未命中
  if (!substantiveA.length && !substantiveS.length) {
    return {
      keepAnalysis: [],
      keepSolutions: [],
      relevance: 0,
      rejected: true,
      reason: 'kb_no_hit',
    }
  }

  const scoredA = substantiveA
    .map((line) => ({ line, score: overlapScore(desc, line) }))
    .filter((x) => x.score >= MIN_LINE)

  const best = Math.max(
    0,
    ...scoredA.map((x) => x.score),
    ...substantiveA.map((l) => overlapScore(desc, l)),
    ...substantiveS.map((l) => overlapScore(desc, l)),
  )

  const keepAnalysis = scoredA.filter((x) => x.score >= MIN_KEEP).map((x) => x.line)

  /**
   * 方案挂靠规则（写死）：
   * 1) 与故障描述直接相关；或
   * 2) 与已采纳根因相关（短描述如「输送不转」对不上「检查联轴器」，但根因写了联轴器则方案应保留）
   * 禁止因字面重合低把可施工步骤整批丢掉。
   */
  const keepSolutions = substantiveS.filter((line) => {
    if (overlapScore(desc, line) >= MIN_KEEP) return true
    if (!keepAnalysis.length) return false
    return keepAnalysis.some((a) => overlapScore(a, line) >= 0.1)
  })

  if (!keepAnalysis.length && !keepSolutions.length) {
    const mostlyMeta =
      rawA.length > 0 && substantiveA.length / Math.max(1, rawA.length) < 0.34
    return {
      keepAnalysis: [],
      keepSolutions: [],
      relevance: best,
      rejected: true,
      reason: mostlyMeta ? 'kb_no_hit' : best > 0 ? 'low_relevance' : 'no_overlap',
    }
  }

  // 仅有方案、无根因：方案必须直接贴描述，避免无分析时硬塞换件步骤
  if (!keepAnalysis.length && keepSolutions.length) {
    const tied = keepSolutions.filter((s) => overlapScore(desc, s) >= 0.12)
    if (!tied.length) {
      return {
        keepAnalysis: [],
        keepSolutions: [],
        relevance: best,
        rejected: true,
        reason: 'solution_not_tied_to_desc',
      }
    }
    return {
      keepAnalysis: [],
      keepSolutions: tied,
      relevance: Math.max(...tied.map((s) => overlapScore(desc, s))),
      rejected: false,
      reason: 'ok',
    }
  }

  return {
    keepAnalysis,
    keepSolutions,
    relevance: best,
    rejected: false,
    reason: 'ok',
  }
}

/** 历史旁证：描述重合不够则不得升格为根因 */
export function historyDescRelevant(
  currentDesc: string,
  otherDesc: string,
  min = 0.12,
): boolean {
  return overlapScore(currentDesc, otherDesc) >= min
}
