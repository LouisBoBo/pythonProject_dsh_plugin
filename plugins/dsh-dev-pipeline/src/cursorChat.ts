/** 对话写码插件 HTTP 客户端：只调 :18791 /api/cursor-chat/*。 */

export const DEFAULT_BASE = 'http://127.0.0.1:18791'
export const HITL_CONFIRM_ACTION = 'cursor-chat.confirm'
export const HITL_CANCEL_ACTION = 'cursor-chat.cancel'
export const API_PREFIX = '/api/cursor-chat'
export const PROTOCOL_VERSION = 1
export const TERMINAL = new Set(['succeeded', 'failed', 'cancelled', 'blocked_no_runner'])

export interface ProbeResult {
  ok: boolean
  base: string
  detail: string
  cursor_key_configured: boolean
  wrong_service?: boolean
  version_mismatch?: boolean
  protocol_version?: number
  protocol_warning?: string
}

export interface CursorTranscriptItem {
  id: string
  kind: string
  at?: string
  text?: string
  name?: string
  path?: string
  pattern?: string
  command?: string
  tool_status?: string
  snippet?: string
  streaming?: boolean
}

export interface CursorJob {
  id: string
  status: string
  detail?: string
  workspace?: string
  changed_files?: string[]
  deleted_files?: string[]
  synced_files?: string[]
  deferred_files?: string[]
  assistant_text?: string
  thinking_text?: string
  transcript?: CursorTranscriptItem[]
  updated_at?: string
  pipeline_run_id?: string
  pipeline_epic_id?: string
  pipeline_step_id?: string
}

function optionalTranscript(raw: Record<string, unknown>): CursorTranscriptItem[] | undefined {
  const value = raw.transcript
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value)) throw schemaError('写码 Job 的 transcript 不是数组')
  const out: CursorTranscriptItem[] = []
  for (const item of value.slice(-240)) {
    if (!item || typeof item !== 'object') continue
    const row = item as Record<string, unknown>
    const id = typeof row.id === 'string' ? row.id.trim() : ''
    const kind = typeof row.kind === 'string' ? row.kind.trim() : ''
    if (!id || !kind) continue
    const text = (key: string) => (typeof row[key] === 'string' ? String(row[key]) : undefined)
    out.push({
      id,
      kind,
      at: text('at'),
      text: text('text'),
      name: text('name'),
      path: text('path'),
      pattern: text('pattern'),
      command: text('command'),
      tool_status: text('tool_status'),
      snippet: text('snippet'),
      streaming: row.streaming === true,
    })
  }
  return out
}

const EDIT_TOOL = /edit|write|apply|patch|replace|update/i
const DELETE_TOOL = /delete|remove/i

function toolPath(item: CursorTranscriptItem): string {
  return String(item.path || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
}

/**
 * 写码进度阶段提示：优先 detail（验证心跳会写），再取 transcript 最新 status。
 * 避免界面一直停在「最后改的文件」，实际已在编译验证/续修。
 */
export function progressPhaseHint(job: CursorJob): string {
  const detail = String(job.detail || '')
    .replace(/\s+/g, ' ')
    .trim()
  if (detail) return detail.slice(0, 100)
  const items = job.transcript || []
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i]
    if (item?.kind !== 'status') continue
    const text = String(item.text || '')
      .replace(/\s+/g, ' ')
      .trim()
    if (text) return text.slice(0, 100)
  }
  return ''
}

/**
 * 进行中的写码还没有快照 diff，changed_files 会一直是空的。
 * 这时只数 transcript 里已经点名路径的编辑/删除工具。读、搜、命令不算改动。
 * 快照已经写入 changed_files / deleted_files 后，以那两份为准。
 */
export function liveWrittenPaths(job: CursorJob): { changed: string[]; deleted: string[] } {
  const ledgerChanged = (job.changed_files || []).map((item) => item.trim()).filter(Boolean)
  const ledgerDeleted = (job.deleted_files || []).map((item) => item.trim()).filter(Boolean)
  if (ledgerChanged.length > 0 || ledgerDeleted.length > 0) {
    return { changed: [...new Set(ledgerChanged)], deleted: [...new Set(ledgerDeleted)] }
  }
  const changed: string[] = []
  const deleted: string[] = []
  for (const item of job.transcript || []) {
    if (item.kind !== 'tool') continue
    const status = String(item.tool_status || '').trim().toLowerCase()
    if (status === 'error' || status === 'failed' || status === 'cancelled') continue
    const path = toolPath(item)
    if (!path) continue
    const name = String(item.name || '')
    const isDelete = DELETE_TOOL.test(name) && !EDIT_TOOL.test(name)
    const isEdit = EDIT_TOOL.test(name)
    if (!isDelete && !isEdit) continue
    const drop = (list: string[]) => {
      const index = list.indexOf(path)
      if (index >= 0) list.splice(index, 1)
    }
    if (isDelete) {
      drop(changed)
      if (!deleted.includes(path)) deleted.push(path)
    } else {
      drop(deleted)
      if (!changed.includes(path)) changed.push(path)
    }
  }
  return { changed, deleted }
}

/** 把 Cursor transcript 的工具动作转成时间轴能读懂的一句中文。 */
export function describeCursorItem(item: CursorTranscriptItem): string {
  const name = String(item.name || '').toLowerCase()
  const path = String(item.path || item.pattern || '')
  const command = String(item.command || '')
  if (command) return `执行 ${command}`
  if (/read/.test(name)) return `读取 ${path || '文件'}`
  if (/edit|write|apply|patch|replace|update/.test(name)) return `修改 ${path || '文件'}`
  if (/delete|remove/.test(name)) return `删除 ${path || '文件'}`
  if (/grep|search/.test(name)) return `搜索 ${path || '代码'}`
  if (/glob|list|find/.test(name)) return `查找 ${path || '文件'}`
  if (/todo|plan/.test(name)) return '更新任务计划'
  if (/shell|terminal|exec|run|command/.test(name)) return `执行 ${command || '命令'}`
  if (path) return `${item.name || '工具'} ${path}`
  return item.name ? `执行 ${item.name}` : '执行操作'
}

export interface ProtocolAssessment {
  ok: boolean
  seen?: number
  warning?: string
  detail: string
}

/** 旧服务不声明版本时只警告；声明了但不是本端版本则拒绝。 */
export function assessProtocol(value: unknown): ProtocolAssessment {
  if (value === undefined || value === null || value === '') {
    return {
      ok: true,
      detail: '',
      warning: '写码服务未声明 protocol_version，按旧版继续；本次写码可能无法按 run_id 对上账本',
    }
  }
  if (value === PROTOCOL_VERSION) {
    return { ok: true, seen: PROTOCOL_VERSION, detail: '' }
  }
  const shown = typeof value === 'number' || typeof value === 'string' ? String(value).slice(0, 40) : typeof value
  return {
    ok: false,
    seen: typeof value === 'number' ? value : undefined,
    detail: `写码服务协议版本不一致（对方 ${shown}，本端 ${PROTOCOL_VERSION}），已停止第 5 步`,
  }
}

export class CursorHttpError extends Error {
  status: number
  network: boolean
  detail: string

  schema: boolean

  constructor(message: string, status = 0, network = false, schema = false) {
    super(message)
    this.name = 'CursorHttpError'
    this.status = status
    this.network = network
    this.schema = schema
    this.detail = message
  }
}

function schemaError(detail: string): CursorHttpError {
  return new CursorHttpError(detail, 200, false, true)
}

function optionalString(raw: Record<string, unknown>, key: string): string | undefined {
  const value = raw[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') {
    throw schemaError(`写码 Job 的 ${key} 不是字符串`)
  }
  const text = value.trim()
  return text || undefined
}

function optionalStringList(raw: Record<string, unknown>, key: string): string[] | undefined {
  const value = raw[key]
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw schemaError(`写码 Job 的 ${key} 不是字符串数组`)
  }
  return value
}

/** 只接受带 id、status 的 Job。缺字段或 id 对不上请求时拒绝，不把伪造响应当成写码结果。 */
export function parseCursorJob(payload: unknown, requestedId: string): CursorJob {
  const root = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {}
  const raw =
    root.job && typeof root.job === 'object' ? (root.job as Record<string, unknown>) : root
  const id = typeof raw.id === 'string' ? raw.id.trim() : ''
  const status = typeof raw.status === 'string' ? raw.status.trim() : ''
  if (!id || !status) throw schemaError('写码 Job 响应缺少 id 或 status')
  if (requestedId && id !== requestedId) throw schemaError('写码 Job 响应 id 与请求不一致')
  const job: CursorJob = { id, status }
  const detail = optionalString(raw, 'detail')
  const workspace = optionalString(raw, 'workspace')
  const assistant = optionalString(raw, 'assistant_text')
  const thinking = optionalString(raw, 'thinking_text')
  const transcript = optionalTranscript(raw)
  const updated = optionalString(raw, 'updated_at')
  const pipelineRun = optionalString(raw, 'pipeline_run_id')
  const pipelineEpic = optionalString(raw, 'pipeline_epic_id')
  const pipelineStep = optionalString(raw, 'pipeline_step_id')
  const changed = optionalStringList(raw, 'changed_files')
  const deleted = optionalStringList(raw, 'deleted_files')
  const synced = optionalStringList(raw, 'synced_files')
  const deferred = optionalStringList(raw, 'deferred_files')
  if (detail) job.detail = detail
  if (workspace) job.workspace = workspace
  if (assistant) job.assistant_text = assistant
  if (thinking) job.thinking_text = thinking
  if (transcript) job.transcript = transcript
  if (updated) job.updated_at = updated
  if (pipelineRun) job.pipeline_run_id = pipelineRun
  if (pipelineEpic) job.pipeline_epic_id = pipelineEpic
  if (pipelineStep) job.pipeline_step_id = pipelineStep
  if (changed) job.changed_files = changed
  if (deleted) job.deleted_files = deleted
  if (synced) job.synced_files = synced
  if (deferred) job.deferred_files = deferred
  return job
}

export function assertRunLink(job: CursorJob, runId: string): void {
  if (!job.pipeline_run_id || !runId) return
  if (job.pipeline_run_id !== runId) {
    throw schemaError(`写码 Job 属于其他任务 ${job.pipeline_run_id}`)
  }
}

interface FetchOptions {
  timeoutMs?: number
  signal?: AbortSignal
}

interface JsonResult {
  status: number
  data: Record<string, unknown>
  network: boolean
}

async function fetchJson(
  method: string,
  url: string,
  body?: Record<string, unknown>,
  opts: FetchOptions = {},
): Promise<JsonResult> {
  const timeoutMs = opts.timeoutMs ?? 30_000
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const onAbort = () => controller.abort()
  opts.signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const res = await fetch(url, {
      method,
      headers: body ? { 'Content-Type': 'application/json', Accept: 'application/json' } : {
        Accept: 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    })
    const raw = await res.text()
    let data: Record<string, unknown> = {}
    if (raw.trim()) {
      try {
        const parsed = JSON.parse(raw)
        data = parsed && typeof parsed === 'object' ? parsed : { data: parsed }
      } catch {
        data = { detail: raw.slice(0, 500) }
      }
    }
    return { status: res.status, data, network: false }
  } catch (err) {
    return {
      status: 0,
      data: { ok: false, detail: `连接失败：${String(err)}` },
      network: true,
    }
  } finally {
    clearTimeout(timer)
    opts.signal?.removeEventListener('abort', onAbort)
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

function baseOf(base: string): string {
  const raw = String(base || '').trim().replace(/\/+$/, '')
  return raw || DEFAULT_BASE
}

export async function probe(base: string, signal?: AbortSignal): Promise<ProbeResult> {
  const b = baseOf(base)
  let cfg = await fetchJson('GET', `${b}/api/config`, undefined, {
    timeoutMs: 5_000,
    signal,
  })
  for (let attempt = 0; cfg.network && attempt < 2 && !signal?.aborted; attempt += 1) {
    await sleep(400)
    cfg = await fetchJson('GET', `${b}/api/config`, undefined, { timeoutMs: 5_000, signal })
  }
  if (cfg.status === 0) {
    return {
      ok: false,
      base: b,
      cursor_key_configured: false,
      detail: `对话写码插件不可达（${b}）；请先安装并启用 @zhongruan/dsh-cursor-chat`,
    }
  }
  const cfgObj =
    cfg.data.config && typeof cfg.data.config === 'object'
      ? (cfg.data.config as Record<string, unknown>)
      : cfg.data
  const keyOk = Boolean(cfgObj.cursorKeyConfigured || cfgObj.cursor_key_configured)

  const route = await fetchJson(
    'GET',
    `${b}${API_PREFIX}/pending-latest?workspace=/`,
    undefined,
    { timeoutMs: 5_000, signal },
  )
  const detail = String(route.data.detail || '')
  if (route.status === 404 || detail.includes('未知路径')) {
    return {
      ok: false,
      base: b,
      cursor_key_configured: keyOk,
      wrong_service: true,
      detail: `${b} 不是对话写码服务；请确认端口是 :18791 且已装 @zhongruan/dsh-cursor-chat`,
    }
  }
  if (cfg.data.ok === false || cfg.status >= 400) {
    return {
      ok: false,
      base: b,
      cursor_key_configured: keyOk,
      detail: String(cfg.data.detail || `配置读取失败 HTTP ${cfg.status}`),
    }
  }
  const protocol = assessProtocol(cfg.data.protocol_version)
  if (!protocol.ok) {
    return {
      ok: false,
      base: b,
      cursor_key_configured: keyOk,
      version_mismatch: true,
      protocol_version: protocol.seen,
      detail: protocol.detail,
    }
  }
  return {
    ok: true,
    base: b,
    cursor_key_configured: keyOk,
    protocol_version: protocol.seen,
    protocol_warning: protocol.warning,
    detail: keyOk ? '对话写码插件就绪' : '对话写码插件可达，但未配置 Cursor API Key',
  }
}

export async function createPending(
  base: string,
  opts: {
    workspace: string
    requirement: string
    sessionId?: string
    images?: Array<{ path: string; mimeType: string; name?: string }>
    runId?: string
    epicId?: string
    stepId?: string
  },
  signal?: AbortSignal,
): Promise<{ confirm_token: string; image_count: number }> {
  const b = baseOf(base)
  const body: Record<string, unknown> = {
    workspace: opts.workspace,
    requirement: opts.requirement,
    protocol_version: PROTOCOL_VERSION,
  }
  if (opts.sessionId) body.session_id = opts.sessionId
  if (opts.images && opts.images.length) body.images = opts.images
  if (opts.runId) body.pipeline_run_id = opts.runId
  if (opts.epicId) body.pipeline_epic_id = opts.epicId
  if (opts.stepId) body.pipeline_step_id = opts.stepId
  const res = await fetchJson(
    'POST',
    `${b}${API_PREFIX}/pending`,
    body,
    { timeoutMs: 30_000, signal },
  )
  if (res.data.code === 'PROTOCOL_VERSION_MISMATCH') {
    throw schemaError(String(res.data.detail || 'protocol_version 不一致'))
  }
  if (res.status >= 400 || res.data.ok === false) {
    throw new Error(String(res.data.detail || `创建确认单失败 HTTP ${res.status}`))
  }
  const token = String(res.data.confirm_token || '').trim()
  if (!token) throw new Error('对话写码未返回 confirm_token')
  const pending =
    res.data.pending && typeof res.data.pending === 'object'
      ? (res.data.pending as Record<string, unknown>)
      : {}
  return { confirm_token: token, image_count: Number(pending.image_count || 0) }
}

export async function issueNonce(
  base: string,
  action: string,
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<string> {
  const b = baseOf(base)
  const res = await fetchJson(
    'POST',
    `${b}/api/hitl/issue`,
    { action, ...body },
    { timeoutMs: 30_000, signal },
  )
  if (res.status >= 400 || res.data.ok === false) {
    throw new Error(String(res.data.detail || `签发 nonce 失败 HTTP ${res.status}`))
  }
  const nonce = String(res.data.nonce || '').trim()
  if (!nonce) throw new Error('HITL 未返回 nonce')
  return nonce
}

export async function confirmStart(
  base: string,
  opts: { confirmToken: string; nonce: string; expectedRunId?: string },
  signal?: AbortSignal,
): Promise<{ job_id: string; job?: CursorJob }> {
  const b = baseOf(base)
  const res = await fetchJson(
    'POST',
    `${b}${API_PREFIX}/confirm`,
    { confirm_token: opts.confirmToken, nonce: opts.nonce },
    { timeoutMs: 60_000, signal },
  )
  if (res.status >= 400 || res.data.ok === false) {
    throw new Error(String(res.data.detail || `确认开工失败 HTTP ${res.status}`))
  }
  const jobId = String(res.data.job_id || '').trim()
  if (!jobId) throw new Error('确认开工未返回 job_id')
  const job =
    res.data.job && typeof res.data.job === 'object'
      ? parseCursorJob(res.data, jobId)
      : undefined
  if (job && opts.expectedRunId) assertRunLink(job, opts.expectedRunId)
  return { job_id: jobId, job }
}

export async function getJob(
  base: string,
  jobId: string,
  signal?: AbortSignal,
  expectedRunId?: string,
): Promise<CursorJob> {
  const b = baseOf(base)
  const res = await fetchJson(
    'GET',
    `${b}${API_PREFIX}/jobs/${encodeURIComponent(jobId)}`,
    undefined,
    { timeoutMs: 30_000, signal },
  )
  if (res.status >= 400 || res.data.ok === false) {
    throw new CursorHttpError(
      String(res.data.detail || `读取 Job 失败 HTTP ${res.status}`),
      res.status,
      res.network,
    )
  }
  const job = parseCursorJob(res.data, jobId)
  if (expectedRunId) assertRunLink(job, expectedRunId)
  return job
}

/** 确认响应丢失时，用会话/需求从 pending 表找回已创建的 Job。 */
export async function latestPending(
  base: string,
  opts: { workspace: string; sessionId?: string; requirement: string },
  signal?: AbortSignal,
): Promise<{ confirm_token: string; job_id: string; status: string } | null> {
  const b = baseOf(base)
  const params = new URLSearchParams({ workspace: opts.workspace })
  if (opts.sessionId) params.set('session_id', opts.sessionId)
  params.set('requirement', opts.requirement)
  const res = await fetchJson(
    'GET',
    `${b}${API_PREFIX}/pending-latest?${params.toString()}`,
    undefined,
    { timeoutMs: 10_000, signal },
  )
  if (res.status >= 400 || res.data.ok === false) return null
  const pending =
    res.data.pending && typeof res.data.pending === 'object'
      ? (res.data.pending as Record<string, unknown>)
      : null
  if (!pending) return null
  return {
    confirm_token: String(pending.confirm_token || ''),
    job_id: String(pending.job_id || ''),
    status: String(pending.status || ''),
  }
}

export async function cancelJob(
  base: string,
  jobId: string,
  signal?: AbortSignal,
): Promise<void> {
  const b = baseOf(base)
  const nonce = await issueNonce(
    b,
    HITL_CANCEL_ACTION,
    { job_id: jobId },
    signal,
  )
  await fetchJson(
    'POST',
    `${b}${API_PREFIX}/jobs/${encodeURIComponent(jobId)}/cancel`,
    { nonce },
    { timeoutMs: 30_000, signal },
  )
}

export interface WaitJobOptions {
  timeoutMs: number
  signal?: AbortSignal
  onUpdate?: (job: CursorJob) => void
  pollMs?: number
  expectedRunId?: string
}

export async function waitJob(
  base: string,
  jobId: string,
  opts: WaitJobOptions,
): Promise<CursorJob> {
  const deadline = Date.now() + opts.timeoutMs
  const pollMs = opts.pollMs ?? 1500
  let last: CursorJob | null = null
  let networkMisses = 0
  const maxNetworkMisses = 10

  while (Date.now() < deadline) {
    if (opts.signal?.aborted) {
      await cancelJob(base, jobId, undefined).catch(() => undefined)
      throw new Error('已取消')
    }
    let job: CursorJob
    try {
      job = await getJob(base, jobId, opts.signal, opts.expectedRunId)
      networkMisses = 0
    } catch (err) {
      if (opts.signal?.aborted) {
        await cancelJob(base, jobId, undefined).catch(() => undefined)
        throw new Error('已取消')
      }
      if (err instanceof CursorHttpError && err.network) {
        networkMisses += 1
        if (networkMisses >= maxNetworkMisses) {
          throw new CursorHttpError(
            `写码插件连接中断（连续 ${networkMisses} 次）：${err.detail}`,
            0,
            true,
          )
        }
        await sleep(pollMs)
        continue
      }
      throw err
    }
    last = job
    opts.onUpdate?.(job)
    if (TERMINAL.has(String(job.status || ''))) return job
    await sleep(pollMs)
  }
  throw new Error(
    `写码 Job 超时（${Math.round(opts.timeoutMs / 1000)}s）；最后状态：${last?.status || '未知'}`,
  )
}
