/**
 * 鼎泰 MES 只读适配（与设备分析同一系统配置 mes.*）。
 * 登录：/api/SYS/User/userLogin；联机 OEE/稼动：GetDeviceStatusBySp3?type=MONITOR。
 * 禁止写回；工单/日产出等中软风格路径不在此协议内。
 */
import { createHash } from 'node:crypto'
import type { MesKind, QueryResult } from '../types.js'

const LOGIN_PATH = '/api/SYS/User/userLogin'

export type DingtaiCred = {
  baseUrl: string
  username: string
  password: string
  token: string
  enterpriseCode: string
  instanceId: string
}

type Session = DingtaiCred & { at: number; sessionToken: string }
type Json = Record<string, unknown>

let sessionCache: Session | null = null

export function clearDingtaiSessionCache(): void {
  sessionCache = null
}

function asRecord(v: unknown): Json {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {}
}

function str(v: unknown): string {
  return String(v ?? '').trim()
}

function dingtaiPasswordCipher(plain: string): string {
  return createHash('md5').update(String(plain || ''), 'utf8').digest('hex').slice(8, 24)
}

function dingtaiOk(body: unknown): boolean {
  const root = asRecord(body)
  const data = asRecord(root.data)
  if (typeof data.Success === 'boolean') return data.Success
  if (typeof root.Success === 'boolean') return root.Success
  return root.success === true || root.code === 200
}

function asMesItems(body: unknown): Json[] {
  const root = asRecord(body)
  const data = asRecord(root.data)
  const datas = data.Datas ?? data.Data ?? root.Datas ?? root.items ?? root
  if (Array.isArray(datas)) {
    return datas.filter((x) => x && typeof x === 'object') as Json[]
  }
  return []
}

/** COEE 可能是 0–1 或 0–100 → 统一成百分数 0–100 */
export function oeePct(raw: unknown): number {
  const n = Number(raw)
  if (!Number.isFinite(n) || n < 0) return 0
  if (n <= 1) return Math.round(n * 10000) / 100
  return Math.round(Math.min(100, n) * 100) / 100
}

function assertSafeBase(baseUrl: string): string {
  const raw = String(baseUrl || '').trim().replace(/\/+$/, '')
  if (!raw) throw dingtaiError('connector_unconfigured', '未配置 MES 地址')
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    throw dingtaiError('connector_unconfigured', 'MES 地址非法')
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw dingtaiError('connector_unconfigured', 'MES 地址仅支持 http/https')
  }
  if (u.username || u.password) {
    throw dingtaiError('connector_unconfigured', 'MES 地址禁止携带账号密码')
  }
  return `${u.protocol}//${u.host}${u.pathname}`.replace(/\/+$/, '')
}

function assertSafePath(path: string): string {
  const raw = String(path || '').trim()
  if (!raw.startsWith('/') || raw.startsWith('//') || raw.includes('://') || raw.includes('..')) {
    throw dingtaiError('mes_failed', 'MES 路径非法')
  }
  return raw
}

function dingtaiError(code: string, message: string): Error {
  const err = new Error(message)
  ;(err as Error & { code?: string }).code = code
  return err
}

function pickHeaderToken(headers: Headers): string {
  for (const k of ['token', 'Token', 'authorization', 'Authorization']) {
    const v = headers.get(k)
    if (!v) continue
    const s = v.replace(/^Bearer\s+/i, '').trim()
    if (s) return s
  }
  return ''
}

function cookieHeader(session: Session): string {
  const username = session.username || 'token'
  const instanceId = session.instanceId || '1000800'
  return `currentusername$$${username}_-enterprisecode$$0_-OrgCode$$0_-instanceid$$${instanceId}`
}

export type DingtaiRequest = (
  url: string,
  init?: RequestInit,
) => Promise<{ status: number; body: unknown; headers: Headers }>

async function defaultRequest(url: string, init?: RequestInit): Promise<{ status: number; body: unknown; headers: Headers }> {
  const res = await fetch(url, {
    ...init,
    signal: init?.signal ?? AbortSignal.timeout(20000),
  })
  const text = await res.text()
  let body: unknown = {}
  if (text) {
    try {
      body = JSON.parse(text)
    } catch {
      body = { raw: text.slice(0, 200) }
    }
  }
  return { status: res.status, body, headers: res.headers }
}

async function mesLogin(cred: DingtaiCred, request: DingtaiRequest): Promise<Session> {
  const base = assertSafeBase(cred.baseUrl)
  if (cred.token.trim()) {
    const session: Session = {
      ...cred,
      baseUrl: base,
      sessionToken: cred.token.trim(),
      at: Date.now(),
    }
    sessionCache = session
    return session
  }
  if (
    sessionCache &&
    sessionCache.baseUrl === base &&
    sessionCache.username === cred.username &&
    Date.now() - sessionCache.at < 25 * 60_000
  ) {
    return sessionCache
  }
  if (!cred.username || !cred.password) {
    throw dingtaiError(
      'connector_unconfigured',
      '未配置 MES 账号。请到「系统设置 → 设备MES」填写用户名/密码或 token',
    )
  }
  const enterprise = cred.enterpriseCode.trim() || '100'
  const { status, body, headers } = await request(`${base}${LOGIN_PATH}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      Enterprise: enterprise,
      UserName: cred.username,
      Password: dingtaiPasswordCipher(cred.password),
      LoginType: '',
      Code: '',
    }),
    signal: AbortSignal.timeout(20000),
  })
  if (status !== 200) {
    throw dingtaiError('connect_failed', `鼎泰 MES 登录失败(HTTP ${status})`)
  }
  if (!dingtaiOk(body)) {
    const data = asRecord(asRecord(body).data)
    throw dingtaiError(
      'connect_failed',
      `鼎泰 MES 登录失败：${String(data.Content || data.msg || 'Success=false')}`,
    )
  }
  const tok = pickHeaderToken(headers)
  if (!tok) {
    throw dingtaiError('connect_failed', '鼎泰 MES 登录响应头缺少 token')
  }
  const datas = asRecord(asRecord(asRecord(body).data).Datas)
  const instanceId =
    String(datas.CINSTANCE_ID || cred.instanceId || '1000800').trim() || '1000800'
  const session: Session = {
    ...cred,
    baseUrl: base,
    enterpriseCode: enterprise,
    instanceId,
    sessionToken: tok,
    at: Date.now(),
  }
  sessionCache = session
  return session
}

async function mesGet(
  session: Session,
  path: string,
  request: DingtaiRequest,
): Promise<unknown> {
  const safe = assertSafePath(path)
  // MONITOR 等取数一律 GET；唯一允许的 POST 是登录（mesLogin）。
  const url = `${session.baseUrl}${safe}`
  const doGet = async (token: string) =>
    request(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        token,
        Cookie: cookieHeader({ ...session, sessionToken: token }),
      },
      signal: AbortSignal.timeout(20000),
    })
  const { status, body } = await doGet(session.sessionToken)
  if (status === 401) {
    clearDingtaiSessionCache()
    throw dingtaiError('connect_failed', '鼎泰 MES 鉴权失效，请重试')
  }
  if (status !== 200) {
    throw dingtaiError('mes_failed', `鼎泰 MES GET 失败(HTTP ${status})`)
  }
  if (!dingtaiOk(body)) {
    const data = asRecord(asRecord(body).data)
    throw dingtaiError(
      'mes_failed',
      `鼎泰 MES 返回失败：${String(data.Content || data.msg || 'Success=false')}`,
    )
  }
  return body
}

type MonitorDevice = {
  equipment_code: string
  equipment_name: string
  /** 展示名（车间中文等） */
  workshop: string
  /** 稳定分区：CX / ZK */
  workshop_code: string
  status: string
  oee_pct: number
}

const BOTTOM_PER_WS = 10

function isRunningStatus(status: string): boolean {
  return /工作|运行|Run/i.test(status)
}

function isAlarmStatus(status: string): boolean {
  return /报警|Alarm/i.test(status)
}

async function fetchMonitorDevices(
  session: Session,
  request: DingtaiRequest,
): Promise<MonitorDevice[]> {
  const workshops = ['CX', 'ZK']
  const byCode = new Map<string, MonitorDevice>()
  for (const wn of workshops) {
    const path =
      `/api/cnc/Report/GetDeviceStatusBySp3?type=MONITOR&condition=` +
      encodeURIComponent(`PI:1;PS:1000;WN:${wn}`)
    const body = await mesGet(session, path, request)
    for (const row of asMesItems(body)) {
      const code = str(row.CEQUIPMENT_CODE)
      if (!code) continue
      byCode.set(code, {
        equipment_code: code,
        equipment_name: str(row.CEQUIPMENT_NAME) || code,
        workshop: str(row.CWC_NAME) || str(row.CDEPT_NAME) || wn,
        workshop_code: wn,
        status: str(row.CREAL_STATUS) || '未知',
        oee_pct: oeePct(row.COEE),
      })
    }
  }
  return [...byCode.values()]
}

/** 技能友好快照：统一厂均 + 各车间 OEE 末档 + 报警清单（避免截高 OEE、口径打架）。 */
export function buildMonitorSnapshot(devices: MonitorDevice[]): Record<string, unknown> {
  const oeeSum = devices.reduce((a, d) => a + d.oee_pct, 0)
  const plantOee = Math.round((oeeSum / devices.length) * 100) / 100
  const running = devices.filter((d) => isRunningStatus(d.status)).length
  const ratesNote =
    '鼎泰联机 MONITOR 仅提供综合 COEE，无独立可用率/性能率/质量率字段；不可硬拆三率。'
  const plantRule =
    'plant_oee / oee = 全部联机设备 COEE 算术平均（同一快照唯一厂均）。禁止与设备问数或其他插件数字混算或并列成「三套厂均」。'

  const byWs = new Map<
    string,
    { label: string; sum: number; n: number; running: number; list: MonitorDevice[] }
  >()
  for (const d of devices) {
    const code = d.workshop_code || 'NA'
    const cur = byWs.get(code) || {
      label: d.workshop || code,
      sum: 0,
      n: 0,
      running: 0,
      list: [] as MonitorDevice[],
    }
    cur.sum += d.oee_pct
    cur.n += 1
    if (isRunningStatus(d.status)) cur.running += 1
    cur.list.push(d)
    if (d.workshop) cur.label = d.workshop
    byWs.set(code, cur)
  }

  const points = [...byWs.entries()]
    .map(([wsCode, v]) => ({
      time: wsCode,
      workshop_code: wsCode,
      workshop: v.label,
      value: Math.round((v.sum / v.n) * 100) / 100,
      device_count: v.n,
      running_count: v.running,
      non_running_count: v.n - v.running,
    }))
    .sort((a, b) => a.value - b.value)

  const bottom_by_workshop: Record<string, unknown[]> = {}
  for (const [wsCode, v] of byWs.entries()) {
    bottom_by_workshop[wsCode] = v.list
      .slice()
      .sort((a, b) => a.oee_pct - b.oee_pct || a.equipment_code.localeCompare(b.equipment_code))
      .slice(0, BOTTOM_PER_WS)
      .map((d) => ({
        equipment_code: d.equipment_code,
        equipment_name: d.equipment_name,
        workshop: d.workshop,
        workshop_code: d.workshop_code,
        status: d.status,
        oee_pct: d.oee_pct,
      }))
  }

  const alarms = devices
    .filter((d) => isAlarmStatus(d.status))
    .slice()
    .sort((a, b) => a.oee_pct - b.oee_pct)
    .map((d) => ({
      equipment_code: d.equipment_code,
      equipment_name: d.equipment_name,
      workshop_code: d.workshop_code,
      status: d.status,
      oee_pct: d.oee_pct,
    }))

  // non_running 最多 15：避免 clip 时误伤 alarms；完整非运行台数看 non_running_count
  const non_running = devices
    .filter((d) => !isRunningStatus(d.status))
    .slice()
    .sort((a, b) => a.oee_pct - b.oee_pct)
    .slice(0, 15)
    .map((d) => ({
      equipment_code: d.equipment_code,
      equipment_name: d.equipment_name,
      workshop_code: d.workshop_code,
      status: d.status,
      oee_pct: d.oee_pct,
    }))

  return {
    protocol: 'dingtai',
    period: 'snapshot',
    source_api: 'GetDeviceStatusBySp3?type=MONITOR',
    oee: plantOee,
    plant_oee: plantOee,
    plant_oee_rule: plantRule,
    availability: null,
    performance: null,
    quality: null,
    rates_note: ratesNote,
    device_count: devices.length,
    running_count: running,
    non_running_count: devices.length - running,
    alarm_count: alarms.length,
    points,
    bottom_by_workshop,
    alarms,
    non_running,
    devices_note:
      `已按车间给出 OEE 最低各至多 ${BOTTOM_PER_WS} 台（bottom_by_workshop）及全量 alarms（${alarms.length} 台）；` +
      '厂均只认 plant_oee；勿引入设备问数另一套厂均。',
  }
}

const UNSUPPORTED: Partial<Record<MesKind, string>> = {
  work_order: '工单明细',
  wip: '在制工单',
  yield: '良率 KPI',
  scrap: '报废/缺陷',
  inventory: '物料库存',
  output: '日产出报表',
}

/** 测通：只做鼎泰登录（凭证来自系统配置），不拉 MONITOR。 */
export async function probeDingtaiMes(
  cred: DingtaiCred,
  opts?: { request?: DingtaiRequest },
): Promise<QueryResult> {
  if (!cred.baseUrl.trim()) {
    return {
      ok: false,
      source: 'none',
      code: 'connector_unconfigured',
      detail: '未配置 MES。请到「系统设置 → 设备MES」填写访问地址',
    }
  }
  const request = opts?.request || defaultRequest
  try {
    const session = await mesLogin(cred, request)
    return {
      ok: true,
      source: 'http',
      detail: `已登录鼎泰 MES（${session.baseUrl}；凭证来自系统设置·设备MES）`,
    }
  } catch (e) {
    const err = e as Error & { code?: string }
    return {
      ok: false,
      source: 'http',
      code: err.code || 'connect_failed',
      detail: err.message || '鼎泰 MES 登录失败',
    }
  }
}

/**
 * 用系统配置的鼎泰 MES 取数。
 * oee / capacity ← MONITOR；其余 kind 明确不支持（避免再打中软风格路径超时）。
 */
export async function queryDingtaiMes(
  cred: DingtaiCred,
  kind: MesKind,
  opts?: { request?: DingtaiRequest },
): Promise<QueryResult> {
  const unsupported = UNSUPPORTED[kind]
  if (unsupported) {
    return {
      ok: false,
      source: 'http',
      code: 'kind_unsupported',
      detail:
        `鼎泰 MES 暂不提供「${unsupported}」接口（kind=${kind}）。` +
        `稼动/OEE 请用 capacity、oee；工单产出类请接对应 MES 或改用设备分析问数。`,
    }
  }
  if (kind !== 'oee' && kind !== 'capacity') {
    return {
      ok: false,
      source: 'none',
      code: 'invalid_kind',
      detail: `鼎泰适配暂不支持 kind=${kind}`,
    }
  }

  const request = opts?.request || defaultRequest
  try {
    const session = await mesLogin(cred, request)
    const devices = await fetchMonitorDevices(session, request)
    if (!devices.length) {
      return {
        ok: false,
        source: 'http',
        code: 'mes_failed',
        detail: '鼎泰 MONITOR 未返回联机设备（CX/ZK 为空）',
      }
    }
    const data = buildMonitorSnapshot(devices)
    const plantOee = Number(data.plant_oee)
    const n = Number(data.device_count)
    // oee / capacity 同一快照结构，避免两次调用口径打架或截成高 OEE 列表
    return {
      ok: true,
      source: 'http',
      detail:
        kind === 'oee'
          ? `鼎泰 MONITOR 快照：联机 ${n} 台，厂均 OEE ${plantOee}%（唯一口径）`
          : `鼎泰 MONITOR 快照：车间稼动 ${Array.isArray(data.points) ? data.points.length : 0} 组，厂均 ${plantOee}%`,
      data,
    }
  } catch (e) {
    const err = e as Error & { code?: string }
    return {
      ok: false,
      source: 'http',
      code: err.code || 'mes_failed',
      detail: err.message || '鼎泰 MES 取数失败',
    }
  }
}
