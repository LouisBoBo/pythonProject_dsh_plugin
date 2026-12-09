import assert from 'node:assert/strict'
import {
  nextPackageVersion,
  unwrapSysDeployBody,
  uploadPackageAndWait,
  ensureSysDeployLoaded,
  ensurePackageAutoBind,
  pickDeployTargetForBind,
} from './sysDeployClient.js'

assert.equal(
  pickDeployTargetForBind(
    [
      {
        CID: 'a',
        CTARGET_TYPE: 'Web',
        CIS_ENABLED: 'Y',
        CCONFIG_JSON: JSON.stringify({ webRootPath: 'Z:\\dsh-no-such-web-a\\subapp' }),
      },
      {
        CID: 'b',
        CTARGET_TYPE: 'Web',
        CIS_ENABLED: 'Y',
        CCONFIG_JSON: JSON.stringify({ webRootPath: 'Z:\\dsh-no-such-web-b\\subapp' }),
      },
    ],
    'Web',
  ).ok,
  false,
)
const pickedByPath = pickDeployTargetForBind(
  [
    {
      CID: 'a',
      CTARGET_TYPE: 'Web',
      CIS_ENABLED: 'Y',
      CCONFIG_JSON: JSON.stringify({ webRootPath: 'Z:\\dsh-no-such-web-a\\subapp' }),
    },
    {
      CID: 'b',
      CTARGET_TYPE: 'Web',
      CIS_ENABLED: 'Y',
      CCONFIG_JSON: JSON.stringify({ webRootPath: 'Z:\\dsh-no-such-web-b\\subapp' }),
    },
  ],
  'Web',
  { preferredTargetPath: 'Z:\\dsh-no-such-web-a\\subapp' },
)
assert.equal(pickedByPath.ok, true)
if (pickedByPath.ok) assert.equal(pickedByPath.targetId, 'a')

assert.equal(
  unwrapSysDeployBody({ code: 200, data: { Success: true, Content: 'ok', Datas: { CID: 1 } } }).Success,
  true,
)
assert.equal(unwrapSysDeployBody({ Success: true, Datas: { CID: 2 } }).Datas.CID, 2)
assert.equal(unwrapSysDeployBody({ data: { Success: false, Content: '文件为空' } }).Content, '文件为空')
assert.equal(nextPackageVersion([]), 1)
assert.equal(nextPackageVersion(['1', '3', '2']), 4)
assert.equal(nextPackageVersion(['x', '9']), 10)

async function run(): Promise<void> {
  const calls: string[] = []
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input)
    calls.push(`${init?.method || 'GET'} ${url}`)
    if (url.includes('GetPackageList')) {
      return new Response(JSON.stringify({ Success: true, Datas: [{ CPACKAGE_NAME: 'P', CPACKAGE_VERSION: '2' }] }), {
        status: 200,
      })
    }
    if (url.includes('UploadPackage')) {
      return new Response(
        JSON.stringify({
          Success: true,
          Content: '上传成功，已自动创建部署任务',
          Datas: { CID: 99, AutoTaskId: 1001, AutoTaskNo: 'DEP1' },
        }),
        { status: 200 },
      )
    }
    if (url.includes('GetTaskProgress')) {
      return new Response(
        JSON.stringify({ Success: true, Datas: { CTASK_STATUS: 'Success', Task: { CTASK_STATUS: 'Success' } } }),
        { status: 200 },
      )
    }
    if (url.includes('GetHomeInfo')) {
      return new Response(JSON.stringify({ Success: true }), { status: 200 })
    }
    if (url.includes('Heartbeat/Execute')) {
      return new Response(JSON.stringify({ Success: true, Content: '心跳更新成功' }), { status: 200 })
    }
    if (url.includes('Server/GetServerList')) {
      return new Response(
        JSON.stringify({
          Success: true,
          Datas: [{ CSERVER_NAME: 'local', CIS_ENABLED: 'Y', CREGISTER_STATUS: 'Approved', AvailabilityStatus: 'Online' }],
        }),
        { status: 200 },
      )
    }
    if (url.includes('GetPackageBoundTargets')) {
      return new Response(
        JSON.stringify({
          Success: true,
          Datas: [
            {
              CPACKAGE_NAME: 'P',
              CPACKAGE_TYPE: 'Service',
              CTARGET_ID: 't1',
              CIS_AUTO_DEPLOY: 'Y',
            },
          ],
        }),
        { status: 200 },
      )
    }
    if (url.includes('GetTargetList')) {
      return new Response(
        JSON.stringify({
          Success: true,
          Datas: [{ CID: 't1', CTARGET_NAME: '本机桌面6684', CTARGET_TYPE: 'Service', CIS_ENABLED: 'Y' }],
        }),
        { status: 200 },
      )
    }
    if (url.includes('PackageTarget/AddBind')) {
      return new Response(JSON.stringify({ Success: true, Content: '关联成功' }), { status: 200 })
    }
    return new Response('no', { status: 404 })
  }

  const ok = await uploadPackageAndWait({
    baseUrl: 'http://127.0.0.1:6684/',
    zipPath: 'x.zip',
    zipBytes: new Uint8Array([1, 2, 3]),
    zipFileName: 'x.zip',
    packageName: 'P',
    packageType: 'Service',
    packageLevel: 'Plugin',
    pollIntervalMs: 10,
    pollTimeoutMs: 1000,
    fetchImpl,
  })
  assert.equal(ok.ok, true)
  if (ok.ok) {
    assert.equal(ok.taskId, 1001)
    assert.equal(ok.version, '3')
  }

  const noTargetFetch: typeof fetch = async (input) => {
    const url = String(input)
    if (url.includes('GetPackageBoundTargets')) {
      return new Response(JSON.stringify({ Success: true, Datas: [] }), { status: 200 })
    }
    if (url.includes('GetTargetList')) {
      return new Response(JSON.stringify({ Success: true, Datas: [] }), { status: 200 })
    }
    return new Response('{}', { status: 200 })
  }
  const noTarget = await uploadPackageAndWait({
    baseUrl: 'http://x',
    zipPath: 'x.zip',
    zipBytes: new Uint8Array([1]),
    zipFileName: 'x.zip',
    packageName: 'P',
    packageType: 'Service',
    packageLevel: 'Plugin',
    fetchImpl: noTargetFetch,
  })
  assert.equal(noTarget.ok, false)
  if (!noTarget.ok) assert.match(noTarget.reason, /后端部署目标/)

  const bindCreated = await ensurePackageAutoBind({
    baseUrl: 'http://x',
    packageName: 'JYDZ',
    packageType: 'Web',
    fetchImpl: async (input, init) => {
      const url = String(input)
      if (url.includes('GetPackageBoundTargets')) {
        return new Response(JSON.stringify({ Success: true, Datas: [] }), { status: 200 })
      }
      if (url.includes('GetTargetList')) {
        return new Response(
          JSON.stringify({
            Success: true,
            Datas: [{ CID: '508', CTARGET_NAME: '本机CIWeb-subapp', CTARGET_TYPE: 'Web', CIS_ENABLED: 'Y' }],
          }),
          { status: 200 },
        )
      }
      if (url.includes('AddBind') && init?.method === 'POST') {
        return new Response(JSON.stringify({ Success: true, Content: '关联成功' }), { status: 200 })
      }
      return new Response('no', { status: 404 })
    },
  })
  assert.equal(bindCreated.ok, true)
  if (bindCreated.ok) {
    assert.equal(bindCreated.created, true)
    assert.equal(bindCreated.targetId, '508')
  }

  let homeHits = 0
  const ensureFetch: typeof fetch = async (input) => {
    const url = String(input)
    if (url.includes('GetHomeInfo')) {
      homeHits += 1
      if (homeHits === 1) return new Response('missing', { status: 404 })
      return new Response(JSON.stringify({ Success: true }), { status: 200 })
    }
    if (url.includes('sys-deploy') || url.includes('.dll')) {
      return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 })
    }
    if (url.includes('Plugins/Upload')) {
      return new Response(JSON.stringify({ Success: true }), { status: 200 })
    }
    return new Response('no', { status: 404 })
  }
  const ensured = await ensureSysDeployLoaded({
    baseUrl: 'http://127.0.0.1:6684',
    artifactUrl: 'http://example/sys-deploy/x.dll',
    fetchImpl: ensureFetch,
  })
  assert.equal(ensured.ok, true)

  console.log('sysDeployClient.self-test: ok')
}

run().catch((err) => {
  console.error(err)
  process.exit(1)
})
