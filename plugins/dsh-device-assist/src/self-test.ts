import { mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildOverview, getTelemetry, listAlarms, resolveLiveSource } from './adapters/device_api.js'
import { parseEquipmentId } from './adapters/mes_erp.js'
import { buildLeadershipBrief } from './brief.js'
import { runDiagnose } from './diagnose.js'
import { publicMesConfig, saveMesStore } from './mes_store.js'
import { generateReport } from './report.js'
import { hashSeed } from './mock/engine.js'

async function testMockPath(): Promise<void> {
  const root = join(tmpdir(), `dsh-device-assist-selftest-${Date.now()}`)
  mkdirSync(root, { recursive: true })
  process.env.DSH_DEVICE_ASSIST_HOME = root
  process.env.DSH_DEVICE_ASSIST_FORCE_MOCK = '1'

  if (resolveLiveSource() !== 'mock') throw new Error('expected mock when forceMock')

  const ov = await buildOverview()
  if (!ov.ok || ov.devices.length < 2) throw new Error('overview devices < 2')
  if (ov.source.mode !== 'mock') throw new Error('expected mock source')
  if (!ov.mission) throw new Error('missing mission overview')
  if (typeof ov.mission.collect.avgLagMs !== 'number') throw new Error('mission.collect incomplete')
  if (!ov.mission.priorityQueue.length) throw new Error('missing priorityQueue')

  const smt2 = ov.devices.find((d) => d.id === 'dev-smt-02')
  if (!smt2) throw new Error('missing dev-smt-02')
  if (typeof smt2.health.confidence !== 'number') throw new Error('missing health.confidence')
  if (!smt2.health.formulaNote) throw new Error('missing formulaNote')

  const tel = await getTelemetry('dev-smt-02', 30)
  if (!tel.schemaVersion || !tel.latest[0]?.quality) throw new Error('telemetry enterprise fields')
  const a = await getTelemetry('dev-smt-02', 30)
  if (JSON.stringify(tel.latest) !== JSON.stringify(a.latest)) {
    throw new Error('telemetry not deterministic within same minute bucket')
  }

  const alarms = await listAlarms('dev-smt-02')
  if (!alarms.some((x) => x.code === 'SMT-VIB-01')) throw new Error('expected vibration alarm')

  const diag = await runDiagnose('dev-smt-02', 30)
  if (!diag.rootCauses[0]?.refs || !diag.pdm.length) throw new Error('diagnose incomplete')

  const report = await generateReport('dev-smt-02', 30)
  if (report.report.status !== 'succeeded') throw new Error('report not succeeded')
  if (!report.markdown.includes('## 预测性维护')) throw new Error('report missing 预测性维护')

  const brief = await buildLeadershipBrief(2)
  if (!brief.headline || !brief.decisions.length) throw new Error('brief empty')
  if (!brief.markdown.includes('今天要拍的板') && !brief.markdown.includes('今日该拍什么')) {
    throw new Error('brief missing 决策章节')
  }
  if (!brief.decisions[0].ask || !brief.decisions[0].ifIgnore) throw new Error('brief decision incomplete')

  if (hashSeed('a') === hashSeed('b')) throw new Error('hashSeed collision trivial')
  if (parseEquipmentId('eq-12') !== 12) throw new Error('parseEquipmentId')
  if (parseEquipmentId('dev-smt-02') !== null) throw new Error('parseEquipmentId reject mock id')

  rmSync(root, { recursive: true, force: true })
  console.log(
    JSON.stringify(
      {
        ok: true,
        path: 'mock',
        devices: ov.devices.length,
        smt2Score: smt2.health.score,
        diagConf: diag.confidence,
        reportId: report.report.id,
        briefDecisions: brief.decisions.length,
      },
      null,
      2,
    ),
  )
}

/** 不连真机：鼎泰只读映射 stub */
async function testMesMappingStub(): Promise<void> {
  const root = join(tmpdir(), `dsh-device-assist-mes-${Date.now()}`)
  mkdirSync(root, { recursive: true })
  process.env.DSH_DEVICE_ASSIST_HOME = root
  process.env.DSH_DEVICE_ASSIST_FORCE_MOCK = '0'
  const yamlPath = join(root, 'wb.yaml')
  const { writeFileSync } = await import('node:fs')
  writeFileSync(
    yamlPath,
    [
      'mes:',
      '  base_url: http://127.0.0.1:18009',
      '  username: xxc',
      '  password: secret12',
      '  enterprise_code: "100"',
      '  instance_id: "1000800"',
      '',
    ].join('\n'),
    'utf8',
  )
  process.env.WORKBUDDY_CONFIG_YAML = yamlPath

  const { clearMesTokenCache, dingtaiPasswordCipher } = await import('./adapters/mes_http.js')
  const {
    clearMesErpCache,
    mesAwaitStopHoursEnrich,
    mesListDevices,
    mesGetHealth,
    mesGetTelemetry,
    mesStopHoursState,
  } = await import('./adapters/mes_erp.js')
  const { readWorkbuddyMes } = await import('./workbuddy_config.js')
  clearMesTokenCache()
  clearMesErpCache()

  if (dingtaiPasswordCipher('Lndt2025.') !== '8b192abaeade8c14') {
    throw new Error('dingtaiPasswordCipher mismatch')
  }

  const realFetch = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = String(init?.method || 'GET').toUpperCase()
    const dingtai = (Datas: unknown, extraHeaders?: Record<string, string>) =>
      new Response(
        JSON.stringify({
          data: { Success: true, Content: '', Datas, TotalRows: Array.isArray(Datas) ? Datas.length : 0 },
          code: 200,
          success: true,
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json', ...(extraHeaders || {}) },
        },
      )
    if (url.includes('/api/SYS/User/userLogin') && method === 'POST') {
      return dingtai(
        { CUSER_NAME: 'xxc', CINSTANCE_ID: '1000800' },
        { token: 'tok-dingtai-test' },
      )
    }
    if (url.includes('/api/md/formdata/Page') && method === 'POST') {
      let pid = ''
      let pageIndex = 1
      try {
        const raw = String(init?.body || '')
        const parsed = raw ? (JSON.parse(raw) as { Pid?: string; PageIndex?: number }) : {}
        pid = String(parsed.Pid || '')
        pageIndex = Number(parsed.PageIndex || 1)
      } catch {
        pid = ''
      }
      if (pid === '234748346933318') {
        if (pageIndex > 1) return dingtai([])
        const ymd = new Intl.DateTimeFormat('en-CA', {
          timeZone: 'Asia/Shanghai',
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
        }).format(new Date())
        return dingtai([
          {
            CMACHINE_NAME: '88.397.000006/1-ROU001',
            CDATE: `${ymd} 08:00:00`,
            CSTOP: 3600,
            COFFLINE: 1800,
            CALARM: 0,
            CWORK: 0,
            CTOTAL: 3600,
          },
          {
            CMACHINE_NAME: '88.397.000006/1-ROU007',
            CDATE: `${ymd} 08:00:00`,
            CSTOP: 600,
            COFFLINE: 0,
            CALARM: 0,
            CWORK: 3000,
            CTOTAL: 3600,
          },
        ])
      }
      return dingtai([
        {
          Guid: 'guid-rou-001',
          ENo: '88.397.000006/1-ROU001',
          EName: '锣机001',
          DeptNo: '成型车间',
          WorkStatus: '',
        },
        {
          Guid: 'guid-rou-002',
          ENo: '88.397.000006/1-ROU007',
          EName: '锣机007',
          DeptNo: '成型车间',
          WorkStatus: '',
        },
      ])
    }
    if (url.includes('GetDeviceStatusBySp3') && url.includes('type=MONITOR')) {
      return dingtai([
        {
          CEQUIPMENT_CODE: '88.397.000006/1-ROU001',
          CEQUIPMENT_NAME: '锣机001',
          CREAL_STATUS: '停机中',
          COEE: 0,
          CPROGRESS: 0,
          CITEM_NO: 'item-a',
          CMACHINE_TIME: '2026-12-11 11:00:00',
          AlarmTime: 5400,
        },
        {
          CEQUIPMENT_CODE: '88.397.000006/1-ROU007',
          CEQUIPMENT_NAME: '锣机007',
          CREAL_STATUS: '工作中',
          COEE: 0.85,
          CPROGRESS: 0.43,
          CITEM_NO: 'item-b',
          CMACHINE_TIME: '2026-12-11 11:00:00',
          AlarmTime: 0,
        },
      ])
    }
    if (url.includes('GetDeviceStatusBySp3') && url.includes('EAP_RECORD')) {
      const ymd = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Shanghai',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(new Date())
      const dn = decodeURIComponent(url).includes('ROU001') ? 'ROU001' : 'ROU007'
      if (dn === 'ROU001') {
        return dingtai([
          {
            CMACHINE_NAME: '88.397.000006/1-ROU001',
            CMACHINE_TIME: `${ymd} 08:00:00`,
            CREAL_STATUS: 'STOP',
          },
          {
            CMACHINE_NAME: '88.397.000006/1-ROU001',
            CMACHINE_TIME: `${ymd} 08:30:00`,
            CREAL_STATUS: 'STOP',
          },
          {
            CMACHINE_NAME: '88.397.000006/1-ROU001',
            CMACHINE_TIME: `${ymd} 09:00:00`,
            CREAL_STATUS: 'STOP',
          },
        ])
      }
      return dingtai([
        {
          CMACHINE_NAME: '88.397.000006/1-ROU007',
          CMACHINE_TIME: `${ymd} 10:00:00`,
          CREAL_STATUS: 'WORK',
        },
        {
          CMACHINE_NAME: '88.397.000006/1-ROU007',
          CMACHINE_TIME: `${ymd} 10:30:00`,
          CREAL_STATUS: 'WORK',
        },
        {
          CMACHINE_NAME: '88.397.000006/1-ROU007',
          CMACHINE_TIME: `${ymd} 11:00:00`,
          CREAL_STATUS: 'IDLE',
        },
      ])
    }
    if (url.includes('/api/eam/Repair/GetRepairDatas')) {
      return dingtai([
        {
          CREPAIR_CODE: 'RE-1',
          CWC_NO: '88.397.000006/1-ROU001',
          CWC_NAME: '锣机001',
          CSTATUS_NAME: '待派工',
          CERROR_NAME: '其他故障',
          CIS_URGENT: 'Y',
          CAPPLY_DATE: '2026-12-11 09:00:00',
        },
      ])
    }
    if (url.includes('/api/eam/Maintain/GetWaitingTasks')) {
      return dingtai([])
    }
    if (url.includes('/api/dt/Report/GetWaitingTasks')) {
      return dingtai([])
    }
    return dingtai(null)
  }) as typeof fetch

  try {
    const cred = readWorkbuddyMes()
    if (!cred.baseUrl.includes('18009')) throw new Error('wb mes not loaded from temp yaml')
    const devices = await mesListDevices(cred)
    if (devices.length < 2) throw new Error('mes devices < 2')
    const stopped = devices.find((d) => d.assetCode.includes('ROU001'))
    const running = devices.find((d) => d.assetCode.includes('ROU007'))
    if (!stopped || stopped.online !== false) throw new Error('停机中应 offline')
    if (!running || running.online !== true) throw new Error('工作中应 online')

    // 首屏可先用 AlarmTime；异步按 EAP_RECORD 积分停机/离线/报警
    await mesAwaitStopHoursEnrich()
    if (mesStopHoursState().pending) throw new Error('异步 EAP 汇总后 pending 应为 false')
    if (mesStopHoursState().source !== 'eap_record') {
      throw new Error(`停机来源应为 eap_record，实际 ${mesStopHoursState().source}`)
    }
    const plantParts = mesStopHoursState().parts
    if (!(plantParts.stop > 0)) {
      throw new Error(`厂级停机分类应有 stop 秒，实际 ${JSON.stringify(plantParts)}`)
    }
    // ROU001 有未关闭维修单：整段非计划时长应归因到「设备维修中」（只读叠加，不写 MES）
    const reason = mesStopHoursState().reasonParts
    if (!(reason.repair > 0)) {
      throw new Error(`开修单机台应归因到 repair，实际 ${JSON.stringify(reason)}`)
    }
    if (!(mesStopHoursState().repairFaultSec['其他故障'] > 0)) {
      throw new Error('维修故障类型应按 CERROR_NAME=其他故障累计')
    }

    const health = await mesGetHealth(cred, stopped.id)
    if (health.criticalAlarms < 1) throw new Error('维修应计入 critical')
    if (health.lossYuanPerShift !== 0) throw new Error('无单价不得编造损失金额')
    if (!(health.unplannedStopHours > 0)) {
      throw new Error(`今日非计划停机小时应 > 0，实际 ${health.unplannedStopHours}`)
    }
    // EAP：STOP→STOP 08:00→08:30→09:00 共 3600s + 末点 60s = 3660s → 1.02h
    if (Math.abs(health.unplannedStopHours - 1.02) > 0.01) {
      throw new Error(`停机小时应对齐 EAP 积分，期望 1.02 实际 ${health.unplannedStopHours}`)
    }
    if (!/只读|MONITOR|CNC|CSTOP|unplannedStopHours/i.test(health.formulaNote)) {
      throw new Error('formulaNote 须可对账只读 CNC/停机小时')
    }

    const tel = await mesGetTelemetry(cred, running.id, 30)
    if (!tel.latest.some((p) => p.metric === 'oee_pct')) throw new Error('telemetry 缺 OEE')
    if (tel.latest.some((p) => /vib|真空|炉温/.test(p.label))) {
      throw new Error('MES 模式不得编造工艺测点')
    }
    if (!tel.mesStatus || tel.mesStatus.label !== '运行中') {
      throw new Error(`mesStatus 应为运行中，实际 ${tel.mesStatus?.label}`)
    }
    if (!tel.hourlyStatus || tel.hourlyStatus.length !== 24) {
      throw new Error(`hourlyStatus 应为 0–23 共 24 桶，实际 ${tel.hourlyStatus?.length}`)
    }
    const stoppedTel = await mesGetTelemetry(cred, stopped.id, 30)
    if (!stoppedTel.mesStatus || !/停机|离线/.test(stoppedTel.mesStatus.label)) {
      throw new Error(`停机设备 mesStatus 异常: ${stoppedTel.mesStatus?.label}`)
    }
  } finally {
    globalThis.fetch = realFetch
    clearMesTokenCache()
    clearMesErpCache()
    delete process.env.WORKBUDDY_CONFIG_YAML
    process.env.DSH_DEVICE_ASSIST_FORCE_MOCK = '1'
    rmSync(root, { recursive: true, force: true })
  }

  console.log(JSON.stringify({ ok: true, path: 'mes-stub-dingtai', devices: 2 }, null, 2))
}

/** MES 写操作门禁：禁止业务写；允许只读白名单 POST */
async function testMesReadOnlyGuard(): Promise<void> {
  const { assertMesHttpAllowed, MES_READ_ONLY, MesHttpError } = await import('./adapters/mes_http.js')
  if (MES_READ_ONLY !== true) throw new Error('MES_READ_ONLY must be true')

  assertMesHttpAllowed('GET', '/api/cnc/Report/GetDeviceStatusBySp3')
  assertMesHttpAllowed('HEAD', '/api/eam/Repair/GetRepairDatas')
  assertMesHttpAllowed('POST', '/api/SYS/User/userLogin')
  assertMesHttpAllowed('POST', '/api/md/formdata/Page')
  assertMesHttpAllowed('POST', '/api/md/form/Info')

  const forbidden: Array<[string, string]> = [
    ['POST', '/api/eam/Repair/Save'],
    ['POST', '/api/md/form/Delete'],
    ['PUT', '/api/md/formdata/Page'],
    ['PATCH', '/api/eam/Maintain/Confirm'],
    ['DELETE', '/api/equipment/1'],
    ['POST', '/api/auth/logout'],
  ]
  for (const [method, path] of forbidden) {
    let hit = false
    try {
      assertMesHttpAllowed(method, path)
    } catch (e) {
      if (!(e instanceof MesHttpError) || e.code !== 'write_forbidden') {
        throw new Error(`expected write_forbidden for ${method} ${path}`)
      }
      hit = true
    }
    if (!hit) throw new Error(`MES write not blocked: ${method} ${path}`)
  }
  console.log(JSON.stringify({ ok: true, path: 'mes-readonly-guard' }, null, 2))
}

async function testMesStoreRoundtrip(): Promise<void> {
  const dir = join(tmpdir(), `dsh-device-assist-mes-store-${Date.now()}`)
  mkdirSync(dir, { recursive: true })
  const yamlPath = join(dir, 'workbuddy-mes.yaml')
  process.env.WORKBUDDY_MES_YAML = yamlPath
  const saved = saveMesStore({
    baseUrl: 'http://192.168.20.236:6680/',
    username: 'xxc',
    password: 'secret',
    enterpriseCode: '100',
  })
  if (saved.baseUrl !== 'http://192.168.20.236:6680') throw new Error('baseUrl strip slash')
  if (!saved.passwordConfigured || saved.password !== '••••••••') throw new Error('password must be masked')
  const again = saveMesStore({
    baseUrl: 'http://192.168.20.236:6680',
    username: 'xxc',
    password: '••••••••',
    enterpriseCode: '100',
  })
  if (!again.passwordConfigured) throw new Error('masked save must keep password')
  const pub = publicMesConfig()
  if (pub.storePath !== yamlPath) throw new Error('storePath mismatch')
  rmSync(dir, { recursive: true, force: true })
  delete process.env.WORKBUDDY_MES_YAML
  console.log(JSON.stringify({ ok: true, path: 'mes-store' }, null, 2))
}

async function testReportPathContainment(): Promise<void> {
  const { mkdtempSync, rmSync: rm } = await import('node:fs')
  const { tmpdir: td } = await import('node:os')
  const { join: j } = await import('node:path')
  const { writeReportFile, readReportMarkdown, addReport } = await import('./store.js')
  const { assertOutboundHttpBase, safeFileToken } = await import('./util.js')
  const dir = mkdtempSync(j(td(), 'dsh-da-rpt-'))
  const evil = 'rpt-..-..-evil'
  const id = safeFileToken(evil)
  if (id.includes('..')) throw new Error('safeFileToken must strip path segments')
  const path = writeReportFile(dir, evil, '# ok')
  if (!path.includes(`${j(dir, 'reports')}`) && !path.replace(/\\/g, '/').includes('/reports/')) {
    throw new Error('report must land under reports/')
  }
  if (path.includes('..')) throw new Error('written path must not contain ..')
  addReport(dir, {
    id: safeFileToken(evil),
    deviceId: 'x',
    deviceName: 'x',
    createdAt: '2026-01-01T00:00:00',
    status: 'succeeded',
    title: 't',
    path: j(dir, '..', 'outside.md'),
  })
  // 即使 index 指向外部，也只读 reports 内文件
  const md = readReportMarkdown(dir, safeFileToken(evil))
  if (md !== '# ok') throw new Error('read must use contained path, got ' + String(md))
  let blocked = false
  try {
    assertOutboundHttpBase('http://169.254.169.254/latest', 't')
  } catch {
    blocked = true
  }
  if (!blocked) throw new Error('metadata host must be rejected')
  let credBlocked = false
  try {
    assertOutboundHttpBase('http://user:pass@192.168.1.1/', 't')
  } catch {
    credBlocked = true
  }
  if (!credBlocked) throw new Error('URL userinfo must be rejected')
  rm(dir, { recursive: true, force: true })
  console.log(JSON.stringify({ ok: true, path: 'report-path-guard' }, null, 2))
}

async function main(): Promise<void> {
  await testMockPath()
  await testMesMappingStub()
  await testMesReadOnlyGuard()
  await testMesStoreRoundtrip()
  await testReportPathContainment()
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
