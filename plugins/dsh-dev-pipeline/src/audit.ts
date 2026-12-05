/** 追加写审计链。只追加 jsonl，不截断、不改写已有行。 */

import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { Run, RunEvent, StepId } from './types.js'
import { redactSecrets } from './workspace.js'

export const EVT_AUDIT_INTEGRITY_ALERT = 'EVT_AUDIT_INTEGRITY_ALERT'
export const GENESIS_HASH = '0'.repeat(64)

const MEMORY_TAIL = 500

export type ActorRole =
  | 'business_user'
  | 'reviewer'
  | 'admin'
  | 'agent'
  | 'orchestrator'
  | 'ci'

export interface AuditEvent {
  seq: number
  event_id: string
  run_id: string
  epic_id: string
  step_id: StepId | ''
  job_id: string
  actor: string
  actor_role: ActorRole
  action: string
  target: string
  result: 'ok' | 'fail' | 'denied' | 'hold' | 'skipped'
  reason_code: string
  artifact_hash: string
  approval_ref: string
  checkpoint_id: string
  change_id: string
  kind: RunEvent['kind']
  message: string
  prev_hash: string
  hash: string
  ts: string
}

export interface ChainOk {
  ok: true
  count: number
}

export interface ChainAlert {
  ok: false
  code: typeof EVT_AUDIT_INTEGRITY_ALERT
  line: number
  detail: string
}

const tailCache = new Map<string, { seq: number; hash: string }>()

function safeId(id: string): string {
  const safe = String(id || '').trim()
  if (!/^[A-Za-z0-9-]{1,120}$/.test(safe)) return ''
  return safe
}

export function eventsPath(dataRoot: string, runId: string): string | null {
  const id = safeId(runId)
  if (!id) return null
  return join(dataRoot, 'events', `${id}.jsonl`)
}

function alertsPath(dataRoot: string, runId: string): string | null {
  const id = safeId(runId)
  if (!id) return null
  return join(dataRoot, 'events', `${id}.alerts.jsonl`)
}

function chainHash(prevHash: string, body: string): string {
  return createHash('sha256').update(`${prevHash}|${body}`).digest('hex')
}

function canonical(event: Omit<AuditEvent, 'hash'>): string {
  return JSON.stringify({
    seq: event.seq,
    event_id: event.event_id,
    run_id: event.run_id,
    epic_id: event.epic_id,
    step_id: event.step_id,
    job_id: event.job_id,
    actor: event.actor,
    actor_role: event.actor_role,
    action: event.action,
    target: event.target,
    result: event.result,
    reason_code: event.reason_code,
    artifact_hash: event.artifact_hash,
    approval_ref: event.approval_ref,
    checkpoint_id: event.checkpoint_id,
    change_id: event.change_id,
    kind: event.kind,
    message: event.message,
    prev_hash: event.prev_hash,
    ts: event.ts,
  })
}

function resultOf(kind: RunEvent['kind']): AuditEvent['result'] {
  if (kind === 'error') return 'fail'
  if (kind === 'warn') return 'hold'
  return 'ok'
}

function toRunEvent(event: AuditEvent): RunEvent {
  const row: RunEvent = {
    ts: event.ts,
    kind: event.kind,
    message: event.message,
  }
  if (event.step_id) row.step_id = event.step_id
  return row
}

function readLines(file: string): string[] {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split(/\n/)
    .map((line) => line.trim())
    .filter(Boolean)
}

function remember(file: string, seq: number, hash: string): void {
  tailCache.set(file, { seq, hash })
}

function lastLink(file: string): { seq: number; hash: string } {
  const cached = tailCache.get(file)
  if (cached) return cached
  const lines = readLines(file)
  if (!lines.length) return { seq: 0, hash: GENESIS_HASH }
  try {
    const last = JSON.parse(lines[lines.length - 1]) as Partial<AuditEvent>
    const seq = Number(last.seq) || lines.length
    const hash = String(last.hash || GENESIS_HASH)
    remember(file, seq, hash)
    return { seq, hash }
  } catch {
    return { seq: lines.length, hash: GENESIS_HASH }
  }
}

function writeLine(file: string, event: AuditEvent): void {
  mkdirSync(join(file, '..'), { recursive: true })
  appendFileSync(file, `${JSON.stringify(event)}\n`, 'utf8')
  remember(file, event.seq, event.hash)
}

function buildEvent(
  prev: { seq: number; hash: string },
  input: {
    run_id: string
    epic_id: string
    step_id: StepId | ''
    kind: RunEvent['kind']
    message: string
    ts: string
  },
): AuditEvent {
  const seq = prev.seq + 1
  const body: Omit<AuditEvent, 'hash'> = {
    seq,
    event_id: `evt-${String(seq).padStart(6, '0')}`,
    run_id: input.run_id,
    epic_id: input.epic_id,
    step_id: input.step_id,
    job_id: '',
    actor: 'orchestrator',
    actor_role: 'orchestrator',
    action: `run.${input.kind}`,
    target: '',
    result: resultOf(input.kind),
    reason_code: '',
    artifact_hash: '',
    approval_ref: '',
    checkpoint_id: '',
    change_id: '',
    kind: input.kind,
    message: input.message,
    prev_hash: prev.hash,
    ts: input.ts,
  }
  return { ...body, hash: chainHash(body.prev_hash, canonical(body)) }
}

function raiseAlert(dataRoot: string, runId: string, line: number, detail: string): void {
  const file = alertsPath(dataRoot, runId)
  if (!file) return
  mkdirSync(join(file, '..'), { recursive: true })
  appendFileSync(
    file,
    `${JSON.stringify({
      code: EVT_AUDIT_INTEGRITY_ALERT,
      run_id: runId,
      line,
      detail: detail.slice(0, 300),
      ts: new Date().toISOString(),
    })}\n`,
    'utf8',
  )
}

/** 旧账本里已有的内存事件，在 jsonl 尚未建立时一次性封进链。已有文件则不动。 */
export function sealRunEvents(dataRoot: string, run: Run, now: string): void {
  const file = eventsPath(dataRoot, run.id)
  if (!file || existsSync(file) || run.events.length === 0) return
  let prev = { seq: 0, hash: GENESIS_HASH }
  for (const row of run.events) {
    const event = buildEvent(prev, {
      run_id: run.id,
      epic_id: run.epic_id,
      step_id: row.step_id || '',
      kind: row.kind,
      message: redactSecrets(String(row.message || '')).slice(0, 4000),
      ts: row.ts || now,
    })
    writeLine(file, event)
    prev = { seq: event.seq, hash: event.hash }
  }
}

export function appendAudit(
  dataRoot: string,
  run: Run,
  kind: RunEvent['kind'],
  message: string,
  stepId: StepId | '',
  ts: string,
): void {
  const file = eventsPath(dataRoot, run.id)
  if (!file) throw new Error(`非法任务 id：${run.id}`)
  sealRunEvents(dataRoot, run, ts)
  const event = buildEvent(lastLink(file), {
    run_id: run.id,
    epic_id: run.epic_id,
    step_id: stepId,
    kind,
    message: redactSecrets(message).slice(0, 4000),
    ts,
  })
  writeLine(file, event)
  run.events.push(toRunEvent(event))
  if (run.events.length > MEMORY_TAIL) run.events = run.events.slice(-MEMORY_TAIL)
}

export function auditLineCount(dataRoot: string, runId: string): number {
  const file = eventsPath(dataRoot, runId)
  if (!file) return 0
  return readLines(file).length
}

/** 读盘后给状态展示用。没有 jsonl 时返回 null，调用方保留运行态里的旧事件。 */
export function tailRunEvents(dataRoot: string, runId: string, limit = MEMORY_TAIL): RunEvent[] | null {
  const file = eventsPath(dataRoot, runId)
  if (!file || !existsSync(file)) return null
  const lines = readLines(file).slice(-Math.max(1, limit))
  const out: RunEvent[] = []
  for (const line of lines) {
    try {
      out.push(toRunEvent(JSON.parse(line) as AuditEvent))
    } catch {
      out.push({ ts: '', kind: 'error', message: '审计行无法解析' })
    }
  }
  return out
}

export function verifyChain(dataRoot: string, runId: string): ChainOk | ChainAlert {
  const file = eventsPath(dataRoot, runId)
  if (!file) {
    return { ok: false, code: EVT_AUDIT_INTEGRITY_ALERT, line: 0, detail: '非法任务 id' }
  }
  if (!existsSync(file)) return { ok: true, count: 0 }
  const lines = readLines(file)
  let prev = GENESIS_HASH
  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1
    let parsed: AuditEvent
    try {
      parsed = JSON.parse(lines[i]) as AuditEvent
    } catch {
      const detail = `第 ${lineNo} 行不是 JSON`
      raiseAlert(dataRoot, runId, lineNo, detail)
      return { ok: false, code: EVT_AUDIT_INTEGRITY_ALERT, line: lineNo, detail }
    }
    const { hash, ...body } = parsed
    const expect = chainHash(String(body.prev_hash || ''), canonical(body))
    if (parsed.seq !== lineNo || parsed.prev_hash !== prev || hash !== expect) {
      const detail = `第 ${lineNo} 行哈希链不一致`
      raiseAlert(dataRoot, runId, lineNo, detail)
      return { ok: false, code: EVT_AUDIT_INTEGRITY_ALERT, line: lineNo, detail }
    }
    prev = hash
  }
  return { ok: true, count: lines.length }
}
