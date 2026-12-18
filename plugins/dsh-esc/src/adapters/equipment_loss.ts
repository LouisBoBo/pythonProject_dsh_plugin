/**
 * 设备故障分析：优先打设备分析 /api/loss-review 正本。
 */
import type { ConnectorConfig, QueryResult } from '../types.js'
import { resolveMesConnector } from './mes.js'

import { deviceAssistBaseUrl } from '../device_assist_url.js'

/** 故障包含多路维修/停机/出图，冷启动偶发 >60s；超时映射为 ask_unreachable */
const ASK_TIMEOUT_MS = 120_000
const CSRF = { 'Content-Type': 'application/json', 'X-DSH-Device-Assist': '1' }

function askBaseUrl(): string {
  return deviceAssistBaseUrl()
}

export async function buildEquipmentLossReview(
  cfg: ConnectorConfig | undefined,
  opts?: { packFetch?: () => Promise<Record<string, unknown>> },
): Promise<QueryResult> {
  if (!cfg || !cfg.enabled) {
    return {
      ok: false,
      source: 'none',
      code: 'connector_disabled',
      detail: 'MES 连接器未启用。请启用公司 MES 或打开「设备故障分析」场景。',
    }
  }

  const live = resolveMesConnector(cfg)
  if (live.mode === 'mock') {
    return {
      ok: true,
      source: 'mock',
      detail: 'mock 设备故障分析',
      data: {
        brief_version: 1,
        report_markdown:
          '# 设备故障分析（mock）\n\n## 结论\n演示数据。\n\n## 1. 故障分类\n\n## 5. 怎么减少故障（有据）\n- 演示动作\n',
        usage: '原样用 report_markdown；禁止编造；单机细因走侧栏根因研判。',
      },
    }
  }

  if (!opts?.packFetch && !live.baseUrl.trim()) {
    return {
      ok: false,
      source: 'none',
      code: 'connector_unconfigured',
      detail: '未配置 MES。请到「系统设置 → 设备MES」填写。',
    }
  }

  try {
    const pack = opts?.packFetch
      ? await opts.packFetch()
      : await (async () => {
          const res = await fetch(`${askBaseUrl()}/api/loss-review`, {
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
              detail: `设备故障分析 HTTP ${res.status}`,
              ...body,
            }
          }
          return body
        })()

    if (pack.ok === true && pack.report_markdown) {
      return {
        ok: true,
        source: 'http',
        detail: `设备故障分析 v${pack.brief_version || 1}（设备分析正本）`,
        data: {
          ...pack,
          usage:
            String(pack.usage || '') ||
            '原样采用 report_markdown；停机旁证缺日不补 0；禁止对领导复述接口名；单机细因走侧栏根因研判。',
        },
      }
    }
    return {
      ok: false,
      source: 'http',
      code: 'loss_review_failed',
      detail: String(pack.detail || pack.error || '设备故障分析未返回正文'),
      data: { gaps: [String(pack.detail || '见设备分析助手是否已启动')] },
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    return {
      ok: false,
      source: 'none',
      code: 'ask_unreachable',
      detail: `设备故障分析不可达：${msg}`,
      data: { gaps: [msg] },
    }
  }
}
