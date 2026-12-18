/**
 * 设备故障分析（正本）：以维修故障为主轴——分类再拆 / 集中与复发 / 未闭环 /
 * 停机旁证 / 本班必断。只认 MES 真账，不编造根因、不批量调诊断。
 *
 * 取数纪律（防超时根因）：维修 GetRepairDatas **只拉一次**，分类/集中/未闭环/描述/复发
 * 全部内存聚合；停机旁证 **只打一次** queryEapDailyUnplannedStop。禁止多路 runAskPlan
 * 各自重复扫同一维修接口。
 */
import { queryEapDailyUnplannedStop } from './adapters/mes_downtime_daily.js'
import { resolveAskTimeRange } from './ask_catalog.js'
import { buildCategoryChartMarkdown, chartPointsWorthShowing } from './ask_chart_mcp.js'
import { buildBadActors } from './pdm_schedule.js'
import { queryRepairTicketsRange } from './repair_tickets.js'
import type { DataSourceMeta, PdmBadActor, RepairTicket } from './types.js'
import { shanghaiIso } from './util.js'

const REPAIR_DAYS = 30
const DOWNTIME_DAYS = 10
/** ESC 连打两次时复用，避免重复打爆 MES */
const PACK_CACHE_TTL_MS = 45_000
/**
 * 停机旁证按机扫稼动表，冷启动可到分钟级；本场景主账是维修，旁证超时则跳过，
 * 禁止拖垮整包（否则 ESC 映射成 ask_unreachable）。
 */
const DOWNTIME_BUDGET_MS = 12_000

async function withBudget<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), ms)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export type FaultMustDecide = {
  label: string
  code: string
  workshop: string
  ask: string
  evidence: string
  ifIgnore: string
}

export type LossReviewPack = {
  ok: true
  brief_version: number
  asOf: string
  source: DataSourceMeta
  window: { label: string; days: number; downtimeDays: number }
  fault_class: {
    ok: boolean
    total: number | null
    by_fault: Array<{ fault: string; value: number }>
    /** 主导故障类型下，报修描述原文归并 Top（有描述才有；已剔无效描述） */
    desc_top: Array<{ desc: string; value: number }>
    /** 有效描述里跨单出现≥2次的原文片段（不编造） */
    common_phrases: Array<{ phrase: string; value: number }>
    /** 无效描述单量（重复开单/无异常等） */
    desc_noise: number
    /** 有效描述单量（进共性/Top 的池） */
    desc_valid: number
    desc_gap: string | null
    gaps: string[]
  }
  fault_hot: {
    ok: boolean
    by_workshop: Array<{ workshop: string; value: number }>
    by_equipment: Array<{ equipment: string; code: string; value: number }>
    gaps: string[]
  }
  recurrence: {
    ok: boolean
    items: Array<{
      equipment: string
      name: string
      workshop: string
      ticketCount: number
      topFault: string
      topFaultCount: number
      inRiskQueue: boolean
      openCount: number
    }>
  }
  repair_open: {
    ok: boolean
    total: number | null
    by_workshop: Array<{ workshop: string; value: number }>
    by_fault: Array<{ fault: string; value: number }>
    gaps: string[]
  }
  downtime_impact: {
    ok: boolean
    by_date: Array<{ date: string; hours: number }>
    by_workshop: Array<{ workshop: string; hours: number }>
    total_hours: number | null
    gaps: string[]
  }
  must_decide: FaultMustDecide[]
  actions: string[]
  gaps: string[]
  usage: string
  report_markdown: string
}

let packCache: { at: number; pack: LossReviewPack } | null = null

export function clearLossReviewPackCache(): void {
  packCache = null
}

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

function mdTable(headers: string[], rows: string[][]): string {
  const head = `| ${headers.join(' | ')} |`
  const sep = `| ${headers.map(() => '---').join(' | ')} |`
  const body = rows.map((r) => `| ${r.join(' | ')} |`).join('\n')
  return [head, sep, body].filter(Boolean).join('\n')
}

function friendlySource(label: string): string {
  const s = String(label || '')
    .replace(/系统配置\s*mes\.\*/gi, '')
    .replace(/MONITOR/gi, '')
    .replace(/[（(]\s*只读[^）)]*[）)]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return s ? `${s}（只读）` : '鼎泰设备数据（只读）'
}

function repairClosed(statusName: string): boolean {
  return /关闭|完成|已完成|CLOSED|DONE|作废|取消/i.test(String(statusName || ''))
}

function isOpenTicket(t: RepairTicket): boolean {
  return !t.endAt && !repairClosed(t.statusName)
}

function topCounted(map: Map<string, number>, limit: number): Array<{ key: string; value: number }> {
  return [...map.entries()]
    .filter(([, v]) => v > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh'))
    .slice(0, limit)
    .map(([key, value]) => ({ key, value }))
}

function bump(map: Map<string, number>, key: string, n = 1): void {
  const k = String(key || '').trim() || '未分类'
  map.set(k, (map.get(k) || 0) + n)
}

/** 领导可读：短名在前，编码收括号；长资产号只留尾段便于点名 */
export function shortEquipLabel(name: string, code: string): string {
  const n = String(name || '').trim()
  const c = String(code || '').trim()
  if (!c && !n) return '—'
  if (!n || n === c) {
    if (!c) return n
    const tail = c.includes('/') ? c.split('/').pop() || c : c
    return tail !== c ? `${tail}` : c
  }
  if (n.includes(c)) return n
  const shortCode = c.includes('/') ? c.split('/').pop() || c : c
  return `${n}（${shortCode}）`
}

/** 从「内层车间--1#涂布线」解析车间；无则空串 */
export function workshopFromEquipName(name: string): string {
  const n = String(name || '').trim()
  if (!n) return ''
  const m = n.match(/^(.+?(?:车间|部|课|区))\s*[-–—]{1,2}\s*/)
  return m ? String(m[1] || '').trim() : ''
}

/** 设备展示名：去掉前缀车间，避免与车间列重复 */
export function equipDisplayName(name: string, code: string): string {
  const n = String(name || '').trim()
  const ws = workshopFromEquipName(n)
  const rest = ws ? n.slice(ws.length).replace(/^\s*[-–—]{1,2}\s*/, '').trim() : n
  return shortEquipLabel(rest || n, code)
}

/**
 * 车间补齐：修单字段 → 台账产线 → 设备名「xx车间--」前缀。
 * 禁止整表糊成「未知车间」。
 */
export function resolveTicketWorkshop(
  t: Pick<RepairTicket, 'workshop' | 'equipmentName' | 'equipmentCode'>,
  lineByCode?: Map<string, string>,
): string {
  const raw = String(t.workshop || '').trim()
  if (raw && raw !== '未知车间') return raw
  const code = String(t.equipmentCode || '').trim()
  const fromLine = code && lineByCode ? String(lineByCode.get(code) || '').trim() : ''
  if (fromLine) return fromLine
  const fromName = workshopFromEquipName(t.equipmentName || '')
  if (fromName) return fromName
  return '未知车间'
}

/** 无效报修描述：不进现象 Top（不编造，只归桶） */
export function isNoiseFaultDesc(raw: string, faultName: string): boolean {
  const s = String(raw || '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!s) return true
  const fault = String(faultName || '').trim()
  if (fault && (s === fault || s === `【${fault}】`)) return true
  if (
    /^(重复开单|现场无异常|无异常|未见异常|设备正常|正常|无|无故障|误报|测试|非设备类目|ok)$/i.test(
      s,
    )
  ) {
    return true
  }
  if (/重复开单/.test(s) && s.length <= 12) return true
  if (/非设备类目/.test(s) && s.length <= 16) return true
  if (/(现场)?无异常|未见(设备)?异常|无故障|设备正常/.test(s) && s.length <= 40) return true
  if (/跟进生产.*未见.*异常/.test(s)) return true
  return false
}

/** 取首句/首分句作归并键与共性挖掘输入（仍是 MES 原文切片） */
export function primaryFaultClause(desc: string): string {
  const s = String(desc || '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!s) return ''
  const head = s.split(/[，。；;、]/)[0] || s
  // 去掉表单标签前缀，避免「现象/原因」进共性
  return head
    .replace(/^(故障)?(现象|原因|描述|内容)[:：\s]*/i, '')
    .replace(/^\d+[\.．、]\s*/, '')
    .trim()
    .slice(0, 36)
}

/** 过程词/表单标签/虚词——只用于剔除，不编造业务词表 */
const PHRASE_SKIP =
  /更换|调整|改善|措施|跟进|检查|点检|校正|重接|持续|正常|生产|半小时|每日|现场|设备|故障|类型|类目|合适|操作|开关|位置|高度|下放|导向|缓冲|腐蚀|老化|脱胶|未见|异常|原因|现象|导致|动作|分析|描述|内容|无法|加工|停转|检修|及时|清理|堆积|太多|以及|或者|还有|进行|处理|解决|问题|情况|状态|工作|运行|使用|发现|出现|发生|造成|引起|因为|所以|之后|然后|需要|可以|已经|还是|不是|没有|无|的|了|和|与|及|在|到|把|被|将|已|未|后|前|中|等|并|或|为|是|其|该|本|各|每/

/** 表单整段标签：挖共性前整段抹掉，避免切出「常原」「机异」类碎片 */
const FORM_SPAN =
  /异常原因|故障原因|故障现象|异常现象|改善措施|根本原因|原因分析|现象描述|处理措施|跟进措施|维修内容|故障描述|报修内容/g

function miningTokens(desc: string): string[] {
  const head = primaryFaultClause(desc)
  if (!head) return []
  const scrubbed = head
    .replace(FORM_SPAN, ' ')
    .replace(/[^\u4e00-\u9fffA-Za-z0-9]+/g, ' ')
    .trim()
  return scrubbed.split(/\s+/).filter((t) => t.replace(/[A-Za-z0-9]/g, '').length >= 2)
}

/**
 * 从多条有效描述中挖「原文共现片段」：只统计字面出现≥minTickets 的片段，不编造词表。
 * 只在去表单标签后的短 token 内滑窗，减少跨词碎片。
 */
export function buildCommonPhrases(
  descs: string[],
  minTickets = 2,
  limit = 6,
): Array<{ phrase: string; value: number }> {
  if (!descs.length) return []
  const perTicket: string[][] = []
  for (const d of descs) {
    const tokens = miningTokens(d)
    if (!tokens.length) continue
    const bag = new Set<string>()
    for (const token of tokens) {
      const pure = token.replace(/[^\u4e00-\u9fffA-Za-z0-9]/g, '')
      if (pure.length < 2) continue
      for (let n = 2; n <= Math.min(6, pure.length); n += 1) {
        for (let i = 0; i + n <= pure.length; i += 1) {
          const p = pure.slice(i, i + n)
          if (/^\d+$/.test(p) || /^[A-Za-z0-9]+$/.test(p)) continue
          if (PHRASE_SKIP.test(p)) continue
          // 至少 2 个汉字；「X异」多为「…异响」切缝（保留「异响」）
          if ((p.match(/[\u4e00-\u9fff]/g) || []).length < 2) continue
          if (p.length === 2 && /^.异$/.test(p) && p !== '异响') continue
          bag.add(p)
        }
      }
      if (pure.length >= 4 && pure.length <= 20 && !PHRASE_SKIP.test(pure)) bag.add(pure)
    }
    if (bag.size) perTicket.push([...bag])
  }
  const counts = new Map<string, number>()
  for (const bag of perTicket) {
    for (const p of bag) counts.set(p, (counts.get(p) || 0) + 1)
  }
  const rows = [...counts.entries()]
    .filter(([, v]) => v >= minTickets)
    .map(([phrase, value]) => ({ phrase, value }))
    // 同票数优先更长片段，减少「机异」压过「主轴异响」
    .sort(
      (a, b) =>
        b.value - a.value ||
        b.phrase.length - a.phrase.length ||
        a.phrase.localeCompare(b.phrase, 'zh'),
    )

  const kept: Array<{ phrase: string; value: number }> = []
  for (const r of rows) {
    const dominated = kept.some(
      (k) =>
        k.phrase !== r.phrase &&
        k.phrase.includes(r.phrase) &&
        k.value >= Math.max(minTickets, Math.ceil(r.value * 0.6)),
    )
    if (dominated) continue
    const shorterIdx = kept.findIndex(
      (k) => r.phrase.includes(k.phrase) && k.phrase !== r.phrase && k.value <= r.value,
    )
    if (shorterIdx >= 0) {
      kept[shorterIdx] = r
      continue
    }
    kept.push(r)
    if (kept.length >= limit) break
  }
  return kept.slice(0, limit)
}

function buildNameMap(tickets: RepairTicket[]): Map<string, { name: string; workshop: string }> {
  const map = new Map<string, { name: string; workshop: string }>()
  for (const t of tickets) {
    const code = String(t.equipmentCode || '').trim()
    if (!code) continue
    const prev = map.get(code)
    const name = String(t.equipmentName || '').trim()
    const workshop = String(t.workshop || '').trim()
    if (!prev) {
      map.set(code, { name: name || code, workshop })
      continue
    }
    if ((!prev.name || prev.name === code) && name) prev.name = name
    if (!prev.workshop && workshop) prev.workshop = workshop
  }
  return map
}

function openCountByCode(tickets: RepairTicket[]): Map<string, number> {
  const map = new Map<string, number>()
  for (const t of tickets) {
    if (t.endAt || repairClosed(t.statusName)) continue
    const code = String(t.equipmentCode || '').trim()
    if (!code) continue
    map.set(code, (map.get(code) || 0) + 1)
  }
  return map
}

/** 主导故障类型下，按报修描述原文归并（剔无效描述；不编造关键词） */
export function buildFaultDescTop(
  tickets: RepairTicket[],
  topFault: string,
  limit = 8,
): {
  rows: Array<{ desc: string; value: number }>
  common: Array<{ phrase: string; value: number }>
  noise: number
  valid: number
  gap: string | null
} {
  const fault = String(topFault || '').trim()
  if (!fault) return { rows: [], common: [], noise: 0, valid: 0, gap: null }
  const inType = tickets.filter((t) => String(t.faultName || '').trim() === fault)
  if (!inType.length) return { rows: [], common: [], noise: 0, valid: 0, gap: null }
  /** 归并键=首分句；展示仍用更完整的一条原文代表 */
  const groups = new Map<string, { display: string; value: number }>()
  const validDescs: string[] = []
  let missing = 0
  let noise = 0
  for (const t of inType) {
    const raw = String(t.faultDesc || '')
      .replace(/\s+/g, ' ')
      .trim()
    if (!raw) {
      missing += 1
      continue
    }
    if (isNoiseFaultDesc(raw, fault)) {
      noise += 1
      continue
    }
    validDescs.push(raw)
    const key = primaryFaultClause(raw) || raw.slice(0, 36)
    const display = raw.length > 48 ? `${raw.slice(0, 48)}…` : raw
    const prev = groups.get(key)
    if (!prev) groups.set(key, { display, value: 1 })
    else {
      prev.value += 1
      // 保留较短清晰的代表句
      if (display.length < prev.display.length) prev.display = display
    }
  }
  const rows = [...groups.values()]
    .map((g) => ({ desc: g.display, value: g.value }))
    .sort((a, b) => b.value - a.value || a.desc.localeCompare(b.desc, 'zh'))
    .slice(0, limit)
  const common = buildCommonPhrases(validDescs, 2, 6)
  const bits: string[] = []
  if (!rows.length) {
    bits.push(`「${fault}」暂无可用故障现象描述（已剔除无效描述）。`)
  } else if (rows.every((r) => r.value === 1) && !common.length) {
    bits.push(
      `「${fault}」有效描述 ${validDescs.length} 单，现象仍分散（各不相同），共性片段不足 2 次共现。`,
    )
  }
  if (noise > 0) {
    bits.push(`另有无效描述 ${noise} 单（重复开单/无异常/非设备类目等），未计入上表。`)
  }
  if (missing > 0) {
    bits.push(`空描述 ${missing} 单。`)
  }
  if (bits.length && (noise > 0 || missing > 0)) {
    bits.push('请督促补全真实故障现象后再研判。')
  }
  return { rows, common, noise, valid: validDescs.length, gap: bits.length ? bits.join('') : null }
}

function slimBadActors(
  actors: PdmBadActor[],
  nameMap: Map<string, { name: string; workshop: string }>,
  openMap: Map<string, number>,
) {
  return (actors || [])
    .filter((a) => a && a.topFaultCount >= 2)
    .slice(0, 8)
    .map((a) => {
      const meta = nameMap.get(a.equipmentCode)
      const rawName = meta?.name || a.equipmentName || a.equipmentCode
      const workshop =
        a.workshop ||
        meta?.workshop ||
        workshopFromEquipName(rawName) ||
        ''
      return {
        equipment: a.equipmentCode,
        name: equipDisplayName(rawName, a.equipmentCode),
        workshop,
        ticketCount: a.ticketCount,
        topFault: a.topFault,
        topFaultCount: a.topFaultCount,
        inRiskQueue: Boolean(a.inRiskQueue),
        openCount: openMap.get(a.equipmentCode) || 0,
      }
    })
}

function buildMustDecide(input: {
  recurrence: LossReviewPack['recurrence']['items']
  openTopWs: { workshop: string; value: number } | null
  openTotal: number | null
  topFault: { fault: string; value: number } | null
  descTop: Array<{ desc: string; value: number }>
}): FaultMustDecide[] {
  const out: FaultMustDecide[] = []
  const seen = new Set<string>()

  for (const r of input.recurrence) {
    if (out.length >= 3) break
    if (seen.has(r.equipment)) continue
    seen.add(r.equipment)
    const openBit = r.openCount > 0 ? `；当前未闭环 ${r.openCount} 单` : ''
    out.push({
      label: r.name,
      code: r.equipment,
      workshop: r.workshop || '—',
      ask: r.openCount > 0 ? '本班闭环未结单，并侧栏根因研判同因' : '侧栏根因研判 + 核对点检/备件',
      evidence: `同故障「${r.topFault}」${r.topFaultCount} 次，近窗报修 ${r.ticketCount} 单${openBit}`,
      ifIgnore: '同因再报修概率高，继续抬非计划停机',
    })
  }

  if (out.length < 3 && input.openTopWs && (input.openTotal || 0) > 0) {
    const key = `ws:${input.openTopWs.workshop}`
    if (!seen.has(key)) {
      seen.add(key)
      out.push({
        label: `${input.openTopWs.workshop}·未闭环`,
        code: '—',
        workshop: input.openTopWs.workshop,
        ask: '按车间点名派工，先清未闭环',
        evidence: `未闭环合计 ${input.openTotal} 单，其中 ${input.openTopWs.workshop} ${input.openTopWs.value} 单最多`,
        ifIgnore: '拖单会继续喂非计划停机',
      })
    }
  }

  if (out.length < 3 && input.topFault && input.descTop[0]) {
    const d = input.descTop[0]
    const key = `desc:${d.desc}`
    if (!seen.has(key)) {
      out.push({
        label: `现象「${d.desc}」`,
        code: '—',
        workshop: '全厂',
        ask: '核对同现象备件与点检项，督促补描述不全的单',
        evidence: `主导类型「${input.topFault.fault}」下该描述 ${d.value} 单（原文归并）`,
        ifIgnore: '粗类型无法落到备件，复发难压住',
      })
    }
  }

  return out.slice(0, 3)
}

function buildActions(input: {
  must: FaultMustDecide[]
  topFault: { fault: string; value: number } | null
  descNoise: number
  common: Array<{ phrase: string; value: number }>
  openTopWs: { workshop: string; value: number } | null
  stopTopWs: { workshop: string; hours: number } | null
}): string[] {
  const tips: string[] = []
  if (input.must.length) {
    tips.push('本班优先落实结论「必断 Top3」表，不在此重复罗列。')
  }
  if (input.openTopWs && (input.openTopWs.value || 0) > 0) {
    tips.push(
      `未闭环最多在 **${input.openTopWs.workshop}**（${input.openTopWs.value} 单）——按车间点名派工。`,
    )
  }
  if (input.topFault) {
    const common0 = input.common[0]
    const commonBit = common0
      ? `；有效描述共性片段「${common0.phrase}」出现 ${common0.value} 单`
      : ''
    const noiseBit =
      input.descNoise > 0
        ? `；另有无效描述 ${input.descNoise} 单（重复开单/无异常/非设备类目），督促补真实现象`
        : ''
    tips.push(
      `高频类型 **${input.topFault.fault}**（${input.topFault.value} 单）${commonBit}${noiseBit}——只认原文共现与有效描述，不编造机理。`,
    )
  }
  if (input.stopTopWs) {
    tips.push(
      `停机旁证最重车间 **${input.stopTopWs.workshop}**（约 ${input.stopTopWs.hours}h）——对齐该车间未闭环与复发机。`,
    )
  }
  if (!tips.length) {
    tips.push('本窗口维修旁证偏少，先保证报修类型与描述录入完整，再谈减故障。')
  }
  return tips.slice(0, 4)
}

function renderMarkdown(
  p: Omit<LossReviewPack, 'report_markdown' | 'usage'>,
  charts: {
    fault?: string
    workshop?: string
    equipment?: string
    open?: string
    stopWs?: string
  },
): string {
  const lines: string[] = []
  lines.push(`# 设备故障分析（近 ${p.window.days} 天）`)
  lines.push(
    `**${p.asOf}（上海）** · ${friendlySource(p.source.label)} · 停机旁证近 ${p.window.downtimeDays} 天`,
  )
  lines.push('')

  const faultOk = p.fault_class.ok
  const topFault = p.fault_class.by_fault[0]
  const openOk = p.repair_open.ok
  const totalBit = faultOk
    ? `近 ${p.window.days} 天维修约 **${p.fault_class.total ?? '—'}** 单`
    : '近窗维修暂缺'
  const topBit = topFault
    ? `先堵 **${topFault.fault}**（${topFault.value} 单）`
    : '暂无主导故障类型'
  const openBit = openOk ? `未闭环 **${p.repair_open.total ?? '—'}** 单` : '未闭环暂缺'
  lines.push(`## 结论`)
  lines.push(`${totalBit}；${topBit}；${openBit}。目标：少发故障，从而压非计划停机。`)
  lines.push('')

  if (p.must_decide.length) {
    lines.push(`### 本班必断 Top${p.must_decide.length}`)
    lines.push('')
    lines.push(
      mdTable(
        ['对象', '车间', '本班动作', '依据', '若不处理'],
        p.must_decide.map((m) => [m.label, m.workshop, m.ask, m.evidence, m.ifIgnore]),
      ),
    )
    lines.push('')
  }

  lines.push(`## 1. 故障分类`)
  lines.push('')
  if (!faultOk || !p.fault_class.by_fault.length) {
    lines.push('暂无故障类型分布（或窗口内无带类型维修单）。')
  } else {
    if (charts.fault) {
      lines.push(charts.fault)
      lines.push('')
    }
    lines.push(
      mdTable(
        ['故障类型', '单量'],
        p.fault_class.by_fault.map((r) => [r.fault, String(r.value)]),
      ),
    )
    lines.push('')
    if (topFault) {
      if (p.fault_class.common_phrases.length) {
        lines.push(`### 「${topFault.fault}」共性片段（原文共现≥2）`)
        lines.push('')
        lines.push(
          mdTable(
            ['原文片段', '出现单数'],
            p.fault_class.common_phrases.map((r) => [r.phrase, String(r.value)]),
          ),
        )
        lines.push('')
      }
      lines.push(`### 「${topFault.fault}」报修描述 Top（首句归并）`)
      lines.push('')
      if (p.fault_class.desc_top.length) {
        lines.push(
          mdTable(
            ['报修描述（MES 原文）', '单量'],
            p.fault_class.desc_top.map((r) => [r.desc, String(r.value)]),
          ),
        )
        lines.push('')
      }
      if (p.fault_class.desc_noise > 0 || p.fault_class.desc_gap) {
        lines.push(
          p.fault_class.desc_gap ||
            `另有无效描述 ${p.fault_class.desc_noise} 单（重复开单/无异常/非设备类目等），未计入上表。`,
        )
        lines.push('')
      }
    }
  }

  lines.push(`## 2. 故障集中与复发`)
  lines.push('')
  if (!p.fault_hot.by_workshop.length && !p.fault_hot.by_equipment.length) {
    lines.push('暂无按车间/设备的维修集中度。')
  } else {
    if (p.fault_hot.by_workshop.length) {
      lines.push('### 按车间')
      lines.push('')
      if (charts.workshop) {
        lines.push(charts.workshop)
        lines.push('')
      }
      lines.push(
        mdTable(
          ['车间', '维修单'],
          p.fault_hot.by_workshop.map((r) => [r.workshop, String(r.value)]),
        ),
      )
      lines.push('')
    }
    if (p.fault_hot.by_equipment.length) {
      lines.push('### 按设备 Top')
      lines.push('')
      if (charts.equipment) {
        lines.push(charts.equipment)
        lines.push('')
      }
      lines.push(
        mdTable(
          ['设备', '维修单'],
          p.fault_hot.by_equipment.map((r) => [r.equipment, String(r.value)]),
        ),
      )
      lines.push('')
    }
  }
  if (p.recurrence.items.length) {
    lines.push('### 同机同故障复发（≥2）')
    lines.push('')
    lines.push(
      mdTable(
        ['设备', '车间', '主导故障', '同故障次数', '近窗报修', '未闭环'],
        p.recurrence.items.map((r) => [
          r.name,
          r.workshop || '—',
          r.topFault,
          String(r.topFaultCount),
          String(r.ticketCount),
          String(r.openCount),
        ]),
      ),
    )
  } else {
    lines.push('近窗未达「同机同故障 ≥2」的复发行（或维修池暂缺）。')
  }
  lines.push('')

  lines.push(`## 3. 未闭环维修`)
  lines.push('')
  if (!openOk) {
    lines.push('暂未取到未闭环维修。')
  } else {
    lines.push(`合计 **${p.repair_open.total ?? '—'}** 单。拖单会继续喂非计划停机。`)
    lines.push('')
    if (charts.open) {
      lines.push(charts.open)
      lines.push('')
    }
    if (p.repair_open.by_workshop.length) {
      lines.push(
        mdTable(
          ['车间', '未闭环单'],
          p.repair_open.by_workshop.map((r) => [r.workshop, String(r.value)]),
        ),
      )
      lines.push('')
    }
    if (p.repair_open.by_fault.length) {
      lines.push(
        mdTable(
          ['故障类型', '未闭环单'],
          p.repair_open.by_fault.map((r) => [r.fault, String(r.value)]),
        ),
      )
    }
  }
  lines.push('')

  lines.push(`## 4. 对非计划停机的影响（旁证）`)
  lines.push('')
  lines.push(
    `停机是故障后果旁证，不是本场景主账；近 ${p.window.downtimeDays} 天有据日才列，缺日不补 0。`,
  )
  lines.push('')
  if (!p.downtime_impact.ok || (!p.downtime_impact.by_date.length && !p.downtime_impact.by_workshop.length)) {
    lines.push(
      `近 ${p.window.downtimeDays} 天联机停机旁证暂不可用（无有据日或联机覆盖不足）。**不因此停决策**——先拿维修账拍板：本班按上文必断表与未闭环派工。`,
    )
  } else {
    if (p.downtime_impact.total_hours != null) {
      lines.push(`有据非计划停机合计约 **${p.downtime_impact.total_hours}** 小时。`)
      lines.push('')
    }
    if (p.downtime_impact.by_workshop.length) {
      if (charts.stopWs) {
        lines.push(charts.stopWs)
        lines.push('')
      }
      lines.push(
        mdTable(
          ['车间', '停机小时'],
          p.downtime_impact.by_workshop.map((r) => [r.workshop, String(r.hours)]),
        ),
      )
      lines.push('')
    }
    if (p.downtime_impact.by_date.length) {
      lines.push(
        mdTable(
          ['日期', '停机小时'],
          p.downtime_impact.by_date.map((r) => [r.date, String(r.hours)]),
        ),
      )
    }
  }
  lines.push('')

  lines.push(`## 5. 怎么减少故障（有据）`)
  lines.push('')
  for (const t of p.actions) lines.push(`- ${t}`)
  lines.push('')

  lines.push(`## 6. 说明`)
  lines.push('')
  lines.push('- 单机机理与换件细因请用侧栏「故障根因研判」，本场景不做批量知识库诊断、不编造零件方案。')
  lines.push(
    '- 故障分类再拆：有效描述做首句归并 + 原文共现片段（≥2）；无效描述（重复开单/无异常/非设备类目）单独计数，不写假现象。',
  )
  if (!p.downtime_impact.ok || (!p.downtime_impact.by_date.length && !p.downtime_impact.by_workshop.length)) {
    lines.push('- 联机停机旁证不足时，以维修账与必断表为准，不因缺旁证停决策。')
  }
  for (const g of p.gaps.slice(0, 5)) {
    if (/GetRepairDatas|内存聚合|×1/.test(g)) continue
    lines.push(`- ${g}`)
  }
  lines.push('')

  return lines.join('\n')
}

export async function buildLossReviewPack(): Promise<LossReviewPack> {
  if (packCache && Date.now() - packCache.at < PACK_CACHE_TTL_MS) {
    return packCache.pack
  }

  const asOf = shanghaiIso()
  const gaps: string[] = []
  const { currentSource, resolveLiveSource } = await import('./adapters/device_api.js')
  const sourceLite = currentSource()

  // forceMock 禁止打真 MES（否则自测/演示会偷偷扫现场并拖慢）
  if (resolveLiveSource() === 'mock') {
    const mockBase = {
      ok: true as const,
      brief_version: 7,
      asOf,
      source: { ...sourceLite, label: friendlySource(sourceLite.label) },
      window: { label: `近${REPAIR_DAYS}天`, days: REPAIR_DAYS, downtimeDays: DOWNTIME_DAYS },
      fault_class: {
        ok: false,
        total: null,
        by_fault: [] as Array<{ fault: string; value: number }>,
        desc_top: [] as Array<{ desc: string; value: number }>,
        common_phrases: [] as Array<{ phrase: string; value: number }>,
        desc_noise: 0,
        desc_valid: 0,
        desc_gap: '演示模式未拉现场维修账。',
        gaps: [] as string[],
      },
      fault_hot: {
        ok: false,
        by_workshop: [] as Array<{ workshop: string; value: number }>,
        by_equipment: [] as Array<{ equipment: string; code: string; value: number }>,
        gaps: [] as string[],
      },
      recurrence: { ok: false, items: [] as LossReviewPack['recurrence']['items'] },
      repair_open: {
        ok: false,
        total: null,
        by_workshop: [] as Array<{ workshop: string; value: number }>,
        by_fault: [] as Array<{ fault: string; value: number }>,
        gaps: [] as string[],
      },
      downtime_impact: {
        ok: false,
        by_date: [] as Array<{ date: string; hours: number }>,
        by_workshop: [] as Array<{ workshop: string; hours: number }>,
        total_hours: null,
        gaps: [] as string[],
      },
      must_decide: [] as FaultMustDecide[],
      actions: ['演示模式：关闭 forceMock 并配置设备MES 后可出真实故障分析。'],
      gaps: ['forceMock=true，未请求现场 MES。'],
    }
    const pack: LossReviewPack = {
      ...mockBase,
      usage: '演示包，非现场。',
      report_markdown: renderMarkdown(mockBase, {}),
    }
    packCache = { at: Date.now(), pack }
    return pack
  }

  const stopRange = resolveAskTimeRange({ preset: 'last10d' })
  const repairRange = resolveAskTimeRange({ preset: 'last30d' })

  // 根治超时：维修 GetRepairDatas×1 内存聚合；停机旁证×1 且硬预算，超时跳过不挡主账。
  const repairPromise = queryRepairTicketsRange({
    from: repairRange.from,
    to: repairRange.to,
    pageSize: 100,
    maxPages: 5,
  }).catch((e) => {
    gaps.push(`维修池暂不可用：${e instanceof Error ? e.message : String(e)}`)
    return {
      items: [] as RepairTicket[],
      rowsFetched: 0,
      totalRows: 0,
      truncated: false,
      pages: 0,
    }
  })
  type StopOutcome =
    | { kind: 'ok'; v: Awaited<ReturnType<typeof queryEapDailyUnplannedStop>> }
    | { kind: 'err'; msg: string }
    | { kind: 'timeout' }
  const stopPromise: Promise<StopOutcome> = withBudget<StopOutcome>(
    queryEapDailyUnplannedStop({ from: stopRange.from, to: stopRange.to })
      .then((v): StopOutcome => ({ kind: 'ok', v }))
      .catch((e): StopOutcome => ({
        kind: 'err',
        msg: e instanceof Error ? e.message : String(e),
      })),
    DOWNTIME_BUDGET_MS,
    { kind: 'timeout' },
  )
  const linePromise = withBudget(
    import('./adapters/mes_erp.js')
      .then((m) => m.mesGetPdmContext())
      .then((ctx) => {
        const map = new Map<string, string>()
        if (ctx?.byCode) {
          for (const [code, d] of ctx.byCode) {
            const line = String(d.line || '').trim()
            if (line) map.set(code, line)
          }
        }
        return map
      })
      .catch(() => new Map<string, string>()),
    5000,
    new Map<string, string>(),
  )
  const [repairRes, stopOutcome, lineByCode] = await Promise.all([
    repairPromise,
    stopPromise,
    linePromise,
  ])
  const dailyStop = stopOutcome.kind === 'ok' ? stopOutcome.v : null
  if (stopOutcome.kind === 'timeout') {
    gaps.push(
      `停机旁证超过 ${Math.round(DOWNTIME_BUDGET_MS / 1000)}s 未齐，本包先按维修账出稿（不编造停机小时）。`,
    )
  } else if (stopOutcome.kind === 'err') {
    gaps.push(`停机旁证暂不可用：${stopOutcome.msg}`)
  }

  const tickets = repairRes.items
  if (repairRes.truncated) {
    gaps.push(
      `维修单已截断：MES 约 ${repairRes.totalRows || '≥' + repairRes.rowsFetched} 行，本包取回 ${repairRes.rowsFetched} 行；计数为已取样本。`,
    )
  }

  const enriched = tickets.map((t) => {
    const workshop = resolveTicketWorkshop(t, lineByCode)
    return { ...t, workshop }
  })

  const faultMap = new Map<string, number>()
  const wsMap = new Map<string, number>()
  const eqMap = new Map<string, number>()
  const openWsMap = new Map<string, number>()
  const openFaultMap = new Map<string, number>()
  let openTotal = 0
  let unknownWs = 0
  for (const t of enriched) {
    const fault = String(t.faultName || t.faultCode || '未填故障类型').trim() || '未填故障类型'
    const ws = t.workshop || '未知车间'
    if (ws === '未知车间') unknownWs += 1
    const code = String(t.equipmentCode || '').trim()
    bump(faultMap, fault)
    bump(wsMap, ws)
    if (code) bump(eqMap, code)
    if (isOpenTicket(t)) {
      openTotal += 1
      bump(openWsMap, ws)
      bump(openFaultMap, fault)
    }
  }

  const nameMap = buildNameMap(enriched)
  for (const t of enriched) {
    const code = String(t.equipmentCode || '').trim()
    if (!code) continue
    const prev = nameMap.get(code)
    if (prev && t.workshop && t.workshop !== '未知车间') prev.workshop = t.workshop
  }
  const openMap = openCountByCode(enriched)
  const workshopByCode = new Map<string, string>()
  for (const [code, meta] of nameMap) {
    if (meta.workshop && meta.workshop !== '未知车间') workshopByCode.set(code, meta.workshop)
  }
  const rawActors = buildBadActors(enriched, { limit: 8, workshopByCode })
  const recurrenceItems = slimBadActors(rawActors, nameMap, openMap)

  const by_fault = topCounted(faultMap, 10).map((r) => ({ fault: r.key, value: r.value }))
  const by_workshop = topCounted(wsMap, 10).map((r) => ({ workshop: r.key, value: r.value }))
  if (enriched.length && unknownWs === enriched.length) {
    gaps.push('维修单未带车间，且设备名无法解析车间前缀；车间分布可能不准。')
  }
  const by_equipment = topCounted(eqMap, 10).map((r) => {
    const code = r.key
    const meta = nameMap.get(code)
    return {
      equipment: equipDisplayName(meta?.name || code, code),
      code,
      value: r.value,
    }
  })
  const open_by_workshop = topCounted(openWsMap, 10).map((r) => ({
    workshop: r.key,
    value: r.value,
  }))
  const open_by_fault = topCounted(openFaultMap, 10).map((r) => ({ fault: r.key, value: r.value }))

  const repairOk = enriched.length > 0
  if (!repairOk) gaps.push('近 30 天维修池为空或未取到；本包不编造单量。')
  else if (!by_fault.length) gaps.push('近 30 天窗口内暂无带故障类型的维修单。')

  const stopByDate = new Map<string, number>()
  const stopByWs = new Map<string, number>()
  if (dailyStop) {
    for (const row of dailyStop.rows || []) {
      if (!(row.hours > 0)) continue
      stopByDate.set(row.date, round2((stopByDate.get(row.date) || 0) + row.hours))
      const ws = String(row.workshop || '').trim() || '未知车间'
      stopByWs.set(ws, round2((stopByWs.get(ws) || 0) + row.hours))
    }
    for (const g of dailyStop.gaps || []) gaps.push(g)
  }
  const by_date = [...stopByDate.entries()]
    .map(([date, hours]) => ({ date, hours: round2(hours) }))
    .filter((r) => r.hours > 0)
    .sort((a, b) => a.date.localeCompare(b.date))
  const stop_by_workshop = topCounted(stopByWs, 10).map((r) => ({
    workshop: r.key,
    hours: round2(r.value),
  }))
  const total_hours = by_date.length ? round2(by_date.reduce((a, b) => a + b.hours, 0)) : null

  if (!dailyStop) {
    /* already gapped */
  } else if (!by_date.length) {
    gaps.push('近 10 天窗口内暂无有据停机日；拍板以维修账为准，不因缺旁证停决策。')
  } else if (by_date.length < DOWNTIME_DAYS) {
    gaps.push(`有据停机日 ${by_date.length} 天（不足 ${DOWNTIME_DAYS} 天不补 0）。`)
  }
  gaps.push('本分析以维修故障为主账；停机小时仅为后果旁证，不是全厂稼动趋势。')

  const topFaultName = by_fault[0]?.fault || ''
  const descPack = buildFaultDescTop(enriched, topFaultName, 8)

  const fault_class = {
    ok: repairOk,
    total: repairOk ? enriched.length : null,
    by_fault,
    desc_top: descPack.rows,
    common_phrases: descPack.common,
    desc_noise: descPack.noise,
    desc_valid: descPack.valid,
    desc_gap: descPack.gap,
    gaps: [] as string[],
  }
  const fault_hot = {
    ok: by_workshop.length > 0 || by_equipment.length > 0,
    by_workshop,
    by_equipment,
    gaps: [] as string[],
  }
  const repair_open = {
    ok: repairOk,
    total: repairOk ? openTotal : null,
    by_workshop: open_by_workshop,
    by_fault: open_by_fault,
    gaps: [] as string[],
  }
  const downtime_impact = {
    ok: Boolean(dailyStop) && (by_date.length > 0 || stop_by_workshop.length > 0),
    by_date,
    by_workshop: stop_by_workshop,
    total_hours,
    gaps: [] as string[],
  }
  const recurrence = { ok: recurrenceItems.length > 0, items: recurrenceItems }

  const must_decide = buildMustDecide({
    recurrence: recurrenceItems,
    openTopWs: repair_open.by_workshop[0] || null,
    openTotal: repair_open.total,
    topFault: by_fault[0] || null,
    descTop: descPack.rows,
  })

  const actions = buildActions({
    must: must_decide,
    topFault: by_fault[0] || null,
    descNoise: descPack.noise,
    common: descPack.common,
    openTopWs: repair_open.by_workshop[0] || null,
    stopTopWs: downtime_impact.by_workshop[0] || null,
  })

  const faultPts = fault_class.by_fault.map((r) => ({ category: r.fault, value: r.value }))
  const wsPts = fault_hot.by_workshop.map((r) => ({ category: r.workshop, value: r.value }))
  const eqPts = fault_hot.by_equipment.map((r) => ({
    category: r.equipment.length > 18 ? r.equipment.slice(0, 18) + '…' : r.equipment,
    value: r.value,
  }))
  const openPts = repair_open.by_workshop.map((r) => ({ category: r.workshop, value: r.value }))
  const stopWsPts = downtime_impact.by_workshop.map((r) => ({
    category: r.workshop,
    value: r.hours,
  }))

  const [faultChart, wsChart, eqChart, openChart, stopWsChart] = await Promise.all([
    chartPointsWorthShowing(faultPts)
      ? buildCategoryChartMarkdown(`近${REPAIR_DAYS}天故障类型占比`, faultPts, { type: 'pie' })
      : Promise.resolve(''),
    chartPointsWorthShowing(wsPts)
      ? buildCategoryChartMarkdown(`近${REPAIR_DAYS}天维修按车间`, wsPts, { type: 'column' })
      : Promise.resolve(''),
    chartPointsWorthShowing(eqPts)
      ? buildCategoryChartMarkdown(`近${REPAIR_DAYS}天维修设备 Top`, eqPts, { type: 'column' })
      : Promise.resolve(''),
    chartPointsWorthShowing(openPts)
      ? buildCategoryChartMarkdown('未闭环维修按车间占比', openPts, { type: 'pie' })
      : Promise.resolve(''),
    chartPointsWorthShowing(stopWsPts)
      ? buildCategoryChartMarkdown(`近${DOWNTIME_DAYS}天停机按车间（旁证）`, stopWsPts, {
          type: 'pie',
        })
      : Promise.resolve(''),
  ])

  const base = {
    ok: true as const,
    brief_version: 7,
    asOf,
    source: { ...sourceLite, label: friendlySource(sourceLite.label) },
    window: {
      label: `近${REPAIR_DAYS}天`,
      days: REPAIR_DAYS,
      downtimeDays: DOWNTIME_DAYS,
    },
    fault_class,
    fault_hot,
    recurrence,
    repair_open,
    downtime_impact,
    must_decide,
    actions,
    gaps,
  }

  const usage =
    '把 report_markdown 原样给领导：少改字、不改数字、保留图与必断表。' +
    '禁止复述接口名、UUID、JSON；禁止编造故障机理；停机旁证缺日不要补成 0；单机细因指引侧栏根因研判。'

  const pack: LossReviewPack = {
    ...base,
    usage,
    report_markdown: renderMarkdown(base, {
      fault: faultChart,
      workshop: wsChart,
      equipment: eqChart,
      open: openChart,
      stopWs: stopWsChart,
    }),
  }
  packCache = { at: Date.now(), pack }
  return pack
}
