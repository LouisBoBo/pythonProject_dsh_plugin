import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PortraitError } from './types.js'
import { ensurePortrait, formatPortrait, onPortraitReady, readPortrait } from './portrait.js'
import {
  DEPLOY_PERMISSION_POLICY,
  openPackagedRelease,
  projectDeskView,
  submitProjectDeploy,
  submitProjectRollback,
} from './deskView.js'
import { resolveActiveOperator } from './operator.js'
import {
  attachPortraitDocLifecycle,
  portraitDocHtml,
  portraitDocMeta,
  portraitDocPath,
} from './portraitDoc.js'

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(msg)
}

function assertCode(run: () => void, code: string): void {
  try {
    run()
  } catch (err) {
    assert(err instanceof PortraitError && err.code === code, `expected ${code}, got ${String(err)}`)
    return
  }
  throw new Error(`expected ${code}`)
}

function write(path: string, content: string): void {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, content)
}

function junya(root: string): void {
  write(
    join(root, '06.CoreServer', 'Plugins', 'CI.Server.Plugins.UD.JYDZ', 'CI.Server.Plugins.UD.JYDZ.csproj'),
    '<Project />',
  )
  write(
    join(root, '06.CoreServer', 'Plugins', 'CI.Server.Plugins.UD.JYDZ', 'obj', 'Debug', 'nope.csproj'),
    '<Project />',
  )
  write(join(root, '30.Web', 'Plugins', 'CI.Web.Plugins.UD.JYDZ', 'package.json'), '{"name":"jydz"}')
  write(
    join(root, '30.Web', 'Plugins', 'CI.Web.Plugins.UD.JYDZ', 'vue.config.js'),
    "module.exports = { publicPath: '/subapp/JYDZ', output: { library: 'JYDZ' } }",
  )
  write(join(root, '30.Web', 'Plugins', 'CI.Web.Plugins.UD.JYDZ', 'node_modules', 'leftpad', 'package.json'), '{}')
  write(join(root, '40.APP', 'Plugins', 'UDTEST', 'package.json'), '{"name":"udtest"}')
}

function testJunyaPortrait(): void {
  const root = mkdtempSync(join(tmpdir(), 'desk-junya-'))
  const dataRoot = mkdtempSync(join(tmpdir(), 'desk-data-'))
  try {
    junya(root)
    const first = ensurePortrait(root + '\\', {
      dataRoot,
      now: new Date('2026-12-03T01:00:00.000Z'),
    })
    assert(first.matched && first.portrait, 'matched three ends')
    const portrait = first.portrait!
    assert(portrait.architecture === 'three-end-plugins', 'architecture')
    assert(portrait.server.plugins.length === 1, 'one server plugin')
    assert(portrait.server.plugins[0]!.assembly === 'CI.Server.Plugins.UD.JYDZ', 'assembly from csproj')
    assert(portrait.server.plugins[0]!.artifact === 'CI.Server.Plugins.UD.JYDZ.dll', 'dll name')
    assert(portrait.web.plugins[0]!.subapp === 'JYDZ', 'subapp from publicPath')
    assert(portrait.web.plugins[0]!.public_path === '/subapp/JYDZ', 'public path')
    assert(portrait.app.plugins[0]!.name === 'UDTEST', 'app folder name')
    assert(portrait.app.plugins[0]!.zip === 'dist@UDTEST.zip', 'zip rule')
    assert(portrait.app.plugins[0]!.version_type === 'RS@UDTEST', 'version type rule')
    assert(portrait.order === 'server-first-when-server-changes', 'order rule')
    const text = formatPortrait(portrait)
    assert(text.includes('CI.Server.Plugins.UD.JYDZ'), 'text names server')
    assert(text.includes('先发 Server'), 'text states order')
    assert(!text.includes('dotnet'), 'text has no build command')
    assert(!text.includes('npm'), 'text has no npm command')
    assert(!JSON.stringify(portrait).includes('dotnet'), 'portrait stores no command')

    const again = ensurePortrait(root, {
      dataRoot,
      now: new Date('2026-12-03T02:00:00.000Z'),
    })
    assert(again.portrait!.project_id === portrait.project_id, 'same workspace same id')
    assert(again.portrait!.created_at === portrait.created_at, 'created_at stays')
    assert(again.portrait!.updated_at === portrait.updated_at, 'unchanged scan does not touch updated_at')
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(dataRoot, { recursive: true, force: true })
  }
}

function testPartialAndNone(): void {
  const root = mkdtempSync(join(tmpdir(), 'desk-partial-'))
  const dataRoot = mkdtempSync(join(tmpdir(), 'desk-data-'))
  try {
    write(join(root, '30.Web', 'Plugins', 'CI.Web.Plugins.UD.ABC', 'package.json'), '{}')
    write(join(root, '40.APP', 'Plugins', 'StandApp', 'package.json'), '{}')
    const partial = ensurePortrait(root, { dataRoot, now: new Date('2026-12-03T01:00:00.000Z') })
    assert(partial.matched, 'missing server still matches')
    assert(partial.portrait!.server.root_present === false, 'server marked absent')
    assert(partial.portrait!.web.plugins[0]!.subapp === 'ABC', 'subapp falls back to last segment')
    assert(formatPortrait(partial.portrait!).includes('Server：没有这一端'), 'absent lane sentence')

    const plain = mkdtempSync(join(tmpdir(), 'desk-plain-'))
    try {
      write(join(plain, 'README.md'), 'hello')
      const none = ensurePortrait(plain, { dataRoot })
      assert(!none.matched && none.portrait === null, 'unrelated tree has no portrait')
      assert(readPortrait(plain, { dataRoot }) === null, 'nothing stored')
    } finally {
      rmSync(plain, { recursive: true, force: true })
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(dataRoot, { recursive: true, force: true })
  }
}

function testRefreshKeepsReleases(): void {
  const root = mkdtempSync(join(tmpdir(), 'desk-refresh-'))
  const dataRoot = mkdtempSync(join(tmpdir(), 'desk-data-'))
  try {
    junya(root)
    const first = ensurePortrait(root, { dataRoot, now: new Date('2026-12-03T01:00:00.000Z') })
    const projectDir = join(dataRoot, 'projects', first.project_id)
    const releases = join(projectDir, 'releases.jsonl')
    writeFileSync(releases, '{"release_id":"rel-1"}\n')
    write(join(root, '40.APP', 'Plugins', 'ExtraApp', 'package.json'), '{}')
    rmSync(join(root, '40.APP', 'Plugins', 'UDTEST'), { recursive: true, force: true })
    const next = ensurePortrait(root, { dataRoot, now: new Date('2026-12-03T03:00:00.000Z') })
    assert(next.portrait!.created_at === first.portrait!.created_at, 'refresh keeps created_at')
    assert(next.portrait!.updated_at === '2026-12-03T03:00:00.000Z', 'refresh moves updated_at')
    const names = next.portrait!.app.plugins.map((item) => item.name).sort()
    assert(names.join(',') === 'ExtraApp', 'plugin list replaced')
    assert(readFileSync(releases, 'utf8') === '{"release_id":"rel-1"}\n', 'releases untouched')

    rmSync(join(root, '06.CoreServer'), { recursive: true, force: true })
    rmSync(join(root, '30.Web'), { recursive: true, force: true })
    rmSync(join(root, '40.APP'), { recursive: true, force: true })
    const gone = ensurePortrait(root, { dataRoot, now: new Date('2026-12-03T04:00:00.000Z') })
    assert(!gone.matched, 'roots removed')
    assert(readPortrait(root, { dataRoot }) === null, 'portrait removed')
    assert(readFileSync(releases, 'utf8') === '{"release_id":"rel-1"}\n', 'releases survive')
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(dataRoot, { recursive: true, force: true })
  }
}

function testIsolation(): void {
  const dataRoot = mkdtempSync(join(tmpdir(), 'desk-data-'))
  const alpha = mkdtempSync(join(tmpdir(), 'desk-alpha-'))
  const beta = mkdtempSync(join(tmpdir(), 'desk-beta-'))
  try {
    junya(alpha)
    write(join(beta, '06.CoreServer', 'Plugins', 'Other.Plugin', 'Other.Plugin.csproj'), '<Project />')
    const a = ensurePortrait(alpha, { dataRoot })
    const b = ensurePortrait(beta, { dataRoot })
    assert(a.project_id !== b.project_id, 'different workspaces')
    assert(readPortrait(alpha, { dataRoot })!.server.plugins[0]!.assembly === 'CI.Server.Plugins.UD.JYDZ', 'alpha stays')
    assert(readPortrait(beta, { dataRoot })!.web.root_present === false, 'beta has no web')
    const child = join(alpha, '30.Web')
    const childResult = ensurePortrait(child, { dataRoot })
    assert(!childResult.matched, 'child workspace does not inherit')
    assert(readPortrait(alpha, { dataRoot })!.project_id === a.project_id, 'parent portrait remains')
  } finally {
    rmSync(dataRoot, { recursive: true, force: true })
    rmSync(alpha, { recursive: true, force: true })
    rmSync(beta, { recursive: true, force: true })
  }
}

function testRejectsAndSkipsLinks(): void {
  const dataRoot = mkdtempSync(join(tmpdir(), 'desk-data-'))
  const root = mkdtempSync(join(tmpdir(), 'desk-link-'))
  const outside = mkdtempSync(join(tmpdir(), 'desk-out-'))
  try {
    assertCode(() => ensurePortrait('', { dataRoot }), 'directory_invalid')
    assertCode(() => ensurePortrait('relative\\project', { dataRoot }), 'directory_invalid')
    write(join(root, '06.CoreServer', 'Plugins', 'Real.Plugin', 'Real.Plugin.csproj'), '<Project />')
    write(join(outside, 'Evil', 'package.json'), '{}')
    const link = join(root, '30.Web', 'Plugins', 'Evil')
    mkdirSync(join(root, '30.Web', 'Plugins'), { recursive: true })
    let linked = false
    try {
      symlinkSync(join(outside, 'Evil'), link, 'junction')
      linked = true
    } catch {
      linked = false
    }
    const saved = ensurePortrait(root, { dataRoot })
    assert(saved.matched, 'real server plugin still matches')
    if (linked) {
      assert(saved.portrait!.web.plugins.length === 0, 'symlink plugin is ignored')
      assert(!JSON.stringify(saved.portrait).includes('Evil'), 'outside name stays out')
    }
  } finally {
    rmSync(dataRoot, { recursive: true, force: true })
    rmSync(root, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
}

function testDeskView(): void {
  const root = mkdtempSync(join(tmpdir(), 'desk-view-'))
  const dataRoot = mkdtempSync(join(tmpdir(), 'desk-view-data-'))
  try {
    junya(root)
    write(
      join(root, '06.CoreServer', 'Release Assemblies', 'Config', 'appsettings.Development.json'),
      '{ "AgileConfig": { "env": "DEV", "secret": "do-not-show", "nodes": "http://10.0.0.8:5001,http://user:pass@10.0.0.9:5001" }, "DBS": [{ "ConnId": "MainDB", "DBType": 1, "Enabled": true, "Connection": "Server=secret-host;Database=CIMOM_TEST;Password=secret-db" }] }',
    )
    write(
      join(root, '06.CoreServer', 'Release Assemblies', 'Config', 'appsettings.Production.json'),
      '{ "AgileConfig": { "nodes": "http://10.2.2.2:5001" }, "DBS": [{ "ConnId": "MainDB", "DBType": 1, "Enabled": true, "Connection": "Server=prod-host;Database=CIMOM;Password=secret-db" }] }',
    )
    write(
      join(root, '06.CoreServer', 'Release Assemblies', 'Config', 'appsettings.json'),
      '{ "DBS": [{ "ConnId": "MainDB", "DBType": 1, "Enabled": true, "Connection": "Server=secret-host;Database=CIMOM;Password=secret-db" }] }',
    )
    const projectDir = join(dataRoot, 'projects')
    const view = projectDeskView(root, {
      dataRoot,
      now: new Date('2026-12-03T01:00:00.000Z'),
      changedFiles: [
        '06.CoreServer/Plugins/CI.Server.Plugins.UD.JYDZ/Controllers/A.cs',
        'README.md',
      ],
    })
    assert(view.ok && view.code === 'ok', 'desk shows matched project')
    assert(view.can_deploy === false, 'deploy stays off')
    assert(view.status === '可以部署', 'changed plugin can be offered')
    assert(view.portrait_rows.length === 3, 'portrait has three ends')
    assert(view.portrait_rows[0]!.plugins === '1 个插件', 'portrait counts plugins')
    assert(view.basics.some((row) => row.label === '架构' && row.value === '三端插件'), 'basic architecture')
    assert(view.environments[0]!.name === '开发', 'dev env present')
    assert(view.environments[0]!.project_port === '', 'no project port without .ci-server-home')
    assert(view.environments[0]!.server === '未标明本机入口', 'dev uses local entry, not config center')
    assert(view.databases[0]!.name === '开发' && view.databases[0]!.database === 'CIMOM_TEST', 'dev database')
    assert(view.databases[0]!.host === 'secret-host', 'dev db host without secrets')
    assert(view.databases.some((row) => row.name === '正式' && row.database === 'CIMOM' && row.host === 'prod-host'), 'prod database')
    assert(view.databases.every((row) => row.kind === 'SQL Server'), 'db kinds')
    assert(!JSON.stringify(view.databases).includes('secret-db'), 'db view hides password')
    const hostDir = mkdtempSync(join(tmpdir(), 'desk-host-'))
    mkdirSync(join(hostDir, 'Config'), { recursive: true })
    writeFileSync(join(hostDir, 'Config', 'service.info.json'), '{ "Port": "6684" }\n', 'utf8')
    writeFileSync(join(root, '30.Web', 'Plugins', 'CI.Web.Plugins.UD.JYDZ', '.ci-server-home'), `${hostDir}\n`, 'utf8')
    const withPort = projectDeskView(root, { dataRoot })
    assert(withPort.environments[0]!.project_port === '6684', 'dev project port from .ci-server-home')
    const prod = withPort.environments.find((row) => row.name === '正式')
    assert(prod && prod.project_port === '6684', 'prod shares the same project port')
    assert(prod!.server === '10.2.2.2:5001', 'prod server from config')
    rmSync(hostDir, { recursive: true, force: true })
    assert(view.deployable.length === 1 && view.deployable[0]!.name === 'CI.Server.Plugins.UD.JYDZ', 'only changed plugin')
    assert(view.lanes[0]!.plugins[0]!.name === 'CI.Server.Plugins.UD.JYDZ', 'server name')
    assert(view.lanes[1]!.plugins[0]!.name === 'JYDZ', 'web subapp')
    assert(view.lanes[2]!.plugins[0]!.detail.includes('dist@UDTEST.zip'), 'app zip')
    assert(view.lanes[2]!.plugins[0]!.detail.includes('RS@UDTEST'), 'app version type')
    const packed = JSON.stringify(view)
    assert(!packed.includes(root), 'desk hides workspace path')
    assert(!packed.includes('dotnet') && !packed.includes('npm'), 'desk hides commands')
    assert(!packed.includes('secret-db') && !packed.includes('do-not-show') && !packed.includes('user:pass'), 'desk hides credentials')
    assert(packed.includes('secret-host') && packed.includes('prod-host'), 'desk shows db hosts')
    const id = view.project_id
    mkdirSync(join(projectDir, id), { recursive: true })
    writeFileSync(
      join(projectDir, id, 'releases.jsonl'),
      '{"at":"2026-12-03T02:00:00.000Z","ok":true,"log":"secret-log"}\nnot-json\n',
    )
    const again = projectDeskView(root, { dataRoot })
    assert(again.releases.length === 1, 'one release')
    assert(again.releases[0]!.result === '已部署', 'success label')
    assert(again.releases[0]!.at === '12月3日 10:00', 'release time is local')
    assert(!again.releases[0]!.at.includes('T') && !again.releases[0]!.can_open, 'old row is not a package to open')
    assert(again.releases[0]!.can_rollback === false, 'ok:true without snapshot cannot rollback')
    assert(!JSON.stringify(again).includes('secret-log'), 'release log stays out')
    const plain = mkdtempSync(join(tmpdir(), 'desk-view-plain-'))
    try {
      write(join(plain, 'README.md'), 'hello')
      const none = projectDeskView(plain, { dataRoot })
      assert(none.code === 'not_matched', 'plain tree')
      assert(none.status === '只有复合三端插件项目才有项目管理', 'plain status')
      assert(none.lanes.length === 0, 'no lanes')
    } finally {
      rmSync(plain, { recursive: true, force: true })
    }
    const missing = projectDeskView('', { dataRoot })
    assert(missing.code === 'directory_invalid', 'empty workspace')
    assert(missing.status === '当前会话还没有工作区', 'empty status')
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(dataRoot, { recursive: true, force: true })
  }
}

async function testDeployHandoff(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'desk-deploy-'))
  const dataRoot = mkdtempSync(join(tmpdir(), 'desk-deploy-data-'))
  try {
    junya(root)
    const changedFiles = ['40.APP/Plugins/UDTEST/src/pages/index.js', 'README.md']
    let calls = 0
    const handed = await submitProjectDeploy(root, {
      dataRoot,
      now: new Date('2026-12-03T03:00:00.000Z'),
      changedFiles,
      end: 'App',
      name: 'UDTEST',
      handoff: (release) => {
        calls += 1
        assert(release.end === 'App' && release.name === 'UDTEST', 'handoff names the plugin')
        assert(release.files.length === 1 && release.files[0] === changedFiles[0], 'handoff keeps plugin files')
        assert(!('command' in release), 'handoff has no command')
        return { ok: false, status: 'failed', result: '不能部署' }
      },
    })
    assert(handed.ok === false && handed.result === '不能部署', 'deploy does not claim success')
    assert(calls === 1, 'execution is asked once')
    const view = projectDeskView(root, { dataRoot, changedFiles })
    assert(view.releases.length === 1, 'one release recorded')
    assert(view.releases[0]!.result === '打包失败：这一端暂时不能按三端规则打包', 'failure stays on the page')
    const packed = JSON.stringify(view) + JSON.stringify(handed)
    assert(!packed.includes(root), 'deploy reply hides the workspace')
    assert(!packed.includes('dotnet') && !packed.includes('npm'), 'deploy reply hides commands')
    const missed = await submitProjectDeploy(root, {
      dataRoot,
      changedFiles,
      end: 'Server',
      name: 'CI.Server.Plugins.UD.JYDZ',
      handoff: () => {
        throw new Error('should not be called')
      },
    })
    assert(missed.result === '这次还没有改到可部署的插件', 'untouched plugin is not deployed')
    assert(projectDeskView(root, { dataRoot, changedFiles }).releases.length === 1, 'miss does not add a release')
    const down = await submitProjectDeploy(root, {
      dataRoot,
      changedFiles,
      end: 'App',
      name: 'UDTEST',
      handoff: () => {
        throw new Error('offline')
      },
    })
    assert(down.result === '执行端没有响应', 'offline execution is a failure')
    const after = projectDeskView(root, { dataRoot, changedFiles })
    assert(after.releases.length === 2, 'offline attempt is recorded')
    assert(after.releases[0]!.result === '打包失败：对话写码未响应', 'offline reason is fixed (newest first)')
    assert(!JSON.stringify(after).includes('offline'), 'execution error text stays out')
    let releaseGate: (value: { ok: boolean; status: string; result: string }) => void = () => {}
    const waiting = submitProjectDeploy(root, {
      dataRoot,
      changedFiles,
      end: 'App',
      name: 'UDTEST',
      handoff: () => new Promise((resolve) => { releaseGate = resolve }),
    })
    const busySame = await submitProjectDeploy(root, {
      dataRoot,
      changedFiles,
      end: 'App',
      name: 'UDTEST',
      handoff: () => {
        throw new Error('second')
      },
    })
    assert(busySame.result === '正在部署', 'same plugin cannot double-pack')
    // 不同端应互不挡：Server 忙碌键与 App 隔离
    let releaseServer: (value: { ok: boolean; status: string; result: string }) => void = () => {}
    const serverPack = submitProjectDeploy(root, {
      dataRoot,
      changedFiles: ['06.CoreServer/Plugins/CI.Server.Plugins.UD.JYDZ/Controllers/X.cs'],
      end: 'Server',
      name: 'CI.Server.Plugins.UD.JYDZ',
      handoff: () => new Promise((resolve) => { releaseServer = resolve }),
    })
    releaseServer({ ok: true, status: 'packaged', result: '已打包' })
    const serverDone = await serverPack
    assert(serverDone.ok === true && serverDone.result === '已打包', 'other end can pack in parallel')
    releaseGate({ ok: true, status: 'packaged', result: '已打包' })
    const finished = await waiting
    assert(finished.ok === true && finished.result === '已打包' && finished.reason === '已打包，尚未上传', 'package is not an upload')
    const packedView = projectDeskView(root, { dataRoot, changedFiles })
    assert(packedView.releases[0]!.result === '已打包，尚未上传', 'package is recorded (newest first)')
    assert(!packedView.releases.some((item) => item.result === '已部署'), 'nothing is marked deployed')
    const poisoned = await submitProjectDeploy(root, {
      dataRoot,
      changedFiles,
      end: 'App',
      name: 'UDTEST',
      handoff: () => ({ ok: true, status: 'succeeded', result: 'secret-host' }),
    })
    assert(poisoned.result !== '已部署' && poisoned.reason !== '已部署', 'unknown success is not a deploy')
    const finalView = projectDeskView(root, { dataRoot, changedFiles })
    assert(!JSON.stringify(finalView).includes('secret-host'), 'execution text stays out of the page')
    assert(finalView.releases.length === 5, 'busy click writes nothing; parallel other-end adds one')
    assert(finalView.releases[1]!.target === '开发', 'omitted choice stays on development (2nd newest)')
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(dataRoot, { recursive: true, force: true })
  }
}

async function testDeployTarget(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'desk-target-'))
  const dataRoot = mkdtempSync(join(tmpdir(), 'desk-target-data-'))
  try {
    junya(root)
    const changedFiles = ['40.APP/Plugins/UDTEST/src/pages/index.js']
    write(
      join(root, '06.CoreServer', 'Release Assemblies', 'Config', 'appsettings.Development.json'),
      '{ "AgileConfig": { "nodes": "http://10.1.1.1:5001" } }',
    )
    const missing = await submitProjectDeploy(root, {
      dataRoot,
      changedFiles,
      end: 'App',
      name: 'UDTEST',
      target: '正式',
      handoff: () => { throw new Error('production missing') },
    })
    assert(missing.reason === '这个项目没有生产环境', 'production requires a production environment')
    assert(projectDeskView(root, { dataRoot, changedFiles }).releases.length === 0, 'missing production writes nothing')
    const junk = await submitProjectDeploy(root, {
      dataRoot,
      changedFiles,
      end: 'App',
      name: 'UDTEST',
      target: '10.2.2.2:5001',
      handoff: () => { throw new Error('junk target') },
    })
    assert(junk.reason === '不能按这个环境部署', 'only known environments are accepted')
    assert(!JSON.stringify(junk).includes('10.2.2.2'), 'rejected target is not echoed')
    write(
      join(root, '06.CoreServer', 'Release Assemblies', 'Config', 'appsettings.Production.json'),
      '{ "AgileConfig": { "nodes": "http://10.2.2.2:5001" } }',
    )
    const prod = await submitProjectDeploy(root, {
      dataRoot,
      changedFiles,
      end: 'App',
      name: 'UDTEST',
      target: '生产',
      handoff: (release) => {
        assert(release.target === '正式', 'production switch names the formal environment')
        assert(!JSON.stringify(release).includes('10.2.2.2') && !JSON.stringify(release).includes('10.1.1.1'), 'handoff has no server address')
        return { ok: true, status: 'packaged', result: '已打包' }
      },
    })
    assert(prod.reason === '已打包到正式，尚未上传', 'production package is still local')
    const view = projectDeskView(root, { dataRoot, changedFiles })
    assert(view.releases[0]!.target === '正式', 'release records the formal environment')
    assert(view.releases[0]!.plugin === 'App UDTEST', 'release names the plugin')
    assert(view.releases[0]!.can_open === true, 'a package can be opened')
    assert(/^rel_[a-f0-9]{16}$/.test(view.releases[0]!.release_id), 'open id stays opaque')
    assert(/^\d{1,2}月\d{1,2}日 \d{2}:\d{2}$/.test(view.releases[0]!.at), 'release time is local')
    assert(view.releases[0]!.result === '已打包，尚未上传', 'result stays the package sentence')
    assert(!JSON.stringify(view.releases).includes('10.2.2.2'), 'release row hides the server')
    let opened = ''
    const shown = await openPackagedRelease(root, view.releases[0]!.release_id, {
      dataRoot,
      open: async (id) => {
        opened = id
        return { ok: true, result: '已打开', path: root }
      },
    })
    assert(shown.result === '已打开' && opened === view.releases[0]!.release_id, 'open uses the release id')
    assert(!JSON.stringify(shown).includes(root), 'open reply hides the path')
    const blocked = await openPackagedRelease(root, 'rel_' + 'a'.repeat(16), {
      dataRoot,
      open: () => { throw new Error('should not open') },
    })
    assert(blocked.result === '安装包暂时打不开', 'unknown package stays closed')
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(dataRoot, { recursive: true, force: true })
  }
}

function testPortraitDoc(): void {
  const root = mkdtempSync(join(tmpdir(), 'desk-doc-'))
  const dataRoot = mkdtempSync(join(tmpdir(), 'desk-doc-data-'))
  attachPortraitDocLifecycle()
  try {
    junya(root)
    write(
      join(root, '06.CoreServer', 'Release Assemblies', 'Config', 'appsettings.Development.json'),
      '{ "AgileConfig": { "nodes": "http://10.1.1.1:5001", "secret": "do-not-show" }, "DBS": [{ "ConnId": "MainDB", "DBType": 1, "Enabled": true, "Connection": "Server=secret-host;Database=CIMOM_TEST;Password=secret-db" }] }',
    )
    write(
      join(root, '06.CoreServer', 'Release Assemblies', 'Config', 'appsettings.Production.json'),
      '{ "AgileConfig": { "nodes": "http://10.1.1.1:5001", "secret": "do-not-show" }, "DBS": [{ "ConnId": "MainDB", "DBType": 1, "Enabled": true, "Connection": "Server=prod-host;Database=CIMOM;Password=secret-db" }] }',
    )
    write(
      join(root, '06.CoreServer', 'Release Assemblies', 'Config', 'appsettings.json'),
      '{ "DBS": [{ "ConnId": "MainDB", "DBType": 1, "Enabled": true, "Connection": "Server=secret-host;Database=CIMOM;Password=secret-db" }] }',
    )
    const first = ensurePortrait(root, { dataRoot })
    assert(first.matched && first.portrait, 'portrait is written for the workspace')
    const file = portraitDocPath(dataRoot, first.project_id)
    assert(existsSync(file), 'portrait doc stays in the project ledger')
    const meta = portraitDocMeta(root, { dataRoot })
    assert(meta.matched && meta.name === '项目画像.html' && meta.project_id === first.project_id, 'meta follows the workspace')
    const html = portraitDocHtml(root, { dataRoot })
    assert(html && html.includes('项目画像与打包部署说明'), 'doc title')
    assert(html!.includes('CI.Server.Plugins.UD.JYDZ') && html!.includes('UDTEST'), 'doc lists plugins')
    assert(html!.includes('先上 Server') || html!.includes('先 Server'), 'doc states order')
    assert(html!.includes('已打包，尚未上传'), 'doc explains local package')
    assert(html!.includes('10.1.1.1:5001') && html!.includes('CIMOM_TEST') && html!.includes('CIMOM'), 'doc shows safe env facts')
    assert(html!.includes('secret-host') && html!.includes('prod-host'), 'doc shows db hosts')
    assert(!html!.includes('secret-db') && !html!.includes('do-not-show'), 'doc hides secrets')
    assert(!html!.includes(root.replace(/\\/g, '/')) && !html!.includes('dotnet build'), 'doc hides path and build command')
    assert(readFileSync(file, 'utf8').includes('项目画像与打包部署说明'), 'ledger file matches the page')
    const view = projectDeskView(root, { dataRoot })
    assert(view.portrait_doc.available && view.portrait_doc.name === '项目画像.html', 'desk exposes the portrait doc')
    const plain = mkdtempSync(join(tmpdir(), 'desk-doc-plain-'))
    try {
      write(join(plain, 'README.md'), 'hello')
      assert(portraitDocMeta(plain, { dataRoot }).matched === false, 'plain folder has no portrait doc')
      assert(portraitDocHtml(plain, { dataRoot }) === null, 'plain folder renders nothing')
    } finally {
      rmSync(plain, { recursive: true, force: true })
    }
  } finally {
    onPortraitReady(null)
    rmSync(root, { recursive: true, force: true })
    rmSync(dataRoot, { recursive: true, force: true })
  }
}

function testSessionBoundFiles(): void {
  const root = mkdtempSync(join(tmpdir(), 'desk-session-ws-'))
  const dataRoot = mkdtempSync(join(tmpdir(), 'desk-session-data-'))
  const jobsDir = mkdtempSync(join(tmpdir(), 'desk-session-jobs-'))
  try {
    junya(root)
    const otherFiles = ['06.CoreServer/Plugins/CI.Server.Plugins.UD.JYDZ/Controllers/Other.cs']
    const mineFiles = ['40.APP/Plugins/UDTEST/src/pages/index.js']
    writeFileSync(
      join(jobsDir, 'job-other.json'),
      JSON.stringify({
        status: 'succeeded',
        workspace: root,
        dsh_session_id: 'sess-other',
        updated_at: '2026-12-07T10:00:00.000Z',
        synced_files: otherFiles,
      }),
    )
    writeFileSync(
      join(jobsDir, 'job-mine.json'),
      JSON.stringify({
        status: 'succeeded',
        workspace: root,
        dsh_session_id: 'sess-mine',
        updated_at: '2026-12-07T09:00:00.000Z',
        synced_files: mineFiles,
      }),
    )
    const mine = projectDeskView(root, { dataRoot, sessionId: 'sess-mine', jobsDir })
    assert(
      mine.deployable.length === 1 && mine.deployable[0]!.name === 'UDTEST',
      'session keeps its own files even when another session is newer',
    )
    assert(mine.deployable[0]!.reason.includes('可交给对话写码打包'), 'deployable reason still explains pack/deploy')
    const missed = projectDeskView(root, { dataRoot, sessionId: 'sess-missing', jobsDir })
    assert(missed.deployable.length === 0, 'unknown session does not fall back to other sessions')
    const any = projectDeskView(root, { dataRoot, jobsDir })
    assert(
      any.deployable.length === 1 && any.deployable[0]!.name === 'CI.Server.Plugins.UD.JYDZ',
      'no session_id still uses latest succeeded job',
    )
    // failed 但仍有删除/同步：须进可部署（旧审计误杀兼容）；纯删除 Web 也要列出
    writeFileSync(
      join(jobsDir, 'job-failed-delete.json'),
      JSON.stringify({
        status: 'failed',
        workspace: root,
        dsh_session_id: 'sess-del',
        updated_at: '2026-12-17T09:00:00.000Z',
        synced_files: [
          '06.CoreServer/Release Assemblies/Plugins/CI.Server.Plugins.UD.JYDZ.dll',
          '06.CoreServer/Plugins/CI.Server.Plugins.UD.JYDZ/Controllers/X.cs',
        ],
        deleted_files: [
          '30.Web/Plugins/CI.Web.Plugins.UD.JYDZ/src/views/EquipmentRepairReport/index.vue',
        ],
      }),
    )
    const failedDel = projectDeskView(root, { dataRoot, sessionId: 'sess-del', jobsDir })
    assert(failedDel.deployable.length >= 2, 'failed+有写码结果须列出 Server/Web: ' + failedDel.deployable.map((d) => d.name).join(','))
    assert(
      failedDel.deployable.some((d) => d.end === 'Server' && d.name === 'CI.Server.Plugins.UD.JYDZ'),
      'Release Assemblies dll 与 Controllers 须命中 Server JYDZ',
    )
    assert(
      failedDel.deployable.some((d) => d.end === 'Web' && d.name === 'JYDZ'),
      'deleted 页面须命中 Web JYDZ',
    )
    writeFileSync(
      join(jobsDir, 'job-cancelled.json'),
      JSON.stringify({
        status: 'cancelled',
        workspace: root,
        dsh_session_id: 'sess-cancel',
        updated_at: '2026-12-17T10:00:00.000Z',
        synced_files: otherFiles,
      }),
    )
    const cancelled = projectDeskView(root, { dataRoot, sessionId: 'sess-cancel', jobsDir })
    assert(cancelled.deployable.length === 0, 'cancelled 不得进可部署')
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(dataRoot, { recursive: true, force: true })
    rmSync(jobsDir, { recursive: true, force: true })
  }
}

async function testDeployPromoteAndRollback(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'desk-rollback-'))
  const dataRoot = mkdtempSync(join(tmpdir(), 'desk-rollback-data-'))
  try {
    junya(root)
    const changedFiles = ['40.APP/Plugins/UDTEST/src/pages/index.js']
    const snap = 'snap_' + 'aa'.repeat(8)
    const deployed = await submitProjectDeploy(root, {
      dataRoot,
      changedFiles,
      end: 'App',
      name: 'UDTEST',
      now: new Date('2026-12-07T01:00:00.000Z'),
      operator: '验收员A',
      handoff: () => ({ ok: true, status: 'packaged', result: '已打包' }),
      uploadDeploy: () => ({
        ok: true,
        status: 'succeeded',
        result: '已部署',
        snapshot_id: snap,
        can_rollback: true,
      }),
    })
    assert(deployed.ok === true && deployed.result === '已部署', 'upload with snapshot promotes to deployed')
    const view = projectDeskView(root, { dataRoot, changedFiles })
    assert(view.releases[0]!.result === '已部署' && view.releases[0]!.can_rollback === true, 'current deploy can rollback')
    assert(view.releases[0]!.operator === '验收员A', 'deploy row keeps operator')
    const olderSnap = 'snap_' + 'bb'.repeat(8)
    writeFileSync(
      join(dataRoot, 'projects', view.project_id, 'releases.jsonl'),
      readFileSync(join(dataRoot, 'projects', view.project_id, 'releases.jsonl'), 'utf8') +
        JSON.stringify({
          release_id: 'rel_' + 'cc'.repeat(8),
          at: '2026-12-06T01:00:00.000Z',
          ok: true,
          status: 'succeeded',
          result: '已部署',
          target: '开发',
          end: 'App',
          name: 'UDTEST',
          snapshot_id: olderSnap,
          can_rollback: true,
        }) +
        '\n',
    )
    const ranked = projectDeskView(root, { dataRoot, changedFiles })
    const rollbackRows = ranked.releases.filter((row) => row.can_rollback)
    assert(rollbackRows.length === 1, 'only one rollback button per plugin key')
    assert(rollbackRows[0]!.release_id === view.releases[0]!.release_id, 'newest deploy keeps the button')
    const fake = await submitProjectRollback(root, 'rel_' + 'cc'.repeat(8), { dataRoot })
    assert(fake.result === '不能回退', 'older deploy row cannot rollback')
    const rolled = await submitProjectRollback(root, view.releases[0]!.release_id, {
      dataRoot,
      now: new Date('2026-12-07T02:00:00.000Z'),
      operator: '验收员B',
      rollback: () => ({ ok: true, status: 'rolled_back', result: '已撤回' }),
    })
    assert(rolled.ok === true && rolled.reason === '已撤回至上一版', 'rollback appends success')
    const after = projectDeskView(root, { dataRoot, changedFiles })
    assert(after.releases[0]!.result === '已撤回至上一版', 'rollback row is newest')
    assert(after.releases[0]!.operator === '验收员B', 'rollback row keeps operator')
    const legacy = await submitProjectDeploy(root, {
      dataRoot,
      changedFiles,
      end: 'App',
      name: 'UDTEST',
      operator: '',
      handoff: () => ({ ok: true, status: 'packaged', result: '已打包' }),
    })
    assert(legacy.result === '已打包', 'legacy row packaged')
    const filled = projectDeskView(root, { dataRoot, changedFiles, operatorFill: '何波' })
    const legacyRow = filled.releases.find((row) => row.result === '已打包，尚未上传' && row.operator === '何波')
    assert(legacyRow, 'empty operator backfilled with display name')
    assert(
      filled.releases.some((row) => row.operator === '验收员A'),
      'existing operator is not overwritten',
    )
    assert(
      after.releases.some((row) => row.result === '已部署' && row.release_id === view.releases[0]!.release_id),
      'original deploy row stays',
    )
    assert(!after.releases.some((row) => row.can_rollback), 'no rollback after withdraw')
    const noSnap = await submitProjectDeploy(root, {
      dataRoot,
      changedFiles,
      end: 'App',
      name: 'UDTEST',
      handoff: () => ({ ok: true, status: 'packaged', result: '已打包' }),
      uploadDeploy: () => ({ ok: true, status: 'succeeded', result: '已部署', can_rollback: true }),
    })
    assert(noSnap.result !== '已部署', 'deploy without snapshot_id is refused')
    const soft = await submitProjectDeploy(root, {
      dataRoot,
      changedFiles,
      end: 'App',
      name: 'UDTEST',
      handoff: () => ({ ok: true, status: 'packaged', result: '已打包' }),
      uploadDeploy: () => ({ ok: false, status: 'failed', result: '部署失败', reason: '上传接口未接通' }),
    })
    assert(soft.result === '已打包' && soft.reason === '已打包，尚未上传', 'unconfigured upload keeps packaged')
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(dataRoot, { recursive: true, force: true })
  }
}

function testOperatorFromDesktopSession(): void {
  const home = mkdtempSync(join(tmpdir(), 'desk-op-home-'))
  try {
    const loginDir = join(home, 'AppData', 'Roaming', '@deepseek-ai', 'dsh-desktop', 'local-login')
    mkdirSync(loginDir, { recursive: true })
    writeFileSync(
      join(loginDir, 'session.json'),
      JSON.stringify({
        username: 'HB',
        displayName: '何波',
        expiresAt: Date.now() + 60_000,
      }),
      'utf8',
    )
    const name = resolveActiveOperator({ APPDATA: join(home, 'AppData', 'Roaming') } as NodeJS.ProcessEnv, home)
    assert(name === '何波', `operator should be display name, got ${name}`)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

async function testSchemaSentences(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'desk-schema-'))
  const dataRoot = mkdtempSync(join(tmpdir(), 'desk-schema-data-'))
  try {
    junya(root)
    const changedFiles = ['40.APP/Plugins/UDTEST/src/pages/index.js']
    const failed = await submitProjectDeploy(root, {
      dataRoot,
      changedFiles,
      end: 'App',
      name: 'UDTEST',
      operator: '验收员A',
      handoff: () => ({ ok: true, status: 'packaged', result: '已打包' }),
      uploadDeploy: () => ({
        ok: false,
        status: 'failed',
        result: '部署失败',
        reason: '数据库结构未完成',
        schema_status: '结构失败',
      }),
    })
    assert(failed.reason === '部署失败：数据库结构未完成', 'schema failure uses the fixed sentence')
    const failedView = projectDeskView(root, { dataRoot, changedFiles })
    assert(failedView.releases[0]!.result === '部署失败：数据库结构未完成', 'schema failure stays on the record')
    const snap = 'snap_' + 'd1'.repeat(8)
    const synced = await submitProjectDeploy(root, {
      dataRoot,
      changedFiles,
      end: 'App',
      name: 'UDTEST',
      operator: '验收员A',
      handoff: () => ({ ok: true, status: 'packaged', result: '已打包' }),
      uploadDeploy: () => ({
        ok: true,
        status: 'succeeded',
        result: '已部署',
        snapshot_id: snap,
        can_rollback: true,
        schema_status: '已同步',
        database: 'CIMOM_TEST',
        schema_scripts: ['V20261207_1430__accept.sql'],
        schema_can_rollback: true,
      }),
    })
    assert(synced.reason === '已部署，数据库已同步', 'synced deploy sentence')
    const view = projectDeskView(root, { dataRoot, changedFiles })
    assert(view.releases[0]!.result === '已部署，数据库已同步', 'record shows schema synced')
    const ledger = readFileSync(join(dataRoot, 'projects', view.project_id, 'releases.jsonl'), 'utf8')
    assert(ledger.includes('CIMOM_TEST') && !ledger.includes('Password') && !ledger.includes('Server='), 'ledger keeps the database name only')
    const confirm = await submitProjectRollback(root, view.releases[0]!.release_id, {
      dataRoot,
      operator: '验收员A',
      rollback: () => ({ ok: false, status: 'failed', result: '不能回退', reason: '删除表或字段需要再次确认' }),
    })
    assert(confirm.reason === '删除表或字段需要再次确认', 'drop confirm is returned to the page')
    const still = projectDeskView(root, { dataRoot, changedFiles })
    assert(still.releases[0]!.result === '已部署，数据库已同步', 'confirm does not write a rollback row')
    const rolled = await submitProjectRollback(root, view.releases[0]!.release_id, {
      dataRoot,
      operator: '验收员B',
      rollback: () => ({ ok: true, status: 'rolled_back', result: '已撤回', schema_status: '结构已回退' }),
    })
    assert(rolled.reason === '已撤回，数据库已回退', 'schema rollback sentence')
    const after = projectDeskView(root, { dataRoot, changedFiles })
    assert(after.releases[0]!.result === '已撤回，数据库已回退', 'rollback record includes schema')
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(dataRoot, { recursive: true, force: true })
  }
}

async function main(): Promise<void> {
  assert(DEPLOY_PERMISSION_POLICY === 'unrestricted', 'P1 keeps deploy/rollback unrestricted')
  testOperatorFromDesktopSession()
  testJunyaPortrait()
  testPartialAndNone()
  testRefreshKeepsReleases()
  testIsolation()
  testRejectsAndSkipsLinks()
  testDeskView()
  testSessionBoundFiles()
  await testDeployHandoff()
  await testDeployTarget()
  await testDeployPromoteAndRollback()
  await testSchemaSentences()
  testPortraitDoc()
  console.log('[agent-context project desk] ok')
}

main()
