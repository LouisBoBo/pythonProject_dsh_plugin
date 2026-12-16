/**
 * 今日必断：三源合成（高危矩阵 / 预测立即窗 / 待研判开修），按机去重封顶。
 * 纯函数；失败不得拖垮总览。禁止无开修单进根因。
 */
import type { DeviceRecord, HealthSnapshot, MustDecideItem, PdmScheduleItem } from './types.js'

export type MustDecideDevice = DeviceRecord & { health: HealthSnapshot }

export type MustDecideInput = {
  devices: MustDecideDevice[]
  /** windowDays===0 的预测条目（可空） */
  pdmImmediate?: PdmScheduleItem[]
  limit?: number
}

type Acc = {
  deviceId: string
  name: string
  sources: Set<'matrix' | 'pdm' | 'rca'>
  whyParts: string[]
  downtimeRisk: number
  pdmWindowDays: number
  openRepairTicketId: string | null
  pdmItemId: string | null
  score: number
}

function isMatrixHot(d: MustDecideDevice): boolean {
  const ht = d.health || ({} as HealthSnapshot)
  return (
    !d.online ||
    ht.level === 'offline' ||
    (ht.criticalAlarms || 0) > 0 ||
    ht.pdmWindowDays === 0
  )
}

function ensure(map: Map<string, Acc>, deviceId: string, name: string, d?: MustDecideDevice): Acc {
  let row = map.get(deviceId)
  if (!row) {
    row = {
      deviceId,
      name: name || deviceId,
      sources: new Set(),
      whyParts: [],
      downtimeRisk: d?.health?.downtimeRisk || 0,
      pdmWindowDays: d?.health?.pdmWindowDays ?? 99,
      openRepairTicketId: null,
      pdmItemId: null,
      score: 0,
    }
    map.set(deviceId, row)
  } else if (name && row.name === row.deviceId) {
    row.name = name
  }
  if (d) {
    row.downtimeRisk = Math.max(row.downtimeRisk, d.health.downtimeRisk || 0)
    row.pdmWindowDays = Math.min(row.pdmWindowDays, d.health.pdmWindowDays ?? 99)
  }
  return row
}

function pushWhy(row: Acc, line: string): void {
  const s = String(line || '').trim()
  if (!s) return
  if (row.whyParts.includes(s)) return
  if (row.whyParts.length >= 3) return
  row.whyParts.push(s)
}

function buildAsk(row: Acc): string {
  if (row.sources.has('rca') && row.openRepairTicketId) {
    return `「${row.name}」有开修单，要不要现在进根因研判？`
  }
  if (row.sources.has('rca')) {
    return `「${row.name}」有严重维修未闭环，要不要去根因页核对工单？`
  }
  if (row.sources.has('matrix') && (row.pdmWindowDays === 0 || row.downtimeRisk >= 70)) {
    return `「${row.name}」要不要马上派人核对联机/报修？`
  }
  if (row.sources.has('pdm')) {
    return `「${row.name}」预测窗已到立即，要不要本班排进保养/点检？`
  }
  return `「${row.name}」要不要本班先拍板处置？`
}

function buildAction(row: Acc): string {
  if (row.sources.has('rca') && row.openRepairTicketId) return '打开根因研判（带开修单）'
  if (row.sources.has('rca')) return '打开根因研判列表'
  if (row.sources.has('pdm')) return '打开预测性维护排程'
  return '查看设备画像'
}

function buildGoto(row: Acc): MustDecideItem['goto'] {
  if (row.sources.has('rca') && row.openRepairTicketId) return 'rca'
  if (row.sources.has('rca')) return 'plan'
  if (row.sources.has('pdm')) return 'reports'
  return 'peek'
}

function buildIfIgnore(row: Acc): string {
  if (row.sources.has('rca')) return '修单拖着，非计划停机时长容易继续堆。'
  if (row.pdmWindowDays === 0 || row.downtimeRisk >= 70) {
    return '很容易突然停机，耽误本班产量和交期。'
  }
  return '拖过本班，小窗口容易变成逾期或突发停机。'
}

/**
 * 三源合成今日必断表。同机多源合并；无开修单不得 goto=rca。
 */
export function buildMustDecideToday(input: MustDecideInput): MustDecideItem[] {
  const limit = Math.min(8, Math.max(1, Math.round(input.limit || 6) || 6))
  const devices = Array.isArray(input.devices) ? input.devices : []
  const pdmImmediate = Array.isArray(input.pdmImmediate) ? input.pdmImmediate : []
  const byId = new Map(devices.map((d) => [d.id, d]))
  const byCode = new Map<string, MustDecideDevice>()
  for (const d of devices) {
    const code = String(d.assetCode || d.mesCode || '').trim()
    if (code) byCode.set(code, d)
  }

  const map = new Map<string, Acc>()

  // ① 高危矩阵（离线 / 严重未闭环 / 立即窗）
  for (const d of devices) {
    if (!isMatrixHot(d)) continue
    const row = ensure(map, d.id, d.name, d)
    row.sources.add('matrix')
    row.score += 80
    if (!d.online || d.health.level === 'offline') {
      row.score += 25
      pushWhy(row, '台账离线/停机')
    }
    if ((d.health.criticalAlarms || 0) > 0) {
      row.sources.add('rca')
      row.score += 40
      pushWhy(row, `严重维修未闭环 ${d.health.criticalAlarms} 条`)
    }
    if (d.health.pdmWindowDays === 0) {
      row.sources.add('pdm')
      row.score += 20
      pushWhy(row, '维护窗已到立即')
    }
    if (d.health.leaderHint) pushWhy(row, d.health.leaderHint)
  }

  // ② 预测立即窗（同源 schedule；有开修单才可挂 rca）
  for (const it of pdmImmediate) {
    if (!it || it.windowDays !== 0) continue
    const code = String(it.equipmentCode || '').trim()
    const linked = (it.deviceId && byId.get(it.deviceId)) || (code ? byCode.get(code) : undefined)
    const deviceId = linked?.id || it.deviceId || (code ? `pdm-${code}` : '')
    if (!deviceId) continue
    const row = ensure(map, deviceId, linked?.name || it.equipmentName || code, linked)
    row.sources.add('pdm')
    row.score += 60
    row.pdmWindowDays = 0
    if (!row.pdmItemId) row.pdmItemId = it.id || null
    const kindZh =
      it.kind === 'maintain' ? '保养' : it.kind === 'inspect' ? '点检' : '维修风险'
    pushWhy(row, `预测立即窗·${kindZh}${it.reasonSummary ? '：' + it.reasonSummary : ''}`)
    if (it.openRepairTicketId) {
      row.sources.add('rca')
      row.openRepairTicketId = it.openRepairTicketId
      row.score += 50
      pushWhy(row, `开修单 ${it.openRepairTicketId}`)
    }
  }

  const ranked = Array.from(map.values())
    .map((row) => {
      row.score += Math.min(30, Math.round((row.downtimeRisk || 0) / 4))
      return row
    })
    .sort((a, b) => b.score - a.score || b.downtimeRisk - a.downtimeRisk)
    .slice(0, limit)

  return ranked.map((row, i) => {
    const sources = Array.from(row.sources)
    // 硬门禁：goto=rca 必须有开修单
    let goto = buildGoto(row)
    if (goto === 'rca' && !row.openRepairTicketId) goto = 'plan'
    return {
      rank: i + 1,
      deviceId: row.deviceId,
      name: row.name,
      sources,
      ask: buildAsk(row),
      why: row.whyParts.join('；') || '综合高危与近窗证据',
      ifIgnore: buildIfIgnore(row),
      action: buildAction(row),
      goto,
      openRepairTicketId: row.openRepairTicketId,
      pdmItemId: row.pdmItemId,
      downtimeRisk: row.downtimeRisk,
      pdmWindowDays: row.pdmWindowDays,
    }
  })
}
