/** 流水线时间轴：给客户端卡片与本机 API 用的结构化状态。 */

import type { PipelineLiveUi } from './live.js'
import type { Epic, Run, RunEvent, StepId } from './types.js'
import { STEP_IDS, STEP_TITLES } from './types.js'

export interface PipelineStepWorkUi {
  ts: string
  kind: string
  message: string
}

export interface PipelineStepUi {
  step_id: StepId
  title: string
  status: string
  /** Agent 轨旁白：像「先读一下模板说明…」 */
  thought: string
  /** 工具块文案：像「读取文件 README.md」 */
  action: string
  /** 工具块图标类别 */
  action_kind: 'doc' | 'code' | 'shell' | 'review' | 'ship' | 'check'
  /** 本大步内的思考/执行明细（按时间顺序） */
  work: PipelineStepWorkUi[]
  summary: string
  detail: string
  attempts: number
  started_at: string
  ended_at: string
}

export interface PipelineEventUi {
  ts: string
  kind: string
  step_id: string
  message: string
}

export interface PipelineHitlUi {
  kind: 'gate' | 'confirm' | 'acceptance' | 'review' | ''
  title: string
  detail: string
  gate_id: string
  token: string
  /** 待人工原因码，例如 REVIEW_MODEL_UNAVAILABLE / VALIDATE_UNVERIFIED */
  reason_code: string
  ac_items: Array<{ id: string; text: string; checked: boolean }>
}

export interface PipelineRewindUi {
  round: number
  source: string
  reason: string
  must_fix: string[]
}

export interface PipelineUi {
  v: 1
  run_id: string
  epic_id: string
  status: string
  status_zh: string
  workspace: string
  mode: string
  current_step: StepId
  message: string
  error: string
  fix_round: number
  max_fix_rounds: number
  /** 打回写码时的说明；无打回则为 null */
  rewind: PipelineRewindUi | null
  done_count: number
  total_count: number
  /** 整段流水线开始时间，客户端用来走表 */
  started_at: string
  ended_at: string
  /** 最近一次落盘。暂停时客户端用它停住计时。 */
  updated_at: string
  steps: PipelineStepUi[]
  events: PipelineEventUi[]
  /** 当前步骤正在生成的思考/工具过程，仅进程内存在 */
  live: PipelineLiveUi | null
  hitl: PipelineHitlUi
  artifacts: {
    commit_sha: string
    pr_url: string
    deploy_summary: string
    job_id: string
  }
}

const STATUS_ZH: Record<string, string> = {
  queued: '排队中',
  running: '执行中',
  paused: '已暂停',
  waiting_hitl: '等待确认写码',
  waiting_gate: '等待门禁审核',
  waiting_acceptance: '等待验收',
  frozen: '已冻结',
  needs_human_review: '待人工处理',
  succeeded: '已完成',
  failed: '失败',
  cancelled: '已取消',
}

/** 已用时长，形如 03:12 或 1:03:12。无效起点返回空串。 */
export function formatElapsed(startIso: string, endMs = Date.now()): string {
  const start = Date.parse(startIso || '')
  if (!Number.isFinite(start)) return ''
  const sec = Math.max(0, Math.floor((endMs - start) / 1000))
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const s = sec % 60
  const pad = (n: number) => String(n).padStart(2, '0')
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`
}

function oneLine(text: string, max = 160): string {
  const line = String(text || '').replace(/\s+/g, ' ').trim()
  return line.length > max ? `${line.slice(0, max)}…` : line
}

function recentEvents(events: RunEvent[]): PipelineEventUi[] {
  return events.slice(-48).map((event) => ({
    ts: String(event.ts || ''),
    kind: String(event.kind || 'log'),
    step_id: String(event.step_id || ''),
    message: oneLine(event.message || '', 200),
  }))
}

/** 进度快照只差"已用"时间时视为同一条，避免同一句话刷满工作区。 */
function workKey(message: string): string {
  return oneLine(message, 400).replace(/已用\s+\d[\d:]*\s*·\s*/g, '')
}

function workForStep(
  events: RunEvent[],
  stepId: StepId,
  window?: { started_at?: string; ended_at?: string },
): PipelineStepWorkUi[] {
  const startMs = window?.started_at ? Date.parse(window.started_at) : NaN
  const endMs = window?.ended_at ? Date.parse(window.ended_at) : NaN
  const kept: Array<{ key: string; item: PipelineStepWorkUi }> = []
  for (const event of events) {
    if (String(event.step_id || '') !== stepId) continue
    const tsMs = Date.parse(String(event.ts || ''))
    if (Number.isFinite(startMs) && Number.isFinite(tsMs) && tsMs < startMs - 2000) continue
    if (Number.isFinite(endMs) && Number.isFinite(tsMs) && tsMs > endMs + 2000) continue
    const key = workKey(event.message || '')
    const item: PipelineStepWorkUi = {
      ts: String(event.ts || ''),
      kind: String(event.kind || 'log'),
      message: oneLine(event.message || '', 200),
    }
    const prev = kept[kept.length - 1]
    if (prev && prev.key === key) {
      // 保留最新一条（已用时间会更新），但不重复占行。
      prev.item = item
      continue
    }
    kept.push({ key, item })
  }
  return kept.slice(-40).map((entry) => entry.item)
}

function hitlFor(run: Run, epic: Epic | null): PipelineHitlUi {
  const empty: PipelineHitlUi = {
    kind: '',
    title: '',
    detail: '',
    gate_id: '',
    token: '',
    reason_code: '',
    ac_items: [],
  }
  if (run.status === 'waiting_gate' && run.pending_gate) {
    const gate = run.pending_gate
    return {
      kind: 'gate',
      title: `门禁 ${gate.gate_id} 待审核`,
      detail: `第 ${gate.step_id} 步 · 风险 ${gate.risk_level} · 产物 ${gate.artifact_hash.slice(0, 8)}`,
      gate_id: gate.gate_id,
      token: String(gate.token || ''),
      reason_code: '',
      ac_items: [],
    }
  }
  if (run.status === 'waiting_hitl') {
    const token = epic?.artifacts.implement?.confirm_token || ''
    return {
      kind: 'confirm',
      title: '确认开工写码',
      detail: token ? '请确认后继续第 5 步写码' : '等待确认后继续',
      gate_id: '',
      token: String(token),
      reason_code: '',
      ac_items: [],
    }
  }
  if (run.status === 'waiting_acceptance') {
    const items = epic?.artifacts.acceptance?.ac_items || []
    return {
      kind: 'acceptance',
      title: '人工验收',
      detail: '第 1–10 步自动化已完成；本步仅人工勾选成果，勾选后整单结案',
      gate_id: '',
      token: '',
      reason_code: '',
      ac_items: items.map((item) => ({
        id: item.id,
        text: item.text,
        checked: item.checked === true,
      })),
    }
  }
  if (run.status === 'needs_human_review') {
    const reason =
      String(run.steps.find((item) => item.step_id === '7')?.evidence?.reason_code || '') ||
      String(run.steps.find((item) => item.step_id === '6')?.evidence?.reason_code || '') ||
      String(epic?.artifacts.ticket?.reason_code || '')
    return {
      kind: 'review',
      title: '待人工处理',
      detail: oneLine(run.error || reason || '需要人工介入', 180),
      gate_id: '',
      token: String(run.validate_waiver_pending?.token || ''),
      reason_code: reason,
      ac_items: [],
    }
  }
  return empty
}

const STEP_THOUGHT: Record<StepId, string> = {
  '1': '先把本轮需求采进账本，确认要做什么。',
  '2': '理解需求并冻结 PRD-lite，把范围说清楚。',
  '3': '读库与工程上下文，对齐现有实现。',
  '4': '规划实现路径与改动面，再交给写码。',
  '5': '按计划在真工程写码落盘。',
  '6': '跑机器验证，只认 PASS / FAIL。',
  '7': '复核改动是否越权、是否对齐计划。',
  '8': '提交代码变更。',
  '9': '开 PR，便于评审与合并。',
  '10': '按登记命令部署（可回切）。',
  '11': '对照验收项勾选确认。',
}

const STEP_ACTION: Record<StepId, { action: string; action_kind: PipelineStepUi['action_kind'] }> = {
  '1': { action: '需求采集', action_kind: 'doc' },
  '2': { action: '需求理解 · PRD-lite', action_kind: 'doc' },
  '3': { action: '读库上下文 · Prime', action_kind: 'doc' },
  '4': { action: '规划实现', action_kind: 'doc' },
  '5': { action: '写代码（Cursor 插件）', action_kind: 'code' },
  '6': { action: '机器验证', action_kind: 'shell' },
  '7': { action: '复核', action_kind: 'review' },
  '8': { action: '提交', action_kind: 'ship' },
  '9': { action: '开 PR', action_kind: 'ship' },
  '10': { action: '部署', action_kind: 'shell' },
  '11': { action: '验收勾选', action_kind: 'check' },
}

function thoughtFor(
  id: StepId,
  status: string,
  summary: string,
  run: Run,
  epic: Epic | null,
): string {
  const base = STEP_THOUGHT[id] || STEP_TITLES[id] || `执行第 ${id} 步`
  // pending 也可能带打回说明 / 上轮痕迹，禁止一律只显示空模板。
  if (status === 'pending') return summary || base
  if (summary) {
    if (status === 'running') return `${base.replace(/。$/, '')}：${summary}`
    if (status === 'pass' || status === 'skipped') return summary
    if (status === 'fail' || status === 'cancelled') return summary
  }
  if (id === '5' && epic?.artifacts.implement?.job_id) {
    return status === 'running'
      ? `写码任务 ${epic.artifacts.implement.job_id} 已开工，等待落盘完成。`
      : base
  }
  if (status === 'running' && run.current_step === id) return `${base.replace(/。$/, '')}（进行中）`
  return base
}

function latestStepOf(run: Run, id: string) {
  for (let i = run.steps.length - 1; i >= 0; i -= 1) {
    if (String(run.steps[i].step_id) === String(id)) return run.steps[i]
  }
  return undefined
}

function rewindFor(run: Run, epic: Epic | null): PipelineRewindUi | null {
  const mandate = epic?.artifacts.implement_fix_mandate
  const mustFix = Array.isArray(mandate?.must_fix)
    ? mandate!.must_fix.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 8)
    : []
  if (!mustFix.length && !(run.fix_round > 0)) return null
  if (String(run.current_step) !== '5' && !mustFix.length) return null
  const step5 = latestStepOf(run, '5')
  const reason =
    oneLine(String(step5?.summary || ''), 200) ||
    (mandate?.source
      ? `第 ${mandate.round || run.fix_round} 轮打回写码（来源第 ${mandate.source} 步）`
      : `第 ${run.fix_round} 轮打回写码`)
  return {
    round: Number(mandate?.round || run.fix_round || 0),
    source: String(mandate?.source || ''),
    reason,
    must_fix: mustFix,
  }
}

function actionFor(id: StepId, epic: Epic | null): { action: string; action_kind: PipelineStepUi['action_kind'] } {
  const preset = STEP_ACTION[id] || { action: STEP_TITLES[id] || `第 ${id} 步`, action_kind: 'doc' as const }
  if (id === '5' && epic?.artifacts.implement?.job_id) {
    return { action: `写代码 · ${epic.artifacts.implement.job_id}`, action_kind: 'code' }
  }
  if (id === '9' && epic?.artifacts.pr?.url) {
    return { action: `开 PR · ${oneLine(epic.artifacts.pr.url, 48)}`, action_kind: 'ship' }
  }
  if (id === '8' && epic?.artifacts.commit?.sha) {
    return { action: `提交 · ${String(epic.artifacts.commit.sha).slice(0, 12)}`, action_kind: 'ship' }
  }
  return preset
}

export function buildPipelineUi(
  run: Run,
  epic: Epic | null,
  live: PipelineLiveUi | null = null,
): PipelineUi {
  const events = run.events || []
  // 打回会追加同号步骤：按账本顺序原样展开，禁止只取每号第一条把历史冲掉。
  const sourceSteps = run.steps.length
    ? run.steps
    : STEP_IDS.map((id) => ({
        step_id: id,
        title: STEP_TITLES[id],
        status: 'pending' as const,
        summary: '',
        detail: '',
        attempts: 0,
        started_at: '',
        ended_at: '',
        evidence: {} as Record<string, unknown>,
      }))
  const steps: PipelineStepUi[] = sourceSteps.map((step) => {
    const id = step.step_id as StepId
    const status = step.status || 'pending'
    const summary = oneLine(step.summary || '', 180)
    const act = actionFor(id, epic)
    const round = Number(step.evidence?.fix_round || 0)
    const titleBase = step.title || STEP_TITLES[id] || `第 ${id} 步`
    return {
      step_id: id,
      title: round > 0 ? `${titleBase} · 第 ${round} 轮` : titleBase,
      status,
      thought: thoughtFor(id, status, summary, run, epic),
      action: act.action,
      action_kind: act.action_kind,
      work: workForStep(events, id, {
        started_at: step.started_at || '',
        ended_at: step.ended_at || '',
      }),
      summary,
      detail: oneLine(step.detail || '', 240),
      attempts: step.attempts || 0,
      started_at: step.started_at || '',
      ended_at: step.ended_at || '',
    }
  })
  const latestById = new Map<string, (typeof steps)[number]>()
  for (const step of steps) latestById.set(String(step.step_id), step)
  const doneCount = STEP_IDS.filter((id) => {
    const step = latestById.get(id)
    return step && (step.status === 'pass' || step.status === 'skipped')
  }).length
  return {
    v: 1,
    run_id: run.id,
    epic_id: run.epic_id,
    status: run.status,
    status_zh: STATUS_ZH[run.status] || run.status,
    workspace: run.workspace,
    mode: run.mode,
    current_step: run.current_step,
    message: oneLine(run.message || '', 200),
    error: oneLine(run.error || '', 200),
    fix_round: run.fix_round,
    max_fix_rounds: run.max_fix_rounds,
    rewind: rewindFor(run, epic),
    done_count: doneCount,
    total_count: STEP_IDS.length,
    started_at: String(run.started_at || ''),
    ended_at: String(run.ended_at || ''),
    updated_at: String(run.updated_at || ''),
    steps,
    events: recentEvents(run.events || []),
    live:
      live &&
      (run.status === 'running' || run.status === 'queued') &&
      String(live.step_id) === String(run.current_step)
        ? live
        : null,
    hitl: hitlFor(run, epic),
    artifacts: {
      commit_sha: String(epic?.artifacts.commit?.sha || '').slice(0, 12),
      pr_url: String(epic?.artifacts.pr?.url || ''),
      deploy_summary: oneLine(epic?.artifacts.deploy?.summary || '', 120),
      job_id: String(epic?.artifacts.implement?.job_id || ''),
    },
  }
}

/** 从工具纯文本里抠 run_id，兼容旧返回。 */
export function extractRunIdFromText(text: string): string {
  const match = String(text || '').match(/\brun-(?:[A-Za-z0-9-]{6,120})\b/)
  return match ? match[0] : ''
}
