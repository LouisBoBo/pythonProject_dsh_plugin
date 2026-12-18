/**
 * 问数确定性执行器：不调用任何 LLM，只按校验后的 AskQueryPlan 取数/过滤/聚合。
 * 取数优先级：mes_erp 只读缓存（mesGetPdmContext）→ 同源函数（listPdmSchedule /
 * repair_tickets 时间窗查询）；所有 MES 请求经 mes_http 只读门禁。
 * AskSource 可注入，供 self-test 脱离真机验证。
 */
import { normalizeMaintTaskRows } from './adapters/mes_maintain.js'
import {
  DOWNTIME_DAILY_MAX_DAYS,
  queryEapDailyUnplannedStop,
  type DailyUnplannedResult,
} from './adapters/mes_downtime_daily.js'
import {
  mesGetPdmContext,
  mesStopHoursState,
  normalizeMesStatus,
  type MesPdmContext,
  type StopParts,
} from './adapters/mes_erp.js'
import {
  ASK_DIM_LABELS,
  ASK_KIND_LABELS,
  ASK_LIMITS,
  ASK_PDM_WINDOW_LABELS,
  ASK_PRIORITY_LABELS,
  ASK_WINDOW_LABELS,
  getAskMetric,
  resolveAskTimeRange,
} from './ask_catalog.js'
import {
  computeInspectWindow,
  computeMaintainWindow,
  listPdmSchedule,
} from './pdm_schedule.js'
import {
  queryRepairTicketsRange,
  type RepairRangeResult,
} from './repair_tickets.js'
import type {
  AskColumn,
  AskDimension,
  AskErrorCode,
  AskEvidence,
  AskFilters,
  AskQueryPlan,
  AskTime,
  MaintTaskRow,
  PdmScheduleItem,
} from './types.js'

export type AskSource = {
  mode: 'mes' | 'injected'
  now: Date
  getContext: () => Promise<MesPdmContext>
  stopHours: () => { pending: boolean; source: string }
  listPdmItems: () => Promise<{ items: PdmScheduleItem[]; total: number }>
  queryRepairs: (from: string, to: string) => Promise<RepairRangeResult>
  queryDowntimeDaily: (from: string, to: string) => Promise<DailyUnplannedResult>
}

export class AskExecError extends Error {
  code: AskErrorCode
  hint?: string
  constructor(code: AskErrorCode, message: string, hint?: string) {
    super(message)
    this.code = code
    this.hint = hint
  }
}

/** 问数默认数据源：复用 plugin 既有只读缓存与适配，不新增任何 MES 接口 */
export function createMesAskSource(): AskSource {
  return {
    mode: 'mes',
    now: new Date(),
    getContext: () => mesGetPdmContext(),
    stopHours: () => {
      const st = mesStopHoursState()
      return { pending: st.pending, source: st.source }
    },
    listPdmItems: async () => {
      const res = await listPdmSchedule({ maxWindowDays: 7, page: 1, pageSize: 500 })
      return { items: res.items, total: res.total }
    },
    queryRepairs: (from, to) =>
      queryRepairTicketsRange({
        from,
        to,
        pageSize: 100,
        maxPages: 3,
      }),
    queryDowntimeDaily: (from, to) => queryEapDailyUnplannedStop({ from, to }),
  }
}

type AskFact = {
  dims: Partial<Record<AskDimension, string>>
  /** 自由文本过滤（车间/设备/故障/模板）匹配用，小写命中 */
  matchText?: Partial<Record<AskDimension, string>>
  equipName?: string
  value: number
  ref: string
  title: string
  snippet: string
}

type MetricFacts = {
  facts: AskFact[]
  gaps: string[]
  agg: 'sum' | 'avg'
  freshness: { cached: boolean; ageSec: number; pending?: boolean }
  time: AskTime | null
  timeRange: { from: string; to: string; label: string; days: number } | null
  extraEvidence?: AskEvidence[]
}

export type AskExecResult = {
  metricId: string
  metricLabel: string
  calibre: string
  sourceLabel: string
  endpoints: string[]
  unit: string
  valueLabel: string
  understood: string
  timeLabel: string | null
  columns: AskColumn[]
  rows: Array<Record<string, string | number | null>>
  totals: Record<string, number>
  evidence: AskEvidence[]
  gaps: string[]
  chartHint: 'kpi' | 'bar' | 'pie' | 'line' | 'table'
  kpi: { value: number; label: string; unit: string } | null
  /** 被 limit 截断前的分组数（未分组=1；空结果=0） */
  totalGroups: number
  freshness: { cached: boolean; ageSec: number; pending?: boolean }
}

function round2(n: number): number {
  return Math.round((Number.isFinite(n) ? n : 0) * 100) / 100
}

function partsSum(p: StopParts): number {
  return Math.max(0, p.stop) + Math.max(0, p.offline) + Math.max(0, p.alarm)
}

function shanghaiYmd(now: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now)
}

function baseFreshness(ctx: MesPdmContext, source: AskSource): { cached: boolean; ageSec: number } {
  const nowMs = source.now.getTime()
  const at = Number(ctx.cacheAt || 0)
  const ageSec = at > 0 ? Math.max(0, Math.round((nowMs - at) / 1000)) : 0
  return { cached: at > 0 ? ageSec <= 90 : true, ageSec }
}

function deviceLine(ctx: MesPdmContext, code: string, fallback = '未知车间'): string {
  return ctx.byCode.get(code)?.line || fallback
}

function deviceName(ctx: MesPdmContext, code: string, fallback = ''): string {
  return ctx.byCode.get(code)?.name || fallback || code
}

function repairClosed(statusName: string): boolean {
  return /关闭|完成|已完成|CLOSED|DONE|作废|取消/i.test(String(statusName || ''))
}

async function buildFactsForMetric(
  metricId: string,
  plan: AskQueryPlan,
  ctx: MesPdmContext,
  source: AskSource,
): Promise<MetricFacts> {
  const fresh = baseFreshness(ctx, source)
  const today = shanghaiYmd(source.now)

  if (metricId === 'device_count') {
    const ledger = Array.isArray(ctx.ledgerDevices) && ctx.ledgerDevices.length
      ? ctx.ledgerDevices
      : ctx.devices.filter((d) => d.line !== '待保养')
    const gaps: string[] = []
    if (!(Array.isArray(ctx.ledgerDevices) && ctx.ledgerDevices.length)) {
      gaps.push('设备台账缓存缺失，按缓存设备去重计数（口径可能含联机补充设备）')
    }
    const facts: AskFact[] = []
    const seen = new Set<string>()
    for (const d of ledger) {
      const code = d.assetCode || d.mesCode || d.id
      if (!code || seen.has(code)) continue
      seen.add(code)
      const line = d.line || '未分区'
      facts.push({
        dims: { workshop: line, equipment: code },
        matchText: { workshop: line, equipment: `${code} ${d.name || ''}` },
        equipName: d.name || code,
        value: 1,
        ref: code,
        title: d.name || code,
        snippet: `设备台账 · ${line} · ${d.name || code}`,
      })
    }
    if (!facts.length) gaps.push('设备台账为空或未取到设备')
    return { facts, gaps, agg: 'sum', freshness: fresh, time: null, timeRange: null }
  }

  if (metricId === 'device_status_current') {
    const gaps: string[] = []
    const facts: AskFact[] = []
    for (const [code, ov] of ctx.live) {
      const label = normalizeMesStatus(ov.status).label
      const d = ctx.byCode.get(code)
      const line = d?.line || '未分区'
      const name = d?.name || code
      facts.push({
        dims: { workshop: line, status: label, equipment: code },
        matchText: { workshop: line, equipment: `${code} ${name}` },
        equipName: name,
        value: 1,
        ref: code,
        title: name,
        snippet: `${code} · ${line} · 当前状态 ${label}`,
      })
    }
    const ledgerCount = (ctx.ledgerDevices || []).length
    if (ledgerCount > ctx.live.size) {
      gaps.push(
        `当前状态仅覆盖成型/钻孔联机设备（CX/ZK）：联机 ${ctx.live.size} 台，台账其余 ${ledgerCount - ctx.live.size} 台无实时状态`,
      )
    }
    if (!ctx.live.size) gaps.push('MONITOR 未返回联机设备状态')
    return { facts, gaps, agg: 'sum', freshness: fresh, time: null, timeRange: null }
  }

  if (metricId === 'device_oee_current' || metricId === 'workshop_oee_current') {
    const gaps: string[] = []
    const facts: AskFact[] = []
    let missingOee = 0
    for (const [code, ov] of ctx.live) {
      const raw = Number(ov.oee)
      if (!Number.isFinite(raw)) {
        missingOee += 1
        continue
      }
      const pct = round2(Math.max(0, Math.min(1, raw)) * 100)
      const d = ctx.byCode.get(code)
      const line = d?.line || '未分区'
      const name = d?.name || code
      facts.push({
        dims: { workshop: line, equipment: code },
        matchText: { workshop: line, equipment: `${code} ${name}` },
        equipName: name,
        value: pct,
        ref: code,
        title: name,
        snippet: `${code} · ${line} · 实时 OEE ${pct}%`,
      })
    }
    if (missingOee > 0) gaps.push(`${missingOee} 台联机设备缺 COEE，未计入 OEE 均值分母`)
    if (!ctx.live.size) gaps.push('MONITOR 未返回联机设备 OEE（非联机车间无实时 OEE）')
    return { facts, gaps, agg: 'avg', freshness: fresh, time: null, timeRange: null }
  }

  if (metricId === 'downtime_today_nonplan') {
    const gaps: string[] = []
    const facts: AskFact[] = []
    let deviceCount = 0
    for (const [code, ent] of ctx.stopByCode) {
      // 与总览 unplannedStopHours 同口径：只统计联机覆盖设备
      if (!ctx.live.has(code)) continue
      const parts: StopParts = ent.parts || { stop: 0, offline: 0, alarm: 0 }
      const totalSec = Math.max(0, Number(ent.seconds) || partsSum(parts))
      if (totalSec <= 0) continue
      deviceCount += 1
      const d = ctx.byCode.get(code)
      const line = ent.line || d?.line || '未分区'
      const name = d?.name || code
      const totalHours = round2(totalSec / 3600)
      const open = ctx.repairOpenByCode.get(code)
      const slices: Array<{ reason: string; sec: number }> = []
      if (open) {
        slices.push({ reason: '维修中', sec: totalSec })
      } else {
        const off = Math.max(0, parts.offline || 0)
        const alm = Math.max(0, parts.alarm || 0)
        const stop = Math.max(0, totalSec - off - alm)
        if (off > 0) slices.push({ reason: '离线', sec: off })
        if (alm > 0) slices.push({ reason: '报警', sec: alm })
        if (stop > 0) slices.push({ reason: '其他停机', sec: stop })
      }
      // 每台设备各原因小时数相加必须等于该设备总小时（与总览对账），末段吸收四舍五入差
      const hoursList = slices.map((s) => round2(s.sec / 3600))
      if (hoursList.length) {
        const diff = round2(totalHours - hoursList.reduce((a, b) => a + b, 0))
        if (diff !== 0) hoursList[hoursList.length - 1] = round2(hoursList[hoursList.length - 1] + diff)
      }
      slices.forEach((s, idx) => {
        const hours = hoursList[idx]
        if (hours <= 0) return
        const meta = open ? `开修单：${open.errorName || '未填故障类型'}（${open.statusName || 'open'}）` : ''
        facts.push({
          dims: { workshop: line, equipment: code, reason: s.reason },
          matchText: { workshop: line, equipment: `${code} ${name}` },
          equipName: name,
          value: hours,
          ref: code,
          title: `${name} · ${s.reason}`,
          snippet: `${code} · 今日非计划停机 ${totalHours}h · 原因 ${s.reason}${meta ? ` · ${meta}` : ''}`,
        })
      })
    }
    const st = source.stopHours()
    const pending = !!(ctx.stopHoursPending || st.pending)
    if (pending) {
      gaps.push('停机汇总仍在补全中（先按 MONITOR AlarmTime，数值只升不降，稍后可与总览对齐）')
    }
    if (!deviceCount) {
      gaps.push('今日暂无已记录的非计划停机（或联机停机汇总尚未完成）')
    }
    if (st.source === 'monitor.alarm' && deviceCount > 0) {
      gaps.push('停机来源为 MONITOR AlarmTime（EAP_RECORD 轨迹汇总尚未完成）')
    }
    return {
      facts,
      gaps,
      agg: 'sum',
      freshness: { ...fresh, pending },
      time: { preset: 'today' },
      timeRange: resolveAskTimeRange({ preset: 'today' }, source.now),
    }
  }

  if (metricId === 'downtime_daily_nonplan') {
    const metric = getAskMetric(metricId)!
    const time = plan.time || metric.defaultTime || { preset: 'last10d' as const }
    const range = resolveAskTimeRange(time, source.now)
    if (!Number.isFinite(range.days) || range.days < 1) {
      throw new AskExecError('invalid_plan', '按日停机需要合法时间窗')
    }
    if (range.days > DOWNTIME_DAILY_MAX_DAYS) {
      throw new AskExecError(
        'over_limit',
        `按日非计划停机最长 ${DOWNTIME_DAILY_MAX_DAYS} 天，当前 ${range.days} 天`,
        '请改用近 10 天或更短自定义窗口',
      )
    }
    const daily = await source.queryDowntimeDaily(range.from, range.to)
    const facts: AskFact[] = []
    for (const row of daily.rows) {
      if (row.hours <= 0) continue
      facts.push({
        dims: { date: row.date, workshop: row.workshop, equipment: row.equipment },
        matchText: { workshop: row.workshop, equipment: row.equipment },
        equipName: row.equipment,
        value: row.hours,
        ref: `${row.date}:${row.equipment}`,
        title: `${row.equipment} · ${row.date}`,
        snippet: `${row.date} · ${row.equipment} · 非计划 ${row.hours}h（EAP_RECORD）`,
      })
    }
    const gaps = [...daily.gaps]
    // 有据日数 < 窗口日数时，结论侧已有 gaps；此处不再补 0 行
    return {
      facts,
      gaps,
      agg: 'sum',
      freshness: { cached: false, ageSec: 0 },
      time,
      timeRange: range,
      extraEvidence: daily.endpoints.slice(0, 2).map((p, i) => ({
        ref: `eap-daily-${i}`,
        title: 'EAP_RECORD 按日停机',
        snippet: p,
      })),
    }
  }

  if (metricId === 'repair_count' || metricId === 'repair_open_count') {
    const metric = getAskMetric(metricId)!
    const time = plan.time || metric.defaultTime || { preset: 'last7d' as const }
    const range = resolveAskTimeRange(time, source.now)
    if (!Number.isFinite(range.days) || range.days > ASK_LIMITS.historyMaxDays) {
      throw new AskExecError(
        'over_limit',
        `时间跨度 ${range.days} 天超过上限 ${ASK_LIMITS.historyMaxDays} 天`,
        '请缩小时间窗（如近 7 天 / 近 30 天）',
      )
    }
    const res = await source.queryRepairs(range.from, range.to)
    const gaps: string[] = []
    const items = metricId === 'repair_open_count'
      ? res.items.filter((t) => !t.endAt && !repairClosed(t.statusName))
      : res.items
    const facts: AskFact[] = []
    const seen = new Set<string>()
    for (const t of items) {
      if (seen.has(t.id)) continue
      seen.add(t.id)
      const code = t.equipmentCode
      const line = t.workshop || deviceLine(ctx, code)
      const fault = t.faultName || t.faultCode || '未填故障类型'
      const applyDate = String(t.applyAt || '').slice(0, 10)
      const normal = !t.urgent
      facts.push({
        dims: {
          workshop: line,
          equipment: code,
          status: t.statusName || '未知',
          fault,
          urgent: normal ? 'no' : 'yes',
          date: applyDate,
        },
        matchText: {
          workshop: line,
          equipment: `${code} ${t.equipmentName || ''}`,
          fault: `${fault} ${t.faultCode || ''}`,
        },
        equipName: t.equipmentName || code,
        value: 1,
        ref: t.repairCode,
        title: `${t.equipmentName || code} · ${fault}`,
        snippet: `${t.repairCode} · ${t.statusName || '未知状态'} · 报修 ${t.applyAt || '—'}`,
      })
    }
    if (res.truncated) {
      gaps.push(
        `维修单查询已截断：MES 共 ${res.totalRows || `≥${res.rowsFetched}`} 行，仅取回 ${res.rowsFetched} 行（上限 ${ASK_LIMITS.repairRowCap} 条）；当前计数为已取样本量，非全量`,
      )
    }
    if (!items.length) gaps.push(`${range.label}内无${metricId === 'repair_open_count' ? '未闭环' : ''}维修单数据`)
    return {
      facts,
      gaps,
      agg: 'sum',
      freshness: { cached: false, ageSec: 0 },
      time,
      timeRange: range,
    }
  }

  if (metricId === 'maintain_pending_count' || metricId === 'inspect_pending_count') {
    const kind = metricId === 'maintain_pending_count' ? 'maintain' : 'inspect'
    const rawRows = kind === 'maintain' ? ctx.maintRaw || [] : ctx.inspRaw || []
    const tasks: MaintTaskRow[] = normalizeMaintTaskRows(rawRows, kind)
    const gaps: string[] = []
    const facts: AskFact[] = []
    let undated = 0
    let outOfWindow = 0
    for (const task of tasks) {
      const win = kind === 'inspect'
        ? computeInspectWindow(task.dueRaw, today)
        : computeMaintainWindow(task.dueRaw, today)
      if (!win.inPrimary) {
        outOfWindow += 1
        continue
      }
      let bucket = 'undated'
      if (win.dueAt) {
        if ((win.overdueDays || 0) > 0) bucket = 'overdue'
        else if (win.windowDays === 0) bucket = 'today'
        else if (win.windowDays <= 3) bucket = 'within3d'
        else bucket = 'within7d'
      } else {
        undated += 1
      }
      const code = task.equipmentCode
      const line = deviceLine(ctx, code, task.workshop || '未知车间')
      const name = task.equipmentName || deviceName(ctx, code)
      const template = task.templateName || task.templateNo || '未命名模板'
      facts.push({
        dims: { workshop: line, equipment: code, window: bucket, template },
        matchText: {
          workshop: line,
          equipment: `${code} ${name}`,
          template: `${task.templateName || ''} ${task.templateNo || ''}`,
        },
        equipName: name,
        value: 1,
        ref: task.taskId,
        title: `${name} · ${template}`,
        snippet: task.snippet || `任务 ${task.taskId} · ${template}`,
      })
    }
    if (rawRows.length >= ASK_LIMITS.pendingRowCap) {
      gaps.push(`待办任务原始返回达到 ${ASK_LIMITS.pendingRowCap} 行上限，可能仍有未取回任务（截断）`)
    }
    if (undated > 0) {
      gaps.push(`其中 ${undated} 条任务缺到期日期，归「无日期」并保持默认窗口，未猜 dueAt`)
    }
    if (outOfWindow > 0) {
      gaps.push(`另有 ${outOfWindow} 条任务超出 7 日主表，未计入（与预测性维护页口径一致）`)
    }
    if (!tasks.length) {
      gaps.push(kind === 'inspect' ? '当前无待点检任务' : '当前无待保养任务')
    }
    return { facts, gaps, agg: 'sum', freshness: fresh, time: null, timeRange: null }
  }

  if (metricId === 'pdm_schedule_count') {
    const gaps: string[] = []
    const res = await source.listPdmItems()
    if (res.total > res.items.length) {
      gaps.push(`排程条目共 ${res.total} 条，仅取回前 ${res.items.length} 条（截断）`)
    }
    const facts: AskFact[] = []
    for (const it of res.items) {
      if (it.windowDays > 7) continue
      const bucket = it.windowDays === 0 ? 'immediate' : it.windowDays <= 3 ? 'within3d' : 'within7d'
      const line = it.workshop || '未知车间'
      const kindLabel = ASK_KIND_LABELS[it.kind] || it.kind
      facts.push({
        dims: {
          kind: it.kind,
          window: bucket,
          priority: it.priority,
          workshop: line,
          equipment: it.equipmentCode,
        },
        matchText: { workshop: line, equipment: `${it.equipmentCode} ${it.equipmentName || ''}` },
        equipName: it.equipmentName || it.equipmentCode,
        value: 1,
        ref: it.id,
        title: `${it.equipmentName || it.equipmentCode} · ${kindLabel}`,
        snippet: it.reasonSummary || it.actionHint || `${kindLabel} · 窗口 ${it.windowDays} 日`,
      })
    }
    if (!res.items.length) gaps.push('当前无 7 日内提前排程条目（与预测性维护页同源）')
    return { facts, gaps, agg: 'sum', freshness: fresh, time: null, timeRange: null }
  }

  throw new AskExecError('unsupported_metric', `不支持的指标：${metricId}`)
}

function freeTextHaystack(fact: AskFact, key: AskDimension): string {
  const extra = fact.matchText?.[key]
  if (extra != null) return String(extra).toLowerCase()
  return String(fact.dims[key] ?? '').toLowerCase()
}

function matchesFilters(fact: AskFact, filters: AskFilters, metricId: string): boolean {
  const entries = Object.entries(filters).filter(([, v]) => v !== undefined && v !== null)
  for (const [keyRaw, value] of entries) {
    const key = keyRaw as keyof AskFilters
    if (key === 'urgent') {
      const want = value === true ? 'yes' : 'no'
      if ((fact.dims.urgent ?? '') !== want) return false
      continue
    }
    const list = (Array.isArray(value) ? value : [value]) as string[]
    if (!list.length) continue
    if (key === 'workshop' || key === 'equipment' || key === 'fault' || key === 'template') {
      const hay = freeTextHaystack(fact, key)
      if (!list.some((f) => hay.includes(String(f).trim().toLowerCase()))) return false
      continue
    }
    const dimVal = String(fact.dims[key as AskDimension] ?? '')
    const isRepairStatus = key === 'status' && (metricId === 'repair_count' || metricId === 'repair_open_count')
    if (isRepairStatus) {
      if (!list.some((f) => dimVal === f || dimVal.includes(f))) return false
    } else if (!list.some((f) => dimVal === f)) {
      return false
    }
  }
  return true
}

function dimDisplay(dim: AskDimension, rawKey: string, metricId: string): string {
  if (rawKey === '' || rawKey === '未分类') return '未分类'
  if (dim === 'window') {
    const map = metricId === 'pdm_schedule_count' ? ASK_PDM_WINDOW_LABELS : ASK_WINDOW_LABELS
    return map[rawKey] || rawKey
  }
  if (dim === 'kind') return ASK_KIND_LABELS[rawKey] || rawKey
  if (dim === 'priority') return ASK_PRIORITY_LABELS[rawKey] || rawKey
  if (dim === 'urgent') return rawKey === 'yes' ? '紧急' : rawKey === 'no' ? '普通' : rawKey
  return rawKey
}

function filterDisplayValue(key: keyof AskFilters, raw: string, metricId: string): string {
  if (key === 'window') return dimDisplay('window', raw, metricId)
  if (key === 'kind') return dimDisplay('kind', raw, metricId)
  if (key === 'priority') return dimDisplay('priority', raw, metricId)
  return raw
}

function describeFilters(filters: AskFilters | undefined, metricId: string): string {
  if (!filters) return ''
  const keyLabels: Record<string, string> = {
    workshop: '车间',
    equipment: '设备',
    status: '状态',
    reason: '停机原因',
    fault: '故障类型',
    urgent: '是否紧急',
    window: '窗口',
    kind: '排程类型',
    priority: '优先级',
    template: '模板',
  }
  const parts: string[] = []
  for (const [k, v] of Object.entries(filters)) {
    if (v === undefined || v === null) continue
    if (k === 'urgent') {
      parts.push(`${keyLabels[k]}=${v ? '紧急' : '普通'}`)
      continue
    }
    const list = (Array.isArray(v) ? v : [v]) as string[]
    if (!list.length) continue
    parts.push(`${keyLabels[k] || k}：${list.map((x) => filterDisplayValue(k as keyof AskFilters, x, metricId)).join('/')}`)
  }
  return parts.join('；')
}

export function buildAskUnderstood(plan: AskQueryPlan): string {
  const metric = getAskMetric(plan.metric)
  if (!metric) return `我理解为：${plan.metric}`
  const metricForCtx = metric
  const groupBy = plan.groupBy || []
  const chunks: string[] = []
  if (plan.time) {
    const label = (() => {
      const p = plan.time!.preset
      if (p === 'today') return '今日'
      if (p === 'yesterday') return '昨日'
      if (p === 'last7d') return '近 7 天'
      if (p === 'last30d') return '近 30 天'
      if (p === 'thisMonth') return '本月'
      if ('from' in plan.time!) return `${plan.time!.from} 至 ${plan.time!.to}`
      return p
    })()
    chunks.push(label)
  }
  chunks.push(metric.label)
  if (groupBy.length) {
    chunks.push(`按${groupBy.map((d) => ASK_DIM_LABELS[d] || d).join('、')}分组`)
  }
  const fdesc = describeFilters(plan.filters, metricForCtx.id)
  if (fdesc) chunks.push(`过滤 ${fdesc}`)
  const sort = plan.sort || { field: 'value' as const, dir: 'desc' as const }
  if (groupBy.length) {
    const sortText = sort.field === 'dim'
      ? `${sort.dir === 'desc' ? '维度降序' : '维度升序'}`
      : `${sort.dir === 'desc' ? '降序' : '升序'}`
    if (plan.limit && plan.limit < 50) chunks.push(`${sortText} Top${plan.limit}`)
    else chunks.push(sortText)
  }
  return `我理解为：${chunks.join('，')}`
}

function sortRowsByDim(
  a: { display: string[]; value: number },
  b: { display: string[]; value: number },
): number {
  const n = Math.max(a.display.length, b.display.length)
  for (let i = 0; i < n; i += 1) {
    const c = String(a.display[i] || '').localeCompare(String(b.display[i] || ''), 'zh-Hans-CN')
    if (c !== 0) return c
  }
  return 0
}

export async function executeAskPlan(
  plan: AskQueryPlan,
  source?: AskSource,
): Promise<AskExecResult> {
  const metric = getAskMetric(plan.metric)
  if (!metric) {
    throw new AskExecError(
      'unsupported_metric',
      `不支持的指标：${plan.metric}`,
      '请使用指标目录中声明的指标 id',
    )
  }
  const src = source || createMesAskSource()
  const ctx = await src.getContext()
  const built = await buildFactsForMetric(plan.metric, plan, ctx, src)
  const gaps = [...built.gaps]
  const agg = built.agg
  const filters = plan.filters || {}
  const groupBy = plan.groupBy || []
  const sort = plan.sort || { field: 'value' as const, dir: 'desc' as const }
  const limit = Math.min(ASK_LIMITS.maxRows, Math.max(1, plan.limit || metric.defaultLimit))

  const filtered = built.facts.filter((f) => matchesFilters(f, filters, plan.metric))

  const aggOf = (vals: number[]): number => {
    if (!vals.length) return 0
    if (agg === 'avg') return round2(vals.reduce((a, b) => a + b, 0) / vals.length)
    return round2(vals.reduce((a, b) => a + b, 0))
  }

  const evidenceFrom = (facts: AskFact[], max = 5): AskEvidence[] => {
    const out: AskEvidence[] = []
    const seen = new Set<string>()
    for (const f of facts) {
      const key = `${f.ref}|${f.title}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ ref: f.ref, title: f.title, snippet: f.snippet })
      if (out.length >= max) break
    }
    return out
  }

  const timeLabel = built.timeRange?.label || null
  const understood = buildAskUnderstood(plan)

  if (!filtered.length) {
    const emptyGap = built.facts.length
      ? '按当前过滤条件无匹配数据（请核对车间/设备/状态等条件）'
      : '当前数据源未返回可用数据'
    if (!gaps.includes(emptyGap)) gaps.push(emptyGap)
    return {
      metricId: metric.id,
      metricLabel: metric.label,
      calibre: metric.calibre,
      sourceLabel: metric.sourceLabel,
      endpoints: metric.endpoints,
      unit: metric.unit,
      valueLabel: metric.valueLabel,
      understood,
      timeLabel,
      columns: [{ key: 'value', label: metric.valueLabel, unit: metric.unit, type: 'number' }],
      rows: [],
      totals: { value: 0 },
      evidence: [],
      gaps,
      chartHint: 'table',
      kpi: null,
      totalGroups: 0,
      freshness: built.freshness,
    }
  }

  if (!groupBy.length) {
    const value = aggOf(filtered.map((f) => f.value))
    const sorted = [...filtered].sort((a, b) => b.value - a.value)
    const evidence = [...evidenceFrom(sorted), ...(built.extraEvidence || [])].slice(0, 5)
    return {
      metricId: metric.id,
      metricLabel: metric.label,
      calibre: metric.calibre,
      sourceLabel: metric.sourceLabel,
      endpoints: metric.endpoints,
      unit: metric.unit,
      valueLabel: metric.valueLabel,
      understood,
      timeLabel,
      columns: [{ key: 'value', label: metric.valueLabel, unit: metric.unit, type: 'number' }],
      rows: [{ value }],
      totals: { value },
      evidence,
      gaps,
      chartHint: 'kpi',
      kpi: { value, label: metric.label, unit: metric.unit },
      totalGroups: 1,
      freshness: built.freshness,
    }
  }

  type GroupAcc = {
    rawKeys: string[]
    display: string[]
    sum: number
    count: number
    samples: AskFact[]
  }
  const groups = new Map<string, GroupAcc>()
  for (const f of filtered) {
    const rawKeys = groupBy.map((d) => String(f.dims[d] ?? ''))
    const gkey = rawKeys.join('\u0001')
    let acc = groups.get(gkey)
    if (!acc) {
      acc = {
        rawKeys,
        display: groupBy.map((d, i) => dimDisplay(d, rawKeys[i], plan.metric)),
        sum: 0,
        count: 0,
        samples: [],
      }
      groups.set(gkey, acc)
    }
    acc.sum += f.value
    acc.count += 1
    if (acc.samples.length < 3) acc.samples.push(f)
  }
  type GroupRow = GroupAcc & { value: number }
  const list: GroupRow[] = Array.from(groups.values()).map((g) => ({
    ...g,
    value: agg === 'avg' ? round2(g.sum / Math.max(1, g.count)) : round2(g.sum),
  }))
  list.sort((a, b) => {
    if (sort.field === 'dim') {
      const c = sortRowsByDim(a, b)
      if (c !== 0) return sort.dir === 'desc' ? -c : c
      return b.value - a.value
    }
    if (a.value !== b.value) return sort.dir === 'desc' ? b.value - a.value : a.value - b.value
    return sortRowsByDim(a, b)
  })
  const totalGroups = list.length
  const selected = list.slice(0, limit)
  if (totalGroups > selected.length) {
    gaps.push(`共 ${totalGroups} 组，仅展示按当前排序的前 ${selected.length} 组（limit=${limit}）`)
  }

  const columns: AskColumn[] = [
    ...groupBy.map((d) => ({ key: d, label: ASK_DIM_LABELS[d] || d, type: 'dim' as const })),
    { key: 'value', label: metric.valueLabel, unit: metric.unit, type: 'number' as const },
  ]
  const rows: Array<Record<string, string | number | null>> = selected.map((g) => {
    const row: Record<string, string | number | null> = {}
    groupBy.forEach((d, i) => {
      row[d] = g.display[i] || '未分类'
    })
    row.value = g.value
    return row
  })
  const totalValue = aggOf(filtered.map((f) => f.value))
  const sampleFacts: AskFact[] = []
  for (const g of selected) {
    for (const s of g.samples) {
      if (sampleFacts.length >= 5) break
      sampleFacts.push(s)
    }
    if (sampleFacts.length >= 5) break
  }
  const evidence = [...evidenceFrom(sampleFacts), ...(built.extraEvidence || [])].slice(0, 5)

  let chartHint: AskExecResult['chartHint'] = 'bar'
  if (groupBy.includes('date')) chartHint = 'line'
  else if (
    groupBy.length === 1 &&
    ['reason', 'status', 'kind', 'priority', 'window', 'urgent'].includes(groupBy[0]) &&
    selected.length <= 6
  ) {
    chartHint = 'pie'
  }

  return {
    metricId: metric.id,
    metricLabel: metric.label,
    calibre: metric.calibre,
    sourceLabel: metric.sourceLabel,
    endpoints: metric.endpoints,
    unit: metric.unit,
    valueLabel: metric.valueLabel,
    understood,
    timeLabel,
    columns,
    rows,
    totals: { value: totalValue },
    evidence,
    gaps,
    chartHint,
    kpi: null,
    totalGroups,
    freshness: built.freshness,
  }
}
