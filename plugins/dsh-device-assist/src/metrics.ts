/**
 * 本机轻量指标（只读业务之上的展示账本）：
 * - AI 研判命中率：无命中记录则为 0
 * - 按日非计划停机小时：供「较昨日」对比
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ensurePrivateDir, writeJsonAtomic } from './util.js'

type MetricsShape = {
  /** 研判闭环命中次数（现场确认根因命中才计入；无记录=0） */
  aiHits: number
  /** 发起研判次数 */
  aiJudges: number
  /** 上海自然日 ymd → 当日厂级非计划停机小时（只升不降） */
  stopHoursByDay: Record<string, number>
}

function metricsPath(dataRoot: string): string {
  return join(dataRoot, 'overview-metrics.json')
}

function empty(): MetricsShape {
  return { aiHits: 0, aiJudges: 0, stopHoursByDay: {} }
}

function load(dataRoot: string): MetricsShape {
  ensurePrivateDir(dataRoot)
  const file = metricsPath(dataRoot)
  if (!existsSync(file)) return empty()
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<MetricsShape>
    return {
      aiHits: Math.max(0, Number(raw.aiHits) || 0),
      aiJudges: Math.max(0, Number(raw.aiJudges) || 0),
      stopHoursByDay:
        raw.stopHoursByDay && typeof raw.stopHoursByDay === 'object'
          ? { ...raw.stopHoursByDay }
          : {},
    }
  } catch {
    return empty()
  }
}

function save(dataRoot: string, m: MetricsShape): void {
  writeJsonAtomic(metricsPath(dataRoot), m)
}

/** 命中率 %：无命中则为 0（含尚未发起研判） */
export function readAiHitRate(dataRoot: string): {
  hitRatePct: number
  hits: number
  judges: number
} {
  const m = load(dataRoot)
  const hits = m.aiHits
  const judges = m.aiJudges
  const hitRatePct =
    hits > 0 && judges > 0 ? Math.round((hits / judges) * 1000) / 10 : 0
  return { hitRatePct, hits, judges }
}

/** 研判发起记账（命中需另记；当前无闭环确认入口时命中保持 0） */
export function recordAiJudge(dataRoot: string): void {
  const m = load(dataRoot)
  m.aiJudges += 1
  save(dataRoot, m)
}

export function recordAiHit(dataRoot: string): void {
  const m = load(dataRoot)
  m.aiHits += 1
  save(dataRoot, m)
}

/** 本机短时采纳凭证：仅允许「刚研判成功」的工单计命中，防空 POST 灌水 */
type PendingRepairHit = { asOf: string; eligible: boolean; at: number }
const PENDING_REPAIR_HIT_TTL_MS = 2 * 60 * 60 * 1000
const pendingRepairHits = new Map<string, PendingRepairHit>()

function prunePendingRepairHits(now = Date.now()): void {
  for (const [k, v] of pendingRepairHits) {
    if (now - v.at > PENDING_REPAIR_HIT_TTL_MS) pendingRepairHits.delete(k)
  }
}

/** 研判成功且有可采纳结论时登记；命中接口必须带同 ticketId+asOf */
export function noteRepairDiagnosePendingHit(
  ticketId: string,
  asOf: string,
  eligible: boolean,
): void {
  const id = String(ticketId || '').trim()
  const stamp = String(asOf || '').trim()
  if (!id || !stamp) return
  prunePendingRepairHits()
  pendingRepairHits.set(id, { asOf: stamp, eligible: !!eligible, at: Date.now() })
}

/**
 * 消费一次采纳：ticketId+asOf 须匹配近期研判且当时有结论。
 * 成功后删除登记，防重复灌水。
 */
export function consumeRepairDiagnoseHit(
  ticketId: string,
  asOf: string,
): { ok: true } | { ok: false; code: string; detail: string } {
  const id = String(ticketId || '').trim()
  const stamp = String(asOf || '').trim()
  if (!id) return { ok: false, code: 'invalid', detail: '缺少 ticketId' }
  if (!stamp) return { ok: false, code: 'invalid', detail: '缺少 asOf' }
  prunePendingRepairHits()
  const row = pendingRepairHits.get(id)
  if (!row) {
    return { ok: false, code: 'not_diagnosed', detail: '请先对本单完成研判后再采纳' }
  }
  if (row.asOf !== stamp) {
    return { ok: false, code: 'stale', detail: '研判结果已过期或已换单，请重新研判后再采纳' }
  }
  if (!row.eligible) {
    return { ok: false, code: 'empty', detail: '当前无可用根因/方案，不能计为命中' }
  }
  pendingRepairHits.delete(id)
  return { ok: true }
}

function shanghaiYmd(d = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d)
}

function yesterdayYmd(today = shanghaiYmd()): string {
  const [y, m, d] = today.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d))
  dt.setUTCDate(dt.getUTCDate() - 1)
  const yy = dt.getUTCFullYear()
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0')
  const dd = String(dt.getUTCDate()).padStart(2, '0')
  return `${yy}-${mm}-${dd}`
}

/**
 * 写入今日厂级非计划小时，返回较昨日差值。
 * - pending：汇总中只抬高不压低，避免 AlarmTime 种子锁死账本
 * - 已定稿：以本次厂级合计覆写，便于 MES 纠正后「较昨日」一致
 */
export function notePlantStopHours(
  dataRoot: string,
  hours: number,
  opts?: { pending?: boolean },
): { yesterdayHours: number | null; deltaHours: number | null } {
  if (!(hours >= 0) || !Number.isFinite(hours)) {
    return { yesterdayHours: null, deltaHours: null }
  }
  const m = load(dataRoot)
  const today = shanghaiYmd()
  const prev = Number(m.stopHoursByDay[today] || 0)
  const next = Number(hours.toFixed(2))
  if (opts?.pending) {
    if (next > prev) m.stopHoursByDay[today] = next
  } else {
    m.stopHoursByDay[today] = next
  }
  // 只保留近 14 天
  const keys = Object.keys(m.stopHoursByDay).sort()
  if (keys.length > 14) {
    for (const k of keys.slice(0, keys.length - 14)) delete m.stopHoursByDay[k]
  }
  save(dataRoot, m)
  const yKey = yesterdayYmd(today)
  const yHours = m.stopHoursByDay[yKey]
  if (yHours == null || !Number.isFinite(Number(yHours))) {
    return { yesterdayHours: null, deltaHours: null }
  }
  const yh = Number(yHours)
  const todayH = Number(m.stopHoursByDay[today] || hours)
  return {
    yesterdayHours: yh,
    deltaHours: Number((todayH - yh).toFixed(2)),
  }
}
