import { mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildOverview, getTelemetry, listAlarms, resolveLiveSource } from './adapters/device_api.js'
import { parseEquipmentId } from './adapters/mes_erp.js'
import {
  capDeviceDaySeconds,
  integrateEapUnplannedByDay,
  integrateOeeHourlyUnplannedByDay,
} from './adapters/mes_downtime_daily.js'
import { buildLeadershipBrief } from './brief.js'
import { buildMorningDecisions, buildMorningMeetingPack } from './morning_meeting.js'
import { buildLossReviewPack } from './loss_review.js'
import { runDiagnose } from './diagnose.js'
import { buildMustDecideToday } from './must_decide.js'
import { buildKbMissGuide } from './repair_kb_miss.js'
import { publicMesConfig, saveMesStore } from './mes_store.js'
import { generateReport } from './report.js'
import { hashSeed } from './mock/engine.js'
import type { DeviceRecord, HealthSnapshot, PdmScheduleItem, RepairTicket } from './types.js'
import type { AskSource } from './ask_execute.js'
import type { MesPdmContext } from './adapters/mes_erp.js'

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
  if (!Array.isArray(ov.mission.mustDecide)) throw new Error('missing mustDecide array')
  for (const row of ov.mission.mustDecide) {
    if (row.goto === 'rca' && !row.openRepairTicketId) {
      throw new Error('mustDecide rca without openRepairTicketId')
    }
  }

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

  const morning = await buildMorningMeetingPack()
  if (!morning.ok || !morning.report_markdown.includes('设备晨会简报')) {
    throw new Error('morning pack markdown missing')
  }
  if (typeof morning.today_downtime.provisional !== 'boolean') {
    throw new Error('morning pack missing provisional')
  }
  if (!morning.oee.alarms_complete) throw new Error('morning pack alarms_complete')
  if (!morning.usage.includes('report_markdown')) throw new Error('morning pack usage')

  const { clearLossReviewPackCache } = await import('./loss_review.js')
  clearLossReviewPackCache()
  const loss = await buildLossReviewPack()
  if (!loss.ok || !loss.report_markdown.includes('设备故障分析')) {
    throw new Error('fault analysis markdown missing')
  }
  if (!loss.window?.days || loss.window.days !== 30) {
    throw new Error(`fault analysis window should be 30d, got ${JSON.stringify(loss.window)}`)
  }
  if (!loss.report_markdown.includes('故障分类')) {
    throw new Error('fault analysis missing 故障分类 section')
  }
  if (!loss.report_markdown.includes('怎么减少故障')) {
    throw new Error('fault analysis missing 怎么减少故障 section')
  }
  if (!loss.report_markdown.includes('旁证')) {
    throw new Error('fault analysis missing 停机旁证 framing')
  }
  if (!loss.report_markdown.includes('本班必断') && !(loss.must_decide && loss.must_decide.length)) {
    // mock 可能无复发/未闭环；至少结构字段存在
    if (!Array.isArray(loss.must_decide)) throw new Error('fault analysis must_decide missing')
  }
  if (!Array.isArray(loss.actions) || !loss.actions.length) {
    throw new Error('fault analysis actions empty')
  }
  if (!('desc_top' in loss.fault_class)) throw new Error('fault_class.desc_top missing')
  if (!('common_phrases' in loss.fault_class)) throw new Error('fault_class.common_phrases missing')
  if (!('desc_valid' in loss.fault_class)) throw new Error('fault_class.desc_valid missing')
  if (
    !loss.downtime_impact.ok &&
    loss.report_markdown &&
    !/联机覆盖不足|先拿维修账拍/.test(loss.report_markdown)
  ) {
    throw new Error('empty downtime note missing 联机覆盖/先拿维修账')
  }

  {
    const {
      shortEquipLabel,
      buildFaultDescTop,
      workshopFromEquipName,
      resolveTicketWorkshop,
      equipDisplayName,
      isNoiseFaultDesc,
    } = await import('./loss_review.js')
    if (shortEquipLabel('1#涂布线', '88.397.000006/1-DT-NC-001') !== '1#涂布线（1-DT-NC-001）') {
      throw new Error(`shortEquipLabel unexpected: ${shortEquipLabel('1#涂布线', '88.397.000006/1-DT-NC-001')}`)
    }
    if (workshopFromEquipName('内层车间--1#内层涂布线') !== '内层车间') {
      throw new Error(`workshopFromEquipName failed: ${workshopFromEquipName('内层车间--1#内层涂布线')}`)
    }
    if (
      resolveTicketWorkshop({
        workshop: '',
        equipmentName: '钻孔车间--钻针研磨机3#',
        equipmentCode: 'x',
      }) !== '钻孔车间'
    ) {
      throw new Error('resolveTicketWorkshop from name failed')
    }
    if (equipDisplayName('内层车间--1#内层涂布线', '88.397/1-DT-NC-001') !== '1#内层涂布线（1-DT-NC-001）') {
      throw new Error(`equipDisplayName unexpected: ${equipDisplayName('内层车间--1#内层涂布线', '88.397/1-DT-NC-001')}`)
    }
    if (!isNoiseFaultDesc('重复开单', '机械故障') || !isNoiseFaultDesc('现场无异常', '机械故障')) {
      throw new Error('noise desc not detected')
    }
    if (!isNoiseFaultDesc('非设备类目', '机械故障')) {
      throw new Error('非设备类目 should be noise')
    }
    if (isNoiseFaultDesc('2A主轴异响', '机械故障')) {
      throw new Error('real desc should not be noise')
    }
    const { buildCommonPhrases } = await import('./loss_review.js')
    const phrases = buildCommonPhrases(
      [
        '故障现象：主轴异响夹刀无法加工',
        '主轴异响停转需检修，原因：轴承磨损',
        '水管断裂漏水',
        '气缸漏气导致动作不到位',
        '顶升气缸活塞腐蚀',
      ],
      2,
      6,
    )
    if (!phrases.some((p) => p.phrase.includes('主轴') && p.value >= 2)) {
      throw new Error(`common phrases missing 主轴: ${JSON.stringify(phrases)}`)
    }
    if (phrases.some((p) => /^(原因|现象|导致|动作|机异|常原)$/.test(p.phrase))) {
      throw new Error(`common phrases should skip form/fragment junk: ${JSON.stringify(phrases)}`)
    }
    const frag = buildCommonPhrases(['2A主轴异响停机', '3B主轴异响过热', '钻机异响待修'], 2, 6)
    if (frag.some((p) => p.phrase === '机异' || p.phrase === '轴异')) {
      throw new Error(`fragment 机异/轴异 should be dropped: ${JSON.stringify(frag)}`)
    }
    if (!frag.some((p) => p.phrase.includes('异响') || p.phrase.includes('主轴'))) {
      throw new Error(`expected 异响/主轴 in: ${JSON.stringify(frag)}`)
    }
    const desc = buildFaultDescTop(
      [
        {
          id: '1',
          repairId: 1,
          repairCode: 'A',
          equipmentCode: 'E1',
          equipmentName: '机1',
          faultCode: 'M',
          faultName: '机械故障',
          faultDesc: '主轴异响夹刀',
          status: '1',
          statusName: '关闭',
          urgent: false,
          affectProduct: false,
          applyAt: '2026-12-01',
          applyBy: '',
          startAt: null,
          endAt: '2026-12-02',
          workshop: '内层',
          diagnosable: true,
        },
        {
          id: '2',
          repairId: 2,
          repairCode: 'B',
          equipmentCode: 'E1',
          equipmentName: '机1',
          faultCode: 'M',
          faultName: '机械故障',
          faultDesc: '主轴异响夹刀',
          status: '1',
          statusName: '关闭',
          urgent: false,
          affectProduct: false,
          applyAt: '2026-12-03',
          applyBy: '',
          startAt: null,
          endAt: '2026-12-04',
          workshop: '内层',
          diagnosable: true,
        },
        {
          id: '3',
          repairId: 3,
          repairCode: 'C',
          equipmentCode: 'E2',
          equipmentName: '机2',
          faultCode: 'M',
          faultName: '机械故障',
          faultDesc: '重复开单',
          status: '1',
          statusName: '关闭',
          urgent: false,
          affectProduct: false,
          applyAt: '2026-12-05',
          applyBy: '',
          startAt: null,
          endAt: '2026-12-06',
          workshop: '内层',
          diagnosable: false,
        },
        {
          id: '4',
          repairId: 4,
          repairCode: 'D',
          equipmentCode: 'E3',
          equipmentName: '机3',
          faultCode: 'M',
          faultName: '机械故障',
          faultDesc: '',
          status: '1',
          statusName: '关闭',
          urgent: false,
          affectProduct: false,
          applyAt: '2026-12-06',
          applyBy: '',
          startAt: null,
          endAt: '2026-12-07',
          workshop: '内层',
          diagnosable: false,
        },
      ],
      '机械故障',
    )
    if (desc.rows[0]?.desc !== '主轴异响夹刀' || desc.rows[0]?.value !== 2) {
      throw new Error(`desc top unexpected: ${JSON.stringify(desc.rows)}`)
    }
    if (desc.noise !== 1) throw new Error(`desc noise expected 1 got ${desc.noise}`)
    if (desc.valid !== 2) throw new Error(`desc valid expected 2 got ${desc.valid}`)
    if (!desc.common?.some((p) => p.phrase.includes('主轴') && p.value >= 2)) {
      throw new Error(`desc common unexpected: ${JSON.stringify(desc.common)}`)
    }
    if (!desc.gap || !/无效描述/.test(desc.gap) || !/空描述/.test(desc.gap)) {
      throw new Error(`desc gap unexpected: ${desc.gap}`)
    }
  }

  {
    const mk = (
      id: string,
      name: string,
      mesCode: string,
      runStatus: string,
      online: boolean,
      oee: number,
      line = '成型车间',
    ) =>
      ({
        id,
        name,
        line,
        assetCode: mesCode,
        mesCode,
        costCenter: '',
        model: '',
        vendor: '',
        online,
        updatedAt: '',
        runStatus,
        health: {
          deviceId: id,
          score: 50,
          level: online ? 'ok' : 'offline',
          confidence: 0.5,
          oee,
          availability: 0,
          performance: 0,
          quality: 0,
          openAlarms: 0,
          criticalAlarms: 0,
          updatedAt: '',
          reasons: [],
          formulaNote: '',
          downtimeRisk: 50,
          degradeSlope: 0,
          lossYuanPerShift: 0,
          unplannedStopHours: 0,
          pdmWindowDays: 0,
          leaderHint: '',
        },
      }) as unknown as import('./types.js').OverviewPayload['devices'][number]
    const ranked = buildMorningDecisions({
      devices: [
        mk('dt-pdm', '钻孔机067', '88.397/DRL067', '运行中', true, 80, '钻孔车间'),
        mk('dt-off-drl', '钻孔机005', '88.397/DRL005', '离线', false, 0, '钻孔车间'),
        mk('dt-off', '锣机046', '88.397/ROU046', '离线', false, 0, '成型车间'),
        mk('dt-alm', '钻孔机161', '88.397/DRL161', '报警中', true, 0, '钻孔车间'),
      ],
      stopTop: [{ equipment: '88.397/ROU046', hours: 4.5 }],
      bottomByWorkshop: {
        成型车间: [{ equipment: '88.397/ROU046', status: '离线' }],
        钻孔车间: [{ equipment: '88.397/DRL005', status: '离线' }],
      },
      mustDecide: [
        {
          rank: 1,
          deviceId: 'dt-pdm',
          name: '钻孔机067',
          sources: ['pdm'],
          ask: '点检？',
          why: '点检今日到期',
          ifIgnore: '',
          action: '',
          goto: 'reports',
          openRepairTicketId: null,
          pdmItemId: 'x',
          downtimeRisk: 10,
          pdmWindowDays: 0,
        },
      ],
      limit: 5,
    })
    if (ranked[0]?.kind !== 'offline' || !String(ranked[0].equipment).includes('ROU046')) {
      throw new Error(`morning decisions should prefer 成型末档离线, got ${JSON.stringify(ranked[0])}`)
    }
    if (String(ranked[0].why || '').includes('成型')) {
      /* expected */
    } else {
      throw new Error(`forming offline should mention 成型, got ${ranked[0].why}`)
    }
    if (ranked[0].equipment.startsWith('dt-')) {
      throw new Error('morning decisions must not show dt-uuid as equipment')
    }
    if (!ranked.some((r) => r.kind === 'alarm')) throw new Error('morning decisions missing alarm')
    const kinds = ranked.map((r) => r.kind)
    if (kinds.filter((k) => k === 'offline').length > 2) {
      throw new Error('offline quota should be <=2 in morning decisions')
    }
    const pdmIdx = ranked.findIndex((r) => r.kind === 'pdm')
    const offIdx = ranked.findIndex((r) => r.kind === 'offline')
    if (pdmIdx >= 0 && offIdx >= 0 && pdmIdx < offIdx) {
      throw new Error('pdm must not outrank offline')
    }
  }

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

  // 固定向量（假口令，非现场凭证）：校验 MD5 截取口径不被改坏
  if (dingtaiPasswordCipher('cipher-self-test-vector') !== '8a95fb46e7242182') {
    throw new Error('dingtaiPasswordCipher mismatch')
  }

  const realFetch = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = String(init?.method || 'GET').toUpperCase()
    const ymd = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date())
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
      return dingtai([
        {
          CID: 'M-1',
          CWC_NO: '88.397.000006/1-ROU007',
          CWC_NAME: '锣机007',
          CTEMP_NAME: '月度保养',
          CTEMP_NO: 'RULE_MAINTAIN_TEMP_TEST',
          CTASK_TAG: '1次/月->第1次',
          CTASK_STAND_TIME_S: `${ymd} 00:00:00.000`,
          CTASK_STAND_TIME_E: `${ymd} 23:59:59.000`,
          CPARENT_WC_NO: 'ZK',
        },
      ])
    }
    if (url.includes('/api/dt/Report/GetWaitingTasks')) {
      return dingtai([
        {
          CID: 'P-1',
          CWC_NO: '88.397.000006/1-ROU007',
          CWC_NAME: '锣机007',
          CTEMP_NAME: '开班点检',
          CTEMP_NO: 'RULE_PM_TEMP_TEST',
          CTASK_TAG: '3次/班->第1次',
          CTASK_STAND_TIME_S: `${ymd} 07:50:00.000`,
          CTASK_STAND_TIME_E: `${ymd} 11:50:00.000`,
          CPARENT_WC_NO: 'ZK',
          CSTATUS: '1',
        },
      ])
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

    const { runAskPlan, runAskQuestion } = await import('./ask_narrate.js')
    const askChip = await runAskQuestion('当前各车间设备状态分布')
    if ('needClarify' in askChip || !askChip.ok) {
      throw new Error(`问数 chip 执行失败: ${JSON.stringify('needClarify' in askChip ? askChip : askChip.error)}`)
    }
    if (Number(askChip.totals?.value) !== 2 || askChip.rows.length !== 2) {
      throw new Error(`状态分布期望 2 台/2 行，实际 ${Number(askChip.totals?.value)}/${askChip.rows.length}`)
    }
    if (askChip.calibre.includes('http') || askChip.source.endpoints.some((e) => /save|delete|write/i.test(e))) {
      throw new Error('问数来源/口径不得含写接口')
    }

    const askStop = await runAskPlan({
      metric: 'downtime_today_nonplan',
      groupBy: ['equipment'],
      sort: { field: 'value', dir: 'desc' },
      limit: 10,
    })
    if (!askStop.ok) throw new Error(`停机问数失败: ${askStop.error?.message}`)
    const stopRow = askStop.rows.find((r) => String(r.equipment ?? '').includes('ROU001'))
    if (!stopRow || Math.abs(Number(stopRow.value) - 1.02) > 0.01) {
      throw new Error(`停机问数应与 EAP 积分一致 1.02h，实际 ${JSON.stringify(stopRow)}`)
    }
    if (askStop.rows.some((r) => String(r.equipment ?? '').includes('ROU007'))) {
      throw new Error('无停机设备不应出现在停机排行')
    }

    const askRepair = await runAskPlan({ metric: 'repair_open_count', time: { preset: 'last30d' } })
    if (!askRepair.ok || Number(askRepair.rows[0]?.value) !== 1) {
      throw new Error(`未闭环维修单期望 1，实际 ${JSON.stringify(askRepair.rows)}`)
    }

    const askMaintain = await runAskPlan({ metric: 'maintain_pending_count', groupBy: ['window'] })
    if (!askMaintain.ok) throw new Error(`待保养问数失败: ${askMaintain.error?.message}`)
    const todayMaint = askMaintain.rows.find((r) => r.window === '今日到期')
    if (!todayMaint || Number(todayMaint.value) !== 1) {
      throw new Error(`待保养今日到期期望 1，实际 ${JSON.stringify(askMaintain.rows)}`)
    }

    const askInspect = await runAskPlan({ metric: 'inspect_pending_count', groupBy: ['window'] })
    if (!askInspect.ok) throw new Error(`待点检问数失败: ${askInspect.error?.message}`)
    const todayInsp = askInspect.rows.find((r) => r.window === '今日到期')
    if (!todayInsp || Number(todayInsp.value) !== 1) {
      throw new Error(`待点检今日到期期望 1，实际 ${JSON.stringify(askInspect.rows)}`)
    }

    const askClarify = await runAskQuestion('今天停机多少？')
    if (!('needClarify' in askClarify) || askClarify.options.length !== 3) {
      throw new Error('「今天停机多少？」必须走确定性澄清并给 3 个选项')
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

async function testRepairDiagnoseHelpers(): Promise<void> {
  const { parseDiagnosisMarkdown } = await import('./adapters/dingtai_ai_diagnose.js')
  const { findSimilarRepairs } = await import('./repair_similar.js')
  const {
    assessKbAgainstFault,
    isProcessOnlyFaultDesc,
    historyDescRelevant,
    isKbNoHitMeta,
  } = await import('./repair_relevance.js')
  const parsed = parseDiagnosisMarkdown(
    '**故障分析**\n1. 主轴异响属本体故障。\n\n**解决方案**\n1. 更换主轴。\n',
  )
  if (!parsed.analysisLines.length || !parsed.solutionLines.length) {
    throw new Error('parseDiagnosisMarkdown failed')
  }
  if (!isProcessOnlyFaultDesc('重复开单')) {
    throw new Error('重复开单 should be process-only')
  }
  const bad = assessKbAgainstFault(
    '重复开单',
    ['主传送轴及连轴器磨损严重，导致酸洗输送故障重复报修。'],
    ['更换主传送轴及连轴器。'],
  )
  if (!bad.rejected || bad.keepSolutions.length) {
    throw new Error('unrelated KB solution must be rejected for 重复开单')
  }
  const noHit = assessKbAgainstFault(
    '2A 主轴异响',
    [
      '知识库中没有 “2A 主轴异响” 对应的直接故障记录。',
      '仅有「三轴主轴异响」相关记录，不能直接用于判定 2A 主轴。',
    ],
    [
      '知识库暂无针对 2A 主轴异响的排查或维修步骤。',
      '安全提示：主轴拆卸涉及机械与气压风险，需停机泄压后处理。',
    ],
  )
  if (!noHit.rejected || noHit.reason !== 'kb_no_hit' || noHit.keepSolutions.length) {
    throw new Error('KB no-hit meta must not become root cause / solution')
  }
  if (!isKbNoHitMeta('知识库中没有对应故障记录')) {
    throw new Error('isKbNoHitMeta failed')
  }
  const good = assessKbAgainstFault(
    '主轴异响夹刀异常',
    ['主轴异响属本体故障。'],
    ['更换主轴轴承并复测夹刀。'],
  )
  if (good.rejected || !good.keepAnalysis.length || !good.keepSolutions.length) {
    throw new Error('related KB should pass relevance gate')
  }
  // 短现象描述：方案字面不贴描述，但贴已采纳根因 → 必须保留
  const convey = assessKbAgainstFault(
    '输送不转',
    [
      '联轴器失效导致滚轮不转，造成棕化段输送卡停。',
      '机台螺丝松动导致齿轮不转，造成传动中断。',
      '电机过载导致热保护跳闸，电机停转。',
    ],
    [
      '检查联轴器，失效则更换。',
      '检查齿轮传动，螺丝松动则紧固。',
      '电机过载时，热保护复位后试机。',
    ],
  )
  if (convey.rejected || convey.keepSolutions.length < 2) {
    throw new Error(
      `solutions must attach to kept root causes, got ${convey.keepSolutions.length} reason=${convey.reason}`,
    )
  }
  if (historyDescRelevant('重复开单', '主轴异响无法加工', 0.12)) {
    throw new Error('history desc must not fake-match process ticket')
  }
  const base = {
    id: 'repair-A',
    repairId: 1,
    repairCode: 'A',
    equipmentCode: 'ROU043',
    equipmentName: '锣机043',
    faultCode: 'JX',
    faultName: '机械故障',
    faultDesc: '主轴异响夹刀异常',
    status: '1',
    statusName: '待派工',
    urgent: false,
    affectProduct: true,
    applyAt: '2026-01-01',
    applyBy: 'x',
    startAt: null,
    endAt: null,
    workshop: '成型',
    diagnosable: true,
  }
  const pool = [
    { ...base, id: 'repair-B', repairCode: 'B', faultDesc: '主轴异响无法加工', endAt: '2026-01-02' },
    {
      ...base,
      id: 'repair-C',
      repairCode: 'C',
      equipmentCode: 'OTHER',
      faultCode: 'DQ',
      faultName: '电气',
      faultDesc: '完全无关的描述zzz',
    },
  ]
  const sim = findSimilarRepairs(base, pool, 5)
  if (!sim.length || sim[0].ticket.repairCode !== 'B') {
    throw new Error('similar should prefer same equipment + desc')
  }
  console.log(JSON.stringify({ ok: true, path: 'repair-diagnose-helpers' }, null, 2))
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

async function testPdmScheduleWindows(): Promise<void> {
  const {
    computeMaintainWindow,
    computeInspectWindow,
    buildRepairRisk,
    summarizePdmItems,
    humanFaultLabel,
    formatPdmSummaryMarkdown,
    buildBadActors,
  } = await import('./pdm_schedule.js')
  const today = '2026-12-15'
  const overdue = computeMaintainWindow('2026-12-14', today)
  if (overdue.windowDays !== 0 || overdue.priority !== 'high' || overdue.overdueDays !== 1) {
    throw new Error(`逾期保养窗异常: ${JSON.stringify(overdue)}`)
  }
  const todayDue = computeMaintainWindow('2026-12-15 08:00:00', today)
  if (todayDue.windowDays !== 0 || todayDue.overdueDays !== 0) {
    throw new Error(`今日保养窗异常: ${JSON.stringify(todayDue)}`)
  }
  const d3 = computeMaintainWindow('2026-12-18', today)
  if (d3.windowDays !== 3 || d3.priority !== 'medium') {
    throw new Error(`3 日保养窗异常: ${JSON.stringify(d3)}`)
  }
  const noDate = computeInspectWindow(null, today)
  if (noDate.windowDays !== 1 || !noDate.gaps.length) {
    throw new Error(`点检无日期默认窗异常: ${JSON.stringify(noDate)}`)
  }
  const far = computeMaintainWindow('2026-12-30', today)
  if (far.inPrimary) throw new Error('超 7 日不应进主表')

  const none = buildRepairRisk({
    equipmentCode: 'X',
    equipmentName: 'X',
    workshop: '',
    deviceId: 'd-x',
    recurrenceMax: 1,
    recurrenceFault: 'a',
    stopHoursToday: 0.2,
    stopHoursRecent: 0.2,
    oeeLow: false,
    openRepairTicketId: null,
  })
  if (none) throw new Error('低旁证不得产出 repair_risk')

  const risk = buildRepairRisk({
    equipmentCode: 'Y',
    equipmentName: 'Y',
    workshop: '成型',
    deviceId: 'd-y',
    recurrenceMax: 3,
    recurrenceFault: '机械故障',
    stopHoursToday: 1.5,
    stopHoursRecent: 1.5,
    oeeLow: true,
    openRepairTicketId: null,
    workshopAvgStopHours: 0.6,
  })
  if (!risk || risk.kind !== 'repair_risk') {
    throw new Error(`维修风险条异常: ${JSON.stringify(risk)}`)
  }
  if (risk.openRepairTicketId) throw new Error('风险条不应挂开修单')
  if (!(risk.confidence > 0.55) || risk.confidence > 0.9) {
    throw new Error(`强旁证置信应上浮且有上限: ${risk.confidence}`)
  }
  if (!/机械故障/.test(risk.actionHint) || !/停/.test(risk.actionHint)) {
    throw new Error(`建议动作须贴合故障与停机旁证: ${risk.actionHint}`)
  }
  const stopOnly = buildRepairRisk({
    equipmentCode: 'Z-stop',
    equipmentName: 'Z',
    workshop: '成型',
    deviceId: 'd-zs',
    recurrenceMax: 0,
    recurrenceFault: '',
    stopHoursToday: 4.5,
    stopHoursRecent: 4.5,
    oeeLow: true,
    openRepairTicketId: null,
    workshopAvgStopHours: 1.0,
  })
  if (!stopOnly || stopOnly.actionHint === risk.actionHint) {
    throw new Error('不同旁证组合建议动作不得相同')
  }
  if (!/停机|均值|稼动/.test(stopOnly.actionHint)) {
    throw new Error(`停机主导动作异常: ${stopOnly.actionHint}`)
  }
  const evText = (risk.evidence || []).map((e) => e.title + e.snippet).join('|')
  if (!/门槛\s*≥\s*2/.test(evText) || !/机械故障/.test(evText)) {
    throw new Error(`风险证据须写明复发门槛与故障名: ${evText}`)
  }
  if (!/均值/.test(evText)) {
    throw new Error(`有车间均值时应写入停机对比: ${evText}`)
  }
  if (!risk.narrative || !/旁证|置信/.test(risk.narrative)) {
    throw new Error(`维修风险须带 AI 叙事: ${risk.narrative}`)
  }

  if (humanFaultLabel('DQGZ', '') !== '电气故障' || humanFaultLabel('JXGZ', '机械故障') !== '机械故障') {
    throw new Error('故障码中文化异常')
  }
  const md = formatPdmSummaryMarkdown(
    [risk, stopOnly].filter(Boolean) as import('./types.js').PdmScheduleItem[],
    {
      total: 2,
      immediate: 1,
      within3d: 2,
      within7d: 2,
      watch: 0,
      byKind: { maintain: 0, inspect: 0, repair_risk: 2 },
      overdueMaintain: 0,
      overdueInspect: 0,
    },
    '2026-12-15T12:00:00+08:00',
  )
  if (!/AI 排程要点/.test(md) || !/最急先动/.test(md)) {
    throw new Error('排程摘要须含 AI 要点段')
  }

  const actors = buildBadActors(
    [
      {
        id: '1',
        repairId: 1,
        repairCode: 'R1',
        equipmentCode: 'A',
        equipmentName: '机A',
        faultCode: 'F1',
        faultName: '卡停',
        faultDesc: '卡',
        status: '1',
        statusName: '',
        urgent: false,
        affectProduct: false,
        applyAt: '',
        applyBy: '',
        startAt: null,
        endAt: null,
        workshop: '成型',
        diagnosable: true,
      },
      {
        id: '2',
        repairId: 2,
        repairCode: 'R2',
        equipmentCode: 'A',
        equipmentName: '机A',
        faultCode: 'F1',
        faultName: '卡停',
        faultDesc: '卡',
        status: '1',
        statusName: '',
        urgent: false,
        affectProduct: false,
        applyAt: '',
        applyBy: '',
        startAt: null,
        endAt: null,
        workshop: '成型',
        diagnosable: true,
      },
      {
        id: '3',
        repairId: 3,
        repairCode: 'R3',
        equipmentCode: 'A',
        equipmentName: '机A',
        faultCode: 'F2',
        faultName: '漏油',
        faultDesc: '',
        status: '1',
        statusName: '',
        urgent: false,
        affectProduct: false,
        applyAt: '',
        applyBy: '',
        startAt: null,
        endAt: null,
        workshop: '成型',
        diagnosable: false,
      },
      {
        id: '4',
        repairId: 4,
        repairCode: 'R4',
        equipmentCode: 'B',
        equipmentName: '机B',
        faultCode: 'F1',
        faultName: '卡停',
        faultDesc: '',
        status: '1',
        statusName: '',
        urgent: false,
        affectProduct: false,
        applyAt: '',
        applyBy: '',
        startAt: null,
        endAt: null,
        workshop: '成型',
        diagnosable: false,
      },
    ],
    { riskCodes: new Set(['A']), limit: 5 },
  )
  if (actors.length !== 1 || actors[0].equipmentCode !== 'A') {
    throw new Error(`坏演员应只出达复发门槛的机台: ${JSON.stringify(actors)}`)
  }
  if (actors[0].ticketCount !== 3 || actors[0].topFaultCount !== 2 || actors[0].topFault !== '卡停') {
    throw new Error(`坏演员计数异常: ${JSON.stringify(actors[0])}`)
  }
  if (!actors[0].inRiskQueue) throw new Error('A 应标记已在风险队列')

  const { filterBadActorsForWorkshop } = await import('./pdm_schedule.js')
  const aligned = buildBadActors(
    [
      {
        id: 'w1',
        repairId: 11,
        repairCode: 'RW1',
        equipmentCode: 'LG029',
        equipmentName: '锣机 029',
        faultCode: 'F',
        faultName: '卡刀',
        faultDesc: '',
        status: '1',
        statusName: '',
        urgent: false,
        affectProduct: false,
        applyAt: '',
        applyBy: '',
        startAt: null,
        endAt: null,
        workshop: '',
        diagnosable: true,
      },
      {
        id: 'w2',
        repairId: 12,
        repairCode: 'RW2',
        equipmentCode: 'LG029',
        equipmentName: '锣机 029',
        faultCode: 'F',
        faultName: '卡刀',
        faultDesc: '',
        status: '1',
        statusName: '',
        urgent: false,
        affectProduct: false,
        applyAt: '',
        applyBy: '',
        startAt: null,
        endAt: null,
        workshop: '报修单异名',
        diagnosable: true,
      },
    ],
    {
      riskCodes: new Set(['LG029']),
      workshopByCode: new Map([['LG029', '成型车间']]),
    },
  )
  if (aligned[0]?.workshop !== '成型车间') {
    throw new Error(`坏演员车间须对齐设备产线: ${JSON.stringify(aligned[0])}`)
  }
  const keptByCode = filterBadActorsForWorkshop(
    [{ ...aligned[0], workshop: '' }],
    '成型车间',
    new Set(['LG029']),
  )
  if (keptByCode.length !== 1) {
    throw new Error('切车间时占比应按设备码保留，不得因报修单车间空/不一致滤空')
  }
  const dropped = filterBadActorsForWorkshop(
    [{ ...aligned[0], workshop: '钻孔车间', equipmentCode: 'OTHER' }],
    '成型车间',
    new Set(['LG029']),
  )
  if (dropped.length !== 0) throw new Error('他车间设备不得误入占比')

  const blocked = buildRepairRisk({
    equipmentCode: 'Z',
    equipmentName: 'Z',
    workshop: '',
    deviceId: 'd-z',
    recurrenceMax: 5,
    recurrenceFault: 'x',
    stopHoursToday: 3,
    stopHoursRecent: 3,
    oeeLow: true,
    openRepairTicketId: 'repair-1',
  })
  if (blocked) throw new Error('已有开修单不得生成 repair_risk')

  const { normalizeMaintTaskRow } = await import('./adapters/mes_maintain.js')
  const mapped = normalizeMaintTaskRow(
    {
      CWC_NO: '88.1/A',
      CWC_NAME: '线A',
      CTEMP_NAME: '月保',
      CTEMP_NO: 'RULE_MAINTAIN_X',
      CTASK_TAG: '1次/季->第1次',
      CTASK_STAND_TIME_S: '2026-10-01 08:00:00.000',
      CTASK_STAND_TIME_E: '2026-12-14 08:00:00.000',
      CID: '99',
      CPARENT_WC_NO: 'ZK',
    },
    'maintain',
  )
  if (!mapped || mapped.equipmentCode !== '88.1/A' || !mapped.dueRaw) {
    throw new Error('保养行归一化失败')
  }
  if (mapped.cycleTag !== '1次/季->第1次' || !mapped.snippet.includes('周期')) {
    throw new Error(`保养周期/摘要未取证: ${mapped.snippet}`)
  }
  const insp = normalizeMaintTaskRow(
    {
      CID: '1300608029360027',
      CWC_NO: '88.397.000006/1-DT-ZH-027',
      CWC_NAME: '1#显影机',
      CTEMP_NAME: '阻焊显影机点检&保养记录表',
      CTEMP_NO: 'RULE_PM_TEMP_X',
      CTASK_TAG: '3次/班->第1次',
      CTASK_STAND_TIME_S: '2026-12-15 07:50:00.000',
      CTASK_STAND_TIME_E: '2026-12-15 11:50:00.000',
      CSTATUS: '1',
    },
    'inspect',
  )
  if (!insp || insp.dueRaw !== '2026-12-15 11:50:00.000' || insp.cycleTag !== '3次/班->第1次') {
    throw new Error(`点检鼎泰字段映射失败: ${JSON.stringify(insp)}`)
  }
  if (insp.gaps.length) throw new Error(`点检有完整窗不应 gaps: ${insp.gaps.join(',')}`)
  const legacy = normalizeMaintTaskRow(
    {
      CWC_NO: '88.1/B',
      TemplateName: '旧键月保',
      CVALID_TIME: '2026-12-14',
      CID: 'legacy-1',
    },
    'maintain',
  )
  if (!legacy || !legacy.dueRaw) throw new Error('旧键 TemplateName/CVALID_TIME 应仍可用')
  const noCode = normalizeMaintTaskRow({ TemplateName: 'x' }, 'maintain')
  if (noCode) throw new Error('无设备编码应丢弃')

  const sum = summarizePdmItems([
    {
      id: '1',
      deviceId: 'a',
      equipmentCode: 'a',
      equipmentName: 'a',
      workshop: '',
      kind: 'maintain',
      windowDays: 0,
      priority: 'high',
      reasonSummary: '',
      actionHint: '',
      confidence: 0.8,
      dueAt: '2026-12-14',
      overdueDays: 1,
      openRepairTicketId: null,
      evidence: [],
      gaps: [],
    },
  ])
  if (sum.immediate !== 1 || sum.overdueMaintain !== 1) {
    throw new Error(`汇总口径异常: ${JSON.stringify(sum)}`)
  }
  const { sortPdmItems } = await import('./pdm_schedule.js')
  const sorted = sortPdmItems([
    {
      id: 'm',
      deviceId: 'm',
      equipmentCode: 'm',
      equipmentName: 'm',
      workshop: '',
      kind: 'maintain',
      windowDays: 0,
      priority: 'medium',
      reasonSummary: '',
      actionHint: '',
      confidence: 0.8,
      dueAt: null,
      overdueDays: null,
      openRepairTicketId: null,
      evidence: [],
      gaps: [],
    },
    {
      id: 'h',
      deviceId: 'h',
      equipmentCode: 'h',
      equipmentName: 'h',
      workshop: '',
      kind: 'repair_risk',
      windowDays: 3,
      priority: 'high',
      reasonSummary: '',
      actionHint: '',
      confidence: 0.55,
      dueAt: null,
      overdueDays: null,
      openRepairTicketId: null,
      evidence: [],
      gaps: [],
    },
  ])
  if (sorted[0].id !== 'h') throw new Error('高风险须排在最前')

  process.env.DSH_DEVICE_ASSIST_FORCE_MOCK = '1'
  const root = join(tmpdir(), `dsh-device-assist-pdm-${Date.now()}`)
  mkdirSync(root, { recursive: true })
  process.env.DSH_DEVICE_ASSIST_HOME = root
  try {
    const { listPdmSchedule } = await import('./pdm_schedule.js')
    const { clearPdmScheduleCache } = await import('./pdm_schedule.js')
    clearPdmScheduleCache()
    const out = await listPdmSchedule({ maxWindowDays: 7, pageSize: 50 })
    if (!out.summary || typeof out.summary.immediate !== 'number') {
      throw new Error('mock 排程缺 summary')
    }
    // 无证据不得硬塞假条目：允许 0 条，但结构须完整
    if (!Array.isArray(out.items)) throw new Error('items 须为数组')
  } finally {
    rmSync(root, { recursive: true, force: true })
    delete process.env.DSH_DEVICE_ASSIST_HOME
  }

  console.log(JSON.stringify({ ok: true, path: 'pdm-schedule-windows' }, null, 2))
}

async function testPdmFeedbackLoop(): Promise<void> {
  const root = join(tmpdir(), `dsh-device-assist-pdm-fb-${Date.now()}`)
  mkdirSync(root, { recursive: true })
  try {
    const {
      notePdmSuggestions,
      applyPdmFeedback,
      readPdmLoopStats,
      readPdmFeedbackMap,
    } = await import('./pdm_feedback.js')

    const skipped = notePdmSuggestions(root, [
      {
        id: 'mes-only',
        kind: 'inspect',
        equipmentCode: 'X1',
        equipmentName: '今日到期未逾期',
        windowDays: 0,
        overdueDays: 0,
      },
    ])
    if (skipped !== 0) throw new Error('未逾期日历待办不得记入 AI 建议')

    const n = notePdmSuggestions(root, [
      {
        id: 'pdm-a',
        kind: 'maintain',
        equipmentCode: 'A1',
        equipmentName: '线体A',
        overdueDays: 2,
      },
      {
        id: 'pdm-b',
        kind: 'repair_risk',
        equipmentCode: 'B1',
        equipmentName: '线体B',
      },
    ])
    if (n !== 2) throw new Error(`AI 建议记账条数异常: ${n}`)
    const again = notePdmSuggestions(root, [
      { id: 'pdm-a', kind: 'maintain', overdueDays: 2 },
    ])
    if (again !== 0) throw new Error('同 id 不得重复计入建议')

    const hitEarly = applyPdmFeedback(root, { id: 'pdm-a', action: 'hit' })
    if (hitEarly.ok) throw new Error('未采纳不得标命中')

    const forge = applyPdmFeedback(root, {
      id: 'pdm-forged-never-noted',
      action: 'adopt',
      kind: 'repair_risk',
      equipmentCode: 'FAKE',
    })
    if (forge.ok || forge.code !== 'not_suggested') {
      throw new Error('禁止凭空造 AI 建议行再采纳')
    }

    const ad = applyPdmFeedback(root, { id: 'pdm-a', action: 'adopt' })
    if (!ad.ok) throw new Error(ad.detail)
    const ad2 = applyPdmFeedback(root, { id: 'pdm-a', action: 'adopt' })
    if (ad2.ok || ad2.code !== 'already_adopted') throw new Error('重复采纳应拒绝')

    const hit = applyPdmFeedback(root, { id: 'pdm-a', action: 'hit' })
    if (!hit.ok) throw new Error(hit.detail)
    const fa = applyPdmFeedback(root, { id: 'pdm-a', action: 'false_alarm' })
    if (fa.ok) throw new Error('命中终态后不得改误报')

    const adB = applyPdmFeedback(root, { id: 'pdm-b', action: 'adopt' })
    if (!adB.ok) throw new Error(adB.detail)
    const falseB = applyPdmFeedback(root, { id: 'pdm-b', action: 'false_alarm' })
    if (!falseB.ok) throw new Error(falseB.detail)

    const stats = readPdmLoopStats(root, 30, 88)
    if (
      stats.mesOpen !== 88 ||
      stats.suggestions !== 2 ||
      stats.adopted !== 2 ||
      stats.hits !== 1 ||
      stats.falseAlarms !== 1 ||
      stats.adoptRatePct !== 100 ||
      stats.hitRatePct !== 50
    ) {
      throw new Error(`闭环统计异常: ${JSON.stringify(stats)}`)
    }
    const map = readPdmFeedbackMap(root)
    if (!map['pdm-a']?.adopted || map['pdm-a'].outcome !== 'hit' || map['pdm-a'].tier !== 'ai') {
      throw new Error('feedbackMap 命中态异常')
    }
    if (map['pdm-b']?.outcome !== 'false_alarm') {
      throw new Error('feedbackMap 误报态异常')
    }

    const { calibrateEquipmentsFromOutcomes } = await import('./pdm_feedback.js')
    const none = calibrateEquipmentsFromOutcomes([
      { equipmentCode: 'E1', outcome: 'false_alarm', outcomeAt: '2026-12-15T10:00:00+08:00' },
    ], { nowYmd: '2026-12-15' })
    if (none.length) throw new Error('单条闭环不得回灌')

    const cal = calibrateEquipmentsFromOutcomes(
      [
        { equipmentCode: 'E1', outcome: 'false_alarm', outcomeAt: '2026-12-14T10:00:00+08:00' },
        { equipmentCode: 'E1', outcome: 'false_alarm', outcomeAt: '2026-12-15T10:00:00+08:00' },
        { equipmentCode: 'E2', outcome: 'hit', outcomeAt: '2026-12-14T10:00:00+08:00' },
        { equipmentCode: 'E2', outcome: 'hit', outcomeAt: '2026-12-15T10:00:00+08:00' },
      ],
      { nowYmd: '2026-12-15' },
    )
    const e1 = cal.find((c) => c.equipmentCode === 'E1')
    const e2 = cal.find((c) => c.equipmentCode === 'E2')
    if (!e1 || e1.recurrenceBump !== 1 || !(e1.confidenceDelta < 0)) {
      throw new Error(`误报回灌异常: ${JSON.stringify(e1)}`)
    }
    if (!e2 || e2.recurrenceBump !== 0 || !(e2.confidenceDelta > 0)) {
      throw new Error(`命中回灌异常: ${JSON.stringify(e2)}`)
    }

    const { buildScheduleWindowHint, buildRepairRisk } = await import('./pdm_schedule.js')
    const hint = buildScheduleWindowHint({
      kind: 'repair_risk',
      windowDays: 0,
      priority: 'high',
      stopHoursToday: 2,
      workshopAvgStopHours: 0.5,
    })
    if (!/本班内/.test(hint) || !/停机时段/.test(hint)) {
      throw new Error(`可排窗话术异常: ${hint}`)
    }
    const bumpedOut = buildRepairRisk({
      equipmentCode: 'E1',
      equipmentName: 'E1',
      workshop: '成型',
      deviceId: 'd-e1',
      recurrenceMax: 2,
      recurrenceFault: '电气故障',
      stopHoursToday: 0,
      stopHoursRecent: 0,
      oeeLow: false,
      openRepairTicketId: null,
      recurrenceBump: 1,
    })
    if (bumpedOut) throw new Error('门槛+1 后复发=2 不得再出风险条')
    const bumpedIn = buildRepairRisk({
      equipmentCode: 'E1',
      equipmentName: 'E1',
      workshop: '成型',
      deviceId: 'd-e1',
      recurrenceMax: 3,
      recurrenceFault: '电气故障',
      stopHoursToday: 0,
      stopHoursRecent: 0,
      oeeLow: false,
      openRepairTicketId: null,
      recurrenceBump: 1,
      calibrationNote: '误报 2/2，门槛+1',
    })
    if (!bumpedIn || !bumpedIn.scheduleWindowHint || !bumpedIn.calibrationNote) {
      throw new Error('回灌后仍达门槛须带可排窗与回灌说明')
    }
    if (!/门槛\s*≥\s*3/.test((bumpedIn.evidence || []).map((e) => e.snippet).join('|'))) {
      throw new Error('证据须写明回灌后门槛')
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }

  console.log(JSON.stringify({ ok: true, path: 'pdm-feedback-loop' }, null, 2))
}

async function testMustDecideMerge(): Promise<void> {
  const baseHealth = (over: Partial<HealthSnapshot>): HealthSnapshot => ({
    deviceId: 'x',
    score: 60,
    level: 'watch',
    confidence: 0.5,
    oee: 0.7,
    availability: 0.8,
    performance: 0.8,
    quality: 0.9,
    openAlarms: 0,
    criticalAlarms: 0,
    updatedAt: '2026-01-01T00:00:00+08:00',
    reasons: [],
    formulaNote: 'test',
    downtimeRisk: 40,
    degradeSlope: 0,
    lossYuanPerShift: 0,
    unplannedStopHours: 0,
    pdmWindowDays: 5,
    leaderHint: '',
    ...over,
  })

  const devices: Array<DeviceRecord & { health: HealthSnapshot }> = [
    {
      id: 'dev-a',
      name: 'A机',
      line: '一车间',
      assetCode: 'A1',
      mesCode: 'A1',
      costCenter: '',
      model: '',
      vendor: '',
      online: false,
      updatedAt: '2026-01-01T00:00:00+08:00',
      health: baseHealth({
        deviceId: 'dev-a',
        level: 'offline',
        downtimeRisk: 90,
        pdmWindowDays: 99,
        leaderHint: '离线',
      }),
    },
    {
      id: 'dev-b',
      name: 'B机',
      line: '一车间',
      assetCode: 'B1',
      mesCode: 'B1',
      costCenter: '',
      model: '',
      vendor: '',
      online: true,
      updatedAt: '2026-01-01T00:00:00+08:00',
      health: baseHealth({
        deviceId: 'dev-b',
        level: 'alarm',
        criticalAlarms: 1,
        downtimeRisk: 75,
        pdmWindowDays: 2,
        leaderHint: '维修未闭环',
      }),
    },
  ]

  const pdmImmediate: PdmScheduleItem[] = [
    {
      id: 'pdm-b-maint',
      deviceId: 'dev-b',
      equipmentCode: 'B1',
      equipmentName: 'B机',
      workshop: '一车间',
      kind: 'maintain',
      windowDays: 0,
      priority: 'high',
      reasonSummary: '今日到期保养',
      actionHint: '本班关单',
      evidence: [],
      gaps: [],
      dueAt: null,
      overdueDays: 0,
      confidence: 0.8,
      openRepairTicketId: 'repair-b-1',
    },
    {
      id: 'pdm-c-risk',
      deviceId: 'dev-c',
      equipmentCode: 'C1',
      equipmentName: 'C机',
      workshop: '二车间',
      kind: 'repair_risk',
      windowDays: 0,
      priority: 'medium',
      reasonSummary: '复发旁证',
      actionHint: '先核对联机',
      evidence: [],
      gaps: [],
      dueAt: null,
      overdueDays: 0,
      confidence: 0.6,
      openRepairTicketId: null,
    },
  ]

  const rows = buildMustDecideToday({ devices, pdmImmediate, limit: 6 })
  if (!rows.length) throw new Error('mustDecide empty')
  if (rows.length > 6) throw new Error('mustDecide over limit')

  const b = rows.find((r) => r.deviceId === 'dev-b')
  if (!b) throw new Error('B机应入必断（矩阵+预测）')
  if (!b.sources.includes('matrix') || !b.sources.includes('pdm')) {
    throw new Error('B机应合并 matrix+pdm')
  }
  if (b.goto !== 'rca' || b.openRepairTicketId !== 'repair-b-1') {
    throw new Error('有开修单须 goto=rca')
  }

  const c = rows.find((r) => r.deviceId === 'dev-c' || r.name === 'C机')
  if (!c) throw new Error('C机预测立即应入表')
  if (c.goto === 'rca') throw new Error('无开修单不得 goto=rca')
  if (c.goto !== 'reports') throw new Error('纯预测立即应 goto=reports')

  const a = rows.find((r) => r.deviceId === 'dev-a')
  if (!a) throw new Error('离线 A机应入表')
  if (a.goto === 'rca') throw new Error('离线无开修单不得进 rca')

  console.log(
    JSON.stringify(
      { ok: true, path: 'must-decide', n: rows.length, top: rows[0]?.name },
      null,
      2,
    ),
  )
}

async function testKbMissGuide(): Promise<void> {
  const empty = buildKbMissGuide({ faultDesc: '', kbError: 'empty_fault_desc' })
  if (!empty.missing.some((m) => /故障现象|CREPAIR_DESC/.test(m))) {
    throw new Error('空描述应提示缺 CREPAIR_DESC')
  }
  if (!empty.suggest.length) throw new Error('空描述应有补全建议')

  const process = buildKbMissGuide({
    faultDesc: '重复开单',
    kbError: 'process_only_desc',
  })
  if (!process.missing.some((m) => /真实设备故障/.test(m))) {
    throw new Error('流程话应提示缺真实现象')
  }

  const ticket: RepairTicket = {
    id: 'r1',
    repairId: 1,
    repairCode: 'WX-1',
    equipmentCode: 'E1',
    equipmentName: '钻机1',
    faultCode: 'JXGZ',
    faultName: '机械故障',
    faultDesc: '主轴异响停转',
    status: '3',
    statusName: '维修中',
    urgent: false,
    affectProduct: false,
    applyAt: '2026-01-01',
    applyBy: 'u',
    startAt: null,
    endAt: null,
    workshop: '钻孔',
    diagnosable: true,
  }
  const withSim = buildKbMissGuide({
    faultDesc: '主轴异响停转',
    faultCode: 'JXGZ',
    kbError: 'kb_no_hit',
    similar: [{ ticket, score: 0.72, why: '同机同描述' }],
  })
  if (withSim.similar.length !== 1) throw new Error('应带出相似单对照')
  if (withSim.similar[0].repairCode !== 'WX-1') throw new Error('相似单号不对')
  // 描述已含部位+现象时，缺的是知识库条目本身，不得编造换件
  if (withSim.suggest.some((s) => /更换轴承|换件清单/.test(s))) {
    throw new Error('空态禁止编造换件')
  }

  const short = buildKbMissGuide({ faultDesc: '坏了', kbError: 'kb_no_hit' })
  if (!short.missing.some((m) => /部位|现象|过短/.test(m))) {
    throw new Error('过短描述应提示缺部位/现象')
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        path: 'kb-miss-guide',
        emptyMissing: empty.missing.length,
        sim: withSim.similar.length,
      },
      null,
      2,
    ),
  )
}

async function testNoSilentMock(): Promise<void> {
  const root = join(tmpdir(), `dsh-device-assist-nosilent-${Date.now()}`)
  mkdirSync(root, { recursive: true })
  const prevHome = process.env.DSH_DEVICE_ASSIST_HOME
  const prevForce = process.env.DSH_DEVICE_ASSIST_FORCE_MOCK
  process.env.DSH_DEVICE_ASSIST_HOME = root
  delete process.env.DSH_DEVICE_ASSIST_FORCE_MOCK
  try {
    const { resolveLiveSource: resolve } = await import('./adapters/device_api.js')
    if (resolve() === 'mock') {
      throw new Error('未显式 forceMock 时不得静默走演示厂')
    }
    if (resolve() !== 'mes' && resolve() !== 'api') {
      throw new Error(`无真源配置时期望 mes/api，实际 ${resolve()}`)
    }
  } finally {
    if (prevHome == null) delete process.env.DSH_DEVICE_ASSIST_HOME
    else process.env.DSH_DEVICE_ASSIST_HOME = prevHome
    if (prevForce == null) delete process.env.DSH_DEVICE_ASSIST_FORCE_MOCK
    else process.env.DSH_DEVICE_ASSIST_FORCE_MOCK = prevForce
    rmSync(root, { recursive: true, force: true })
  }
  console.log(JSON.stringify({ ok: true, path: 'no-silent-mock' }, null, 2))
}

async function testRepairHitGate(): Promise<void> {
  const {
    consumeRepairDiagnoseHit,
    noteRepairDiagnosePendingHit,
  } = await import('./metrics.js')

  const empty = consumeRepairDiagnoseHit('', '')
  if (empty.ok) throw new Error('empty ticket must fail hit gate')

  const miss = consumeRepairDiagnoseHit('t-miss', '2026-12-15T00:00:00+08:00')
  if (miss.ok || miss.code !== 'not_diagnosed') {
    throw new Error('unregistered diagnose must not count hit')
  }

  noteRepairDiagnosePendingHit('t1', 'asof-a', false)
  const ineligible = consumeRepairDiagnoseHit('t1', 'asof-a')
  if (ineligible.ok || ineligible.code !== 'empty') {
    throw new Error('empty diagnose must not count hit')
  }

  noteRepairDiagnosePendingHit('t2', 'asof-b', true)
  const stale = consumeRepairDiagnoseHit('t2', 'asof-wrong')
  if (stale.ok || stale.code !== 'stale') {
    throw new Error('mismatched asOf must be stale')
  }

  const ok1 = consumeRepairDiagnoseHit('t2', 'asof-b')
  if (!ok1.ok) throw new Error('eligible pending should consume once')
  const ok2 = consumeRepairDiagnoseHit('t2', 'asof-b')
  if (ok2.ok || ok2.code !== 'not_diagnosed') {
    throw new Error('hit gate must be single-use')
  }

  console.log(JSON.stringify({ ok: true, path: 'repair-hit-gate' }, null, 2))
}


async function testAskPlanValidation(): Promise<void> {
  const { ASK_CHIPS, ASK_METRICS } = await import('./ask_catalog.js')
  const { findAskChip, generateAskPlan, matchDeterministicClarify, validatePlan } = await import(
    './ask_plan.js'
  )
  const { LlmError } = await import('./llm.js')

  if (ASK_METRICS.length !== 11) throw new Error(`metric catalog expected 11, got ${ASK_METRICS.length}`)
  if (ASK_CHIPS.length !== 10) throw new Error(`chip catalog expected 10, got ${ASK_CHIPS.length}`)
  if (!ASK_METRICS.some((m) => m.id === 'downtime_daily_nonplan')) {
    throw new Error('missing downtime_daily_nonplan metric')
  }
  {
    const byDay = integrateEapUnplannedByDay(
      [
        { CMACHINE_TIME: '2026-12-16 08:00:00', CREAL_STATUS: 'STOP' },
        { CMACHINE_TIME: '2026-12-16 08:30:00', CREAL_STATUS: 'STOP' },
        { CMACHINE_TIME: '2026-12-16 09:00:00', CREAL_STATUS: 'WORK' },
        { CMACHINE_TIME: '2026-12-17 10:00:00', CREAL_STATUS: 'OFFLINE' },
        { CMACHINE_TIME: '2026-12-17 10:30:00', CREAL_STATUS: 'OFFLINE' },
      ],
      '2026-12-16',
      '2026-12-17',
    )
    // 与今日停机同规则：同状态长间隔可计满；变状态长间隔只计 60s → 16 日约 1800+60
    if (Math.abs((byDay.get('2026-12-16') || 0) - 1860) > 1) {
      throw new Error(`integrateEap day16 expected ~1860, got ${byDay.get('2026-12-16')}`)
    }
    if (Math.abs((byDay.get('2026-12-17') || 0) - 1860) > 1) {
      throw new Error(`integrateEap day17 expected ~1860, got ${byDay.get('2026-12-17')}`)
    }
    if (byDay.has('2026-12-15')) throw new Error('integrateEap must not invent days outside points')
    const oeeDays = integrateOeeHourlyUnplannedByDay(
      [
        { CMACHINE_NAME: 'ROU001', CDATE: '2026-12-16 08:00:00', CSTOP: 600, COFFLINE: 0, CALARM: 0 },
        { CMACHINE_NAME: 'ROU001', CDATE: '2026-12-16 09:00:00', CSTOP: 120, COFFLINE: 60, CALARM: 0 },
        { CMACHINE_NAME: 'ROU002', CDATE: '2026-12-16 08:00:00', CSTOP: 9999, COFFLINE: 0, CALARM: 0 },
        { CMACHINE_NAME: 'ROU001', CDATE: '2026-12-15 08:00:00', CSTOP: 100, COFFLINE: 0, CALARM: 0 },
      ],
      'ROU001',
      '2026-12-16',
      '2026-12-17',
    )
    if (oeeDays.get('2026-12-16') !== 780) {
      throw new Error(`oee hourly day16 expected 780, got ${oeeDays.get('2026-12-16')}`)
    }
    if (oeeDays.has('2026-12-15')) throw new Error('oee hourly must not keep out-of-window day')
    if (capDeviceDaySeconds(90000, '2026-12-01', new Date('2026-12-18T00:00:00Z')) !== 86400) {
      throw new Error('cap past day must be 24h')
    }
  }
  for (const chip of ASK_CHIPS) {
    const hit = findAskChip(chip.question)
    if (!hit || hit.id !== chip.id) throw new Error(`chip lookup failed: ${chip.id}`)
    const v = validatePlan(chip.plan)
    if (!v.ok) throw new Error(`chip plan invalid: ${chip.id} ${v.message}`)
  }

  const badPlans: Array<[string, unknown, string]> = [
    ['sql top key', { metric: 'device_count', sql: 'select 1' }, 'invalid_plan'],
    ['forbidden key', { metric: 'device_count', filters: { endpoints: ['x'] } }, 'invalid_plan'],
    ['url value', { metric: 'device_count', filters: { equipment: ['http://evil/x'] } }, 'invalid_plan'],
    ['api path', { metric: 'device_count', filters: { equipment: ['/api/md/formdata/Page'] } }, 'invalid_plan'],
    ['sql value', { metric: 'device_count', filters: { equipment: ['select * from t'] } }, 'invalid_plan'],
    ['pid value', { metric: 'device_count', filters: { equipment: ['pid: 234748346933318'] } }, 'invalid_plan'],
    ['condition value', { metric: 'device_count', filters: { equipment: ['type=MONITOR'] } }, 'invalid_plan'],
    ['unknown metric', { metric: 'secret_metric' }, 'unsupported_metric'],
    ['unsupported dim', { metric: 'device_count', groupBy: ['status'] }, 'unsupported_dimension'],
    ['too many dims', { metric: 'device_status_current', groupBy: ['workshop', 'status', 'equipment'] }, 'invalid_plan'],
    ['filter not allowed', { metric: 'device_count', filters: { status: ['停机'] } }, 'invalid_plan'],
    ['bad status enum', { metric: 'device_status_current', filters: { status: ['乱写'] } }, 'invalid_plan'],
    ['urgent not bool', { metric: 'repair_count', filters: { urgent: 'yes' } }, 'invalid_plan'],
    ['current with time', { metric: 'device_status_current', time: { preset: 'today' } }, 'invalid_plan'],
    ['today with last7d', { metric: 'downtime_today_nonplan', time: { preset: 'last7d' } }, 'invalid_plan'],
    [
      'custom over limit',
      { metric: 'repair_count', time: { preset: 'custom', from: '2026-01-01', to: '2026-02-15' } },
      'over_limit',
    ],
    [
      'custom reversed',
      { metric: 'repair_count', time: { preset: 'custom', from: '2026-02-15', to: '2026-02-01' } },
      'invalid_plan',
    ],
    ['unknown top key', { metric: 'device_count', foo: 1 }, 'invalid_plan'],
    ['time extra key', { metric: 'repair_count', time: { preset: 'last7d', from: '2026-01-01' } }, 'invalid_plan'],
  ]
  for (const [name, raw, code] of badPlans) {
    const r = validatePlan(raw)
    if (r.ok) throw new Error(`expected reject: ${name}`)
    if (r.code !== code) throw new Error(`expected ${code} for ${name}, got ${r.code}`)
  }

  const normStatus = validatePlan({ metric: 'device_status_current', filters: { status: ['工作中'] } })
  if (!normStatus.ok || normStatus.plan.filters?.status?.[0] !== '运行中') {
    throw new Error('status alias 工作中 should normalize to 运行中')
  }
  const normUrgent = validatePlan({ metric: 'repair_count', filters: { urgent: true }, limit: 999 })
  if (!normUrgent.ok || normUrgent.plan.filters?.urgent !== true || normUrgent.plan.limit !== 50) {
    throw new Error('urgent/limit normalization failed')
  }
  const normLow = validatePlan({ metric: 'repair_count', limit: 0 })
  if (!normLow.ok || normLow.plan.limit !== 1) throw new Error('limit lower bound should clamp to 1')

  const clarify = matchDeterministicClarify('今天停机多少？')
  if (!clarify || clarify.options.length !== 3) throw new Error('ambiguous downtime question must clarify')
  for (const opt of clarify.options) {
    const v = validatePlan(opt.plan)
    if (!v.ok) throw new Error(`clarify option plan invalid: ${opt.label}`)
  }
  if (matchDeterministicClarify('今天非计划停机累计时长') !== null) {
    throw new Error('disambiguated cumulative duration must not clarify')
  }
  if (matchDeterministicClarify('今天停机的设备状态') !== null) {
    throw new Error('disambiguated status question must not clarify')
  }

  let llmCalls = 0
  const chipOutcome = await generateAskPlan('今天非计划停机最久的前 10 台设备', null, {
    llm: async () => {
      llmCalls += 1
      throw new Error('chip must not call llm')
    },
  })
  if (chipOutcome.kind !== 'plan' || chipOutcome.plan.metric !== 'downtime_today_nonplan' || llmCalls !== 0) {
    throw new Error('chip must bypass llm')
  }

  const validPlan = await generateAskPlan('设备共多少台', null, {
    llm: async () => '```json\n{"metric":"device_count"}\n```',
  })
  if (validPlan.kind !== 'plan' || validPlan.plan.metric !== 'device_count') {
    throw new Error('llm valid plan should parse')
  }

  let attempts = 0
  const retryPlan = await generateAskPlan('各车间设备数量', null, {
    llm: async () => {
      attempts += 1
      return attempts === 1 ? '不是 JSON' : '{"metric":"device_count","groupBy":["workshop"]}'
    },
  })
  if (retryPlan.kind !== 'plan' || attempts !== 2 || retryPlan.plan.groupBy?.[0] !== 'workshop') {
    throw new Error(`retry once after invalid plan failed: attempts=${attempts}`)
  }

  let badAttempts = 0
  const badPlan = await generateAskPlan('查一下数据', null, {
    llm: async () => {
      badAttempts += 1
      return '{"metric":"device_count","sql":"select * from x"}'
    },
  })
  if (badPlan.kind !== 'error' || badPlan.code !== 'invalid_plan' || badAttempts !== 2) {
    throw new Error(`invalid llm plan must retry once then fail: attempts=${badAttempts}`)
  }

  const llmClarify = await generateAskPlan('各车间情况', null, {
    llm: async () =>
      JSON.stringify({
        needClarify: '看哪个指标？',
        options: [
          { label: '设备数', plan: { metric: 'device_count' } },
          { label: '停机排行', plan: { metric: 'downtime_today_nonplan', groupBy: ['equipment'], limit: 10 } },
        ],
      }),
  })
  if (llmClarify.kind !== 'clarify' || llmClarify.clarify.options.length !== 2) {
    throw new Error('llm clarify object should validate')
  }

  const notConfigured = await generateAskPlan('各车间设备情况', null, {
    llm: async () => {
      throw new LlmError('not_configured', '未配置对话模型')
    },
  })
  if (
    notConfigured.kind !== 'error' ||
    notConfigured.code !== 'not_configured' ||
    !String(notConfigured.hint || '').includes('deepseek')
  ) {
    throw new Error('LlM not_configured should map with hint')
  }

  console.log(JSON.stringify({ ok: true, path: 'ask-plan-validate' }, null, 2))
}

async function testAskExecuteInjected(): Promise<void> {
  const { buildAskCatalogPayload, formatAskAnswerMarkdown, runAskPlan, runAskQuestion } = await import(
    './ask_narrate.js'
  )
  type AskAnswerT = Awaited<ReturnType<typeof runAskPlan>>

  const now = new Date('2026-12-17T04:00:00Z')
  const mkDev = (code: string, name: string, line: string): DeviceRecord => ({
    id: `dt-${code}`,
    name,
    line,
    assetCode: code,
    mesCode: code,
    costCenter: line,
    model: '—',
    vendor: '—',
    online: true,
    updatedAt: '2026-12-17T00:00:00+08:00',
  })
  const d1 = mkDev('ROU001', '锣机001', '成型车间')
  const d2 = mkDev('ROU002', '锣机002', '成型车间')
  const d3 = mkDev('ROU003', '钻孔003', '钻孔车间')
  const ledger: DeviceRecord[] = [d1, d2, d3, { ...d1, id: 'dt-ROU001-dup' }]
  const devices: DeviceRecord[] = [d1, d2, d3]
  const byId = new Map(devices.map((d) => [d.id, d] as const))
  const byCode = new Map(devices.map((d) => [d.assetCode, d] as const))
  const live: MesPdmContext['live'] = new Map([
    ['ROU001', { status: '停机中', oee: 0, progress: 0 }],
    ['ROU002', { status: '工作中', oee: 0.85, progress: 0.4 }],
    ['ROU003', { status: '工作中', oee: Number.NaN, progress: 0 }],
  ])
  const stopByCode: MesPdmContext['stopByCode'] = new Map([
    ['ROU001', { seconds: 3660, parts: { stop: 3660, offline: 0, alarm: 0 }, line: '成型车间', source: 'eap_record' }],
    ['ROU002', { seconds: 1800, parts: { stop: 1200, offline: 300, alarm: 300 }, line: '成型车间', source: 'eap_record' }],
    ['ROU999', { seconds: 5400, parts: { stop: 5400, offline: 0, alarm: 0 }, line: '成型车间', source: 'eap_record' }],
  ])
  const repairOpenByCode: MesPdmContext['repairOpenByCode'] = new Map([
    ['ROU001', { errorName: '主轴故障', statusName: '待派工' }],
  ])
  const maintRaw: MesPdmContext['maintRaw'] = [
    { CID: 'M-OVER', CWC_NO: 'ROU002', CWC_NAME: '锣机002', CTEMP_NAME: '月度保养', CTEMP_NO: 'T1', CTASK_STAND_TIME_E: '2026-12-15 23:59:59.000', CPARENT_WC_NO: '成型车间' },
    { CID: 'M-TODAY', CWC_NO: 'ROU002', CWC_NAME: '锣机002', CTEMP_NAME: '月度保养', CTEMP_NO: 'T1', CTASK_STAND_TIME_E: '2026-12-17 23:59:59.000', CPARENT_WC_NO: '成型车间' },
    { CID: 'M-3D', CWC_NO: 'ROU003', CWC_NAME: '钻孔003', CTEMP_NAME: '周保养', CTEMP_NO: 'T2', CTASK_STAND_TIME_E: '2026-12-19 23:59:59.000', CPARENT_WC_NO: '钻孔车间' },
    { CID: 'M-7D', CWC_NO: 'ROU001', CWC_NAME: '锣机001', CTEMP_NAME: '周保养', CTEMP_NO: 'T2', CTASK_STAND_TIME_E: '2026-12-23 23:59:59.000', CPARENT_WC_NO: '成型车间' },
    { CID: 'M-UNDATED', CWC_NO: 'ROU001', CWC_NAME: '锣机001', CTEMP_NAME: '无日期保养' },
    { CID: 'M-FAR', CWC_NO: 'ROU003', CWC_NAME: '钻孔003', CTEMP_NAME: '季度保养', CTASK_STAND_TIME_E: '2027-01-20 23:59:59.000', CPARENT_WC_NO: '钻孔车间' },
    { CID: 'M-DONE', CWC_NO: 'ROU001', CSTATUS_NAME: '已完成', CTEMP_NAME: '月度保养' },
  ]
  const inspRaw: MesPdmContext['inspRaw'] = [
    { CID: 'P-OVER', CWC_NO: 'ROU001', CWC_NAME: '锣机001', CTEMP_NAME: '开班点检', CTEMP_NO: 'P1', CTASK_STAND_TIME_E: '2026-12-16 11:50:00.000', CPARENT_WC_NO: '成型车间', CSTATUS: '1' },
    { CID: 'P-TODAY', CWC_NO: 'ROU002', CWC_NAME: '锣机002', CTEMP_NAME: '开班点检', CTEMP_NO: 'P1', CTASK_STAND_TIME_E: '2026-12-17 11:50:00.000', CPARENT_WC_NO: '成型车间', CSTATUS: '1' },
  ]
  const ctx: MesPdmContext = {
    devices,
    ledgerDevices: ledger,
    byId,
    byCode,
    live,
    stopByCode,
    repairs: [],
    repairOpenByCode,
    maintRaw,
    inspRaw,
    cacheAt: now.getTime() - 30_000,
    stopHoursPending: false,
    stopHoursSource: 'eap_record',
  }

  const mkTicket = (over: Partial<RepairTicket> & { id: string; repairCode: string }): RepairTicket => ({
    repairId: 1,
    equipmentCode: 'ROU001',
    equipmentName: '锣机001',
    faultCode: 'JX',
    faultName: '机械故障',
    faultDesc: '',
    status: '1',
    statusName: '待派工',
    urgent: false,
    affectProduct: false,
    applyAt: '2026-12-16 08:00:00',
    applyBy: 'x',
    startAt: null,
    endAt: null,
    workshop: '',
    diagnosable: false,
    ...over,
  })
  const repairItems: RepairTicket[] = [
    mkTicket({ id: 'r1', repairCode: 'RE-1', equipmentCode: 'ROU001', urgent: true, applyAt: '2026-12-16 08:00:00' }),
    mkTicket({ id: 'r2', repairCode: 'RE-2', equipmentCode: 'ROU002', statusName: '已完成', applyAt: '2026-12-15 09:00:00', endAt: '2026-12-15 12:00:00', faultName: '电气故障', faultCode: 'DQ', workshop: '成型车间' }),
    mkTicket({ id: 'r3', repairCode: 'RE-3', equipmentCode: 'ROU002', statusName: '待派工', applyAt: '2026-12-17 10:00:00', faultName: '机械故障', workshop: '成型车间' }),
  ]
  const mkPdm = (
    over: Partial<PdmScheduleItem> & {
      id: string
      kind: PdmScheduleItem['kind']
      windowDays: number
      priority: PdmScheduleItem['priority']
    },
  ): PdmScheduleItem => ({
    deviceId: 'dt-ROU001',
    equipmentCode: 'ROU001',
    equipmentName: '锣机001',
    workshop: '成型车间',
    reasonSummary: '测试排程',
    actionHint: '测试动作',
    confidence: 0.5,
    dueAt: null,
    overdueDays: null,
    openRepairTicketId: null,
    evidence: [],
    gaps: [],
    ...over,
  })
  const pdmItems: PdmScheduleItem[] = [
    mkPdm({ id: 'pd-1', kind: 'maintain', windowDays: 0, priority: 'high' }),
    mkPdm({ id: 'pd-2', kind: 'inspect', windowDays: 2, priority: 'medium', equipmentCode: 'ROU002', equipmentName: '锣机002' }),
    mkPdm({ id: 'pd-3', kind: 'repair_risk', windowDays: 5, priority: 'low', equipmentCode: 'ROU003', equipmentName: '钻孔003', workshop: '钻孔车间' }),
    mkPdm({ id: 'pd-4', kind: 'maintain', windowDays: 9, priority: 'low' }),
  ]
  const stopState = { pending: false, source: 'eap_record' }
  let lastRange: { from: string; to: string } | null = null
  const last = (): { from: string; to: string } | null => lastRange
  const src: AskSource = {
    mode: 'injected',
    now,
    getContext: async () => ctx,
    stopHours: () => stopState,
    listPdmItems: async () => ({ items: pdmItems, total: 5 }),
    queryRepairs: async (from, to) => {
      lastRange = { from, to }
      return { items: repairItems, rowsFetched: 300, totalRows: 345, truncated: true, pages: 3 }
    },
    queryDowntimeDaily: async (from, to) => ({
      from,
      to,
      devicesQueried: 3,
      devicesWithAnyData: 2,
      rows: [
        {
          date: to,
          equipment: 'ROU001',
          workshop: '成型车间',
          seconds: 3600,
          hours: 1,
          source: 'stop_ledger' as const,
        },
        {
          date: to,
          equipment: 'ROU002',
          workshop: '成型车间',
          seconds: 7200,
          hours: 2,
          source: 'stop_ledger' as const,
        },
      ],
      dayCoverage: [{ date: to, devicesWithData: 2, hasData: true, plantSeconds: 10800 }],
      gaps: [
        `以下日期无可用停机时长，未计入（不是停机为 0）：${from}`,
        '当日对齐总览停机账本',
      ],
      endpoints: ['总览停机账本 stopByCode'],
    }),
  }

  const rowMap = (a: AskAnswerT, key: string): Record<string, number> => {
    const out: Record<string, number> = {}
    for (const r of a.rows) out[String(r[key] ?? '')] = Number(r.value)
    return out
  }

  // 1) 设备总数：台账重复编码去重，按车间分组
  const dc = await runAskPlan({ metric: 'device_count' }, '', src)
  if (!dc.ok || Number(dc.rows[0]?.value) !== 3) throw new Error(`device_count expected 3, got ${JSON.stringify(dc.rows)}`)
  if (!dc.chart || dc.chart.type !== 'kpi' || dc.chart.value !== 3) throw new Error('device_count chart should be kpi')
  if (!dc.conclusion.includes('3')) throw new Error(`device_count conclusion missing value: ${dc.conclusion}`)
  if (dc.freshness.ageSec !== 30 || !dc.freshness.cached) throw new Error(`freshness expected cached 30s, got ${JSON.stringify(dc.freshness)}`)
  const dcw = await runAskPlan({ metric: 'device_count', groupBy: ['workshop'] }, '', src)
  const dcwMap = rowMap(dcw, 'workshop')
  if (!dcw.ok || dcwMap['成型车间'] !== 2 || dcwMap['钻孔车间'] !== 1) {
    throw new Error(`device_count by workshop mismatch: ${JSON.stringify(dcwMap)}`)
  }
  if (!dcw.chart || dcw.chart.type !== 'bar') throw new Error('grouped device_count chart should be bar')
  if (dcw.chart.horizontal) throw new Error('short workshop labels should stay vertical bar')

  // 2) 当前状态：MONITOR 联机覆盖口径 + 覆盖缺口
  const st = await runAskPlan({ metric: 'device_status_current' }, '', src)
  const stMap = rowMap(st, 'status')
  if (!st.ok || stMap['运行中'] !== 2 || stMap['停机'] !== 1) {
    throw new Error(`status distribution mismatch: ${JSON.stringify(stMap)}`)
  }
  if (!st.chart || st.chart.type !== 'pie') throw new Error('status distribution should use pie chart')
  if (!st.gaps.some((g) => g.includes('当前状态仅覆盖'))) throw new Error('status coverage gap missing')
  const stStop = await runAskPlan({ metric: 'device_status_current', filters: { status: ['停机'] } }, '', src)
  if (!stStop.ok || Number(stStop.totals?.value) !== 1 || rowMap(stStop, 'status')['停机'] !== 1) {
    throw new Error(`status filter 停机 mismatch: ${JSON.stringify(stStop.rows)}`)
  }

  // 3) OEE：仅 MONITOR 联机，缺 COEE 不计入分母
  const oee = await runAskPlan({ metric: 'device_oee_current' }, '', src)
  if (!oee.ok || Number(oee.rows[0]?.value) !== 42.5) {
    throw new Error(`device_oee_current expected 42.5, got ${JSON.stringify(oee.rows)}`)
  }
  if (!oee.gaps.some((g) => g.includes('1 台联机设备缺 COEE'))) throw new Error('missing COEE gap missing')
  const woee = await runAskPlan({ metric: 'workshop_oee_current' }, '', src)
  const woeeMap = rowMap(woee, 'workshop')
  if (!woee.ok || woeeMap['成型车间'] !== 42.5) throw new Error(`workshop OEE mismatch: ${JSON.stringify(woeeMap)}`)
  if (woee.rows.some((r) => r.workshop === '钻孔车间')) throw new Error('workshop without finite OEE must not appear')

  // 4) 今日非计划停机：每设备总时长与原因切片可对账，非联机设备不计
  const dt = await runAskPlan(
    { metric: 'downtime_today_nonplan', groupBy: ['equipment'], sort: { field: 'value', dir: 'desc' }, limit: 10 },
    '',
    src,
  )
  const dtMap = rowMap(dt, 'equipment')
  if (!dt.ok || dtMap['ROU001'] !== 1.02 || dtMap['ROU002'] !== 0.5 || dtMap['ROU999'] !== undefined) {
    throw new Error(`downtime by equipment mismatch: ${JSON.stringify(dtMap)}`)
  }
  if (Number(dt.totals?.value) !== 1.52) throw new Error(`downtime total expected 1.52, got ${JSON.stringify(dt.totals)}`)
  if (dt.freshness.pending) throw new Error('downtime should not be pending when eap complete')
  if (dt.gaps.some((g) => g.includes('补全中'))) throw new Error('unexpected pending gap')
  const dr = await runAskPlan({ metric: 'downtime_today_nonplan', groupBy: ['reason'] }, '', src)
  const drMap = rowMap(dr, 'reason')
  if (!dr.ok || drMap['维修中'] !== 1.02 || drMap['其他停机'] !== 0.34 || drMap['报警'] !== 0.08 || drMap['离线'] !== 0.08) {
    throw new Error(`downtime by reason mismatch: ${JSON.stringify(drMap)}`)
  }
  if (!dr.chart || dr.chart.type !== 'pie') throw new Error('reason distribution should use pie chart')
  const dtLimit = await runAskPlan(
    { metric: 'downtime_today_nonplan', groupBy: ['equipment'], limit: 1 },
    '',
    src,
  )
  if (!dtLimit.ok || dtLimit.rows.length !== 1) throw new Error('downtime limit 1 should return 1 row')
  if (!dtLimit.gaps.some((g) => g.includes('共 2 组') && g.includes('limit=1'))) {
    throw new Error(`limit truncation gap missing: ${JSON.stringify(dtLimit.gaps)}`)
  }
  ctx.stopHoursPending = true
  stopState.pending = true
  const dtPending = await runAskPlan({ metric: 'downtime_today_nonplan', groupBy: ['equipment'] }, '', src)
  ctx.stopHoursPending = false
  stopState.pending = false
  if (!dtPending.ok || !dtPending.freshness.pending || !dtPending.gaps.some((g) => g.includes('停机汇总仍在补全中'))) {
    throw new Error('downtime pending flag/gap missing')
  }

  // 4b) 按日非计划停机：有据日合计；缺日只写 gaps 不造 0；>10 天拒绝
  const daily = await runAskPlan(
    {
      metric: 'downtime_daily_nonplan',
      time: { preset: 'last10d' },
      groupBy: ['date'],
      sort: { field: 'dim', dir: 'asc' },
      limit: 10,
    },
    '',
    src,
  )
  if (!daily.ok) throw new Error(`downtime_daily failed: ${daily.error?.message}`)
  const dailyMap = rowMap(daily, 'date')
  const todayYmd = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(now)
  if (dailyMap[todayYmd] !== 3) {
    throw new Error(`downtime_daily plant day expected 3h, got ${JSON.stringify(dailyMap)}`)
  }
  if (!daily.gaps.some((g) => g.includes('不是停机为 0'))) {
    throw new Error(`downtime_daily must gap missing days, not fabricate 0: ${JSON.stringify(daily.gaps)}`)
  }
  if (daily.chart && daily.chart.type !== 'line' && daily.chart.type !== 'bar') {
    throw new Error(`downtime_daily chart unexpected: ${daily.chart?.type}`)
  }
  const dailyOver = await runAskPlan(
    { metric: 'downtime_daily_nonplan', time: { preset: 'last30d' }, groupBy: ['date'] },
    '',
    src,
  )
  if (dailyOver.ok || dailyOver.error?.code !== 'over_limit') {
    throw new Error(`downtime_daily last30d should over_limit, got ${JSON.stringify(dailyOver.error)}`)
  }

  // 5) 维修单：时间窗、未闭环过滤、截断缺口
  lastRange = null
  const rc = await runAskPlan({ metric: 'repair_count' }, '', src)
  if (!rc.ok || Number(rc.rows[0]?.value) !== 3) throw new Error(`repair_count expected 3, got ${JSON.stringify(rc.rows)}`)
  const range1 = last() 
  if (!range1 || range1.from !== '2026-12-11' || range1.to !== '2026-12-17') {
    throw new Error(`repair_count time range mismatch: ${JSON.stringify(range1)}`)
  }
  if (!rc.gaps.some((g) => g.includes('维修单查询已截断'))) throw new Error('repair truncation gap missing')
  lastRange = null
  const ro = await runAskPlan({ metric: 'repair_open_count' }, '', src)
  if (!ro.ok || Number(ro.rows[0]?.value) !== 2) throw new Error(`repair_open_count expected 2, got ${JSON.stringify(ro.rows)}`)
  const range2 = last()
  if (!range2 || range2.from !== '2026-11-18' || range2.to !== '2026-12-17') {
    throw new Error(`repair_open_count default range mismatch: ${JSON.stringify(range2)}`)
  }
  const rUrgent = await runAskPlan({ metric: 'repair_count', filters: { urgent: true } }, '', src)
  if (!rUrgent.ok || Number(rUrgent.rows[0]?.value) !== 1) throw new Error('urgent filter mismatch')
  const rStatus = await runAskPlan({ metric: 'repair_count', filters: { status: ['待派工'] } }, '', src)
  if (!rStatus.ok || Number(rStatus.rows[0]?.value) !== 2) throw new Error('status filter mismatch')
  const rFault = await runAskPlan({ metric: 'repair_count', groupBy: ['fault'] }, '', src)
  const rFaultMap = rowMap(rFault, 'fault')
  if (!rFault.ok || rFaultMap['机械故障'] !== 2 || rFaultMap['电气故障'] !== 1) {
    throw new Error(`repair by fault mismatch: ${JSON.stringify(rFaultMap)}`)
  }

  // 6) 待保养 / 待点检：窗口分桶、缺日期与超窗缺口
  const mt = await runAskPlan({ metric: 'maintain_pending_count', groupBy: ['window'] }, '', src)
  const mtMap = rowMap(mt, 'window')
  if (
    !mt.ok ||
    mtMap['已逾期'] !== 1 ||
    mtMap['今日到期'] !== 1 ||
    mtMap['1–3 日'] !== 1 ||
    mtMap['4–7 日'] !== 1 ||
    mtMap['无日期'] !== 1
  ) {
    throw new Error(`maintain window buckets mismatch: ${JSON.stringify(mtMap)}`)
  }
  if (!mt.gaps.some((g) => g.includes('其中 1 条任务缺到期日期'))) throw new Error('maintain undated gap missing')
  if (!mt.gaps.some((g) => g.includes('另有 1 条任务超出 7 日主表'))) throw new Error('maintain out-of-window gap missing')
  const mtOverdue = await runAskPlan({ metric: 'maintain_pending_count', filters: { window: ['overdue'] } }, '', src)
  if (!mtOverdue.ok || Number(mtOverdue.rows[0]?.value) !== 1) throw new Error('maintain overdue filter mismatch')
  const ip = await runAskPlan({ metric: 'inspect_pending_count', groupBy: ['window'] }, '', src)
  const ipMap = rowMap(ip, 'window')
  if (!ip.ok || ipMap['已逾期'] !== 1 || ipMap['今日到期'] !== 1) {
    throw new Error(`inspect window buckets mismatch: ${JSON.stringify(ipMap)}`)
  }
  const ipOverdue = await runAskPlan({ metric: 'inspect_pending_count', filters: { window: ['overdue'] } }, '', src)
  if (!ipOverdue.ok || Number(ipOverdue.rows[0]?.value) !== 1) throw new Error('inspect overdue filter mismatch')

  // 7) 提前排程：窗口 ≤7 日、kind/window 归一展示、截断缺口
  const pdm = await runAskPlan({ metric: 'pdm_schedule_count', groupBy: ['kind', 'window'] }, '', src)
  if (!pdm.ok || pdm.rows.length !== 3 || Number(pdm.totals?.value) !== 3) {
    throw new Error(`pdm schedule mismatch: ${JSON.stringify(pdm.rows)}`)
  }
  const pdmKinds = new Set(pdm.rows.map((r) => String(r.kind)))
  if (!pdmKinds.has('保养') || !pdmKinds.has('点检') || !pdmKinds.has('维修风险')) {
    throw new Error(`pdm kind display mismatch: ${JSON.stringify(pdm.rows)}`)
  }
  if (!pdm.gaps.some((g) => g.includes('排程条目共 5 条'))) throw new Error('pdm truncation gap missing')
  if (
    !pdm.chart ||
    pdm.chart.type !== 'bar' ||
    !pdm.chart.stacked ||
    pdm.chart.x.length !== 3 ||
    pdm.chart.series.length !== 3
  ) {
    throw new Error(`pdm 2-dim chart should pivot stacked: ${JSON.stringify(pdm.chart)}`)
  }
  if (!mt.chart || mt.chart.type !== 'pie') throw new Error('maintain window distribution should use pie')

  // 8) 空结果与非法计划
  const empty = await runAskPlan({ metric: 'device_status_current', filters: { workshop: ['不存在车间'] } }, '', src)
  if (!empty.ok || empty.rows.length !== 0 || Number(empty.totals?.value) !== 0) {
    throw new Error(`empty filter result expected 0 rows: ${JSON.stringify(empty.rows)}`)
  }
  if (empty.chart !== null) throw new Error('empty result must not render chart')
  if (!empty.gaps.some((g) => g.includes('按当前过滤条件无匹配数据'))) throw new Error('empty filter gap missing')
  if (!empty.conclusion.includes('当前无匹配数据')) throw new Error('empty conclusion mismatch')
  const bad = await runAskPlan({ metric: 'device_count', sql: 'select 1' }, '', src)
  if (bad.ok || bad.error?.code !== 'invalid_plan') throw new Error('invalid plan should return errorAnswer')

  // 9) 问数入口：空问题、chip 直通、确定性澄清、澄清选项执行
  const emptyQ = await runAskQuestion('   ', undefined, src)
  if ('needClarify' in emptyQ || emptyQ.ok !== false || emptyQ.error?.code !== 'invalid_plan') {
    throw new Error('empty question should error invalid_plan')
  }
  const chipA = await runAskQuestion('当前各车间平均 OEE 是多少', undefined, src)
  if ('needClarify' in chipA || !chipA.ok || Number(chipA.rows[0]?.value) !== 42.5) {
    throw new Error('OEE chip should run without llm')
  }
  const clarify = await runAskQuestion('今天停机多少？', undefined, src)
  if (!('needClarify' in clarify) || clarify.options.length !== 3) {
    throw new Error('downtime ambiguity must clarify with 3 options')
  }
  const opt0 = await runAskPlan(clarify.options[0].plan, '当前停机台数', src)
  if (!opt0.ok || Number(opt0.totals?.value) !== 1) throw new Error('clarify option 0 execution mismatch')

  // 10) Markdown 工具输出与目录
  const md = formatAskAnswerMarkdown(dc)
  for (const needle of ['问题：', '口径：', '来源：', '接口（只读）：', '可继续问：', dc.conclusion]) {
    if (!md.includes(needle)) throw new Error(`markdown answer missing: ${needle}`)
  }
  const mdClarify = formatAskAnswerMarkdown(clarify)
  if (!mdClarify.includes('需要澄清：') || !mdClarify.includes('1. ')) throw new Error('clarify markdown mismatch')
  const mdBad = formatAskAnswerMarkdown(bad)
  if (!mdBad.includes('失败 · invalid_plan')) throw new Error('error markdown mismatch')
  const cat = buildAskCatalogPayload()
  if (!cat.ok || cat.metrics.length !== 11 || cat.chips.length !== 10) throw new Error('catalog payload mismatch')
  if (cat.limits.maxRows !== 50 || cat.limits.historyMaxDays !== 31) throw new Error('catalog limits mismatch')
  if ('password' in (cat as unknown as Record<string, unknown>) || 'apiKey' in (cat as unknown as Record<string, unknown>)) {
    throw new Error('catalog must not expose credentials')
  }

  console.log(JSON.stringify({ ok: true, path: 'ask-execute-injected' }, null, 2))
}

async function testAskChartMcp(): Promise<void> {
  const {
    buildAskMcpChart,
    buildAskChartMarkdown,
    buildCategoryChartMarkdown,
    chartPointsWorthShowing,
    cleanLabel,
    parseVisBody,
    sanitizeMdImageUrl,
    sanitizeMdCaption,
    resolveVisEndpoint,
  } = await import('./ask_chart_mcp.js')
  if (chartPointsWorthShowing([{ value: 0 }, { value: 0 }])) {
    throw new Error('all-zero chart must be skipped')
  }
  if (!chartPointsWorthShowing([{ value: 26 }, { value: 82 }])) {
    throw new Error('oee contrast chart must be allowed')
  }
  if (
    await buildCategoryChartMarkdown(
      '成型最差机台稼动',
      [
        { category: '锣机044', value: 0 },
        { category: '锣机045', value: 0 },
      ],
      { enabled: true, type: 'bar', fetchImpl: async () => ({ ok: true, text: async () => '{}' }) as Response },
    )
  ) {
    throw new Error('all-zero category chart must return empty')
  }
  void cleanLabel
  const { formatAskAnswerMarkdown } = await import('./ask_narrate.js')
  type AskAnswerT = import('./types.js').AskAnswer

  const mkAnswer = (
    chart: AskAnswerT['chart'],
    understood = '我理解为：当前各车间设备状态分布',
  ): AskAnswerT => ({
    ok: true,
    question: '测试问题',
    plan: null,
    understood,
    conclusion: '测试结论',
    asOf: '2026-12-17T12:00:00+08:00',
    freshness: { cached: false, ageSec: 0 },
    source: { label: '测试源', endpoints: ['/api/read'] },
    calibre: '口径',
    columns: [],
    rows: [],
    chart,
    evidence: [],
    gaps: [],
    followups: [],
  })

  // 鼎泰长设备码：旧 max=24 会砍末位导致 Top10 撞类（表 10 行 / 图 8 条）
  const codeA = '88.397.000006/1-DT-NC-001'
  const codeB = '88.397.000006/1-DT-NC-002'
  const codeC = '88.397.000006/1-DT-NC-010'
  if (cleanLabel(codeA) !== codeA || cleanLabel(codeB) !== codeB || cleanLabel(codeC) !== codeC) {
    throw new Error(`cleanLabel must keep full MES equipment codes: ${cleanLabel(codeA)}`)
  }
  // 即便收紧到 24，也应保留尾段区分末位（旧实现 slice(0,24) 会撞类）
  if (cleanLabel(codeA, 24) === cleanLabel(codeB, 24)) {
    throw new Error('cleanLabel(max=24) must still distinguish DT-NC-001 vs DT-NC-002 by tail')
  }
  if (codeA.slice(0, 24) !== codeB.slice(0, 24)) {
    throw new Error('fixture assumption broken: naive prefix slice should collide')
  }
  if (codeA.slice(0, 24) !== '88.397.000006/1-DT-NC-00') {
    throw new Error(`fixture assumption broken: unexpected prefix ${codeA.slice(0, 24)}`)
  }
  const equipPayload = buildAskMcpChart(
    mkAnswer(
      {
        type: 'bar',
        x: [
          codeA,
          codeC,
          '88.397.000006/1-RBIT03',
          '88.397.000006/1-DT-CT-004',
          '88.397.000006/1-DT-PZ-003',
          '88.397.000006/1-DT-YH-018',
          codeB,
          '88.397.000006/1-DT-NC-003',
          '88.397.000006/1-DT-YH-025',
          '88.397.000006/1-DRL035',
        ],
        series: [{ name: '维修单量', data: [8, 6, 6, 5, 5, 5, 4, 4, 4, 3] }],
        unit: '单',
        horizontal: true,
      },
      '我理解为：近 30 天，维修单量，按设备分组，降序 Top10',
    ),
  )
  if (!equipPayload || equipPayload.type !== 'bar' || equipPayload.data.length !== 10) {
    throw new Error(`equipment top10 chart must keep 10 distinct bars: ${JSON.stringify(equipPayload)}`)
  }
  const cats = equipPayload.data.map((r) => String(r.category || ''))
  if (new Set(cats).size !== 10) {
    throw new Error(`equipment categories must stay unique after cleanLabel: ${cats.join(' | ')}`)
  }
  if (!cats.includes(codeA) || !cats.includes(codeB) || !cats.includes(codeC)) {
    throw new Error(`equipment labels truncated: ${cats.join(' | ')}`)
  }

  if (buildAskMcpChart(mkAnswer({ type: 'kpi', value: 3, label: '设备总数', unit: '台' }))) {
    throw new Error('kpi must not call mcp chart')
  }
  const groupBar = buildAskMcpChart(
    mkAnswer({
      type: 'bar',
      x: ['成型车间', '钻孔车间'],
      series: [
        { name: '运行中', data: [2, 3] },
        { name: '停机', data: [1, 0] },
      ],
      unit: '台',
    }),
  )
  if (
    !groupBar ||
    groupBar.type !== 'column' ||
    groupBar.data.length !== 3 ||
    groupBar.data[0].group !== '运行中' ||
    groupBar.data[0].category !== '成型车间' ||
    groupBar.axisXTitle !== ''
  ) {
    throw new Error(`grouped column payload mismatch: ${JSON.stringify(groupBar)}`)
  }
  const groupLine = buildAskMcpChart(
    mkAnswer({
      type: 'line',
      x: ['2026-12-15', '2026-12-16'],
      series: [
        { name: '成型车间', data: [3, 4] },
        { name: '钻孔车间', data: [2, null] },
      ],
      unit: '张',
    }),
  )
  if (
    !groupLine ||
    groupLine.type !== 'line' ||
    groupLine.data.length !== 3 ||
    groupLine.data[0].time !== '2026-12-15' ||
    groupLine.data[0].group !== '成型车间'
  ) {
    throw new Error(`grouped line payload mismatch: ${JSON.stringify(groupLine)}`)
  }
  const multiPie = buildAskMcpChart(
    mkAnswer({
      type: 'pie',
      x: ['A', 'B'],
      series: [
        { name: 's1', data: [1, 2] },
        { name: 's2', data: [3, 4] },
      ],
    }),
  )
  if (multiPie !== null) throw new Error('multi-series pie must be skipped')
  const pieAnswer = mkAnswer({
    type: 'pie',
    x: ['运行中', '停机'],
    series: [{ name: '台数', data: [2, 1] }],
    unit: '台',
  })
  const piePayload = buildAskMcpChart(pieAnswer)
  if (
    !piePayload ||
    piePayload.type !== 'pie' ||
    !piePayload.title.includes('台') ||
    piePayload.data.length !== 2 ||
    piePayload.data[0].category !== '运行中' ||
    piePayload.data[0].value !== 2
  ) {
    throw new Error(`pie mcp payload mismatch: ${JSON.stringify(piePayload)}`)
  }
  const horizontalPayload = buildAskMcpChart(
    mkAnswer({
      type: 'bar',
      horizontal: true,
      x: ['A', 'B'],
      series: [{ name: 's', data: [3, 1] }],
    }),
  )
  if (!horizontalPayload || horizontalPayload.type !== 'bar') throw new Error('horizontal bar should map to bar')
  const verticalPayload = buildAskMcpChart(
    mkAnswer({
      type: 'bar',
      x: ['A', 'B'],
      series: [{ name: 's', data: [3, 1] }],
    }),
  )
  if (!verticalPayload || verticalPayload.type !== 'column') throw new Error('vertical bar should map to column')
  const linePayload = buildAskMcpChart(
    mkAnswer({
      type: 'line',
      x: ['2026-12-15', '2026-12-16', '2026-12-17'],
      series: [{ name: 's', data: [1, 2, 3] }],
    }),
  )
  if (!linePayload || linePayload.type !== 'line' || linePayload.data[0].time !== '2026-12-15') {
    throw new Error(`line mcp payload mismatch: ${JSON.stringify(linePayload)}`)
  }
  const manyPayload = buildAskMcpChart(
    mkAnswer({
      type: 'bar',
      x: Array.from({ length: 15 }, (_, i) => `设备${i + 1}`),
      series: [{ name: 's', data: Array.from({ length: 15 }, (_, i) => i + 1) }],
    }),
  )
  if (!manyPayload || manyPayload.data.length !== 12 || !manyPayload.title.includes('前 12 项')) {
    throw new Error(`max points truncation mismatch: ${JSON.stringify(manyPayload)}`)
  }
  if (manyPayload.data[0].category !== '设备1' || manyPayload.data[11].category !== '设备12') {
    throw new Error(`bar truncation should keep first points: ${JSON.stringify(manyPayload.data)}`)
  }
  const manyLine = buildAskMcpChart(
    mkAnswer({
      type: 'line',
      x: Array.from({ length: 15 }, (_, i) => `2026-12-${String(i + 1).padStart(2, '0')}`),
      series: [{ name: 's', data: Array.from({ length: 15 }, (_, i) => i + 1) }],
    }),
  )
  if (
    !manyLine ||
    manyLine.data.length !== 12 ||
    !manyLine.title.includes('近 12 项') ||
    manyLine.data[0].time !== '2026-12-04' ||
    manyLine.data[11].time !== '2026-12-15'
  ) {
    throw new Error(`line truncation should keep latest points: ${JSON.stringify(manyLine)}`)
  }
  const manyPie = buildAskMcpChart(
    mkAnswer({
      type: 'pie',
      x: Array.from({ length: 13 }, (_, i) => `类${i + 1}`),
      series: [{ name: 's', data: Array.from({ length: 13 }, () => 1) }],
    }),
  )
  if (manyPie !== null) throw new Error('pie over 12 points must be skipped')
  const dirtyPayload = buildAskMcpChart(
    mkAnswer({
      type: 'bar',
      x: ['A', '', 'B'],
      series: [{ name: 's', data: [1, 2, Number.NaN] }],
    }),
  )
  if (dirtyPayload !== null) throw new Error('less than 2 valid points must be skipped')

  if (sanitizeMdImageUrl('http://cdn.example.com/a.png') !== '') throw new Error('http image url must be rejected')
  if (sanitizeMdImageUrl('https://127.0.0.1/a.png') !== '') throw new Error('private image url must be rejected')
  if (sanitizeMdImageUrl('https://127.0.0.1./a.png') !== '') throw new Error('trailing-dot private url must be rejected')
  if (sanitizeMdImageUrl('https://[::ffff:127.0.0.1]/a.png') !== '') {
    throw new Error('ipv4-mapped private url must be rejected')
  }
  if (sanitizeMdImageUrl('https://u:p@cdn.example.com/a.png') !== '') throw new Error('credential image url must be rejected')
  if (sanitizeMdImageUrl('https://cdn.example.com/a.png)evil') !== '') throw new Error('paren image url must be rejected')
  if (
    parseVisBody({ success: true, resultObj: 'https://cdn.example.com/chart.png?x=1#frag' }) !==
    'https://cdn.example.com/chart.png?x=1'
  ) {
    throw new Error('parseVisBody valid url mismatch')
  }
  if (parseVisBody({ success: false, url: 'https://cdn.example.com/a.png' }) !== null) {
    throw new Error('parseVisBody failure flag must return null')
  }
  if (parseVisBody({ success: true, url: 'https://10.0.0.5/a.png' }) !== null) {
    throw new Error('parseVisBody private url must return null')
  }
  if (resolveVisEndpoint('http://antv.example.com/api') !== null) throw new Error('http endpoint must be rejected')
  if (resolveVisEndpoint('https://192.168.1.2/api') !== null) throw new Error('private endpoint must be rejected')
  if (resolveVisEndpoint('https://[::ffff:10.0.0.1]/api') !== null) {
    throw new Error('ipv4-mapped endpoint must be rejected')
  }
  if (resolveVisEndpoint('') !== 'https://antv-studio.alipay.com/api/gpt-vis') {
    throw new Error('default endpoint mismatch')
  }
  if (sanitizeMdCaption('含[括号]\n换行') !== '含 括号 换行') throw new Error('caption sanitize mismatch')

  const calls: Array<{ url: string; body: string; redirect?: RequestRedirect }> = []
  const okFetch = (async (url: string, init?: RequestInit) => {
    calls.push({
      url: String(url),
      body: String(init?.body || ''),
      redirect: init?.redirect,
    })
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ success: true, resultObj: 'https://cdn.example.com/chart.png' }),
    } as unknown as Response
  }) as unknown as typeof fetch
  const md = await buildAskChartMarkdown(pieAnswer, { enabled: true, fetchImpl: okFetch })
  if (!md.startsWith('![当前各车间设备状态分布](https://cdn.example.com/chart.png)')) {
    throw new Error(`chart markdown mismatch: ${md}`)
  }
  if (!md.includes('AntV GPT-Vis')) throw new Error('chart markdown missing attribution')
  if (calls.length !== 1) throw new Error(`expected 1 chart fetch, got ${calls.length}`)
  if (calls[0].redirect !== 'error') throw new Error('chart fetch must set redirect=error against SSRF')
  const sent = JSON.parse(calls[0].body) as Record<string, unknown>
  if (
    sent.type !== 'pie' ||
    'password' in sent ||
    'apiKey' in sent ||
    JSON.stringify(sent).includes('测试问题')
  ) {
    throw new Error(`unexpected mcp chart payload: ${calls[0].body}`)
  }
  const disabled = await buildAskChartMarkdown(pieAnswer, {
    enabled: false,
    fetchImpl: (async () => {
      throw new Error('should not fetch when disabled')
    }) as unknown as typeof fetch,
  })
  if (disabled !== '') throw new Error('disabled chart must return empty markdown')
  const failed = await buildAskChartMarkdown(pieAnswer, {
    enabled: true,
    fetchImpl: (async () => {
      throw new Error('network down')
    }) as unknown as typeof fetch,
  })
  if (failed !== '') throw new Error('failed chart must fail-open to empty markdown')
  const badUrl = await buildAskChartMarkdown(pieAnswer, {
    enabled: true,
    endpoint: 'http://antv.example.com/api',
    fetchImpl: okFetch,
  })
  if (badUrl !== '') throw new Error('non-https endpoint must fail-open')
  const clarify = await buildAskChartMarkdown(
    { ok: true, needClarify: '确认口径', question: 'q', options: [] },
    { enabled: true, fetchImpl: okFetch },
  )
  if (clarify !== '') throw new Error('clarify must not render chart')

  const formatted = formatAskAnswerMarkdown(pieAnswer, md)
  const iConclusion = formatted.indexOf('测试结论')
  const iChart = formatted.indexOf('![当前各车间设备状态分布]')
  const iMeta = formatted.indexOf('数据时间：')
  if (!(iConclusion >= 0 && iChart > iConclusion && iMeta > iChart)) {
    throw new Error('chart markdown must sit between conclusion and metadata')
  }
  const plain = formatAskAnswerMarkdown(pieAnswer)
  if (plain.includes('![')) throw new Error('empty chart markdown must not add image')

  console.log(JSON.stringify({ ok: true, path: 'ask-chart-mcp' }, null, 2))
}

async function main(): Promise<void> {
  await testMockPath()
  await testMesMappingStub()
  await testMesReadOnlyGuard()
  await testMesStoreRoundtrip()
  await testReportPathContainment()
  await testRepairDiagnoseHelpers()
  await testPdmScheduleWindows()
  await testPdmFeedbackLoop()
  await testMustDecideMerge()
  await testKbMissGuide()
  await testNoSilentMock()
  await testRepairHitGate()
  await testAskPlanValidation()
  await testAskExecuteInjected()
  await testAskChartMcp()
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
