import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  deployProjectRelease,
  openProjectRelease,
  packageProjectRelease,
  rollbackProjectRelease,
  spawnSpec,
  type PackRun,
} from './projectRelease.js'

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(msg)
}

async function main(): Promise<void> {
  const workspace = mkdtempSync(join(tmpdir(), 'pack-ws-'))
  const dataRoot = mkdtempSync(join(tmpdir(), 'pack-out-'))
  const idServer = 'rel_' + '11'.repeat(8)
  const idWeb = 'rel_' + '22'.repeat(8)
  const idApp = 'rel_' + '33'.repeat(8)
  const idBad = 'rel_' + '44'.repeat(8)
  try {
    const serverDir = join(workspace, '06.CoreServer', 'Plugins', 'Demo')
    mkdirSync(serverDir, { recursive: true })
    writeFileSync(join(serverDir, 'Demo.csproj'), '<Project />')
    writeFileSync(join(serverDir, 'A.cs'), 'class A {}')
    let calls = 0
    const run: PackRun = async (command, args, cwd) => {
      calls += 1
      assert(command === 'dotnet', 'server uses dotnet')
      assert(args[0] === 'build' && args[1] === 'Demo.csproj' && args[2] === '-c' && args[3] === 'Release', 'server build args')
      assert(!args.join(' ').includes('http'), 'build has no upload address')
      const output = args[4] || ''
      assert(output.startsWith('-p:OutputPath='), 'output is redirected')
      const dir = output.slice('-p:OutputPath='.length)
      assert(!dir.startsWith(workspace), 'dll does not land in the workspace')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'Demo.dll'), 'dll')
      assert(cwd === serverDir, 'build stays in the plugin')
      return 0
    }
    const packed = await packageProjectRelease({
      release_id: idServer,
      workspace,
      end: 'Server',
      name: 'Demo',
      files: ['06.CoreServer/Plugins/Demo/A.cs'],
      command: 'curl http://192.168.1.13/upload',
    }, { dataRoot, run })
    assert(packed.ok === true && packed.result === '已打包', 'server package is local')
    assert(calls === 1, 'build runs once')
    const reply = JSON.stringify(packed)
    assert(!reply.includes('192.168') && !reply.includes('curl') && !reply.includes(workspace), 'reply hides the server and the path')
    assert(readFileSync(join(dataRoot, 'project-releases', idServer, 'Demo.dll'), 'utf8') === 'dll', 'dll is kept locally')

    const webDir = join(workspace, '30.Web', 'Plugins', 'WebDemo')
    mkdirSync(webDir, { recursive: true })
    const webRun: PackRun = async (command, args, cwd) => {
      assert(command.startsWith('npm') && args.join(' ') === 'run build', 'web uses npm run build')
      mkdirSync(join(cwd, 'dist'), { recursive: true })
      writeFileSync(join(cwd, 'dist', 'index.html'), 'page')
      return 0
    }
    const web = await packageProjectRelease({
      release_id: idWeb,
      workspace,
      end: 'Web',
      name: 'WebDemo',
      files: ['30.Web/Plugins/WebDemo/src/main.js'],
    }, { dataRoot, run: webRun })
    assert(web.result === '已打包', 'web package is local')
    assert(readFileSync(join(dataRoot, 'project-releases', idWeb, 'dist', 'index.html'), 'utf8') === 'page', 'dist is copied out')

    const jydzDir = join(workspace, '30.Web', 'Plugins', 'CI.Web.Plugins.UD.JYDZ')
    mkdirSync(jydzDir, { recursive: true })
    const idJydz = 'rel_' + '66'.repeat(8)
    const jydz = await packageProjectRelease({
      release_id: idJydz,
      workspace,
      end: 'Web',
      name: 'JYDZ',
      files: ['30.Web/Plugins/CI.Web.Plugins.UD.JYDZ/src/views/a.vue'],
    }, {
      dataRoot,
      run: async (_command, _args, cwd) => {
        mkdirSync(join(cwd, 'dist'), { recursive: true })
        writeFileSync(join(cwd, 'dist', 'index.html'), 'jydz')
        return 0
      },
    })
    assert(jydz.result === '已打包', 'web subapp name may differ from folder name')
    assert(readFileSync(join(dataRoot, 'project-releases', idJydz, 'dist', 'index.html'), 'utf8') === 'jydz', 'jydz dist kept')

    const appDir = join(workspace, '40.APP', 'Plugins', 'UDTEST')
    mkdirSync(appDir, { recursive: true })
    const appRun: PackRun = async (_command, _args, cwd) => {
      writeFileSync(join(cwd, 'dist@UDTEST.zip'), 'zip')
      return 0
    }
    const app = await packageProjectRelease({
      release_id: idApp,
      workspace,
      end: 'App',
      name: 'UDTEST',
      files: ['40.APP/Plugins/UDTEST/src/pages/index.js'],
    }, { dataRoot, run: appRun })
    assert(app.result === '已打包', 'app zip is local')
    assert(readFileSync(join(dataRoot, 'project-releases', idApp, 'dist@UDTEST.zip'), 'utf8') === 'zip', 'zip is copied out')

    let refusedRuns = 0
    const refused = await packageProjectRelease({
      release_id: idBad,
      workspace,
      end: 'App',
      name: 'UDTEST',
      files: ['../outside.js'],
      command: 'rm -rf /',
    }, { dataRoot, run: async () => { refusedRuns += 1; return 0 } })
    assert(refused.result === '不能部署' && refusedRuns === 0, 'bad files are not built')
    assert(!JSON.stringify(refused).includes('rm'), 'refusal echoes nothing')

    const loose = await packageProjectRelease({
      release_id: 'rel_server',
      workspace,
      end: 'Server',
      name: 'Demo',
      files: ['06.CoreServer/Plugins/Demo/A.cs'],
    }, { dataRoot, run: async () => 0 })
    assert(loose.result === '不能部署', 'loose release_id is refused')

    let nameMismatchRuns = 0
    const nameMismatch = await packageProjectRelease({
      release_id: 'rel_' + '55'.repeat(8),
      workspace,
      end: 'Server',
      name: 'Other',
      files: ['06.CoreServer/Plugins/Demo/A.cs'],
    }, { dataRoot, run: async () => { nameMismatchRuns += 1; return 0 } })
    assert(nameMismatch.result === '不能部署' && nameMismatchRuns === 0, 'name must match plugin folder')

    // Release Assemblies 产物 + 源码混列、或仅有 dll：须能钉到 Plugins/{name} 并打包，不得「不能部署」
    const idReleaseMix = 'rel_' + '77'.repeat(8)
    let releaseMixCalls = 0
    const releaseMix = await packageProjectRelease(
      {
        release_id: idReleaseMix,
        workspace,
        end: 'Server',
        name: 'Demo',
        files: [
          '06.CoreServer/Release Assemblies/Plugins/Demo.dll',
          '06.CoreServer/Release Assemblies/Plugins/Demo.pdb',
          '06.CoreServer/Plugins/Demo/A.cs',
        ],
      },
      {
        dataRoot,
        run: async (command, args, cwd) => {
          releaseMixCalls += 1
          assert(command === 'dotnet', 'mixed release still builds with dotnet')
          assert(cwd === serverDir, 'mixed release builds in Plugins/Demo')
          const output = String(args[4] || '')
          const dir = output.slice('-p:OutputPath='.length)
          mkdirSync(dir, { recursive: true })
          writeFileSync(join(dir, 'Demo.dll'), 'dll-mix')
          return 0
        },
      },
    )
    assert(releaseMix.result === '已打包', 'mixed Release Assemblies + Plugins must pack: ' + releaseMix.result)
    assert(releaseMixCalls === 1, 'mixed release builds once')

    const idReleaseOnly = 'rel_' + '88'.repeat(8)
    let releaseOnlyCalls = 0
    const releaseOnly = await packageProjectRelease(
      {
        release_id: idReleaseOnly,
        workspace,
        end: 'Server',
        name: 'Demo',
        files: [
          '06.CoreServer/Release Assemblies/Plugins/Demo.dll',
          '06.CoreServer/Release Assemblies/Plugins/Demo.pdb',
        ],
      },
      {
        dataRoot,
        run: async (_command, args, cwd) => {
          releaseOnlyCalls += 1
          assert(cwd === serverDir, 'dll-only maps to Plugins/Demo')
          const output = String(args[4] || '')
          const dir = output.slice('-p:OutputPath='.length)
          mkdirSync(dir, { recursive: true })
          writeFileSync(join(dir, 'Demo.dll'), 'dll-only')
          return 0
        },
      },
    )
    assert(releaseOnly.result === '已打包', 'Release Assemblies only must pack: ' + releaseOnly.result)
    assert(releaseOnlyCalls === 1, 'dll-only builds once')

    // 恶意/穿越 stem（如 ..dll）不得映射到 Plugins 以外并触发构建
    let traversalCalls = 0
    const traversal = await packageProjectRelease(
      {
        release_id: 'rel_' + '99'.repeat(8),
        workspace,
        end: 'Server',
        name: 'Demo',
        files: ['06.CoreServer/Release Assemblies/Plugins/..dll'],
      },
      {
        dataRoot,
        run: async () => {
          traversalCalls += 1
          return 0
        },
      },
    )
    assert(traversal.result === '不能部署', 'path-traversal stem must refuse')
    assert(traversalCalls === 0, 'path-traversal stem must not run build')

    const packId = 'rel_' + 'ab'.repeat(8)
    mkdirSync(join(dataRoot, 'project-releases', packId), { recursive: true })
    writeFileSync(join(dataRoot, 'project-releases', packId, 'dist.zip'), 'zip')
    let openedDir = ''
    const opened = await openProjectRelease({ release_id: packId }, {
      dataRoot,
      open: (dir) => { openedDir = dir },
    })
    assert(opened.result === '已打开', 'package folder opens')
    assert(openedDir.endsWith(packId), 'open stays on that release')
    assert(!JSON.stringify(opened).includes(dataRoot), 'open reply hides the folder')
    const outside = await openProjectRelease({ release_id: '../' + packId }, { dataRoot, open: () => { throw new Error('no') } })
    assert(outside.result === '安装包暂时打不开', 'release id cannot leave the folder')
    const emptyId = 'rel_' + 'cd'.repeat(8)
    mkdirSync(join(dataRoot, 'project-releases', emptyId), { recursive: true })
    const empty = await openProjectRelease({ release_id: emptyId }, { dataRoot, open: () => { throw new Error('empty') } })
    assert(empty.result === '安装包暂时打不开', 'empty folder is not a package')
    if (process.platform === 'win32') {
      const spec = spawnSpec('npm.cmd', ['run', 'build'])
      assert(spec.file === 'cmd.exe', 'windows npm goes through cmd')
      assert(spec.args[3] === 'npm run build', 'build command stays fixed')
      assert(!spec.args.join(' ').includes('UDTEST'), 'command does not take the plugin name')
    }

    const notUp = await deployProjectRelease(
      { release_id: idServer, end: 'Server', name: 'Demo', target: '开发' },
      { dataRoot },
    )
    assert(notUp.result === '已打包' && notUp.can_rollback === false, 'default deploy stays packaged')
    assert(notUp.result !== '已部署', 'unconfigured upload never claims deployed')

    const live = join(dataRoot, 'project-releases', idServer, 'snapshot')
    mkdirSync(live, { recursive: true })
    writeFileSync(join(live, 'Demo.dll'), 'old-dll')
    const up = await deployProjectRelease(
      { release_id: idServer, end: 'Server', name: 'Demo', target: '开发' },
      {
        dataRoot,
        upload: async ({ snapshotDir }) => {
          mkdirSync(join(snapshotDir, 'nested'), { recursive: true })
          writeFileSync(join(snapshotDir, 'Demo.dll'), 'old-dll')
          writeFileSync(join(snapshotDir, 'nested', 'a.txt'), 'nested')
          return { configured: true, ok: true }
        },
      },
    )
    assert(up.result === '已部署' && up.can_rollback === true && /^snap_[a-f0-9]{16}$/.test(String(up.snapshot_id || '')), 'configured deploy needs snapshot')
    const refusedRb = await rollbackProjectRelease(
      {
        release_id: idServer,
        snapshot_id: up.snapshot_id,
        end: 'Server',
        name: 'Demo',
        target: '开发',
      },
      { dataRoot },
    )
    assert(refusedRb.result === '不能回退', 'no restore adapter cannot rollback')
    let mismatchedRestoreCalls = 0
    const rb = await rollbackProjectRelease(
      {
        release_id: idServer,
        snapshot_id: up.snapshot_id,
        end: 'Web',
        name: 'Demo',
        target: '开发',
      },
      {
        dataRoot,
        restore: async () => {
          mismatchedRestoreCalls += 1
          return { ok: true }
        },
      },
    )
    assert(rb.result === '不能回退' && mismatchedRestoreCalls === 0, 'end mismatch cannot restore')
    let restoreCalls = 0
    const okRb = await rollbackProjectRelease(
      {
        release_id: idServer,
        snapshot_id: up.snapshot_id,
        end: 'Server',
        name: 'Demo',
        target: '开发',
      },
      {
        dataRoot,
        restore: async () => {
          restoreCalls += 1
          return { ok: true }
        },
      },
    )
    assert(okRb.result === '已撤回' && restoreCalls === 1, 'matching snapshot can restore')
    const again = await rollbackProjectRelease(
      {
        release_id: idServer,
        snapshot_id: up.snapshot_id,
        end: 'Server',
        name: 'Demo',
        target: '开发',
      },
      {
        dataRoot,
        restore: async () => ({ ok: true }),
      },
    )
    assert(again.result === '不能回退', 'snapshot becomes non-restorable after success')

    const keepSnap = async ({ snapshotDir }: { snapshotDir: string }) => {
      mkdirSync(join(snapshotDir, 'nested'), { recursive: true })
      writeFileSync(join(snapshotDir, 'Demo.dll'), 'v')
      writeFileSync(join(snapshotDir, 'nested', 'a.txt'), 'n')
      return { configured: true as const, ok: true }
    }
    const idOld = 'rel_' + '11'.repeat(8)
    const idNew = 'rel_' + '22'.repeat(8)
    const idOther = 'rel_' + '33'.repeat(8)
    for (const id of [idOld, idNew, idOther]) {
      mkdirSync(join(dataRoot, 'project-releases', id), { recursive: true })
      writeFileSync(join(dataRoot, 'project-releases', id, 'keep.dll'), 'pkg')
    }
    const oldDeploy = await deployProjectRelease(
      { release_id: idOld, end: 'Server', name: 'Demo', target: '开发' },
      { dataRoot, upload: keepSnap },
    )
    assert(oldDeploy.can_rollback === true, 'first snapshot restorable')
    const other = await deployProjectRelease(
      { release_id: idOther, end: 'Web', name: 'Other', target: '开发' },
      { dataRoot, upload: keepSnap },
    )
    assert(other.can_rollback === true, 'other plugin snapshot restorable')
    const newer = await deployProjectRelease(
      { release_id: idNew, end: 'Server', name: 'Demo', target: '开发' },
      { dataRoot, upload: keepSnap },
    )
    assert(newer.result === '已部署' && newer.can_rollback === true, 'second deploy keeps its snapshot')
    assert(!existsSync(join(dataRoot, 'project-releases', idOld, 'snapshot')), 'old snapshot dir removed after newer backup')
    assert(existsSync(join(dataRoot, 'project-releases', idOld, 'keep.dll')), 'old package is kept')
    const oldMeta = JSON.parse(readFileSync(join(dataRoot, 'project-releases', idOld, 'snapshot.json'), 'utf8')) as { restorable?: boolean }
    assert(oldMeta.restorable === false, 'old snapshot marked not restorable')
    assert(existsSync(join(dataRoot, 'project-releases', idOther, 'snapshot')), 'other key snapshot stays')
    const newMeta = JSON.parse(readFileSync(join(dataRoot, 'project-releases', idNew, 'snapshot.json'), 'utf8')) as {
      depth?: string
      entries?: Array<{ path: string }>
    }
    assert(newMeta.depth === 'tree', 'new snapshot records the whole tree')
    assert(newMeta.entries?.some((row) => row.path === 'nested/a.txt'), 'nested file is in the manifest')
    writeFileSync(join(dataRoot, 'project-releases', idNew, 'snapshot', 'nested', 'a.txt'), 'tampered')
    const tampered = await rollbackProjectRelease(
      {
        release_id: idNew,
        snapshot_id: newer.snapshot_id,
        end: 'Server',
        name: 'Demo',
        target: '开发',
      },
      { dataRoot, restore: async () => ({ ok: true }) },
    )
    assert(tampered.result === '不能回退' && tampered.reason === '备份校验失败', 'tree mismatch blocks rollback')
  } finally {
    rmSync(workspace, { recursive: true, force: true })
    rmSync(dataRoot, { recursive: true, force: true })
  }
  console.log('[cursor-chat project release] ok')
}

void main()
