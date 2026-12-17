/**
 * 流水线里的 PRD / 计划 / 复核：
 * 先走 Cursor SDK（对话写码 :18791 /api/cursor-chat/complete），
 * SDK 不可用时再用宿主网关模型。空的账号提供方不能挡住 zr-gateway。
 */

import type { PipelineConfig, PipelineCtx } from './types.js'

export interface LlmProgress {
  /** narration=旁白仍在生成；json=已进入结构化结果阶段 */
  phase: 'narration' | 'json'
  /** 当前已生成的旁白文本（可能以未完成的一行结尾） */
  narration: string
}

export interface LlmOptions {
  system?: string
  prompt: string
  signal?: AbortSignal
  maxTokens?: number
  temperature?: number
  /** 要求模型先输出几行可展示的中文旁白，再输出 JSON。 */
  narration?: boolean
  /** 流式旁白/阶段回调；网关路径逐字回调，Cursor 回退只在结束时给整稿。 */
  onProgress?: (progress: LlmProgress) => void
  /** 成功解析后回传旁白整行，用于写入时间轴。 */
  onNarration?: (lines: string[]) => void
}

const NARRATION_RULE = [
  '',
  '',
  '输出顺序（必须遵守）：',
  '1. 先输出 2～5 行中文分析，每行以「· 」开头，每行不超过 40 字；只写判断，不写客套话。',
  '2. 然后单独输出一行 ---JSON---。',
  '3. 最后只输出要求的 JSON 对象；JSON 之后不要任何内容。',
].join('\n')

const JSON_MARK =
  /(?:^|\r?\n)[ \t]*(?:-{2,}\s*JSON\s*-{2,}|\*{2,}\s*JSON\s*\*{2,}|={2,}\s*JSON\s*={2,})[ \t]*(?:\r?\n|$)/i

interface JsonMark {
  index: number
  length: number
}

function findJsonMark(text: string): JsonMark | null {
  const match = JSON_MARK.exec(String(text || ''))
  if (!match) return null
  return { index: match.index, length: match[0].length }
}

/** 模型漏写分隔线时，用首个独立的 `{`/`[` 行判断 JSON 已开始。 */
function findJsonBody(text: string): JsonMark | null {
  const match = /(?:^|\r?\n)[ \t]*(?=[\{\[])/.exec(String(text || ''))
  if (!match) return null
  return { index: match.index, length: match[0].length }
}

function cleanNarrationLines(text: string): string[] {
  return String(text || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^```/.test(line))
    .map((line) => line.replace(/^[·•*\-–—]\s*/, '').trim())
    .filter(Boolean)
    .slice(0, 8)
}

/** 兼容模型漏写分隔线：把首个 `{`/`[` 之前的内容当旁白。 */
export function splitNarratedText(text: string): { narration: string[]; json: string } {
  const raw = String(text || '')
  const mark = findJsonMark(raw)
  if (mark) {
    return {
      narration: cleanNarrationLines(raw.slice(0, mark.index)),
      json: raw.slice(mark.index + mark.length).trim(),
    }
  }
  const lines = raw.split(/\r?\n/)
  const jsonLine = lines.findIndex((line) => /^\s*[\{\[]/.test(line))
  if (jsonLine > 0) {
    return {
      narration: cleanNarrationLines(lines.slice(0, jsonLine).join('\n')),
      json: lines.slice(jsonLine).join('\n').trim(),
    }
  }
  return { narration: [], json: raw.trim() }
}

/** 流式展示时藏掉可能正在生成的尾部分隔线。 */
function visibleNarration(raw: string): string {
  const mark = findJsonMark(raw)
  if (mark) return raw.slice(0, mark.index)
  const lineStart = raw.lastIndexOf('\n')
  if (lineStart < 0) {
    return /^[ \t]*(?:-{1,2}|\*{1,2}|={1,2}|JSON)[ \t]*$/i.test(raw) && raw.length < 24 ? '' : raw
  }
  const tail = raw.slice(lineStart + 1)
  if (/^[ \t]*(?:-{1,2}|\*{1,2}|={1,2}|JSON)[ \t]*$/i.test(tail) && tail.length < 24) {
    return raw.slice(0, lineStart)
  }
  return raw
}

interface ResolvedModel {
  provider: string
  model: string
}

let cachedModel: ResolvedModel | null = null

/** 仅自检用：清掉模型缓存，避免用例间互相影响。 */
export function resetModelCacheForTest(): void {
  cachedModel = null
}

/** zr-gateway 优先。账号型提供方排后面，空列表时跳过。 */
export function gatewayRank(providerId: string): number {
  const id = String(providerId || '').trim().toLowerCase()
  if (id === 'zr-gateway' || id.includes('zr-gateway')) return 3
  if (id.includes('gateway')) return 2
  return 0
}

export function rankProviderIds(ids: string[]): string[] {
  return [...ids].sort((a, b) => gatewayRank(b) - gatewayRank(a) || a.localeCompare(b))
}

/** 插件 inject 只有 tools；llm 须用 ctx.get('llm') 按需取，直接读 ctx.llm 会被 Cordis 拒绝。 */
function resolveLlm(ctx: PipelineCtx): PipelineCtx['llm'] | undefined {
  const host = ctx as PipelineCtx & { get?: (name: string) => unknown }
  if (typeof host.get === 'function') {
    return host.get('llm') as PipelineCtx['llm'] | undefined
  }
  return host.llm
}

export async function resolveModel(
  ctx: PipelineCtx,
  cfg: PipelineConfig,
): Promise<ResolvedModel> {
  if (cfg.llm.provider && cfg.llm.model) {
    return { provider: cfg.llm.provider, model: cfg.llm.model }
  }
  if (cachedModel && !cfg.llm.provider && !cfg.llm.model) return cachedModel

  const llm = resolveLlm(ctx)
  if (!llm || typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') {
    throw new Error('宿主 llm 服务不可用；请到 WorkBuddy 系统配置确认网关模型')
  }
  const providers = llm.listProviders()
  const ordered = rankProviderIds(
    providers.map((item) => String(item.id || '').trim()).filter(Boolean),
  )
  if (!ordered.length) {
    throw new Error('宿主没有可用的 LLM 提供方；请到 WorkBuddy 系统配置确认网关模型')
  }
  const skipped: string[] = []
  for (const provider of ordered) {
    const models = await llm.listModels(provider)
    const model = models.map((item) => String(item.id || '').trim()).find(Boolean) || ''
    if (model) {
      cachedModel = { provider, model }
      return cachedModel
    }
    skipped.push(provider)
  }
  throw new Error(
    `网关没有可用模型（已跳过空提供方 ${skipped.join('、')}）。请到 WorkBuddy 系统配置确认 zr-gateway`,
  )
}

function userMessage(prompt: string): Record<string, unknown> {
  return {
    id: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    role: 'user',
    content: [{ type: 'text', text: prompt }],
    source: { kind: 'user' },
  }
}

async function completeViaCursor(cfg: PipelineConfig, opts: LlmOptions): Promise<string> {
  const base = String(cfg.cursorChatBase || 'http://127.0.0.1:18791').replace(/\/$/, '')
  const res = await fetch(`${base}/api/cursor-chat/complete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      system: opts.system || '',
      prompt: opts.prompt,
    }),
    signal: opts.signal,
  })
  const body = (await res.json().catch(() => ({}))) as { ok?: boolean; text?: string; detail?: string }
  const text = String(body.text || '').trim()
  if (!res.ok || body.ok === false || !text) {
    throw new Error(body.detail || `Cursor SDK HTTP ${res.status}`)
  }
  return text
}

async function completeViaGateway(
  ctx: PipelineCtx,
  cfg: PipelineConfig,
  opts: LlmOptions,
): Promise<string> {
  const { provider, model } = await resolveModel(ctx, cfg)
  let text = ''
  let failure = ''
  let phase: 'narration' | 'json' = 'narration'
  let lastProgress = 0

  const pushProgress = () => {
    if (!opts.onProgress || !opts.narration) return
    if (phase === 'json') return
    const mark = findJsonMark(text) || findJsonBody(text)
    if (mark) {
      phase = 'json'
      opts.onProgress({ phase: 'json', narration: text.slice(0, mark.index) })
      return
    }
    const now = Date.now()
    if (now - lastProgress < 60) return
    lastProgress = now
    opts.onProgress({ phase: 'narration', narration: visibleNarration(text) })
  }

  const llm = resolveLlm(ctx)
  if (!llm || typeof llm.stream !== 'function') {
    throw new Error('宿主 llm 服务不可用；请到 WorkBuddy 系统配置确认网关模型')
  }
  const stream = llm.stream({
    provider,
    model,
    system: opts.system,
    messages: [userMessage(opts.prompt)],
    maxTokens: opts.maxTokens ?? 2400,
    temperature: opts.temperature ?? 0.2,
    signal: opts.signal,
  })

  for await (const chunk of stream) {
    const type = String(chunk.type || '')
    if (type === 'text-delta') {
      text += String(chunk.text || '')
      pushProgress()
    } else if (type === 'block-end') {
      const block = chunk.block as { type?: string; text?: string } | undefined
      if (block?.type === 'text' && !text) {
        text += String(block.text || '')
        pushProgress()
      }
    } else if (type === 'finish') {
      const reason = chunk.reason as { kind?: string; failure?: { message?: string } } | undefined
      if (reason?.kind === 'error' || reason?.kind === 'aborted') {
        failure = String(reason.failure?.message || reason.kind)
      }
    }
  }

  if (failure) throw new Error(`网关 ${provider}/${model} 调用失败：${failure}`)
  const out = text.trim()
  if (!out) throw new Error(`网关 ${provider}/${model} 返回为空`)
  return out
}

export async function completeText(
  ctx: PipelineCtx,
  cfg: PipelineConfig,
  opts: LlmOptions,
): Promise<string> {
  return completeViaGateway(ctx, cfg, opts)
}

/** 取从首个 `{`/`[` 起括号配平的那一段，忽略 JSON 之后的说明或多余大括号。 */
function firstJsonValue(raw: string): string {
  const brace = raw.indexOf('{')
  const bracket = raw.indexOf('[')
  let start = -1
  if (brace >= 0 && bracket >= 0) start = Math.min(brace, bracket)
  else start = brace >= 0 ? brace : bracket
  if (start < 0) return raw

  const stack: string[] = []
  let inString = false
  let escaped = false
  for (let i = start; i < raw.length; i += 1) {
    const ch = raw[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
    } else if (ch === '{') {
      stack.push('}')
    } else if (ch === '[') {
      stack.push(']')
    } else if (ch === '}' || ch === ']') {
      if (stack[stack.length - 1] !== ch) break
      stack.pop()
      if (!stack.length) return raw.slice(start, i + 1)
    }
  }
  return raw
}

export function parseJsonLoose<T>(text: string): T {
  let raw = String(text || '').trim()
  const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fence) raw = fence[1].trim()
  const slices = [raw]
  const extracted = firstJsonValue(raw)
  if (extracted !== raw) slices.push(extracted)
  let lastError = ''
  for (const slice of slices) {
    try {
      return JSON.parse(slice) as T
    } catch (err) {
      lastError = String(err)
    }
  }
  throw new Error(`模型未返回合法 JSON：${lastError}；片段：${raw.slice(0, 300)}`)
}

export async function completeJson<T>(
  ctx: PipelineCtx,
  cfg: PipelineConfig,
  opts: LlmOptions,
): Promise<T> {
  const errors: string[] = []
  const callOpts: LlmOptions = opts.narration
    ? { ...opts, system: [opts.system, NARRATION_RULE].filter(Boolean).join('\n') }
    : opts
  const finish = (text: string): T => {
    const split = splitNarratedText(text)
    if (opts.onNarration && split.narration.length) opts.onNarration(split.narration)
    return parseJsonLoose<T>(split.json)
  }

  // 要流式旁白时优先走网关：只有网关能逐字回调。失败再回退 Cursor SDK。
  if (opts.narration && process.env.DSH_PIPELINE_SELF_TEST !== '1') {
    try {
      return finish(await completeViaGateway(ctx, cfg, callOpts))
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      errors.push(`网关：${message.slice(0, 240)}`)
    }
    try {
      return finish(await completeViaCursor(cfg, callOpts))
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      errors.push(`Cursor SDK：${message.slice(0, 240)}`)
      throw new Error(errors.join('；'))
    }
  }

  if (process.env.DSH_PIPELINE_SELF_TEST !== '1') {
    try {
      return finish(await completeViaCursor(cfg, callOpts))
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      errors.push(`Cursor SDK：${message.slice(0, 240)}`)
    }
  }
  try {
    return finish(await completeViaGateway(ctx, cfg, callOpts))
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    errors.push(message)
    throw new Error(errors.join('；'))
  }
}
