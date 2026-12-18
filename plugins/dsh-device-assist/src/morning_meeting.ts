/**
 * 设备晨会完整包（正本）：车间 OEE + 全量报警 + 今日停机 + 近7天维修 + 必断 Top。
 * 只读；停机补全中标记 provisional，禁止当最终损失账。
 */
import { buildOverview } from './adapters/device_api.js'
import { buildCategoryChartMarkdown } from './ask_chart_mcp.js'
import { runAskPlan } from './ask_narrate.js'
import type { AskAnswer, DataSourceMeta, MustDecideItem, OverviewPayload } from './types.js'
import { shanghaiIso } from './util.js'

export type MorningMeetingPack = {
  ok: true
  brief_version: number
  asOf: string
  source: DataSourceMeta
  plant: {
    device_count: number
    ok: number
    watch: number
    alarm: number
    offline: number
    plant_oee: number | null
  }
  oee: {
    plant_oee: number | null
    by_workshop: Array<{ workshop: string; oee_pct: number }>
    alarms: Array<{
      equipment: string
      name: string
      workshop: string
      status: string
      oee_pct: number
    }>
    alarms_complete: true
    alarm_count: number
    bottom_by_workshop: Record<
      string,
      Array<{ equipment: string; name: string; status: string; oee_pct: number }>
    >
    bottom_note: string
  }
  today_downtime: {
    ok: boolean
    provisional: boolean
    hours_for_decision: boolean
    total_hours: number | null
    top: Array<{ equipment: string; hours: number }>
    asOf: string | null
    calibre: string
    gaps: string[]
    conclusion: string
  }
  repair_7d: {
    ok: boolean
    total_tickets: number | null
    by_workshop: Array<{ workshop: string; value: number }>
    asOf: string | null
    calibre: string
    gaps: string[]
    conclusion: string
  }
  decisions: Array<{
    rank: number
    equipment: string
    name: string
    ask: string
    why: string
    sources: string[]
    /** offline | alarm | downtime | rca | pdm */
    kind: string
  }>
  gaps: string[]
  usage: string
  report_markdown: string
}

type OvDevice = OverviewPayload['devices'][number]
type MorningDecision = MorningMeetingPack['decisions'][number]

function mesCodeOf(d: OvDevice): string {
  const code = String(d.mesCode || d.assetCode || '').trim()
  return code || d.id
}

/** 用于去重/对齐停机榜：ROU046 / 全路径编码 */
function codeKey(raw: string): string {
  const s = String(raw || '').trim()
  const m = s.match(/(?:^|[\/\-])((?:ROU|DRL|SMT|DIP)\d+)\s*$/i) || s.match(/((?:ROU|DRL|SMT|DIP)\d+)/i)
  return (m ? m[1] : s).toUpperCase()
}

function isOfflineDevice(d: OvDevice): boolean {
  const st = String(d.runStatus || '')
  return /离线/.test(st) || !d.online || d.health?.level === 'offline'
}

function isAlarmRun(d: OvDevice): boolean {
  return /报警/.test(String(d.runStatus || ''))
}

function isFormingSide(d: OvDevice): boolean {
  const line = String(d.line || '')
  const code = mesCodeOf(d)
  return /成型|锣/.test(line) || /ROU/i.test(code) || /\bCX\b/i.test(line)
}

function kindZh(kind: string): string {
  if (kind === 'offline') return '离线'
  if (kind === 'alarm') return '报警'
  if (kind === 'downtime') return '停机'
  if (kind === 'rca') return '维修单'
  if (kind === 'pdm') return '点检保养'
  return kind
}

function friendlySourceLabel(label: string): string {
  const s = String(label || '')
    .replace(/系统配置\s*mes\.\*/gi, '')
    .replace(/MONITOR/gi, '')
    .replace(/[（(]\s*只读[^）)]*[）)]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return s ? `${s}（只读）` : '鼎泰设备数据（只读）'
}

function shortEquipLabel(code: string, name?: string): string {
  const n = String(name || '').trim()
  if (n) return n
  const m = String(code).match(/((?:ROU|DRL|SMT|DIP)\d+)/i)
  return m ? m[1].toUpperCase() : codeKey(code)
}

function isAskOk(ans: AskAnswer): boolean {
  return ans && (ans as { ok?: boolean }).ok === true
}

function askRows(ans: AskAnswer): Array<Record<string, unknown>> {
  const rows = (ans as { rows?: unknown }).rows
  return Array.isArray(rows) ? (rows as Array<Record<string, unknown>>) : []
}

function askTotal(ans: AskAnswer): number | null {
  const v = Number((ans as { totals?: { value?: unknown } }).totals?.value)
  return Number.isFinite(v) ? v : null
}

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

function plantOeeFromDevices(ov: OverviewPayload): number | null {
  const vals = ov.devices.map((d) => Number(d.health?.oee)).filter((x) => Number.isFinite(x))
  if (!vals.length) return null
  return round2(vals.reduce((a, b) => a + b, 0) / vals.length)
}

function buildAlarms(ov: OverviewPayload) {
  // 只认联机状态「报警中」，禁止把健康分 alarm/待机/离线混进报警表
  const alarms = ov.devices
    .filter((d) => /报警/.test(String(d.runStatus || '')))
    .map((d) => ({
      equipment: d.mesCode || d.assetCode || d.id,
      name: d.name,
      workshop: d.line || '',
      status: String(d.runStatus || '报警中'),
      oee_pct: round2(Number(d.health?.oee) || 0),
    }))
    .sort((a, b) => a.oee_pct - b.oee_pct || a.equipment.localeCompare(b.equipment))
  return alarms
}

function buildBottom(ov: OverviewPayload) {
  const by: Record<string, Array<{ equipment: string; name: string; status: string; oee_pct: number }>> =
    {}
  for (const d of ov.devices) {
    const ws = d.line || '未分区'
    if (!by[ws]) by[ws] = []
    by[ws].push({
      equipment: d.mesCode || d.assetCode || d.id,
      name: d.name,
      status: String(d.runStatus || d.health?.level || ''),
      oee_pct: round2(Number(d.health?.oee) || 0),
    })
  }
  const out: typeof by = {}
  for (const [ws, rows] of Object.entries(by)) {
    out[ws] = rows.sort((a, b) => a.oee_pct - b.oee_pct).slice(0, 10)
  }
  return out
}

function slimStop(ans: AskAnswer, pending: boolean) {
  const ok = isAskOk(ans)
  const gaps = Array.isArray((ans as { gaps?: string[] }).gaps) ? [...((ans as { gaps: string[] }).gaps)] : []
  if (pending) {
    gaps.unshift('停机汇总仍在补全中（MONITOR AlarmTime 可能偏高，只升不降）；名单可作催办，累计小时勿当最终损失账')
  }
  const top = ok
    ? askRows(ans)
        .map((r) => ({
          equipment: String(r.equipment ?? ''),
          hours: round2(Number(r.value)),
        }))
        .filter((r) => r.equipment && Number.isFinite(r.hours) && r.hours > 0)
        .slice(0, 10)
    : []
  const total = ok ? askTotal(ans) : null
  return {
    ok,
    provisional: pending,
    hours_for_decision: ok && !pending,
    total_hours: total != null ? round2(total) : null,
    top,
    asOf: ok ? String((ans as { asOf?: string }).asOf || '') || null : null,
    calibre: String((ans as { calibre?: string }).calibre || ''),
    gaps,
    conclusion: String((ans as { conclusion?: string }).conclusion || ''),
  }
}

function slimRepair(ans: AskAnswer) {
  const ok = isAskOk(ans)
  const by_workshop = ok
    ? askRows(ans)
        .map((r) => ({
          workshop: String(r.workshop ?? ''),
          value: Number(r.value),
        }))
        .filter((r) => r.workshop && Number.isFinite(r.value))
        .slice(0, 10)
    : []
  const total = ok ? askTotal(ans) : null
  return {
    ok,
    total_tickets: total != null ? total : null,
    by_workshop,
    asOf: ok ? String((ans as { asOf?: string }).asOf || '') || null : null,
    calibre: String((ans as { calibre?: string }).calibre || ''),
    gaps: Array.isArray((ans as { gaps?: string[] }).gaps) ? (ans as { gaps: string[] }).gaps : [],
    conclusion: String((ans as { conclusion?: string }).conclusion || ''),
  }
}

function workshopOee(ans: AskAnswer): Array<{ workshop: string; oee_pct: number }> {
  if (!isAskOk(ans)) return []
  return askRows(ans)
    .map((r) => ({
      workshop: String(r.workshop ?? ''),
      oee_pct: round2(Number(r.value)),
    }))
    .filter((r) => r.workshop && Number.isFinite(r.oee_pct))
}

/**
 * 晨会必断：离线优先成型末档/停机相关；再报警；纯点检仅填空。
 * 展示编码用 MES/资产号，不用内部 dt-UUID。
 */
export function buildMorningDecisions(input: {
  devices: OvDevice[]
  stopTop: Array<{ equipment: string; hours: number }>
  bottomByWorkshop?: Record<string, Array<{ equipment: string; status: string }>>
  mustDecide?: MustDecideItem[]
  limit?: number
}): MorningDecision[] {
  const limit = Math.min(5, Math.max(1, Math.round(input.limit || 5) || 5))
  const devices = Array.isArray(input.devices) ? input.devices : []
  const byKey = new Map<string, OvDevice>()
  for (const d of devices) {
    byKey.set(codeKey(mesCodeOf(d)), d)
    if (d.assetCode) byKey.set(codeKey(d.assetCode), d)
    if (d.mesCode) byKey.set(codeKey(d.mesCode), d)
  }
  const stopHours = new Map<string, number>()
  for (const t of input.stopTop || []) {
    const k = codeKey(t.equipment)
    if (!k) continue
    stopHours.set(k, Math.max(stopHours.get(k) || 0, Number(t.hours) || 0))
  }
  const bottomOffline = new Set<string>()
  for (const [ws, rows] of Object.entries(input.bottomByWorkshop || {})) {
    const formingWs = /成型|锣|CX/i.test(ws)
    for (const r of rows || []) {
      if (!/离线/.test(String(r.status || ''))) continue
      const k = codeKey(r.equipment)
      if (!k) continue
      // 成型末档离线优先；其它车间末档离线也记一笔（权重较低）
      if (formingWs) bottomOffline.add(`F:${k}`)
      else bottomOffline.add(`O:${k}`)
    }
  }

  type Acc = {
    key: string
    equipment: string
    name: string
    score: number
    kind: string
    why: string
    ask: string
    sources: string[]
  }
  const map = new Map<string, Acc>()

  const upsert = (row: Acc) => {
    const prev = map.get(row.key)
    if (!prev || row.score > prev.score) map.set(row.key, row)
    else if (prev && row.score === prev.score && row.why && !prev.why.includes(row.why)) {
      prev.why = `${prev.why}；${row.why}`
      for (const s of row.sources) if (!prev.sources.includes(s)) prev.sources.push(s)
    }
  }

  for (const d of devices) {
    const equipment = mesCodeOf(d)
    const key = codeKey(equipment)
    const hours = stopHours.get(key)
    const hourBit = hours != null && hours > 0 ? `；今日停机榜约 ${round2(hours)} 小时` : ''
    const oee = round2(Number(d.health?.oee) || 0)

    if (isOfflineDevice(d)) {
      const forming = isFormingSide(d)
      const inFormingBottom = bottomOffline.has(`F:${key}`)
      const inOtherBottom = bottomOffline.has(`O:${key}`)
      let score = 10000
      if (forming) score += 5000
      if (inFormingBottom) score += 4000
      else if (inOtherBottom) score += 1500
      if (hours) score += hours * 200
      const whyParts = ['设备离线/连不上']
      if (forming || inFormingBottom) whyParts.push('成型低效末档')
      if (hourBit) whyParts.push(hourBit.replace(/^；/, ''))
      upsert({
        key,
        equipment,
        name: d.name,
        score,
        kind: 'offline',
        why: whyParts.join(' · '),
        ask: `「${d.name}」要不要马上查供电、网络，并确认是否已报修？`,
        sources: ['offline', ...(hours ? ['downtime'] : []), ...(forming || inFormingBottom ? ['forming'] : [])],
      })
      continue
    }
    if (isAlarmRun(d)) {
      upsert({
        key,
        equipment,
        name: d.name,
        score: (oee < 1 ? 9000 : 8000) + (1 / (oee + 0.01)) + (hours || 0) * 50,
        kind: 'alarm',
        why: `正在报警 · 稼动 ${oee}%${hourBit}`,
        ask: `「${d.name}」报警要不要本班当场复位或派修？`,
        sources: ['alarm', ...(hours ? ['downtime'] : [])],
      })
    }
  }

  for (const [k, hours] of stopHours) {
    if (map.has(k)) continue
    const d = byKey.get(k)
    upsert({
      key: k,
      equipment: d ? mesCodeOf(d) : k,
      name: d?.name || k,
      score: 7000 + hours * 50,
      kind: 'downtime',
      why: `今日非计划停机榜前列约 ${round2(hours)}h（名单催办）`,
      ask: `「${d?.name || k}」停机是否要本班点名闭环？`,
      sources: ['downtime'],
    })
  }

  // 开修单根因：插入高优先；纯点检/保养仅低分填空
  for (const m of input.mustDecide || []) {
    const d =
      devices.find((x) => x.id === m.deviceId) ||
      byKey.get(codeKey(m.deviceId)) ||
      byKey.get(codeKey(m.name))
    const equipment = d ? mesCodeOf(d) : String(m.name || m.deviceId)
    const key = codeKey(equipment)
    if (!key || map.has(key)) continue
    const sources = Array.isArray(m.sources) ? m.sources.map(String) : []
    const hasRca = sources.includes('rca') || Boolean(m.openRepairTicketId)
    const pdmOnly = sources.includes('pdm') && !hasRca && !sources.includes('matrix')
    if (pdmOnly) {
      upsert({
        key,
        equipment,
        name: d?.name || m.name,
        score: 400,
        kind: 'pdm',
        why: m.why || '保养/点检窗已到',
        ask: m.ask || `「${m.name}」本班是否安排点检/保养？`,
        sources,
      })
      continue
    }
    if (hasRca) {
      upsert({
        key,
        equipment,
        name: d?.name || m.name,
        score: 7500,
        kind: 'rca',
        why: m.why || '有开修单待闭环',
        ask: m.ask || `「${m.name}」要不要进根因研判？`,
        sources,
      })
    }
  }

  const all = Array.from(map.values()).sort(
    (a, b) => b.score - a.score || a.equipment.localeCompare(b.equipment),
  )
  // 配额：离线≤2、报警≤2，再按分数补齐——避免离线占满、点检/报警进不来
  const picked: Acc[] = []
  const used = new Set<string>()
  const offline = all.filter((r) => r.kind === 'offline')
  const alarm = all.filter((r) => r.kind === 'alarm')
  const other = all.filter((r) => r.kind !== 'offline' && r.kind !== 'alarm')
  for (const row of offline.slice(0, 2)) {
    picked.push(row)
    used.add(row.key)
  }
  for (const row of alarm.slice(0, 2)) {
    if (picked.length >= limit) break
    if (used.has(row.key)) continue
    picked.push(row)
    used.add(row.key)
  }
  for (const row of [...other, ...offline.slice(2), ...alarm.slice(2)]) {
    if (picked.length >= limit) break
    if (used.has(row.key)) continue
    picked.push(row)
    used.add(row.key)
  }

  return picked.map((row, i) => ({
    rank: i + 1,
    equipment: row.equipment,
    name: row.name,
    ask: row.ask,
    why: row.why,
    sources: row.sources,
    kind: row.kind,
  }))
}

function mdTable(headers: string[], rows: string[][]): string {
  const head = `| ${headers.join(' | ')} |`
  const sep = `| ${headers.map(() => '---').join(' | ')} |`
  const body = rows.map((r) => `| ${r.join(' | ')} |`).join('\n')
  return [head, sep, body].filter(Boolean).join('\n')
}

type ChartBag = {
  oee?: string
  stop?: string
  repair?: string
  alarm?: string
  forming?: string
}

function renderMarkdown(
  p: Omit<MorningMeetingPack, 'report_markdown' | 'usage'>,
  charts: ChartBag = {},
): string {
  const lines: string[] = []
  lines.push(`# 设备晨会简报`)
  lines.push(`**${p.asOf}（上海）** · ${friendlySourceLabel(p.source.label)}`)
  lines.push('')

  const plantOee = p.oee.plant_oee != null ? `${p.oee.plant_oee}%` : '—'
  const worst = [...p.oee.by_workshop].sort((a, b) => a.oee_pct - b.oee_pct)[0]
  const stopNote = !p.today_downtime.ok
    ? '今日停机名单暂缺'
    : p.today_downtime.provisional
      ? '今日重点停机机台可先催办（小时数还在汇总）'
      : `今日非计划停机约 ${p.today_downtime.total_hours ?? '—'} 小时`
  const repairNote = p.repair_7d.ok
    ? `近 7 天维修 ${p.repair_7d.total_tickets ?? '—'} 单`
    : '近 7 天维修暂缺'

  lines.push(`## 今日结论`)
  lines.push(
    `全厂稼动 **${plantOee}**` +
      (worst ? `，瓶颈在 **${worst.workshop}（${worst.oee_pct}%）**` : '') +
      `；正在报警 **${p.oee.alarm_count}** 台；${stopNote}；${repairNote}。`,
  )
  lines.push('')

  lines.push(`## 1. 各车间稼动`)
  lines.push('')
  if (charts.oee) {
    lines.push(charts.oee)
    lines.push('')
  }
  lines.push(
    mdTable(
      ['范围', '稼动'],
      [
        ['全厂', plantOee],
        ...p.oee.by_workshop.map((w) => [w.workshop, `${w.oee_pct}%`]),
      ],
    ),
  )
  lines.push('')
  lines.push(
    `在线概况：共 ${p.plant.device_count} 台 · 正常 ${p.plant.ok} · 需关注 ${p.plant.watch} · 异常 ${p.plant.alarm} · 离线 ${p.plant.offline} · 正在报警 ${p.oee.alarm_count}`,
  )
  lines.push('')

  lines.push(`## 2. 正在报警（${p.oee.alarm_count} 台）`)
  lines.push('')
  if (charts.alarm) {
    lines.push(charts.alarm)
    lines.push('')
  }
  if (!p.oee.alarms.length) {
    lines.push('当前没有正在报警的机台。')
  } else {
    lines.push(
      mdTable(
        ['车间', '设备', '编码', '稼动'],
        p.oee.alarms.map((a) => [a.workshop, a.name, a.equipment, `${a.oee_pct}%`]),
      ),
    )
  }
  lines.push('')

  lines.push(`## 3. 各车间最差机台（每车间最多 10 台）`)
  lines.push('')
  if (charts.forming) {
    lines.push(charts.forming)
    lines.push('')
  }
  for (const [ws, rows] of Object.entries(p.oee.bottom_by_workshop)) {
    lines.push(`### ${ws}`)
    lines.push(
      mdTable(
        ['设备', '编码', '状态', '稼动'],
        rows.map((r) => [r.name, r.equipment, r.status, `${r.oee_pct}%`]),
      ),
    )
    lines.push('')
  }

  lines.push(`## 4. 今日重点停机机台`)
  lines.push('')
  if (!p.today_downtime.ok) {
    lines.push('暂未取到今日停机名单。')
  } else {
    if (p.today_downtime.provisional) {
      lines.push('> 小时数还在汇总，下表先作催办名单，不要当成正式损失。')
      lines.push('')
    } else if (p.today_downtime.total_hours != null) {
      lines.push(`今日累计约 **${p.today_downtime.total_hours}** 小时。`)
      lines.push('')
    }
    if (charts.stop) {
      lines.push(charts.stop)
      lines.push('')
    }
    lines.push(
      mdTable(
        ['设备', '约停小时'],
        p.today_downtime.top.map((t) => [
          shortEquipLabel(t.equipment),
          String(t.hours),
        ]),
      ),
    )
  }
  lines.push('')

  lines.push(`## 5. 近 7 天维修（按车间）`)
  lines.push('')
  if (!p.repair_7d.ok) {
    lines.push('暂未取到维修单量。')
  } else {
    lines.push(`合计 **${p.repair_7d.total_tickets ?? '—'}** 单。`)
    lines.push('')
    if (charts.repair) {
      lines.push(charts.repair)
      lines.push('')
    }
    lines.push(
      mdTable(
        ['车间', '维修单'],
        p.repair_7d.by_workshop.map((r) => [r.workshop, String(r.value)]),
      ),
    )
  }
  lines.push('')

  lines.push(`## 6. 请您拍板`)
  lines.push('')
  if (!p.decisions.length) {
    lines.push('暂无必须当场拍板的机台。')
  } else {
    lines.push(
      mdTable(
        ['优先级', '情况', '设备', '编码', '为什么', '请确认'],
        p.decisions.map((d) => [
          `P${d.rank}`,
          kindZh(d.kind),
          d.name,
          d.equipment,
          d.why.replace(/\|/g, '/'),
          d.ask.replace(/\|/g, '/'),
        ]),
      ),
    )
  }
  lines.push('')

  const leaderGaps = p.gaps
    .map((g) =>
      String(g)
        .replace(/provisional/gi, '暂估')
        .replace(/MONITOR/gi, '联机状态')
        .replace(/mustDecide/gi, '必断规则')
        .replace(/问数账本/g, '生产统计'),
    )
    .filter((g) => !/接口|HTTP|endpoint|api\//i.test(g))
  if (leaderGaps.length) {
    lines.push(`## 7. 说明`)
    lines.push('')
    for (const g of leaderGaps.slice(0, 4)) lines.push(`- ${g}`)
    lines.push('')
  }

  return lines.join('\n')
}

/**
 * 一次取齐晨会材料；问数失败只写 gaps，不造数。
 */
export async function buildMorningMeetingPack(): Promise<MorningMeetingPack> {
  const asOf = shanghaiIso()
  const gaps: string[] = []

  const [ov, workshopAns, plantAns, stopAns, repairAns] = await Promise.all([
    buildOverview(),
    runAskPlan(
      {
        metric: 'workshop_oee_current',
        groupBy: ['workshop'],
        sort: { field: 'value', dir: 'asc' },
        limit: 10,
      },
      '各车间当前平均 OEE',
    ),
    runAskPlan({ metric: 'device_oee_current', limit: 1 }, '全厂当前平均 OEE'),
    runAskPlan(
      {
        metric: 'downtime_today_nonplan',
        groupBy: ['equipment'],
        sort: { field: 'value', dir: 'desc' },
        limit: 10,
      },
      '今天非计划停机最久的前 10 台设备',
    ),
    runAskPlan(
      {
        metric: 'repair_count',
        time: { preset: 'last7d' },
        groupBy: ['workshop'],
        sort: { field: 'value', dir: 'desc' },
        limit: 10,
      },
      '近 7 天各车间维修单量',
    ),
  ])

  const askPending = Boolean((stopAns as AskAnswer & { freshness?: { pending?: boolean } }).freshness?.pending)
  const pending = Boolean(ov.mission?.loss?.stopHoursPending) || askPending
  const today_downtime = slimStop(stopAns, pending)
  const repair_7d = slimRepair(repairAns)

  if (!today_downtime.ok) {
    gaps.push('今日停机名单暂未取到，本简报不编造小时数。')
  } else if (today_downtime.provisional) {
    gaps.push('今日停机小时还在汇总：可按机台催办，不要把累计小时当正式损失。')
  }
  if (!repair_7d.ok) {
    gaps.push('近 7 天维修单量暂未取到，本简报不编造单量。')
  }

  let plant_oee: number | null = null
  if (isAskOk(plantAns)) {
    const t = askTotal(plantAns)
    if (t != null) plant_oee = round2(t)
  }
  if (plant_oee == null) plant_oee = plantOeeFromDevices(ov)

  const by_workshop = workshopOee(workshopAns)
  if (!by_workshop.length) {
    gaps.push('车间稼动表暂不完整，已用厂内联机设备估算全厂稼动。')
  }

  const alarms = buildAlarms(ov)
  const bottom_by_workshop = buildBottom(ov)
  const decisions = buildMorningDecisions({
    devices: ov.devices,
    stopTop: today_downtime.top,
    bottomByWorkshop: bottom_by_workshop,
    mustDecide: ov.mission?.mustDecide || [],
    limit: 5,
  })

  gaps.push('必断优先：成型末档离线、停机相关机台、正在报警；例行点检不占满。')

  const alarmByWs = new Map<string, number>()
  for (const a of alarms) {
    const ws = a.workshop || '未分区'
    alarmByWs.set(ws, (alarmByWs.get(ws) || 0) + 1)
  }
  const formingBottom = Object.entries(bottom_by_workshop).find(([ws]) => /成型|锣|CX/i.test(ws))
  const formingChartPts = (formingBottom?.[1] || [])
    .slice(0, 10)
    .map((r) => ({ category: shortEquipLabel(r.equipment, r.name), value: r.oee_pct }))
  // 稼动是「各车间对比」不是占比 → 柱图；报警/维修台数才是占比 → 饼图
  // 全 0 / 无差异撑不起图 → 不出图（只留表）
  const oeePts = by_workshop.map((w) => ({ category: w.workshop, value: w.oee_pct }))
  const alarmPts = [...alarmByWs.entries()].map(([category, value]) => ({ category, value }))
  const repairPts = repair_7d.by_workshop.map((r) => ({ category: r.workshop, value: r.value }))

  const stopPts = today_downtime.top.map((t) => ({
    category: shortEquipLabel(t.equipment),
    value: t.hours,
  }))
  const [oeeChart, stopChart, repairChart, alarmChart, formingChart] = await Promise.all([
    buildCategoryChartMarkdown('各车间稼动对比（%）', oeePts, { type: 'column' }),
    // 停机榜：有差异才出条形；全 0 不出
    buildCategoryChartMarkdown('今日重点停机机台（小时）', stopPts, {
      type: 'bar',
      horizontal: true,
      minPositive: 1,
    }),
    buildCategoryChartMarkdown('近7天维修单占比', repairPts, { type: 'pie' }),
    buildCategoryChartMarkdown('正在报警台数占比', alarmPts, { type: 'pie' }),
    buildCategoryChartMarkdown('成型最差机台稼动（%）', formingChartPts, {
      type: 'bar',
      horizontal: true,
      // 全是 0 稼动撑不起条形图
      minPositive: 1,
    }),
  ])
  const base = {
    ok: true as const,
    brief_version: 5 as const,
    asOf,
    source: {
      ...ov.source,
      label: friendlySourceLabel(ov.source.label),
    },
    plant: {
      device_count: ov.summary.total,
      ok: ov.summary.ok,
      watch: ov.summary.watch,
      alarm: ov.summary.alarm,
      offline: ov.summary.offline,
      plant_oee,
    },
    oee: {
      plant_oee,
      by_workshop,
      alarms,
      alarms_complete: true as const,
      alarm_count: alarms.length,
      bottom_by_workshop,
      bottom_note: '每车间仅列稼动最低至多 10 台',
    },
    today_downtime,
    repair_7d,
    decisions,
    gaps,
  }

  const usage =
    '把 report_markdown 原样给领导看：少改字、不改数字、保留图。' +
    '禁止对领导复述接口名、MONITOR、provisional、UUID、JSON。' +
    '停机小时若仍在汇总，只催办机台名单。'

  return {
    ...base,
    usage,
    report_markdown: renderMarkdown(base, {
      oee: oeeChart,
      stop: stopChart,
      repair: repairChart,
      alarm: alarmChart,
      forming: formingChart,
    }),
  }
}
