import type { ConnectorConfig, MesKind, QueryResult } from '../types.js'
import { mockQuery } from './mock-data.js'
import { probeDingtaiMes, queryDingtaiMes } from './mes_dingtai.js'
import { readWorkbuddyMes } from '../workbuddy_mes.js'

const KINDS = new Set<MesKind>([
  'work_order',
  'yield',
  'scrap',
  'wip',
  'oee',
  'inventory',
  'capacity',
  'output',
])

/** http（鼎泰）当前可取 oee/capacity；其余 kind 会返回 kind_unsupported。mock 仍可演示全量。 */
export const MES_KIND_HELP =
  'work_order | yield | scrap | wip | oee | inventory | capacity | output'

const CLIP_CHARS = 8000
const CLIP_ITEMS = 40

const STATUS_LABELS: Record<string, string> = {
  pending: '待生产',
  in_progress: '生产中',
  completed: '已完成',
  closed: '已关闭',
  cancelled: '已取消',
  draft: '草稿',
}

const DATE_KEYS = [
  'planned_start_time',
  'planned_end_time',
  'actual_start_time',
  'actual_end_time',
  'created_at',
  'updated_at',
  'create_time',
  'plan_start',
]

/** JSON 字符串内不允许的裸控制字符（保留 \t \n \r）。 */
const BARE_CONTROLS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g

export function normalizeMesKind(raw: string): MesKind | null {
  const s = String(raw || '').trim() as MesKind
  return KINDS.has(s) ? s : null
}

/** mock 用面板开关；http 时只读系统配置（设备MES / workbuddy-mes.yaml），不采用插件账本密钥。 */
export function resolveMesConnector(cfg: ConnectorConfig): ConnectorConfig {
  if (cfg.mode === 'mock') return cfg
  const wb = readWorkbuddyMes()
  return {
    ...cfg,
    baseUrl: wb.baseUrl,
    username: wb.username,
    password: wb.password,
    token: wb.token,
    // 鼎泰企业码以系统配置为准；勿默认成「江西中软」以免登错租户
    enterpriseCode: wb.enterpriseCode || cfg.enterpriseCode.trim() || '',
  }
}

function mesError(code: string, message: string): Error {
  const err = new Error(message)
  ;(err as Error & { code?: string }).code = code
  return err
}

/** 清洗后再 parse；禁止把截断后的半截 JSON 丢给 JSON.parse。 */
export function parseMesJson(text: string): unknown {
  const raw = String(text || '')
  const cleaned = raw.replace(BARE_CONTROLS, ' ')
  try {
    return JSON.parse(cleaned)
  } catch (first) {
    try {
      return JSON.parse(raw)
    } catch (second) {
      const msg = second instanceof Error ? second.message : String(second)
      const firstMsg = first instanceof Error ? first.message : String(first)
      throw mesError('mes_failed', `MES 响应不是合法 JSON：${msg || firstMsg}`)
    }
  }
}

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
}

function itemsOf(data: unknown): unknown[] {
  if (Array.isArray(data)) return data
  const rec = asRecord(data)
  return Array.isArray(rec.items) ? rec.items : []
}

export function rowDateYmd(row: Record<string, unknown>): string {
  for (const k of DATE_KEYS) {
    const s = String(row[k] ?? '').slice(0, 10)
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s
  }
  return ''
}

export function countByStatus(items: unknown[]): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const row of items) {
    if (!row || typeof row !== 'object') continue
    const s = String((row as Record<string, unknown>).status || 'unknown').trim() || 'unknown'
    counts[s] = (counts[s] || 0) + 1
  }
  return counts
}

/** 工单列表按用户窗口过滤；无日期字段的行计入 undated，不混进窗口合计。 */
export function filterItemsByDate(data: unknown, from: string, to: string): unknown {
  const fromY = from.trim()
  const toY = to.trim()
  if (!fromY && !toY) return data
  const rec = Array.isArray(data) ? { items: data, total: data.length } : asRecord(data)
  const src = itemsOf(data)
  if (!src.length && !Array.isArray(rec.items)) return data
  const kept: unknown[] = []
  let undated = 0
  for (const row of src) {
    if (!row || typeof row !== 'object') {
      kept.push(row)
      continue
    }
    const d = rowDateYmd(row as Record<string, unknown>)
    if (!d) {
      undated += 1
      continue
    }
    if (fromY && d < fromY) continue
    if (toY && d > toY) continue
    kept.push(row)
  }
  return {
    ...rec,
    items: kept,
    total: kept.length,
    date_from: fromY || undefined,
    date_to: toY || undefined,
    fetched: src.length,
    undated,
    statusCounts: countByStatus(kept),
    statusLabels: STATUS_LABELS,
  }
}

function clipListEnvelope(rec: Record<string, unknown>, items: unknown[]): Record<string, unknown> {
  const statusCounts = rec.statusCounts && typeof rec.statusCounts === 'object'
    ? rec.statusCounts
    : countByStatus(items)
  const build = (slice: unknown[]) => ({
    truncated: true,
    total: rec.total ?? items.length,
    page: rec.page,
    page_size: rec.page_size,
    date_from: rec.date_from,
    date_to: rec.date_to,
    fetched: rec.fetched ?? items.length,
    undated: rec.undated,
    pages_fetched: rec.pages_fetched,
    itemCount: items.length,
    kept: slice.length,
    statusCounts,
    statusLabels: STATUS_LABELS,
    items: slice,
  })
  let n = Math.min(CLIP_ITEMS, items.length)
  let out = build(items.slice(0, n))
  while (JSON.stringify(out).length > CLIP_CHARS && n > 5) {
    n = Math.max(5, Math.floor(n / 2))
    out = build(items.slice(0, n))
  }
  if (JSON.stringify(out).length > CLIP_CHARS) {
    return {
      truncated: true,
      total: rec.total ?? items.length,
      date_from: rec.date_from,
      date_to: rec.date_to,
      fetched: rec.fetched ?? items.length,
      undated: rec.undated,
      itemCount: items.length,
      kept: 0,
      statusCounts,
      statusLabels: STATUS_LABELS,
      items: [],
    }
  }
  return out
}

/**
 * 鼎泰 MONITOR 快照：宁可丢掉 non_running，也要保住 plant_oee / points / bottom / alarms。
 * 禁止落成 { truncated, preview, keys } 把报警清单砍没。
 */
export function clipDingtaiSnapshot(data: Record<string, unknown>): Record<string, unknown> {
  const core = (): Record<string, unknown> => ({
    protocol: data.protocol,
    period: data.period,
    source_api: data.source_api,
    oee: data.oee,
    plant_oee: data.plant_oee,
    plant_oee_rule: data.plant_oee_rule,
    availability: data.availability ?? null,
    performance: data.performance ?? null,
    quality: data.quality ?? null,
    rates_note: data.rates_note,
    device_count: data.device_count,
    running_count: data.running_count,
    non_running_count: data.non_running_count,
    alarm_count: data.alarm_count,
    points: data.points,
    bottom_by_workshop: data.bottom_by_workshop,
    alarms: data.alarms,
    devices_note: data.devices_note,
  })
  let out: Record<string, unknown> = { ...core(), non_running: data.non_running }
  if (JSON.stringify(out).length <= CLIP_CHARS) return out
  out = {
    ...core(),
    non_running: Array.isArray(data.non_running) ? (data.non_running as unknown[]).slice(0, 12) : [],
    clip_note: 'non_running 已裁到 12 台，alarms/bottom 保留',
  }
  if (JSON.stringify(out).length <= CLIP_CHARS) return out
  out = { ...core(), clip_note: '已省略 non_running，alarms/bottom/points 保留' }
  if (JSON.stringify(out).length <= CLIP_CHARS) return out
  const alarms = Array.isArray(data.alarms) ? (data.alarms as Record<string, unknown>[]) : []
  return {
    ...core(),
    alarms: alarms.map((a) => ({
      equipment_code: a.equipment_code,
      workshop_code: a.workshop_code,
      status: a.status,
      oee_pct: a.oee_pct,
    })),
    clip_note: 'alarms 已精简字段；清单条数未砍',
  }
}

/**
 * 超长 MES 结果按列表结构裁剪，禁止 JSON.parse(截断字符串)。
 * 旧实现 truncate 到 7988 再插入换行，会在 position 7988 报 Bad control character。
 */
export function clipData(data: unknown): unknown {
  try {
    const text = JSON.stringify(data)
    if (text.length <= CLIP_CHARS) return data
    if (Array.isArray(data)) return clipListEnvelope({ items: data, total: data.length }, data)
    if (data && typeof data === 'object') {
      const rec = data as Record<string, unknown>
      if (rec.protocol === 'dingtai' && (rec.bottom_by_workshop || rec.alarms || rec.points)) {
        return clipDingtaiSnapshot(rec)
      }
      const items = Array.isArray(rec.items) ? rec.items : null
      if (items) return clipListEnvelope(rec, items)
      return { truncated: true, preview: text.slice(0, 4000), keys: Object.keys(rec) }
    }
    return { truncated: true, preview: text.slice(0, 4000) }
  } catch (e) {
    return { truncated: true, preview: e instanceof Error ? e.message : 'clip_failed' }
  }
}

function dingtaiCredFrom(cfg: ConnectorConfig) {
  const wb = readWorkbuddyMes()
  return {
    baseUrl: cfg.baseUrl,
    username: cfg.username,
    password: cfg.password,
    token: cfg.token,
    enterpriseCode: cfg.enterpriseCode || wb.enterpriseCode,
    instanceId: wb.instanceId,
  }
}

export async function probeMes(cfg: ConnectorConfig): Promise<QueryResult> {
  const live = resolveMesConnector(cfg)
  if (live.mode === 'mock') {
    return { ok: true, source: 'mock', detail: 'mock 模式无需连真实 MES，演示工单 WO-20260918-01 可用' }
  }
  if (!live.baseUrl.trim()) {
    return {
      ok: false,
      source: 'none',
      code: 'connector_unconfigured',
      detail: '未配置 MES。请到「系统设置 → 设备MES」填写访问地址（与设备分析同一份配置）',
    }
  }
  return probeDingtaiMes(dingtaiCredFrom(live))
}

export async function queryMes(
  cfg: ConnectorConfig | undefined,
  kindRaw: string,
  keyword: string,
  from = '',
  to = '',
): Promise<QueryResult> {
  void from
  void to
  if (!cfg || !cfg.enabled) {
    return {
      ok: false,
      source: 'none',
      code: 'connector_disabled',
      detail: 'MES 连接器未启用。请到左侧栏「专家·技能·连接器」打开公司 MES，或使用现网 mes_ask。',
    }
  }
  const kind = normalizeMesKind(kindRaw)
  if (!kind) {
    return {
      ok: false,
      source: 'none',
      code: 'invalid_kind',
      detail: `kind 只允许 ${MES_KIND_HELP}`,
    }
  }
  const live = resolveMesConnector(cfg)
  if (live.mode === 'mock') return mockQuery(kind, keyword)

  if (!live.baseUrl.trim()) {
    return {
      ok: false,
      source: 'none',
      code: 'connector_unconfigured',
      detail:
        '未配置 MES。请到「系统设置 → 设备MES」填写访问地址（与设备分析同一份 workbuddy-mes.yaml），或本连接器改用 mock 演示。',
    }
  }

  // 系统配置现为鼎泰 MES：走鼎泰协议，不再打中软风格 /api/auth/login、/api/device/oee（会超时）。
  const dingtai = await queryDingtaiMes(dingtaiCredFrom(live), kind)
  if (dingtai.data !== undefined) {
    return { ...dingtai, data: clipData(dingtai.data) }
  }
  return dingtai
}
