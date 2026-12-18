/**
 * 问数计划生成与硬门禁校验：
 * - validatePlan：白名单校验模型/前端传来的 AskQueryPlan，拒绝任意接口/Pid/SQL/路径
 * - generateAskPlan：chips 直通 → 歧义规则澄清 → LLM 生成 → 校验失败重试 1 次
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  ASK_CHIPS,
  ASK_DIM_LABELS,
  ASK_LIMITS,
  ASK_METRICS,
  askTimeLabel,
  diffDaysYmd,
  getAskMetric,
  normalizeAskKind,
  normalizeAskPdmWindow,
  normalizeAskPriority,
  normalizeAskReason,
  normalizeAskStatus,
  normalizeAskWindow,
  parseYmd,
  resolveAskTimeRange,
} from './ask_catalog.js'
import { chatComplete, LlmError } from './llm.js'
import type {
  AskChip,
  AskClarifyResponse,
  AskDimension,
  AskErrorCode,
  AskFilters,
  AskQueryPlan,
  AskTime,
  AskTimePreset,
} from './types.js'
import { assetsRoot } from './util.js'

export type AskPlanResult =
  | { ok: true; plan: AskQueryPlan }
  | { ok: false; code: AskErrorCode; message: string; hint?: string }

export type AskClarifyOutcome =
  | { kind: 'clarify'; clarify: AskClarifyResponse }
  | { kind: 'error'; code: AskErrorCode; message: string; hint?: string }

export type AskPlanOutcome =
  | { kind: 'plan'; plan: AskQueryPlan }
  | AskClarifyOutcome

const PLAN_KEYS = new Set(['metric', 'time', 'filters', 'groupBy', 'sort', 'limit'])
const FORBIDDEN_KEY_RE =
  /^(pid|formpid|sql|sqltext|querysql|url|uri|path|rawpath|mespath|endpoint|endpoints|api|condition|method|headers|token|password|secret|request|body)$/i
const TIME_PRESETS = [
  'today',
  'yesterday',
  'last7d',
  'last10d',
  'last30d',
  'thisMonth',
  'custom',
] as const
const MAX_GROUP_BY = 2
const MAX_FILTER_ITEMS = 20

const REPAIR_STATUS_ALIASES: Record<string, string> = {
  待派工: '待派工',
  待派: '待派工',
  已派工: '已派工',
  派工: '已派工',
  维修中: '维修中',
  维修: '维修中',
  已完成: '已完成',
  完成: '已完成',
  已关闭: '已关闭',
  关闭: '已关闭',
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

function fail(code: AskErrorCode, message: string, hint?: string): AskPlanResult {
  return { ok: false, code, message, hint }
}

/** 递归检查模型输出是否夹带接口/Pid/SQL/路径等注入内容 */
function findForbidden(raw: unknown, depth = 0): string | null {
  if (depth > 6) return '嵌套过深'
  if (typeof raw === 'string') {
    const t = raw.trim()
    if (!t) return null
    if (/:\/\//.test(t)) return 'URL'
    if (/\/api\//i.test(t)) return '接口路径'
    if (/\b(select|insert|update|delete|drop|union|alter)\b[\s\S]*\b(from|into|table|set|where)\b/i.test(t)) {
      return 'SQL'
    }
    if (/(^|[^a-z])pid\s*[:=]/i.test(t)) return 'Pid'
    if (/type\s*=\s*(monitor|whole|eap_record)/i.test(t)) return '原始 condition'
    return null
  }
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const hit = findForbidden(item, depth + 1)
      if (hit) return hit
    }
    return null
  }
  if (isRecord(raw)) {
    for (const [k, v] of Object.entries(raw)) {
      if (FORBIDDEN_KEY_RE.test(k)) return k
      const hit = findForbidden(v, depth + 1)
      if (hit) return hit
    }
  }
  return null
}

function normalizeTime(
  raw: unknown,
  metricTimeMode: 'current' | 'today' | 'range',
  metricDefault: AskTime | null,
): { ok: true; time?: AskTime } | { ok: false; code: AskErrorCode; message: string; hint?: string } {
  if (raw === undefined || raw === null) {
    if (metricTimeMode === 'range' && metricDefault) return { ok: true, time: metricDefault }
    return { ok: true }
  }
  if (!isRecord(raw)) {
    return { ok: false, code: 'invalid_plan', message: 'time 必须是对象' }
  }
  const keys = Object.keys(raw)
  const preset = String(raw.preset ?? '').trim()
  if (!(TIME_PRESETS as readonly string[]).includes(preset)) {
    return {
      ok: false,
      code: 'invalid_plan',
      message: `不支持的时间预设：${String(raw.preset ?? '')}`,
      hint: `可用预设：${TIME_PRESETS.join(' / ')}`,
    }
  }
  if (preset === 'custom') {
    const extra = keys.filter((k) => !['preset', 'from', 'to'].includes(k))
    if (extra.length) return { ok: false, code: 'invalid_plan', message: `time 含未知字段：${extra.join(',')}` }
    const from = String(raw.from ?? '').trim()
    const to = String(raw.to ?? '').trim()
    if (!parseYmd(from) || !parseYmd(to)) {
      return { ok: false, code: 'invalid_plan', message: '自定义时间窗 from/to 必须是合法 YYYY-MM-DD' }
    }
    if (diffDaysYmd(from, to) < 0) {
      return { ok: false, code: 'invalid_plan', message: '自定义时间窗 to 不能早于 from' }
    }
    if (metricTimeMode === 'current') {
      return { ok: false, code: 'invalid_plan', message: '该指标为当前快照，不支持时间窗' }
    }
    if (metricTimeMode === 'today') {
      return { ok: false, code: 'invalid_plan', message: '该指标固定为今日累计，不支持自定义时间窗' }
    }
    const days = diffDaysYmd(from, to) + 1
    if (days > ASK_LIMITS.historyMaxDays) {
      return {
        ok: false,
        code: 'over_limit',
        message: `时间跨度 ${days} 天超过上限 ${ASK_LIMITS.historyMaxDays} 天`,
        hint: '请缩小时间窗（如近 7 天 / 近 10 天 / 近 30 天）',
      }
    }
    return { ok: true, time: { preset: 'custom', from, to } }
  }
  const extra = keys.filter((k) => k !== 'preset')
  if (extra.length) return { ok: false, code: 'invalid_plan', message: `time 含未知字段：${extra.join(',')}` }
  if (metricTimeMode === 'current') {
    return { ok: false, code: 'invalid_plan', message: '该指标为当前快照，不支持时间窗' }
  }
  if (metricTimeMode === 'today' && preset !== 'today') {
    return { ok: false, code: 'invalid_plan', message: '该指标固定为今日累计，仅支持今日' }
  }
  const time: AskTime = { preset: preset as Exclude<AskTimePreset, 'custom'> }
  const range = resolveAskTimeRange(time)
  if (!Number.isFinite(range.days) || range.days > ASK_LIMITS.historyMaxDays) {
    return {
      ok: false,
      code: 'over_limit',
      message: `时间跨度超过上限 ${ASK_LIMITS.historyMaxDays} 天`,
      hint: '请缩小时间窗',
    }
  }
  return { ok: true, time }
}

function normalizeStringList(
  raw: unknown,
  field: string,
): { ok: true; list: string[] } | { ok: false; code: AskErrorCode; message: string } {
  const arr = Array.isArray(raw) ? raw : [raw]
  if (arr.length > MAX_FILTER_ITEMS) {
    return { ok: false, code: 'over_limit', message: `过滤字段 ${field} 最多 ${MAX_FILTER_ITEMS} 个值` }
  }
  const out: string[] = []
  for (const item of arr) {
    if (typeof item !== 'string' && typeof item !== 'number') {
      return { ok: false, code: 'invalid_plan', message: `过滤字段 ${field} 的值必须是字符串` }
    }
    const s = String(item).trim()
    if (!s) continue
    if (s.length > 128) {
      return { ok: false, code: 'invalid_plan', message: `过滤字段 ${field} 的值过长` }
    }
    if (!out.includes(s)) out.push(s)
  }
  return { ok: true, list: out }
}

function normalizeFilters(
  raw: unknown,
  metricId: string,
  allowed: string[],
  filterValues: Record<string, string[]>,
): { ok: true; filters: AskFilters } | { ok: false; code: AskErrorCode; message: string; hint?: string } {
  if (raw === undefined || raw === null) return { ok: true, filters: {} }
  if (!isRecord(raw)) return { ok: false, code: 'invalid_plan', message: 'filters 必须是对象' }
  const out: AskFilters = {}
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined || value === null) continue
    if (!allowed.includes(key)) {
      return {
        ok: false,
        code: 'invalid_plan',
        message: `指标 ${metricId} 不支持过滤字段 ${key}`,
        hint: `允许的过滤字段：${allowed.join(', ')}`,
      }
    }
    if (key === 'urgent') {
      if (typeof value !== 'boolean') {
        return { ok: false, code: 'invalid_plan', message: 'urgent 必须是 true 或 false' }
      }
      out.urgent = value
      continue
    }
    const listRes = normalizeStringList(value, key)
    if (!listRes.ok) return listRes
    if (!listRes.list.length) continue
    const enumValues = filterValues[key]
    let normalized: string[]
    if (enumValues) {
      const map: Record<string, (s: string) => string> = {
        status: metricId === 'device_status_current' ? normalizeAskStatus : (s) => {
          const t = s.trim()
          return REPAIR_STATUS_ALIASES[t] || t
        },
        reason: normalizeAskReason,
        window: metricId === 'pdm_schedule_count' ? normalizeAskPdmWindow : normalizeAskWindow,
        kind: normalizeAskKind,
        priority: normalizeAskPriority,
      }
      const fn = map[key]
      normalized = []
      for (const v of listRes.list) {
        const n = fn ? fn(v) : v
        if (!n || !enumValues.includes(n)) {
          return {
            ok: false,
            code: 'invalid_plan',
            message: `过滤字段 ${key} 的值「${v}」不在允许范围`,
            hint: `允许值：${enumValues.join(' / ')}`,
          }
        }
        if (!normalized.includes(n)) normalized.push(n)
      }
    } else {
      normalized = listRes.list
    }
    if (enumValues && normalized.length >= enumValues.length) continue
    ;(out as Record<string, unknown>)[key] = normalized
  }
  return { ok: true, filters: out }
}

/**
 * 白名单硬门禁：只放行注册表里声明的指标/维度/过滤/时间窗。
 * 任何非法字段/注入内容都拒绝，绝不把模型输出直接交给取数层。
 */
export function validatePlan(raw: unknown, _opts?: { now?: Date }): AskPlanResult {
  if (!isRecord(raw)) {
    return fail('invalid_plan', '查询计划必须是 JSON 对象')
  }
  const injected = findForbidden(raw)
  if (injected) {
    return fail(
      'invalid_plan',
      `查询计划不允许包含接口、Pid、SQL 或路径信息（命中：${injected}）`,
      '请只描述指标、时间窗、过滤、分组与条数',
    )
  }
  const unknownTop = Object.keys(raw).filter((k) => !PLAN_KEYS.has(k))
  if (unknownTop.length) {
    return fail('invalid_plan', `查询计划含未知字段：${unknownTop.join(', ')}`)
  }
  const metricId = typeof raw.metric === 'string' ? raw.metric.trim() : ''
  if (!metricId) return fail('invalid_plan', '查询计划缺少 metric')
  const metric = getAskMetric(metricId)
  if (!metric) {
    return fail(
      'unsupported_metric',
      `不支持的指标：${metricId}`,
      `可用指标：${ASK_METRICS.map((m) => m.id).join(', ')}`,
    )
  }

  const timeRes = normalizeTime(raw.time, metric.timeMode, metric.defaultTime)
  if (!timeRes.ok) return fail(timeRes.code, timeRes.message, timeRes.hint)

  const filtersRes = normalizeFilters(raw.filters, metric.id, metric.filters, metric.filterValues)
  if (!filtersRes.ok) return fail(filtersRes.code, filtersRes.message, filtersRes.hint)

  let groupBy: AskDimension[]
  if (raw.groupBy === undefined || raw.groupBy === null) {
    groupBy = [...metric.defaultGroupBy]
  } else {
    if (!Array.isArray(raw.groupBy)) {
      return fail('invalid_plan', 'groupBy 必须是维度数组')
    }
    groupBy = []
    for (const item of raw.groupBy) {
      if (typeof item !== 'string') {
        return fail('invalid_plan', 'groupBy 维度必须是字符串')
      }
      const dim = item.trim() as AskDimension
      if (!ASK_DIM_LABELS[dim] || !metric.dimensions.includes(dim)) {
        return fail(
          'unsupported_dimension',
          `指标 ${metric.id} 不支持按「${item}」分组`,
          `允许维度：${metric.dimensions.join(', ')}`,
        )
      }
      if (!groupBy.includes(dim)) groupBy.push(dim)
    }
    if (groupBy.length > MAX_GROUP_BY) {
      return fail('invalid_plan', `分组维度最多 ${MAX_GROUP_BY} 个`, '请减少 groupBy 维度')
    }
  }

  let sort: AskQueryPlan['sort']
  if (raw.sort !== undefined && raw.sort !== null) {
    if (!isRecord(raw.sort)) return fail('invalid_plan', 'sort 必须是对象')
    const extra = Object.keys(raw.sort).filter((k) => !['field', 'dir'].includes(k))
    if (extra.length) return fail('invalid_plan', `sort 含未知字段：${extra.join(', ')}`)
    const field = String(raw.sort.field ?? 'value')
    const dir = String(raw.sort.dir ?? 'desc')
    if (field !== 'value' && field !== 'dim') {
      return fail('invalid_plan', 'sort.field 只能是 value 或 dim')
    }
    if (dir !== 'asc' && dir !== 'desc') {
      return fail('invalid_plan', 'sort.dir 只能是 asc 或 desc')
    }
    sort = { field, dir }
  } else {
    sort = { field: 'value', dir: 'desc' }
  }

  let limit = metric.defaultLimit
  if (raw.limit !== undefined && raw.limit !== null) {
    const n = Number(raw.limit)
    if (!Number.isFinite(n)) return fail('invalid_plan', 'limit 必须是数字')
    limit = Math.min(ASK_LIMITS.maxRows, Math.max(1, Math.floor(n)))
  }

  const plan: AskQueryPlan = {
    metric: metric.id,
    groupBy,
    sort,
    limit,
  }
  if (timeRes.time) plan.time = timeRes.time
  if (Object.keys(filtersRes.filters).length) plan.filters = filtersRes.filters
  return { ok: true, plan }
}

export function validateClarify(raw: unknown): AskClarifyOutcome {
  if (!isRecord(raw)) {
    return { kind: 'error', code: 'invalid_plan', message: '澄清对象格式错误' }
  }
  const question = typeof raw.needClarify === 'string' ? raw.needClarify.trim() : ''
  if (!question || question.length > 300) {
    return { kind: 'error', code: 'invalid_plan', message: '澄清文案缺失或过长' }
  }
  const optionsRaw = Array.isArray(raw.options) ? raw.options : []
  if (!optionsRaw.length || optionsRaw.length > 4) {
    return { kind: 'error', code: 'invalid_plan', message: '澄清选项须为 1–4 个' }
  }
  const options: AskClarifyResponse['options'] = []
  for (const item of optionsRaw) {
    if (!isRecord(item)) {
      return { kind: 'error', code: 'invalid_plan', message: '澄清选项格式错误' }
    }
    const label = typeof item.label === 'string' ? item.label.trim() : ''
    if (!label || label.length > 60) {
      return { kind: 'error', code: 'invalid_plan', message: '澄清选项 label 缺失或过长' }
    }
    const validated = validatePlan(item.plan)
    if (!validated.ok) {
      return {
        kind: 'error',
        code: validated.code,
        message: `澄清选项「${label}」计划非法：${validated.message}`,
        hint: validated.hint,
      }
    }
    options.push({ label, plan: validated.plan })
  }
  return {
    kind: 'clarify',
    clarify: { ok: true, needClarify: question, question: '', options },
  }
}

function normalizeQuestionKey(s: string): string {
  return String(s || '')
    .replace(/\s+/g, '')
    .replace(/[?？。.!！,，、；;：:]/g, '')
    .trim()
}

export function findAskChip(question: string): AskChip | undefined {
  const q = normalizeQuestionKey(question)
  if (!q) return undefined
  return ASK_CHIPS.find(
    (c) => normalizeQuestionKey(c.question) === q || normalizeQuestionKey(c.label) === q,
  )
}

const DISAMBIGUATE_RE =
  /最久|最长|时长|小时|排行|排名|top|原因|占比|哪些|哪几台|状态|累计|非计划|明细|车间|分布|列表|汇总|多少台|几台|台数/
const STOP_AMBIGUOUS_RE = /(今天|今日).*停机.*(多少|几台|几个)|(多少|几台|几个).*停机/

/**
 * 固定歧义问法兜底（不依赖模型）：「今天停机多少？」既可能是当前停机台数，
 * 也可能是今日累计停机时长 → 先澄清再取数。仅在该问法没有任何消歧词时触发。
 */
export function matchDeterministicClarify(question: string): AskClarifyResponse | null {
  const q = normalizeQuestionKey(question)
  if (!q) return null
  if (!STOP_AMBIGUOUS_RE.test(q)) return null
  if (DISAMBIGUATE_RE.test(q)) return null
  const optionsRaw = [
    {
      label: '当前停机台数（实时状态）',
      plan: { metric: 'device_status_current', filters: { status: ['停机'] }, groupBy: ['workshop'] },
    },
    {
      label: '今日非计划停机累计时长',
      plan: { metric: 'downtime_today_nonplan' },
    },
    {
      label: '今日停机最久的前 10 台设备',
      plan: {
        metric: 'downtime_today_nonplan',
        groupBy: ['equipment'],
        sort: { field: 'value', dir: 'desc' },
        limit: 10,
      },
    },
  ]
  const options: AskClarifyResponse['options'] = []
  for (const item of optionsRaw) {
    const v = validatePlan(item.plan)
    if (!v.ok) return null
    options.push({ label: item.label, plan: v.plan })
  }
  return {
    ok: true,
    needClarify: '你说的「今天停机多少」是指当前处于停机状态的设备台数，还是今日非计划停机累计时长？',
    question,
    options,
  }
}

function defaultSystemPrompt(): string {
  return [
    '你是工厂设备分析助手的查询计划生成器。',
    '只能输出一个 JSON 对象，不要输出解释、Markdown 或代码块。',
    '只能使用用户消息「指标目录」里出现的 metric、维度、过滤字段与枚举值。',
    '禁止输出接口路径、URL、Pid、SQL、condition 或任何取数/计算过程；数值由系统确定性计算。',
    '用户问题有歧义时输出 {"needClarify":"...","options":[{"label":"...","plan":{...}}]}（1–4 个合法计划）。',
    '一次只选一个主指标；多意图时取主指标，其余在 plan 外不要编造。',
    '时间默认使用指标默认时间窗；历史类指标时间跨度最长 31 天；最多 2 个分组维度；limit 1–50。',
    '追问可参考 lastPlan 的过滤/分组/时间条件，但必须服从当前问题。',
  ].join('\n')
}

function readAskPrompt(): string {
  try {
    const file = join(assetsRoot(), 'prompts', 'ask-data.md')
    if (existsSync(file)) {
      const text = readFileSync(file, 'utf8').trim()
      if (text) return text
    }
  } catch {
    // 读不到就用内置兜底
  }
  return defaultSystemPrompt()
}

/** 裁剪后的指标目录（注入 LLM user 消息，控制在几百 token） */
export function buildCatalogPromptText(): string {
  const lines: string[] = ['# 指标目录（只能用这里出现的 id / 字段 / 值）']
  for (const m of ASK_METRICS) {
    const fv = Object.entries(m.filterValues)
      .map(([k, vals]) => `${k}=[${vals.join('|')}]`)
      .join(' ')
    const defaultTime = m.defaultTime ? askTimeLabel(m.defaultTime) : '无'
    lines.push(
      `- ${m.id}（${m.label}）：${m.description}；单位=${m.unit}；维度=[${m.dimensions.join(',')}]；过滤=[${m.filters.join(',')}]；枚举值 ${fv || '无'}；时间模式=${m.timeMode}，默认时间=${defaultTime}；默认分组=[${m.defaultGroupBy.join(',')}]；默认limit=${m.defaultLimit}；口径=${m.calibre}`,
    )
  }
  lines.push(`# 限制：最多 ${MAX_GROUP_BY} 个分组维度；limit 1..${ASK_LIMITS.maxRows}；历史时间跨度 ≤ ${ASK_LIMITS.historyMaxDays} 天。`)
  lines.push(`# 维度说明：${Object.entries(ASK_DIM_LABELS).map(([k, v]) => `${k}=${v}`).join('，')}`)
  lines.push('# 输出格式：{"metric":"...","time":{"preset":"today|yesterday|last7d|last30d|thisMonth|custom(from,to)"},"filters":{...},"groupBy":["..."],"sort":{"field":"value|dim","dir":"asc|desc"},"limit":10}')
  lines.push('# 或澄清：{"needClarify":"...","options":[{"label":"...","plan":{...}}]}')
  return lines.join('\n')
}

function extractJsonObject(text: string): unknown | null {
  let raw = String(text || '').trim()
  if (!raw) return null
  raw = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim()
  try {
    return JSON.parse(raw)
  } catch {
    // 尝试截取首个完整 JSON 对象
  }
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(raw.slice(start, end + 1))
    } catch {
      return null
    }
  }
  return null
}

export type AskLlmFn = (system: string, user: string) => Promise<string>

export async function generateAskPlan(
  question: string,
  lastPlan?: AskQueryPlan | null,
  opts?: { now?: Date; llm?: AskLlmFn },
): Promise<AskPlanOutcome> {
  const q = String(question || '').trim()
  if (!q) return { kind: 'error', code: 'invalid_plan', message: '问题不能为空' }
  if (q.length > 500) {
    return { kind: 'error', code: 'over_limit', message: '问题过长（≤500 字）', hint: '请精简描述' }
  }

  const chip = findAskChip(q)
  if (chip) {
    const v = validatePlan(chip.plan, opts)
    if (v.ok) return { kind: 'plan', plan: v.plan }
    return { kind: 'error', code: v.code, message: v.message, hint: v.hint }
  }

  const clarify = matchDeterministicClarify(q)
  if (clarify) return { kind: 'clarify', clarify }

  let lastPlanText = ''
  if (lastPlan) {
    const v = validatePlan(lastPlan, opts)
    if (v.ok) lastPlanText = `\n# 上一轮已执行计划（仅作追问参考）：${JSON.stringify(v.plan)}`
  }
  const system = readAskPrompt()
  const baseUser = `${buildCatalogPromptText()}${lastPlanText}\n# 用户问题\n${q}`
  let user = baseUser
  const llm = opts?.llm || chatComplete

  let lastError: { code: AskErrorCode; message: string; hint?: string } | null = null
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let content: string
    try {
      content = await llm(system, user)
    } catch (e) {
      if (e instanceof LlmError) {
        if (e.code === 'not_configured') {
          return {
            kind: 'error',
            code: 'not_configured',
            message: e.message,
            hint: '请到 WorkBuddy「系统配置」填写 deepseek；也可直接点上方快捷问题（无需模型）',
          }
        }
        return { kind: 'error', code: 'llm_error', message: e.message, hint: '模型调用失败，请稍后重试' }
      }
      return {
        kind: 'error',
        code: 'llm_error',
        message: e instanceof Error ? e.message : String(e),
        hint: '模型调用失败，请稍后重试',
      }
    }

    const parsed = extractJsonObject(content)
    if (!parsed) {
      lastError = {
        code: 'invalid_plan',
        message: '模型未返回合法 JSON 查询计划',
        hint: '请重试或换一种问法',
      }
      user = `${baseUser}\n# 上次输出不是合法 JSON，请只输出一个 JSON 对象（不要 Markdown 或解释）。`
      continue
    }

    if (isRecord(parsed) && parsed.needClarify !== undefined && parsed.metric === undefined) {
      const out = validateClarify(parsed)
      if (out.kind === 'clarify') return { ...out, clarify: { ...out.clarify, question: q } }
      lastError = { code: out.code, message: out.message, hint: out.hint }
      user = `${baseUser}\n# 上次澄清对象未通过校验（${out.code}: ${out.message}），请修正后重新只输出一个 JSON 对象。`
      continue
    }

    const v = validatePlan(parsed, opts)
    if (v.ok) return { kind: 'plan', plan: v.plan }
    lastError = { code: v.code, message: v.message, hint: v.hint }
    user = `${baseUser}\n# 上次查询计划未通过校验（${v.code}: ${v.message}）。请修正后重新只输出一个合法 JSON 计划，只能使用目录里的字段与枚举值。`
  }

  const err = lastError || { code: 'invalid_plan' as AskErrorCode, message: '无法生成合法查询计划' }
  return { kind: 'error', code: err.code, message: err.message, hint: err.hint }
}

export function formatAskPlanBrief(plan: AskQueryPlan): string {
  const metric = getAskMetric(plan.metric)
  const parts: string[] = []
  if (plan.time) parts.push(askTimeLabel(plan.time))
  if (plan.groupBy?.length) parts.push(`按${plan.groupBy.map((d) => ASK_DIM_LABELS[d] || d).join('、')}分组`)
  if (plan.limit) parts.push(`Top${plan.limit}`)
  return `${metric?.label || plan.metric}${parts.length ? `（${parts.join('，')}）` : ''}`
}
