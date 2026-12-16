/**
 * 鼎泰 AI 设备诊断（底层=维修知识库）。
 * POST 语义为诊断查询，不写 MES。
 */
import { assertOutboundHttpBase } from '../util.js'
import { readWorkbuddyDingtaiAi } from '../workbuddy_config.js'

export type DingtaiAiDiagnoseInput = {
  repairId: number
  equipmentCode: string
  equipmentName: string
  faultDesc: string
  user: string
}

export type DingtaiAiDiagnoseRaw = {
  ok: boolean
  error?: string
  diagnosis: string
  conversationId: string
  messageId: string
  repairId: number
  analysisLines: string[]
  solutionLines: string[]
}

function asRec(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
}

/** 从 diagnosis Markdown 拆「故障分析 / 解决方案」条目 */
export function parseDiagnosisMarkdown(md: string): {
  analysisLines: string[]
  solutionLines: string[]
} {
  const text = String(md || '').trim()
  if (!text) return { analysisLines: [], solutionLines: [] }
  const analysisLines: string[] = []
  const solutionLines: string[] = []
  let mode: 'none' | 'analysis' | 'solution' = 'none'
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    if (/故障分析|根因|原因分析/.test(line) && /\*\*|：|:|#/.test(line + '：')) {
      mode = 'analysis'
      continue
    }
    if (/解决方案|处置|建议|维修方案/.test(line) && /\*\*|：|:|#/.test(line + '：')) {
      mode = 'solution'
      continue
    }
    if (/^安全提示/.test(line)) {
      if (mode === 'solution') solutionLines.push(line.replace(/^\d+[\.、)\s]*/, ''))
      continue
    }
    const item = line.replace(/^\d+[\.、)\s]*/, '').replace(/^\*\*/, '').replace(/\*\*$/, '').trim()
    if (!item || item.startsWith('#')) continue
    if (mode === 'analysis') analysisLines.push(item)
    else if (mode === 'solution') solutionLines.push(item)
  }
  if (!analysisLines.length && !solutionLines.length) {
    analysisLines.push(text.slice(0, 400))
  }
  return { analysisLines, solutionLines }
}

export async function callDingtaiAiDiagnose(
  input: DingtaiAiDiagnoseInput,
  timeoutMs = 60_000,
): Promise<DingtaiAiDiagnoseRaw> {
  const cred = readWorkbuddyDingtaiAi()
  if (!cred.baseUrl) {
    return {
      ok: false,
      error: 'not_configured',
      diagnosis: '',
      conversationId: '',
      messageId: '',
      repairId: input.repairId,
      analysisLines: [],
      solutionLines: [],
    }
  }
  let origin: string
  try {
    origin = assertOutboundHttpBase(cred.baseUrl, 'dingtai_ai.base_url')
  } catch (e) {
    return {
      ok: false,
      error: e instanceof Error ? e.message : 'bad_url',
      diagnosis: '',
      conversationId: '',
      messageId: '',
      repairId: input.repairId,
      analysisLines: [],
      solutionLines: [],
    }
  }
  const faultDesc = String(input.faultDesc || '').trim()
  if (!faultDesc) {
    return {
      ok: false,
      error: 'empty_fault_desc',
      diagnosis: '',
      conversationId: '',
      messageId: '',
      repairId: input.repairId,
      analysisLines: [],
      solutionLines: [],
    }
  }
  const url = `${origin}/api/equipment/ai-diagnose`
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Content-Type': 'application/json; charset=utf-8',
  }
  if (cred.token) headers.Authorization = `Bearer ${cred.token}`

  let res: Response
  try {
    res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        repairId: Number(input.repairId) || 0,
        equipmentCode: String(input.equipmentCode || ''),
        equipmentName: String(input.equipmentName || ''),
        faultDesc,
        user: String(input.user || 'device-assist'),
      }),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (e) {
    return {
      ok: false,
      error: e instanceof Error ? e.message : String(e),
      diagnosis: '',
      conversationId: '',
      messageId: '',
      repairId: input.repairId,
      analysisLines: [],
      solutionLines: [],
    }
  }

  let body: unknown = {}
  try {
    body = await res.json()
  } catch {
    body = {}
  }
  const root = asRec(body)
  const data = asRec(root.data)
  const diagnosis = String(data.diagnosis || root.diagnosis || '')
  const code = Number(root.code)
  const okHttp = res.ok && (code === 0 || code === 200 || root.message === 'ok' || Boolean(diagnosis))
  if (!okHttp || !diagnosis.trim()) {
    return {
      ok: false,
      error: !res.ok
        ? `http_${res.status}`
        : diagnosis.trim()
          ? 'bad_payload'
          : 'empty',
      diagnosis,
      conversationId: String(data.conversationId || ''),
      messageId: String(data.messageId || ''),
      repairId: Number(data.repairId ?? input.repairId) || 0,
      analysisLines: [],
      solutionLines: [],
    }
  }
  const parsed = parseDiagnosisMarkdown(diagnosis)
  return {
    ok: true,
    diagnosis,
    conversationId: String(data.conversationId || ''),
    messageId: String(data.messageId || ''),
    repairId: Number(data.repairId ?? input.repairId) || 0,
    analysisLines: parsed.analysisLines,
    solutionLines: parsed.solutionLines,
  }
}
