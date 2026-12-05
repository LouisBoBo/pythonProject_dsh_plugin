/**
 * 开 PR 前的硬条件。只认 CI 结论和审码结构字段。
 * 高危取值与对话写码的本批审码闸相同：critical / high / p0 / blocker / block。
 */

import type { BatchFinding, BatchReviewState, CiState, Epic } from './types.js'

export const CI_NOT_GREEN = 'CI_NOT_GREEN'
export const REVIEW_HIGH_RISK = 'REVIEW_HIGH_RISK'
export const REVIEW_UNAVAILABLE = 'REVIEW_UNAVAILABLE'
export const PR_REVIEW_CHANGES_REQUESTED = 'PR_REVIEW_CHANGES_REQUESTED'

const HIGH_SEV = new Set(['critical', 'high', 'p0', 'blocker', 'block'])
const RED_CI = new Set(['failure', 'cancelled', 'timed_out', 'startup_failure', 'action_required'])
const PENDING_CI = new Set(['queued', 'in_progress', 'waiting', 'pending', 'requested'])

export function reviewHighCount(review: BatchReviewState | undefined): number {
  const findings = Array.isArray(review?.findings) ? review.findings : []
  const fromFindings = findings.filter((row) => HIGH_SEV.has(String(row?.severity || '').trim().toLowerCase())).length
  const field = Number(review?.high_count)
  if (Number.isFinite(field) && field >= 0) return Math.max(field, fromFindings)
  return fromFindings
}

function findingLine(row: BatchFinding): string {
  const file = String(row.file || '').trim() || '未标明文件'
  const line = Number(row.line)
  const loc = Number.isFinite(line) && line > 0 ? `${file}:${line}` : file
  const severity = String(row.severity || '').trim() || 'high'
  const title = String(row.title || '').trim() || '未命名'
  const parts = [`[${severity}] ${loc} ${title}`]
  const description = String(row.description || '').trim()
  const suggestion = String(row.fix_suggestion || '').trim()
  if (description) parts.push(description)
  if (suggestion) parts.push(`改法：${suggestion}`)
  return parts.join(' — ').slice(0, 280)
}

/** 高危条目的可展示上下文。没有高危时返回空，中低危不在这里。 */
export function highFindingLines(review: BatchReviewState | undefined): string[] {
  const count = reviewHighCount(review)
  if (count <= 0) return []
  const findings = Array.isArray(review?.findings) ? review.findings : []
  const tagged = findings.filter((row) => HIGH_SEV.has(String(row?.severity || '').trim().toLowerCase()))
  const rows = (tagged.length > 0 ? tagged : findings).slice(0, 8)
  const lines = rows.map((row) => findingLine(row)).filter(Boolean)
  if (lines.length > 0) return lines
  const summary = String(review?.summary || '').trim()
  return [summary ? `本批审码 high_count=${count}。${summary}`.slice(0, 280) : `本批审码 high_count=${count}，未附带条目`]
}

export function ciConclusionFromRuns(runs: unknown): CiState['conclusion'] {
  if (!Array.isArray(runs) || runs.length === 0) return 'absent'
  let sawSuccess = false
  let sawPending = false
  for (const row of runs) {
    if (!row || typeof row !== 'object') continue
    const item = row as { conclusion?: unknown; status?: unknown }
    const conclusion = String(item.conclusion || '').trim().toLowerCase()
    const status = String(item.status || '').trim().toLowerCase()
    if (RED_CI.has(conclusion)) return 'red'
    if (PENDING_CI.has(status)) sawPending = true
    if (conclusion === 'success') sawSuccess = true
  }
  if (sawPending) return 'pending'
  if (sawSuccess) return 'green'
  return 'absent'
}

/**
 * CI 红、审码不可用、审码高危时返回告警码。
 * 这些情况仍尝试 gh pr create；开不出来只告警，不终止流水线。
 * 缺 CI、进行中、中低危不告警。
 */
export function prCreateBlock(epic: Epic): string {
  if (epic.artifacts.ci?.conclusion === 'red') return CI_NOT_GREEN
  const review = epic.artifacts.batch_review
  if (review?.unavailable) return REVIEW_UNAVAILABLE
  if (reviewHighCount(review) > 0) return REVIEW_HIGH_RISK
  return ''
}
