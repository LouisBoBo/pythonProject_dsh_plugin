/**
 * 预测性维护：有据提前排程（规则 + 日历，P0 不训模型）。
 * MES 只读；无证据不产出条目。
 */
import { normalizeMaintTaskRows } from './adapters/mes_maintain.js'
import { listMockDevices, mockAlarms, mockHealth } from './mock/engine.js'
import { fetchRepairHistoryPool } from './repair_tickets.js'
import type {
  MaintTaskRow,
  PdmBadActor,
  PdmKind,
  PdmScheduleItem,
  PdmScheduleListResult,
  PdmScheduleSummary,
  RepairTicket,
} from './types.js'
import { shanghaiIso } from './util.js'
import {
  mesGetPdmContext,
  type MesPdmContext,
} from './adapters/mes_erp.js'

/** 复发：近 30 天同机同故障码 ≥ 此次数才计高信号 */
const RECURRENCE_MIN = 2
/** 今日非计划停机小时阈（中信号） */
const STOP_HOURS_DAY = 1.0
/** 近窗累计非计划停机小时阈 */
const STOP_HOURS_WINDOW = 2.0
/** 维修风险总分门槛 */
const REPAIR_RISK_SCORE_MIN = 2
/** 保养无日期默认窗 */
const DEFAULT_MAINT_WINDOW = 3
/** 点检无日期默认窗（开班前） */
const DEFAULT_INSPECT_WINDOW = 1

/** 鼎泰常见故障码 → 中文（无名称时兜底，禁止瞎编零件） */
const FAULT_CODE_ZH: Record<string, string> = {
  DQGZ: '电气故障',
  JXGZ: '机械故障',
  QTGZ: '其他故障',
  SBGZ: '设备故障',
  YLGZ: '液压故障',
  QYGZ: '气压故障',
}

/** 展示用故障名：优先 CERROR_NAME，其次常见码映射，最后原文码 */
export function humanFaultLabel(faultCode?: string, faultName?: string): string {
  const name = String(faultName || '').trim()
  if (name && name !== '未填故障类型' && name !== '未分类') return name
  const code = String(faultCode || '').trim().toUpperCase()
  if (code && FAULT_CODE_ZH[code]) return FAULT_CODE_ZH[code]
  if (code) return code
  return '未分类'
}

export type WindowResult = {
  windowDays: number
  priority: 'high' | 'medium' | 'low'
  dueAt: string | null
  overdueDays: number | null
  gaps: string[]
  /** false = 超出 7 日主表，不进排程 */
  inPrimary: boolean
}

function shanghaiYmd(d = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d)
}

function parseDueDate(raw: string | null | undefined): Date | null {
  const s = String(raw || '').trim()
  if (!s) return null
  // 常见：2026-12-16 / 2026-12-16 08:00:00 / 2026/12/16
  const m = s.match(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})/)
  if (!m) return null
  const y = Number(m[1])
  const mo = Number(m[2])
  const d = Number(m[3])
  if (!y || !mo || !d) return null
  // 用 UTC 正午避免时区日差抖动；日差按日历字符串比
  return new Date(Date.UTC(y, mo - 1, d, 12, 0, 0))
}

function ymdFromDate(d: Date): string {
  const y = d.getUTCFullYear()
  const m = String(d.getUTCMonth() + 1).padStart(2, '0')
  const day = String(d.getUTCDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function calendarDiffDays(dueYmd: string, todayYmd: string): number {
  const a = dueYmd.split('-').map(Number)
  const b = todayYmd.split('-').map(Number)
  const due = Date.UTC(a[0], a[1] - 1, a[2])
  const today = Date.UTC(b[0], b[1] - 1, b[2])
  return Math.round((due - today) / 86400000)
}

/** 去掉毫秒尾巴，便于人读：2026-12-15 07:50:00.000 → 2026-12-15 07:50 */
function fmtMesTime(raw: string | null | undefined): string {
  const s = String(raw || '').trim()
  if (!s) return '—'
  return s.replace(/\.\d+$/, '').replace(/:(\d{2}):(\d{2})$/, ':$1')
}

/** CTASK_TAG「1次/班->第1次」→「每班 1 次 · 当前第 1 次」 */
function humanCycleTag(tag: string | null | undefined): string {
  const s = String(tag || '').trim()
  if (!s) return ''
  const m = s.match(/^(\d+)\s*次\s*\/\s*(班|日|周|月|季|年)\s*(?:->|→)\s*(?:第\s*)?(\d+)\s*次?/)
  if (m) {
    const unit =
      m[2] === '班'
        ? '班'
        : m[2] === '日'
          ? '天'
          : m[2] === '周'
            ? '周'
            : m[2] === '月'
              ? '月'
              : m[2] === '季'
                ? '季'
                : '年'
    const per = unit === '班' ? '每班' : unit === '天' ? '每天' : `每${unit}`
    return `${per} ${m[1]} 次 · 当前第 ${m[3]} 次`
  }
  const latest = s.match(/^(\d+)\s*次\s*\/\s*(班|日|周|月|季|年)\s*(?:->|→)\s*最新/)
  if (latest) {
    const unit = latest[2]
    const per =
      unit === '班' ? '每班' : unit === '日' ? '每天' : `每${unit}`
    return `${per} ${latest[1]} 次 · 最新任务`
  }
  return s
}

function shortTemplateNo(no: string | null | undefined): string {
  const s = String(no || '').trim()
  if (!s) return ''
  if (s.length <= 18) return s
  return `…${s.slice(-10)}`
}

function humanMesStatus(raw: string | null | undefined): string {
  const s = String(raw || '').trim()
  if (!s) return ''
  if (s === '1') return '待执行'
  if (s === '2') return '进行中'
  if (s === '3') return '已完成'
  return s
}

/**
 * 保养/点检日历窗（纯函数，可单测）。
 * @param defaultNoDate 无日期时的默认 windowDays
 */
export function computeCalendarWindow(
  dueRaw: string | null | undefined,
  todayYmd: string,
  opts?: { defaultNoDate?: number; overdueHint?: boolean },
): WindowResult {
  const gaps: string[] = []
  const defaultNoDate = opts?.defaultNoDate ?? DEFAULT_MAINT_WINDOW
  const due = parseDueDate(dueRaw)
  if (!due) {
    gaps.push(
      defaultNoDate === DEFAULT_INSPECT_WINDOW
        ? '缺点检任务日期，按默认开班窗'
        : '缺计划时间，按默认 3 日窗',
    )
    return {
      windowDays: defaultNoDate,
      priority: 'medium',
      dueAt: null,
      overdueDays: null,
      gaps,
      inPrimary: true,
    }
  }
  const dueYmd = ymdFromDate(due)
  const diff = calendarDiffDays(dueYmd, todayYmd)
  const overdueHint = opts?.overdueHint || /逾期|超期|过期/.test(String(dueRaw || ''))

  if (diff < 0 || overdueHint) {
    return {
      windowDays: 0,
      priority: 'high',
      dueAt: dueYmd,
      overdueDays: Math.max(1, -diff || 1),
      gaps,
      inPrimary: true,
    }
  }
  if (diff === 0) {
    return {
      windowDays: 0,
      priority: 'high',
      dueAt: dueYmd,
      overdueDays: 0,
      gaps,
      inPrimary: true,
    }
  }
  if (diff >= 1 && diff <= 3) {
    return {
      windowDays: diff,
      priority: 'medium',
      dueAt: dueYmd,
      overdueDays: 0,
      gaps,
      inPrimary: true,
    }
  }
  if (diff >= 4 && diff <= 7) {
    return {
      windowDays: diff,
      priority: 'low',
      dueAt: dueYmd,
      overdueDays: 0,
      gaps,
      inPrimary: true,
    }
  }
  return {
    windowDays: diff,
    priority: 'low',
    dueAt: dueYmd,
    overdueDays: 0,
    gaps: [...gaps, '超出 7 日主表'],
    inPrimary: false,
  }
}

export function computeMaintainWindow(
  dueRaw: string | null | undefined,
  todayYmd: string,
): WindowResult {
  return computeCalendarWindow(dueRaw, todayYmd, {
    defaultNoDate: DEFAULT_MAINT_WINDOW,
  })
}

export function computeInspectWindow(
  dueRaw: string | null | undefined,
  todayYmd: string,
): WindowResult {
  return computeCalendarWindow(dueRaw, todayYmd, {
    defaultNoDate: DEFAULT_INSPECT_WINDOW,
  })
}

function kindRank(k: PdmKind): number {
  if (k === 'maintain') return 0
  if (k === 'inspect') return 1
  return 2
}

function priorityRank(p: PdmScheduleItem['priority']): number {
  if (p === 'high') return 0
  if (p === 'medium') return 1
  return 2
}

export function sortPdmItems(items: PdmScheduleItem[]): PdmScheduleItem[] {
  // 高风险（priority=high）最前，同档再按窗口升序 → 类型 → 设备码
  return [...items].sort((a, b) => {
    if (priorityRank(a.priority) !== priorityRank(b.priority)) {
      return priorityRank(a.priority) - priorityRank(b.priority)
    }
    if (a.windowDays !== b.windowDays) return a.windowDays - b.windowDays
    if (kindRank(a.kind) !== kindRank(b.kind)) return kindRank(a.kind) - kindRank(b.kind)
    return a.equipmentCode.localeCompare(b.equipmentCode)
  })
}

export function summarizePdmItems(items: PdmScheduleItem[]): PdmScheduleSummary {
  const byKind = { maintain: 0, inspect: 0, repair_risk: 0 }
  let immediate = 0
  let within3d = 0
  let within7d = 0
  let watch = 0
  let overdueMaintain = 0
  let overdueInspect = 0
  for (const it of items) {
    byKind[it.kind] += 1
    if (it.windowDays === 0) immediate += 1
    else if (it.windowDays <= 3) within3d += 1
    else if (it.windowDays <= 7) within7d += 1
    else watch += 1
    if (it.kind === 'maintain' && (it.overdueDays || 0) > 0) overdueMaintain += 1
    if (it.kind === 'inspect' && (it.overdueDays || 0) > 0) overdueInspect += 1
  }
  return {
    total: items.length,
    immediate,
    within3d,
    within7d,
    watch,
    byKind,
    overdueMaintain,
    overdueInspect,
  }
}

function resolveDevice(
  code: string,
  ctx: MesPdmContext,
): { deviceId: string; name: string; workshop: string } {
  const d = ctx.byCode.get(code)
  if (d) {
    return { deviceId: d.id, name: d.name, workshop: d.line || '' }
  }
  return {
    deviceId: `dt-${code}`,
    name: code,
    workshop: '',
  }
}

function openTicketForCode(code: string, ctx: MesPdmContext): string | null {
  if (ctx.repairOpenByCode.has(code)) {
    const alarm = ctx.repairs.find((r) => {
      const d = ctx.byId.get(r.deviceId)
      return d && d.assetCode === code
    })
    return alarm?.id || `repair-open-${code}`
  }
  return null
}

function buildFromMaintTask(
  task: MaintTaskRow,
  todayYmd: string,
  ctx: MesPdmContext,
): PdmScheduleItem | null {
  const win =
    task.kind === 'inspect'
      ? computeInspectWindow(task.dueRaw, todayYmd)
      : computeMaintainWindow(task.dueRaw, todayYmd)
  if (!win.inPrimary) return null
  const resolved = resolveDevice(task.equipmentCode, ctx)
  const openRepairTicketId = openTicketForCode(task.equipmentCode, ctx)
  const dueLabel = win.dueAt
    ? win.dueAt.slice(5).replace('-', '-')
    : '日期未知'
  const overduePart =
    win.overdueDays && win.overdueDays > 0
      ? ` · 已逾期 ${win.overdueDays} 天`
      : win.windowDays === 0 && win.overdueDays === 0
        ? ' · 今日到期'
        : ''
  const kindLabel = task.kind === 'inspect' ? '待检' : '待保养'
  const cycleHuman = humanCycleTag(task.cycleTag)
  // 列表用短摘要，详情侧栏拆字段展示，避免一行截断
  const reasonSummary = [
    kindLabel,
    cycleHuman || null,
    `计划 ${dueLabel}${overduePart}`,
  ]
    .filter(Boolean)
    .join(' · ')
  const actionHint =
    task.kind === 'inspect'
      ? (win.overdueDays || 0) > 0
        ? `点检已逾期 ${win.overdueDays} 天：本班优先清欠，关闭待检任务`
        : win.windowDays === 0
          ? '开班前完成点检，关闭待检任务'
          : `距点检窗 ${win.windowDays} 日：按班次排检，勿拖过窗`
      : (win.overdueDays || 0) > 0
        ? `保养已逾期 ${win.overdueDays} 天：本班内消化，勿继续堆压`
        : win.windowDays === 0
          ? '今日到期保养：本班内安排，关闭待保养任务'
          : `建议在 ${win.windowDays} 日内排保养（计划 ${dueLabel}）`
  const confidence = win.dueAt
    ? task.cycleTag
      ? 0.9
      : 0.85
    : task.cycleTag
      ? 0.65
      : 0.55
  const gapSet = new Set<string>()
  for (const g of [...task.gaps, ...win.gaps]) {
    const s = String(g || '').trim()
    if (s) gapSet.add(s)
  }
  const gaps = Array.from(gapSet)
  const evidenceSource = task.kind === 'inspect' ? 'inspect' : 'maintain'
  const formLabel = task.kind === 'inspect' ? '点检表' : '保养表'
  const mesPage = task.kind === 'inspect' ? 'MES「待检任务」页' : 'MES「待保养任务」页'
  const evidence: PdmScheduleItem['evidence'] = []
  evidence.push({
    source: evidenceSource,
    ref: task.taskId,
    title: '怎么对账',
    snippet: `打开${mesPage}，用任务号 ${task.taskId} 搜索核对`,
  })
  if (task.cycleTag) {
    evidence.push({
      source: evidenceSource,
      ref: `${task.taskId}:cycle`,
      title: '点检/保养周期',
      snippet: cycleHuman
        ? `${cycleHuman}（MES：${task.cycleTag}）`
        : task.cycleTag,
    })
  }
  if (task.templateName || task.templateNo) {
    evidence.push({
      source: evidenceSource,
      ref: task.templateNo || task.taskId,
      title: formLabel,
      snippet: task.templateName || shortTemplateNo(task.templateNo),
    })
  }
  if (task.standTimeS || task.standTimeE) {
    evidence.push({
      source: evidenceSource,
      ref: `${task.taskId}:stand`,
      title: '应完成时间窗',
      snippet: `${fmtMesTime(task.standTimeS)} ～ ${fmtMesTime(task.standTimeE)}`,
    })
  } else if (task.dueRaw) {
    evidence.push({
      source: evidenceSource,
      ref: `${task.taskId}:due`,
      title: '计划/到期',
      snippet: fmtMesTime(task.dueRaw),
    })
  }
  evidence.push({
    source: evidenceSource,
    ref: task.equipmentCode,
    title: '对应设备',
    snippet: `${task.equipmentName || resolved.name}（${task.equipmentCode}）`,
  })
  if (task.parentWcNo || task.statusRaw) {
    evidence.push({
      source: evidenceSource,
      ref: `${task.equipmentCode}:meta`,
      title: '车间 / 状态',
      snippet: [
        task.parentWcNo ? `上级 ${task.parentWcNo}` : '',
        task.statusRaw ? `状态 ${humanMesStatus(task.statusRaw)}` : '',
      ]
        .filter(Boolean)
        .join(' · '),
    })
  }
  return withNarrative({
    id: `${task.kind}:${task.equipmentCode}:${task.taskId}`,
    deviceId: resolved.deviceId,
    equipmentCode: task.equipmentCode,
    equipmentName: task.equipmentName || resolved.name,
    workshop: task.workshop || resolved.workshop,
    kind: task.kind,
    windowDays: win.windowDays,
    priority: win.priority,
    reasonSummary,
    actionHint:
      openRepairTicketId && task.kind === 'maintain'
        ? `${actionHint}；已有开修单，详因见根因研判`
        : actionHint,
    confidence,
    scheduleWindowHint: buildScheduleWindowHint({
      kind: task.kind,
      windowDays: win.windowDays,
      priority: win.priority,
      overdueDays: win.overdueDays,
    }),
    dueAt: win.dueAt,
    overdueDays: win.overdueDays,
    openRepairTicketId,
    evidence,
    gaps,
  })
}

export type RepairRiskInput = {
  equipmentCode: string
  equipmentName: string
  workshop: string
  deviceId: string
  /** 近 30 天同机同故障码最大复发次数 */
  recurrenceMax: number
  recurrenceFault: string
  stopHoursToday: number
  stopHoursRecent: number
  oeeLow: boolean
  openRepairTicketId: string | null
  /** 同批有停机机台的均值（可选，用于对比，禁止编造） */
  workshopAvgStopHours?: number | null
  /** 闭环回灌：复发门槛增量 / 置信调整 */
  recurrenceBump?: number
  confidenceDelta?: number
  calibrationNote?: string
}

/** P1：把窗口天数翻成可排班次话术（规则，非排产系统） */
export function buildScheduleWindowHint(input: {
  kind: PdmKind
  windowDays: number
  priority: 'high' | 'medium' | 'low'
  overdueDays?: number | null
  stopHoursToday?: number
  workshopAvgStopHours?: number | null
}): string {
  const parts: string[] = []
  if ((input.overdueDays || 0) > 0 || input.windowDays === 0 || input.priority === 'high') {
    parts.push('本班内优先占窗')
  } else if (input.windowDays <= 1) {
    parts.push('今日中/晚班或明早开班前')
  } else if (input.windowDays <= 3) {
    parts.push(`近 ${input.windowDays} 日择低产班次（点检后/换型间隙）`)
  } else {
    parts.push(`近 ${input.windowDays} 日纳入周计划，避开满产班`)
  }
  const stop = Number(input.stopHoursToday)
  const avg = Number(input.workshopAvgStopHours)
  if (
    Number.isFinite(stop) &&
    stop >= STOP_HOURS_DAY &&
    Number.isFinite(avg) &&
    avg > 0 &&
    stop > avg * 1.3
  ) {
    parts.push('可复用今日已停机时段核对')
  }
  return parts.join('；')
}

/** 按旁证组合写差异化动作（规则可解释，禁止统一套话 / 编造换件） */
export function buildRepairRiskActionHint(
  input: RepairRiskInput,
  score: number,
): string {
  const recurMin =
    RECURRENCE_MIN + Math.min(2, Math.max(0, Math.floor(Number(input.recurrenceBump) || 0)))
  const hasRecur = input.recurrenceMax >= recurMin
  const hasStop =
    input.stopHoursToday >= STOP_HOURS_DAY || input.stopHoursRecent >= STOP_HOURS_WINDOW
  const fault = String(input.recurrenceFault || '').trim() || '同类故障'
  const parts: string[] = []

  if (hasRecur && hasStop) {
    parts.push(
      `「${fault}」复发 ${input.recurrenceMax} 次且今日停 ${input.stopHoursToday.toFixed(1)}h：先对停机轨迹做联机核对`,
    )
    parts.push(`预留「${fault}」相关易损件；再异响/卡停立即开修并走根因研判`)
  } else if (hasRecur) {
    if (input.recurrenceMax >= 4) {
      parts.push(`「${fault}」近窗已 ${input.recurrenceMax} 次，排专项点检并备件待命`)
    } else {
      parts.push(`针对「${fault}」做预防点检；同征兆再现立即开修单`)
    }
    parts.push('未开修前勿盲换件，证据进根因研判')
  } else if (hasStop) {
    const avg = Number(input.workshopAvgStopHours)
    if (Number.isFinite(avg) && avg > 0 && input.stopHoursToday > avg * 1.3) {
      parts.push(
        `今日停机 ${input.stopHoursToday.toFixed(1)}h 高于有停机均值 ${avg.toFixed(1)}h，先查班次联机/工艺异常`,
      )
    } else if (input.stopHoursToday >= STOP_HOURS_DAY) {
      parts.push(
        `复盘今日非计划 ${input.stopHoursToday.toFixed(1)}h 停机段落，定位卡点后再决定是否开修`,
      )
    } else {
      parts.push(
        `近窗非计划累计 ${input.stopHoursRecent.toFixed(1)}h，先核停机时段与工况是否同源`,
      )
    }
    if (input.oeeLow) parts.push('同步核对稼动偏低是否同一根因')
  } else if (input.oeeLow) {
    parts.push('稼动持续偏低：先核对联机状态与工艺参数，排除误报后再开修')
  } else {
    parts.push('旁证达门槛：点检联机与易损件；有异响/卡停立即开修后再走根因研判')
  }

  if (score >= 5) parts.push('本班内闭环')
  else if (score >= 3) parts.push('建议 1 日内排窗')
  else parts.push('建议 3 日内观察排窗')

  return parts.join('；')
}

/** 置信随旁证强度上浮，禁止条条同一常数 */
export function repairRiskConfidence(input: RepairRiskInput, score: number): number {
  const recurMin =
    RECURRENCE_MIN + Math.min(2, Math.max(0, Math.floor(Number(input.recurrenceBump) || 0)))
  let c = 0.42
  if (input.recurrenceMax >= recurMin) {
    c += 0.1 + Math.min(0.14, (input.recurrenceMax - recurMin) * 0.04)
  }
  if (input.stopHoursToday >= STOP_HOURS_DAY || input.stopHoursRecent >= STOP_HOURS_WINDOW) {
    c += 0.08
    const avg = Number(input.workshopAvgStopHours)
    if (Number.isFinite(avg) && avg > 0 && input.stopHoursToday > avg) c += 0.05
  }
  if (input.oeeLow) c += 0.05
  if (score >= 5) c += 0.06
  else if (score >= 3) c += 0.02
  return Math.min(0.86, Math.round(c * 100) / 100)
}

/**
 * 维修风险：旁证门槛；低于门槛返回 null。
 * 禁止编造换件方案。证据须写明门槛数字，便于现场核对。
 */
export function buildRepairRisk(input: RepairRiskInput): PdmScheduleItem | null {
  if (input.openRepairTicketId) return null
  const bump = Math.min(2, Math.max(0, Math.floor(Number(input.recurrenceBump) || 0)))
  const recurMin = RECURRENCE_MIN + bump
  let score = 0
  const evidence: PdmScheduleItem['evidence'] = []
  if (input.recurrenceMax >= recurMin) {
    score += 3
    const bumpPart = bump > 0 ? `，闭环回灌+${bump}` : ''
    evidence.push({
      source: 'repair_history',
      ref: input.equipmentCode,
      title: '历史复发',
      snippet:
        `近 30 天同机「${input.recurrenceFault || '同类故障'}」报修 ${input.recurrenceMax} 次` +
        `（门槛 ≥ ${recurMin} 次${bumpPart}）`,
    })
  }
  if (input.stopHoursToday >= STOP_HOURS_DAY || input.stopHoursRecent >= STOP_HOURS_WINDOW) {
    score += 2
    const avg = Number(input.workshopAvgStopHours)
    const avgPart =
      Number.isFinite(avg) && avg > 0
        ? ` · 有停机机台均值 ${avg.toFixed(1)}h`
        : ''
    evidence.push({
      source: 'stop',
      ref: input.equipmentCode,
      title: '非计划停机',
      snippet:
        `今日 ${input.stopHoursToday.toFixed(1)}h · 近窗累计 ${input.stopHoursRecent.toFixed(1)}h` +
        `（阈 今日≥${STOP_HOURS_DAY}h 或累计≥${STOP_HOURS_WINDOW}h）${avgPart}`,
    })
  }
  if (input.oeeLow) {
    score += 1
    evidence.push({
      source: 'monitor',
      ref: input.equipmentCode,
      title: '联机稼动偏低',
      snippet: 'MONITOR 稼动持续偏低（门槛 OEE<0.5）',
    })
  }
  if (score < REPAIR_RISK_SCORE_MIN) return null

  let windowDays = 7
  let priority: PdmScheduleItem['priority'] = 'low'
  if (score >= 5) {
    windowDays = 0
    priority = 'high'
  } else if (score >= 3) {
    windowDays = 1
    priority = 'medium'
  } else {
    windowDays = 3
    priority = 'medium'
  }

  const reasonParts: string[] = []
  if (input.recurrenceMax >= recurMin) {
    reasonParts.push(
      `近 30 天「${input.recurrenceFault || '同类'}」报修 ${input.recurrenceMax} 次`,
    )
  }
  if (input.stopHoursToday >= STOP_HOURS_DAY) {
    reasonParts.push(`今日非计划 ${input.stopHoursToday.toFixed(1)}h`)
  } else if (input.stopHoursRecent >= STOP_HOURS_WINDOW) {
    reasonParts.push(`近窗非计划累计 ${input.stopHoursRecent.toFixed(1)}h`)
  }
  if (input.oeeLow) reasonParts.push('稼动持续偏低')

  const confRaw =
    repairRiskConfidence(input, score) + (Number(input.confidenceDelta) || 0)
  const confidence = Math.min(0.86, Math.max(0.35, Math.round(confRaw * 100) / 100))
  const scheduleWindowHint = buildScheduleWindowHint({
    kind: 'repair_risk',
    windowDays,
    priority,
    overdueDays: null,
    stopHoursToday: input.stopHoursToday,
    workshopAvgStopHours: input.workshopAvgStopHours,
  })
  const calNote = String(input.calibrationNote || '').trim()

  return withNarrative({
    id: `repair_risk:${input.equipmentCode}`,
    deviceId: input.deviceId,
    equipmentCode: input.equipmentCode,
    equipmentName: input.equipmentName,
    workshop: input.workshop,
    kind: 'repair_risk',
    windowDays,
    priority,
    reasonSummary: reasonParts.join(' · ') || '旁证达维修风险门槛',
    actionHint: buildRepairRiskActionHint(input, score),
    confidence,
    scheduleWindowHint,
    calibrationNote: calNote || undefined,
    dueAt: null,
    overdueDays: null,
    openRepairTicketId: null,
    evidence,
    gaps: [],
  })
}

/**
 * 近窗坏演员：按报修总次数排序；须至少有一类故障达复发门槛，避免噪音。
 * workshop 优先用设备产线（与排程队列 / 车间筛同源），避免报修单车间字段不一致导致切车间占比被滤空。
 */
export function buildBadActors(
  pool: RepairTicket[],
  opts?: {
    riskCodes?: Set<string>
    limit?: number
    /** 设备码 → 产线/车间（与 PdmScheduleItem.workshop 对齐） */
    workshopByCode?: Map<string, string>
  },
): PdmBadActor[] {
  const limit = Math.min(20, Math.max(1, Number(opts?.limit) || 8))
  const riskCodes = opts?.riskCodes || new Set<string>()
  const workshopByCode = opts?.workshopByCode
  type Bag = {
    equipmentCode: string
    equipmentName: string
    workshop: string
    ticketCount: number
    faults: Map<string, number>
  }
  const byCode = new Map<string, Bag>()
  for (const t of pool) {
    const code = String(t.equipmentCode || '').trim()
    if (!code) continue
    let bag = byCode.get(code)
    if (!bag) {
      bag = {
        equipmentCode: code,
        equipmentName: String(t.equipmentName || code).trim(),
        workshop: String(t.workshop || '').trim(),
        ticketCount: 0,
        faults: new Map(),
      }
      byCode.set(code, bag)
    }
    bag.ticketCount += 1
    if (t.equipmentName) bag.equipmentName = String(t.equipmentName).trim()
    if (t.workshop) bag.workshop = String(t.workshop).trim()
    const fault = humanFaultLabel(t.faultCode, t.faultName)
    bag.faults.set(fault, (bag.faults.get(fault) || 0) + 1)
  }
  const rows: PdmBadActor[] = []
  for (const bag of byCode.values()) {
    let topFault = ''
    let topFaultCount = 0
    for (const [f, n] of bag.faults) {
      if (n > topFaultCount) {
        topFault = f
        topFaultCount = n
      }
    }
    if (topFaultCount < RECURRENCE_MIN) continue
    const lineWs = workshopByCode?.get(bag.equipmentCode)
    rows.push({
      equipmentCode: bag.equipmentCode,
      equipmentName: bag.equipmentName,
      workshop: String(lineWs || bag.workshop || '').trim(),
      ticketCount: bag.ticketCount,
      topFault,
      topFaultCount,
      inRiskQueue: riskCodes.has(bag.equipmentCode),
    })
  }
  rows.sort((a, b) => {
    if (b.ticketCount !== a.ticketCount) return b.ticketCount - a.ticketCount
    if (b.topFaultCount !== a.topFaultCount) return b.topFaultCount - a.topFaultCount
    return a.equipmentCode.localeCompare(b.equipmentCode)
  })
  return rows.slice(0, limit)
}

/** 车间筛：字段匹配或设备已出现在该车间排程条（防报修单车间与产线不一致） */
export function filterBadActorsForWorkshop(
  actors: PdmBadActor[],
  workshop: string,
  equipmentCodesInWorkshop: Set<string>,
): PdmBadActor[] {
  const w = String(workshop || '').trim()
  if (!w) return actors
  return actors.filter((a) => {
    const aw = String(a.workshop || '').trim()
    if (aw && (aw === w || aw.includes(w) || w.includes(aw))) return true
    return equipmentCodesInWorkshop.has(a.equipmentCode)
  })
}

function recurrenceByCode(pool: RepairTicket[]): Map<
  string,
  { max: number; fault: string }
> {
  type Acc = { count: number; label: string }
  const map = new Map<string, Map<string, Acc>>()
  for (const t of pool) {
    const code = t.equipmentCode
    if (!code) continue
    const faultCode = String(t.faultCode || '').trim()
    const faultName = String(t.faultName || '').trim()
    // 计数按码归并（同码不同名仍合并）；展示用中文名
    const groupKey = faultCode || faultName || 'unknown'
    const label = humanFaultLabel(faultCode, faultName)
    let inner = map.get(code)
    if (!inner) {
      inner = new Map()
      map.set(code, inner)
    }
    const prev = inner.get(groupKey)
    if (prev) {
      prev.count += 1
      // 一旦有更可读名称则升级标签
      if (label && label !== groupKey) prev.label = label
    } else {
      inner.set(groupKey, { count: 1, label })
    }
  }
  const out = new Map<string, { max: number; fault: string }>()
  for (const [code, inner] of map) {
    let max = 0
    let fault = ''
    for (const acc of inner.values()) {
      if (acc.count > max) {
        max = acc.count
        fault = acc.label
      }
    }
    out.set(code, { max, fault })
  }
  return out
}

function workshopAvgStopHours(ctx: MesPdmContext): number | null {
  let sum = 0
  let n = 0
  for (const stop of ctx.stopByCode.values()) {
    const h = stop.seconds / 3600
    if (h > 0) {
      sum += h
      n += 1
    }
  }
  if (!n) return null
  return Number((sum / n).toFixed(2))
}

function buildMesScheduleItems(
  ctx: MesPdmContext,
  historyPool: RepairTicket[],
  todayYmd: string,
  calibration?: Map<string, { recurrenceBump: number; confidenceDelta: number; note: string }>,
): { items: PdmScheduleItem[]; badActors: PdmBadActor[] } {
  const maintTasks = normalizeMaintTaskRows(ctx.maintRaw, 'maintain')
  const inspTasks = normalizeMaintTaskRows(ctx.inspRaw, 'inspect')
  const items: PdmScheduleItem[] = []
  for (const t of [...maintTasks, ...inspTasks]) {
    const it = buildFromMaintTask(t, todayYmd, ctx)
    if (it) items.push(it)
  }

  const recur = recurrenceByCode(historyPool)
  const codes = new Set<string>()
  for (const d of ctx.devices) codes.add(d.assetCode)
  for (const code of recur.keys()) codes.add(code)
  for (const code of ctx.stopByCode.keys()) codes.add(code)
  for (const code of ctx.live.keys()) codes.add(code)

  const avgStop = workshopAvgStopHours(ctx)
  const riskCodes = new Set<string>()
  for (const code of codes) {
    const openId = openTicketForCode(code, ctx)
    if (openId) continue
    const resolved = resolveDevice(code, ctx)
    const stop = ctx.stopByCode.get(code)
    const stopHoursToday = stop ? Number((stop.seconds / 3600).toFixed(2)) : 0
    const live = ctx.live.get(code)
    const r = recur.get(code) || { max: 0, fault: '' }
    const cal = calibration?.get(code)
    const risk = buildRepairRisk({
      equipmentCode: code,
      equipmentName: resolved.name,
      workshop: resolved.workshop,
      deviceId: resolved.deviceId,
      recurrenceMax: r.max,
      recurrenceFault: r.fault,
      stopHoursToday,
      stopHoursRecent: stopHoursToday,
      oeeLow: !!(live && live.oee < 0.5),
      openRepairTicketId: openId,
      workshopAvgStopHours: avgStop,
      recurrenceBump: cal?.recurrenceBump,
      confidenceDelta: cal?.confidenceDelta,
      calibrationNote: cal?.note,
    })
    if (risk) {
      items.push(risk)
      riskCodes.add(code)
    }
  }
  const workshopByCode = new Map<string, string>()
  for (const d of ctx.devices) {
    const code = String(d.assetCode || '').trim()
    if (!code) continue
    workshopByCode.set(code, String(d.line || '').trim())
  }
  const badActors = buildBadActors(historyPool, {
    riskCodes,
    limit: 8,
    workshopByCode,
  })
  return { items: sortPdmItems(items), badActors }
}

/** Mock：从演示厂告警/健康卡生成有证据排程（不编造测点寿命） */
function buildMockScheduleItems(todayYmd: string): {
  items: PdmScheduleItem[]
  badActors: PdmBadActor[]
} {
  const items: PdmScheduleItem[] = []
  const devices = listMockDevices()
  for (const d of devices) {
    const alarms = mockAlarms(d.id)
    const health = mockHealth(d.id)
    if (!health) continue
    const openRepair =
      alarms.find((a) => a.level === 'critical' && !a.endedAt)?.id || null

    for (const a of alarms) {
      if (a.endedAt) continue
      const isMaint = /保养|WO-|待保养/i.test(a.title + a.detail + a.code)
      const isInsp = /点检|待检/i.test(a.title + a.detail + a.code)
      if (!isMaint && !isInsp && a.level !== 'warning') continue
      const kind: PdmKind = isInsp ? 'inspect' : 'maintain'
      // 用告警 id 哈希出稳定「计划日」偏移，便于演示窗
      const offset =
        kind === 'inspect'
          ? 0
          : a.level === 'warning'
            ? 2
            : 0
      // 相对今天的日历偏移
      const parts = todayYmd.split('-').map(Number)
      const base = Date.UTC(parts[0], parts[1] - 1, parts[2] + (isMaint && /离线|待完工/.test(a.detail) ? -1 : offset))
      const dueYmd = ymdFromDate(new Date(base))
      const win =
        kind === 'inspect'
          ? computeInspectWindow(dueYmd, todayYmd)
          : computeMaintainWindow(dueYmd, todayYmd)
      if (!win.inPrimary) continue
      items.push(
        withNarrative({
          id: `${kind}:${d.assetCode}:${a.id}`,
          deviceId: d.id,
          equipmentCode: d.assetCode,
          equipmentName: d.name,
          workshop: d.line,
          kind,
          windowDays: win.windowDays,
          priority: win.priority,
          reasonSummary:
            kind === 'inspect'
              ? `待检：${a.title} · 计划 ${dueYmd.slice(5)}`
              : `待保养：${a.title} · 计划 ${dueYmd.slice(5)}${
                  (win.overdueDays || 0) > 0 ? ` · 已逾期 ${win.overdueDays} 天` : ''
                }`,
          actionHint:
            kind === 'inspect'
              ? '开班前完成点检，关闭待检任务'
              : win.windowDays === 0
                ? '本班内安排保养；勿拖过计划日'
                : `建议在 ${win.windowDays} 日内安排保养`,
          confidence: 0.75,
          dueAt: win.dueAt,
          overdueDays: win.overdueDays,
          openRepairTicketId: openRepair,
          evidence: [
            {
              source: kind === 'inspect' ? 'inspect' : 'maintain',
              ref: a.id,
              title: a.title,
              snippet: a.detail.slice(0, 120),
            },
          ],
          gaps: [],
        }),
      )
    }

    // 维修风险：无开修单 + 非计划停机旁证
    if (!openRepair && (health.unplannedStopHours || 0) >= STOP_HOURS_DAY) {
      const risk = buildRepairRisk({
        equipmentCode: d.assetCode,
        equipmentName: d.name,
        workshop: d.line,
        deviceId: d.id,
        recurrenceMax: health.criticalAlarms >= 1 ? 2 : 0,
        recurrenceFault: '演示复发',
        stopHoursToday: health.unplannedStopHours || 0,
        stopHoursRecent: health.unplannedStopHours || 0,
        oeeLow: health.oee < 0.5,
        openRepairTicketId: null,
      })
      if (risk) items.push(risk)
    }
  }
  const sorted = sortPdmItems(items)
  const riskCodes = new Set(
    sorted.filter((it) => it.kind === 'repair_risk').map((it) => it.equipmentCode),
  )
  // Mock 无真实修单池：仅列出已入风险队列的机台作占位榜（标明演示）
  const badActors: PdmBadActor[] = sorted
    .filter((it) => it.kind === 'repair_risk')
    .slice(0, 8)
    .map((it) => ({
      equipmentCode: it.equipmentCode,
      equipmentName: it.equipmentName,
      workshop: it.workshop,
      ticketCount: 2,
      topFault: '演示复发',
      topFaultCount: 2,
      inRiskQueue: riskCodes.has(it.equipmentCode),
    }))
  return { items: sorted, badActors }
}

let scheduleCache: {
  at: number
  items: PdmScheduleItem[]
  badActors: PdmBadActor[]
  asOf: string
} | null = null
const SCHEDULE_CACHE_MS = 45_000

export function clearPdmScheduleCache(): void {
  scheduleCache = null
}

async function loadAllScheduleItems(): Promise<{
  items: PdmScheduleItem[]
  badActors: PdmBadActor[]
  asOf: string
}> {
  const todayYmd = shanghaiYmd()
  const asOf = shanghaiIso()
  if (scheduleCache && Date.now() - scheduleCache.at < SCHEDULE_CACHE_MS) {
    return {
      items: scheduleCache.items,
      badActors: scheduleCache.badActors,
      asOf: scheduleCache.asOf,
    }
  }

  // 与 device_api.resolveLiveSource 对齐：仅显式 forceMock 才演示；否则只读 MES，禁止回落假排程
  const { resolveLiveSource } = await import('./adapters/device_api.js')
  const kind = resolveLiveSource()

  let calibration = new Map<
    string,
    { recurrenceBump: number; confidenceDelta: number; note: string }
  >()
  try {
    const { loadConfig } = await import('./config.js')
    const { computePdmLoopCalibration } = await import('./pdm_feedback.js')
    const cfg = loadConfig()
    const calMap = computePdmLoopCalibration(cfg.dataRoot, 30)
    for (const [code, c] of calMap) {
      calibration.set(code, {
        recurrenceBump: c.recurrenceBump,
        confidenceDelta: c.confidenceDelta,
        note: c.note,
      })
    }
  } catch {
    calibration = new Map()
  }

  let items: PdmScheduleItem[]
  let badActors: PdmBadActor[]
  if (kind === 'mock') {
    const built = buildMockScheduleItems(todayYmd)
    items = built.items
    badActors = built.badActors
  } else {
    const ctx = await mesGetPdmContext()
    let history: RepairTicket[] = []
    try {
      history = await fetchRepairHistoryPool(30)
    } catch {
      history = []
    }
    const built = buildMesScheduleItems(ctx, history, todayYmd, calibration)
    items = built.items
    badActors = built.badActors
  }

  scheduleCache = { at: Date.now(), items, badActors, asOf }
  return { items, badActors, asOf }
}

export async function listPdmSchedule(opts?: {
  kind?: string
  workshop?: string
  maxWindowDays?: number
  page?: number
  pageSize?: number
  /** calendar=仅保养/点检；risk=仅维修风险；缺省=全部 */
  scope?: string
}): Promise<PdmScheduleListResult> {
  const { items: all, badActors, asOf } = await loadAllScheduleItems()
  const maxWindowDays = Math.min(14, Math.max(0, Number(opts?.maxWindowDays ?? 7)))
  const kindFilter = String(opts?.kind || '').trim() as PdmKind | ''
  const workshop = String(opts?.workshop || '').trim()
  const scope = String(opts?.scope || '').trim()
  const pageSize = Math.min(500, Math.max(1, Number(opts?.pageSize) || 50))
  const page = Math.max(1, Number(opts?.page) || 1)

  let filtered = all.filter((it) => it.windowDays <= maxWindowDays)
  if (scope === 'calendar') {
    filtered = filtered.filter((it) => it.kind === 'maintain' || it.kind === 'inspect')
  } else if (scope === 'risk') {
    filtered = filtered.filter((it) => it.kind === 'repair_risk')
  }
  if (kindFilter && ['maintain', 'inspect', 'repair_risk'].includes(kindFilter)) {
    filtered = filtered.filter((it) => it.kind === kindFilter)
  }
  if (workshop) {
    filtered = filtered.filter((it) => it.workshop === workshop || it.workshop.includes(workshop))
  }

  const summary = summarizePdmItems(filtered)
  const total = filtered.length
  const start = (page - 1) * pageSize
  // 车间筛同步裁剪坏演员，避免「筛了甲车间却仍显示乙车间坏演员」
  const actors = workshop
    ? badActors.filter(
        (a) => a.workshop === workshop || String(a.workshop || '').includes(workshop),
      )
    : badActors
  return {
    items: filtered.slice(start, start + pageSize),
    total,
    page,
    pageSize,
    summary,
    asOf,
    badActors: actors,
  }
}

export async function getPdmScheduleItem(id: string): Promise<PdmScheduleItem | null> {
  const key = String(id || '').trim()
  if (!key) return null
  const { items } = await loadAllScheduleItems()
  return items.find((it) => it.id === key) || null
}

/** 单台最小排程窗；无条目返回 null（健康卡可沿用观察窗） */
export async function minPdmWindowForDevice(deviceId: string): Promise<number | null> {
  const { items } = await loadAllScheduleItems()
  const mine = items.filter((it) => it.deviceId === deviceId)
  if (!mine.length) return null
  return Math.min(...mine.map((it) => it.windowDays))
}

/** 设备编码 → 最小窗（批量写健康卡） */
export async function pdmWindowByDeviceCode(): Promise<Map<string, number>> {
  const { items } = await loadAllScheduleItems()
  const map = new Map<string, number>()
  for (const it of items) {
    const prev = map.get(it.equipmentCode)
    if (prev == null || it.windowDays < prev) map.set(it.equipmentCode, it.windowDays)
  }
  return map
}

export async function pdmMissionSummary(): Promise<PdmScheduleSummary> {
  const { items } = await loadAllScheduleItems()
  const primary = items.filter((it) => it.windowDays <= 7)
  return summarizePdmItems(primary)
}

/** 今日必断用：立即窗条目（走 schedule 缓存，不另打 MES） */
export async function listPdmImmediateItems(limit = 12): Promise<PdmScheduleItem[]> {
  const n = Math.min(20, Math.max(1, Math.round(limit) || 12))
  const { items } = await loadAllScheduleItems()
  return items
    .filter((it) => it.windowDays === 0)
    .sort((a, b) => {
      const pa = a.priority === 'high' ? 2 : a.priority === 'medium' ? 1 : 0
      const pb = b.priority === 'high' ? 2 : b.priority === 'medium' ? 1 : 0
      if (pb !== pa) return pb - pa
      const ka = a.kind === 'repair_risk' ? 2 : a.kind === 'maintain' ? 1 : 0
      const kb = b.kind === 'repair_risk' ? 2 : b.kind === 'maintain' ? 1 : 0
      return kb - ka
    })
    .slice(0, n)
}

function withNarrative(it: PdmScheduleItem): PdmScheduleItem {
  return { ...it, narrative: buildPdmItemNarrative(it) }
}

/** 侧栏 AI 叙事：把规则结论说成人话（可对账，不编造零件） */
export function buildPdmItemNarrative(it: PdmScheduleItem): string {
  if (it.kind === 'maintain') {
    if ((it.overdueDays || 0) > 0) {
      return `MES 保养日历硬证据：已逾期 ${it.overdueDays} 天。优先本班消化关单，健康分只能辅助，不能代替计划日。`
    }
    if (it.windowDays === 0) {
      return `今日到期保养（MES 计划）。建议本班内排人排机并关闭待保养任务，避免拖成逾期。`
    }
    return `保养尚在 ${it.windowDays} 日窗内（计划 ${it.dueAt || '见证据'}）。可提前占窗，降低逾期与连带停机风险。`
  }
  if (it.kind === 'inspect') {
    if ((it.overdueDays || 0) > 0) {
      return `待检已逾期 ${it.overdueDays} 天。漏检易酿突发故障，建议开班即清欠。`
    }
    if (it.windowDays === 0) {
      return `点检任务在今日窗内。开班前完成并关单，属预防性动作而非故障追因。`
    }
    return `点检窗余 ${it.windowDays} 日。按班次嵌入点检，避免与生产抢窗时被挤掉。`
  }
  // repair_risk
  const conf = Math.round((it.confidence || 0) * 100)
  const winHint = it.scheduleWindowHint ? `可排窗：${it.scheduleWindowHint}。` : ''
  const cal = it.calibrationNote ? `闭环回灌：${it.calibrationNote}。` : ''
  return (
    `规则旁证（复发/停机/稼动）达门槛后的提前介入，置信约 ${conf}%——不是寿命预测，也不编换件清单。` +
    `依据：${it.reasonSummary || '见证据链'}。` +
    winHint +
    cal +
    `建议已按证据分型：${it.actionHint || '先核对联机再决定是否开修'}。`
  )
}

/** 生成本机 Markdown 排程摘要（不写 MES） */
export function formatPdmSummaryMarkdown(
  items: PdmScheduleItem[],
  summary: PdmScheduleSummary,
  asOf: string,
): string {
  const urgent = items
    .filter((it) => it.windowDays === 0 || it.priority === 'high')
    .slice(0, 5)
  const risks = items.filter((it) => it.kind === 'repair_risk').slice(0, 5)
  const lines = [
    '# 预测性维护 · 提前排程摘要',
    '',
    `生成时间：${asOf}（Asia/Shanghai）`,
    '',
    '## AI 排程要点（规则可解释）',
    '',
    `- 窗口压力：立即 ${summary.immediate} · 3 日内 ${summary.within3d} · 7 日内 ${summary.within7d}（共 ${summary.total} 条）`,
    `- 结构：保养 ${summary.byKind.maintain} · 点检 ${summary.byKind.inspect} · 维修风险 ${summary.byKind.repair_risk}`,
    `- 逾期：保养 ${summary.overdueMaintain} · 点检 ${summary.overdueInspect}`,
  ]
  if (urgent.length) {
    lines.push('- 最急先动：')
    for (const it of urgent) {
      const kind =
        it.kind === 'maintain' ? '保养' : it.kind === 'inspect' ? '点检' : '风险'
      lines.push(
        `  - ${it.equipmentName}（${kind}）· ${it.reasonSummary.replace(/\|/g, '/')} → ${it.actionHint.replace(/\|/g, '/')}`,
      )
    }
  } else {
    lines.push('- 最急先动：近窗暂无「立即/高优」条目')
  }
  if (risks.length) {
    lines.push('- 维修风险焦点（旁证，非换件方案）：')
    for (const it of risks) {
      lines.push(
        `  - ${it.equipmentName} · ${it.reasonSummary.replace(/\|/g, '/')} → ${it.actionHint.replace(/\|/g, '/')}`,
      )
    }
  }
  lines.push(
    '',
    '> 以上为规则引擎有据摘要；MES 只读，不写回保养/点检/派工。',
    '',
    '## 明细表',
    '',
    '| 设备 | 类型 | 窗口 | 优先级 | 依据 | 建议 |',
    '|---|---|---|---|---|---|',
  )
  for (const it of items.slice(0, 80)) {
    const kind =
      it.kind === 'maintain' ? '保养' : it.kind === 'inspect' ? '点检' : '维修风险'
    const win = it.windowDays === 0 ? '立即' : `${it.windowDays} 日`
    lines.push(
      `| ${it.equipmentName} | ${kind} | ${win} | ${it.priority} | ${it.reasonSummary.replace(/\|/g, '/')} | ${it.actionHint.replace(/\|/g, '/')} |`,
    )
  }
  return lines.join('\n')
}
