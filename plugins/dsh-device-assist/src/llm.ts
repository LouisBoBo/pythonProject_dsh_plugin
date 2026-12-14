import { readWorkbuddyLlm } from './workbuddy_config.js'

export class LlmError extends Error {
  code: 'not_configured' | 'llm_error'
  constructor(code: LlmError['code'], message: string) {
    super(message)
    this.code = code
  }
}

function chatCompletionsUrl(base: string): string {
  const raw = String(base || '').trim()
  if (!raw) return ''
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return ''
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return ''
  if (u.username || u.password) return ''
  let path = u.pathname.replace(/\/+$/, '')
  if (path.endsWith('/chat/completions')) return `${u.origin}${path}`
  if (/^api\.deepseek\.com$/i.test(u.hostname) && !/\/v\d+$/i.test(path)) {
    path = path && path !== '/' ? `${path}/v1` : '/v1'
  }
  const prefix = !path || path === '/' ? '' : path
  return `${u.origin}${prefix}/chat/completions`
}

export async function chatComplete(system: string, user: string, timeoutMs = 60_000): Promise<string> {
  const cred = readWorkbuddyLlm()
  if (!cred.baseUrl || !cred.apiKey) {
    throw new LlmError('not_configured', '未配置对话模型。请到 WorkBuddy「系统配置」填写 deepseek')
  }
  const url = chatCompletionsUrl(cred.baseUrl)
  if (!url) throw new LlmError('not_configured', 'deepseek.base_url 无效')

  let res: Response
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cred.apiKey}`,
      },
      body: JSON.stringify({
        model: cred.model || 'deepseek-chat',
        temperature: 0.2,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (e) {
    throw new LlmError('llm_error', e instanceof Error ? e.message : String(e))
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new LlmError('llm_error', `LLM HTTP ${res.status} ${text.slice(0, 200)}`)
  }
  const data = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>
  }
  const content = String(data.choices?.[0]?.message?.content || '').trim()
  if (!content) throw new LlmError('llm_error', '模型返回空内容')
  return content
}
