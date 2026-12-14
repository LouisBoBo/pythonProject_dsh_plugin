import { getDevice } from './adapters/device_api.js'
import { loadConfig } from './config.js'
import { runDiagnose } from './diagnose.js'
import { addReport, writeReportFile } from './store.js'
import type { DiagnoseResult, ReportRecord } from './types.js'
import { safeFileToken, shanghaiIso } from './util.js'

function renderMarkdown(deviceName: string, deviceId: string, meta: { mesCode: string; assetCode: string; line: string }, diag: DiagnoseResult): string {
  const causes = diag.rootCauses
    .slice()
    .sort((a, b) => a.rank - b.rank)
    .map(
      (c) =>
        `${c.rank}. ${c.cause}（置信度 ${(c.confidence * 100).toFixed(0)}%）\n` +
        `   - 证据：${c.evidence}` +
        (c.refs?.length ? `\n   - 引用：${c.refs.join(', ')}` : ''),
    )
    .join('\n')
  const evidence = diag.evidence.map((e) => `- ${e}`).join('\n')
  const actions = diag.actions.map((a, i) => `${i + 1}. ${a}`).join('\n')
  const pdm = (diag.pdm || [])
    .map(
      (p, i) =>
        `${i + 1}. [${p.urgency}/${p.windowDays}日] ${p.action}\n` +
        `   - 证据：${p.evidence}\n` +
        `   - 预计可规避损失：¥${Number(p.expectedLossAvoidYuan || 0).toLocaleString('zh-CN')}/班`,
    )
    .join('\n')
  const gaps = diag.gaps.map((g) => `- ${g}`).join('\n')
  return [
    '# 设备诊断报告',
    '',
    `- 设备：${deviceName}（\`${deviceId}\`）`,
    `- 产线：${meta.line}`,
    `- MES：${meta.mesCode}`,
    `- ERP 资产：${meta.assetCode}`,
    `- 时间窗采样：${diag.asOf}`,
    `- 生成时间：${shanghaiIso()}`,
    `- 诊断引擎：${diag.llmUsed ? 'LLM+证据' : '规则+证据'}`,
    `- 结论置信度：${(diag.confidence * 100).toFixed(0)}%`,
    '',
    '## 结论摘要',
    '',
    diag.summary,
    '',
    '## 证据',
    '',
    evidence || '- （无）',
    '',
    '## 健康状态',
    '',
    `- 健康分：${diag.health.score}（置信度 ${(diag.health.confidence * 100).toFixed(0)}%）`,
    `- 等级：${diag.health.level}`,
    diag.health.unplannedStopHours > 0
      ? `- 停机风险：${diag.health.downtimeRisk} · 今日非计划停机 ${diag.health.unplannedStopHours}h`
      : `- 停机风险：${diag.health.downtimeRisk} · 班次损失 ¥${diag.health.lossYuanPerShift.toLocaleString('zh-CN')}`,
    `- OEE：${(diag.health.oee * 100).toFixed(1)}%（可用 ${(diag.health.availability * 100).toFixed(1)}% · 表现 ${(diag.health.performance * 100).toFixed(1)}% · 质量 ${(diag.health.quality * 100).toFixed(1)}%）`,
    `- 未关闭告警：${diag.health.openAlarms}（严重 ${diag.health.criticalAlarms}）`,
    `- 公式：${diag.health.formulaNote}`,
    '',
    '## 可能根因（按可能性排序）',
    '',
    causes || '- （无）',
    '',
    '## 预测性维护',
    '',
    pdm || '- （无）',
    '',
    '## 建议动作',
    '',
    actions || '- （无）',
    '',
    '## 数据缺口与风险',
    '',
    gaps || '- （无）',
    '',
  ].join('\n')
}

export async function generateReport(deviceId: string, windowMin = 30): Promise<{
  report: ReportRecord
  markdown: string
  diagnose: DiagnoseResult
}> {
  const id = String(deviceId || '').trim()
  const device = await getDevice(id)
  const diagnose = await runDiagnose(id, windowMin)
  const markdown = renderMarkdown(device.name, device.id, {
    mesCode: device.mesCode,
    assetCode: device.assetCode,
    line: device.line,
  }, diagnose)
  const cfg = loadConfig()
  // device.id 可能来自 MES GUID；落盘前走 safeFileToken，避免路径穿越
  const reportId = `rpt-${safeFileToken(device.id)}-${Date.now()}`
  const path = writeReportFile(cfg.dataRoot, reportId, markdown)
  const report = addReport(cfg.dataRoot, {
    id: reportId,
    deviceId: device.id,
    deviceName: device.name,
    createdAt: shanghaiIso(),
    status: 'succeeded',
    title: `${device.name} 诊断报告`,
    path,
  })
  return { report, markdown, diagnose }
}
