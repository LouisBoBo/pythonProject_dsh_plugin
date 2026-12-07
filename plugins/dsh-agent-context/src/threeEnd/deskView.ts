import { randomBytes } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { ensurePortrait, portraitDataRoot, type PortraitOptions } from './portrait.js'
import { PortraitError, type Portrait } from './types.js'

const DEFAULT_CURSOR_CHAT_BASE = 'http://127.0.0.1:18791'

/** 只允许本机写码口；外站/任意主机一律回落默认。 */
export function resolveCursorChatBase(raw?: string): string {
  const asked = String(raw || '').trim()
  if (asked) {
    try {
      const url = new URL(asked)
      if ((url.protocol === 'http:' || url.protocol === 'https:') && (url.hostname === '127.0.0.1' || url.hostname === 'localhost')) {
        const port = url.port || '18791'
        if (/^\d{2,5}$/.test(port)) return `http://127.0.0.1:${port}`
      }
    } catch {
      /* 非法 URL 回落 */
    }
  }
  try {
    const cfgPath = join(homedir(), '.zhongruan', 'cursor-chat', 'config.json')
    if (existsSync(cfgPath)) {
      const cfg = JSON.parse(readFileSync(cfgPath, 'utf8')) as { port?: unknown; listen?: unknown }
      const port = String(cfg.port || '').trim()
      const listen = String(cfg.listen || '127.0.0.1').trim().toLowerCase()
      if (/^\d{2,5}$/.test(port) && (listen === '127.0.0.1' || listen === 'localhost' || !listen)) {
        return `http://127.0.0.1:${port}`
      }
    }
  } catch {
    /* 配置坏了就用默认口 */
  }
  return DEFAULT_CURSOR_CHAT_BASE
}

export interface DeskPlugin {
  name: string
  artifact: string
  version_type: string
  detail: string
}

export interface DeskLane {
  title: 'Server' | 'Web' | 'App'
  state: 'absent' | 'empty' | 'ready'
  note: string
  plugins: DeskPlugin[]
}

export interface DeskRelease {
  at: string
  result: string
  target: string
  plugin: string
  can_open: boolean
  release_id: string
}

export interface DeskFact {
  label: string
  value: string
}

export interface DeskPortraitRow {
  end: 'Server' | 'Web' | 'App'
  plugins: string
  artifact: string
  state: string
}

export interface DeskEnvironment {
  name: string
  server: string
}

export interface DeskDatabase {
  name: string
  kind: string
  database: string
}

export interface DeskDeployable {
  end: 'Server' | 'Web' | 'App'
  name: string
  artifact: string
  file_count: number
  reason: string
}

export interface DeskOptions extends PortraitOptions {
  sessionId?: string
  changedFiles?: string[]
  /** 自检可注入；缺省读本机对话写码 jobs 目录 */
  jobsDir?: string
}

export interface DeskPortraitDoc {
  available: boolean
  name: string
}

export interface DeskView {
  ok: boolean
  code: 'ok' | 'not_matched' | 'directory_invalid'
  project_id: string
  name: string
  status: string
  can_deploy: false
  basics: DeskFact[]
  portrait_rows: DeskPortraitRow[]
  environments: DeskEnvironment[]
  databases: DeskDatabase[]
  deployable: DeskDeployable[]
  lanes: DeskLane[]
  releases: DeskRelease[]
  portrait_doc: DeskPortraitDoc
}

const EMPTY: DeskView = {
  ok: false,
  code: 'directory_invalid',
  project_id: '',
  name: '',
  status: '当前会话还没有工作区',
  can_deploy: false,
  basics: [],
  portrait_rows: [],
  environments: [],
  databases: [],
  deployable: [],
  lanes: [],
  releases: [],
  portrait_doc: { available: false, name: '项目画像.html' },
}

/** 给项目管理页的只读内容。不包含路径、命令和口令。 */
export function projectDeskView(workspace: string, options: DeskOptions = {}): DeskView {
  const dataRoot = options.dataRoot || portraitDataRoot()
  try {
    const ensured = ensurePortrait(workspace, { dataRoot, now: options.now })
    if (!ensured.matched || !ensured.portrait) {
      return {
        ...EMPTY,
        ok: true,
        code: 'not_matched',
        status: '这个项目还不能部署',
      }
    }
    const lanes = lanesOf(ensured.portrait)
    const portraitRows = portraitRowsOf(lanes)
    const environments = readEnvironments(workspace)
    const databases = readDatabases(workspace)
    const deployable = deployableOf(ensured.portrait, changedFiles(workspace, options))
    return {
      ok: true,
      code: 'ok',
      project_id: ensured.project_id,
      name: ensured.portrait.display_name,
      status: deployable.length ? '可以部署' : '还没有可部署的更新',
      can_deploy: false,
      basics: basicsOf(ensured.portrait.display_name, portraitRows),
      portrait_rows: portraitRows,
      environments,
      databases,
      deployable,
      lanes,
      releases: readReleases(dataRoot, ensured.project_id),
      portrait_doc: { available: true, name: '项目画像.html' },
    }
  } catch (err) {
    if (err instanceof PortraitError) {
      return {
        ...EMPTY,
        status: err.message === '目录为空' ? '当前会话还没有工作区' : '打不开这个工作区',
      }
    }
    return { ...EMPTY, status: '打不开这个工作区' }
  }
}

function lanesOf(portrait: Portrait): DeskLane[] {
  return [
    {
      title: 'Server',
      state: laneState(portrait.server.root_present, portrait.server.plugins.length),
      note: '部署时停服务、备份、覆盖同名文件后重启',
      plugins: portrait.server.plugins.map((plugin) => ({
        name: plugin.assembly,
        artifact: plugin.artifact || 'DLL',
        version_type: '',
        detail: '产物是 DLL。部署时停服务、备份、覆盖同名文件后重启',
      })),
    },
    {
      title: 'Web',
      state: laneState(portrait.web.root_present, portrait.web.plugins.length),
      note: '发到 Web 宿主',
      plugins: portrait.web.plugins.map((plugin) => ({
        name: plugin.subapp,
        artifact: '页面目录',
        version_type: '',
        detail: '产物是页面目录，发到 Web 宿主',
      })),
    },
    {
      title: 'App',
      state: laneState(portrait.app.root_present, portrait.app.plugins.length),
      note: '版本号要递增，否则壳不会下载',
      plugins: portrait.app.plugins.map((plugin) => ({
        name: plugin.name,
        artifact: plugin.zip,
        version_type: plugin.version_type,
        detail: `产物是 ${plugin.zip}，版本类型 ${plugin.version_type}，版本号要递增`,
      })),
    },
  ]
}

function laneState(present: boolean, count: number): DeskLane['state'] {
  if (!present) return 'absent'
  if (count === 0) return 'empty'
  return 'ready'
}

function readReleases(dataRoot: string, projectId: string): DeskRelease[] {
  const file = join(dataRoot, 'projects', projectId, 'releases.jsonl')
  if (!existsSync(file)) return []
  let text = ''
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return []
  }
  const out: Array<DeskRelease & { sortMs: number; sortSeq: number }> = []
  let seq = 0
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const row = JSON.parse(trimmed) as Record<string, unknown>
      if (!row || typeof row !== 'object') continue
      const releaseId = releaseIdOf(row)
      out.push({
        at: releaseTime(row),
        result: releaseResult(row),
        target: releaseTarget(row),
        plugin: releasePlugin(row),
        can_open: row.result === '已打包' && releaseId !== '',
        release_id: releaseId,
        sortMs: releaseSortMs(row),
        sortSeq: seq++,
      })
    } catch {
      /* 坏行跳过，不把原文带回页面 */
    }
  }
  // 最新在上；同秒按写入顺序倒序（后写的更靠前）
  out.sort((a, b) => (b.sortMs - a.sortMs) || (b.sortSeq - a.sortSeq))
  return out.map(({ sortMs: _ms, sortSeq: _seq, ...row }) => row)
}

function releaseSortMs(row: Record<string, unknown>): number {
  for (const key of ['at', 'created_at', 'time']) {
    const value = row[key]
    if (typeof value !== 'string' || !value.trim()) continue
    const ms = new Date(value.trim()).getTime()
    if (!Number.isNaN(ms)) return ms
  }
  return 0
}

function releaseTime(row: Record<string, unknown>): string {
  for (const key of ['at', 'created_at', 'time']) {
    const value = row[key]
    if (typeof value === 'string' && value.trim()) return formatReleaseTime(value.trim())
  }
  return ''
}

function formatReleaseTime(raw: string): string {
  const date = new Date(raw)
  if (Number.isNaN(date.getTime())) return ''
  const parts = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date)
  const pick = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value || ''
  const month = pick('month')
  const day = pick('day')
  const hour = pick('hour')
  const minute = pick('minute')
  if (!month || !day || !hour || !minute) return ''
  return `${month}月${day}日 ${hour}:${minute}`
}

function releaseIdOf(row: Record<string, unknown>): string {
  return typeof row.release_id === 'string' && /^rel_[a-f0-9]{16}$/.test(row.release_id) ? row.release_id : ''
}

function releasePlugin(row: Record<string, unknown>): string {
  const end = row.end === 'Server' || row.end === 'Web' || row.end === 'App' ? row.end : ''
  const name = typeof row.name === 'string' ? row.name.trim() : ''
  if (!end || !name || /[/\\]|\.\./.test(name)) return ''
  return `${end} ${name}`
}

function releaseTarget(row: Record<string, unknown>): string {
  return row.target === '开发' || row.target === '正式' ? row.target : ''
}

function releaseResult(row: Record<string, unknown>): string {
  if (row.result === '已打包') return '已打包，尚未上传'
  if (row.result === '打包失败') return '打包失败'
  if (row.result === '执行端没有响应') return '打包失败：对话写码未响应'
  if (row.result === '不能部署') return '打包失败：这一端暂时不能按三端规则打包'
  const status = typeof row.status === 'string' ? row.status : ''
  const result = typeof row.result === 'string' ? row.result : ''
  if (result && result !== '已部署') return status === 'failed' || row.ok === false ? '部署失败' : '已记录'
  if (status === 'succeeded' || row.ok === true || result === '已部署') return '已部署'
  if (status === 'failed' || row.ok === false) return '部署失败'
  return '已记录'
}

const DEPLOY_REASON = '本轮有改动，可交给对话写码打包'

function basicsOf(name: string, rows: DeskPortraitRow[]): DeskFact[] {
  return [
    { label: '项目', value: name },
    { label: '架构', value: '三端插件' },
    ...rows.map((row) => ({ label: row.end, value: `${row.plugins} · ${row.artifact}` })),
  ]
}

function portraitRowsOf(lanes: DeskLane[]): DeskPortraitRow[] {
  return lanes.map((lane) => ({
    end: lane.title,
    plugins: lane.state === 'absent' ? '没有这一端' : lane.state === 'empty' ? '还没有插件' : `${lane.plugins.length} 个插件`,
    artifact: lane.title === 'Server' ? 'DLL' : lane.title === 'Web' ? '页面目录' : '安装包',
    state: lane.state === 'ready' ? '已识别' : lane.state === 'empty' ? '目录在' : '没有',
  }))
}

function deployableOf(portrait: Portrait, files: string[]): DeskDeployable[] {
  const counts = new Map<string, { end: DeskDeployable['end']; name: string; artifact: string; file_count: number }>()
  for (const file of files) {
    const hit = pluginForFile(portrait, file)
    if (!hit) continue
    const key = `${hit.end}:${hit.name}`
    const prev = counts.get(key)
    if (prev) prev.file_count += 1
    else counts.set(key, { ...hit, file_count: 1 })
  }
  return [...counts.values()].map((row) => ({ ...row, reason: DEPLOY_REASON }))
}

function pluginForFile(
  portrait: Portrait,
  file: string,
): { end: DeskDeployable['end']; name: string; artifact: string } | null {
  const path = file.replace(/\\/g, '/').replace(/^\/+/, '')
  for (const plugin of portrait.server.plugins) {
    if (path.startsWith(`${plugin.directory}/`) || path === plugin.directory) {
      return { end: 'Server', name: plugin.assembly, artifact: plugin.artifact }
    }
  }
  for (const plugin of portrait.web.plugins) {
    if (path.startsWith(`${plugin.directory}/`) || path === plugin.directory) {
      return { end: 'Web', name: plugin.subapp, artifact: '页面目录' }
    }
  }
  for (const plugin of portrait.app.plugins) {
    if (path.startsWith(`${plugin.directory}/`) || path === plugin.directory) {
      return { end: 'App', name: plugin.name, artifact: plugin.zip }
    }
  }
  return null
}

function changedFiles(workspace: string, options: DeskOptions): string[] {
  if (options.changedFiles) return options.changedFiles
  return filesFromLatestJob(workspace, options.sessionId || '', options.jobsDir)
}

function filesFromLatestJob(workspace: string, sessionId: string, jobsDir?: string): string[] {
  const dir = String(jobsDir || '').trim() || join(homedir(), '.zhongruan', 'cursor-chat', 'jobs')
  if (!existsSync(dir)) return []
  const want = workspaceKey(workspace)
  const session = String(sessionId || '').trim()
  const hits: Array<{ at: string; files: string[] }> = []
  let names: string[] = []
  try {
    names = readdirSync(dir)
  } catch {
    return []
  }
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    let row: Record<string, unknown>
    try {
      row = JSON.parse(readFileSync(join(dir, name), 'utf8')) as Record<string, unknown>
    } catch {
      continue
    }
    if (row.status !== 'succeeded') continue
    const jobWorkspace = workspaceKey(String(row.workspace || ''))
    if (!jobWorkspace || jobWorkspace !== want) continue
    // 有 session_id 时只认本会话；禁止回退到同工程其它会话的最新成功任务
    if (session && String(row.dsh_session_id || '') !== session) continue
    const files = fileList(row.synced_files).concat(fileList(row.last_synced_files))
    if (!files.length) continue
    hits.push({
      at: String(row.updated_at || row.created_at || ''),
      files,
    })
  }
  hits.sort((a, b) => (a.at < b.at ? 1 : -1))
  return hits[0] ? [...new Set(hits[0].files)] : []
}

function workspaceKey(value: string): string {
  return value.replace(/[\\/]+$/, '').replace(/\\/g, '/').toLowerCase()
}

function fileList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.map((item) => String(item || '').trim()).filter(Boolean)
}

export function readEnvironments(workspace: string): DeskEnvironment[] {
  const configDir = join(workspace, '06.CoreServer', 'Release Assemblies', 'Config')
  const slots: Array<{ file: string; name: string }> = [
    { file: 'appsettings.Development.json', name: '开发' },
    { file: 'appsettings.Staging.json', name: '测试' },
    { file: 'appsettings.Production.json', name: '正式' },
  ]
  const out: DeskEnvironment[] = []
  for (const slot of slots) {
    const path = join(configDir, slot.file)
    if (!existsSync(path)) continue
    let text = ''
    try {
      text = readFileSync(path, 'utf8')
    } catch {
      continue
    }
    out.push({ name: slot.name, server: serverOf(parseLooseJson(text)) })
  }
  return out
}

function serverOf(parsed: Record<string, unknown> | null): string {
  const agile = parsed && parsed.AgileConfig && typeof parsed.AgileConfig === 'object'
    ? parsed.AgileConfig as Record<string, unknown>
    : null
  const nodes = agile ? String(agile.nodes || '') : ''
  const servers = nodes
    .split(',')
    .map((node) => serverAddress(node))
    .filter(Boolean)
  return servers.length ? [...new Set(servers)].join('、') : '未标明服务器'
}

function serverAddress(node: string): string {
  const raw = node.trim()
  if (!raw || /password=|secret=/i.test(raw)) return ''
  try {
    const url = new URL(raw.includes('://') ? raw : `http://${raw}`)
    if (url.username || url.password) return url.host
    return url.host || ''
  } catch {
    return ''
  }
}

export function readDatabases(workspace: string): DeskDatabase[] {
  const path = join(workspace, '06.CoreServer', 'Release Assemblies', 'Config', 'appsettings.json')
  if (!existsSync(path)) return []
  let text = ''
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return []
  }
  const parsed = parseLooseJson(text)
  const rows = parsed && Array.isArray(parsed.DBS) ? parsed.DBS : []
  const out: DeskDatabase[] = []
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    const item = row as Record<string, unknown>
    if (item.Enabled === false) continue
    const name = String(item.ConnId || '').trim()
    if (!name) continue
    out.push({
      name,
      kind: dbKind(item.DBType),
      database: databaseName(String(item.Connection || '')),
    })
  }
  return out
}

function dbKind(value: unknown): string {
  const kinds: Record<number, string> = {
    0: 'MySQL',
    1: 'SQL Server',
    2: 'SQLite',
    3: 'Oracle',
    4: 'PostgreSQL',
  }
  return kinds[Number(value)] || '数据库'
}

export interface FrozenRelease {
  release_id: string
  project_id: string
  at: string
  end: DeskDeployable['end']
  name: string
  artifact: string
  files: string[]
  workspace: string
  target: '开发' | '正式'
}

export interface DeployReply {
  ok: boolean
  result: string
  reason: string
}

interface HandoffResult {
  ok: boolean
  status: string
  result: string
}

export interface DeployOptions extends DeskOptions {
  end?: string
  name?: string
  target?: string
  cursorChatBase?: string
  handoff?: (release: FrozenRelease) => HandoffResult | Promise<HandoffResult>
}

const DEPLOY_BUSY = new Set<string>()
const CLOSED = { ok: false, result: '安装包暂时打不开' }

/** 冻住这一行插件并交给对话写码执行端打包。项目桌面只记账，不跑构建。 */
export async function submitProjectDeploy(workspace: string, options: DeployOptions = {}): Promise<DeployReply> {
  let ensured: ReturnType<typeof ensurePortrait>
  try {
    ensured = ensurePortrait(workspace, { dataRoot: options.dataRoot, now: options.now })
  } catch (err) {
    const status = err instanceof PortraitError && err.message === '目录为空' ? '当前会话还没有工作区' : '打不开这个工作区'
    return { ok: false, result: status, reason: status }
  }
  if (!ensured.matched || !ensured.portrait) {
    return { ok: false, result: '这个项目还不能部署', reason: '这个项目还不能部署' }
  }
  const wantEnd = String(options.end || '').trim()
  const wantName = String(options.name || '').trim()
  if (!wantEnd || !wantName) {
    return { ok: false, result: '这次还没有改到可部署的插件', reason: '这次还没有改到可部署的插件' }
  }
  const files = filesForPlugin(ensured.portrait, changedFiles(workspace, options), wantEnd, wantName)
  if (!files.length) {
    return { ok: false, result: '这次还没有改到可部署的插件', reason: '这次还没有改到可部署的插件' }
  }
  const hit = pluginForFile(ensured.portrait, files[0] || '')
  if (!hit || hit.end !== wantEnd || hit.name !== wantName) {
    return { ok: false, result: '这次还没有改到可部署的插件', reason: '这次还没有改到可部署的插件' }
  }
  const target = chosenTarget(workspace, options.target)
  if (!target.ok) return { ok: false, result: target.reason, reason: target.reason }
  const projectId = ensured.project_id
  // 按「项目+端+插件」隔离；不同端可并行，同一行不可重入
  const busyKey = `${projectId}:${hit.end}:${hit.name}`
  if (DEPLOY_BUSY.has(busyKey)) return { ok: false, result: '正在部署', reason: '正在部署' }
  DEPLOY_BUSY.add(busyKey)
  try {
    const release: FrozenRelease = {
      release_id: `rel_${randomBytes(8).toString('hex')}`,
      project_id: projectId,
      at: (options.now || new Date()).toISOString(),
      end: hit.end,
      name: hit.name,
      artifact: hit.artifact,
      files,
      workspace,
      target: target.name,
    }
    let handed: HandoffResult | null = null
    try {
      const base = resolveCursorChatBase(options.cursorChatBase)
      handed = await (options.handoff || ((row) => handoffToCursorChat(row, base)))(release)
    } catch {
      handed = null
    }
    const outcome = outcomeOf(handed)
    appendRelease(options.dataRoot || portraitDataRoot(), release, outcome)
    return { ok: outcome.ok, result: outcome.result, reason: reasonFor(outcome.result, release.target) }
  } finally {
    DEPLOY_BUSY.delete(busyKey)
  }
}

export async function openPackagedRelease(
  workspace: string,
  releaseId: string,
  options: DeskOptions & {
    cursorChatBase?: string
    open?: (releaseId: string) => Promise<{ ok: boolean; result: string }> | { ok: boolean; result: string }
  } = {},
): Promise<{ ok: boolean; result: string }> {
  if (!/^rel_[a-f0-9]{16}$/.test(releaseId)) return CLOSED
  let projectId = ''
  try {
    const ensured = ensurePortrait(workspace, { dataRoot: options.dataRoot })
    if (!ensured.matched || !ensured.project_id) return CLOSED
    projectId = ensured.project_id
  } catch {
    return CLOSED
  }
  if (!releaseIsPackaged(options.dataRoot || portraitDataRoot(), projectId, releaseId)) return CLOSED
  try {
    const base = resolveCursorChatBase(options.cursorChatBase)
    const handed = await (options.open || ((id) => openOnCursorChat(id, base)))(releaseId)
    if (handed && handed.result === '已打开') return { ok: true, result: '已打开' }
  } catch {
    return CLOSED
  }
  return CLOSED
}

function releaseIsPackaged(dataRoot: string, projectId: string, releaseId: string): boolean {
  const file = join(dataRoot, 'projects', projectId, 'releases.jsonl')
  if (!existsSync(file)) return false
  let text = ''
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return false
  }
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const row = JSON.parse(trimmed) as Record<string, unknown>
      if (row.release_id === releaseId && row.result === '已打包') return true
    } catch {
      /* 坏行不能用来打开安装包 */
    }
  }
  return false
}

async function openOnCursorChat(releaseId: string, base: string): Promise<{ ok: boolean; result: string }> {
  try {
    const res = await fetch(`${base.replace(/\/$/, '')}/api/cursor-chat/project-release/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ release_id: releaseId }),
    })
    const body = (await res.json()) as { result?: unknown }
    if (body.result === '已打开') return { ok: true, result: '已打开' }
  } catch {
    /* 写码服务不可达 */
  }
  return CLOSED
}

function filesForPlugin(portrait: Portrait, files: string[], end: string, name: string): string[] {
  const out: string[] = []
  for (const file of files) {
    const hit = pluginForFile(portrait, file)
    if (!hit || hit.end !== end || hit.name !== name) continue
    const path = file.replace(/\\/g, '/').replace(/^\/+/, '')
    if (path && !out.includes(path)) out.push(path)
  }
  return out
}

function outcomeOf(handed: HandoffResult | null): { ok: boolean; status: 'succeeded' | 'packaged' | 'failed'; result: string } {
  if (!handed) return { ok: false, status: 'failed', result: '执行端没有响应' }
  if (handed.result === '已打包') return { ok: true, status: 'packaged', result: '已打包' }
  if (handed.result === '打包失败') return { ok: false, status: 'failed', result: '打包失败' }
  if (handed.ok === true && handed.status === 'succeeded' && handed.result === '已部署') {
    return { ok: true, status: 'succeeded', result: '已部署' }
  }
  if (handed.result === '执行端没有响应') return { ok: false, status: 'failed', result: '执行端没有响应' }
  return { ok: false, status: 'failed', result: '不能部署' }
}

function chosenTarget(workspace: string, raw: string | undefined): { ok: true; name: '开发' | '正式' } | { ok: false; reason: string } {
  const asked = String(raw || '').trim()
  const name = asked === '生产' ? '正式' : asked
  if (!name || name === '开发') return { ok: true, name: '开发' }
  if (name === '正式') {
    if (!readEnvironments(workspace).some((row) => row.name === '正式')) {
      return { ok: false, reason: '这个项目没有生产环境' }
    }
    return { ok: true, name: '正式' }
  }
  return { ok: false, reason: '不能按这个环境部署' }
}

function reasonFor(result: string, target: '开发' | '正式' = '开发'): string {
  if (result === '已打包' && target === '正式') return '已打包到正式，尚未上传'
  if (result === '已打包') return '已打包，尚未上传'
  if (result === '打包失败') return '打包失败'
  if (result === '已部署') return '已部署'
  if (result === '执行端没有响应') {
    return '对话写码未响应：请确认已启用「对话写码」插件并完全退出客户端再开'
  }
  if (result === '不能部署') return '这一端暂时不能按三端规则打包，请说明插件目录或改动文件后重试'
  return result
}

function appendRelease(
  dataRoot: string,
  release: FrozenRelease,
  outcome: { ok: boolean; status: string; result: string },
): void {
  const dir = join(dataRoot, 'projects', release.project_id)
  mkdirSync(dir, { recursive: true })
  const line = JSON.stringify({
    release_id: release.release_id,
    project_id: release.project_id,
    at: release.at,
    status: outcome.status,
    ok: outcome.ok,
    result: outcome.result,
    target: release.target,
    end: release.end,
    name: release.name,
    artifact: release.artifact,
    files: release.files,
  })
  appendFileSync(join(dir, 'releases.jsonl'), `${line}\n`, 'utf8')
}

async function handoffToCursorChat(release: FrozenRelease, base: string): Promise<HandoffResult> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 16 * 60 * 1000)
  try {
    const res = await fetch(`${base.replace(/\/$/, '')}/api/cursor-chat/project-release`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        release_id: release.release_id,
        project_id: release.project_id,
        workspace: release.workspace,
        end: release.end,
        name: release.name,
        artifact: release.artifact,
        files: release.files,
        target: release.target,
      }),
      signal: controller.signal,
    })
    const body = (await res.json()) as Partial<HandoffResult>
    if (body.result === '已打包') return { ok: true, status: 'packaged', result: '已打包' }
    if (body.result === '打包失败') return { ok: false, status: 'failed', result: '打包失败' }
    if (body.ok === true && body.status === 'succeeded' && body.result === '已部署') {
      return { ok: true, status: 'succeeded', result: '已部署' }
    }
    if (body.result === '执行端没有响应') return { ok: false, status: 'failed', result: '执行端没有响应' }
    return { ok: false, status: 'failed', result: '不能部署' }
  } catch {
    return { ok: false, status: 'failed', result: '执行端没有响应' }
  } finally {
    clearTimeout(timer)
  }
}

function databaseName(connection: string): string {
  const match = /(?:^|;)(?:Database|Initial Catalog)=([^;]+)/i.exec(connection)
  return match?.[1]?.trim() || '未标明库名'
}

function parseLooseJson(text: string): Record<string, unknown> | null {
  const stripped = text
    .replace(/^\uFEFF/, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:"'])\/\/.*$/gm, '$1')
    .replace(/,\s*([}\]])/g, '$1')
  try {
    const value = JSON.parse(stripped) as unknown
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null
    return value as Record<string, unknown>
  } catch {
    return null
  }
}
