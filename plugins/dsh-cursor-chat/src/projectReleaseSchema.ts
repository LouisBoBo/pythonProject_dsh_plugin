/**
 * 数据库结构同步（§15）。
 * 只执行插件 Sql/up、Sql/down。不还原整库，不拷贝业务数据。
 * 没有脚本时调用方保持原来的文件部署。
 */

import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

export type SchemaStatus =
  | '无结构变更'
  | '已同步'
  | '结构失败'
  | '结构已同步文件未更新'
  | '结构已回退'
  | '结构未回退'
  | '结构回退失败'

export interface SchemaScript {
  id: string
  fileName: string
  sql: string
  sha256: string
}

export interface SchemaLedgerRow {
  migration_id: string
  plugin_name: string
  release_id: string
  direction: 'up' | 'down'
  sha256: string
  database_name: string
  applied_at: string
  operator: string
}

export interface SchemaDatabase {
  databaseName: string
  /** 同一库同时只允许一个结构任务。拿不到锁返回 false。 */
  lock(): Promise<boolean>
  unlock(): Promise<void>
  /** 关掉连接。可重复调用。 */
  close(): Promise<void>
  listApplied(pluginName: string): Promise<SchemaLedgerRow[]>
  execute(sql: string): Promise<void>
  record(row: SchemaLedgerRow): Promise<void>
}

export interface SchemaEnvNames {
  /** 这次实际要连的库名 */
  databaseName: string
  devDatabaseName: string
  formalDatabaseName: string
}

const FAIL = '数据库结构未完成'
const SCRIPT_NAME = /^[^\\/\0]+\.sql$/i

export function findPluginScripts(
  workspace: string,
  end: string,
  pluginName: string,
): { ups: SchemaScript[]; downs: Map<string, SchemaScript> } | { error: string } {
  if (end !== 'Server') return { ups: [], downs: new Map() }
  const pluginDir = pluginSqlRoot(workspace, pluginName)
  if (!pluginDir) return { ups: [], downs: new Map() }
  const ups = readDirScripts(pluginDir, 'up')
  const downList = readDirScripts(pluginDir, 'down')
  if (ups === null || downList === null) return { error: FAIL }
  const downs = new Map<string, SchemaScript>()
  for (const script of downList) downs.set(script.id, script)
  return { ups, downs }
}

const FAIL_DANGER = '数据库结构未完成（含危险语句）'
const FAIL_DELETE = '数据库结构未完成（含删除语句）'
const FAIL_NEED_SANDBOX = '数据库结构未完成（须先在开发环境验证通过）'

/**
 * 结构脚本安全检查（静态，非沙箱执行）。
 * - up：只允许加结构；禁止 DELETE/TRUNCATE/DROP 表列、改业务数据、动态执行
 * - down：允许 DROP TABLE/COLUMN 做结构回退；仍禁止 DELETE/TRUNCATE 与整库级危险语句
 */
export function rejectUnsafeScript(sql: string, kind: 'up' | 'down' = 'up'): string | null {
  const stripped = sql
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--.*$/gm, ' ')
  if (/\bdrop\s+database\b/i.test(stripped)) return FAIL
  if (/\brestore\s+(database|log)\b/i.test(stripped)) return FAIL
  if (/\bbackup\s+(database|log)\b/i.test(stripped)) return FAIL
  if (/\bxp_cmdshell\b/i.test(stripped)) return FAIL
  if (/\buse\s+[\[\]"A-Za-z0-9_]+/i.test(stripped)) return FAIL
  if (/\bshutdown\b/i.test(stripped)) return FAIL
  if (/\bdelete\s+from\b/i.test(stripped)) return FAIL_DELETE
  if (/\btruncate\s+table\b/i.test(stripped)) return FAIL_DANGER
  if (/\b(exec|execute)\s*[\(@]/i.test(stripped) || /\bopenrowset\b/i.test(stripped) || /\bbulk\s+insert\b/i.test(stripped)) {
    return FAIL_DANGER
  }
  if (kind === 'up') {
    if (/\bdrop\s+table\b/i.test(stripped)) return `${FAIL}（含删表语句）`
    if (/\bdrop\s+column\b/i.test(stripped)) return `${FAIL}（含删列语句）`
    if (/\balter\s+table\b[\s\S]{0,240}\bdrop\b/i.test(stripped)) return FAIL_DANGER
    if (/\binsert\s+into\b/i.test(stripped) || /\bupdate\s+\S+\s+set\b/i.test(stripped)) {
      return `${FAIL}（禁止改业务数据）`
    }
  }
  return null
}

/** 正式库执行前：待跑的 up 必须已在开发库（沙箱）以相同内容成功执行过。 */
export async function assertSandboxValidated(args: {
  ups: SchemaScript[]
  pluginName: string
  targetDb: SchemaDatabase
  sandboxDb: SchemaDatabase
}): Promise<string | null> {
  if (
    args.sandboxDb.databaseName.trim().toLowerCase() === args.targetDb.databaseName.trim().toLowerCase()
  ) {
    return FAIL_NEED_SANDBOX
  }
  const targetHistory = await args.targetDb.listApplied(args.pluginName)
  const sandboxHistory = await args.sandboxDb.listApplied(args.pluginName)
  for (const script of args.ups) {
    const onTarget = latestOf(targetHistory, script.id)
    if (onTarget && onTarget.direction === 'up' && onTarget.sha256 === script.sha256) continue
    const onSandbox = latestOf(sandboxHistory, script.id)
    if (!onSandbox || onSandbox.direction !== 'up') return FAIL_NEED_SANDBOX
    if (onSandbox.sha256 !== script.sha256) return `${FAIL}（开发环境脚本版本不一致）`
  }
  return null
}

export function isDestructiveDown(sql: string): boolean {
  const stripped = sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--.*$/gm, ' ')
  return /\bdrop\s+table\b/i.test(stripped) || /\bdrop\s+column\b/i.test(stripped)
}

export function formalGuard(target: '开发' | '正式', names: SchemaEnvNames): string | null {
  if (target !== '正式') return null
  const formal = names.formalDatabaseName.trim().toLowerCase()
  const dev = names.devDatabaseName.trim().toLowerCase()
  const current = names.databaseName.trim().toLowerCase()
  if (!formal || !current || formal !== current) return FAIL
  // 正式必须能对照到已配置的开发库名，避免「只配正式、实际打进开发库」绕过
  if (!dev) return `${FAIL}（开发库未配置）`
  if (formal === dev) return `${FAIL}（正式库与开发库相同）`
  return null
}

export async function applySchemaUp(args: {
  target: '开发' | '正式'
  names: SchemaEnvNames
  pluginName: string
  releaseId: string
  operator: string
  ups: SchemaScript[]
  downs: Map<string, SchemaScript>
  db: SchemaDatabase
  /** 正式：开发库连接，用于确认脚本已在沙箱验证通过 */
  sandboxDb?: SchemaDatabase
  now?: () => string
}): Promise<{ ok: true; scripts: string[]; canRollback: boolean } | { ok: false; reason: string }> {
  const guard = formalGuard(args.target, args.names)
  if (guard) return { ok: false, reason: guard }
  if (args.db.databaseName.trim().toLowerCase() !== args.names.databaseName.trim().toLowerCase()) {
    return { ok: false, reason: FAIL }
  }
  for (const script of args.ups) {
    const unsafe = rejectUnsafeScript(script.sql, 'up')
    if (unsafe) return { ok: false, reason: unsafe }
    if (args.target === '正式') {
      const down = args.downs.get(script.id)
      if (!down || !down.sql.trim()) return { ok: false, reason: FAIL }
      const downUnsafe = rejectUnsafeScript(down.sql, 'down')
      if (downUnsafe) return { ok: false, reason: downUnsafe }
    }
  }
  if (args.target === '正式') {
    if (!args.sandboxDb) return { ok: false, reason: FAIL_NEED_SANDBOX }
    if (
      args.sandboxDb.databaseName.trim().toLowerCase() !== args.names.devDatabaseName.trim().toLowerCase()
    ) {
      return { ok: false, reason: FAIL_NEED_SANDBOX }
    }
    const sandboxGate = await assertSandboxValidated({
      ups: args.ups,
      pluginName: args.pluginName,
      targetDb: args.db,
      sandboxDb: args.sandboxDb,
    })
    if (sandboxGate) return { ok: false, reason: sandboxGate }
  }
  const locked = await args.db.lock()
  if (!locked) return { ok: false, reason: '数据库结构正在同步' }
  const applied: string[] = []
  try {
    const history = await args.db.listApplied(args.pluginName)
    let canRollback = true
    for (const script of args.ups) {
      const latest = latestOf(history, script.id)
      if (latest && latest.direction === 'up') {
        if (latest.sha256 !== script.sha256) return { ok: false, reason: `${FAIL}（脚本与已执行版本不一致）` }
        continue
      }
      const down = args.downs.get(script.id)
      if (!down || !down.sql.trim()) canRollback = false
      try {
        await args.db.execute(script.sql)
      } catch {
        return { ok: false, reason: `${FAIL}（${script.fileName}）` }
      }
      const row: SchemaLedgerRow = {
        migration_id: script.id,
        plugin_name: args.pluginName,
        release_id: args.releaseId,
        direction: 'up',
        sha256: script.sha256,
        database_name: args.db.databaseName,
        applied_at: (args.now || (() => new Date().toISOString()))(),
        operator: args.operator.slice(0, 80),
      }
      await args.db.record(row)
      history.push(row)
      applied.push(script.fileName)
    }
    return { ok: true, scripts: applied, canRollback }
  } finally {
    await args.db.unlock()
  }
}

export async function previewSchemaDown(args: {
  pluginName: string
  releaseId: string
  confirm: boolean
  ups: SchemaScript[]
  downs: Map<string, SchemaScript>
  db: SchemaDatabase
}): Promise<
  | { action: 'none' }
  | { action: 'skip'; status: '结构未回退'; reason: string }
  | { action: 'need_confirm' }
  | { action: 'run'; scripts: SchemaScript[] }
> {
  const history = await args.db.listApplied(args.pluginName)
  const ups = currentlyUp(history)
  const mine = ups.filter((row) => row.release_id === args.releaseId)
  if (!mine.length) return { action: 'none' }
  const blocked = mine.some((row) =>
    ups.some((item) => item.release_id !== args.releaseId && item.migration_id > row.migration_id),
  )
  if (blocked) {
    return { action: 'skip', status: '结构未回退', reason: '已有更新的结构变更，不能自动回退数据库' }
  }
  const planned: SchemaScript[] = []
  for (const row of mine.sort((a, b) => (a.migration_id < b.migration_id ? 1 : -1))) {
    const down = args.downs.get(row.migration_id)
    if (!down || !down.sql.trim()) {
      return { action: 'skip', status: '结构未回退', reason: '数据库结构未回退' }
    }
    if (rejectUnsafeScript(down.sql, 'down')) {
      return { action: 'skip', status: '结构未回退', reason: '数据库结构未回退' }
    }
    planned.push(down)
  }
  if (planned.some((script) => isDestructiveDown(script.sql)) && !args.confirm) {
    return { action: 'need_confirm' }
  }
  return { action: 'run', scripts: planned }
}

export async function applySchemaDown(args: {
  pluginName: string
  releaseId: string
  operator: string
  scripts: SchemaScript[]
  db: SchemaDatabase
  now?: () => string
}): Promise<{ ok: true } | { ok: false }> {
  const locked = await args.db.lock()
  if (!locked) return { ok: false }
  try {
    const history = await args.db.listApplied(args.pluginName)
    for (const script of args.scripts) {
      const latest = latestOf(history, script.id)
      if (latest?.direction === 'down') continue
      try {
        await args.db.execute(script.sql)
      } catch {
        return { ok: false }
      }
      const row: SchemaLedgerRow = {
        migration_id: script.id,
        plugin_name: args.pluginName,
        release_id: args.releaseId,
        direction: 'down',
        sha256: script.sha256,
        database_name: args.db.databaseName,
        applied_at: (args.now || (() => new Date().toISOString()))(),
        operator: args.operator.slice(0, 80),
      }
      await args.db.record(row)
      history.push(row)
    }
    return { ok: true }
  } finally {
    await args.db.unlock()
  }
}

export function createMemorySchemaDb(databaseName: string): SchemaDatabase & { ran: string[]; rows: SchemaLedgerRow[] } {
  const rows: SchemaLedgerRow[] = []
  const ran: string[] = []
  let held = false
  return {
    databaseName,
    rows,
    ran,
    async lock() {
      if (held) return false
      held = true
      return true
    },
    async unlock() {
      held = false
    },
    async close() {
      held = false
    },
    async listApplied(pluginName: string) {
      return rows.filter((row) => row.plugin_name === pluginName)
    },
    async execute(sql: string) {
      if (/\bTHROW\b/i.test(sql)) throw new Error('script failed')
      ran.push(sql)
    },
    async record(row: SchemaLedgerRow) {
      rows.push(row)
    },
  }
}

function pluginSqlRoot(workspace: string, pluginName: string): string | null {
  if (!workspace || !isAbsolute(workspace) || pluginName.includes('..')) return null
  const root = resolve(workspace)
  const plugin = resolve(root, '06.CoreServer', 'Plugins', pluginName, 'Sql')
  const fromRoot = relative(root, plugin)
  if (!fromRoot || fromRoot.startsWith('..') || isAbsolute(fromRoot)) return null
  if (!existsSync(plugin)) return null
  try {
    const realRoot = realpathSync(root)
    const realPlugin = realpathSync(plugin)
    const fromReal = relative(realRoot, realPlugin)
    if (!fromReal || fromReal.startsWith('..') || isRealOutside(fromReal)) return null
    return realPlugin
  } catch {
    return null
  }
}

function isRealOutside(fromRoot: string): boolean {
  return fromRoot.split(sep).includes('..')
}

function readDirScripts(sqlRoot: string, folder: 'up' | 'down'): SchemaScript[] | null {
  const dir = join(sqlRoot, folder)
  if (!existsSync(dir)) return []
  let names: string[] = []
  try {
    names = readdirSync(dir)
  } catch {
    return null
  }
  const out: SchemaScript[] = []
  for (const fileName of names.sort()) {
    if (!SCRIPT_NAME.test(fileName)) continue
    const full = join(dir, fileName)
    try {
      if (!statSync(full).isFile()) continue
      if (statSync(full).size > 256 * 1024) return null
      const sql = readFileSync(full, 'utf8')
      out.push({
        id: fileName.replace(/\.sql$/i, ''),
        fileName,
        sql,
        sha256: createHash('sha256').update(sql).digest('hex'),
      })
    } catch {
      return null
    }
  }
  return out
}

function latestOf(rows: SchemaLedgerRow[], id: string): SchemaLedgerRow | null {
  const hits = rows.filter((row) => row.migration_id === id)
  if (!hits.length) return null
  return hits[hits.length - 1] || null
}

function currentlyUp(rows: SchemaLedgerRow[]): SchemaLedgerRow[] {
  const ids = [...new Set(rows.map((row) => row.migration_id))]
  const out: SchemaLedgerRow[] = []
  for (const id of ids) {
    const latest = latestOf(rows, id)
    if (latest && latest.direction === 'up') out.push(latest)
  }
  return out
}
