/**
 * 流水线运营指标。写在 dataRoot/metrics.jsonl，不改 llm-meter 口径。
 * 告警阈值只读结构化字段，不扫正文。
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import type { Epic, PipelineConfig, Run } from './types.js'

export const METRIC_NAMES = [
  'acceptance_first_pass',
  'acceptance_reject',
  'fix_round',
  'policy_denied',
  'rollback_unavailable',
  'gate_wait_minutes',
  'run_succeeded',
  'run_failed',
] as const

export type MetricName = (typeof METRIC_NAMES)[number]

export interface MetricEvent {
  v: 1
  ts: string
  name: MetricName
  value: number
  run_id: string
  epic_id: string
  reason_code?: string
}

export interface MetricsSummary {
  acceptance_first_pass_rate: number | null
  avg_fix_rounds: number | null
  policy_denied: number
  rollback_unavailable: number
  avg_gate_wait_minutes: number | null
  runs_succeeded: number
  runs_failed: number
  alerts: string[]
}

/** 门挂起超过该分钟数记告警。 */
export const GATE_WAIT_ALERT_MINUTES = 120

function shanghaiIso(ms = Date.now()): string {
  return new Date(ms + 8 * 60 * 60 * 1000).toISOString().slice(0, 19) + '+08:00'
}

export function metricsPath(dataRoot: string): string {
  return join(dataRoot, 'metrics.jsonl')
}

export function appendMetric(
  dataRoot: string,
  event: Omit<MetricEvent, 'v' | 'ts'> & { ts?: string },
): void {
  const row: MetricEvent = {
    v: 1,
    ts: event.ts || shanghaiIso(),
    name: event.name,
    value: Number.isFinite(event.value) ? event.value : 0,
    run_id: String(event.run_id || '').slice(0, 120),
    epic_id: String(event.epic_id || '').slice(0, 120),
    reason_code: event.reason_code ? String(event.reason_code).slice(0, 120) : undefined,
  }
  const path = metricsPath(dataRoot)
  mkdirSync(dirname(path), { recursive: true })
  appendFileSync(path, `${JSON.stringify(row)}\n`, 'utf8')
}

export function readMetrics(dataRoot: string, limit = 5000): MetricEvent[] {
  const path = metricsPath(dataRoot)
  if (!existsSync(path)) return []
  try {
    const lines = readFileSync(path, 'utf8').split(/\r?\n/).filter(Boolean)
    const slice = lines.slice(-Math.max(1, limit))
    const out: MetricEvent[] = []
    for (const line of slice) {
      try {
        const parsed = JSON.parse(line) as MetricEvent
        if (parsed?.v !== 1 || typeof parsed.name !== 'string') continue
        if (!(METRIC_NAMES as readonly string[]).includes(parsed.name)) continue
        out.push(parsed)
      } catch {
        /* skip bad line */
      }
    }
    return out
  } catch {
    return []
  }
}

export function summarizeMetrics(events: MetricEvent[]): MetricsSummary {
  let firstPass = 0
  let rejects = 0
  let fixSum = 0
  let fixN = 0
  let denied = 0
  let rollbackBad = 0
  let waitSum = 0
  let waitN = 0
  let succeeded = 0
  let failed = 0
  const alerts: string[] = []

  for (const event of events) {
    if (event.name === 'acceptance_first_pass') firstPass += event.value > 0 ? 1 : 0
    if (event.name === 'acceptance_reject') rejects += 1
    if (event.name === 'fix_round') {
      fixSum += event.value
      fixN += 1
    }
    if (event.name === 'policy_denied') denied += event.value
    if (event.name === 'rollback_unavailable') rollbackBad += event.value
    if (event.name === 'gate_wait_minutes') {
      waitSum += event.value
      waitN += 1
      if (event.value >= GATE_WAIT_ALERT_MINUTES) {
        alerts.push(`GATE_WAIT_OVER_${GATE_WAIT_ALERT_MINUTES}M:${event.run_id}`)
      }
    }
    if (event.name === 'run_succeeded') succeeded += 1
    if (event.name === 'run_failed') failed += 1
  }

  const acceptanceTotal = firstPass + rejects
  return {
    acceptance_first_pass_rate: acceptanceTotal > 0 ? firstPass / acceptanceTotal : null,
    avg_fix_rounds: fixN > 0 ? fixSum / fixN : null,
    policy_denied: denied,
    rollback_unavailable: rollbackBad,
    avg_gate_wait_minutes: waitN > 0 ? waitSum / waitN : null,
    runs_succeeded: succeeded,
    runs_failed: failed,
    alerts: alerts.slice(0, 20),
  }
}

export function recordRunTerminal(cfg: PipelineConfig, run: Run, epic: Epic): void {
  if (run.status === 'succeeded') {
    appendMetric(cfg.dataRoot, {
      name: 'run_succeeded',
      value: 1,
      run_id: run.id,
      epic_id: epic.id,
    })
    const rejects = run.acceptance_rejects || 0
    appendMetric(cfg.dataRoot, {
      name: 'acceptance_first_pass',
      value: rejects === 0 ? 1 : 0,
      run_id: run.id,
      epic_id: epic.id,
    })
  } else if (run.status === 'failed' || run.status === 'frozen' || run.status === 'needs_human_review') {
    appendMetric(cfg.dataRoot, {
      name: 'run_failed',
      value: 1,
      run_id: run.id,
      epic_id: epic.id,
      reason_code: run.error.slice(0, 80) || epic.artifacts.ticket?.reason_code || '',
    })
  }
  if ((run.fix_round || 0) > 0) {
    appendMetric(cfg.dataRoot, {
      name: 'fix_round',
      value: run.fix_round,
      run_id: run.id,
      epic_id: epic.id,
    })
  }
}

export function recordAcceptanceReject(cfg: PipelineConfig, run: Run, epic: Epic): void {
  appendMetric(cfg.dataRoot, {
    name: 'acceptance_reject',
    value: 1,
    run_id: run.id,
    epic_id: epic.id,
  })
}

export function recordPolicyDenied(
  cfg: PipelineConfig,
  run: Run,
  epic: Epic,
  reasonCode: string,
): void {
  appendMetric(cfg.dataRoot, {
    name: 'policy_denied',
    value: 1,
    run_id: run.id,
    epic_id: epic.id,
    reason_code: reasonCode,
  })
}

export function recordRollbackUnavailable(
  cfg: PipelineConfig,
  run: Run,
  epic: Epic,
  reasonCode: string,
): void {
  appendMetric(cfg.dataRoot, {
    name: 'rollback_unavailable',
    value: 1,
    run_id: run.id,
    epic_id: epic.id,
    reason_code: reasonCode,
  })
}

export function recordGateWaitIfAny(cfg: PipelineConfig, run: Run, epic: Epic): void {
  const started = run.gate_wait_started_at
  if (!started) return
  const ms = Date.now() - Date.parse(started)
  if (!Number.isFinite(ms) || ms < 0) return
  const minutes = Math.round((ms / 60_000) * 10) / 10
  appendMetric(cfg.dataRoot, {
    name: 'gate_wait_minutes',
    value: minutes,
    run_id: run.id,
    epic_id: epic.id,
  })
}

export function formatMetricsSummary(summary: MetricsSummary): string {
  const rate =
    summary.acceptance_first_pass_rate === null
      ? '—'
      : `${Math.round(summary.acceptance_first_pass_rate * 1000) / 10}%`
  const fix =
    summary.avg_fix_rounds === null ? '—' : String(Math.round(summary.avg_fix_rounds * 100) / 100)
  const wait =
    summary.avg_gate_wait_minutes === null
      ? '—'
      : String(Math.round(summary.avg_gate_wait_minutes * 10) / 10)
  const lines = [
    `首次验收通过率：${rate}`,
    `平均返工轮次：${fix}`,
    `越权拦截：${summary.policy_denied}`,
    `不可回退事故：${summary.rollback_unavailable}`,
    `平均人工介入（门挂起）分钟：${wait}`,
    `成功 / 失败：${summary.runs_succeeded} / ${summary.runs_failed}`,
  ]
  if (summary.alerts.length) lines.push(`告警：${summary.alerts.join('；')}`)
  return lines.join('\n')
}
