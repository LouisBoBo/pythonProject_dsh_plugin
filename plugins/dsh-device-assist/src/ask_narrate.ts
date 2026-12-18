/**
 * 问数编排与叙事层：
 * - 自由问句：LLM 只生成计划 → validatePlan 硬门禁 → ask_execute 确定性取数 → 模板结论
 * - chips：预置合法计划直通，不依赖 LLM
 * - 误差/空态一律不编造数字；证据与缺口显式呈现
 */
import { MesHttpError } from './adapters/mes_http.js'
import { resolveLiveSource } from './adapters/device_api.js'
import {
  ASK_CHIPS,
  getAskMetric,
  listAskCatalogBase,
} from './ask_catalog.js'
import {
  AskExecError,
  buildAskUnderstood,
  executeAskPlan,
  type AskExecResult,
  type AskSource,
} from './ask_execute.js'
import {
  generateAskPlan,
  validatePlan,
} from './ask_plan.js'
import type {
  AskAnswer,
  AskCatalogPayload,
  AskChart,
  AskChartPlot,
  AskClarifyResponse,
  AskColumn,
  AskErrorCode,
  AskQueryPlan,
} from './types.js'
import { shanghaiIso } from './util.js'
import { readWorkbuddyLlm, readWorkbuddyMes } from './workbuddy_config.js'

const FOLLOWUPS_BY_METRIC: Record<string, string[]> = {
  device_count: ['当前各车间设备状态分布', '当前各车间平均 OEE 是多少'],
  device_status_current: ['当前各车间平均 OEE 是多少', '今天非计划停机最久的前 10 台设备'],
  device_oee_current: ['今天非计划停机最久的前 10 台设备', '近 7 天各车间维修单量'],
  workshop_oee_current: ['今天非计划停机最久的前 10 台设备', '近 7 天各车间维修单量'],
  downtime_today_nonplan: ['近 7 天各车间维修单量', '今日非计划停机原因占比'],
  downtime_daily_nonplan: ['今天非计划停机最久的前 10 台设备', '近 7 天各车间维修单量'],
  repair_count: ['今天非计划停机最久的前 10 台设备', '当前各车间平均 OEE 是多少'],
  repair_open_count: ['待派工维修单还有多少张，按故障类型分', '近 7 天各车间维修单量'],
  maintain_pending_count: ['待保养任务按到期窗口分布', '提前排程按类型分布'],
  inspect_pending_count: ['已逾期的点检任务有多少', '提前排程按类型分布'],
  pdm_schedule_count: ['待保养任务按到期窗口分布', '已逾期的点检任务有多少'],
}

const DEFAULT_FOLLOWUPS = ASK_CHIPS.slice(0, 4).map((c) => c.question)

export function buildAskCatalogPayload(): AskCatalogPayload {
  const base = listAskCatalogBase()
  const llm = readWorkbuddyLlm()
  const mes = readWorkbuddyMes()
  return {
    ok: true,
    metrics: base.metrics,
    dimensions: base.dimensions,
    chips: base.chips,
    limits: base.limits,
    llmConfigured: Boolean(llm.baseUrl && llm.apiKey),
    mesConfigured: Boolean(mes.baseUrl),
  }
}

function errorAnswer(
  question: string,
  plan: AskQueryPlan | null,
  code: AskErrorCode,
  message: string,
  hint?: string,
): AskAnswer {
  const metric = plan ? getAskMetric(plan.metric) : undefined
  return {
    ok: false,
    question,
    plan,
    understood: plan ? buildAskUnderstood(plan) : '未能生成查询计划',
    conclusion: '',
    asOf: shanghaiIso(),
    freshness: { cached: false, ageSec: 0 },
    source: { label: metric?.sourceLabel || '', endpoints: metric?.endpoints || [] },
    calibre: metric?.calibre || '',
    columns: [],
    rows: [],
    chart: null,
    evidence: [],
    gaps: [],
    followups: DEFAULT_FOLLOWUPS,
    error: hint ? { code, message, hint } : { code, message },
  }
}

function mapExecError(e: unknown): { code: AskErrorCode; message: string; hint?: string } {
  if (e instanceof AskExecError) {
    return { code: e.code, message: e.message, hint: e.hint }
  }
  if (e instanceof MesHttpError) {
    const msg = e.message || '鼎泰 MES 请求失败'
    if (e.code === 'not_configured') {
      return {
        code: 'not_configured',
        message: msg,
        hint: '请到 WorkBuddy「系统设置 → 设备MES」填写（只读账号）',
      }
    }
    if (e.code === 'write_forbidden') {
      return { code: 'mes_api_error', message: msg }
    }
    if (e.code === 'auth_error' || e.status === 401 || e.status === 403) {
      return {
        code: 'mes_api_error',
        message: `MES 认证/权限失败：${msg}`,
        hint: '请到系统设置 → 设备MES 核对只读账号与密码',
      }
    }
    if (!e.status || e.status >= 500) {
      return { code: 'mes_timeout', message: msg, hint: '请检查 MES 连接或稍后重试' }
    }
    return { code: 'mes_api_error', message: msg, hint: '请稍后重试或检查 MES 连接' }
  }
  const msg = e instanceof Error ? e.message : String(e)
  if (/timeout|timed out|abort|ETIMEDOUT|ECONNRESET|fetch failed|socket hang up/i.test(msg)) {
    return { code: 'mes_timeout', message: msg, hint: '请检查 MES 连接或稍后重试' }
  }
  return { code: 'mes_api_error', message: msg }
}

const ASK_CHART_MAX_POINTS = 24
const ASK_CHART_MAX_SERIES = 8
const AVG_METRICS = new Set(['device_oee_current', 'workshop_oee_current'])

function chartNum(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

function withNote(chart: AskChartPlot, notes: string[]): AskChartPlot {
  if (notes.length) chart.note = notes.join('；')
  return chart
}

function buildChart(plan: AskQueryPlan, exec: AskExecResult): AskChart | null {
  if (!exec.rows.length) return null
  const metric = getAskMetric(plan.metric)
  const unit = exec.unit
  const groupBy = plan.groupBy || []
  if (!groupBy.length && exec.kpi) {
    return { type: 'kpi', value: exec.kpi.value, label: exec.kpi.label, unit: exec.kpi.unit }
  }
  if (!groupBy.length) return null
  const dimCols = exec.columns.filter((c) => c.key !== 'value')
  if (!dimCols.length) return null
  const seriesName = metric?.valueLabel || exec.valueLabel || '数值'
  const isAvg = AVG_METRICS.has(plan.metric)
  const rowsAll = exec.rows
  const dateCol = dimCols.find((c) => c.key === 'date')

  // 日期维度：按日期拉齐 x 轴；第二维（如车间）拆成多系列折线
  if (dateCol) {
    const dateKeys: string[] = []
    const seenDates = new Set<string>()
    for (const r of rowsAll) {
      const d = String(r.date ?? '')
      if (!seenDates.has(d)) {
        seenDates.add(d)
        dateKeys.push(d)
      }
    }
    dateKeys.sort((a, b) => a.localeCompare(b))
    // 时间轴保留最近 N 点，避免截断丢掉最新日期
    const x =
      dateKeys.length > ASK_CHART_MAX_POINTS
        ? dateKeys.slice(dateKeys.length - ASK_CHART_MAX_POINTS)
        : dateKeys
    const dateIndex = new Map(x.map((d, i) => [d, i] as const))
    const notes: string[] = []
    if (dateKeys.length > x.length) {
      notes.push(`仅展示最近 ${x.length} 个时间点（共 ${dateKeys.length} 个）`)
    }
    const otherDims = dimCols.filter((c) => c.key !== 'date')
    if (!otherDims.length) {
      const byDate = new Map<string, number | null>()
      for (const r of rowsAll) byDate.set(String(r.date ?? ''), chartNum(r.value))
      const data = x.map((d) => (byDate.has(d) ? (byDate.get(d) as number | null) : null))
      return withNote({ type: 'line', x, series: [{ name: seriesName, data }], unit }, notes)
    }
    const other = otherDims[0]
    const seriesNames: string[] = []
    const seenSeries = new Set<string>()
    for (const r of rowsAll) {
      const s = String(r[other.key] ?? '未分类')
      if (!seenSeries.has(s)) {
        seenSeries.add(s)
        seriesNames.push(s)
      }
    }
    const cappedSeries = seriesNames.slice(0, ASK_CHART_MAX_SERIES)
    if (seriesNames.length > cappedSeries.length) {
      notes.push(`按系列仅展示前 ${cappedSeries.length} 个（共 ${seriesNames.length} 个）`)
    }
    const matrix = new Map<string, Array<number | null>>()
    for (const s of cappedSeries) matrix.set(s, new Array(x.length).fill(null))
    for (const r of rowsAll) {
      const s = String(r[other.key] ?? '未分类')
      const idx = dateIndex.get(String(r.date ?? ''))
      const bucket = matrix.get(s)
      if (!bucket || idx === undefined) continue
      bucket[idx] = chartNum(r.value)
    }
    const series = cappedSeries.map((s) => ({ name: s, data: matrix.get(s) as Array<number | null> }))
    return withNote({ type: 'line', x, series, unit }, notes)
  }

  // 两维非日期：首维作 x、次维作系列；计数/求和多系列堆叠，均值不堆叠（缺失留白）
  if (dimCols.length >= 2) {
    const xDim = dimCols[0]
    const sDim = dimCols[1]
    const xKeys: string[] = []
    const xTotals = new Map<string, number>()
    for (const r of rowsAll) {
      const k = String(r[xDim.key] ?? '未分类')
      if (!xTotals.has(k)) {
        xTotals.set(k, 0)
        xKeys.push(k)
      }
      const v = chartNum(r.value)
      if (v !== null) xTotals.set(k, (xTotals.get(k) || 0) + v)
    }
    xKeys.sort(
      (a, b) => (xTotals.get(b) || 0) - (xTotals.get(a) || 0) || a.localeCompare(b, 'zh-Hans-CN'),
    )
    const cappedX = xKeys.slice(0, ASK_CHART_MAX_POINTS)
    const notes: string[] = []
    if (xKeys.length > cappedX.length) {
      notes.push(`仅展示前 ${cappedX.length} 项（共 ${xKeys.length} 项）`)
    }
    const seriesNames: string[] = []
    const sTotals = new Map<string, number>()
    for (const r of rowsAll) {
      const k = String(r[sDim.key] ?? '未分类')
      if (!sTotals.has(k)) {
        sTotals.set(k, 0)
        seriesNames.push(k)
      }
      const v = chartNum(r.value)
      if (v !== null) sTotals.set(k, (sTotals.get(k) || 0) + v)
    }
    seriesNames.sort(
      (a, b) => (sTotals.get(b) || 0) - (sTotals.get(a) || 0) || a.localeCompare(b, 'zh-Hans-CN'),
    )
    const cappedSeries = seriesNames.slice(0, ASK_CHART_MAX_SERIES)
    if (seriesNames.length > cappedSeries.length) {
      notes.push(`按系列仅展示前 ${cappedSeries.length} 个（共 ${seriesNames.length} 个）`)
    }
    const matrix = new Map<string, Array<number | null>>()
    for (const s of cappedSeries) {
      matrix.set(s, cappedX.map(() => (isAvg ? null : 0)))
    }
    const xIndex = new Map(cappedX.map((k, i) => [k, i] as const))
    for (const r of rowsAll) {
      const xk = String(r[xDim.key] ?? '未分类')
      const sk = String(r[sDim.key] ?? '未分类')
      const idx = xIndex.get(xk)
      const bucket = matrix.get(sk)
      if (!bucket || idx === undefined) continue
      const v = chartNum(r.value)
      bucket[idx] = isAvg ? v : (v ?? 0)
    }
    const series = cappedSeries.map((s) => ({
      name: s,
      data: matrix.get(s) as Array<number | null>,
    }))
    const labelsLong = cappedX.some((k) => k.length > 6)
    const horizontal = cappedX.length > 6 || labelsLong
    return withNote(
      {
        type: 'bar',
        x: cappedX,
        series,
        unit,
        horizontal,
        stacked: !isAvg && cappedSeries.length > 1,
      },
      notes,
    )
  }

  // 单维：日期折线 / 分类占比环形 / 条形（多项或长标签转横向排行）
  const xKey = dimCols[0].key
  let points = rowsAll.map((r) => ({
    label: String(r[xKey] ?? ''),
    value: chartNum(r.value),
  }))
  const isLine = exec.chartHint === 'line' || xKey === 'date'
  if (isLine) {
    points = [...points].sort((a, b) => a.label.localeCompare(b.label))
  }
  const totalPoints = points.length
  const truncated = points.length > ASK_CHART_MAX_POINTS
  if (truncated) {
    // 折线取最近 N；分类/排行仍取前 N（执行层通常已按值排序）
    points = isLine
      ? points.slice(points.length - ASK_CHART_MAX_POINTS)
      : points.slice(0, ASK_CHART_MAX_POINTS)
  }
  const x = points.map((p) => p.label)
  const data = points.map((p) => p.value ?? 0)
  const notes = truncated
    ? [
        isLine
          ? `仅展示最近 ${ASK_CHART_MAX_POINTS} 项（共 ${totalPoints} 项）`
          : `仅展示前 ${ASK_CHART_MAX_POINTS} 项（共 ${totalPoints} 项）`,
      ]
    : []
  if (exec.chartHint === 'pie') {
    return withNote({ type: 'pie', x, series: [{ name: seriesName, data }], unit }, notes)
  }
  if (isLine) {
    return withNote({ type: 'line', x, series: [{ name: seriesName, data }], unit }, notes)
  }
  const labelsLong = x.some((v) => v.length > 6)
  const horizontal = x.length > 6 || labelsLong
  return withNote(
    { type: 'bar', x, series: [{ name: seriesName, data }], unit, horizontal },
    notes,
  )
}

function buildConclusion(
  plan: AskQueryPlan,
  exec: AskExecResult,
): string {
  const metric = getAskMetric(plan.metric)
  const unit = exec.unit
  const understood = exec.understood
  if (!exec.rows.length) return `${understood}：当前无匹配数据`
  const groupBy = plan.groupBy || []
  const isAvg = plan.metric === 'device_oee_current' || plan.metric === 'workshop_oee_current'
  if (!groupBy.length || exec.kpi) {
    const v = exec.kpi?.value ?? Number(exec.rows[0]?.value ?? 0)
    return `${understood}：${v}${unit}`
  }
  const total = Number(exec.totals?.value ?? 0)
  const dimCols = exec.columns.filter((c) => c.key !== 'value')
  const topRow = exec.rows[0]
  const topLabel = dimCols.map((c) => String(topRow[c.key] ?? '')).join(' · ') || '—'
  const topVal = Number(topRow.value ?? 0)
  const sort = plan.sort || { field: 'value' as const, dir: 'desc' as const }
  const asc = sort.field === 'value' && sort.dir === 'asc'
  const groupNote = exec.totalGroups > 1 ? `（共 ${exec.totalGroups} 组）` : ''
  if (isAvg) {
    const topWord = asc ? '最低的是' : '最高的是'
    return `${understood}：整体平均 ${total}${unit}${groupNote}，${topWord} ${topLabel}（${topVal}${unit}）`
  }
  const topWord = asc ? '最少的是' : '最多的是'
  return `${understood}：共 ${total}${unit}${groupNote}，${topWord} ${topLabel}（${topVal}${unit}）`
}

function buildAnswerFromExec(
  plan: AskQueryPlan,
  question: string,
  exec: AskExecResult,
): AskAnswer {
  const metric = getAskMetric(plan.metric)
  return {
    ok: true,
    question: question || exec.understood,
    plan,
    understood: exec.understood,
    conclusion: buildConclusion(plan, exec),
    asOf: shanghaiIso(),
    freshness: exec.freshness,
    source: { label: metric?.sourceLabel || exec.sourceLabel, endpoints: exec.endpoints },
    calibre: metric?.calibre || exec.calibre,
    columns: exec.columns,
    rows: exec.rows,
    totals: exec.totals,
    chart: buildChart(plan, exec),
    evidence: exec.evidence,
    gaps: exec.gaps,
    followups: FOLLOWUPS_BY_METRIC[plan.metric] || DEFAULT_FOLLOWUPS,
  }
}

function liveGuardError(question: string): AskAnswer | null {
  if (resolveLiveSource() === 'mock') {
    return errorAnswer(
      question,
      null,
      'not_configured',
      '演示模式（forceMock）下不提供问数，避免把演示数据当成现场数据',
      '请在系统设置关闭 forceMock 并配置鼎泰 MES（只读）',
    )
  }
  if (!readWorkbuddyMes().baseUrl) {
    return errorAnswer(
      question,
      null,
      'not_configured',
      '未配置鼎泰 MES，问数无法取数',
      '请到 WorkBuddy「系统设置 → 设备MES」填写（只读账号）',
    )
  }
  return null
}

/** 执行一个已校验/待校验的 plan（chips / 澄清选项 / 筛选调整直通，不调 LLM） */
export async function runAskPlan(
  planRaw: unknown,
  question?: string,
  source?: AskSource,
): Promise<AskAnswer> {
  const v = validatePlan(planRaw)
  if (!v.ok) {
    return errorAnswer(String(question || ''), null, v.code, v.message, v.hint)
  }
  const plan = v.plan
  const q = String(question || '').trim() || buildAskUnderstood(plan)
  if (!source) {
    const guard = liveGuardError(q)
    if (guard) return { ...guard, plan }
  }
  try {
    const exec = await executeAskPlan(plan, source)
    return buildAnswerFromExec(plan, q, exec)
  } catch (e) {
    const mapped = mapExecError(e)
    return errorAnswer(q, plan, mapped.code, mapped.message, mapped.hint)
  }
}

/** 自由问句：歧义澄清 / chips 直通 / LLM 生成计划后执行 */
export async function runAskQuestion(
  questionRaw: unknown,
  lastPlan?: unknown,
  source?: AskSource,
): Promise<AskAnswer | AskClarifyResponse> {
  const question = String(questionRaw ?? '').trim()
  if (!question) {
    return errorAnswer('', null, 'invalid_plan', '请输入要查询的问题')
  }
  if (!source) {
    const guard = liveGuardError(question)
    if (guard) return guard
  }
  try {
    const lp =
      lastPlan && typeof lastPlan === 'object' && !Array.isArray(lastPlan)
        ? (lastPlan as AskQueryPlan)
        : null
    const outcome = await generateAskPlan(question, lp)
    if (outcome.kind === 'clarify') {
      return { ...outcome.clarify, question }
    }
    if (outcome.kind === 'error') {
      return errorAnswer(question, null, outcome.code, outcome.message, outcome.hint)
    }
    return runAskPlan(outcome.plan, question, source)
  } catch (e) {
    const mapped = mapExecError(e)
    return errorAnswer(question, null, mapped.code, mapped.message, mapped.hint)
  }
}

function fmtCell(v: string | number | null | undefined): string {
  if (v === null || v === undefined || v === '') return '—'
  return String(v).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
}

export function formatAskTableMarkdown(columns: AskColumn[], rows: AskAnswer['rows'], maxRows = 20): string[] {
  if (!rows.length || !columns.length) return []
  const head = `| ${columns.map((c) => `${c.label}${c.unit && c.type === 'number' ? `(${c.unit})` : ''}`).join(' | ')} |`
  const sep = `| ${columns.map(() => '---').join(' | ')} |`
  const body = rows.slice(0, maxRows).map((r) => `| ${columns.map((c) => fmtCell(r[c.key])).join(' | ')} |`)
  const lines = [head, sep, ...body]
  if (rows.length > maxRows) lines.push(`（其余 ${rows.length - maxRows} 行省略）`)
  return lines
}

/** 供宿主工具 zr_device_ask 输出 Markdown（数字只来自 AskAnswer，不做任何 LLM 润色） */
export function formatAskAnswerMarkdown(
  payload: AskAnswer | AskClarifyResponse,
  chartMarkdown = '',
): string {
  if ('needClarify' in payload) {
    const lines = [`需要澄清：${payload.needClarify}`]
    payload.options.forEach((o, i) => lines.push(`${i + 1}. ${o.label}`))
    lines.push('请补充说明后重试（或在侧栏「问数」页签点选选项）。')
    return lines.join('\n')
  }
  const answer = payload as AskAnswer
  if (!answer.ok) {
    const err = answer.error
    const lines = [`失败 · ${err?.code || 'error'} · ${err?.message || '未知错误'}`]
    if (err?.hint) lines.push(`提示：${err.hint}`)
    return lines.join('\n')
  }
  const plan = answer.plan
  const metric = plan ? getAskMetric(plan.metric) : undefined
  const execLike: AskExecResult = {
    metricId: plan?.metric || '',
    metricLabel: metric?.label || '',
    calibre: answer.calibre,
    sourceLabel: answer.source.label,
    endpoints: answer.source.endpoints,
    unit: metric?.unit || '',
    valueLabel: metric?.valueLabel || '数值',
    understood: answer.understood,
    timeLabel: null,
    columns: answer.columns,
    rows: answer.rows,
    totals: answer.totals || {},
    evidence: answer.evidence,
    gaps: answer.gaps,
    chartHint: 'table',
    kpi:
      !plan?.groupBy?.length && answer.rows.length
        ? { value: Number(answer.rows[0].value ?? 0), label: metric?.label || '', unit: metric?.unit || '' }
        : null,
    totalGroups: answer.rows.length,
    freshness: answer.freshness,
  }
  const conclusion =
    answer.conclusion || (plan ? buildConclusion(plan, execLike) : answer.understood)
  const lines: string[] = [
    `问题：${answer.question}`,
    conclusion,
  ]
  const chartBlock = String(chartMarkdown || '').trim()
  if (chartBlock) lines.push('', chartBlock)
  lines.push(
    '',
    `数据时间：${answer.asOf}（${answer.freshness.pending ? '停机汇总补全中' : answer.freshness.cached ? `缓存约 ${answer.freshness.ageSec}s 前` : '实时查询'}）`,
    `来源：${answer.source.label || '—'}`,
    ...(answer.source.endpoints.length ? [`接口（只读）：${answer.source.endpoints.join('；')}`] : []),
  )
  const tableLines = formatAskTableMarkdown(answer.columns, answer.rows, 20)
  if (tableLines.length) lines.push('', ...tableLines)
  lines.push('', `口径：${answer.calibre || '—'}`)
  if (answer.evidence.length) {
    lines.push('', '证据：', ...answer.evidence.map((e) => `- [${e.ref}] ${e.title}：${e.snippet}`))
  }
  if (answer.gaps.length) {
    lines.push('', '数据缺口：', ...answer.gaps.map((g) => `- ${g}`))
  }
  if (answer.followups.length) {
    lines.push('', `可继续问：${answer.followups.slice(0, 3).join(' / ')}`)
  }
  return lines.join('\n')
}
