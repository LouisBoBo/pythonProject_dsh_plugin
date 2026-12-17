/**
 * 这一轮到底做完没有：只认读盘、端口响应、运行中的接口文档、实际跑过的测试。
 * 模型结论文案不算完成。对不上的项记未过，完成度 = 通过数 / 检查数。
 */
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { readBackendPort, resolveBackendRoot } from './backendRestart.js'
import {
  assessBackend,
  collectRoutePaths,
  openApiBodyWithRoutes,
  readFrontendDevPort,
} from './serviceEnsure.js'
import { isDeleteIntent } from './deleteIntent.js'
import { normalizeRel } from './pathScope.js'
import {
  detectProjectLayout,
  isBackendRuntimeRel,
  isFrontendTouchRel,
} from './projectLayout.js'

export type AuditCheck = { name: string; ok: boolean; detail: string }

export type CompletionScore = { passed: number; total: number; percent: number }

/**
 * 运行环境探测：前后端端口单独失败只作提示，不挡「需求已落盘」完成态。
 * requirement_api（本轮改了后端且核对运行中 OpenAPI）仍属硬失败；
 * 纯前端 mock 字面量已由 shouldCheckLiveOpenApi 跳过，不会误入此项。
 * 落盘指纹、删除验尸（确有残留）、页面/挂载/契约/库表/测试仍属硬失败。
 * delete_probe：读不到菜单/路由探针时只提醒人工确认，不挡完成。
 */
export const ADVISORY_AUDIT = new Set(['frontend_service', 'backend_service', 'delete_probe'])

export function isAdvisoryAuditName(name: string): boolean {
  return ADVISORY_AUDIT.has(String(name || ''))
}

export function scoreChecks(checks: AuditCheck[]): CompletionScore {
  const total = checks.length
  const passed = checks.filter((c) => c.ok).length
  const percent = total ? Math.round((passed / total) * 100) : 0
  return { passed, total, percent }
}

export function finishAudit(
  checks: AuditCheck[],
  emptyDetail = '',
): { ok: boolean; checks: AuditCheck[]; detail: string; completion?: CompletionScore } {
  const completion = checks.length ? scoreChecks(checks) : undefined
  const failed = checks.filter((c) => !c.ok)
  const hardFailed = failed.filter((c) => !isAdvisoryAuditName(c.name))
  const softFailed = failed.filter((c) => isAdvisoryAuditName(c.name))
  if (!checks.length) return { ok: true, checks, detail: emptyDetail }
  if (!hardFailed.length) {
    const softNote =
      softFailed.length > 0
        ? `（另有 ${softFailed.length} 项环境提示，不挡完成）：` +
          softFailed
            .map((c) => c.detail || c.name)
            .filter(Boolean)
            .slice(0, 3)
            .join('；')
        : ''
    return {
      ok: true,
      checks,
      completion,
      detail:
        `交付审计通过，完成度 ${completion!.percent}%（${completion!.passed}/${completion!.total}）` +
        softNote,
    }
  }
  const detail =
    `交付审计未通过（禁止假完成），完成度 ${completion!.percent}%（${completion!.passed}/${completion!.total}）：` +
    hardFailed
      .map((c) => c.detail || c.name)
      .filter(Boolean)
      .slice(0, 4)
      .join('；')
  return { ok: false, checks, completion, detail }
}

function normRel(raw: string): string {
  return String(raw || '').replace(/\\/g, '/').replace(/^\.?\//, '').trim()
}

function isPageWanted(requirement: string): boolean {
  // 只认明确要页面/界面。单说「列表」「筛选」会把增列、改筛选项误判成缺页面。
  return /页面|界面/.test(String(requirement || ''))
}

function isTestFile(rel: string): boolean {
  return /(?:^|\/)test_[^/]+\.py$/.test(rel) || /(?:^|\/)tests\/[^/]+\.py$/.test(rel)
}

function isViewFile(rel: string): boolean {
  const r = normRel(rel)
  return /\.(vue|tsx|jsx)$/.test(r) && r.includes('/views/')
}

/**
 * 需求里写了页面或界面时，按这一轮的实际落盘判断。
 * 新增/修改要有页面文件同步上来；删除则认被删掉的页面文件，不再要求再交一个新页面。
 */
export function requirementEvidenceChecks(
  requirement: string,
  synced: string[],
  deleted: string[] = [],
): AuditCheck[] {
  if (!isPageWanted(requirement)) return []
  const views = synced.filter(isViewFile)
  const removed = deleted.filter(isViewFile)
  if (isDeleteIntent(requirement)) {
    if (removed.length || views.length) {
      return [{
        name: 'requirement_page',
        ok: true,
        detail: removed.length
          ? '需求里的页面文件已删除'
          : '需求里的页面已有前端页面文件落盘',
      }]
    }
    return []
  }
  return [
    {
      name: 'requirement_page',
      ok: views.length > 0,
      detail: views.length
        ? '需求里的页面已有前端页面文件落盘'
        : '需求里要页面或界面，但没有同步前端页面文件',
    },
  ]
}

const GENERIC_NAME = new Set([
  'report', 'reports', 'index', 'view', 'test', 'tests', 'api', 'app', 'main',
  'router', 'routers', 'schema', 'schemas', 'src', 'frontend', 'backend', 'config',
])

/** 从本轮文件名抽出能对上接口路径的词。reports.py 这类泛名不拿来匹配，避免把同文件里的旧接口算成本轮。 */
export function pathsForThisRound(rels: string[], paths: string[]): string[] {
  const tokens = new Set<string>()
  for (const rel of rels) {
    const base = normRel(rel).split('/').pop() || ''
    const stem = base.replace(/\.[^.]+$/, '')
    const parts = stem
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .split(/[^A-Za-z0-9]+/)
      .map((s) => s.toLowerCase())
      .filter((s) => s.length >= 5 && !GENERIC_NAME.has(s))
    for (const part of parts) tokens.add(part)
  }
  if (!tokens.size) return []
  return paths.filter((p) => {
    const norm = p.toLowerCase().replace(/[_-]/g, '')
    for (const token of tokens) {
      if (norm.includes(token.replace(/[_-]/g, ''))) return true
    }
    return false
  })
}

/** 探测已经确认前端在听时，丢掉同步阶段「端口未监听」的过时说明。 */
export function dropStaleFrontendDownNote(detail: string, frontendUp: boolean): string {
  if (!frontendUp) return detail
  return String(detail || '')
    .replace(/已触碰前端文件；:\d+\s*未在监听（请本机自行开 Vite，插件不再自动 npm run dev）/g, '')
    .replace(/；\s*；/g, '；')
    .replace(/；\s*。/g, '。')
    .trim()
}

function quotedApiPaths(workspace: string, rels: string[]): string[] {
  const found: string[] = []
  const re = /['"`](\/api\/[A-Za-z0-9_\-./{}]+)['"`]/g
  for (const raw of rels) {
    const rel = normalizeRel(raw)
    if (!rel || !/\.(vue|js|ts|jsx|tsx|py|cs)$/.test(rel)) continue
    const full = join(workspace, rel)
    if (!existsSync(full)) continue
    let text = ''
    try {
      text = readFileSync(full, 'utf8').slice(0, 80_000)
    } catch {
      continue
    }
    re.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = re.exec(text))) {
      const path = m[1] || ''
      if (path && !found.includes(path)) found.push(path)
    }
  }
  return found
}

async function fetchStatus(url: string): Promise<number> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(4000) })
    return res.status
  } catch {
    return 0
  }
}

/** 对本机运行中后端直接打本轮接口；404 通常是本机 Plugins 未加载含该接口的 DLL，不是「业务无数据」。 */
export async function probeLiveApiStatuses(
  port: number,
  routePaths: string[],
  fetchImpl: typeof fetch = fetch,
): Promise<{ path: string; status: number }[]> {
  const out: { path: string; status: number }[] = []
  for (const raw of (routePaths || []).slice(0, 6)) {
    const path = String(raw || '').trim()
    if (!path.startsWith('/')) continue
    // 带 {id} 的模板跳过，避免误打
    if (/[{}]/.test(path)) continue
    const url = `http://127.0.0.1:${port}${path}`
    let status = 0
    try {
      const res = await fetchImpl(url, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(4000),
      })
      status = res.status
    } catch {
      status = 0
    }
    out.push({ path, status })
  }
  return out
}

function venvPython(backendRoot: string | null): string {
  if (!backendRoot) return ''
  for (const rel of [
    join(backendRoot, '.venv', 'Scripts', 'python.exe'),
    join(backendRoot, 'venv', 'Scripts', 'python.exe'),
    join(backendRoot, '.venv', 'bin', 'python'),
    join(backendRoot, 'venv', 'bin', 'python'),
  ]) {
    if (existsSync(rel)) return rel
  }
  return ''
}

function runProcess(cmd: string, args: string[], cwd: string, timeoutMs: number): Promise<{ code: number | null; output: string }> {
  return new Promise((resolvePromise) => {
    const child = spawn(cmd, args, { cwd, windowsHide: true })
    let output = ''
    const take = (buf: Buffer) => {
      output = (output + buf.toString('utf8')).slice(-800)
    }
    child.stdout?.on('data', take)
    child.stderr?.on('data', take)
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        /* ignore */
      }
    }, timeoutMs)
    child.once('error', (err) => {
      clearTimeout(timer)
      resolvePromise({ code: null, output: String(err).slice(0, 300) })
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      resolvePromise({ code, output })
    })
  })
}

/** 运行中探测只覆盖本轮改过的前后端文件，不因为工程里还有别的目录就去探。 */
export function liveAuditScope(
  rels: string[],
  workspace?: string,
): { frontend: boolean; backend: boolean } {
  const files = rels.map(normRel).filter(Boolean)
  const layout = workspace ? detectProjectLayout(workspace, files) : null
  return {
    frontend: files.some((r) => isFrontendTouchRel(r, layout)),
    backend: files.some((r) => isBackendRuntimeRel(r, layout) && !isTestFile(r)),
  }
}

/**
 * 是否要用运行中 OpenAPI 核对「本轮接口」。
 * 只认权威范围：本轮同步了后端运行时文件。
 * 纯前端/演示数据轮次常在 mock 或 TODO 注释里写 `/api/...` 字面量，不得据此要求后端已挂载。
 * 空数据排障轮次（forceEmptyDataProbe）即使未改后端也要探针口，避免把 404 当成无业务数据。
 */
export function shouldCheckLiveOpenApi(
  scope: { backend: boolean },
  routePaths: string[] | null | undefined,
  opts?: { forceEmptyDataProbe?: boolean },
): boolean {
  if (!Array.isArray(routePaths) || routePaths.length === 0) return false
  if (opts?.forceEmptyDataProbe) return true
  return Boolean(scope?.backend)
}

/** 用户在抱怨页面/报表空数据（写码与审计共用）。 */
export function looksLikeEmptyDataComplaint(message: string): boolean {
  const t = String(message || '').replace(/\s+/g, '')
  return /(数据为空|没数据|暂无数据|无数据|报表空|界面空|页面空|列表空|表格空)/.test(t)
}

/** 从诉求正文抽出可探测的 /api 路径。 */
export function apiPathsFromText(text: string): string[] {
  const found: string[] = []
  const re = /\/api\/[A-Za-z0-9_\-./{}]+/g
  const raw = String(text || '')
  let m: RegExpExecArray | null
  while ((m = re.exec(raw))) {
    let path = m[0] || ''
    path = path.replace(/[)，,.;。]+$/g, '')
    if (path && !found.includes(path)) found.push(path)
  }
  return found
}

/**
 * 同步之后对真实项目做探测。自检模式不探端口、不跑测试，避免把假通过写进账本。
 * 只探本轮改过的前端或后端；接口只核对本轮文件里出现的路径。
 */
export async function probeLiveAudit(opts: {
  workspace: string
  requirement: string
  synced: string[]
  prior?: AuditCheck[]
}): Promise<AuditCheck[]> {
  if (process.env.CURSOR_CHAT_MOCK === '1') return []
  const workspace = resolve(String(opts.workspace || ''))
  const rels = (opts.synced || []).map(normRel).filter(Boolean)
  const checks: AuditCheck[] = []

  const scope = liveAuditScope(rels, workspace)
  const emptyDataProbe = looksLikeEmptyDataComplaint(opts.requirement)
  const frontPort = scope.frontend ? readFrontendDevPort(workspace, rels) : null
  if (scope.frontend) {
    if (!frontPort) {
      checks.push({
        name: 'frontend_service',
        ok: false,
        detail: '本轮改了前端，但没有从 Vite 配置识别到端口，不能确认前端服务',
      })
    } else {
      const status = await fetchStatus(`http://127.0.0.1:${frontPort}/`)
      const up = status >= 200 && status < 400
      checks.push({
        name: 'frontend_service',
        ok: up,
        detail: up ? `端口 ${frontPort} 已响应（HTTP ${status}）` : `端口 ${frontPort} 没有可用响应`,
      })
    }
  }

  const collected = [
    ...collectRoutePaths(workspace, rels),
    ...quotedApiPaths(workspace, rels),
    ...apiPathsFromText(opts.requirement),
  ].filter((p, i, arr) => arr.indexOf(p) === i)
  // 空数据排障：诉求/文件里出现的 /api 都要能探，不能被「文件名对不上」滤掉
  const routePaths = emptyDataProbe
    ? collected
    : pathsForThisRound(rels, collected)
  // 后端服务探测：改了后端，或空数据排障需要打真实端口
  const needBackendPort = scope.backend || (emptyDataProbe && routePaths.length > 0)
  const backPort = needBackendPort ? readBackendPort(workspace, rels) : null
  let backendUp = false
  if (scope.backend || (emptyDataProbe && routePaths.length > 0)) {
    if (!backPort) {
      checks.push({
        name: 'backend_service',
        ok: false,
        detail: scope.backend
          ? '本轮改了后端，但未能从 Vite 代理或 .ci-server-home/service.info.json 识别本机后台端口，不能确认后端服务'
          : '空数据排障需要打接口，但未能从 Vite 代理或 .ci-server-home/service.info.json 识别本机后台端口',
      })
    } else {
      const assessed = await assessBackend(backPort, [])
      backendUp = assessed.ok
      checks.push({
        name: 'backend_service',
        ok: assessed.ok,
        detail: assessed.backend,
      })
    }
  }

  if (shouldCheckLiveOpenApi(scope, routePaths, { forceEmptyDataProbe: emptyDataProbe })) {
    if (!backPort) {
      // 认不到端口时不得谎称「文档没打开」；落盘/挂载另有磁盘审计，此处跳过运行中核对
      checks.push({
        name: 'requirement_api',
        ok: emptyDataProbe ? false : true,
        detail: emptyDataProbe
          ? '空数据排障未能识别后端端口，无法确认接口是 404 还是业务无数据'
          : '本轮改了后端且含接口路径，但未能识别后端端口，已跳过运行中接口核对',
      })
    } else if (!backendUp) {
      checks.push({
        name: 'requirement_api',
        ok: false,
        detail: `本轮需核对接口，但后端 :${backPort} 未在听，不能确认接口已加载`,
      })
    } else {
      const settled = await openApiBodyWithRoutes(backPort, routePaths)
      const body = settled.body
      const missing = settled.missing
      // .NET 等常无 openapi：再直接打本轮路径；404 = 本机运行目录未加载新 DLL，禁止当成「无业务数据」
      const httpHits = await probeLiveApiStatuses(backPort, routePaths)
      const notFound = httpHits.filter((h) => h.status === 404)
      if (notFound.length) {
        checks.push({
          name: 'requirement_api',
          ok: false,
          detail:
            `本轮接口在本机后端返回 404：${notFound
              .slice(0, 3)
              .map((h) => h.path)
              .join('、')}。常见原因是本机运行目录 Plugins 的 DLL 过旧或后端未重启加载；禁止当成业务无数据（本机联调，非上线发布）`,
        })
      } else if (body) {
        checks.push({
          name: 'requirement_api',
          ok: missing.length === 0,
          detail: missing.length
            ? `正在跑的文档里还没有本轮接口：${missing.slice(0, 4).join('、')}`
            : `运行中的接口文档含本轮接口 ${routePaths.slice(0, 4).join('、')}`,
        })
      } else if (httpHits.some((h) => h.status >= 200 && h.status < 500 && h.status !== 404)) {
        checks.push({
          name: 'requirement_api',
          ok: true,
          detail: `后端无 openapi，但本轮接口已有非 404 响应（如 ${httpHits
            .filter((h) => h.status > 0)
            .slice(0, 2)
            .map((h) => `${h.path}→${h.status}`)
            .join('、')}）`,
        })
      } else {
        checks.push({
          name: 'requirement_api',
          ok: false,
          detail: '后端在听，但未拿到 openapi，且本轮接口无可用响应，不能确认已加载',
        })
      }
    }
  } else if (routePaths.length && !scope.backend) {
    checks.push({
      name: 'requirement_api',
      ok: true,
      detail:
        '本轮未改后端运行时文件；前端文件中的 /api 路径视为引用或占位，已跳过运行中文档核对',
    })
  }

  const tests = rels
    .map((rel) => normalizeRel(rel))
    .filter((rel) => rel && isTestFile(rel) && !rel.split('/').some((part) => part.startsWith('-')))
  if (tests.length) {
    const backendRoot = resolveBackendRoot(workspace, rels)
    const py = venvPython(backendRoot) || 'python'
    const cwd = backendRoot || workspace
    const args = tests.map((rel) => {
      if (!backendRoot) return rel
      const rootPosix = backendRoot.replace(/\\/g, '/')
      const wsPosix = workspace.replace(/\\/g, '/')
      const prefix = rootPosix.startsWith(wsPosix + '/')
        ? rootPosix.slice(wsPosix.length + 1) + '/'
        : ''
      if (prefix && rel.startsWith(prefix)) return rel.slice(prefix.length)
      if (rel.startsWith('backend/')) return rel.slice('backend/'.length)
      return rel
    })
    if (args.some((arg) => !arg || arg.startsWith('-') || arg.includes('..'))) {
      checks.push({
        name: 'pytest',
        ok: false,
        detail: '本轮测试路径越出工程，没有执行',
      })
      return checks
    }
    const run = await runProcess(py, ['-m', 'pytest', ...args, '-q', '--tb=line'], cwd, 45_000)
    const sample = tests.slice(0, 2).join('、')
    checks.push({
      name: 'pytest',
      ok: run.code === 0,
      detail:
        run.code === 0
          ? `已运行并通过 ${sample}`
          : `未通过 ${sample}${run.output ? `：${run.output.replace(/\s+/g, ' ').trim().slice(0, 180)}` : ''}`,
    })
  }

  return checks
}
