/**
 * 把流水线写码消耗补进 dsh-key-quota 认的 events.jsonl。
 * 行格式对齐 key-quota cursor-ledger（source=cursor），不改 llm-meter。
 * 没有供应商 token 数字时不写，避免空账污染。
 */

import { appendFileSync, existsSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export interface CursorUsageInput {
  jobId: string
  runId: string
  model?: string
  userId?: string
  promptTokens?: number
  completionTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  totalTokens?: number
  tsMs?: number
}

export interface CursorQuotaRow {
  id: string
  ts: string
  source: 'cursor'
  lane: 'cursor_code'
  provider: 'cursor'
  model: string
  prompt_tokens: number
  completion_tokens: number
  cache_read_tokens: number
  cache_write_tokens: number
  reasoning_tokens: number
  total_tokens: number
  quality: 'provider'
  ok: true
  job_id: string
  error_class: string
  user_id: string
  pipeline_run_id: string
}

function num(value: unknown): number {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

function shanghaiIso(ms: number): string {
  return new Date(ms + 8 * 60 * 60 * 1000).toISOString().slice(0, 19) + '+08:00'
}

/** WorkBuddy 本机用量账本；与 key-quota cursor-ledger 同路径约定。 */
export function usageEventsPath(home = homedir()): string {
  const wb = join(home, '.dsh', 'workbuddy', 'engine', 'data', 'usage', 'events.jsonl')
  if (existsSync(dirname(wb))) return wb
  return join(home, '.dsh', 'usage', 'events.jsonl')
}

export function buildCursorQuotaRow(input: CursorUsageInput): CursorQuotaRow | null {
  const prompt = num(input.promptTokens)
  const completion = num(input.completionTokens)
  const cacheRead = num(input.cacheReadTokens)
  const cacheWrite = num(input.cacheWriteTokens)
  let total = num(input.totalTokens)
  if (total <= 0) total = prompt + completion + cacheRead + cacheWrite
  const jobId = String(input.jobId || '')
    .replace(/[^A-Za-z0-9._-]/g, '')
    .slice(0, 80)
  if (total <= 0 || !jobId) return null
  const ms = Number.isFinite(input.tsMs) && (input.tsMs || 0) > 0 ? Number(input.tsMs) : Date.now()
  return {
    id: `pipe-cuev-${jobId}`.slice(0, 80),
    ts: shanghaiIso(ms),
    source: 'cursor',
    lane: 'cursor_code',
    provider: 'cursor',
    model: String(input.model || 'cursor').slice(0, 120),
    prompt_tokens: prompt,
    completion_tokens: completion,
    cache_read_tokens: cacheRead,
    cache_write_tokens: cacheWrite,
    reasoning_tokens: 0,
    total_tokens: total,
    quality: 'provider',
    ok: true,
    job_id: jobId,
    error_class: '',
    user_id: String(input.userId || '')
      .replace(/[^A-Za-z0-9._:-]/g, '')
      .slice(0, 80),
    pipeline_run_id: String(input.runId || '').slice(0, 120),
  }
}

/** 有 token 才写入。写失败不抛，避免打断流水线。 */
export function appendCursorQuotaRow(
  input: CursorUsageInput,
  home = homedir(),
): { ok: boolean; path: string; skipped: boolean } {
  const row = buildCursorQuotaRow(input)
  const path = usageEventsPath(home)
  if (!row) return { ok: true, path, skipped: true }
  try {
    mkdirSync(dirname(path), { recursive: true })
    appendFileSync(path, `${JSON.stringify(row)}\n`, { encoding: 'utf8', mode: 0o600 })
    return { ok: true, path, skipped: false }
  } catch {
    return { ok: false, path, skipped: false }
  }
}
