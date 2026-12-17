/**
 * @zhongruan/dsh-dev-pipeline — 需求到验收的一体化流水线（独立 DSH 插件）。
 * 写码复用 @zhongruan/dsh-cursor-chat（:18791）；PRD/计划/验证/复核/提交/PR/部署在本插件内完成。
 */
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { decideApproval, type ApprovalVerdict } from './approval.js'
import { resolveGate, resolveGateBefore } from './gate.js'
import { setReviewCardSender, unfreezeRun, type ReviewCardDelivery } from './incident.js'
import {
  formatMetricsSummary,
  readMetrics,
  recordGateWaitIfAny,
  summarizeMetrics,
} from './metrics.js'
import { getPipelineLive } from './live.js'
import { setPipelineApiHandlers } from './pipelineApi.js'
import { ensureCi } from './steps/step9.js'
import { submitAcceptance } from './steps/step11.js'
import { buildPipelineUi } from './timeline.js'
import type { StepContext } from './types.js'
import { loadConfig } from './config.js'
import { startComposerSwitchServer } from './switch-server.js'
import { composerSwitchBlock } from './switch.js'
import { decideStartGate } from './startGate.js'
import { confirmStart, issueNonce, HITL_CONFIRM_ACTION } from './cursorChat.js'
import {
  cancelRun,
  requestPause,
  createRun,
  GATE_ALREADY_APPLIED,
  isRunActive,
  humanReviewLead,
  reconcileConcurrentApproval,
  resumeAfterValidateWaiver,
  resumeAfterReviewUnavailable,
  reopenUnverifiedValidation,
  resumeBlockedReason,
  shouldResumeAfterApproval,
  rollbackToCheckpoint,
  startRunInBackground,
  stopRun,
} from './runner.js'
import { VALIDATE_UNVERIFIED } from './validateGate.js'
import { prepareImages } from './images.js'
import { snapshotScope } from './scope.js'
import {
  acquireWorkspaceLock,
  appendEvent,
  bindRunLock,
  inspectWorkspaceLock,
  listRuns,
  loadEpic,
  loadRun,
  noteGateTimeout,
  LOCK_HELD,
  recoverOrphanedRuns,
  releaseRunLock,
  resolveStoredRun,
  saveEpic,
  saveRun,
} from './store.js'
import type { Epic, PipelineConfig, PipelineCtx, Run, StepId } from './types.js'
import { STEP_IDS, STEP_SKILLS, STEP_TITLES } from './types.js'
import { detectValidationCommands, normalizeWorkspace } from './workspace.js'

export const name = 'dev-pipeline'
/** 打包/时间轴本机口只依赖 tools；llm 改为运行时按需取，避免 inject 等不到导致 :18793 永不监听。 */
export const inject = ['tools'] as const

const TEXT_OUTPUT = {
  schema: { type: 'string' as const },
  render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }],
}

function refuseIfSwitchOff(): string {
  return composerSwitchBlock()
}

/** 启动时重算挂起门禁。标准目录不再算跨模块时，自动从下一步继续。 */
function resumeGatesThatNoLongerEscalate(ctx: Context, cfg: PipelineConfig): number {
  let released = 0
  for (const listed of listRuns(cfg)) {
    if (listed.status !== 'waiting_gate' || !listed.pending_gate) continue
    const run = loadRun(cfg, listed.id)
    const epic = run ? loadEpic(cfg, run.epic_id) : null
    if (!run?.pending_gate || !epic) continue
    const outcome =
      run.pending_gate.phase === 'before'
        ? resolveGateBefore(cfg, epic, run.pending_gate.step_id)
        : resolveGate(cfg, epic, run.pending_gate.step_id)
    if (outcome.effect === 'suspend' || outcome.effect === 'block') continue
    const idx = STEP_IDS.indexOf(run.pending_gate.step_id)
    const next = idx >= 0 ? STEP_IDS[idx + 1] : undefined
    run.pending_gate = undefined
    run.current_gate = undefined
    run.status = 'running'
    run.error = ''
    if (next) run.current_step = next
    appendEvent(cfg, run, 'status', '门禁条件已不再升级，自动继续', run.current_step)
    saveRun(cfg, run)
    startRunInBackground(ctx as unknown as PipelineCtx, cfg, epic, run)
    released += 1
  }
  return released
}

/** 第 6 步因「没有验证命令」停下，但工程现在能探测到命令时，重新跑验证。 */
function resumeUnverifiedWhenCommandsExist(ctx: Context, cfg: PipelineConfig): number {
  let resumed = 0
  for (const listed of listRuns(cfg)) {
    if (listed.status !== 'needs_human_review') continue
    const run = loadRun(cfg, listed.id)
    const epic = run ? loadEpic(cfg, run.epic_id) : null
    if (!run || !epic) continue
    let commands: string[] = []
    try {
      commands = detectValidationCommands(epic.workspace)
    } catch {
      commands = []
    }
    if (!reopenUnverifiedValidation(run, commands)) continue
    appendEvent(cfg, run, 'status', `已探测到验证命令，重新执行第 6 步：${commands.join('；')}`, '6')
    saveRun(cfg, run)
    startRunInBackground(ctx as unknown as PipelineCtx, cfg, epic, run)
    resumed += 1
  }
  return resumed
}

function execSessionId(exec: unknown): string {
  if (!exec || typeof exec !== 'object') return ''
  const e = exec as {
    sessionId?: unknown
    session_id?: unknown
    session?: { id?: unknown }
    agent?: { session?: { id?: unknown }; sessionId?: unknown }
  }
  const direct = String(e.sessionId || e.session_id || e.session?.id || '').trim()
  if (direct) return direct
  try {
    return String(e.agent?.session?.id || e.agent?.sessionId || '').trim()
  } catch {
    return ''
  }
}

const OPEN_STATUS: ReadonlySet<string> = new Set([
  'queued',
  'running',
  'paused',
  'waiting_hitl',
  'waiting_gate',
  'waiting_acceptance',
  'frozen',
  'needs_human_review',
])

export { CONTINUE_ONLY, decideStartGate, type StartGateItem } from './startGate.js'

function parseCheckedIds(raw: unknown): string[] | null {
  const clean = (items: unknown[]): string[] =>
    items.map((item) => String(item || '').trim()).filter((id) => /^ac-\d+$/.test(id))
  if (Array.isArray(raw)) return clean(raw)
  const text = String(raw || '').trim()
  if (!text) return []
  if (text.startsWith('[')) {
    try {
      const parsed = JSON.parse(text) as unknown
      return Array.isArray(parsed) ? clean(parsed) : null
    } catch {
      return null
    }
  }
  return clean(text.split(/[,，\s]+/))
}

/** 宿主若把用户附图挂在 exec 上，也一并收进来（本地路径或 data URL）。 */
function extractExecImages(exec: unknown): string[] {
  if (!exec || typeof exec !== 'object') return []
  const out: string[] = []
  const visit = (v: unknown, depth = 0): void => {
    if (!v || depth > 3) return
    if (typeof v === 'string') {
      if (v.trim()) out.push(v.trim())
      return
    }
    if (Array.isArray(v)) {
      for (const item of v) visit(item, depth + 1)
      return
    }
    if (typeof v !== 'object') return
    const obj = v as Record<string, unknown>
    const locator = obj.path || obj.filePath || obj.file_path || obj.url || obj.src
    if (typeof locator === 'string' && locator.trim()) {
      out.push(locator.trim())
      return
    }
    const data = obj.data
    if (typeof data === 'string' && data.startsWith('data:image/')) out.push(data)
  }
  const e = exec as Record<string, unknown>
  for (const key of ['images', 'attachments', 'files', 'media', 'image']) visit(e[key])
  return [...new Set(out)].slice(0, 8)
}

/** 内联 base64 先落盘再记账，避免把整段 base64 写进 epic JSON。 */
function prepareInlineImages(inputs: string[]): { images: string[]; warnings: string[] } {
  const inline = inputs.filter((x) => /^data:image\//i.test(x))
  if (inline.length === 0) return { images: inputs, warnings: [] }
  const rest = inputs.filter((x) => !/^data:image\//i.test(x))
  const prepared = prepareImages(inline)
  return {
    images: [...rest, ...prepared.refs.map((r) => r.path)].slice(0, 8),
    warnings: prepared.warnings,
  }
}

const STATUS_ZH: Record<string, string> = {
  queued: '排队中',
  running: '执行中',
  paused: '已暂停',
  waiting_hitl: '等待确认',
  waiting_gate: '等待门禁',
  waiting_acceptance: '等待验收',
  frozen: '已冻结',
  needs_human_review: '待人工',
  succeeded: '已完成',
  failed: '失败',
  cancelled: '已取消',
}

const STEP_ICON: Record<string, string> = {
  pending: '·',
  running: '▶',
  pass: '✓',
  fail: '✗',
  skipped: '↷',
  waiting_hitl: '⏸',
  waiting_acceptance: '⏸',
  cancelled: '×',
}

function oneLine(text: string, max = 100): string {
  const line = String(text || '').replace(/\s+/g, ' ').trim()
  return line.length > max ? `${line.slice(0, max)}…` : line
}

/** 同一句进度只差「已用」时间时折叠成最新一条，避免工具结果里刷满重复行。 */
function recentEventLines(events: Run['events'], limit = 8): string[] {
  const kept: Array<{ key: string; line: string }> = []
  for (const event of events) {
    const ts = String(event.ts || '')
    const message = String(event.message || '')
    const key = oneLine(message, 400).replace(/已用\s+\d[\d:]*\s*·\s*/g, '')
    const line = `- [${ts.slice(11, 19)}] ${message}`
    const prev = kept[kept.length - 1]
    if (prev && prev.key === key) {
      prev.line = line
      continue
    }
    kept.push({ key, line })
  }
  return kept.slice(-limit).map((entry) => entry.line)
}

function parseImages(raw: unknown): string[] {
  const text = String(raw || '').trim()
  if (!text) return []
  try {
    const parsed = JSON.parse(text)
    if (Array.isArray(parsed)) {
      return parsed
        .map((x) => {
          if (typeof x === 'string') return x
          if (x && typeof x === 'object') {
            const item = x as { path?: unknown; url?: unknown; data?: unknown }
            return String(item.path || item.url || '').trim()
          }
          return ''
        })
        .filter(Boolean)
        .slice(0, 8)
    }
    if (typeof parsed === 'string') return [parsed]
  } catch {
    /* 非 JSON，按单路径处理 */
  }
  return [text]
}

function formatRun(run: Run, epic: Epic | null): string {
  const lines: string[] = []
  const done = run.steps.filter((s) => s.status === 'pass' || s.status === 'skipped').length
  lines.push(`任务：${run.id}`)
  lines.push(`状态：${run.status}（${STATUS_ZH[run.status] || run.status}）· 已处理 ${done}/${run.steps.length} 步`)
  lines.push(`工程：${run.workspace}`)
  const current = run.steps.find((s) => s.step_id === run.current_step)
  lines.push(`当前：第 ${run.current_step} 步 ${current?.title || ''}`)
  lines.push(`打回轮次：${run.fix_round}/${run.max_fix_rounds}`)
  if (run.message) lines.push(`需求：${oneLine(run.message, 160)}`)
  if (run.error) lines.push(`错误：${run.error}`)
  if (epic?.artifacts.ticket) {
    lines.push(`工单：${epic.artifacts.ticket.ticket_id}（${epic.artifacts.ticket.reason_code}）`)
  }
  lines.push('')
  lines.push('时间轴：')
  for (const step of run.steps) {
    const icon = STEP_ICON[step.status] || '·'
    const mark =
      step.step_id === run.current_step && (run.status === 'running' || run.status === 'queued')
        ? '◀'
        : ' '
    lines.push(
      `${step.step_id.padStart(2)}. ${icon}${mark} ${step.title} — ${oneLine(step.summary || '未开始', 120)}`,
    )
  }

  if (run.status === 'failed' || run.status === 'cancelled') {
    const failedStep = run.steps.find((s) => s.step_id === run.current_step)
    if (failedStep?.detail) {
      const tail = failedStep.detail.slice(-1800)
      lines.push('')
      lines.push(`失败详情（第 ${failedStep.step_id} 步）：`)
      lines.push(tail)
    }
  }

  if (run.status === 'waiting_hitl') {
    const token = epic?.artifacts.implement?.confirm_token
    lines.push('')
    lines.push(
      token
        ? '下一步：调用 zr_pipeline_confirm 确认开工（或先修改配置再确认）。'
        : '下一步：调用 zr_pipeline_advance 继续。',
    )
  } else if (run.status === 'waiting_gate') {
    const gate = run.pending_gate
    lines.push('')
    lines.push(
      gate
        ? `停在门禁 ${gate.gate_id}（第 ${gate.step_id} 步已完成，风险 ${gate.risk_level}，产物 ${gate.artifact_hash.slice(0, 8)}）。`
        : '停在门禁。',
    )
    lines.push('不能用 zr_pipeline_advance 跳过。批准请调用 zr_pipeline_approve，拒绝请调用 zr_pipeline_reject。')
    if (gate?.timeout_warned) lines.push('门禁已超时，仍等待批准，不会自动放行。')
    if (gate?.token) lines.push(`凭证：${gate.token}`)
  } else if (run.status === 'waiting_acceptance') {
    const items = epic?.artifacts.acceptance?.ac_items || []
    lines.push('')
    lines.push('停在验收。请调用 zr_pipeline_accept，传入已勾选的编号。未全部勾选不能完成。')
    for (const item of items) {
      lines.push(`- ${item.checked ? '✓' : '·'} ${item.id} ${item.text}`)
    }
  } else if (run.status === 'needs_human_review') {
    lines.push('')
    lines.push(humanReviewLead(run, epic))
    const waiver = run.validate_waiver_pending?.token
    const unverified = run.steps.find((item) => item.step_id === '6')?.evidence?.reason_code === VALIDATE_UNVERIFIED
    if (waiver && unverified) lines.push(`凭证：${waiver}`)
  } else if (run.status === 'paused') {
    lines.push('')
    lines.push('已暂停。时间轴上点「继续」，或调用 zr_pipeline_advance。')
  } else if (run.status === 'running' || run.status === 'queued') {
    lines.push('')
    lines.push('任务在后台执行。时间轴上可以暂停；zr_pipeline_pause 暂停，zr_pipeline_cancel 取消。')
  }

  if (run.status === 'succeeded') {
    const artifacts = epic?.artifacts
    lines.push('')
    lines.push('交付：')
    if (artifacts?.commit?.sha) lines.push(`- 提交：${artifacts.commit.sha.slice(0, 12)}${artifacts.commit.pushed ? '（已推送）' : ''}`)
    if (artifacts?.pr?.url) lines.push(`- PR：${artifacts.pr.url}`)
    if (artifacts?.deploy) lines.push(`- 部署：${artifacts.deploy.summary}`)
  }

  const recent = recentEventLines(run.events)
  if (recent.length) {
    lines.push('')
    lines.push('最近事件：')
    lines.push(...recent)
  }
  return lines.join('\n')
}

function recordGateVerdict(cfg: PipelineConfig, run: Run, verdict: ApprovalVerdict): void {
  if (verdict.reason_code === GATE_ALREADY_APPLIED) return
  if (verdict.ok && verdict.decision === 'approved') {
    appendEvent(cfg, run, 'status', `门禁 ${verdict.gate_id || ''} 已批准（EVT_GATE_APPROVED）`, verdict.step_id)
    return
  }
  if (verdict.ok && verdict.decision === 'rejected') {
    appendEvent(cfg, run, 'warn', `门禁 ${verdict.gate_id || ''} 已拒绝（EVT_GATE_REJECTED）`, verdict.step_id)
    return
  }
  appendEvent(
    cfg,
    run,
    'warn',
    `门禁未通过 ${verdict.reason_code}（EVT_GATE_REJECTED）`,
    verdict.step_id,
  )
}

function gateVerdictText(run: Run, epic: Epic | null, verdict: ApprovalVerdict): string {
  if (verdict.ok && verdict.decision === 'rejected') {
    return `已拒绝门禁 ${verdict.gate_id || ''}，流水线未继续。\n\n${formatRun(run, epic)}`
  }
  if (!verdict.ok && verdict.reason_code === 'GATE_ARTIFACT_CHANGED') {
    return [`产物已变化，旧凭证作废（GATE_ARTIFACT_CHANGED）。请用新凭证重新批准。`, '', formatRun(run, epic)].join('\n')
  }
  if (!verdict.ok && verdict.reason_code === 'GATE_EXPIRED') {
    return [`凭证已过期（GATE_EXPIRED），未放行。请用新凭证再决定。`, '', formatRun(run, epic)].join('\n')
  }
  return `门禁未通过：${verdict.reason_code}\n\n${formatRun(run, epic)}`
}

function alreadyAppliedText(run: Run, epic: Epic | null): string {
  return `门禁已批准，任务已在继续。\n\n${formatRun(run, epic)}`
}

function settleGate(
  ctx: Context,
  cfg: PipelineConfig,
  run: Run,
  token: string,
  action: 'approve' | 'reject',
): string {
  const epic = loadEpic(cfg, run.epic_id)
  if (!epic) return `任务账本缺失：${run.epic_id}`
  const waiverHeld =
    run.status === 'needs_human_review' &&
    Boolean(run.validate_waiver_pending?.token) &&
    run.steps.find((item) => item.step_id === '6')?.evidence?.reason_code === VALIDATE_UNVERIFIED
  if (waiverHeld) {
    if (action === 'reject') return `未批准验证豁免，任务仍停在未验证。\n\n${formatRun(run, epic)}`
    if (isRunActive(run.id)) return `任务正在执行中：${run.id}\n\n${formatRun(run, epic)}`
    const waiverLock = acquireWorkspaceLock(cfg, run.workspace)
    if (!waiverLock.ok) {
      return [LOCK_HELD, `该工程正在被另一个进程执行（pid ${waiverLock.pid}），未处理验证豁免。`].join('\n')
    }
    bindRunLock(run.id, waiverLock.release)
    let waiverHanded = false
    try {
      const verdict = resumeAfterValidateWaiver(run, epic, token)
      if (!verdict.ok) return `验证豁免未通过（${verdict.reason_code}），未推进。\n\n${formatRun(run, epic)}`
      saveEpic(cfg, epic)
      saveRun(cfg, run)
      startRunInBackground(ctx as unknown as PipelineCtx, cfg, epic, run)
      waiverHanded = true
      return `已批准验证豁免，任务从第 6 步继续。\n\n${formatRun(run, epic)}`
    } finally {
      if (!waiverHanded) releaseRunLock(run.id)
    }
  }
  if (run.status === 'waiting_gate') noteGateTimeout(cfg, run)
  if (run.status !== 'waiting_gate') {
    const verdict = reconcileConcurrentApproval(run, decideApproval(run, epic, token, action))
    if (verdict.reason_code === GATE_ALREADY_APPLIED) return alreadyAppliedText(run, epic)
    recordGateVerdict(cfg, run, verdict)
    saveRun(cfg, run)
    return gateVerdictText(run, epic, verdict)
  }
  if (isRunActive(run.id)) return `任务正在执行中：${run.id}\n\n${formatRun(run, epic)}`
  const lock = acquireWorkspaceLock(cfg, run.workspace)
  if (!lock.ok) {
    const latest = loadRun(cfg, run.id)
    if (latest && latest.status === 'running' && !latest.pending_gate) {
      const verdict = reconcileConcurrentApproval(latest, decideApproval(latest, epic, token, action))
      if (verdict.reason_code === GATE_ALREADY_APPLIED) return alreadyAppliedText(latest, epic)
    }
    return [LOCK_HELD, `该工程正在被另一个进程执行（pid ${lock.pid}），未处理门禁。`].join('\n')
  }
  bindRunLock(run.id, lock.release)
  let handed = false
  try {
    recordGateWaitIfAny(cfg, run, epic)
    const verdict = reconcileConcurrentApproval(run, decideApproval(run, epic, token, action))
    if (verdict.reason_code === GATE_ALREADY_APPLIED) return alreadyAppliedText(run, epic)
    recordGateVerdict(cfg, run, verdict)
    saveRun(cfg, run)
    if (shouldResumeAfterApproval(verdict)) {
      startRunInBackground(ctx as unknown as PipelineCtx, cfg, epic, run)
      handed = true
      return `已批准门禁 ${verdict.gate_id || ''}，任务继续。\n\n${formatRun(run, epic)}`
    }
    return gateVerdictText(run, epic, verdict)
  } finally {
    if (!handed) releaseRunLock(run.id)
  }
}

function resolveRun(
  cfg: PipelineConfig,
  runId: string,
  sessionId: string,
  workspace = '',
): Run | null {
  return resolveStoredRun(cfg, runId, sessionId, workspace)
}

interface SkillFrontmatter {
  body: string
  meta: Record<string, string>
}

function parseFrontmatter(raw: string): SkillFrontmatter {
  const text = String(raw || '').replace(/\r\n/g, '\n')
  if (!text.startsWith('---\n')) return { body: text, meta: {} }
  const end = text.indexOf('\n---', 4)
  if (end < 0) return { body: text, meta: {} }
  const head = text.slice(4, end)
  const body = text.slice(end + 4).replace(/^\n+/, '')
  const meta: Record<string, string> = {}
  for (const line of head.split('\n')) {
    const m = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/)
    if (!m) continue
    meta[m[1]] = m[2].replace(/^["']|["']$/g, '').trim()
  }
  return { body, meta }
}

function registerSkills(ctx: Context): void {
  const skills = ctx.get('skills') as
    | { register(skill: Record<string, unknown>): () => void }
    | undefined
  if (!skills?.register) return

  const root = fileURLToPath(new URL('../skills', import.meta.url))
  if (!existsSync(root)) return
  const disposers: Array<() => void> = []
  for (const dir of readdirSync(root, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue
    const file = join(root, dir.name, 'SKILL.md')
    if (!existsSync(file)) continue
    try {
      const { body, meta } = parseFrontmatter(readFileSync(file, 'utf8'))
      const skillName = meta.name || dir.name
      if (!skillName) continue
      const description = meta.description || oneLine(body.split('\n').find(Boolean) || skillName, 160)
      const dispose = skills.register({
        name: skillName,
        description,
        whenToUse: meta.whenToUse || undefined,
        content: body,
        source: 'bundled',
      })
      if (typeof dispose === 'function') disposers.push(dispose)
    } catch (err) {
      console.warn(`[dev-pipeline] 技能 ${dir.name} 注册失败：${String(err)}`)
    }
  }
  if (disposers.length) {
    ctx.effect(() => () => {
      for (const dispose of disposers.reverse()) {
        try {
          dispose()
        } catch {
          /* ignore */
        }
      }
    })
  }
}

export function apply(ctx: Context): void {
  // 输入栏开关与流水线时间轴走 :18793。项目桌面打包已改走对话写码 :18791，勿再把桌面指回本口。
  let switchServer: { close: () => Promise<void> } | null = null
  void startComposerSwitchServer()
    .then((started) => {
      switchServer = started
      console.log(`[dev-pipeline] 输入栏开关与时间轴 API ${started.url}`)
    })
    .catch((err) => {
      console.warn(`[dev-pipeline] 输入栏开关未监听：${String(err)}`)
    })
  ctx.effect(() => () => {
    setPipelineApiHandlers(null)
    void switchServer?.close().catch(() => {
      /* 宿主退出时端口可能已经关掉 */
    })
  })

  setReviewCardSender({
    async send(card) {
      try {
        const spec = '@zhongruan/dsh-automations/gate-card'
        const mod = (await import(spec)) as {
          sendGateReviewCard(input: typeof card): Promise<ReviewCardDelivery>
        }
        return await mod.sendGateReviewCard(card)
      } catch {
        return { ok: false, status: 'skipped', reason: 'CARD_SENDER_UNAVAILABLE' }
      }
    },
  })
  const bootCfg = loadConfig()
  try {
    const recovered = recoverOrphanedRuns(bootCfg)
    if (recovered > 0) console.log(`[dev-pipeline] 已把 ${recovered} 个遗留任务改为 paused`)
    const released = resumeGatesThatNoLongerEscalate(ctx, bootCfg)
    if (released > 0) console.log(`[dev-pipeline] 已自动继续 ${released} 个不再升级的门禁任务`)
    const revalidated = resumeUnverifiedWhenCommandsExist(ctx, bootCfg)
    if (revalidated > 0) console.log(`[dev-pipeline] 已重新验证 ${revalidated} 个先前没有命令的任务`)
  } catch (err) {
    console.warn(`[dev-pipeline] 恢复遗留任务失败：${String(err)}`)
  }
  registerSkills(ctx)
  setPipelineApiHandlers({
    getUi(runId) {
      const cfg = loadConfig()
      const run = resolveRun(cfg, runId, '')
      if (!run) return { ok: false, summary: '没有找到流水线任务。', pipeline_ui: null }
      const epic = loadEpic(cfg, run.epic_id)
      return {
        ok: true,
        summary: formatRun(run, epic),
        pipeline_ui: buildPipelineUi(run, epic, getPipelineLive(run.id)),
      }
    },
    getLatestUi() {
      const cfg = loadConfig()
      const rows = listRuns(cfg)
      const open = rows.find((r) => OPEN_STATUS.has(r.status))
      const run = open || rows[0]
      if (!run) return { ok: false, summary: '还没有流水线任务。', pipeline_ui: null }
      const epic = loadEpic(cfg, run.epic_id)
      return {
        ok: true,
        summary: formatRun(run, epic),
        pipeline_ui: buildPipelineUi(run, epic, getPipelineLive(run.id)),
      }
    },
    async act(req) {
      const cfg = loadConfig()
      const run = resolveRun(cfg, req.run_id, '')
      if (!run) return { ok: false, summary: '没有找到流水线任务。', pipeline_ui: null }
      const epic = loadEpic(cfg, run.epic_id)
      if (!epic) {
        return { ok: false, summary: `任务账本缺失：${run.epic_id}`, pipeline_ui: null }
      }
      if (req.action === 'status') {
        return { ok: true, summary: formatRun(run, epic), pipeline_ui: buildPipelineUi(run, epic) }
      }
      if (req.action === 'approve' || req.action === 'reject') {
        const token = String(req.token || run.pending_gate?.token || '').trim()
        if (!token) {
          return {
            ok: false,
            summary: '缺少门禁凭证，无法审批。',
            pipeline_ui: buildPipelineUi(run, epic),
          }
        }
        const text = settleGate(ctx, cfg, run, token, req.action === 'approve' ? 'approve' : 'reject')
        const latest = loadRun(cfg, run.id) || run
        const latestEpic = loadEpic(cfg, latest.epic_id) || epic
        const approved =
          req.action === 'approve' &&
          latest.status !== 'waiting_gate' &&
          !latest.pending_gate
        const rejected = req.action === 'reject' && latest.status === 'failed'
        return {
          ok: approved || rejected,
          summary: text,
          pipeline_ui: buildPipelineUi(latest, latestEpic),
        }
      }
      if (req.action === 'confirm') {
        if (isRunActive(run.id)) {
          return {
            ok: false,
            summary: '任务正在执行中，无需确认。',
            pipeline_ui: buildPipelineUi(run, epic),
          }
        }
        if (run.status !== 'waiting_hitl' && run.status !== 'paused') {
          return {
            ok: false,
            summary: `当前状态为 ${STATUS_ZH[run.status] || run.status}，没有可确认的写码单。`,
            pipeline_ui: buildPipelineUi(run, epic),
          }
        }
        const impl = epic.artifacts.implement
        if (!impl?.confirm_token) {
          return {
            ok: false,
            summary: impl?.job_id
              ? `写码已经开工（Job ${impl.job_id}），无需重复确认。`
              : '当前任务没有待确认的写码确认单。',
            pipeline_ui: buildPipelineUi(run, epic),
          }
        }
        const token = impl.confirm_token
        if (run.fix_round === 0) {
          try {
            epic.artifacts.scope_baseline = await snapshotScope(epic.workspace)
            saveEpic(cfg, epic)
          } catch (err) {
            return {
              ok: false,
              summary: `无法记录写码前基线：${String(err)}`,
              pipeline_ui: buildPipelineUi(run, epic),
            }
          }
        }
        const lock = acquireWorkspaceLock(cfg, run.workspace)
        if (!lock.ok) {
          return {
            ok: false,
            summary: [LOCK_HELD, `该工程正在被另一个进程执行（pid ${lock.pid}），未确认开工。`].join(
              '\n',
            ),
            pipeline_ui: buildPipelineUi(run, epic),
          }
        }
        bindRunLock(run.id, lock.release)
        let handed = false
        try {
          const nonce = await issueNonce(cfg.cursorChatBase, HITL_CONFIRM_ACTION, {
            confirm_token: token,
          })
          const started = await confirmStart(cfg.cursorChatBase, {
            confirmToken: token,
            nonce,
            expectedRunId: run.id,
          })
          epic.artifacts.implement = {
            job_id: started.job_id,
            status: started.job?.status || 'running',
            detail: '',
            changed_files: [],
            deleted_files: [],
            gate: { class: 'running', reason: '写码进行中', summary: '写码进行中' },
            started_at: new Date().toISOString(),
            ended_at: '',
          }
          saveEpic(cfg, epic)
          run.status = 'running'
          run.error = ''
          run.ended_at = ''
          appendEvent(cfg, run, 'status', `已确认写码：${started.job_id}`, '5')
          saveRun(cfg, run)
          startRunInBackground(ctx as unknown as PipelineCtx, cfg, epic, run)
          handed = true
          return {
            ok: true,
            summary: `已确认开工：${started.job_id}`,
            pipeline_ui: buildPipelineUi(run, epic),
          }
        } catch (err) {
          return {
            ok: false,
            summary: `确认失败：${String(err)}`,
            pipeline_ui: buildPipelineUi(run, epic),
          }
        } finally {
          if (!handed) releaseRunLock(run.id)
        }
      }
      if (req.action === 'accept') {
        if (run.status !== 'waiting_acceptance') {
          return {
            ok: false,
            summary: '当前不是待验收，未改动。',
            pipeline_ui: buildPipelineUi(run, epic),
          }
        }
        const ids = Array.isArray(req.checked_ids) ? req.checked_ids : []
        const lock = acquireWorkspaceLock(cfg, run.workspace)
        if (!lock.ok) {
          return {
            ok: false,
            summary: '工作区正被占用，本次未改动验收。',
            pipeline_ui: buildPipelineUi(run, epic),
          }
        }
        try {
          if (epic.artifacts.pr && !epic.artifacts.pr.skipped && epic.artifacts.pr.url) {
            const refresh: StepContext = {
              ctx: ctx as unknown as StepContext['ctx'],
              cfg,
              epic,
              run,
              signal: new AbortController().signal,
              log() {},
              save() {
                saveEpic(cfg, epic)
                saveRun(cfg, run)
              },
              guardDelivery: () => ({ ok: true, reason_code: '' }),
              note: () => {},
              live: () => {},
            }
            await ensureCi(refresh, true)
          }
          const verdict = submitAcceptance(epic, run, ids)
          appendEvent(
            cfg,
            run,
            verdict.ok ? 'status' : 'warn',
            verdict.ok ? '验收通过，流水线完成' : `验收未通过：${verdict.reason_code}`,
            '11',
          )
          saveEpic(cfg, epic)
          saveRun(cfg, run)
          return {
            ok: verdict.ok,
            summary: formatRun(run, epic),
            pipeline_ui: buildPipelineUi(run, epic),
          }
        } finally {
          lock.release()
        }
      }
      if (req.action === 'pause') {
        const verdict = requestPause(cfg, epic, run)
        const latest = loadRun(cfg, run.id) || run
        const latestEpic = loadEpic(cfg, latest.epic_id) || epic
        if (verdict === 'rejected') {
          return {
            ok: false,
            summary: `当前状态为 ${STATUS_ZH[latest.status] || latest.status}，不能暂停。`,
            pipeline_ui: buildPipelineUi(latest, latestEpic, getPipelineLive(latest.id)),
          }
        }
        return {
          ok: true,
          summary: verdict === 'already' ? '任务已经暂停。' : `已暂停：${latest.id}`,
          pipeline_ui: buildPipelineUi(latest, latestEpic, getPipelineLive(latest.id)),
        }
      }
      if (req.action === 'resume') {
        if (isRunActive(run.id)) {
          return {
            ok: false,
            summary: '暂停还在收尾，请稍后再继续。',
            pipeline_ui: buildPipelineUi(run, epic, getPipelineLive(run.id)),
          }
        }
        if (run.status !== 'paused') {
          return {
            ok: false,
            summary: `当前状态为 ${STATUS_ZH[run.status] || run.status}，没有可继续的暂停。`,
            pipeline_ui: buildPipelineUi(run, epic),
          }
        }
        const lock = acquireWorkspaceLock(cfg, run.workspace)
        if (!lock.ok) {
          return {
            ok: false,
            summary: [LOCK_HELD, `该工程正在被另一个进程执行（pid ${lock.pid}），未继续。`].join('\n'),
            pipeline_ui: buildPipelineUi(run, epic),
          }
        }
        bindRunLock(run.id, lock.release)
        try {
          run.pause_requested = false
          run.status = 'running'
          run.error = ''
          run.ended_at = ''
          appendEvent(cfg, run, 'status', '从暂停继续', run.current_step)
          saveRun(cfg, run)
          startRunInBackground(ctx as unknown as PipelineCtx, cfg, epic, run)
          return {
            ok: true,
            summary: `已继续：${run.id}`,
            pipeline_ui: buildPipelineUi(run, epic, getPipelineLive(run.id)),
          }
        } catch (err) {
          releaseRunLock(run.id)
          return {
            ok: false,
            summary: `继续失败：${String(err)}`,
            pipeline_ui: buildPipelineUi(run, epic),
          }
        }
      }
      if (req.action === 'skip_review') {
        if (isRunActive(run.id)) {
          return {
            ok: false,
            summary: '任务正在执行中，无法跳过复核。',
            pipeline_ui: buildPipelineUi(run, epic),
          }
        }
        const lock = acquireWorkspaceLock(cfg, run.workspace)
        if (!lock.ok) {
          return {
            ok: false,
            summary: [LOCK_HELD, `该工程正在被另一个进程执行（pid ${lock.pid}），未跳过复核。`].join(
              '\n',
            ),
            pipeline_ui: buildPipelineUi(run, epic),
          }
        }
        bindRunLock(run.id, lock.release)
        let handed = false
        try {
          const latest = loadRun(cfg, run.id) || run
          if (!resumeAfterReviewUnavailable(latest)) {
            return {
              ok: false,
              summary: '当前不是「模型复核不可用」待人工，未跳过。',
              pipeline_ui: buildPipelineUi(latest, epic),
            }
          }
          appendEvent(cfg, latest, 'warn', '人工跳过模型复核，从第 8 步继续', '7')
          saveRun(cfg, latest)
          startRunInBackground(ctx as unknown as PipelineCtx, cfg, epic, latest)
          handed = true
          return {
            ok: true,
            summary: `已跳过模型复核，继续：${latest.id}`,
            pipeline_ui: buildPipelineUi(latest, epic),
          }
        } finally {
          if (!handed) releaseRunLock(run.id)
        }
      }
      return { ok: false, summary: '不支持的动作', pipeline_ui: buildPipelineUi(run, epic) }
    },
  })
  ctx.tools.register(
    defineTool({
      name: 'zr_pipeline_start',
      description:
        '【需求到上线·一体化流水线】一句话开跑：需求采集 → PRD → 读库 → 计划 → 写码（复用对话写码插件）→ 机器验证 → 复核 → 提交 → PR → 部署 → 验收。' +
        'workspace 必须是当前工程绝对路径；任务在后台执行，本工具立即返回 run_id。' +
        '示例：「用一体化流水线把这个需求做完：登录页增加记住密码」；「在 /path/to/repo 跑流水线：修复订单导出乱码」。' +
        '输入栏「一体化」开关打开时，用户的开发需求走本工具，即使用户没说「流水线」。开关关闭时直接拒绝。' +
        '开关关闭且用户只想改代码时，才用 zr_cchat_begin。' +
        '进度只在对话区 Agent 轨时间轴卡逐步展示；禁止向用户输出 Markdown 表格、步骤清单或进度复述；调用后不要输出任何文字（包括「(流水线进度请见时间轴卡)」这类括注占位），直接结束本轮发言。',
      parameters: {
        workspace: {
          type: 'string',
          required: true,
          description: '当前工程绝对路径（支持 ~/…）',
        },
        message: {
          type: 'string',
          required: true,
          description: '用户本轮需求原文；不要自行扩写成行业模板',
        },
        mode: {
          type: 'string',
          enum: ['auto', 'manual'],
          description: 'auto=自动确认写码（默认）；manual=第 5 步等待 zr_pipeline_confirm',
        },
        restart: {
          type: 'boolean',
          description:
            '工程已有正在执行的任务时，是否放弃它并新建（默认 false）；未执行中的旧任务在新需求下会自动接管，无需传',
        },
        images: {
          type: 'string',
          description:
            '可选附图：JSON 数组（本机绝对路径、data:image base64 或 {"path":"..."}），也可传单个路径；第 5 步会转交给写码服务，http(s) 链接不支持',
        },
      },
      timeoutMs: 60_000,
      output: TEXT_OUTPUT,
      async execute(args, exec) {
        const blocked = refuseIfSwitchOff()
        if (blocked) return blocked
        let workspace = ''
        try {
          workspace = normalizeWorkspace(args.workspace)
        } catch (err) {
          return `工程目录不可用：${String(err)}`
        }
        const cfg = loadConfig(workspace)
        const sessionId = execSessionId(exec)
        const mode = args.mode === 'manual' ? 'manual' : 'auto'

        const openRuns = listRuns(cfg).filter(
          (r) => r.workspace === workspace && OPEN_STATUS.has(r.status),
        )
        const decision = decideStartGate(
          openRuns.map((r) => ({ id: r.id, status: r.status, active: isRunActive(r.id) })),
          String(args.message || ''),
          args.restart === true,
        )
        const replaced: string[] = []
        if (decision.action === 'blocked') {
          const live = inspectWorkspaceLock(cfg, workspace)
          const acting = isRunActive(decision.runId)
          return [
            live.held && live.pid !== process.pid ? LOCK_HELD : '',
            acting
              ? `该工程有正在执行的任务（${decision.runId}）。确要放弃它并按本轮需求重开，请再调 zr_pipeline_start 并传 restart: true，message 用用户原话。`
              : `该工程有未完成的任务（${decision.runId}）。接着做同一件事请调用 zr_pipeline_advance；确要放弃它并按本轮需求重开，请再调 zr_pipeline_start 并传 restart: true，message 用用户原话。`,
            '一句话向用户说明即可，不要贴步骤表或长清单。',
          ]
            .filter(Boolean)
            .join('\n')
        }
        if (decision.replaced.length) {
          const live = inspectWorkspaceLock(cfg, workspace)
          if (live.held && live.pid !== process.pid) {
            return [
              LOCK_HELD,
              `该工程正在被另一个进程执行（pid ${live.pid}），未放弃对方的任务。`,
            ].join('\n')
          }
          for (const id of decision.replaced) {
            const old = openRuns.find((r) => r.id === id)
            if (!old) continue
            const stopped = await stopRun(cfg, old)
            if (!stopped) {
              return `旧任务仍在退出（${id}），请稍后再试；不要并发重跑。`
            }
            replaced.push(id)
          }
        }

        const lock = acquireWorkspaceLock(cfg, workspace)
        if (!lock.ok) {
          return [LOCK_HELD, `该工程正在被另一个进程执行（pid ${lock.pid}），未新建。`].join('\n')
        }

        const inline = prepareInlineImages([
          ...parseImages(args.images),
          ...extractExecImages(exec),
        ])
        let run: Run | null = null
        let epic: Epic | null = null
        try {
          const created = createRun({
            cfg,
            workspace,
            message: String(args.message || ''),
            sessionId,
            mode,
            images: [...new Set(inline.images)].slice(0, 8),
          })
          run = created.run
          epic = created.epic
          bindRunLock(run.id, lock.release)
          appendEvent(cfg, run, 'status', '流水线任务已创建', '1')
          saveRun(cfg, run)
          startRunInBackground(ctx as unknown as PipelineCtx, cfg, epic, run)
        } catch (err) {
          if (run) releaseRunLock(run.id)
          else lock.release()
          return `启动失败：${String(err)}`
        }

        // 成功即结束本回合：宿主在提交本工具结果后直接收尾，模型无法再补文字气泡。
        try {
          exec.concludeTurn()
        } catch {
          /* 旧宿主没有该能力时退回下方文字约束 */
        }
        return [
          `已启动：${run.id}`,
          ...(replaced.length ? [`已放弃旧任务 ${replaced.join('、')}，按本轮需求重开。`] : []),
          `工程：${workspace}`,
          `模式：${mode}${cfg.autoRun ? '' : '（配置 autoRun=false，第 5 步会等待确认）'}`,
          '进度在对话区时间轴卡内实时展示（一步完成才进入下一步）。',
          '不要向用户输出步骤表或文字进度复述；直接结束本轮发言。',
          ...(inline.warnings.length
            ? ['附图提醒：', ...inline.warnings.map((w) => `- ${w}`)]
            : []),
          ...(cfg.warnings.length ? ['配置提醒：', ...cfg.warnings.map((w) => `- ${w}`)] : []),
        ].join('\n')
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'zr_pipeline_status',
      description:
        '查看一体化流水线任务进度：各步状态、当前步、失败详情、PR/部署/验收结果。' +
        '不传 run_id 时取当前会话最近一次任务。示例：「流水线跑到哪了」「看看刚才那个任务」。' +
        '进度以对话区时间轴卡为准；禁止把返回内容改写成 Markdown 表格贴给用户；可回复留空，但不要写「(流水线进度请见时间轴卡)」这类括注占位。',
      parameters: {
        run_id: {
          type: 'string',
          description: '任务 id（可只传前缀）；不传则取当前会话最近任务',
        },
      },
      timeoutMs: 30_000,
      output: TEXT_OUTPUT,
      async execute(args, exec) {
        const sessionId = execSessionId(exec)
        const cfg = loadConfig()
        const run = resolveRun(cfg, String(args.run_id || ''), sessionId)
        if (!run) return '没有找到流水线任务。用 zr_pipeline_start 启动一个。'
        if (run.status === 'waiting_gate') noteGateTimeout(cfg, run)
        const epic = loadEpic(cfg, run.epic_id)
        return formatRun(run, epic)
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'zr_pipeline_unfreeze',
      description:
        '解除冻结，任务回到暂停，不自动继续。只有已冻结的任务可以解冻。示例：「解冻这个任务」。',
      parameters: {
        run_id: { type: 'string', description: '任务 id，可只传前缀；不传取当前会话最近任务' },
      },
      timeoutMs: 30_000,
      output: TEXT_OUTPUT,
      async execute(args, exec) {
        const blocked = refuseIfSwitchOff()
        if (blocked) return blocked
        const cfg = loadConfig()
        const found = resolveRun(cfg, String(args.run_id || ''), execSessionId(exec))
        if (!found) return '没有找到流水线任务。'
        if (found.status !== 'frozen') return '当前不是冻结状态，未解冻。'
        const lock = acquireWorkspaceLock(cfg, found.workspace)
        if (!lock.ok) return '工作区正被占用，未解冻。'
        try {
          const run = loadRun(cfg, found.id)
          const epic = run ? loadEpic(cfg, run.epic_id) : null
          if (!run || run.status !== 'frozen') return '当前不是冻结状态，未解冻。'
          unfreezeRun(cfg, run)
          appendEvent(cfg, run, 'warn', '已解冻，任务回到暂停', run.current_step)
          saveRun(cfg, run)
          return formatRun(run, epic)
        } finally {
          lock.release()
        }
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'zr_pipeline_advance',
      description:
        '继续一个暂停或等待中的流水线任务（后台执行）。' +
        '若第 5 步在等确认，请改用 zr_pipeline_confirm。示例：「继续那个流水线」「接着跑」。',
      parameters: {
        run_id: { type: 'string', description: '任务 id，可只传前缀；不传取当前会话最近任务' },
      },
      timeoutMs: 30_000,
      output: TEXT_OUTPUT,
      async execute(args, exec) {
        const switchOff = refuseIfSwitchOff()
        if (switchOff) return switchOff
        const sessionId = execSessionId(exec)
        const cfg = loadConfig()
        const run = resolveRun(cfg, String(args.run_id || ''), sessionId)
        if (!run) return '没有找到流水线任务。'
        if (isRunActive(run.id)) return `任务正在执行中：${run.id}\n\n${formatRun(run, loadEpic(cfg, run.epic_id))}`
        if (run.status === 'succeeded') return `任务已完成，无需继续。\n\n${formatRun(run, loadEpic(cfg, run.epic_id))}`
        if (run.status === 'cancelled') return `任务已取消；如需重跑请用 zr_pipeline_start。`
        if (run.status === 'frozen') {
          const frozenEpic = loadEpic(cfg, run.epic_id)
          const ticket = frozenEpic?.artifacts.ticket
          const lead =
            ticket?.reason_code === 'ACCEPTANCE_REPEAT_REJECT'
              ? `连续验收不通过，已冻结并生成人工工单 ${ticket.ticket_id}。不再自动回退。解冻请调用 zr_pipeline_unfreeze。`
              : '任务已冻结（EVT_AUDIT_INTEGRITY_ALERT）。提交、推送和部署已拒绝。解冻请调用 zr_pipeline_unfreeze。'
          return [lead, '', formatRun(run, frozenEpic)].join('\n')
        }
        if (run.status === 'needs_human_review') {
          const heldEpic = loadEpic(cfg, run.epic_id)
          return [humanReviewLead(run, heldEpic), '', formatRun(run, heldEpic)].join('\n')
        }
        const blocked = resumeBlockedReason(run)
        if (blocked) {
          return [
            `回退对账未通过（${blocked}），任务保持挂起。`,
            '',
            formatRun(run, loadEpic(cfg, run.epic_id)),
          ].join('\n')
        }
        if (run.status === 'failed') {
          return [
            `任务已失败：${run.error}`,
            '修复环境或配置后，请用 zr_pipeline_start 重新开跑（失败任务不自动续跑，避免半成品重复提交）。',
            '',
            formatRun(run, loadEpic(cfg, run.epic_id)),
          ].join('\n')
        }
        if (run.status === 'waiting_acceptance') {
          return [
            '任务停在验收。请调用 zr_pipeline_accept，未全部勾选不能完成。',
            '',
            formatRun(run, loadEpic(cfg, run.epic_id)),
          ].join('\n')
        }
        if (run.status === 'waiting_gate') {
          const gate = run.pending_gate
          const where = gate ? `门禁 ${gate.gate_id}（第 ${gate.step_id} 步之后）` : '门禁'
          return [
            `任务停在${where}。批准后才能继续，不能用 zr_pipeline_advance 跳过。`,
            '',
            formatRun(run, loadEpic(cfg, run.epic_id)),
          ].join('\n')
        }

        const epic = loadEpic(cfg, run.epic_id)
        if (!epic) return `任务账本缺失：${run.epic_id}`
        if (run.status === 'waiting_hitl' && epic.artifacts.implement?.confirm_token) {
          return '第 5 步正在等待确认；请调用 zr_pipeline_confirm，不要用 advance。'
        }

        const lock = acquireWorkspaceLock(cfg, run.workspace)
        if (!lock.ok) {
          return [LOCK_HELD, `该工程正在被另一个进程执行（pid ${lock.pid}），未继续。`].join('\n')
        }
        bindRunLock(run.id, lock.release)
        try {
          run.status = 'running'
          run.error = ''
          run.ended_at = ''
          appendEvent(cfg, run, 'status', '人工继续任务', run.current_step)
          saveRun(cfg, run)
          startRunInBackground(ctx as unknown as PipelineCtx, cfg, epic, run)
        } catch (err) {
          releaseRunLock(run.id)
          return `继续失败：${String(err)}`
        }
        return `已继续：${run.id}\n\n${formatRun(run, epic)}`
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'zr_pipeline_confirm',
      description:
        '确认第 5 步的写码确认单并开工（autoRun=false 或 mode=manual 时需要）。' +
        '确认后在后台等待写码完成并继续后续步骤。示例：「确认开工」「同意这次写码」。',
      parameters: {
        run_id: { type: 'string', description: '任务 id，可只传前缀；不传取当前会话最近等待确认的任务' },
      },
      timeoutMs: 120_000,
      output: TEXT_OUTPUT,
      async execute(args, exec) {
        const blocked = refuseIfSwitchOff()
        if (blocked) return blocked
        const sessionId = execSessionId(exec)
        const cfg = loadConfig()
        const run = resolveRun(cfg, String(args.run_id || ''), sessionId)
        if (!run) return '没有找到流水线任务。'
        if (isRunActive(run.id) || (run.status !== 'waiting_hitl' && run.status !== 'paused')) {
          if (run.status === 'succeeded') return '任务已完成，无需确认。'
          if (run.status === 'running' || run.status === 'queued') {
            return '任务正在执行中，无需确认。'
          }
          return `当前任务状态为 ${STATUS_ZH[run.status] || run.status}，没有可确认的写码单。`
        }
        const epic = loadEpic(cfg, run.epic_id)
        if (!epic) return `任务账本缺失：${run.epic_id}`
        const impl = epic.artifacts.implement
        if (!impl?.confirm_token) {
          if (impl?.job_id) {
            return `写码已经开工（Job ${impl.job_id}），无需重复确认。用 zr_pipeline_status 查看进度。`
          }
          return '当前任务没有待确认的写码确认单。'
        }

        const token = impl.confirm_token
        // 等待确认期间用户可能改过文件；首轮开工前重拍基线，避免把等待期改动算成本次写码。
        // 打回轮次不能重拍，否则上一轮写码成果会被当成基线，提交时漏掉。
        if (run.fix_round === 0) {
          try {
            epic.artifacts.scope_baseline = await snapshotScope(epic.workspace)
            saveEpic(cfg, epic)
          } catch (err) {
            return `无法记录写码前基线：${String(err)}`
          }
        }
        const lock = acquireWorkspaceLock(cfg, run.workspace)
        if (!lock.ok) {
          return [LOCK_HELD, `该工程正在被另一个进程执行（pid ${lock.pid}），未确认开工。`].join('\n')
        }
        bindRunLock(run.id, lock.release)
        let handed = false
        try {
          const nonce = await issueNonce(cfg.cursorChatBase, HITL_CONFIRM_ACTION, {
            confirm_token: token,
          })
          const started = await confirmStart(cfg.cursorChatBase, {
            confirmToken: token,
            nonce,
            expectedRunId: run.id,
          })
          epic.artifacts.implement = {
            job_id: started.job_id,
            status: started.job?.status || 'running',
            detail: '',
            changed_files: [],
            deleted_files: [],
            gate: { class: 'running', reason: '写码进行中', summary: '写码进行中' },
            started_at: new Date().toISOString(),
            ended_at: '',
          }
          saveEpic(cfg, epic)
          run.status = 'running'
          run.error = ''
          run.ended_at = ''
          appendEvent(cfg, run, 'status', `已确认写码：${started.job_id}`, '5')
          saveRun(cfg, run)
          startRunInBackground(ctx as unknown as PipelineCtx, cfg, epic, run)
          handed = true
          return `已确认开工：${started.job_id}\n任务在后台继续，用 zr_pipeline_status 查看进度。`
        } catch (err) {
          return `确认失败：${String(err)}\n\n确认单可能已过期；可调用 zr_pipeline_advance 重新生成（会重新进入第 5 步）。`
        } finally {
          if (!handed) releaseRunLock(run.id)
        }
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'zr_pipeline_approve',
      description:
        '批准当前挂起的门禁并继续。必须传入挂起时签发的审批凭证。' +
        '凭证过期、已使用、任务号不符，或挂起后产物已变化时拒绝，并且不会推进。' +
        '示例：「批准这个门禁」。',
      parameters: {
        run_id: { type: 'string', description: '任务 id，可只传前缀；不传取当前会话最近任务' },
        approval_token: { type: 'string', description: '挂起时签发的审批凭证' },
      },
      timeoutMs: 30_000,
      output: TEXT_OUTPUT,
      async execute(args, exec) {
        const blocked = refuseIfSwitchOff()
        if (blocked) return blocked
        const token = String(args.approval_token || '').trim()
        if (!token) return '缺少审批凭证，未推进。'
        const cfg = loadConfig()
        const run = resolveRun(cfg, String(args.run_id || ''), execSessionId(exec))
        if (!run) return '没有找到流水线任务。'
        return settleGate(ctx, cfg, run, token, 'approve')
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'zr_pipeline_reject',
      description:
        '拒绝当前挂起的门禁。必须传入审批凭证。拒绝后流水线不继续。' +
        '示例：「拒绝这个计划」。',
      parameters: {
        run_id: { type: 'string', description: '任务 id，可只传前缀；不传取当前会话最近任务' },
        approval_token: { type: 'string', description: '挂起时签发的审批凭证' },
      },
      timeoutMs: 30_000,
      output: TEXT_OUTPUT,
      async execute(args, exec) {
        const blocked = refuseIfSwitchOff()
        if (blocked) return blocked
        const token = String(args.approval_token || '').trim()
        if (!token) return '缺少审批凭证，未推进。'
        const cfg = loadConfig()
        const run = resolveRun(cfg, String(args.run_id || ''), execSessionId(exec))
        if (!run) return '没有找到流水线任务。'
        return settleGate(ctx, cfg, run, token, 'reject')
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'zr_pipeline_accept',
      description:
        '提交验收勾选。checked_ids 是 JSON 数组，例如 ["ac-1","ac-2","ac-3","ac-4","ac-5"]。' +
        '未全部勾选时保持等待验收，不会写成完成。',
      parameters: {
        run_id: { type: 'string', description: '任务 id，可只传前缀；不传取当前会话最近任务' },
        checked_ids: { type: 'string', description: '已勾选的验收编号，JSON 数组' },
      },
      timeoutMs: 30_000,
      output: TEXT_OUTPUT,
      async execute(args, exec) {
        const blocked = refuseIfSwitchOff()
        if (blocked) return blocked
        const ids = parseCheckedIds(args.checked_ids)
        if (ids === null) return '验收编号必须是 JSON 数组，例如 ["ac-1","ac-2"]。本次未改动。'
        const cfg = loadConfig()
        const found = resolveRun(cfg, String(args.run_id || ''), execSessionId(exec))
        if (!found) return '没有找到流水线任务。'
        if (found.status !== 'waiting_acceptance') return '当前不是待验收，未改动。'
        const lock = acquireWorkspaceLock(cfg, found.workspace)
        if (!lock.ok) return '工作区正被占用，本次未改动验收。'
        try {
          const run = loadRun(cfg, found.id)
          const epic = run ? loadEpic(cfg, run.epic_id) : null
          if (!run || !epic || run.status !== 'waiting_acceptance') return '当前不是待验收，未改动。'
          if (epic.artifacts.pr && !epic.artifacts.pr.skipped && epic.artifacts.pr.url) {
            const refresh: StepContext = {
              ctx: ctx as unknown as StepContext['ctx'],
              cfg,
              epic,
              run,
              signal: new AbortController().signal,
              log() {},
              save() {
                saveEpic(cfg, epic)
                saveRun(cfg, run)
              },
              guardDelivery: () => ({ ok: true, reason_code: '' }),
              note: () => {},
              live: () => {},
            }
            await ensureCi(refresh, true)
          }
          const verdict = submitAcceptance(epic, run, ids)
          appendEvent(
            cfg,
            run,
            verdict.ok ? 'status' : 'warn',
            verdict.ok ? '验收通过，流水线完成' : `验收未通过：${verdict.reason_code}`,
            '11',
          )
          saveEpic(cfg, epic)
          saveRun(cfg, run)
          return formatRun(run, epic)
        } finally {
          lock.release()
        }
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'zr_pipeline_rollback',
      description:
        '验收不通过时回退到指定步骤的检查点。会执行已配置的部署回切命令与已登记 down 脚本，再恢复文件。' +
        'target_step 例如 "6"。示例：「验收不通过，回到第 6 步」。',
      parameters: {
        run_id: { type: 'string', description: '任务 id，可只传前缀；不传取当前会话最近任务' },
        target_step: { type: 'string', description: '回退目标步骤编号，如 5 / 6 / 7 / 8' },
      },
      timeoutMs: 120_000,
      output: TEXT_OUTPUT,
      async execute(args, exec) {
        const blocked = refuseIfSwitchOff()
        if (blocked) return blocked
        const targetRaw = String(args.target_step || '').trim()
        if (!(STEP_IDS as readonly string[]).includes(targetRaw)) {
          return 'target_step 必须是 1–11 的步骤编号。本次未回退。'
        }
        const target = targetRaw as StepId
        const cfg = loadConfig()
        const found = resolveRun(cfg, String(args.run_id || ''), execSessionId(exec))
        if (!found) return '没有找到流水线任务。'
        if (found.status !== 'waiting_acceptance') return '当前不是待验收，不能回退。'
        const lock = acquireWorkspaceLock(cfg, found.workspace)
        if (!lock.ok) return '工作区正被占用，本次未回退。'
        try {
          const run = loadRun(cfg, found.id)
          const epic = run ? loadEpic(cfg, run.epic_id) : null
          if (!run || !epic || run.status !== 'waiting_acceptance') return '当前不是待验收，不能回退。'
          const outcome = await rollbackToCheckpoint(cfg, epic, run, target)
          if (!outcome.ok) {
            return `回退未完成（${outcome.reason_code}）。\n\n${formatRun(run, epic)}`
          }
          return `已回退到第 ${target} 步。\n\n${formatRun(run, epic)}`
        } finally {
          lock.release()
        }
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'zr_pipeline_metrics',
      description:
        '查看流水线运营指标：首次验收通过率、返工轮次、越权拦截、不可回退事故、人工介入分钟数。',
      parameters: {},
      timeoutMs: 15_000,
      output: TEXT_OUTPUT,
      async execute() {
        const cfg = loadConfig()
        const summary = summarizeMetrics(readMetrics(cfg.dataRoot))
        return formatMetricsSummary(summary)
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'zr_pipeline_pause',
      description:
        '暂停正在执行的一体化流水线。写码进行中会停掉当前写码，已改文件保留，任务不取消、不失败。继续用 zr_pipeline_advance。示例：「暂停流水线」「先停一下」。',
      parameters: {
        run_id: { type: 'string', description: '任务 id，可只传前缀；不传取当前会话最近任务' },
      },
      timeoutMs: 30_000,
      output: TEXT_OUTPUT,
      async execute(args, exec) {
        const sessionId = execSessionId(exec)
        const cfg = loadConfig()
        const run = resolveRun(cfg, String(args.run_id || ''), sessionId)
        if (!run) return '没有找到流水线任务。'
        const epic = loadEpic(cfg, run.epic_id)
        if (!epic) return `任务账本缺失：${run.epic_id}`
        const verdict = requestPause(cfg, epic, run)
        const latest = loadRun(cfg, run.id) || run
        if (verdict === 'rejected') {
          return `当前状态为 ${STATUS_ZH[latest.status] || latest.status}，不能暂停。\n\n${formatRun(latest, epic)}`
        }
        if (verdict === 'already') return `任务已经暂停。\n\n${formatRun(latest, epic)}`
        return `已暂停：${latest.id}\n\n${formatRun(latest, loadEpic(cfg, latest.epic_id) || epic)}`
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'zr_pipeline_cancel',
      description:
        '取消一体化流水线任务；若写码进行中会同时请求取消 Cursor Job。示例：「停止流水线」「取消这个任务」。',
      parameters: {
        run_id: { type: 'string', description: '任务 id，可只传前缀；不传取当前会话最近任务' },
      },
      timeoutMs: 30_000,
      output: TEXT_OUTPUT,
      async execute(args, exec) {
        const sessionId = execSessionId(exec)
        const cfg = loadConfig()
        const run = resolveRun(cfg, String(args.run_id || ''), sessionId)
        if (!run) return '没有找到流水线任务。'
        cancelRun(cfg, run)
        return `已取消：${run.id}`
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'zr_pipeline_list',
      description: '列出最近的流水线任务及状态。示例：「列出流水线任务」「最近跑了哪些需求」。',
      parameters: {
        limit: { type: 'integer', description: '返回条数，默认 8，最多 20' },
      },
      timeoutMs: 30_000,
      output: TEXT_OUTPUT,
      async execute(args) {
        const cfg = loadConfig()
        const limit = Math.max(1, Math.min(20, Number(args.limit) || 8))
        const rows = listRuns(cfg).slice(0, limit)
        if (!rows.length) return '还没有流水线任务。用 zr_pipeline_start 启动一个。'
        return rows
          .map((r) => {
            const step = r.steps.find((s) => s.step_id === r.current_step)
            return [
              `${r.id} · ${STATUS_ZH[r.status] || r.status} · 第 ${r.current_step} 步 ${step?.title || ''}`,
              `  ${oneLine(r.message || r.workspace, 120)}`,
              `  ${r.created_at}`,
            ].join('\n')
          })
          .join('\n\n')
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'zr_pipeline_config',
      description:
        '查看一体化流水线当前生效配置（写码地址、打回轮次、部署命令、验证命令、模型）与配置提醒。' +
        '示例：「流水线配置是什么」「部署命令配了吗」。',
      parameters: {
        workspace: { type: 'string', description: '可选：同时查看该工程的 .dsh/dev-pipeline.json 覆盖' },
      },
      timeoutMs: 30_000,
      output: TEXT_OUTPUT,
      async execute(args) {
        const workspace = String(args.workspace || '').trim()
        const cfg = loadConfig(workspace)
        const lines = [
          `数据目录：${cfg.dataRoot}`,
          `写码服务：${cfg.cursorChatBase}`,
          `自动开工：${cfg.autoRun ? '是' : '否（第 5 步等待确认）'}`,
          `自动推送：${cfg.push ? '是' : '否'}`,
          `打回上限：${cfg.maxFixRounds} 轮`,
          `部署重试：${cfg.maxDeployAttempts} 次`,
          `写码超时：${Math.round(cfg.cursorTimeoutMs / 60000)} 分钟`,
          `验证命令：${cfg.validateCommands.length ? cfg.validateCommands.join('；') : '未配置（第 6 步判未验证，不能提交）'}`,
          `部署命令：${cfg.deploy.command || '未配置（将探测工程 scripts/deploy.sh|safe-deploy.sh|dev-start.sh）'}`,
          `健康检查：${cfg.deploy.healthUrl || '未配置'}`,
          `模型：${cfg.llm.provider || '宿主默认'}/${cfg.llm.model || '宿主默认'}`,
        ]
        if (cfg.warnings.length) {
          lines.push('', '提醒：', ...cfg.warnings.map((w) => `- ${w}`))
        }
        lines.push(
          '',
          '配置文件：',
          `- 宿主级：${cfg.dataRoot}/config.json`,
          '- 工程级：<workspace>/.dsh/dev-pipeline.json',
          '- 环境变量：DEV_PIPELINE_AUTO_RUN / DEV_PIPELINE_PUSH / DEV_PIPELINE_MAX_FIX_ROUNDS 等',
        )
        return lines.join('\n')
      },
    }),
  )
}

/** 供自检脚本使用。 */
export { STEP_IDS, STEP_SKILLS, STEP_TITLES }
export type { Run, Epic, StepId }
