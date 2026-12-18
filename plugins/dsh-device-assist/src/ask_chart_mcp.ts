/**
 * 问数回复内嵌图表：把 AskAnswer.chart 的聚合结果交给 AntV GPT-Vis（@antvis/mcp-server-chart
 * 的 HTTP 端点）生成 https 图片，用 Markdown 图片直接插入 zr_device_ask 回复输出区域。
 * 不另起 MCP 子进程/端口；只发送图表标题、分类与数值（不含明细行/证据/凭据）；
 * 失败一律 fail-open（返回空串，保留原文字/表格回复）；可用配置或环境变量关闭。
 */
import { loadConfig } from './config.js'
import type { AskAnswer, AskClarifyResponse } from './types.js'

export const DEFAULT_VIS_URL = 'https://antv-studio.alipay.com/api/gpt-vis'
export const ASK_MCP_MAX_POINTS = 12
export const ASK_CHART_ATTRIBUTION = '图表由 AntV GPT-Vis 生成（仅发送图表标题、分类与数值）'
const DEFAULT_TIMEOUT_MS = 8000

export type AskMcpChartPayload = {
  type: 'column' | 'bar' | 'line' | 'pie'
  title: string
  theme: 'academy'
  locale: 'zh-CN'
  data: Array<Record<string, string | number>>
  axisXTitle?: string
  axisYTitle?: string
}

export type RenderAskChartOpts = {
  enabled?: boolean
  endpoint?: string
  timeoutMs?: number
  fetchImpl?: typeof fetch
}

function isPrivateIpv4(a: number, b: number, _c: number, _d: number): boolean {
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 169 && b === 254) return true
  if (a === 192 && b === 168) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  return false
}

/** 拒绝回环/内网/链路本地；含 IPv4 映射 IPv6 与尾点主机名，防 SSRF 绕过。 */
function isPrivateHost(hostnameRaw: string): boolean {
  let host = String(hostnameRaw || '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
  // URL 解析偶发保留尾点（如 127.0.0.1.），去掉后再判
  while (host.endsWith('.')) host = host.slice(0, -1)
  if (!host) return true
  if (host === 'localhost' || host === '0.0.0.0' || host === '::1' || host === '::') return true
  if (host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.lan')) return true

  // ::ffff:127.0.0.1 或 Node 规范化后的 ::ffff:7f00:1
  const v4mappedDotted = host.match(/^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/i)
  if (v4mappedDotted) {
    return isPrivateIpv4(
      Number(v4mappedDotted[1]),
      Number(v4mappedDotted[2]),
      Number(v4mappedDotted[3]),
      Number(v4mappedDotted[4]),
    )
  }
  const v4mappedHex = host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i)
  if (v4mappedHex) {
    const hi = parseInt(v4mappedHex[1], 16)
    const lo = parseInt(v4mappedHex[2], 16)
    if (!Number.isFinite(hi) || !Number.isFinite(lo)) return true
    return isPrivateIpv4((hi >> 8) & 255, hi & 255, (lo >> 8) & 255, lo & 255)
  }

  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (m) {
    return isPrivateIpv4(Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]))
  }
  if (host.includes(':')) {
    // 链路本地 / ULA；其余字面量 IPv6 出图端点也不放行（仅允许域名）
    if (/^fe[89ab][0-9a-f]:/i.test(host) || /^f[cd][0-9a-f]{2}:/i.test(host)) return true
    return true
  }
  return false
}

/** 只允许可嵌入对话的公网 https 图链，禁止空格、括号、凭证与内网主机。 */
export function sanitizeMdImageUrl(raw: string): string {
  const text = String(raw || '').trim()
  if (!text || /[\s()\\]/.test(text)) return ''
  try {
    const url = new URL(text)
    if (url.protocol !== 'https:') return ''
    if (url.username || url.password) return ''
    if (isPrivateHost(url.hostname)) return ''
    url.hash = ''
    return url.href
  } catch {
    return ''
  }
}

export function sanitizeMdCaption(raw: string): string {
  const text = String(raw || '')
    .replace(/[\r\n\[\]()]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80)
  return text || '问数图表'
}

export function resolveVisEndpoint(raw?: string): string | null {
  const s = String(raw ?? '').trim()
  if (!s) return DEFAULT_VIS_URL
  try {
    const url = new URL(s)
    if (url.protocol !== 'https:') return null
    if (url.username || url.password) return null
    if (isPrivateHost(url.hostname)) return null
    url.hash = ''
    return url.href.replace(/\/+$/, '')
  } catch {
    return null
  }
}

function endpointFromEnv(): string | null {
  const raw = String(process.env.DSH_DEVICE_ASSIST_MCP_CHART_URL || '').trim()
  return resolveVisEndpoint(raw)
}

/**
 * 图表分类标签清洗。
 * 鼎泰设备码形如 `88.397.000006/1-DT-NC-001`（约 25 字）：旧默认 max=24 会砍掉末位，
 * 使 DT-NC-001/002/003 撞成同一类 → Top10 表 10 行、图只剩 8 条且首条叠影。
 * 超长时优先保留尾段（可区分的机台后缀），中间省略。
 */
export function cleanLabel(raw: unknown, max = 64): string {
  const limit = Number.isFinite(max) && max > 0 ? Math.min(Math.floor(max), 128) : 64
  const text = String(raw ?? '')
    // 出图只送分类名：去掉控制符，避免脏标签进外部 Vis
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!text) return ''
  if (text.length <= limit) return text
  const keepTail = Math.min(28, Math.max(12, Math.floor(limit * 0.45)))
  const keepHead = limit - keepTail - 1
  if (keepHead < 8) return text.slice(0, limit)
  return `${text.slice(0, keepHead)}…${text.slice(-keepTail)}`
}

function toFinite(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

export function buildAskMcpChart(answer: AskAnswer): AskMcpChartPayload | null {
  if (!answer || answer.ok !== true) return null
  const chart = answer.chart
  if (!chart) return null
  if (chart.type !== 'bar' && chart.type !== 'line' && chart.type !== 'pie') return null
  if (!chart.series.length) return null
  const xs = Array.isArray(chart.x) ? chart.x : []
  if (!xs.length) return null
  const unit = String(chart.unit || '').trim()
  const baseTitle = String(answer.understood || answer.question || '问数图表')
    .replace(/^我理解为[:：]\s*/, '')
    .replace(/[\r\n]+/g, ' ')
    .trim()
  let title = baseTitle || '问数图表'
  if (unit && !title.includes(unit)) title = `${title}（${unit}）`

  const multi = chart.series.length > 1
  if (chart.type === 'pie' && multi) return null
  if (chart.type === 'pie' && xs.length > ASK_MCP_MAX_POINTS) return null

  let usedX = xs.length
  let usedSeries = chart.series.length
  let truncated = false
  // 折线取最近 N 点；柱/饼仍取前 N（排行/占比）
  const preferLatest = chart.type === 'line'
  if (!multi && xs.length > ASK_MCP_MAX_POINTS) {
    usedX = ASK_MCP_MAX_POINTS
    truncated = true
  }
  if (multi) {
    if (xs.length > 16) {
      usedX = 16
      truncated = true
    }
    if (chart.series.length > 8) {
      usedSeries = 8
      truncated = true
    }
  }
  const xStart = preferLatest && xs.length > usedX ? xs.length - usedX : 0
  const xsView = xs.slice(xStart, xStart + usedX)

  type Point = { label: string; value: number; group?: string }
  const points: Point[] = []
  const seriesList = chart.series.slice(0, usedSeries)
  /** 截断后若仍撞类，附加序号，避免出图服务把多行合成一条 */
  const taken = new Map<string, number>()
  const uniqueCategory = (raw: unknown): string => {
    const base = cleanLabel(raw)
    if (!base) return ''
    const n = (taken.get(base) || 0) + 1
    taken.set(base, n)
    return n === 1 ? base : `${base}·${n}`
  }
  if (!multi) {
    const ys = Array.isArray(seriesList[0]?.data) ? seriesList[0].data : []
    for (let i = 0; i < xsView.length; i += 1) {
      const srcIdx = xStart + i
      if (srcIdx >= ys.length) continue
      const label = uniqueCategory(xsView[i])
      const value = toFinite(ys[srcIdx])
      if (!label || value === null) continue
      points.push({ label, value })
    }
  } else {
    for (let i = 0; i < xsView.length; i += 1) {
      const srcIdx = xStart + i
      const label = uniqueCategory(xsView[i])
      if (!label) continue
      for (const s of seriesList) {
        const gname = cleanLabel(s?.name || '数值', 32)
        const ys = Array.isArray(s?.data) ? s.data : []
        if (srcIdx >= ys.length) continue
        const value = toFinite(ys[srcIdx])
        if (value === null) continue
        if (chart.type === 'bar' && value === 0) continue
        points.push({ label, value, group: gname || '数值' })
      }
    }
  }
  if (points.length < 2) return null
  if (chart.type === 'pie' && points.some((p) => p.value < 0)) return null
  if (truncated) title = preferLatest ? `${title}·近 ${usedX} 项` : `${title}·前 ${usedX} 项`
  title = title.slice(0, 80)

  const type: AskMcpChartPayload['type'] =
    chart.type === 'pie'
      ? 'pie'
      : chart.type === 'line'
        ? 'line'
        : chart.horizontal
          ? 'bar'
          : 'column'
  const data: AskMcpChartPayload['data'] = []
  for (const p of points) {
    const row: Record<string, string | number> = { value: p.value }
    if (type === 'line') row.time = p.label
    else row.category = p.label
    if (p.group) row.group = p.group
    data.push(row)
  }
  const payload: AskMcpChartPayload = { type, title, theme: 'academy', locale: 'zh-CN', data }
  if (type !== 'pie') {
    payload.axisXTitle = ''
    payload.axisYTitle = ''
  }
  return payload
}

export function parseVisBody(raw: unknown): string | null {
  if (!raw || typeof raw !== 'object') return null
  const rec = raw as Record<string, unknown>
  if (rec.success === false) return null
  const obj = rec.resultObj && typeof rec.resultObj === 'object' ? (rec.resultObj as Record<string, unknown>) : null
  const candidates = [
    typeof rec.resultObj === 'string' ? rec.resultObj : '',
    obj ? obj.url : '',
    rec.url,
    rec.imageUrl,
  ]
  for (const c of candidates) {
    if (typeof c !== 'string' || !c.trim()) continue
    const href = sanitizeMdImageUrl(c)
    if (href) return href
  }
  return null
}

export async function renderAskChartImage(
  answer: AskAnswer,
  opts: RenderAskChartOpts = {},
): Promise<string | null> {
  const enabled = opts.enabled ?? loadConfig().mcpChart
  if (!enabled) return null
  const payload = buildAskMcpChart(answer)
  if (!payload) return null
  const endpoint = opts.endpoint !== undefined ? resolveVisEndpoint(opts.endpoint) : endpointFromEnv()
  if (!endpoint) return null
  const doFetch = opts.fetchImpl || fetch
  const timeoutMs = Math.max(1000, Math.min(15000, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS))
  try {
    const res = await doFetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      // 禁止跟随跳转，避免公网域名 30x 到内网（SSRF）
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) return null
    const text = await res.text()
    let data: unknown
    try {
      data = JSON.parse(text)
    } catch {
      return null
    }
    return parseVisBody(data)
  } catch {
    return null
  }
}

/** 返回可直接拼进回复的 Markdown 图片块；无数据/禁用/失败时返回空串（fail-open）。 */
export async function buildAskChartMarkdown(
  payload: AskAnswer | AskClarifyResponse,
  opts: RenderAskChartOpts = {},
): Promise<string> {
  if ('needClarify' in payload) return ''
  if (!payload.ok) return ''
  const imageUrl = await renderAskChartImage(payload, opts)
  if (!imageUrl) return ''
  const base = String(payload.understood || payload.question || '问数图表').replace(/^我理解为[:：]\s*/, '')
  const caption = sanitizeMdCaption(base)
  return `![${caption}](${imageUrl})\n*${ASK_CHART_ATTRIBUTION}*`
}

/** 数据不够撑图时返回 false（全 0、无差异、不足 2 类等）。 */
export function chartPointsWorthShowing(
  points: Array<{ category?: string; value: number }>,
  opts?: { minPositive?: number },
): boolean {
  const vals = points.map((p) => Number(p.value)).filter((v) => Number.isFinite(v))
  if (vals.length < 2) return false
  const positive = vals.filter((v) => v > 0)
  const minPos = opts?.minPositive ?? 1
  if (positive.length < minPos) return false
  const max = Math.max(...vals)
  const min = Math.min(...vals)
  // 全相同且为 0：不出图；全相同但 >0（如两车间同稼动）仍可出对比/占比
  if (max <= 0) return false
  if (max === min && max === 0) return false
  return true
}

/**
 * 晨会等场景：按分类+数值出柱/条/饼。失败或数据不足返回空串。
 * 饼图仅用于「份数占比」（台数、单量）；稼动率对比请用 column。
 */
export async function buildCategoryChartMarkdown(
  title: string,
  points: Array<{ category: string; value: number }>,
  opts: RenderAskChartOpts & {
    horizontal?: boolean
    /** column=对比；pie=占比；bar=横向条 */
    type?: 'column' | 'bar' | 'pie'
    minPositive?: number
  } = {},
): Promise<string> {
  const enabled = opts.enabled ?? loadConfig().mcpChart
  if (!enabled) return ''
  const data = points
    .map((p) => ({
      category: cleanLabel(p.category),
      value: Number(p.value),
    }))
    .filter((p) => p.category && Number.isFinite(p.value))
    .slice(0, ASK_MCP_MAX_POINTS)
  if (!chartPointsWorthShowing(data, { minPositive: opts.minPositive ?? 1 })) return ''
  const endpoint = opts.endpoint !== undefined ? resolveVisEndpoint(opts.endpoint) : endpointFromEnv()
  if (!endpoint) return ''
  const chartType: AskMcpChartPayload['type'] =
    opts.type === 'pie' ? 'pie' : opts.type === 'bar' || opts.horizontal ? 'bar' : 'column'
  // 饼图不要 0 扇区
  const pieData =
    chartType === 'pie' ? data.filter((d) => d.value > 0) : data
  if (chartType === 'pie' && pieData.length < 2) return ''
  const payload: AskMcpChartPayload = {
    type: chartType,
    title: sanitizeMdCaption(title).slice(0, 80) || '图表',
    theme: 'academy',
    locale: 'zh-CN',
    data: pieData,
    axisXTitle: '',
    axisYTitle: '',
  }
  if (chartType === 'pie') {
    delete payload.axisXTitle
    delete payload.axisYTitle
  }
  const doFetch = opts.fetchImpl || fetch
  const timeoutMs = Math.max(1000, Math.min(15000, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS))
  try {
    const res = await doFetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) return ''
    const text = await res.text()
    let body: unknown
    try {
      body = JSON.parse(text)
    } catch {
      return ''
    }
    const imageUrl = parseVisBody(body)
    if (!imageUrl) return ''
    const caption = sanitizeMdCaption(title)
    return `![${caption}](${imageUrl})\n*${ASK_CHART_ATTRIBUTION}*`
  } catch {
    return ''
  }
}
