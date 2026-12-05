/**
 * 没有验证命令时不得把第 6 步记成跳过并进入提交。
 * 豁免只认一次性审批凭证，不认配置开关。
 */

import { createHash, randomBytes } from 'node:crypto'

import { canonicalJson } from './gate.js'
import { nowIso } from './store.js'
import type { Epic, Run } from './types.js'

export const VALIDATE_UNVERIFIED = 'VALIDATE_UNVERIFIED'
export const VALIDATE_FAILED = 'VALIDATE_FAILED'
export const VALIDATE_WAIVER_BAD = 'VALIDATE_WAIVER_BAD'
export const VALIDATE_WAIVER_EXPIRED = 'VALIDATE_WAIVER_EXPIRED'
export const VALIDATE_WAIVER_REPLAY = 'VALIDATE_WAIVER_REPLAY'
export const VALIDATE_WAIVER_MISMATCH = 'VALIDATE_WAIVER_MISMATCH'

const WAIVER_TTL_MS = 7_200_000

interface WaiverPayload {
  v: 1
  nonce: string
  run_id: string
  epic_id: string
  artifact_hash: string
  expires_at: number
}

export interface WaiverVerdict {
  ok: boolean
  reason_code: string
}

export function validationArtifactHash(epic: Epic): string {
  return createHash('sha256')
    .update(
      canonicalJson({
        rev: epic.plan?.rev || 0,
        validations: epic.plan?.validations || [],
      }),
    )
    .digest('hex')
}

function sign(payload: WaiverPayload, secret: string): string {
  return createHash('sha256').update(`${canonicalJson(payload)}|${secret}`).digest('hex')
}

function encodeToken(payload: WaiverPayload, secret: string): string {
  const body = Buffer.from(canonicalJson(payload), 'utf8').toString('base64url')
  return `${body}.${sign(payload, secret)}`
}

function parseToken(token: string): { payload: WaiverPayload; signature: string } | null {
  const raw = String(token || '').trim()
  const dot = raw.lastIndexOf('.')
  if (dot <= 0 || dot === raw.length - 1) return null
  try {
    const parsed = JSON.parse(Buffer.from(raw.slice(0, dot), 'base64url').toString('utf8')) as Partial<WaiverPayload>
    if (parsed.v !== 1) return null
    if (typeof parsed.nonce !== 'string' || !parsed.nonce) return null
    if (typeof parsed.run_id !== 'string' || !parsed.run_id) return null
    if (typeof parsed.epic_id !== 'string') return null
    if (typeof parsed.artifact_hash !== 'string' || !parsed.artifact_hash) return null
    if (typeof parsed.expires_at !== 'number' || !Number.isFinite(parsed.expires_at)) return null
    return {
      payload: {
        v: 1,
        nonce: parsed.nonce,
        run_id: parsed.run_id,
        epic_id: parsed.epic_id,
        artifact_hash: parsed.artifact_hash,
        expires_at: parsed.expires_at,
      },
      signature: raw.slice(dot + 1),
    }
  } catch {
    return null
  }
}

export function waiverCovers(epic: Epic): boolean {
  const waiver = epic.artifacts.validate_waiver
  if (!waiver?.nonce || !waiver.artifact_hash) return false
  return waiver.artifact_hash === validationArtifactHash(epic)
}

/** 验证失败一律挡住提交。豁免只覆盖未验证，不能把失败结论放行。 */
export function commitBlockedByValidation(epic: Epic): string {
  const verdict = epic.artifacts.validate?.verdict
  if (verdict === 'fail') return VALIDATE_FAILED
  if (verdict === 'pass' || verdict === 'exempt') return ''
  if (waiverCovers(epic)) return ''
  const commands = epic.plan?.validations || []
  if (verdict === 'unverified' || verdict === 'skipped' || (!verdict && epic.plan && commands.length === 0)) {
    return VALIDATE_UNVERIFIED
  }
  return ''
}

export function issueValidateWaiver(run: Run, epic: Epic, now = Date.now()): string {
  const payload: WaiverPayload = {
    v: 1,
    nonce: randomBytes(18).toString('base64url'),
    run_id: run.id,
    epic_id: epic.id,
    artifact_hash: validationArtifactHash(epic),
    expires_at: now + WAIVER_TTL_MS,
  }
  const secret = randomBytes(24).toString('base64url')
  const token = encodeToken(payload, secret)
  run.validate_waiver_pending = {
    nonce: payload.nonce,
    secret,
    artifact_hash: payload.artifact_hash,
    expires_at: new Date(payload.expires_at).toISOString(),
    token,
  }
  return token
}

function rememberUsed(run: Run, nonce: string): void {
  const list = run.used_approval_nonces ? [...run.used_approval_nonces] : []
  if (!list.includes(nonce)) list.push(nonce)
  run.used_approval_nonces = list.slice(-32)
}

export function acceptValidateWaiver(run: Run, epic: Epic, token: string, now = Date.now()): WaiverVerdict {
  const pending = run.validate_waiver_pending
  const parsed = parseToken(token)
  if (!pending || !parsed) return { ok: false, reason_code: VALIDATE_WAIVER_BAD }
  const { payload, signature } = parsed
  if (run.used_approval_nonces?.includes(payload.nonce)) return { ok: false, reason_code: VALIDATE_WAIVER_REPLAY }
  if (payload.nonce !== pending.nonce || payload.run_id !== run.id || payload.epic_id !== epic.id) {
    return { ok: false, reason_code: VALIDATE_WAIVER_BAD }
  }
  if (!pending.secret || signature !== sign(payload, pending.secret)) {
    return { ok: false, reason_code: VALIDATE_WAIVER_BAD }
  }
  if (payload.artifact_hash !== pending.artifact_hash || payload.artifact_hash !== validationArtifactHash(epic)) {
    return { ok: false, reason_code: VALIDATE_WAIVER_MISMATCH }
  }
  if (now >= payload.expires_at) return { ok: false, reason_code: VALIDATE_WAIVER_EXPIRED }
  rememberUsed(run, payload.nonce)
  run.validate_waiver_pending = undefined
  epic.artifacts.validate_waiver = {
    nonce: payload.nonce,
    artifact_hash: payload.artifact_hash,
    granted_at: nowIso(),
  }
  return { ok: true, reason_code: '' }
}
