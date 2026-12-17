import { randomBytes } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, normalize, resolve } from 'node:path'
import { DEPLOY_PERMISSION_POLICY, resolveActiveOperator } from './operator.js'
import { ensurePortrait, portraitDataRoot, type PortraitOptions } from './portrait.js'
import { PortraitError, type Portrait } from './types.js'

/** 再导出：权限策略显式 unrestricted，禁止在此加分环境闸门。 */
export { DEPLOY_PERMISSION_POLICY }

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
  /** 操作者账号（登录态）；无登录为空串，不做权限判断 */
  operator: string
  can_open: boolean
  /** 读页重算：同一端×环境×插件仅最新可回退行有 true */
  can_rollback: boolean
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
  /**
   * 开发：本机 Web 入口（nginx listen，如 127.0.0.1:6682）
   * 正式/测试：配置中心节点（AgileConfig.nodes）
   */
  server: string
  /** 本机后端 Port（.ci-server-home → service.info.json）；开发/正式/测试同一值 */
  project_port: string
}

export interface DeskDatabase {
  /** 环境名：开发 / 测试 / 正式（一眼区分开发库与生产库） */
  name: string
  kind: string
  /** 连接主机（Server / Data Source），不含账号口令 */
  host: string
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
  /** 自检可注入；缺省用当前登录显示名，给尚无操作者的旧记录补记 */
  operatorFill?: string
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
        status: '只有复合三端插件项目才有项目管理',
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
      releases: (() => {
        backfillMissingOperators(dataRoot, ensured.project_id, operatorFillOf(options))
        return readReleases(dataRoot, ensured.project_id)
      })(),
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

function operatorFillOf(options: DeskOptions): string {
  if (typeof options.operatorFill === 'string') return options.operatorFill.trim().slice(0, 80)
  return resolveActiveOperator()
}

/** 旧账本没有 operator 时补上当前登录显示名；已有操作者的行不改。 */
function backfillMissingOperators(dataRoot: string, projectId: string, operator: string): string {
  if (!operator) return operator
  const file = join(dataRoot, 'projects', projectId, 'releases.jsonl')
  if (!existsSync(file)) return operator
  let text = ''
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return operator
  }
  let changed = false
  const lines = text.split(/\r?\n/)
  const next = lines.map((line) => {
    const trimmed = line.trim()
    if (!trimmed) return line
    try {
      const row = JSON.parse(trimmed) as Record<string, unknown>
      if (!row || typeof row !== 'object' || Array.isArray(row)) return line
      const current = typeof row.operator === 'string' ? row.operator.trim() : ''
      if (current) return line
      row.operator = operator
      changed = true
      return JSON.stringify(row)
    } catch {
      return line
    }
  })
  if (!changed) return operator
  const body = next.join('\n').replace(/\n+$/, '')
  try {
    writeFileSync(file, body ? `${body}\n` : '', 'utf8')
  } catch {
    /* 补记失败不挡页面；本轮读到的仍是旧行 */
  }
  return operator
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
  const out: Array<
    DeskRelease & {
      sortMs: number
      sortSeq: number
      groupKey: string
      kind: 'deployed' | 'withdrawn' | 'other'
      rollbackEligible: boolean
    }
  > = []
  const withdrawnIds = new Set<string>()
  let seq = 0
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const row = JSON.parse(trimmed) as Record<string, unknown>
      if (!row || typeof row !== 'object') continue
      if (row.result === '已撤回' && typeof row.rollback_of === 'string' && /^rel_[a-f0-9]{16}$/.test(row.rollback_of)) {
        withdrawnIds.add(row.rollback_of)
      }
      const releaseId = releaseIdOf(row)
      const target = releaseTarget(row)
      const end = row.end === 'Server' || row.end === 'Web' || row.end === 'App' ? row.end : ''
      const name = typeof row.name === 'string' ? row.name.trim() : ''
      const snapshotId =
        typeof row.snapshot_id === 'string' && /^snap_[a-f0-9]{16}$/.test(row.snapshot_id) ? row.snapshot_id : ''
      const groupKey = end && name && target ? `${end}|${target}|${name}` : ''
      const kind =
        row.result === '已撤回' && groupKey
          ? 'withdrawn'
          : row.result === '已部署' && snapshotId && row.can_rollback === true && releaseId
            ? 'deployed'
            : 'other'
      out.push({
        at: releaseTime(row),
        result: releaseResult(row),
        target,
        plugin: releasePlugin(row),
        operator: releaseOperator(row),
        can_open: row.result === '已打包' && releaseId !== '',
        can_rollback: false,
        release_id: releaseId,
        sortMs: releaseSortMs(row),
        sortSeq: seq++,
        groupKey,
        kind,
        rollbackEligible: false,
      })
    } catch {
      /* 坏行跳过，不把原文带回页面 */
    }
  }
  for (const row of out) {
    if (row.kind === 'deployed' && row.release_id && !withdrawnIds.has(row.release_id)) {
      row.rollbackEligible = true
    }
  }
  // 最新在上；同秒按写入顺序倒序（后写的更靠前）
  out.sort((a, b) => (b.sortMs - a.sortMs) || (b.sortSeq - a.sortSeq))
  // 每个端×环境×插件：若最新相关事件是「已撤回」，则暂无可回退；否则只点亮最新未撤回的已部署
  const settledGroup = new Set<string>()
  for (const row of out) {
    if (!row.groupKey || settledGroup.has(row.groupKey)) {
      row.can_rollback = false
      continue
    }
    if (row.kind === 'withdrawn') {
      settledGroup.add(row.groupKey)
      row.can_rollback = false
      continue
    }
    if (row.kind === 'deployed' && row.rollbackEligible) {
      settledGroup.add(row.groupKey)
      row.can_rollback = true
      continue
    }
    row.can_rollback = false
  }
  return out.map(({ sortMs: _ms, sortSeq: _seq, groupKey: _gk, kind: _k, rollbackEligible: _el, ...row }) => row)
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

function releaseOperator(row: Record<string, unknown>): string {
  const raw = typeof row.operator === 'string' ? row.operator.trim() : ''
  if (!raw || raw.length > 80) return raw ? raw.slice(0, 80) : ''
  return raw
}

function releaseResult(row: Record<string, unknown>): string {
  const rawResult = typeof row.result === 'string' ? row.result : ''
  // 历史账本/旧版文案归一（展示层；不改磁盘原行）
  if (rawResult === '已部署。结构已同步' || rawResult === '已部署，结构已同步') {
    return '已部署，数据库已同步'
  }
  if (rawResult === '结构已同步，文件未更新') return '数据库已同步，文件未更新'
  const schema = schemaSentence(rawResult, typeof row.schema_status === 'string' ? row.schema_status : '')
  if (schema) return schema
  if (rawResult === '已打包') return '已打包，尚未上传'
  if (rawResult === '打包失败') return '打包失败'
  if (rawResult === '执行端没有响应') return '打包失败：对话写码未响应'
  if (rawResult === '不能部署') return '打包失败：这一端暂时不能按三端规则打包'
  if (rawResult === '已撤回') return '已撤回至上一版'
  if (rawResult === '回退失败') return '回退失败'
  if (rawResult === '不能回退') return '不能回退'
  if (rawResult === '部署失败') return '部署失败'
  const status = typeof row.status === 'string' ? row.status : ''
  if (rawResult && rawResult !== '已部署') return status === 'failed' || row.ok === false ? '部署失败' : '已记录'
  if (status === 'succeeded' || row.ok === true || rawResult === '已部署') return '已部署'
  if (status === 'failed' || row.ok === false) return '部署失败'
  return '已记录'
}

const DEPLOY_REASON = '本轮有改动，可交给对话写码打包后部署'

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
  // 编译产出在 Release Assemblies/Plugins/{assembly}.dll，也算改到了对应 Server 插件
  const releaseHit = path.match(/(?:^|\/)Release Assemblies\/Plugins\/([^/]+)\.(dll|pdb|xml)$/i)
  if (releaseHit) {
    const stem = String(releaseHit[1] || '')
    // 与打包侧一致：拒绝 . / .. 等非法程序集名
    if (stem && !stem.startsWith('.') && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(stem)) {
      for (const plugin of portrait.server.plugins) {
        if (plugin.assembly === stem || plugin.artifact === `${stem}.dll`) {
          return { end: 'Server', name: plugin.assembly, artifact: plugin.artifact }
        }
      }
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

/** 写码任务里真正动过的路径：同步 + 删除都算（删除页面也要重新部署 Web） */
function jobCodingFiles(row: Record<string, unknown>): string[] {
  return [
    ...new Set([
      ...fileList(row.synced_files),
      ...fileList(row.last_synced_files),
      ...fileList(row.deleted_files),
    ]),
  ]
}

/**
 * 取本会话（或无会话时全工程）最近一轮「有写码结果」的改动文件。
 * - succeeded：正常
 * - failed 但仍有同步/删除：兼容旧审计误杀，仍可部署已落盘改动
 * - cancelled / running 等：忽略
 */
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
    const status = String(row.status || '')
    if (status !== 'succeeded' && status !== 'failed') continue
    const jobWorkspace = workspaceKey(String(row.workspace || ''))
    if (!jobWorkspace || jobWorkspace !== want) continue
    // 有 session_id 时只认本会话；禁止回退到同工程其它会话的最新任务
    if (session && String(row.dsh_session_id || '') !== session) continue
    const files = jobCodingFiles(row)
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
  const projectPort = readProjectPort(workspace)
  const localEntry = readLocalWebEntry(projectPort)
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
    if (slot.name === '开发') {
      // 开发从本机取入口；项目端口与正式同一本机 Port
      out.push({
        name: slot.name,
        server: localEntry || '未标明本机入口',
        project_port: projectPort,
      })
      continue
    }
    // 正式/测试：服务器从配置中心取；项目端口仍是同一本机 Port
    out.push({
      name: slot.name,
      server: serverOf(parseLooseJson(text)),
      project_port: projectPort,
    })
  }
  return out
}

/** 按后端 Port 在 nginx conf 里找 listen，得到本机 Web 入口（禁止写死 6682）。 */
export function readLocalWebEntry(projectPort: string): string {
  const port = String(projectPort || '').trim()
  if (!/^\d{2,5}$/.test(port)) return ''
  const conf = findNginxConfForProjectPort(port)
  if (!conf) return ''
  let text = ''
  try {
    text = readFileSync(conf, 'utf8')
  } catch {
    return ''
  }
  const listen = text.match(/\blisten\s+(\d{2,5})\b/)
  const entryPort = listen?.[1] || ''
  return /^\d{2,5}$/.test(entryPort) ? `127.0.0.1:${entryPort}` : ''
}

function findNginxConfForProjectPort(port: string): string | null {
  const confDir = join('C:', 'nginx', 'conf')
  if (!existsSync(confDir)) return null
  try {
    if (!statSync(confDir).isDirectory()) return null
  } catch {
    return null
  }
  const prefer = ['6682.conf', 'nginx.conf']
  const names = new Set<string>(prefer)
  try {
    for (const n of readdirSync(confDir)) {
      if (n.endsWith('.conf')) names.add(n)
    }
  } catch {
    return null
  }
  const needle = `127.0.0.1:${port}`
  for (const name of names) {
    const file = join(confDir, name)
    if (!existsSync(file)) continue
    try {
      if (!statSync(file).isFile()) continue
      const text = readFileSync(file, 'utf8')
      if (text.includes(needle)) return file
    } catch {
      /* skip */
    }
  }
  return null
}

/**
 * 本机项目服务端口：与部署落点同一权威链（.ci-server-home → Config/service.info.json Port）。
 * 禁止写死 6684；未配置或无效时返回空串。
 */
export function readProjectPort(workspace: string): string {
  const home = readCiServerHomePath(workspace)
  if (!home) return ''
  const info = join(home, 'Config', 'service.info.json')
  if (!existsSync(info)) return ''
  try {
    const json = JSON.parse(readFileSync(info, 'utf8')) as { Port?: unknown }
    const port = String(json.Port || '').trim()
    return /^\d{2,5}$/.test(port) ? port : ''
  } catch {
    return ''
  }
}

function readCiServerHomePath(workspace: string): string | null {
  const root = String(workspace || '').trim()
  if (!root) return null
  const candidates = [
    join(root, '.ci-server-home'),
    join(root, '06.CoreServer', '.ci-server-home'),
  ]
  for (const base of [
    join(root, '06.CoreServer', 'Plugins'),
    join(root, '30.Web', 'Plugins'),
    join(root, '40.APP', 'Plugins'),
  ]) {
    if (!existsSync(base)) continue
    try {
      if (!statSync(base).isDirectory()) continue
      for (const name of readdirSync(base)) {
        if (!name || name.startsWith('.')) continue
        candidates.push(join(base, name, '.ci-server-home'))
      }
    } catch {
      /* skip */
    }
  }
  for (const file of candidates) {
    const path = readHomePointer(file)
    if (path) return path
  }
  return null
}

function readHomePointer(file: string): string | null {
  if (!existsSync(file)) return null
  try {
    if (!statSync(file).isFile()) return null
    const text = readFileSync(file, 'utf8')
    for (const line of text.split(/\r?\n/)) {
      const t = line.trim()
      if (!t || t.startsWith('#') || t.startsWith('//')) continue
      if (!isAbsolute(t) || t.includes('\0')) return null
      const normalized = normalize(t)
      return existsSync(normalized) && statSync(normalized).isDirectory() ? resolve(normalized) : null
    }
  } catch {
    return null
  }
  return null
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

/**
 * 按环境展示主库（优先 MainDB），方便对照「开发库 / 生产库」。
 * 不再罗列 MainDB/HistoryDB/ConfigDB 等多路 ConnId（易误解成三台库）。
 */
export function readDatabases(workspace: string): DeskDatabase[] {
  const configDir = join(workspace, '06.CoreServer', 'Release Assemblies', 'Config')
  const slots: Array<{ file: string; name: string }> = [
    { file: 'appsettings.Development.json', name: '开发' },
    { file: 'appsettings.Staging.json', name: '测试' },
    { file: 'appsettings.Production.json', name: '正式' },
  ]
  const basePrimary = readPrimaryDatabase(join(configDir, 'appsettings.json'))
  const out: DeskDatabase[] = []
  for (const slot of slots) {
    const path = join(configDir, slot.file)
    if (!existsSync(path)) continue
    const fromEnv = readPrimaryDatabase(path)
    // 开发若环境文件未写 DBS，可回落公共 appsettings；正式/测试不猜，避免把开发库当成生产库
    const picked = fromEnv || (slot.name === '开发' ? basePrimary : null)
    out.push({
      name: slot.name,
      kind: picked?.kind || '数据库',
      host: picked?.host || '未标明地址',
      database: picked?.database || '未标明库名',
    })
  }
  return out
}

function readPrimaryDatabase(path: string): { kind: string; host: string; database: string } | null {
  if (!existsSync(path)) return null
  let text = ''
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return null
  }
  const parsed = parseLooseJson(text)
  const rows = parsed && Array.isArray(parsed.DBS) ? parsed.DBS : []
  let fallback: { kind: string; host: string; database: string } | null = null
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    const item = row as Record<string, unknown>
    if (item.Enabled === false) continue
    const connId = String(item.ConnId || '').trim()
    if (!connId) continue
    const connection = String(item.Connection || '')
    const hit = {
      kind: dbKind(item.DBType),
      host: databaseHost(connection) || '未标明地址',
      database: databaseName(connection) || '未标明库名',
    }
    if (connId === 'MainDB') return hit
    if (!fallback) fallback = hit
  }
  return fallback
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
  snapshot_id?: string
  can_rollback?: boolean
  /** 上传/探活失败原因；含「未接通」时保持已打包 */
  reason?: string
  schema_status?: string
  schema_scripts?: string[]
  schema_can_rollback?: boolean
  database?: string
}

export interface DeployOptions extends DeskOptions {
  end?: string
  name?: string
  target?: string
  cursorChatBase?: string
  /** 自检可注入；缺省读 WorkBuddy 登录态。空串也写入账本（表示未标明）。 */
  operator?: string
  handoff?: (release: FrozenRelease) => HandoffResult | Promise<HandoffResult>
  /** 自检可注入；缺省在打包成功后 fail-soft 调写码口 /deploy */
  uploadDeploy?: (release: FrozenRelease) => HandoffResult | Promise<HandoffResult | null> | null
}

export interface RollbackOptions extends DeskOptions {
  cursorChatBase?: string
  /** 自检可注入；缺省读 WorkBuddy 登录态 */
  operator?: string
  /** 删表、删列的第二次确认。只有 true 才允许执行这类 down。 */
  schemaConfirm?: boolean
  rollback?: (args: {
    release_id: string
    snapshot_id: string
    end: string
    name: string
    target: string
    workspace: string
    schema_confirm?: boolean
    operator?: string
  }) => HandoffResult | Promise<HandoffResult>
}

function operatorForAudit(options: { operator?: string }): string {
  // 权限策略 unrestricted：此处只记账，绝不按账号拦截
  void DEPLOY_PERMISSION_POLICY
  if (typeof options.operator === 'string') return options.operator.trim().slice(0, 80)
  return resolveActiveOperator()
}

const DEPLOY_BUSY = new Set<string>()
const CLOSED = { ok: false, result: '安装包暂时打不开' }
const ROLLBACK_CLOSED = { ok: false, result: '不能回退', reason: '不能回退' }

/** 冻住这一行插件并交给对话写码执行端打包；上传未接通时保持「已打包」，绝不假已部署。 */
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
  // 按「项目+端+环境+插件」隔离；与回退互斥
  const busyKey = `${projectId}:${hit.end}:${target.name}:${hit.name}`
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
    let outcome = outcomeOf(handed)
    const operator = operatorForAudit(options)
    // 打包成功后尝试上传；未接通/旧写码口/网络异常 → 保持已打包，不把成功打成失败。
    // 自检若只注入 handoff，不自动打真网 upload，避免 16 分钟超时。
    if (outcome.result === '已打包' && (options.uploadDeploy || !options.handoff)) {
      try {
        const base = resolveCursorChatBase(options.cursorChatBase)
        const uploaded = await (options.uploadDeploy || ((row) => uploadDeployOnCursorChat(row, base, operator)))(release)
        const promoted = promoteDeployOutcome(uploaded)
        if (promoted) {
          outcome = promoted
        } else if (!uploaded) {
          // 上传口超时/无响应：禁止继续显示「已打包，尚未上传」（包可能已进仓库，任务却没跑完）
          outcome = { ok: false, status: 'failed', result: '部署失败' }
        }
        // uploaded.result===已打包 → 真·未接通，保持已打包；部署失败已由 promote 升格
      } catch {
        outcome = { ok: false, status: 'failed', result: '部署失败' }
      }
    }
    appendRelease(options.dataRoot || portraitDataRoot(), release, outcome, operator)
    return {
      ok: outcome.ok,
      result: outcome.result,
      reason: schemaSentence(outcome.result, outcome.schema_status || '') || reasonFor(outcome.result, release.target),
    }
  } finally {
    DEPLOY_BUSY.delete(busyKey)
  }
}

/** 仅当前可回退行可点；成功只追加「已撤回」，不改写原已部署行。 */
export async function submitProjectRollback(
  workspace: string,
  releaseId: string,
  options: RollbackOptions = {},
): Promise<DeployReply> {
  if (!/^rel_[a-f0-9]{16}$/.test(releaseId)) return ROLLBACK_CLOSED
  let ensured: ReturnType<typeof ensurePortrait>
  try {
    ensured = ensurePortrait(workspace, { dataRoot: options.dataRoot, now: options.now })
  } catch {
    return ROLLBACK_CLOSED
  }
  if (!ensured.matched || !ensured.project_id) return ROLLBACK_CLOSED
  const dataRoot = options.dataRoot || portraitDataRoot()
  const current = findRollbackTarget(dataRoot, ensured.project_id, releaseId)
  if (!current) return ROLLBACK_CLOSED
  const busyKey = `${ensured.project_id}:${current.end}:${current.target}:${current.name}`
  if (DEPLOY_BUSY.has(busyKey)) return { ok: false, result: '正在部署', reason: '正在部署或回退' }
  DEPLOY_BUSY.add(busyKey)
  try {
    const operator = operatorForAudit(options)
    let handed: HandoffResult | null = null
    try {
      const base = resolveCursorChatBase(options.cursorChatBase)
      const rollbackArgs = {
        release_id: current.release_id,
        snapshot_id: current.snapshot_id,
        end: current.end,
        name: current.name,
        target: current.target,
        workspace,
        schema_confirm: options.schemaConfirm === true,
        operator,
      }
      handed = await (options.rollback || ((args) => rollbackOnCursorChat(args, base)))(rollbackArgs)
    } catch {
      handed = null
    }
    if (handed?.result === '不能回退' && handed.reason === '删除表或字段需要再次确认') {
      return { ok: false, result: '不能回退', reason: '删除表或字段需要再次确认' }
    }
    const outcome = rollbackOutcomeOf(handed)
    appendRollbackRelease(
      dataRoot,
      {
        project_id: ensured.project_id,
        at: (options.now || new Date()).toISOString(),
        end: current.end,
        name: current.name,
        target: current.target,
        rollback_of: current.release_id,
      },
      outcome,
      operator,
    )
    const schemaText = schemaSentence(outcome.result, outcome.schema_status || '')
    return {
      ok: outcome.ok,
      result: outcome.result,
      reason: schemaText || (outcome.result === '已撤回' ? '已撤回至上一版' : outcome.result === '回退失败' ? '回退失败' : '不能回退'),
    }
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

interface RecordedOutcome {
  ok: boolean
  status: string
  result: string
  snapshot_id?: string
  can_rollback?: boolean
  schema_status?: string
  schema_scripts?: string[]
  schema_can_rollback?: boolean
  database?: string
}

function outcomeOf(handed: HandoffResult | null): RecordedOutcome {
  if (!handed) return { ok: false, status: 'failed', result: '执行端没有响应' }
  if (handed.result === '已打包') return { ok: true, status: 'packaged', result: '已打包' }
  if (handed.result === '打包失败') return { ok: false, status: 'failed', result: '打包失败' }
  if (handed.ok === true && handed.status === 'succeeded' && handed.result === '已部署') {
    const snapshotId =
      typeof handed.snapshot_id === 'string' && /^snap_[a-f0-9]{16}$/.test(handed.snapshot_id)
        ? handed.snapshot_id
        : ''
    // 无合法快照 id 的「已部署」一律降级，防止假成功可回退
    if (!snapshotId) return { ok: false, status: 'failed', result: '不能部署' }
    return {
      ok: true,
      status: 'succeeded',
      result: '已部署',
      snapshot_id: snapshotId,
      can_rollback: handed.can_rollback === true,
      ...schemaFrom(handed),
    }
  }
  if (handed.result === '执行端没有响应') return { ok: false, status: 'failed', result: '执行端没有响应' }
  return { ok: false, status: 'failed', result: '不能部署' }
}

/** 仅当上传口明确返回已部署+快照时升格；其它一律忽略，保留已打包。 */
function promoteDeployOutcome(uploaded: HandoffResult | null | undefined): RecordedOutcome | null {
  if (!uploaded) return null
  if (uploaded.result === '已打包') return null
  if (uploaded.ok === true && uploaded.status === 'succeeded' && uploaded.result === '已部署') {
    const promoted = outcomeOf(uploaded)
    return promoted.result === '已部署' ? promoted : null
  }
  // 真上传失败才升格为部署失败；「未接通」类保持已打包
  if (uploaded.result === '部署失败') {
    if (String(uploaded.reason || '').includes('未接通')) return null
    return { ok: false, status: 'failed', result: '部署失败', ...schemaFrom(uploaded) }
  }
  return null
}

function rollbackOutcomeOf(handed: HandoffResult | null): RecordedOutcome {
  if (!handed) return { ok: false, status: 'failed', result: '回退失败' }
  if (handed.result === '已撤回' && handed.ok === true) {
    return { ok: true, status: 'rolled_back', result: '已撤回', ...schemaFrom(handed) }
  }
  if (handed.result === '不能回退') return { ok: false, status: 'failed', result: '不能回退' }
  if (handed.result === '回退失败') return { ok: false, status: 'failed', result: '回退失败', ...schemaFrom(handed) }
  return { ok: false, status: 'failed', result: '不能回退' }
}

const SCHEMA_STATUS = new Set([
  '无结构变更',
  '已同步',
  '结构失败',
  '结构已同步文件未更新',
  '结构已回退',
  '结构未回退',
  '结构回退失败',
])

function schemaFrom(body: Partial<HandoffResult> | null | undefined): Pick<
  RecordedOutcome,
  'schema_status' | 'schema_scripts' | 'schema_can_rollback' | 'database'
> {
  const status = typeof body?.schema_status === 'string' && SCHEMA_STATUS.has(body.schema_status) ? body.schema_status : ''
  if (!status) return {}
  const scripts = Array.isArray(body?.schema_scripts)
    ? body.schema_scripts.filter((name) => typeof name === 'string' && /^[^\\/\0]{1,180}$/.test(name)).slice(0, 50)
    : []
  const database = typeof body?.database === 'string' && /^[A-Za-z0-9_]{1,128}$/.test(body.database) ? body.database : ''
  return {
    schema_status: status,
    ...(scripts.length ? { schema_scripts: scripts } : {}),
    ...(database ? { database } : {}),
    schema_can_rollback: body?.schema_can_rollback === true,
  }
}

function schemaSentence(result: string, schema: string): string {
  if (schema === '结构已同步文件未更新') return '数据库已同步，文件未更新'
  if (schema === '结构失败') return '部署失败：数据库结构未完成'
  if (schema === '已同步' && result === '已部署') return '已部署，数据库已同步'
  if (schema === '结构已回退' && result === '已撤回') return '已撤回，数据库已回退'
  if (schema === '结构未回退' && result === '已撤回') return '已撤回，数据库未回退'
  if (schema === '结构回退失败') return '文件已撤回，数据库回退失败'
  return ''
}

function writeSchema(row: Record<string, unknown>, outcome: RecordedOutcome): void {
  if (!outcome.schema_status || !SCHEMA_STATUS.has(outcome.schema_status)) return
  row.schema_status = outcome.schema_status
  if (outcome.schema_scripts?.length) row.schema_scripts = outcome.schema_scripts
  if (outcome.database) row.database = outcome.database
  row.schema_can_rollback = outcome.schema_can_rollback === true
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
  if (result === '部署失败') return '部署失败'
  if (result === '执行端没有响应') {
    return '对话写码未响应：请确认已启用「对话写码」插件并完全退出客户端再开'
  }
  if (result === '不能部署') return '这一端暂时不能按三端规则打包，请说明插件目录或改动文件后重试'
  return result
}

function appendRelease(
  dataRoot: string,
  release: FrozenRelease,
  outcome: RecordedOutcome,
  operator: string,
): void {
  const dir = join(dataRoot, 'projects', release.project_id)
  mkdirSync(dir, { recursive: true })
  const row: Record<string, unknown> = {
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
    operator,
  }
  if (outcome.result === '已部署' && outcome.snapshot_id) {
    row.snapshot_id = outcome.snapshot_id
    row.can_rollback = outcome.can_rollback === true
  }
  writeSchema(row, outcome)
  appendFileSync(join(dir, 'releases.jsonl'), `${JSON.stringify(row)}\n`, 'utf8')
}

function appendRollbackRelease(
  dataRoot: string,
  release: {
    project_id: string
    at: string
    end: string
    name: string
    target: string
    rollback_of: string
  },
  outcome: RecordedOutcome,
  operator: string,
): void {
  const dir = join(dataRoot, 'projects', release.project_id)
  mkdirSync(dir, { recursive: true })
  const row: Record<string, unknown> = {
    release_id: `rel_${randomBytes(8).toString('hex')}`,
    project_id: release.project_id,
    at: release.at,
    status: outcome.status,
    ok: outcome.ok,
    result: outcome.result,
    target: release.target,
    end: release.end,
    name: release.name,
    rollback_of: release.rollback_of,
    operator,
  }
  writeSchema(row, outcome)
  appendFileSync(join(dir, 'releases.jsonl'), `${JSON.stringify(row)}\n`, 'utf8')
}

function findRollbackTarget(
  dataRoot: string,
  projectId: string,
  releaseId: string,
): { release_id: string; snapshot_id: string; end: string; name: string; target: string } | null {
  const rows = projectDeskViewReleasesRaw(dataRoot, projectId)
  const view = readReleases(dataRoot, projectId)
  const allowed = view.find((row) => row.release_id === releaseId && row.can_rollback === true)
  if (!allowed) return null
  const raw = rows.find((row) => row.release_id === releaseId)
  if (!raw) return null
  const snapshotId = typeof raw.snapshot_id === 'string' ? raw.snapshot_id : ''
  const end = raw.end === 'Server' || raw.end === 'Web' || raw.end === 'App' ? raw.end : ''
  const name = typeof raw.name === 'string' ? raw.name.trim() : ''
  const target = raw.target === '开发' || raw.target === '正式' ? raw.target : ''
  if (!snapshotId || !end || !name || !target) return null
  if (!/^snap_[a-f0-9]{16}$/.test(snapshotId)) return null
  return { release_id: releaseId, snapshot_id: snapshotId, end, name, target }
}

function projectDeskViewReleasesRaw(dataRoot: string, projectId: string): Record<string, unknown>[] {
  const file = join(dataRoot, 'projects', projectId, 'releases.jsonl')
  if (!existsSync(file)) return []
  let text = ''
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return []
  }
  const out: Record<string, unknown>[] = []
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const row = JSON.parse(trimmed) as Record<string, unknown>
      if (row && typeof row === 'object') out.push(row)
    } catch {
      /* skip */
    }
  }
  return out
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
      return {
        ok: true,
        status: 'succeeded',
        result: '已部署',
        snapshot_id: typeof body.snapshot_id === 'string' ? body.snapshot_id : '',
        can_rollback: body.can_rollback === true,
      }
    }
    if (body.result === '执行端没有响应') return { ok: false, status: 'failed', result: '执行端没有响应' }
    return { ok: false, status: 'failed', result: '不能部署' }
  } catch {
    return { ok: false, status: 'failed', result: '执行端没有响应' }
  } finally {
    clearTimeout(timer)
  }
}

async function uploadDeployOnCursorChat(
  release: FrozenRelease,
  base: string,
  operator: string,
): Promise<HandoffResult | null> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 16 * 60 * 1000)
  try {
    const res = await fetch(`${base.replace(/\/$/, '')}/api/cursor-chat/project-release/deploy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        release_id: release.release_id,
        workspace: release.workspace,
        end: release.end,
        name: release.name,
        target: release.target,
        operator,
      }),
      signal: controller.signal,
    })
    if (!res.ok) return null
    const body = (await res.json()) as Partial<HandoffResult> & { reason?: string }
    if (body.result === '已打包') return { ok: true, status: 'packaged', result: '已打包' }
    if (body.result === '已部署') {
      return {
        ok: body.ok === true,
        status: String(body.status || ''),
        result: '已部署',
        snapshot_id: typeof body.snapshot_id === 'string' ? body.snapshot_id : '',
        can_rollback: body.can_rollback === true,
        ...schemaFrom(body),
      }
    }
    if (body.result === '部署失败') {
      return {
        ok: false,
        status: 'failed',
        result: '部署失败',
        reason: typeof body.reason === 'string' ? body.reason : '',
        ...schemaFrom(body),
      }
    }
    return null
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

async function rollbackOnCursorChat(
  args: {
    release_id: string
    snapshot_id: string
    end: string
    name: string
    target: string
    workspace: string
    schema_confirm?: boolean
    operator?: string
  },
  base: string,
): Promise<HandoffResult> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 16 * 60 * 1000)
  try {
    const res = await fetch(`${base.replace(/\/$/, '')}/api/cursor-chat/project-release/rollback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(args),
      signal: controller.signal,
    })
    const body = (await res.json()) as Partial<HandoffResult>
    if (body.result === '已撤回') {
      return { ok: true, status: 'rolled_back', result: '已撤回', ...schemaFrom(body) }
    }
    if (body.result === '回退失败') {
      return { ok: false, status: 'failed', result: '回退失败', ...schemaFrom(body) }
    }
    if (body.reason === '删除表或字段需要再次确认') {
      return { ok: false, status: 'failed', result: '不能回退', reason: '删除表或字段需要再次确认' }
    }
    return { ok: false, status: 'failed', result: '不能回退' }
  } catch {
    return { ok: false, status: 'failed', result: '回退失败' }
  } finally {
    clearTimeout(timer)
  }
}

function databaseName(connection: string): string {
  const match = /(?:^|;)(?:Database|Initial Catalog)=([^;]+)/i.exec(connection)
  return match?.[1]?.trim() || '未标明库名'
}

/** 只取主机；丢弃 uid/pwd/password 等敏感段。 */
function databaseHost(connection: string): string {
  const raw = String(connection || '').trim()
  if (!raw) return ''
  const match = /(?:^|;)(?:Server|Data Source)=([^;]+)/i.exec(raw)
  const host = match?.[1]?.trim() || ''
  if (!host) return ''
  if (/password|pwd=|user id|uid=/i.test(host)) return ''
  return host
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
