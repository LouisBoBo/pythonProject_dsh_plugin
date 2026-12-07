import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openProjectRelease, packageProjectRelease, spawnSpec, type PackRun } from './projectRelease.js'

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
  } finally {
    rmSync(workspace, { recursive: true, force: true })
    rmSync(dataRoot, { recursive: true, force: true })
  }
  console.log('[cursor-chat project release] ok')
}

void main()
