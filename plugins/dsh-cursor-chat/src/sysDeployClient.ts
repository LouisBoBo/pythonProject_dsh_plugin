/**
 * Sys.Deploy HTTP 客户端：UploadPackage / 进度 / 回滚 / 方式 B 补种。
 * 响应兼容顶层 Success 与全局包装 { data: { Success, … } }。
 */

import { existsSync } from 'node:fs'

export const DEFAULT_SYS_DEPLOY_ARTIFACT_URL =
  'http://175.178.238.31/dsh-plugins/sys-deploy/CI.Server.Plugins.Sys.Deploy.dll'

export type SysDeployEnvelope = {
  Success: boolean
  Content?: string
  Datas?: any
}

export type UploadSysDeployResult =
  | {
      ok: true
      taskId: number
      taskNo?: string
      packageId?: number
      version: string
    }
  | { ok: false; reason: string }

export type RollbackSysDeployResult = { ok: true } | { ok: false; reason: string }

export function unwrapSysDeployBody(raw: unknown): SysDeployEnvelope {
  const root = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const nested = root.data && typeof root.data === 'object' ? (root.data as Record<string, unknown>) : null
  const body = nested && ('Success' in nested || 'Datas' in nested || 'Content' in nested) ? nested : root
  return {
    Success: body.Success === true,
    Content: typeof body.Content === 'string' ? body.Content : undefined,
    Datas: body.Datas,
  }
}

export function nextPackageVersion(versions: string[]): number {
  let max = 0
  for (const v of versions) {
    const n = Number.parseInt(String(v), 10)
    if (Number.isFinite(n) && n > max) max = n
  }
  return max + 1
}

export function normalizeBaseUrl(baseUrl: string): string {
  return String(baseUrl || '')
    .trim()
    .replace(/\/+$/, '')
}

/** 只允许 http(s)，拒绝带账号口令与云元数据地址，降低配置/快照 SSRF 面。 */
export function assertSafeSysDeployUrl(raw: string): string | null {
  const trimmed = normalizeBaseUrl(raw)
  if (!trimmed || trimmed.length > 300) return null
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  if (parsed.username || parsed.password) return null
  const host = parsed.hostname.toLowerCase()
  if (!host || host === '169.254.169.254' || host === 'metadata.google.internal') return null
  if (parsed.port && !/^\d{1,5}$/.test(parsed.port)) return null
  return trimmed
}

/** Sys.Deploy Content 可能含路径/连接串，对外只回安全短句。 */
export function publicSysDeployReason(reason: string | undefined, fallback: string): string {
  const text = String(reason || '').trim()
  if (!text) return fallback
  if (text.length > 80) return fallback
  if (/[;\\]|password|pwd\s*=|connection|server\s*=|data source|token|secret|api[_-]?key/i.test(text)) {
    return fallback
  }
  if (!/^[\u4e00-\u9fffA-Za-z0-9_（）().，。：:\-/\s]{1,80}$/.test(text)) return fallback
  return text
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function readJson(res: Response): Promise<unknown> {
  const text = await res.text()
  try {
    return JSON.parse(text) as unknown
  } catch {
    return { Success: false, Content: text.slice(0, 200) || `HTTP ${res.status}` }
  }
}

export async function fetchPackageVersions(opts: {
  baseUrl: string
  packageName: string
  fetchImpl?: typeof fetch
}): Promise<string[]> {
  const fetchFn = opts.fetchImpl || fetch
  const base = normalizeBaseUrl(opts.baseUrl)
  const url =
    `${base}/api/sys/deploy/Package/GetPackageList` +
    `?keyword=${encodeURIComponent(opts.packageName)}&pageIndex=1&pageSize=50`
  const res = await fetchFn(url, { method: 'GET' })
  const body = unwrapSysDeployBody(await readJson(res))
  if (!res.ok || !body.Success) return []
  const raw = body.Datas
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray(raw?.list)
      ? raw.list
      : Array.isArray(raw?.Datas)
        ? raw.Datas
        : Array.isArray(raw?.rows)
          ? raw.rows
          : []
  return list
    .filter((row: any) => String(row?.CPACKAGE_NAME || '') === opts.packageName)
    .map((row: any) => String(row?.CPACKAGE_VERSION || ''))
}

export async function probeSysDeployHome(opts: {
  baseUrl: string
  fetchImpl?: typeof fetch
}): Promise<boolean> {
  const fetchFn = opts.fetchImpl || fetch
  const base = normalizeBaseUrl(opts.baseUrl)
  try {
    const res = await fetchFn(`${base}/api/sys/deploy/Home/GetHomeInfo`, { method: 'GET' })
    if (!res.ok) return false
    const body = unwrapSysDeployBody(await readJson(res))
    return body.Success === true
  } catch {
    return false
  }
}

/** 方式 B：GetHomeInfo 不通时从制品 URL 拉 dll，经 Plugins/Upload；必要时直写 pluginsDir。 */
export async function ensureSysDeployLoaded(opts: {
  baseUrl: string
  artifactUrl?: string
  /** 已知本机 Plugins 目录时，Upload 假成功或不落盘可直写兜底 */
  pluginsDir?: string
  fetchImpl?: typeof fetch
}): Promise<{ ok: true } | { ok: false; reason: string }> {
  const fetchFn = opts.fetchImpl || fetch
  const base = normalizeBaseUrl(opts.baseUrl)
  if (await probeSysDeployHome({ baseUrl: base, fetchImpl: fetchFn })) return { ok: true }

  const artifactUrl = String(opts.artifactUrl || DEFAULT_SYS_DEPLOY_ARTIFACT_URL).trim()
  if (!artifactUrl) return { ok: false, reason: '没有系统部署工具下载地址' }

  let dllBuf: Buffer
  try {
    const art = await fetchFn(artifactUrl, { method: 'GET' })
    if (!art.ok) return { ok: false, reason: '下载系统部署工具失败' }
    dllBuf = Buffer.from(await art.arrayBuffer())
    if (!dllBuf.byteLength) return { ok: false, reason: '系统部署工具文件为空' }
  } catch {
    return { ok: false, reason: '下载系统部署工具失败' }
  }

  const fileName = 'CI.Server.Plugins.Sys.Deploy.dll'
  let uploadedOk = false
  try {
    const form = new FormData()
    const dllPart = Uint8Array.from(dllBuf)
    form.append('File', new File([dllPart], fileName, { type: 'application/octet-stream' }))
    form.append('CFILE_DIRECTORY', 'Plugins')
    const now = new Date().toISOString()
    form.append('FileCreated', now)
    form.append('FileModified', now)
    const up = await fetchFn(`${base}/api/system/Plugins/Upload`, { method: 'POST', body: form })
    const upBody = unwrapSysDeployBody(await readJson(up))
    uploadedOk = up.ok && upBody.Success === true
  } catch {
    uploadedOk = false
  }

  // 本机目录兜底：有些宿主 Upload 回 Success 却不落当前 Plugins
  if (opts.pluginsDir) {
    try {
      const { existsSync, mkdirSync, writeFileSync } = await import('node:fs')
      const { join } = await import('node:path')
      if (!existsSync(opts.pluginsDir)) mkdirSync(opts.pluginsDir, { recursive: true })
      writeFileSync(join(opts.pluginsDir, fileName), dllBuf)
      uploadedOk = true
    } catch {
      /* 保留 uploadedOk */
    }
  }

  if (!uploadedOk) return { ok: false, reason: '安装系统部署工具失败' }

  if (await probeSysDeployHome({ baseUrl: base, fetchImpl: fetchFn })) return { ok: true }
  return { ok: false, reason: '系统部署工具已安装，请重启目标服务后再部署' }
}

function listFromDatas(datas: unknown): any[] {
  if (Array.isArray(datas)) return datas
  if (datas && typeof datas === 'object') {
    const obj = datas as Record<string, unknown>
    if (Array.isArray(obj.list)) return obj.list
    if (Array.isArray(obj.Datas)) return obj.Datas
    if (Array.isArray(obj.rows)) return obj.rows
  }
  return []
}

function normDeployPath(p: string): string {
  return String(p || '')
    .trim()
    .replace(/[\\/]+$/, '')
    .replace(/\//g, '\\')
    .toLowerCase()
}

function targetDirOf(row: any, packageType: 'Web' | 'Service'): string {
  const raw = String(row?.CCONFIG_JSON || '')
  if (!raw) return ''
  try {
    const cfg = JSON.parse(raw) as Record<string, unknown>
    if (packageType === 'Service') return String(cfg.serviceDir || cfg.ServiceDir || '').trim()
    return String(cfg.webRootPath || cfg.WebRootPath || cfg.webRoot || '').trim()
  } catch {
    return ''
  }
}

/**
 * 在同类型目标里选定唯一落点：优先 ID → 路径精确匹配 → 仅有一个候选。
 * 多套落点且无法精确匹配时拒绝猜测（禁止 targets[0] / 名称启发式）。
 */
export function pickDeployTargetForBind(
  targets: any[],
  packageType: 'Web' | 'Service',
  opts: { preferredTargetId?: string; preferredTargetPath?: string } = {},
): { ok: true; targetId: string } | { ok: false; reason: string } {
  const typed = (Array.isArray(targets) ? targets : []).filter((row) => {
    if (String(row?.CTARGET_TYPE || '') !== packageType) return false
    return String(row?.CIS_ENABLED || 'Y').toUpperCase() !== 'N'
  })
  if (!typed.length) {
    return {
      ok: false,
      reason:
        packageType === 'Web'
          ? '还没有前端部署目标，请先在项目管理页选定前端落点'
          : '还没有后端部署目标，请先在项目管理页选定后端落点',
    }
  }

  const preferredId = String(opts.preferredTargetId || '').trim()
  if (preferredId) {
    const byId = typed.find((t) => String(t.CID || '') === preferredId)
    if (byId) return { ok: true, targetId: preferredId }
    return { ok: false, reason: '指定的部署落点不存在或未启用' }
  }

  const preferredPath = normDeployPath(String(opts.preferredTargetPath || ''))
  if (preferredPath) {
    const byPath = typed.filter((t) => normDeployPath(targetDirOf(t, packageType)) === preferredPath)
    if (byPath.length === 1) return { ok: true, targetId: String(byPath[0].CID || '') }
    if (byPath.length > 1) {
      return { ok: false, reason: '同一落点目录对应多条目标，请在系统部署里清理重复项' }
    }
    return {
      ok: false,
      reason:
        packageType === 'Web'
          ? '标准前端落点未登记到系统部署，请先在项目管理页选定前端落点'
          : '标准后端落点未登记到系统部署，请先在项目管理页选定后端落点',
    }
  }

  if (typed.length === 1) return { ok: true, targetId: String(typed[0].CID || '') }

  // 无工作区路径时：只认「目录在本机真实存在」的目标；唯一则可用，多套仍拒绝猜
  const localExisting = typed.filter((t) => {
    const dir = targetDirOf(t, packageType)
    return Boolean(dir && existsSync(dir))
  })
  if (localExisting.length === 1) {
    return { ok: true, targetId: String(localExisting[0].CID || '') }
  }
  return {
    ok: false,
    reason: '本机有多套部署落点，无法自动选择。请在项目管理页明确选定后再部署',
  }
}

/**
 * 上传前确保包已关联到「标准落点」且打开自动发布。
 * 多套目标时必须能按 ID/路径唯一确定，禁止静默猜一条。
 */
export async function ensurePackageAutoBind(opts: {
  baseUrl: string
  packageName: string
  packageType: 'Web' | 'Service'
  packageLevel?: 'Plugin' | 'Main'
  preferredTargetId?: string
  preferredTargetPath?: string
  fetchImpl?: typeof fetch
}): Promise<{ ok: true; targetId: string; created: boolean } | { ok: false; reason: string }> {
  const fetchFn = opts.fetchImpl || fetch
  const base = normalizeBaseUrl(opts.baseUrl)
  const packageName = String(opts.packageName || '').trim()
  const packageType = opts.packageType
  const packageLevel = opts.packageLevel || 'Plugin'
  if (!packageName) return { ok: false, reason: '缺少包名，不能关联自动发布' }

  let targets: any[] = []
  try {
    const targetRes = await fetchFn(`${base}/api/sys/deploy/Target/GetTargetList`, { method: 'GET' })
    const targetBody = unwrapSysDeployBody(await readJson(targetRes))
    targets = listFromDatas(targetBody.Datas)
  } catch {
    return { ok: false, reason: '读不到部署目标，无法关联自动发布' }
  }

  const picked = pickDeployTargetForBind(targets, packageType, {
    preferredTargetId: opts.preferredTargetId,
    preferredTargetPath: opts.preferredTargetPath,
  })
  if (!picked.ok) return picked
  const targetId = picked.targetId

  try {
    const boundRes = await fetchFn(
      `${base}/api/sys/deploy/PackageTarget/GetPackageBoundTargets?packageName=${encodeURIComponent(packageName)}`,
      { method: 'GET' },
    )
    const boundBody = unwrapSysDeployBody(await readJson(boundRes))
    const boundRows = listFromDatas(boundBody.Datas)
    const already = boundRows.find((row) => {
      const name = String(row?.CPACKAGE_NAME || '')
      const type = String(row?.CPACKAGE_TYPE || '')
      const auto = String(row?.CIS_AUTO_DEPLOY || '').toUpperCase() === 'Y'
      const typeOk = !type || type === packageType
      const tid = String(row?.CTARGET_ID || '')
      return name === packageName && auto && typeOk && tid === targetId
    })
    if (already) {
      return { ok: true, targetId, created: false }
    }
  } catch {
    /* 继续尝试新建关联 */
  }

  const form = new URLSearchParams()
  form.set('targetId', targetId)
  form.set('packageName', packageName)
  form.set('packageType', packageType)
  form.set('packageLevel', packageLevel)
  form.set('isAutoDeploy', 'Y')
  try {
    const res = await fetchFn(`${base}/api/sys/deploy/PackageTarget/AddBind`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8' },
      body: form.toString(),
    })
    const body = unwrapSysDeployBody(await readJson(res))
    if (!body.Success) {
      return { ok: false, reason: publicSysDeployReason(body.Content, '关联自动发布失败') }
    }
    return { ok: true, targetId, created: true }
  } catch {
    return { ok: false, reason: '关联自动发布失败' }
  }
}

export async function uploadPackageAndWait(opts: {
  baseUrl: string
  zipPath: string
  zipBytes: Uint8Array
  zipFileName: string
  packageName: string
  packageType: 'Web' | 'Service'
  packageLevel: 'Plugin' | 'Main'
  pluginCode?: string
  releaseNote?: string
  preferredTargetId?: string
  preferredTargetPath?: string
  pollIntervalMs?: number
  pollTimeoutMs?: number
  fetchImpl?: typeof fetch
}): Promise<UploadSysDeployResult> {
  const fetchFn = opts.fetchImpl || fetch
  const base = normalizeBaseUrl(opts.baseUrl)
  const bound = await ensurePackageAutoBind({
    baseUrl: base,
    packageName: opts.packageName,
    packageType: opts.packageType,
    packageLevel: opts.packageLevel,
    preferredTargetId: opts.preferredTargetId,
    preferredTargetPath: opts.preferredTargetPath,
    fetchImpl: fetchFn,
  })
  if (!bound.ok) return { ok: false, reason: bound.reason }

  const versions = await fetchPackageVersions({
    baseUrl: base,
    packageName: opts.packageName,
    fetchImpl: fetchFn,
  })
  const version = String(nextPackageVersion(versions))

  const form = new FormData()
  const zipPart = Uint8Array.from(opts.zipBytes)
  form.append(
    'file',
    new File([zipPart], opts.zipFileName || 'package.zip', { type: 'application/zip' }),
  )
  form.append('packageName', opts.packageName)
  form.append('packageType', opts.packageType)
  form.append('packageLevel', opts.packageLevel)
  form.append('packageVersion', version)
  if (opts.pluginCode) form.append('pluginCode', opts.pluginCode)
  form.append('releaseNote', opts.releaseNote || `project-desk ${new Date().toISOString()}`)

  let uploaded: SysDeployEnvelope
  try {
    const res = await fetchFn(`${base}/api/sys/deploy/Package/UploadPackage`, {
      method: 'POST',
      body: form,
    })
    uploaded = unwrapSysDeployBody(await readJson(res))
    if (!res.ok && !uploaded.Success) {
      return { ok: false, reason: publicSysDeployReason(uploaded.Content, '上传失败') }
    }
  } catch {
    return { ok: false, reason: '上传失败' }
  }

  if (!uploaded.Success) {
    return { ok: false, reason: publicSysDeployReason(uploaded.Content, '上传失败') }
  }

  const datas = uploaded.Datas || {}
  const taskId = Number(datas.AutoTaskId || datas.autoTaskId || 0)
  const taskNo = datas.AutoTaskNo || datas.autoTaskNo ? String(datas.AutoTaskNo || datas.autoTaskNo) : undefined
  const packageId = datas.CID || datas.PackageId || datas.packageId
  if (!taskId || !Number.isFinite(taskId)) {
    return {
      ok: false,
      reason: '没有自动部署任务：包未关联到目标或未打开自动发布，请在项目桌面确认部署目标后重试',
    }
  }

  // 本机联调：代理离线则自动任务永久 Pending；先拍心跳，仍离线则快速失败（禁止空等十分钟后假「已打包」）
  const agent = await ensureDeployAgentReady({ baseUrl: base, fetchImpl: fetchFn })
  if (!agent.ok) return { ok: false, reason: agent.reason }

  const pollIntervalMs = Math.max(1000, opts.pollIntervalMs ?? 3000)
  const pollTimeoutMs = Math.max(pollIntervalMs, opts.pollTimeoutMs ?? 10 * 60 * 1000)
  const deadline = Date.now() + pollTimeoutMs
  const terminal = new Set(['Success', 'PartialSuccess', 'Failed', 'Cancelled', 'RolledBack'])
  let pendingSince = Date.now()
  let lastStatus = ''

  while (Date.now() < deadline) {
    try {
      // 轮询中顺带续心跳，避免本机代理又掉成 Offline
      await nudgeDeployHeartbeat({ baseUrl: base, fetchImpl: fetchFn }).catch(() => undefined)
      const res = await fetchFn(`${base}/api/sys/deploy/Task/GetTaskProgress?taskId=${taskId}`, {
        method: 'GET',
      })
      const body = unwrapSysDeployBody(await readJson(res))
      const status = String(
        body.Datas?.CTASK_STATUS || body.Datas?.Task?.CTASK_STATUS || body.Datas?.status || '',
      )
      if (status && status !== lastStatus) {
        lastStatus = status
        pendingSince = Date.now()
      }
      if (terminal.has(status)) {
        if (status === 'Success') {
          return {
            ok: true,
            taskId,
            taskNo,
            packageId: packageId != null ? Number(packageId) : undefined,
            version,
          }
        }
        if (status === 'PartialSuccess') {
          return { ok: false, reason: '部分目标失败' }
        }
        return { ok: false, reason: publicSysDeployReason(body.Content, `部署失败（${status}）`) }
      }
      // Pending/Claimed 过久且代理又离线 → 立刻失败，不要拖满超时
      if (
        (status === 'Pending' || status === 'Claimed' || status === 'Running') &&
        Date.now() - pendingSince >= 90_000
      ) {
        const again = await ensureDeployAgentReady({ baseUrl: base, fetchImpl: fetchFn })
        if (!again.ok) return { ok: false, reason: again.reason }
      }
    } catch {
      /* 继续轮询 */
    }
    await sleep(pollIntervalMs)
  }
  return { ok: false, reason: '部署超时' }
}

/** 轻拍本机/管理端心跳（GET Heartbeat/Execute）。 */
export async function nudgeDeployHeartbeat(opts: {
  baseUrl: string
  fetchImpl?: typeof fetch
}): Promise<boolean> {
  const fetchFn = opts.fetchImpl || fetch
  const base = normalizeBaseUrl(opts.baseUrl)
  try {
    const res = await fetchFn(`${base}/api/sys/deploy/Heartbeat/Execute`, { method: 'GET' })
    if (!res.ok) return false
    const body = unwrapSysDeployBody(await readJson(res))
    return body.Success === true
  } catch {
    return false
  }
}

/**
 * 部署前确认至少有一台 Approved 且 Online 的代理。
 * 无心跳配置时本机会反复 Offline，自动任务会卡在 Pending。
 */
export async function ensureDeployAgentReady(opts: {
  baseUrl: string
  fetchImpl?: typeof fetch
}): Promise<{ ok: true } | { ok: false; reason: string }> {
  const fetchFn = opts.fetchImpl || fetch
  const base = normalizeBaseUrl(opts.baseUrl)
  await nudgeDeployHeartbeat({ baseUrl: base, fetchImpl: fetchFn })
  try {
    const res = await fetchFn(`${base}/api/sys/deploy/Server/GetServerList`, { method: 'GET' })
    const body = unwrapSysDeployBody(await readJson(res))
    const raw = body.Datas
    const list = Array.isArray(raw)
      ? raw
      : Array.isArray(raw?.list)
        ? raw.list
        : Array.isArray(raw?.Datas)
          ? raw.Datas
          : []
    const online = list.some((row: any) => {
      const status = String(row?.AvailabilityStatus || row?.availabilityStatus || '')
      const enabled = String(row?.CIS_ENABLED || row?.Enabled || 'Y').toUpperCase() !== 'N'
      const approved =
        !row?.CREGISTER_STATUS ||
        String(row.CREGISTER_STATUS) === 'Approved' ||
        String(row.RegisterStatus || '') === 'Approved'
      return enabled && approved && /^online$/i.test(status)
    })
    if (online) return { ok: true }
  } catch {
    /* fall through */
  }
  return {
    ok: false,
    reason: '部署代理离线：请确认本机后端已启动，并在配置中启用 Heartbeat/Execute 心跳',
  }
}

export async function rollbackTaskAndWait(opts: {
  baseUrl: string
  taskId: number
  pollIntervalMs?: number
  pollTimeoutMs?: number
  fetchImpl?: typeof fetch
}): Promise<RollbackSysDeployResult> {
  const fetchFn = opts.fetchImpl || fetch
  const base = normalizeBaseUrl(opts.baseUrl)
  const form = new FormData()
  form.append('taskId', String(opts.taskId))
  try {
    const res = await fetchFn(`${base}/api/sys/deploy/Task/RollbackTask`, {
      method: 'POST',
      body: form,
    })
    const body = unwrapSysDeployBody(await readJson(res))
    if (!res.ok && !body.Success) {
      return { ok: false, reason: publicSysDeployReason(body.Content, '回退失败') }
    }
    if (!body.Success && body.Content) {
      // 有的实现同步完成；Success=false 才算失败
      const statusHint = String(body.Datas?.CTASK_STATUS || '')
      if (statusHint !== 'RolledBack') {
        return { ok: false, reason: publicSysDeployReason(body.Content, '回退失败') }
      }
    }
  } catch {
    return { ok: false, reason: '回退失败' }
  }

  const pollIntervalMs = Math.max(1000, opts.pollIntervalMs ?? 3000)
  const pollTimeoutMs = Math.max(pollIntervalMs, opts.pollTimeoutMs ?? 10 * 60 * 1000)
  const deadline = Date.now() + pollTimeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetchFn(
        `${base}/api/sys/deploy/Task/GetTaskProgress?taskId=${opts.taskId}`,
        { method: 'GET' },
      )
      const body = unwrapSysDeployBody(await readJson(res))
      const status = String(
        body.Datas?.CTASK_STATUS || body.Datas?.Task?.CTASK_STATUS || '',
      )
      if (status === 'RolledBack') return { ok: true }
      if (status === 'Failed' || status === 'Cancelled') {
        return { ok: false, reason: publicSysDeployReason(body.Content, '回退失败') }
      }
      // 只认明确 RolledBack；勿用 Content 含「回滚」乐观收口
    } catch {
      /* continue */
    }
    await sleep(pollIntervalMs)
  }
  // 提交成功但轮询不到 RolledBack：仍以提交成功为准偏乐观不安全；宁可超时失败
  return { ok: false, reason: '回退超时' }
}
