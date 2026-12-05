import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { resolveWorkspace } from './paths.js'
import { scanThreeEnd, type Scan } from './scan.js'
import {
  ARCHITECTURE,
  ORDER,
  PortraitError,
  type EnsureResult,
  type Portrait,
} from './types.js'

export interface PortraitOptions {
  dataRoot?: string
  now?: Date
}

/** 画像写入或确认仍有效后回调。给说明页等生命周期落盘用，失败由调用方吞掉。 */
export type PortraitReadyHook = (portrait: Portrait, dataRoot: string, workspace: string) => void

let portraitReadyHook: PortraitReadyHook | null = null

export function onPortraitReady(hook: PortraitReadyHook | null): void {
  portraitReadyHook = hook
}

export const PORTRAIT_DOC_NAME = '项目画像.html'

interface IndexFile {
  v: 1
  workspaces: Record<string, string>
}

let dataRootOverride: string | null = null

export function setPortraitDataRoot(root: string | null): void {
  dataRootOverride = root
}

export function portraitDataRoot(): string {
  return dataRootOverride || join(homedir(), '.zhongruan', 'project-desk')
}

/** 写码开工前刷新画像。任何失败都吞掉，不能影响写码。 */
export function refreshThreeEndPortrait(workspace: string): void {
  try {
    if (!String(workspace || '').trim()) return
    ensurePortrait(workspace)
  } catch {
    /* 目录不符合或磁盘失败时，写码照常进行 */
  }
}

export function ensurePortrait(workspace: string, options: PortraitOptions = {}): EnsureResult {
  const dataRoot = options.dataRoot || portraitDataRoot()
  const resolved = resolveWorkspace(workspace)
  const projectId = projectIdFor(resolved.key)
  const scan = scanThreeEnd(resolved.path)
  if (!scan.matched) {
    forgetUnmatched(dataRoot, projectId, resolved.key)
    return { matched: false, project_id: '', portrait: null }
  }
  const nowIso = (options.now ?? new Date()).toISOString()
  const previous = readPortraitFile(dataRoot, projectId)
  const createdAt = previous?.created_at || nowIso
  const portrait = toPortrait(resolved.path, projectId, scan, createdAt, nowIso)
  if (previous && sameLanes(previous, portrait)) {
    rememberIndex(dataRoot, resolved.key, projectId)
    notifyPortraitReady(previous, dataRoot, resolved.path)
    return { matched: true, project_id: projectId, portrait: previous }
  }
  writePortrait(dataRoot, resolved.key, portrait)
  notifyPortraitReady(portrait, dataRoot, resolved.path)
  return { matched: true, project_id: projectId, portrait }
}

function notifyPortraitReady(portrait: Portrait, dataRoot: string, workspace: string): void {
  if (!portraitReadyHook) return
  try {
    portraitReadyHook(portrait, dataRoot, workspace)
  } catch {
    /* 说明页落盘失败不能拖垮画像 */
  }
}

export function readPortrait(workspace: string, options: PortraitOptions = {}): Portrait | null {
  try {
    const resolved = resolveWorkspace(workspace)
    return readPortraitFile(options.dataRoot || portraitDataRoot(), projectIdFor(resolved.key))
  } catch (err) {
    if (err instanceof PortraitError) return null
    throw err
  }
}

export function formatPortrait(portrait: Portrait): string {
  const lines = [
    '【项目画像】三端插件工程。写码、部署和查看这个工作区时以这份画像为准。',
    `项目：${portrait.display_name}`,
    `工作区：${portrait.workspace_path}`,
    ...serverLines(portrait),
    ...webLines(portrait),
    ...appLines(portrait),
    '发版顺序：改动落在 Server 插件时先发 Server，再发 Web 或 App。只改 Web 或 App 时不动 Server。',
  ]
  return lines.join('\n')
}

function serverLines(portrait: Portrait): string[] {
  const lane = portrait.server
  if (!lane.root_present) return ['Server：没有这一端']
  if (lane.plugins.length === 0) return ['Server：目录在，当前没有插件']
  return lane.plugins.map((plugin) => {
    return `Server：${plugin.directory}（${plugin.assembly}，产物 ${plugin.artifact}）。部署：停服务、备份、覆盖宿主 Plugins 里的同名文件，然后重启`
  })
}

function webLines(portrait: Portrait): string[] {
  const lane = portrait.web
  if (!lane.root_present) return ['Web：没有这一端']
  if (lane.plugins.length === 0) return ['Web：目录在，当前没有插件']
  return lane.plugins.map((plugin) => {
    return `Web：${plugin.directory}（子应用 ${plugin.subapp}，产物 dist/，发布到 ${plugin.public_path}）`
  })
}

function appLines(portrait: Portrait): string[] {
  const lane = portrait.app
  if (!lane.root_present) return ['App：没有这一端']
  if (lane.plugins.length === 0) return ['App：目录在，当前没有插件']
  return lane.plugins.map((plugin) => {
    return `App：${plugin.directory}（产物 ${plugin.zip}，版本类型 ${plugin.version_type}，版本号递增）`
  })
}

function toPortrait(workspace: string, projectId: string, scan: Scan, createdAt: string, updatedAt: string): Portrait {
  return {
    v: 1,
    project_id: projectId,
    workspace_path: workspace,
    display_name: basename(workspace),
    architecture: ARCHITECTURE,
    created_at: createdAt,
    updated_at: updatedAt,
    server: scan.server,
    web: scan.web,
    app: scan.app,
    order: ORDER,
  }
}

function sameLanes(left: Portrait, right: Portrait): boolean {
  return JSON.stringify(lanesOf(left)) === JSON.stringify(lanesOf(right))
}

function lanesOf(portrait: Portrait) {
  return {
    server: portrait.server,
    web: portrait.web,
    app: portrait.app,
    order: portrait.order,
  }
}

function projectIdFor(key: string): string {
  return `prj_${createHash('sha256').update(key).digest('hex').slice(0, 16)}`
}

function projectDir(dataRoot: string, projectId: string): string {
  return join(dataRoot, 'projects', projectId)
}

function readPortraitFile(dataRoot: string, projectId: string): Portrait | null {
  const file = join(projectDir(dataRoot, projectId), 'portrait.json')
  if (!existsSync(file)) return null
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Portrait
    if (parsed?.v !== 1 || parsed.architecture !== ARCHITECTURE) return null
    if (!parsed.server || !parsed.web || !parsed.app) return null
    return parsed
  } catch {
    return null
  }
}

function writePortrait(dataRoot: string, key: string, portrait: Portrait): void {
  const dir = projectDir(dataRoot, portrait.project_id)
  mkdirSync(dir, { recursive: true })
  writeJson(join(dir, 'project.json'), {
    v: 1,
    project_id: portrait.project_id,
    workspace_path: portrait.workspace_path,
    display_name: portrait.display_name,
  })
  writeJson(join(dir, 'portrait.json'), portrait)
  rememberIndex(dataRoot, key, portrait.project_id)
}

function rememberIndex(dataRoot: string, key: string, projectId: string): void {
  const index = loadIndex(dataRoot)
  if (index.workspaces[key] === projectId) return
  index.workspaces[key] = projectId
  writeJson(join(dataRoot, 'index.json'), index)
}

function forgetUnmatched(dataRoot: string, projectId: string, key: string): void {
  const dir = projectDir(dataRoot, projectId)
  const portraitPath = join(dir, 'portrait.json')
  if (existsSync(portraitPath)) unlinkSync(portraitPath)
  const docPath = join(dir, PORTRAIT_DOC_NAME)
  if (existsSync(docPath)) unlinkSync(docPath)
  if (existsSync(join(dir, 'releases.jsonl'))) return
  const projectFile = join(dir, 'project.json')
  if (existsSync(projectFile)) unlinkSync(projectFile)
  try {
    rmdirSync(dir)
  } catch {
    /* 目录不存在或还有别的文件时留下 */
  }
  const index = loadIndex(dataRoot)
  if (!index.workspaces[key]) return
  delete index.workspaces[key]
  writeJson(join(dataRoot, 'index.json'), index)
}

function loadIndex(dataRoot: string): IndexFile {
  const file = join(dataRoot, 'index.json')
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as IndexFile
    if (parsed?.v === 1 && parsed.workspaces && typeof parsed.workspaces === 'object') return parsed
  } catch {
    /* 重新建索引 */
  }
  return { v: 1, workspaces: {} }
}

function writeJson(file: string, value: unknown): void {
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}
