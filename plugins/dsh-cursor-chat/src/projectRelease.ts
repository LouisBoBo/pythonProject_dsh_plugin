/** 把冻住的一个插件打成本机包。对话写码执行端能力；默认不上传、不停服务、不覆盖宿主目录。 */

import { createHash, randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import {
  applySchemaDown,
  applySchemaUp,
  findPluginScripts,
  previewSchemaDown,
  type SchemaDatabase,
  type SchemaEnvNames,
  type SchemaScript,
  type SchemaStatus,
} from './projectReleaseSchema.js'
import { connectionStringOf, openSchemaDatabase, readSchemaEnv } from './projectReleaseSchemaSql.js'

export interface ProjectReleaseReply {
  ok: boolean
  status: 'packaged' | 'failed'
  result: '已打包' | '打包失败' | '不能部署'
}

export interface SchemaReplyFields {
  schema_status?: SchemaStatus
  schema_scripts?: string[]
  schema_can_rollback?: boolean
  /** 库名。不含连接串。 */
  database?: string
}

export interface DeployProjectReleaseReply extends SchemaReplyFields {
  ok: boolean
  status: 'succeeded' | 'packaged' | 'failed'
  result: '已部署' | '已打包' | '部署失败' | '不能部署'
  reason?: string
  snapshot_id?: string
  can_rollback?: boolean
}

export interface RollbackProjectReleaseReply extends SchemaReplyFields {
  ok: boolean
  status: 'rolled_back' | 'failed'
  result: '已撤回' | '回退失败' | '不能回退'
  reason?: string
}

/** 上传适配器：未接通时 configured=false，禁止返回已部署。 */
export type UploadAdapter = (args: {
  release_id: string
  end: 'Server' | 'Web' | 'App'
  name: string
  target: '开发' | '正式'
  artifactDir: string
  snapshotDir: string
  /** 工作区绝对路径：本机测试宿主从此解析端口/Plugins/子应用目录 */
  workspace?: string
}) => Promise<{ configured: false } | { configured: true; ok: boolean; reason?: string }>

/** 回退适配器：把已校验的快照盖回线上；无适配器则不能回退。 */
export type RestoreAdapter = (args: {
  release_id: string
  snapshot_id: string
  end: 'Server' | 'Web' | 'App'
  name: string
  target: '开发' | '正式'
  snapshotDir: string
  meta: SnapshotMeta
  workspace?: string
}) => Promise<{ ok: boolean; reason?: string }>

export interface SnapshotMeta {
  snapshot_id: string
  release_id: string
  end: 'Server' | 'Web' | 'App'
  name: string
  target: '开发' | '正式'
  created_at: string
  restorable: boolean
  /** tree：清单覆盖快照目录内全部文件。缺省为旧的顶层清单，回退仍只核对这些路径。 */
  depth?: 'tree'
  entries: Array<{ path: string; bytes: number; sha256: string }>
}

export type PackRun = (command: string, args: string[], cwd: string) => Promise<number>

const REFUSED: ProjectReleaseReply = { ok: false, status: 'failed', result: '不能部署' }
const FAILED: ProjectReleaseReply = { ok: false, status: 'failed', result: '打包失败' }
const PACKED: ProjectReleaseReply = { ok: true, status: 'packaged', result: '已打包' }
const OPENED = { ok: true, result: '已打开' } as const
const UNOPENED = { ok: false, result: '安装包暂时打不开' } as const
const NOT_UPLOADED: DeployProjectReleaseReply = {
  ok: true,
  status: 'packaged',
  result: '已打包',
  can_rollback: false,
  reason: '上传接口未接通',
}
const DEPLOY_REFUSED: DeployProjectReleaseReply = { ok: false, status: 'failed', result: '不能部署' }
const ROLLBACK_REFUSED: RollbackProjectReleaseReply = { ok: false, status: 'failed', result: '不能回退' }
const ROOTS = {
  Server: '06.CoreServer/Plugins/',
  Web: '30.Web/Plugins/',
  App: '40.APP/Plugins/',
} as const
const DEPLOY_BUSY = new Set<string>()
const ROLLBACK_BUSY = new Set<string>()

/** 同插件目录禁止并行打包；跨插件最多同时 2 路，避免本机被刷构建 */
const PACK_BUSY = new Set<string>()
const PACK_GLOBAL_MAX = 2

export async function packageProjectRelease(
  body: unknown,
  opts: { dataRoot: string; run?: PackRun },
): Promise<ProjectReleaseReply> {
  const release = acceptedRelease(body)
  if (!release) return REFUSED
  const workspace = realWorkspace(release.workspace)
  const pluginRel = pluginRoot(release.end, release.files)
  if (!workspace || !pluginRel) return REFUSED
  const pluginDir = inside(workspace, pluginRel)
  if (!pluginDir || !existsSync(pluginDir)) return REFUSED
  // Server/App：目录名必须等于 name。Web：画像名是 subapp（如 JYDZ），目录常为 CI.Web.Plugins.UD.JYDZ，已由 files→pluginRoot 钉死，不得再强求同名。
  if (release.end !== 'Web' && basename(pluginDir) !== release.name) return REFUSED
  const busyKey = pluginDir.toLowerCase()
  if (PACK_BUSY.has(busyKey) || PACK_BUSY.size >= PACK_GLOBAL_MAX) return REFUSED
  PACK_BUSY.add(busyKey)
  const run = opts.run || defaultRun
  const outDir = join(opts.dataRoot, 'project-releases', release.release_id)
  try {
    mkdirSync(outDir, { recursive: true })
    if (release.end === 'Server') return await packServer(pluginDir, outDir, run)
    if (release.end === 'Web') return await packWeb(pluginDir, outDir, run)
    return await packApp(pluginDir, outDir, release.name, run)
  } catch {
    return FAILED
  } finally {
    PACK_BUSY.delete(busyKey)
  }
}

export async function openProjectRelease(
  body: unknown,
  opts: { dataRoot: string; open?: (dir: string) => void },
): Promise<{ ok: boolean; result: '已打开' | '安装包暂时打不开' }> {
  const id = body && typeof body === 'object' ? String((body as { release_id?: unknown }).release_id || '') : ''
  if (!/^rel_[a-f0-9]{16}$/.test(id)) return UNOPENED
  const base = join(opts.dataRoot, 'project-releases')
  const dir = join(base, id)
  let rootReal = ''
  let dirReal = ''
  try {
    rootReal = realpathSync(base)
    dirReal = realpathSync(dir)
  } catch {
    return UNOPENED
  }
  const fromRoot = relative(rootReal, dirReal)
  if (!fromRoot || fromRoot.startsWith('..') || isAbsolute(fromRoot) || fromRoot !== id) return UNOPENED
  let names: string[] = []
  try {
    names = readdirSync(dirReal)
  } catch {
    return UNOPENED
  }
  if (!names.length) return UNOPENED
  try {
    ;(opts.open || defaultOpenFolder)(dirReal)
  } catch {
    return UNOPENED
  }
  return OPENED
}

function defaultOpenFolder(dir: string): void {
  const command = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open'
  const child = spawn(command, [dir], { shell: false, stdio: 'ignore', windowsHide: false })
  child.unref()
}

function acceptedRelease(body: unknown): {
  release_id: string
  workspace: string
  end: keyof typeof ROOTS
  name: string
  files: string[]
} | null {
  if (!body || typeof body !== 'object') return null
  const row = body as Record<string, unknown>
  const releaseId = String(row.release_id || '')
  // 与 open / 项目桌面账本一致，拒绝任意长串当 release_id
  if (!/^rel_[a-f0-9]{16}$/.test(releaseId)) return null
  if (row.end !== 'Server' && row.end !== 'Web' && row.end !== 'App') return null
  const name = String(row.name || '')
  if (!name.trim() || name.includes('/') || name.includes('\\') || name.includes('..')) return null
  const workspace = String(row.workspace || '')
  if (!workspace || !isAbsolute(workspace)) return null
  if (!Array.isArray(row.files) || row.files.length === 0 || row.files.length > 200) return null
  const files = row.files.map((file) => String(file || '').replace(/\\/g, '/'))
  const safe = files.every((path) => path && !path.includes('..') && !path.startsWith('/') && !/^[A-Za-z]:/.test(path))
  if (!safe) return null
  return { release_id: releaseId, workspace, end: row.end, name, files }
}

function realWorkspace(workspace: string): string | null {
  try {
    const real = realpathSync(workspace)
    return statSync(real).isDirectory() ? real : null
  } catch {
    return null
  }
}

const SERVER_RELEASE_DLL =
  /^06\.CoreServer\/Release Assemblies\/Plugins\/([^/]+)\.(dll|pdb|xml)$/i

/** 插件目录名 / 程序集名：拒绝 . .. 与路径分隔，避免映射到 Plugins 以外 */
function isSafePluginFolder(name: string): boolean {
  const n = String(name || '')
  return Boolean(n) && !n.startsWith('.') && !/[\\/]/.test(n) && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(n)
}

/** Server 编译产物路径 → 程序集名；非该形态返回空 */
function serverReleaseStem(file: string): string {
  const m = String(file || '').replace(/\\/g, '/').match(SERVER_RELEASE_DLL)
  const stem = m?.[1] || ''
  return isSafePluginFolder(stem) ? stem : ''
}

/**
 * 从本轮 files 钉死唯一插件根（相对工作区）。
 * Server：源码在 06.CoreServer/Plugins/{name}/；写码任务常同时带上
 * Release Assemblies/Plugins/{name}.dll，旧逻辑把整单拒成「不能部署」。
 */
function pluginRoot(end: keyof typeof ROOTS, files: string[]): string | null {
  const prefix = ROOTS[end]
  const normalized = files.map((file) => String(file || '').replace(/\\/g, '/')).filter(Boolean)
  if (!normalized.length) return null

  if (end === 'Server') {
    const underPlugins = normalized.filter((file) => file.startsWith(prefix))
    if (underPlugins.length) {
      const folder = underPlugins[0]!.slice(prefix.length).split('/')[0]
      if (!isSafePluginFolder(folder)) return null
      const root = `${prefix}${folder}`
      const ok = normalized.every((file) => {
        if (file === root || file.startsWith(`${root}/`)) return true
        const stem = serverReleaseStem(file)
        return Boolean(stem) && stem === folder
      })
      return ok ? root : null
    }
    // 仅有 Release Assemblies 产物：映射到同名 Plugins/{assembly}
    const stems = new Set<string>()
    for (const file of normalized) {
      const stem = serverReleaseStem(file)
      if (!stem) return null
      stems.add(stem)
    }
    if (stems.size !== 1) return null
    const folder = [...stems][0]!
    if (!isSafePluginFolder(folder)) return null
    return `${prefix}${folder}`
  }

  const first = normalized[0] || ''
  if (!first.startsWith(prefix)) return null
  const folder = first.slice(prefix.length).split('/')[0]
  if (!isSafePluginFolder(folder)) return null
  const root = `${prefix}${folder}`
  if (!normalized.every((file) => file === root || file.startsWith(`${root}/`))) return null
  return root
}

function inside(workspace: string, rel: string): string | null {
  const abs = resolve(workspace, rel)
  const root = realWorkspace(workspace)
  if (!root) return null
  let real = abs
  try {
    real = realpathSync(abs)
  } catch {
    return null
  }
  const fromRoot = relative(root, real)
  if (!fromRoot || fromRoot.startsWith('..') || isAbsolute(fromRoot)) return null
  return real
}

function npmBin(): string {
  return process.platform === 'win32' ? 'npm.cmd' : 'npm'
}

async function packServer(pluginDir: string, outDir: string, run: PackRun): Promise<ProjectReleaseReply> {
  const folder = basename(pluginDir)
  const names = readdirSync(pluginDir).filter((name) => name.endsWith('.csproj'))
  const csproj = names.find((name) => name === `${folder}.csproj`) || names[0]
  if (!csproj) return FAILED
  const output = outDir.endsWith(sep) ? outDir : outDir + sep
  const code = await run('dotnet', ['build', csproj, '-c', 'Release', `-p:OutputPath=${output}`], pluginDir)
  if (code !== 0) return FAILED
  const dll = readdirSync(outDir).some((name) => name.endsWith('.dll'))
  return dll ? PACKED : FAILED
}

async function packWeb(pluginDir: string, outDir: string, run: PackRun): Promise<ProjectReleaseReply> {
  const code = await run(npmBin(), ['run', 'build'], pluginDir)
  if (code !== 0) return FAILED
  const dist = inside(pluginDir, 'dist')
  if (!dist || !statSync(dist).isDirectory()) return FAILED
  cpSync(dist, join(outDir, 'dist'), { recursive: true })
  return PACKED
}

async function packApp(pluginDir: string, outDir: string, name: string, run: PackRun): Promise<ProjectReleaseReply> {
  if (basename(pluginDir) !== name) return FAILED
  const code = await run(npmBin(), ['run', 'build'], pluginDir)
  if (code !== 0) return FAILED
  const zipName = `dist@${name}.zip`
  const zip = inside(pluginDir, zipName)
  if (!zip || !statSync(zip).isFile()) return FAILED
  cpSync(zip, join(outDir, zipName))
  return PACKED
}

export function spawnSpec(command: string, args: string[]): { file: string; args: string[] } {
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(command)) {
    const program = command.replace(/\.(cmd|bat)$/i, '')
    return { file: 'cmd.exe', args: ['/d', '/s', '/c', [program, ...args].join(' ')] }
  }
  return { file: command, args }
}

/**
 * 上传部署骨架：默认上传未接通，只确认本机包存在，绝不冒充「已部署」。
 * 注入 upload 且 configured+ok 时，必须先写好可校验快照，才允许已部署。
 */
export async function deployProjectRelease(
  body: unknown,
  opts: {
    dataRoot: string
    upload?: UploadAdapter
    /**
     * 只有这次确定会换上文件时才跑结构脚本。
     * 正式上传未接通时必须为 false，否则会先改库再得到「已打包」。
     */
    runSchema?: boolean | ((target: '开发' | '正式') => boolean)
    schemaDb?: SchemaDatabase
    /** 正式结构：注入开发库作沙箱账本校验（测试用；线上由连接串自动打开） */
    schemaSandbox?: SchemaDatabase
    schemaNames?: SchemaEnvNames
  },
): Promise<DeployProjectReleaseReply> {
  const release = acceptedDeployBody(body)
  if (!release) return DEPLOY_REFUSED
  const artifactDir = releaseDir(opts.dataRoot, release.release_id)
  if (!artifactDir || !dirHasFiles(artifactDir)) return DEPLOY_REFUSED
  const busyKey = `${release.end}|${release.target}|${release.name}`
  if (DEPLOY_BUSY.has(busyKey) || ROLLBACK_BUSY.has(busyKey)) {
    return { ok: false, status: 'failed', result: '部署失败', reason: '正在部署或回退' }
  }
  DEPLOY_BUSY.add(busyKey)
  let schemaApplied: SchemaReplyFields | null = null
  try {
    const schemaOn = typeof opts.runSchema === 'function' ? opts.runSchema(release.target) : opts.runSchema === true
    if (schemaOn) {
      const prepared = await applyUpBeforeFiles(release, opts)
      if (!prepared.ok) {
        return {
          ok: false,
          status: 'failed',
          result: '部署失败',
          reason: prepared.reason,
          schema_status: '结构失败',
        }
      }
      schemaApplied = prepared.fields
    }
    const snapshotDir = join(artifactDir, 'snapshot')
    mkdirSync(snapshotDir, { recursive: true })
    const upload = opts.upload || defaultUpload
    // 适配器约定：configured 时必须先把线上当前物写入 snapshotDir，再上传新包
    const planned = await upload({
      release_id: release.release_id,
      end: release.end,
      name: release.name,
      target: release.target,
      artifactDir,
      snapshotDir,
      workspace: release.workspace,
    })
    if (!planned.configured) {
      if (schemaApplied) return filesNotUpdated(schemaApplied)
      return { ...NOT_UPLOADED }
    }
    if (!planned.ok) {
      if (schemaApplied) return filesNotUpdated(schemaApplied)
      return { ok: false, status: 'failed', result: '部署失败', reason: planned.reason || '上传失败' }
    }
    const snapshotId = `snap_${randomBytes(8).toString('hex')}`
    const listed = snapshotEntries(snapshotDir)
    const meta: SnapshotMeta = {
      snapshot_id: snapshotId,
      release_id: release.release_id,
      end: release.end,
      name: release.name,
      target: release.target,
      created_at: new Date().toISOString(),
      restorable: listed.entries.length > 0,
      depth: listed.complete ? 'tree' : undefined,
      entries: listed.entries,
    }
    writeFileSync(join(artifactDir, 'snapshot.json'), JSON.stringify(meta), 'utf8')
    if (!meta.restorable) {
      // 线上原本无文件：允许记已部署，但不可回退，避免空回退盖坏现场。
      // 此时不删旧快照：页面仍可能点亮上一份可回退记录。
      return {
        ok: true,
        status: 'succeeded',
        result: '已部署',
        snapshot_id: snapshotId,
        can_rollback: false,
        reason: '已部署（无旧版可回退）',
        ...(schemaApplied || {}),
      }
    }
    // 新快照已可回退之后，才清同键更早的快照目录。失败不影响本次已部署。
    try {
      pruneSupersededSnapshots(opts.dataRoot, meta)
    } catch {
      /* 留着旧目录，下次成功部署再清 */
    }
    return {
      ok: true,
      status: 'succeeded',
      result: '已部署',
      snapshot_id: snapshotId,
      can_rollback: true,
      ...(schemaApplied || {}),
    }
  } catch {
    if (schemaApplied) return filesNotUpdated(schemaApplied)
    return { ok: false, status: 'failed', result: '部署失败', reason: '部署失败' }
  } finally {
    DEPLOY_BUSY.delete(busyKey)
  }
}

/** 回退骨架：无快照 / 校验失败 / 未注入 restore → 不能回退；绝不盲盖。 */
export async function rollbackProjectRelease(
  body: unknown,
  opts: {
    dataRoot: string
    restore?: RestoreAdapter
    /** 与部署同一条开关：正式上传未接通时为 false，回退也不连库。 */
    runSchema?: boolean | ((target: '开发' | '正式') => boolean)
    schemaDb?: SchemaDatabase
    schemaNames?: SchemaEnvNames
  },
): Promise<RollbackProjectReleaseReply> {
  const asked = acceptedRollbackBody(body)
  if (!asked) return ROLLBACK_REFUSED
  const artifactDir = releaseDir(opts.dataRoot, asked.release_id)
  if (!artifactDir) return ROLLBACK_REFUSED
  const meta = readSnapshotMeta(artifactDir)
  if (!meta || !meta.restorable) return ROLLBACK_REFUSED
  if (meta.snapshot_id !== asked.snapshot_id) return ROLLBACK_REFUSED
  if (meta.release_id !== asked.release_id) return ROLLBACK_REFUSED
  if (meta.end !== asked.end || meta.name !== asked.name || meta.target !== asked.target) {
    return ROLLBACK_REFUSED
  }
  if (!entriesMatchDisk(join(artifactDir, 'snapshot'), meta.entries, meta.depth)) {
    return { ok: false, status: 'failed', result: '不能回退', reason: '备份校验失败' }
  }
  const busyKey = `${asked.end}|${asked.target}|${asked.name}`
  if (DEPLOY_BUSY.has(busyKey) || ROLLBACK_BUSY.has(busyKey)) {
    return { ok: false, status: 'failed', result: '回退失败', reason: '正在部署或回退' }
  }
  if (!opts.restore) return ROLLBACK_REFUSED
  const schemaOn = typeof opts.runSchema === 'function' ? opts.runSchema(asked.target) : opts.runSchema === true
  let schemaDb: SchemaDatabase | null = null
  let plannedDown: SchemaScript[] | null = null
  let schemaSkip: SchemaReplyFields | null = null
  if (schemaOn) {
    const opened = await openSchemaSession(asked, opts, 'rollback')
    if (opened.kind === 'fail') {
      return {
        ok: false,
        status: 'failed',
        result: '回退失败',
        reason: publicSchemaReason(opened.reason),
        schema_status: '结构失败',
      }
    }
    if (opened.kind === 'ready') {
      schemaDb = opened.db
      try {
        const preview = await previewSchemaDown({
          pluginName: asked.name,
          releaseId: asked.release_id,
          confirm: asked.schema_confirm,
          ups: opened.ups,
          downs: opened.downs,
          db: opened.db,
        })
        if (preview.action === 'need_confirm') {
          await opened.db.close()
          schemaDb = null
          return { ok: false, status: 'failed', result: '不能回退', reason: '删除表或字段需要再次确认' }
        }
        if (preview.action === 'run') plannedDown = preview.scripts
        if (preview.action === 'skip') {
          schemaSkip = schemaFields('结构未回退', [], false, opened.names.databaseName)
        }
      } catch {
        await opened.db.close()
        schemaDb = null
        return { ok: false, status: 'failed', result: '回退失败', reason: '数据库结构未完成', schema_status: '结构失败' }
      }
    }
  }
  ROLLBACK_BUSY.add(busyKey)
  let filesRestored = false
  try {
    const restored = await opts.restore({
      release_id: asked.release_id,
      snapshot_id: asked.snapshot_id,
      end: asked.end,
      name: asked.name,
      target: asked.target,
      snapshotDir: join(artifactDir, 'snapshot'),
      meta,
      workspace: asked.workspace,
    })
    if (!restored.ok) {
      return { ok: false, status: 'failed', result: '回退失败', reason: restored.reason || '回退失败' }
    }
    filesRestored = true
    meta.restorable = false
    writeFileSync(join(artifactDir, 'snapshot.json'), JSON.stringify(meta), 'utf8')
    if (plannedDown && schemaDb) {
      const again = await previewSchemaDown({
        pluginName: asked.name,
        releaseId: asked.release_id,
        confirm: true,
        ups: [],
        downs: new Map(plannedDown.map((script) => [script.id, script])),
        db: schemaDb,
      })
      if (again.action === 'skip') {
        return {
          ok: true,
          status: 'rolled_back',
          result: '已撤回',
          reason: publicSchemaReason(again.reason),
          ...schemaFields('结构未回退', [], false, schemaDb.databaseName),
        }
      }
      if (again.action !== 'run') {
        return { ok: true, status: 'rolled_back', result: '已撤回', ...schemaFields('结构未回退', [], false, schemaDb.databaseName) }
      }
      const down = await applySchemaDown({
        pluginName: asked.name,
        releaseId: asked.release_id,
        operator: asked.operator,
        scripts: again.scripts,
        db: schemaDb,
      })
      if (!down.ok) {
        return {
          ok: true,
          status: 'rolled_back',
          result: '已撤回',
          reason: '文件已撤回，数据库结构回退失败',
          ...schemaFields('结构回退失败', again.scripts.map((script) => script.fileName), false, schemaDb.databaseName),
        }
      }
      return {
        ok: true,
        status: 'rolled_back',
        result: '已撤回',
        ...schemaFields('结构已回退', again.scripts.map((script) => script.fileName), true, schemaDb.databaseName),
      }
    }
    if (schemaSkip) {
      return { ok: true, status: 'rolled_back', result: '已撤回', reason: '已撤回。数据库结构未回退', ...schemaSkip }
    }
    return { ok: true, status: 'rolled_back', result: '已撤回' }
  } catch {
    if (filesRestored) {
      return {
        ok: true,
        status: 'rolled_back',
        result: '已撤回',
        reason: '文件已撤回，数据库结构回退失败',
        schema_status: '结构回退失败',
      }
    }
    return { ok: false, status: 'failed', result: '回退失败', reason: '回退失败' }
  } finally {
    ROLLBACK_BUSY.delete(busyKey)
    await schemaDb?.close()
  }
}

function defaultUpload(): Promise<{ configured: false }> {
  return Promise.resolve({ configured: false })
}

function operatorOf(raw: unknown): string {
  return String(raw || '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 80)
}

function publicSchemaReason(reason: string): string {
  const text = reason.trim()
  if (!text || text.length > 80) return '数据库结构未完成'
  if (/[;\\]|password|pwd\s*=|connection|server\s*=|data source/i.test(text)) return '数据库结构未完成'
  if (!/^[\u4e00-\u9fffA-Za-z0-9_（）().，。：:\-]{1,80}$/.test(text)) return '数据库结构未完成'
  return text
}

function publicDatabaseName(name: string): string | undefined {
  const trimmed = name.trim()
  if (!/^[A-Za-z0-9_]{1,128}$/.test(trimmed)) return undefined
  return trimmed
}

function schemaFields(
  status: SchemaStatus,
  scripts: string[],
  canRollback: boolean,
  database: string,
): SchemaReplyFields {
  const databaseName = publicDatabaseName(database)
  return {
    schema_status: status,
    schema_scripts: scripts.filter((name) => /^[^\\/\0]{1,180}$/.test(name)).slice(0, 50),
    schema_can_rollback: canRollback,
    ...(databaseName ? { database: databaseName } : {}),
  }
}

async function applyUpBeforeFiles(
  release: {
    release_id: string
    end: 'Server' | 'Web' | 'App'
    name: string
    target: '开发' | '正式'
    workspace?: string
    operator: string
  },
  opts: { schemaDb?: SchemaDatabase; schemaSandbox?: SchemaDatabase; schemaNames?: SchemaEnvNames },
): Promise<{ ok: true; fields: SchemaReplyFields | null } | { ok: false; reason: string }> {
  const opened = await openSchemaSession(release, opts, 'deploy')
  if (opened.kind === 'skip') return { ok: true, fields: null }
  if (opened.kind === 'fail') return { ok: false, reason: publicSchemaReason(opened.reason) }
  let sandboxDb: SchemaDatabase | null = opts.schemaSandbox || null
  let openedSandbox = false
  try {
    // 注入 schemaDb 的单测自行传 schemaSandbox；线上真实连接才自动打开开发库作沙箱校验
    if (release.target === '正式' && !sandboxDb && release.workspace && !opts.schemaDb) {
      const devConn = connectionStringOf(release.workspace, '开发')
      const devName = opened.names.devDatabaseName
      if (!devConn || !devName) {
        return { ok: false, reason: publicSchemaReason('数据库结构未完成（须先在开发环境验证通过）') }
      }
      try {
        sandboxDb = await openSchemaDatabase(devConn, devName)
        openedSandbox = true
      } catch {
        return { ok: false, reason: publicSchemaReason('数据库结构未完成（须先在开发环境验证通过）') }
      }
    }
    const applied = await applySchemaUp({
      target: release.target,
      names: opened.names,
      pluginName: release.name,
      releaseId: release.release_id,
      operator: release.operator,
      ups: opened.ups,
      downs: opened.downs,
      db: opened.db,
      sandboxDb: sandboxDb || undefined,
    })
    if (!applied.ok) return { ok: false, reason: publicSchemaReason(applied.reason) }
    return {
      ok: true,
      fields: schemaFields('已同步', applied.scripts, applied.canRollback, opened.names.databaseName),
    }
  } catch {
    return { ok: false, reason: '数据库结构未完成' }
  } finally {
    if (openedSandbox && sandboxDb) await sandboxDb.close().catch(() => undefined)
    await opened.db.close()
  }
}

async function openSchemaSession(
  release: {
    end: 'Server' | 'Web' | 'App'
    name: string
    target: '开发' | '正式'
    workspace?: string
  },
  opts: { schemaDb?: SchemaDatabase; schemaNames?: SchemaEnvNames },
  mode: 'deploy' | 'rollback',
): Promise<
  | { kind: 'skip' }
  | { kind: 'fail'; reason: string }
  | { kind: 'ready'; db: SchemaDatabase; names: SchemaEnvNames; ups: SchemaScript[]; downs: Map<string, SchemaScript> }
> {
  if (release.end !== 'Server' || !release.workspace) return { kind: 'skip' }
  const found = findPluginScripts(release.workspace, release.end, release.name)
  if ('error' in found) return { kind: 'fail', reason: found.error }
  if (mode === 'deploy' && found.ups.length === 0) return { kind: 'skip' }
  if (mode === 'rollback' && found.ups.length === 0 && found.downs.size === 0) return { kind: 'skip' }
  const names = opts.schemaNames || readSchemaEnv(release.workspace, release.target)
  const missingDbReason =
    release.target === '正式' ? '数据库结构未完成（正式库未配置）' : '数据库结构未完成（开发库未配置）'
  if (!names?.databaseName) return { kind: 'fail', reason: missingDbReason }
  if (opts.schemaDb) {
    if (opts.schemaDb.databaseName.trim().toLowerCase() !== names.databaseName.trim().toLowerCase()) {
      return { kind: 'fail', reason: '数据库结构未完成' }
    }
    return { kind: 'ready', db: opts.schemaDb, names, ups: found.ups, downs: found.downs }
  }
  const connection = connectionStringOf(release.workspace, release.target)
  if (!connection) return { kind: 'fail', reason: missingDbReason }
  try {
    const db = await openSchemaDatabase(connection, names.databaseName)
    return { kind: 'ready', db, names, ups: found.ups, downs: found.downs }
  } catch {
    return {
      kind: 'fail',
      reason: release.target === '正式' ? '数据库结构未完成（正式库连不上）' : '数据库结构未完成',
    }
  }
}

function filesNotUpdated(fields: SchemaReplyFields): DeployProjectReleaseReply {
  return {
    ok: false,
    status: 'failed',
    result: '部署失败',
    reason: '数据库已同步，文件未更新',
    ...fields,
    schema_status: '结构已同步文件未更新',
  }
}

function acceptedDeployBody(body: unknown): {
  release_id: string
  end: 'Server' | 'Web' | 'App'
  name: string
  target: '开发' | '正式'
  workspace?: string
  operator: string
} | null {
  if (!body || typeof body !== 'object') return null
  const row = body as Record<string, unknown>
  const releaseId = String(row.release_id || '')
  if (!/^rel_[a-f0-9]{16}$/.test(releaseId)) return null
  if (row.end !== 'Server' && row.end !== 'Web' && row.end !== 'App') return null
  const name = String(row.name || '')
  if (!name.trim() || name.includes('/') || name.includes('\\') || name.includes('..')) return null
  const target = row.target === '正式' ? '正式' : row.target === '开发' || !row.target ? '开发' : ''
  if (!target) return null
  const workspace = String(row.workspace || '').trim()
  if (workspace && (!isAbsolute(workspace) || workspace.includes('\0'))) return null
  return {
    release_id: releaseId,
    end: row.end,
    name,
    target,
    operator: operatorOf(row.operator),
    ...(workspace ? { workspace } : {}),
  }
}

function acceptedRollbackBody(body: unknown): {
  release_id: string
  snapshot_id: string
  end: 'Server' | 'Web' | 'App'
  name: string
  target: '开发' | '正式'
  workspace?: string
  operator: string
  schema_confirm: boolean
} | null {
  const base = acceptedDeployBody(body)
  if (!base || !body || typeof body !== 'object') return null
  const snapshotId = String((body as Record<string, unknown>).snapshot_id || '')
  if (!/^snap_[a-f0-9]{16}$/.test(snapshotId)) return null
  return { ...base, snapshot_id: snapshotId, schema_confirm: (body as Record<string, unknown>).schema_confirm === true }
}

function releaseDir(dataRoot: string, releaseId: string): string | null {
  if (!/^rel_[a-f0-9]{16}$/.test(releaseId)) return null
  const base = join(dataRoot, 'project-releases')
  const dir = join(base, releaseId)
  try {
    const rootReal = realpathSync(base)
    const dirReal = realpathSync(dir)
    const fromRoot = relative(rootReal, dirReal)
    if (!fromRoot || fromRoot.startsWith('..') || isAbsolute(fromRoot) || fromRoot !== releaseId) return null
    return dirReal
  } catch {
    return null
  }
}

function dirHasFiles(dir: string): boolean {
  try {
    return readdirSync(dir).some((name) => name !== 'snapshot' && name !== 'snapshot.json')
  } catch {
    return false
  }
}

function snapshotEntries(snapshotDir: string): { entries: SnapshotMeta['entries']; complete: boolean } {
  const entries: SnapshotMeta['entries'] = []
  let complete = true
  const files = diskSnapshotFiles(snapshotDir)
  if (files === null) return { entries, complete: false }
  for (const rel of files) {
    const full = snapshotFile(snapshotDir, rel)
    if (!full) {
      complete = false
      continue
    }
    try {
      const st = statSync(full)
      if (!st.isFile()) {
        complete = false
        continue
      }
      const buf = readFileSync(full)
      entries.push({
        path: rel,
        bytes: st.size,
        sha256: createHash('sha256').update(buf).digest('hex'),
      })
    } catch {
      complete = false
    }
  }
  return { entries, complete }
}

/** 新快照可回退后，只删同端×环境×插件的更早快照目录，保留已打包产物。 */
function pruneSupersededSnapshots(dataRoot: string, keep: SnapshotMeta): void {
  if (!keep.restorable) return
  const root = join(dataRoot, 'project-releases')
  if (!existsSync(root)) return
  let names: string[] = []
  try {
    names = readdirSync(root)
  } catch {
    return
  }
  for (const id of names) {
    if (id === keep.release_id) continue
    const dir = releaseDir(dataRoot, id)
    if (!dir) continue
    const meta = readSnapshotMeta(dir)
    if (!meta) continue
    if (meta.release_id !== id) continue
    if (meta.end !== keep.end || meta.name !== keep.name || meta.target !== keep.target) continue
    meta.restorable = false
    try {
      writeFileSync(join(dir, 'snapshot.json'), JSON.stringify(meta), 'utf8')
      rmSync(join(dir, 'snapshot'), { recursive: true, force: true })
    } catch {
      /* 单个旧目录清不掉时跳过，不碰当前快照 */
    }
  }
}

function readSnapshotMeta(artifactDir: string): SnapshotMeta | null {
  try {
    const raw = JSON.parse(readFileSync(join(artifactDir, 'snapshot.json'), 'utf8')) as Partial<SnapshotMeta>
    if (!raw || typeof raw !== 'object') return null
    if (!/^snap_[a-f0-9]{16}$/.test(String(raw.snapshot_id || ''))) return null
    if (!/^rel_[a-f0-9]{16}$/.test(String(raw.release_id || ''))) return null
    if (raw.end !== 'Server' && raw.end !== 'Web' && raw.end !== 'App') return null
    const name = String(raw.name || '')
    if (!name.trim() || name.includes('/') || name.includes('\\') || name.includes('..')) return null
    if (raw.target !== '开发' && raw.target !== '正式') return null
    if (!Array.isArray(raw.entries)) return null
    return {
      snapshot_id: String(raw.snapshot_id),
      release_id: String(raw.release_id),
      end: raw.end,
      name,
      target: raw.target,
      created_at: String(raw.created_at || ''),
      restorable: raw.restorable === true,
      depth: raw.depth === 'tree' ? 'tree' : undefined,
      entries: raw.entries
        .map((row) => ({
          path: String((row as { path?: unknown }).path || ''),
          bytes: Number((row as { bytes?: unknown }).bytes || 0),
          sha256: String((row as { sha256?: unknown }).sha256 || ''),
        }))
        .filter((row) => row.path && row.bytes >= 0 && /^[a-f0-9]{64}$/.test(row.sha256)),
    }
  } catch {
    return null
  }
}

function entriesMatchDisk(
  snapshotDir: string,
  entries: SnapshotMeta['entries'],
  depth?: 'tree',
): boolean {
  if (!entries.length) return false
  const seen = new Set<string>()
  for (const row of entries) {
    const full = snapshotFile(snapshotDir, row.path)
    if (!full || seen.has(row.path)) return false
    seen.add(row.path)
    try {
      const st = statSync(full)
      if (!st.isFile() || st.size !== row.bytes) return false
      const digest = createHash('sha256').update(readFileSync(full)).digest('hex')
      if (digest !== row.sha256) return false
    } catch {
      return false
    }
  }
  if (depth !== 'tree') return true
  const onDisk = diskSnapshotFiles(snapshotDir)
  if (!onDisk || onDisk.length !== entries.length) return false
  return onDisk.every((rel) => seen.has(rel))
}

function snapshotFile(snapshotDir: string, rel: string): string | null {
  if (!safeSnapshotRel(rel)) return null
  return join(snapshotDir, ...rel.split('/'))
}

function safeSnapshotRel(rel: string): boolean {
  if (!rel || rel.includes('\\') || rel.startsWith('/')) return false
  const parts = rel.split('/')
  return parts.every((part) => part && part !== '.' && part !== '..' && !part.includes('\0'))
}

/** 返回 null 表示目录读失败，调用方不得把它当成空快照。 */
function diskSnapshotFiles(snapshotDir: string): string[] | null {
  const out: string[] = []
  const walk = (dir: string, prefix: string): boolean => {
    let names: string[] = []
    try {
      names = readdirSync(dir)
    } catch {
      return false
    }
    for (const name of names) {
      if (!name || name === '.' || name === '..') continue
      const rel = prefix ? `${prefix}/${name}` : name
      if (!safeSnapshotRel(rel)) continue
      let st
      try {
        st = statSync(join(dir, name))
      } catch {
        return false
      }
      if (st.isDirectory()) {
        if (!walk(join(dir, name), rel)) return false
      } else if (st.isFile()) {
        out.push(rel)
      }
    }
    return true
  }
  if (!walk(snapshotDir, '')) return null
  return out
}

function defaultRun(command: string, args: string[], cwd: string): Promise<number> {
  return new Promise((resolveCode) => {
    let child: ReturnType<typeof spawn>
    try {
      const spec = spawnSpec(command, args)
      child = spawn(spec.file, spec.args, { cwd, shell: false, windowsHide: true, stdio: 'ignore' })
    } catch {
      resolveCode(1)
      return
    }
    const timer = setTimeout(() => {
      child.kill()
      resolveCode(1)
    }, 15 * 60 * 1000)
    child.on('error', () => {
      clearTimeout(timer)
      resolveCode(1)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolveCode(code ?? 1)
    })
  })
}
