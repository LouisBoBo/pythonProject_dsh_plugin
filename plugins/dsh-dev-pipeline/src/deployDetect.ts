/** 从工程脚本 / .workbuddy 部署约定探测命令与健康检查 URL。不内置主机口令。 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { acceptDeployCommand } from './policy.js'

export interface DetectedDeploy {
  command: string
  healthUrl: string
  source: string
}

/** 正式部署脚本优先；dev-start 仅本机重启，有 WorkBuddy 远端约定时不抢占。 */
const REMOTE_SCRIPT_CANDIDATES = [
  'scripts/deploy.sh',
  'scripts/safe-deploy.sh',
  'deploy/deploy.sh',
  'deploy.sh',
  'scripts/deploy.ps1',
  'deploy.ps1',
]

const LOCAL_SCRIPT_CANDIDATES = ['scripts/dev-start.sh']

const LOCAL_HEALTH_RE =
  /https?:\/\/(?:127\.0\.0\.1|localhost)(?::(\d{2,5}))?(\/[A-Za-z0-9_./-]{0,80}health[A-Za-z0-9_./-]{0,40})/gi

function readText(path: string, max = 40_000): string {
  try {
    return readFileSync(path, 'utf8').slice(0, max)
  } catch {
    return ''
  }
}

/** 简单 YAML 行：key: "value" / key: value（不做完整解析；剥离行内注释）。 */
export function yamlScalar(text: string, key: string): string {
  const re = new RegExp(`^\\s*${key}\\s*:\\s*(.+?)\\s*$`, 'im')
  const m = text.match(re)
  if (!m) return ''
  let raw = String(m[1] || '').trim()
  const dq = raw.match(/^"([^"]*)"/)
  if (dq) return dq[1].trim()
  const sq = raw.match(/^'([^']*)'/)
  if (sq) return sq[1].trim()
  // 无引号：去掉 # 注释
  const hash = raw.indexOf('#')
  if (hash >= 0) raw = raw.slice(0, hash).trim()
  return raw
}

/** 从脚本正文抠本机 health URL（只认 127.0.0.1 / localhost）。 */
export function healthUrlFromScript(text: string): string {
  const hits: string[] = []
  const re = new RegExp(LOCAL_HEALTH_RE.source, LOCAL_HEALTH_RE.flags)
  let m: RegExpExecArray | null
  while ((m = re.exec(text))) {
    const port = m[1] ? `:${m[1]}` : ''
    const path = m[2] || '/health'
    const url = `http://127.0.0.1${port}${path}`
    if (!hits.includes(url)) hits.push(url)
  }
  const api = hits.find((u) => /\/api\//.test(u))
  return api || hits[0] || ''
}

/**
 * 读工程 `.workbuddy/deploy.yaml`（可提交约定）。
 * health/entry 以工程配置为准；不读 deploy.local.yaml（私钥）。
 */
export function readWorkbuddyDeploy(workspace: string): { healthUrl: string; entryUrl: string; host: string } | null {
  const path = join(workspace, '.workbuddy', 'deploy.yaml')
  if (!existsSync(path)) return null
  const text = readText(path)
  if (!text) return null
  const healthUrl = yamlScalar(text, 'health_url') || yamlScalar(text, 'entry_url')
  const entryUrl = yamlScalar(text, 'entry_url') || healthUrl
  const host = yamlScalar(text, 'host')
  if (!healthUrl && !entryUrl && !host) return null
  return { healthUrl, entryUrl, host }
}

function commandForRel(rel: string): string {
  const norm = rel.replace(/\\/g, '/')
  if (/\.ps1$/i.test(norm)) return `powershell -File ${norm}`
  if (/\.sh$/i.test(norm)) return `bash ${norm}`
  return norm
}

function tryScript(workspace: string, rel: string, preferredHealth: string): DetectedDeploy | null {
  const abs = join(workspace, rel)
  if (!existsSync(abs)) return null
  const rawCmd = commandForRel(rel)
  const accepted = acceptDeployCommand(rawCmd)
  if (!accepted) return null
  const body = readText(abs)
  const fromScript = healthUrlFromScript(body)
  return {
    command: accepted,
    healthUrl: preferredHealth || fromScript,
    source: rel,
  }
}

/**
 * 探测顺序：
 * 1) 正式 deploy 脚本 +（若有）.workbuddy health_url
 * 2) 仅有 WorkBuddy 约定、尚无脚本 → 仍返回 null（由调用方提示补脚本），但 health 可被上层用
 * 3) 无远端约定时才回退本机 dev-start
 */
export function detectDeployConfig(workspace: string): DetectedDeploy | null {
  const root = String(workspace || '').trim()
  if (!root || !existsSync(root)) return null

  const wb = readWorkbuddyDeploy(root)
  const preferredHealth = (wb?.healthUrl || wb?.entryUrl || '').trim()

  for (const rel of REMOTE_SCRIPT_CANDIDATES) {
    const hit = tryScript(root, rel, preferredHealth)
    if (hit) {
      return {
        ...hit,
        source: wb ? `${hit.source}+.workbuddy/deploy.yaml` : hit.source,
        healthUrl: preferredHealth || hit.healthUrl,
      }
    }
  }

  // 有远端 WorkBuddy 约定时，禁止误用本机 dev-start 当「上线」
  if (wb?.host || preferredHealth) {
    return null
  }

  for (const rel of LOCAL_SCRIPT_CANDIDATES) {
    const hit = tryScript(root, rel, '')
    if (hit) return hit
  }
  return null
}
