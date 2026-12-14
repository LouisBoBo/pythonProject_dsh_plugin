import { createReadStream, existsSync, statSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import {
  buildOverview,
  currentSource,
  DeviceApiError,
  getDevice,
  getHealth,
  getTelemetry,
  listAlarms,
  probeLiveSource,
  resolveLiveSource,
} from './adapters/device_api.js'
import { loadConfig, publicConfigView, saveConfig } from './config.js'
import { buildLeadershipBrief } from './brief.js'
import { runDiagnose } from './diagnose.js'
import { generateReport } from './report.js'
import { listReports, readReportMarkdown } from './store.js'
import { packageRoot, PLUGIN_VERSION } from './util.js'
import { publicMesConfig, saveMesStore } from './mes_store.js'
import { publicDeviceSourceHint, readWorkbuddyLlm, readWorkbuddyMes } from './workbuddy_config.js'

let server: Server | null = null
let listenAddr = ''

export function isServerRunning(): boolean {
  return Boolean(server)
}

export function getListenAddr(): string {
  return listenAddr
}

const DESKTOP_ORIGIN = 'dsh-app://app'

function requestOrigin(req: IncomingMessage): string {
  return String(req.headers.origin || '').trim()
}

function isTrustedBrowserOrigin(origin: string): boolean {
  if (!origin) return false
  if (origin === DESKTOP_ORIGIN) return true
  try {
    const u = new URL(origin)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false
    return u.hostname === '127.0.0.1' || u.hostname === 'localhost'
  } catch {
    return false
  }
}

function corsHeaders(req?: IncomingMessage): Record<string, string> {
  const origin = req ? requestOrigin(req) : ''
  if (origin && isTrustedBrowserOrigin(origin)) {
    return {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,OPTIONS',
      Vary: 'Origin',
    }
  }
  return {}
}

function send(res: ServerResponse, status: number, body: unknown, req?: IncomingMessage): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...corsHeaders(req),
  })
  res.end(JSON.stringify(body))
}

function pathname(req: IncomingMessage): string {
  try {
    return new URL(req.url || '/', 'http://127.0.0.1').pathname
  } catch {
    return '/'
  }
}

function query(req: IncomingMessage): URLSearchParams {
  try {
    return new URL(req.url || '/', 'http://127.0.0.1').searchParams
  } catch {
    return new URLSearchParams()
  }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (c) => {
      const buf = Buffer.isBuffer(c) ? c : Buffer.from(c)
      size += buf.length
      if (size > 256 * 1024) {
        req.destroy()
        reject(new Error('请求体过大'))
        return
      }
      chunks.push(buf)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const raw = await readBody(req)
  if (!raw.trim()) return {}
  const data = JSON.parse(raw) as unknown
  if (!data || typeof data !== 'object') return {}
  return data as Record<string, unknown>
}

function isLoopbackRemoteAddress(req: IncomingMessage): boolean {
  const raw = String(req.socket.remoteAddress || '')
    .trim()
    .toLowerCase()
  if (!raw) return false
  return raw === '127.0.0.1' || raw === '::1' || raw === '::ffff:127.0.0.1'
}

function rejectNonLoopback(req: IncomingMessage, res: ServerResponse): boolean {
  if (!isLoopbackRemoteAddress(req)) {
    send(res, 403, { ok: false, detail: '仅允许本机访问' }, req)
    return true
  }
  const origin = requestOrigin(req)
  if (origin && !isTrustedBrowserOrigin(origin)) {
    send(res, 403, { ok: false, detail: '拒绝非本机 Origin' }, req)
    return true
  }
  return false
}

function fail(res: ServerResponse, req: IncomingMessage, e: unknown): void {
  if (e instanceof DeviceApiError) {
    const status =
      e.code === 'not_found' ? 404 : e.code === 'auth_error' || e.code === 'not_configured' ? 400 : 400
    send(res, status, { ok: false, code: e.code, detail: e.message }, req)
    return
  }
  send(res, 500, { ok: false, code: 'error', detail: e instanceof Error ? e.message : String(e) }, req)
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const cfg = loadConfig()
  const path = pathname(req)
  const method = (req.method || 'GET').toUpperCase()

  if (method === 'OPTIONS') {
    res.writeHead(204, corsHeaders(req))
    res.end()
    return
  }

  if (method === 'GET' && (path === '/health' || path === '/')) {
    const llm = readWorkbuddyLlm()
    send(
      res,
      200,
      {
        ok: true,
        service: 'dsh-device-assist',
        version: PLUGIN_VERSION,
        listen: listenAddr || `http://${cfg.listen}:${cfg.port}`,
        view: publicConfigView(cfg),
        source: currentSource(),
        llmConfigured: Boolean(llm.baseUrl && llm.apiKey),
        apiConfigured: publicDeviceSourceHint().configured,
      },
      req,
    )
    return
  }

  if (rejectNonLoopback(req, res)) return

  // 本机托管 ECharts（离线可用，不依赖外网 CDN）
  if (method === 'GET' && path === '/vendor/echarts.min.js') {
    const file = join(packageRoot(), 'assets', 'vendor', 'echarts.min.js')
    if (!existsSync(file)) {
      send(res, 404, { ok: false, detail: 'echarts 资源缺失' }, req)
      return
    }
    const st = statSync(file)
    res.writeHead(200, {
      'Content-Type': 'application/javascript; charset=utf-8',
      'Content-Length': st.size,
      'Cache-Control': 'public, max-age=86400',
      ...corsHeaders(req),
    })
    createReadStream(file).pipe(res)
    return
  }

  try {
    if (method === 'GET' && path === '/api/overview') {
      send(res, 200, await buildOverview(), req)
      return
    }

    if (method === 'GET' && path === '/api/probe') {
      const probe = await probeLiveSource()
      send(res, 200, { ok: true, probe, source: currentSource(), resolve: resolveLiveSource() }, req)
      return
    }

    if (method === 'GET' && path === '/api/brief') {
      const limit = Number(query(req).get('limit') || 3)
      const brief = await buildLeadershipBrief(limit)
      send(res, 200, { ok: true, brief }, req)
      return
    }

    if (method === 'POST' && path === '/api/brief') {
      const body = await readJson(req)
      const limit = Number(body.limit || 3)
      const brief = await buildLeadershipBrief(limit)
      send(res, 200, { ok: true, brief }, req)
      return
    }

    if (method === 'GET' && path.startsWith('/api/device/')) {
      const id = decodeURIComponent(path.slice('/api/device/'.length)).split('/')[0]
      const device = await getDevice(id)
      const health = await getHealth(id)
      const windowMin = Number(query(req).get('windowMin') || 30)
      const telemetry = await getTelemetry(id, windowMin)
      const alarms = await listAlarms(id)
      send(res, 200, { ok: true, device, health, telemetry, alarms, source: currentSource() }, req)
      return
    }

    if (method === 'GET' && path === '/api/alarms') {
      const deviceId = String(query(req).get('deviceId') || '').trim() || undefined
      send(res, 200, { ok: true, items: await listAlarms(deviceId), source: currentSource() }, req)
      return
    }

    if (method === 'POST' && path === '/api/diagnose') {
      const body = await readJson(req)
      const deviceId = String(body.deviceId || '').trim()
      const windowMin = Number(body.windowMin || 30)
      const result = await runDiagnose(deviceId, windowMin)
      send(res, 200, { ok: true, diagnose: result }, req)
      return
    }

    if (method === 'POST' && path === '/api/report') {
      const body = await readJson(req)
      const deviceId = String(body.deviceId || '').trim()
      const windowMin = Number(body.windowMin || 30)
      const out = await generateReport(deviceId, windowMin)
      send(res, 200, { ok: true, report: out.report, markdown: out.markdown, diagnose: out.diagnose }, req)
      return
    }

    if (method === 'GET' && path === '/api/reports') {
      send(res, 200, { ok: true, items: listReports(cfg.dataRoot) }, req)
      return
    }

    if (method === 'GET' && path.startsWith('/api/reports/')) {
      const id = decodeURIComponent(path.slice('/api/reports/'.length))
      const md = readReportMarkdown(cfg.dataRoot, id)
      if (!md) {
        send(res, 404, { ok: false, code: 'not_found', detail: '报告不存在' }, req)
        return
      }
      send(res, 200, { ok: true, id, markdown: md }, req)
      return
    }

    if (method === 'GET' && path === '/api/mes-config') {
      send(res, 200, { ok: true, mes: publicMesConfig() }, req)
      return
    }

    if (method === 'PUT' && path === '/api/mes-config') {
      const body = await readJson(req)
      try {
        const mes = saveMesStore({
          baseUrl: body.baseUrl != null ? String(body.baseUrl) : undefined,
          username: body.username != null ? String(body.username) : undefined,
          password: body.password != null ? String(body.password) : undefined,
          token: body.token != null ? String(body.token) : undefined,
          enterpriseCode: body.enterpriseCode != null ? String(body.enterpriseCode) : undefined,
          instanceId: body.instanceId != null ? String(body.instanceId) : undefined,
        })
        send(res, 200, { ok: true, mes }, req)
      } catch (e) {
        send(
          res,
          400,
          { ok: false, code: 'invalid', detail: e instanceof Error ? e.message : String(e) },
          req,
        )
      }
      return
    }

    if (method === 'GET' && path === '/api/settings') {
      const mes = readWorkbuddyMes()
      const hint = publicDeviceSourceHint()
      const store = publicMesConfig()
      send(
        res,
        200,
        {
          ok: true,
          view: publicConfigView(cfg),
          source: currentSource(),
          resolve: resolveLiveSource(),
          api: hint,
          mes: {
            configured: hint.mesConfigured,
            baseUrl: hint.mesBaseUrl,
            hasUser: Boolean(mes.username),
            hasPassword: Boolean(mes.password),
            hasToken: Boolean(mes.token),
            enterpriseCode: mes.enterpriseCode || store.enterpriseCode || '',
            storePath: store.storePath,
          },
          llmConfigured: Boolean(readWorkbuddyLlm().baseUrl && readWorkbuddyLlm().apiKey),
          hint:
            'MES 账号请到「系统设置 → 设备MES」填写（随本插件安装出现；写入本机 ~/.dsh/workbuddy-mes.yaml）。' +
            '对鼎泰业务数据仅只读，禁止工单/状态写回。本页只调调度（端口/轮询/forceMock）。关闭 forceMock 后走真源。',
        },
        req,
      )
      return
    }

    if (method === 'PATCH' && path === '/api/settings') {
      const body = await readJson(req)
      const next = saveConfig({
        pollSec: body.pollSec != null ? Number(body.pollSec) : undefined,
        forceMock: body.forceMock != null ? Boolean(body.forceMock) : undefined,
        port: body.port != null ? Number(body.port) : undefined,
      })
      send(res, 200, { ok: true, view: publicConfigView(next) }, req)
      return
    }

    send(res, 404, { ok: false, detail: 'not found' }, req)
  } catch (e) {
    fail(res, req, e)
  }
}

export function startServer(): Promise<string> {
  if (server) return Promise.resolve(listenAddr)
  const cfg = loadConfig()
  return new Promise((resolve, reject) => {
    const s = createServer((req, res) => {
      void handle(req, res)
    })
    s.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') {
        reject(
          new Error(
            `端口 ${cfg.port} 已被占用。请改本插件端口（不要误杀 ESC 18786 / 写码 18791 / 自动化 18789）。`,
          ),
        )
        return
      }
      reject(err)
    })
    s.listen(cfg.port, cfg.listen, () => {
      server = s
      listenAddr = `http://${cfg.listen}:${cfg.port}`
      resolve(listenAddr)
    })
  })
}

export function stopServer(): Promise<void> {
  return new Promise((resolve) => {
    if (!server) {
      resolve()
      return
    }
    server.close(() => {
      server = null
      listenAddr = ''
      resolve()
    })
  })
}
