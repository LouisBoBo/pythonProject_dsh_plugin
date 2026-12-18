/**
 * 只读 WorkBuddy 系统配置里的 MES / LLM 段。不写回、不打印密钥。
 * 对照自动化插件：凭证不进本插件 config.json。
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, normalize, resolve } from 'node:path'

export type WorkbuddyMesCreds = {
  baseUrl: string
  username: string
  password: string
  token: string
  enterpriseCode: string
  instanceId: string
}

export type WorkbuddyLlmCreds = {
  baseUrl: string
  apiKey: string
  model: string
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

/** Windows 下系统配置常为 CRLF；`.` 不匹配 `\r`，段体与 key 行都会解析失败。 */
function normalizeYamlNewlines(yaml: string): string {
  return yaml.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}

function sectionBody(yaml: string, name: string): string {
  const text = normalizeYamlNewlines(yaml)
  const re = new RegExp(`^${name}:\\s*\\n((?:[ \\t]+.*\\n?)*)`, 'm')
  const m = text.match(re)
  return m ? m[1] : ''
}

/**
 * 只解析 section 下第一层 key（相同最小缩进）。
 * 忽略 by_provider 等嵌套子键，避免 ollama/openai_compat 覆盖顶层 deepseek 凭证。
 */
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

/** 兼容旧调用名 */
function parseSection(yaml: string, name: string): Record<string, string> {
  return parseSectionFlat(yaml, name)
}

/** 读取 deepseek.by_provider.<provider> 下的扁平字段 */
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

/** 路径去重 / 同家比较：Windows 忽略盘符大小写与斜杠差异。 */
function pathKey(p: string): string {
  const n = resolve(normalize(p.trim())).replace(/\\/g, '/').replace(/\/+$/, '')
  return process.platform === 'win32' ? n.toLowerCase() : n
}

function samePath(a: string, b: string): boolean {
  return Boolean(a && b && pathKey(a) === pathKey(b))
}

/**
 * WorkBuddy 配置候选。桌面宿主常把 DSH_HOME 指到 Profile（无 link/），
 * 若只认 DSH_HOME 下的路径，会读不到本机已填的 MES，误报 connector_unconfigured。
 * 因此：显式 env → 用户 ~/.dsh 固定位置 → DSH_HOME（若不同）→ APPDATA/LOCALAPPDATA persist。
 */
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
  defaults.push(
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
  defaults.push(join(home, 'Library', 'Application Support', 'zr-workbuddy-desktop', 'persist', 'config.yaml'))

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

function candidates(): string[] {
  return workbuddyConfigCandidates()
}

function readYamlFile(path: string): string | null {
  if (!existsSync(path)) return null
  try {
    return normalizeYamlNewlines(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

/**
 * 按「整段来自同一文件」读取：禁止跨文件拼 base_url + 密钥（否则会把密码打到错误主机）。
 * 多文件只用于找第一份含该段的配置；sidecar 与引擎各管各段（mes / deepseek），不要字段级混拼。
 */
export function readYamlSection(name: string): Record<string, string> {
  for (const path of candidates()) {
    const yaml = readYamlFile(path)
    if (!yaml) continue
    const sec = parseSection(yaml, name)
    if (Object.keys(sec).length) return sec
  }
  return {}
}

export function readWorkbuddyLlm(): WorkbuddyLlmCreds {
  const empty: WorkbuddyLlmCreds = { baseUrl: '', apiKey: '', model: '' }
  for (const path of candidates()) {
    const yaml = readYamlFile(path)
    if (!yaml) continue
    const llm = parseDeepseekLlm(yaml)
    // 必须同文件齐套，禁止 A 的 base_url + B 的 api_key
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

export function readWorkbuddyMes(): WorkbuddyMesCreds {
  const empty: WorkbuddyMesCreds = {
    baseUrl: '',
    username: '',
    password: '',
    token: '',
    enterpriseCode: '',
    instanceId: '',
  }
  for (const path of candidates()) {
    const yaml = readYamlFile(path)
    if (!yaml) continue
    const mes = parseSectionFlat(yaml, 'mes')
    const baseUrl = (mes.base_url || '').replace(/\/+$/, '')
    if (!baseUrl) continue
    // base_url 锚定整段：用户名/密码/token 只认同一文件，避免跨文件拼凭证打到错误 MES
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

export function publicMesSource(): { fromWorkbuddy: boolean; baseUrl: string } {
  const wb = readWorkbuddyMes()
  return { fromWorkbuddy: Boolean(wb.baseUrl), baseUrl: wb.baseUrl }
}
