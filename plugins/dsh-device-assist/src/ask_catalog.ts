/**
 * 问数语义层：指标 / 维度 / 过滤 / 口径 / 快捷问题注册表（写死，模型不可改）。
 * MES 只读；不暴露任何写接口或任意表单 Pid。
 */
import type {
  AskCatalogDimension,
  AskCatalogMetric,
  AskChip,
  AskDimension,
  AskLimits,
  AskTime,
} from './types.js'

export const ASK_LIMITS: AskLimits = {
  maxRows: 50,
  repairRowCap: 300,
  pendingRowCap: 200,
  historyMaxDays: 31,
}

export const ASK_DIM_LABELS: Record<AskDimension, string> = {
  workshop: '车间',
  equipment: '设备',
  status: '状态',
  reason: '停机原因',
  fault: '故障类型',
  urgent: '紧急程度',
  window: '到期窗口',
  kind: '排程类型',
  priority: '优先级',
  template: '模板',
  date: '日期',
}

export const ASK_STATUS_VALUES = ['运行中', '报警中', '停机', '离线', '待机', '状态未知']
export const ASK_REASON_VALUES = ['维修中', '离线', '报警', '其他停机']
export const ASK_REPAIR_STATUS_VALUES = ['待派工', '已派工', '维修中', '已完成', '已关闭']
export const ASK_WINDOW_VALUES = ['overdue', 'today', 'within3d', 'within7d', 'undated']
export const ASK_PDM_WINDOW_VALUES = ['immediate', 'within3d', 'within7d']
export const ASK_KIND_VALUES = ['maintain', 'inspect', 'repair_risk']
export const ASK_PRIORITY_VALUES = ['high', 'medium', 'low']

export const ASK_WINDOW_LABELS: Record<string, string> = {
  overdue: '已逾期',
  today: '今日到期',
  within3d: '1–3 日',
  within7d: '4–7 日',
  undated: '无日期',
}

export const ASK_PDM_WINDOW_LABELS: Record<string, string> = {
  immediate: '立即/今日',
  within3d: '1–3 日',
  within7d: '4–7 日',
}

export const ASK_KIND_LABELS: Record<string, string> = {
  maintain: '保养',
  inspect: '点检',
  repair_risk: '维修风险',
}

export const ASK_PRIORITY_LABELS: Record<string, string> = {
  high: '高',
  medium: '中',
  low: '低',
}

const STATUS_ALIASES: Record<string, string> = {
  运行: '运行中',
  工作: '运行中',
  工作中: '运行中',
  work: '运行中',
  运行中: '运行中',
  报警: '报警中',
  报警中: '报警中',
  alarm: '报警中',
  停机: '停机',
  stop: '停机',
  离线: '离线',
  offline: '离线',
  待机: '待机',
  等待: '待机',
  idle: '待机',
  状态未知: '状态未知',
  未知: '状态未知',
  unknown: '状态未知',
}

const REASON_ALIASES: Record<string, string> = {
  维修中: '维修中',
  故障维修中: '维修中',
  维修: '维修中',
  repair: '维修中',
  离线: '离线',
  offline: '离线',
  报警: '报警',
  alarm: '报警',
  其他停机: '其他停机',
  停机: '其他停机',
  stop_open: '其他停机',
  stop: '其他停机',
}

const WINDOW_ALIASES: Record<string, string> = {
  overdue: 'overdue',
  逾期: 'overdue',
  已逾期: 'overdue',
  超期: 'overdue',
  today: 'today',
  今日: 'today',
  今日到期: 'today',
  今天: 'today',
  within3d: 'within3d',
  '1-3日': 'within3d',
  '1–3日': 'within3d',
  '3日内': 'within3d',
  '3天内': 'within3d',
  within7d: 'within7d',
  '4-7日': 'within7d',
  '4–7日': 'within7d',
  '7日内': 'within7d',
  '7天内': 'within7d',
  undated: 'undated',
  无日期: 'undated',
  日期未知: 'undated',
}

const PDM_WINDOW_ALIASES: Record<string, string> = {
  immediate: 'immediate',
  立即: 'immediate',
  今日: 'immediate',
  今日到期: 'immediate',
  within3d: 'within3d',
  '1-3日': 'within3d',
  '1–3日': 'within3d',
  '3日内': 'within3d',
  within7d: 'within7d',
  '4-7日': 'within7d',
  '4–7日': 'within7d',
  '7日内': 'within7d',
}

const KIND_ALIASES: Record<string, string> = {
  maintain: 'maintain',
  inspect: 'inspect',
  repair_risk: 'repair_risk',
  保养: 'maintain',
  点检: 'inspect',
  维修风险: 'repair_risk',
  风险: 'repair_risk',
}

const PRIORITY_ALIASES: Record<string, string> = {
  high: 'high',
  medium: 'medium',
  low: 'low',
  高: 'high',
  中: 'medium',
  低: 'low',
}

export type AskEnumNormalizer = (raw: string) => string

function normalizeByAliases(aliases: Record<string, string>): AskEnumNormalizer {
  return (raw: string) => {
    const s = String(raw ?? '').trim()
    if (!s) return ''
    return aliases[s] || aliases[s.toLowerCase()] || ''
  }
}

export const normalizeAskStatus = normalizeByAliases(STATUS_ALIASES)
export const normalizeAskReason = normalizeByAliases(REASON_ALIASES)
export const normalizeAskWindow = normalizeByAliases(WINDOW_ALIASES)
export const normalizeAskPdmWindow = normalizeByAliases(PDM_WINDOW_ALIASES)
export const normalizeAskKind = normalizeByAliases(KIND_ALIASES)
export const normalizeAskPriority = normalizeByAliases(PRIORITY_ALIASES)

const DINGTAI_LEDGER_CALIBRE =
  '鼎泰设备台账表单分页（只读）按设备编号 ENo 去重计数；车间取台账 DeptNo。'
const MONITOR_ENDPOINT =
  'GET /api/cnc/Report/GetDeviceStatusBySp3?type=MONITOR&condition=PI:1;PS:1000;WN:CX|ZK'
const STOP_EP_ENDPOINTS = [
  'GET /api/cnc/Report/GetDeviceStatusBySp3?type=MONITOR',
  'GET /api/cnc/Report/GetDeviceStatusBySp3?type=EAP_RECORD',
]

export const ASK_METRICS: AskCatalogMetric[] = [
  {
    id: 'device_count',
    label: '设备台数',
    description: '设备台账按设备编号去重后的台数（可按车间/设备过滤）',
    calibre: DINGTAI_LEDGER_CALIBRE,
    unit: '台',
    valueLabel: '设备台数',
    timeMode: 'current',
    defaultTime: null,
    defaultLimit: 10,
    defaultGroupBy: [],
    dimensions: ['workshop', 'equipment'],
    filters: ['workshop', 'equipment'],
    filterValues: {},
    sourceLabel: '鼎泰 MES 设备台账（只读）',
    endpoints: ['POST /api/md/formdata/Page (设备台账，只读)'],
  },
  {
    id: 'device_status_current',
    label: '当前状态台数',
    description: '联机设备当前归一状态（运行中/报警中/停机/离线/待机）台数',
    calibre:
      '鼎泰 CNC MONITOR 按机台 CREAL_STATUS 归一为 运行中/报警中/停机/离线/待机/状态未知；仅覆盖成型/钻孔联机（CX/ZK）设备，台账其余设备无实时状态。',
    unit: '台',
    valueLabel: '台数',
    timeMode: 'current',
    defaultTime: null,
    defaultLimit: 10,
    defaultGroupBy: ['status'],
    dimensions: ['workshop', 'status', 'equipment'],
    filters: ['workshop', 'status', 'equipment'],
    filterValues: { status: ASK_STATUS_VALUES },
    sourceLabel: '鼎泰 MES CNC 联机 MONITOR（只读）',
    endpoints: [MONITOR_ENDPOINT],
  },
  {
    id: 'device_oee_current',
    label: '当前实时 OEE',
    description: '联机设备实时 OEE（MONITOR COEE，换算为 %）的平均值或按设备明细',
    calibre:
      '鼎泰 CNC MONITOR 的 COEE 实时值（0~1 换算为 %）算术平均，与驾驶舱厂级 OEE 同源；无 MONITOR 覆盖设备不计入分母；停机设备 OEE=0 仍计入。',
    unit: '%',
    valueLabel: 'OEE',
    timeMode: 'current',
    defaultTime: null,
    defaultLimit: 10,
    defaultGroupBy: [],
    dimensions: ['workshop', 'equipment'],
    filters: ['workshop', 'equipment'],
    filterValues: {},
    sourceLabel: '鼎泰 MES CNC 联机 MONITOR（只读）',
    endpoints: [MONITOR_ENDPOINT],
  },
  {
    id: 'workshop_oee_current',
    label: '车间综合稼动（当前 OEE）',
    description: '按设备所属产线（车间）分组统计当前 MONITOR COEE 平均值（%）',
    calibre:
      '鼎泰 CNC MONITOR 的 COEE 按设备所属产线（成型联机/钻孔联机/台账 DeptNo）算术平均（%），与驾驶舱厂级 OEE 同源；不额外请求 type=WHOLE，非联机车间无数据。',
    unit: '%',
    valueLabel: '平均 OEE',
    timeMode: 'current',
    defaultTime: null,
    defaultLimit: 10,
    defaultGroupBy: ['workshop'],
    dimensions: ['workshop'],
    filters: ['workshop'],
    filterValues: {},
    sourceLabel: '鼎泰 MES CNC 联机 MONITOR（只读）',
    endpoints: [MONITOR_ENDPOINT],
  },
  {
    id: 'downtime_today_nonplan',
    label: '今日非计划停机时长',
    description: '今日 00:00（上海时区）起各设备非计划停机累计时长（小时），可分设备/车间/原因',
    calibre:
      '今日 00:00（上海时区）起累计非计划停机时长（秒→小时，保留 2 位），与总览「今日非计划停机」同源：来源=EAP_RECORD 轨迹积分 / MONITOR AlarmTime（单调取大）；原因分桶=有开修单归「维修中」，否则按状态拆「离线/报警/其他停机」。',
    unit: '小时',
    valueLabel: '非计划停机时长',
    timeMode: 'today',
    defaultTime: { preset: 'today' },
    defaultLimit: 10,
    defaultGroupBy: ['equipment'],
    dimensions: ['workshop', 'equipment', 'reason'],
    filters: ['workshop', 'equipment', 'reason'],
    filterValues: { reason: ASK_REASON_VALUES },
    sourceLabel: '鼎泰 MES 停机账本（只读）',
    endpoints: STOP_EP_ENDPOINTS,
  },
  {
    id: 'downtime_daily_nonplan',
    label: '按日非计划停机时长',
    description:
      '近 N 日（默认近 10 天，最长 10 天）联机非计划停机按日小时；缺日不造 0；当日与总览停机账本对齐',
    calibre:
      '仅 CX/ZK 联机。历史日：稼动小时表（TBL_EAP_OEE）按机过滤后的 CSTOP+COFFLINE+CALARM 按日合计；' +
      '当日：总览非计划停机账本（与「今日非计划停机」同数），不用稀疏 EAP 重算。' +
      '单机单日≤24h（今日≤已过秒数）。某日无有据行 → 不产出该日数值（禁止写成停机 0）。' +
      'EAP_RECORD 近实时通常无历史日，不能单独支撑多日趋势。不是 OEE 趋势。',
    unit: '小时',
    valueLabel: '非计划停机时长',
    timeMode: 'range',
    defaultTime: { preset: 'last10d' },
    defaultLimit: 10,
    defaultGroupBy: ['date'],
    dimensions: ['date', 'workshop', 'equipment'],
    filters: ['workshop', 'equipment'],
    filterValues: {},
    sourceLabel: '鼎泰 MES 稼动小时表 + 当日停机账本（只读）',
    endpoints: [
      'POST /api/md/formdata/Page Pid=234748346933318（按机+日期）',
      '总览停机账本 stopByCode',
    ],
  },
  {
    id: 'repair_count',
    label: '维修单量',
    description: '按报修时间（CAPPLY_DATE）统计的维修单数量，可按车间/状态/故障类型/设备/日期分组',
    calibre:
      '鼎泰维修单 GetRepairDatas（只读），按 CREPAIR_CODE 去重计数，时间按 CAPPLY_DATE（上海时区，含首尾）；单次最多 3 页×100 条，截断会在数据缺口注明；状态取 CSTATUS_NAME 原文。',
    unit: '单',
    valueLabel: '维修单量',
    timeMode: 'range',
    defaultTime: { preset: 'last7d' },
    defaultLimit: 10,
    defaultGroupBy: [],
    dimensions: ['workshop', 'status', 'fault', 'urgent', 'equipment', 'date'],
    filters: ['workshop', 'status', 'fault', 'urgent', 'equipment'],
    filterValues: { status: ASK_REPAIR_STATUS_VALUES },
    sourceLabel: '鼎泰 MES 维修单（只读）',
    endpoints: ['GET /api/eam/Repair/GetRepairDatas'],
  },
  {
    id: 'repair_open_count',
    label: '未闭环维修单量',
    description: '未关闭（状态非关闭/完成/作废/取消且无结束时间）的维修单数量',
    calibre:
      '同 repair_count：鼎泰维修单 GetRepairDatas（只读），仅保留未关闭维修单（状态非关闭/完成/作废/取消且无结束时间），按 CREPAIR_CODE 去重；默认近 30 天；单次最多 3 页×100 条，截断会在数据缺口注明。',
    unit: '单',
    valueLabel: '未闭环维修单量',
    timeMode: 'range',
    defaultTime: { preset: 'last30d' },
    defaultLimit: 10,
    defaultGroupBy: [],
    dimensions: ['workshop', 'fault', 'urgent', 'equipment', 'date'],
    filters: ['workshop', 'status', 'fault', 'urgent', 'equipment'],
    filterValues: { status: ASK_REPAIR_STATUS_VALUES },
    sourceLabel: '鼎泰 MES 维修单（只读）',
    endpoints: ['GET /api/eam/Repair/GetRepairDatas'],
  },
  {
    id: 'maintain_pending_count',
    label: '待保养任务数',
    description: '当前待保养任务数量，按窗口/车间/设备/模板分组',
    calibre:
      '鼎泰待保养任务 GetWaitingTasks（只读），过滤已关闭/作废后按任务计数；窗口由 CTASK_STAND_TIME_E 计算：已逾期/今日/1–3 日/4–7 日/无日期；仅统计 7 日内主表（与预测性维护页同源），无日期不猜 dueAt。',
    unit: '条',
    valueLabel: '待保养任务数',
    timeMode: 'current',
    defaultTime: null,
    defaultLimit: 10,
    defaultGroupBy: [],
    dimensions: ['workshop', 'equipment', 'window', 'template'],
    filters: ['workshop', 'window', 'equipment', 'template'],
    filterValues: { window: ASK_WINDOW_VALUES },
    sourceLabel: '鼎泰 MES 待保养任务（只读）',
    endpoints: ['GET /api/eam/Maintain/GetWaitingTasks'],
  },
  {
    id: 'inspect_pending_count',
    label: '待点检任务数',
    description: '当前待点检任务数量，按窗口/车间/设备/模板分组',
    calibre:
      '鼎泰待点检任务 GetWaitingTasks（只读，请求带今日前后各 7 日窗），过滤已完成/关闭后按任务计数；窗口口径同待保养；仅统计 7 日内主表（与预测性维护页同源）。',
    unit: '条',
    valueLabel: '待点检任务数',
    timeMode: 'current',
    defaultTime: null,
    defaultLimit: 10,
    defaultGroupBy: [],
    dimensions: ['workshop', 'equipment', 'window', 'template'],
    filters: ['workshop', 'window', 'equipment', 'template'],
    filterValues: { window: ASK_WINDOW_VALUES },
    sourceLabel: '鼎泰 MES 待点检任务（只读）',
    endpoints: ['GET /api/dt/Report/GetWaitingTasks'],
  },
  {
    id: 'pdm_schedule_count',
    label: '提前排程条数',
    description: '预测性维护提前排程条目数（与预测性维护页同源）',
    calibre:
      '复用预测性维护排程条目（listPdmSchedule，窗口 ≤7 日主表，与「预测性维护」页同源）计数；kind=保养/点检/维修风险；不另算一套规则。',
    unit: '条',
    valueLabel: '排程条数',
    timeMode: 'current',
    defaultTime: null,
    defaultLimit: 10,
    defaultGroupBy: [],
    dimensions: ['kind', 'window', 'priority', 'workshop'],
    filters: ['kind', 'window', 'priority', 'workshop'],
    filterValues: {
      kind: ASK_KIND_VALUES,
      window: ASK_PDM_WINDOW_VALUES,
      priority: ASK_PRIORITY_VALUES,
    },
    sourceLabel: '预测性维护排程（MES 只读语义层）',
    endpoints: ['复用待保养/待点检/维修风险排程（只读 MES）'],
  },
]

export const ASK_DIMENSIONS: AskCatalogDimension[] = [
  { id: 'workshop', label: '车间', description: '台账 DeptNo 或联机产线' },
  { id: 'equipment', label: '设备', description: '设备编码/名称' },
  { id: 'status', label: '状态', description: 'MONITOR CREAL_STATUS 归一' },
  { id: 'reason', label: '停机原因', description: '维修中/离线/报警/其他停机' },
  { id: 'fault', label: '故障类型', description: 'CERROR_NAME / CERROR_CODE' },
  { id: 'urgent', label: '紧急程度', description: '紧急/普通' },
  { id: 'window', label: '到期窗口', description: '已逾期/今日到期/1–3 日/4–7 日/无日期' },
  { id: 'kind', label: '排程类型', description: '保养/点检/维修风险' },
  { id: 'priority', label: '优先级', description: '高/中/低' },
  { id: 'template', label: '模板', description: '保养/点检模板名称或编号' },
  {
    id: 'date',
    label: '日期',
    description: '自然日（YYYY-MM-DD，上海时区；维修=报修日，按日停机=EAP 轨迹日）',
  },
]

export const ASK_CHIPS: AskChip[] = [
  {
    id: 'status-by-workshop',
    label: '当前各车间状态',
    question: '当前各车间设备状态分布',
    plan: { metric: 'device_status_current', groupBy: ['workshop', 'status'] },
  },
  {
    id: 'oee-by-workshop',
    label: '当前各车间 OEE',
    question: '当前各车间平均 OEE 是多少',
    plan: { metric: 'workshop_oee_current' },
  },
  {
    id: 'stop-top10',
    label: '今日停机 Top10',
    question: '今天非计划停机最久的前 10 台设备',
    plan: {
      metric: 'downtime_today_nonplan',
      groupBy: ['equipment'],
      sort: { field: 'value', dir: 'desc' },
      limit: 10,
    },
  },
  {
    id: 'stop-reason',
    label: '今日停机原因占比',
    question: '今日非计划停机原因占比',
    plan: { metric: 'downtime_today_nonplan', groupBy: ['reason'] },
  },
  {
    id: 'stop-daily-10d',
    label: '近10天停机趋势',
    question: '近 10 天非计划停机趋势',
    plan: {
      metric: 'downtime_daily_nonplan',
      time: { preset: 'last10d' },
      groupBy: ['date'],
      sort: { field: 'dim', dir: 'asc' },
      limit: 10,
    },
  },
  {
    id: 'repair-7d-workshop',
    label: '近7天维修单量',
    question: '近 7 天各车间维修单量',
    plan: {
      metric: 'repair_count',
      time: { preset: 'last7d' },
      groupBy: ['workshop'],
    },
  },
  {
    id: 'repair-pending-dispatch',
    label: '待派工维修单',
    question: '待派工维修单还有多少张，按故障类型分',
    plan: {
      metric: 'repair_count',
      time: { preset: 'last30d' },
      filters: { status: ['待派工'] },
      groupBy: ['fault'],
    },
  },
  {
    id: 'maintain-window',
    label: '待保养窗口分布',
    question: '待保养任务按到期窗口分布',
    plan: { metric: 'maintain_pending_count', groupBy: ['window'] },
  },
  {
    id: 'inspect-overdue',
    label: '待点检逾期',
    question: '已逾期的点检任务有多少',
    plan: {
      metric: 'inspect_pending_count',
      filters: { window: ['overdue'] },
    },
  },
  {
    id: 'pdm-kind',
    label: '提前排程类型分布',
    question: '提前排程按类型分布',
    plan: { metric: 'pdm_schedule_count', groupBy: ['kind'] },
  },
]

const METRIC_BY_ID = new Map(ASK_METRICS.map((m) => [m.id, m]))

export function getAskMetric(id: string): AskCatalogMetric | undefined {
  return METRIC_BY_ID.get(String(id || '').trim())
}

export function listAskCatalogBase(): {
  metrics: AskCatalogMetric[]
  dimensions: AskCatalogDimension[]
  chips: AskChip[]
  limits: AskLimits
} {
  return {
    metrics: ASK_METRICS,
    dimensions: ASK_DIMENSIONS,
    chips: ASK_CHIPS,
    limits: ASK_LIMITS,
  }
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

/** 上海时区自然日 YYYY-MM-DD */
export function shanghaiYmdOf(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now)
}

export function parseYmd(ymd: string): { y: number; m: number; d: number } | null {
  const m = String(ymd || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (!m) return null
  const y = Number(m[1])
  const mo = Number(m[2])
  const d = Number(m[3])
  const dt = new Date(Date.UTC(y, mo - 1, d))
  if (
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() + 1 !== mo ||
    dt.getUTCDate() !== d
  ) {
    return null
  }
  return { y, m: mo, d }
}

export function addDaysYmd(ymd: string, delta: number): string {
  const p = parseYmd(ymd)
  if (!p) return ymd
  const dt = new Date(Date.UTC(p.y, p.m - 1, p.d + delta))
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`
}

/** to - from 的天数差（不含首尾 +1） */
export function diffDaysYmd(from: string, to: string): number {
  const a = parseYmd(from)
  const b = parseYmd(to)
  if (!a || !b) return NaN
  const ms = Date.UTC(b.y, b.m - 1, b.d) - Date.UTC(a.y, a.m - 1, a.d)
  return Math.round(ms / 86400000)
}

export function askTimeLabel(time: AskTime): string {
  const preset = time.preset
  if (preset === 'today') return '今日'
  if (preset === 'yesterday') return '昨日'
  if (preset === 'last7d') return '近 7 天'
  if (preset === 'last10d') return '近 10 天'
  if (preset === 'last30d') return '近 30 天'
  if (preset === 'thisMonth') return '本月'
  if (preset === 'custom' && 'from' in time) return `${time.from} 至 ${time.to}`
  return String(preset)
}

export type AskTimeRange = {
  from: string
  to: string
  label: string
  days: number
}

/** 预设/自定义时间窗 → 上海自然日范围（含首尾） */
export function resolveAskTimeRange(raw: AskTime, now: Date = new Date()): AskTimeRange {
  const today = shanghaiYmdOf(now)
  const preset = String(raw.preset || '')
  let from = today
  let to = today
  if (preset === 'today') {
    from = today
    to = today
  } else if (preset === 'yesterday') {
    from = addDaysYmd(today, -1)
    to = from
  } else if (preset === 'last7d') {
    from = addDaysYmd(today, -6)
    to = today
  } else if (preset === 'last10d') {
    from = addDaysYmd(today, -9)
    to = today
  } else if (preset === 'last30d') {
    from = addDaysYmd(today, -29)
    to = today
  } else if (preset === 'thisMonth') {
    from = `${today.slice(0, 8)}01`
    to = today
  } else if (preset === 'custom' && 'from' in raw) {
    from = raw.from
    to = raw.to
  }
  const diff = diffDaysYmd(from, to)
  return {
    from,
    to,
    label: askTimeLabel(raw),
    days: Number.isFinite(diff) ? diff + 1 : NaN,
  }
}
