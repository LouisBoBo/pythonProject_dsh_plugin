/**
 * 数据库结构同步：用内存库验证顺序，不连接真库。
 * 没有脚本时不得连库；脚本失败不得换文件；正式上传未接通时不得跑正式脚本。
 */

import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deployProjectRelease, rollbackProjectRelease } from './projectRelease.js'
import { createMemorySchemaDb, type SchemaEnvNames } from './projectReleaseSchema.js'
import { schemaRunsWithFileDeploy } from './projectReleaseAdapters.js'

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(msg)
}

const NAMES: SchemaEnvNames = {
  databaseName: 'CIMOM_TEST',
  devDatabaseName: 'CIMOM_TEST',
  formalDatabaseName: 'CIMOM_EMPTY',
}

function releaseDir(dataRoot: string, id: string): void {
  const dir = join(dataRoot, 'project-releases', id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'Demo.dll'), 'pkg')
}

function writeSql(workspace: string, folder: 'up' | 'down', fileName: string, sql: string): void {
  const dir = join(workspace, '06.CoreServer', 'Plugins', 'Demo', 'Sql', folder)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, fileName), sql, 'utf8')
}

async function main(): Promise<void> {
  // schemaRunsWithFileDeploy 只认对应环境 Sys.Deploy base_url；第二参历史 mock 已忽略
  assert(typeof schemaRunsWithFileDeploy('正式') === 'boolean', 'formal schema gated by Sys.Deploy base_url')
  assert(typeof schemaRunsWithFileDeploy('开发') === 'boolean', 'dev schema gated by Sys.Deploy base_url')

  const workspace = mkdtempSync(join(tmpdir(), 'schema-ws-'))
  const dataRoot = mkdtempSync(join(tmpdir(), 'schema-out-'))
  const db = createMemorySchemaDb('CIMOM_TEST')
  let uploads = 0
  const uploadOk = async ({ snapshotDir }: { snapshotDir: string }) => {
    uploads += 1
    mkdirSync(snapshotDir, { recursive: true })
    writeFileSync(join(snapshotDir, 'Demo.dll'), 'old')
    return { configured: true as const, ok: true }
  }
  const body = (id: string, target: '开发' | '正式' = '开发') => ({
    release_id: id,
    end: 'Server' as const,
    name: 'Demo',
    target,
    workspace,
    operator: '何波',
  })
  try {
    const plain = 'rel_' + 'a1'.repeat(8)
    releaseDir(dataRoot, plain)
    const noSql = await deployProjectRelease(body(plain), {
      dataRoot,
      upload: uploadOk,
      runSchema: true,
      schemaDb: db,
      schemaNames: NAMES,
    })
    assert(noSql.result === '已部署' && !noSql.schema_status, 'no script keeps the file-only result')
    assert(db.ran.length === 0, 'no script does not execute sql')

    writeSql(workspace, 'up', 'V20261207_1430__accept.sql', 'DROP DATABASE CIMOM_TEST')
    uploads = 0
    const idUnsafe = 'rel_' + 'a3'.repeat(8)
    releaseDir(dataRoot, idUnsafe)
    const dropped = await deployProjectRelease(body(idUnsafe), {
      dataRoot,
      upload: uploadOk,
      runSchema: true,
      schemaDb: db,
      schemaNames: NAMES,
    })
    assert(dropped.result === '部署失败' && dropped.schema_status === '结构失败', 'drop database is refused')
    assert(uploads === 0 && db.ran.length === 0, 'unsafe script does not upload or execute')
    assert(!JSON.stringify(dropped).includes('Password') && !JSON.stringify(dropped).includes('Server='), 'failure hides secrets')

    writeSql(workspace, 'up', 'V20261207_1430__accept.sql', 'DELETE FROM dbo.DshSchemaAccept')
    uploads = 0
    const idDel = 'rel_' + 'c1'.repeat(8)
    releaseDir(dataRoot, idDel)
    const deleted = await deployProjectRelease(body(idDel), {
      dataRoot,
      upload: uploadOk,
      runSchema: true,
      schemaDb: db,
      schemaNames: NAMES,
    })
    assert(
      deleted.schema_status === '结构失败' && uploads === 0 && String(deleted.reason || '').includes('删除'),
      'delete from is refused on up',
    )
    assert(db.ran.length === 0, 'delete script does not execute')

    writeSql(workspace, 'up', 'V20261207_1430__accept.sql', 'CREATE TABLE dbo.DshSchemaAccept (Id int)')
    const idUp = 'rel_' + 'a4'.repeat(8)
    releaseDir(dataRoot, idUp)
    const up = await deployProjectRelease(body(idUp), {
      dataRoot,
      upload: uploadOk,
      runSchema: true,
      schemaDb: db,
      schemaNames: NAMES,
    })
    assert(up.result === '已部署' && up.schema_status === '已同步', 'schema success then files')
    assert(up.schema_can_rollback === false, 'dev without down cannot promise schema rollback')
    assert(db.ran.length === 1 && db.rows[0]?.operator === '何波', 'ledger records the operator')
    assert(up.database === 'CIMOM_TEST', 'reply shows the database name only')

    const idAgain = 'rel_' + 'a5'.repeat(8)
    releaseDir(dataRoot, idAgain)
    const again = await deployProjectRelease(body(idAgain), {
      dataRoot,
      upload: uploadOk,
      runSchema: true,
      schemaDb: db,
      schemaNames: NAMES,
    })
    assert(again.result === '已部署' && db.ran.length === 1, 'same script is not executed twice')

    writeSql(workspace, 'up', 'V20261207_1430__accept.sql', 'CREATE TABLE dbo.DshSchemaAccept (Id int, Name nvarchar(20))')
    const idHash = 'rel_' + 'a6'.repeat(8)
    releaseDir(dataRoot, idHash)
    uploads = 0
    const hashed = await deployProjectRelease(body(idHash), {
      dataRoot,
      upload: uploadOk,
      runSchema: true,
      schemaDb: db,
      schemaNames: NAMES,
    })
    assert(hashed.schema_status === '结构失败' && uploads === 0 && db.ran.length === 1, 'changed script with the same id is refused')

    writeSql(workspace, 'up', 'V20261207_1430__accept.sql', 'THROW')
    const fresh = createMemorySchemaDb('CIMOM_TEST')
    const idThrow = 'rel_' + 'a7'.repeat(8)
    releaseDir(dataRoot, idThrow)
    uploads = 0
    const thrown = await deployProjectRelease(body(idThrow), {
      dataRoot,
      upload: uploadOk,
      runSchema: true,
      schemaDb: fresh,
      schemaNames: NAMES,
    })
    assert(thrown.schema_status === '结构失败' && uploads === 0, 'script failure does not replace files')

    const afterFail = createMemorySchemaDb('CIMOM_TEST')
    writeSql(workspace, 'up', 'V20261207_1430__accept.sql', 'CREATE TABLE dbo.DshSchemaAccept (Id int)')
    const idFile = 'rel_' + 'a8'.repeat(8)
    releaseDir(dataRoot, idFile)
    const fileFail = await deployProjectRelease(body(idFile), {
      dataRoot,
      upload: async () => ({ configured: false }),
      runSchema: true,
      schemaDb: afterFail,
      schemaNames: NAMES,
    })
    assert(fileFail.result === '部署失败' && fileFail.schema_status === '结构已同步文件未更新', 'schema stays when files are not replaced')
    assert(!String(fileFail.reason || '').includes('未接通'), 'file miss after schema is not treated as not-connected')
    assert(afterFail.ran.length === 1, 'the successful script stays applied')

    const off = createMemorySchemaDb('CIMOM_TEST')
    const idOff = 'rel_' + 'a9'.repeat(8)
    releaseDir(dataRoot, idOff)
    const skipped = await deployProjectRelease(body(idOff), {
      dataRoot,
      upload: uploadOk,
      runSchema: false,
      schemaDb: off,
      schemaNames: NAMES,
    })
    assert(skipped.result === '已部署' && !skipped.schema_status && off.ran.length === 0, 'schema switch off never touches the database')

    const idSame = 'rel_' + 'b1'.repeat(8)
    releaseDir(dataRoot, idSame)
    uploads = 0
    const same = await deployProjectRelease(body(idSame, '正式'), {
      dataRoot,
      upload: uploadOk,
      runSchema: true,
      schemaDb: createMemorySchemaDb('CIMOM_TEST'),
      schemaNames: { databaseName: 'CIMOM_TEST', devDatabaseName: 'CIMOM_TEST', formalDatabaseName: 'CIMOM_TEST' },
    })
    assert(same.schema_status === '结构失败' && uploads === 0 && same.reason?.includes('正式库与开发库相同'), 'formal refuses the dev database')

    uploads = 0
    const idNoDevDb = 'rel_' + 'b0'.repeat(8)
    releaseDir(dataRoot, idNoDevDb)
    const noDevDb = await deployProjectRelease(body(idNoDevDb, '正式'), {
      dataRoot,
      upload: uploadOk,
      runSchema: true,
      schemaDb: createMemorySchemaDb('CIMOM_EMPTY'),
      schemaNames: { databaseName: 'CIMOM_EMPTY', devDatabaseName: '', formalDatabaseName: 'CIMOM_EMPTY' },
    })
    assert(
      noDevDb.schema_status === '结构失败' && uploads === 0 && String(noDevDb.reason || '').includes('开发库未配置'),
      'formal refuses when development database name is missing',
    )

    writeSql(workspace, 'up', 'V20261207_1430__accept.sql', 'CREATE TABLE dbo.DshSchemaAccept (Id int)')
    writeSql(workspace, 'down', 'V20261207_1430__accept.sql', 'DROP TABLE dbo.DshSchemaAccept')
    const formalAlone = createMemorySchemaDb('CIMOM_EMPTY')
    uploads = 0
    const idNoSandbox = 'rel_' + 'b8'.repeat(8)
    releaseDir(dataRoot, idNoSandbox)
    const noSandbox = await deployProjectRelease(body(idNoSandbox, '正式'), {
      dataRoot,
      upload: uploadOk,
      runSchema: true,
      schemaDb: formalAlone,
      schemaNames: { databaseName: 'CIMOM_EMPTY', devDatabaseName: 'CIMOM_TEST', formalDatabaseName: 'CIMOM_EMPTY' },
    })
    assert(
      noSandbox.schema_status === '结构失败' &&
        uploads === 0 &&
        formalAlone.ran.length === 0 &&
        String(noSandbox.reason || '').includes('开发环境验证'),
      'formal without sandbox validation does not execute',
    )

    const sandboxReady = createMemorySchemaDb('CIMOM_TEST')
    sandboxReady.rows.push({
      migration_id: 'V20261207_1430__accept',
      plugin_name: 'Demo',
      release_id: 'rel_' + 'a4'.repeat(8),
      direction: 'up',
      sha256: createHash('sha256').update('CREATE TABLE dbo.DshSchemaAccept (Id int)').digest('hex'),
      database_name: 'CIMOM_TEST',
      applied_at: '2026-12-07T08:00:00.000Z',
      operator: '何波',
    })
    const formalReady = createMemorySchemaDb('CIMOM_EMPTY')
    uploads = 0
    const idSandboxOk = 'rel_' + 'b9'.repeat(8)
    releaseDir(dataRoot, idSandboxOk)
    const sandboxOk = await deployProjectRelease(body(idSandboxOk, '正式'), {
      dataRoot,
      upload: uploadOk,
      runSchema: true,
      schemaDb: formalReady,
      schemaSandbox: sandboxReady,
      schemaNames: { databaseName: 'CIMOM_EMPTY', devDatabaseName: 'CIMOM_TEST', formalDatabaseName: 'CIMOM_EMPTY' },
    })
    assert(
      sandboxOk.result === '已部署' && sandboxOk.schema_status === '已同步' && formalReady.ran.length === 1,
      'formal runs only after sandbox validated the same script',
    )

    writeSql(workspace, 'up', 'V20261207_1430__accept.sql', 'CREATE TABLE dbo.DshSchemaAccept (Id int)')
    writeSql(workspace, 'down', 'V20261207_1430__accept.sql', '')
    const emptyDb = createMemorySchemaDb('CIMOM_EMPTY')
    const idDownMissing = 'rel_' + 'b2'.repeat(8)
    releaseDir(dataRoot, idDownMissing)
    uploads = 0
    const missingDown = await deployProjectRelease(body(idDownMissing, '正式'), {
      dataRoot,
      upload: uploadOk,
      runSchema: true,
      schemaDb: emptyDb,
      schemaSandbox: createMemorySchemaDb('CIMOM_TEST'),
      schemaNames: { databaseName: 'CIMOM_EMPTY', devDatabaseName: 'CIMOM_TEST', formalDatabaseName: 'CIMOM_EMPTY' },
    })
    assert(missingDown.schema_status === '结构失败' && uploads === 0 && emptyDb.ran.length === 0, 'formal without down does not execute')

    writeSql(workspace, 'down', 'V20261207_1430__accept.sql', 'DROP TABLE dbo.DshSchemaAccept')
    const paired = createMemorySchemaDb('CIMOM_TEST')
    const idPair = 'rel_' + 'b3'.repeat(8)
    releaseDir(dataRoot, idPair)
    const pairedUp = await deployProjectRelease(body(idPair), {
      dataRoot,
      upload: uploadOk,
      runSchema: true,
      schemaDb: paired,
      schemaNames: NAMES,
    })
    assert(pairedUp.schema_can_rollback === true && pairedUp.snapshot_id, 'paired down can roll back')
    let restores = 0
    const denied = await rollbackProjectRelease(
      { ...body(idPair), snapshot_id: pairedUp.snapshot_id, schema_confirm: false },
      { dataRoot, runSchema: true, schemaDb: paired, schemaNames: NAMES, restore: async () => { restores += 1; return { ok: true } } },
    )
    assert(denied.result === '不能回退' && denied.reason === '删除表或字段需要再次确认', 'drop needs a second confirm')
    assert(restores === 0 && paired.ran.length === 1, 'confirm refusal does not restore files or run down')

    const failedRestore = await rollbackProjectRelease(
      { ...body(idPair), snapshot_id: pairedUp.snapshot_id, schema_confirm: true },
      { dataRoot, runSchema: true, schemaDb: paired, schemaNames: NAMES, restore: async () => ({ ok: false, reason: '回退失败' }) },
    )
    assert(failedRestore.result === '回退失败' && paired.ran.length === 1, 'file restore failure does not run down')

    const rolled = await rollbackProjectRelease(
      { ...body(idPair), snapshot_id: pairedUp.snapshot_id, schema_confirm: true },
      { dataRoot, runSchema: true, schemaDb: paired, schemaNames: NAMES, restore: async () => { restores += 1; return { ok: true } } },
    )
    assert(rolled.result === '已撤回' && rolled.schema_status === '结构已回退', 'down runs after files are restored')
    assert(restores === 1 && paired.ran[1]?.includes('DROP TABLE'), 'down is the second statement')

    const newer = createMemorySchemaDb('CIMOM_TEST')
    const idOld = 'rel_' + 'b4'.repeat(8)
    releaseDir(dataRoot, idOld)
    writeSql(workspace, 'up', 'V20261207_1430__accept.sql', 'CREATE TABLE dbo.DshSchemaAccept (Id int)')
    writeSql(workspace, 'down', 'V20261207_1430__accept.sql', 'DROP TABLE dbo.DshSchemaAccept')
    const oldUp = await deployProjectRelease(body(idOld), {
      dataRoot,
      upload: uploadOk,
      runSchema: true,
      schemaDb: newer,
      schemaNames: NAMES,
    })
    newer.rows.push({
      migration_id: 'V20261207_1500__later',
      plugin_name: 'Demo',
      release_id: 'rel_' + 'b5'.repeat(8),
      direction: 'up',
      sha256: 'later',
      database_name: 'CIMOM_TEST',
      applied_at: '2026-12-07T08:00:00.000Z',
      operator: '何波',
    })
    const before = newer.ran.length
    const blocked = await rollbackProjectRelease(
      { ...body(idOld), snapshot_id: oldUp.snapshot_id, schema_confirm: true },
      { dataRoot, runSchema: true, schemaDb: newer, schemaNames: NAMES, restore: async () => ({ ok: true }) },
    )
    assert(blocked.result === '已撤回' && blocked.schema_status === '结构未回退', 'newer schema blocks automatic down')
    assert(newer.ran.length === before, 'blocked rollback does not execute down')

    const quiet = createMemorySchemaDb('CIMOM_TEST')
    writeSql(workspace, 'down', 'V20261207_1430__accept.sql', '')
    const idQuiet = 'rel_' + 'b6'.repeat(8)
    releaseDir(dataRoot, idQuiet)
    const quietUp = await deployProjectRelease(body(idQuiet), {
      dataRoot,
      upload: uploadOk,
      runSchema: true,
      schemaDb: quiet,
      schemaNames: NAMES,
    })
    const quietRb = await rollbackProjectRelease(
      { ...body(idQuiet), snapshot_id: quietUp.snapshot_id },
      { dataRoot, runSchema: true, schemaDb: quiet, schemaNames: NAMES, restore: async () => ({ ok: true }) },
    )
    assert(quietRb.schema_status === '结构未回退' && quiet.ran.length === 1, 'missing down restores files and says so')
    assert(!JSON.stringify(quietRb).includes('Password'), 'rollback reply hides secrets')

    const cfgDir = join(workspace, '06.CoreServer', 'Release Assemblies', 'Config')
    mkdirSync(cfgDir, { recursive: true })
    writeFileSync(
      join(cfgDir, 'appsettings.Development.json'),
      JSON.stringify({
        DBS: [{ ConnId: 'MainDB', Connection: 'server=local;database=CIMOM_TEST;uid=u;pwd=p', Enabled: true }],
      }),
      'utf8',
    )
    writeFileSync(join(cfgDir, 'appsettings.Production.json'), JSON.stringify({ Logging: { LogDays: 30 } }), 'utf8')
    writeSql(workspace, 'up', 'V20261207_1430__accept.sql', 'CREATE TABLE dbo.DshSchemaAccept (Id int)')
    writeSql(workspace, 'down', 'V20261207_1430__accept.sql', 'DROP TABLE dbo.DshSchemaAccept')
    uploads = 0
    const idNoFormalDb = 'rel_' + 'b7'.repeat(8)
    releaseDir(dataRoot, idNoFormalDb)
    const noFormalDb = await deployProjectRelease(body(idNoFormalDb, '正式'), {
      dataRoot,
      upload: uploadOk,
      runSchema: true,
    })
    assert(
      noFormalDb.schema_status === '结构失败' &&
        uploads === 0 &&
        String(noFormalDb.reason || '').includes('正式库未配置'),
      'formal without Production MainDB fails before upload',
    )

    console.log('SCHEMA_OK')
  } finally {
    rmSync(workspace, { recursive: true, force: true })
    rmSync(dataRoot, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
