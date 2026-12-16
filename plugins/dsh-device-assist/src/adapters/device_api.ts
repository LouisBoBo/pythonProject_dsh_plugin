import { loadConfig } from '../config.js'
import {
  getMockDevice,
  listMockDevices,
  mockAlarms,
  mockHealth,
  mockTelemetry,
} from '../mock/engine.js'
import { MOCK_PLANT } from '../mock/catalog.js'
import type {
  AlarmRecord,
  DataSourceMeta,
  DeviceRecord,
  HealthSnapshot,
  LeaderOverview,
  MissionOverview,
  OverviewPayload,
  TelemetryBundle,
} from '../types.js'
import { assertOutboundHttpBase, shanghaiIso } from '../util.js'
import {
  publicDeviceSourceHint,
  readWorkbuddyDeviceAssist,
  readWorkbuddyMes,
} from '../workbuddy_config.js'
import {
  mesGetDevice,
  mesGetHealth,
  mesGetTelemetry,
  mesListAlarms,
  mesListDevices,
  mesListOverviewDevices,
  mesProbe,
  mesStopHoursState,
} from './mes_erp.js'
import type { StopDeviceShare, StopLossShare } from '../types.js'
import { notePlantStopHours, readAiHitRate } from '../metrics.js'
import { MesHttpError } from './mes_http.js'
import {
  formatPdmSummaryMarkdown,
  getPdmScheduleItem,
  listPdmImmediateItems,
  listPdmSchedule,
  pdmMissionSummary,
  pdmWindowByDeviceCode,
} from '../pdm_schedule.js'
import { buildMustDecideToday } from '../must_decide.js'
export { listPdmSchedule, getPdmScheduleItem, formatPdmSummaryMarkdown }

export class DeviceApiError extends Error {
  code: 'not_configured' | 'api_error' | 'not_found' | 'auth_error'
  constructor(code: DeviceApiError['code'], message: string) {
    super(message)
    this.code = code
  }
}

export type LiveSourceKind = 'mock' | 'api' | 'mes'

/**
 * 数据源优先级（谨慎 · 禁止静默假厂）：
 * 1) forceMock → mock（仅显式联调/自测）
 * 2) device_assist.base_url → 专用采集 API
 * 3) 否则 mes（未配置时由下游报 not_configured / 空列表，绝不回落演示厂）
 */
export function resolveLiveSource(): LiveSourceKind {
  const cfg = loadConfig()
  if (cfg.forceMock) return 'mock'
  if (readWorkbuddyDeviceAssist().baseUrl) return 'api'
  return 'mes'
}

function useMock(): boolean {
  return resolveLiveSource() === 'mock'
}

function wrapMes<T>(fn: () => Promise<T>): Promise<T> {
  return fn().catch((e) => {
    if (e instanceof MesHttpError) {
      const code =
        e.code === 'not_configured'
          ? 'not_configured'
          : e.code === 'auth_error'
            ? 'auth_error'
            : e.code === 'write_forbidden'
              ? 'api_error'
              : e.status === 404
                ? 'not_found'
                : 'api_error'
      throw new DeviceApiError(code, e.message)
    }
    throw new DeviceApiError('api_error', e instanceof Error ? e.message : String(e))
  })
}

export function currentSource(): DataSourceMeta {
  const hint = publicDeviceSourceHint()
  const kind = resolveLiveSource()
  const cfg = loadConfig()
  if (kind === 'mock') {
    return {
      mode: 'mock',
      label: 'MES/ERP Mock（开发演示）',
      asOf: shanghaiIso(),
      note: hint.configured
        ? 'forceMock=true，已忽略系统配置中的 MES/采集 API（演示数据，非现场）'
        : `forceMock=true；演示厂区 ${MOCK_PLANT.plantName}（非现场）`,
    }
  }
  if (kind === 'api') {
    return {
      mode: 'api',
      label: '设备采集 API',
      asOf: shanghaiIso(),
      note: hint.baseUrl,
    }
  }
  return {
    mode: 'mes',
    label: '鼎泰 MES（只读 · 系统配置 mes.*）',
    asOf: shanghaiIso(),
    note: hint.mesBaseUrl,
  }
}

async function fetchApiJson(path: string): Promise<unknown> {
  const cred = readWorkbuddyDeviceAssist()
  if (!cred.baseUrl) {
    throw new DeviceApiError(
      'not_configured',
      '未配置采集 API。请到 WorkBuddy「系统配置」填写 device_assist.base_url',
    )
  }
  let origin: string
  try {
    origin = assertOutboundHttpBase(cred.baseUrl, 'device_assist.base_url')
  } catch (e) {
    throw new DeviceApiError('not_configured', e instanceof Error ? e.message : String(e))
  }
  const rel = String(path || '')
  if (!rel.startsWith('/') || rel.startsWith('//') || rel.includes('://') || rel.includes('..')) {
    throw new DeviceApiError('api_error', '采集 API 路径非法')
  }
  const url = `${origin}${rel}`
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (cred.token) headers.Authorization = `Bearer ${cred.token}`
  let res: Response
  try {
    // 与 MES 同纪律：采集 API 只读，禁止写回
    res = await fetch(url, { method: 'GET', headers, signal: AbortSignal.timeout(12_000) })
  } catch (e) {
    throw new DeviceApiError('api_error', e instanceof Error ? e.message : String(e))
  }
  if (!res.ok) {
    throw new DeviceApiError('api_error', `采集 API HTTP ${res.status}`)
  }
  return res.json()
}

export async function listDevices(): Promise<DeviceRecord[]> {
  const kind = resolveLiveSource()
  if (kind === 'mock') return listMockDevices()
  if (kind === 'mes') return wrapMes(() => mesListDevices(readWorkbuddyMes()))
  try {
    const raw = (await fetchApiJson('/devices')) as { items?: DeviceRecord[] }
    if (!Array.isArray(raw?.items)) throw new DeviceApiError('api_error', 'devices 响应缺少 items')
    return raw.items
  } catch (e) {
    if (e instanceof DeviceApiError) throw e
    throw new DeviceApiError('api_error', e instanceof Error ? e.message : String(e))
  }
}

export async function getDevice(deviceId: string): Promise<DeviceRecord> {
  const id = String(deviceId || '').trim()
  if (!id) throw new DeviceApiError('not_found', '缺少 deviceId')
  const kind = resolveLiveSource()
  if (kind === 'mock') {
    const d = getMockDevice(id)
    if (!d) throw new DeviceApiError('not_found', `未知设备 ${id}`)
    return d
  }
  if (kind === 'mes') return wrapMes(() => mesGetDevice(readWorkbuddyMes(), id))
  const raw = (await fetchApiJson(`/devices/${encodeURIComponent(id)}`)) as DeviceRecord
  if (!raw?.id) throw new DeviceApiError('not_found', `未知设备 ${id}`)
  return raw
}

export async function getHealth(deviceId: string): Promise<HealthSnapshot> {
  const kind = resolveLiveSource()
  if (kind === 'mock') {
    const h = mockHealth(deviceId)
    if (!h) throw new DeviceApiError('not_found', `未知设备 ${deviceId}`)
    return h
  }
  if (kind === 'mes') return wrapMes(() => mesGetHealth(readWorkbuddyMes(), deviceId))
  const raw = (await fetchApiJson(`/devices/${encodeURIComponent(deviceId)}/health`)) as HealthSnapshot
  if (!raw?.deviceId) throw new DeviceApiError('api_error', 'health 响应无效')
  return {
    ...raw,
    unplannedStopHours: Number(raw.unplannedStopHours) || 0,
    lossYuanPerShift: Number(raw.lossYuanPerShift) || 0,
  }
}

export async function getTelemetry(deviceId: string, windowMin = 30): Promise<TelemetryBundle> {
  const kind = resolveLiveSource()
  if (kind === 'mock') {
    const t = mockTelemetry(deviceId, windowMin)
    if (!t) throw new DeviceApiError('not_found', `未知设备 ${deviceId}`)
    return t
  }
  if (kind === 'mes') return wrapMes(() => mesGetTelemetry(readWorkbuddyMes(), deviceId, windowMin))
  const q = new URLSearchParams({ windowMin: String(windowMin) })
  const raw = (await fetchApiJson(
    `/devices/${encodeURIComponent(deviceId)}/telemetry?${q}`,
  )) as TelemetryBundle
  if (!raw?.deviceId) throw new DeviceApiError('api_error', 'telemetry 响应无效')
  return raw
}

export async function listAlarms(deviceId?: string): Promise<AlarmRecord[]> {
  const kind = resolveLiveSource()
  if (kind === 'mock') return mockAlarms(deviceId)
  if (kind === 'mes') return wrapMes(() => mesListAlarms(readWorkbuddyMes(), deviceId))
  const q = deviceId ? `?deviceId=${encodeURIComponent(deviceId)}` : ''
  const raw = (await fetchApiJson(`/alarms${q}`)) as { items?: AlarmRecord[] }
  if (!Array.isArray(raw?.items)) throw new DeviceApiError('api_error', 'alarms 响应缺少 items')
  return raw.items
}

export async function probeLiveSource(): Promise<{
  kind: LiveSourceKind
  ok: boolean
  detail: string
  deviceCount?: number
}> {
  const kind = resolveLiveSource()
  if (kind === 'mock') {
    return { kind, ok: true, detail: currentSource().note, deviceCount: listMockDevices().length }
  }
  if (kind === 'mes') {
    const r = await mesProbe(readWorkbuddyMes())
    return { kind, ok: r.ok, detail: r.detail, deviceCount: r.deviceCount }
  }
  try {
    const devices = await listDevices()
    return { kind, ok: true, detail: `采集 API 可读，设备 ${devices.length} 台`, deviceCount: devices.length }
  } catch (e) {
    return { kind, ok: false, detail: e instanceof Error ? e.message : String(e) }
  }
}

function buildLeaders(
  enriched: Array<DeviceRecord & { health: HealthSnapshot }>,
): LeaderOverview {
  const risks = enriched
    .map((d) => ({
      deviceId: d.id,
      name: d.name,
      downtimeRisk: d.health.downtimeRisk,
      lossYuanPerShift: d.health.lossYuanPerShift,
      pdmWindowDays: d.health.pdmWindowDays,
      leaderHint: d.health.leaderHint,
    }))
    .sort((a, b) => b.downtimeRisk - a.downtimeRisk)
  const top = risks[0]
  const lossYuanShift = enriched.reduce((n, d) => n + d.health.lossYuanPerShift, 0)
  const pdmDueCount = enriched.filter((d) => d.health.pdmWindowDays <= 3).length
  const crossSystemOpen = enriched.filter(
    (d) => !d.online || d.health.criticalAlarms > 0 || d.health.reasons.some((r) => /ERP|SCADA|维修|保养/.test(r)),
  ).length
  const downtimeRiskPlant = enriched.length
    ? Math.round(enriched.reduce((n, d) => n + d.health.downtimeRisk, 0) / enriched.length)
    : 0
  const stopHoursShift = enriched.reduce((n, d) => n + (d.health.unplannedStopHours || 0), 0)
  const insight = top
    ? `本班最大风险在「${top.name}」：${top.leaderHint}。` +
      (stopHoursShift > 0
        ? `今日非计划停机合计约 ${Number(stopHoursShift.toFixed(2))}h。`
        : lossYuanShift > 0
          ? `预计损失约 ¥${lossYuanShift.toLocaleString('zh-CN')}/班。`
          : '产能损失以 MES 停机小时为准（未配置单价不编造元）。')
    : '暂无设备数据'
  return {
    downtimeRiskPlant,
    lossYuanShift,
    pdmDueCount,
    crossSystemOpen,
    bottleneckDeviceId: top?.deviceId || '',
    bottleneckName: top?.name || '',
    insight,
    topRisks: risks.slice(0, 3),
  }
}

async function buildMission(
  enriched: Array<DeviceRecord & { health: HealthSnapshot }>,
): Promise<MissionOverview> {
  // 不做 MES 已有的「全厂采集看板」拉测点；覆盖率用台账在线即可，避免 500+ 台拖慢分析首屏
  const onlineDevices = enriched.filter((d) => d.online).length
  const avgLagMs = 0
  const stalePoints = 0
  const coveragePct = enriched.length ? Math.round((onlineDevices / enriched.length) * 100) : 0

  const alarm = enriched.filter((d) => d.health.level === 'alarm').length
  const watch = enriched.filter((d) => d.health.level === 'watch').length
  const ok = enriched.filter((d) => d.health.level === 'ok').length
  const offline = enriched.filter((d) => d.health.level === 'offline').length
  const avgScore = enriched.length
    ? Math.round(enriched.reduce((n, d) => n + d.health.score, 0) / enriched.length)
    : 0

  const openCritical = enriched.reduce((n, d) => n + d.health.criticalAlarms, 0)
  const openWarning = enriched.reduce(
    (n, d) => n + Math.max(0, d.health.openAlarms - d.health.criticalAlarms),
    0,
  )
  const devicesNeedingDiag = enriched.filter(
    (d) => d.health.level === 'alarm' || d.health.level === 'offline' || d.health.criticalAlarms > 0,
  ).length

  // 与 /api/pdm/schedule 同源（按条）；失败时回退设备卡粗算
  let immediate = 0
  let within3d = 0
  let within7d = 0
  let watchPdm = 0
  let pdmByKind = { maintain: 0, inspect: 0, repair_risk: 0 }
  let overdueMaintain = 0
  let overdueInspect = 0
  try {
    const pdmSum = await pdmMissionSummary()
    immediate = pdmSum.immediate
    within3d = pdmSum.within3d
    within7d = pdmSum.within7d
    watchPdm = pdmSum.watch
    pdmByKind = pdmSum.byKind
    overdueMaintain = pdmSum.overdueMaintain
    overdueInspect = pdmSum.overdueInspect
  } catch {
    immediate = enriched.filter((d) => d.health.pdmWindowDays === 0).length
    within3d = enriched.filter((d) => d.health.pdmWindowDays > 0 && d.health.pdmWindowDays <= 3).length
    within7d = enriched.filter((d) => d.health.pdmWindowDays > 3 && d.health.pdmWindowDays <= 7).length
    watchPdm = enriched.filter((d) => d.health.pdmWindowDays > 7).length
  }

  const yuanShift = enriched.reduce((n, d) => n + d.health.lossYuanPerShift, 0)
  const unplannedStopHoursPlant = Number(
    enriched.reduce((n, d) => n + (d.health.unplannedStopHours || 0), 0).toFixed(2),
  )
  const stopDeviceCount = enriched.filter((d) => (d.health.unplannedStopHours || 0) > 0).length
  const stopMeta =
    resolveLiveSource() === 'mes'
      ? mesStopHoursState()
      : {
          pending: false,
          source: 'mock',
          parts: { stop: 0, offline: 0, alarm: 0 },
          reasonParts: { repair: 0, offline: 0, alarm: 0, stop_open: 0 },
          repairFaultSec: {} as Record<string, number>,
          repairFaultDeviceCount: {} as Record<string, number>,
          reasonDeviceCount: { repair: 0, offline: 0, alarm: 0, stop_open: 0 },
          byLine: {} as Record<string, number>,
          kindDeviceCount: { stop: 0, offline: 0, alarm: 0 },
          lineDeviceCount: {} as Record<string, number>,
        }
  // 来源标签仅内部对账；pending 时首屏可能仍是 AlarmTime/0
  const stopHoursSource = stopMeta.source || (stopDeviceCount > 0 ? 'mes' : 'none')
  const stopHoursPending = !!stopMeta.pending

  const toShares = (
    rows: Array<{ key: string; label: string; sec: number; deviceCount: number }>,
  ): StopLossShare[] => {
    const total = rows.reduce((n, r) => n + r.sec, 0)
    return rows
      .filter((r) => r.sec > 0)
      .sort((a, b) => b.sec - a.sec)
      .map((r) => ({
        key: r.key,
        label: r.label,
        hours: Number((r.sec / 3600).toFixed(2)),
        pct: total > 0 ? Math.round((r.sec / total) * 1000) / 10 : 0,
        deviceCount: r.deviceCount,
      }))
  }

  // Mock：从各机 health.unplannedStopParts 汇总；MES：用粘性账本秒 + 开修单只读归因
  let stopByKind: StopLossShare[] = []
  let stopByReason: StopLossShare[] = []
  let stopByRepairFault: StopLossShare[] = []
  let stopByLine: StopLossShare[] = []
  if (resolveLiveSource() === 'mes') {
    const p = stopMeta.parts || { stop: 0, offline: 0, alarm: 0 }
    const rp = stopMeta.reasonParts || {
      repair: 0,
      offline: 0,
      alarm: 0,
      stop_open: 0,
    }
    const rd = stopMeta.reasonDeviceCount || {
      repair: 0,
      offline: 0,
      alarm: 0,
      stop_open: 0,
    }
    stopByKind = toShares([
      {
        key: 'stop',
        label: '停机',
        sec: p.stop || 0,
        deviceCount: stopMeta.kindDeviceCount?.stop || 0,
      },
      {
        key: 'offline',
        label: '离线',
        sec: p.offline || 0,
        deviceCount: stopMeta.kindDeviceCount?.offline || 0,
      },
      {
        key: 'alarm',
        label: '报警',
        sec: p.alarm || 0,
        deviceCount: stopMeta.kindDeviceCount?.alarm || 0,
      },
    ])
    stopByReason = toShares([
      {
        key: 'repair',
        label: '故障维修中',
        sec: rp.repair || 0,
        deviceCount: rd.repair || 0,
      },
      {
        key: 'offline',
        label: '离线且未报修',
        sec: rp.offline || 0,
        deviceCount: rd.offline || 0,
      },
      {
        key: 'alarm',
        label: '报警未复位',
        sec: rp.alarm || 0,
        deviceCount: rd.alarm || 0,
      },
      {
        key: 'stop_open',
        label: '停机未报修',
        sec: rp.stop_open || 0,
        deviceCount: rd.stop_open || 0,
      },
    ])
    stopByRepairFault = toShares(
      Object.entries(stopMeta.repairFaultSec || {}).map(([key, sec]) => ({
        key,
        label: key,
        sec,
        deviceCount: stopMeta.repairFaultDeviceCount?.[key] || 0,
      })),
    )
    stopByLine = toShares(
      Object.entries(stopMeta.byLine || {}).map(([key, sec]) => ({
        key,
        label: key,
        sec,
        deviceCount: stopMeta.lineDeviceCount?.[key] || 0,
      })),
    )
  } else {
    const kindSec = { stop: 0, offline: 0, alarm: 0 }
    const kindN = { stop: 0, offline: 0, alarm: 0 }
    const reasonSec = { repair: 0, offline: 0, alarm: 0, stop_open: 0 }
    const reasonN = { repair: 0, offline: 0, alarm: 0, stop_open: 0 }
    const lineSec: Record<string, number> = {}
    const lineN: Record<string, number> = {}
    for (const d of enriched) {
      const parts = d.health.unplannedStopParts
      if (!parts) continue
      const s = (parts.stop || 0) * 3600
      const o = (parts.offline || 0) * 3600
      const a = (parts.alarm || 0) * 3600
      kindSec.stop += s
      kindSec.offline += o
      kindSec.alarm += a
      if (s > 0) kindN.stop += 1
      if (o > 0) kindN.offline += 1
      if (a > 0) kindN.alarm += 1
      const total = s + o + a
      const underRepair = d.health.criticalAlarms > 0
      if (underRepair && total > 0) {
        reasonSec.repair += total
        reasonN.repair += 1
      } else {
        if (o > 0) {
          reasonSec.offline += o
          reasonN.offline += 1
        }
        if (a > 0) {
          reasonSec.alarm += a
          reasonN.alarm += 1
        }
        if (s > 0) {
          reasonSec.stop_open += s
          reasonN.stop_open += 1
        }
      }
      const line = d.line || '其它'
      if (total > 0) {
        lineSec[line] = (lineSec[line] || 0) + total
        lineN[line] = (lineN[line] || 0) + 1
      }
    }
    stopByKind = toShares([
      { key: 'stop', label: '停机', sec: kindSec.stop, deviceCount: kindN.stop },
      { key: 'offline', label: '离线', sec: kindSec.offline, deviceCount: kindN.offline },
      { key: 'alarm', label: '报警', sec: kindSec.alarm, deviceCount: kindN.alarm },
    ])
    stopByReason = toShares([
      { key: 'repair', label: '故障维修中', sec: reasonSec.repair, deviceCount: reasonN.repair },
      {
        key: 'offline',
        label: '离线且未报修',
        sec: reasonSec.offline,
        deviceCount: reasonN.offline,
      },
      {
        key: 'alarm',
        label: '报警未复位',
        sec: reasonSec.alarm,
        deviceCount: reasonN.alarm,
      },
      {
        key: 'stop_open',
        label: '停机未报修',
        sec: reasonSec.stop_open,
        deviceCount: reasonN.stop_open,
      },
    ])
    stopByLine = toShares(
      Object.entries(lineSec).map(([key, sec]) => ({
        key,
        label: key,
        sec,
        deviceCount: lineN[key] || 0,
      })),
    )
  }

  const topReason = stopByReason[0]
  const topFault = stopByRepairFault[0]
  const topLine = stopByLine[0]
  let stopFocusHint = ''
  if (topReason && unplannedStopHoursPlant > 0) {
    stopFocusHint = `今日非计划以「${topReason.label}」为主（${topReason.pct}% · ${topReason.hours}h · ${topReason.deviceCount} 台）`
    if (topReason.key === 'repair') {
      stopFocusHint += '，先催维修闭环'
      if (topFault) stopFocusHint += `（${topFault.label}）`
    } else if (topReason.key === 'offline') stopFocusHint += '，先查联机/网络与采集'
    else if (topReason.key === 'alarm') stopFocusHint += '，先复位报警'
    else stopFocusHint += '，现场核对后按需报修'
    if (topLine) stopFocusHint += `；车间先盯「${topLine.label}」`
  } else if (stopHoursPending) {
    stopFocusHint = '联机轨迹汇总中，占比稍后给出'
  }

  const unplannedRiskPlant = enriched.length
    ? Math.round(enriched.reduce((n, d) => n + d.health.downtimeRisk, 0) / enriched.length)
    : 0
  /**
   * 告警队列排序（写死）：停机/离线 > 严重维修 > 健康告警 > 关注/保养。
   * 即使健康告警也算出风险 100，仍不得压过真实停机。
   */
  const urgencyTier = (d: (typeof enriched)[0]): number => {
    const h = d.health
    if (!d.online || h.level === 'offline') return 5
    if (h.criticalAlarms > 0 || h.pdmWindowDays === 0) return 4
    if (h.level === 'alarm') return 3
    if (h.downtimeRisk >= 70) return 2
    if (h.level === 'watch' || h.openAlarms > 0 || (h.unplannedStopHours || 0) >= 1) return 1
    return 0
  }
  const sorted = enriched.slice().sort((a, b) => {
    const ua = urgencyTier(a)
    const ub = urgencyTier(b)
    if (ub !== ua) return ub - ua
    if (b.health.downtimeRisk !== a.health.downtimeRisk) {
      return b.health.downtimeRisk - a.health.downtimeRisk
    }
    const ha = a.health.unplannedStopHours || 0
    const hb = b.health.unplannedStopHours || 0
    if (hb !== ha) return hb - ha
    return a.health.score - b.health.score
  })
  const top = sorted[0]

  // 无细因分类时：用机台时长 Top5 看工作重点（可对账 health.unplannedStopHours）
  const plantSec = Math.max(0, unplannedStopHoursPlant) * 3600
  const stopTopDevices: StopDeviceShare[] = enriched
    .map((d) => ({
      deviceId: d.id,
      name: d.name,
      hours: Number(d.health.unplannedStopHours || 0),
    }))
    .filter((d) => d.hours > 0)
    .sort((a, b) => b.hours - a.hours)
    .slice(0, 5)
    .map((d) => ({
      deviceId: d.deviceId,
      name: d.name,
      hours: Number(d.hours.toFixed(2)),
      pct:
        plantSec > 0
          ? Math.round(((d.hours * 3600) / plantSec) * 1000) / 10
          : 0,
    }))

  function queueItem(d: (typeof enriched)[0]): MissionOverview['priorityQueue'][0] {
    let pillar: MissionOverview['priorityQueue'][0]['pillar'] = 'loss'
    let title = d.health.leaderHint
    if (!d.online || d.health.level === 'offline') {
      pillar = 'collect'
      title = '台账离线/停机'
    } else if (d.health.reasons.some((r) => /采集|滞后|质量/.test(r))) {
      pillar = 'collect'
      title = '采集质量异常'
    } else if (d.health.criticalAlarms > 0) {
      pillar = 'rootCause'
      title = '严重告警/维修待研判'
    } else if (d.health.level === 'alarm') {
      pillar = 'health'
      title = `健康告警（分 ${d.health.score}）`
    } else if (d.health.level === 'watch') {
      pillar = 'health'
      title = `需关注（分 ${d.health.score}）`
    } else if (d.health.pdmWindowDays <= 3) {
      pillar = 'pdm'
      title = d.health.pdmWindowDays === 0 ? '需立即预测性维护介入' : '3 日内维护窗口'
    } else {
      pillar = 'loss'
      title =
        (d.health.unplannedStopHours || 0) > 0
          ? `今日非计划停机 ${d.health.unplannedStopHours}h`
          : d.health.lossYuanPerShift > 0
            ? `预估班次损失 ¥${d.health.lossYuanPerShift.toLocaleString('zh-CN')}`
            : `停机风险 ${d.health.downtimeRisk}`
    }
    return {
      deviceId: d.id,
      name: d.name,
      pillar,
      title,
      detail: d.health.leaderHint,
      downtimeRisk: d.health.downtimeRisk,
      lossYuanPerShift: d.health.lossYuanPerShift,
      pdmWindowDays: d.health.pdmWindowDays,
    }
  }

  // P1：告警队列与洞察 Top 对齐——非计划时长 Top 机优先入队，再按紧急度补齐
  const byId = new Map(enriched.map((d) => [d.id, d]))
  const seen = new Set<string>()
  const priorityQueue: MissionOverview['priorityQueue'] = []
  for (const t of stopTopDevices) {
    const d = byId.get(t.deviceId)
    if (!d || seen.has(d.id)) continue
    seen.add(d.id)
    const item = queueItem(d)
    item.title =
      (d.health.unplannedStopHours || 0) > 0
        ? `今日非计划 ${d.health.unplannedStopHours}h · ${item.title || d.name}`
        : item.title
    item.pillar = 'loss'
    priorityQueue.push(item)
  }
  for (const d of sorted) {
    if (seen.has(d.id)) continue
    seen.add(d.id)
    priorityQueue.push(queueItem(d))
    if (priorityQueue.length >= 12) break
  }

  const dataRoot = loadConfig().dataRoot
  const aiHit = readAiHitRate(dataRoot)
  const vsY = notePlantStopHours(dataRoot, unplannedStopHoursPlant, {
    pending: stopHoursPending,
  })

  const insight = top
    ? `这班先盯「${top.name}」。情况不对劲的大约 ${devicesNeedingDiag} 台。` +
      (unplannedStopHoursPlant > 0
        ? `今日全厂非计划停机合计约 ${unplannedStopHoursPlant}h（${stopDeviceCount} 台有时长）。`
        : stopHoursPending
          ? '今日非计划停机时长正在按联机轨迹汇总…'
          : '') +
      (stopFocusHint ? stopFocusHint + '。' : '') +
      `这里只帮你排轻重缓急，MES 里能查的台账不重复列。`
    : '暂时没有设备数据'

  // 今日必断：三源合成；失败降级为空，绝不拖垮总览主路径
  let mustDecide: MissionOverview['mustDecide'] = []
  try {
    let pdmImmediate: Awaited<ReturnType<typeof listPdmImmediateItems>> = []
    try {
      pdmImmediate = await listPdmImmediateItems(12)
    } catch {
      pdmImmediate = []
    }
    mustDecide = buildMustDecideToday({
      devices: enriched,
      pdmImmediate,
      limit: 6,
    })
  } catch {
    mustDecide = []
  }

  return {
    collect: {
      onlineDevices,
      totalDevices: enriched.length,
      avgLagMs,
      stalePoints,
      coveragePct,
    },
    health: { avgScore, alarm, watch, ok, offline },
    rootCause: {
      openCritical,
      openWarning,
      devicesNeedingDiag,
      aiHitRatePct: aiHit.hitRatePct,
      aiHits: aiHit.hits,
      aiJudges: aiHit.judges,
    },
    pdm: {
      immediate,
      within3d,
      within7d,
      watch: watchPdm,
      byKind: pdmByKind,
      overdueMaintain,
      overdueInspect,
    },
    loss: {
      yuanShift,
      unplannedStopHoursPlant,
      stopDeviceCount,
      stopHoursSource,
      stopHoursPending,
      stopByKind,
      stopByReason,
      stopByRepairFault,
      stopByLine,
      stopTopDevices,
      stopFocusHint,
      unplannedRiskPlant,
      bottleneckDeviceId: top?.id || '',
      bottleneckName: top?.name || '',
      yesterdayStopHoursPlant: vsY.yesterdayHours,
      stopHoursDeltaVsYesterday: vsY.deltaHours,
    },
    insight,
    priorityQueue,
    mustDecide,
  }
}

export async function buildOverview(): Promise<OverviewPayload> {
  const source = currentSource()
  const kind = resolveLiveSource()
  // 总览：厂级汇总 + 轻量机台卡。禁止在此路径拉单机 telemetry / EAP 详情。
  let enriched: Array<DeviceRecord & { health: HealthSnapshot }>
  if (kind === 'mes') {
    enriched = await wrapMes(() => mesListOverviewDevices(readWorkbuddyMes()))
  } else {
    const devices = await listDevices()
    enriched = []
    for (const d of devices) {
      const health = await getHealth(d.id)
      enriched.push({ ...d, health })
    }
  }
  // 单台 pdmWindowDays = 该机排程条目最小窗（有证据才覆盖）
  try {
    const winMap = await pdmWindowByDeviceCode()
    if (winMap.size) {
      enriched = enriched.map((d) => {
        const w = winMap.get(d.assetCode)
        if (w == null) return d
        return { ...d, health: { ...d.health, pdmWindowDays: w } }
      })
    }
  } catch {
    /* 排程失败不挡总览 */
  }
  const summary = {
    total: enriched.length,
    ok: enriched.filter((x) => x.health.level === 'ok').length,
    watch: enriched.filter((x) => x.health.level === 'watch').length,
    alarm: enriched.filter((x) => x.health.level === 'alarm').length,
    offline: enriched.filter((x) => x.health.level === 'offline').length,
    openAlarms: enriched.reduce((n, x) => n + x.health.openAlarms, 0),
  }
  const mission = await buildMission(enriched)
  return {
    ok: true,
    source,
    devices: enriched,
    summary,
    mission,
    leaders: buildLeaders(enriched),
  }
}
