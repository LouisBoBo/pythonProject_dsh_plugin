/**
 * 本机测试环境真实落盘（临时联调）——路径全部从工作区解析，不写死端口/插件。
 * 正式 API 到位后关掉 mockProjectRelease，替换本适配器。
 */

import { spawn } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
  readFileSync,
} from 'node:fs'
import { basename, join } from 'node:path'
import type { RestoreAdapter, UploadAdapter } from './projectRelease.js'
import {
  HostResolveError,
  resolveServerHost,
  resolveWebLiveDir,
  type ResolvedServerHost,
} from './projectReleaseHostResolve.js'

const TARGET_FILE = '__dsh_host_target.json'

type HostTarget = {
  end: 'Server' | 'Web'
  name: string
  target: '开发'
  liveDir: string
  serverHome?: string
  port: string
  pluginsDir?: string
  restartScript?: string | null
}

export type WorkspaceHostHooks = {
  stopBeforeCopy?: (host: ResolvedServerHost) => Promise<{ ok: boolean; reason?: string }>
  restart?: (host: ResolvedServerHost) => Promise<{ ok: boolean; reason?: string }>
  /**
   * 部署落盘/重启后的探活。默认：Server 等端口再 LISTENING；Web 检查线上目录有入口文件。
   * 失败必须让上层返回部署失败，禁止静默已部署。
   */
  probeAfterDeploy?: (args: {
    end: 'Server' | 'Web'
    host: ResolvedServerHost
    liveDir?: string
  }) => Promise<{ ok: boolean; reason?: string }>
}

/** @deprecated 名称保留兼容；实际已按工作区解析，不再使用写死 6684 路径。 */
export const DEFAULT_HOST_6684 = {
  note: 'paths resolved from workspace .ci-server-home + service.info.json + nginx',
}

export function create6684UploadAdapter(hooks: WorkspaceHostHooks = {}): UploadAdapter {
  return async ({ end, name, target, artifactDir, snapshotDir, workspace }) => {
    if (target !== '开发') {
      // 正式走生产适配器位；此处未接通语义，避免误报「部署失败」
      return { configured: false }
    }
    if (end === 'App') {
      return { configured: true, ok: false, reason: 'App 不走本机文件宿主，请等资源升级接口' }
    }
    if (!workspace) {
      return { configured: true, ok: false, reason: '缺少工作区路径，无法解析项目宿主' }
    }
    mkdirSync(snapshotDir, { recursive: true })
    clearDirContents(snapshotDir)
    try {
      if (end === 'Server') {
        await deployServer(workspace, name, artifactDir, snapshotDir, hooks)
      } else {
        await deployWeb(workspace, name, artifactDir, snapshotDir, hooks)
      }
      return { configured: true, ok: true }
    } catch (err) {
      const msg =
        err instanceof HostResolveError
          ? err.message
          : err instanceof Error
            ? err.message.slice(0, 160)
            : '本机测试部署失败'
      return { configured: true, ok: false, reason: msg }
    }
  }
}

export function create6684RestoreAdapter(hooks: WorkspaceHostHooks = {}): RestoreAdapter {
  return async ({ end, name, target, snapshotDir, workspace }) => {
    if (target !== '开发') return { ok: false, reason: '本机测试宿主仅允许开发环境' }
    if (end === 'App') return { ok: false, reason: 'App 不能在本机文件宿主回退' }
    if (!dirHasFiles(snapshotDir)) return { ok: false, reason: '快照为空' }
    try {
      const saved = readTarget(snapshotDir)
      if (saved && (saved.end !== end || saved.name !== name)) {
        return { ok: false, reason: '快照与插件不匹配' }
      }
      if (end === 'Server') {
        await restoreServer(workspace || '', name, snapshotDir, saved, hooks)
      } else {
        await restoreWeb(workspace || '', name, snapshotDir, saved)
      }
      return { ok: true }
    } catch (err) {
      const msg =
        err instanceof HostResolveError
          ? err.message
          : err instanceof Error
            ? err.message.slice(0, 160)
            : '本机测试回退失败'
      return { ok: false, reason: msg }
    }
  }
}

async function deployServer(
  workspace: string,
  name: string,
  artifactDir: string,
  snapshotDir: string,
  hooks: WorkspaceHostHooks,
): Promise<void> {
  const host = resolveServerHost(workspace)
  const dllName = `${safeName(name)}.dll`
  const liveDll = join(host.pluginsDir, dllName)
  const packed = findDll(artifactDir, dllName)
  if (!packed) throw new Error(`产物缺少 ${dllName}`)

  if (existsSync(liveDll) && statSync(liveDll).isFile()) {
    cpSync(liveDll, join(snapshotDir, dllName))
    const pdb = liveDll.replace(/\.dll$/i, '.pdb')
    if (existsSync(pdb)) cpSync(pdb, join(snapshotDir, basename(pdb)))
  }

  writeTarget(snapshotDir, {
    end: 'Server',
    name,
    target: '开发',
    liveDir: host.pluginsDir,
    serverHome: host.serverHome,
    port: host.port,
    pluginsDir: host.pluginsDir,
    restartScript: host.restartScript,
  })

  const stopped = await (hooks.stopBeforeCopy || ((h) => stopByPort(h)))(host)
  if (!stopped.ok) throw new Error(stopped.reason || `停止 :${host.port} 失败`)

  try {
    cpSync(packed, liveDll)
    const packedPdb = packed.replace(/\.dll$/i, '.pdb')
    if (existsSync(packedPdb)) cpSync(packedPdb, join(host.pluginsDir, basename(packedPdb)))
  } catch (err) {
    try {
      if (existsSync(join(snapshotDir, dllName))) cpSync(join(snapshotDir, dllName), liveDll)
    } catch {
      /* ignore */
    }
    throw err
  }

  const started = await (hooks.restart || ((h) => restartHost(h)))(host)
  if (!started.ok) {
    await recoverServerFromSnapshot(host, name, snapshotDir, hooks)
    throw new Error(started.reason || `重启 :${host.port} 失败`)
  }
  const probed = await (hooks.probeAfterDeploy || defaultProbeAfterDeploy)({
    end: 'Server',
    host,
    liveDir: host.pluginsDir,
  })
  if (!probed.ok) {
    await recoverServerFromSnapshot(host, name, snapshotDir, hooks)
    throw new Error(probed.reason || `部署后探活失败(:${host.port})`)
  }
}

async function recoverServerFromSnapshot(
  host: ResolvedServerHost,
  name: string,
  snapshotDir: string,
  hooks: WorkspaceHostHooks,
): Promise<void> {
  const dllName = `${safeName(name)}.dll`
  const snapDll = join(snapshotDir, dllName)
  if (!existsSync(snapDll)) return
  try {
    const stopped = await (hooks.stopBeforeCopy || ((h) => stopByPort(h)))(host)
    if (!stopped.ok) return
    cpSync(snapDll, join(host.pluginsDir, dllName))
    const snapPdb = join(snapshotDir, dllName.replace(/\.dll$/i, '.pdb'))
    if (existsSync(snapPdb)) cpSync(snapPdb, join(host.pluginsDir, basename(snapPdb)))
    await (hooks.restart || ((h) => restartHost(h)))(host)
  } catch {
    /* 尽力回滚现场；最终仍以部署失败返回 */
  }
}

async function restoreServer(
  workspace: string,
  name: string,
  snapshotDir: string,
  saved: HostTarget | null,
  hooks: WorkspaceHostHooks,
): Promise<void> {
  const host =
    saved?.serverHome && saved.pluginsDir && saved.port
      ? {
          serverHome: saved.serverHome,
          pluginsDir: saved.pluginsDir,
          port: saved.port,
          restartScript: saved.restartScript || null,
        }
      : resolveServerHost(workspace)
  const dllName = `${safeName(name)}.dll`
  const snapDll = join(snapshotDir, dllName)
  if (!existsSync(snapDll)) throw new Error('快照中无 DLL，不能回退')
  const stopped = await (hooks.stopBeforeCopy || ((h) => stopByPort(h)))(host)
  if (!stopped.ok) throw new Error(stopped.reason || `停止 :${host.port} 失败`)
  cpSync(snapDll, join(host.pluginsDir, dllName))
  const snapPdb = join(snapshotDir, dllName.replace(/\.dll$/i, '.pdb'))
  if (existsSync(snapPdb)) cpSync(snapPdb, join(host.pluginsDir, basename(snapPdb)))
  const started = await (hooks.restart || ((h) => restartHost(h)))(host)
  if (!started.ok) throw new Error(started.reason || `重启 :${host.port} 失败`)
}

async function deployWeb(
  workspace: string,
  name: string,
  artifactDir: string,
  snapshotDir: string,
  hooks: WorkspaceHostHooks,
): Promise<void> {
  const host = resolveServerHost(workspace)
  const live = resolveWebLiveDir(workspace, name, host.port)
  const dist = join(artifactDir, 'dist')
  if (!existsSync(dist) || !statSync(dist).isDirectory()) throw new Error('产物缺少 dist')

  copyTree(live.liveDir, snapshotDir)
  writeTarget(snapshotDir, {
    end: 'Web',
    name,
    target: '开发',
    liveDir: live.liveDir,
    port: live.port,
    serverHome: host.serverHome,
  })

  clearDirContents(live.liveDir)
  copyTree(dist, live.liveDir)
  writeFileSync(
    join(live.liveDir, '__dsh_mock_deploy.json'),
    JSON.stringify(
      {
        mock: true,
        host: 'workspace',
        port: live.port,
        subapp: live.subapp,
        source: live.source,
        at: new Date().toISOString(),
        note: '由工作区解析落点；正式 API 到位后替换适配器',
      },
      null,
      2,
    ),
    'utf8',
  )
  const probed = await (hooks.probeAfterDeploy || defaultProbeAfterDeploy)({
    end: 'Web',
    host,
    liveDir: live.liveDir,
  })
  if (!probed.ok) {
    try {
      clearDirContents(live.liveDir)
      copyTree(snapshotDir, live.liveDir)
      for (const mark of ['__dsh_mock_deploy.json', TARGET_FILE]) {
        const p = join(live.liveDir, mark)
        if (existsSync(p)) rmSync(p, { force: true })
      }
    } catch {
      /* 尽力还原 */
    }
    throw new Error(probed.reason || 'Web 部署后探活失败')
  }
}

async function restoreWeb(
  workspace: string,
  name: string,
  snapshotDir: string,
  saved: HostTarget | null,
): Promise<void> {
  const liveDir =
    saved?.liveDir && existsSync(saved.liveDir)
      ? saved.liveDir
      : resolveWebLiveDir(workspace, name).liveDir
  clearDirContents(liveDir)
  copyTree(snapshotDir, liveDir)
  for (const mark of ['__dsh_mock_deploy.json', TARGET_FILE, `__dsh_host_target.json`]) {
    const p = join(liveDir, mark)
    if (existsSync(p)) rmSync(p, { force: true })
  }
  // TARGET_FILE may have been copied from snapshot — remove from live
  const targetOnLive = join(liveDir, TARGET_FILE)
  if (existsSync(targetOnLive)) rmSync(targetOnLive, { force: true })
  writeFileSync(
    join(liveDir, '__dsh_mock_rollback.json'),
    JSON.stringify({ mock: true, host: 'workspace', name, at: new Date().toISOString() }, null, 2),
    'utf8',
  )
}

function writeTarget(snapshotDir: string, target: HostTarget): void {
  writeFileSync(join(snapshotDir, TARGET_FILE), JSON.stringify(target, null, 2), 'utf8')
}

function readTarget(snapshotDir: string): HostTarget | null {
  try {
    const raw = JSON.parse(readFileSync(join(snapshotDir, TARGET_FILE), 'utf8')) as HostTarget
    if (!raw || (raw.end !== 'Server' && raw.end !== 'Web')) return null
    if (!raw.liveDir || !raw.port || !raw.name) return null
    return raw
  } catch {
    return null
  }
}

function findDll(artifactDir: string, prefer: string): string | null {
  const preferPath = join(artifactDir, prefer)
  if (existsSync(preferPath) && statSync(preferPath).isFile()) return preferPath
  const names = readdirSync(artifactDir).filter((n) => n.toLowerCase().endsWith('.dll'))
  const hit = names.find((n) => n === prefer) || names[0]
  return hit ? join(artifactDir, hit) : null
}

function stopByPort(host: ResolvedServerHost): Promise<{ ok: boolean; reason?: string }> {
  const port = host.port
  if (!/^\d{2,5}$/.test(port)) return Promise.resolve({ ok: false, reason: '端口非法' })
  const script = `
$ErrorActionPreference = 'Stop'
$port = ${Number(port)}
$pids = netstat -ano | Select-String ":$port\\s+.*LISTENING" | ForEach-Object {
  if ($_ -match '\\s+(\\d+)\\s*$') { [int]$Matches[1] }
} | Select-Object -Unique
foreach ($procId in $pids) {
  Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
}
$deadline = (Get-Date).AddSeconds(20)
while ((Get-Date) -lt $deadline) {
  $left = netstat -ano | Select-String ":$port\\s+.*LISTENING"
  if (-not $left) { exit 0 }
  Start-Sleep -Milliseconds 400
}
exit 1
`
  return runPowershell(script, host.serverHome, 60_000, `停止 :${port} 超时`)
}

function restartHost(host: ResolvedServerHost): Promise<{ ok: boolean; reason?: string }> {
  if (host.restartScript && existsSync(host.restartScript)) {
    return runFile(host.restartScript, host.serverHome, 180_000, `重启脚本超时(:${host.port})`)
  }
  const dll = join(host.serverHome, 'CI.Server.dll')
  if (!existsSync(dll)) {
    return Promise.resolve({ ok: false, reason: `找不到重启脚本或 CI.Server.dll（端口 ${host.port}）` })
  }
  try {
    const child = spawn('dotnet', ['CI.Server.dll', '--ENVIRONMENT', 'Development'], {
      cwd: host.serverHome,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    })
    child.unref()
    return Promise.resolve({ ok: true })
  } catch (err) {
    return Promise.resolve({
      ok: false,
      reason: err instanceof Error ? err.message.slice(0, 100) : '启动失败',
    })
  }
}

/** 默认探活：Server 等端口重新 LISTENING；Web 检查线上目录有入口文件。 */
export function defaultProbeAfterDeploy(args: {
  end: 'Server' | 'Web'
  host: ResolvedServerHost
  liveDir?: string
}): Promise<{ ok: boolean; reason?: string }> {
  if (args.end === 'Server') return waitPortListening(args.host.port, 45_000)
  const liveDir = args.liveDir || ''
  if (!liveDir || !existsSync(liveDir)) {
    return Promise.resolve({ ok: false, reason: 'Web 线上目录不存在' })
  }
  try {
    const names = readdirSync(liveDir)
    const hasEntry = names.some((n) => {
      if (!n || n.startsWith('__dsh_')) return false
      const lower = n.toLowerCase()
      return lower === 'index.html' || lower.endsWith('.html') || lower.endsWith('.js')
    })
    if (!hasEntry) return Promise.resolve({ ok: false, reason: 'Web 线上目录缺少入口文件' })
    return Promise.resolve({ ok: true })
  } catch {
    return Promise.resolve({ ok: false, reason: 'Web 线上目录不可读' })
  }
}

function waitPortListening(port: string, timeoutMs: number): Promise<{ ok: boolean; reason?: string }> {
  if (!/^\d{2,5}$/.test(port)) return Promise.resolve({ ok: false, reason: '端口非法' })
  const script = `
$ErrorActionPreference = 'Stop'
$port = ${Number(port)}
$deadline = (Get-Date).AddMilliseconds(${Math.max(1000, timeoutMs)})
while ((Get-Date) -lt $deadline) {
  $hit = netstat -ano | Select-String ":$port\\s+.*LISTENING"
  if ($hit) { exit 0 }
  Start-Sleep -Milliseconds 500
}
exit 1
`
  return runPowershell(script, process.cwd(), timeoutMs + 5_000, `探活超时：:${port} 未监听`)
}

function runFile(
  scriptPath: string,
  cwd: string,
  timeoutMs: number,
  timeoutReason: string,
): Promise<{ ok: boolean; reason?: string }> {
  const ps = spawn(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
    { cwd, windowsHide: true, stdio: 'ignore' },
  )
  return settleChild(ps, timeoutMs, timeoutReason)
}

function runPowershell(
  script: string,
  cwd: string,
  timeoutMs: number,
  timeoutReason: string,
): Promise<{ ok: boolean; reason?: string }> {
  const ps = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script], {
    cwd,
    windowsHide: true,
    stdio: 'ignore',
  })
  return settleChild(ps, timeoutMs, timeoutReason)
}

function settleChild(
  child: ReturnType<typeof spawn>,
  timeoutMs: number,
  timeoutReason: string,
): Promise<{ ok: boolean; reason?: string }> {
  return new Promise((resolvePromise) => {
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        /* ignore */
      }
      resolvePromise({ ok: false, reason: timeoutReason })
    }, timeoutMs)
    child.on('error', (err) => {
      clearTimeout(timer)
      resolvePromise({ ok: false, reason: err.message.slice(0, 100) })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code === 0) resolvePromise({ ok: true })
      else resolvePromise({ ok: false, reason: `进程退出码 ${code ?? 'null'}` })
    })
  })
}

function safeName(value: string): string {
  const s = String(value || '').trim()
  if (!s || s.includes('..') || s.includes('/') || s.includes('\\') || s.includes('\0')) {
    throw new HostResolveError('非法插件名')
  }
  return s
}

function clearDirContents(dir: string): void {
  if (!existsSync(dir)) return
  for (const name of readdirSync(dir)) {
    if (!name || name.includes('..')) continue
    rmSync(join(dir, name), { recursive: true, force: true })
  }
}

function copyTree(from: string, to: string): void {
  if (!existsSync(from)) return
  mkdirSync(to, { recursive: true })
  for (const name of readdirSync(from)) {
    if (!name || name.includes('..')) continue
    const src = join(from, name)
    const dst = join(to, name)
    const st = statSync(src)
    if (st.isDirectory()) copyTree(src, dst)
    else cpSync(src, dst)
  }
}

function dirHasFiles(dir: string): boolean {
  try {
    return readdirSync(dir).some((n) => n !== TARGET_FILE)
  } catch {
    return false
  }
}
