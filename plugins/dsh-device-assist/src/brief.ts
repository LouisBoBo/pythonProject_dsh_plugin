/**
 * 今日必断：MES 证据 → 大白话告诉领导拍什么。
 * 禁止编造未出现的测点/金额。
 */
import { buildOverview, currentSource } from './adapters/device_api.js'
import { runDiagnose } from './diagnose.js'
import type { DiagnoseResult, LeadershipBrief, PdMAction, RootCauseItem } from './types.js'
import { shanghaiIso } from './util.js'

function plainCause(cause: string): string {
  const s = String(cause || '').trim()
  if (!s) return '暂时还说不准具体原因'
  if (/稼动|oee/i.test(s) && /超阈|0%|偏低/.test(s)) return '机器几乎没在干活（稼动很低或停着）'
  if (/离线|停机/.test(s)) return '机器现在是停着或连不上的'
  if (/维修|未闭环|派工/.test(s)) return '还有维修单没处理完'
  if (/保养|待检|点检/.test(s)) return '该保养/点检了还没做'
  if (/超阈/.test(s)) return s.replace(/超阈/g, '超出正常范围')
  return s
}

function oneLineSummary(params: {
  needing: number
  pdmDue: number
  decisions: LeadershipBrief['decisions']
}): string {
  const n = params.decisions.length
  if (!n && !params.needing && !params.pdmDue) return '这会儿没有特别急着要拍的板。'
  return `有 ${n} 台要你拍板，${params.needing} 台情况不对劲，${params.pdmDue} 台最好三天内保养一下。`
}

function ifIgnoreText(d: DiagnoseResult): string {
  const risk = d.health.downtimeRisk
  const win = d.health.pdmWindowDays
  const loss = d.health.lossYuanPerShift
  if (loss > 0) {
    return `这班大概还得再亏 ¥${loss.toLocaleString('zh-CN')}（系统有单价才算，没有就不瞎编）。`
  }
  if (win === 0 || risk >= 70) {
    return '很容易突然停机，耽误这班产量和交期。'
  }
  if (win <= 3) {
    return `过了 ${win || 3} 天还不管，小毛病容易变成突然停机。`
  }
  return '这几天还能撑，但别忘了按计划看看，别积成大毛病。'
}

function renderMarkdown(brief: Omit<LeadershipBrief, 'markdown'>): string {
  const blocks: string[] = [
    '# 今日必断（少突然停机）',
    '',
    `- 时间：${brief.asOf}`,
    `- 数据从哪来：${brief.source.label}`,
    `- 说明：${brief.source.note}`,
    '',
    '## 一句话',
    '',
    brief.headline,
    '',
    '## 今天要拍的板',
    '',
  ]
  for (const d of brief.decisions) {
    blocks.push(`### ${d.rank}. ${d.deviceName}`)
    blocks.push('')
    blocks.push(`- **问你一句**：${d.ask}`)
    blocks.push(`- **为啥**：${d.why}`)
    blocks.push(`- **把握大概**：${Math.round(d.confidence * 100)}%（有几成把握，不是百分百）`)
    blocks.push(`- **不管会怎样**：${d.ifIgnore}`)
    blocks.push('')
    blocks.push('**原因（有据可查）**')
    for (const c of d.rootCauses) {
      blocks.push(`${c.rank}. ${plainCause(c.cause)}（把握约 ${Math.round(c.confidence * 100)}%）`)
      blocks.push(`   - 依据：${c.evidence}`)
    }
    blocks.push('')
    blocks.push('**建议怎么做**')
    if (!d.pdm.length) blocks.push('- （暂无）')
    for (const p of d.pdm) {
      blocks.push(`- ${p.action}`)
      blocks.push(`  - 依据：${p.evidence}`)
      if (p.expectedLossAvoidYuan > 0) {
        blocks.push(`  - 能少亏：约 ¥${p.expectedLossAvoidYuan.toLocaleString('zh-CN')}/班`)
      }
    }
    blocks.push('')
  }
  blocks.push('## 说在前面')
  blocks.push('')
  blocks.push('- 没有单价就不写金额，绝不瞎编。')
  blocks.push('- 原因只认系统里查到的维修/保养/稼动等证据。')
  blocks.push('')
  return blocks.join('\n')
}

export async function buildLeadershipBrief(limit = 3): Promise<LeadershipBrief> {
  const n = Math.min(5, Math.max(1, Math.round(limit) || 3))
  const ov = await buildOverview()
  const source = currentSource()
  const ranked = ov.devices
    .slice()
    .sort((a, b) => b.health.downtimeRisk - a.health.downtimeRisk || a.health.score - b.health.score)
    .slice(0, n)

  const decisions: LeadershipBrief['decisions'] = []
  for (let i = 0; i < ranked.length; i++) {
    const row = ranked[i]
    const diag = await runDiagnose(row.id, 30, { useLlm: false })
    const topCause = diag.rootCauses[0]
    const topPdm = diag.pdm[0]
    const ask =
      row.health.pdmWindowDays === 0 || row.health.level === 'offline' || row.health.criticalAlarms > 0
        ? `「${row.name}」要不要马上派人去看，把没做完的维修/保养收尾？`
        : row.health.pdmWindowDays <= 3
          ? `「${row.name}」要不要在 ${row.health.pdmWindowDays} 天内安排一次保养？`
          : `「${row.name}」先放进本周观察名单行不行？`
    const whyParts = [
      !row.online || row.health.level === 'offline'
        ? '这台现在看着是停着或连不上的。'
        : `这台状况评分大概 ${row.health.score}，突然停机风险 ${row.health.downtimeRisk}。`,
      topCause ? `主要是因为：${plainCause(topCause.cause)}。` : '',
      topPdm ? `建议：${topPdm.action}` : '',
    ].filter(Boolean)

    decisions.push({
      rank: i + 1,
      deviceId: row.id,
      deviceName: row.name,
      ask,
      why: whyParts.join(''),
      rootCauses: diag.rootCauses.map((c) => ({
        ...c,
        cause: plainCause(c.cause),
      })) as RootCauseItem[],
      pdm: diag.pdm as PdMAction[],
      ifIgnore: ifIgnoreText(diag),
      evidence: diag.evidence.slice(0, 10),
      confidence: diag.confidence,
    })
  }

  const pdmDue = ov.mission.pdm.immediate + ov.mission.pdm.within3d
  const base = {
    asOf: shanghaiIso(),
    source,
    headline: oneLineSummary({
      needing: ov.mission.rootCause.devicesNeedingDiag,
      pdmDue,
      decisions,
    }),
    decisions,
    plant: {
      coveragePct: ov.mission.collect.coveragePct,
      avgScore: ov.mission.health.avgScore,
      unplannedRiskPlant: ov.mission.loss.unplannedRiskPlant,
      needingDiag: ov.mission.rootCause.devicesNeedingDiag,
      pdmDue,
    },
  }
  return { ...base, markdown: renderMarkdown(base) }
}
