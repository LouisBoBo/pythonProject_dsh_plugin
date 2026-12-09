/**
 * 从工作区解析本机测试宿主落点（多项目 / 多端口 / 多插件）。
 * 禁止写死端口或插件名；解析失败必须拒绝，不得猜错目录。
 *
 * 权威来源（按优先级）：
 * 1) 工作区 `.ci-server-home`（或 06.CoreServer / 任意插件下）→ 后端运行目录
 * 2) 该目录 `Config/service.info.json` → Port
 * 3) Web：`.ci-web-home` 或按 Port 在 nginx conf 中找 proxy_pass，再解析 location /subapp/{名}
 */

import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path'

export type ResolvedServerHost = {
  serverHome: string
  pluginsDir: string
  port: string
  restartScript: string | null
}

export type ResolvedWebLive = {
  liveDir: string
  subapp: string
  port: string
  source: 'nginx-alias' | 'junction-or-dir' | 'ci-web-home'
}

export class HostResolveError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'HostResolveError'
  }
}

/** 读工作区指向的本机后端目录（每项目一份，对应一个端口）。 */
export function resolveServerHost(workspace: string): ResolvedServerHost {
  const home = readCiServerHome(workspace)
  if (!home) {
    throw new HostResolveError('工作区未配置 .ci-server-home（应指向该项目本机后端目录）')
  }
  const serverHome = resolveExistingDir(home)
  if (!serverHome) throw new HostResolveError('.ci-server-home 路径无效或不存在')
  const pluginsDir = join(serverHome, 'Plugins')
  if (!existsSync(pluginsDir) || !statSync(pluginsDir).isDirectory()) {
    throw new HostResolveError('后端目录下没有 Plugins，不能部署 Server')
  }
  const port = readServicePort(serverHome)
  if (!port) throw new HostResolveError('Config/service.info.json 缺少合法 Port')
  const restartScript = pickRestartScript(serverHome, port)
  return { serverHome, pluginsDir, port, restartScript }
}

/**
 * 解析 Web 子应用线上目录。
 * subapp 来自画像/vue publicPath（如 JYDZ），物理目录以 nginx alias 或 subapp 下实名/联接为准。
 */
export function resolveWebLiveDir(workspace: string, subapp: string, serverPort?: string): ResolvedWebLive {
  const name = safeSegment(subapp, '子应用名')
  const port = serverPort || resolveServerHost(workspace).port

  const fromNginx = resolveFromNginxAlias(port, name)
  if (fromNginx) return { liveDir: fromNginx, subapp: name, port, source: 'nginx-alias' }

  const webHome = readCiWebHome(workspace)
  const subappRoot = webHome
    ? resolveSubappRoot(webHome)
    : resolveSubappRootFromNginx(port)

  if (!subappRoot) {
    throw new HostResolveError(
      `无法解析 Web 落点：请在工作区配置 .ci-web-home，或确保 nginx 配置里有 /subapp/${name} 且上游为 :${port}`,
    )
  }

  const direct = join(subappRoot, name)
  if (isExistingDir(direct)) {
    return { liveDir: realDir(direct), subapp: name, port, source: 'junction-or-dir' }
  }

  // 仅当唯一匹配时才用「目录名以子应用名结尾」，避免多插件误伤
  const unique = uniqueDirEndingWith(subappRoot, name)
  if (unique) {
    return { liveDir: unique, subapp: name, port, source: webHome ? 'ci-web-home' : 'junction-or-dir' }
  }

  throw new HostResolveError(
    `找不到子应用 ${name} 的发布目录（已查 nginx alias 与 ${subappRoot}）。请检查 nginx location 或 junction`,
  )
}

export function readCiServerHome(workspace: string): string | null {
  const root = resolveWorkspace(workspace)
  if (!root) return null
  const candidates = [
    join(root, '.ci-server-home'),
    join(root, '06.CoreServer', '.ci-server-home'),
  ]
  // 插件内也可能放一份（如 Web 插件旁路）
  for (const base of [
    join(root, '06.CoreServer', 'Plugins'),
    join(root, '30.Web', 'Plugins'),
    join(root, '40.APP', 'Plugins'),
  ]) {
    if (!isExistingDir(base)) continue
    try {
      for (const name of readdirSync(base)) {
        if (!name || name.startsWith('.')) continue
        candidates.push(join(base, name, '.ci-server-home'))
      }
    } catch {
      /* skip */
    }
  }
  for (const file of candidates) {
    const path = readHomeFile(file)
    if (path) return path
  }
  return null
}

function readCiWebHome(workspace: string): string | null {
  const root = resolveWorkspace(workspace)
  if (!root) return null
  for (const file of [join(root, '.ci-web-home'), join(root, '30.Web', '.ci-web-home')]) {
    const path = readHomeFile(file)
    if (path) return path
  }
  return null
}

function readHomeFile(file: string): string | null {
  if (!existsSync(file) || !statSync(file).isFile()) return null
  let text = ''
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return null
  }
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim()
    if (!t || t.startsWith('#') || t.startsWith('//')) continue
    if (!isAbsolute(t) || t.includes('\0')) return null
    return normalize(t)
  }
  return null
}

function readServicePort(serverHome: string): string | null {
  const file = join(serverHome, 'Config', 'service.info.json')
  if (!existsSync(file)) return null
  try {
    const json = JSON.parse(readFileSync(file, 'utf8')) as { Port?: unknown }
    const port = String(json.Port || '').trim()
    if (!/^\d{2,5}$/.test(port)) return null
    return port
  } catch {
    return null
  }
}

function pickRestartScript(serverHome: string, port: string): string | null {
  const named = join(serverHome, `restart-${port}.ps1`)
  if (existsSync(named) && statSync(named).isFile()) return named
  // 兼容个别目录只放了通用名
  try {
    const hits = readdirSync(serverHome).filter(
      (n) => /^restart-\d{2,5}\.ps1$/i.test(n) || /^restart.*\.ps1$/i.test(n),
    )
    if (hits.length === 1) {
      const only = join(serverHome, hits[0]!)
      if (existsSync(only)) return only
    }
    const prefer = hits.find((n) => n.toLowerCase() === `restart-${port}.ps1`)
    if (prefer) return join(serverHome, prefer)
  } catch {
    /* ignore */
  }
  return null
}

function resolveFromNginxAlias(port: string, subapp: string): string | null {
  const conf = findNginxConfForPort(port)
  if (!conf) return null
  let text = ''
  try {
    text = readFileSync(conf, 'utf8')
  } catch {
    return null
  }
  const nginxRoot = dirname(dirname(conf)) // .../nginx/conf/xx.conf → nginx
  const escaped = subapp.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(
    String.raw`location\s+/subapp/${escaped}\s*\{[^}]*?\balias\s+([^;]+);`,
    'is',
  )
  const m = text.match(re)
  if (!m) return null
  const alias = m[1]!.trim().replace(/['"]/g, '').replace(/\//g, sep)
  const abs = isAbsolute(alias) ? alias : join(nginxRoot, alias)
  return isExistingDir(abs) ? realDir(abs) : null
}

function findNginxConfForPort(port: string): string | null {
  const confDir = join('C:', 'nginx', 'conf')
  if (!isExistingDir(confDir)) return null
  const prefer = ['6682.conf', 'nginx.conf']
  const names = new Set<string>([...prefer])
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
    if (!existsSync(file) || !statSync(file).isFile()) continue
    try {
      const text = readFileSync(file, 'utf8')
      if (text.includes(needle)) return file
    } catch {
      /* skip */
    }
  }
  return null
}

function resolveSubappRootFromNginx(port: string): string | null {
  const conf = findNginxConfForPort(port)
  if (!conf) return null
  const nginxRoot = dirname(dirname(conf))
  const candidate = join(nginxRoot, 'CIWeb', 'subapp')
  return isExistingDir(candidate) ? realDir(candidate) : null
}

function resolveSubappRoot(webHome: string): string | null {
  const abs = resolveExistingDir(webHome)
  if (!abs) return null
  if (basename(abs).toLowerCase() === 'subapp') return abs
  const nested = join(abs, 'subapp')
  if (isExistingDir(nested)) return realDir(nested)
  const ciweb = join(abs, 'CIWeb', 'subapp')
  if (isExistingDir(ciweb)) return realDir(ciweb)
  return abs
}

function uniqueDirEndingWith(root: string, subapp: string): string | null {
  const needle = subapp.toLowerCase()
  const hits: string[] = []
  try {
    for (const name of readdirSync(root)) {
      if (!name || name.startsWith('.')) continue
      const full = join(root, name)
      if (!isExistingDir(full)) continue
      const base = name.toLowerCase()
      if (base === needle || base.endsWith('.' + needle) || base.endsWith('_' + needle)) {
        hits.push(realDir(full))
      }
    }
  } catch {
    return null
  }
  return hits.length === 1 ? hits[0]! : null
}

function resolveWorkspace(workspace: string): string | null {
  if (!workspace || !isAbsolute(workspace)) return null
  try {
    const real = realpathSync(workspace)
    return statSync(real).isDirectory() ? real : null
  } catch {
    return null
  }
}

function resolveExistingDir(path: string): string | null {
  try {
    const real = realpathSync(path)
    return statSync(real).isDirectory() ? real : null
  } catch {
    return null
  }
}

function isExistingDir(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isDirectory()
  } catch {
    return false
  }
}

function realDir(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

function safeSegment(value: string, label: string): string {
  const s = String(value || '').trim()
  if (!s || s.includes('..') || s.includes('/') || s.includes('\\') || s.includes('\0')) {
    throw new HostResolveError(`${label}非法`)
  }
  return s
}

/** 自检：路径必须落在允许根下 */
export function assertPathInside(root: string, target: string): boolean {
  const r = resolve(root)
  const t = resolve(target)
  const rel = relative(r, t)
  return rel === '' || (!!rel && !rel.startsWith('..') && !isAbsolute(rel))
}

export function deskHomeHint(): string {
  return join(homedir(), 'Desktop')
}
