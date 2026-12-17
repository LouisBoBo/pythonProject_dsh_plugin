/** 第 11 步：验收。第 10 步通过后停在这里，AC 未全勾不能写完成。 */

import { readAcceptanceHardGates } from '../acceptanceGates.js'
import { artifactHash } from '../gate.js'
import { nowIso } from '../store.js'
import type { AcceptanceRecord, Epic, Run, StepContext, StepResult } from '../types.js'

export const AC_NOT_ALL_CHECKED = 'AC_NOT_ALL_CHECKED'
export const AC_SPEC_CHANGED = 'AC_SPEC_CHANGED'
export const ACCEPTANCE_CI_NOT_GREEN = 'CI_NOT_GREEN'
export const ACCEPTANCE_CHECKPOINT_INCOMPLETE = 'CHECKPOINT_INCOMPLETE'

export interface AcceptanceDecision {
  ok: boolean
  reason_code: string
}

function doneList(epic: Epic): string[] {
  return (epic.prd?.done || []).map((text) => text.trim()).filter(Boolean)
}

function markStep(run: Run, status: 'waiting_acceptance' | 'pass', summary: string): void {
  const step = run.steps.find((item) => item.step_id === '11')
  if (!step) return
  step.status = status
  step.summary = summary
  if (status === 'pass') step.ended_at = nowIso()
}

/** 只有第 11 步已通过才把任务写成完成。第 10 步 pass 到不了这里。 */
export function promoteIfAccepted(run: Run): boolean {
  const step = run.steps.find((item) => item.step_id === '11')
  if (!step || step.status !== 'pass') return false
  if (run.status === 'succeeded') return true
  if (run.status !== 'running' && run.status !== 'waiting_acceptance') return false
  run.status = 'succeeded'
  run.error = ''
  run.ended_at = nowIso()
  return true
}

export function openAcceptance(epic: Epic, run: Run): AcceptanceDecision {
  if (run.status === 'succeeded' || run.status === 'failed' || run.status === 'cancelled') {
    return { ok: false, reason_code: 'ACCEPTANCE_CLOSED' }
  }
  const done = doneList(epic)
  const hash = artifactHash(done)
  const existing = epic.artifacts.acceptance
  if (existing) {
    if (existing.requirements_hash === hash && existing.verdict === 'accepted') {
      markStep(run, 'pass', `已验收 ${existing.ac_items.length} 项`)
      promoteIfAccepted(run)
      return { ok: true, reason_code: '' }
    }
    run.status = 'waiting_acceptance'
    run.current_step = '11'
    run.error = ''
    run.ended_at = ''
    markStep(
      run,
      'waiting_acceptance',
      `第 1–10 步自动化已完成 · 待人工验收 ${existing.ac_items.length} 项`,
    )
    return { ok: true, reason_code: '' }
  }
  const record: AcceptanceRecord = {
    run_id: run.id,
    requirements_hash: hash,
    ac_items: done.map((text, index) => ({
      id: `ac-${index + 1}`,
      text,
      checked: false,
      checked_by: '',
      at: '',
    })),
    hard_gates: readAcceptanceHardGates(epic, run),
    verdict: 'pending',
    accepted_by: '',
    accepted_at: '',
  }
  epic.artifacts.acceptance = record
  run.status = 'waiting_acceptance'
  run.current_step = '11'
  run.error = ''
  run.ended_at = ''
  markStep(
    run,
    'waiting_acceptance',
    `第 1–10 步自动化已完成 · 待人工验收 ${record.ac_items.length} 项`,
  )
  return { ok: true, reason_code: '' }
}

export function submitAcceptance(epic: Epic, run: Run, checkedIds: string[]): AcceptanceDecision {
  if (run.rollback_hold) return { ok: false, reason_code: 'ROLLBACK_HELD' }
  const record = epic.artifacts.acceptance
  if (run.status !== 'waiting_acceptance' || !record || record.verdict === 'accepted') {
    return { ok: false, reason_code: 'ACCEPTANCE_NOT_OPEN' }
  }
  const current = artifactHash(doneList(epic))
  if (current !== record.requirements_hash) {
    record.hard_gates.spec_unchanged = false
    return { ok: false, reason_code: AC_SPEC_CHANGED }
  }
  if (record.ac_items.length === 0) {
    return { ok: false, reason_code: AC_NOT_ALL_CHECKED }
  }
  const wanted = new Set(checkedIds)
  const now = nowIso()
  for (const item of record.ac_items) {
    const on = wanted.has(item.id)
    item.checked = on
    item.checked_by = on ? 'user' : ''
    item.at = on ? now : ''
  }
  if (record.ac_items.some((item) => !item.checked)) {
    record.verdict = 'pending'
    return { ok: false, reason_code: AC_NOT_ALL_CHECKED }
  }
  record.hard_gates = { ...readAcceptanceHardGates(epic, run), spec_unchanged: true }
  if (!record.hard_gates.validate_all_green) {
    return { ok: false, reason_code: 'VALIDATE_NOT_GREEN' }
  }
  if (!record.hard_gates.review_no_blocker) {
    return { ok: false, reason_code: 'REVIEW_BLOCKED' }
  }
  if (!record.hard_gates.ci_green) {
    return { ok: false, reason_code: ACCEPTANCE_CI_NOT_GREEN }
  }
  if (!record.hard_gates.checkpoint_chain_complete) {
    return { ok: false, reason_code: ACCEPTANCE_CHECKPOINT_INCOMPLETE }
  }
  record.verdict = 'accepted'
  record.accepted_by = 'user'
  record.accepted_at = now
  markStep(run, 'pass', `已验收 ${record.ac_items.length} 项`)
  promoteIfAccepted(run)
  return { ok: true, reason_code: '' }
}

export async function runStep11(sc: StepContext): Promise<StepResult> {
  openAcceptance(sc.epic, sc.run)
  sc.save()
  const items = sc.epic.artifacts.acceptance?.ac_items || []
  return {
    status: 'waiting_acceptance',
    summary: `第 1–10 步自动化已完成 · 待人工验收 ${items.length} 项`,
    detail:
      '部署已结束；本步仅人工勾选验收成果，不代表自动化失败。\n' +
      items.map((item) => `${item.id} ${item.text}`).join('\n'),
    evidence: { count: items.length, automation_done: true },
  }
}
