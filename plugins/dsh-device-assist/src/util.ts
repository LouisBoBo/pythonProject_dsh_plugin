import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const PLUGIN_VERSION = '0.2.79'
export const DEFAULT_PORT = 18794
export const PRIVATE_DIR_MODE = 0o700
export const PRIVATE_FILE_MODE = 0o600

export function packageRoot(): string {
  return join(dirname(fileURLToPath(import.meta.url)), '..')
}

export function assetsRoot(): string {
  return join(packageRoot(), 'assets')
}

export function asString(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback
}

export function asNumber(v: unknown, fallback: number): number {
  const n = typeof v === 'number' ? v : Number(v)
  return Number.isFinite(n) ? n : fallback
}

export function asBool(v: unknown, fallback = false): boolean {
  if (typeof v === 'boolean') return v
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase()
    if (['1', 'true', 'yes', 'on'].includes(s)) return true
    if (['0', 'false', 'no', 'off'].includes(s)) return false
  }
  if (typeof v === 'number') return v !== 0
  return fallback
}

export function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE })
  try {
    chmodSync(dir, PRIVATE_DIR_MODE)
  } catch {
    /* ignore */
  }
}

export function ensurePrivateFile(path: string): void {
  try {
    chmodSync(path, PRIVATE_FILE_MODE)
  } catch {
    /* ignore */
  }
}

export function writeJsonAtomic(path: string, payload: unknown): void {
  ensurePrivateDir(dirname(path))
  const tmp = `${path}.tmp`
  writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', {
    encoding: 'utf8',
    mode: PRIVATE_FILE_MODE,
  })
  try {
    chmodSync(tmp, PRIVATE_FILE_MODE)
  } catch {
    /* ignore */
  }
  renameSync(tmp, path)
  ensurePrivateFile(path)
}

export function shanghaiIso(d = new Date()): string {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  })
    .format(d)
    .replace(' ', 'T')
}

export function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n))
}

/** 报告/文件名用：仅允许安全字符，否则哈希；禁止 `..` 与绝对路径片段 */
export function safeFileToken(raw: string, maxLen = 120): string {
  const s = String(raw || '').trim()
  if (
    s &&
    !s.includes('..') &&
    !s.includes('/') &&
    !s.includes('\\') &&
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,179}$/.test(s)
  ) {
    return s.slice(0, maxLen)
  }
  return createHash('sha1').update(s || 'empty').digest('hex').slice(0, 16)
}

/** 确认 candidate 落在 root 目录内（resolve 后） */
export function assertPathInside(root: string, candidate: string): string {
  const rootAbs = resolve(root)
  const fileAbs = resolve(candidate)
  const rel = relative(rootAbs, fileAbs)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error('path escapes private root')
  }
  return fileAbs
}

/**
 * 出站 HTTP(S) 基址校验：禁 userinfo / 非 http(s) / 云元数据主机。
 * 厂内私网 MES（10/192.168 等）必须放行。
 */
export function assertOutboundHttpBase(baseUrl: string, label = 'URL'): string {
  const raw = String(baseUrl || '').trim()
  if (!raw) throw new Error(`${label} 为空`)
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    throw new Error(`${label} 非法`)
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error(`${label} 仅支持 http/https`)
  }
  if (u.username || u.password) {
    throw new Error(`${label} 禁止在地址中携带账号密码`)
  }
  const host = (u.hostname || '').replace(/^\[|\]$/g, '').toLowerCase()
  if (!host) throw new Error(`${label} 缺少主机名`)
  // 明确拦截云元数据 / 链路本地常见跳板，避免凭证被拐走
  if (
    host === 'metadata.google.internal' ||
    host === 'metadata' ||
    host === '169.254.169.254' ||
    host.endsWith('.metadata.google.internal')
  ) {
    throw new Error(`${label} 主机不允许`)
  }
  return `${u.protocol}//${u.host}${u.pathname}`.replace(/\/+$/, '')
}
