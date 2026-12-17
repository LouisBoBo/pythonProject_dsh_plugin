/** 第 8 步：提交 · 只提交本次写码实际落盘的文件。 */

import { lstatSync } from 'node:fs'
import { join } from 'node:path'

import { currentBranch, git, gitRemote, isGitRepo, stagedFiles } from '../exec.js'
import { POLICY_WRITE_PHASE_FORBIDDEN } from '../policy.js'
import { deltaSinceBaseline, filterScopePaths, sanitizeRelPath } from '../scope.js'
import { diffForReview, scanSecrets } from '../workspace.js'
import type { CommitState, StepContext, StepResult } from '../types.js'
import { commitBlockedByValidation, VALIDATE_FAILED } from '../validateGate.js'
import { fail, pass, skip } from './helpers.js'

const MAX_COMMIT_FILES = 150

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

function commitMessage(sc: StepContext): string {
  const what = (sc.epic.prd?.what || sc.run.message || '更新').replace(/\s+/g, ' ').trim()
  const verb = /修复|修正|bug|fix/i.test(what) ? 'fix' : 'feat'
  const title = `${verb}: ${what}`.slice(0, 72)
  return `${title}\n\n由 DSH dev-pipeline ${sc.run.id} 自动生成。`
}

function saveCommit(sc: StepContext, state: CommitState): void {
  sc.epic.artifacts.commit = state
  sc.save()
}

/** 没有新差异时保留已有提交。清掉 sha 会让第 9 步跳过评审并继续部署。 */
function unchangedCommit(sc: StepContext, summary: string): StepResult {
  const previous = sc.epic.artifacts.commit
  if (previous?.sha) return skip(summary, '', { sha: previous.sha, pushed: previous.pushed })
  saveCommit(sc, {
    sha: '',
    message: '',
    pushed: false,
    files: [],
    soft_skip: true,
    summary,
  })
  return skip(summary)
}

export async function runStep8(sc: StepContext): Promise<StepResult> {
  const unverified = commitBlockedByValidation(sc.epic)
  if (unverified) {
    const lead = unverified === VALIDATE_FAILED ? '验证未通过，拒绝提交' : '未验证，拒绝提交'
    return fail(`${lead}（${unverified}）`, unverified, {
      fatal: true,
      evidence: { reason_code: unverified },
    })
  }

  const commitGate = sc.guardDelivery('commit')
  if (!commitGate.ok) {
    return fail(`写码阶段拒绝 commit（${commitGate.reason_code}）`, commitGate.reason_code, {
      fatal: true,
      evidence: { reason_code: commitGate.reason_code },
    })
  }

  const ws = sc.epic.workspace
  if (!(await isGitRepo(ws))) {
    saveCommit(sc, {
      sha: '',
      message: '',
      pushed: false,
      files: [],
      soft_skip: true,
      summary: '跳过提交：非 Git 仓库',
    })
    return skip('跳过提交：不是 Git 仓库')
  }

  const impl = sc.epic.artifacts.implement
  if (!impl) {
    return fail(
      '缺少写码账本，拒绝提交工作区全部改动',
      '第 5 步没有产出可核对的改动范围；请重新跑写码，避免把用户原有未提交改动一起提交。',
      { fatal: true },
    )
  }

  const reported = filterScopePaths(ws, [...impl.changed_files, ...impl.deleted_files])
  const baseline = sc.epic.artifacts.scope_baseline
  let candidates: string[] = []
  let ignored: string[] = []

  if (baseline?.git) {
    const delta = await deltaSinceBaseline(ws, baseline, sc.signal)
    const allowed = new Set(reported)
    candidates = delta.all.filter((p) => allowed.has(p))
    ignored = delta.all.filter((p) => !allowed.has(p))
    if (delta.untouched_baseline.length) {
      sc.log(`忽略 ${delta.untouched_baseline.length} 个写码前就存在的脏文件（不属于本次交付）`)
    }
  } else {
    candidates = reported
  }

  candidates = [...new Set(candidates.map((p) => sanitizeRelPath(ws, p)).filter(Boolean))]

  if (baseline?.git) {
    const dirs = candidates.filter((rel) => {
      try {
        const st = lstatSync(join(ws, rel))
        return !st.isFile() && !st.isSymbolicLink()
      } catch {
        return false // 已删除文件不存在，允许提交删除
      }
    })
    if (dirs.length) {
      return fail(
        '插件回传了目录路径，拒绝扩大提交范围',
        `只允许提交具体文件；以下路径是目录：${dirs.slice(0, 10).join('、')}`,
        { evidence: { directories: dirs } },
      )
    }
  }

  if (candidates.length === 0) {
    if (reported.length > 0) {
      return fail(
        '本次写码改动已不存在，无法提交',
        '写码账本记录了改动，但工作区已没有对应变化（可能被回滚或人工覆盖）。',
        { evidence: { reported } },
      )
    }
    return unchangedCommit(sc, '本次写码没有可提交的实际改动')
  }

  if (candidates.length > MAX_COMMIT_FILES) {
    return fail(
      `本次改动 ${candidates.length} 个文件，超过自动提交上限 ${MAX_COMMIT_FILES}`,
      '请拆分需求或人工分批提交，避免一次提交过大。',
      { fatal: true, evidence: { files: candidates.length } },
    )
  }

  if (ignored.length) {
    sc.log(`有 ${ignored.length} 个写码范围外改动不会提交：${ignored.slice(0, 8).join('、')}`)
  }

  const staleStaged = (await stagedFiles(ws, sc.signal))
    .map((p) => sanitizeRelPath(ws, p))
    .filter((p) => p && !candidates.includes(p))
  if (staleStaged.length) {
    sc.log(
      `暂存区已有 ${staleStaged.length} 个非本次改动；commit --only 会保留它们不提交：${staleStaged
        .slice(0, 8)
        .join('、')}`,
    )
  }

  const diff = await diffForReview(ws, candidates, sc.signal)
  const secrets = scanSecrets(diff)
  if (secrets.length > 0) {
    return fail(`拒绝提交：改动中发现${secrets.join('、')}`, '请删除明文密钥，改用配置或环境变量', {
      evidence: { secrets },
    })
  }

  sc.live({ kind: 'status', text: `正在暂存 ${candidates.length} 个文件…` })
  for (const group of chunk(candidates, 100)) {
    const added = await git(['add', '-A', '--', ...group], ws, { signal: sc.signal })
    if (added.exit_code !== 0) {
      return fail('git add 失败', added.output.slice(0, 2000), { fatal: true })
    }
  }
  const staged = await git(['diff', '--cached', '--quiet', '--', ...candidates], ws, {
    signal: sc.signal,
  })
  if (staged.exit_code === 0) return unchangedCommit(sc, '没有新的改动需要提交')

  const message = commitMessage(sc)
  sc.live({ kind: 'status', text: `正在提交 ${candidates.length} 个文件…` })
  // --only 只提交点名的路径；用户原有 staged 改动保持原状，不会被顺手带走。
  const commit = await git(['commit', '--only', '-m', message, '--', ...candidates], ws, {
    signal: sc.signal,
  })
  if (commit.reason_code === POLICY_WRITE_PHASE_FORBIDDEN) {
    return fail(`写码阶段拒绝 commit（${commit.reason_code}）`, commit.reason_code, {
      fatal: true,
      evidence: { reason_code: commit.reason_code },
    })
  }
  if (commit.exit_code !== 0) {
    return fail('git commit 失败', commit.output.slice(0, 3000), { fatal: true })
  }
  const head = await git(['rev-parse', 'HEAD'], ws, { signal: sc.signal })
  const sha = head.exit_code === 0 ? head.stdout.trim() : ''
  sc.log(`已提交 ${sha.slice(0, 12)}：${message.split('\n')[0]}（${candidates.length} 个文件）`)

  let pushed = false
  let pushFailed = false
  const notes: string[] = []
  if (ignored.length) notes.push(`未提交写码范围外改动 ${ignored.length} 个`)
  if (staleStaged.length) notes.push(`暂存区保留非本次改动 ${staleStaged.length} 个`)
  if (!sc.cfg.push) {
    notes.push('push=false，未推送')
  } else {
    const remote = await gitRemote(ws, sc.signal)
    const branch = await currentBranch(ws, sc.signal)
    if (!remote) {
      notes.push('没有 origin 远端，未推送')
    } else if (!branch || branch === 'HEAD') {
      notes.push('当前处于分离头指针，未推送')
    } else {
      sc.log(`推送 ${branch} → origin`)
      sc.live({ kind: 'status', text: `正在推送 ${branch} → origin…` })
      const pushGate = sc.guardDelivery('push')
      if (!pushGate.ok) {
        pushFailed = true
        notes.push(
          `推送未执行（${pushGate.reason_code}）：本地已提交 ${sha.slice(0, 12)}，不卡后续部署`,
        )
        sc.log(`告警：${notes[notes.length - 1]}`)
      } else {
        const push = await git(['push', '-u', 'origin', branch], ws, {
          timeoutMs: 5 * 60 * 1000,
          signal: sc.signal,
        })
        if (push.reason_code === POLICY_WRITE_PHASE_FORBIDDEN) {
          pushFailed = true
          notes.push(
            `推送被策略拒绝（${push.reason_code}）：本地已提交 ${sha.slice(0, 12)}，不卡后续部署`,
          )
          sc.log(`告警：${notes[notes.length - 1]}`)
        } else if (push.exit_code === 0) {
          pushed = true
        } else {
          pushFailed = true
          const hint = pushFailHint(push.output)
          notes.push(`推送失败：${hint}`)
          sc.log(
            `告警：git push 失败，本地提交 ${sha.slice(0, 12)} 已保留；第 9 步可能跳过开 PR，部署与验收继续`,
          )
          sc.note('warn', `推送失败（已继续）：${hint}`)
        }
      }
    }
  }

  const headSummary = `已提交 ${sha.slice(0, 12)}（${candidates.length} 个文件）`
  const summary = pushed
    ? `${headSummary}并已推送`
    : pushFailed
      ? `${headSummary}；推送失败（已继续后续步骤）`
      : headSummary
  const state: CommitState = {
    sha,
    message,
    pushed,
    files: candidates,
    soft_skip: false,
    summary: notes.length ? `${summary}。${notes.join('；')}` : summary,
  }
  saveCommit(sc, state)
  for (const n of notes) sc.log(n)

  return pass(state.summary, notes.join('\n'), {
    sha,
    pushed,
    push_failed: pushFailed,
    files: candidates.length,
    ignored: ignored.length,
    stale_staged: staleStaged.length,
  })
}

function pushFailHint(output: string): string {
  const line =
    String(output || '')
      .replace(/\r/g, '')
      .split('\n')
      .map((s) => s.trim())
      .find((s) => s && !/^\s*$/.test(s)) || 'git push 非零退出'
  return line.slice(0, 160)
}

/** 只撤销当前 HEAD 上、流水线自己记下的那一次提交。 */
export async function revertRecordedCommit(workspace: string, sha: string): Promise<string> {
  if (!/^[0-9a-f]{40}$/i.test(sha)) return 'COMMIT_SHA_INVALID'
  const head = await git(['rev-parse', 'HEAD'], workspace)
  if (head.exit_code !== 0 || head.stdout.trim() !== sha) return 'COMMIT_NOT_HEAD'
  const out = await git(['revert', '--no-edit', sha], workspace)
  if (out.exit_code !== 0) return 'COMMIT_REVERT_FAILED'
  return ''
}

/** 只撤掉刚刚对这个提交做出的 revert，把 HEAD 和文件放回该提交。 */
export async function undoRevertCommit(workspace: string, sha: string): Promise<boolean> {
  if (!/^[0-9a-f]{40}$/i.test(sha)) return false
  const out = await git(['reset', '--hard', sha], workspace)
  if (out.exit_code !== 0) return false
  const head = await git(['rev-parse', 'HEAD'], workspace)
  return head.exit_code === 0 && head.stdout.trim() === sha
}
