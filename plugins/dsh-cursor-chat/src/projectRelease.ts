/** 把冻住的一个插件打成本机包。对话写码执行端能力；不上传、不停服务、不覆盖宿主目录。 */

import { spawn } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'

export interface ProjectReleaseReply {
  ok: boolean
  status: 'packaged' | 'failed'
  result: '已打包' | '打包失败' | '不能部署'
}

export type PackRun = (command: string, args: string[], cwd: string) => Promise<number>

const REFUSED: ProjectReleaseReply = { ok: false, status: 'failed', result: '不能部署' }
const FAILED: ProjectReleaseReply = { ok: false, status: 'failed', result: '打包失败' }
const PACKED: ProjectReleaseReply = { ok: true, status: 'packaged', result: '已打包' }
const OPENED = { ok: true, result: '已打开' } as const
const UNOPENED = { ok: false, result: '安装包暂时打不开' } as const
const ROOTS = {
  Server: '06.CoreServer/Plugins/',
  Web: '30.Web/Plugins/',
  App: '40.APP/Plugins/',
} as const

/** 同插件目录禁止并行打包；跨插件最多同时 2 路，避免本机被刷构建 */
const PACK_BUSY = new Set<string>()
const PACK_GLOBAL_MAX = 2

export async function packageProjectRelease(
  body: unknown,
  opts: { dataRoot: string; run?: PackRun },
): Promise<ProjectReleaseReply> {
  const release = acceptedRelease(body)
  if (!release) return REFUSED
  const workspace = realWorkspace(release.workspace)
  const pluginRel = pluginRoot(release.end, release.files)
  if (!workspace || !pluginRel) return REFUSED
  const pluginDir = inside(workspace, pluginRel)
  if (!pluginDir || !existsSync(pluginDir)) return REFUSED
  // Server/Web/App 的 name 必须与插件目录名一致，禁止任意 name 蹭 files 路径
  if (basename(pluginDir) !== release.name) return REFUSED
  const busyKey = pluginDir.toLowerCase()
  if (PACK_BUSY.has(busyKey) || PACK_BUSY.size >= PACK_GLOBAL_MAX) return REFUSED
  PACK_BUSY.add(busyKey)
  const run = opts.run || defaultRun
  const outDir = join(opts.dataRoot, 'project-releases', release.release_id)
  try {
    mkdirSync(outDir, { recursive: true })
    if (release.end === 'Server') return await packServer(pluginDir, outDir, run)
    if (release.end === 'Web') return await packWeb(pluginDir, outDir, run)
    return await packApp(pluginDir, outDir, release.name, run)
  } catch {
    return FAILED
  } finally {
    PACK_BUSY.delete(busyKey)
  }
}

export async function openProjectRelease(
  body: unknown,
  opts: { dataRoot: string; open?: (dir: string) => void },
): Promise<{ ok: boolean; result: '已打开' | '安装包暂时打不开' }> {
  const id = body && typeof body === 'object' ? String((body as { release_id?: unknown }).release_id || '') : ''
  if (!/^rel_[a-f0-9]{16}$/.test(id)) return UNOPENED
  const base = join(opts.dataRoot, 'project-releases')
  const dir = join(base, id)
  let rootReal = ''
  let dirReal = ''
  try {
    rootReal = realpathSync(base)
    dirReal = realpathSync(dir)
  } catch {
    return UNOPENED
  }
  const fromRoot = relative(rootReal, dirReal)
  if (!fromRoot || fromRoot.startsWith('..') || isAbsolute(fromRoot) || fromRoot !== id) return UNOPENED
  let names: string[] = []
  try {
    names = readdirSync(dirReal)
  } catch {
    return UNOPENED
  }
  if (!names.length) return UNOPENED
  try {
    ;(opts.open || defaultOpenFolder)(dirReal)
  } catch {
    return UNOPENED
  }
  return OPENED
}

function defaultOpenFolder(dir: string): void {
  const command = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open'
  const child = spawn(command, [dir], { shell: false, stdio: 'ignore', windowsHide: false })
  child.unref()
}

function acceptedRelease(body: unknown): {
  release_id: string
  workspace: string
  end: keyof typeof ROOTS
  name: string
  files: string[]
} | null {
  if (!body || typeof body !== 'object') return null
  const row = body as Record<string, unknown>
  const releaseId = String(row.release_id || '')
  // 与 open / 项目桌面账本一致，拒绝任意长串当 release_id
  if (!/^rel_[a-f0-9]{16}$/.test(releaseId)) return null
  if (row.end !== 'Server' && row.end !== 'Web' && row.end !== 'App') return null
  const name = String(row.name || '')
  if (!name.trim() || name.includes('/') || name.includes('\\') || name.includes('..')) return null
  const workspace = String(row.workspace || '')
  if (!workspace || !isAbsolute(workspace)) return null
  if (!Array.isArray(row.files) || row.files.length === 0 || row.files.length > 200) return null
  const files = row.files.map((file) => String(file || '').replace(/\\/g, '/'))
  const safe = files.every((path) => path && !path.includes('..') && !path.startsWith('/') && !/^[A-Za-z]:/.test(path))
  if (!safe) return null
  return { release_id: releaseId, workspace, end: row.end, name, files }
}

function realWorkspace(workspace: string): string | null {
  try {
    const real = realpathSync(workspace)
    return statSync(real).isDirectory() ? real : null
  } catch {
    return null
  }
}

function pluginRoot(end: keyof typeof ROOTS, files: string[]): string | null {
  const prefix = ROOTS[end]
  const first = files[0] || ''
  if (!first.startsWith(prefix)) return null
  const folder = first.slice(prefix.length).split('/')[0]
  if (!folder || folder.startsWith('.')) return null
  const root = `${prefix}${folder}`
  if (!files.every((file) => file === root || file.startsWith(`${root}/`))) return null
  return root
}

function inside(workspace: string, rel: string): string | null {
  const abs = resolve(workspace, rel)
  const root = realWorkspace(workspace)
  if (!root) return null
  let real = abs
  try {
    real = realpathSync(abs)
  } catch {
    return null
  }
  const fromRoot = relative(root, real)
  if (!fromRoot || fromRoot.startsWith('..') || isAbsolute(fromRoot)) return null
  return real
}

function npmBin(): string {
  return process.platform === 'win32' ? 'npm.cmd' : 'npm'
}

async function packServer(pluginDir: string, outDir: string, run: PackRun): Promise<ProjectReleaseReply> {
  const folder = basename(pluginDir)
  const names = readdirSync(pluginDir).filter((name) => name.endsWith('.csproj'))
  const csproj = names.find((name) => name === `${folder}.csproj`) || names[0]
  if (!csproj) return FAILED
  const output = outDir.endsWith(sep) ? outDir : outDir + sep
  const code = await run('dotnet', ['build', csproj, '-c', 'Release', `-p:OutputPath=${output}`], pluginDir)
  if (code !== 0) return FAILED
  const dll = readdirSync(outDir).some((name) => name.endsWith('.dll'))
  return dll ? PACKED : FAILED
}

async function packWeb(pluginDir: string, outDir: string, run: PackRun): Promise<ProjectReleaseReply> {
  const code = await run(npmBin(), ['run', 'build'], pluginDir)
  if (code !== 0) return FAILED
  const dist = inside(pluginDir, 'dist')
  if (!dist || !statSync(dist).isDirectory()) return FAILED
  cpSync(dist, join(outDir, 'dist'), { recursive: true })
  return PACKED
}

async function packApp(pluginDir: string, outDir: string, name: string, run: PackRun): Promise<ProjectReleaseReply> {
  if (basename(pluginDir) !== name) return FAILED
  const code = await run(npmBin(), ['run', 'build'], pluginDir)
  if (code !== 0) return FAILED
  const zipName = `dist@${name}.zip`
  const zip = inside(pluginDir, zipName)
  if (!zip || !statSync(zip).isFile()) return FAILED
  cpSync(zip, join(outDir, zipName))
  return PACKED
}

export function spawnSpec(command: string, args: string[]): { file: string; args: string[] } {
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(command)) {
    const program = command.replace(/\.(cmd|bat)$/i, '')
    return { file: 'cmd.exe', args: ['/d', '/s', '/c', [program, ...args].join(' ')] }
  }
  return { file: command, args }
}

function defaultRun(command: string, args: string[], cwd: string): Promise<number> {
  return new Promise((resolveCode) => {
    let child: ReturnType<typeof spawn>
    try {
      const spec = spawnSpec(command, args)
      child = spawn(spec.file, spec.args, { cwd, shell: false, windowsHide: true, stdio: 'ignore' })
    } catch {
      resolveCode(1)
      return
    }
    const timer = setTimeout(() => {
      child.kill()
      resolveCode(1)
    }, 15 * 60 * 1000)
    child.on('error', () => {
      clearTimeout(timer)
      resolveCode(1)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolveCode(code ?? 1)
    })
  })
}
