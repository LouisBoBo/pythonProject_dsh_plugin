/**
 * 鼎泰 MES 连接配置落盘：~/.dsh/workbuddy-mes.yaml 的 mes 段。
 * 供三个共用壳「系统设置 → 设备MES」写入；运行时仍只读此源（及候选 yaml）。
 * 禁止写入插件 config.json；禁止业务写回 MES 系统。
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { assertOutboundHttpBase } from './util.js'
import type { WorkbuddyMesCreds } from './workbuddy_config.js'

const SECRET_MASK = '••••••••'

export type MesConfigPublic = {
  baseUrl: string
  username: string
  /** 已保存则前端显示密文占位，不回传明文 */
  passwordConfigured: boolean
  password: string
  tokenConfigured: boolean
  token: string
  enterpriseCode: string
  instanceId: string
  storePath: string
}

export function mesStorePath(): string {
  const explicit = (process.env.WORKBUDDY_MES_YAML || '').trim()
  if (explicit) return explicit
  return join(homedir(), '.dsh', 'workbuddy-mes.yaml')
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

function parseMesSection(yaml: string): Record<string, string> {
  const text = yaml.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const m = text.match(/^mes:\s*\n((?:[ \t]+.*\n?)*)/m)
  if (!m) return {}
  const out: Record<string, string> = {}
  for (const line of m[1].split('\n')) {
    const kv = line.match(/^[ \t]+([A-Za-z0-9_]+)[ \t]*:[ \t]*(.*)$/)
    if (!kv) continue
    out[kv[1]] = stripScalar(kv[2] || '')
  }
  return out
}

function yamlQuote(v: string): string {
  if (!/[:"'#\\\n\r]/.test(v) && !/^\s|\s$/.test(v)) return v || "''"
  return JSON.stringify(v)
}

function replaceOrInsertMes(yaml: string, mes: Record<string, string>): string {
  const text = (yaml || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const block =
    'mes:\n' +
    `  base_url: ${yamlQuote(mes.base_url || '')}\n` +
    `  username: ${yamlQuote(mes.username || '')}\n` +
    `  password: ${yamlQuote(mes.password || '')}\n` +
    `  token: ${yamlQuote(mes.token || '')}\n` +
    `  enterprise_code: ${yamlQuote(mes.enterprise_code || '')}\n` +
    `  instance_id: ${yamlQuote(mes.instance_id || '')}\n`

  if (/^mes:\s*\n/m.test(text)) {
    return text.replace(/^mes:\s*\n(?:[ \t]+.*\n?)*/m, block + (text.endsWith('\n') ? '' : ''))
  }
  const trimmed = text.trimEnd()
  return (trimmed ? trimmed + '\n\n' : '') + block
}

export function readMesStoreFile(): WorkbuddyMesCreds {
  const path = mesStorePath()
  const empty: WorkbuddyMesCreds = {
    baseUrl: '',
    username: '',
    password: '',
    token: '',
    enterpriseCode: '',
    instanceId: '',
  }
  if (!existsSync(path)) return empty
  try {
    const mes = parseMesSection(readFileSync(path, 'utf8'))
    return {
      baseUrl: (mes.base_url || '').replace(/\/+$/, ''),
      username: mes.username || '',
      password: mes.password || '',
      token: mes.token || '',
      enterpriseCode: mes.enterprise_code || '',
      instanceId: mes.instance_id || '',
    }
  } catch {
    return empty
  }
}

export function publicMesConfig(): MesConfigPublic {
  const c = readMesStoreFile()
  return {
    baseUrl: c.baseUrl,
    username: c.username,
    passwordConfigured: Boolean(c.password),
    password: c.password ? SECRET_MASK : '',
    tokenConfigured: Boolean(c.token),
    token: c.token ? SECRET_MASK : '',
    enterpriseCode: c.enterpriseCode || '100',
    instanceId: c.instanceId,
    storePath: mesStorePath(),
  }
}

function isMasked(v: string): boolean {
  const s = String(v || '').trim()
  return !s || s === SECRET_MASK || /^•+$/.test(s)
}

export function saveMesStore(input: {
  baseUrl?: string
  username?: string
  password?: string
  token?: string
  enterpriseCode?: string
  instanceId?: string
}): MesConfigPublic {
  const path = mesStorePath()
  mkdirSync(dirname(path), { recursive: true })
  const prev = readMesStoreFile()
  const next = {
    base_url: String(input.baseUrl ?? prev.baseUrl ?? '').trim().replace(/\/+$/, ''),
    username: String(input.username ?? prev.username ?? '').trim(),
    password: isMasked(String(input.password ?? ''))
      ? prev.password
      : String(input.password ?? '').trim(),
    token: isMasked(String(input.token ?? '')) ? prev.token : String(input.token ?? '').trim(),
    enterprise_code: String(input.enterpriseCode ?? prev.enterpriseCode ?? '100').trim() || '100',
    instance_id: String(input.instanceId ?? prev.instanceId ?? '').trim(),
  }
  if (!next.base_url) {
    throw new Error('请填写 MES 访问地址 base_url')
  }
  // 保存前校验出站基址（禁 userinfo / 元数据主机）；厂内私网地址仍放行
  next.base_url = assertOutboundHttpBase(next.base_url, 'MES base_url')
  if (!next.token && !(next.username && next.password)) {
    throw new Error('请填写账号密码，或填写 token')
  }

  let existing = ''
  if (existsSync(path)) {
    try {
      existing = readFileSync(path, 'utf8')
    } catch {
      existing = ''
    }
  }
  // 若原文件含其它段（automations/vision），尽量只替换 mes
  const other = existing.replace(/^mes:\s*\n(?:[ \t]+.*\n?)*/m, '').trim()
  const mesOnly = replaceOrInsertMes('', next)
  const out = other ? mesOnly.trimEnd() + '\n\n' + other + '\n' : mesOnly
  writeFileSync(path, out.endsWith('\n') ? out : out + '\n', { encoding: 'utf8', mode: 0o600 })
  try {
    chmodSync(path, 0o600)
  } catch {
    /* ignore */
  }
  return publicMesConfig()
}
