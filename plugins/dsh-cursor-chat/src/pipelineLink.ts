/**
 * 流水线关联字段。只从请求里读取，不写入 Cursor 自己的 job.run_id。
 * 缺省表示普通写码 / Git 交付，不拒绝。
 */

export const PIPELINE_PROTOCOL_VERSION = 1

const ID_RE = /^[A-Za-z0-9_-]{1,80}$/

export interface PipelineLink {
  pipeline_run_id?: string
  pipeline_epic_id?: string
  pipeline_step_id?: string
}

export function keepPipelineId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  return ID_RE.test(text) ? text : undefined
}

export function readPipelineLink(source: unknown): PipelineLink {
  if (!source || typeof source !== 'object') return {}
  const raw = source as Record<string, unknown>
  const link: PipelineLink = {}
  // 只认 pipeline_*；禁止把 Cursor/宿主的 run_id 误写成流水线编号
  const runId = keepPipelineId(raw.pipeline_run_id)
  const epicId = keepPipelineId(raw.pipeline_epic_id)
  const stepId = keepPipelineId(raw.pipeline_step_id)
  if (runId) link.pipeline_run_id = runId
  if (epicId) link.pipeline_epic_id = epicId
  if (stepId) link.pipeline_step_id = stepId
  return link
}

/** 没带版本的旧客户端继续放行；带了但不是本端版本则拒绝。 */
export function protocolAccepted(value: unknown): boolean {
  return value === undefined || value === null || value === '' || value === PIPELINE_PROTOCOL_VERSION
}
