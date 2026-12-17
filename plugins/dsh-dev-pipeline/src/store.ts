/** 账本落盘：原子写 JSON，按会话查找活跃 Run。 */

import { createHash, randomBytes } from 'node:crypto'
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { join } from 'node:path'

import { appendAudit, auditLineCount, sealRunEvents, tailRunEvents } from './audit.js'
import type { Epic, PipelineConfig, Run, RunEvent, StepId, StepState } from './types.js'
import { STEP_IDS, STEP_SKILLS, STEP_TITLES } from './types.js'

export interface StorePaths {
  root: string
  runs: string
  epics: string
}

export function storePaths(cfg: PipelineConfig): StorePaths {
  return {
    root: cfg.dataRoot,
    runs: join(cfg.dataRoot, 'runs'),
    epics: join(cfg.dataRoot, 'epics'),
  }
}

export function ensureStore(cfg: PipelineConfig): StorePaths {
  const p = storePaths(cfg)
  mkdirSync(p.runs, { recursive: true })
  mkdirSync(p.epics, { recursive: true })
  return p
}

function atomicWriteJson(path: string, value: unknown): void {
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
  writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8')
  renameSync(tmp, path)
}

function readJson<T>(path: string): T | null {
  try {
    if (!existsSync(path)) return null
    return JSON.parse(readFileSync(path, 'utf8')) as T
  } catch {
    return null
  }
}

/** 账本 id 只允许字母数字和连字符，防止 `../` 把读写带出 runs/epics 目录。 */
function idFile(dir: string, id: string): string | null {
  const safe = String(id || '').trim()
  if (!/^[A-Za-z0-9-]{1,120}$/.test(safe)) return null
  return join(dir, `${safe}.json`)
}

export function newId(prefix: 'epic' | 'run'): string {
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  const stamp =
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}` +
    `-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  const rand = Math.random().toString(36).slice(2, 6)
  return `${prefix}-${stamp}-${rand}`
}

export function nowIso(): string {
  return new Date().toISOString()
}

export function initSteps(): StepState[] {
  return STEP_IDS.map((id) => ({
    step_id: id,
    skill: STEP_SKILLS[id],
    title: STEP_TITLES[id],
    status: 'pending',
    summary: '',
    detail: '',
    attempts: 0,
    started_at: '',
    ended_at: '',
    evidence: {},
  }))
}

export function saveEpic(cfg: PipelineConfig, epic: Epic): void {
  const p = ensureStore(cfg)
  const file = idFile(p.epics, epic.id)
  if (!file) throw new Error(`非法账本 id：${epic.id}`)
  epic.updated_at = nowIso()
  atomicWriteJson(file, epic)
}

export function loadEpic(cfg: PipelineConfig, id: string): Epic | null {
  const p = ensureStore(cfg)
  const file = idFile(p.epics, id)
  return file ? readJson<Epic>(file) : null
}

function ensureStepShells(run: Run): void {
  if (run.status === 'succeeded' || run.status === 'failed' || run.status === 'cancelled') return
  let added = false
  for (const id of STEP_IDS) {
    if (run.steps.some((step) => step.step_id === id)) continue
    run.steps.push({
      step_id: id,
      skill: STEP_SKILLS[id],
      title: STEP_TITLES[id],
      status: 'pending',
      summary: '',
      detail: '',
      attempts: 0,
      started_at: '',
      ended_at: '',
      evidence: {},
    })
    added = true
  }
  if (added) {
    run.steps.sort((a, b) => STEP_IDS.indexOf(a.step_id) - STEP_IDS.indexOf(b.step_id))
  }
}

function attachAuditTail(cfg: PipelineConfig, run: Run): Run {
  if (!Array.isArray(run.events)) run.events = []
  const tail = tailRunEvents(cfg.dataRoot, run.id)
  if (tail) run.events = tail
  ensureStepShells(run)
  return run
}

export function saveRun(cfg: PipelineConfig, run: Run): void {
  const p = ensureStore(cfg)
  const file = idFile(p.runs, run.id)
  if (!file) throw new Error(`非法任务 id：${run.id}`)
  const now = nowIso()
  sealRunEvents(cfg.dataRoot, run, now)
  run.updated_at = now
  run.audit_count = auditLineCount(cfg.dataRoot, run.id)
  const { events: _keptInMemory, ...snapshot } = run
  void _keptInMemory
  atomicWriteJson(file, snapshot)
}

export function loadRun(cfg: PipelineConfig, id: string): Run | null {
  const p = ensureStore(cfg)
  const file = idFile(p.runs, id)
  const run = file ? readJson<Run>(file) : null
  return run ? attachAuditTail(cfg, run) : null
}

export function listRuns(cfg: PipelineConfig): Run[] {
  const p = ensureStore(cfg)
  const out: Run[] = []
  for (const name of readdirSync(p.runs)) {
    if (!name.endsWith('.json')) continue
    const run = readJson<Run>(join(p.runs, name))
    if (run) out.push(attachAuditTail(cfg, run))
  }
  out.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
  return out
}

const OPEN: ReadonlySet<string> = new Set([
  'queued',
  'running',
  'paused',
  'waiting_hitl',
  'waiting_gate',
  'waiting_acceptance',
  'frozen',
  'needs_human_review',
])

export function findOpenRunForSession(cfg: PipelineConfig, sessionId: string): Run | null {
  if (!sessionId) return null
  return listRuns(cfg).find((r) => r.session_id === sessionId && OPEN.has(r.status)) || null
}

export function findLatestRunForSession(
  cfg: PipelineConfig,
  sessionId: string,
  workspace = '',
): Run | null {
  if (!sessionId) return null
  const ws = workspaceIdentity(workspace)
  return (
    listRuns(cfg).find((r) => r.session_id === sessionId && (!ws || workspaceIdentity(r.workspace) === ws)) ||
    null
  )
}

/**
 * 有 run_id 时按 id 或唯一前缀查找，并可再用 workspace 收窄。
 * 只有会话 id 时只查该会话。两者都没有时不回退到全局最近一条。
 */
export function resolveStoredRun(
  cfg: PipelineConfig,
  runId: string,
  sessionId: string,
  workspace = '',
): Run | null {
  const id = String(runId || '').trim()
  const session = String(sessionId || '').trim()
  const ws = workspaceIdentity(workspace)
  const inWorkspace = (run: Run) => !ws || workspaceIdentity(run.workspace) === ws
  if (id) {
    const direct = loadRun(cfg, id)
    if (direct) return inWorkspace(direct) ? direct : null
    return listRuns(cfg).find((r) => r.id.startsWith(id) && inWorkspace(r)) || null
  }
  if (session) return findLatestRunForSession(cfg, session, workspace)
  return null
}

export function appendEvent(
  cfg: PipelineConfig,
  run: Run,
  kind: RunEvent['kind'],
  message: string,
  stepId?: StepId,
): void {
  appendAudit(cfg.dataRoot, run, kind, String(message || ''), stepId || '', nowIso())
}

/** 同一 step_id 可因打回追加多轮；读写当前轮一律取最后一条。 */
export function latestStep(run: Run, stepId: StepId): StepState | undefined {
  for (let i = run.steps.length - 1; i >= 0; i -= 1) {
    if (run.steps[i].step_id === stepId) return run.steps[i]
  }
  return undefined
}

export function markStep(
  run: Run,
  stepId: StepId,
  patch: Partial<StepState>,
): StepState {
  const step = latestStep(run, stepId)
  if (!step) throw new Error(`未知步骤：${stepId}`)
  Object.assign(step, patch)
  return step
}

function lockHeldByOtherProcess(cfg: PipelineConfig, workspace: string): boolean {
  const lock = inspectWorkspaceLock(cfg, workspace)
  return lock.held && lock.pid !== process.pid
}

/**
 * 挂起超过期限时只记一笔告警。不改状态，不删凭证，不自动放行。
 * 返回 true 表示这次新写了告警。
 */
export function noteGateTimeout(cfg: PipelineConfig, run: Run, now = Date.now()): boolean {
  const pending = run.pending_gate
  if (run.status !== 'waiting_gate' || !pending) return false
  const expires = Date.parse(pending.expires_at || '')
  if (!Number.isFinite(expires) || now < expires) return false
  if (pending.timeout_warned) return false
  pending.timeout_warned = true
  appendEvent(
    cfg,
    run,
    'warn',
    `门禁 ${pending.gate_id} 已超时，仍等待批准，不自动放行（GATE_TIMEOUT）`,
    pending.step_id,
  )
  saveRun(cfg, run)
  return true
}

/** 宿主重启后把遗留的 running/queued 改成 paused，避免留下假运行的幽灵任务。挂起原样保留。 */
export function recoverOrphanedRuns(cfg: PipelineConfig): number {
  let n = 0
  for (const listed of listRuns(cfg)) {
    if (listed.status === 'waiting_gate') {
      const suspended = loadRun(cfg, listed.id)
      if (suspended?.status === 'waiting_gate') noteGateTimeout(cfg, suspended)
    }
    if (listed.status !== 'running' && listed.status !== 'queued') continue
    if (lockHeldByOtherProcess(cfg, listed.workspace)) continue
    const run = loadRun(cfg, listed.id)
    if (!run || (run.status !== 'running' && run.status !== 'queued')) continue
    if (lockHeldByOtherProcess(cfg, run.workspace)) continue
    run.status = 'paused'
    run.error = '宿主重启，任务已暂停；调用 zr_pipeline_advance 继续'
    const step = run.steps.find((s) => s.step_id === run.current_step)
    if (step && step.status === 'running') step.status = 'pending'
    appendEvent(cfg, run, 'warn', run.error, run.current_step)
    saveRun(cfg, run)
    n += 1
  }
  reapStaleWorkspaceLocks(cfg)
  return n
}

export const LOCK_HELD = 'LOCK_HELD'
const LOCK_TTL_MS = 24 * 60 * 60 * 1000

interface LockBody {
  pid: number
  token: string
  workspace: string
  at: string
}

interface HeldLock {
  ok: true
  release: () => void
}

interface DeniedLock {
  ok: false
  code: typeof LOCK_HELD
  pid: number
}

const runLocks = new Map<string, () => void>()

function workspaceIdentity(workspace: string): string {
  const raw = String(workspace || '').trim().replace(/[\\/]+$/, '').replace(/\\/g, '/')
  if (!raw) return ''
  return process.platform === 'win32' ? raw.toLowerCase() : raw
}

export function workspaceLockPath(dataRoot: string, workspace: string): string | null {
  const key = workspaceIdentity(workspace)
  if (!key) return null
  const hash = createHash('sha1').update(key).digest('hex')
  return join(dataRoot, 'locks', `${hash}.lock`)
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  if (pid === process.pid) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function readLock(file: string): LockBody | null {
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<LockBody>
    const pid = Number(raw.pid)
    if (!Number.isInteger(pid)) return null
    return {
      pid,
      token: String(raw.token || ''),
      workspace: String(raw.workspace || ''),
      at: String(raw.at || ''),
    }
  } catch {
    return null
  }
}

function lockIsStale(body: LockBody | null): boolean {
  if (!body) return true
  if (body.pid === process.pid) return false
  if (!pidAlive(body.pid)) return true
  const at = Date.parse(body.at)
  if (!Number.isFinite(at)) return true
  return Date.now() - at > LOCK_TTL_MS
}

function createLockFile(file: string, body: LockBody): boolean {
  mkdirSync(join(file, '..'), { recursive: true })
  let fd: number | null = null
  try {
    fd = openSync(file, 'wx')
    writeSync(fd, JSON.stringify(body))
    return true
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw err
  } finally {
    if (fd !== null) closeSync(fd)
  }
}

function releaseLockFile(file: string, token: string): void {
  try {
    const cur = readLock(file)
    if (cur && cur.pid === process.pid && cur.token === token) unlinkSync(file)
  } catch {
    /* 锁已消失时不打断任务收尾 */
  }
}

export function inspectWorkspaceLock(
  cfg: PipelineConfig,
  workspace: string,
): { held: boolean; pid: number } {
  const file = workspaceLockPath(cfg.dataRoot, workspace)
  if (!file || !existsSync(file)) return { held: false, pid: 0 }
  const body = readLock(file)
  if (lockIsStale(body)) return { held: false, pid: body?.pid || 0 }
  return { held: true, pid: body?.pid || 0 }
}

export function reapStaleWorkspaceLocks(cfg: PipelineConfig): number {
  const dir = join(cfg.dataRoot, 'locks')
  if (!existsSync(dir)) return 0
  let n = 0
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.lock')) continue
    const file = join(dir, name)
    if (!lockIsStale(readLock(file))) continue
    try {
      unlinkSync(file)
      n += 1
    } catch {
      /* 对手刚创建或刚删除 */
    }
  }
  return n
}

export function acquireWorkspaceLock(cfg: PipelineConfig, workspace: string): HeldLock | DeniedLock {
  const file = workspaceLockPath(cfg.dataRoot, workspace)
  if (!file) return { ok: false, code: LOCK_HELD, pid: 0 }
  const token = randomBytes(8).toString('hex')
  const body: LockBody = {
    pid: process.pid,
    token,
    workspace,
    at: new Date().toISOString(),
  }
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (createLockFile(file, body)) {
      return { ok: true, release: () => releaseLockFile(file, token) }
    }
    const cur = readLock(file)
    if (!lockIsStale(cur)) return { ok: false, code: LOCK_HELD, pid: cur?.pid || 0 }
    try {
      unlinkSync(file)
    } catch {
      /* 另一个进程正在回收同一把过期锁 */
    }
  }
  const cur = readLock(file)
  return { ok: false, code: LOCK_HELD, pid: cur?.pid || 0 }
}

export function bindRunLock(runId: string, release: () => void): void {
  const id = String(runId || '').trim()
  if (!id) return
  const prev = runLocks.get(id)
  runLocks.set(id, release)
  if (prev && prev !== release) prev()
}

export function releaseRunLock(runId: string): void {
  const id = String(runId || '').trim()
  const release = runLocks.get(id)
  if (!release) return
  runLocks.delete(id)
  release()
}
