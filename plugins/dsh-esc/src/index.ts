import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { getExpert, loadCatalog, publicCatalog } from './catalog.js'
import { loadConfig, publicConfigView } from './config.js'
import { denyHostQuizTool, registerPromptHooks } from './prompt.js'
import { getListenAddr, isServerRunning, setOnStateChange, startServer } from './server.js'
import {
  applyScene,
  clearSessionScene,
  loadState,
  noteSessionUsage,
  publicState,
  resolveConnectorPool,
  resolveExpertId,
  resolvePinnedSkillId,
  resolveSkillPool,
  setActiveExpert,
  setSessionOverride,
  summonScene,
} from './store.js'
import { getAnyScene, publicScenes } from './scenes.js'
import { queryMes, MES_KIND_HELP } from './adapters/mes.js'
import { buildEquipmentMorningBrief } from './adapters/equipment_brief.js'
import { buildEquipmentLossReview } from './adapters/equipment_loss.js'
import { searchDify } from './adapters/dify.js'
import { renderChart } from './adapters/mcp_chart.js'
import { excelToChart } from './adapters/excel.js'
import { sendWecom } from './adapters/wecom.js'
import { writeFeishuDoc } from './adapters/feishu.js'
import { searchLexiang, writeLexiangDoc } from './adapters/lexiang.js'
import { readPublicUrl } from './adapters/web_read.js'
import { PLUGIN_VERSION, sanitizeMdCaption } from './util.js'
import { createSkillFromChat } from './skill_chat.js'

export const name = 'esc'
export const inject = ['tools'] as const

declare const harness: {
  handle: (method: string, fn: (args: Record<string, unknown>) => Promise<unknown>) => void
}

type ExecCtx = { agent?: { session?: { id?: string }; sessionId?: string } }

function sessionIdOf(exec?: ExecCtx): string {
  return String(exec?.agent?.session?.id || exec?.agent?.sessionId || '').trim()
}

function sceneBlocksConnector(exec: ExecCtx | undefined, connectorId: string): string | null {
  const sid = sessionIdOf(exec)
  if (!sid) return null
  const pool = resolveConnectorPool(loadState(loadConfig().dataRoot), sid)
  if (pool === null) return null
  if (pool.includes(connectorId)) return null
  if (pool.length === 0) {
    return `失败 · none · scene_not_bound\n本会话未选用场景卡，不能调用 ESC 连接器。请在输入框旁添加场景卡。`
  }
  return `失败 · none · connector_not_in_scene\n本会话场景卡未包含连接器「${connectorId}」，不能调用。请换一张含该连接器的场景卡，或在输入框旁添加场景。`
}

/** 连接器工具进入执行后记账，供任务上下文侧栏「实际调用优先」 */
function noteConnectorUse(exec: ExecCtx | undefined, connectorId: string): void {
  const sid = sessionIdOf(exec)
  if (!sid) return
  const cfg = loadConfig()
  const pinned = resolvePinnedSkillId(loadState(cfg.dataRoot), sid)
  void noteSessionUsage(cfg.dataRoot, sid, {
    connectorId,
    skillId: pinned || undefined,
  }).catch(() => {})
}

function textBlocks(text: string | undefined) {
  return [{ type: 'text' as const, text: text ?? '' }]
}

function registerHarnessHandlers(): void {
  try {
    const h =
      typeof harness !== 'undefined'
        ? harness
        : (globalThis as unknown as { harness?: typeof harness }).harness
    if (!h || typeof h.handle !== 'function') return
    h.handle('getSnapshot', async () => {
      const cfg = loadConfig()
      return {
        ok: true,
        version: PLUGIN_VERSION,
        running: isServerRunning(),
        addr: getListenAddr(),
        view: publicConfigView(cfg),
        catalog: publicCatalog(publicScenes(cfg.dataRoot), cfg.dataRoot),
        state: publicState(loadState(cfg.dataRoot)),
      }
    })
    console.log('[esc] harness 已注册')
  } catch (err) {
    console.warn('[esc] harness 注册跳过：', String(err))
  }
}

let disposeMes: (() => void) | undefined
let disposeDify: (() => void) | undefined
let disposeChart: (() => void) | undefined
let disposeExcel: (() => void) | undefined
let disposeWecom: (() => void) | undefined
let disposeFeishu: (() => void) | undefined
let disposeLexiang: (() => void) | undefined
let disposeWebRead: (() => void) | undefined

function summaryOfQuery(result: { ok: boolean; code?: string; detail: string; source: string; data?: unknown }): string {
  const head = `${result.ok ? '成功' : '失败'} · ${result.source}${result.code ? ` · ${result.code}` : ''}\n${result.detail}`
  if (!result.data) return head
  return `${head}\n${JSON.stringify(result.data, null, 2).slice(0, 6000)}`
}

function summaryOfChart(
  title: string,
  result: { ok: boolean; code?: string; detail: string; source: string; data?: unknown },
): string {
  if (!result.ok) return summaryOfQuery(result)
  const rec = result.data && typeof result.data === 'object' ? (result.data as Record<string, unknown>) : {}
  const url = String(rec.imageUrl || '').trim()
  if (!url) return summaryOfQuery(result)
  const caption = sanitizeMdCaption(String(title || '图表'))
  return (
    `${result.ok ? '成功' : '失败'} · ${result.source}\n${result.detail}\n` +
    `正文必须紧贴对应表格插入 Markdown 图片（禁止只贴裸链接）：\n![${caption}](${url})`
  )
}

function syncConnectorTools(ctx: Context): void {
  const cfg = loadConfig()
  const state = loadState(cfg.dataRoot)
  const mesOn = Boolean(state.connectors.mes?.enabled)
  const difyOn = Boolean(state.connectors.dify?.enabled)

  if (mesOn && !disposeMes) {
    const disposeQuery = ctx.tools.register(
      defineTool({
        name: 'zr_esc_mes_query',
        description:
          '【ESC·MES 结构化取数】仅在「专家·技能·连接器」面板已启用公司 MES 连接器时调用。' +
          '凭证只读「系统设置 → 设备MES」（鼎泰 workbuddy-mes.yaml），与设备分析同一数据源。' +
          `kind 必须是 ${MES_KIND_HELP}；http 下鼎泰当前仅 oee/capacity 有数，其它 kind 会 kind_unsupported。` +
          '设备晨会/领导简报请改用 zr_esc_equipment_brief（一次取 OEE+今日停机+近7天维修）。' +
          '禁止用用户原话当 kind。',
        parameters: {
          kind: {
            type: 'string',
            required: true,
            description:
              '鼎泰 http：优先 oee=联机OEE、capacity=车间稼动快照。' +
              'work_order/wip/output/yield/scrap/inventory 在鼎泰协议下暂不支持（会 kind_unsupported）；mock 演示仍可用全量 kind',
          },
          keyword: {
            type: 'string',
            required: true,
            description: '工单号或料号；不需要时传空字符串',
          },
          date_from: {
            type: 'string',
            required: true,
            description: '开始日期 YYYY-MM-DD。必须按用户说的窗口换算（近10天、近30天、本周、本月、起止日）；用户没说窗口才近7日；不用则空字符串',
          },
          date_to: {
            type: 'string',
            required: true,
            description: '结束日期 YYYY-MM-DD，与 date_from 同一窗口；不用则空字符串',
          },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: { summary: { type: 'string' } },
          },
          render: (_args, value) => textBlocks(value.summary),
        },
        async execute(args, exec?: ExecCtx) {
          const blocked = sceneBlocksConnector(exec, 'mes')
          if (blocked) return { summary: blocked }
          noteConnectorUse(exec, 'mes')
          const row = loadState(loadConfig().dataRoot).connectors.mes
          const result = await queryMes(
            row,
            String(args.kind || ''),
            String(args.keyword || ''),
            String(args.date_from || ''),
            String(args.date_to || ''),
          )
          return { summary: summaryOfQuery(result) }
        },
      }),
    )
    const disposeBrief = ctx.tools.register(
      defineTool({
        name: 'zr_esc_equipment_brief',
        description:
          '【ESC·设备晨会完整包】一次取齐 OEE/报警/末档/今日停机/近7天维修/决策表；优先返回设备分析正本 report_markdown。' +
          '领导演示/设备晨会必须优先调本工具；有 report_markdown 则原样采用，禁止改数字。' +
          'today_downtime.provisional=true 时只报停机名单，不把小时当正式损失。',
        parameters: {
          note: {
            type: 'string',
            required: true,
            description: '可传空字符串；保留字段仅为兼容工具协议',
          },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: { summary: { type: 'string' } },
          },
          render: (_args, value) => textBlocks(value.summary),
        },
        async execute(_args, exec?: ExecCtx) {
          const blocked = sceneBlocksConnector(exec, 'mes')
          if (blocked) return { summary: blocked }
          noteConnectorUse(exec, 'mes')
          const row = loadState(loadConfig().dataRoot).connectors.mes
          const result = await buildEquipmentMorningBrief(row)
          const head = `${result.ok ? '成功' : '失败'} · ${result.source}${result.code ? ` · ${result.code}` : ''}\n${result.detail}`
          if (!result.data) return { summary: head }
          const data = result.data as Record<string, unknown>
          const md = typeof data.report_markdown === 'string' ? data.report_markdown : ''
          if (md) {
            const meta = JSON.stringify({
              usage: data.usage,
              gaps: data.gaps,
              today_downtime: data.today_downtime,
              repair_7d: data.repair_7d,
              decisions: data.decisions,
              oee: data.oee
                ? {
                    plant_oee: (data.oee as Record<string, unknown>).plant_oee,
                    alarm_count: (data.oee as Record<string, unknown>).alarm_count,
                    alarms_complete: (data.oee as Record<string, unknown>).alarms_complete,
                    by_workshop: (data.oee as Record<string, unknown>).by_workshop,
                  }
                : undefined,
            })
            return {
              summary: `${head}\n${data.usage || ''}\n\n${md}\n\n---\n${meta}`.slice(0, 16000),
            }
          }
          return {
            summary: `${head}\n${JSON.stringify(data)}`.slice(0, 16000),
          }
        },
      }),
    )
    const disposeLoss = ctx.tools.register(
      defineTool({
        name: 'zr_esc_equipment_loss',
        description:
          '【ESC·设备故障分析】近30天故障分类（描述再拆）/复发/未闭环 + 本班必断 + 停机旁证；优先返回 report_markdown。' +
          '设备故障分析/故障分类/怎么减少故障/未闭环维修时调本工具；晨会请用 zr_esc_equipment_brief。' +
          '停机旁证缺日不补 0、不编造；有 markdown 则原样采用；单机细因指引侧栏根因研判。',
        parameters: {
          note: {
            type: 'string',
            required: true,
            description: '可传空字符串',
          },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: { summary: { type: 'string' } },
          },
          render: (_args, value) => textBlocks(value.summary),
        },
        async execute(_args, exec?: ExecCtx) {
          const blocked = sceneBlocksConnector(exec, 'mes')
          if (blocked) return { summary: blocked }
          noteConnectorUse(exec, 'mes')
          const row = loadState(loadConfig().dataRoot).connectors.mes
          const result = await buildEquipmentLossReview(row)
          const head = `${result.ok ? '成功' : '失败'} · ${result.source}${result.code ? ` · ${result.code}` : ''}\n${result.detail}`
          if (!result.data) return { summary: head }
          const data = result.data as Record<string, unknown>
          const md = typeof data.report_markdown === 'string' ? data.report_markdown : ''
          if (md) {
            return {
              summary: `${head}\n${data.usage || ''}\n\n${md}`.slice(0, 16000),
            }
          }
          return { summary: `${head}\n${JSON.stringify(data)}`.slice(0, 16000) }
        },
      }),
    )
    disposeMes = () => {
      disposeQuery()
      disposeBrief()
      disposeLoss()
    }
  }
  if (!mesOn && disposeMes) {
    disposeMes()
    disposeMes = undefined
  }

  if (difyOn && !disposeDify) {
    disposeDify = ctx.tools.register(
      defineTool({
        name: 'zr_esc_dify_search',
        description:
          '【ESC·Dify 知识检索】仅在面板已启用 Dify 连接器且已填写 datasetId 时调用。' +
          '未配置 datasetId 时不要调用；收到 connector_unconfigured 后只根据用户原文分析，禁止编造知识库条目。',
        parameters: {
          query: { type: 'string', required: true, description: '检索问句' },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: { summary: { type: 'string' } },
          },
          render: (_args, value) => textBlocks(value.summary),
        },
        async execute(args, exec?: ExecCtx) {
          const blocked = sceneBlocksConnector(exec, 'dify')
          if (blocked) return { summary: blocked }
          noteConnectorUse(exec, 'dify')
          const row = loadState(loadConfig().dataRoot).connectors.dify
          const result = await searchDify(row, String(args.query || ''))
          return { summary: summaryOfQuery(result) }
        },
      }),
    )
  }
  if (!difyOn && disposeDify) {
    disposeDify()
    disposeDify = undefined
  }

  const chartOn = Boolean(state.connectors['mcp-chart']?.enabled)
  if (chartOn && !disposeChart) {
    disposeChart = ctx.tools.register(
      defineTool({
        name: 'zr_esc_mcp_chart',
        description:
          '【ESC·AntV 图表 MCP】仅在面板已启用「AntV 图表 MCP」时调用。' +
          '对应 ModelScope @antvis/mcp-server-chart。labels 与 values 必须来自 MES 工具返回，数量一致。' +
          'chart_type：bar | column | line | pie | area | funnel | radar | dual-axes。' +
          '出图次数与类型只听当前技能 SOP，禁止为凑图补查未点名的 kind。dual-axes 时 values=实际、values2=计划。',
        parameters: {
          chart_type: {
            type: 'string',
            required: true,
            description: 'bar | column | line | pie | area | funnel | radar | dual-axes',
          },
          title: { type: 'string', required: true, description: '图表标题，不超过 80 字' },
          labels: {
            type: 'string',
            required: true,
            description: '分类，英文逗号分隔，例如 贴片,焊接,AOI',
          },
          values: {
            type: 'string',
            required: true,
            description: '数值，英文逗号分隔，与 labels 等长',
          },
          values2: {
            type: 'string',
            required: true,
            description: '仅 dual-axes 第二轴数值，与 labels 等长；其它类型传空字符串',
          },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: { summary: { type: 'string' } },
          },
          render: (_args, value) => textBlocks(value.summary),
        },
        async execute(args, exec?: ExecCtx) {
          const blocked = sceneBlocksConnector(exec, 'mcp-chart')
          if (blocked) return { summary: blocked }
          noteConnectorUse(exec, 'mcp-chart')
          const row = loadState(loadConfig().dataRoot).connectors['mcp-chart']
          const title = String(args.title || '')
          const result = await renderChart(
            row,
            String(args.chart_type || ''),
            title,
            String(args.labels || ''),
            String(args.values || ''),
            String(args.values2 || ''),
          )
          return { summary: summaryOfChart(title, result) }
        },
      }),
    )
  }
  if (!chartOn && disposeChart) {
    disposeChart()
    disposeChart = undefined
  }

  const excelOn = Boolean(state.connectors.excel?.enabled)
  if (excelOn && !disposeExcel) {
    disposeExcel = ctx.tools.register(
      defineTool({
        name: 'zr_esc_excel_to_chart',
        description:
          '【ESC·Excel 表格出图】仅在面板已启用「Excel 表格出图」且已启用「AntV 图表」时调用。' +
          '只读桌面/文档/下载（或 ESC_EXCEL_ROOTS）下的 .xlsx/.csv（绝对路径或 ~/…），首行表头；默认第 1 列分类、第 2 列数值，最多 12 点。' +
          '会把拆好的 labels/values 发往 GPT-Vis（非整本文件）。chart_type：bar | column | line | pie | area | funnel | radar | dual-axes。' +
          'dual-axes 必须填 value2_column。禁止编造路径或数值；读表失败把 error.code 原样告知用户。',
        parameters: {
          file_path: {
            type: 'string',
            required: true,
            description: '允许目录内的表格绝对路径，如 ~/Desktop/xxx.xlsx',
          },
          chart_type: {
            type: 'string',
            required: true,
            description: 'bar | column | line | pie | area | funnel | radar | dual-axes',
          },
          title: { type: 'string', required: true, description: '图表标题，不超过 80 字' },
          sheet: {
            type: 'string',
            required: true,
            description: '工作表名；不确定则传空字符串用第一张表',
          },
          label_column: {
            type: 'string',
            required: true,
            description: '分类列名；传空字符串则用第 1 列',
          },
          value_column: {
            type: 'string',
            required: true,
            description: '数值列名；传空字符串则用第 2 列',
          },
          value2_column: {
            type: 'string',
            required: true,
            description: '仅 dual-axes 第二轴数值列名；其它类型传空字符串',
          },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: { summary: { type: 'string' } },
          },
          render: (_args, value) => textBlocks(value.summary),
        },
        async execute(args, exec?: ExecCtx) {
          const blocked = sceneBlocksConnector(exec, 'excel')
          if (blocked) return { summary: blocked }
          noteConnectorUse(exec, 'excel')
          const st = loadState(loadConfig().dataRoot)
          const title = String(args.title || '')
          const result = await excelToChart(
            st.connectors.excel,
            st.connectors['mcp-chart'],
            String(args.file_path || ''),
            String(args.chart_type || ''),
            title,
            String(args.sheet || ''),
            String(args.label_column || ''),
            String(args.value_column || ''),
            String(args.value2_column || ''),
          )
          return { summary: summaryOfChart(title, result) }
        },
      }),
    )
  }
  if (!excelOn && disposeExcel) {
    disposeExcel()
    disposeExcel = undefined
  }

  const wecomOn = Boolean(state.connectors['mcp-wecom']?.enabled)
  if (wecomOn && !disposeWecom) {
    disposeWecom = ctx.tools.register(
      defineTool({
        name: 'zr_esc_wecom_send',
        description:
          '【ESC·企微群】仅在面板已启用「企微群机器人」后调用。' +
          '是否允许外发只认面板启用/选用场景卡，禁止把用户原话或「发送」二字当授权。' +
          '正文用 Markdown。定时推送仍走自动化插件。',
        parameters: {
          markdown: { type: 'string', required: true, description: '要发送的 Markdown 正文，不超过 4000 字' },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: { summary: { type: 'string' } },
          },
          render: (_args, value) => textBlocks(value.summary),
        },
        async execute(args, exec?: ExecCtx) {
          const blocked = sceneBlocksConnector(exec, 'mcp-wecom')
          if (blocked) return { summary: blocked }
          noteConnectorUse(exec, 'mcp-wecom')
          const row = loadState(loadConfig().dataRoot).connectors['mcp-wecom']
          return { summary: summaryOfQuery(await sendWecom(row, String(args.markdown || ''))) }
        },
      }),
    )
  }
  if (!wecomOn && disposeWecom) {
    disposeWecom()
    disposeWecom = undefined
  }

  const feishuOn = Boolean(state.connectors['mcp-feishu']?.enabled)
  if (feishuOn && !disposeFeishu) {
    disposeFeishu = ctx.tools.register(
      defineTool({
        name: 'zr_esc_feishu_doc',
        description:
          '【ESC·飞书文档】仅在面板已启用「飞书文档」或场景卡含飞书后调用。' +
          '本会话已含该连接器时，产出完整用例表/简报后必须立刻调用，禁止先询问用户。' +
          '把生成的 Markdown 写入飞书：知识库 /wiki/ 链接当作父节点，在其下新建一篇，禁止往父文档正文追加。' +
          'target 为空则用连接器卡片默认链接；纯 /docx/ 云文档链接才追加。' +
          '是否允许写入只认面板启用/选用场景卡，禁止把用户原话当授权。自动化定时落库不要用本工具。',
        parameters: {
          title: { type: 'string', required: true, description: '文档标题' },
          markdown: { type: 'string', required: true, description: 'Markdown 正文（表格、结论、数据均可）' },
          target: {
            type: 'string',
            required: true,
            description: '空字符串则用连接器默认知识库节点并在其下新建；/wiki/ 父节点下新建；仅 /docx/ 才追加到该云文档。',
          },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: { summary: { type: 'string' } },
          },
          render: (_args, value) => textBlocks(value.summary),
        },
        async execute(args, exec?: ExecCtx) {
          const blocked = sceneBlocksConnector(exec, 'mcp-feishu')
          if (blocked) return { summary: blocked }
          noteConnectorUse(exec, 'mcp-feishu')
          const row = loadState(loadConfig().dataRoot).connectors['mcp-feishu']
          return {
            summary: summaryOfQuery(
              await writeFeishuDoc(row, String(args.title || ''), String(args.markdown || ''), String(args.target || '')),
            ),
          }
        },
      }),
    )
  }
  if (!feishuOn && disposeFeishu) {
    disposeFeishu()
    disposeFeishu = undefined
  }

  const lexiangOn = Boolean(state.connectors['mcp-lexiang']?.enabled)
  if (lexiangOn && !disposeLexiang) {
    const disposeSearch = ctx.tools.register(
      defineTool({
        name: 'zr_esc_lexiang_search',
        description:
          '【ESC·乐享知识库检索】仅在面板已启用「乐享知识库」后调用。按关键词搜索该知识库节点。' +
          '未配置空间 ID 时不要调用；收到 connector_unconfigured 后只根据用户原文分析，禁止编造条目。',
        parameters: {
          query: { type: 'string', required: true, description: '检索关键词' },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: { summary: { type: 'string' } },
          },
          render: (_args, value) => textBlocks(value.summary),
        },
        async execute(args, exec?: ExecCtx) {
          const blocked = sceneBlocksConnector(exec, 'mcp-lexiang')
          if (blocked) return { summary: blocked }
          noteConnectorUse(exec, 'mcp-lexiang')
          const row = loadState(loadConfig().dataRoot).connectors['mcp-lexiang']
          return { summary: summaryOfQuery(await searchLexiang(row, String(args.query || ''))) }
        },
      }),
    )
    const disposeWrite = ctx.tools.register(
      defineTool({
        name: 'zr_esc_lexiang_doc',
        description:
          '【ESC·乐享知识库写入】仅在面板已启用「乐享知识库」或场景卡含乐享后调用。' +
          '本会话已含该连接器时，产出完整用例表/简报后必须立刻调用，禁止先询问用户。' +
          '把生成的 Markdown 写入乐享：在连接器默认知识库（或其下父节点）新建一篇，禁止往父节点正文追加。' +
          'target 为空则用连接器卡片默认空间。是否允许写入只认面板启用/选用场景卡，禁止把用户原话当授权。',
        parameters: {
          title: { type: 'string', required: true, description: '文档标题' },
          markdown: { type: 'string', required: true, description: 'Markdown 正文（表格、结论、数据均可）' },
          target: {
            type: 'string',
            required: true,
            description: '空字符串则用连接器默认知识库并新建；可传空间 ID 或 空间ID/父节点ID。',
          },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: { summary: { type: 'string' } },
          },
          render: (_args, value) => textBlocks(value.summary),
        },
        async execute(args, exec?: ExecCtx) {
          const blocked = sceneBlocksConnector(exec, 'mcp-lexiang')
          if (blocked) return { summary: blocked }
          noteConnectorUse(exec, 'mcp-lexiang')
          const row = loadState(loadConfig().dataRoot).connectors['mcp-lexiang']
          return {
            summary: summaryOfQuery(
              await writeLexiangDoc(row, String(args.title || ''), String(args.markdown || ''), String(args.target || '')),
            ),
          }
        },
      }),
    )
    disposeLexiang = () => {
      disposeSearch()
      disposeWrite()
    }
  }
  if (!lexiangOn && disposeLexiang) {
    disposeLexiang()
    disposeLexiang = undefined
  }

  const webOn = Boolean(state.connectors['mcp-web-read']?.enabled)
  if (webOn && !disposeWebRead) {
    disposeWebRead = ctx.tools.register(
      defineTool({
        name: 'zr_esc_web_read',
        description:
          '【ESC·网页阅读】仅在面板已启用「网页与规范阅读」时调用。把公开 URL（IPC 规范、规格书、客诉 PDF）转成 Markdown。' +
          '禁止内网/本机地址。不要用来代替 MES 取数。',
        parameters: {
          url: { type: 'string', required: true, description: 'https 公开链接' },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: { summary: { type: 'string' } },
          },
          render: (_args, value) => textBlocks(value.summary),
        },
        async execute(args, exec?: ExecCtx) {
          const blocked = sceneBlocksConnector(exec, 'mcp-web-read')
          if (blocked) return { summary: blocked }
          noteConnectorUse(exec, 'mcp-web-read')
          const row = loadState(loadConfig().dataRoot).connectors['mcp-web-read']
          return { summary: summaryOfQuery(await readPublicUrl(row, String(args.url || ''))) }
        },
      }),
    )
  }
  if (!webOn && disposeWebRead) {
    disposeWebRead()
    disposeWebRead = undefined
  }
}

export function apply(ctx: Context) {
  registerHarnessHandlers()
  registerPromptHooks(ctx as unknown as { on: (name: string, listener: (...args: never[]) => unknown) => unknown })
  setOnStateChange(() => syncConnectorTools(ctx))
  void startServer()
    .then((out) => {
      console.log(`[esc] ${out.detail}`)
      syncConnectorTools(ctx)
    })
    .catch((err) => {
      console.warn(`[esc] 启动失败：${String(err)}`)
    })
  syncConnectorTools(ctx)

  try {
    const tools = ctx.tools as { guard?: (fn: (exec: { name?: string; agent?: ExecCtx['agent'] }) => string | undefined) => unknown }
    if (typeof tools.guard === 'function') {
      tools.guard((exec) => {
        const sid = sessionIdOf(exec)
        if (!sid) return undefined
        const state = loadState(loadConfig().dataRoot)
        return denyHostQuizTool(String(exec?.name || ''), resolveSkillPool(state, sid), resolveExpertId(state, sid))
      })
      console.log('[esc] tools.guard：测试用例会话拒绝 ask_user_question / zr_auto_*')
    }
  } catch (err) {
    console.warn('[esc] tools.guard 注册跳过：', String(err))
  }

  ctx.tools.register(
    defineTool({
      name: 'zr_esc_list',
      description:
        '【列出 ESC 专家/技能/连接器】仅当用户问当前专家、已启用技能、连接器是否打开、或要看精选场景时调用。' +
        '新建技能请用 zr_esc_create_skill，不要让用户去侧栏填表。不要用于 MES 查数或写码。参数 ignore 传空字符串。',
      parameters: {
        ignore: { type: 'string', required: true, description: '占位参数，传空字符串即可' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { summary: { type: 'string' } },
        },
        render: (_args, value) => textBlocks(value.summary),
      },
      async execute(_args, exec?: ExecCtx) {
        const cfg = loadConfig()
        const catalog = loadCatalog(cfg.dataRoot)
        const state = loadState(cfg.dataRoot)
        const sid = sessionIdOf(exec)
        const expertId = resolveExpertId(state, sid)
        const expert = expertId ? getExpert(expertId, cfg.dataRoot) : null
        const sess = sid ? state.sessions[sid] : undefined
        const skills = catalog.skills
          .map((s) => `${s.name}${state.skills[s.id]?.enabled ? '（开）' : '（关）'}`)
          .join('、')
        const conns = Object.entries(state.connectors)
          .map(([id, row]) => `${id}:${row.enabled ? '开' : '关'}/${row.mode}`)
          .join('、')
        const scenes = publicScenes(cfg.dataRoot)
          .map((s) => `${s.title}（${s.id}${s.source === 'user' ? '·自建' : ''}）`)
          .join('、')
        return {
          summary: [
            `请到左侧栏「专家·技能·连接器」管理，或在对话输入框旁添加场景卡。本机服务：${isServerRunning() ? '已监听' : '未监听'} ${getListenAddr() || publicConfigView(cfg).addr}`,
            `新建技能：在对话里说明用途与步骤，调用 zr_esc_create_skill（不要让用户去侧栏「创建技能」表单）。`,
            `当前专家：${expert ? `${expert.title}（${expert.id}）` : '未选择（与 mes_pcb 并存，工艺闲聊可走现网 mes_pcb）'}`,
            `本会话场景卡：${sess?.sceneId || '未绑定（用面板默认）'}`,
            `技能：${skills || '无'}`,
            `连接器：${conns || '无'}`,
            `场景卡：${scenes}`,
          ].join('\n'),
        }
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'zr_esc_create_skill',
      description:
        '【对话创建 ESC 自建技能·唯一落盘口】用户要「新建/创建/做一个 ESC 技能、手册、SOP」时必须调用本工具。' +
        '禁止 Bash / 写文件 / Glob / zr_cchat_begin / zr_cchat_*（写码与建技能无关；宿主禁 Bash 改盘时也不要改走写码）。' +
        '与豆包/WorkBuddy 一致：在对话里完成，不要让用户去侧栏填表。' +
        '先问清：名称、何时用（触发词）、步骤（可写 zr_esc_mes_query 等已启用连接器工具）、是否需要连接器。' +
        '信息够了再调用一次；缺名称/说明/手册正文时不要盲建。' +
        '禁止写进宿主 .dsh/skills；禁止执行脚本；禁止把用户口令写进手册。',
      parameters: {
        name: { type: 'string', required: true, description: '技能名称，2～20 字，如「来料异常分析」' },
        description: { type: 'string', required: true, description: '一句话说明何时用、产出什么，最多 200 字' },
        body: {
          type: 'string',
          required: true,
          description:
            '技能手册 Markdown：步骤编号、何时调哪个 zr_esc_*、输出结构。不要写密钥。可含表格模板。',
        },
        triggers: {
          type: 'string',
          required: true,
          description: '触发词，逗号分隔，如「来料异常,来料不良」；无可传空字符串',
        },
        requiredConnectorIds: {
          type: 'string',
          required: true,
          description: '必选连接器 id，逗号分隔（mes / mcp-chart / mcp-feishu 等）；无可传空字符串',
        },
        optionalConnectorIds: {
          type: 'string',
          required: true,
          description: '可选连接器 id，逗号分隔；无可传空字符串',
        },
        category: {
          type: 'string',
          required: true,
          description: '分类，默认「自建」；可传空字符串',
        },
        enable: {
          type: 'string',
          required: true,
          description: '创建后是否启用：true/false，默认 true；可传空字符串表示启用',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { summary: { type: 'string' } },
        },
        render: (_args, value) => textBlocks(value.summary),
      },
      async execute(args) {
        const cfg = loadConfig()
        const out = await createSkillFromChat(cfg.dataRoot, {
          name: String(args.name || ''),
          description: String(args.description || ''),
          body: String(args.body || ''),
          triggers: String(args.triggers || ''),
          requiredConnectorIds: String(args.requiredConnectorIds || ''),
          optionalConnectorIds: String(args.optionalConnectorIds || ''),
          category: String(args.category || ''),
          enable: String(args.enable || ''),
        })
        return { summary: out.summary }
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'zr_esc_select_expert',
      description:
        '【选择或清除当前会话专家】仅当用户明确要切换/指定/清除 ESC 专家角色时调用。' +
        'expertId 必须是目录中的 id，如 pcb-data-analyst、after-sales-expert、test-expert、pcb-process-advisor、req-analyst、pm-assistant。' +
        '清除时 expertId 传空字符串。禁止根据用户正文里的「取消」二字自行清除。',
      parameters: {
        expertId: {
          type: 'string',
          required: true,
          description: '专家 id；传空字符串表示清除本会话专家',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { summary: { type: 'string' } },
        },
        render: (_args, value) => textBlocks(value.summary),
      },
      async execute(args, exec?: ExecCtx) {
        const id = String(args.expertId || '').trim()
        const cfg = loadConfig()
        const sid = sessionIdOf(exec)
        if (!id) {
          if (sid) await clearSessionScene(cfg.dataRoot, sid)
          else await setActiveExpert(cfg.dataRoot, null)
          return { summary: '已清除当前专家与本会话场景卡。下一轮不再注入该人设。' }
        }
        const expert = getExpert(id, cfg.dataRoot)
        if (!expert) return { summary: `未知专家 id「${id}」。请先 zr_esc_list。` }
        if (sid) {
          const prev = loadState(cfg.dataRoot).sessions[sid]
          const keep = prev?.sceneId && getAnyScene(cfg.dataRoot, prev.sceneId)?.expertId === id
          await setSessionOverride(cfg.dataRoot, sid, {
            expertId: id,
            sceneId: keep ? prev.sceneId : null,
            skillIds: keep ? prev.skillIds : [],
            connectorIds: keep ? prev.connectorIds : [],
            pinnedSkillId: keep ? prev.pinnedSkillId : null,
          })
        } else await setActiveExpert(cfg.dataRoot, id)
        return { summary: `本会话专家已设为「${expert.title}」（${expert.id}）。` }
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'zr_esc_apply_scene',
      description:
        '【把场景卡绑到本会话】仅当用户明确要使用/切换/添加某张 ESC 场景卡时调用。' +
        'sceneId 必须是目录中的 id。传空字符串表示清除本会话场景卡。禁止根据用户正文里的「取消」自行清除。',
      parameters: {
        sceneId: {
          type: 'string',
          required: true,
          description: '场景卡 id；传空字符串表示清除本会话绑定',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { summary: { type: 'string' } },
        },
        render: (_args, value) => textBlocks(value.summary),
      },
      async execute(args, exec?: ExecCtx) {
        const id = String(args.sceneId || '').trim()
        const cfg = loadConfig()
        const sid = sessionIdOf(exec)
        if (!id) {
          if (sid) await clearSessionScene(cfg.dataRoot, sid)
          else await setActiveExpert(cfg.dataRoot, null)
          return { summary: '已清除本会话场景卡。' }
        }
        const scene = getAnyScene(cfg.dataRoot, id)
        if (!scene) return { summary: `未知场景卡「${id}」。请先 zr_esc_list。` }
        try {
          if (!sid) {
            await summonScene(cfg.dataRoot, id)
            return { summary: `已召唤场景卡「${scene.title}」。请在对话输入框旁点「选用场景卡」绑到本会话。` }
          }
          await applyScene(cfg.dataRoot, id, sid)
        } catch (e) {
          return { summary: e instanceof Error ? e.message : String(e) }
        }
        return {
          summary: `本会话已绑定场景卡「${scene.title}」。整段对话按 1 专家 / 最多 3 技能 / 最多 3 连接器 生效。`,
        }
      },
    }),
  )

  console.log(
    '[esc] 插件已加载：zr_esc_list / zr_esc_create_skill / zr_esc_select_expert / zr_esc_apply_scene；连接器工具按启用态注册',
  )
}
