import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { loadConfig, publicConfigView, saveConfig } from './config.js'
import { loadCatalog, publicCatalog } from './catalog.js'
import {
  applyScene,
  clearSessionScene,
  loadState,
  patchState,
  publicState,
  saveState,
  setActiveExpert,
  setConnectorEnabled,
  setSkillEnabled,
  summonScene,
  unsummonScene,
  summonExpert,
  unsummonExpert,
  OUTBOUND_CONNECTOR_IDS,
} from './store.js'
import {
  createUserScene,
  updateUserScene,
  deleteUserScene,
  publicScenes,
  reviewSceneCombo,
} from './scenes.js'
import {
  UserAssetError,
  createUserExpert,
  createUserSkill,
  deleteUserExpert,
  deleteUserSkill,
  importUserSkill,
  updateUserExpert,
  updateUserSkill,
} from './user_assets.js'
import { recommendSkillsForExpert } from './expert_brief.js'
import { EXPERT_BODY_FRAMEWORK, expandExpertBody } from './expert_framework.js'
import { keepOrReplace, normalizeHttpBaseUrl } from './util.js'
import { PLUGIN_VERSION } from './util.js'
import { probeMes } from './adapters/mes.js'
import { probeDify } from './adapters/dify.js'
import { probeChart } from './adapters/mcp_chart.js'
import { probeWecom } from './adapters/wecom.js'
import { parseFeishuTarget, probeFeishu } from './adapters/feishu.js'
import { parseLexiangTarget, probeLexiang } from './adapters/lexiang.js'
import { assertPublicHttpUrl, probeWebRead } from './adapters/web_read.js'
import { probeExcel } from './adapters/excel.js'
import type { ConnectorConfig, QueryResult, SceneReview } from './types.js'
import { fetchHubDetail, fetchHubMarket, installHubSkill, loadInstalledHubSkills, uninstallHubSkill } from './skillhub.js'

let server: Server | null = null
let listenAddr = ''
let onStateChange: (() => void) | null = null

export function setOnStateChange(fn: () => void): void {
  onStateChange = fn
}

export function isServerRunning(): boolean {
  return Boolean(server)
}

export function getListenAddr(): string {
  return listenAddr
}

function requestOrigin(req: IncomingMessage): string {
  return String(req.headers.origin || '').trim()
}

// The desktop shell loads the page from dsh-app://app, so its fetch carries that origin;
// treat it as local alongside loopback http(s) pages.
const DESKTOP_ORIGIN = 'dsh-app://app'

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

/** 插件页必须带此头；防本机其它页对写接口 CSRF（删改场景卡 / 连接器凭证等） */
const PLUGIN_REQ_HEADER = 'x-dsh-esc'
const PLUGIN_REQ_VALUE = '1'

function corsHeaders(req?: IncomingMessage): Record<string, string> {
  const origin = req ? requestOrigin(req) : ''
  if (origin && isTrustedBrowserOrigin(origin)) {
    return {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Headers': 'Content-Type, X-DSH-Esc',
      'Access-Control-Allow-Methods': 'GET,POST,PATCH,PUT,DELETE,OPTIONS',
      Vary: 'Origin',
    }
  }
  return {}
}

/** POST/PUT/PATCH/DELETE 须带插件头；简单跨站表单无法自定义头 */
function rejectUnsafeMutation(req: IncomingMessage, res: ServerResponse): boolean {
  const m = (req.method || 'GET').toUpperCase()
  if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') return false
  const h = String(req.headers[PLUGIN_REQ_HEADER] || '').trim()
  if (h !== PLUGIN_REQ_VALUE) {
    send(res, 403, { ok: false, detail: '拒绝跨站写请求' }, req)
    return true
  }
  return false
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
  // Origin 只能拦浏览器跨站；curl 等同机其它用户不带 Origin，必须再验 remoteAddress。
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

/** 扩写会消耗本机 DeepSeek Key：同进程简单节流，降低被同机滥刷的风险。 */
let lastExpandBodyAt = 0
function rejectExpandBodyRateLimit(res: ServerResponse, req: IncomingMessage): boolean {
  const now = Date.now()
  if (now - lastExpandBodyAt < 1500) {
    send(res, 429, { ok: false, code: 'rate_limited', detail: '扩写过于频繁，请稍后再试' }, req)
    return true
  }
  lastExpandBodyAt = now
  return false
}

function notify(): void {
  try {
    onStateChange?.()
  } catch {
    /* ignore */
  }
}

function reviewFromError(e: unknown): SceneReview | undefined {
  if (e && typeof e === 'object' && 'review' in e) {
    return (e as { review: SceneReview }).review
  }
  return undefined
}

function buildDraft(_state: ReturnType<typeof loadState>, _dataRoot: string) {
  return null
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

  // 健康检查：版本、监听地址、当前专家
  if (method === 'GET' && (path === '/health' || path === '/')) {
    const state = loadState(cfg.dataRoot)
    send(
      res,
      200,
      {
        ok: true,
        service: 'dsh-esc',
        version: PLUGIN_VERSION,
        listen: listenAddr || `http://${cfg.listen}:${cfg.port}`,
        view: publicConfigView(cfg),
        state: publicState(state),
      },
      req,
    )
    return
  }

  if (rejectNonLoopback(req, res)) return
  if (rejectUnsafeMutation(req, res)) return

  // 预制专家 / 技能 / 连接器 / 场景列表（含本机自建卡、自建专家/技能与已安装 SkillHub）
  if (method === 'GET' && path === '/api/catalog') {
    send(res, 200, { ok: true, ...publicCatalog(publicScenes(cfg.dataRoot), cfg.dataRoot) }, req)
    return
  }

  // 人设框架示例（只读）
  if (method === 'GET' && path === '/api/experts/framework') {
    send(res, 200, { ok: true, framework: EXPERT_BODY_FRAMEWORK }, req)
    return
  }

  // 按固定框架 AI 扩写人设（凭证只读系统配置 deepseek）
  if (method === 'POST' && path === '/api/experts/expand-body') {
    if (rejectExpandBodyRateLimit(res, req)) return
    try {
      const body = await readJson(req)
      const out = await expandExpertBody({
        title: String(body.title || ''),
        role: String(body.role || ''),
        tags: Array.isArray(body.tags) ? body.tags.map((x) => String(x)) : String(body.tags || '')
          .split(/[,，]/)
          .map((x) => x.trim())
          .filter(Boolean),
        body: String(body.body || ''),
      })
      send(res, 200, { ok: true, body: out.body }, req)
    } catch (e) {
      const code =
        e && typeof e === 'object' && 'code' in e && typeof (e as { code: unknown }).code === 'string'
          ? (e as { code: string }).code
          : 'llm_failed'
      send(res, 400, { ok: false, code, detail: e instanceof Error ? e.message : String(e) }, req)
    }
    return
  }

  // 按人设推荐技能（无人设则拒绝盲目推荐；可不选）
  if (method === 'POST' && path === '/api/experts/recommend-skills') {
    try {
      const body = await readJson(req)
      const out = recommendSkillsForExpert(cfg.dataRoot, {
        title: String(body.title || ''),
        role: String(body.role || ''),
        tags: Array.isArray(body.tags) ? body.tags.map((x) => String(x)) : String(body.tags || '')
          .split(/[,，]/)
          .map((x) => x.trim())
          .filter(Boolean),
        body: String(body.body || ''),
      })
      send(res, 200, { ok: out.ok, detail: out.detail, items: out.items }, req)
    } catch (e) {
      send(res, 400, { ok: false, detail: e instanceof Error ? e.message : String(e) }, req)
    }
    return
  }

  // 本机自建专家
  if (method === 'POST' && path === '/api/experts' && !path.includes('/summon') && !path.includes('/unsummon')) {
    try {
      const body = await readJson(req)
      const expert = createUserExpert(cfg.dataRoot, {
        title: String(body.title || ''),
        role: String(body.role || ''),
        tags: Array.isArray(body.tags) ? body.tags.map((x) => String(x)) : String(body.tags || '')
          .split(/[,，]/)
          .map((x) => x.trim())
          .filter(Boolean),
        body: String(body.body || ''),
        preferredSkillIds: Array.isArray(body.preferredSkillIds) ? body.preferredSkillIds.map((x) => String(x)) : [],
        preferredConnectorIds: Array.isArray(body.preferredConnectorIds)
          ? body.preferredConnectorIds.map((x) => String(x))
          : [],
        avatar: String(body.avatar || ''),
      })
      notify()
      send(res, 200, { ok: true, expert }, req)
    } catch (e) {
      const code = e instanceof UserAssetError ? e.code : 'create_failed'
      send(res, 400, { ok: false, code, detail: e instanceof Error ? e.message : String(e) }, req)
    }
    return
  }

  const expertIdPath = path.match(/^\/api\/experts\/([^/]+)$/)
  if (expertIdPath && method === 'PUT') {
    try {
      const body = await readJson(req)
      const expert = updateUserExpert(cfg.dataRoot, decodeURIComponent(expertIdPath[1]), {
        title: String(body.title || ''),
        role: String(body.role || ''),
        tags: Array.isArray(body.tags) ? body.tags.map((x) => String(x)) : String(body.tags || '')
          .split(/[,，]/)
          .map((x) => x.trim())
          .filter(Boolean),
        body: String(body.body || ''),
        preferredSkillIds: Array.isArray(body.preferredSkillIds) ? body.preferredSkillIds.map((x) => String(x)) : [],
        preferredConnectorIds: Array.isArray(body.preferredConnectorIds)
          ? body.preferredConnectorIds.map((x) => String(x))
          : [],
        avatar: String(body.avatar || ''),
      })
      notify()
      send(res, 200, { ok: true, expert }, req)
    } catch (e) {
      const code = e instanceof UserAssetError ? e.code : 'update_failed'
      send(
        res,
        400,
        {
          ok: false,
          code,
          detail: e instanceof Error ? e.message : String(e),
          sceneIds: e instanceof UserAssetError ? e.sceneIds : undefined,
        },
        req,
      )
    }
    return
  }

  if (expertIdPath && method === 'DELETE') {
    try {
      await deleteUserExpert(cfg.dataRoot, decodeURIComponent(expertIdPath[1]))
      notify()
      send(res, 200, { ok: true }, req)
    } catch (e) {
      const code = e instanceof UserAssetError ? e.code : 'delete_failed'
      send(
        res,
        400,
        {
          ok: false,
          code,
          detail: e instanceof Error ? e.message : String(e),
          sceneIds: e instanceof UserAssetError ? e.sceneIds : undefined,
        },
        req,
      )
    }
    return
  }

  // 本机自建技能
  if (method === 'POST' && path === '/api/skills/import') {
    try {
      const body = await readJson(req)
      const skill = importUserSkill(cfg.dataRoot, {
        markdown: typeof body.markdown === 'string' ? body.markdown : undefined,
        zipBase64: typeof body.zipBase64 === 'string' ? body.zipBase64 : undefined,
      })
      const state = await setSkillEnabled(cfg.dataRoot, skill.id, body.enable === true)
      notify()
      send(res, 200, { ok: true, skill, state: publicState(state) }, req)
    } catch (e) {
      const code = e instanceof UserAssetError ? e.code : 'import_failed'
      send(res, 400, { ok: false, code, detail: e instanceof Error ? e.message : String(e) }, req)
    }
    return
  }

  if (method === 'POST' && path === '/api/skills') {
    try {
      const body = await readJson(req)
      const skill = createUserSkill(cfg.dataRoot, {
        name: String(body.name || ''),
        description: String(body.description || ''),
        category: String(body.category || '自建'),
        icon: String(body.icon || ''),
        triggers: Array.isArray(body.triggers)
          ? body.triggers.map((x) => String(x))
          : String(body.triggers || '')
              .split(/[,，]/)
              .map((x) => x.trim())
              .filter(Boolean),
        requiredConnectorIds: Array.isArray(body.requiredConnectorIds)
          ? body.requiredConnectorIds.map((x) => String(x))
          : [],
        optionalConnectorIds: Array.isArray(body.optionalConnectorIds)
          ? body.optionalConnectorIds.map((x) => String(x))
          : [],
        body: String(body.body || ''),
      })
      const enable = body.enable === true
      const state = enable ? await setSkillEnabled(cfg.dataRoot, skill.id, true) : loadState(cfg.dataRoot)
      notify()
      send(res, 200, { ok: true, skill, state: publicState(state) }, req)
    } catch (e) {
      const code = e instanceof UserAssetError ? e.code : 'create_failed'
      send(res, 400, { ok: false, code, detail: e instanceof Error ? e.message : String(e) }, req)
    }
    return
  }

  const skillIdPath = path.match(/^\/api\/skills\/([^/]+)$/)
  if (skillIdPath && method === 'PUT') {
    try {
      const body = await readJson(req)
      const skill = updateUserSkill(cfg.dataRoot, decodeURIComponent(skillIdPath[1]), {
        name: String(body.name || ''),
        description: String(body.description || ''),
        category: String(body.category || '自建'),
        icon: String(body.icon || ''),
        triggers: Array.isArray(body.triggers)
          ? body.triggers.map((x) => String(x))
          : String(body.triggers || '')
              .split(/[,，]/)
              .map((x) => x.trim())
              .filter(Boolean),
        requiredConnectorIds: Array.isArray(body.requiredConnectorIds)
          ? body.requiredConnectorIds.map((x) => String(x))
          : [],
        optionalConnectorIds: Array.isArray(body.optionalConnectorIds)
          ? body.optionalConnectorIds.map((x) => String(x))
          : [],
        body: String(body.body || ''),
      })
      notify()
      send(res, 200, { ok: true, skill }, req)
    } catch (e) {
      const code = e instanceof UserAssetError ? e.code : 'update_failed'
      send(res, 400, { ok: false, code, detail: e instanceof Error ? e.message : String(e) }, req)
    }
    return
  }

  if (skillIdPath && method === 'DELETE') {
    try {
      await deleteUserSkill(cfg.dataRoot, decodeURIComponent(skillIdPath[1]))
      notify()
      send(res, 200, { ok: true }, req)
    } catch (e) {
      const code = e instanceof UserAssetError ? e.code : 'delete_failed'
      send(res, 400, { ok: false, code, detail: e instanceof Error ? e.message : String(e) }, req)
    }
    return
  }

  // SkillHub 公开目录浏览（api.skillhub.cn，无需密钥）
  if (method === 'GET' && path === '/api/skillhub/market') {
    try {
      const u = new URL(req.url || '/', 'http://127.0.0.1')
      const state = loadState(cfg.dataRoot)
      const enabledIds = new Set(
        Object.entries(state.skills)
          .filter(([, v]) => v.enabled)
          .map(([id]) => id),
      )
      const page = await fetchHubMarket({
        keyword: u.searchParams.get('keyword') || u.searchParams.get('q') || '',
        category: u.searchParams.get('category') || '',
        page: Number(u.searchParams.get('page') || 1),
        pageSize: Number(u.searchParams.get('pageSize') || 12),
        installed: loadInstalledHubSkills(cfg.dataRoot),
        enabledIds,
      })
      send(res, 200, { ok: true, ...page }, req)
    } catch (e) {
      send(res, 502, { ok: false, detail: e instanceof Error ? e.message : String(e) }, req)
    }
    return
  }

  // SkillHub 技能摘要（安装前预览）
  if (method === 'GET' && path === '/api/skillhub/detail') {
    try {
      const u = new URL(req.url || '/', 'http://127.0.0.1')
      const item = await fetchHubDetail(u.searchParams.get('slug') || '')
      const installed = loadInstalledHubSkills(cfg.dataRoot).some((s) => s.slug === item.slug)
      const enabled = Boolean(loadState(cfg.dataRoot).skills[item.id]?.enabled)
      send(res, 200, { ok: true, item: { ...item, installed, enabled } }, req)
    } catch (e) {
      send(res, 400, { ok: false, detail: e instanceof Error ? e.message : String(e) }, req)
    }
    return
  }

  // 从 SkillHub 下载 zip，只落 SKILL.md；body.enable === true 时安装后直接启用
  if (method === 'POST' && path === '/api/skillhub/install') {
    try {
      const body = await readJson(req)
      const enable = body.enable === true
      const skill = await installHubSkill(cfg.dataRoot, String(body.slug || ''))
      const state = await setSkillEnabled(cfg.dataRoot, skill.id, enable)
      notify()
      send(
        res,
        200,
        {
          ok: true,
          skill: { id: skill.id, name: skill.name, slug: skill.slug, enabled: enable },
          state: publicState(state),
        },
        req,
      )
    } catch (e) {
      send(res, 400, { ok: false, detail: e instanceof Error ? e.message : String(e) }, req)
    }
    return
  }

  // 卸载本机 SkillHub 技能，不改公司预制
  if (method === 'POST' && path === '/api/skillhub/uninstall') {
    try {
      const body = await readJson(req)
      uninstallHubSkill(cfg.dataRoot, String(body.slug || ''))
      const state = await saveState(cfg.dataRoot, loadState(cfg.dataRoot))
      notify()
      send(res, 200, { ok: true, state: publicState(state) }, req)
    } catch (e) {
      send(res, 400, { ok: false, detail: e instanceof Error ? e.message : String(e) }, req)
    }
    return
  }

  if (method === 'GET' && path === '/api/session-state') {
    const u = new URL(req.url || '/', 'http://127.0.0.1')
    const sessionId = u.searchParams.get('sessionId') || ''
    const state = loadState(cfg.dataRoot)
    send(
      res,
      200,
      {
        ok: true,
        state: publicState(state, sessionId, cfg.dataRoot),
        draft: buildDraft(state, cfg.dataRoot),
      },
      req,
    )
    return
  }

  // 设置当前专家、启用技能/连接器
  if (method === 'PUT' && path === '/api/session-state') {
    try {
      const body = await readJson(req)
      let state = loadState(cfg.dataRoot)
      if ('activeExpertId' in body) {
        const id = body.activeExpertId === null || body.activeExpertId === '' ? null : String(body.activeExpertId)
        state = await setActiveExpert(cfg.dataRoot, id)
      }
      if (body.skillId) {
        state = await setSkillEnabled(cfg.dataRoot, String(body.skillId), Boolean(body.enabled))
      }
      if (body.connectorId && 'enabled' in body && !body.skillId) {
        state = await setConnectorEnabled(cfg.dataRoot, String(body.connectorId), Boolean(body.enabled))
      }
      notify()
      send(res, 200, { ok: true, state: publicState(state) }, req)
    } catch (e) {
      send(res, 400, { ok: false, detail: e instanceof Error ? e.message : String(e) }, req)
    }
    return
  }

  if (method === 'POST' && path === '/api/scenes/review') {
    try {
      const body = await readJson(req)
      const review = reviewSceneCombo(
        String(body.expertId || ''),
        Array.isArray(body.skillIds) ? body.skillIds.map((x) => String(x)) : [],
        Array.isArray(body.connectorIds) ? body.connectorIds.map((x) => String(x)) : [],
        {
          catalog: loadCatalog(cfg.dataRoot),
          existing: publicScenes(cfg.dataRoot),
          ignoreSceneId: body.ignoreSceneId ? String(body.ignoreSceneId) : undefined,
        },
      )
      send(res, 200, { ok: review.ok, review }, req)
    } catch (e) {
      send(res, 400, { ok: false, detail: e instanceof Error ? e.message : String(e) }, req)
    }
    return
  }

  // 创建自建场景卡（规则审核不通过则拒绝）
  if (method === 'POST' && path === '/api/scenes' && !path.endsWith('/apply') && !path.endsWith('/review')) {
    try {
      const body = await readJson(req)
      const created = createUserScene(cfg.dataRoot, {
        title: String(body.title || ''),
        description: String(body.description || ''),
        expertId: String(body.expertId || ''),
        skillIds: Array.isArray(body.skillIds) ? body.skillIds.map((x) => String(x)) : [],
        connectorIds: Array.isArray(body.connectorIds) ? body.connectorIds.map((x) => String(x)) : [],
      })
      notify()
      send(res, 200, { ok: true, scene: created.scene, review: created.review }, req)
    } catch (e) {
      const review = reviewFromError(e)
      send(res, 400, { ok: false, detail: e instanceof Error ? e.message : String(e), review }, req)
    }
    return
  }

  const sceneOne = path.match(/^\/api\/scenes\/([^/]+)$/)
  if (sceneOne && method === 'PUT') {
    try {
      const body = await readJson(req)
      const updated = updateUserScene(cfg.dataRoot, decodeURIComponent(sceneOne[1]), {
        title: String(body.title || ''),
        description: String(body.description || ''),
        expertId: String(body.expertId || ''),
        skillIds: Array.isArray(body.skillIds) ? body.skillIds.map((x) => String(x)) : [],
        connectorIds: Array.isArray(body.connectorIds) ? body.connectorIds.map((x) => String(x)) : [],
      })
      notify()
      send(res, 200, { ok: true, scene: updated.scene, review: updated.review }, req)
    } catch (e) {
      const review = reviewFromError(e)
      send(res, 400, { ok: false, detail: e instanceof Error ? e.message : String(e), review }, req)
    }
    return
  }
  if (sceneOne && method === 'DELETE') {
    try {
      deleteUserScene(cfg.dataRoot, decodeURIComponent(sceneOne[1]))
      await unsummonScene(cfg.dataRoot, decodeURIComponent(sceneOne[1]))
      notify()
      send(res, 200, { ok: true }, req)
    } catch (e) {
      send(res, 400, { ok: false, detail: e instanceof Error ? e.message : String(e) }, req)
    }
    return
  }

  if (method === 'POST' && path === '/api/scenes/summon') {
    try {
      const body = await readJson(req)
      const sceneId = String(body.sceneId || body.id || '')
      const state = await summonScene(cfg.dataRoot, sceneId)
      notify()
      send(res, 200, { ok: true, state: publicState(state), detail: '已召唤该场景卡' }, req)
    } catch (e) {
      send(res, 400, { ok: false, detail: e instanceof Error ? e.message : String(e) }, req)
    }
    return
  }

  if (method === 'POST' && path === '/api/scenes/unsummon') {
    try {
      const body = await readJson(req)
      const sceneId = String(body.sceneId || body.id || '')
      const state = await unsummonScene(cfg.dataRoot, sceneId)
      notify()
      send(res, 200, { ok: true, state: publicState(state), detail: '已取消召唤' }, req)
    } catch (e) {
      send(res, 400, { ok: false, detail: e instanceof Error ? e.message : String(e) }, req)
    }
    return
  }

  if (method === 'POST' && path === '/api/experts/summon') {
    try {
      const body = await readJson(req)
      const expertId = String(body.expertId || body.id || '')
      const state = await summonExpert(cfg.dataRoot, expertId)
      notify()
      send(res, 200, { ok: true, state: publicState(state), detail: '已召唤该专家' }, req)
    } catch (e) {
      send(res, 400, { ok: false, detail: e instanceof Error ? e.message : String(e) }, req)
    }
    return
  }

  if (method === 'POST' && path === '/api/experts/unsummon') {
    try {
      const body = await readJson(req)
      const expertId = String(body.expertId || body.id || '')
      const state = await unsummonExpert(cfg.dataRoot, expertId)
      notify()
      send(res, 200, { ok: true, state: publicState(state), detail: '已取消召唤' }, req)
    } catch (e) {
      send(res, 400, { ok: false, detail: e instanceof Error ? e.message : String(e) }, req)
    }
    return
  }

  if (method === 'POST' && path === '/api/scenes/apply') {
    try {
      const body = await readJson(req)
      const sessionId = String(body.sessionId || '').trim()
      const sceneId = String(body.sceneId || body.id || '')
      const state = await applyScene(cfg.dataRoot, sceneId, sessionId || undefined, { armOutbound: true })
      notify()
      send(
        res,
        200,
        {
          ok: true,
          state: publicState(state, sessionId, cfg.dataRoot),
          detail: sessionId ? '已把该场景卡绑到本会话，整段对话有效' : '已启用该场景的专家、技能与连接器',
        },
        req,
      )
    } catch (e) {
      send(res, 400, { ok: false, detail: e instanceof Error ? e.message : String(e) }, req)
    }
    return
  }

  // 清除本会话场景卡（权威字段 sceneId 空字符串）
  if (method === 'POST' && path === '/api/session-scene/clear') {
    try {
      const body = await readJson(req)
      const sessionId = String(body.sessionId || '').trim()
      const state = await clearSessionScene(cfg.dataRoot, sessionId)
      notify()
      send(
        res,
        200,
        { ok: true, state: publicState(state, sessionId, cfg.dataRoot), detail: '已清除本会话场景卡' },
        req,
      )
    } catch (e) {
      send(res, 400, { ok: false, detail: e instanceof Error ? e.message : String(e) }, req)
    }
    return
  }

  const connMatch = path.match(/^\/api\/connectors\/([^/]+)\/(config|test)$/)
  if (connMatch) {
    const id = decodeURIComponent(connMatch[1])
    const action = connMatch[2]
    const state = loadState(cfg.dataRoot)
    const row = state.connectors[id]
    if (!row) {
      send(res, 404, { ok: false, detail: '未知连接器' }, req)
      return
    }
    // 保存连接器地址与密钥（回读脱敏）
    if (action === 'config' && method === 'PUT') {
      try {
        const body = await readJson(req)
        const enabled = 'enabled' in body ? Boolean(body.enabled) : row.enabled
        let mode = body.mode === 'http' ? 'http' : body.mode === 'mock' ? 'mock' : row.mode
        if (enabled && body.mode !== 'mock') {
          if (
            id === 'mes' ||
            id === 'mcp-chart' ||
            id === 'mcp-wecom' ||
            id === 'mcp-feishu' ||
            id === 'mcp-web-read' ||
            id === 'mcp-lexiang' ||
            id === 'excel'
          ) {
            mode = 'http'
          }
        }
        const nextRow: ConnectorConfig = {
          ...row,
          enabled,
          mode,
          datasetId: 'datasetId' in body ? String(body.datasetId || '').trim() : row.datasetId,
          docTarget: row.docTarget,
          apiKey: keepOrReplace(body.apiKey, row.apiKey),
          password: keepOrReplace(body.password, row.password),
          token: keepOrReplace(body.token, row.token),
        }
        if (id === 'dify') {
          nextRow.baseUrl =
            'baseUrl' in body ? normalizeHttpBaseUrl(String(body.baseUrl || ''), '连接器地址') : row.baseUrl
          nextRow.username = 'username' in body ? String(body.username || '').trim() : row.username
          nextRow.enterpriseCode =
            'enterpriseCode' in body ? String(body.enterpriseCode || '').trim() : row.enterpriseCode
        } else if (id === 'mcp-chart') {
          nextRow.apiKey = ''
          nextRow.password = ''
          nextRow.token = ''
          nextRow.username = ''
          if ('baseUrl' in body) {
            const raw = String(body.baseUrl || '').trim()
            if (!raw) nextRow.baseUrl = ''
            else {
              const url = assertPublicHttpUrl(raw)
              if (url.protocol !== 'https:') throw new Error('图表服务只允许 https')
              url.hash = ''
              nextRow.baseUrl = url.href.replace(/\/+$/, '')
            }
          }
        } else if (id === 'mcp-lexiang') {
          nextRow.baseUrl = ''
          nextRow.username = ''
          nextRow.enterpriseCode = row.enterpriseCode
          nextRow.apiKey = keepOrReplace(body.apiKey, row.apiKey)
          nextRow.password = keepOrReplace(body.password, row.password)
          nextRow.token = keepOrReplace(body.token, row.token)
        } else {
          nextRow.baseUrl = ''
          nextRow.username = ''
          nextRow.password = ''
          nextRow.token = ''
          nextRow.apiKey = ''
          nextRow.enterpriseCode =
            id === 'mes' && 'enterpriseCode' in body
              ? String(body.enterpriseCode || '').trim()
              : row.enterpriseCode
        }
        if (id === 'mcp-feishu' && 'docTarget' in body) {
          const raw = String(body.docTarget || '').trim()
          if (raw) parseFeishuTarget(raw)
          nextRow.docTarget = raw
        }
        if (id === 'mcp-lexiang' && 'docTarget' in body) {
          const raw = String(body.docTarget || '').trim()
          if (raw) parseLexiangTarget(raw)
          nextRow.docTarget = raw
        }
        if (OUTBOUND_CONNECTOR_IDS.has(id) && 'enabled' in body) {
          nextRow.outboundArmed = enabled
        }
        const next = await patchState(cfg.dataRoot, { connectors: { ...state.connectors, [id]: nextRow } })
        notify()
        send(res, 200, { ok: true, state: publicState(next) }, req)
      } catch (e) {
        send(res, 400, { ok: false, detail: e instanceof Error ? e.message : String(e) }, req)
      }
      return
    }
    // 测连通
    if (action === 'test' && method === 'POST') {
      const probes: Record<string, (row: ConnectorConfig) => Promise<QueryResult>> = {
        mes: probeMes,
        dify: probeDify,
        'mcp-chart': probeChart,
        'mcp-wecom': probeWecom,
        'mcp-feishu': probeFeishu,
        'mcp-lexiang': probeLexiang,
        'mcp-web-read': probeWebRead,
        excel: probeExcel,
      }
      const probe = probes[id]
      if (!probe) {
        send(res, 404, { ok: false, detail: '该连接器无测通实现' }, req)
        return
      }
      let probeRow = row
      if (id === 'mcp-feishu' || id === 'mcp-lexiang') {
        const body = await readJson(req)
        probeRow = { ...row }
        if ('docTarget' in body) {
          probeRow.docTarget = String(body.docTarget || '').trim()
        }
        if (id === 'mcp-lexiang') {
          probeRow.apiKey = keepOrReplace(body.apiKey, row.apiKey)
          probeRow.password = keepOrReplace(body.password, row.password)
          probeRow.token = keepOrReplace(body.token, row.token)
        }
      }
      const result = await probe(probeRow)
      send(res, result.ok ? 200 : 400, { ok: result.ok, result }, req)
      return
    }
  }

  if (method === 'GET' && path === '/api/settings') {
    send(res, 200, { ok: true, view: publicConfigView(cfg) }, req)
    return
  }

  if (method === 'PUT' && path === '/api/settings') {
    try {
      const body = await readJson(req)
      let port = cfg.port
      if (body.port !== undefined && String(body.port).trim() !== '') {
        const n = Number(body.port)
        if (!Number.isInteger(n) || n <= 0 || n > 65535) throw new Error(`端口非法：${body.port}`)
        port = n
      }
      const next = saveConfig({ port })
      send(res, 200, { ok: true, view: publicConfigView(next), detail: '已保存。改端口后请重启宿主再连。' }, req)
    } catch (e) {
      send(res, 400, { ok: false, detail: e instanceof Error ? e.message : String(e) }, req)
    }
    return
  }

  send(res, 404, { ok: false, detail: 'not found' }, req)
}

export async function startServer(): Promise<{ ok: boolean; addr: string; detail: string }> {
  if (server) return { ok: true, addr: listenAddr, detail: `已在监听 ${listenAddr}` }
  const cfg = loadConfig()
  await saveState(cfg.dataRoot, loadState(cfg.dataRoot))
  return new Promise((resolve) => {
    const s = createServer((req, res) => {
      void handle(req, res).catch((err) => {
        console.warn('[esc] handle error', err)
        if (!res.headersSent) send(res, 500, { ok: false, detail: '内部错误' }, req)
      })
    })
    s.once('error', (err: NodeJS.ErrnoException) => {
      const detail =
        err.code === 'EADDRINUSE'
          ? `端口 ${cfg.port} 已被占用。请改设置端口（不要误杀写码 18788 / 审码 18787 / 自动化 18789）。`
          : String(err)
      resolve({ ok: false, addr: '', detail })
    })
    s.listen(cfg.port, cfg.listen, () => {
      server = s
      listenAddr = `http://${cfg.listen}:${cfg.port}`
      console.log(`[esc] 本机服务已监听 ${listenAddr}`)
      resolve({ ok: true, addr: listenAddr, detail: `服务: ${listenAddr}` })
    })
  })
}
