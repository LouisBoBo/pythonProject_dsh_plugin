/**
 * 门禁审批凭证。一次性、有期限，并绑住 run_id 与产物哈希。
 * 语义与对话写码的 HITL nonce 相同：用过即废、过期即废。不另建审批服务，也不调用 :18791。
 */

import { createHash, randomBytes } from 'node:crypto'

import { canonicalJson, gateArtifactHash, rememberBeforeGateApproval } from './gate.js'
import type { Epic, GateId, Run, StepId } from './types.js'
import { nowIso } from './store.js'

export const GATE_ARTIFACT_CHANGED = 'GATE_ARTIFACT_CHANGED'
export const GATE_EXPIRED = 'GATE_EXPIRED'
export const GATE_REPLAY = 'GATE_REPLAY'
export const GATE_RUN_MISMATCH = 'GATE_RUN_MISMATCH'
export const GATE_BAD_TOKEN = 'GATE_BAD_TOKEN'
export const GATE_NOT_WAITING = 'GATE_NOT_WAITING'
export const GATE_GATE_MISMATCH = 'GATE_GATE_MISMATCH'
export const GATE_STEP_MISMATCH = 'GATE_STEP_MISMATCH'

const DEFAULT_TTL_MS = 7_200_000

export interface ApprovalVerdict {
  ok: boolean
  decision?: 'approved' | 'rejected'
  reason_code: string
  replacement_token?: string
  gate_id?: GateId
  step_id?: StepId
}

interface TokenPayload {
  v: 1
  nonce: string
  run_id: string
  epic_id: string
  gate_id: string
  step_id: string
  artifact_hash: string
  expires_at: number
}

function sign(payload: TokenPayload, secret: string): string {
  return createHash('sha256').update(`${canonicalJson(payload)}|${secret}`).digest('hex')
}

function encodeToken(payload: TokenPayload, secret: string): string {
  const body = Buffer.from(canonicalJson(payload), 'utf8').toString('base64url')
  return `${body}.${sign(payload, secret)}`
}

function parseToken(token: string): { payload: TokenPayload; signature: string } | null {
  const raw = String(token || '').trim()
  const dot = raw.lastIndexOf('.')
  if (dot <= 0 || dot === raw.length - 1) return null
  try {
    const json = Buffer.from(raw.slice(0, dot), 'base64url').toString('utf8')
    const parsed = JSON.parse(json) as Partial<TokenPayload>
    if (parsed.v !== 1) return null
    if (typeof parsed.nonce !== 'string' || !parsed.nonce) return null
    if (typeof parsed.run_id !== 'string' || !parsed.run_id) return null
    if (typeof parsed.epic_id !== 'string') return null
    if (typeof parsed.gate_id !== 'string' || typeof parsed.step_id !== 'string') return null
    if (typeof parsed.artifact_hash !== 'string' || !parsed.artifact_hash) return null
    if (typeof parsed.expires_at !== 'number' || !Number.isFinite(parsed.expires_at)) return null
    const payload: TokenPayload = {
      v: 1,
      nonce: parsed.nonce,
      run_id: parsed.run_id,
      epic_id: parsed.epic_id,
      gate_id: parsed.gate_id,
      step_id: parsed.step_id,
      artifact_hash: parsed.artifact_hash,
      expires_at: parsed.expires_at,
    }
    return { payload, signature: raw.slice(dot + 1) }
  } catch {
    return null
  }
}

function rememberUsed(run: Run, nonce: string): void {
  const list = run.used_approval_nonces ? [...run.used_approval_nonces] : []
  if (!list.includes(nonce)) list.push(nonce)
  run.used_approval_nonces = list.slice(-32)
}

export function issueApprovalNonce(run: Run, opts?: { now?: number; ttlMs?: number }): string {
  const pending = run.pending_gate
  if (!pending) return ''
  const now = opts?.now ?? Date.now()
  const ttl = opts?.ttlMs ?? DEFAULT_TTL_MS
  const payload: TokenPayload = {
    v: 1,
    nonce: randomBytes(18).toString('base64url'),
    run_id: run.id,
    epic_id: run.epic_id,
    gate_id: pending.gate_id,
    step_id: pending.step_id,
    artifact_hash: pending.artifact_hash,
    expires_at: now + ttl,
  }
  const secret = randomBytes(24).toString('base64url')
  const token = encodeToken(payload, secret)
  pending.nonce = payload.nonce
  pending.secret = secret
  pending.expires_at = new Date(payload.expires_at).toISOString()
  pending.used = false
  pending.token = token
  pending.timeout_warned = false
  return token
}

function fail(reason: string, gateId?: GateId, stepId?: StepId): ApprovalVerdict {
  return { ok: false, reason_code: reason, gate_id: gateId, step_id: stepId }
}

/** 产物与挂起时不一致则作废旧凭证，并换一张绑新哈希的凭证。不推进任务。 */
export function supersedeIfChanged(run: Run, epic: Epic, now = Date.now()): boolean {
  const pending = run.pending_gate
  if (!pending || run.status !== 'waiting_gate') return false
  const phase = pending.phase === 'before' ? 'before' : 'after'
  const current = gateArtifactHash(epic, pending.step_id, phase)
  if (current === pending.artifact_hash) return false
  if (pending.nonce) rememberUsed(run, pending.nonce)
  pending.artifact_hash = current
  const expires = Date.parse(pending.expires_at || '')
  const ttl = Number.isFinite(expires) ? Math.max(1, expires - now) : DEFAULT_TTL_MS
  issueApprovalNonce(run, { now, ttlMs: ttl })
  return true
}

export function decideApproval(
  run: Run,
  epic: Epic,
  token: string,
  action: 'approve' | 'reject',
  now = Date.now(),
): ApprovalVerdict {
  const parsed = parseToken(token)
  if (!parsed) return fail(GATE_BAD_TOKEN)
  const { payload, signature } = parsed
  if (run.used_approval_nonces?.includes(payload.nonce)) return fail(GATE_REPLAY)
  if (payload.run_id !== run.id) return fail(GATE_RUN_MISMATCH)

  const pending = run.pending_gate
  if (run.status !== 'waiting_gate' || !pending || pending.nonce !== payload.nonce) {
    return fail(GATE_NOT_WAITING)
  }
  const gateId = pending.gate_id
  const stepId = pending.step_id
  if (!pending.secret || signature !== sign(payload, pending.secret)) return fail(GATE_BAD_TOKEN, gateId, stepId)
  if (payload.gate_id !== gateId) return fail(GATE_GATE_MISMATCH, gateId, stepId)
  if (payload.step_id !== stepId) return fail(GATE_STEP_MISMATCH, gateId, stepId)
  if (payload.artifact_hash !== pending.artifact_hash) return fail(GATE_BAD_TOKEN, gateId, stepId)
  if (now >= payload.expires_at) {
    rememberUsed(run, payload.nonce)
    if (action === 'reject') {
      pending.used = true
      run.current_gate = undefined
      run.pending_gate = undefined
      run.status = 'failed'
      run.error = `门禁 ${gateId} 已拒绝`
      run.ended_at = nowIso()
      return { ok: true, decision: 'rejected', reason_code: '', gate_id: gateId, step_id: stepId }
    }
    issueApprovalNonce(run, { now })
    return {
      ok: false,
      reason_code: GATE_EXPIRED,
      replacement_token: run.pending_gate?.token || '',
      gate_id: gateId,
      step_id: stepId,
    }
  }

  const phase = pending.phase === 'before' ? 'before' : 'after'
  const current = gateArtifactHash(epic, stepId, phase)
  if (current !== pending.artifact_hash) {
    supersedeIfChanged(run, epic, now)
    return {
      ok: false,
      reason_code: GATE_ARTIFACT_CHANGED,
      replacement_token: run.pending_gate?.token || '',
      gate_id: gateId,
      step_id: stepId,
    }
  }

  rememberUsed(run, payload.nonce)
  pending.used = true
  const approvedHash = pending.artifact_hash
  const approvedPhase = phase
  run.current_gate = undefined
  run.pending_gate = undefined
  run.gate_wait_started_at = undefined
  if (action === 'reject') {
    run.status = 'failed'
    run.error = `门禁 ${gateId} 已拒绝`
    run.ended_at = nowIso()
    return { ok: true, decision: 'rejected', reason_code: '', gate_id: gateId, step_id: stepId }
  }
  if (approvedPhase === 'before') {
    rememberBeforeGateApproval(run, gateId, approvedHash)
  }
  run.status = 'running'
  run.error = ''
  run.ended_at = ''
  return { ok: true, decision: 'approved', reason_code: '', gate_id: gateId, step_id: stepId }
}
