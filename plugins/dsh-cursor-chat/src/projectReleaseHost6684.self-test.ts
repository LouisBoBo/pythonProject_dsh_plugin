import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deployProjectRelease, rollbackProjectRelease } from './projectRelease.js'
import { create6684RestoreAdapter, create6684UploadAdapter } from './projectReleaseHost6684.js'
import { resolveServerHost, resolveWebLiveDir } from './projectReleaseHostResolve.js'

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(msg)
}

async function main(): Promise<void> {
  const workspace = mkdtempSync(join(tmpdir(), 'ws-host-'))
  const dataRoot = mkdtempSync(join(tmpdir(), 'ws-host-data-'))
  const machine = mkdtempSync(join(tmpdir(), 'ws-machine-'))
  try {
    const serverHome = join(machine, 'backend-7777')
    const pluginsDir = join(serverHome, 'Plugins')
    const webRoot = join(machine, 'CIWeb', 'subapp')
    const webLive = join(webRoot, 'CI.Web.Plugins.DEMO')
    mkdirSync(join(serverHome, 'Config'), { recursive: true })
    mkdirSync(pluginsDir, { recursive: true })
    mkdirSync(webLive, { recursive: true })
    writeFileSync(
      join(serverHome, 'Config', 'service.info.json'),
      JSON.stringify({ ServiceName: 'CI.Server', Port: '7777' }),
    )
    writeFileSync(join(serverHome, 'restart-7777.ps1'), '# mock\n')
    writeFileSync(join(pluginsDir, 'CI.Server.Plugins.UD.DEMO.dll'), 'dll-v0')
    writeFileSync(join(webLive, 'index.html'), 'web-v0')

    // 工作区指针：不写死端口，只指后端目录
    mkdirSync(join(workspace, '30.Web', 'Plugins', 'CI.Web.Plugins.UD.DEMO'), { recursive: true })
    writeFileSync(join(workspace, '.ci-server-home'), `${serverHome}\n`)
    writeFileSync(join(workspace, '.ci-web-home'), `${join(machine, 'CIWeb')}\n`)

    const resolved = resolveServerHost(workspace)
    assert(resolved.port === '7777', 'port from service.info')
    assert(resolved.pluginsDir === pluginsDir, 'plugins from server home')
    assert(resolved.restartScript && resolved.restartScript.endsWith('restart-7777.ps1'), 'restart by port')

    const web = resolveWebLiveDir(workspace, 'DEMO', '7777')
    assert(web.liveDir === webLive || web.liveDir.endsWith('CI.Web.Plugins.DEMO'), 'web unique suffix match')

    let stops = 0
    let starts = 0
    const upload = create6684UploadAdapter({
      stopBeforeCopy: async () => {
        stops += 1
        return { ok: true }
      },
      restart: async () => {
        starts += 1
        return { ok: true }
      },
      // 自检不启真端口；探活失败用例另测
      probeAfterDeploy: async () => ({ ok: true }),
    })
    const restore = create6684RestoreAdapter({
      stopBeforeCopy: async () => ({ ok: true }),
      restart: async () => ({ ok: true }),
    })

    // 探活失败 → 不得已部署
    const idProbe = 'rel_' + 'e5'.repeat(8)
    mkdirSync(join(dataRoot, 'project-releases', idProbe), { recursive: true })
    writeFileSync(join(dataRoot, 'project-releases', idProbe, 'CI.Server.Plugins.UD.DEMO.dll'), 'dll-probe')
    const probeFail = await deployProjectRelease(
      {
        release_id: idProbe,
        end: 'Server',
        name: 'CI.Server.Plugins.UD.DEMO',
        target: '开发',
        workspace,
      },
      {
        dataRoot,
        upload: create6684UploadAdapter({
          stopBeforeCopy: async () => ({ ok: true }),
          restart: async () => ({ ok: true }),
          probeAfterDeploy: async () => ({ ok: false, reason: '探活失败(自检)' }),
        }),
      },
    )
    assert(probeFail.result === '部署失败', 'probe fail must not deploy')
    assert(String(probeFail.reason || '').includes('探活'), 'probe fail reason')

    const idServer = 'rel_' + 'c3'.repeat(8)
    mkdirSync(join(dataRoot, 'project-releases', idServer), { recursive: true })
    writeFileSync(join(dataRoot, 'project-releases', idServer, 'CI.Server.Plugins.UD.DEMO.dll'), 'dll-v1')
    const upServer = await deployProjectRelease(
      {
        release_id: idServer,
        end: 'Server',
        name: 'CI.Server.Plugins.UD.DEMO',
        target: '开发',
        workspace,
      },
      { dataRoot, upload },
    )
    assert(upServer.result === '已部署', 'server deploy via workspace host')
    assert(readFileSync(join(pluginsDir, 'CI.Server.Plugins.UD.DEMO.dll'), 'utf8') === 'dll-v1', 'dll updated')
    assert(stops >= 1 && starts >= 1, 'stop/start used resolved port host')

    const idWeb = 'rel_' + 'd4'.repeat(8)
    mkdirSync(join(dataRoot, 'project-releases', idWeb, 'dist'), { recursive: true })
    writeFileSync(join(dataRoot, 'project-releases', idWeb, 'dist', 'index.html'), 'web-v1')
    const upWeb = await deployProjectRelease(
      { release_id: idWeb, end: 'Web', name: 'DEMO', target: '开发', workspace },
      { dataRoot, upload },
    )
    assert(upWeb.result === '已部署', 'web deploy')
    assert(readFileSync(join(webLive, 'index.html'), 'utf8') === 'web-v1', 'web live updated')

    const noWs = await deployProjectRelease(
      { release_id: idWeb, end: 'Web', name: 'DEMO', target: '开发' },
      { dataRoot, upload },
    )
    assert(noWs.result === '部署失败', 'refuse without workspace')

    const rb = await rollbackProjectRelease(
      {
        release_id: idWeb,
        snapshot_id: upWeb.snapshot_id,
        end: 'Web',
        name: 'DEMO',
        target: '开发',
        workspace,
      },
      { dataRoot, restore },
    )
    assert(rb.result === '已撤回', 'web rollback')
    assert(readFileSync(join(webLive, 'index.html'), 'utf8') === 'web-v0', 'web restored')

    const workspaceB = mkdtempSync(join(tmpdir(), 'ws-host-b-'))
    const machineB = mkdtempSync(join(tmpdir(), 'ws-machine-b-'))
    try {
      const serverHomeB = join(machineB, 'backend-8888')
      mkdirSync(join(serverHomeB, 'Plugins'), { recursive: true })
      mkdirSync(join(serverHomeB, 'Config'), { recursive: true })
      writeFileSync(join(serverHomeB, 'Config', 'service.info.json'), JSON.stringify({ Port: '8888' }))
      writeFileSync(join(workspaceB, '.ci-server-home'), `${serverHomeB}\n`)
      const hostB = resolveServerHost(workspaceB)
      assert(hostB.port === '8888', 'second project port')
      assert(hostB.pluginsDir !== pluginsDir, 'second project does not share Plugins')
    } finally {
      rmSync(workspaceB, { recursive: true, force: true })
      rmSync(machineB, { recursive: true, force: true })
    }
  } finally {
    rmSync(workspace, { recursive: true, force: true })
    rmSync(dataRoot, { recursive: true, force: true })
    rmSync(machine, { recursive: true, force: true })
  }
  console.log('[cursor-chat workspace host resolve] ok')
}

void main()
