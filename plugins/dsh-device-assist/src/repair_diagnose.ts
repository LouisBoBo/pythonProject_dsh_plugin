import { callDingtaiAiDiagnose } from './adapters/dingtai_ai_diagnose.js'
import { loadConfig } from './config.js'
import { noteRepairDiagnosePendingHit, recordAiJudge } from './metrics.js'
import { buildKbMissGuide } from './repair_kb_miss.js'
import { findSimilarRepairs } from './repair_similar.js'
import {
  assessKbAgainstFault,
  historyDescRelevant,
  isProcessOnlyFaultDesc,
} from './repair_relevance.js'
import { getRepairTicket, listRepairPoolForSimilar } from './repair_tickets.js'
import type { RepairDiagnoseResult, RepairEvidenceRef, RepairTicket } from './types.js'
import { clamp, shanghaiIso } from './util.js'

function kbRefs(raw: string, conversationId: string): RepairEvidenceRef[] {
  if (!raw.trim()) return []
  return [
    {
      source: 'kb',
      ref: conversationId || 'kb-diagnose',
      title: '设备维修知识库 · AI 诊断原文',
      snippet: raw.slice(0, 480),
    },
  ]
}

export async function runRepairDiagnose(input: {
  ticketId: string
  faultDesc?: string
  user?: string
}): Promise<RepairDiagnoseResult> {
  const thinkLog: string[] = []
  const ticketId = String(input.ticketId || '').trim()
  thinkLog.push('读取 MES 维修工单…')
  const ticket = await getRepairTicket(ticketId)
  if (!ticket) {
    return {
      ticketId,
      equipmentCode: '',
      asOf: shanghaiIso(),
      summary: '未找到维修工单',
      confidence: 0,
      rootCauses: [],
      solutions: [],
      kb: { ok: false, hit: false, rawSummary: '', hits: [], error: 'ticket_not_found' },
      similar: [],
      gaps: ['MES 中未找到该维修单，请刷新待研判队列'],
      kbMissGuide: buildKbMissGuide({ faultDesc: '', kbError: 'ticket_not_found' }),
      thinkLog,
      llmUsed: false,
    }
  }

  // 以 MES 工单描述为准，禁止客户端覆盖已有 CREPAIR_DESC（防篡改检索输入）
  const mesDesc = String(ticket.faultDesc || '').trim()
  const faultDesc = mesDesc || String(input.faultDesc || '').trim()
  if (!faultDesc) {
    thinkLog.push('工单无故障描述，跳过知识库诊断')
    return {
      ticketId: ticket.id,
      equipmentCode: ticket.equipmentCode,
      asOf: shanghaiIso(),
      summary: '缺少故障描述，无法做有据研判',
      confidence: 0,
      rootCauses: [],
      solutions: [],
      kb: { ok: false, hit: false, rawSummary: '', hits: [], error: 'empty_fault_desc' },
      similar: [],
      gaps: [
        '当前维修单无故障描述（CREPAIR_DESC）。请在 MES 补全报修说明后再研判，禁止凭空推断。',
      ],
      kbMissGuide: buildKbMissGuide({
        faultDesc: '',
        faultCode: ticket.faultCode,
        faultName: ticket.faultName,
        kbError: 'empty_fault_desc',
      }),
      thinkLog,
      llmUsed: false,
    }
  }

  thinkLog.push(`故障描述：「${faultDesc.slice(0, 80)}${faultDesc.length > 80 ? '…' : ''}」`)
  thinkLog.push('并行：调用维修知识库 AI 诊断 + 检索 MES 历史相似工单…')

  const [kbRaw, pool] = await Promise.all([
    callDingtaiAiDiagnose({
      repairId: ticket.repairId,
      equipmentCode: ticket.equipmentCode,
      equipmentName: ticket.equipmentName,
      faultDesc,
      user: String(input.user || 'device-assist'),
    }),
    listRepairPoolForSimilar(180),
  ])

  const similar = findSimilarRepairs(ticket, pool, 3)
  thinkLog.push(
    kbRaw.ok
      ? `知识库诊断返回成功（分析 ${kbRaw.analysisLines.length} 条 / 方案 ${kbRaw.solutionLines.length} 条）`
      : `知识库诊断未命中或失败：${kbRaw.error || 'unknown'}`,
  )
  thinkLog.push(
    similar.length
      ? `历史相似工单命中 ${similar.length} 条（Top 分 ${similar[0].score}）`
      : '历史相似工单无达标结果（阈值 0.25）',
  )

  const hits = kbRaw.ok ? kbRefs(kbRaw.diagnosis, kbRaw.conversationId) : []
  const rootCauses: RepairDiagnoseResult['rootCauses'] = []
  const solutions: RepairDiagnoseResult['solutions'] = []
  const gaps: string[] = []

  let kbAccepted = false
  let gateReason = ''
  if (kbRaw.ok) {
    const gate = assessKbAgainstFault(
      faultDesc,
      kbRaw.analysisLines,
      kbRaw.solutionLines,
    )
    gateReason = gate.reason
    thinkLog.push(
      gate.rejected
        ? gate.reason === 'kb_no_hit'
          ? '知识库声明无对应故障记录/无可施工步骤 → 视为未命中，不写入根因与解决方案'
          : `相关性门禁：拦截知识库结论（${gate.reason}，相关度 ${gate.relevance}）——不作处置依据`
        : `相关性门禁：通过（相关度 ${gate.relevance}），采纳分析 ${gate.keepAnalysis.length} / 方案 ${gate.keepSolutions.length}`,
    )

    if (!gate.rejected) {
      kbAccepted = true
      gate.keepAnalysis.slice(0, 3).forEach((line, i) => {
        rootCauses.push({
          rank: i + 1,
          cause: line.slice(0, 160),
          evidence: '维修知识库 AI 诊断（已核对描述相关）',
          confidence: clamp(0.55 + gate.relevance * 0.25 - i * 0.1, 0.3, 0.82),
          refs: hits,
        })
      })
      gate.keepSolutions.slice(0, 8).forEach((step) => {
        const cleaned = String(step || '')
          .replace(/^参考工单\s*\S+[：:]\s*/i, '')
          .trim()
        if (cleaned) solutions.push({ step: cleaned, refs: hits })
      })
    } else if (gate.reason === 'kb_no_hit') {
      gaps.push(
        '知识库未命中本故障的可施工知识（仅返回「无记录/暂无步骤」类说明）。此类原文只留在证据链，不写入根因排序与解决方案。',
      )
    } else {
      gaps.push(
        gate.reason === 'process_only_desc'
          ? `本单描述「${faultDesc}」偏流程/台账说明，不是可修的设备故障现象。知识库返回的机械处置与描述无关，已拦截，禁止据此换件施工。`
          : `知识库返回内容与本单故障描述相关度不足（${gate.relevance}），已拦截根因与方案，避免误导现场。请在 MES 补写真实故障现象（部位、异响/停转/报警码等）后再研判。`,
      )
    }
  } else {
    gaps.push(
      kbRaw.error === 'not_configured'
        ? '未配置 dingtai_ai.base_url'
        : kbRaw.error === 'empty'
          ? '知识库诊断无正文'
          : `知识库诊断不可用：${kbRaw.error}`,
    )
  }

  // 历史旁证升格为根因：必须描述本身相关；流程单不借同机历史硬套机械根因
  if (!rootCauses.length && !isProcessOnlyFaultDesc(faultDesc)) {
    for (const s of similar) {
      const otherDesc = s.ticket.faultDesc || s.ticket.faultName || ''
      if (!historyDescRelevant(faultDesc, otherDesc, 0.12)) {
        thinkLog.push(
          `旁证工单 ${s.ticket.repairCode} 描述相关不足，不升格为根因（${s.why}）`,
        )
        continue
      }
      const ref: RepairEvidenceRef = {
        source: 'history',
        ref: s.ticket.repairCode,
        title: `${s.ticket.equipmentName} · ${s.ticket.faultName}`,
        snippet: otherDesc.slice(0, 200),
      }
      rootCauses.push({
        rank: 1,
        cause: (s.ticket.faultDesc || s.ticket.faultName || '历史相似故障').slice(0, 160),
        evidence: `相似工单旁证（描述相关 · ${s.why}，分 ${s.score}）`,
        confidence: clamp(s.score * 0.55, 0.2, 0.48),
        refs: [ref],
      })
      break
    }
  } else if (!rootCauses.length && isProcessOnlyFaultDesc(faultDesc)) {
    thinkLog.push('流程类描述：不引用同机历史机械故障作根因')
  }

  if (isProcessOnlyFaultDesc(faultDesc) && !solutions.length) {
    solutions.push({
      step: `请在 MES 补全真实设备故障现象（部位、异响/停转/报警等）后再研判。当前「${faultDesc}」不能支撑更换零件类方案。`,
      refs: [],
    })
    if (!rootCauses.length) {
      rootCauses.push({
        rank: 1,
        cause: `报修描述为流程说明（「${faultDesc}」），证据不足以判定设备故障根因`,
        evidence: 'MES 本单原文',
        confidence: 0.35,
        refs: [],
      })
    }
  }

  if (!rootCauses.length && !solutions.length) {
    gaps.push('知识库与历史工单均无与本单描述相关的可用命中，不生成臆测根因')
    thinkLog.push('双源皆空或均被门禁拦截 → 置信度 0')
  } else if (kbAccepted || rootCauses.length) {
    thinkLog.push('仅输出与本单描述相关的根因/方案')
  }

  let confidence = 0
  if (kbAccepted && similar.length) {
    confidence = clamp(0.4 + 0.25 * 0.8 + 0.2 * similar[0].score, 0, 0.88)
  } else if (kbAccepted) {
    confidence = clamp(0.55, 0, 0.72)
    gaps.push('无相似历史工单旁证')
  } else if (rootCauses.length && !isProcessOnlyFaultDesc(faultDesc)) {
    confidence = clamp(0.28 + similar[0]?.score * 0.15, 0, 0.48)
    gaps.push('仅历史工单参考，知识库未采纳（未命中或相关不足）')
  } else if (isProcessOnlyFaultDesc(faultDesc)) {
    confidence = 0.2
  }

  const summary = kbAccepted
    ? rootCauses[0]?.cause || kbRaw.analysisLines[0] || kbRaw.diagnosis.slice(0, 160)
    : isProcessOnlyFaultDesc(faultDesc)
      ? `本单描述「${faultDesc}」偏流程说明，未给出设备故障现象；已拦截无关机械方案。请补全真实故障后再研判。`
      : gateReason === 'kb_no_hit' && rootCauses.length
        ? `知识库未命中可施工条目；已改用描述相关的历史旁证（${rootCauses[0].evidence}）`
        : gateReason === 'kb_no_hit'
          ? `知识库未命中「${faultDesc}」的可施工知识，不编写根因与方案。可对照右侧相似工单自行核实。`
          : rootCauses.length
            ? `知识库未采纳；已找到描述相关的历史旁证（${rootCauses[0].evidence}）`
            : '证据与本单描述不相关或不足，未给出可施工根因/方案'

  const asOf = shanghaiIso()
  const eligibleForHit =
    (rootCauses.length > 0 || solutions.length > 0) &&
    !(isProcessOnlyFaultDesc(faultDesc) && !kbAccepted)

  try {
    if (kbAccepted || (rootCauses.length && !isProcessOnlyFaultDesc(faultDesc))) {
      recordAiJudge(loadConfig().dataRoot)
    }
  } catch {
    /* ignore */
  }

  try {
    noteRepairDiagnosePendingHit(ticket.id, asOf, eligibleForHit)
  } catch {
    /* ignore */
  }

  const kbError = kbRaw.ok
    ? kbAccepted
      ? undefined
      : gateReason === 'kb_no_hit'
        ? 'kb_no_hit'
        : gateReason || 'rejected'
    : kbRaw.error

  const kbMissGuide = kbAccepted
    ? null
    : buildKbMissGuide({
        faultDesc,
        faultCode: ticket.faultCode,
        faultName: ticket.faultName,
        kbError,
        hasHistoryRoot: rootCauses.length > 0,
        similar,
      })

  return {
    ticketId: ticket.id,
    equipmentCode: ticket.equipmentCode,
    asOf,
    summary,
    confidence,
    rootCauses,
    solutions,
    kb: {
      ok: kbRaw.ok,
      hit: kbAccepted,
      rawSummary: kbRaw.diagnosis,
      hits: kbAccepted ? hits : [],
      error: kbError,
    },
    similar,
    gaps,
    kbMissGuide,
    thinkLog,
    llmUsed: false,
  }
}

export type { RepairTicket }
