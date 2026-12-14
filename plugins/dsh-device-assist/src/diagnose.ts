import {
  currentSource,
  getDevice,
  getHealth,
  getTelemetry,
  listAlarms,
} from './adapters/device_api.js'
import { loadConfig } from './config.js'
import { chatComplete, LlmError } from './llm.js'
import { recordAiJudge } from './metrics.js'
import type { DiagnoseResult, PdMAction, RootCauseItem } from './types.js'
import { clamp, shanghaiIso } from './util.js'

function evidenceLines(input: {
  deviceName: string
  assetCode: string
  mesCode: string
  healthScore: number
  healthLevel: string
  healthConfidence: number
  formulaNote: string
  reasons: string[]
  latest: Array<{
    label: string
    metric: string
    value: number
    unit: string
    breached: boolean
    quality: string
    lagMs: number
    sourceTag: string
    confidence: number
  }>
  alarms: Array<{ code: string; level: string; title: string; endedAt: string | null; detail: string }>
  avgLagMs: number
  goodRatio: number
  schemaVersion: string
}): string[] {
  const lines: string[] = [
    `设备 ${input.deviceName}（MES ${input.mesCode} / ERP ${input.assetCode}）`,
    `健康分 ${input.healthScore} · 等级 ${input.healthLevel} · 置信度 ${(input.healthConfidence * 100).toFixed(0)}%`,
    `采集契约 ${input.schemaVersion} · 平均滞后 ${input.avgLagMs}ms · good 占比 ${(input.goodRatio * 100).toFixed(0)}%`,
    `健康公式：${input.formulaNote}`,
    ...input.reasons.map((r) => `健康依据：${r}`),
  ]
  for (const p of input.latest) {
    lines.push(
      `测点 ${p.label}[${p.metric}]=${p.value}${p.unit}` +
        `${p.breached ? '【超阈】' : ''}` +
        ` · ${p.sourceTag}/${p.quality}/lag=${p.lagMs}ms/conf=${(p.confidence * 100).toFixed(0)}%`,
    )
  }
  const open = input.alarms.filter((a) => !a.endedAt)
  if (!open.length) lines.push('当前无未关闭告警')
  for (const a of open) {
    lines.push(`告警 ${a.level}/${a.code} ${a.title} · ${a.detail}`)
  }
  return lines
}

function buildRootCauses(params: {
  openAlarms: Array<{ code: string; title: string; level: string; detail: string }>
  breached: Array<{ label: string; metric: string; value: number; unit: string; confidence: number }>
  evidence: string[]
}): RootCauseItem[] {
  const rootCauses: RootCauseItem[] = []
  let rank = 1
  for (const a of params.openAlarms) {
    const conf = a.level === 'critical' ? 0.88 : a.level === 'warning' ? 0.72 : 0.55
    rootCauses.push({
      rank: rank++,
      cause: `${a.title}（${a.code}）`,
      evidence: a.detail || a.title,
      confidence: conf,
      refs: [a.code],
    })
  }
  for (const b of params.breached) {
    const lowWork = /稼动|oee/i.test(b.label) || /oee/i.test(b.metric)
    rootCauses.push({
      rank: rank++,
      cause: lowWork
        ? b.value <= 0
          ? '机器几乎没在干活（停着或稼动为 0）'
          : `干活偏少（${b.label} 约 ${b.value}${b.unit}）`
        : `${b.label} 超出正常范围`,
      evidence: `现在读数 ${b.value}${b.unit}（${b.metric}）`,
      confidence: Number(clamp(0.55 + b.confidence * 0.3, 0.4, 0.9).toFixed(3)),
      refs: [b.metric],
    })
  }
  if (!rootCauses.length) {
    rootCauses.push({
      rank: 1,
      cause: '未发现超阈测点或未关闭告警',
      evidence: params.evidence.slice(0, 3).join('；'),
      confidence: 0.6,
      refs: [],
    })
  }
  return rootCauses
    .sort((a, b) => b.confidence - a.confidence || a.rank - b.rank)
    .map((r, i) => ({ ...r, rank: i + 1 }))
    .slice(0, 5)
}

function buildPdM(params: {
  health: DiagnoseResult['health']
  openAlarms: Array<{ level: string; title: string }>
  breached: Array<{ label: string }>
}): PdMAction[] {
  const h = params.health
  const actions: PdMAction[] = []
  if (h.level === 'offline' || h.pdmWindowDays === 0) {
    actions.push({
      urgency: 'immediate',
      windowDays: 0,
      action: '马上派人去看：电通不通、网通不通、维修单有没有做完；好了再开机，别硬开。',
      evidence: h.reasons.join('；') || h.leaderHint,
      expectedLossAvoidYuan: h.lossYuanPerShift,
    })
  } else if (params.openAlarms.some((a) => a.level === 'critical') || h.downtimeRisk >= 70) {
    actions.push({
      urgency: 'immediate',
      windowDays: 0,
      action: '这班内先停下来查严重问题；实在急用，先想办法挪产能，别带病硬撑。',
      evidence: `风险 ${h.downtimeRisk}；${h.leaderHint}`,
      expectedLossAvoidYuan: Math.round(h.lossYuanPerShift * 0.85),
    })
  } else if (h.pdmWindowDays <= 3 || params.breached.length) {
    actions.push({
      urgency: 'within_3d',
      windowDays: Math.max(1, h.pdmWindowDays || 3),
      action: '三天内找个空档保养一下，把不正常的地方查清、该换的换掉，别等突然停。',
      evidence: params.breached.map((b) => b.label).join('、') || h.leaderHint,
      expectedLossAvoidYuan: Math.round(h.lossYuanPerShift * 0.7),
    })
  } else if (h.pdmWindowDays <= 7) {
    actions.push({
      urgency: 'within_7d',
      windowDays: h.pdmWindowDays,
      action: '一周内排进保养计划，下班后做就行；平时多留意有没有新告警。',
      evidence: `风险 ${h.downtimeRisk}`,
      expectedLossAvoidYuan: Math.round(h.lossYuanPerShift * 0.5),
    })
  } else {
    actions.push({
      urgency: 'watch',
      windowDays: h.pdmWindowDays,
      action: '先照常巡检就行；有异常再往上报，升级成保养。',
      evidence: h.leaderHint || h.formulaNote,
      expectedLossAvoidYuan: Math.round(h.lossYuanPerShift * 0.2),
    })
  }
  return actions
}

function ruleBasedDiagnose(params: {
  deviceId: string
  deviceName: string
  evidence: string[]
  health: DiagnoseResult['health']
  breached: Array<{ label: string; metric: string; value: number; unit: string; confidence: number }>
  openAlarms: Array<{ code: string; title: string; level: string; detail: string }>
}): DiagnoseResult {
  const rootCauses = buildRootCauses({
    openAlarms: params.openAlarms,
    breached: params.breached,
    evidence: params.evidence,
  })
  const pdm = buildPdM({
    health: params.health,
    openAlarms: params.openAlarms,
    breached: params.breached,
  })

  const actions: string[] = pdm.map((p) => p.action)
  if (params.openAlarms.some((a) => a.level === 'critical') && !actions.some((a) => /严重|马上/.test(a))) {
    actions.unshift('先把严重的维修/告警处理掉；必要时停机检查，别带病硬干。')
  }

  const avgCauseConf =
    rootCauses.reduce((n, c) => n + c.confidence, 0) / Math.max(1, rootCauses.length)
  const confidence = Number(
    clamp(0.4 * params.health.confidence + 0.6 * avgCauseConf, 0.2, 0.97).toFixed(3),
  )

  return {
    deviceId: params.deviceId,
    asOf: shanghaiIso(),
    health: params.health,
    evidence: params.evidence,
    summary:
      params.health.level === 'ok'
        ? `${params.deviceName} 眼下还算正常，不用急着停；照常看着就行。`
        : `${params.deviceName} 情况不太好（风险 ${params.health.downtimeRisk}），该按下面建议处理，免得突然停机。`,
    confidence,
    rootCauses,
    actions,
    pdm,
    gaps: [
      currentSource().mode === 'mock'
        ? '当前为 Mock 演示数据；关闭 forceMock 并配置系统 mes.* / device_assist.* 后走真源。'
        : currentSource().mode === 'mes'
          ? '测点以 MES OEE/稼动/停机为主；无 SCADA 振动等工艺点时不得臆造。产能损失金额若无单价字段则为 0。'
          : '数据来自采集 API；字段以接口返回为准。',
      '根因置信度仅反映当前证据充分度，非物理必然性。',
    ],
    llmUsed: false,
  }
}

function tryParseJson(text: string): Partial<DiagnoseResult> | null {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/)
  const raw = (fenced ? fenced[1] : text).trim()
  try {
    return JSON.parse(raw) as Partial<DiagnoseResult>
  } catch {
    const start = raw.indexOf('{')
    const end = raw.lastIndexOf('}')
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(raw.slice(start, end + 1)) as Partial<DiagnoseResult>
      } catch {
        return null
      }
    }
    return null
  }
}

function normalizeRootCauses(raw: unknown, fallback: RootCauseItem[]): RootCauseItem[] {
  if (!Array.isArray(raw) || !raw.length) return fallback
  return raw.slice(0, 5).map((r, i) => {
    const item = r as Partial<RootCauseItem>
    return {
      rank: Number(item.rank) || i + 1,
      cause: String(item.cause || ''),
      evidence: String(item.evidence || ''),
      confidence: Number.isFinite(Number(item.confidence))
        ? clamp(Number(item.confidence), 0, 1)
        : fallback[i]?.confidence ?? 0.5,
      refs: Array.isArray(item.refs) ? item.refs.map((x) => String(x)) : fallback[i]?.refs || [],
    }
  })
}

function normalizePdM(raw: unknown, fallback: PdMAction[]): PdMAction[] {
  if (!Array.isArray(raw) || !raw.length) return fallback
  return raw.slice(0, 4).map((p) => {
    const item = p as Partial<PdMAction>
    const urgency = (['immediate', 'within_3d', 'within_7d', 'watch'] as const).includes(
      item.urgency as PdMAction['urgency'],
    )
      ? (item.urgency as PdMAction['urgency'])
      : 'watch'
    return {
      urgency,
      windowDays: Number(item.windowDays) || 0,
      action: String(item.action || ''),
      evidence: String(item.evidence || ''),
      expectedLossAvoidYuan: Math.max(0, Math.round(Number(item.expectedLossAvoidYuan) || 0)),
    }
  })
}

export async function runDiagnose(
  deviceId: string,
  windowMin = 30,
  opts?: { useLlm?: boolean },
): Promise<DiagnoseResult> {
  const id = String(deviceId || '').trim()
  const useLlm = opts?.useLlm !== false
  const device = await getDevice(id)
  const health = await getHealth(id)
  const telemetry = await getTelemetry(id, windowMin)
  const alarms = await listAlarms(id)
  const evidence = evidenceLines({
    deviceName: device.name,
    assetCode: device.assetCode,
    mesCode: device.mesCode,
    healthScore: health.score,
    healthLevel: health.level,
    healthConfidence: health.confidence,
    formulaNote: health.formulaNote,
    reasons: health.reasons,
    latest: telemetry.latest,
    alarms,
    avgLagMs: telemetry.avgLagMs,
    goodRatio: telemetry.goodRatio,
    schemaVersion: telemetry.schemaVersion,
  })
  const breached = telemetry.latest
    .filter((p) => p.breached)
    .map((p) => ({
      label: p.label,
      metric: p.metric,
      value: p.value,
      unit: p.unit,
      confidence: p.confidence,
    }))
  const openAlarms = alarms.filter((a) => !a.endedAt)
  const fallback = ruleBasedDiagnose({
    deviceId: id,
    deviceName: device.name,
    evidence,
    health,
    breached,
    openAlarms,
  })

  // 领导简报等场景：只用 API 证据 + 规则，避免 LLM 拖死首屏
  if (!useLlm) {
    return {
      ...fallback,
      gaps: [...fallback.gaps, '本结论仅基于 MES/采集 API 证据与确定性规则，未调用大模型润色。'],
    }
  }

  const system =
    '你是工厂设备健康诊断与预测维护助手。只能依据用户给出的证据作答，禁止编造未出现的数值、告警或工单。' +
    '输出严格 JSON 对象，字段：summary(string), confidence(number 0-1), ' +
    'rootCauses(array of {rank,cause,evidence,confidence,refs}), ' +
    'actions(string[]), pdm(array of {urgency,windowDays,action,evidence,expectedLossAvoidYuan}), gaps(string[])。' +
    'urgency 仅允许 immediate|within_3d|within_7d|watch。若证据不足，在 gaps 说明，不要臆测根因。'

  const user = [
    `设备：${device.name} (${device.id})`,
    `MES：${device.mesCode}  ERP：${device.assetCode}  产线：${device.line}`,
    `时间窗：近 ${telemetry.windowMin} 分钟；采样时间 ${telemetry.asOf}`,
    '证据：',
    ...evidence.map((e) => `- ${e}`),
  ].join('\n')

  try {
    const content = await chatComplete(system, user)
    const parsed = tryParseJson(content)
    if (!parsed) return fallback
    const rootCauses = normalizeRootCauses(parsed.rootCauses, fallback.rootCauses)
    const pdm = normalizePdM(parsed.pdm, fallback.pdm)
    const confidence = Number.isFinite(Number(parsed.confidence))
      ? clamp(Number(parsed.confidence), 0, 1)
      : fallback.confidence
    // 仅在 LLM 成功解析后计一次「研判」；命中需现场确认（recordAiHit），无则命中率保持 0
    try {
      recordAiJudge(loadConfig().dataRoot)
    } catch {
      /* 记账失败不挡研判 */
    }
    return {
      ...fallback,
      summary: String(parsed.summary || fallback.summary),
      confidence,
      rootCauses,
      actions:
        Array.isArray(parsed.actions) && parsed.actions.length
          ? parsed.actions.map((x) => String(x))
          : fallback.actions,
      pdm,
      gaps: Array.isArray(parsed.gaps) ? parsed.gaps.map((x) => String(x)) : fallback.gaps,
      llmUsed: true,
    }
  } catch (e) {
    if (e instanceof LlmError && e.code === 'not_configured') {
      return {
        ...fallback,
        gaps: [...fallback.gaps, '未配置 LLM：已用规则引擎给出可核对结论。请到系统配置填写 deepseek。'],
      }
    }
    return {
      ...fallback,
      gaps: [...fallback.gaps, `LLM 调用失败，已回退规则诊断：${e instanceof Error ? e.message : String(e)}`],
    }
  }
}
