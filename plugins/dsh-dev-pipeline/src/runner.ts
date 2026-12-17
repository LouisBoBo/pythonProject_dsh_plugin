/** 流水线编排：后台执行、打回循环、暂停/确认/取消。验收通过后才结束。 */

import { issueApprovalNonce, type ApprovalVerdict } from './approval.js'
import { clearPipelineLive, setPipelineLive } from './live.js'
import { captureStepCheckpoint, loadStepCheckpoint } from './checkpoint.js'
import { applyGateAfterStep, applyGateBeforeStep } from './gate.js'
import {
  recordAcceptanceReject,
  recordGateWaitIfAny,
  recordPolicyDenied,
  recordRollbackUnavailable,
  recordRunTerminal,
} from './metrics.js'
import { appendCursorQuotaRow } from './quotaBridge.js'
import { PR_REVIEW_CHANGES_REQUESTED, REVIEW_HIGH_RISK } from './prGate.js'
import { baselineDrift, restoreScope } from './scope.js'
import {
  authorizeDelivery,
  FROZEN_READONLY,
  POLICY_WRITE_PHASE_FORBIDDEN,
  withDeliveryStep,
  type DeliveryAction,
  type DeliveryDecision,
} from './policy.js'
import {
  saveEpic,
  saveRun,
  appendEvent,
  latestStep,
  markStep,
  newId,
  nowIso,
  releaseRunLock,
} from './store.js'
import { STEPS } from './steps/index.js'
import { REVIEW_MODEL_UNAVAILABLE } from './steps/step7.js'
import {
  acceptValidateWaiver,
  VALIDATE_UNVERIFIED,
  type WaiverVerdict,
} from './validateGate.js'
import {
  fuseIfAuditBroken,
  notifyGateReview,
  PR_REVIEW_ROUND_CAP,
  PR_REVIEW_ROUNDS_EXHAUSTED,
  settleFixCap,
  settlePrReviewCap,
  stopRepeatAcceptance,
  ACCEPTANCE_REPEAT_REJECT,
  FIX_ROUNDS_EXHAUSTED,
  type ReviewCardSender,
} from './incident.js'
import { verifyChain } from './audit.js'
import { defaultDataRoot } from './config.js'
import { readComposerSwitch } from './switch.js'
import { revertRecordedCommit, undoRevertCommit } from './steps/step8.js'
import { notePrRollback } from './steps/step9.js'
import {
  deployRollbackBlock,
  executeDeployRollback,
  executeDownMigration,
} from './steps/step10.js'
import { promoteIfAccepted } from './steps/step11.js'
import type {
  Epic,
  PipelineConfig,
  PipelineCtx,
  Run,
  StepContext,
  StepId,
  StepResult,
  StepState,
} from './types.js'
import { STEP_IDS, STEP_SKILLS, STEP_TITLES } from './types.js'

const FIXABLE: ReadonlySet<string> = new Set(['5', '6', '7', '8'])

export const GATE_ALREADY_APPLIED = 'GATE_ALREADY_APPLIED'

/** 模型复核不可用时停在待人工。不把该步记成通过，也不消耗打回轮次。 */
export function holdIfReviewUnavailable(run: Run, result: StepResult): boolean {
  if (result.status !== 'fail') return false
  if (result.evidence?.reason_code !== REVIEW_MODEL_UNAVAILABLE) return false
  if (run.status === 'succeeded' || run.status === 'failed' || run.status === 'cancelled' || run.status === 'frozen') {
    return false
  }
  run.status = 'needs_human_review'
  run.error = result.summary
  run.ended_at = ''
  return true
}

/** 人工确认跳过不可用的模型复核，从第 8 步继续。不把复核记成通过。 */
export function resumeAfterReviewUnavailable(run: Run): boolean {
  const step = latestStep(run, '7')
  if (run.status !== 'needs_human_review') return false
  if (step?.evidence?.reason_code !== REVIEW_MODEL_UNAVAILABLE) return false
  step.status = 'skipped'
  step.summary = '人工跳过模型复核（模型不可用）'
  step.detail = '复核未判通过；由人工确认后继续提交前步骤'
  step.evidence = { ...(step.evidence || {}), reason_code: 'REVIEW_HUMAN_SKIP' }
  step.ended_at = step.ended_at || new Date().toISOString()
  run.current_step = '8'
  run.status = 'running'
  run.error = ''
  run.ended_at = ''
  return true
}

/**
 * 先前因为没探测到命令而停在豁免。现在工程里能探测到命令时，从第 6 步重跑。
 * 不发放豁免，也不把未验证记成通过。
 */
export function reopenUnverifiedValidation(run: Run, commands: string[]): boolean {
  const step = latestStep(run, '6')
  if (run.status !== 'needs_human_review') return false
  if (step?.evidence?.reason_code !== VALIDATE_UNVERIFIED) return false
  if (commands.length === 0) return false
  step.status = 'pending'
  step.summary = ''
  step.detail = ''
  step.evidence = {}
  step.started_at = ''
  step.ended_at = ''
  run.current_step = '6'
  run.status = 'running'
  run.error = ''
  run.ended_at = ''
  run.validate_waiver_pending = undefined
  return true
}

/** 没有验证命令时停住等豁免凭证。不写成失败，也不消耗打回轮次。 */
export function holdIfValidationUnverified(run: Run, result: StepResult): boolean {
  if (result.evidence?.reason_code !== VALIDATE_UNVERIFIED) return false
  if (run.status === 'succeeded' || run.status === 'failed' || run.status === 'cancelled' || run.status === 'frozen') {
    return false
  }
  run.status = 'needs_human_review'
  run.error = result.summary
  run.ended_at = ''
  return true
}

/** 凭证对上当前计划后，从第 6 步继续。凭证不对时不改任务。 */
export function resumeAfterValidateWaiver(run: Run, epic: Epic, token: string, now = Date.now()): WaiverVerdict {
  const step = latestStep(run, '6')
  if (run.status !== 'needs_human_review' || step?.evidence?.reason_code !== VALIDATE_UNVERIFIED) {
    return { ok: false, reason_code: 'VALIDATE_WAIVER_BAD' }
  }
  const verdict = acceptValidateWaiver(run, epic, token, now)
  if (!verdict.ok) return verdict
  step.status = 'pending'
  step.summary = ''
  step.detail = ''
  step.evidence = {}
  step.started_at = ''
  step.ended_at = ''
  run.current_step = '6'
  run.status = 'running'
  run.error = ''
  run.ended_at = ''
  return verdict
}

/** 待人工的提示只认原因码和工单，不把模型不可用或未验证说成修复触顶。 */
export function humanReviewLead(run: Run, epic: Epic | null): string {
  const ticket = epic?.artifacts.ticket
  const reason = (id: StepId) => String(latestStep(run, id)?.evidence?.reason_code || '')
  if (reason('6') === VALIDATE_UNVERIFIED && run.validate_waiver_pending?.token) {
    return '没有验证命令，任务停在未验证。不会进入提交。批准请调用 zr_pipeline_approve，并传入凭证。'
  }
  if (ticket?.reason_code === PR_REVIEW_ROUNDS_EXHAUSTED) {
    return `PR 评审已修改 ${PR_REVIEW_ROUND_CAP} 轮，已生成人工工单 ${ticket.ticket_id}。不再自动改码。`
  }
  if (reason('7') === REVIEW_MODEL_UNAVAILABLE) {
    return '模型复核不可用，已转人工。复核没有记成通过。'
  }
  if (ticket?.reason_code === FIX_ROUNDS_EXHAUSTED) {
    return `修复已触顶，已生成人工工单 ${ticket.ticket_id}（${ticket.reason_code}）。不再自动打回。`
  }
  if (ticket) return `已生成人工工单 ${ticket.ticket_id}（${ticket.reason_code}）。不再自动打回。`
  return '已转人工。不再自动打回。'
}

/** 同一任务已经批准过时，再次批准保持原结果，不再开工。拒绝和仍在挂起的重放不改写。 */
export function reconcileConcurrentApproval(run: Run, verdict: ApprovalVerdict): ApprovalVerdict {
  if (verdict.reason_code !== 'GATE_REPLAY') return verdict
  if (run.status !== 'running' || run.pending_gate) return verdict
  return {
    ok: true,
    decision: 'approved',
    reason_code: GATE_ALREADY_APPLIED,
    gate_id: verdict.gate_id,
    step_id: verdict.step_id,
  }
}

/** 只有第一次批准成功才继续执行。幂等回放不再启动。 */
export function shouldResumeAfterApproval(verdict: ApprovalVerdict): boolean {
  return verdict.ok === true && verdict.decision === 'approved' && verdict.reason_code === ''
}

export function resumeBlockedReason(run: Run): string {
  return run.rollback_hold?.reason_code || ''
}

function holdRollback(
  cfg: PipelineConfig,
  run: Run,
  stepId: StepId,
  checkpointId: string,
  reason: string,
): { ok: false; reason_code: string } {
  run.rollback_hold = { reason_code: reason, step_id: stepId, checkpoint_id: checkpointId }
  appendEvent(cfg, run, 'warn', `回退对账未通过（${reason}）`, stepId)
  saveRun(cfg, run)
  return { ok: false, reason_code: reason }
}

/**
 * 验收不通过时回到指定步骤的锚点。
 * 只认已经记下的步骤编号。对账不一致、已部署但没有快照时保持挂起，不往下跑。
 */
export async function rollbackToCheckpoint(
  cfg: PipelineConfig,
  epic: Epic,
  run: Run,
  target: StepId,
): Promise<{ ok: boolean; reason_code: string }> {
  if (run.status === 'succeeded' || run.status === 'failed' || run.status === 'cancelled') {
    return { ok: false, reason_code: 'ACCEPTANCE_CLOSED' }
  }
  if (run.status === 'frozen' && epic.artifacts.ticket?.reason_code === ACCEPTANCE_REPEAT_REJECT) {
    return { ok: false, reason_code: ACCEPTANCE_REPEAT_REJECT }
  }
  if (run.status === 'needs_human_review') {
    return { ok: false, reason_code: epic.artifacts.ticket?.reason_code || FIX_ROUNDS_EXHAUSTED }
  }
  if (run.status !== 'waiting_acceptance') {
    return { ok: false, reason_code: 'ACCEPTANCE_NOT_OPEN' }
  }
  const repeat = stopRepeatAcceptance(cfg, epic, run, target)
  if (repeat) return { ok: false, reason_code: repeat }
  if (!STEP_IDS.includes(target)) return { ok: false, reason_code: 'CHECKPOINT_STEP_INVALID' }
  const checkpointId = run.checkpoints?.[target] || ''
  const checkpoint = checkpointId ? loadStepCheckpoint(cfg.dataRoot, checkpointId) : null
  if (!checkpoint || checkpoint.step_id !== target) {
    return { ok: false, reason_code: 'CHECKPOINT_MISSING' }
  }
  if (checkpoint.data_policy === 'manual_only') {
    return holdRollback(cfg, run, target, checkpoint.checkpoint_id, 'DATA_POLICY_MANUAL_ONLY')
  }

  const deployBlock = deployRollbackBlock(epic.artifacts.deploy)
  if (deployBlock) {
    recordRollbackUnavailable(cfg, run, epic, deployBlock)
    return holdRollback(cfg, run, target, checkpoint.checkpoint_id, deployBlock)
  }

  // down 脚本与部署回切必须在恢复文件之前执行：恢复会删掉基线外新增文件，
  // 可能清掉 scripts/*.sql；外部回切也应在工作区仍是「已部署」形态时调用。
  const down = await executeDownMigration(cfg, epic, checkpoint)
  if (!down.ok) {
    recordRollbackUnavailable(cfg, run, epic, down.reason_code)
    return holdRollback(cfg, run, target, checkpoint.checkpoint_id, down.reason_code)
  }
  if (down.reason_code === 'DOWN_COMMAND_UNSET') {
    appendEvent(
      cfg,
      run,
      'warn',
      '已登记 down 脚本但未配置 deploy.downCommand，仅恢复代码（DOWN_COMMAND_UNSET）',
      target,
    )
  } else if (down.executed) {
    appendEvent(cfg, run, 'status', `已执行 down 脚本 ${checkpoint.down_migration_id}`, target)
  }

  const deployRollback = await executeDeployRollback(cfg, epic)
  if (deployRollback) {
    recordRollbackUnavailable(cfg, run, epic, deployRollback)
    return holdRollback(cfg, run, target, checkpoint.checkpoint_id, deployRollback)
  }

  const made = epic.artifacts.commit
  let revertedSha = ''
  if (made?.sha && !made.soft_skip && made.sha !== checkpoint.commit_sha) {
    const reverted = await revertRecordedCommit(epic.workspace, made.sha)
    if (reverted) return holdRollback(cfg, run, target, checkpoint.checkpoint_id, reverted)
    revertedSha = made.sha
  }

  const restored = await restoreScope(epic.workspace, checkpoint.scope_baseline, {
    dataRoot: cfg.dataRoot,
    checkpointId: checkpoint.checkpoint_id,
  })
  const drift = baselineDrift(epic.workspace, checkpoint.scope_baseline)
  if (restored.mismatched.length > 0 || drift.length > 0) {
    if (revertedSha) await undoRevertCommit(epic.workspace, revertedSha)
    return holdRollback(cfg, run, target, checkpoint.checkpoint_id, 'FINGERPRINT_MISMATCH')
  }

  notePrRollback(epic.artifacts.pr, target)
  const acceptance = epic.artifacts.acceptance
  if (acceptance) {
    acceptance.verdict = 'pending'
    acceptance.accepted_by = ''
    acceptance.accepted_at = ''
    for (const item of acceptance.ac_items) {
      item.checked = false
      item.checked_by = ''
      item.at = ''
    }
  }
  run.rollback_hold = undefined
  run.acceptance_rejects = (run.acceptance_rejects || 0) + 1
  run.current_step = target
  run.status = 'paused'
  run.error = ''
  run.ended_at = ''
  const from = STEP_IDS.indexOf(target)
  const throughIds = STEP_IDS.filter((_, i) => i >= from)
  const reason = `验收不通过，回退到第 ${target} 步`
  markStepsRewoundToCode(run, {
    reason,
    mustFix: [reason],
    source: target,
    throughIds,
    focusId: target,
  })
  recordAcceptanceReject(cfg, run, epic)
  appendEvent(cfg, run, 'warn', reason, target)
  saveEpic(cfg, epic)
  saveRun(cfg, run)
  return { ok: true, reason_code: '' }
}

/** 先把挂起和凭证写盘，再发卡。发卡超时或失败不改挂起状态。 */
export async function commitGateSuspend(
  cfg: PipelineConfig,
  epic: Epic,
  run: Run,
  stepId: StepId,
  gate: { gate_id: string; level: string; artifact_hash: string },
  sender?: ReviewCardSender | null,
  cardTimeoutMs = 8_000,
): Promise<void> {
  const timeout = cfg.gates[gate.gate_id as keyof typeof cfg.gates]?.timeout_ms
  issueApprovalNonce(run, timeout ? { ttlMs: timeout } : undefined)
  appendEvent(
    cfg,
    run,
    'warn',
    `门禁 ${gate.gate_id} 挂起（${gate.level}），产物 ${gate.artifact_hash.slice(0, 8)}`,
    stepId,
  )
  saveRun(cfg, run)
  const review = await notifyGateReview(epic, run, sender, cardTimeoutMs)
  appendEvent(cfg, run, 'warn', `审核卡片 ${review.status}`, stepId)
  saveRun(cfg, run)
}

interface ActiveEntry {
  controller: AbortController
  run: Run
  promise: Promise<void>
}

const active = new Map<string, ActiveEntry>()

export function isRunActive(runId: string): boolean {
  return active.has(runId)
}

export interface CreateRunInput {
  cfg: PipelineConfig
  workspace: string
  message: string
  sessionId: string
  mode?: 'auto' | 'manual'
  startStep?: StepId
  images?: string[]
}

export function createRun(input: CreateRunInput): { run: Run; epic: Epic } {
  const { cfg, workspace, message } = input
  const now = nowIso()
  const epic: Epic = {
    id: newId('epic'),
    workspace,
    raw_intake: {
      text: '',
      chars: 0,
      images: Array.isArray(input.images) ? input.images.slice(0, 8) : [],
      one_liner: '',
      source: 'text',
    },
    artifacts: {},
    created_at: now,
    updated_at: now,
  }
  const steps = STEP_IDS.map((id) => ({
    step_id: id,
    skill: STEP_SKILLS[id],
    title: STEP_TITLES[id],
    status: 'pending' as const,
    summary: '',
    detail: '',
    attempts: 0,
    started_at: '',
    ended_at: '',
    evidence: {},
  }))
  const startStep = input.startStep || '1'
  const run: Run = {
    id: newId('run'),
    epic_id: epic.id,
    session_id: input.sessionId,
    workspace,
    status: 'queued',
    current_step: startStep,
    steps,
    events: [],
    fix_round: 0,
    max_fix_rounds: Math.max(0, cfg.maxFixRounds),
    cancel_requested: false,
    pause_requested: false,
    mode: input.mode || 'auto',
    message: String(message || ''),
    created_at: now,
    updated_at: now,
    started_at: '',
    ended_at: '',
    error: '',
  }
  saveEpic(cfg, epic)
  saveRun(cfg, run)
  return { run, epic }
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((r) => setTimeout(r, ms))
}

/**
 * 写码阶段的交付动作只拒绝、不执行。拒绝写入哈希链，消息只留原因码，不留命令文本。
 * 第 8/9/10 步调用时当前步骤已不是第 5 步，原有提交、开 PR、部署继续放行。
 */
export function guardDelivery(cfg: PipelineConfig, run: Run, action: DeliveryAction): DeliveryDecision {
  const frozen = run.status === 'frozen'
  const decision = authorizeDelivery(action, run.current_step, frozen)
  if (decision.ok) return decision
  const where = decision.reason_code === FROZEN_READONLY ? '冻结' : '写码阶段'
  appendEvent(
    cfg,
    run,
    'error',
    `${where}拒绝 ${action}（${decision.reason_code}）`,
    run.current_step === '5' ? '5' : undefined,
  )
  saveRun(cfg, run)
  return decision
}

function stepContext(
  ctx: PipelineCtx,
  cfg: PipelineConfig,
  epic: Epic,
  run: Run,
  signal: AbortSignal,
): StepContext {
  return {
    ctx,
    cfg,
    epic,
    run,
    signal,
    log: (message: string) => {
      appendEvent(cfg, run, 'log', message, run.current_step)
      saveRun(cfg, run)
    },
    note: (kind, message) => {
      appendEvent(cfg, run, kind, message, run.current_step)
    },
    live: (patch) => {
      setPipelineLive(run.id, run.current_step, patch)
    },
    save: () => saveEpic(cfg, epic),
    guardDelivery: (action) => guardDelivery(cfg, run, action),
  }
}

function mandateFrom(result: StepResult, stepId: StepId): string[] {
  const items: string[] = [result.summary]
  for (const line of String(result.detail || '').split(/\r?\n/)) {
    const s = line.replace(/^#+\s*/, '').replace(/^\d+\.\s*/, '').trim()
    if (!s) continue
    if (s.length > 300) {
      items.push(s.slice(0, 300))
    } else {
      items.push(s)
    }
  }
  const blockers = result.evidence?.blockers
  if (Array.isArray(blockers)) {
    for (const b of blockers) items.push(String(b))
  }
  const failed = result.evidence?.failed
  if (Array.isArray(failed)) {
    for (const f of failed) items.push(`修复失败的验证：${String(f)}`)
  }
  return [...new Set(items.filter(Boolean))].slice(0, 12).map((s) => `（第 ${stepId} 步）${s}`)
}

function stepMaterialized(step: StepState): boolean {
  if ((step.attempts || 0) > 0) return true
  if (step.started_at || step.ended_at) return true
  return step.status !== 'pending'
}

function newPendingStep(
  id: StepId,
  opts: {
    reason: string
    mustFix: string[]
    source: StepId | string
    focusId: StepId
    fixRound: number
  },
): StepState {
  const focus = id === opts.focusId
  return {
    step_id: id,
    skill: STEP_SKILLS[id],
    title: STEP_TITLES[id],
    status: 'pending',
    summary: focus
      ? opts.reason
      : `第 ${opts.fixRound} 轮待执行（打回来自第 ${opts.source} 步）`,
    detail: focus ? opts.mustFix.slice(0, 8).join('\n') : opts.reason,
    attempts: 0,
    started_at: '',
    ended_at: '',
    evidence: {
      appended_for_fix: true,
      fix_round: opts.fixRound,
      rewind_source: opts.source,
      ...(focus ? { must_fix: opts.mustFix.slice(0, 12) } : {}),
    },
  }
}

/**
 * 打回写码：已执行的节点原样保留，追加新的 5/6/7… 节点继续往后走。
 * 禁止把旧节点改回 pending（会乱时间轴、像「真回到以前」）。
 * 尚未开跑的占位 pending 可就地写成新一轮说明，避免重复空节点。
 */
function markStepsRewoundToCode(
  run: Run,
  opts: {
    reason: string
    mustFix: string[]
    source: StepId | string
    throughIds: StepId[]
    /** 写明回退原因的那一步（打回写码固定为 5） */
    focusId: StepId
  },
): void {
  const { reason, mustFix, source, throughIds, focusId } = opts
  const fixRound = Math.max(1, run.fix_round || 1)
  for (const id of throughIds) {
    const latest = latestStep(run, id)
    if (latest && stepMaterialized(latest)) {
      run.steps.push(
        newPendingStep(id, { reason, mustFix, source, focusId, fixRound }),
      )
      continue
    }
    if (latest) {
      const focus = id === focusId
      latest.status = 'pending'
      latest.summary = focus
        ? reason
        : `第 ${fixRound} 轮待执行（打回来自第 ${source} 步）`
      latest.detail = focus ? mustFix.slice(0, 8).join('\n') : reason
      latest.evidence = {
        ...(latest.evidence && typeof latest.evidence === 'object' ? latest.evidence : {}),
        appended_for_fix: true,
        fix_round: fixRound,
        rewind_source: source,
        ...(focus ? { must_fix: mustFix.slice(0, 12) } : {}),
      }
      latest.started_at = ''
      latest.ended_at = ''
      continue
    }
    run.steps.push(newPendingStep(id, { reason, mustFix, source, focusId, fixRound }))
  }
}

/** 可修失败：回到写码续跑。第 5 步失败只挂写码节点；6/7/8 失败才预挂后续重验链。 */
export function resetForFixRound(cfg: PipelineConfig, epic: Epic, run: Run, stepId: StepId, result: StepResult): void {
  run.fix_round += 1
  const mustFix = mandateFrom(result, stepId)
  const tried = [...(run.tried_fixes || [])]
  for (const line of mustFix) {
    if (!tried.includes(line)) tried.push(line)
  }
  run.tried_fixes = tried.slice(-24)
  epic.artifacts.implement_fix_mandate = {
    round: run.fix_round,
    must_fix: mustFix,
    source: stepId,
  }
  delete epic.artifacts.implement
  delete epic.artifacts.validate
  delete epic.artifacts.review
  delete epic.artifacts.batch_review
  delete epic.artifacts.ci
  delete epic.artifacts.commit
  delete epic.artifacts.pr
  delete epic.artifacts.deploy

  const reason = `第 ${run.fix_round}/${run.max_fix_rounds} 轮打回写码（来源第 ${stepId} 步）：${result.summary}`
  if (stepId === '5') {
    // 写码本身失败：就地续跑同一第 5 节点，禁止再挂一个新的「第 5 步」
    const latest = latestStep(run, '5')
    if (latest) {
      latest.status = 'pending'
      latest.summary = reason
      latest.detail = mustFix.slice(0, 8).join('\n')
      latest.started_at = ''
      latest.ended_at = ''
      latest.evidence = {
        ...(latest.evidence && typeof latest.evidence === 'object' ? latest.evidence : {}),
        fix_round: run.fix_round,
        rewind_source: '5',
        rewind_inplace: true,
        must_fix: mustFix.slice(0, 12),
      }
    } else {
      markStepsRewoundToCode(run, {
        reason,
        mustFix,
        source: '5',
        throughIds: ['5'],
        focusId: '5',
      })
    }
  } else {
    // 6/7/8 失败：追加新的 5→重验链（旧通过节点保留）
    markStepsRewoundToCode(run, {
      reason,
      mustFix,
      source: stepId,
      throughIds: ['5', '6', '7', '8'],
      focusId: '5',
    })
  }
  run.current_step = '5'
  run.status = 'running'
  run.current_gate = undefined
  run.pending_gate = undefined
  saveEpic(cfg, epic)
  saveRun(cfg, run)
}

function reviewComments(result: StepResult): string[] {
  const raw = result.evidence?.comments
  if (!Array.isArray(raw)) return []
  return raw.map((item) => String(item || '').trim()).filter(Boolean).slice(0, 12)
}

/**
 * PR 评审要求修改时回到第 5 步，把意见交给写码，再从第 6 步重跑。
 * 清掉上一轮写码账本，避免第 5 步继续等旧任务。保留已有 PR。满 3 次转工单。
 * 不消耗写码打回轮次，也不把已结束的任务改掉。
 */
export function applyPrReviewResult(
  cfg: PipelineConfig,
  epic: Epic,
  run: Run,
  result: StepResult,
): 'rewind' | 'ticket' | 'closed' | 'none' {
  if (result.evidence?.reason_code !== PR_REVIEW_CHANGES_REQUESTED) return 'none'
  if (
    run.status === 'succeeded' ||
    run.status === 'failed' ||
    run.status === 'cancelled' ||
    run.status === 'frozen' ||
    run.status === 'needs_human_review'
  ) {
    return 'closed'
  }
  const comments = reviewComments(result)
  if ((run.pr_review_rounds || 0) >= PR_REVIEW_ROUND_CAP) {
    settlePrReviewCap(cfg, epic, run, comments)
    return 'ticket'
  }
  run.pr_review_rounds = (run.pr_review_rounds || 0) + 1
  const mustFix = comments.length ? comments : ['按 PR 评审意见修改代码，再从第 6 步验证']
  epic.artifacts.implement_fix_mandate = {
    round: run.pr_review_rounds,
    must_fix: mustFix,
    source: '9',
  }
  delete epic.artifacts.implement
  delete epic.artifacts.validate
  delete epic.artifacts.review
  delete epic.artifacts.ci
  delete epic.artifacts.batch_review
  const reason = `PR 评审要求修改（第 ${run.pr_review_rounds} 轮）：回到写码`
  markStepsRewoundToCode(run, {
    reason,
    mustFix,
    source: '9',
    throughIds: ['5', '6', '7', '8', '9', '10', '11'],
    focusId: '5',
  })
  run.current_step = '5'
  run.status = 'running'
  run.error = ''
  run.ended_at = ''
  saveEpic(cfg, epic)
  saveRun(cfg, run)
  return 'rewind'
}

/**
 * 审码高危回到第 5 步，把条目上下文交给写码，再重新验证和审码。
 * 与打回共用 3 轮上限。满 3 轮转人工，不进入提交。已结束的任务不改。
 */
export function applyHighRiskRewind(
  cfg: PipelineConfig,
  epic: Epic,
  run: Run,
  stepId: StepId,
  result: StepResult,
): 'rewind' | 'ticket' | 'closed' | 'none' {
  if (result.status !== 'fail' || result.fatal) return 'none'
  if (result.evidence?.reason_code !== REVIEW_HIGH_RISK) return 'none'
  if (
    run.status === 'succeeded' ||
    run.status === 'failed' ||
    run.status === 'cancelled' ||
    run.status === 'frozen' ||
    run.status === 'needs_human_review'
  ) {
    return 'closed'
  }
  if (settleFixCap(cfg, epic, run, stepId, result.summary)) return 'ticket'
  resetForFixRound(cfg, epic, run, stepId, result)
  return 'rewind'
}

const CLOSED_STATUS = new Set(['succeeded', 'failed', 'cancelled', 'frozen'])

/**
 * 把进行中的任务停成暂停。已结束的任务不动。
 * 当前步若还在跑，退回 pending，继续时重跑这一步。
 * 写码进行中则丢掉这份 Job 引用，避免继续时去等一个已经被停掉的任务。
 */
export function applyPauseInterrupt(cfg: PipelineConfig, epic: Epic, run: Run, stepId: StepId): boolean {
  if (!run.pause_requested) return false
  if (CLOSED_STATUS.has(run.status)) {
    run.pause_requested = false
    return false
  }
  run.pause_requested = false
  run.status = 'paused'
  run.error = ''
  run.ended_at = ''
  const step = latestStep(run, stepId)
  if (step && step.status === 'running') {
    step.status = 'pending'
    step.ended_at = ''
  }
  const impl = epic.artifacts.implement
  if (stepId === '5' && impl?.job_id && impl.gate?.class === 'running') {
    delete epic.artifacts.implement
    saveEpic(cfg, epic)
  }
  clearPipelineLive(run.id)
  appendEvent(cfg, run, 'warn', '已暂停。进行中的写码已停止，已改文件保留。点「继续」从当前步重跑。', stepId)
  saveRun(cfg, run)
  return true
}

/** 请求暂停。正在执行时打断当前步；没在本进程跑时直接落成暂停。已结束的任务拒绝。 */
export function requestPause(cfg: PipelineConfig, epic: Epic, run: Run): 'paused' | 'already' | 'rejected' {
  const entry = active.get(run.id)
  const live = entry?.run || run
  if (CLOSED_STATUS.has(live.status)) return 'rejected'
  if (live.status === 'paused' && !live.pause_requested) return 'already'
  if (live.status !== 'running' && live.status !== 'queued') return 'rejected'
  live.pause_requested = true
  if (run !== live) run.pause_requested = true
  saveRun(cfg, live)
  if (entry) {
    entry.controller.abort()
    return 'paused'
  }
  const stepId = live.current_step
  const current = live.steps.find((item) => item.step_id === stepId)
  if (current && (current.status === 'pass' || current.status === 'skipped')) {
    const index = STEP_IDS.indexOf(stepId)
    const next = STEP_IDS[index + 1]
    if (next) live.current_step = next
  }
  applyPauseInterrupt(cfg, epic, live, live.current_step)
  return 'paused'
}

/** 开关关闭时，只把进行中的任务停在暂停。已完成、已失败、已取消和等人处理的状态不动。 */
export function pauseIfComposerSwitchOff(cfg: PipelineConfig, run: Run, root = defaultDataRoot()): boolean {
  if (readComposerSwitch(root)) return false
  const status: string = run.status
  if (status !== 'running' && status !== 'queued') return false
  clearPipelineLive(run.id)
  run.status = 'paused'
  run.error = ''
  appendEvent(cfg, run, 'warn', '输入栏「一体化」开关已关闭，本步未开始（SWITCH_OFF）', run.current_step)
  saveRun(cfg, run)
  return true
}

async function executeRun(
  ctx: PipelineCtx,
  cfg: PipelineConfig,
  epic: Epic,
  run: Run,
  signal: AbortSignal,
): Promise<void> {
  if (run.status === 'frozen' || run.status === 'needs_human_review') return
  run.status = 'running'
  if (!run.started_at) run.started_at = nowIso()
  run.error = ''
  clearPipelineLive(run.id)
  saveRun(cfg, run)

  for (;;) {
    const startIndex = STEP_IDS.indexOf(run.current_step)
    for (let i = Math.max(0, startIndex); i < STEPS.length; i += 1) {
      if (run.pause_requested) {
        const nextId = STEPS[i].id
        const current = latestStep(run, run.current_step)
        if (
          current &&
          (current.status === 'pass' || current.status === 'skipped') &&
          current.step_id !== nextId
        ) {
          run.current_step = nextId
        }
        applyPauseInterrupt(cfg, epic, run, run.current_step)
        return
      }
      if (signal.aborted || run.cancel_requested) {
        clearPipelineLive(run.id)
        run.status = 'cancelled'
        run.error = '已取消'
        run.ended_at = nowIso()
        appendEvent(cfg, run, 'warn', '任务已取消', run.current_step)
        saveRun(cfg, run)
        throw new Error('已取消')
      }

      const chain = verifyChain(cfg.dataRoot, run.id)
      if (!chain.ok) {
        await fuseIfAuditBroken(cfg, epic, run)
        return
      }
      if (pauseIfComposerSwitchOff(cfg, run)) return

      const def = STEPS[i]
      const stepId = def.id
      run.current_step = stepId
      run.status = 'running'

      const beforeGate = applyGateBeforeStep(cfg, epic, run, stepId)
      if (beforeGate.effect === 'suspend' && beforeGate.gate_id) {
        await commitGateSuspend(cfg, epic, run, stepId, {
          gate_id: beforeGate.gate_id,
          level: beforeGate.level,
          artifact_hash: beforeGate.artifact_hash,
        })
        return
      }
      if (beforeGate.effect === 'block') {
        appendEvent(cfg, run, 'error', `任务失败：${run.error}`, stepId)
        recordRunTerminal(cfg, run, epic)
        saveRun(cfg, run)
        return
      }
      if (beforeGate.effect === 'continue' && beforeGate.gate_id) {
        appendEvent(
          cfg,
          run,
          'step',
          `门禁 ${beforeGate.gate_id} 自动通过（EVT_GATE_AUTO_PASS，${beforeGate.level}）`,
          stepId,
        )
        saveRun(cfg, run)
      }

      const attempts = (latestStep(run, stepId)?.attempts || 0) + 1
      clearPipelineLive(run.id)
      markStep(run, stepId, {
        status: 'running',
        started_at: nowIso(),
        ended_at: '',
        attempts,
      })
      appendEvent(cfg, run, 'step', `▶ 第 ${stepId} 步 ${def.title}`, stepId)
      saveRun(cfg, run)

      let result: StepResult
      try {
        result = await withDeliveryStep(
          stepId,
          () => def.run(stepContext(ctx, cfg, epic, run, signal)),
          (action) => {
            const decision = guardDelivery(cfg, run, action)
            if (!decision.ok) {
              recordPolicyDenied(cfg, run, epic, decision.reason_code)
            }
          },
        )
      } catch (err) {
        clearPipelineLive(run.id)
        if (run.pause_requested && applyPauseInterrupt(cfg, epic, run, stepId)) return
        if (signal.aborted || run.cancel_requested) {
          run.status = 'cancelled'
          run.error = '已取消'
          run.ended_at = nowIso()
          markStep(run, stepId, { status: 'cancelled', ended_at: nowIso() })
          appendEvent(cfg, run, 'warn', '任务已取消', stepId)
          saveRun(cfg, run)
          throw new Error('已取消')
        }
        result = {
          status: 'fail',
          summary: `步骤异常：${String(err).slice(0, 400)}`,
          detail: String((err as Error)?.stack || err).slice(0, 4000),
          fatal: false,
          evidence: {},
        }
      }

      clearPipelineLive(run.id)
      markStep(run, stepId, {
        status: result.status,
        summary: result.summary,
        detail: result.detail || '',
        ended_at: nowIso(),
        evidence: result.evidence || {},
      })
      appendEvent(
        cfg,
        run,
        result.status === 'fail' ? 'error' : result.status === 'waiting_hitl' || result.status === 'waiting_acceptance' ? 'warn' : 'step',
        `${result.status === 'pass' ? '✓' : result.status === 'skipped' ? '↷' : result.status === 'waiting_hitl' || result.status === 'waiting_acceptance' ? '⏸' : '✗'} 第 ${stepId} 步 ${def.title}：${result.summary}`,
        stepId,
      )
      saveRun(cfg, run)

      if (holdIfReviewUnavailable(run, result)) {
        appendEvent(cfg, run, 'warn', `第 ${stepId} 步转人工：${result.summary}`, stepId)
        saveRun(cfg, run)
        return
      }

      const reviewLoop = applyPrReviewResult(cfg, epic, run, result)
      if (reviewLoop === 'ticket' || reviewLoop === 'closed') {
        appendEvent(cfg, run, 'warn', `PR 评审修改已停：${result.summary}`, stepId)
        saveRun(cfg, run)
        return
      }
      if (reviewLoop === 'rewind') {
        appendEvent(
          cfg,
          run,
          'warn',
          `第 ${run.pr_review_rounds} 轮 PR 评审修改，回到第 5 步：${result.summary}`,
          stepId,
        )
        saveRun(cfg, run)
        break
      }

      if (holdIfValidationUnverified(run, result)) {
        appendEvent(cfg, run, 'warn', `第 ${stepId} 步等待验证豁免：${result.summary}`, stepId)
        saveRun(cfg, run)
        return
      }

      if (result.status === 'pass' || result.status === 'skipped') {
        if (stepId === '5' && result.status === 'pass') {
          const impl = epic.artifacts.implement
          const usage = impl?.usage
          const written = appendCursorQuotaRow({
            jobId: impl?.job_id || '',
            runId: run.id,
            model: usage?.model,
            promptTokens: usage?.prompt_tokens,
            completionTokens: usage?.completion_tokens,
            cacheReadTokens: usage?.cache_read_tokens,
            cacheWriteTokens: usage?.cache_write_tokens,
            totalTokens: usage?.total_tokens,
          })
          if (written.ok && !written.skipped) {
            appendEvent(cfg, run, 'status', '写码用量已记入配额账本', stepId)
          }
        }
        try {
          const paths = [
            ...Object.keys(epic.artifacts.scope_baseline?.paths || {}),
            ...(epic.artifacts.implement?.changed_files || []),
          ]
          await captureStepCheckpoint(cfg.dataRoot, epic.workspace, run, stepId, paths, cfg.downMigrations)
        } catch {
          appendEvent(cfg, run, 'warn', '检查点未记下（CHECKPOINT_CAPTURE_FAILED）', stepId)
        }
        const gate = applyGateAfterStep(cfg, epic, run, stepId)
        if (gate.effect === 'suspend' && gate.gate_id) {
          await commitGateSuspend(cfg, epic, run, stepId, {
            gate_id: gate.gate_id,
            level: gate.level,
            artifact_hash: gate.artifact_hash,
          })
          return
        }
        if (gate.effect === 'block') {
          appendEvent(cfg, run, 'error', `任务失败：${run.error}`, stepId)
          recordRunTerminal(cfg, run, epic)
          saveRun(cfg, run)
          return
        }
        if (gate.effect === 'continue' && gate.gate_id) {
          appendEvent(
            cfg,
            run,
            'step',
            `门禁 ${gate.gate_id} 自动通过（EVT_GATE_AUTO_PASS，${gate.level}）`,
            stepId,
          )
          saveRun(cfg, run)
        }
        run.infra_retries = 0
        await sleep(cfg.stepPaceMs)
        continue
      }

      // 网络抖动/服务未就绪属于环境问题，重试同一步，不消耗打回轮次。
      if (result.retryable === 'infra' && !result.fatal) {
        const used = run.infra_retries || 0
        const cap = 2
        if (used < cap) {
          run.infra_retries = used + 1
          const stepState = latestStep(run, stepId)
          if (stepState) {
            stepState.status = 'pending'
            stepState.summary = ''
            stepState.detail = ''
            stepState.evidence = {}
            stepState.started_at = ''
            stepState.ended_at = ''
          }
          run.status = 'running'
          appendEvent(
            cfg,
            run,
            'warn',
            `第 ${stepId} 步基础设施异常，重试 ${used + 1}/${cap}：${result.summary}`,
            stepId,
          )
          saveRun(cfg, run)
          await sleep(1500)
          i -= 1
          continue
        }
        appendEvent(cfg, run, 'warn', `第 ${stepId} 步基础设施重试已达上限`, stepId)
      }

      if (result.status === 'waiting_hitl') {
        run.status = 'waiting_hitl'
        saveRun(cfg, run)
        return
      }

      if (result.status === 'waiting_acceptance') {
        run.status = 'waiting_acceptance'
        saveRun(cfg, run)
        return
      }

      const highLoop = applyHighRiskRewind(cfg, epic, run, stepId, result)
      if (highLoop === 'ticket' || highLoop === 'closed') {
        appendEvent(cfg, run, 'warn', `审码高危已停：${result.summary}`, stepId)
        saveRun(cfg, run)
        return
      }
      if (highLoop === 'rewind') {
        appendEvent(
          cfg,
          run,
          'warn',
          `第 ${run.fix_round}/${run.max_fix_rounds} 轮审码高危，回到写码：${result.summary}`,
          stepId,
        )
        saveRun(cfg, run)
        break
      }

      if (result.fatal || !FIXABLE.has(stepId)) {
        run.status = 'failed'
        run.error = result.summary
        run.ended_at = nowIso()
        appendEvent(cfg, run, 'error', `任务失败：${result.summary}`, stepId)
        recordRunTerminal(cfg, run, epic)
        saveRun(cfg, run)
        return
      }

      if (settleFixCap(cfg, epic, run, stepId, result.summary)) return

      resetForFixRound(cfg, epic, run, stepId, result)
      appendEvent(
        cfg,
        run,
        'warn',
        `第 ${run.fix_round} 轮打回写码（来源第 ${stepId} 步）：${result.summary}`,
        stepId,
      )
      saveRun(cfg, run)
      break
    }

    if (run.status !== 'running') return
  }

  if (promoteIfAccepted(run)) {
    appendEvent(cfg, run, 'status', '验收通过，流水线完成', '11')
    recordRunTerminal(cfg, run, epic)
    saveRun(cfg, run)
  }
}

export function startRunInBackground(
  ctx: PipelineCtx,
  cfg: PipelineConfig,
  epic: Epic,
  run: Run,
): void {
  if (active.has(run.id)) return
  const controller = new AbortController()
  const entry: ActiveEntry = {
    controller,
    run,
    promise: Promise.resolve(),
  }
  entry.promise = executeRun(ctx, cfg, epic, run, controller.signal)
    .catch((err) => {
      clearPipelineLive(run.id)
      if (run.status === 'running' || run.status === 'queued') {
        run.status = 'failed'
        run.error = String(err).slice(0, 400)
        run.ended_at = nowIso()
        appendEvent(cfg, run, 'error', run.error, run.current_step)
        saveRun(cfg, run)
      }
    })
    .finally(() => {
      active.delete(run.id)
      releaseRunLock(run.id)
    })
  active.set(run.id, entry)
}

/** 取消并等待后台协程真正退出；超时返回 false。 */
export async function stopRun(
  cfg: PipelineConfig,
  run: Run,
  timeoutMs = 8_000,
): Promise<boolean> {
  const entry = active.get(run.id)
  if (!entry) {
    cancelRun(cfg, run)
    return true
  }
  cancelRun(cfg, run)
  return Promise.race([
    entry.promise.then(() => true),
    sleep(Math.max(0, timeoutMs)).then(() => false),
  ])
}

export function cancelRun(cfg: PipelineConfig, run: Run): void {
  clearPipelineLive(run.id)
  run.cancel_requested = true
  const entry = active.get(run.id)
  if (entry) {
    entry.run.cancel_requested = true
    entry.controller.abort()
  } else if (
    [
      'queued',
      'running',
      'paused',
      'waiting_hitl',
      'waiting_gate',
      'waiting_acceptance',
      'needs_human_review',
    ].includes(run.status)
  ) {
    run.status = 'cancelled'
    run.ended_at = nowIso()
    run.error = '已取消'
    appendEvent(cfg, run, 'warn', '任务已取消', run.current_step)
  }
  saveRun(cfg, run)
}
