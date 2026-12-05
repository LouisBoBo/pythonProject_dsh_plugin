/**
 * 审核卡片、审计链断开后的熔断，以及触顶后的人工工单。
 * 指标不在这里。
 */

import { verifyChain } from './audit.js'
import { loadStepCheckpoint } from './checkpoint.js'
import { restoreScope } from './scope.js'
import { appendEvent, saveEpic, saveRun } from './store.js'
import type { Epic, EpicArtifacts, IncidentTicket, PipelineConfig, Run, StepId } from './types.js'
import { STEP_IDS } from './types.js'

export interface ReviewCard {
  gate_id: string
  step_id: string
  risk_level: string
  summary: string
  artifact_hash: string
  artifact_hash_prefix: string
}

export interface ReviewCardDelivery {
  ok: boolean
  status: 'sent' | 'skipped' | 'failed'
  reason: string
}

export interface ReviewCardSender {
  send(card: ReviewCard): Promise<ReviewCardDelivery> | ReviewCardDelivery
}

let registered: ReviewCardSender | null = null

export function setReviewCardSender(sender: ReviewCardSender | null): void {
  registered = sender
}

function oneLine(text: string, fallback: string): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (!clean) return fallback
  return clean.slice(0, 180)
}

function artifactSummary(epic: Epic, stepId: StepId): string {
  if (stepId === '2') return oneLine(epic.prd?.what || '', '需求')
  if (stepId === '4') {
    const problem = oneLine(epic.plan?.problem || '', '')
    if (problem) return problem
    return oneLine((epic.plan?.paths || []).slice(0, 8).join(', '), '计划')
  }
  if (stepId === '5') {
    const files = epic.artifacts.implement?.changed_files || epic.plan?.paths || []
    return oneLine(files.slice(0, 8).join(', '), '写码')
  }
  return '待审产物'
}

export function buildReviewCard(epic: Epic, run: Run): ReviewCard | null {
  const pending = run.pending_gate
  if (run.status !== 'waiting_gate' || !pending) return null
  const hash = pending.artifact_hash.trim()
  if (!hash) return null
  return {
    gate_id: pending.gate_id,
    step_id: pending.step_id,
    risk_level: pending.risk_level,
    summary: artifactSummary(epic, pending.step_id),
    artifact_hash: hash,
    artifact_hash_prefix: hash.slice(0, 8),
  }
}

/** 卡片正文只含摘要和哈希前 8 位。不写凭证。 */
export function formatReviewCard(card: ReviewCard): string {
  return [
    `门禁 ${card.gate_id} 待审核`,
    `步骤 ${card.step_id} · 风险 ${card.risk_level}`,
    `产物摘要：${card.summary}`,
    `产物哈希：${card.artifact_hash_prefix}`,
  ].join('\n')
}

export async function deliverReviewCard(
  card: ReviewCard,
  sender?: ReviewCardSender | null,
): Promise<ReviewCardDelivery> {
  const chosen = sender === undefined ? registered : sender
  if (!chosen) return { ok: false, status: 'skipped', reason: 'CARD_SENDER_UNSET' }
  try {
    const result = await chosen.send(card)
    if (result.status !== 'sent' && result.status !== 'skipped' && result.status !== 'failed') {
      return { ok: false, status: 'failed', reason: 'CARD_DELIVERY_FAILED' }
    }
    return { ok: result.status === 'sent', status: result.status, reason: String(result.reason || '') }
  } catch {
    return { ok: false, status: 'failed', reason: 'CARD_DELIVERY_FAILED' }
  }
}

export async function notifyGateReview(
  epic: Epic,
  run: Run,
  sender?: ReviewCardSender | null,
  timeoutMs = 8_000,
): Promise<ReviewCardDelivery> {
  const card = buildReviewCard(epic, run)
  if (!card) return { ok: false, status: 'skipped', reason: 'NO_CARD' }
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<ReviewCardDelivery>((resolve) => {
    timer = setTimeout(() => {
      resolve({ ok: false, status: 'failed', reason: 'CARD_TIMEOUT' })
    }, timeoutMs)
  })
  try {
    return await Promise.race([deliverReviewCard(card, sender), timeout])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function latestCheckpointId(run: Run): string {
  for (let i = STEP_IDS.length - 1; i >= 0; i -= 1) {
    const id = run.checkpoints?.[STEP_IDS[i]]
    if (id) return id
  }
  return ''
}

/**
 * 审计链断开时按固定顺序熔断：撤凭证、恢复最近锚点、挂起。
 * 链是完整的，或者任务已经冻结、已经结束，则什么都不改。
 */
export async function fuseIfAuditBroken(
  cfg: PipelineConfig,
  epic: Epic,
  run: Run,
): Promise<{ tripped: boolean; steps: string[] }> {
  if (
    run.status === 'frozen' ||
    run.status === 'succeeded' ||
    run.status === 'failed' ||
    run.status === 'cancelled'
  ) {
    return { tripped: false, steps: [] }
  }
  const chain = verifyChain(cfg.dataRoot, run.id)
  if (chain.ok) return { tripped: false, steps: [] }

  const steps: string[] = []
  const nonce = run.pending_gate?.nonce
  if (nonce) {
    const used = run.used_approval_nonces || []
    if (!used.includes(nonce)) run.used_approval_nonces = [...used, nonce].slice(-32)
  }
  run.pending_gate = undefined
  run.current_gate = undefined
  if (epic.artifacts.implement) delete epic.artifacts.implement.confirm_token
  steps.push('revoke_credential')
  appendEvent(cfg, run, 'warn', '熔断撤凭证（FROZEN_READONLY）', run.current_step)

  const checkpointId = latestCheckpointId(run)
  const checkpoint = checkpointId ? loadStepCheckpoint(cfg.dataRoot, checkpointId) : null
  if (checkpoint) {
    try {
      await restoreScope(epic.workspace, checkpoint.scope_baseline, {
        dataRoot: cfg.dataRoot,
        checkpointId: checkpoint.checkpoint_id,
      })
    } catch {
      appendEvent(cfg, run, 'warn', '熔断恢复快照失败（FROZEN_READONLY）', run.current_step)
    }
  }
  steps.push('restore_snapshot')
  appendEvent(cfg, run, 'warn', '熔断恢复快照（FROZEN_READONLY）', run.current_step)

  run.status = 'frozen'
  run.error = '审计链断开（EVT_AUDIT_INTEGRITY_ALERT）'
  run.ended_at = ''
  steps.push('freeze')
  appendEvent(cfg, run, 'error', '审计链断开，任务已冻结（EVT_AUDIT_INTEGRITY_ALERT）', run.current_step)
  saveEpic(cfg, epic)
  saveRun(cfg, run)
  return { tripped: true, steps }
}

/** 只有处于冻结时才解开，回到暂停并写盘。不改审计证据，也不继续执行。 */
export function unfreezeRun(cfg: PipelineConfig, run: Run): void {
  if (run.status !== 'frozen') return
  run.status = 'paused'
  run.error = ''
  saveRun(cfg, run)
}

export const FIX_ROUNDS_EXHAUSTED = 'FIX_ROUNDS_EXHAUSTED'
export const ACCEPTANCE_REPEAT_REJECT = 'ACCEPTANCE_REPEAT_REJECT'
export const PR_REVIEW_ROUNDS_EXHAUSTED = 'PR_REVIEW_ROUNDS_EXHAUSTED'
export const PR_REVIEW_ROUND_CAP = 3

function rememberFixes(run: Run, lines: string[]): void {
  const next = [...(run.tried_fixes || [])]
  for (const line of lines) {
    const clean = line.trim()
    if (!clean || next.includes(clean)) continue
    next.push(clean)
  }
  run.tried_fixes = next.slice(-24)
}

function publicArtifacts(artifacts: EpicArtifacts): EpicArtifacts {
  const copy = structuredClone(artifacts)
  delete copy.ticket
  if (copy.implement) delete copy.implement.confirm_token
  return copy
}

function openHumanTicket(
  cfg: PipelineConfig,
  epic: Epic,
  run: Run,
  stepId: StepId,
  reason: string,
  attempt: number,
  state: IncidentTicket['state'],
): IncidentTicket {
  const existing = epic.artifacts.ticket
  if (existing) return existing
  const review = epic.artifacts.review
  const files = [
    ...(epic.artifacts.implement?.changed_files || []),
    ...(epic.artifacts.implement?.deleted_files || []),
  ]
  const ticket: IncidentTicket = {
    ticket_id: `tkt-${run.id}`,
    run_id: run.id,
    epic_id: epic.id,
    failed_step: stepId,
    reason_code: reason,
    attempt_count: attempt,
    all_artifacts: publicArtifacts(epic.artifacts),
    diff: files.join('\n'),
    ci_report: '',
    review_comments: [...(review?.blockers || []), ...(review?.warnings || [])],
    checkpoint_id: latestCheckpointId(run),
    tried_fixes: [...(run.tried_fixes || [])],
    owner: '',
    state,
  }
  epic.artifacts.ticket = ticket
  appendEvent(cfg, run, 'warn', `人工工单 ${ticket.ticket_id}（${reason}）`, stepId)
  saveEpic(cfg, epic)
  saveRun(cfg, run)
  return ticket
}

/** PR 评审修改已满 3 次时停住并开一张工单。未满什么都不改。 */
export function settlePrReviewCap(
  cfg: PipelineConfig,
  epic: Epic,
  run: Run,
  comments: string[],
): boolean {
  if (run.status === 'succeeded' || run.status === 'cancelled' || run.status === 'frozen' || run.status === 'failed') {
    return false
  }
  const used = run.pr_review_rounds || 0
  if (used < PR_REVIEW_ROUND_CAP) return false
  if (epic.artifacts.ticket) return true
  const lines = comments.map((line) => line.trim()).filter(Boolean).slice(0, 12)
  rememberFixes(run, lines)
  run.status = 'needs_human_review'
  run.error = `PR 评审已修改 ${PR_REVIEW_ROUND_CAP} 轮仍未通过`
  run.ended_at = ''
  const ticket = openHumanTicket(cfg, epic, run, '9', PR_REVIEW_ROUNDS_EXHAUSTED, used, 'open')
  if (lines.length) ticket.review_comments = lines
  saveEpic(cfg, epic)
  saveRun(cfg, run)
  return true
}

/** 打回已到上限时停住并开一张工单。未到上限什么都不改。 */
export function settleFixCap(
  cfg: PipelineConfig,
  epic: Epic,
  run: Run,
  stepId: StepId,
  summary: string,
): boolean {
  if (run.status === 'succeeded' || run.status === 'cancelled' || run.status === 'frozen') return false
  if (run.fix_round < run.max_fix_rounds) return false
  if (epic.artifacts.ticket) return true
  rememberFixes(run, [...(epic.artifacts.implement_fix_mandate?.must_fix || []), summary])
  run.status = 'needs_human_review'
  run.error = `已打回 ${run.max_fix_rounds} 轮仍未通过：${summary}`
  run.ended_at = ''
  openHumanTicket(cfg, epic, run, stepId, FIX_ROUNDS_EXHAUSTED, run.fix_round, 'open')
  return true
}

/**
 * 已经回退过一次时，不再回退。冻结并开一张工单。
 * 还没有回退过则返回空串，由调用方继续原来的回退。
 */
export function stopRepeatAcceptance(
  cfg: PipelineConfig,
  epic: Epic,
  run: Run,
  stepId: StepId,
): string {
  if (epic.artifacts.ticket?.reason_code === ACCEPTANCE_REPEAT_REJECT) return ACCEPTANCE_REPEAT_REJECT
  if ((run.acceptance_rejects || 0) < 1) return ''
  if (epic.artifacts.ticket) return epic.artifacts.ticket.reason_code
  run.acceptance_rejects = (run.acceptance_rejects || 0) + 1
  run.status = 'frozen'
  run.error = '连续验收不通过（ACCEPTANCE_REPEAT_REJECT）'
  run.ended_at = ''
  openHumanTicket(cfg, epic, run, stepId, ACCEPTANCE_REPEAT_REJECT, run.acceptance_rejects, 'frozen')
  return ACCEPTANCE_REPEAT_REJECT
}
