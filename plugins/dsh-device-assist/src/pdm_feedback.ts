/**
 * 预测性维护闭环账本（本机，不写 MES）
 *
 * 口径（有价值版）：
 * - MES 待办 = 当前排程窗实时条数（不进账本累加）
 * - AI 建议 = 仅「加了判断」的条目：维修风险 / 逾期 / 高优先
 * - 闭环统计只围着 AI 建议：采纳 → 命中 / 误报
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ensurePrivateDir, shanghaiIso, writeJsonAtomic } from './util.js'

export type PdmFeedbackOutcome = 'hit' | 'false_alarm'
export type PdmFeedbackTier = 'ai' | 'inventory'

export type PdmFeedbackRow = {
  id: string
  kind: string
  equipmentCode: string
  equipmentName: string
  /** ai=计入闭环建议；inventory=历史误记的 MES 库存，统计时忽略 */
  tier: PdmFeedbackTier
  suggestedAt: string
  adoptedAt: string | null
  outcome: PdmFeedbackOutcome | null
  outcomeAt: string | null
}

export type PdmLoopStats = {
  days: number
  /** 当前窗 MES 待办（实时，非账本） */
  mesOpen: number
  /** 近 N 天 AI 建议条数 */
  suggestions: number
  adopted: number
  hits: number
  falseAlarms: number
  /** 采纳率 %：adopted / suggestions */
  adoptRatePct: number
  /** 命中率 %：hits / adopted（有采纳才算） */
  hitRatePct: number
}

export type PdmFeedbackAction = 'adopt' | 'hit' | 'false_alarm'

export type PdmSuggestCandidate = {
  id: string
  kind?: string
  equipmentCode?: string
  equipmentName?: string
  priority?: string
  windowDays?: number
  overdueDays?: number | null
}

type StoreShape = {
  v: 2
  rows: PdmFeedbackRow[]
}

function storePath(dataRoot: string): string {
  return join(dataRoot, 'pdm-feedback.json')
}

function empty(): StoreShape {
  return { v: 2, rows: [] }
}

/** 是否算「AI 建议」：相对 MES 日历有额外判断价值 */
export function qualifiesAsAiSuggest(it: PdmSuggestCandidate): boolean {
  const kind = String(it.kind || '').trim()
  if (kind === 'repair_risk') return true
  // 保养/点检：仅逾期升优先算 AI；今日到期仍属 MES 日历待办
  const overdue = Number(it.overdueDays)
  if (Number.isFinite(overdue) && overdue > 0) return true
  return false
}

function inferLegacyTier(r: Partial<PdmFeedbackRow>): PdmFeedbackTier {
  // 已走过人工闭环的，一律算 AI（避免改口径后丢掉已采纳/命中）
  if (r.adoptedAt || r.outcome) return 'ai'
  if (r.tier === 'ai' || r.tier === 'inventory') return r.tier
  // 旧账未闭环：只有维修风险视为 AI，其余当库存误记
  return String(r.kind || '').trim() === 'repair_risk' ? 'ai' : 'inventory'
}

function normalizeRow(r: Partial<PdmFeedbackRow>): PdmFeedbackRow {
  const outcome =
    r.outcome === 'hit' || r.outcome === 'false_alarm' ? r.outcome : null
  return {
    id: String(r.id || '').trim(),
    kind: String(r.kind || '').trim(),
    equipmentCode: String(r.equipmentCode || '').trim(),
    equipmentName: String(r.equipmentName || '').trim(),
    tier: inferLegacyTier(r),
    suggestedAt: String(r.suggestedAt || '').trim() || shanghaiIso(),
    adoptedAt: r.adoptedAt ? String(r.adoptedAt) : null,
    outcome,
    outcomeAt: r.outcomeAt ? String(r.outcomeAt) : null,
  }
}

function load(dataRoot: string): StoreShape {
  ensurePrivateDir(dataRoot)
  const file = storePath(dataRoot)
  if (!existsSync(file)) return empty()
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<StoreShape>
    const rows = Array.isArray(raw.rows) ? raw.rows : []
    return {
      v: 2,
      rows: rows
        .filter((r) => r && typeof r === 'object' && String((r as PdmFeedbackRow).id || '').trim())
        .map((r) => normalizeRow(r as Partial<PdmFeedbackRow>)),
    }
  } catch {
    return empty()
  }
}

/** 本机闭环账本上限，防长期采纳/误报无限膨胀 */
const PDM_FEEDBACK_MAX_ROWS = 800

function pruneFeedbackRows(rows: PdmFeedbackRow[]): PdmFeedbackRow[] {
  if (rows.length <= PDM_FEEDBACK_MAX_ROWS) return rows
  const sorted = [...rows].sort((a, b) => {
    const ta = String(a.suggestedAt || a.adoptedAt || a.outcomeAt || '')
    const tb = String(b.suggestedAt || b.adoptedAt || b.outcomeAt || '')
    return ta < tb ? -1 : ta > tb ? 1 : 0
  })
  return sorted.slice(sorted.length - PDM_FEEDBACK_MAX_ROWS)
}

function save(dataRoot: string, store: StoreShape): void {
  writeJsonAtomic(storePath(dataRoot), {
    v: 2,
    rows: pruneFeedbackRows(store.rows),
  })
}

function shanghaiYmd(isoOrDate: string): string {
  const s = String(isoOrDate || '').trim()
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10)
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date())
}

function daysAgoYmd(days: number, from = shanghaiYmd(shanghaiIso())): string {
  const [y, m, d] = from.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d))
  dt.setUTCDate(dt.getUTCDate() - Math.max(0, days))
  const yy = dt.getUTCFullYear()
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0')
  const dd = String(dt.getUTCDate()).padStart(2, '0')
  return `${yy}-${mm}-${dd}`
}

function inWindow(at: string | null | undefined, sinceYmd: string): boolean {
  if (!at) return false
  return shanghaiYmd(at) >= sinceYmd
}

function ratePct(num: number, den: number): number {
  if (!(den > 0) || !(num >= 0)) return 0
  return Math.round((num / den) * 1000) / 10
}

/**
 * 仅记账 AI 建议（维修风险 / 逾期等）。
 * 同 id：若已是 inventory 可升级为 ai；已是 ai 不重复加。
 */
export function notePdmSuggestions(
  dataRoot: string,
  items: PdmSuggestCandidate[],
): number {
  if (!items.length) return 0
  const store = load(dataRoot)
  const byId = new Map(store.rows.map((r) => [r.id, r]))
  let changed = 0
  const now = shanghaiIso()
  for (const it of items) {
    if (!qualifiesAsAiSuggest(it)) continue
    const id = String(it.id || '').trim()
    if (!id) continue
    const existing = byId.get(id)
    if (existing) {
      if (existing.tier === 'inventory') {
        existing.tier = 'ai'
        existing.kind = String(it.kind || existing.kind).trim()
        existing.equipmentCode = String(it.equipmentCode || existing.equipmentCode).trim()
        existing.equipmentName = String(it.equipmentName || existing.equipmentName).trim()
        // 升级当日视为新建议时点，避免旧库存污染「近 30 天」
        existing.suggestedAt = now
        changed += 1
      }
      continue
    }
    const row: PdmFeedbackRow = {
      id,
      kind: String(it.kind || '').trim(),
      equipmentCode: String(it.equipmentCode || '').trim(),
      equipmentName: String(it.equipmentName || '').trim(),
      tier: 'ai',
      suggestedAt: now,
      adoptedAt: null,
      outcome: null,
      outcomeAt: null,
    }
    byId.set(id, row)
    store.rows.push(row)
    changed += 1
  }
  if (changed) save(dataRoot, store)
  return changed
}

export function readPdmLoopStats(
  dataRoot: string,
  days = 30,
  mesOpen = 0,
): PdmLoopStats {
  const d = Math.max(1, Math.min(365, Number(days) || 30))
  const since = daysAgoYmd(d - 1)
  const store = load(dataRoot)
  let suggestions = 0
  let adopted = 0
  let hits = 0
  let falseAlarms = 0
  for (const r of store.rows) {
    if (r.tier !== 'ai') continue
    if (inWindow(r.suggestedAt, since)) suggestions += 1
    if (inWindow(r.adoptedAt, since)) adopted += 1
    if (r.outcome === 'hit' && inWindow(r.outcomeAt, since)) hits += 1
    if (r.outcome === 'false_alarm' && inWindow(r.outcomeAt, since)) falseAlarms += 1
  }
  return {
    days: d,
    mesOpen: Math.max(0, Number(mesOpen) || 0),
    suggestions,
    adopted,
    hits,
    falseAlarms,
    adoptRatePct: ratePct(adopted, suggestions),
    hitRatePct: ratePct(hits, adopted),
  }
}

export function readPdmFeedbackMap(
  dataRoot: string,
): Record<
  string,
  { adopted: boolean; outcome: PdmFeedbackOutcome | null; tier: PdmFeedbackTier }
> {
  const store = load(dataRoot)
  const out: Record<
    string,
    { adopted: boolean; outcome: PdmFeedbackOutcome | null; tier: PdmFeedbackTier }
  > = {}
  for (const r of store.rows) {
    out[r.id] = {
      adopted: Boolean(r.adoptedAt),
      outcome: r.outcome,
      tier: r.tier,
    }
  }
  return out
}

export function readPdmFeedbackRow(dataRoot: string, id: string): PdmFeedbackRow | null {
  const key = String(id || '').trim()
  if (!key) return null
  return load(dataRoot).rows.find((r) => r.id === key) || null
}

/** 闭环回灌：按设备聚合命中/误报，产出门槛增量（样本少不调） */
export type PdmEquipCalibration = {
  equipmentCode: string
  closed: number
  hits: number
  falseAlarms: number
  /** 复发门槛 +N（0~2） */
  recurrenceBump: number
  /** 置信度加减（约 -0.08~+0.05） */
  confidenceDelta: number
  note: string
}

export type ClosedFeedbackSample = {
  equipmentCode: string
  outcome: PdmFeedbackOutcome
  outcomeAt: string | null
}

/**
 * 纯函数：≥2 条已闭环才回灌。
 * 误报率≥60% → bump+1；≥80% 且≥3 条 → bump+2；命中率≥60% 且误报<40% → 置信略抬。
 */
export function calibrateEquipmentsFromOutcomes(
  samples: ClosedFeedbackSample[],
  opts?: { days?: number; nowYmd?: string },
): PdmEquipCalibration[] {
  const days = Math.max(1, Math.min(365, Number(opts?.days) || 30))
  const since = daysAgoYmd(days - 1, opts?.nowYmd)
  type Bag = { hits: number; falseAlarms: number }
  const byCode = new Map<string, Bag>()
  for (const s of samples) {
    const code = String(s.equipmentCode || '').trim()
    if (!code) continue
    if (s.outcome !== 'hit' && s.outcome !== 'false_alarm') continue
    if (!inWindow(s.outcomeAt, since)) continue
    let bag = byCode.get(code)
    if (!bag) {
      bag = { hits: 0, falseAlarms: 0 }
      byCode.set(code, bag)
    }
    if (s.outcome === 'hit') bag.hits += 1
    else bag.falseAlarms += 1
  }
  const out: PdmEquipCalibration[] = []
  for (const [equipmentCode, bag] of byCode) {
    const closed = bag.hits + bag.falseAlarms
    if (closed < 2) continue
    const faRate = bag.falseAlarms / closed
    const hitRate = bag.hits / closed
    let recurrenceBump = 0
    let confidenceDelta = 0
    const notes: string[] = []
    if (faRate >= 0.8 && closed >= 3) {
      recurrenceBump = 2
      confidenceDelta = -0.08
      notes.push(`误报 ${bag.falseAlarms}/${closed}，门槛+2`)
    } else if (faRate >= 0.6) {
      recurrenceBump = 1
      confidenceDelta = -0.08
      notes.push(`误报 ${bag.falseAlarms}/${closed}，门槛+1`)
    }
    if (hitRate >= 0.6 && faRate < 0.4) {
      confidenceDelta = Math.max(confidenceDelta, 0.05)
      notes.push(`命中 ${bag.hits}/${closed}，置信+0.05`)
    }
    if (!recurrenceBump && !confidenceDelta) continue
    out.push({
      equipmentCode,
      closed,
      hits: bag.hits,
      falseAlarms: bag.falseAlarms,
      recurrenceBump,
      confidenceDelta,
      note: notes.join('；'),
    })
  }
  out.sort((a, b) => a.equipmentCode.localeCompare(b.equipmentCode))
  return out
}

export function computePdmLoopCalibration(
  dataRoot: string,
  days = 30,
): Map<string, PdmEquipCalibration> {
  const store = load(dataRoot)
  const samples: ClosedFeedbackSample[] = store.rows
    .filter((r) => r.tier === 'ai' && r.outcome)
    .map((r) => ({
      equipmentCode: r.equipmentCode,
      outcome: r.outcome as PdmFeedbackOutcome,
      outcomeAt: r.outcomeAt,
    }))
  const list = calibrateEquipmentsFromOutcomes(samples, { days })
  return new Map(list.map((c) => [c.equipmentCode, c]))
}

export type ApplyPdmFeedbackResult =
  | { ok: true; row: PdmFeedbackRow; stats: PdmLoopStats }
  | { ok: false; code: string; detail: string }

/** 现场闭环：采纳 / 命中 / 误报（终态不可改）；采纳即升为 AI 档 */
export function applyPdmFeedback(
  dataRoot: string,
  input: {
    id: string
    action: PdmFeedbackAction
    kind?: string
    equipmentCode?: string
    equipmentName?: string
    /** 可选：打开时的实时 MES 待办，写回 stats */
    mesOpen?: number
  },
): ApplyPdmFeedbackResult {
  const id = String(input.id || '').trim()
  const action = input.action
  if (!id) return { ok: false, code: 'invalid', detail: '缺少排程条目 id' }
  if (action !== 'adopt' && action !== 'hit' && action !== 'false_alarm') {
    return { ok: false, code: 'invalid', detail: 'action 须为 adopt | hit | false_alarm' }
  }

  const store = load(dataRoot)
  const row = store.rows.find((r) => r.id === id) || null
  const now = shanghaiIso()
  const mesOpen = input.mesOpen

  // 禁止客户端凭空造 AI 建议行再灌命中；须先经排程 notePdmSuggestions 落账
  if (!row) {
    return {
      ok: false,
      code: 'not_suggested',
      detail: '请先刷新排程产生建议后再标注',
    }
  }

  if (action === 'adopt') {
    if (row.adoptedAt) {
      return { ok: false, code: 'already_adopted', detail: '本条已采纳，勿重复计入' }
    }
    row.adoptedAt = now
    row.tier = 'ai'
    // 元数据以账本/排程为准，禁止客户端改写设备编码污染校准
    save(dataRoot, store)
    return {
      ok: true,
      row: { ...row },
      stats: readPdmLoopStats(dataRoot, 30, mesOpen),
    }
  }

  if (!row.adoptedAt) {
    return { ok: false, code: 'not_adopted', detail: '请先点「采纳建议」，再标命中或误报' }
  }
  if (row.outcome) {
    return {
      ok: false,
      code: 'already_closed',
      detail: row.outcome === 'hit' ? '本条已确认命中' : '本条已标为误报',
    }
  }
  row.outcome = action === 'hit' ? 'hit' : 'false_alarm'
  row.outcomeAt = now
  row.tier = 'ai'
  save(dataRoot, store)
  return {
    ok: true,
    row: { ...row },
    stats: readPdmLoopStats(dataRoot, 30, mesOpen),
  }
}
