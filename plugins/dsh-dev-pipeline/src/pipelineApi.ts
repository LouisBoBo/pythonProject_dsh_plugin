/**
 * 本机时间轴 API 的动作回调。由插件 apply 注入，供 switch-server 调用。
 * 不把凭证写进日志。
 */

import type { PipelineUi } from './timeline.js'

export type PipelineAction =
  | 'approve'
  | 'reject'
  | 'confirm'
  | 'accept'
  | 'status'
  | 'skip_review'
  | 'pause'
  | 'resume'

export interface PipelineActionRequest {
  run_id: string
  action: PipelineAction
  token?: string
  checked_ids?: string[]
}

export interface PipelineActionResult {
  ok: boolean
  summary: string
  pipeline_ui: PipelineUi | null
}

export interface PipelineApiHandlers {
  getUi(runId: string): PipelineActionResult
  /** 最近一次任务（优先进行中），供时间轴兜底。 */
  getLatestUi?(): PipelineActionResult
  act(req: PipelineActionRequest): Promise<PipelineActionResult>
}

let handlers: PipelineApiHandlers | null = null

export function setPipelineApiHandlers(next: PipelineApiHandlers | null): void {
  handlers = next
}

export function getPipelineApiHandlers(): PipelineApiHandlers | null {
  return handlers
}
