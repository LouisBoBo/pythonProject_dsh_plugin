/**
 * 输入栏开关 + 流水线时间轴本机接口。只听 127.0.0.1，外站 Origin 不能改状态。
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'

import { defaultDataRoot } from './config.js'
import { getPipelineApiHandlers, type PipelineAction } from './pipelineApi.js'
import {
  COMPOSER_SWITCH_PORT,
  parseSwitchUpdate,
  readComposerSwitch,
  writeComposerSwitch,
} from './switch.js'

const DESKTOP_ORIGIN = 'dsh-app://app'
const SSE_TICK_MS = 300
const SSE_PING_MS = 15_000
const ACTIONS = new Set<PipelineAction>([
  'approve',
  'reject',
  'confirm',
  'accept',
  'status',
  'skip_review',
  'pause',
  'resume',
])

function originKind(origin: string): 'absent' | 'trusted' | 'foreign' {
  if (!origin) return 'absent'
  if (origin === DESKTOP_ORIGIN) return 'trusted'
  try {
    const url = new URL(origin)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'foreign'
    if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') return 'trusted'
  } catch {
    return 'foreign'
  }
  return 'foreign'
}

function isLoopback(address: string | undefined): boolean {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

function send(res: ServerResponse, status: number, body: unknown, origin: string): void {
  const headers: Record<string, string> = {
    'Cache-Control': 'no-store',
  }
  if (status !== 204) headers['Content-Type'] = 'application/json; charset=utf-8'
  if (origin && originKind(origin) === 'trusted') {
    headers['Access-Control-Allow-Origin'] = origin
    headers['Access-Control-Allow-Headers'] = 'Content-Type'
    headers['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS'
    headers.Vary = 'Origin'
  }
  res.writeHead(status, headers)
  res.end(status === 204 ? undefined : JSON.stringify(body))
}

function readBody(req: IncomingMessage, max = 32_768): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += buf.length
      if (size > max) {
        reject(new Error('SWITCH_BODY'))
        req.destroy()
        return
      }
      chunks.push(buf)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

export function startComposerSwitchServer(opts?: {
  root?: string
  port?: number
}): Promise<{ url: string; close: () => Promise<void> }> {
  const root = opts?.root || defaultDataRoot()
  const port = opts?.port ?? COMPOSER_SWITCH_PORT
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      void handle(req, res, root)
    })
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => {
      const addr = server.address()
      const bound = addr && typeof addr === 'object' ? addr.port : port
      resolve({
        url: `http://127.0.0.1:${bound}`,
        close: () =>
          new Promise((done, fail) => {
            server.close((err) => (err ? fail(err) : done()))
          }),
      })
    })
  })
}

async function handle(req: IncomingMessage, res: ServerResponse, root: string): Promise<void> {
  const origin = String(req.headers.origin || '')
  if (!isLoopback(req.socket.remoteAddress)) {
    send(res, 403, { ok: false, error: 'SWITCH_REMOTE' }, '')
    return
  }
  if (originKind(origin) === 'foreign') {
    send(res, 403, { ok: false, error: 'SWITCH_ORIGIN' }, '')
    req.resume()
    return
  }
  const url = (() => {
    try {
      return new URL(req.url || '/', 'http://127.0.0.1')
    } catch {
      return new URL('/', 'http://127.0.0.1')
    }
  })()
  const path = url.pathname
  const method = String(req.method || 'GET').toUpperCase()
  if (method === 'OPTIONS') {
    send(res, 204, '', origin)
    return
  }

  if (path === '/switch') {
    await handleSwitch(req, res, root, origin, method)
    return
  }

  if (path.startsWith('/api/pipeline/')) {
    await handlePipeline(req, res, origin, method, path, url, root)
    return
  }

  send(res, 404, { ok: false, error: 'SWITCH_PATH' }, origin)
}

async function handleSwitch(
  req: IncomingMessage,
  res: ServerResponse,
  root: string,
  origin: string,
  method: string,
): Promise<void> {
  if (method === 'GET') {
    send(res, 200, { ok: true, enabled: readComposerSwitch(root) }, origin)
    return
  }
  if (method !== 'POST') {
    send(res, 405, { ok: false, error: 'SWITCH_METHOD' }, origin)
    return
  }
  let text = ''
  try {
    text = await readBody(req, 1024)
  } catch {
    if (!res.headersSent) send(res, 400, { ok: false, error: 'SWITCH_BODY' }, origin)
    return
  }
  let parsed: unknown
  try {
    parsed = text ? JSON.parse(text) : null
  } catch {
    send(res, 400, { ok: false, error: 'SWITCH_BODY' }, origin)
    return
  }
  const update = parseSwitchUpdate(parsed)
  if (!update.ok) {
    send(res, 400, { ok: false, error: 'SWITCH_BODY' }, origin)
    return
  }
  writeComposerSwitch(update.enabled, root)
  send(res, 200, { ok: true, enabled: update.enabled }, origin)
}

/** 只推送有变化的时间轴快照；300ms 一帧，live 文本增长时自然形成流式感。 */
function handlePipelineStream(
  req: IncomingMessage,
  res: ServerResponse,
  api: NonNullable<ReturnType<typeof getPipelineApiHandlers>>,
  url: URL,
  origin: string,
): void {
  const runId = String(url.searchParams.get('run_id') || '').trim()
  const headers: Record<string, string> = {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  }
  if (origin && originKind(origin) === 'trusted') {
    headers['Access-Control-Allow-Origin'] = origin
    headers.Vary = 'Origin'
  }
  res.writeHead(200, headers)
  res.write('retry: 1500\n\n')

  let closed = false
  let last = ''
  const sendEvent = (event: string, data: string) => {
    if (closed || res.writableEnded) return
    res.write(`event: ${event}\ndata: ${data}\n\n`)
  }
  const emit = () => {
    if (closed) return
    try {
      const result = runId
        ? api.getUi(runId)
        : api.getLatestUi
          ? api.getLatestUi()
          : { ok: false, summary: '不支持', pipeline_ui: null }
      const body = JSON.stringify(result)
      if (body === last) return
      last = body
      sendEvent('pipeline', body)
    } catch (err) {
      sendEvent('error', JSON.stringify({ ok: false, summary: String(err).slice(0, 300) }))
    }
  }
  const tick = setInterval(emit, SSE_TICK_MS)
  const ping = setInterval(() => {
    if (!closed && !res.writableEnded) res.write(': ping\n\n')
  }, SSE_PING_MS)
  const cleanup = () => {
    if (closed) return
    closed = true
    clearInterval(tick)
    clearInterval(ping)
  }
  req.on('close', cleanup)
  res.on('close', cleanup)
  res.on('error', cleanup)
  emit()
}

async function handlePipeline(
  req: IncomingMessage,
  res: ServerResponse,
  origin: string,
  method: string,
  path: string,
  url: URL,
  root: string,
): Promise<void> {
  // 项目桌面打包已迁到对话写码 :18791；本口不再接受 project-release，避免双账本。

  const api = getPipelineApiHandlers()
  if (!api) {
    send(res, 503, { ok: false, error: 'PIPELINE_API_UNSET' }, origin)
    return
  }

  const runMatch = path.match(/^\/api\/pipeline\/runs\/([A-Za-z0-9-]{1,120})$/)
  if (method === 'GET' && path === '/api/pipeline/stream') {
    handlePipelineStream(req, res, api, url, origin)
    return
  }

  if (method === 'GET' && runMatch) {
    const result = api.getUi(runMatch[1] || '')
    send(res, result.ok ? 200 : 404, result, origin)
    return
  }

  if (method === 'GET' && path === '/api/pipeline/runs') {
    const runId = String(url.searchParams.get('run_id') || '').trim()
    if (!runId) {
      send(res, 400, { ok: false, error: 'PIPELINE_RUN_ID' }, origin)
      return
    }
    const result = api.getUi(runId)
    send(res, result.ok ? 200 : 404, result, origin)
    return
  }

  if (method === 'GET' && path === '/api/pipeline/latest') {
    const result = api.getLatestUi ? api.getLatestUi() : { ok: false, summary: '不支持', pipeline_ui: null }
    send(res, result.ok ? 200 : 404, result, origin)
    return
  }

  if (method === 'POST' && path === '/api/pipeline/action') {
    let text = ''
    try {
      text = await readBody(req)
    } catch {
      if (!res.headersSent) send(res, 400, { ok: false, error: 'PIPELINE_BODY' }, origin)
      return
    }
    let parsed: Record<string, unknown>
    try {
      parsed = (text ? JSON.parse(text) : {}) as Record<string, unknown>
    } catch {
      send(res, 400, { ok: false, error: 'PIPELINE_BODY' }, origin)
      return
    }
    const action = String(parsed.action || '').trim() as PipelineAction
    const runId = String(parsed.run_id || '').trim()
    if (!ACTIONS.has(action) || !runId) {
      send(res, 400, { ok: false, error: 'PIPELINE_ACTION' }, origin)
      return
    }
    const checkedRaw = parsed.checked_ids
    const checked_ids = Array.isArray(checkedRaw)
      ? checkedRaw.map((item) => String(item || '').trim()).filter(Boolean)
      : undefined
    try {
      const result = await api.act({
        run_id: runId,
        action,
        token: String(parsed.token || ''),
        checked_ids,
      })
      send(res, result.ok ? 200 : 400, result, origin)
    } catch (err) {
      send(
        res,
        500,
        { ok: false, summary: String(err).slice(0, 400), pipeline_ui: null },
        origin,
      )
    }
    return
  }

  send(res, 404, { ok: false, error: 'PIPELINE_PATH' }, origin)
}
