/**
 * 龙南鼎泰 MES（WorkBuddy mes.*）→ 设备助手契约映射。
 * 硬规则：对鼎泰业务数据只有读权限、没有写权限（见 mes_http）。
 * 缺字段写入 gaps/formulaNote，禁止编造工艺测点与金额。
 *
 * 真源对齐抓包文档：
 * - 台账 POST /api/md/formdata/Page Pid=466217387008070
 * - 近实时 GET /api/cnc/Report/GetDeviceStatusBySp3
 * - 维修 GET /api/eam/Repair/GetRepairDatas
 * - 保养 GET /api/eam/Maintain/GetWaitingTasks
 * - 点检 GET /api/dt/Report/GetWaitingTasks
 */
import { createHash } from 'node:crypto'
import { clamp, shanghaiIso } from '../util.js'
import type { WorkbuddyMesCreds } from '../workbuddy_config.js'
import type {
  AlarmRecord,
  DeviceRecord,
  HealthLevel,
  HealthSnapshot,
  HourlyRunBucket,
  MesRunKind,
  MesRunStatus,
  TelemetryBundle,
  TelemetryPoint,
  TelemetrySeries,
} from '../types.js'
import {
  MesHttpError,
  asMesItems,
  dingtaiOk,
  dingtaiTotal,
  mesGetOptional,
  mesPostReadOptional,
} from './mes_http.js'
import { isQueueStatus, mapRepairRow } from '../repair_tickets.js'

export const MES_TELEMETRY_SCHEMA = 'dingtai-cnc-eap-v1'
const ID_PREFIX = 'dt-'

/** 设备台账 formName */
export const DINGTAI_FORM_EQUIPMENT = '466217387008070'
/** 稼动率查询 formName → TBL_EAP_OEE */
export const DINGTAI_FORM_OEE = '234748346933318'

type LiveOverlay = {
  status: string
  oee: number
  progress: number
  itemNo: string
  machineTime: string
  online: boolean
  /** MONITOR AlarmTime 解析出的秒（无则 0） */
  alarmSeconds: number
}

export type StopParts = { stop: number; offline: number; alarm: number }

type StopHoursEntry = {
  seconds: number
  parts: StopParts
  /** 车间/联机线，便于厂级按线占比 */
  line: string
  source: 'oee.cstop' | 'eap_record' | 'monitor.alarm'
}

function emptyStopParts(): StopParts {
  return { stop: 0, offline: 0, alarm: 0 }
}

function partsSum(p: StopParts): number {
  return Math.max(0, p.stop) + Math.max(0, p.offline) + Math.max(0, p.alarm)
}

function maxParts(a: StopParts, b: StopParts): StopParts {
  return {
    stop: Math.max(a.stop || 0, b.stop || 0),
    offline: Math.max(a.offline || 0, b.offline || 0),
    alarm: Math.max(a.alarm || 0, b.alarm || 0),
  }
}

/** 开修单只读摘要（按设备编码），用于停机时长归因，禁止写回 */
type RepairOpenMeta = {
  errorName: string
  statusName: string
  /** 可进根因研判队列的工单（待派工/已派工/维修中） */
  rcaTicketId?: string | null
  rcaDiagnosable?: boolean
}

type CacheBag = {
  at: number
  devices: DeviceRecord[]
  /** 台账去重设备（仅 ENo 台账，不含联机补充/待保养伪设备） */
  ledgerDevices: DeviceRecord[]
  byId: Map<string, DeviceRecord>
  byCode: Map<string, DeviceRecord>
  live: Map<string, LiveOverlay>
  /** 今日非计划停机秒数（按设备编码） */
  stopByCode: Map<string, StopHoursEntry>
  /** 厂级时长来源标签 */
  stopHoursSource: string
  /** 稼动表异步汇总进行中（总览先出 AlarmTime，后台补 CSTOP） */
  stopHoursPending: boolean
  plantOee: { oee: number; availability: number; performance: number; quality: number } | null
  repairs: AlarmRecord[]
  /** 未关闭维修单 → 设备编码（assetCode） */
  repairOpenByCode: Map<string, RepairOpenMeta>
  maintAlerts: AlarmRecord[]
  /** 保养/点检原始行（供提前排程归一化） */
  maintRaw: JsonRow[]
  inspRaw: JsonRow[]
}

type JsonRow = Record<string, unknown>

let cache: CacheBag | null = null
/** 须长于侧栏轮询，避免「拉一次 40s、缓存 20s 过期」反复冷启动 */
const CACHE_MS = 90_000
/** 有完整 EAP 汇总后，静默刷新最短间隔（避免 KPI 回跳「汇总中」） */
const STOP_REFRESH_MS = 10 * 60_000
/** 作废过期的异步稼动汇总 */
let stopEnrichGen = 0
let stopEnrichPromise: Promise<void> | null = null

/**
 * 当日厂级停机秒粘性账本：跨 cache TTL 保留。
 * 界面不关时 KPI 只升不降；换日或 clearMesErpCache 才清空。
 */
type StickyStopBag = {
  ymd: string
  byCode: Map<string, StopHoursEntry>
  source: string
  /** 首次全日扫完成时刻；0=尚未完成 */
  completedAt: number
}
let stickyStop: StickyStopBag | null = null

export function clearMesErpCache(): void {
  stopEnrichGen += 1
  stopEnrichPromise = null
  cache = null
  stickyStop = null
  // 排程缓存与 MES 缓存同生命周期
  void import('../pdm_schedule.js')
    .then((m) => m.clearPdmScheduleCache())
    .catch(() => {})
}

/** 提前排程只读上下文（缓存快照） */
export type StopByCodeEntry = {
  seconds: number
  parts?: StopParts
  line?: string
  source?: StopHoursEntry['source']
}

export type MesPdmContext = {
  devices: DeviceRecord[]
  /** 台账去重设备（按 ENo），供 device_count 对齐台账口径 */
  ledgerDevices: DeviceRecord[]
  byId: Map<string, DeviceRecord>
  byCode: Map<string, DeviceRecord>
  live: Map<string, { status: string; oee: number; progress: number }>
  stopByCode: Map<string, StopByCodeEntry>
  repairs: AlarmRecord[]
  repairOpenByCode: Map<string, RepairOpenMeta>
  maintRaw: JsonRow[]
  inspRaw: JsonRow[]
  /** 快照构建时刻（ms）与停机汇总状态（新鲜度展示） */
  cacheAt: number
  stopHoursPending: boolean
  stopHoursSource: string
}

export async function mesGetPdmContext(): Promise<MesPdmContext> {
  const cred = (
    await import('../workbuddy_config.js')
  ).readWorkbuddyMes()
  const c = await loadCache(cred)
  return {
    devices: c.devices,
    ledgerDevices: c.ledgerDevices || [],
    byId: c.byId,
    byCode: c.byCode,
    live: c.live,
    stopByCode: c.stopByCode as Map<string, StopByCodeEntry>,
    repairs: c.repairs,
    repairOpenByCode: c.repairOpenByCode,
    maintRaw: c.maintRaw || [],
    inspRaw: c.inspRaw || [],
    cacheAt: c.at,
    stopHoursPending: !!c.stopHoursPending,
    stopHoursSource: c.stopHoursSource || 'none',
  }
}

type ReasonParts = {
  repair: number
  offline: number
  alarm: number
  stop_open: number
}

function emptyReasonParts(): ReasonParts {
  return { repair: 0, offline: 0, alarm: 0, stop_open: 0 }
}

/** 当前缓存的停机小时汇总状态（供总览 mission.loss） */
export function mesStopHoursState(): {
  pending: boolean
  source: string
  /** 厂级分类秒：停机/离线/报警 */
  parts: StopParts
  /**
   * MES 证据归因秒（只读叠加维修单）：
   * repair=开修单机台的全部非计划时长；其余按联机状态落入 offline/alarm/stop_open
   */
  reasonParts: ReasonParts
  /** 维修中按故障类型累计秒（CERROR_NAME） */
  repairFaultSec: Record<string, number>
  repairFaultDeviceCount: Record<string, number>
  reasonDeviceCount: {
    repair: number
    offline: number
    alarm: number
    stop_open: number
  }
  /** 按车间累计秒 */
  byLine: Record<string, number>
  /** 各分类有时长的机台数 */
  kindDeviceCount: { stop: number; offline: number; alarm: number }
  lineDeviceCount: Record<string, number>
} {
  const empty = {
    pending: false,
    source: 'none',
    parts: emptyStopParts(),
    reasonParts: emptyReasonParts(),
    repairFaultSec: {} as Record<string, number>,
    repairFaultDeviceCount: {} as Record<string, number>,
    reasonDeviceCount: { repair: 0, offline: 0, alarm: 0, stop_open: 0 },
    byLine: {} as Record<string, number>,
    kindDeviceCount: { stop: 0, offline: 0, alarm: 0 },
    lineDeviceCount: {} as Record<string, number>,
  }
  const bag = cache
  const sticky = stickyStop
  const map = bag?.stopByCode || sticky?.byCode
  if (!map || !map.size) {
    return {
      ...empty,
      pending: bag ? !!bag.stopHoursPending : false,
      source: bag?.stopHoursSource || sticky?.source || 'none',
    }
  }
  const parts = emptyStopParts()
  const reasonParts = emptyReasonParts()
  const repairFaultSec: Record<string, number> = {}
  const repairFaultDeviceCount: Record<string, number> = {}
  const reasonDeviceCount = { repair: 0, offline: 0, alarm: 0, stop_open: 0 }
  const byLine: Record<string, number> = {}
  const kindDeviceCount = { stop: 0, offline: 0, alarm: 0 }
  const lineDeviceCount: Record<string, number> = {}
  const repairOpen = bag?.repairOpenByCode
  for (const [code, ent] of map) {
    if (bag?.live && !bag.live.has(code)) continue
    const p = ent.parts || emptyStopParts()
    const total = ent.seconds || partsSum(p)
    parts.stop += p.stop || 0
    parts.offline += p.offline || 0
    parts.alarm += p.alarm || 0
    if (p.stop > 0) kindDeviceCount.stop += 1
    if (p.offline > 0) kindDeviceCount.offline += 1
    if (p.alarm > 0) kindDeviceCount.alarm += 1
    const line = ent.line || '其它'
    byLine[line] = (byLine[line] || 0) + total
    if (total > 0) {
      lineDeviceCount[line] = (lineDeviceCount[line] || 0) + 1
    }
    const open = repairOpen?.get(code)
    if (open && total > 0) {
      // 有未关闭维修单：整段非计划时长归「设备维修中」（只读归因，不改 MES）
      reasonParts.repair += total
      reasonDeviceCount.repair += 1
      const fault = open.errorName || '未填故障类型'
      repairFaultSec[fault] = (repairFaultSec[fault] || 0) + total
      repairFaultDeviceCount[fault] = (repairFaultDeviceCount[fault] || 0) + 1
    } else {
      if (p.offline > 0) {
        reasonParts.offline += p.offline
        reasonDeviceCount.offline += 1
      }
      if (p.alarm > 0) {
        reasonParts.alarm += p.alarm
        reasonDeviceCount.alarm += 1
      }
      if (p.stop > 0) {
        reasonParts.stop_open += p.stop
        reasonDeviceCount.stop_open += 1
      }
    }
  }
  return {
    pending: bag ? !!bag.stopHoursPending : !sticky?.completedAt,
    source: bag?.stopHoursSource || sticky?.source || 'none',
    parts,
    reasonParts,
    repairFaultSec,
    repairFaultDeviceCount,
    reasonDeviceCount,
    byLine,
    kindDeviceCount,
    lineDeviceCount,
  }
}

/** 测试/排障：等本轮异步稼动汇总结束（无任务则立刻返回） */
export async function mesAwaitStopHoursEnrich(): Promise<void> {
  if (stopEnrichPromise) await stopEnrichPromise
}

function ensureStickyDay(ymd: string): StickyStopBag {
  if (!stickyStop || stickyStop.ymd !== ymd) {
    stickyStop = {
      ymd,
      byCode: new Map(),
      source: 'none',
      completedAt: 0,
    }
  }
  return stickyStop
}

/**
 * 停机秒写入：
 * - 更高权威源整段替换（eap_record > monitor.alarm）
 * - 同权威源只升不降（防 EAP 截断/重扫把 KPI 打回去）
 */
function setStopMonotonic(
  map: Map<string, StopHoursEntry>,
  code: string,
  seconds: number,
  source: StopHoursEntry['source'],
  parts?: StopParts,
  line?: string,
): void {
  if (!code || !(seconds > 0)) return
  const nextParts = parts
    ? {
        stop: Math.max(0, parts.stop || 0),
        offline: Math.max(0, parts.offline || 0),
        alarm: Math.max(0, parts.alarm || 0),
      }
    : { stop: 0, offline: 0, alarm: seconds }
  const sec = Math.max(seconds, partsSum(nextParts))
  const rank = { 'oee.cstop': 3, eap_record: 2, 'monitor.alarm': 1 } as const
  const prev = map.get(code)
  const nextLine = (line || prev?.line || '').trim()
  if (!prev) {
    map.set(code, { seconds: sec, parts: nextParts, line: nextLine, source })
    return
  }
  if (rank[source] > rank[prev.source]) {
    map.set(code, {
      seconds: sec,
      parts: nextParts,
      line: nextLine || prev.line,
      source,
    })
    return
  }
  if (rank[source] < rank[prev.source]) return
  if (sec > prev.seconds) {
    map.set(code, {
      seconds: sec,
      parts: nextParts,
      line: nextLine || prev.line,
      source,
    })
    return
  }
  // 同权威、总时长未升：分类秒仍可单调补齐
  const merged = maxParts(prev.parts || emptyStopParts(), nextParts)
  if (partsSum(merged) > partsSum(prev.parts || emptyStopParts()) || (nextLine && nextLine !== prev.line)) {
    map.set(code, {
      seconds: Math.max(prev.seconds, partsSum(merged)),
      parts: merged,
      line: nextLine || prev.line,
      source: prev.source,
    })
  }
}

function num(v: unknown, fallback = 0): number {
  const n = typeof v === 'number' ? v : Number(v)
  return Number.isFinite(n) ? n : fallback
}

function str(v: unknown): string {
  return v == null ? '' : String(v).trim()
}

function pct01(v: unknown): number {
  const n = num(v, NaN)
  if (!Number.isFinite(n)) return 0
  return n > 1.5 ? clamp(n / 100, 0, 1) : clamp(n, 0, 1)
}

function stableIdFromCode(code: string, guid?: string): string {
  const g = str(guid)
  if (g) return `${ID_PREFIX}${g}`
  const h = createHash('sha1').update(code).digest('hex').slice(0, 16)
  return `${ID_PREFIX}${h}`
}

/** 兼容旧自测：仅识别历史 eq-<数字>；鼎泰 id 为 dt-* */
export function parseEquipmentId(deviceId: string): number | null {
  const s = String(deviceId || '').trim()
  if (!s.startsWith('eq-')) return null
  const n = Number(s.slice(3))
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null
}

function onlineFromStatus(status: string): boolean {
  const s = status.trim()
  if (!s) return true
  if (/停机|离线|报废|禁用|STOP|OFFLINE|ALARM/i.test(s) && !/工作|运行|RUN|WORK/i.test(s)) {
    if (/报警|ALARM/i.test(s)) return true
    if (/待机|IDLE/i.test(s)) return true
    if (/停机|离线|STOP|OFFLINE/i.test(s)) return false
  }
  if (/离线|OFFLINE/i.test(s)) return false
  if (/停机|STOP/i.test(s) && !/工作/.test(s)) return false
  return true
}

/** MES 状态原文 → 用户可读中文（禁止把 WORK/STOP 英文甩给界面） */
export function normalizeMesStatus(raw: string): Omit<MesRunStatus, 'at'> {
  const s = String(raw || '').trim()
  if (!s || s === '未知') return { kind: 'unknown', label: '状态未知', raw: s || '' }
  if (/OFFLINE|离线/i.test(s)) return { kind: 'offline', label: '离线', raw: s }
  if (/ALARM|报警/i.test(s)) return { kind: 'alarm', label: '报警中', raw: s }
  if (/STOP|停机/i.test(s)) return { kind: 'stop', label: '停机', raw: s }
  if (/IDLE|待机|等待|WAIT/i.test(s)) return { kind: 'idle', label: '待机', raw: s }
  if (/WORK|工作|RUN|运行/i.test(s)) return { kind: 'work', label: '运行中', raw: s }
  // 台账已是中文等：原样展示，归 unknown
  return { kind: 'unknown', label: s, raw: s }
}

function emptySecs(): HourlyRunBucket['secs'] {
  return { work: 0, stop: 0, idle: 0, alarm: 0, offline: 0, unknown: 0 }
}

function kindLabel(kind: MesRunKind): string {
  return (
    {
      work: '运行中',
      stop: '停机',
      idle: '待机',
      alarm: '报警中',
      offline: '离线',
      unknown: '其它',
    } as const
  )[kind]
}

function dominantKind(secs: HourlyRunBucket['secs']): MesRunKind {
  const entries: [MesRunKind, number][] = [
    ['work', secs.work],
    ['stop', secs.stop],
    ['idle', secs.idle],
    ['alarm', secs.alarm],
    ['offline', secs.offline],
    ['unknown', secs.unknown],
  ]
  entries.sort((a, b) => b[1] - a[1])
  return entries[0][1] > 0 ? entries[0][0] : 'unknown'
}

/** 今日 EAP 轨迹点（已按时间升序） */
function eapPointsToday(rows: JsonRow[], dayYmd: string): { ms: number; kind: MesRunKind }[] {
  const pts: { ms: number; kind: MesRunKind }[] = []
  for (const row of rows) {
    const t = str(row.CMACHINE_TIME)
    if (!t || !t.startsWith(dayYmd)) continue
    const ms = Date.parse(t.replace(' ', 'T') + '+08:00')
    if (!Number.isFinite(ms)) continue
    pts.push({ ms, kind: normalizeMesStatus(str(row.CREAL_STATUS)).kind })
  }
  pts.sort((a, b) => a.ms - b.ms)
  return pts
}

/**
 * 相邻点间隔计入前点状态；末点按 60s。
 * 断档 >10 分：若前后同为停机/离线/报警则按实隔计入（单段封顶 1h）；
 * 否则只记 1 分，避免把未知空档填成运行。
 */
function eapIntervalSec(
  cur: { ms: number; kind: MesRunKind },
  next: { ms: number; kind: MesRunKind } | null,
): number {
  const nextMs = next ? next.ms : cur.ms + 60_000
  let dt = (nextMs - cur.ms) / 1000
  if (dt <= 0) return 0
  if (dt > 600) {
    const sticky =
      !!next &&
      next.kind === cur.kind &&
      (cur.kind === 'stop' || cur.kind === 'offline' || cur.kind === 'alarm')
    dt = sticky ? Math.min(dt, 3600) : 60
  }
  return dt
}

function integrateEapSecs(pts: { ms: number; kind: MesRunKind }[]): HourlyRunBucket['secs'] {
  const secs = emptySecs()
  for (let i = 0; i < pts.length; i++) {
    const cur = pts[i]
    const next = i < pts.length - 1 ? pts[i + 1] : null
    const dt = eapIntervalSec(cur, next)
    if (dt > 0) secs[cur.kind] += dt
  }
  return secs
}

/** 非计划停机秒：停机 + 离线 + 报警（不含运行/待机） */
function unplannedSecsFromEap(secs: HourlyRunBucket['secs']): number {
  return secs.stop + secs.offline + secs.alarm
}

/**
 * 分钟级轨迹 → 今日 0–23 时桶。相邻点间隔计入前点状态；单点间隔按 60s。
 */
function buildHourlyFromRecords(
  rows: JsonRow[],
  dayYmd: string,
): HourlyRunBucket[] {
  const pts = eapPointsToday(rows, dayYmd)
  const byHour = new Map<number, HourlyRunBucket['secs']>()
  const bump = (hour: number, kind: MesRunKind, sec: number) => {
    if (sec <= 0) return
    if (!byHour.has(hour)) byHour.set(hour, emptySecs())
    const s = byHour.get(hour)!
    s[kind] += sec
  }

  for (let i = 0; i < pts.length; i++) {
    const cur = pts[i]
    const next = i < pts.length - 1 ? pts[i + 1] : null
    const dt = eapIntervalSec(cur, next)
    if (dt <= 0) continue
    // 长间隔按起始小时记入（连续停机断档已在 eapIntervalSec 保留）
    const hStr = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Shanghai',
      hour: 'numeric',
      hour12: false,
    }).format(new Date(cur.ms))
    const hourSh = Number(hStr) % 24
    bump(hourSh, cur.kind, dt)
  }

  // 固定 0–23 时整点，便于侧栏左右滑动看全天
  const out: HourlyRunBucket[] = []
  for (let h = 0; h < 24; h++) {
    const secs = byHour.get(h) || emptySecs()
    const kind = dominantKind(secs)
    out.push({
      hour: h,
      label: `${String(h).padStart(2, '0')}时`,
      kind,
      kindLabel: kindLabel(kind),
      secs,
    })
  }
  return out
}

/** 稼动表小时桶（CWORK/CSTOP…）→ HourlyRunBucket，补 EAP 空白 */
function hourlyFromOeeRows(rows: JsonRow[], day: ReturnType<typeof shanghaiDayParts>): HourlyRunBucket[] {
  const byHour = new Map<number, HourlyRunBucket['secs']>()
  for (const row of rows) {
    if (!rowIsToday(row, day)) continue
    const hRaw = str(row.CHOUR) || str(row.CHour)
    let hour = Number(hRaw)
    if (!Number.isFinite(hour)) {
      const cdate = str(row.CDATE)
      const m = cdate.match(/\b([01]?\d|2[0-3])[:：]/)
      hour = m ? Number(m[1]) : NaN
    }
    if (!Number.isFinite(hour) || hour < 0 || hour > 23) continue
    if (!byHour.has(hour)) byHour.set(hour, emptySecs())
    const s = byHour.get(hour)!
    s.work += parseDurationSeconds(row.CWORK)
    s.stop += parseDurationSeconds(row.CSTOP)
    s.idle += parseDurationSeconds(row.CIDLE) + parseDurationSeconds(row.CWAIT)
    s.alarm += parseDurationSeconds(row.CALARM)
    s.offline += parseDurationSeconds(row.COFFLINE)
  }
  const out: HourlyRunBucket[] = []
  for (let h = 0; h < 24; h++) {
    const secs = byHour.get(h) || emptySecs()
    const kind = dominantKind(secs)
    out.push({
      hour: h,
      label: `${String(h).padStart(2, '0')}时`,
      kind,
      kindLabel: kindLabel(kind),
      secs,
    })
  }
  return out
}

function mapEquipmentRow(row: Record<string, unknown>): DeviceRecord | null {
  const code = str(row.ENo) || str(row.CEQUIPMENT_CODE) || str(row.CWC_NO)
  if (!code) return null
  const guid = str(row.Guid) || str(row.CID)
  const status = str(row.WorkStatus) || str(row.CREAL_STATUS) || '未知'
  const norm = normalizeMesStatus(status)
  return {
    id: stableIdFromCode(code, guid),
    name: str(row.EName) || str(row.CEQUIPMENT_NAME) || code,
    line: str(row.DeptNo) || str(row.CWC_NAME) || '未分区',
    assetCode: code,
    mesCode: code,
    costCenter: str(row.DeptNo) || '—',
    model: str(row.Standards) || '—',
    vendor: '—',
    online: onlineFromStatus(status),
    updatedAt: shanghaiIso(),
    runStatus: norm.label,
  }
}

function levelFrom(score: number, online: boolean, critical: number): HealthLevel {
  if (!online) return 'offline'
  if (critical > 0 || score < 55) return 'alarm'
  if (score < 78) return 'watch'
  return 'ok'
}

function shanghaiDayParts(): { year: string; month: string; day: string; ymd: string } {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  })
  const parts = Object.fromEntries(
    fmt.formatToParts(new Date()).filter((p) => p.type !== 'literal').map((p) => [p.type, p.value]),
  ) as Record<string, string>
  return {
    year: parts.year,
    month: parts.month,
    day: parts.day,
    ymd: `${parts.year}-${parts.month}-${parts.day}`,
  }
}

function shanghaiDayRange(): { start: string; end: string } {
  const { ymd } = shanghaiDayParts()
  return { start: `${ymd} 00:00:00`, end: `${ymd} 23:59:59` }
}

/** 上海自然日 ±N：点检任务窗常跨多日（如 3次/月），仅查当日会漏单 */
function shanghaiRangeAround(backDays: number, forwardDays: number): { start: string; end: string } {
  const { ymd } = shanghaiDayParts()
  const [y, m, d] = ymd.split('-').map(Number)
  const base = Date.UTC(y, m - 1, d)
  const startDt = new Date(base)
  startDt.setUTCDate(startDt.getUTCDate() - Math.max(0, backDays))
  const endDt = new Date(base)
  endDt.setUTCDate(endDt.getUTCDate() + Math.max(0, forwardDays))
  const fmt = (dt: Date) => {
    const yy = dt.getUTCFullYear()
    const mm = String(dt.getUTCMonth() + 1).padStart(2, '0')
    const dd = String(dt.getUTCDate()).padStart(2, '0')
    return `${yy}-${mm}-${dd}`
  }
  return { start: `${fmt(startDt)} 00:00:00`, end: `${fmt(endDt)} 23:59:59` }
}

/** HH:MM:SS / 纯秒数字 → 秒；禁止把小数小时当金额编造 */
function parseDurationSeconds(v: unknown): number {
  if (v == null || v === '') return 0
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? v : 0
  const s = String(v).trim()
  const hm = s.match(/^(\d+):([0-5]\d):([0-5]\d)$/)
  if (hm) return Number(hm[1]) * 3600 + Number(hm[2]) * 60 + Number(hm[3])
  const n = Number(s)
  return Number.isFinite(n) && n > 0 ? n : 0
}

function secondsToHours(sec: number): number {
  return Number((Math.max(0, sec) / 3600).toFixed(2))
}

/** 非计划停机秒：CSTOP + COFFLINE + CALARM（不含待机/等待，避免把计划空档算进损失） */
function oeeUnplannedSeconds(row: JsonRow): number {
  return (
    parseDurationSeconds(row.CSTOP) +
    parseDurationSeconds(row.COFFLINE) +
    parseDurationSeconds(row.CALARM)
  )
}

function rowMachineCode(row: JsonRow): string {
  return (
    str(row.CMACHINE_NAME) ||
    str(row.CEQUIPMENT_CODE) ||
    str(row.CWC_NO) ||
    str(row.ENo) ||
    ''
  )
}

function rowIsToday(row: JsonRow, day: ReturnType<typeof shanghaiDayParts>): boolean {
  const cdate = str(row.CDATE) || str(row.CSHIFT_DATE) || str(row.CDate)
  if (cdate) {
    if (cdate.startsWith(day.ymd)) return true
    // 2026/12/11 or 20261211
    const compact = cdate.replace(/[^\d]/g, '')
    if (compact.startsWith(`${day.year}${day.month}${day.day}`)) return true
  }
  const y = str(row.CYEAR) || str(row.CYear)
  const m = str(row.CMONTH) || str(row.CMonth)
  const d = str(row.CDAY) || str(row.CDay)
  if (y && m && d) {
    const mm = m.padStart(2, '0')
    const dd = d.padStart(2, '0')
    return y === day.year && mm === day.month && dd === day.day
  }
  return false
}

async function fetchCncMonitor(cred: WorkbuddyMesCreds, wn: string): Promise<JsonRow[]> {
  const path = `/api/cnc/Report/GetDeviceStatusBySp3?type=MONITOR&condition=${encodeURIComponent(`PI:1;PS:1000;WN:${wn}`)}`
  const body = await mesGetOptional(cred, path)
  if (!body || !dingtaiOk(body)) return []
  return asMesItems(body)
}

/**
 * 按机拉今日 EAP_RECORD，积分非计划停机秒。
 * 说明：TBL_EAP_OEE 的 formdata SearchList 在鼎泰侧不生效（仍返回全表旧数据），
 * 不能用于厂级汇总；联机轨迹接口可按 DN 过滤，故异步用它。
 */
async function fetchTodayEapStopByCode(
  cred: WorkbuddyMesCreds,
  codes: string[],
): Promise<Map<string, { seconds: number; parts: StopParts }>> {
  const day = shanghaiDayParts()
  const byCode = new Map<string, { seconds: number; parts: StopParts }>()
  if (!codes.length) return byCode

  const concurrency = 8
  let cursor = 0
  const worker = async () => {
    while (cursor < codes.length) {
      const idx = cursor
      cursor += 1
      const code = codes[idx]
      if (!code) continue
      const path =
        `/api/cnc/Report/GetDeviceStatusBySp3?type=EAP_RECORD&condition=` +
        encodeURIComponent(`PI:1;PS:2000;DN:${code}`)
      const body = await mesGetOptional(cred, path)
      if (!body || !dingtaiOk(body)) continue
      const pts = eapPointsToday(asMesItems(body), day.ymd)
      if (!pts.length) continue
      const integrated = integrateEapSecs(pts)
      const parts: StopParts = {
        stop: integrated.stop || 0,
        offline: integrated.offline || 0,
        alarm: integrated.alarm || 0,
      }
      const sec = unplannedSecsFromEap(integrated)
      if (sec > 0) byCode.set(code, { seconds: sec, parts })
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, codes.length) }, () => worker()))
  return byCode
}

/**
 * 后台补全厂停机小时。
 * @param opts.silent 已有完整汇总时的静默刷新：不把 pending 打回 true，避免 KPI 闪「汇总中」
 */
function scheduleStopHoursEnrich(
  cred: WorkbuddyMesCreds,
  bag: CacheBag,
  opts?: { silent?: boolean },
): void {
  const silent = !!opts?.silent
  const gen = ++stopEnrichGen
  const dayYmd = shanghaiDayParts().ymd
  const sticky = ensureStickyDay(dayYmd)
  if (!silent) bag.stopHoursPending = true
  const run = (async () => {
    try {
      // 先扫当前停机/离线/报警机，KPI 更快有数；分批单调写入
      const codes = [...bag.live.keys()].sort((a, b) => {
        const sa = bag.live.get(a)?.status || ''
        const sb = bag.live.get(b)?.status || ''
        const ra = /停机|离线|报警/.test(sa) ? 0 : 1
        const rb = /停机|离线|报警/.test(sb) ? 0 : 1
        return ra - rb
      })
      const batchSize = 16
      let applied = 0
      for (let i = 0; i < codes.length; i += batchSize) {
        if (gen !== stopEnrichGen) return
        const chunk = codes.slice(i, i + batchSize)
        const eapMap = await fetchTodayEapStopByCode(cred, chunk)
        if (gen !== stopEnrichGen) return
        for (const [code, hit] of eapMap) {
          if (!bag.live.has(code)) continue
          const lineName = bag.byCode.get(code)?.line || ''
          setStopMonotonic(bag.stopByCode, code, hit.seconds, 'eap_record', hit.parts, lineName)
          setStopMonotonic(sticky.byCode, code, hit.seconds, 'eap_record', hit.parts, lineName)
          applied += 1
        }
        if (applied > 0) {
          bag.stopHoursSource = 'eap_record'
          sticky.source = 'eap_record'
        }
        // 缓存已换新袋：继续写 sticky，并尽量回写当前 cache
        if (cache && cache !== bag) {
          for (const [code, ent] of sticky.byCode) {
            setStopMonotonic(
              cache.stopByCode,
              code,
              ent.seconds,
              ent.source,
              ent.parts,
              ent.line,
            )
          }
          if (sticky.source !== 'none') cache.stopHoursSource = sticky.source
        }
      }
      if (!applied && !bag.stopByCode.size && !sticky.byCode.size) {
        bag.stopHoursSource = 'none'
        sticky.source = 'none'
      }
      sticky.completedAt = Date.now()
    } catch {
      // 软失败：保留已有粘性值，不打断总览
    } finally {
      if (gen === stopEnrichGen) {
        if (cache === bag) bag.stopHoursPending = false
        else if (cache) cache.stopHoursPending = false
        stopEnrichPromise = null
      }
    }
  })()
  stopEnrichPromise = run
}

/** 台账分页：首页 + 其余页并行；单页失败不拖垮总览 */
async function fetchEquipmentPages(cred: WorkbuddyMesCreds): Promise<JsonRow[]> {
  const page1 = await mesPostReadOptional(cred, '/api/md/formdata/Page', {
    Pid: DINGTAI_FORM_EQUIPMENT,
    PageIndex: 1,
    PageSize: 100,
  })
  if (!page1 || !dingtaiOk(page1)) return []
  const out = [...asMesItems(page1)]
  const total = dingtaiTotal(page1)
  const needPages = Math.min(10, total > 0 ? Math.ceil(total / 100) : out.length >= 100 ? 10 : 1)
  if (needPages <= 1) return out

  const rest = await Promise.all(
    Array.from({ length: needPages - 1 }, (_, i) =>
      mesPostReadOptional(cred, '/api/md/formdata/Page', {
        Pid: DINGTAI_FORM_EQUIPMENT,
        PageIndex: i + 2,
        PageSize: 100,
      }),
    ),
  )
  for (const body of rest) {
    if (!body || !dingtaiOk(body)) continue
    out.push(...asMesItems(body))
  }
  return out
}

function ingestMonitorRows(
  rows: JsonRow[],
  wn: string,
  devices: DeviceRecord[],
  byId: Map<string, DeviceRecord>,
  byCode: Map<string, DeviceRecord>,
  live: Map<string, LiveOverlay>,
): { oeeSum: number; oeeN: number } {
  let oeeSum = 0
  let oeeN = 0
  for (const row of rows) {
    const code = str(row.CEQUIPMENT_CODE)
    if (!code) continue
    const status = str(row.CREAL_STATUS) || '未知'
    const oee = pct01(row.COEE)
    const overlay: LiveOverlay = {
      status,
      oee,
      progress: pct01(row.CPROGRESS),
      itemNo: str(row.CITEM_NO),
      machineTime: str(row.CMACHINE_TIME),
      online: onlineFromStatus(status),
      alarmSeconds: parseDurationSeconds(row.AlarmTime ?? row.CALARM_TIME ?? row.AlarmSeconds),
    }
    live.set(code, overlay)
    oeeSum += oee
    oeeN += 1

    let d = byCode.get(code)
    if (!d) {
      d = {
        id: stableIdFromCode(code, str(row.CEQUIPMENT_CODE2)),
        name: str(row.CEQUIPMENT_NAME) || code,
        line: wn === 'ZK' ? '钻孔联机' : '成型联机',
        assetCode: code,
        mesCode: code,
        costCenter: wn,
        model: '—',
        vendor: '—',
        online: overlay.online,
        updatedAt: shanghaiIso(),
        runStatus: normalizeMesStatus(status).label,
      }
      devices.push(d)
      byId.set(d.id, d)
      byCode.set(code, d)
    } else {
      d.online = overlay.online
      d.updatedAt = shanghaiIso()
      d.runStatus = normalizeMesStatus(status).label
      if (str(row.CEQUIPMENT_NAME)) d.name = str(row.CEQUIPMENT_NAME)
    }
  }
  return { oeeSum, oeeN }
}

async function loadCache(cred: WorkbuddyMesCreds): Promise<CacheBag> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache

  const { start, end } = shanghaiDayRange()
  // 点检：前后各扩 7 天，才能吃到「3次/月」等跨日标准窗（空 start/end 会 400）
  const inspRange = shanghaiRangeAround(7, 7)
  const repairPath =
    `/api/eam/Repair/GetRepairDatas?condition=&startTime=${encodeURIComponent(start)}` +
    `&endTime=${encodeURIComponent(end)}&errorCode=&workshop=&Status=&pageIndex=1&pageSize=100`
  const maintPath =
    '/api/eam/Maintain/GetWaitingTasks?templateName=&parentWcNo=&condition=&datapart=&pageIndex=1&pageSize=200&templateType='
  const inspPath =
    `/api/dt/Report/GetWaitingTasks?templateName=&parentWcNo=&condition=&pageIndex=1&pageSize=200` +
    `&startTime=${encodeURIComponent(inspRange.start)}&endTime=${encodeURIComponent(inspRange.end)}&templateType=`

  // 总览关键路径全部并行：任一路超时/中断 → 空结果，不整页失败
  const [ledger, cxRows, zkRows, repairBody, maintBody, inspBody] = await Promise.all([
    fetchEquipmentPages(cred),
    fetchCncMonitor(cred, 'CX'),
    fetchCncMonitor(cred, 'ZK'),
    mesGetOptional(cred, repairPath),
    mesGetOptional(cred, maintPath),
    mesGetOptional(cred, inspPath),
  ])

  const devices: DeviceRecord[] = []
  const ledgerDevices: DeviceRecord[] = []
  const ledgerSeen = new Set<string>()
  const byId = new Map<string, DeviceRecord>()
  const byCode = new Map<string, DeviceRecord>()
  for (const row of ledger) {
    const d = mapEquipmentRow(row)
    if (!d) continue
    devices.push(d)
    byId.set(d.id, d)
    byCode.set(d.assetCode, d)
    if (!ledgerSeen.has(d.assetCode)) {
      ledgerSeen.add(d.assetCode)
      ledgerDevices.push(d)
    }
  }

  const live = new Map<string, LiveOverlay>()
  let oeeSum = 0
  let oeeN = 0
  const a = ingestMonitorRows(cxRows, 'CX', devices, byId, byCode, live)
  oeeSum += a.oeeSum
  oeeN += a.oeeN
  const b = ingestMonitorRows(zkRows, 'ZK', devices, byId, byCode, live)
  oeeSum += b.oeeSum
  oeeN += b.oeeN

  /**
   * 总览停机时长：
   * 1) 同步：MONITOR AlarmTime + 当日粘性账本（防 cache 重刷 KPI 归零）
   * 2) 异步：EAP_RECORD 按机积分；已有完整汇总则静默刷新、只升不降
   */
  const dayParts = shanghaiDayParts()
  const sticky = ensureStickyDay(dayParts.ymd)
  const stopByCode = new Map<string, StopHoursEntry>()
  for (const [code, ov] of live) {
    const line = byCode.get(code)?.line || ''
    setStopMonotonic(
      stopByCode,
      code,
      ov.alarmSeconds,
      'monitor.alarm',
      { stop: 0, offline: 0, alarm: ov.alarmSeconds },
      line,
    )
  }
  for (const [code, ent] of sticky.byCode) {
    setStopMonotonic(stopByCode, code, ent.seconds, ent.source, ent.parts, ent.line)
  }
  const stickyReady = sticky.completedAt > 0
  const stopHoursSource = stickyReady
    ? sticky.source
    : stopByCode.size
      ? sticky.byCode.size
        ? sticky.source || 'monitor.alarm'
        : 'monitor.alarm'
      : 'none'
  const needStopEnrich =
    !stickyReady || Date.now() - sticky.completedAt >= STOP_REFRESH_MS
  const silentStopEnrich = stickyReady && needStopEnrich

  if (!devices.length) {
    throw new MesHttpError(
      'api_error',
      200,
      '/api/md/formdata/Page',
      '鼎泰设备台账/联机均未取到数据（可能超时）。请稍后重试或检查 MES 网络',
    )
  }

  const plantOee =
    oeeN > 0
      ? {
          oee: oeeSum / oeeN,
          availability: oeeSum / oeeN,
          performance: oeeSum / oeeN,
          quality: 1,
        }
      : null

  const repairs: AlarmRecord[] = []
  const repairOpenByCode = new Map<string, RepairOpenMeta>()
  for (const row of asMesItems(repairBody)) {
    const mapped = mapRepairRow(row)
    const code = mapped?.equipmentCode || str(row.CWC_NO)
    const d = byCode.get(code)
    if (!d) continue
    const statusName = (mapped?.statusName || str(row.CSTATUS_NAME) || str(row.CSTATUS)).trim()
    if (/关闭|完成|已完成|CLOSED|DONE|作废|取消/i.test(statusName)) continue
    if (mapped?.endAt) continue
    const errorName =
      (mapped?.faultName && mapped.faultName !== '未填故障类型' ? mapped.faultName : '') ||
      str(row.CERROR_NAME) ||
      str(row.CCAUSE) ||
      str(row.CERROR_DESC) ||
      '未填故障类型'
    const urgent =
      !!mapped?.urgent || str(row.CIS_URGENT) === 'Y' || /紧急/.test(str(row.CIS_URGENT_ZH))
    const ticketId = mapped?.id || `repair-${str(row.CREPAIR_CODE) || str(row.CID) || code}`
    const inRcaQueue = isQueueStatus(statusName)
    const rcaDiagnosable = !!(mapped && mapped.diagnosable && inRcaQueue)
    // 同一机多张开修单：保留更紧急/维修中的状态名；RCA 优先可研判单
    const prev = repairOpenByCode.get(code)
    const nextMeta: RepairOpenMeta = {
      errorName,
      statusName: statusName || 'open',
      rcaTicketId: prev?.rcaTicketId || null,
      rcaDiagnosable: !!prev?.rcaDiagnosable,
    }
    if (!prev || /维修中/.test(statusName) || (!/维修中/.test(prev.statusName) && urgent)) {
      nextMeta.errorName = errorName
      nextMeta.statusName = statusName || 'open'
    } else {
      nextMeta.errorName = prev.errorName
      nextMeta.statusName = prev.statusName
    }
    if (inRcaQueue) {
      if (!prev?.rcaDiagnosable && rcaDiagnosable) {
        nextMeta.rcaTicketId = ticketId
        nextMeta.rcaDiagnosable = true
      } else if (!prev?.rcaTicketId) {
        nextMeta.rcaTicketId = ticketId
        nextMeta.rcaDiagnosable = rcaDiagnosable
      } else if (prev.rcaDiagnosable) {
        nextMeta.rcaTicketId = prev.rcaTicketId
        nextMeta.rcaDiagnosable = true
      }
    }
    repairOpenByCode.set(code, nextMeta)
    repairs.push({
      id: ticketId,
      deviceId: d.id,
      code: str(row.CREPAIR_CODE) || str(row.CERROR_CODE) || 'REPAIR',
      level: urgent || /待派工|维修中/.test(statusName) ? 'critical' : 'warning',
      title: errorName || '维修工单未关闭',
      detail: `状态=${statusName || 'open'}；${str(row.CWC_NAME)}`,
      startedAt: str(row.CAPPLY_DATE) || shanghaiIso(),
      endedAt: null,
      source: 'erp',
    })
  }

  const maintAlerts: AlarmRecord[] = []
  for (const row of asMesItems(maintBody)) {
    const code = str(row.CWC_NO) || str(row.ENo) || str(row.EquipmentNo) || str(row.CEQUIPMENT_CODE)
    const code2 =
      code ||
      str(row.设备编号) ||
      Object.entries(row).find(([k, v]) => /NO|CODE|编号/i.test(k) && str(v).includes('/'))?.[1]
    const asset = str(code2)
    const d = asset ? byCode.get(asset) : undefined
    if (!d && !asset) continue
    const deviceId = d?.id || (asset ? stableIdFromCode(asset) : '')
    if (!deviceId) continue
    if (!d) {
      const nd: DeviceRecord = {
        id: deviceId,
        name: str(row.CWC_NAME) || str(row.EName) || asset,
        line: '待保养',
        assetCode: asset,
        mesCode: asset,
        costCenter: '—',
        model: '—',
        vendor: '—',
        online: true,
        updatedAt: shanghaiIso(),
      }
      devices.push(nd)
      byId.set(nd.id, nd)
      byCode.set(asset, nd)
    }
    maintAlerts.push({
      id: `maint-${str(row.CID) || asset}`,
      deviceId,
      code: str(row.CTEMP_NO) || str(row.TemplateNo) || str(row.CTEMPLATE_NO) || 'MAINT',
      level: 'warning',
      title:
        str(row.CTEMP_NAME) ||
        str(row.TemplateName) ||
        str(row.CTEMPLATE_NAME) ||
        '待保养任务',
      detail:
        [str(row.CTASK_TAG), str(row.CTASK_STAND_TIME_E) || str(row.CVALID_TIME), str(row.TaskDesc)]
          .filter(Boolean)
          .join(' · ') || '鼎泰待保养任务',
      startedAt: shanghaiIso(),
      endedAt: null,
      source: 'mes',
    })
  }

  for (const row of asMesItems(inspBody)) {
    const asset =
      str(row.CWC_NO) ||
      str(row.ENo) ||
      str(row.CEQUIPMENT_CODE) ||
      str(Object.values(row).find((v) => typeof v === 'string' && String(v).includes('88.')) || '')
    const d = asset ? byCode.get(asset) : undefined
    if (!d) continue
    maintAlerts.push({
      id: `pm-${str(row.CID) || asset}`,
      deviceId: d.id,
      code: str(row.CTEMP_NO) || str(row.TemplateNo) || 'PM',
      level: 'warning',
      title: str(row.CTEMP_NAME) || str(row.TemplateName) || '待检任务',
      detail:
        [str(row.CTASK_TAG), str(row.CTASK_STAND_TIME_S), str(row.CTASK_STAND_TIME_E)]
          .filter(Boolean)
          .join(' · ') || '鼎泰待检任务未关闭',
      startedAt: shanghaiIso(),
      endedAt: null,
      source: 'mes',
    })
  }

  const bag: CacheBag = {
    at: Date.now(),
    devices,
    ledgerDevices,
    byId,
    byCode,
    live,
    stopByCode,
    stopHoursSource,
    stopHoursPending: !stickyReady,
    plantOee,
    repairs,
    repairOpenByCode,
    maintAlerts,
    maintRaw: asMesItems(maintBody),
    inspRaw: asMesItems(inspBody),
  }
  cache = bag
  if (needStopEnrich && !stopEnrichPromise) {
    scheduleStopHoursEnrich(cred, bag, { silent: silentStopEnrich })
  } else if (!stickyReady && stopEnrichPromise) {
    bag.stopHoursPending = true
  }
  return cache
}

export async function mesListDevices(cred: WorkbuddyMesCreds): Promise<DeviceRecord[]> {
  const c = await loadCache(cred)
  return c.devices.map((d) => ({ ...d, updatedAt: shanghaiIso() }))
}

export async function mesGetDevice(cred: WorkbuddyMesCreds, deviceId: string): Promise<DeviceRecord> {
  const c = await loadCache(cred)
  const d = c.byId.get(deviceId)
  if (!d) throw new MesHttpError('api_error', 404, '/api/md/formdata/Page', `未知设备 ${deviceId}`)
  return { ...d, updatedAt: shanghaiIso() }
}

export async function mesListAlarms(
  cred: WorkbuddyMesCreds,
  deviceId?: string,
): Promise<AlarmRecord[]> {
  const c = await loadCache(cred)
  const all = [...c.repairs, ...c.maintAlerts].sort((a, b) =>
    a.startedAt < b.startedAt ? 1 : -1,
  )
  if (!deviceId) return all
  return all.filter((a) => a.deviceId === deviceId)
}

/** 自缓存同步算出健康卡（总览批量用；不触发单机 EAP/稼动详情） */
function healthFromCache(c: CacheBag, deviceId: string): HealthSnapshot {
  const device = c.byId.get(deviceId)
  if (!device) throw new MesHttpError('api_error', 404, '/api/md/formdata/Page', `未知设备 ${deviceId}`)

  const live = c.live.get(device.assetCode)
  const open = [...c.repairs, ...c.maintAlerts].filter((a) => a.deviceId === deviceId && !a.endedAt)
  const critical = open.filter((a) => a.level === 'critical').length
  const warning = open.filter((a) => a.level === 'warning').length

  const oee = live ? live.oee : c.plantOee?.oee ?? 0
  const availability = oee
  const performance = live ? live.progress || oee : oee
  const quality = 1

  let score = Math.round(100 * (0.5 * availability + 0.3 * performance + 0.2 * quality))
  score -= critical * 18 + warning * 8
  if (live && /报警/.test(live.status)) score -= 12
  if (!device.online) score = Math.min(score, 35)
  score = clamp(score, 0, 100)

  const reasons: string[] = []
  if (live) reasons.push(`联机状态 ${live.status}；稼动 ${(oee * 100).toFixed(1)}%`)
  else reasons.push('无联机 MONITOR 覆盖，仅台账/维修维保信号')
  if (!device.online) reasons.push('设备判定为停机/离线')
  if (critical) reasons.push(`未关闭维修 ${critical} 条`)
  if (warning) reasons.push(`保养/点检待办 ${warning} 条`)

  const downtimeRisk = clamp(
    100 - score + critical * 12 + warning * 5 + (live && /停机|离线/.test(live.status) ? 20 : 0),
    0,
    100,
  )
  const pdmWindowDays =
    !device.online || critical ? 0 : downtimeRisk >= 70 ? 1 : downtimeRisk >= 45 ? 3 : downtimeRisk >= 25 ? 7 : 14

  const stopEnt = c.stopByCode.get(device.assetCode)
  const unplannedStopHours = secondsToHours(stopEnt?.seconds ?? 0)
  const rawParts = stopEnt?.parts || emptyStopParts()
  const unplannedStopParts = {
    stop: secondsToHours(rawParts.stop || 0),
    offline: secondsToHours(rawParts.offline || 0),
    alarm: secondsToHours(rawParts.alarm || 0),
  }
  if (unplannedStopHours > 0) {
    const bits: string[] = []
    if (unplannedStopParts.stop > 0) bits.push(`停机 ${unplannedStopParts.stop}h`)
    if (unplannedStopParts.offline > 0) bits.push(`离线 ${unplannedStopParts.offline}h`)
    if (unplannedStopParts.alarm > 0) bits.push(`报警 ${unplannedStopParts.alarm}h`)
    reasons.push(
      bits.length
        ? `今日非计划停机 ${unplannedStopHours}h（${bits.join(' · ')}）`
        : `今日非计划停机 ${unplannedStopHours}h`,
    )
  }

  let leaderHint = '眼下看着还算正常'
  if (!device.online) leaderHint = '这台现在是停着或连不上的，容易耽误产量'
  else if (critical) leaderHint = '还有维修没做完，最好先把单子收尾'
  else if (warning) leaderHint = '有保养/点检还没做，可以提前排时间'
  else if (unplannedStopHours >= 1) {
    leaderHint = `今天已非计划停约 ${unplannedStopHours}h，优先核对原因`
  } else if (live && live.oee < 0.6) {
    leaderHint = `干活偏少（稼动约 ${(live.oee * 100).toFixed(1)}%），看看是不是停机或报警`
  }

  const formulaNote =
    `score=round(100×(0.5A+0.3P+0.2Q))−18×critical−8×warning` +
    `${live && /报警/.test(live.status) ? '−12(报警)' : ''}；` +
    `A/P 来自 CNC MONITOR COEE/CPROGRESS（无则厂均值）；` +
    `unplannedStopHours=EAP_RECORD积分停机/离线/报警（异步）或 MONITOR.AlarmTime；` +
    `单机时段见打开设备；lossYuan=0（MES 无单价，不编造）；只读对接`

  const repairMeta = c.repairOpenByCode.get(device.assetCode)
  const rcaTicketId =
    repairMeta?.rcaDiagnosable && repairMeta.rcaTicketId
      ? String(repairMeta.rcaTicketId)
      : null

  return {
    deviceId,
    score,
    level: levelFrom(score, device.online, critical),
    confidence: Number(clamp(0.55 + (live ? 0.25 : 0) + (open.length ? 0.1 : 0), 0.2, 0.95).toFixed(3)),
    oee,
    availability: Number(availability.toFixed(4)),
    performance: Number(performance.toFixed(4)),
    quality: Number(quality.toFixed(4)),
    openAlarms: open.length,
    criticalAlarms: critical,
    rcaTicketId,
    rcaDiagnosable: !!rcaTicketId,
    updatedAt: shanghaiIso(),
    reasons,
    formulaNote,
    downtimeRisk: Math.round(downtimeRisk),
    degradeSlope: Number((critical ? -2.4 : warning ? -1.0 : live && live.oee < 0.5 ? -1.2 : 0.1).toFixed(2)),
    lossYuanPerShift: 0,
    unplannedStopHours,
    unplannedStopParts,
    pdmWindowDays,
    leaderHint,
  }
}

export async function mesGetHealth(
  cred: WorkbuddyMesCreds,
  deviceId: string,
): Promise<HealthSnapshot> {
  const c = await loadCache(cred)
  return healthFromCache(c, deviceId)
}

/**
 * 总览一批出齐：仅「有联机 MONITOR 采样」的机台。
 * 台账有、但无成型/钻机联机覆盖的不进总览（无采集就无实时状态，展示无意义）。
 * 单机详情仍可按 id 查；不拉 EAP/稼动详情（点开设备走 mesGetTelemetry）。
 */
export async function mesListOverviewDevices(
  cred: WorkbuddyMesCreds,
): Promise<Array<DeviceRecord & { health: HealthSnapshot }>> {
  const c = await loadCache(cred)
  return c.devices
    .filter((d) => c.live.has(d.assetCode))
    .map((d) => {
      const health = healthFromCache(c, d.id)
      return {
        ...d,
        updatedAt: shanghaiIso(),
        health: {
          ...health,
          formulaNote: '',
          reasons: health.reasons.slice(0, 2),
        },
      }
    })
}

export async function mesGetTelemetry(
  cred: WorkbuddyMesCreds,
  deviceId: string,
  windowMin = 30,
): Promise<TelemetryBundle> {
  const c = await loadCache(cred)
  const device = c.byId.get(deviceId)
  if (!device) throw new MesHttpError('api_error', 404, '/api/md/formdata/Page', `未知设备 ${deviceId}`)

  const win = clamp(Math.round(windowMin), 5, 1440)
  const asOf = shanghaiIso()
  const day = shanghaiDayParts()
  const live = c.live.get(device.assetCode)
  const latest: TelemetryPoint[] = []
  const series: TelemetrySeries[] = []

  if (live) {
    latest.push({
      metric: 'oee_pct',
      label: '稼动率',
      unit: '%',
      value: Number((live.oee * 100).toFixed(3)),
      thresholdLow: 60,
      breached: live.oee * 100 < 60,
      sampledAt: live.machineTime || asOf,
      lagMs: 0,
      quality: 'good',
      sourceTag: 'mes',
      confidence: 0.9,
    })
    latest.push({
      metric: 'progress_pct',
      label: '当趟进度',
      unit: '%',
      value: Number((live.progress * 100).toFixed(3)),
      breached: false,
      sampledAt: live.machineTime || asOf,
      lagMs: 0,
      quality: 'good',
      sourceTag: 'mes',
      confidence: 0.85,
    })
  }

  // 拉足今日分钟级轨迹（文档允许 PS 很大）；侧栏按小时汇总，折线仍取近窗
  const recPath =
    `/api/cnc/Report/GetDeviceStatusBySp3?type=EAP_RECORD&condition=` +
    encodeURIComponent(`PI:1;PS:1440;DN:${device.assetCode}`)
  const recBody = await mesGetOptional(cred, recPath)
  const recRows = asMesItems(recBody)
  const pts: { t: string; v: number; kind: MesRunKind }[] = []
  for (const row of recRows) {
    const t = str(row.CMACHINE_TIME)
    const st = str(row.CREAL_STATUS)
    const kind = normalizeMesStatus(st).kind
    const v = kind === 'work' ? 1 : kind === 'stop' || kind === 'offline' ? 0 : 0.5
    if (t) pts.push({ t, v, kind })
  }
  if (pts.length >= 2) {
    series.push({
      metric: 'run_state',
      label: '近窗运行轨迹',
      unit: '',
      points: pts.slice(-Math.min(win, pts.length)).map((p) => ({ t: p.t, v: p.v })),
    })
    const last = pts[pts.length - 1]
    latest.push({
      metric: 'run_state',
      label: '运行状态',
      unit: '',
      value: last?.v ?? 0,
      breached: (last?.v ?? 1) < 0.5,
      sampledAt: last?.t || asOf,
      lagMs: 0,
      quality: 'good',
      sourceTag: 'mes',
      confidence: 0.88,
    })
  }

  let hourlyStatus = buildHourlyFromRecords(recRows, day.ymd)
  const hourlyHasData = hourlyStatus.some((b) => {
    const s = b.secs
    return s.work + s.stop + s.idle + s.alarm + s.offline + s.unknown > 0
  })

  // EAP 无时长时，用稼动表该机今日小时桶补（严格过滤设备编码，禁止全表）
  if (!hourlyHasData) {
    const oeeBody = await mesPostReadOptional(cred, '/api/md/formdata/Page', {
      Pid: DINGTAI_FORM_OEE,
      PageIndex: 1,
      PageSize: 48,
      SearchList: [
        {
          ColumnName: 'CMACHINE_NAME',
          SearchType: 'equal',
          SearchValue: device.assetCode,
        },
        {
          ColumnName: 'CDATE',
          SearchType: 'between',
          SearchValue: `${day.ymd},${day.ymd}`,
        },
      ],
    })
    if (oeeBody && dingtaiOk(oeeBody)) {
      const oeeRows = asMesItems(oeeBody).filter(
        (r) => rowMachineCode(r) === device.assetCode && rowIsToday(r, day),
      )
      const fromOee = hourlyFromOeeRows(oeeRows, day)
      if (
        fromOee.some((b) => {
          const s = b.secs
          return s.work + s.stop + s.idle + s.alarm + s.offline > 0
        })
      ) {
        hourlyStatus = fromOee
      }
    }
  }

  // 当前状态：联机 MONITOR > 轨迹末点 > 台账 WorkStatus
  // 成型/钻机以外设备通常无 MONITOR/EAP_RECORD，不得假装「运行中」
  let mesStatus: MesRunStatus | undefined
  if (live?.status) {
    const n = normalizeMesStatus(live.status)
    mesStatus = { ...n, at: live.machineTime || asOf }
  } else if (pts.length) {
    const last = pts[pts.length - 1]
    mesStatus = {
      kind: last.kind,
      label: kindLabel(last.kind),
      raw: last.kind,
      at: last.t,
    }
  } else if (device.runStatus && device.runStatus !== '状态未知' && device.runStatus !== '未知') {
    const n = normalizeMesStatus(device.runStatus)
    mesStatus = { ...n, at: device.updatedAt || asOf }
  } else {
    mesStatus = {
      kind: 'unknown',
      label: '未接入联机',
      raw: '',
      at: asOf,
    }
  }

  // 禁止编造振动/炉温等工艺测点
  const goodRatio = latest.length
    ? latest.filter((p) => p.quality === 'good').length / latest.length
    : 0

  return {
    deviceId,
    windowMin: win,
    asOf,
    schemaVersion: MES_TELEMETRY_SCHEMA,
    latest,
    series,
    avgLagMs: 0,
    goodRatio: Number(goodRatio.toFixed(3)),
    mesStatus,
    hourlyStatus,
  }
}

export async function mesProbe(cred: WorkbuddyMesCreds): Promise<{
  ok: boolean
  deviceCount: number
  detail: string
}> {
  try {
    const devices = await mesListDevices(cred)
    return {
      ok: true,
      deviceCount: devices.length,
      detail: `已登录鼎泰 MES（只读），台账/联机合计 ${devices.length} 台`,
    }
  } catch (e) {
    return {
      ok: false,
      deviceCount: 0,
      detail: e instanceof Error ? e.message : String(e),
    }
  }
}
