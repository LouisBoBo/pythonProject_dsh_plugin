/**
 * 鼎泰 MES 只读 HTTP（本插件仅服务龙南鼎泰）。
 *
 * ## 硬规则
 * - 对鼎泰业务数据 **只有读权限，没有写权限**
 * - GET/HEAD：业务查询
 * - POST 白名单（语义均为读/鉴权，禁止工单写回）：
 *   - `/api/SYS/User/userLogin` 换 Token
 *   - `/api/md/form/Info`、`/api/md/formdata/Page` 表单元数据/分页查询
 *   - `/api/MD/ReportDesigner/Detail|Page` 报表查询
 * - 禁止 PUT/PATCH/DELETE 及白名单外一切 POST
 */
import { createHash } from 'node:crypto'
import { assertOutboundHttpBase } from '../util.js'
import type { WorkbuddyMesCreds } from '../workbuddy_config.js'

/** 对外声明：MES 对接永久只读 */
export const MES_READ_ONLY = true as const

const MES_LOGIN_PATH = '/api/SYS/User/userLogin'

/** 允许的查询类 POST（只读语义） */
const READ_POST_WHITELIST = new Set([
  MES_LOGIN_PATH,
  '/api/md/form/Info',
  '/api/md/formdata/Page',
  '/api/MD/ReportDesigner/Detail',
  '/api/MD/ReportDesigner/Page',
])

export class MesHttpError extends Error {
  readonly status: number
  readonly path: string
  readonly code: 'not_configured' | 'api_error' | 'auth_error' | 'write_forbidden'
  constructor(
    code: MesHttpError['code'],
    status: number,
    path: string,
    message: string,
  ) {
    super(message)
    this.name = 'MesHttpError'
    this.code = code
    this.status = status
    this.path = path
  }
}

/**
 * 方法门禁：写操作一律拒绝。
 * 抓包适配新路径时：业务写接口不得加入白名单。
 */
export function assertMesHttpAllowed(method: string, path: string): void {
  const m = String(method || 'GET').toUpperCase()
  const pathOnly = String(path || '').split('?')[0] || '/'
  if (m === 'GET' || m === 'HEAD') return
  if (m === 'POST' && READ_POST_WHITELIST.has(pathOnly)) return
  throw new MesHttpError(
    'write_forbidden',
    0,
    pathOnly.slice(0, 80),
    `MES 只读硬规则：禁止 ${m} ${pathOnly}（仅允许 GET/HEAD 与只读白名单 POST）`,
  )
}

/** 鼎泰前端登录密文：MD5(utf8).hex 取 [8,24) */
export function dingtaiPasswordCipher(plain: string): string {
  return createHash('md5').update(String(plain || ''), 'utf8').digest('hex').slice(8, 24)
}

type Json = Record<string, unknown>

function asRecord(v: unknown): Json {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {}
}

export function asMesRecord(v: unknown): Json {
  return asRecord(v)
}

/** 鼎泰壳：优先 data.Datas / data.Data */
export function asMesItems(body: unknown): Json[] {
  const root = asRecord(body)
  const data = asRecord(root.data)
  const datas = data.Datas ?? data.Data ?? root.Datas ?? root.items ?? root
  if (Array.isArray(datas)) {
    return datas.filter((x) => x && typeof x === 'object') as Json[]
  }
  return []
}

export function dingtaiOk(body: unknown): boolean {
  const root = asRecord(body)
  const data = asRecord(root.data)
  if (typeof data.Success === 'boolean') return data.Success
  if (typeof root.Success === 'boolean') return root.Success
  return root.success === true || root.code === 200
}

export function dingtaiTotal(body: unknown): number {
  const root = asRecord(body)
  const data = asRecord(root.data)
  const t = Number(data.TotalRows ?? root.TotalRows ?? 0)
  return Number.isFinite(t) ? t : 0
}

function assertSafePath(path: string): string {
  const raw = String(path || '').trim()
  if (!raw.startsWith('/') || raw.startsWith('//') || raw.includes('://') || raw.includes('..') || raw.includes('\\')) {
    throw new MesHttpError('api_error', 0, raw.slice(0, 80), 'MES 路径非法')
  }
  return raw
}

function originOf(baseUrl: string): string {
  try {
    return assertOutboundHttpBase(baseUrl, 'mes.base_url')
  } catch (e) {
    throw new MesHttpError(
      'not_configured',
      0,
      '/',
      e instanceof Error ? e.message : 'MES 地址非法。请到系统设置 → 设备MES 检查',
    )
  }
}

async function readJson(res: Response): Promise<unknown> {
  const text = await res.text()
  if (!text.trim()) return {}
  try {
    return JSON.parse(text) as unknown
  } catch {
    return { detail: text.slice(0, 200) }
  }
}

type Session = {
  baseUrl: string
  token: string
  username: string
  instanceId: string
  enterpriseCode: string
  at: number
}

let sessionCache: Session | null = null

export function clearMesTokenCache(): void {
  sessionCache = null
}

function buildAccept(username: string, instanceId: string): string {
  return `currentusername$$${username}_-enterprisecode$$0_-OrgCode$$0_-instanceid$$${instanceId}`
}

function authHeaders(session: Session, withJson = false): Record<string, string> {
  const h: Record<string, string> = {
    Authorization: `Bearer ${session.token}`,
    Accept: buildAccept(session.username, session.instanceId),
    language: 'zh',
    instanceid: session.instanceId,
  }
  if (withJson) h['Content-Type'] = 'application/json'
  return h
}

async function request(
  cred: WorkbuddyMesCreds,
  path: string,
  init: RequestInit,
  timeoutMs = 20_000,
): Promise<{ status: number; body: unknown; headers: Headers }> {
  if (!cred.baseUrl) {
    throw new MesHttpError('not_configured', 0, path, '未配置 MES。请到 WorkBuddy「系统配置」填写 mes.base_url')
  }
  const safe = assertSafePath(path)
  assertMesHttpAllowed(String(init.method || 'GET'), safe)
  const url = `${originOf(cred.baseUrl)}${safe}`
  const ac = new AbortController()
  const t = setTimeout(() => ac.abort(), timeoutMs)
  try {
    const res = await fetch(url, { ...init, signal: ac.signal })
    const body = await readJson(res)
    return { status: res.status, body, headers: res.headers }
  } catch (e) {
    if (e instanceof MesHttpError) throw e
    const msg = e instanceof Error ? e.message : String(e)
    throw new MesHttpError('api_error', 0, path, `MES 请求失败：${msg}`)
  } finally {
    clearTimeout(t)
  }
}

function queryString(params?: Record<string, string | number | undefined>): string {
  if (!params) return ''
  const q = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === '') continue
    q.set(k, String(v))
  }
  const s = q.toString()
  return s ? `?${s}` : ''
}

function pickHeaderToken(headers: Headers): string {
  const keys = ['token', 'Token', 'authorization', 'Authorization']
  for (const k of keys) {
    const v = headers.get(k)
    if (!v) continue
    const s = v.replace(/^Bearer\s+/i, '').trim()
    if (s) return s
  }
  return ''
}

export async function mesLogin(cred: WorkbuddyMesCreds): Promise<Session> {
  if (!cred.baseUrl) {
    throw new MesHttpError('not_configured', 0, MES_LOGIN_PATH, '未配置 mes.base_url')
  }
  if (cred.token.trim()) {
    const session: Session = {
      baseUrl: cred.baseUrl,
      token: cred.token.trim(),
      username: cred.username || 'token',
      instanceId: cred.instanceId || '1000800',
      enterpriseCode: cred.enterpriseCode || '100',
      at: Date.now(),
    }
    sessionCache = session
    return session
  }
  if (
    sessionCache &&
    sessionCache.baseUrl === cred.baseUrl &&
    Date.now() - sessionCache.at < 25 * 60_000
  ) {
    return sessionCache
  }
  if (!cred.username || !cred.password) {
    throw new MesHttpError(
      'not_configured',
      0,
      MES_LOGIN_PATH,
      '未配置 MES 账号。请到系统配置填写 mes.username / mes.password，或 mes.token',
    )
  }
  const enterprise = cred.enterpriseCode || '100'
  const { status, body, headers } = await request(cred, MES_LOGIN_PATH, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      Enterprise: enterprise,
      UserName: cred.username,
      Password: dingtaiPasswordCipher(cred.password),
      LoginType: '',
      Code: '',
    }),
  })
  if (status !== 200) {
    throw new MesHttpError('auth_error', status, MES_LOGIN_PATH, `MES 登录失败(HTTP ${status})`)
  }
  if (!dingtaiOk(body)) {
    const data = asRecord(asRecord(body).data)
    throw new MesHttpError(
      'auth_error',
      status,
      MES_LOGIN_PATH,
      `MES 登录失败：${String(data.Content || data.msg || 'Success=false')}`,
    )
  }
  const tok = pickHeaderToken(headers)
  if (!tok) {
    throw new MesHttpError('auth_error', status, MES_LOGIN_PATH, 'MES 登录响应头缺少 token')
  }
  const datas = asRecord(asRecord(asRecord(body).data).Datas)
  const instanceId =
    String(datas.CINSTANCE_ID || cred.instanceId || '1000800').trim() || '1000800'
  const session: Session = {
    baseUrl: cred.baseUrl,
    token: tok,
    username: cred.username,
    instanceId,
    enterpriseCode: enterprise,
    at: Date.now(),
  }
  sessionCache = session
  return session
}

async function withSession(
  cred: WorkbuddyMesCreds,
  run: (session: Session) => Promise<{ status: number; body: unknown }>,
): Promise<unknown> {
  let session = await mesLogin(cred)
  let { status, body } = await run(session)
  if (status === 401 && !cred.token.trim()) {
    clearMesTokenCache()
    session = await mesLogin(cred)
    ;({ status, body } = await run(session))
  }
  if (status === 404) {
    throw new MesHttpError('api_error', 404, '/', `MES 请求失败(HTTP 404)`)
  }
  if (status === 401 || status === 403) {
    throw new MesHttpError('auth_error', status, '/', `MES 鉴权失败(HTTP ${status})`)
  }
  if (status !== 200) {
    throw new MesHttpError('api_error', status, '/', `MES 请求失败(HTTP ${status})`)
  }
  return body
}

export async function mesGet(
  cred: WorkbuddyMesCreds,
  path: string,
  params?: Record<string, string | number | undefined>,
): Promise<unknown> {
  const safe = assertSafePath(path)
  const full = `${safe}${queryString(params)}`
  return withSession(cred, async (session) => {
    const r = await request(cred, full, {
      method: 'GET',
      headers: authHeaders(session),
    })
    return { status: r.status, body: r.body }
  })
}

/** 超时/中断/404 等视为可降级，不拖垮总览 */
function isMesSoftFailure(e: unknown): boolean {
  if (!(e instanceof MesHttpError)) {
    const msg = e instanceof Error ? e.message : String(e)
    return /aborted|timeout|ETIMEDOUT|ECONNRESET|fetch failed|network/i.test(msg)
  }
  if (e.status === 404 || e.status === 405) return true
  return /aborted|timeout|ETIMEDOUT|ECONNRESET|fetch failed|network/i.test(e.message || '')
}

export async function mesGetOptional(
  cred: WorkbuddyMesCreds,
  path: string,
  params?: Record<string, string | number | undefined>,
): Promise<unknown | null> {
  try {
    return await mesGet(cred, path, params)
  } catch (e) {
    if (isMesSoftFailure(e)) return null
    throw e
  }
}

/** 只读查询 POST（须在白名单内） */
export async function mesPostRead(
  cred: WorkbuddyMesCreds,
  path: string,
  body: Record<string, unknown>,
): Promise<unknown> {
  const safe = assertSafePath(path)
  assertMesHttpAllowed('POST', safe)
  return withSession(cred, async (session) => {
    const r = await request(cred, safe, {
      method: 'POST',
      headers: authHeaders(session, true),
      body: JSON.stringify(body),
    })
    return { status: r.status, body: r.body }
  })
}

export async function mesPostReadOptional(
  cred: WorkbuddyMesCreds,
  path: string,
  body: Record<string, unknown>,
): Promise<unknown | null> {
  try {
    return await mesPostRead(cred, path, body)
  } catch (e) {
    if (isMesSoftFailure(e)) return null
    throw e
  }
}
