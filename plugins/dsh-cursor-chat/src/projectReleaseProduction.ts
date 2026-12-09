/**
 * 开发 / 正式上传与回退：一律对接 Sys.Deploy（UploadPackage + RollbackTask）。
 * 差别只在 WorkBuddy config.yaml 的 development / production base_url（服务器不同）。
 * 未配置对应 base_url → configured:false（已打包，尚未上传）。
 * 凭证/地址只读 WorkBuddy config.yaml；禁止写入插件 config.json。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { RestoreAdapter, UploadAdapter } from './projectRelease.js'
import {
  assertSafeSysDeployUrl,
  DEFAULT_SYS_DEPLOY_ARTIFACT_URL,
  ensureSysDeployLoaded,
  rollbackTaskAndWait,
  uploadPackageAndWait,
} from './sysDeployClient.js'
import { buildSysDeployZip } from './sysDeployZip.js'

export const PRODUCTION_CONFIG_KEYS = [
  'project_release.production.sys_deploy_base_url',
  'project_release.production.sys_deploy_artifact_url',
  'project_release.production.server_upload_url',
  'project_release.production.web_upload_url',
  'project_release.production.app_upload_url',
  'project_release.production.auth_ref',
] as const

export const DEVELOPMENT_CONFIG_KEYS = [
  'project_release.development.sys_deploy_base_url',
  'project_release.development.sys_deploy_artifact_url',
] as const

export type ProductionUploadProbe = {
  keys_declared: boolean
  api_implemented: boolean
}

export type SysDeployChannelConfig = {
  baseUrl: string
  artifactUrl: string
  pollIntervalMs: number
  pollTimeoutMs: number
}

/** @deprecated 命名保留；请用 SysDeployChannelConfig / readSysDeployConfigForTarget */
export type SysDeployProductionConfig = SysDeployChannelConfig

/**
 * 按环境读 Sys.Deploy 地址。
 * - 正式：project_release.production.*
 * - 开发：project_release.development.*；未单独配时回退 production（方案 A 同机联调）
 */
export function readSysDeployConfigForTarget(
  target: '开发' | '正式',
  yamlText?: string,
): SysDeployChannelConfig {
  const text = yamlText != null ? yamlText : readWorkBuddyConfigYaml()
  const section = target === '正式' ? 'production' : 'development'
  const scoped = extractProjectReleaseSection(text, section)
  const prodScoped = extractProjectReleaseSection(text, 'production')

  let baseUrl =
    yamlScalar(scoped, 'sys_deploy_base_url') ||
    yamlScalar(scoped, 'server_upload_url') ||
    ''
  if (!baseUrl && target === '开发') {
    baseUrl =
      yamlScalar(prodScoped, 'sys_deploy_base_url') ||
      yamlScalar(prodScoped, 'server_upload_url') ||
      ''
  }
  // 兼容扁平原键 / 旧自检（无 project_release 嵌套时）
  if (!baseUrl) {
    baseUrl = yamlScalar(text, 'sys_deploy_base_url') || yamlScalar(text, 'server_upload_url') || ''
  }

  const artifactUrl =
    yamlScalar(scoped, 'sys_deploy_artifact_url') ||
    yamlScalar(prodScoped, 'sys_deploy_artifact_url') ||
    yamlScalar(text, 'sys_deploy_artifact_url') ||
    DEFAULT_SYS_DEPLOY_ARTIFACT_URL

  const pollIntervalMs =
    Number(
      yamlScalar(scoped, 'poll_interval_ms') ||
        yamlScalar(prodScoped, 'poll_interval_ms') ||
        yamlScalar(text, 'poll_interval_ms') ||
        3000,
    ) || 3000
  const pollTimeoutMs =
    Number(
      yamlScalar(scoped, 'poll_timeout_ms') ||
        yamlScalar(prodScoped, 'poll_timeout_ms') ||
        yamlScalar(text, 'poll_timeout_ms') ||
        600000,
    ) || 600000

  const safeBase = assertSafeSysDeployUrl(baseUrl) || ''
  const safeArtifact =
    assertSafeSysDeployUrl(artifactUrl) || assertSafeSysDeployUrl(DEFAULT_SYS_DEPLOY_ARTIFACT_URL) || ''
  return {
    baseUrl: safeBase,
    artifactUrl: safeArtifact,
    pollIntervalMs,
    pollTimeoutMs,
  }
}

/** @deprecated 等同 readSysDeployConfigForTarget('正式') */
export function readSysDeployProductionConfig(yamlText?: string): SysDeployChannelConfig {
  return readSysDeployConfigForTarget('正式', yamlText)
}

export function createSysDeployUploadAdapter(opts?: {
  fetchImpl?: typeof fetch
  /** 测试注入；默认按 args.target 读 yaml */
  configForTarget?: (target: '开发' | '正式') => SysDeployChannelConfig
}): UploadAdapter {
  return async (args) => {
    const cfg = opts?.configForTarget?.(args.target) || readSysDeployConfigForTarget(args.target)
    if (!cfg.baseUrl) return { configured: false }
    if (args.end === 'App') {
      return { configured: true, ok: false, reason: 'App 还不能走系统部署' }
    }

    let pluginsDir: string | undefined
    let preferredTargetPath: string | undefined
    if (args.workspace) {
      try {
        const { resolveServerHost, resolveWebLiveDir } = await import('./projectReleaseHostResolve.js')
        const host = resolveServerHost(args.workspace)
        pluginsDir = host.pluginsDir
        if (args.end === 'Server') {
          preferredTargetPath = host.serverHome
        } else if (args.end === 'Web') {
          try {
            const live = resolveWebLiveDir(args.workspace, args.name, host.port)
            // 目标登记的是 subapp 根，不是子应用目录本身
            preferredTargetPath = dirname(live.liveDir)
          } catch {
            preferredTargetPath = undefined
          }
        }
      } catch {
        pluginsDir = undefined
        preferredTargetPath = undefined
      }
    }
    const ensured = await ensureSysDeployLoaded({
      baseUrl: cfg.baseUrl,
      artifactUrl: cfg.artifactUrl,
      pluginsDir,
      fetchImpl: opts?.fetchImpl,
    })
    if (!ensured.ok) return { configured: true, ok: false, reason: ensured.reason }

    let zipPath: string
    try {
      zipPath = await buildSysDeployZip({
        artifactDir: args.artifactDir,
        end: args.end,
        name: args.name,
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : '打安装包失败'
      return { configured: true, ok: false, reason: msg }
    }

    const zipBytes = new Uint8Array(readFileSync(zipPath))
    const packageType = args.end === 'Web' ? 'Web' : 'Service'
    const uploaded = await uploadPackageAndWait({
      baseUrl: cfg.baseUrl,
      zipPath,
      zipBytes,
      zipFileName: `${args.name}.zip`,
      packageName: args.name,
      packageType,
      packageLevel: 'Plugin',
      preferredTargetPath,
      releaseNote: `project-desk ${args.target} ${args.release_id}`,
      pollIntervalMs: cfg.pollIntervalMs,
      pollTimeoutMs: cfg.pollTimeoutMs,
      fetchImpl: opts?.fetchImpl,
    })
    if (!uploaded.ok) return { configured: true, ok: false, reason: uploaded.reason }

    mkdirSync(args.snapshotDir, { recursive: true })
    writeFileSync(
      join(args.snapshotDir, 'sys-deploy.json'),
      JSON.stringify(
        {
          provider: 'sys-deploy',
          task_id: uploaded.taskId,
          task_no: uploaded.taskNo || '',
          package_id: uploaded.packageId || 0,
          package_name: args.name,
          package_type: packageType,
          package_level: 'Plugin',
          package_version: uploaded.version,
          end: args.end,
          name: args.name,
          target: args.target,
          base_url: cfg.baseUrl,
        },
        null,
        2,
      ),
      'utf8',
    )
    return { configured: true, ok: true }
  }
}

/** @deprecated 请用 createSysDeployUploadAdapter；行为相同（按 target 选配置） */
export function createProductionUploadAdapter(opts?: {
  fetchImpl?: typeof fetch
  config?: SysDeployChannelConfig
}): UploadAdapter {
  if (opts?.config) {
    return createSysDeployUploadAdapter({
      fetchImpl: opts.fetchImpl,
      configForTarget: () => opts.config!,
    })
  }
  return createSysDeployUploadAdapter({ fetchImpl: opts?.fetchImpl })
}

export function createSysDeployRestoreAdapter(opts?: {
  fetchImpl?: typeof fetch
  configForTarget?: (target: '开发' | '正式') => SysDeployChannelConfig
}): RestoreAdapter {
  return async (args) => {
    const cfg = opts?.configForTarget?.(args.target) || readSysDeployConfigForTarget(args.target)
    if (!cfg.baseUrl) return { ok: false, reason: `${args.target}回退接口尚未接通` }
    const metaPath = join(args.snapshotDir, 'sys-deploy.json')
    if (!existsSync(metaPath)) return { ok: false, reason: '不能回退' }
    let taskId = 0
    let metaBase = ''
    try {
      const raw = JSON.parse(readFileSync(metaPath, 'utf8')) as { task_id?: number; base_url?: string }
      taskId = Number(raw.task_id || 0)
      metaBase = typeof raw.base_url === 'string' ? raw.base_url.trim() : ''
    } catch {
      return { ok: false, reason: '不能回退' }
    }
    if (!taskId) return { ok: false, reason: '不能回退' }
    const safeMeta = assertSafeSysDeployUrl(metaBase || '')
    const safeBase = safeMeta || cfg.baseUrl
    if (!safeBase) return { ok: false, reason: '不能回退' }
    return rollbackTaskAndWait({
      baseUrl: safeBase,
      taskId,
      pollIntervalMs: cfg.pollIntervalMs,
      pollTimeoutMs: cfg.pollTimeoutMs,
      fetchImpl: opts?.fetchImpl,
    })
  }
}

/** @deprecated 请用 createSysDeployRestoreAdapter */
export function createProductionRestoreAdapter(opts?: {
  fetchImpl?: typeof fetch
  config?: SysDeployChannelConfig
}): RestoreAdapter {
  if (opts?.config) {
    return createSysDeployRestoreAdapter({
      fetchImpl: opts.fetchImpl,
      configForTarget: () => opts.config!,
    })
  }
  return createSysDeployRestoreAdapter({ fetchImpl: opts?.fetchImpl })
}

export function probeProductionUploadConfig(yamlText?: string): ProductionUploadProbe {
  const text = yamlText != null ? yamlText : readWorkBuddyConfigYaml()
  if (!text) return { keys_declared: false, api_implemented: false }
  const cfg = readSysDeployConfigForTarget('正式', text)
  const declared =
    PRODUCTION_CONFIG_KEYS.some((key) => yamlHasKeyPath(text, key)) ||
    DEVELOPMENT_CONFIG_KEYS.some((key) => yamlHasKeyPath(text, key)) ||
    !!cfg.baseUrl
  return { keys_declared: declared, api_implemented: !!cfg.baseUrl }
}

/** 取出 project_release.<section> 缩进块（含其子键行）。 */
export function extractProjectReleaseSection(
  text: string,
  section: 'production' | 'development',
): string {
  if (!text) return ''
  const pr = text.match(/(?:^|\n)project_release:\s*\n([\s\S]*?)(?=\n[^\s#]|$)/)
  if (!pr) return ''
  const body = pr[1] || ''
  const sec = body.match(
    new RegExp(`(?:^|\\n)[ \\t]*${section}:\\s*\\n([\\s\\S]*?)(?=\\n[ \\t]*(?:production|development):|$)`),
  )
  return sec?.[1] || ''
}

function yamlHasKeyPath(text: string, dotted: string): boolean {
  const leaf = dotted.split('.').pop() || ''
  if (!leaf) return false
  return new RegExp(`(^|\\n)\\s*${leaf}\\s*:`, 'm').test(text)
}

function yamlScalar(text: string, key: string): string {
  if (!text) return ''
  const re = new RegExp(`(^|\\n)\\s*${key}\\s*:\\s*["']?([^"'\\n#]+)`, 'm')
  const m = text.match(re)
  return m?.[2]?.trim() || ''
}

export function readWorkBuddyConfigYaml(): string {
  for (const file of workBuddyConfigCandidates()) {
    if (!existsSync(file)) continue
    try {
      return readFileSync(file, 'utf8')
    } catch {
      /* next */
    }
  }
  return ''
}

function workBuddyConfigCandidates(): string[] {
  const home = homedir()
  const out: string[] = []
  const appData = process.env.APPDATA || ''
  const localApp = process.env.LOCALAPPDATA || ''
  if (appData) {
    out.push(join(appData, 'zr-workbuddy-desktop', 'persist', 'config.yaml'))
    out.push(
      join(
        appData,
        'zr-workbuddy-desktop',
        'runtime-app',
        'apps',
        'zr-workbuddy',
        'engine',
        'config',
        'config.yaml',
      ),
    )
  }
  if (localApp) {
    out.push(join(localApp, 'zr-workbuddy-desktop', 'persist', 'config.yaml'))
  }
  out.push(join(home, 'Library', 'Application Support', 'zr-workbuddy-desktop', 'persist', 'config.yaml'))
  out.push(
    join(
      home,
      'Library',
      'Application Support',
      'zr-workbuddy-desktop',
      'runtime-app',
      'apps',
      'zr-workbuddy',
      'engine',
      'config',
      'config.yaml',
    ),
  )
  return out
}
