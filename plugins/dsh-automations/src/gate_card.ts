/**
 * 门禁审核卡片。企微走现有推送；飞书用同一正文。
 * 不在这里建知识库文档。凭证字段即使传入也不进入正文。
 */

import { buildFeishuMarkdown } from './feishu_docs.js'
import { deliverWecom } from './wecom.js'

export interface GateReviewCardInput {
  gate_id: string
  step_id: string
  risk_level: string
  summary: string
  artifact_hash: string
  token?: string
}

export interface GateReviewChannels {
  wecom: string
  feishu: string
}

export function renderGateReviewChannels(input: GateReviewCardInput): GateReviewChannels {
  const hash = String(input.artifact_hash || '').trim()
  const prefix = hash.slice(0, 8)
  const summary = String(input.summary || '').replace(/\s+/g, ' ').trim() || '无摘要'
  const body = [
    `门禁 ${String(input.gate_id || '').trim()} 待审核`,
    `步骤 ${String(input.step_id || '').trim()} · 风险 ${String(input.risk_level || '').trim()}`,
    `产物摘要：${summary}`,
    `产物哈希：${prefix}`,
  ].join('\n')
  return {
    wecom: body,
    feishu: buildFeishuMarkdown(`门禁 ${String(input.gate_id || '').trim()} 待审核`, body),
  }
}

export async function sendGateReviewCard(input: GateReviewCardInput): Promise<{
  ok: boolean
  status: 'sent' | 'skipped' | 'failed'
  reason: string
}> {
  const rendered = renderGateReviewChannels(input)
  const prefix = String(input.artifact_hash || '').trim().slice(0, 8)
  if (!prefix || !rendered.wecom.includes(`产物摘要：`) || !rendered.wecom.includes(prefix) || !rendered.feishu.includes(prefix)) {
    return { ok: false, status: 'failed', reason: 'CARD_INCOMPLETE' }
  }
  const wecom = await deliverWecom({
    pushToWecom: true,
    name: `门禁 ${input.gate_id}`,
    summary: rendered.wecom,
  })
  if (wecom.delivery_status === 'sent') return { ok: true, status: 'sent', reason: '' }
  if (wecom.delivery_status === 'dry_run') return { ok: false, status: 'skipped', reason: 'CARD_DRY_RUN' }
  if (wecom.delivery_status === 'failed') return { ok: false, status: 'failed', reason: 'CARD_DELIVERY_FAILED' }
  return { ok: false, status: 'skipped', reason: 'CARD_CHANNEL_UNSET' }
}
