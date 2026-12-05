/** 运行中的临时过程态：给时间轴即时展示，不落盘、不进审计链。 */

import type { LivePatch } from './types.js'

export interface PipelineLiveUi {
  step_id: string
  kind: string
  text: string
  name: string
  path: string
  pattern: string
  command: string
  tool_status: string
  ts: string
  seq: number
}

const MAX_TEXT = 4000

const states = new Map<string, PipelineLiveUi>()
let seq = 0

export function setPipelineLive(runId: string, stepId: string, patch: LivePatch): void {
  const id = String(runId || '').trim()
  if (!id) return
  const text = String(patch.text || '')
  seq += 1
  states.set(id, {
    step_id: String(stepId || ''),
    kind: String(patch.kind || 'status'),
    text: text.length > MAX_TEXT ? text.slice(-MAX_TEXT) : text,
    name: String(patch.name || ''),
    path: String(patch.path || ''),
    pattern: String(patch.pattern || ''),
    command: String(patch.command || ''),
    tool_status: String(patch.tool_status || ''),
    ts: new Date().toISOString(),
    seq,
  })
}

export function clearPipelineLive(runId: string): void {
  const id = String(runId || '').trim()
  if (id) states.delete(id)
}

export function getPipelineLive(runId: string): PipelineLiveUi | null {
  const id = String(runId || '').trim()
  return id ? states.get(id) || null : null
}
