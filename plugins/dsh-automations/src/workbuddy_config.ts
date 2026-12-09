/**
 * 只读复用 WorkBuddy 系统配置（引擎 config.yaml）。
 * 不写回、不打印密钥。
 * 智谱检索用 vision.*；MES 用 mes.base_url；企微/飞书 App 用 automations.*。
 * 语雀不改 WorkBuddy 仓库文件：凭证只放本机 ~/.zhongruan/automations/credentials/yuque.cookie；
 * 若运行时 yaml 里已有 yuque_* 则顺带读取，禁止手改项目 config.yaml。
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, normalize, resolve } from 'node:path'

export type WorkbuddyCreds = {
  visionApiKey: string
  visionBaseUrl: string
  llmApiKey: string
  llmBaseUrl: string
  llmModel: string
  wecomWebhookKey: string
  wecomPushEnabled: boolean
  wecomDryRun: boolean
  mesBaseUrl: string
  mesAuthType: string
  mesUsername: string
  mesPassword: string
  mesToken: string
  mesEnterpriseCode: string
  mesTimeoutSec: number
  feishuAppId: string
  feishuAppSecret: string
  feishuBitableEnabled: boolean
  feishuBitableDryRun: boolean
  yuqueToken: string
  yuqueCookie: string
  yuqueHost: string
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

/** 只解析 section 第一层 key，避免 by_provider 子键覆盖顶层凭证 */
function parseSection(yaml: string, name: string): Record<string, string> {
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

function parseDeepseekLlm(yaml: string): { api_key: string; base_url: string; model: string } {
  const flat = parseSection(yaml, 'deepseek')
  const provider = (flat.provider || 'deepseek').trim() || 'deepseek'
  const nested = parseByProvider(yaml, 'deepseek', provider)
  return {
    api_key: flat.api_key || nested.api_key || '',
    base_url: flat.base_url || nested.base_url || '',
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
  // 桌面宿主常把 DSH_HOME 指到 Profile；须同时扫用户 ~/.dsh 与 APPDATA/LOCALAPPDATA persist。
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

function readYamlFile(path: string): string | null {
  if (!existsSync(path)) return null
  try {
    return normalizeYamlNewlines(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

function yamlBool(raw: string | undefined, fallback = false): boolean {
  const s = (raw || '').trim().toLowerCase()
  if (!s) return fallback
  if (['1', 'true', 'yes', 'on'].includes(s)) return true
  if (['0', 'false', 'no', 'off'].includes(s)) return false
  return fallback
}

export function readWorkbuddyCreds(): WorkbuddyCreds {
  const empty: WorkbuddyCreds = {
    visionApiKey: '',
    visionBaseUrl: '',
    llmApiKey: '',
    llmBaseUrl: '',
    llmModel: '',
    wecomWebhookKey: '',
    wecomPushEnabled: false,
    wecomDryRun: false,
    mesBaseUrl: '',
    mesAuthType: 'password',
    mesUsername: '',
    mesPassword: '',
    mesToken: '',
    mesEnterpriseCode: '',
    mesTimeoutSec: 30,
    feishuAppId: '',
    feishuAppSecret: '',
    feishuBitableEnabled: false,
    feishuBitableDryRun: false,
    yuqueToken: '',
    yuqueCookie: '',
    yuqueHost: '',
  }
  // 多文件按「段」合并：sidecar 可只带 mes、引擎补 deepseek；
  // 但同一段内 base_url/密钥必须同文件，禁止跨文件拼凭证打到错误主机。
  const merged: WorkbuddyCreds = { ...empty }
  let any = false
  let visionBound = false
  let llmBound = false
  let mesBound = false
  let wecomBound = false
  let feishuBound = false
  let yuqueBound = false
  for (const path of workbuddyConfigCandidates()) {
    const yaml = readYamlFile(path)
    if (!yaml) continue
    const vision = parseSection(yaml, 'vision')
    const llm = parseDeepseekLlm(yaml)
    const auto = parseSection(yaml, 'automations')
    const mes = parseSection(yaml, 'mes')
    const hasLlm = Boolean(llm.api_key || llm.base_url || llm.model)
    if (!Object.keys(vision).length && !hasLlm && !Object.keys(auto).length && !Object.keys(mes).length) {
      continue
    }
    any = true
    if (!visionBound && vision.api_key) {
      merged.visionApiKey = vision.api_key
      merged.visionBaseUrl = (vision.base_url || '').replace(/\/+$/, '')
      visionBound = true
    }
    if (!llmBound && llm.api_key && llm.base_url) {
      merged.llmApiKey = llm.api_key
      merged.llmBaseUrl = llm.base_url.replace(/\/+$/, '')
      merged.llmModel = llm.model || ''
      llmBound = true
    }
    if (!wecomBound && auto.wecom_webhook_key) {
      merged.wecomWebhookKey = auto.wecom_webhook_key
      merged.wecomPushEnabled = yamlBool(auto.wecom_push_enabled, false)
      merged.wecomDryRun = yamlBool(auto.wecom_push_dry_run, false)
      wecomBound = true
    }
    if (!mesBound && mes.base_url) {
      merged.mesBaseUrl = mes.base_url.replace(/\/+$/, '')
      merged.mesAuthType = mes.auth_type || 'password'
      merged.mesUsername = mes.username || ''
      merged.mesPassword = mes.password || ''
      merged.mesToken = mes.token || ''
      merged.mesEnterpriseCode = mes.enterprise_code || ''
      const timeoutRaw = Number(mes.timeout)
      if (Number.isFinite(timeoutRaw) && timeoutRaw > 0) merged.mesTimeoutSec = timeoutRaw
      mesBound = true
    }
    if (!feishuBound && auto.feishu_app_id) {
      merged.feishuAppId = auto.feishu_app_id
      merged.feishuAppSecret = auto.feishu_app_secret || ''
      merged.feishuBitableEnabled = yamlBool(auto.feishu_bitable_enabled, false)
      merged.feishuBitableDryRun = yamlBool(auto.feishu_bitable_dry_run, false)
      feishuBound = true
    }
    if (!yuqueBound && (auto.yuque_token || auto.yuque_cookie)) {
      merged.yuqueToken = auto.yuque_token || ''
      merged.yuqueCookie = auto.yuque_cookie || ''
      merged.yuqueHost = auto.yuque_host || ''
      yuqueBound = true
    }
  }
  return any ? merged : empty
}
