/**
 * KB 未命中结构化空态：只说缺什么、补什么、相似单怎么对照。
 * 禁止编造根因/换件；纯函数，供研判结果附加字段。
 */
import { isProcessOnlyFaultDesc } from './repair_relevance.js'
import type { KbMissGuide, RepairTicket } from './types.js'

const PART_RE = /部位|位置|工位|轴|泵|阀|电机|马达|轴承|液压|气压|气缸|电路|电气|主板|伺服|丝杆|导轨|刀|夹具|冷却|油路|气管/
const SYMPTOM_RE =
  /异响|噪音|漏油|漏气|发热|过热|振动|抖动|停转|不转|卡死|卡住|报警|告警|跳闸|断线|掉线|压力|温度|转速|无法启动|起不来|失灵/
const ALARM_RE = /报警码|告警码|fault\s*code|error\s*code|[A-Z]{2,}\d{2,}|\d{3,}/i

export type KbMissGuideInput = {
  faultDesc: string
  faultCode?: string
  faultName?: string
  kbError?: string
  /** 已有历史旁证升格根因时，文案改为「可对照」而非「先补」 */
  hasHistoryRoot?: boolean
  similar?: Array<{
    ticket: RepairTicket
    score: number
    why: string
  }>
}

function hasPart(desc: string): boolean {
  return PART_RE.test(desc)
}

function hasSymptom(desc: string): boolean {
  return SYMPTOM_RE.test(desc)
}

function hasAlarmHint(desc: string, faultCode?: string): boolean {
  if (ALARM_RE.test(desc)) return true
  const code = String(faultCode || '').trim()
  return !!(code && code !== '未分类' && code.length >= 2)
}

/**
 * 仅在知识库未采纳时调用。返回结构化空态指引；不生成根因。
 */
export function buildKbMissGuide(input: KbMissGuideInput): KbMissGuide {
  const desc = String(input.faultDesc || '').trim()
  const err = String(input.kbError || '').trim()
  const processOnly = !!desc && isProcessOnlyFaultDesc(desc)
  const missing: string[] = []
  const suggest: string[] = []

  if (err === 'ticket_not_found') {
    return {
      title: '无法研判',
      reason: 'MES 中未找到该维修单',
      missing: ['有效的待研判维修单'],
      suggest: ['回到左侧队列刷新后重选工单'],
      similar: [],
    }
  }

  if (err === 'not_configured') {
    return {
      title: '知识库不可用',
      reason: '未配置鼎泰 AI 诊断地址（dingtai_ai.base_url）',
      missing: ['知识库诊断服务配置'],
      suggest: ['到系统设置对应页配置诊断地址后再研判（不改 MES）'],
      similar: [],
    }
  }

  if (!desc || err === 'empty_fault_desc') {
    missing.push('故障现象描述（CREPAIR_DESC）')
    suggest.push('在 MES 写清：哪个部位、什么现象（异响/漏油/停转/报警等）')
    suggest.push('若有面板报警码或故障类型，一并写上')
  } else if (processOnly) {
    missing.push('真实设备故障现象（当前是流程/台账话术）')
    suggest.push(`把「${desc}」改成现场能看见的异常，例如「主轴异响」「液压站漏油」`)
    suggest.push('不要只用「重复开单 / 误报 / 已修好」这类流程说明当描述')
  } else {
    if (desc.length < 8) {
      missing.push('足够具体的故障描述（现过短）')
      suggest.push('补到至少能定位「部位 + 现象」的一句话')
    }
    if (!hasPart(desc)) {
      missing.push('故障部位 / 组件线索')
      suggest.push('注明部位：如主轴、液压站、伺服电机、气管接头等（按现场实际，勿编造）')
    }
    if (!hasSymptom(desc)) {
      missing.push('可观察的故障现象')
      suggest.push('注明现象：异响、振动、漏油、发热、停转、报警等')
    }
    if (!hasAlarmHint(desc, input.faultCode)) {
      missing.push('报警码或故障类型旁证')
      suggest.push('若机台有报警码 / MES 故障类型，写进描述便于知识库检索')
    }
    if (!missing.length) {
      missing.push('知识库可施工条目（描述已有，但库中无对应知识）')
      suggest.push('对照下方相似历史单，核对当时处置是否可复用')
      suggest.push('仍无把握时，以现场点检为准，不要按空结论换件')
    }
  }

  const similar = (input.similar || []).slice(0, 3).map((s) => ({
    repairCode: s.ticket.repairCode || s.ticket.id,
    equipmentName: s.ticket.equipmentName || s.ticket.equipmentCode || '—',
    faultName: s.ticket.faultName || s.ticket.faultCode || '未分类',
    faultDesc: String(s.ticket.faultDesc || '').trim().slice(0, 120),
    score: s.score,
    why: s.why || '',
  }))

  let reason = '知识库未返回可写入根因/方案的施工知识'
  if (err === 'kb_no_hit') reason = '知识库声明无对应故障记录或无可施工步骤'
  else if (err === 'empty') reason = '知识库诊断无正文'
  else if (err === 'process_only_desc') reason = '描述偏流程说明，已拦截无关机械方案'
  else if (err && err !== 'rejected' && err !== 'empty_fault_desc') {
    reason = `知识库未采纳（${err}）`
  } else if (processOnly) {
    reason = '描述不足以支撑设备故障研判'
  }

  const title = input.hasHistoryRoot
    ? '知识库未命中 · 可对照相似旁证'
    : '知识库未命中 · 先补证据'

  return {
    title,
    reason,
    missing,
    suggest,
    similar,
  }
}
