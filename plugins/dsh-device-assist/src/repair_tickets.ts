/**
 * MES 维修工单列表（只读 GetRepairDatas）→ 研判队列 / 相似池
 */
import { asMesItems, dingtaiTotal, MesHttpError, mesGet } from './adapters/mes_http.js'
import type { RepairTicket } from './types.js'
import { shanghaiIso } from './util.js'
import { readWorkbuddyMes } from './workbuddy_config.js'

function str(v: unknown): string {
  return v == null ? '' : String(v).trim()
}

function yn(v: unknown): boolean {
  const s = str(v)
  return s === 'Y' || s === '1' || /是|紧急|影响/.test(s)
}

function shanghaiDayOffset(daysAgo: number): { start: string; end: string } {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  })
  const now = new Date()
  const end = fmt.format(now)
  const startDt = new Date(now.getTime() - Math.max(0, daysAgo) * 86400000)
  const start = fmt.format(startDt)
  return { start: `${start} 00:00:00`, end: `${end} 23:59:59` }
}

function parseRepairId(row: Record<string, unknown>): number {
  const candidates = [row.CID, row.CId, row.Id, row.ID, row.CREPAIR_ID, row.RepairId]
  for (const c of candidates) {
    const n = Number(c)
    if (Number.isFinite(n) && n > 0) return Math.floor(n)
  }
  const code = str(row.CREPAIR_CODE)
  const m = code.match(/(\d{4,})/)
  return m ? Number(m[1]) : 0
}

function isClosed(statusName: string): boolean {
  return /关闭|完成|已完成|CLOSED|DONE|作废|取消/i.test(statusName)
}

/** 待研判队列只认：待派工 + 已派工 + 维修中（与 MES 现场口径对齐） */
export function isQueueStatus(statusName: string): boolean {
  const s = String(statusName || '').trim()
  return /待派工/.test(s) || /已派工/.test(s) || /维修中/.test(s)
}

/** 从行里挑真实故障描述；不含「故障类型」名称本身 */
function pickFaultDesc(row: Record<string, unknown>, faultName: string): string {
  const preferred = [
    'CREPAIR_DESC',
    'CFAULT_DESC',
    'FaultDesc',
    'CPHENOMENON',
    'CFAULT_PHENOMENON',
    'CERROR_PHENOMENON',
    'CAPPLY_DESC',
    'CCONTENT',
    'CREPAIR_CONTENT',
    'CFAULT_CONTENT',
    'CDESC',
    'CDESCRIPTION',
    'CREMARK',
    'Remark',
    '故障描述',
    '故障现象',
    '报修说明',
    '维修说明',
  ]
  for (const k of preferred) {
    const v = str(row[k])
    if (v && v !== faultName && v !== `【${faultName}】`) return v
  }
  // 兜底：扫字段名含 描述/现象/说明/内容（排除纯类型名）
  for (const [k, raw] of Object.entries(row)) {
    if (!/DESC|PHENOM|CONTENT|REMARK|描述|现象|说明|内容/i.test(k)) continue
    if (/ERROR_NAME|STATUS|TYPE|CODE|NAME|日期|DATE|MAN|USER/i.test(k)) continue
    const v = str(raw)
    if (v && v !== faultName && v.length >= 2) return v
  }
  return ''
}

export function mapRepairRow(row: Record<string, unknown>): RepairTicket | null {
  const equipmentCode = str(row.CWC_NO) || str(row.CEQUIPMENT_CODE) || str(row.ENo)
  if (!equipmentCode) return null
  const repairCode = str(row.CREPAIR_CODE) || str(row.CID) || equipmentCode
  const statusName = str(row.CSTATUS_NAME) || str(row.CSTATUS)
  const faultName =
    str(row.CERROR_NAME) || str(row.CCAUSE) || ''
  // 注意：CERROR_DESC 是故障代码库说明，不是本单报修描述，勿当 faultDesc
  const faultDesc = pickFaultDesc(row, faultName)
  const endAt = str(row.CEND_REPAIR_DATE) || null
  return {
    id: `repair-${repairCode}`,
    repairId: parseRepairId(row),
    repairCode,
    equipmentCode,
    equipmentName: str(row.CWC_NAME) || str(row.CEQUIPMENT_NAME) || equipmentCode,
    faultCode: str(row.CERROR_CODE),
    faultName: faultName || '未填故障类型',
    faultDesc,
    status: str(row.CSTATUS),
    statusName: statusName || '未知',
    urgent: yn(row.CIS_URGENT) || /紧急/.test(str(row.CIS_URGENT_ZH)),
    affectProduct: yn(row.CIS_PRODUCT) || /影响/.test(str(row.CIS_PRODUCT_ZH)),
    applyAt: str(row.CAPPLY_DATE) || shanghaiIso(),
    applyBy: str(row.CAPPLY_MAN_NAME) || str(row.CAPPLY_MAN) || '',
    startAt: str(row.CSTART_REPAIR_DATE) || null,
    endAt: endAt || null,
    workshop: str(row.CWORKSHOP_NAME) || str(row.CWORKSHOP) || '',
    // 仅真实描述可研判；【机械故障】一类类型名不算描述
    diagnosable: faultDesc.trim().length >= 4,
  }
}

async function fetchRepairPages(
  days: number,
  pageSize = 100,
  maxPages = 5,
): Promise<RepairTicket[]> {
  const cred = readWorkbuddyMes()
  if (!cred.baseUrl) {
    throw new MesHttpError(
      'not_configured',
      0,
      '/api/eam/Repair/GetRepairDatas',
      '未配置 MES。请到系统设置 → 设备MES 填写',
    )
  }
  const { start, end } = shanghaiDayOffset(days)
  const all: RepairTicket[] = []
  const seen = new Set<string>()
  for (let page = 1; page <= maxPages; page++) {
    const path =
      `/api/eam/Repair/GetRepairDatas?condition=&startTime=${encodeURIComponent(start)}` +
      `&endTime=${encodeURIComponent(end)}&errorCode=&workshop=&Status=` +
      `&pageIndex=${page}&pageSize=${pageSize}`
    const body = await mesGet(cred, path)
    const rows = asMesItems(body)
    if (!rows.length) break
    for (const row of rows) {
      const t = mapRepairRow(row)
      if (!t || seen.has(t.id)) continue
      seen.add(t.id)
      all.push(t)
    }
    if (rows.length < pageSize) break
  }
  return all
}

export type RepairListResult = {
  items: RepairTicket[]
  total: number
  page: number
  pageSize: number
  asOf: string
}

/** 待研判：仅待派工 + 已派工 + 维修中；默认每页 10 条 */
export async function listOpenRepairs(opts?: {
  days?: number
  page?: number
  pageSize?: number
}): Promise<RepairListResult> {
  const pageSize = Math.min(50, Math.max(1, Number(opts?.pageSize) || 10))
  const page = Math.max(1, Number(opts?.page) || 1)
  const days = Math.min(180, Math.max(1, Number(opts?.days) || 30))
  const pool = await fetchRepairPages(days)
  const open = pool
    .filter((t) => !t.endAt && !isClosed(t.statusName) && isQueueStatus(t.statusName))
    .sort((a, b) => {
      if (a.urgent !== b.urgent) return a.urgent ? -1 : 1
      if (a.diagnosable !== b.diagnosable) return a.diagnosable ? -1 : 1
      return String(b.applyAt).localeCompare(String(a.applyAt))
    })
  const total = open.length
  const start = (page - 1) * pageSize
  return {
    items: open.slice(start, start + pageSize),
    total,
    page,
    pageSize,
    asOf: shanghaiIso(),
  }
}

export async function getRepairTicket(id: string): Promise<RepairTicket | null> {
  const key = String(id || '').trim()
  if (!key) return null
  const pool = await fetchRepairPages(180)
  return (
    pool.find((t) => t.id === key || t.repairCode === key || `repair-${t.repairCode}` === key) ||
    null
  )
}

/** 相似检索候选池（含已闭环） */
export async function listRepairPoolForSimilar(days = 180): Promise<RepairTicket[]> {
  return fetchRepairPages(days, 100, 8)
}

/** 预测性维护：近 N 天维修历史池（复发旁证，含已闭环） */
export async function fetchRepairHistoryPool(days = 30): Promise<RepairTicket[]> {
  return fetchRepairPages(Math.min(180, Math.max(1, days)), 100, 5)
}

export type RepairRangeResult = {
  items: RepairTicket[]
  /** 实际取回并去重后的行数 */
  rowsFetched: number
  /** MES 声明的总行数（未知时 0） */
  totalRows: number
  /** 是否因页数/行数上限被截断（截断必须写 gaps） */
  truncated: boolean
  pages: number
}

/**
 * 问数专用：按上海自然日范围只读查询维修单（含首尾），最多 maxPages×pageSize 条。
 * 必须走 mesGet 只读门禁；截断时返回 truncated=true 而非静默少算。
 */
export async function queryRepairTicketsRange(opts: {
  from: string
  to: string
  pageSize?: number
  maxPages?: number
}): Promise<RepairRangeResult> {
  const cred = readWorkbuddyMes()
  if (!cred.baseUrl) {
    throw new MesHttpError(
      'not_configured',
      0,
      '/api/eam/Repair/GetRepairDatas',
      '未配置 MES。请到系统设置 → 设备MES 填写',
    )
  }
  const pageSize = Math.min(100, Math.max(1, Math.floor(Number(opts.pageSize) || 100)))
  const maxPages = Math.min(10, Math.max(1, Math.floor(Number(opts.maxPages) || 3)))
  const start = `${opts.from} 00:00:00`
  const end = `${opts.to} 23:59:59`
  const all: RepairTicket[] = []
  const seen = new Set<string>()
  let rowsFetched = 0
  let totalRows = 0
  let pages = 0
  let truncated = false
  for (let page = 1; page <= maxPages; page++) {
    const path =
      `/api/eam/Repair/GetRepairDatas?condition=&startTime=${encodeURIComponent(start)}` +
      `&endTime=${encodeURIComponent(end)}&errorCode=&workshop=&Status=` +
      `&pageIndex=${page}&pageSize=${pageSize}`
    const body = await mesGet(cred, path)
    pages = page
    const total = dingtaiTotal(body)
    if (total > totalRows) totalRows = total
    const rows = asMesItems(body)
    rowsFetched += rows.length
    for (const row of rows) {
      const t = mapRepairRow(row)
      if (!t || seen.has(t.id)) continue
      seen.add(t.id)
      all.push(t)
    }
    // 本页未满 → 已到末页，停止；截断判定放在循环外，避免「刚好取满上限且总数一致」误报
    if (rows.length < pageSize) break
  }
  if (totalRows > 0) {
    truncated = totalRows > rowsFetched
  } else if (pages >= maxPages && rowsFetched >= pageSize * maxPages) {
    // MES 未声明总数，但已吃满页上限：可能仍有后续页
    truncated = true
  }
  return { items: all, rowsFetched, totalRows, truncated, pages }
}
