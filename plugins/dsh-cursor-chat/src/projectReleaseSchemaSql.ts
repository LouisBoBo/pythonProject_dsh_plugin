/**
 * 从项目配置读取目标环境的主库，并用 SQL Server 执行结构脚本。
 * 连接串只留在内存里，不写入错误信息。
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { SchemaDatabase, SchemaEnvNames, SchemaLedgerRow } from './projectReleaseSchema.js'

const LEDGER = 'dbo.dsh_schema_migration'

export function readSchemaEnv(workspace: string, target: '开发' | '正式'): SchemaEnvNames | null {
  const dev = databaseNameOf(workspace, '开发')
  const formal = databaseNameOf(workspace, '正式')
  const current = target === '正式' ? formal : dev
  if (!current) return null
  return {
    databaseName: current,
    devDatabaseName: dev,
    formalDatabaseName: formal,
  }
}

export function connectionStringOf(workspace: string, target: '开发' | '正式'): string | null {
  const file = target === '正式' ? 'appsettings.Production.json' : 'appsettings.Development.json'
  const fromEnv = mainConnection(join(configDir(workspace), file))
  if (fromEnv) return fromEnv
  if (target === '开发') return mainConnection(join(configDir(workspace), 'appsettings.json'))
  return null
}

export async function openSchemaDatabase(connectionString: string, expectedName: string): Promise<SchemaDatabase> {
  const sql = await import('mssql')
  const parsed = sql.default.ConnectionPool.parseConnectionString(connectionString)
  const pool = new sql.default.ConnectionPool({
    ...parsed,
    requestTimeout: 120_000,
    connectionTimeout: parsed.connectionTimeout || 15_000,
    pool: { max: 2, min: 1, idleTimeoutMillis: 30_000 },
  })
  await pool.connect()
  let name = ''
  try {
    const actual = await pool.request().query('SELECT DB_NAME() AS name')
    name = String(actual.recordset?.[0]?.name || '')
  } catch (err) {
    await pool.close().catch(() => undefined)
    throw err
  }
  if (!name || name.toLowerCase() !== expectedName.trim().toLowerCase()) {
    await pool.close().catch(() => undefined)
    throw new Error('database mismatch')
  }
  try {
    await pool.request().query(`
IF OBJECT_ID(N'${LEDGER}', N'U') IS NULL
CREATE TABLE ${LEDGER} (
  migration_id nvarchar(180) NOT NULL,
  plugin_name nvarchar(200) NOT NULL,
  release_id nvarchar(40) NOT NULL,
  direction nvarchar(8) NOT NULL,
  sha256 char(64) NOT NULL,
  database_name sysname NOT NULL,
  applied_at datetime2 NOT NULL,
  operator nvarchar(80) NOT NULL
)`)
  } catch (err) {
    await pool.close().catch(() => undefined)
    throw err
  }
  let lockTx: InstanceType<typeof sql.default.Transaction> | null = null
  let closed = false
  const releaseLock = async () => {
    const tx = lockTx
    if (!tx) return
    lockTx = null
    try {
      await tx.commit()
    } catch {
      await tx.rollback().catch(() => undefined)
    }
  }
  return {
    databaseName: name,
    async lock() {
      if (closed || lockTx) return false
      const tx = new sql.default.Transaction(pool)
      await tx.begin()
      const result = await new sql.default.Request(tx).query(`
DECLARE @result int;
EXEC @result = sp_getapplock
  @Resource = N'dsh_schema',
  @LockMode = N'Exclusive',
  @LockOwner = N'Transaction',
  @LockTimeout = 0;
SELECT @result AS result`)
      const code = Number(result.recordset?.[0]?.result)
      if (code < 0) {
        await tx.rollback().catch(() => undefined)
        return false
      }
      lockTx = tx
      return true
    },
    async unlock() {
      await releaseLock()
    },
    async close() {
      await releaseLock()
      if (closed) return
      closed = true
      await pool.close().catch(() => undefined)
    },
    async listApplied(pluginName: string) {
      const result = await pool.request().input('plugin', sql.default.NVarChar(200), pluginName).query(`
SELECT migration_id, plugin_name, release_id, direction, sha256, database_name, applied_at, operator
FROM ${LEDGER}
WHERE plugin_name = @plugin
ORDER BY applied_at ASC`)
      return (result.recordset || []).map((row) => ({
        migration_id: String(row.migration_id || ''),
        plugin_name: String(row.plugin_name || ''),
        release_id: String(row.release_id || ''),
        direction: row.direction === 'down' ? 'down' : 'up',
        sha256: String(row.sha256 || ''),
        database_name: String(row.database_name || ''),
        applied_at: String(row.applied_at || ''),
        operator: String(row.operator || ''),
      })) as SchemaLedgerRow[]
    },
    async execute(script: string) {
      const batches = script.split(/^\s*GO\s*$/gim).map((part) => part.trim()).filter(Boolean)
      for (const batch of batches) await pool.request().query(batch)
    },
    async record(row: SchemaLedgerRow) {
      await pool.request()
        .input('id', sql.default.NVarChar(180), row.migration_id)
        .input('plugin', sql.default.NVarChar(200), row.plugin_name)
        .input('release', sql.default.NVarChar(40), row.release_id)
        .input('direction', sql.default.NVarChar(8), row.direction)
        .input('sha', sql.default.Char(64), row.sha256)
        .input('db', sql.default.NVarChar(128), row.database_name)
        .input('at', sql.default.DateTime2, new Date(row.applied_at))
        .input('operator', sql.default.NVarChar(80), row.operator)
        .query(`
INSERT INTO ${LEDGER}
  (migration_id, plugin_name, release_id, direction, sha256, database_name, applied_at, operator)
VALUES (@id, @plugin, @release, @direction, @sha, @db, @at, @operator)`)
    },
  }
}

function configDir(workspace: string): string {
  return join(workspace, '06.CoreServer', 'Release Assemblies', 'Config')
}

function databaseNameOf(workspace: string, target: '开发' | '正式'): string {
  const connection = connectionStringOf(workspace, target)
  if (!connection) return ''
  return databaseName(connection)
}

function mainConnection(path: string): string | null {
  if (!existsSync(path)) return null
  let text = ''
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return null
  }
  const parsed = parseLooseJson(text)
  const rows = parsed && Array.isArray(parsed.DBS) ? parsed.DBS : []
  let fallback = ''
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    const item = row as Record<string, unknown>
    if (item.Enabled === false) continue
    const connId = String(item.ConnId || '').trim()
    const connection = String(item.Connection || '').trim()
    if (!connId || !connection) continue
    if (connId === 'MainDB') return connection
    if (!fallback) fallback = connection
  }
  return fallback || null
}

function databaseName(connection: string): string {
  const match = /(?:^|;)(?:Database|Initial Catalog)=([^;]+)/i.exec(connection)
  return match?.[1]?.trim() || ''
}

function parseLooseJson(text: string): Record<string, unknown> | null {
  const stripped = text
    .replace(/^\uFEFF/, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:"'])\/\/.*$/gm, '$1')
    .replace(/,\s*([}\]])/g, '$1')
  try {
    const value = JSON.parse(stripped) as unknown
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null
    return value as Record<string, unknown>
  } catch {
    return null
  }
}
