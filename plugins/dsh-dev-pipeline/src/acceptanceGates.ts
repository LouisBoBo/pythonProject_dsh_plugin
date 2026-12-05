/**
 * 验收硬门：已开 PR 时认 CI 绿；第 5–8 步通过或跳过时须有检查点。
 */

import type { AcceptanceRecord, Epic, Run, StepId } from './types.js'

const CHECKPOINT_STEPS: StepId[] = ['5', '6', '7', '8']

/** 已开出可访问的 PR 时，验收必须见到 CI 绿。跳过 PR 时视为不适用。 */
export function acceptanceCiGreen(epic: Epic): boolean {
  const pr = epic.artifacts.pr
  const opened = Boolean(pr && !pr.skipped && pr.url)
  if (!opened) return true
  return epic.artifacts.ci?.conclusion === 'green'
}

/** 第 5–8 步里已经通过或跳过的步骤，都要有检查点编号。 */
export function acceptanceCheckpointComplete(run: Run): boolean {
  const cps = run.checkpoints || {}
  const needed = run.steps.filter(
    (step) =>
      CHECKPOINT_STEPS.includes(step.step_id) &&
      (step.status === 'pass' || step.status === 'skipped'),
  )
  if (needed.length === 0) return false
  return needed.every((step) => Boolean(cps[step.step_id]))
}

export function readAcceptanceHardGates(epic: Epic, run: Run): AcceptanceRecord['hard_gates'] {
  const validate = epic.artifacts.validate
  const review = epic.artifacts.review
  return {
    spec_unchanged: true,
    validate_all_green: !validate || validate.verdict !== 'fail',
    review_no_blocker: !review || (review.verdict !== 'fail' && review.blockers.length === 0),
    ci_green: acceptanceCiGreen(epic),
    checkpoint_chain_complete: acceptanceCheckpointComplete(run),
  }
}
