/**
 * 近 N 日非计划停机（按日）——只读。
 *
 * 数据源策略（禁止编造）：
 * 1) 历史日：TBL_EAP_OEE 小时桶（CSTOP+COFFLINE+CALARM），按机过滤，客户端再校验编码/日期
 * 2) 当日：优先对齐总览停机账本 stopByCode（与「今日非计划停机」同数），禁止再用稀疏 EAP 重算虚高
 * 3) EAP_RECORD 仅作「当日账本尚未就绪」时的弱回退，且单机单日封顶 24h（今日再封顶到已过秒数）
 *
 * 某日无任何有效行 → 不产出 0 小时，只写 gaps。
 */
import { addDaysYmd, diffDaysYmd, shanghaiYmdOf } from '../ask_catalog.js'
import type { WorkbuddyMesCreds } from '../workbuddy_config.js'
import {
  DINGTAI_FORM_OEE,
  mesGetPdmContext,
  normalizeMesStatus,
  type MesPdmContext,
} from './mes_erp.js'
import { asMesItems, dingtaiOk, mesGetOptional, mesPostReadOptional } from './mes_http.js'

export const DOWNTIME_DAILY_MAX_DAYS = 10
const FETCH_CONCURRENCY = 6
const CACHE_TTL_MS = 5 * 60_000
const DAY_SEC = 24 * 3600

export type DailyUnplannedDevice = {
  date: string
  equipment: string
  workshop: string
  seconds: number
  hours: number
  source: 'oee_hourly' | 'stop_ledger' | 'eap_record'
}

export type DailyUnplannedResult = {
  from: string
  to: string
  devicesQueried: number
  devicesWithAnyData: number
  rows: DailyUnplannedDevice[]
  dayCoverage: Array<{
    date: string
    devicesWithData: number
    hasData: boolean
    plantSeconds: number
  }>
  gaps: string[]
  endpoints: string[]
}

type EapKind = 'work' | 'stop' | 'idle' | 'alarm' | 'offline' | 'unknown'

type CacheEntry = { at: number; key: string; value: DailyUnplannedResult }
let cache: CacheEntry | null = null

function str(v: unknown): string {
  return v == null ? '' : String(v).trim()
}

function round2(n: number): number {
  return Math.round(Math.max(0, n) * 100) / 100
}

function listYmds(from: string, to: string): string[] {
  const out: string[] = []
  const days = diffDaysYmd(from, to)
  if (!Number.isFinite(days) || days < 0) return out
  for (let i = 0; i <= days; i += 1) out.push(addDaysYmd(from, i))
  return out
}

function parseDurationSeconds(v: unknown): number {
  if (v == null || v === '') return 0
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? v : 0
  const s = String(v).trim()
  const hm = s.match(/^(\d+):([0-5]\d):([0-5]\d)$/)
  if (hm) return Number(hm[1]) * 3600 + Number(hm[2]) * 60 + Number(hm[3])
  const n = Number(s)
  return Number.isFinite(n) && n > 0 ? n : 0
}

function oeeUnplannedSeconds(row: Record<string, unknown>): number {
  return (
    parseDurationSeconds(row.CSTOP) +
    parseDurationSeconds(row.COFFLINE) +
    parseDurationSeconds(row.CALARM)
  )
}

function rowMachineCode(row: Record<string, unknown>): string {
  return (
    str(row.CMACHINE_NAME) ||
    str(row.CEQUIPMENT_CODE) ||
    str(row.CWC_NO) ||
    str(row.ENo) ||
    ''
  )
}

/** CDATE / 年月日字段 → YYYY-MM-DD */
export function rowOeeYmd(row: Record<string, unknown>): string {
  const cdate = str(row.CDATE) || str(row.CSHIFT_DATE) || str(row.CDate)
  if (cdate.length >= 10) {
    const head = cdate.slice(0, 10).replace(/\//g, '-')
    if (/^\d{4}-\d{2}-\d{2}$/.test(head)) return head
    const compact = cdate.replace(/[^\d]/g, '')
    if (compact.length >= 8) {
      return `${compact.slice(0, 4)}-${compact.slice(4, 6)}-${compact.slice(6, 8)}`
    }
  }
  const y = str(row.CYEAR) || str(row.CYear)
  const m = (str(row.CMONTH) || str(row.CMonth)).padStart(2, '0')
  const d = (str(row.CDAY) || str(row.CDay)).padStart(2, '0')
  if (y && m && d && m !== '00' && d !== '00') return `${y}-${m}-${d}`
  return ''
}

/** 单机单日封顶：完整日 ≤24h；今日 ≤ 已过秒数（上海） */
export function capDeviceDaySeconds(sec: number, ymd: string, now: Date = new Date()): number {
  const n = Math.max(0, Number(sec) || 0)
  const today = shanghaiYmdOf(now)
  if (ymd < today) return Math.min(n, DAY_SEC)
  if (ymd > today) return 0
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(now)
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value || 0)
  const elapsed = get('hour') * 3600 + get('minute') * 60 + get('second')
  return Math.min(n, Math.max(0, elapsed), DAY_SEC)
}

/**
 * 稼动小时行 → 按日非计划秒（调用方须已按设备过滤）。
 */
export function integrateOeeHourlyUnplannedByDay(
  rows: Record<string, unknown>[],
  equipmentCode: string,
  fromYmd: string,
  toYmd: string,
): Map<string, number> {
  const byDay = new Map<string, number>()
  const code = str(equipmentCode)
  for (const row of rows) {
    if (rowMachineCode(row) !== code) continue
    const ymd = rowOeeYmd(row)
    if (!ymd || ymd < fromYmd || ymd > toYmd) continue
    const sec = oeeUnplannedSeconds(row)
    if (sec <= 0) continue
    byDay.set(ymd, (byDay.get(ymd) || 0) + sec)
  }
  return byDay
}

function eapIntervalSec(
  cur: { ms: number; kind: EapKind },
  next: { ms: number; kind: EapKind } | null,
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

/** 仅弱回退用；稀疏同状态长间隔会偏高，故必须再 cap。 */
export function integrateEapUnplannedByDay(
  rows: Record<string, unknown>[],
  fromYmd: string,
  toYmd: string,
): Map<string, number> {
  const byYmd = new Map<string, { ms: number; kind: EapKind }[]>()
  for (const row of rows) {
    const t = str(row.CMACHINE_TIME)
    if (!t || t.length < 10) continue
    const ymd = t.slice(0, 10)
    if (ymd < fromYmd || ymd > toYmd) continue
    if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd)) continue
    const ms = Date.parse(t.replace(' ', 'T') + '+08:00')
    if (!Number.isFinite(ms)) continue
    const kind = normalizeMesStatus(str(row.CREAL_STATUS)).kind as EapKind
    const list = byYmd.get(ymd) || []
    list.push({ ms, kind })
    byYmd.set(ymd, list)
  }
  const byDay = new Map<string, number>()
  for (const [ymd, list] of byYmd) {
    list.sort((a, b) => a.ms - b.ms)
    let sec = 0
    for (let i = 0; i < list.length; i += 1) {
      const cur = list[i]!
      const next = i < list.length - 1 ? list[i + 1]! : null
      const dt = eapIntervalSec(cur, next)
      if (dt <= 0) continue
      if (cur.kind === 'stop' || cur.kind === 'offline' || cur.kind === 'alarm') sec += dt
    }
    if (sec > 0) byDay.set(ymd, sec)
  }
  return byDay
}

async function fetchOeeHourlyRows(
  cred: WorkbuddyMesCreds,
  code: string,
  from: string,
  to: string,
  spanDays: number,
): Promise<Record<string, unknown>[]> {
  const pageSize = Math.min(500, Math.max(48, spanDays * 24 + 24))
  const body = await mesPostReadOptional(cred, '/api/md/formdata/Page', {
    Pid: DINGTAI_FORM_OEE,
    PageIndex: 1,
    PageSize: pageSize,
    SearchList: [
      { ColumnName: 'CMACHINE_NAME', SearchType: 'equal', SearchValue: code },
      { ColumnName: 'CDATE', SearchType: 'between', SearchValue: `${from},${to}` },
    ],
  })
  if (!body || !dingtaiOk(body)) return []
  return (asMesItems(body) as Record<string, unknown>[]).filter((r) => rowMachineCode(r) === code)
}

async function fetchEapTodayOnly(
  cred: WorkbuddyMesCreds,
  code: string,
  today: string,
): Promise<Record<string, unknown>[]> {
  const path =
    `/api/cnc/Report/GetDeviceStatusBySp3?type=EAP_RECORD&condition=` +
    encodeURIComponent(`PI:1;PS:2000;DN:${code}`)
  const body = await mesGetOptional(cred, path)
  if (!body || !dingtaiOk(body)) return []
  return (asMesItems(body) as Record<string, unknown>[]).filter((r) => {
    const t = str(r.CMACHINE_TIME)
    return t.startsWith(today)
  })
}

async function mapPool<T, R>(items: T[], concurrency: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let cursor = 0
  const worker = async () => {
    while (cursor < items.length) {
      const i = cursor
      cursor += 1
      out[i] = await fn(items[i]!)
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(concurrency, Math.max(1, items.length)) }, () => worker()),
  )
  return out
}

type DeviceDayAcc = {
  seconds: number
  source: DailyUnplannedDevice['source']
}

function sourceRank(s: DailyUnplannedDevice['source']): number {
  if (s === 'stop_ledger') return 3
  if (s === 'oee_hourly') return 2
  return 1
}

function mergeDay(
  map: Map<string, DeviceDayAcc>,
  ymd: string,
  sec: number,
  source: DailyUnplannedDevice['source'],
  now: Date,
): void {
  const capped = capDeviceDaySeconds(sec, ymd, now)
  if (capped <= 0) return
  const prev = map.get(ymd)
  if (!prev) {
    map.set(ymd, { seconds: capped, source })
    return
  }
  const pr = sourceRank(prev.source)
  const nr = sourceRank(source)
  if (nr > pr || (nr === pr && capped >= prev.seconds)) {
    map.set(ymd, { seconds: capped, source })
  }
}

/**
 * 联机设备近 N 日非计划停机按日明细。
 */
export async function queryEapDailyUnplannedStop(opts: {
  from: string
  to: string
  cred?: WorkbuddyMesCreds
  now?: Date
  fetchOeeRows?: (code: string) => Promise<Record<string, unknown>[]>
  fetchEapRows?: (code: string) => Promise<Record<string, unknown>[]>
  /** 测试注入上下文 */
  context?: MesPdmContext
}): Promise<DailyUnplannedResult> {
  const from = String(opts.from || '').trim()
  const to = String(opts.to || '').trim()
  const now = opts.now || new Date()
  const today = shanghaiYmdOf(now)
  const span = diffDaysYmd(from, to) + 1
  const endpoints = [
    `POST /api/md/formdata/Page Pid=${DINGTAI_FORM_OEE}（按机+日期，客户端再过滤）`,
    '总览停机账本 stopByCode（当日）',
  ]

  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || !Number.isFinite(span) || span < 1) {
    return {
      from,
      to,
      devicesQueried: 0,
      devicesWithAnyData: 0,
      rows: [],
      dayCoverage: [],
      gaps: ['时间窗非法，未取数'],
      endpoints,
    }
  }
  if (span > DOWNTIME_DAILY_MAX_DAYS) {
    return {
      from,
      to,
      devicesQueried: 0,
      devicesWithAnyData: 0,
      rows: [],
      dayCoverage: [],
      gaps: [
        `时间跨度 ${span} 天超过本指标上限 ${DOWNTIME_DAILY_MAX_DAYS} 天；请改为近 ${DOWNTIME_DAILY_MAX_DAYS} 天`,
      ],
      endpoints,
    }
  }

  const cacheKey = `${from}|${to}|${today}`
  if (
    cache &&
    cache.key === cacheKey &&
    Date.now() - cache.at < CACHE_TTL_MS &&
    !opts.fetchOeeRows &&
    !opts.fetchEapRows &&
    !opts.context
  ) {
    return cache.value
  }

  const ctx = opts.context || (await mesGetPdmContext())
  const codes = [...ctx.live.keys()].sort()
  const gaps: string[] = []

  if (!codes.length) {
    return {
      from,
      to,
      devicesQueried: 0,
      devicesWithAnyData: 0,
      rows: [],
      dayCoverage: listYmds(from, to).map((date) => ({
        date,
        devicesWithData: 0,
        hasData: false,
        plantSeconds: 0,
      })),
      gaps: ['MONITOR 无联机设备，无法取按日停机'],
      endpoints,
    }
  }

  const cred =
    opts.cred ||
    (await import('../workbuddy_config.js')).readWorkbuddyMes()

  const needHistory = from < today
  const includeToday = to >= today && from <= today

  const perDevice = await mapPool(codes, FETCH_CONCURRENCY, async (code) => {
    const workshop = ctx.byCode.get(code)?.line || '未分区'
    const dayMap = new Map<string, DeviceDayAcc>()

    if (needHistory || (includeToday && !ctx.stopByCode.get(code)?.seconds)) {
      const oeeRows = opts.fetchOeeRows
        ? await opts.fetchOeeRows(code)
        : await fetchOeeHourlyRows(cred, code, from, to, span)
      const oeeByDay = integrateOeeHourlyUnplannedByDay(oeeRows, code, from, to)
      for (const [ymd, sec] of oeeByDay) {
        if (ymd === today && includeToday) continue // 当日留给账本
        mergeDay(dayMap, ymd, sec, 'oee_hourly', now)
      }
    }

    if (includeToday) {
      const ent = ctx.stopByCode.get(code)
      const ledgerSec = Math.max(0, Number(ent?.seconds) || 0)
      if (ledgerSec > 0) {
        mergeDay(dayMap, today, ledgerSec, 'stop_ledger', now)
      } else if (!dayMap.has(today)) {
        // 账本尚无：弱回退 EAP 当日，且 cap
        const eapRows = opts.fetchEapRows
          ? await opts.fetchEapRows(code)
          : await fetchEapTodayOnly(cred, code, today)
        const eapByDay = integrateEapUnplannedByDay(eapRows, today, today)
        const sec = eapByDay.get(today) || 0
        if (sec > 0) mergeDay(dayMap, today, sec, 'eap_record', now)
      }
    }

    return { code, workshop, dayMap }
  })

  const rows: DailyUnplannedDevice[] = []
  let devicesWithAnyData = 0
  const dayDevices = new Map<string, number>()
  const daySeconds = new Map<string, number>()
  let usedOee = 0
  let usedLedger = 0
  let usedEap = 0

  for (const d of perDevice) {
    if (!d.dayMap.size) continue
    devicesWithAnyData += 1
    for (const [ymd, acc] of d.dayMap) {
      if (acc.seconds <= 0) continue
      if (acc.source === 'oee_hourly') usedOee += 1
      if (acc.source === 'stop_ledger') usedLedger += 1
      if (acc.source === 'eap_record') usedEap += 1
      dayDevices.set(ymd, (dayDevices.get(ymd) || 0) + 1)
      daySeconds.set(ymd, (daySeconds.get(ymd) || 0) + acc.seconds)
      rows.push({
        date: ymd,
        equipment: d.code,
        workshop: d.workshop,
        seconds: acc.seconds,
        hours: round2(acc.seconds / 3600),
        source: acc.source,
      })
    }
  }

  const dayCoverage = listYmds(from, to).map((date) => {
    const devicesWithData = dayDevices.get(date) || 0
    return {
      date,
      devicesWithData,
      hasData: devicesWithData > 0,
      plantSeconds: daySeconds.get(date) || 0,
    }
  })

  const missingDays = dayCoverage.filter((d) => !d.hasData).map((d) => d.date)
  if (missingDays.length) {
    gaps.push(
      `以下日期无可用停机时长，未计入（不是停机为 0）：${missingDays.join('、')}`,
    )
  }

  gaps.push(
    '口径：历史日=稼动小时表 CSTOP+COFFLINE+CALARM（按机过滤）；' +
      '当日=总览非计划停机账本（与「今日非计划停机」对齐）；' +
      '单机单日不超过 24h（今日不超过已过时长）。' +
      'EAP_RECORD 近实时轨迹通常不含历史日，不能单独支撑多日趋势。',
  )
  if (usedOee > 0) gaps.push(`本窗有据机日中，稼动小时表贡献 ${usedOee} 条机日`)
  if (usedLedger > 0) gaps.push(`当日对齐总览停机账本：${usedLedger} 台`)
  if (usedEap > 0) {
    gaps.push(
      `当日账本缺失时用 EAP 弱回退 ${usedEap} 台（可能偏高，已封顶）；补全后请重问以与总览对齐`,
    )
  }
  if (devicesWithAnyData < codes.length) {
    gaps.push(`联机 ${codes.length} 台中 ${codes.length - devicesWithAnyData} 台窗口内无任何有据机日`)
  }
  if (!rows.length) {
    gaps.push(
      '窗口内无有据停机时长。若历史日全空：稼动小时表可能未返回或 SearchList 未生效；' +
        '请改问「今天非计划停机最久的前 10 台」或「近 7 天维修单量」，勿把缺日当成停机下降。',
    )
  }
  if (includeToday && dayCoverage.find((d) => d.date === today)?.hasData) {
    gaps.push(`今日 ${today} 为截至查询时刻的累计，不是完整自然日`)
  }

  const value: DailyUnplannedResult = {
    from,
    to,
    devicesQueried: codes.length,
    devicesWithAnyData,
    rows,
    dayCoverage,
    gaps,
    endpoints,
  }
  if (!opts.fetchOeeRows && !opts.fetchEapRows && !opts.context) {
    cache = { at: Date.now(), key: cacheKey, value }
  }
  return value
}

export function clearDailyUnplannedCache(): void {
  cache = null
}
