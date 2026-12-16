/**
 * 保养 / 点检待办行归一化（MES 只读）。
 *
 * 鼎泰实测字段（2026-12-15 GetWaitingTasks）：
 *   CID, CWC_NO, CWC_NAME, CTEMP_NAME, CTEMP_NO,
 *   CTASK_TAG（周期如「3次/班->第1次」）,
 *   CTASK_STAND_TIME_S / CTASK_STAND_TIME_E（标准任务窗）,
 *   CPARENT_WC_NO, CSTATUS（点检）
 * 旧候选键保留作兼容；缺日期写 gaps，禁止猜 dueAt。
 */
import type { MaintTaskKind, MaintTaskRow } from '../types.js'

type JsonRow = Record<string, unknown>

function str(v: unknown): string {
  return v == null ? '' : String(v).trim()
}

function pickStr(row: JsonRow, keys: string[]): string {
  for (const k of keys) {
    const v = str(row[k])
    if (v) return v
  }
  return ''
}

/** 从行里扫设备编码（含「编号」类中文键） */
function pickEquipmentCode(row: JsonRow): string {
  const direct = pickStr(row, [
    'CWC_NO',
    'ENo',
    'CEQUIPMENT_CODE',
    'EquipmentNo',
    'EquipmentCode',
    'WC_NO',
    '设备编号',
  ])
  if (direct) return direct
  for (const [k, raw] of Object.entries(row)) {
    if (!/NO|CODE|编号/i.test(k)) continue
    const v = str(raw)
    if (v && (v.includes('/') || v.includes('.'))) return v
  }
  return ''
}

/**
 * 计划/到期原文：优先标准任务窗右端（鼎泰 CTASK_STAND_TIME_E），
 * 其次左端与历史候选键。
 */
function pickDueRaw(row: JsonRow, kind: MaintTaskKind): string {
  const keys =
    kind === 'inspect'
      ? [
          'CTASK_STAND_TIME_E',
          'CTASK_STAND_TIME_S',
          'CEND_TIME',
          'endTime',
          'EndTime',
          'CVALID_TIME',
          'CPLAN_DATE',
          'DueDate',
          'TaskDate',
          'CSTART_TIME',
          'startTime',
        ]
      : [
          'CTASK_STAND_TIME_E',
          'CTASK_STAND_TIME_S',
          'CVALID_TIME',
          'CPLAN_DATE',
          'DueDate',
          'TaskDate',
          'CEND_TIME',
          'PlanDate',
          'CPLAN_TIME',
          '有效期',
          '计划时间',
        ]
  return pickStr(row, keys)
}

function isClosedOrSkip(row: JsonRow): boolean {
  const status = pickStr(row, [
    'CSTATUS_NAME',
    'StatusName',
    'Status',
    'TaskStatus',
    '状态',
  ])
  if (status && /关闭|完成|已完成|不执行|作废|取消|CLOSED|DONE|SKIP/i.test(status)) {
    return true
  }
  // 鼎泰点检 CSTATUS 数字码：仅明确完成类时丢弃（1=待检常见）
  const code = pickStr(row, ['CSTATUS'])
  if (code && /^(2|3|9|99|DONE|CLOSED)$/i.test(code)) return true
  return false
}

function buildSnippet(parts: Array<string | null | undefined>): string {
  const seen = new Set<string>()
  const out: string[] = []
  for (const p of parts) {
    const s = String(p || '').trim()
    if (!s || seen.has(s)) continue
    seen.add(s)
    out.push(s)
  }
  return out.join(' · ')
}

export function normalizeMaintTaskRow(
  row: JsonRow,
  kind: MaintTaskKind,
): MaintTaskRow | null {
  if (isClosedOrSkip(row)) return null
  const equipmentCode = pickEquipmentCode(row)
  const gaps: string[] = []
  if (!equipmentCode) {
    gaps.push('缺设备编码')
    return null
  }
  const equipmentName = pickStr(row, [
    'CWC_NAME',
    'EName',
    'CEQUIPMENT_NAME',
    'EquipmentName',
    '设备名称',
  ])
  const taskId =
    pickStr(row, ['CID', 'Id', 'ID', 'TaskId', 'CTASK_ID', '任务号']) ||
    `${kind}-${equipmentCode}`
  const templateName = pickStr(row, [
    'CTEMP_NAME',
    'CTEMPLATE_NAME',
    'TemplateName',
    '模板名称',
  ])
  const templateNo = pickStr(row, [
    'CTEMP_NO',
    'CTEMPLATE_NO',
    'TemplateNo',
    '模板编号',
  ])
  const cycleTag = pickStr(row, ['CTASK_TAG', 'TaskTag', '周期', 'CycleTag'])
  const standTimeS = pickStr(row, ['CTASK_STAND_TIME_S', 'StandTimeS', 'CSTART_TIME', 'startTime'])
  const standTimeE = pickStr(row, ['CTASK_STAND_TIME_E', 'StandTimeE', 'CEND_TIME', 'endTime'])
  const dueRaw = pickDueRaw(row, kind) || standTimeE || standTimeS
  if (!dueRaw) {
    gaps.push(kind === 'inspect' ? '缺点检任务日期，按默认开班窗' : '缺计划时间，按默认 3 日窗')
  }
  const workshop = pickStr(row, [
    'CWORKSHOP_NAME',
    'CWORKSHOP',
    'Workshop',
    'DeptName',
    '车间',
  ])
  const parentWcNo = pickStr(row, ['CPARENT_WC_NO', 'ParentWcNo', 'PARENT_WC_NO'])
  const statusRaw = pickStr(row, ['CSTATUS_NAME', 'CSTATUS', 'StatusName', 'Status'])
  const title =
    templateName ||
    (kind === 'inspect' ? '待检任务' : '待保养任务')
  const kindLabel = kind === 'inspect' ? '点检' : '保养'
  return {
    kind,
    taskId,
    equipmentCode,
    equipmentName: equipmentName || equipmentCode,
    workshop: workshop || parentWcNo,
    templateName,
    templateNo,
    cycleTag,
    standTimeS: standTimeS || null,
    standTimeE: standTimeE || null,
    statusRaw,
    parentWcNo,
    dueRaw: dueRaw || null,
    title,
    snippet: buildSnippet([
      cycleTag ? `周期 ${cycleTag}` : null,
      templateName ? `${kindLabel}表 ${templateName}` : null,
      templateNo ? `模板号 ${templateNo}` : null,
      standTimeS || standTimeE
        ? `标准窗 ${standTimeS || '—'} ~ ${standTimeE || '—'}`
        : dueRaw
          ? `计划 ${dueRaw}`
          : null,
      `任务号 ${taskId}`,
      `设备 ${equipmentCode}`,
    ]),
    gaps,
    mesPath:
      kind === 'inspect'
        ? '/api/dt/Report/GetWaitingTasks'
        : '/api/eam/Maintain/GetWaitingTasks',
  }
}

export function normalizeMaintTaskRows(
  rows: JsonRow[],
  kind: MaintTaskKind,
): MaintTaskRow[] {
  const out: MaintTaskRow[] = []
  const seen = new Set<string>()
  for (const row of rows) {
    const t = normalizeMaintTaskRow(row, kind)
    if (!t) continue
    const key = `${t.kind}:${t.taskId}:${t.equipmentCode}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(t)
  }
  return out
}
