import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createProductionRestoreAdapter,
  createProductionUploadAdapter,
  probeProductionUploadConfig,
  readSysDeployProductionConfig,
} from './projectReleaseProduction.js'

async function run(): Promise<void> {
  const empty = readSysDeployProductionConfig('')
  assert.equal(empty.baseUrl, '')

  const parsed = readSysDeployProductionConfig(`
project_release:
  production:
    sys_deploy_base_url: "http://127.0.0.1:6684"
    sys_deploy_artifact_url: "http://175.178.238.31/dsh-plugins/sys-deploy/CI.Server.Plugins.Sys.Deploy.dll"
`)
  assert.equal(parsed.baseUrl, 'http://127.0.0.1:6684')
  assert.match(parsed.artifactUrl, /sys-deploy/)

  const probe = probeProductionUploadConfig(parsed.baseUrl ? `sys_deploy_base_url: ${parsed.baseUrl}\n` : '')
  assert.equal(probe.api_implemented, true)

  const noCfg = createProductionUploadAdapter({
    config: { baseUrl: '', artifactUrl: '', pollIntervalMs: 10, pollTimeoutMs: 100 },
  })
  const root = mkdtempSync(join(tmpdir(), 'pr-prod-'))
  try {
    const snap = join(root, 'snapshot')
    mkdirSync(snap, { recursive: true })
    writeFileSync(join(root, 'CI.Server.Plugins.X.dll'), 'dll')
    const off = await noCfg({
      release_id: 'rel_' + 'ab'.repeat(8),
      end: 'Server',
      name: 'CI.Server.Plugins.X',
      target: '正式',
      artifactDir: root,
      snapshotDir: snap,
    })
    assert.equal(off.configured, false)

    const appAdapter = createProductionUploadAdapter({
      config: {
        baseUrl: 'http://127.0.0.1:6684',
        artifactUrl: 'http://x/a.dll',
        pollIntervalMs: 10,
        pollTimeoutMs: 100,
      },
    })
    const app = await appAdapter({
      release_id: 'rel_' + 'cd'.repeat(8),
      end: 'App',
      name: 'Demo',
      target: '正式',
      artifactDir: root,
      snapshotDir: snap,
    })
    assert.equal(app.configured, true)
    assert.equal(app.configured && !app.ok, true)
    if (app.configured && !app.ok) assert.match(app.reason || '', /App/)

    let progress = 0
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.includes('GetHomeInfo')) {
        return new Response(JSON.stringify({ Success: true }), { status: 200 })
      }
      if (url.includes('GetServerList')) {
        return new Response(
          JSON.stringify({
            Success: true,
            Datas: [
              {
                CID: 's1',
                CSERVER_NAME: '本地联调',
                AvailabilityStatus: 'Online',
                CIS_ENABLED: 'Y',
                CREGISTER_STATUS: 'Approved',
              },
            ],
          }),
          { status: 200 },
        )
      }
      if (url.includes('GetTargetList') || url.includes('GetTargetBoundPackages')) {
        return new Response(
          JSON.stringify({
            Success: true,
            Datas: [
              {
                CID: 't1',
                CTARGET_NAME: '本机服务',
                CTARGET_TYPE: 'Service',
                CIS_ENABLED: 'Y',
                CIS_AUTO_DEPLOY: 'Y',
                CCONFIG_JSON: JSON.stringify({ serviceDir: root }),
              },
            ],
          }),
          { status: 200 },
        )
      }
      if (url.includes('AddBind')) {
        return new Response(JSON.stringify({ Success: true }), { status: 200 })
      }
      if (url.includes('GetPackageList')) {
        return new Response(JSON.stringify({ Success: true, Datas: [] }), { status: 200 })
      }
      if (url.includes('UploadPackage')) {
        return new Response(
          JSON.stringify({
            Success: true,
            Datas: { CID: 7, AutoTaskId: 55, AutoTaskNo: 'DEP55' },
          }),
          { status: 200 },
        )
      }
      if (url.includes('GetTaskProgress')) {
        progress += 1
        return new Response(
          JSON.stringify({ Success: true, Datas: { CTASK_STATUS: 'Success' } }),
          { status: 200 },
        )
      }
      if (url.includes('RollbackTask')) {
        return new Response(JSON.stringify({ Success: true }), { status: 200 })
      }
      return new Response(JSON.stringify({ Success: false }), { status: 404 })
    }

    const upload = createProductionUploadAdapter({
      fetchImpl,
      config: {
        baseUrl: 'http://127.0.0.1:6684',
        artifactUrl: 'http://x/a.dll',
        pollIntervalMs: 5,
        pollTimeoutMs: 2000,
      },
    })
    const done = await upload({
      release_id: 'rel_' + 'ef'.repeat(8),
      end: 'Server',
      name: 'CI.Server.Plugins.X',
      target: '正式',
      artifactDir: root,
      snapshotDir: snap,
    })
    assert.equal(done.configured, true)
    assert.equal(done.configured && done.ok, true)
    assert.equal(existsSync(join(snap, 'sys-deploy.json')), true)
    const meta = JSON.parse(readFileSync(join(snap, 'sys-deploy.json'), 'utf8')) as { task_id: number }
    assert.equal(meta.task_id, 55)

    // 回退：mock 进度直接 RolledBack
    const fetchRollback: typeof fetch = async (input) => {
      const url = String(input)
      if (url.includes('RollbackTask')) {
        return new Response(JSON.stringify({ Success: true }), { status: 200 })
      }
      if (url.includes('GetTaskProgress')) {
        return new Response(
          JSON.stringify({ Success: true, Datas: { CTASK_STATUS: 'RolledBack' } }),
          { status: 200 },
        )
      }
      return new Response('{}', { status: 200 })
    }
    const restore = createProductionRestoreAdapter({
      fetchImpl: fetchRollback,
      config: {
        baseUrl: 'http://127.0.0.1:6684',
        artifactUrl: 'http://x/a.dll',
        pollIntervalMs: 5,
        pollTimeoutMs: 2000,
      },
    })
    const rolled = await restore({
      release_id: 'rel_x',
      snapshot_id: 'snap_x',
      end: 'Server',
      name: 'CI.Server.Plugins.X',
      target: '正式',
      snapshotDir: snap,
      meta: {
        snapshot_id: 'snap_x',
        release_id: 'rel_x',
        end: 'Server',
        name: 'CI.Server.Plugins.X',
        target: '正式',
        created_at: new Date().toISOString(),
        restorable: true,
        entries: [{ path: 'sys-deploy.json', bytes: 1, sha256: 'a' }],
      },
    })
    assert.equal(rolled.ok, true)

    console.log('[projectReleaseProduction] ok')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

run().catch((err) => {
  console.error(err)
  process.exit(1)
})
