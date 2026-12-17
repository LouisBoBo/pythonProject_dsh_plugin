import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import {
  openPackagedRelease,
  projectDeskView,
  submitProjectDeploy,
  submitProjectRollback,
} from './threeEnd/deskView.js'
import { ensureDeployTarget, probeDeployTargets } from './threeEnd/deployTargets.js'
import { portraitDocHtml, portraitDocMeta } from './threeEnd/portraitDoc.js'

/** 只服务项目管理页。不占用写码端口 18791，也不注册对话工具。 */
/** 与设备分析 :18794 错开；两插件同机装时不能抢同一口。 */
export const PROJECT_DESK_PORT = 18795

const SHELL_ORIGIN = 'dsh-app://app'

function originAllowed(req: IncomingMessage): boolean {
  const remote = String(req.socket?.remoteAddress || '').trim().toLowerCase()
  if (remote !== '127.0.0.1' && remote !== '::1' && remote !== '::ffff:127.0.0.1') return false
  const origin = String(req.headers.origin || '').trim()
  if (!origin) return true
  if (origin === SHELL_ORIGIN) return true
  try {
    const url = new URL(origin)
    return (url.protocol === 'http:' || url.protocol === 'https:') && (url.hostname === '127.0.0.1' || url.hostname === 'localhost')
  } catch {
    return false
  }
}

function corsHeaders(req: IncomingMessage): Record<string, string> {
  const origin = String(req.headers.origin || '').trim()
  const headers: Record<string, string> = {
    'Access-Control-Allow-Private-Network': 'true',
  }
  if (origin && originAllowed(req)) {
    headers['Access-Control-Allow-Origin'] = origin
    headers.Vary = 'Origin'
  }
  return headers
}

function send(res: ServerResponse, status: number, body: unknown, req: IncomingMessage): void {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json; charset=utf-8',
    ...corsHeaders(req),
  }
  res.writeHead(status, headers)
  res.end(JSON.stringify(body))
}

function sendHtml(res: ServerResponse, status: number, html: string, req: IncomingMessage): void {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    ...corsHeaders(req),
  })
  res.end(html)
}

function readBody(req: IncomingMessage, max = 32_768): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += buf.length
      if (size > max) {
        reject(new Error('DESK_BODY'))
        req.destroy()
        return
      }
      chunks.push(buf)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

export function startProjectDeskServer(): void {
  const server = createServer((req, res) => {
    void (async () => {
    const method = (req.method || 'GET').toUpperCase()
    let path = '/'
    let workspace = ''
    let sessionId = ''
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1')
      path = url.pathname
      workspace = url.searchParams.get('workspace') || ''
      sessionId = url.searchParams.get('session_id') || ''
    } catch {
      send(res, 400, { ok: false, code: 'directory_invalid', status: '打不开这个工作区', can_deploy: false, lanes: [], releases: [] }, req)
      return
    }
    if (method === 'OPTIONS') {
      const origin = String(req.headers.origin || '').trim()
      res.writeHead(204, {
        'Access-Control-Allow-Origin': originAllowed(req) ? origin : 'null',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Access-Control-Allow-Private-Network': 'true',
      })
      res.end()
      return
    }
    if (!originAllowed(req)) {
      send(res, 403, { ok: false, result: '打不开这个工作区', reason: '打不开这个工作区' }, req)
      return
    }
    if (method === 'POST' && path === '/api/project-desk/deploy') {
      let text = ''
      try {
        text = await readBody(req)
      } catch {
        if (!res.headersSent) send(res, 400, { ok: false, result: '打不开这个工作区', reason: '打不开这个工作区' }, req)
        return
      }
      let parsed: Record<string, unknown> = {}
      try {
        parsed = (text ? JSON.parse(text) : {}) as Record<string, unknown>
      } catch {
        send(res, 400, { ok: false, result: '打不开这个工作区', reason: '打不开这个工作区' }, req)
        return
      }
      const reply = await submitProjectDeploy(String(parsed.workspace || ''), {
        sessionId: String(parsed.session_id || ''),
        end: String(parsed.end || ''),
        name: String(parsed.name || ''),
        target: String(parsed.target || ''),
        cursorChatBase: String(parsed.cursor_chat_base || ''),
      })
      send(res, 200, { ok: reply.ok, result: reply.result, reason: reply.reason }, req)
      return
    }
    if (method === 'POST' && path === '/api/project-desk/rollback') {
      let text = ''
      try {
        text = await readBody(req)
      } catch {
        if (!res.headersSent) send(res, 200, { ok: false, result: '不能回退', reason: '不能回退' }, req)
        return
      }
      let parsed: Record<string, unknown> = {}
      try {
        parsed = (text ? JSON.parse(text) : {}) as Record<string, unknown>
      } catch {
        send(res, 200, { ok: false, result: '不能回退', reason: '不能回退' }, req)
        return
      }
      const reply = await submitProjectRollback(String(parsed.workspace || ''), String(parsed.release_id || ''), {
        cursorChatBase: String(parsed.cursor_chat_base || ''),
        schemaConfirm: parsed.schema_confirm === true,
      })
      send(res, 200, { ok: reply.ok, result: reply.result, reason: reply.reason }, req)
      return
    }
    if (method === 'POST' && path === '/api/project-desk/open') {
      let text = ''
      try {
        text = await readBody(req)
      } catch {
        if (!res.headersSent) send(res, 200, { ok: false, result: '安装包暂时打不开' }, req)
        return
      }
      let parsed: Record<string, unknown> = {}
      try {
        parsed = (text ? JSON.parse(text) : {}) as Record<string, unknown>
      } catch {
        send(res, 200, { ok: false, result: '安装包暂时打不开' }, req)
        return
      }
      const opened = await openPackagedRelease(String(parsed.workspace || ''), String(parsed.release_id || ''), {
        cursorChatBase: String(parsed.cursor_chat_base || ''),
      })
      send(res, 200, { ok: opened.ok, result: opened.result }, req)
      return
    }
    if (method === 'GET' && path === '/api/project-desk/deploy-targets') {
      try {
        const probe = await probeDeployTargets(workspace)
        send(res, 200, probe, req)
      } catch {
        send(
          res,
          200,
          {
            ok: false,
            base_url: '',
            agent_online: false,
            rows: [],
            conditions: [],
            ready_for: { Server: false, Web: false },
            standard_note: '本机只订一套后端落点、一套前端落点。项目放在何处都行，都按这套标准部署。',
            can_ensure_web: false,
            can_ensure_server: false,
            hint: '部署目标暂时读不到',
          },
          req,
        )
      }
      return
    }
    if (
      method === 'POST' &&
      (path === '/api/project-desk/ensure-deploy-target' || path === '/api/project-desk/ensure-web-target')
    ) {
      let text = ''
      try {
        text = await readBody(req)
      } catch {
        if (!res.headersSent) {
          send(res, 200, { ok: false, result: '不能添加', reason: '不能添加', created: false }, req)
        }
        return
      }
      let parsed: Record<string, unknown> = {}
      try {
        parsed = (text ? JSON.parse(text) : {}) as Record<string, unknown>
      } catch {
        send(res, 200, { ok: false, result: '不能添加', reason: '不能添加', created: false }, req)
        return
      }
      const end =
        path === '/api/project-desk/ensure-web-target'
          ? 'Web'
          : String(parsed.end || parsed.target_end || 'Web')
      const ensured = await ensureDeployTarget(String(parsed.workspace || workspace || ''), end, {
        path: String(parsed.path || ''),
      })
      send(res, 200, ensured, req)
      return
    }
    if (method === 'GET' && path === '/api/project-desk/portrait-meta') {
      try {
        const meta = portraitDocMeta(workspace)
        send(res, 200, {
          ok: true,
          matched: meta.matched,
          name: meta.name,
          title: meta.title,
          project_id: meta.project_id,
        }, req)
      } catch {
        send(res, 200, { ok: true, matched: false, name: '项目画像.html', title: '', project_id: '' }, req)
      }
      return
    }
    if (method === 'GET' && path === '/api/project-desk/portrait-doc') {
      try {
        const html = portraitDocHtml(workspace)
        if (!html) {
          send(res, 404, { ok: false, result: '这个项目还没有项目画像' }, req)
          return
        }
        sendHtml(res, 200, html, req)
      } catch {
        send(res, 404, { ok: false, result: '这个项目还没有项目画像' }, req)
      }
      return
    }
    if (method !== 'GET' || path !== '/api/project-desk') {
      send(res, 404, { ok: false, code: 'not_found', status: '没有这个页面', can_deploy: false, lanes: [], releases: [] }, req)
      return
    }
    try {
      send(res, 200, projectDeskView(workspace, { sessionId }), req)
    } catch {
      send(res, 200, { ok: false, code: 'directory_invalid', status: '打不开这个工作区', can_deploy: false, lanes: [], releases: [] }, req)
    }
    })().catch(() => {
      if (!res.headersSent) send(res, 200, { ok: false, result: '打不开这个工作区', reason: '打不开这个工作区' }, req)
    })
  })
  server.on('error', () => {
    /* 端口被占用时不拖垮任务上下文侧栏 */
  })
  server.listen(PROJECT_DESK_PORT, '127.0.0.1')
}
