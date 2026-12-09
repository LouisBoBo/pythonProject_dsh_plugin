import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  ensureServerDeployTarget,
  ensureWebDeployTarget,
  probeDeployTargets,
  resolveLocalServerHome,
  resolveLocalWebRoot,
} from '../lib/threeEnd/deployTargets.js'

function fakeOk(datas) {
  return { Success: true, Datas: datas }
}

function mockFetch(handlers) {
  return async (url, init) => {
    const u = String(url)
    for (const h of handlers) {
      if (u.includes(h.match)) return h.reply(init)
    }
    if (u.includes('GetTargetBoundPackages')) {
      return { text: async () => JSON.stringify(fakeOk([])) }
    }
    throw new Error('unexpected ' + u)
  }
}

describe('deployTargets', () => {
  it('reads .ci-server-home and .ci-web-home markers', () => {
    const root = mkdtempSync(join(tmpdir(), 'acx-deploy-'))
    const serverHome = mkdtempSync(join(tmpdir(), 'acx-server-'))
    mkdirSync(join(serverHome, 'Plugins'), { recursive: true })
    const webRoot = mkdtempSync(join(tmpdir(), 'acx-web-'))
    writeFileSync(join(root, '.ci-server-home'), serverHome + '\n', 'utf8')
    writeFileSync(join(root, '.ci-web-home'), webRoot + '\n', 'utf8')
    assert.equal(resolveLocalServerHome(root), serverHome)
    assert.equal(resolveLocalWebRoot(root), webRoot)
  })

  it('probe uses business copy and can_add for missing targets', async () => {
    const root = mkdtempSync(join(tmpdir(), 'acx-deploy-'))
    const webRoot = mkdtempSync(join(tmpdir(), 'acx-web-'))
    writeFileSync(join(root, '.ci-web-home'), webRoot + '\n', 'utf8')

    const fetchImpl = mockFetch([
      {
        match: '/Server/GetServerList',
        reply: () => ({
          text: async () =>
            JSON.stringify(
              fakeOk([
                {
                  CID: 's1',
                  CSERVER_NAME: '本机Desktop',
                  AvailabilityStatus: 'Online',
                  CIS_ENABLED: 'Y',
                  CREGISTER_STATUS: 'Approved',
                },
              ]),
            ),
        }),
      },
      {
        match: '/Target/GetTargetList',
        reply: () => ({
          text: async () => JSON.stringify(fakeOk([])),
        }),
      },
    ])

    const probe = await probeDeployTargets(root, { baseUrl: 'http://127.0.0.1:6684', fetchImpl })
    assert.equal(probe.ok, true)
    const server = probe.rows.find((r) => r.end === 'Server')
    const web = probe.rows.find((r) => r.end === 'Web')
    assert.equal(server?.title, '后端')
    assert.equal(web?.title, '前端')
    assert.equal(web?.ready, false)
    assert.equal(web?.can_add, true)
    assert.equal(web?.label, '待添加')
    assert.match(web?.detail || '', /添加目标/)
    assert.ok(!/\.ci-/.test(web?.detail || ''))
    assert.equal(probe.can_ensure_web, true)
    assert.ok(Array.isArray(probe.conditions))
    assert.equal(probe.conditions.length, 4)
    assert.equal(probe.ready_for.Web, false)
    assert.match(probe.standard_note || '', /一套/)
  })

  it('probe marks Web ready when target path matches', async () => {
    const root = mkdtempSync(join(tmpdir(), 'acx-deploy-'))
    const webRoot = mkdtempSync(join(tmpdir(), 'acx-web-'))
    writeFileSync(join(root, '.ci-web-home'), webRoot + '\n', 'utf8')
    mkdirSync(join(webRoot, 'Bak'), { recursive: true })

    const fetchImpl = mockFetch([
      {
        match: '/Server/GetServerList',
        reply: () => ({
          text: async () =>
            JSON.stringify(
              fakeOk([
                {
                  CID: 's1',
                  CSERVER_NAME: '本机Desktop',
                  AvailabilityStatus: 'Online',
                  CIS_ENABLED: 'Y',
                  CREGISTER_STATUS: 'Approved',
                },
              ]),
            ),
        }),
      },
      {
        match: '/Target/GetTargetList',
        reply: () => ({
          text: async () =>
            JSON.stringify(
              fakeOk([
                {
                  CID: 't1',
                  CTARGET_NAME: '本机CIWeb-subapp',
                  CTARGET_TYPE: 'Web',
                  CCONFIG_JSON: JSON.stringify({ webRootPath: webRoot }),
                  CIS_ENABLED: 'Y',
                },
              ]),
            ),
        }),
      },
    ])

    const probe = await probeDeployTargets(root, { baseUrl: 'http://127.0.0.1:6684', fetchImpl })
    assert.equal(probe.ok, true)
    assert.equal(probe.agent_online, true)
    const web = probe.rows.find((r) => r.end === 'Web')
    assert.equal(web?.ready, true)
    assert.equal(web?.can_add, false)
    assert.equal(probe.can_ensure_web, false)
  })

  it('probe adopts existing Service target without workspace marker', async () => {
    const root = mkdtempSync(join(tmpdir(), 'acx-deploy-'))
    const serverHome = mkdtempSync(join(tmpdir(), 'acx-server-'))
    mkdirSync(join(serverHome, 'Plugins'), { recursive: true })

    const fetchImpl = mockFetch([
      {
        match: '/Server/GetServerList',
        reply: () => ({
          text: async () =>
            JSON.stringify(
              fakeOk([
                {
                  CID: 's1',
                  CSERVER_NAME: '本机Desktop',
                  AvailabilityStatus: 'Online',
                  CIS_ENABLED: 'Y',
                  CREGISTER_STATUS: 'Approved',
                },
              ]),
            ),
        }),
      },
      {
        match: '/Target/GetTargetList',
        reply: () => ({
          text: async () =>
            JSON.stringify(
              fakeOk([
                {
                  CID: 't-svc',
                  CTARGET_NAME: '本机桌面6684',
                  CTARGET_TYPE: 'Service',
                  CCONFIG_JSON: JSON.stringify({ serviceDir: serverHome }),
                  CIS_ENABLED: 'Y',
                },
              ]),
            ),
        }),
      },
    ])

    const probe = await probeDeployTargets(root, { baseUrl: 'http://127.0.0.1:6684', fetchImpl })
    const server = probe.rows.find((r) => r.end === 'Server')
    assert.equal(server?.ready, true)
    assert.equal(server?.can_add, false)
    assert.match(server?.detail || '', /本机桌面6684/)
  })

  it('ensureWebDeployTarget posts SaveTarget form and does not claim package bind', async () => {
    const root = mkdtempSync(join(tmpdir(), 'acx-deploy-'))
    const webRoot = mkdtempSync(join(tmpdir(), 'acx-web-'))
    writeFileSync(join(root, '.ci-web-home'), webRoot + '\n', 'utf8')

    let savedBody = ''
    const fetchImpl = mockFetch([
      {
        match: '/Server/GetServerList',
        reply: () => ({
          text: async () =>
            JSON.stringify(
              fakeOk([
                {
                  CID: 's1',
                  CSERVER_NAME: '本机Desktop',
                  AvailabilityStatus: 'Online',
                  CIS_ENABLED: 'Y',
                  CREGISTER_STATUS: 'Approved',
                },
              ]),
            ),
          json: async () =>
            fakeOk([
              {
                CID: 's1',
                CSERVER_NAME: '本机Desktop',
                AvailabilityStatus: 'Online',
                CIS_ENABLED: 'Y',
                CREGISTER_STATUS: 'Approved',
              },
            ]),
        }),
      },
      {
        match: '/Target/GetTargetList',
        reply: () => ({
          text: async () => JSON.stringify(fakeOk([])),
          json: async () => fakeOk([]),
        }),
      },
      {
        match: '/Target/SaveTarget',
        reply: (init) => {
          savedBody = String(init?.body || '')
          return {
            text: async () => JSON.stringify({ Success: true }),
            json: async () => ({ Success: true }),
          }
        },
      },
    ])

    const result = await ensureWebDeployTarget(root, { baseUrl: 'http://127.0.0.1:6684', fetchImpl })
    assert.equal(result.ok, true)
    assert.equal(result.created, true)
    assert.match(savedBody, /TargetType=Web/)
    assert.match(savedBody, /TargetName=/)
    assert.match(result.reason, /自动发布/)
    assert.ok(!/已关联包|自动绑定成功/.test(result.reason))
  })

  it('ensureServerDeployTarget switches marker when choosing another existing Service path', async () => {
    const root = mkdtempSync(join(tmpdir(), 'acx-deploy-'))
    const oldHome = mkdtempSync(join(tmpdir(), 'acx-server-old-'))
    const newHome = mkdtempSync(join(tmpdir(), 'acx-server-new-'))
    mkdirSync(join(oldHome, 'Plugins'), { recursive: true })
    mkdirSync(join(newHome, 'Plugins'), { recursive: true })
    writeFileSync(join(root, '.ci-server-home'), oldHome + '\n', 'utf8')

    const fetchImpl = mockFetch([
      {
        match: '/Server/GetServerList',
        reply: () => ({
          text: async () =>
            JSON.stringify(
              fakeOk([
                {
                  CID: 's1',
                  CSERVER_NAME: '本机Desktop',
                  AvailabilityStatus: 'Online',
                  CIS_ENABLED: 'Y',
                  CREGISTER_STATUS: 'Approved',
                },
              ]),
            ),
        }),
      },
      {
        match: '/Target/GetTargetList',
        reply: () => ({
          text: async () =>
            JSON.stringify(
              fakeOk([
                {
                  CID: 't-old',
                  CTARGET_NAME: '旧服务',
                  CTARGET_TYPE: 'Service',
                  CCONFIG_JSON: JSON.stringify({ serviceDir: oldHome }),
                  CIS_ENABLED: 'Y',
                },
                {
                  CID: 't-new',
                  CTARGET_NAME: '新服务',
                  CTARGET_TYPE: 'Service',
                  CCONFIG_JSON: JSON.stringify({ serviceDir: newHome }),
                  CIS_ENABLED: 'Y',
                },
              ]),
            ),
        }),
      },
    ])

    const result = await ensureServerDeployTarget(root, {
      baseUrl: 'http://127.0.0.1:6684',
      fetchImpl,
      path: newHome,
    })
    assert.equal(result.ok, true)
    assert.equal(result.created, false)
    assert.match(result.reason, /已改用|新服务/)
    assert.match(readFileSync(join(root, '.ci-server-home'), 'utf8'), new RegExp(newHome.replace(/\\/g, '\\\\')))
  })

  it('ensureServerDeployTarget creates Service target and remembers marker', async () => {
    const root = mkdtempSync(join(tmpdir(), 'acx-deploy-'))
    const serverHome = mkdtempSync(join(tmpdir(), 'acx-server-'))
    mkdirSync(join(serverHome, 'Plugins'), { recursive: true })
    writeFileSync(join(serverHome, 'CI.Server.dll'), 'x', 'utf8')

    let savedBody = ''
    const fetchImpl = mockFetch([
      {
        match: '/Server/GetServerList',
        reply: () => ({
          text: async () =>
            JSON.stringify(
              fakeOk([
                {
                  CID: 's1',
                  CSERVER_NAME: '本机Desktop',
                  AvailabilityStatus: 'Online',
                  CIS_ENABLED: 'Y',
                  CREGISTER_STATUS: 'Approved',
                },
              ]),
            ),
          json: async () =>
            fakeOk([
              {
                CID: 's1',
                CSERVER_NAME: '本机Desktop',
                AvailabilityStatus: 'Online',
                CIS_ENABLED: 'Y',
                CREGISTER_STATUS: 'Approved',
              },
            ]),
        }),
      },
      {
        match: '/Target/GetTargetList',
        reply: () => ({
          text: async () => JSON.stringify(fakeOk([])),
          json: async () => fakeOk([]),
        }),
      },
      {
        match: '/Target/SaveTarget',
        reply: (init) => {
          savedBody = String(init?.body || '')
          return {
            text: async () => JSON.stringify({ Success: true }),
            json: async () => ({ Success: true }),
          }
        },
      },
    ])

    const result = await ensureServerDeployTarget(root, {
      baseUrl: 'http://127.0.0.1:6684',
      fetchImpl,
      path: serverHome,
    })
    assert.equal(result.ok, true)
    assert.equal(result.created, true)
    assert.match(savedBody, /TargetType=Service/)
    assert.match(result.reason, /后端目标/)
    assert.ok(existsSync(join(root, '.ci-server-home')))
    assert.match(readFileSync(join(root, '.ci-server-home'), 'utf8'), new RegExp(serverHome.replace(/\\/g, '\\\\')))
  })
})
