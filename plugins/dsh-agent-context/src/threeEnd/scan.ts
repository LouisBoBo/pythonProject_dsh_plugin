import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, join, relative, sep } from 'node:path'
import { isRealDirectory, isRealFile } from './paths.js'
import type { AppPlugin, Lane, ServerPlugin, WebPlugin } from './types.js'

const SERVER_SEGMENTS = ['06.CoreServer', 'Plugins']
const WEB_SEGMENTS = ['30.Web', 'Plugins']
const APP_SEGMENTS = ['40.APP', 'Plugins']
const CONFIG_LIMIT = 64_000

export interface Scan {
  matched: boolean
  server: Lane<ServerPlugin>
  web: Lane<WebPlugin>
  app: Lane<AppPlugin>
}

export function scanThreeEnd(workspace: string): Scan {
  const serverRoot = findRoot(workspace, SERVER_SEGMENTS)
  const webRoot = findRoot(workspace, WEB_SEGMENTS)
  const appRoot = findRoot(workspace, APP_SEGMENTS)
  const server = lane(
    serverRoot,
    'dll',
    'host-plugins-restart',
    serverRoot.present ? serverPlugins(workspace, serverRoot.path) : [],
  )
  const web = lane(
    webRoot,
    'dist-dir',
    'web-host-subapp',
    webRoot.present ? webPlugins(workspace, webRoot.path) : [],
  )
  const app = lane(
    appRoot,
    'zip',
    'app-resource-upgrade',
    appRoot.present ? appPlugins(workspace, appRoot.path) : [],
  )
  return {
    matched: server.root_present || web.root_present || app.root_present,
    server,
    web,
    app,
  }
}

function lane<T>(
  root: FoundRoot,
  artifact: Lane<T>['artifact'],
  deploy: Lane<T>['deploy'],
  plugins: T[],
): Lane<T> {
  return {
    root_present: root.present,
    root: root.relative,
    artifact,
    deploy,
    plugins,
  }
}

interface FoundRoot {
  present: boolean
  path: string
  relative: string
}

function findRoot(workspace: string, segments: string[]): FoundRoot {
  let current = workspace
  const found: string[] = []
  for (const segment of segments) {
    const child = childDir(current, segment)
    if (!child) {
      return { present: false, path: '', relative: segments.join('/') }
    }
    current = child
    found.push(basename(child))
  }
  return { present: true, path: current, relative: found.join('/') }
}

function childDir(parent: string, name: string): string | null {
  let entries
  try {
    entries = readdirSync(parent, { withFileTypes: true })
  } catch {
    return null
  }
  const want = name.toLowerCase()
  for (const entry of entries) {
    if (entry.name.toLowerCase() !== want) continue
    const full = join(parent, entry.name)
    if (!isRealDirectory(full)) continue
    return full
  }
  return null
}

function pluginDirs(workspace: string, root: string): string[] {
  let entries
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch {
    return []
  }
  const dirs: string[] = []
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
    const full = join(root, entry.name)
    if (!isRealDirectory(full) || !insideWorkspace(workspace, full)) continue
    dirs.push(full)
  }
  return dirs.sort((a, b) => a.localeCompare(b, 'en'))
}

function serverPlugins(workspace: string, root: string): ServerPlugin[] {
  const plugins: ServerPlugin[] = []
  for (const dir of pluginDirs(workspace, root)) {
    const assembly = csprojAssembly(workspace, dir)
    if (!assembly) continue
    plugins.push({
      directory: relPosix(workspace, dir),
      assembly,
      artifact: `${assembly}.dll`,
    })
  }
  return plugins
}

function webPlugins(workspace: string, root: string): WebPlugin[] {
  const plugins: WebPlugin[] = []
  for (const dir of pluginDirs(workspace, root)) {
    if (!hasPackageJson(workspace, dir)) continue
    const subapp = subappName(workspace, dir)
    plugins.push({
      directory: relPosix(workspace, dir),
      subapp,
      public_path: `/subapp/${subapp}`,
    })
  }
  return plugins
}

function appPlugins(workspace: string, root: string): AppPlugin[] {
  const plugins: AppPlugin[] = []
  for (const dir of pluginDirs(workspace, root)) {
    if (!hasPackageJson(workspace, dir)) continue
    const name = basename(dir)
    plugins.push({
      directory: relPosix(workspace, dir),
      name,
      zip: `dist@${name}.zip`,
      version_type: `RS@${name}`,
    })
  }
  return plugins
}

function csprojAssembly(workspace: string, dir: string): string {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return ''
  }
  const names: string[] = []
  for (const entry of entries) {
    if (!entry.name.toLowerCase().endsWith('.csproj')) continue
    const full = join(dir, entry.name)
    if (!isRealFile(full) || !insideWorkspace(workspace, full)) continue
    names.push(entry.name)
  }
  if (names.length === 0) return ''
  const folder = basename(dir).toLowerCase()
  const matched = names.find((name) => name.slice(0, -'.csproj'.length).toLowerCase() === folder)
  const picked = matched || names.sort((a, b) => a.localeCompare(b, 'en'))[0]!
  return picked.slice(0, -'.csproj'.length)
}

function hasPackageJson(workspace: string, dir: string): boolean {
  const file = join(dir, 'package.json')
  return isRealFile(file) && insideWorkspace(workspace, file)
}

function subappName(workspace: string, dir: string): string {
  for (const name of ['vue.config.js', 'vue.config.cjs', 'vue.config.ts']) {
    const file = join(dir, name)
    if (!isRealFile(file) || !insideWorkspace(workspace, file)) continue
    const text = readConfig(file)
    const fromPath = text.match(/\/subapp\/([A-Za-z0-9_.-]+)/)
    if (fromPath) return fromPath[1]!
    const library = text.match(/\blibrary\s*:\s*['"]([A-Za-z0-9_.-]+)['"]/)
    if (library) return library[1]!
  }
  const parts = basename(dir).split('.').filter(Boolean)
  return parts[parts.length - 1] || basename(dir)
}

function readConfig(file: string): string {
  try {
    const info = statSync(file)
    if (!info.isFile() || info.size > CONFIG_LIMIT) return ''
    return readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}

function insideWorkspace(workspace: string, target: string): boolean {
  try {
    const root = realpathSync(workspace)
    const real = realpathSync(target)
    return real === root || real.startsWith(root.endsWith(sep) ? root : `${root}${sep}`)
  } catch {
    return false
  }
}

function relPosix(workspace: string, target: string): string {
  return relative(workspace, target).split(sep).join('/')
}
