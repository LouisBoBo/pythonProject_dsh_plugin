/** 第 5 步：写代码 · 交给对话写码插件（:18791）。 */

import { existsSync } from 'node:fs'
import { join } from 'node:path'

import {
  CursorHttpError,
  TERMINAL,
  cancelJob,
  confirmStart,
  createPending,
  describeCursorItem,
  liveWrittenPaths,
  progressPhaseHint,
  issueNonce,
  latestPending,
  probe,
  waitJob,
  HITL_CONFIRM_ACTION,
  type CursorJob,
  type CursorTranscriptItem,
} from '../cursorChat.js'
import { prepareImages } from '../images.js'
import { deltaSinceBaseline, filterScopePaths, snapshotScope } from '../scope.js'
import { formatElapsed } from '../timeline.js'
import { redactSecrets } from '../workspace.js'
import type { ImplementState, StepContext, StepResult } from '../types.js'
import { fail, getMustFix, pass, wait } from './helpers.js'

const REQUIREMENT_MAX = 12_000
const NETWORK_HINT =
  /connection refused|econnrefused|econnreset|socket hang up|fetch failed|network request failed|retryable\s*=\s*true|timed out|timeout|连接失败|连接中断|积极拒绝/i

function buildRequirement(sc: StepContext): string {
  const prd = sc.epic.prd
  const plan = sc.epic.plan
  const mustFix = getMustFix(sc.epic)
  const mandate = sc.epic.artifacts.implement_fix_mandate
  const lines: string[] = []

  lines.push('【任务】按下面的需求与计划改动工程代码。只改工程目录内文件；不要提交、推送、开 PR 或部署。')
  lines.push(
    '【写码节点】只改盘落盘，功能满足即可收工；不要跑全仓测试，不要延伸自检/补测/重构。机器验证由流水线后续步骤与写码宿主负责。',
  )
  lines.push('')
  // 打回项置顶：避免长 PRD/计划把修复上下文挤出截断窗口。
  if (mustFix.length) {
    const round = mandate?.round || sc.run.fix_round || 0
    const source = mandate?.source ? `（来源第 ${mandate.source} 步）` : ''
    lines.push(`【硬性·第 ${round} 轮打回写码${source}】必须先按下列项改盘，禁止只核对说明不落盘。`)
    mustFix.forEach((m, i) => lines.push(`${i + 1}. ${m}`))
    lines.push('')
  }
  if (prd) {
    lines.push(`【要做什么】${prd.what}`)
    lines.push(`【怎么干】${prd.how}`)
    lines.push(`【验收标准】${prd.done.join('；')}`)
    if (prd.non_goals.length) lines.push(`【非目标】${prd.non_goals.join('；')}`)
    if (prd.scope.length) lines.push(`【范围内】${prd.scope.join('、')}`)
    lines.push(`【改动上限】约 ${prd.change_limit} 个文件`)
  } else {
    lines.push(`【需求】${sc.run.message}`)
  }
  if (plan) {
    lines.push('')
    lines.push(`【实现计划 v${plan.rev}】`)
    plan.changes.forEach((c, i) => lines.push(`${i + 1}. ${c}`))
    if (plan.paths.length) lines.push(`【预计触及】${plan.paths.join('、')}`)
    // 不把全仓/慢测命令塞进写码诉求，否则 Cursor SDK 会在写码轮自己跑满套件拖死
    const deleteLike = /删除.{0,20}(?:功能|页面|菜单|模块|子项|入口|接口|路由|视图|组件|报表)/.test(
      `${prd?.what || ''} ${sc.run.message || ''}`,
    )
    const slowTest = /pytest|jest|vitest|npm\s+test|pnpm\s+test|yarn\s+test/i
    const validations = (plan.validations || []).filter((v) => !slowTest.test(v))
    if (validations.length) lines.push(`【参考检查（勿在写码轮执行）】${validations.join('；')}`)
    else if (plan.validations.length || deleteLike) {
      lines.push('【机器验证】由宿主/后续步骤执行；写码轮不要跑测试套件。')
    }
  }
  return lines.join('\n').slice(0, REQUIREMENT_MAX)
}

function asList(value: unknown, max = 500): string[] {
  if (!Array.isArray(value)) return []
  return value.map((x) => String(x || '')).filter(Boolean).slice(0, max)
}

const TRANSCRIPT_BACKLOG = 6
const TRANSCRIPT_NOTE_CAP = 60
const FLUSH_PER_SYNC = 2
/** 账本/阶段长时间无刷新 → 告警；再久则取消写码 Job，避免卡死在第 5 步 */
const STALL_WARN_MS = 90_000
const STALL_CANCEL_MS = 5 * 60_000

/** 取 assistant_text 最后一行压成单行，避免滑窗截断出现半句。 */
function lastLine(text: string, max: number): string {
  const raw = redactSecrets(String(text || '')).trim()
  if (!raw) return ''
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  const line = (lines[lines.length - 1] || raw).replace(/\s+/g, ' ')
  return line.length > max ? line.slice(-max) : line
}

function signature(item: CursorTranscriptItem): string {
  return `${item.kind}|${item.streaming ? '1' : '0'}|${item.tool_status || ''}|${String(item.text || '').length}`
}

/**
 * 把写码插件的过程明细翻译成时间轴事件：
 * 工具结束记一行「修改 xxx」，思考封口后记一行旁白；
 * 正在进行的工具/思考只进实时态，不写账本，避免刷屏。
 */
function transcriptTracker(sc: StepContext): (job: CursorJob) => void {
  const seen = new Map<string, string>()
  const noted = new Set<string>()
  const queue: Array<{ kind: 'think' | 'tool'; text: string }> = []
  let primed = false
  let completed = 0

  const enqueue = (kind: 'think' | 'tool', text: string) => {
    const line = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 240)
    if (!line || completed + queue.length >= TRANSCRIPT_NOTE_CAP) return
    const key = `${kind}|${line}`
    if (noted.has(key)) return
    noted.add(key)
    queue.push({ kind, text: line })
  }

  const live = (patch: Parameters<StepContext['live']>[0], text: string, max = 1600) => {
    sc.live({ ...patch, text: redactSecrets(text).slice(-max) })
  }

  const flush = (limit: number) => {
    for (let i = 0; i < limit && queue.length > 0; i += 1) {
      const next = queue.shift()
      if (!next) break
      completed += 1
      sc.note(next.kind, next.text)
    }
  }

  return (job) => {
    const items = Array.isArray(job.transcript) ? job.transcript : []
    if (items.length === 0) {
      flush(FLUSH_PER_SYNC)
      return
    }
    if (!primed) {
      primed = true
      for (const item of items.slice(0, Math.max(0, items.length - TRANSCRIPT_BACKLOG))) {
        seen.set(item.id, signature(item))
      }
    }
    for (const item of items) {
      const sig = signature(item)
      if (seen.get(item.id) === sig) continue
      seen.set(item.id, sig)
      if (item.kind === 'thinking') {
        const text = String(item.text || '').trim()
        if (!text) continue
        if (item.streaming) live({ kind: 'thinking' }, text)
        else enqueue('think', text)
      } else if (item.kind === 'tool') {
        const label = describeCursorItem(item)
        const running =
          item.streaming === true || /^(running|pending|start|started|progress)/i.test(item.tool_status || '')
        if (running) {
          live(
            {
              kind: 'tool',
              name: item.name || '',
              path: item.path || '',
              pattern: item.pattern || '',
              command: item.command || '',
              tool_status: item.tool_status || 'running',
            },
            label,
            400,
          )
        } else {
          enqueue('tool', label)
        }
      } else if (item.kind === 'assistant') {
        const text = String(item.text || '').trim()
        if (text) live({ kind: 'assistant' }, text)
      }
    }
    flush(TERMINAL.has(String(job.status || '')) ? queue.length : FLUSH_PER_SYNC)
  }
}

function saveImplement(sc: StepContext, impl: ImplementState): void {
  sc.epic.artifacts.implement = impl
  sc.save()
}

interface AppliedScope {
  changed: string[]
  deleted: string[]
  deferred: string[]
  source: 'git' | 'job'
  untouchedBaseline: number
}

/**
 * 实际落盘范围：
 * - Git 工程以写码前基线为准，只认相对基线的真实变化（原脏文件不算本次改动）；
 * - 非 Git 工程只认插件 synced_files，绝不把 changed_files 当成已落盘。
 */
async function resolveAppliedScope(sc: StepContext, job: CursorJob): Promise<AppliedScope> {
  const ws = sc.epic.workspace
  const reported = filterScopePaths(ws, asList(job.changed_files))
  const reportedDeleted = filterScopePaths(ws, asList(job.deleted_files))

  const baseline = sc.epic.artifacts.scope_baseline
  if (baseline?.git) {
    const delta = await deltaSinceBaseline(ws, baseline, sc.signal)
    const applied = new Set([...delta.changed, ...delta.deleted])
    const deferred = [...new Set([...reported, ...reportedDeleted])]
      .filter((p) => !applied.has(p))
      .slice(0, 100)
    return {
      changed: delta.changed,
      deleted: delta.deleted,
      deferred,
      source: 'git',
      untouchedBaseline: delta.untouched_baseline.length,
    }
  }

  const synced = Array.isArray(job.synced_files) ? filterScopePaths(ws, asList(job.synced_files)) : null
  const candidate = synced ?? reported
  const changed: string[] = []
  const deleted: string[] = []
  for (const rel of candidate) {
    if (existsSync(join(ws, rel))) changed.push(rel)
    else deleted.push(rel)
  }
  for (const rel of reportedDeleted) {
    if (!existsSync(join(ws, rel)) && !deleted.includes(rel)) deleted.push(rel)
  }
  const applied = new Set([...changed, ...deleted])
  return {
    changed,
    deleted,
    deferred: [...new Set([...reported, ...reportedDeleted])].filter((p) => !applied.has(p)).slice(0, 100),
    source: 'job',
    untouchedBaseline: 0,
  }
}

async function finalizeJob(sc: StepContext, job: CursorJob): Promise<StepResult> {
  const status = String(job.status || '').trim() || 'unknown'
  const detail = String(job.detail || job.assistant_text || '').slice(0, 4000)
  const jobId = String(job.id || '')
  const startedAt = sc.epic.artifacts.implement?.started_at || new Date().toISOString()

  if (status === 'succeeded') {
    const scope = await resolveAppliedScope(sc, job)
    const count = scope.changed.length + scope.deleted.length
    const deferredNote = scope.deferred.length
      ? `；另有 ${scope.deferred.length} 个插件报告但未同步/未落盘的文件未计入交付`
      : ''

    if (count === 0) {
      const reason =
        scope.deferred.length > 0
          ? `写码任务显示成功，但工程目录没有实际变化：${scope.deferred.length} 个变更被写范围过滤或未同步。`
          : '写码任务显示成功，但工程目录没有任何实际文件变化。'
      const impl: ImplementState = {
        job_id: jobId,
        status,
        detail,
        changed_files: [],
        deleted_files: [],
        deferred_files: scope.deferred,
        gate: { class: 'blocked', reason: 'no_applied_changes', summary: '写码无实际落盘变更' },
        started_at: startedAt,
        ended_at: new Date().toISOString(),
      }
      saveImplement(sc, impl)
      return fail(reason, `${detail}${deferredNote}`, {
        evidence: {
          job_id: jobId,
          status,
          scope_source: scope.source,
          deferred_files: scope.deferred,
        },
      })
    }

    const impl: ImplementState = {
      job_id: jobId,
      status,
      detail,
      changed_files: scope.changed,
      deleted_files: scope.deleted,
      deferred_files: scope.deferred,
      gate: {
        class: 'ok',
        reason: 'applied',
        summary: `实际落盘改动 ${scope.changed.length} 个、删除 ${scope.deleted.length} 个`,
      },
      started_at: startedAt,
      ended_at: new Date().toISOString(),
    }
    saveImplement(sc, impl)
    sc.log(
      `实际落盘 ${scope.changed.length} 改 / ${scope.deleted.length} 删（来源：${
        scope.source === 'git' ? 'Git 基线对比' : '插件 synced_files'
      }）`,
    )
    if (scope.changed.length) sc.log(`改动：${scope.changed.slice(0, 12).join('、')}`)
    if (scope.deleted.length) sc.log(`删除：${scope.deleted.slice(0, 12).join('、')}`)
    if (scope.untouchedBaseline) {
      sc.log(`已忽略 ${scope.untouchedBaseline} 个写码前就存在的脏文件（不计入本次交付）`)
    }
    if (scope.deferred.length) sc.log(`未同步/范围外 ${scope.deferred.length} 个：${scope.deferred.slice(0, 12).join('、')}`)
    return pass(impl.gate.summary, deferredNote.replace(/^；/, ''), {
      job_id: jobId,
      changed_files: scope.changed,
      deleted_files: scope.deleted,
      deferred_files: scope.deferred,
    })
  }

  if (status === 'blocked_no_runner') {
    saveImplement(sc, {
      job_id: jobId,
      status,
      detail,
      changed_files: [],
      deleted_files: [],
      gate: { class: 'blocked', reason: status, summary: 'Cursor 无可执行器' },
      started_at: startedAt,
      ended_at: new Date().toISOString(),
    })
    return fail(
      '写码环境阻塞：Cursor 没有可用的执行器',
      detail || '请打开 Cursor 并确认已登录、Agent 可运行，然后重试',
      { fatal: true, evidence: { job_id: jobId, status } },
    )
  }

  if (status === 'cancelled') {
    saveImplement(sc, {
      job_id: jobId,
      status,
      detail,
      changed_files: [],
      deleted_files: [],
      gate: { class: 'blocked', reason: status, summary: '写码已取消' },
      started_at: startedAt,
      ended_at: new Date().toISOString(),
    })
    return fail('写码任务已取消', detail, { evidence: { job_id: jobId, status } })
  }

  const infra = NETWORK_HINT.test(detail) || NETWORK_HINT.test(status)
  saveImplement(sc, {
    job_id: jobId,
    status,
    detail,
    changed_files: [],
    deleted_files: [],
    gate: {
      class: infra ? 'infra' : 'blocked',
      reason: infra ? 'plugin_network' : status,
      summary: infra ? '写码插件网络中断' : `写码未成功：${status}`,
    },
    started_at: startedAt,
    ended_at: new Date().toISOString(),
  })
  return fail(`写码失败：${status}`, detail || '对话写码返回失败，请查看 Job 详情', {
    retryable: infra ? 'infra' : undefined,
    evidence: { job_id: jobId, status, infra },
  })
}

function infraFailure(sc: StepContext, err: unknown): StepResult {
  const detail = String((err as Error)?.message || err)
  const existing = sc.epic.artifacts.implement
  saveImplement(sc, {
    job_id: existing?.job_id || '',
    status: 'failed',
    detail,
    changed_files: [],
    deleted_files: [],
    gate: { class: 'infra', reason: 'plugin_network', summary: '写码插件连接中断' },
    started_at: existing?.started_at || new Date().toISOString(),
    ended_at: new Date().toISOString(),
  })
  return fail('写码插件连接中断，稍后自动重试', detail, {
    retryable: 'infra',
    evidence: { infra: true },
  })
}

function schemaFailure(err: unknown): StepResult {
  const detail = err instanceof CursorHttpError ? err.detail : String((err as Error)?.message || err)
  return fail('写码服务响应未通过校验', detail, {
    fatal: true,
    evidence: { reason_code: 'PROTOCOL_JOB_SCHEMA' },
  })
}

/**
 * 写码全程监控：刷新阶段文案（含编译验证心跳）+ 无进展看门狗。
 * 无 updated_at/阶段变化超过 STALL_CANCEL_MS → 取消 Job，防止卡死在第 5 步。
 */
function codingProgressWatcher(
  sc: StepContext,
  opts: { base: string; codingStarted: string; jobId: string },
): (job: CursorJob) => void {
  const track = transcriptTracker(sc)
  let lastStatusKey = ''
  let lastContentKey = ''
  let lastLogAt = 0
  let lastProgressAt = Date.now()
  let lastProgressFp = ''
  let stallWarned = false
  let stallCancelling = false

  const markSummary = (text: string) => {
    const step = sc.run.steps.find((item) => item.step_id === sc.run.current_step)
    if (step) step.summary = text.slice(0, 180)
  }
  const noteLive = (text: string) => {
    markSummary(text)
    sc.log(text)
  }

  return (j: CursorJob) => {
    track(j)
    const live = liveWrittenPaths(j)
    const changed = live.changed
    const deleted = live.deleted
    const newest = changed[changed.length - 1] || deleted[deleted.length - 1] || ''
    const phase = progressPhaseHint(j)
    const progressFp = `${j.updated_at || ''}|${j.status}|${phase}|${changed.length}|${deleted.length}|${newest}`
    const now = Date.now()
    if (progressFp !== lastProgressFp) {
      lastProgressFp = progressFp
      lastProgressAt = now
      stallWarned = false
    } else {
      const idleMs = now - lastProgressAt
      if (!stallWarned && idleMs >= STALL_WARN_MS) {
        stallWarned = true
        noteLive(`写码疑似停滞：已 ${Math.round(idleMs / 1000)}s 无阶段刷新，继续监控…`)
      }
      if (!stallCancelling && idleMs >= STALL_CANCEL_MS) {
        stallCancelling = true
        noteLive(
          `写码无进展超过 ${Math.round(STALL_CANCEL_MS / 60000)} 分钟，正在中止以防卡死（Job ${opts.jobId}）`,
        )
        void cancelJob(opts.base, opts.jobId, sc.signal).catch(() => undefined)
      }
    }

    const statusKey = `${j.status}|${changed.length}|${deleted.length}|${newest}|${phase}`
    const statusChanged = statusKey !== lastStatusKey
    const due = now - lastLogAt >= 8_000
    if (!statusChanged && !due) return
    lastStatusKey = statusKey
    lastLogAt = now
    const elapsed = formatElapsed(opts.codingStarted, now) || '00:00'
    const tail = lastLine(j.assistant_text || '', 80)
    const contentKey = `${statusKey}|${newest ? '' : tail}`
    const contentChanged = contentKey !== lastContentKey
    lastContentKey = contentKey
    const parts = [
      `写码 ${j.status || 'running'}`,
      `已用 ${elapsed}`,
      `改动 ${changed.length}、删除 ${deleted.length}`,
    ]
    if (phase && /验证|续修|质量|同步|超时|卡死|中止/.test(phase)) {
      parts.push(phase)
    } else if (newest) {
      parts.push(newest)
    } else if (phase) {
      parts.push(phase)
    } else if (tail && contentChanged) {
      parts.push(tail)
    }
    const text = parts.join(' · ')
    if (contentChanged || statusChanged) {
      noteLive(text)
    } else {
      markSummary(text)
      sc.live({ kind: 'status', text })
    }
  }
}

export async function runStep5(sc: StepContext): Promise<StepResult> {
  const cfg = sc.cfg
  const base = cfg.cursorChatBase

  if (!sc.epic.artifacts.scope_baseline) {
    sc.epic.artifacts.scope_baseline = await snapshotScope(sc.epic.workspace, sc.signal)
    sc.save()
  }

  let existing = sc.epic.artifacts.implement
  if (existing?.job_id) {
    if (existing.gate?.class === 'infra') {
      // 基建失败只重试，不把上一次失败当成写码成果继续等。
      delete sc.epic.artifacts.implement
      sc.save()
      existing = undefined
    } else {
      sc.log(`继续等待写码 Job ${existing.job_id}`)
      sc.live({ kind: 'status', text: '继续等待写码任务…' })
      const codingStarted = existing.started_at || new Date().toISOString()
      const onUpdate = codingProgressWatcher(sc, {
        base,
        codingStarted,
        jobId: existing.job_id,
      })
      try {
        const job = await waitJob(base, existing.job_id, {
          timeoutMs: cfg.cursorTimeoutMs,
          signal: sc.signal,
          expectedRunId: sc.run.id,
          pollMs: 700,
          onUpdate,
        })
        return await finalizeJob(sc, job)
      } catch (err) {
        if (err instanceof CursorHttpError && err.schema) return schemaFailure(err)
        if (err instanceof CursorHttpError && err.network) return infraFailure(sc, err)
        throw err
      }
    }
  }

  let health = await probe(base, sc.signal)
  if (!health.ok && !health.wrong_service && !health.version_mismatch) {
    await new Promise((r) => setTimeout(r, 1200))
    health = await probe(base, sc.signal)
  }
  if (health.version_mismatch) {
    return fail(health.detail, '请把流水线与对话写码服务升级到同一 protocol_version 后再跑第 5 步', {
      fatal: true,
      evidence: {
        base,
        reason_code: 'PROTOCOL_VERSION_MISMATCH',
        protocol_version: health.protocol_version ?? null,
      },
    })
  }
  if (!health.ok) {
    return fail(health.detail, '写码依赖 @zhongruan/dsh-cursor-chat；未装或未启动时第 5 步无法完成', {
      fatal: true,
      evidence: { base, wrong_service: Boolean(health.wrong_service) },
    })
  }
  if (health.protocol_warning) sc.log(health.protocol_warning)

  if (!health.cursor_key_configured) {
    return fail(
      '对话写码插件可达，但未配置 Cursor API Key',
      '在对话写码插件面板里配置 Cursor API Key 后重试本步',
      { fatal: true, evidence: { base } },
    )
  }

  if (existing?.confirm_token) {
    return wait(
      '确认单已生成，等待人工确认开工',
      `调用 zr_pipeline_confirm 确认后继续；工程：${sc.epic.workspace}`,
      { confirm_token: existing.confirm_token },
    )
  }

  const requirement = buildRequirement(sc)
  const mustFix = getMustFix(sc.epic)
  if (mustFix.length > 0) {
    const round = sc.epic.artifacts.implement_fix_mandate?.round || 0
    sc.log(`第 ${round}/${sc.run.max_fix_rounds} 轮回到写码，先处理 ${mustFix.length} 条打回`)
    for (const line of mustFix) sc.log(line)
  }
  const images = prepareImages(sc.epic.raw_intake.images || [])
  for (const w of images.warnings) sc.log(`附图：${w}`)

  sc.log(
    `提交写码需求（${requirement.length} 字${images.refs.length ? `，${images.refs.length} 张图` : ''}）到 ${base}`,
  )
  let pending: { confirm_token: string; image_count: number }
  try {
    pending = await createPending(
      base,
      {
        workspace: sc.epic.workspace,
        requirement,
        sessionId: sc.run.session_id,
        images: images.refs,
        runId: sc.run.id,
        epicId: sc.epic.id,
        stepId: '5',
      },
      sc.signal,
    )
  } catch (err) {
    if (err instanceof CursorHttpError && err.schema) return schemaFailure(err)
    return infraFailure(sc, err)
  }
  if (images.refs.length && pending.image_count < images.refs.length) {
    sc.log(`附图仅 ${pending.image_count}/${images.refs.length} 张被写码插件接收；其余请检查会话目录权限`)
  }

  const needsConfirm = !cfg.autoRun || sc.run.mode === 'manual'
  if (needsConfirm) {
    saveImplement(sc, {
      job_id: '',
      status: 'pending_confirm',
      detail: '确认单已生成，等待人工确认开工',
      changed_files: [],
      deleted_files: [],
      gate: { class: 'hitl', reason: '等待人工确认', summary: '确认单已生成' },
      confirm_token: pending.confirm_token,
      started_at: new Date().toISOString(),
      ended_at: '',
    })
    sc.log('已生成确认单，等待人工确认（autoRun=false）')
    return wait('确认单已生成，等待人工确认开工', `工程：${sc.epic.workspace}`, {
      confirm_token: pending.confirm_token,
    })
  }

  let nonce: string
  try {
    nonce = await issueNonce(
      base,
      HITL_CONFIRM_ACTION,
      { confirm_token: pending.confirm_token },
      sc.signal,
    )
  } catch (err) {
    const message = String((err as Error)?.message || err)
    if (NETWORK_HINT.test(message)) return infraFailure(sc, err)
    throw err
  }
  let started: { job_id: string; job?: CursorJob }
  try {
    started = await confirmStart(
      base,
      { confirmToken: pending.confirm_token, nonce, expectedRunId: sc.run.id },
      sc.signal,
    )
  } catch (err) {
    if (err instanceof CursorHttpError && err.schema) return schemaFailure(err)
    // 响应丢失但 Job 已创建时，从 pending 表找回，避免重复开写码单。
    const recovered = await latestPending(
      base,
      {
        workspace: sc.epic.workspace,
        sessionId: sc.run.session_id,
        requirement,
      },
      sc.signal,
    ).catch(() => null)
    if (recovered?.job_id) {
      sc.log(`确认响应丢失，已找回写码 Job ${recovered.job_id}`)
      started = { job_id: recovered.job_id }
    } else {
      const message = String((err as Error)?.message || err)
      if (NETWORK_HINT.test(message)) return infraFailure(sc, err)
      throw err
    }
  }
  saveImplement(sc, {
    job_id: started.job_id,
    status: started.job?.status || 'running',
    detail: '',
    changed_files: [],
    deleted_files: [],
    gate: { class: 'running', reason: '写码进行中', summary: '写码进行中' },
    started_at: new Date().toISOString(),
    ended_at: '',
  })
  sc.log(`写码已开工：${started.job_id}`)
  sc.live({ kind: 'status', text: '写码已开工，正在读取工程…' })

  const codingStarted = sc.epic.artifacts.implement?.started_at || new Date().toISOString()
  const onUpdate = codingProgressWatcher(sc, {
    base,
    codingStarted,
    jobId: started.job_id,
  })
  try {
    const job = await waitJob(base, started.job_id, {
      timeoutMs: cfg.cursorTimeoutMs,
      signal: sc.signal,
      expectedRunId: sc.run.id,
      pollMs: 700,
      onUpdate,
    })
    return await finalizeJob(sc, job)
  } catch (err) {
    if (err instanceof CursorHttpError && err.schema) return schemaFailure(err)
    if (err instanceof CursorHttpError && err.network) {
      // 保留 job_id，下一轮可直接继续等待；仅 infra 失败不占打回轮次。
      return infraFailure(sc, err)
    }
    throw err
  }
}
