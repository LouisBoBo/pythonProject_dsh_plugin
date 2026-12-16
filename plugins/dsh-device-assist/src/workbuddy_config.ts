/**
 * 只读本机业务配置（~/.dsh/workbuddy-mes.yaml 等）。不打印密钥。
 * MES 由系统设置「设备MES」写入；业务凭证禁止进本插件 config.json。
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, normalize, resolve } from 'node:path'

export type WorkbuddyLlmCreds = {
  baseUrl: string
  apiKey: string
  model: string
}

export type WorkbuddyDeviceAssistCreds = {
  baseUrl: string
  token: string
}

/** 鼎泰 AI 诊断（维修知识库），与 MES 分地址 */
export type WorkbuddyDingtaiAiCreds = {
  baseUrl: string
  token: string
}

/** 鼎泰现场默认诊断服务（可被 yaml dingtai_ai.base_url 覆盖） */
export const DEFAULT_DINGTAI_AI_BASE = 'http://113.90.149.166:19770/dingtai-api'

export type WorkbuddyMesCreds = {
  baseUrl: string
  username: string
  password: string
  token: string
  /** 鼎泰登录 Enterprise，默认 100 */
  enterpriseCode: string
  /** 鼎泰 instanceid 请求头，登录后可被响应覆盖 */
  instanceId: string
}

function isMasked(v: string): boolean {
  const s = v.trim()
  return !s || s === '••••••••' || /^•+$/.test(s) || s === "''" || s === '""'
}

function stripScalar(raw: string): string {
  let v = raw.trim()
  const hash = v.search(/\s+#/)
  if (hash >= 0) v = v.slice(0, hash).trim()
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    v = v.slice(1, -1)
  }
  return v.trim()
}

function normalizeYamlNewlines(yaml: string): string {
  return yaml.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}

function sectionBody(yaml: string, name: string): string {
  const text = normalizeYamlNewlines(yaml)
  const re = new RegExp(`^${name}:\\s*\\n((?:[ \\t]+.*\\n?)*)`, 'm')
  const m = text.match(re)
  return m ? m[1] : ''
}

function parseSectionFlat(yaml: string, name: string): Record<string, string> {
  const body = sectionBody(yaml, name)
  if (!body) return {}
  let minIndent = Infinity
  const rows: { indent: number; key: string; val: string }[] = []
  for (const line of body.split('\n')) {
    const kv = line.match(/^([ \t]+)([A-Za-z0-9_]+)[ \t]*:[ \t]*(.*)$/)
    if (!kv) continue
    const indent = kv[1].length
    minIndent = Math.min(minIndent, indent)
    rows.push({ indent, key: kv[2], val: stripScalar(kv[3] || '') })
  }
  if (!Number.isFinite(minIndent)) return {}
  const out: Record<string, string> = {}
  for (const row of rows) {
    if (row.indent !== minIndent) continue
    if (isMasked(row.val)) continue
    out[row.key] = row.val
  }
  return out
}

function parseByProvider(yaml: string, section: string, provider: string): Record<string, string> {
  const body = sectionBody(yaml, section)
  if (!body || !provider) return {}
  const lines = body.split('\n')
  let byIndent = -1
  let provIndent = -1
  const out: Record<string, string> = {}
  for (const line of lines) {
    const kv = line.match(/^([ \t]+)([A-Za-z0-9_]+)[ \t]*:[ \t]*(.*)$/)
    if (!kv) continue
    const indent = kv[1].length
    const key = kv[2]
    const val = stripScalar(kv[3] || '')
    if (byIndent < 0) {
      if (key === 'by_provider') byIndent = indent
      continue
    }
    if (indent <= byIndent) break
    if (provIndent < 0) {
      if (key === provider) provIndent = indent
      continue
    }
    if (indent <= provIndent) {
      if (indent > byIndent && key === provider) {
        provIndent = indent
        continue
      }
      if (indent > byIndent) {
        provIndent = -1
        if (key === provider) provIndent = indent
        continue
      }
      break
    }
    if (!isMasked(val)) out[key] = val
  }
  return out
}

function parseDeepseekLlm(yaml: string): WorkbuddyLlmCreds {
  const flat = parseSectionFlat(yaml, 'deepseek')
  const provider = (flat.provider || 'deepseek').trim() || 'deepseek'
  const nested = parseByProvider(yaml, 'deepseek', provider)
  return {
    baseUrl: (flat.base_url || nested.base_url || '').replace(/\/+$/, ''),
    apiKey: flat.api_key || nested.api_key || '',
    model: flat.model || nested.model || '',
  }
}

function pathKey(p: string): string {
  const n = resolve(normalize(p.trim())).replace(/\\/g, '/').replace(/\/+$/, '')
  return process.platform === 'win32' ? n.toLowerCase() : n
}

function samePath(a: string, b: string): boolean {
  return Boolean(a && b && pathKey(a) === pathKey(b))
}

export function workbuddyConfigCandidates(): string[] {
  const explicit = (process.env.WORKBUDDY_CONFIG_YAML || '').trim()
  if (explicit === '-') return []
  const home = homedir()
  const userDsh = join(home, '.dsh')
  const envDsh = (process.env.DSH_HOME || '').trim()
  const dshHomes = envDsh && !samePath(envDsh, userDsh) ? [userDsh, envDsh] : [userDsh]
  const appData = (process.env.APPDATA || '').trim() || join(home, 'AppData', 'Roaming')
  const localApp = (process.env.LOCALAPPDATA || '').trim() || join(home, 'AppData', 'Local')
  const defaults: string[] = []
  for (const dsh of dshHomes) {
    defaults.push(join(dsh, 'workbuddy-mes.yaml'))
    defaults.push(join(dsh, 'link', 'DSH-ZR-WorkBuddy', 'apps', 'zr-workbuddy', 'engine', 'config', 'config.yaml'))
  }
  defaults.push(join(home, 'ai_projects', 'DSH-ZR-WorkBuddy', 'apps', 'zr-workbuddy', 'engine', 'config', 'config.yaml'))
  if (appData) {
    defaults.push(join(appData, 'zr-workbuddy-desktop', 'persist', 'config.yaml'))
    defaults.push(
      join(appData, 'zr-workbuddy-desktop', 'runtime-app', 'apps', 'zr-workbuddy', 'engine', 'config', 'config.yaml'),
    )
  }
  if (localApp) {
    defaults.push(join(localApp, 'zr-workbuddy-desktop', 'persist', 'config.yaml'))
  }

  const out: string[] = []
  const seen = new Set<string>()
  for (const p of explicit ? [explicit, ...defaults] : defaults) {
    if (!p) continue
    const key = pathKey(p)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(p)
  }
  return out
}

function readYamlFile(path: string): string | null {
  if (!existsSync(path)) return null
  try {
    return normalizeYamlNewlines(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

export function readWorkbuddyLlm(): WorkbuddyLlmCreds {
  const empty: WorkbuddyLlmCreds = { baseUrl: '', apiKey: '', model: '' }
  for (const path of workbuddyConfigCandidates()) {
    const yaml = readYamlFile(path)
    if (!yaml) continue
    const llm = parseDeepseekLlm(yaml)
    if (llm.baseUrl && llm.apiKey) {
      return {
        baseUrl: llm.baseUrl,
        apiKey: llm.apiKey,
        model: llm.model || 'deepseek-chat',
      }
    }
  }
  return empty
}

/** 鼎泰 AI 诊断服务：yaml `dingtai_ai.*`，缺省用现场默认地址 */
export function readWorkbuddyDingtaiAi(): WorkbuddyDingtaiAiCreds {
  for (const path of workbuddyConfigCandidates()) {
    const yaml = readYamlFile(path)
    if (!yaml) continue
    const sec = parseSectionFlat(yaml, 'dingtai_ai')
    const baseUrl = (sec.base_url || '').replace(/\/+$/, '')
    if (!baseUrl) continue
    return { baseUrl, token: sec.token || '' }
  }
  return { baseUrl: DEFAULT_DINGTAI_AI_BASE, token: '' }
}

/** 真采集 API（可选）；优先于 mes.* */
export function readWorkbuddyDeviceAssist(): WorkbuddyDeviceAssistCreds {
  const empty: WorkbuddyDeviceAssistCreds = { baseUrl: '', token: '' }
  for (const path of workbuddyConfigCandidates()) {
    const yaml = readYamlFile(path)
    if (!yaml) continue
    const sec = parseSectionFlat(yaml, 'device_assist')
    const baseUrl = (sec.base_url || '').replace(/\/+$/, '')
    if (!baseUrl) continue
    return { baseUrl, token: sec.token || '' }
  }
  return empty
}

/**
 * 鼎泰 MES：只读 mes.*（本插件仅服务鼎泰）。
 * 优先 ~/.dsh/workbuddy-mes.yaml（系统设置「设备MES」落盘）。
 * base_url 锚定整段，禁止跨文件拼凭证。
 */
export function readWorkbuddyMes(): WorkbuddyMesCreds {
  const empty: WorkbuddyMesCreds = {
    baseUrl: '',
    username: '',
    password: '',
    token: '',
    enterpriseCode: '',
    instanceId: '',
  }
  for (const path of workbuddyConfigCandidates()) {
    const yaml = readYamlFile(path)
    if (!yaml) continue
    const mes = parseSectionFlat(yaml, 'mes')
    const baseUrl = (mes.base_url || '').replace(/\/+$/, '')
    if (!baseUrl) continue
    return {
      baseUrl,
      username: mes.username || '',
      password: mes.password || '',
      token: mes.token || '',
      enterpriseCode: mes.enterprise_code || '',
      instanceId: mes.instance_id || '',
    }
  }
  return empty
}

export function publicDeviceSourceHint(): {
  configured: boolean
  baseUrl: string
  mesConfigured: boolean
  mesBaseUrl: string
  collectConfigured: boolean
} {
  const collect = readWorkbuddyDeviceAssist()
  const mes = readWorkbuddyMes()
  return {
    configured: Boolean(collect.baseUrl || mes.baseUrl),
    baseUrl: collect.baseUrl || mes.baseUrl,
    mesConfigured: Boolean(mes.baseUrl),
    mesBaseUrl: mes.baseUrl,
    collectConfigured: Boolean(collect.baseUrl),
  }
}
