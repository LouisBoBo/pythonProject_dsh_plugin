/** 第 9 步：开 PR（GitHub CLI）。 */

import { collectBatchReview } from '../batchReview.js'
import { currentBranch, gitRemote, isGitRepo, runBinary, which } from '../exec.js'
import { POLICY_WRITE_PHASE_FORBIDDEN } from '../policy.js'
import {
  CI_NOT_GREEN,
  ciConclusionFromRuns,
  highFindingLines,
  prCreateBlock,
  PR_REVIEW_CHANGES_REQUESTED,
  REVIEW_HIGH_RISK,
  REVIEW_UNAVAILABLE,
  reviewHighCount,
} from '../prGate.js'
import type { PrState, StepContext, StepResult } from '../types.js'
import { fail, pass, skip } from './helpers.js'

export function buildPrBody(sc: StepContext): string {
  const prd = sc.epic.prd
  const lines: string[] = []
  lines.push(`由 DSH dev-pipeline 自动生成（run ${sc.run.id}）。`)
  lines.push('')
  lines.push('## change_id')
  lines.push(sc.run.id)
  lines.push('')
  lines.push('## 需求')
  lines.push(prd?.what || sc.run.message)
  lines.push('')
  if (prd?.how) {
    lines.push('## 实现')
    lines.push(prd.how)
    lines.push('')
  }
  lines.push('## 验收标准')
  const done = prd?.done || []
  if (done.length === 0) lines.push('- 未记录')
  else for (const item of done) lines.push(`- ${item}`)
  lines.push('')
  const impact = [
    ...(sc.epic.artifacts.implement?.changed_files || []),
    ...(sc.epic.plan?.paths || []),
  ].filter((item, index, all) => item && all.indexOf(item) === index)
  lines.push('## 影响面')
  lines.push(impact.length ? impact.join('、') : '未记录')
  lines.push('')
  lines.push('## 测试报告')
  lines.push(sc.epic.artifacts.validate?.summary || '未记录')
  lines.push('')
  const checkpoint = Object.values(sc.run.checkpoints || {}).filter(Boolean).at(-1) || ''
  lines.push('## 回滚方案')
  lines.push(checkpoint ? `回退检查点 ${checkpoint}。本步不执行回退。` : '未记录可执行回滚。本步不执行回退。')
  const review = sc.epic.artifacts.review
  if (review) {
    lines.push('')
    lines.push('## 复核')
    lines.push(review.summary)
  }
  return lines.join('\n').slice(0, 6000)
}

/** 只认 reviewDecision。正文里出现同样的词不算要求修改。 */
export function prReviewRequested(raw: unknown): string[] | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const decision = String((raw as { reviewDecision?: unknown }).reviewDecision || '').trim()
  if (decision !== 'CHANGES_REQUESTED') return null
  const reviews = (raw as { reviews?: unknown }).reviews
  const comments: string[] = []
  if (Array.isArray(reviews)) {
    for (const row of reviews) {
      if (!row || typeof row !== 'object') continue
      const state = String((row as { state?: unknown }).state || '').trim()
      if (state !== 'CHANGES_REQUESTED') continue
      const body = String((row as { body?: unknown }).body || '').trim()
      if (body) comments.push(body)
    }
  }
  return comments.slice(0, 12)
}

function reviewRewind(comments: string[]): StepResult {
  return fail('PR 评审要求修改，回到第 5 步按意见改代码', '', {
    evidence: { reason_code: PR_REVIEW_CHANGES_REQUESTED, comments },
  })
}

async function holdIfReviewRequested(sc: StepContext, branch: string): Promise<StepResult | null> {
  const viewed = await runBinary('gh', ['pr', 'view', branch, '--json', 'reviewDecision,reviews'], {
    cwd: sc.epic.workspace,
    timeoutMs: 60_000,
    signal: sc.signal,
  })
  if (viewed.exit_code !== 0) return null
  let raw: unknown
  try {
    raw = JSON.parse(viewed.stdout)
  } catch {
    return null
  }
  const comments = prReviewRequested(raw)
  if (!comments) return null
  return reviewRewind(comments)
}

function prWarningText(code: string): string {
  if (code === CI_NOT_GREEN) return 'CI 未通过'
  if (code === REVIEW_HIGH_RISK) return '审码有高危'
  if (code === REVIEW_UNAVAILABLE) return '审码不可用'
  return code
}

/** 记下告警。PR 不是必须步骤，告警不拒绝创建，也不终止流水线。 */
function notePrWarning(sc: StepContext, code: string): void {
  if (!code) return
  sc.log(`告警：${prWarningText(code)}（${code}）。PR 不是必须步骤，继续尝试开 PR，失败也不拦截后续步骤。`)
}

export async function ensureCi(sc: StepContext, force = false): Promise<void> {
  if (sc.epic.artifacts.ci && !force) return
  const sha = sc.epic.artifacts.commit?.sha || ''
  if (!sha || !which('gh')) {
    sc.epic.artifacts.ci = { conclusion: 'absent', summary: '未取到 CI' }
    sc.save()
    return
  }
  const listed = await runBinary(
    'gh',
    ['run', 'list', '--commit', sha, '--json', 'conclusion,status', '--limit', '20'],
    { cwd: sc.epic.workspace, timeoutMs: 60_000, signal: sc.signal },
  )
  if (listed.exit_code !== 0) {
    sc.epic.artifacts.ci = { conclusion: 'absent', summary: '未取到 CI' }
    sc.save()
    return
  }
  let runs: unknown = []
  try {
    runs = JSON.parse(listed.stdout)
  } catch {
    runs = []
  }
  const conclusion = ciConclusionFromRuns(runs)
  sc.epic.artifacts.ci = {
    conclusion,
    summary: conclusion === 'red' ? 'CI 未通过' : conclusion === 'green' ? 'CI 通过' : 'CI 未形成结论',
  }
  sc.save()
}

async function ensureBatchReview(sc: StepContext): Promise<void> {
  if (sc.epic.artifacts.batch_review && !sc.epic.artifacts.batch_review.unavailable) return
  const files = [
    ...(sc.epic.artifacts.implement?.changed_files || []),
    ...(sc.epic.artifacts.implement?.deleted_files || []),
    ...(sc.epic.artifacts.commit?.files || []),
  ]
  const review = await collectBatchReview(sc.epic.workspace, files)
  sc.epic.artifacts.batch_review = review
  sc.save()
  if (review.summary) sc.log(`本批审码：${review.summary}`)
}

export async function runStep9(sc: StepContext): Promise<StepResult> {
  const prGate = sc.guardDelivery('pr')
  if (!prGate.ok) {
    return fail(`写码阶段拒绝 pr（${prGate.reason_code}）`, prGate.reason_code, {
      fatal: true,
      evidence: { reason_code: prGate.reason_code },
    })
  }

  const ws = sc.epic.workspace
  const skipState = (reason: string): StepResult => {
    const state: PrState = { provider: 'skip', url: '', skipped: true, reason }
    sc.epic.artifacts.pr = state
    sc.save()
    return skip(`跳过开 PR：${reason}`)
  }

  if (sc.cfg.prProvider === 'skip') return skipState('配置 prProvider=skip')
  if (!(await isGitRepo(ws))) return skipState('不是 Git 仓库')

  const remote = await gitRemote(ws, sc.signal)
  if (!remote) return skipState('没有 origin 远端')
  if (!/github\.com/i.test(remote)) return skipState('远端不是 GitHub，暂不支持自动开 PR')

  const commit = sc.epic.artifacts.commit
  if (!commit?.sha) return skipState('没有可用的提交')
  if (!commit.pushed) return skipState('提交尚未推送，无法开 PR')

  const branch = await currentBranch(ws, sc.signal)
  if (!branch || branch === 'HEAD') return skipState('分离头指针')
  if (['main', 'master'].includes(branch)) return skipState(`当前在 ${branch} 分支，不自动开 PR`)

  if (!which('gh')) return skipState('未安装 GitHub CLI（gh）')

  await ensureCi(sc)
  await ensureBatchReview(sc)
  const highLines = highFindingLines(sc.epic.artifacts.batch_review)
  if (highLines.length > 0) {
    const count = reviewHighCount(sc.epic.artifacts.batch_review)
    for (const line of highLines) sc.log(`高危：${line}`)
    if (sc.cfg.flowFirst) {
      sc.log(`流程优先：${count} 处高危不拦开 PR，仅作提醒`)
      sc.note('warn', `流程优先：审码高危 ${count} 处暂不拦开 PR`)
    } else {
      return fail(`审码有 ${count} 处高危，回到写码修复`, highLines.join('\n'), {
        evidence: { reason_code: REVIEW_HIGH_RISK, blockers: highLines },
      })
    }
  }
  const warning = prCreateBlock(sc.epic)
  notePrWarning(sc, warning)

  const existing = await runBinary(
    'gh',
    ['pr', 'list', '--head', branch, '--json', 'url,number', '--limit', '1'],
    { cwd: ws, timeoutMs: 60_000, signal: sc.signal },
  )
  if (existing.exit_code === 0 && existing.stdout.trim()) {
    try {
      const rows = JSON.parse(existing.stdout) as Array<{ url?: string }>
      const url = String(rows[0]?.url || '').trim()
      if (url) {
        const state: PrState = { provider: 'github', url, skipped: false, reason: 'PR 已存在' }
        sc.epic.artifacts.pr = state
        sc.save()
        const held = await holdIfReviewRequested(sc, branch)
        if (held) return held
        const existed = warning ? `PR 已存在：${url}（告警：${prWarningText(warning)}）` : `PR 已存在：${url}`
        return pass(existed, '', warning ? { url, reason_code: warning } : { url })
      }
    } catch {
      /* 落到创建 */
    }
  }

  const title = (sc.epic.prd?.what || sc.run.message || `dev-pipeline ${sc.run.id}`)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 72)
  sc.live({ kind: 'status', text: '正在创建 Pull Request…' })
  const created = await runBinary(
    'gh',
    ['pr', 'create', '--title', title, '--body', buildPrBody(sc), '--head', branch],
    { cwd: ws, timeoutMs: 3 * 60 * 1000, signal: sc.signal },
  )
  if (created.reason_code === POLICY_WRITE_PHASE_FORBIDDEN) {
    return fail(`写码阶段拒绝 pr（${created.reason_code}）`, created.reason_code, {
      fatal: true,
      evidence: { reason_code: created.reason_code },
    })
  }
  if (created.exit_code !== 0) {
    return prUnsuccessful(sc, 'gh pr create 失败', created.output.slice(0, 3000), warning)
  }
  const url = created.stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .find((s) => /^https?:\/\//.test(s)) || ''
  if (!url) {
    return prUnsuccessful(sc, 'PR 已创建但未解析到链接', created.output.slice(0, 2000), warning)
  }

  const state: PrState = { provider: 'github', url, skipped: false, reason: warning }
  sc.epic.artifacts.pr = state
  sc.save()
  sc.log(`PR：${url}`)
  const held = await holdIfReviewRequested(sc, branch)
  if (held) return held
  const opened = warning ? `已开 PR：${url}（告警：${prWarningText(warning)}）` : `已开 PR：${url}`
  return pass(opened, '', warning ? { url, reason_code: warning } : { url })
}

/** 开 PR 没成功。记下原因并跳过，让部署和验收继续。 */
function prUnsuccessful(sc: StepContext, summary: string, detail: string, warning: string): StepResult {
  const reason = warning ? `${warning}；${summary}` : summary
  sc.epic.artifacts.pr = { provider: 'github', url: '', skipped: true, reason }
  sc.save()
  sc.log(`告警：${summary}。PR 不是必须步骤，继续后续步骤。`)
  const text = warning
    ? `开 PR 未成功（${prWarningText(warning)}；${summary}）。已告警，继续后续步骤。`
    : `开 PR 未成功（${summary}）。已告警，继续后续步骤。`
  return skip(text, detail, { reason_code: warning || 'PR_CREATE_FAILED' })
}

/** 在账本上标注这次 PR 已随验收回退。不调用外部命令。 */
export function notePrRollback(pr: PrState | undefined, stepId: string): void {
  if (!pr || pr.skipped || !pr.url) return
  pr.rollback_note = `验收不通过，回退到第 ${stepId} 步`
}
