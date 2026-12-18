/**
 * 设备晨会：优先打设备分析「晨会完整包」正本（/api/morning-brief）；
 * 不可达时回退 MONITOR OEE + 问数双块（仍禁止编造）。
 */
import type { ConnectorConfig, QueryResult } from '../types.js'
import { clipDingtaiSnapshot, resolveMesConnector } from './mes.js'
import { queryDingtaiMes } from './mes_dingtai.js'
import { mockQuery } from './mock-data.js'
import { readWorkbuddyMes } from '../workbuddy_mes.js'

import { deviceAssistBaseUrl } from '../device_assist_url.js'

const ASK_TIMEOUT_MS = 60_000

export type AskFetch = (
  plan: Record<string, unknown>,
  question: string,
) => Promise<Record<string, unknown>>

function askBaseUrl(): string {
  return deviceAssistBaseUrl()
}

const CSRF = { 'Content-Type': 'application/json', 'X-DSH-Device-Assist': '1' }

async function fetchMorningPack(): Promise<Record<string, unknown>> {
  const base = askBaseUrl()
  const res = await fetch(`${base}/api/morning-brief`, {
    method: 'POST',
    headers: CSRF,
    body: '{}',
    signal: AbortSignal.timeout(ASK_TIMEOUT_MS),
  })
  const text = await res.text()
  let body: Record<string, unknown> = {}
  if (text) {
    try {
      body = JSON.parse(text) as Record<string, unknown>
    } catch {
      body = { ok: false, detail: text.slice(0, 180) }
    }
  }
  if (!res.ok) {
    return {
      ok: false,
      code: 'http_error',
      detail: `晨会完整包 HTTP ${res.status}`,
      gaps: [`POST ${base}/api/morning-brief → ${res.status}`],
      ...body,
    }
  }
  return body
}

async function defaultAskFetch(
  plan: Record<string, unknown>,
  question: string,
): Promise<Record<string, unknown>> {
  const base = askBaseUrl()
  const res = await fetch(`${base}/api/ask-data/execute`, {
    method: 'POST',
    headers: CSRF,
    body: JSON.stringify({ plan, question }),
    signal: AbortSignal.timeout(ASK_TIMEOUT_MS),
  })
  const text = await res.text()
  let body: Record<string, unknown> = {}
  if (text) {
    try {
      body = JSON.parse(text) as Record<string, unknown>
    } catch {
      body = { ok: false, error: { code: 'bad_json', message: text.slice(0, 180) } }
    }
  }
  if (!res.ok && body.ok !== false) {
    return {
      ok: false,
      error: { code: 'http_error', message: `设备分析问数 HTTP ${res.status}` },
      gaps: [`POST ${base}/api/ask-data/execute → HTTP ${res.status}`],
    }
  }
  return body
}

function asRows(answer: Record<string, unknown>): Array<Record<string, unknown>> {
  return Array.isArray(answer.rows) ? (answer.rows as Array<Record<string, unknown>>) : []
}

function askErrorOf(answer: Record<string, unknown>): { code?: string; message?: string } | null {
  if (answer.error && typeof answer.error === 'object') {
    return answer.error as { code?: string; message?: string }
  }
  if (answer.detail != null && String(answer.detail).trim()) {
    return { code: 'ask_rejected', message: String(answer.detail) }
  }
  return null
}

function slimDowntime(answer: Record<string, unknown>): Record<string, unknown> {
  const rows = asRows(answer)
  const top = rows
    .map((r) => ({
      equipment: String(r.equipment ?? r.equip ?? ''),
      hours: Number(r.value),
      label: String(r.equipment ?? ''),
    }))
    .filter((r) => r.equipment && Number.isFinite(r.hours) && r.hours > 0)
    .slice(0, 10)
  const total = Number(
    (answer.totals as Record<string, unknown> | undefined)?.value ??
      top.reduce((a, b) => a + b.hours, 0),
  )
  const fresh = answer.freshness as { pending?: boolean } | undefined
  const provisional = Boolean(fresh?.pending)
  const error = askErrorOf(answer)
  return {
    ok: answer.ok === true,
    metric: 'downtime_today_nonplan',
    provisional,
    hours_for_decision: answer.ok === true && !provisional,
    asOf: answer.asOf || null,
    total_hours: answer.ok === true && Number.isFinite(total) ? Math.round(total * 100) / 100 : null,
    top: answer.ok === true ? top : [],
    calibre: String(answer.calibre || ''),
    conclusion: String(answer.conclusion || ''),
    gaps: Array.isArray(answer.gaps) ? answer.gaps : [],
    error,
  }
}

function slimRepair(answer: Record<string, unknown>): Record<string, unknown> {
  const rows = asRows(answer)
  const series = rows
    .map((r) => ({
      workshop: r.workshop != null ? String(r.workshop) : undefined,
      date: r.date != null ? String(r.date) : undefined,
      value: Number(r.value),
    }))
    .filter((r) => Number.isFinite(r.value))
    .slice(0, 20)
  const total = Number(
    (answer.totals as Record<string, unknown> | undefined)?.value ??
      series.reduce((a, b) => a + b.value, 0),
  )
  const error = askErrorOf(answer)
  return {
    ok: answer.ok === true,
    metric: 'repair_count',
    time: 'last7d',
    asOf: answer.asOf || null,
    total_tickets: answer.ok === true && Number.isFinite(total) ? total : null,
    by_workshop: answer.ok === true ? series : [],
    calibre: String(answer.calibre || ''),
    conclusion: String(answer.conclusion || ''),
    gaps: Array.isArray(answer.gaps) ? answer.gaps : [],
    error,
  }
}

function dingtaiCred(cfg: ConnectorConfig) {
  const wb = readWorkbuddyMes()
  return {
    baseUrl: cfg.baseUrl,
    username: cfg.username,
    password: cfg.password,
    token: cfg.token,
    enterpriseCode: cfg.enterpriseCode || wb.enterpriseCode,
    instanceId: wb.instanceId,
  }
}

function mockBrief(): QueryResult {
  return {
    ok: true,
    source: 'mock',
    detail: 'mock 晨会完整包（演示）',
    data: {
      brief_version: 2,
      as_of_note: 'mock',
      report_markdown: '# 设备晨会简报（mock）\n\n演示数据，非真机。',
      oee: { plant_oee: 70, alarms_complete: true, alarms: [], alarm_count: 0 },
      today_downtime: {
        ok: true,
        provisional: false,
        hours_for_decision: true,
        total_hours: 3.5,
        top: [
          { equipment: 'ROU001', hours: 2.0 },
          { equipment: 'DRL005', hours: 1.5 },
        ],
        gaps: [],
      },
      repair_7d: {
        ok: true,
        total_tickets: 12,
        by_workshop: [
          { workshop: '成型车间', value: 7 },
          { workshop: '钻孔车间', value: 5 },
        ],
        gaps: [],
      },
      gaps: ['mock：非真机数据'],
      usage: '只根据本 JSON / report_markdown 写晨会简报。禁止编造未出现的数字。',
    },
  }
}

/**
 * 晨会完整包。优先设备分析正本；失败再回退双问数。
 */
export async function buildEquipmentMorningBrief(
  cfg: ConnectorConfig | undefined,
  opts?: {
    askFetch?: AskFetch
    queryOee?: () => Promise<QueryResult>
    /** 自测注入完整包，跳过 HTTP */
    morningPackFetch?: () => Promise<Record<string, unknown>>
  },
): Promise<QueryResult> {
  if (!cfg || !cfg.enabled) {
    return {
      ok: false,
      source: 'none',
      code: 'connector_disabled',
      detail: 'MES 连接器未启用。请启用公司 MES 或打开「设备晨会简报」场景。',
    }
  }

  const live = resolveMesConnector(cfg)
  if (live.mode === 'mock') return mockBrief()

  const injected = Boolean(opts?.queryOee || opts?.morningPackFetch)
  if (!injected && !live.baseUrl.trim()) {
    return {
      ok: false,
      source: 'none',
      code: 'connector_unconfigured',
      detail: '未配置 MES。请到「系统设置 → 设备MES」填写。',
    }
  }

  // 1) 设备分析晨会正本（自测注入 queryOee/askFetch 时跳过，走回退拼装）
  const forceFallback = Boolean(opts?.queryOee || opts?.askFetch) && !opts?.morningPackFetch
  if (!forceFallback) {
    try {
      const pack = opts?.morningPackFetch ? await opts.morningPackFetch() : await fetchMorningPack()
      if (pack.ok === true && pack.report_markdown) {
        return {
          ok: true,
          source: 'http',
          detail: `晨会完整包 v${pack.brief_version || 2}（设备分析正本）`,
          data: {
            ...pack,
            usage:
              String(pack.usage || '') ||
              '优先原样采用 report_markdown；禁止改数字；provisional 停机只报名单。',
          },
        }
      }
    } catch {
      // 回退
    }
  }

  // 2) 回退：MONITOR + 双问数
  const gaps: string[] = [
    '设备分析晨会完整包不可达，已回退为 ESC 本地拼装；请确认设备分析助手已启动并已更新。',
  ]
  const askFetch = opts?.askFetch || defaultAskFetch

  const oeeRaw = opts?.queryOee
    ? await opts.queryOee()
    : await queryDingtaiMes(dingtaiCred(live), 'oee')
  if (!oeeRaw.ok || !oeeRaw.data) {
    return {
      ok: false,
      source: oeeRaw.source,
      code: oeeRaw.code || 'mes_failed',
      detail: oeeRaw.detail || 'OEE 快照失败',
      data: { gaps: [...gaps, oeeRaw.detail] },
    }
  }
  const oee = clipDingtaiSnapshot(oeeRaw.data as Record<string, unknown>)
  const alarmCount = Array.isArray(oee.alarms) ? oee.alarms.length : 0
  oee.alarms_complete = true
  oee.alarm_count = oee.alarm_count ?? alarmCount

  let today_downtime: Record<string, unknown> = {
    ok: false,
    total_hours: null,
    top: [],
    gaps: [],
  }
  let repair_7d: Record<string, unknown> = {
    ok: false,
    total_tickets: null,
    by_workshop: [],
    gaps: [],
  }

  const [stopAns, repairAns] = await Promise.all([
    askFetch(
      {
        metric: 'downtime_today_nonplan',
        groupBy: ['equipment'],
        sort: { field: 'value', dir: 'desc' },
        limit: 10,
      },
      '今天非计划停机最久的前 10 台设备',
    ).catch((e) => ({
      ok: false,
      error: { code: 'ask_unreachable', message: e instanceof Error ? e.message : String(e) },
    })),
    askFetch(
      {
        metric: 'repair_count',
        time: { preset: 'last7d' },
        groupBy: ['workshop'],
        sort: { field: 'value', dir: 'desc' },
        limit: 10,
      },
      '近 7 天各车间维修单量',
    ).catch((e) => ({
      ok: false,
      error: { code: 'ask_unreachable', message: e instanceof Error ? e.message : String(e) },
    })),
  ])

  today_downtime = slimDowntime(stopAns)
  repair_7d = slimRepair(repairAns)
  if (!today_downtime.ok) {
    gaps.push(
      `今日停机未取到：${String((today_downtime.error as { message?: string } | null)?.message || '')}（未编造）`,
    )
  } else if (today_downtime.provisional) {
    gaps.push('今日停机 provisional：只报名单，不报正式损失小时。')
  }
  if (!repair_7d.ok) {
    gaps.push(
      `近7天维修未取到：${String((repair_7d.error as { message?: string } | null)?.message || '')}（未编造）`,
    )
  }

  return {
    ok: true,
    source: 'http',
    detail: `晨会回退拼装：OEE+${today_downtime.ok ? '停机' : '停机缺'}+${repair_7d.ok ? '维修' : '维修缺'}`,
    data: {
      brief_version: 2,
      oee,
      today_downtime,
      repair_7d,
      gaps,
      usage:
        '按 oee / today_downtime / repair_7d 写完整晨会：结论、车间表、全量 alarms、末档、停机、维修、决策表。' +
        'provisional 停机只报名单。禁止编造。',
    },
  }
}
