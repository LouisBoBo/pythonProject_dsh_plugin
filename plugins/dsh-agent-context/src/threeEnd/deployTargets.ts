/**
 * 项目管理界面：本机「一套部署标准」。
 * 项目放哪都行，都共用同一套后端/前端落点；条件齐了才能部署。
 * 包↔目标自动发布由写码端上传前自动办理，不按项目各配一套。
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, normalize, resolve } from 'node:path'

export type DeployTargetKind = 'Server' | 'Web'

export type DeployTargetRow = {
  end: DeployTargetKind
  /** 业务名：后端 / 前端 */
  title: string
  ready: boolean
  /** 给人看的短句，不含密钥与隐式文件名 */
  label: string
  /** 详细说明（本机联调可含路径） */
  detail: string
  target_name: string
  target_type: string
  /** 未就绪时可点「添加目标」 */
  can_add: boolean
  /** 已就绪也可改目录（选错时可切换） */
  can_edit: boolean
  /** 添加前需要用户确认/填写目录 */
  path_needed: boolean
  /** 预填目录（有则优先一键登记） */
  suggested_path: string
}

export type DeployCondition = {
  id: 'agent' | 'server_target' | 'web_target' | 'auto_bind'
  title: string
  ok: boolean
  detail: string
}

export type DeployTargetsProbe = {
  ok: boolean
  base_url: string
  agent_online: boolean
  rows: DeployTargetRow[]
  /** 本机一套标准：必要条件清单 */
  conditions: DeployCondition[]
  /** 按端：条件齐了才允许点部署 */
  ready_for: { Server: boolean; Web: boolean }
  /** 标准说明（给人看） */
  standard_note: string
  /** @deprecated 用 rows[].can_add；保留兼容旧客户端 */
  can_ensure_web: boolean
  can_ensure_server: boolean
  hint: string
}

export const DEPLOY_STANDARD_NOTE =
  '本机只订一套后端落点、一套前端落点。项目放在何处都行，都按这套标准选目标并部署；不按项目另起一套。'

export type EnsureTargetResult = {
  ok: boolean
  result: string
  reason: string
  created: boolean
}

/** @deprecated 别名，兼容旧 import */
export type EnsureWebTargetResult = EnsureTargetResult

type SysTarget = {
  CID?: string
  CTARGET_NAME?: string
  CTARGET_CODE?: string
  CTARGET_TYPE?: string
  CSERVER_ID?: string
  CCONFIG_JSON?: string
  CIS_ENABLED?: string
  CSERVER_NAME?: string
}

type SysServer = {
  CID?: string
  CSERVER_NAME?: string
  AvailabilityStatus?: string
  CIS_ENABLED?: string
  CREGISTER_STATUS?: string
}

function unwrapEnvelope(raw: unknown): { Success: boolean; Datas: unknown } {
  const root = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const nested = root.data && typeof root.data === 'object' ? (root.data as Record<string, unknown>) : null
  const body = nested && ('Success' in nested || 'Datas' in nested) ? nested : root
  return {
    Success: (body as { Success?: unknown }).Success === true,
    Datas: (body as { Datas?: unknown }).Datas,
  }
}

function datasToRows(datas: unknown): any[] {
  if (Array.isArray(datas)) return datas
  if (datas && typeof datas === 'object') {
    const obj = datas as Record<string, unknown>
    if (Array.isArray(obj.list)) return obj.list
    if (Array.isArray(obj.Datas)) return obj.Datas
  }
  return []
}

/** 列表接口必须 Success===true；失败不得当成空列表（否则会重复 SaveTarget）。 */
function unwrapSysList(raw: unknown): { ok: true; rows: any[] } | { ok: false } {
  const body = unwrapEnvelope(raw)
  if (!body.Success) return { ok: false }
  return { ok: true, rows: datasToRows(body.Datas) }
}

function unwrapDatas(raw: unknown): any[] {
  const listed = unwrapSysList(raw)
  return listed.ok ? listed.rows : []
}

function normPath(p: string): string {
  return normalize(String(p || '').trim()).replace(/[\\/]+$/, '').toLowerCase()
}

function asReal(dir: string): string {
  try {
    return realpathSync(dir)
  } catch {
    return dir
  }
}

function looksLikeServerHome(dir: string): boolean {
  const p = String(dir || '').trim()
  if (!p || !existsSync(p) || !statSync(p).isDirectory()) return false
  return (
    existsSync(join(p, 'CI.Server.dll')) ||
    existsSync(join(p, 'Plugins')) ||
    existsSync(join(p, 'Config', 'service.info.json'))
  )
}

function looksLikeWebRoot(dir: string): boolean {
  const p = String(dir || '').trim()
  if (!p || !existsSync(p) || !statSync(p).isDirectory()) return false
  return true
}

function readMarkerFile(workspace: string, names: string[]): string {
  const root = resolve(String(workspace || '').trim())
  if (!root || !existsSync(root)) return ''
  const candidates = [
    ...names.map((n) => join(root, n)),
    ...names.map((n) => join(root, '30.Web', n)),
    ...names.map((n) => join(root, '06.CoreServer', n)),
  ]
  for (const file of candidates) {
    if (!existsSync(file) || !statSync(file).isFile()) continue
    try {
      const lines = readFileSync(file, 'utf8')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith('#'))
      for (const line of lines) {
        const abs = isAbsolute(line) ? line : resolve(root, line)
        if (existsSync(abs) && statSync(abs).isDirectory()) return asReal(abs)
      }
    } catch {
      /* next */
    }
  }
  return ''
}

function rememberMarker(workspace: string, fileName: string, absPath: string): void {
  const raw = String(workspace || '').trim()
  // 禁止空工作区落到 process.cwd() 写标记
  if (!raw || !isAbsolute(raw) || raw.includes('\0')) return
  const root = resolve(raw)
  if (!root || !existsSync(root) || !statSync(root).isDirectory() || !absPath) return
  if (!isAbsolute(absPath) || absPath.includes('\0')) return
  try {
    writeFileSync(join(root, fileName), `${absPath}\n`, 'utf8')
  } catch {
    /* 无写权限时不影响登记到系统部署 */
  }
}

function fallbackServerHomes(): string[] {
  const home = homedir()
  return [
    join(home, 'Desktop', '6684'),
    join(home, 'Desktop', '6685'),
    join(home, '桌面', '6684'),
    join(home, '桌面', '6685'),
  ]
}

/** 工作区标记 → 常见本机服务目录（桌面 6684 等）。 */
export function resolveLocalServerHome(workspace: string): string {
  const marked = readMarkerFile(workspace, ['.ci-server-home'])
  if (marked) return marked
  for (const c of fallbackServerHomes()) {
    if (looksLikeServerHome(c)) return asReal(c)
  }
  return ''
}

/**
 * Web 站点根：优先工作区标记；否则常见本机 nginx CIWeb/subapp。
 */
export function resolveLocalWebRoot(workspace: string): string {
  const marked = readMarkerFile(workspace, ['.ci-web-home'])
  if (marked) {
    const sub = join(marked, 'subapp')
    if (existsSync(sub) && statSync(sub).isDirectory()) return asReal(sub)
    return marked
  }
  const fallback = 'C:\\nginx\\CIWeb\\subapp'
  if (looksLikeWebRoot(fallback)) return asReal(fallback)
  return ''
}

export function readSysDeployBaseUrl(yamlText?: string): string {
  const text = yamlText != null ? yamlText : readWorkBuddyConfigYamlLocal()
  const fromDev =
    pickYaml(text, 'project_release', 'development', 'sys_deploy_base_url') ||
    pickYaml(text, 'project_release', 'production', 'sys_deploy_base_url') ||
    pickYamlFlat(text, 'sys_deploy_base_url')
  const raw = String(fromDev || 'http://127.0.0.1:6684').trim().replace(/\/+$/, '')
  return assertLocalHttpUrl(raw) || 'http://127.0.0.1:6684'
}

/** 本机部署管理地址：仅 http(s)，拒绝带口令与云元数据。 */
function assertLocalHttpUrl(raw: string): string | null {
  if (!raw || raw.length > 300) return null
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  if (parsed.username || parsed.password) return null
  const host = parsed.hostname.toLowerCase()
  if (!host || host === '169.254.169.254' || host === 'metadata.google.internal') return null
  return raw.replace(/\/+$/, '')
}

function publicDeployReason(reason: string, fallback: string): string {
  const text = String(reason || '').trim()
  if (!text || text.length > 80) return fallback
  if (/[;\\]|password|pwd\s*=|connection|server\s*=|data source|token|secret|api[_-]?key/i.test(text)) {
    return fallback
  }
  if (!/^[\u4e00-\u9fffA-Za-z0-9_（）().，。：:\-/\s]{1,80}$/.test(text)) return fallback
  return text
}

function pickYamlFlat(text: string, key: string): string {
  const re = new RegExp(`(?:^|\\n)\\s*${key}\\s*:\\s*["']?([^"'\\n#]+)`, 'i')
  const m = text.match(re)
  return m?.[1]?.trim() || ''
}

function pickYaml(text: string, ...keys: string[]): string {
  let block = String(text || '')
  for (let i = 0; i < keys.length - 1; i++) {
    const k = keys[i]!
    const re = new RegExp(`(?:^|\\n)([ \\t]*)${k}\\s*:\\s*(?:\\r?\\n)([\\s\\S]*?)(?=\\n\\1\\S|$)`, 'i')
    const m = block.match(re)
    if (!m) return ''
    block = m[2] || ''
  }
  return pickYamlFlat(block, keys[keys.length - 1]!)
}

function readWorkBuddyConfigYamlLocal(): string {
  const home = homedir()
  const appData = process.env.APPDATA || ''
  const localApp = process.env.LOCALAPPDATA || ''
  const files = [
    appData ? join(appData, 'zr-workbuddy-desktop', 'persist', 'config.yaml') : '',
    localApp ? join(localApp, 'zr-workbuddy-desktop', 'persist', 'config.yaml') : '',
    join(home, 'Library', 'Application Support', 'zr-workbuddy-desktop', 'persist', 'config.yaml'),
  ].filter(Boolean)
  for (const file of files) {
    if (!existsSync(file)) continue
    try {
      return readFileSync(file, 'utf8')
    } catch {
      /* next */
    }
  }
  return ''
}

function parseConfigJson(raw: string | undefined): Record<string, unknown> {
  if (!raw) return {}
  try {
    const v = JSON.parse(raw) as unknown
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

function serviceDirOf(t: SysTarget): string {
  const cfg = parseConfigJson(t.CCONFIG_JSON)
  return String(cfg.serviceDir || cfg.ServiceDir || '').trim()
}

function webRootOf(t: SysTarget): string {
  const cfg = parseConfigJson(t.CCONFIG_JSON)
  return String(cfg.webRootPath || cfg.WebRootPath || cfg.webRoot || '').trim()
}

function targetMatchesServer(t: SysTarget, serverHome: string): boolean {
  if (String(t.CTARGET_TYPE || '') !== 'Service') return false
  if (!serverHome) return false
  const dir = serviceDirOf(t)
  return Boolean(dir && normPath(dir) === normPath(serverHome))
}

function targetMatchesWeb(t: SysTarget, webRoot: string): boolean {
  if (String(t.CTARGET_TYPE || '') !== 'Web') return false
  if (!webRoot) return false
  const dir = webRootOf(t)
  return Boolean(dir && normPath(dir) === normPath(webRoot))
}

function pickExistingServiceTarget(targets: SysTarget[], preferredHome: string): SysTarget | undefined {
  if (preferredHome) {
    const hit = targets.find((t) => targetMatchesServer(t, preferredHome))
    if (hit) return hit
  }
  return targets.find((t) => {
    if (String(t.CTARGET_TYPE || '') !== 'Service') return false
    if (String(t.CIS_ENABLED || 'Y').toUpperCase() === 'N') return false
    return looksLikeServerHome(serviceDirOf(t))
  })
}

function pickExistingWebTarget(targets: SysTarget[], preferredRoot: string): SysTarget | undefined {
  if (preferredRoot) {
    const hit = targets.find((t) => targetMatchesWeb(t, preferredRoot))
    if (hit) return hit
  }
  return targets.find((t) => {
    if (String(t.CTARGET_TYPE || '') !== 'Web') return false
    if (String(t.CIS_ENABLED || 'Y').toUpperCase() === 'N') return false
    return looksLikeWebRoot(webRootOf(t))
  })
}

async function fetchJson(
  url: string,
  init: RequestInit | undefined,
  fetchImpl: typeof fetch,
): Promise<unknown> {
  const res = await fetchImpl(url, init)
  const text = await res.text()
  try {
    return JSON.parse(text) as unknown
  } catch {
    return { Success: false, Content: text.slice(0, 200) || `HTTP ${res.status}` }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Server 部署后本机 6684 常短暂重启；探针失败时多试几次再判离线。 */
async function fetchJsonRetry(
  url: string,
  init: RequestInit | undefined,
  fetchImpl: typeof fetch,
  tries = 3,
  gapMs = 1500,
): Promise<unknown> {
  let lastErr: unknown
  for (let i = 0; i < tries; i++) {
    try {
      return await fetchJson(url, init, fetchImpl)
    } catch (err) {
      lastErr = err
      if (i + 1 < tries) await sleep(gapMs)
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('fetch failed')
}

function isAgentOnline(servers: SysServer[]): boolean {
  return servers.some((s) => {
    const enabled = String(s.CIS_ENABLED || 'Y').toUpperCase() !== 'N'
    const approved = !s.CREGISTER_STATUS || String(s.CREGISTER_STATUS) === 'Approved'
    const status = String(s.AvailabilityStatus || '').trim()
    return enabled && approved && /^online$/i.test(status)
  })
}

async function countAutoBinds(
  base: string,
  targetId: string,
  fetchImpl: typeof fetch,
): Promise<number> {
  if (!targetId) return 0
  try {
    const body = await fetchJson(
      `${base}/api/sys/deploy/PackageTarget/GetTargetBoundPackages?targetId=${encodeURIComponent(targetId)}`,
      { method: 'GET' },
      fetchImpl,
    )
    const rows = unwrapDatas(body)
    return rows.filter((row) => String(row?.CIS_AUTO_DEPLOY || '').toUpperCase() === 'Y').length
  } catch {
    return 0
  }
}

async function pickServerId(
  base: string,
  fetchImpl: typeof fetch,
): Promise<string> {
  try {
    const serverBody = await fetchJson(`${base}/api/sys/deploy/Server/GetServerList`, { method: 'GET' }, fetchImpl)
    const servers = unwrapDatas(serverBody) as SysServer[]
    const local =
      servers.find((s) => /desktop|本地|联调/i.test(String(s.CSERVER_NAME || ''))) ||
      servers.find((s) => /^online$/i.test(String(s.AvailabilityStatus || ''))) ||
      servers[0]
    return String(local?.CID || '')
  } catch {
    return ''
  }
}

function readServicePort(serverHome: string): string {
  const info = join(serverHome, 'Config', 'service.info.json')
  if (!existsSync(info)) return '6684'
  try {
    const raw = JSON.parse(readFileSync(info, 'utf8')) as { Port?: number | string }
    const port = String(raw.Port || '').trim()
    return port || '6684'
  } catch {
    return '6684'
  }
}

export async function probeDeployTargets(
  workspace: string,
  options: {
    baseUrl?: string
    fetchImpl?: typeof fetch
  } = {},
): Promise<DeployTargetsProbe> {
  const base = String(options.baseUrl || readSysDeployBaseUrl()).replace(/\/+$/, '')
  const fetchImpl = options.fetchImpl || fetch
  let serverHome = resolveLocalServerHome(workspace)
  let webRoot = resolveLocalWebRoot(workspace)
  const rows: DeployTargetRow[] = []

  let agentOnline = false
  let targets: SysTarget[] = []
  let targetsOk = false
  try {
    const serverBody = await fetchJsonRetry(
      `${base}/api/sys/deploy/Server/GetServerList`,
      { method: 'GET' },
      fetchImpl,
    )
    const servers = unwrapSysList(serverBody)
    agentOnline = servers.ok ? isAgentOnline(servers.rows as SysServer[]) : false
  } catch {
    agentOnline = false
  }

  try {
    const targetBody = await fetchJsonRetry(
      `${base}/api/sys/deploy/Target/GetTargetList`,
      { method: 'GET' },
      fetchImpl,
    )
    const listed = unwrapSysList(targetBody)
    if (listed.ok) {
      targets = listed.rows as SysTarget[]
      targetsOk = true
    } else {
      targets = []
      targetsOk = false
    }
  } catch {
    targets = []
    targetsOk = false
  }

  // 目标列表读失败：一律 ok:false +「暂时读不到」，让前端重试。勿降级成「待添加」(会跳过重试、假锁条件未齐)。
  if (!targetsOk) {
    const failRows: DeployTargetRow[] = [
      {
        end: 'Server',
        title: '后端',
        ready: false,
        label: '暂时读不到',
        detail: '部署管理刚重启或暂时连不上，稍候刷新；若刚部署过后端属正常现象',
        target_name: '',
        target_type: 'Service',
        can_add: false,
        can_edit: false,
        path_needed: false,
        suggested_path: serverHome,
      },
      {
        end: 'Web',
        title: '前端',
        ready: false,
        label: '暂时读不到',
        detail: '部署管理刚重启或暂时连不上，稍候刷新；若刚部署过后端属正常现象',
        target_name: '',
        target_type: 'Web',
        can_add: false,
        can_edit: false,
        path_needed: false,
        suggested_path: webRoot,
      },
    ]
    return {
      ok: false,
      base_url: base,
      agent_online: agentOnline,
      rows: failRows,
      conditions: buildDeployConditions({
        agentOnline,
        serverReady: false,
        webReady: false,
      }),
      ready_for: { Server: false, Web: false },
      standard_note: DEPLOY_STANDARD_NOTE,
      can_ensure_web: false,
      can_ensure_server: false,
      hint: agentOnline
        ? '目标列表暂时读不到，请稍候再刷新（后端部署后服务常会短重启）'
        : '连不上本机部署管理，请稍候确认服务已起来再刷新',
    }
  }

  const serverHit = pickExistingServiceTarget(targets, serverHome)
  if (serverHit && !serverHome) {
    const dir = serviceDirOf(serverHit)
    if (dir) serverHome = asReal(dir)
  }

  if (serverHit) {
    const serverBoundCount = await countAutoBinds(base, String(serverHit.CID || ''), fetchImpl)
    rows.push({
      end: 'Server',
      title: '后端',
      ready: true,
      label: '已就绪',
      detail:
        serverBoundCount > 0
          ? `程序更新会装到「${serverHit.CTARGET_NAME || '本机服务'}」`
          : `程序更新会装到「${serverHit.CTARGET_NAME || '本机服务'}」；部署时会自动关联包并打开自动发布`,
      target_name: String(serverHit.CTARGET_NAME || ''),
      target_type: 'Service',
      can_add: false,
      can_edit: true,
      path_needed: false,
      suggested_path: serverHome,
    })
  } else if (serverHome) {
    rows.push({
      end: 'Server',
      title: '后端',
      ready: false,
      label: '待添加',
      detail: '已找到本机服务目录，点「添加目标」登记后即可部署后端',
      target_name: '',
      target_type: 'Service',
      can_add: true,
      can_edit: true,
      path_needed: false,
      suggested_path: serverHome,
    })
  } else {
    const guess = fallbackServerHomes().find((c) => existsSync(c)) || join(homedir(), 'Desktop', '6684')
    rows.push({
      end: 'Server',
      title: '后端',
      ready: false,
      label: '待添加',
      detail: '还没有后端目标。填写本机服务所在文件夹后点「添加目标」（一般是桌面上的 6684）',
      target_name: '',
      target_type: 'Service',
      can_add: true,
      can_edit: true,
      path_needed: true,
      suggested_path: guess,
    })
  }

  const webHit = pickExistingWebTarget(targets, webRoot)
  if (webHit && !webRoot) {
    const dir = webRootOf(webHit)
    if (dir) webRoot = asReal(dir)
  }

  if (webHit) {
    const webBoundCount = await countAutoBinds(base, String(webHit.CID || ''), fetchImpl)
    rows.push({
      end: 'Web',
      title: '前端',
      ready: true,
      label: '已就绪',
      detail:
        webBoundCount > 0
          ? `网页更新会装到「${webHit.CTARGET_NAME || '本机站点'}」`
          : `网页更新会装到「${webHit.CTARGET_NAME || '本机站点'}」；部署时会自动关联包并打开自动发布`,
      target_name: String(webHit.CTARGET_NAME || ''),
      target_type: 'Web',
      can_add: false,
      can_edit: true,
      path_needed: false,
      suggested_path: webRoot,
    })
  } else if (webRoot) {
    rows.push({
      end: 'Web',
      title: '前端',
      ready: false,
      label: '待添加',
      detail: '已找到本机网页目录，点「添加目标」登记后即可部署前端',
      target_name: '',
      target_type: 'Web',
      can_add: true,
      can_edit: true,
      path_needed: false,
      suggested_path: webRoot,
    })
  } else {
    rows.push({
      end: 'Web',
      title: '前端',
      ready: false,
      label: '待添加',
      detail: '还没有前端目标。填写本机网页目录后点「添加目标」（常见为 nginx 下的 CIWeb\\subapp）',
      target_name: '',
      target_type: 'Web',
      can_add: true,
      can_edit: true,
      path_needed: true,
      suggested_path: 'C:\\nginx\\CIWeb\\subapp',
    })
  }

  const webReady = rows.some((r) => r.end === 'Web' && r.ready)
  const serverReady = rows.some((r) => r.end === 'Server' && r.ready)
  const canEnsureServer = rows.some((r) => r.end === 'Server' && r.can_add)
  const canEnsureWeb = rows.some((r) => r.end === 'Web' && r.can_add)
  const conditions = buildDeployConditions({ agentOnline, serverReady, webReady })
  const readyFor = {
    Server: agentOnline && serverReady,
    Web: agentOnline && webReady,
  }
  const missing = conditions.filter((c) => !c.ok).map((c) => c.title)
  const hint = missing.length
    ? `条件未齐：${missing.join('、')}。齐了再点下面的部署。`
    : '条件已齐。所有项目共用本套落点；点部署即可（包会自动关联并发布）。'

  return {
    ok: true,
    base_url: base,
    agent_online: agentOnline,
    rows,
    conditions,
    ready_for: readyFor,
    standard_note: DEPLOY_STANDARD_NOTE,
    can_ensure_web: canEnsureWeb,
    can_ensure_server: canEnsureServer,
    hint,
  }
}

function buildDeployConditions(input: {
  agentOnline: boolean
  serverReady: boolean
  webReady: boolean
}): DeployCondition[] {
  const autoOk = input.agentOnline && (input.serverReady || input.webReady)
  return [
    {
      id: 'agent',
      title: '本机部署服务在线',
      ok: input.agentOnline,
      detail: input.agentOnline ? '代理在线，可以拉包落地' : '请先启动本机服务并确认心跳正常',
    },
    {
      id: 'server_target',
      title: '后端落点已选定',
      ok: input.serverReady,
      detail: input.serverReady
        ? '本机共用一套后端目录；各项目后端包都发到这里'
        : '请选定本机后端服务目录（如桌面 6684），全项目共用',
    },
    {
      id: 'web_target',
      title: '前端落点已选定',
      ok: input.webReady,
      detail: input.webReady
        ? '本机共用一套网页目录；各项目前端包都发到这里'
        : '请选定本机网页目录（如 CIWeb\\subapp），全项目共用',
    },
    {
      id: 'auto_bind',
      title: '部署时自动关联包并发布',
      ok: autoOk,
      detail: autoOk
        ? '按本次包名自动办理，不必每个项目单独配关联'
        : '先完成上面的服务在线与落点选定',
    },
  ]
}

function localTargetCode(prefix: string, absPath: string): string {
  const leaf = basename(absPath).replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-+|-+$/g, '').toUpperCase() || 'LOCAL'
  return `${prefix}-${leaf}`.slice(0, 64)
}

async function listTargets(
  base: string,
  fetchImpl: typeof fetch,
): Promise<{ ok: true; rows: SysTarget[] } | { ok: false }> {
  try {
    const targetBody = await fetchJson(`${base}/api/sys/deploy/Target/GetTargetList`, { method: 'GET' }, fetchImpl)
    const listed = unwrapSysList(targetBody)
    if (!listed.ok) return { ok: false }
    return { ok: true, rows: listed.rows as SysTarget[] }
  } catch {
    return { ok: false }
  }
}

/**
 * 一键登记 / 切换 Web 目标（按目录匹配；同路径不重复创建）。
 */
export async function ensureWebDeployTarget(
  workspace: string,
  options: {
    baseUrl?: string
    fetchImpl?: typeof fetch
    path?: string
  } = {},
): Promise<EnsureTargetResult> {
  const base = String(options.baseUrl || readSysDeployBaseUrl()).replace(/\/+$/, '')
  const fetchImpl = options.fetchImpl || fetch
  const explicit = String(options.path || '').trim()
  let webRoot = explicit
  if (webRoot) {
    if (!looksLikeWebRoot(webRoot)) {
      return { ok: false, result: '不能添加', reason: '填写的网页目录不存在，请检查路径', created: false }
    }
    webRoot = asReal(webRoot)
  } else {
    webRoot = resolveLocalWebRoot(workspace)
  }
  if (!webRoot) {
    return {
      ok: false,
      result: '不能添加',
      reason: '还没有本机网页目录。请填写例如 C:\\nginx\\CIWeb\\subapp 后再添加',
      created: false,
    }
  }

  const bak = join(webRoot, 'Bak')
  try {
    if (!existsSync(bak)) mkdirSync(bak, { recursive: true })
  } catch {
    /* 无权限建 Bak 时仍尝试登记 */
  }

  const listed = await listTargets(base, fetchImpl)
  if (!listed.ok) {
    return { ok: false, result: '不能添加', reason: '目标列表暂时读不到，请稍后再试', created: false }
  }
  const targets = listed.rows
  const hit = pickExistingWebTarget(targets, webRoot)
  const previousMarked = readMarkerFile(workspace, ['.ci-web-home'])
  if (hit && targetMatchesWeb(hit, webRoot)) {
    rememberMarker(workspace, '.ci-web-home', webRoot)
    const switched = Boolean(previousMarked && normPath(previousMarked) !== normPath(webRoot))
    return {
      ok: true,
      result: switched ? '已切换' : '已就绪',
      reason: switched
        ? `已改用前端目标「${hit.CTARGET_NAME || '本机站点'}」。请确认系统部署里已勾选自动发布`
        : `前端目标已有：${hit.CTARGET_NAME || '本机站点'}。请确认系统部署里已勾选自动发布`,
      created: false,
    }
  }

  const serverId = await pickServerId(base, fetchImpl)
  if (!serverId) {
    return { ok: false, result: '不能添加', reason: '系统部署里没有可用的本机服务器，请先启动并审批本机服务', created: false }
  }

  const leaf = basename(webRoot) || 'subapp'
  const cfg = JSON.stringify({
    webRootPath: webRoot,
    backupRootPath: bak,
  })
  const form = new URLSearchParams()
  form.set('TargetName', `本机网页-${leaf}`)
  form.set('TargetCode', localTargetCode('LOCAL-WEB', webRoot))
  form.set('TargetType', 'Web')
  form.set('ServerId', serverId)
  form.set('ConfigJson', cfg)
  form.set('IsEnabled', 'Y')
  form.set('Remark', '项目桌面一键登记')

  try {
    const res = await fetchImpl(`${base}/api/sys/deploy/Target/SaveTarget`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8' },
      body: form.toString(),
    })
    const body = (await res.json().catch(() => null)) as any
    const nested = body?.data && typeof body.data === 'object' ? body.data : body
    if (nested?.Success === true) {
      rememberMarker(workspace, '.ci-web-home', webRoot)
      const switched = Boolean(previousMarked && normPath(previousMarked) !== normPath(webRoot))
      return {
        ok: true,
        result: switched ? '已修改' : '已添加',
        reason: switched
          ? '已改到新的前端目录并完成登记。请到系统部署确认该目标已勾选自动发布'
          : '已添加前端目标。请到系统部署打开该目标，关联包名并勾选自动发布，然后再点部署',
        created: true,
      }
    }
    return {
      ok: false,
      result: '添加失败',
      reason: publicDeployReason(String(nested?.Content || ''), '系统部署拒绝添加前端目标'),
      created: false,
    }
  } catch {
    return { ok: false, result: '添加失败', reason: '连不上本机部署管理', created: false }
  }
}

/**
 * 一键登记 / 切换后端（Service）目标。
 * 按目录匹配；成功后写入工作区记忆。
 */
export async function ensureServerDeployTarget(
  workspace: string,
  options: {
    baseUrl?: string
    fetchImpl?: typeof fetch
    path?: string
  } = {},
): Promise<EnsureTargetResult> {
  const base = String(options.baseUrl || readSysDeployBaseUrl()).replace(/\/+$/, '')
  const fetchImpl = options.fetchImpl || fetch
  const explicit = String(options.path || '').trim()
  let serverHome = explicit
  if (serverHome) {
    if (!looksLikeServerHome(serverHome)) {
      return {
        ok: false,
        result: '不能添加',
        reason: '填写的文件夹不像本机服务目录（需含 Plugins 或 CI.Server.dll）',
        created: false,
      }
    }
    serverHome = asReal(serverHome)
  } else {
    serverHome = resolveLocalServerHome(workspace)
  }
  if (!serverHome) {
    return {
      ok: false,
      result: '不能添加',
      reason: '还没有本机服务目录。请填写例如桌面上的 6684 文件夹后再添加',
      created: false,
    }
  }

  const listed = await listTargets(base, fetchImpl)
  if (!listed.ok) {
    return { ok: false, result: '不能添加', reason: '目标列表暂时读不到，请稍后再试', created: false }
  }
  const targets = listed.rows
  const hit = pickExistingServiceTarget(targets, serverHome)
  const previousMarked = readMarkerFile(workspace, ['.ci-server-home'])
  if (hit && targetMatchesServer(hit, serverHome)) {
    rememberMarker(workspace, '.ci-server-home', serverHome)
    const switched = Boolean(previousMarked && normPath(previousMarked) !== normPath(serverHome))
    return {
      ok: true,
      result: switched ? '已切换' : '已就绪',
      reason: switched
        ? `已改用后端目标「${hit.CTARGET_NAME || '本机服务'}」。请确认系统部署里已勾选自动发布`
        : `后端目标已有：${hit.CTARGET_NAME || '本机服务'}。请确认系统部署里已勾选自动发布`,
      created: false,
    }
  }

  const serverId = await pickServerId(base, fetchImpl)
  if (!serverId) {
    return { ok: false, result: '不能添加', reason: '系统部署里没有可用的本机服务器，请先启动并审批本机服务', created: false }
  }

  const leaf = basename(serverHome) || 'server'
  const port = readServicePort(serverHome)
  const cfg = JSON.stringify({
    subType: 'Console',
    serviceDir: serverHome,
    servicePort: port,
    healthCheckUrl: '/api/getdatetime',
    startCommand: 'dotnet CI.Server.dll --ENVIRONMENT Development',
  })
  const form = new URLSearchParams()
  form.set('TargetName', `本机服务-${leaf}`)
  form.set('TargetCode', localTargetCode('LOCAL-SVC', serverHome))
  form.set('TargetType', 'Service')
  form.set('ServerId', serverId)
  form.set('ConfigJson', cfg)
  form.set('IsEnabled', 'Y')
  form.set('Remark', '项目桌面一键登记')

  try {
    const res = await fetchImpl(`${base}/api/sys/deploy/Target/SaveTarget`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8' },
      body: form.toString(),
    })
    const body = (await res.json().catch(() => null)) as any
    const nested = body?.data && typeof body.data === 'object' ? body.data : body
    if (nested?.Success === true) {
      rememberMarker(workspace, '.ci-server-home', serverHome)
      const switched = Boolean(previousMarked && normPath(previousMarked) !== normPath(serverHome))
      return {
        ok: true,
        result: switched ? '已修改' : '已添加',
        reason: switched
          ? '已改到新的后端目录并完成登记。请到系统部署确认该目标已勾选自动发布'
          : '已添加后端目标。请到系统部署打开该目标，关联包名并勾选自动发布，然后再点部署',
        created: true,
      }
    }
    return {
      ok: false,
      result: '添加失败',
      reason: publicDeployReason(String(nested?.Content || ''), '系统部署拒绝添加后端目标'),
      created: false,
    }
  } catch {
    return { ok: false, result: '添加失败', reason: '连不上本机部署管理', created: false }
  }
}

export async function ensureDeployTarget(
  workspace: string,
  end: string,
  options: {
    baseUrl?: string
    fetchImpl?: typeof fetch
    path?: string
  } = {},
): Promise<EnsureTargetResult> {
  const ws = String(workspace || '').trim()
  if (!ws || !isAbsolute(ws) || ws.includes('\0')) {
    return { ok: false, result: '不能添加', reason: '工作区无效，请先打开项目后再添加目标', created: false }
  }
  const kind = String(end || '').trim()
  if (kind === 'Server') return ensureServerDeployTarget(ws, options)
  if (kind === 'Web') return ensureWebDeployTarget(ws, options)
  return { ok: false, result: '不能添加', reason: '只能添加后端或前端目标', created: false }
}
