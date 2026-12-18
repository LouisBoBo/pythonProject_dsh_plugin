import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import {
  buildOverview,
  currentSource,
  DeviceApiError,
  getTelemetry,
  listAlarms,
} from './adapters/device_api.js'
import { buildAskChartMarkdown } from './ask_chart_mcp.js'
import { formatAskAnswerMarkdown, runAskQuestion } from './ask_narrate.js'
import { loadConfig, publicConfigView } from './config.js'
import { buildLeadershipBrief } from './brief.js'
import { buildMorningMeetingPack } from './morning_meeting.js'
import { buildLossReviewPack } from './loss_review.js'
import { runDiagnose } from './diagnose.js'
import { generateReport } from './report.js'
import { getListenAddr, isServerRunning, startServer } from './server.js'
import { listReports, readReportMarkdown } from './store.js'
import { PLUGIN_VERSION } from './util.js'

export const name = 'device-assist'
export const inject = ['tools'] as const

declare const harness: {
  handle: (method: string, fn: (args: Record<string, unknown>) => Promise<unknown>) => void
}

function textBlocks(text: string | undefined) {
  return [{ type: 'text' as const, text: text ?? '' }]
}

function toolFail(e: unknown): string {
  if (e instanceof DeviceApiError) {
    return `失败 · ${e.code} · ${e.message}`
  }
  return `失败 · error · ${e instanceof Error ? e.message : String(e)}`
}

function registerHarnessHandlers(): void {
  try {
    const h =
      typeof harness !== 'undefined'
        ? harness
        : (globalThis as unknown as { harness?: typeof harness }).harness
    if (!h || typeof h.handle !== 'function') return

    h.handle('deviceAssist.health', async () => ({
      ok: true,
      version: PLUGIN_VERSION,
      listen: getListenAddr(),
      running: isServerRunning(),
      view: publicConfigView(loadConfig()),
      source: currentSource(),
    }))

    h.handle('deviceAssist.overview', async () => buildOverview())
  } catch {
    /* harness 可选 */
  }
}

const PROMPT =
  '【AI 设备分析助手】你是厂长/领导的设备参谋，不是 MES 查表员。' +
  '紧扣：实时采集证据 → 健康诊断 → 故障根因研判 → 预测维护窗口 → 降低非计划停机。' +
  '设备晨会/此刻稼动简报优先 zr_device_morning_brief；设备故障分析（近30天故障分类/复发/未闭环+停机旁证+减故障动作）优先 zr_device_loss_review（均原样用 report_markdown）。' +
  '只要「今日拍板 Top3」才用 zr_device_brief；单机原因用 zr_device_diagnose；出报告用 zr_device_report。' +
  '禁止编造未返回的数值、告警与金额；无单价时不要硬报元损失。' +
  '回复突出决策点、根因置信度、若不处理的风险，并引用工具证据。' +
  '问数工具返回的 Markdown 若含图表图片（![说明](https://...)）与表格，原样保留在回复输出区域，不得改写数字或删除图片。' +
  'deviceId 必须用工具返回的 id（MES 真源多为 eq-数字）。'

export function apply(ctx: Context): void {
  registerHarnessHandlers()
  void startServer()
    .then((addr) => console.log(`[device-assist] 本机服务 ${addr}`))
    .catch((e) => console.error('[device-assist] 启动失败', e))

  ctx.on('system-prompt/assemble', async (_assembly, _context, next) => {
    const transformed = await next()
    const contexts = (transformed.contexts ?? []).filter(
      (item: { name?: string }) => item.name !== 'dsh-device-assist:guide',
    )
    contexts.push({ name: 'dsh-device-assist:guide', text: PROMPT })
    return { ...transformed, contexts }
  })

  ctx.tools.register(
    defineTool({
      name: 'zr_device_list',
      description:
        '列出设备与健康摘要（MES/ERP 编码、健康分、OEE、未关闭告警）。' +
        '用户问有哪些设备、哪台异常、整体健康时调用。',
      parameters: {},
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { summary: { type: 'string' } },
        },
        render: (_a, v) => textBlocks(v.summary),
      },
      async execute() {
        try {
          const ov = await buildOverview()
          const lines = ov.devices.map(
            (d) =>
              `- ${d.id} ${d.name} [${d.health.level}/${d.health.score}] MES=${d.mesCode} 告警=${d.health.openAlarms}`,
          )
          return {
            summary: [
              `数据源：${ov.source.mode} · ${ov.source.label}`,
              `汇总：共${ov.summary.total} 正常${ov.summary.ok} 关注${ov.summary.watch} 异常${ov.summary.alarm} 离线${ov.summary.offline}`,
              ...lines,
            ].join('\n'),
          }
        } catch (e) {
          return { summary: toolFail(e) }
        }
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'zr_device_telemetry',
      description: '读取指定设备测点最新值与短窗序列。deviceId 必填。',
      parameters: {
        deviceId: { type: 'string', required: true, description: '设备 id，如 dev-smt-02' },
        windowMin: { type: 'number', description: '时间窗分钟，默认 30' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { summary: { type: 'string' } },
        },
        render: (_a, v) => textBlocks(v.summary),
      },
      async execute(args) {
        try {
          const tel = await getTelemetry(String(args.deviceId || ''), Number(args.windowMin || 30))
          const lines = tel.latest.map(
            (p) =>
              `- ${p.label}=${p.value}${p.unit}${p.breached ? '【超阈】' : ''}` +
              ` · ${p.sourceTag}/${p.quality}/lag=${p.lagMs}ms/conf=${Math.round(p.confidence * 100)}%`,
          )
          return {
            summary: [
              `设备 ${tel.deviceId} @ ${tel.asOf}（近 ${tel.windowMin} 分）`,
              `契约 ${tel.schemaVersion} · 平均滞后 ${tel.avgLagMs}ms · good ${(tel.goodRatio * 100).toFixed(0)}%`,
              ...lines,
            ].join('\n'),
          }
        } catch (e) {
          return { summary: toolFail(e) }
        }
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'zr_device_alarms',
      description: '列出告警。可按 deviceId 过滤；省略则全部。',
      parameters: {
        deviceId: { type: 'string', description: '可选设备 id' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { summary: { type: 'string' } },
        },
        render: (_a, v) => textBlocks(v.summary),
      },
      async execute(args) {
        try {
          const id = String(args.deviceId || '').trim()
          const items = await listAlarms(id || undefined)
          if (!items.length) return { summary: '无告警记录' }
          return {
            summary: items
              .map(
                (a) =>
                  `- ${a.endedAt ? '已关闭' : '未关闭'} ${a.level}/${a.code} ${a.deviceId} ${a.title} @ ${a.startedAt}`,
              )
              .join('\n'),
          }
        } catch (e) {
          return { summary: toolFail(e) }
        }
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'zr_device_diagnose',
      description:
        '对指定设备做健康诊断与根因研判。必须提供 deviceId。' +
        '基于测点与告警证据；无证据不得臆造。',
      parameters: {
        deviceId: { type: 'string', required: true, description: '设备 id' },
        windowMin: { type: 'number', description: '时间窗分钟，默认 30' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { summary: { type: 'string' } },
        },
        render: (_a, v) => textBlocks(v.summary),
      },
      async execute(args) {
        try {
          const diag = await runDiagnose(String(args.deviceId || ''), Number(args.windowMin || 30))
          const causes = diag.rootCauses
            .map(
              (c) =>
                `${c.rank}. ${c.cause}（${Math.round(c.confidence * 100)}%） ← ${c.evidence}` +
                (c.refs?.length ? ` [${c.refs.join(',')}]` : ''),
            )
            .join('\n')
          const pdm = (diag.pdm || [])
            .map(
              (p) =>
                `- [${p.urgency}/${p.windowDays}日] ${p.action} · 可规避¥${p.expectedLossAvoidYuan}/班`,
            )
            .join('\n')
          return {
            summary: [
              diag.summary,
              `健康 ${diag.health.score}/${diag.health.level} · 结论置信 ${Math.round(diag.confidence * 100)}% · llm=${diag.llmUsed}`,
              diag.health.unplannedStopHours > 0
                ? `停机风险 ${diag.health.downtimeRisk} · 今日非计划停机 ${diag.health.unplannedStopHours}h`
                : `停机风险 ${diag.health.downtimeRisk} · 班次损失 ¥${diag.health.lossYuanPerShift}`,
              '证据：',
              ...diag.evidence.map((e) => `- ${e}`),
              '根因：',
              causes,
              '预测维护：',
              pdm || '- （无）',
              '建议：',
              ...diag.actions.map((a) => `- ${a}`),
            ].join('\n'),
          }
        } catch (e) {
          return { summary: toolFail(e) }
        }
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'zr_device_report',
      description:
        '生成并落盘设备诊断 Markdown 报告。必须提供 deviceId。' +
        '用户明确要求出报告/诊断报告时调用。',
      parameters: {
        deviceId: { type: 'string', required: true, description: '设备 id' },
        windowMin: { type: 'number', description: '时间窗分钟，默认 30' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { summary: { type: 'string' } },
        },
        render: (_a, v) => textBlocks(v.summary),
      },
      async execute(args) {
        try {
          const out = await generateReport(String(args.deviceId || ''), Number(args.windowMin || 30))
          return {
            summary: [
              `已生成报告 ${out.report.id}（${out.report.status}）`,
              out.report.title,
              '',
              out.markdown.slice(0, 4000),
            ].join('\n'),
          }
        } catch (e) {
          return { summary: toolFail(e) }
        }
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'zr_device_morning_brief',
        description:
        '【设备晨会完整包】一次取齐图文简报（稼动/报警/停机/维修/请您拍板），返回 report_markdown。' +
        '设备晨会/给领导看时必须优先调本工具；原样采用 report_markdown，多保留图、少改字、不改数字。' +
        '禁止对领导复述接口名、MONITOR、UUID、JSON 字段。',
      parameters: {
        note: { type: 'string', description: '可空；兼容协议' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { summary: { type: 'string' } },
        },
        render: (_a, v) => textBlocks(v.summary),
      },
      async execute() {
        try {
          const pack = await buildMorningMeetingPack()
          const head = [
            `晨会完整包 v${pack.brief_version} · ${pack.asOf}`,
            `OEE厂均 ${pack.oee.plant_oee ?? '—'}% · 报警 ${pack.oee.alarm_count} · ` +
              `停机 ${pack.today_downtime.ok ? (pack.today_downtime.provisional ? '名单(补全中)' : `${pack.today_downtime.total_hours}h`) : '缺'} · ` +
              `维修7d ${pack.repair_7d.ok ? `${pack.repair_7d.total_tickets}单` : '缺'}`,
            pack.usage,
            '',
          ].join('\n')
          return {
            summary: `${head}${pack.report_markdown}\n\n---\nJSON要点：${JSON.stringify({
              plant: pack.plant,
              today_downtime: pack.today_downtime,
              repair_7d: pack.repair_7d,
              decisions: pack.decisions,
              gaps: pack.gaps,
            })}`.slice(0, 16000),
          }
        } catch (e) {
          return { summary: toolFail(e) }
        }
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'zr_device_loss_review',
      description:
        '【设备故障分析】近30天故障分类（报修描述原文再拆）/集中与复发/未闭环 + 本班必断 Top3 + 近10天停机旁证，返回 report_markdown。' +
        '用户说设备故障分析、故障分类、怎么减少故障、未闭环维修（非此刻晨会）时优先调本工具；原样用 markdown；禁止编造机理；单机细因指引侧栏根因研判。',
      parameters: {
        note: { type: 'string', description: '可空' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { summary: { type: 'string' } },
        },
        render: (_a, v) => textBlocks(v.summary),
      },
      async execute() {
        try {
          const pack = await buildLossReviewPack()
          const head = [
            `设备故障分析 v${pack.brief_version} · ${pack.asOf} · ${pack.window.label}`,
            pack.usage,
            '',
          ].join('\n')
          return {
            summary: `${head}${pack.report_markdown}`.slice(0, 16000),
          }
        } catch (e) {
          return { summary: toolFail(e) }
        }
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'zr_device_brief',
      description:
        '仅「今日拍板 TopN」短简报（健康风险+诊断），不含完整 OEE/停机/维修账。' +
        '设备晨会用 zr_device_morning_brief；设备故障分析用 zr_device_loss_review。' +
        '用户只要今日重点拍板时可调用。可选 limit（默认 3，最大 5）。',
      parameters: {
        limit: { type: 'number', description: '重点设备条数，默认 3，最大 5' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { summary: { type: 'string' } },
        },
        render: (_a, v) => textBlocks(v.summary),
      },
      async execute(args) {
        try {
          const brief = await buildLeadershipBrief(Number(args.limit || 3))
          const decisions = brief.decisions
            .map(
              (d) =>
                `${d.rank}. ${d.deviceName}（${d.deviceId}）置信 ${Math.round(d.confidence * 100)}%\n` +
                `   决策：${d.ask}\n` +
                `   根因：${d.rootCauses.map((c) => c.cause).join('；') || '—'}\n` +
                `   维护：${d.pdm.map((p) => `${p.urgency}/${p.windowDays}日`).join('，') || '—'}\n` +
                `   若不处理：${d.ifIgnore}`,
            )
            .join('\n')
          return {
            summary: [
              `数据源：${brief.source.mode} · ${brief.source.label}`,
              '',
              '【给领导的三句话】',
              brief.headline,
              '',
              '【今日该拍什么】',
              decisions || '（无）',
              '',
              brief.markdown.slice(0, 3500),
            ].join('\n'),
          }
        } catch (e) {
          return { summary: toolFail(e) }
        }
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'zr_device_ask',
      description:
        '设备数据问数（鼎泰 MES 只读）：把自然语言问题（设备台数/当前状态/OEE/今日非计划停机/维修单/待保养点检/提前排程）' +
        '转成白名单查询计划并确定性取数，返回结论、图表图片、表格、口径、来源与数据缺口。' +
        '数据可支撑时自动附带 Markdown 图表图片（输出区域直接可见），失败则仅文字/表格。' +
        '用户问多少/最多/分布/明细/排行/待保养等数据类问题时优先调用，不要自行拼算。',
      parameters: {
        question: {
          type: 'string',
          required: true,
          description: '自然语言问题，如「今天非计划停机最久的前 10 台设备」',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { summary: { type: 'string' } },
        },
        render: (_a, v) => textBlocks(v.summary),
      },
      async execute(args) {
        try {
          const out = await runAskQuestion(String(args.question || ''))
          const chartMd = await buildAskChartMarkdown(out)
          return { summary: formatAskAnswerMarkdown(out, chartMd) }
        } catch (e) {
          return { summary: toolFail(e) }
        }
      },
    }),
  )

  console.log(
    `[device-assist] v${PLUGIN_VERSION} 已加载：zr_device_list/telemetry/alarms/diagnose/report/brief/ask；侧栏 panel=device-assist；端口默认 18794`,
  )
}

export function listLocalReports() {
  return listReports(loadConfig().dataRoot)
}

export function readLocalReport(id: string) {
  return readReportMarkdown(loadConfig().dataRoot, id)
}
