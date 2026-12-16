import { clamp, shanghaiIso } from '../util.js'
import type {
  AlarmRecord,
  DeviceRecord,
  HealthLevel,
  HealthSnapshot,
  PointQuality,
  TelemetryBundle,
  TelemetryPoint,
  TelemetrySeries,
} from '../types.js'
import { ALARM_TEMPLATES, METRICS_BY_DEVICE, MOCK_DEVICES, type MetricSpec } from './catalog.js'

export const TELEMETRY_SCHEMA_VERSION = 'da-telemetry-v1'

/** 确定性 PRNG：同 deviceId + 分钟桶 → 同结果，便于看板与工具对账 */
export function hashSeed(text: string): number {
  let h = 2166136261
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

function mulberry32(seed: number): () => number {
  let t = seed >>> 0
  return () => {
    t += 0x6d2b79f5
    let r = Math.imul(t ^ (t >>> 15), 1 | t)
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r)
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296
  }
}

function minuteBucket(d = new Date()): number {
  return Math.floor(d.getTime() / 60_000)
}

function rngFor(deviceId: string, salt: string, at = new Date()): () => number {
  return mulberry32(hashSeed(`${deviceId}|${salt}|${minuteBucket(at)}`))
}

function sampleMetric(spec: MetricSpec, rnd: () => number, offline: boolean): number {
  if (offline) return 0
  const noise = (rnd() * 2 - 1) * spec.amp
  const drift = (rnd() - 0.45) * spec.amp * 0.35
  return Number((spec.base + noise + drift).toFixed(3))
}

function breached(spec: MetricSpec, value: number): boolean {
  if (spec.thresholdHigh != null && value > spec.thresholdHigh) return true
  if (spec.thresholdLow != null && value < spec.thresholdLow) return true
  return false
}

function sourceTagFor(metric: string): TelemetryPoint['sourceTag'] {
  if (/vib|temp|o2|load|ripple|flow|conveyor|zone/i.test(metric)) return 'scada'
  if (/miss|false_call|cycle|ph|current/i.test(metric)) return 'mes'
  return 'edge'
}

function pointQuality(online: boolean, lagMs: number, value: number, spec: MetricSpec): PointQuality {
  if (!online) return 'offline'
  if (lagMs > 90_000) return 'stale'
  if (!Number.isFinite(value)) return 'suspect'
  // 离谱跳变：相对 base 超过 4× amp 视为可疑
  if (Math.abs(value - spec.base) > spec.amp * 4 + 1e-6) return 'suspect'
  return 'good'
}

function qualityConfidence(q: PointQuality): number {
  if (q === 'good') return 0.92
  if (q === 'stale') return 0.55
  if (q === 'suspect') return 0.4
  return 0.15
}

export function listMockDevices(at = new Date()): DeviceRecord[] {
  const asOf = shanghaiIso(at)
  return MOCK_DEVICES.map((d) => ({ ...d, updatedAt: asOf }))
}

export function getMockDevice(deviceId: string, at = new Date()): DeviceRecord | null {
  const found = MOCK_DEVICES.find((d) => d.id === deviceId)
  if (!found) return null
  return { ...found, updatedAt: shanghaiIso(at) }
}

function specsOf(deviceId: string): MetricSpec[] {
  return METRICS_BY_DEVICE[deviceId] || []
}

export function mockTelemetry(deviceId: string, windowMin = 30, at = new Date()): TelemetryBundle | null {
  const device = getMockDevice(deviceId, at)
  if (!device) return null
  const specs = specsOf(deviceId)
  const latest: TelemetryPoint[] = []
  const series: TelemetrySeries[] = []
  const win = clamp(Math.round(windowMin), 5, 240)
  const lagRnd = rngFor(deviceId, 'lag', at)
  // 在线设备 2–25s 级滞后；离线固定大滞后，模拟心跳丢失
  const baseLag = device.online ? Math.round(2000 + lagRnd() * 23000) : 180_000 + Math.round(lagRnd() * 60_000)

  for (const spec of specs) {
    const rnd = rngFor(deviceId, spec.metric, at)
    const value = sampleMetric(spec, rnd, !device.online)
    const lagMs = baseLag + Math.round(rngFor(deviceId, `lag|${spec.metric}`, at)() * 800)
    const sampledAtMs = at.getTime() - lagMs
    const sampledAt = shanghaiIso(new Date(sampledAtMs))
    const quality = pointQuality(device.online, lagMs, value, spec)
    latest.push({
      metric: spec.metric,
      label: spec.label,
      unit: spec.unit,
      value,
      thresholdLow: spec.thresholdLow,
      thresholdHigh: spec.thresholdHigh,
      breached: device.online ? breached(spec, value) : false,
      sampledAt,
      lagMs,
      quality,
      sourceTag: sourceTagFor(spec.metric),
      confidence: qualityConfidence(quality),
    })

    const points: { t: string; v: number; quality?: PointQuality }[] = []
    const steps = Math.min(48, Math.max(12, Math.round(win / 2)))
    for (let i = steps - 1; i >= 0; i--) {
      const ts = new Date(at.getTime() - i * ((win * 60_000) / steps))
      const r = rngFor(deviceId, `${spec.metric}|${Math.floor(ts.getTime() / 60_000)}`, ts)
      const v = sampleMetric(spec, r, !device.online)
      const q = !device.online
        ? 'offline'
        : breached(spec, v) && r() > 0.7
          ? 'suspect'
          : 'good'
      points.push({ t: shanghaiIso(ts), v, quality: q })
    }
    series.push({
      metric: spec.metric,
      label: spec.label,
      unit: spec.unit,
      points,
      thresholdHigh: spec.thresholdHigh,
      thresholdLow: spec.thresholdLow,
    })
  }

  const avgLagMs = latest.length
    ? Math.round(latest.reduce((n, p) => n + p.lagMs, 0) / latest.length)
    : 0
  const goodRatio = latest.length
    ? latest.filter((p) => p.quality === 'good').length / latest.length
    : 0

  const mesKind = !device.online
    ? 'offline'
    : latest.some((p) => p.breached)
      ? 'alarm'
      : 'work'
  const kindLabel =
    mesKind === 'offline' ? '离线' : mesKind === 'alarm' ? '报警中' : '运行中'
  const hourlyStatus = Array.from({ length: 24 }, (_, hour) => {
    const work = mesKind === 'work' ? 2400 + (hour % 6) * 10 : 600
    const stop = mesKind === 'offline' ? 3000 : 600
    const alarm = mesKind === 'alarm' ? 1200 : 0
    const secs = {
      work,
      stop,
      idle: 3600 - work - stop - alarm > 0 ? 3600 - work - stop - alarm : 0,
      alarm,
      offline: mesKind === 'offline' ? 3600 : 0,
      unknown: 0,
    }
    const kind =
      secs.offline >= secs.work && secs.offline > 0
        ? ('offline' as const)
        : secs.alarm >= secs.work && secs.alarm > 0
          ? ('alarm' as const)
          : secs.stop > secs.work
            ? ('stop' as const)
            : ('work' as const)
    return {
      hour,
      label: `${String(hour).padStart(2, '0')}时`,
      kind,
      kindLabel: kind === 'work' ? '运行中' : kind === 'stop' ? '停机' : kind === 'alarm' ? '报警中' : '离线',
      secs,
    }
  })

  return {
    deviceId,
    windowMin: win,
    asOf: shanghaiIso(at),
    schemaVersion: TELEMETRY_SCHEMA_VERSION,
    latest,
    series,
    avgLagMs,
    goodRatio: Number(goodRatio.toFixed(3)),
    mesStatus: {
      kind: mesKind,
      label: kindLabel,
      raw: kindLabel,
      at: shanghaiIso(at),
    },
    hourlyStatus,
  }
}

export function mockAlarms(deviceId?: string, at = new Date()): AlarmRecord[] {
  const asOf = at.getTime()
  const ids = deviceId ? [deviceId] : MOCK_DEVICES.map((d) => d.id)
  const out: AlarmRecord[] = []
  for (const id of ids) {
    const device = getMockDevice(id, at)
    if (!device) continue
    const templates = ALARM_TEMPLATES[id] || []
    templates.forEach((tpl, idx) => {
      const open = device.online ? tpl.level !== 'info' || idx === 0 : tpl.code.includes('OFF')
      const started = new Date(asOf - (idx + 1) * 37 * 60_000)
      out.push({
        id: `alm-${id}-${tpl.code}`,
        deviceId: id,
        code: tpl.code,
        level: tpl.level,
        title: tpl.title,
        detail: tpl.detail,
        startedAt: shanghaiIso(started),
        endedAt: open ? null : shanghaiIso(new Date(started.getTime() + 12 * 60_000)),
        source: tpl.source,
      })
    })
  }
  return out.sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1))
}

function levelFromScore(score: number, online: boolean, critical: number): HealthLevel {
  if (!online) return 'offline'
  if (critical > 0 || score < 55) return 'alarm'
  if (score < 78) return 'watch'
  return 'ok'
}

export function mockHealth(deviceId: string, at = new Date()): HealthSnapshot | null {
  const device = getMockDevice(deviceId, at)
  if (!device) return null
  const tel = mockTelemetry(deviceId, 30, at)
  const alarms = mockAlarms(deviceId, at).filter((a) => !a.endedAt)
  const critical = alarms.filter((a) => a.level === 'critical').length
  const warning = alarms.filter((a) => a.level === 'warning').length
  const breachedCount = tel?.latest.filter((p) => p.breached).length || 0
  const staleCount = tel?.latest.filter((p) => p.quality === 'stale' || p.quality === 'offline').length || 0
  const goodRatio = tel?.goodRatio ?? 0

  const rnd = rngFor(deviceId, 'oee', at)
  let availability = device.online ? 0.92 + rnd() * 0.06 : 0
  let performance = device.online ? 0.88 + rnd() * 0.08 : 0
  let quality = device.online ? 0.97 + rnd() * 0.02 : 0
  if (breachedCount) performance -= 0.04 * breachedCount
  if (warning) availability -= 0.03 * warning
  if (critical) {
    availability -= 0.12
    performance -= 0.08
  }
  availability = clamp(availability, 0, 1)
  performance = clamp(performance, 0, 1)
  quality = clamp(quality, 0, 1)
  const oee = Number((availability * performance * quality).toFixed(4))

  let score = Math.round(100 * (0.45 * availability + 0.35 * performance + 0.2 * quality))
  score -= critical * 18 + warning * 8 + breachedCount * 6
  if (!device.online) score = 0
  score = clamp(score, 0, 100)

  const reasons: string[] = []
  if (!device.online) reasons.push('MES 心跳离线 / ERP 保养未关单')
  if (critical) reasons.push(`未关闭严重告警 ${critical} 条`)
  if (warning) reasons.push(`未关闭预警 ${warning} 条`)
  if (breachedCount) reasons.push(`测点超阈 ${breachedCount} 项`)
  if (staleCount) reasons.push(`采集质量异常点 ${staleCount} 项`)
  if (!reasons.length) reasons.push('关键测点与告警均在工艺阈值内')

  // 停机风险：由健康分、严重告警、超阈、采集质量合成（非 MES 原表字段）
  let downtimeRisk = clamp(100 - score + critical * 12 + warning * 5 + breachedCount * 8 + staleCount * 3, 0, 100)
  if (!device.online) downtimeRisk = 96
  const slopeRnd = rngFor(deviceId, 'slope', at)()
  const degradeSlope = Number(
    (!device.online ? -4.2 : critical ? -2.6 - slopeRnd : breachedCount ? -1.1 - slopeRnd * 0.6 : 0.2 - slopeRnd * 0.4).toFixed(2),
  )
  const lossYuanPerShift = Math.round(
    (!device.online ? 18000 : critical * 6200 + warning * 1800 + breachedCount * 900 + staleCount * 400) *
      (0.85 + slopeRnd * 0.3),
  )
  const unplannedStopHours = Number(
    (
      (!device.online ? 2.4 : critical * 1.1 + warning * 0.35 + breachedCount * 0.25) *
      (0.8 + slopeRnd * 0.4)
    ).toFixed(2),
  )
  const unplannedStopParts = !device.online
    ? {
        stop: Number((unplannedStopHours * 0.25).toFixed(2)),
        offline: Number((unplannedStopHours * 0.7).toFixed(2)),
        alarm: Number((unplannedStopHours * 0.05).toFixed(2)),
      }
    : critical
      ? {
          stop: Number((unplannedStopHours * 0.45).toFixed(2)),
          offline: Number((unplannedStopHours * 0.15).toFixed(2)),
          alarm: Number((unplannedStopHours * 0.4).toFixed(2)),
        }
      : {
          stop: Number((unplannedStopHours * 0.7).toFixed(2)),
          offline: Number((unplannedStopHours * 0.1).toFixed(2)),
          alarm: Number((unplannedStopHours * 0.2).toFixed(2)),
        }
  const pdmWindowDays =
    !device.online || critical ? 0 : downtimeRisk >= 70 ? 1 : downtimeRisk >= 45 ? 3 : downtimeRisk >= 25 ? 7 : 14
  let leaderHint = '工况平稳，维持现有巡检节奏'
  if (!device.online) leaderHint = '离线且保养未闭环，直接威胁本班产出'
  else if (critical) leaderHint = '严重告警未关闭，非计划停机风险高'
  else if (unplannedStopHours >= 1) leaderHint = `今日非计划停约 ${unplannedStopHours}h，建议核对原因`
  else if (breachedCount) leaderHint = '工艺测点已越阈，建议提前点检避免带病生产'
  else if (warning) leaderHint = '预警累积中，可安排班后维护窗口'
  else if (staleCount) leaderHint = '采集滞后/质量异常，诊断置信度下降'

  // 置信度：采集 goodRatio ×（有严重告警或超阈时证据更足）
  let confidence = 0.35 + goodRatio * 0.45
  if (critical || breachedCount) confidence += 0.12
  if (!device.online) confidence = 0.7
  confidence = Number(clamp(confidence, 0.15, 0.98).toFixed(3))

  const formulaNote =
    `score=round(100×(0.45A+0.35P+0.2Q))−18×critical−8×warning−6×breach；` +
    `A=${availability.toFixed(3)} P=${performance.toFixed(3)} Q=${quality.toFixed(3)}；` +
    `risk=clamp(100−score+12c+5w+8b+3s)；lag≈${tel?.avgLagMs ?? 0}ms`

  return {
    deviceId,
    score,
    level: levelFromScore(score, device.online, critical),
    confidence,
    oee,
    availability: Number(availability.toFixed(4)),
    performance: Number(performance.toFixed(4)),
    quality: Number(quality.toFixed(4)),
    openAlarms: alarms.length,
    criticalAlarms: critical,
    // Mock：有严重未闭环时给可研判单号，便于抽屉按钮联调；无则隐藏按钮
    rcaTicketId: critical > 0 ? `repair-mock-${deviceId}` : null,
    rcaDiagnosable: critical > 0,
    updatedAt: shanghaiIso(at),
    reasons,
    formulaNote,
    downtimeRisk: Math.round(downtimeRisk),
    degradeSlope,
    lossYuanPerShift,
    unplannedStopHours,
    unplannedStopParts,
    pdmWindowDays,
    leaderHint,
  }
}
