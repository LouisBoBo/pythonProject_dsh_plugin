# 问数：基于 MES 只读接口的自然语言取数 — 可行性实施方案

> **状态**：P0 已实现（2026-12-17，`@zhongruan/dsh-device-assist` 0.4.0；含问数回复内嵌图表增强；P1 指标与存为报表未实现）  
> **验证范围**：`npm run build` + `node lib/self-test.js` 通过（计划校验/注入拒绝/确定性澄清/10 指标注入源执行/stub MES 联调/只读门禁）；尚未对现场 MES 做真实联调、未打包上传  
> **产品落点**：`@zhongruan/dsh-device-assist` 侧栏「问数」页签 + 宿主对话工具 `zr_device_ask`  
> **需求主轴（写死）**：用已配置的鼎泰 MES 登录账号与已抓包/已接通的**只读接口**做自然语言问数——用户问一句，系统出「数字 + 图表 + 口径 + 证据」，**不做 Text2SQL、不写回 MES**。  
> **真源纪律**：只读门禁 `MES_READ_ONLY` / `assertMesHttpAllowed` 不放松；不编造未返回的数值/字段；无数据/无接口直接写 `gaps`。  
> **关联文档**：[AI设备分析助手-可行性实施方案.md](./AI设备分析助手-可行性实施方案.md)、[龙南鼎泰MES-设备相关接口抓包文档.md](./龙南鼎泰MES-设备相关接口抓包文档.md)、[设备维修故障根因研判-可行性实施方案.md](./设备维修故障根因研判-可行性实施方案.md)、[预测性维护-有据提前排程-可行性实施方案.md](./预测性维护-有据提前排程-可行性实施方案.md)

---

## 0. 一句话与边界

| 是 | 不是 |
|----|------|
| 用 MES 只读接口回答「多少 / 最多 / 分布 / 趋势 / 明细」 | 第二套 MES 报表设计器 / 自由 SQL 查询台 |
| 指标口径固定、可对账，答案附来源接口与数据截至时间 | 模型自由拼接口、自由算数、编造数字 |
| 对话与面板两个入口共用同一套取数语义层 | 为每个问句硬编码一个接口调用 |
| 只读：仅查询类 GET 与查询类 POST（Info/Page/Detail） | 任何写回（派工/关单/保养确认/任务改期） |

**与现有三个模块的分工（写死）**

| 模块 | 回答的问题 | 时态 |
|------|------------|------|
| 总览驾驶舱 | 今天要拍哪些板（固定视图） | 当前 / 今日 |
| 故障根因研判 | 这台已报修的机器坏在哪、怎么修 | 已报修后 |
| 预测性维护 | 谁该在何时保养/点检/防修 | 未发生前 |
| **问数** | **任意时间窗、任意维度的设备数据是多少、谁最多、怎么分布** | **当前 + 历史（可扩）** |

---

## 1. 为什么可行（对照现场接口）

### 1.1 可用接口盘点

**已接通适配层（P0 直接用）**

| 数据域 | 接口 | 关键字段 | 适配位置 |
|--------|------|----------|----------|
| 设备台账 | `POST /api/md/formdata/Page` Pid=`466217387008070` | `ENo` `EName` `DeptNo` `Standards` `WorkStatus` `GroupNo` | `src/adapters/mes_erp.ts`（`fetchEquipmentPages` / `mapEquipmentRow`） |
| 实时状态 | `GET /api/cnc/Report/GetDeviceStatusBySp3` `type=MONITOR` `WN=CX\|ZK` | `CEQUIPMENT_CODE` `CEQUIPMENT_NAME` `CREAL_STATUS` `COEE` `CPROGRESS` `CITEM_NO` `SumAlarm` `AlarmTime` `CMACHINE_TIME` | `src/adapters/mes_erp.ts`（`fetchCncMonitor` / `ingestMonitorRows`） |
| 近实时轨迹 | 同上 `type=EAP_RECORD` `DN=<设备编码>` | `CMACHINE_NAME` `CMACHINE_TIME` `CREAL_STATUS` | `src/adapters/mes_erp.ts`（`fetchTodayEapStopByCode` / `mesGetTelemetry`） |
| 今日非计划停机 | 上述 MONITOR `AlarmTime` + EAP 积分 + 当日粘性账本 | 时长、原因分桶（维修/离线/报警/其他停机）、按车间/按机 | `src/adapters/mes_erp.ts`（`mesStopHoursState`） |
| 维修单 | `GET /api/eam/Repair/GetRepairDatas`（`startTime` / `endTime` / `workshop` / `Status` / `errorCode` / 分页） | `CREPAIR_CODE` `CWC_NO` `CWC_NAME` `CERROR_CODE` `CERROR_NAME` `CSTATUS` `CSTATUS_NAME` `CAPPLY_DATE` `CSTART_REPAIR_DATE` `CEND_REPAIR_DATE` `CIS_URGENT_ZH` `CREPAIR_DESC` | `src/adapters/mes_erp.ts` / `src/repair_tickets.ts` |
| 待保养 | `GET /api/eam/Maintain/GetWaitingTasks` | `CWC_NO` `CWC_NAME` `CTEMP_NAME` `CTASK_TAG` `CTASK_STAND_TIME_S/E` `CPARENT_WC_NO` `CID` | `src/adapters/mes_maintain.ts` |
| 待点检 | `GET /api/dt/Report/GetWaitingTasks`（`startTime`/`endTime` 必填，窗宽 ±7 日） | 同上 + `CSTATUS` | `src/adapters/mes_maintain.ts` |

**已抓包、P1 再接（扩展问数范围）**

| 数据域 | 接口 | 说明 | 本方案用途 |
|--------|------|------|------------|
| 报警明细 | `POST /api/MD/ReportDesigner/Page` Pid=`234732379861061` | 设备编码、报警编码、报警信息、产品型号、批次号、日期、报警起止时间 | 报警次数 / 报警 Top / 报警趋势 |
| 成型稼动 | `GET /api/cnc/Report/GetOeeReport` `type=DATE_OEE_NEW` `condition=ST:..;ET:..;WN:CX;DT:DAY` | `CX_NAME` `CSHIFT_DATE` `CY_VALUE1/2/3` | 按日 OEE 趋势 |
| 钻机稼动 | `GET /api/cnc/Report/GetDrillOeeDay` / `GetDrillOeeMachine` | `startDt` `endDt` `condition` `axle` | 钻孔 OEE 按日/按机 |
| 锣机稼动 | `GET /api/cnc/Report/GetCncOeeDay` / `GetCncOeeMachine` | `startDt` `endDt` `condition` | 锣机 OEE |
| 车间汇总 | `GetDeviceStatusBySp3` `type=WHOLE` | `CWHOLE_OEE` `CWHOLE_START_RATE` `BASE_OEE_STR` | 车间综合稼动 KPI（可选 P0） |
| 字典 | `GET /api/eam/Report/GetWorkShop`、`/api/eam/Repair/GetErrorCode`、`/api/eam/Repair/GetRepairStatus` | 车间/故障/状态中文名 | 维度归一与下拉枚举 |
| 故障代码表 | `POST /api/md/formdata/Page` Pid=`99628874530886` | `CERROR_CODE` `CERROR_NAME` `CERROR_DESC` | 故障类型补全（可选） |

**明确不用于问数**

- `TBL_EAP_OEE` 表单（Pid=`234748346933318`）：百万行且鼎泰侧 `SearchList` 过滤不生效，**禁止**在问数里做全表/大页扫描；历史 OEE 一律走 §1.1 的按日/按机稼动报表。
- 任何写入口（见抓包文档 §8）：一律不接。

### 1.2 结论

- 数据面覆盖「设备 / 状态 / 停机 / 维修 / 保养 / 点检」六个高频设备域，足以支撑 P0 问数；
- 现有总览缓存（`CACHE_MS = 90s`、当日停机粘性账本、维修/保养/点检原始行缓存）可直接复用，P0 不需要新增对外接口；
- 主要难点不是取数，而是**把指标口径固定住**、**把模型限制在查询计划层**、**把无数据说清楚**。

---

## 2. 目标体验

### 2.1 用户路径

```text
侧栏「AI 设备分析助手」→ 第 4 个页签「问数」
  → 输入问题或点快捷问题 chip
  → （歧义时）出现澄清选项，点选后继续
  → 答案卡：一句话结论 + 数字/图表 + 表格 + 口径说明 + 数据截至 + 证据（接口/字段）
  → 可继续追问（沿用上一轮时间窗/过滤）/ 点设备看详情 / 跳故障根因研判或预测性维护
  → （P1）存为报告，进现有「报告」列表
宿主对话：「钻孔车间今天停机最久的是哪几台？」
  → 模型调 zr_device_ask → 返回同样结构化的答案文本
```

### 2.2 典型问句

**P0（现有接口即可答）**

| 类别 | 问句示例 |
|------|----------|
| 当前状态 | 「现在成型车间有多少台停机/报警/离线？」「钻孔车间有哪些设备在报警？」 |
| 实时稼动 | 「成型和钻孔当前平均 OEE 各是多少？」 |
| 今日停机 | 「今天非计划停机最久的前 10 台设备」「今日停机按车间分布」「今日停机原因占比（维修/离线/报警）」 |
| 维修 | 「近 7 天各车间维修单量」「待派工维修单还有多少张，按故障类型分」「哪些设备近 30 天报修最多」 |
| 保养 | 「待保养任务按车间分布」「已逾期的保养任务有哪些设备」「3 日内到期的保养有多少」 |
| 点检 | 「点检欠账按车间分布」「今天要检的任务有哪些」 |
| 台账/明细 | 「压合车间设备清单」「某台设备的台账、当前状态、未闭环维修单和待保养」 |
| 预测排程 | 「立即窗的保养/点检/维修风险各有多少条」 |

**P1（补接报警/稼动报表后可答）**

- 「近 7 天每天非计划停机时长趋势」
- 「上周成型车间每日 OEE 趋势」「昨天钻孔车间 OEE 最低的 10 台」
- 「最近 30 天哪种报警最多」「本月报警次数按设备 Top10」

### 2.3 验收剧本

**剧本 A · 状态问数**
问「现在钻孔车间有多少台停机？」→ 答案给出数字、明细设备列表、数据截至时间、来源接口（MONITOR `WN=ZK`）、口径「CREAL_STATUS=停机中（联机设备）」；数字与总览驾驶舱同源一致。

**剧本 B · 停机排行**
问「今天非计划停机最久的前 10 台」→ 柱状图 + 表格（设备、车间、时长、原因）；`calibre` 写清停机时长来源（粘性账本/EAP 积分）与是否仍在补全；无时长设备不出现。

**剧本 C · 维修/保养计数**
问「近 7 天待派工维修单按故障类型分」→ 表格 + 计数；过滤命中状态字典（待派工）；超过行数上限时 `gaps` 明示「明细仅取前 300 条，总数可能不全」。

**剧本 D · 歧义澄清**
问「今天停机多少？」→ 不直接猜，返回澄清选项：「当前停机状态台数」/「今日非计划停机累计时长」；点选后执行。

**剧本 E · 未配置 / 失败不编造**
未配置 MES 或在非内网环境（MES 超时）→ 返回明确错误码与提示（去「系统设置 → 设备MES」/稍后重试），**不返回任何假数字**；LLM 未配置时自由问句提示未配置，快捷 chips 仍可用（预置查询计划，不依赖 LLM）。

**剧本 F · 只读与注入防护**
任意问句不得导致对 MES 的写请求；模型输出的计划若包含非白名单指标/维度/接口（如伪造路径、`Pid`），校验层直接拒绝并返回 `invalid_plan`，不发起请求。

---

## 3. 架构与模块

```mermaid
flowchart LR
  subgraph client["DSH 客户端"]
    UI["侧栏页签「问数」<br/>输入 / chips / 答案卡 / 图表"]
    CHAT["宿主对话<br/>zr_device_ask"]
  end

  subgraph server["device-assist 本机服务 :18794"]
    API["/api/ask-data<br/>/api/ask-data/execute<br/>/api/ask-data/catalog"]
    PLAN["ask_plan.ts<br/>LLM 计划生成 + 规则兜底 + 校验"]
    CAT["ask_catalog.ts<br/>指标 / 维度 / 口径注册表"]
    EXEC["ask_execute.ts<br/>确定性取数与聚合"]
    NARR["ask_narrate.ts<br/>结论/图表/证据/缺口"]
  end

  subgraph adapters["只读适配层（已有 + P1 新增）"]
    ERPCRUD["mes_erp.ts 缓存快照<br/>台账 / MONITOR / EAP / 停机 / 维修 / 保养 / 点检"]
    PDM["pdm_schedule.ts<br/>排程条目"]
    LATER["P1: 报警报表 / 按日稼动报表 / 字典"]
    GATE["mes_http.ts<br/>只读门禁 + 登录 Token"]
  end

  UI --> API --> PLAN --> CAT
  PLAN --> EXEC --> CAT
  EXEC --> ERPCRUD
  EXEC --> PDM
  EXEC -.P1.-> LATER
  ERPCRUD --> GATE
  LATER --> GATE
  EXEC --> NARR --> API --> UI
  CHAT --> EXEC
```

**关键原则**：LLM 只负责「自然语言 → 查询计划」，**不参与取数、不做算术、不写答案里的数值**；计划必须过白名单校验器；执行层全部是确定性代码。

### 3.1 模块拆分

| 文件 | 职责 | 阶段 |
|------|------|------|
| `src/ask_catalog.ts` | 指标/维度/过滤/时间预设注册表、口径说明、快捷问题 chips、限制常量 | P0 |
| `src/ask_plan.ts` | 调 `llm.ts` 生成 `AskQueryPlan`；提示词拼装；`validatePlan()`；关键词规则兜底（仅 chips/固定问法）；歧义澄清 | P0 |
| `src/ask_execute.ts` | 每个指标一个执行器：取数（复用缓存/适配）→ 过滤 → 分组聚合 → 排序截断 → 证据与 gaps | P0 |
| `src/ask_narrate.ts` | 模板生成一句话结论、`understood`、`calibre`、表格列定义、chart spec（2 维透视/横向排行/截断说明）；P1 可选 LLM 润色（锁数字） | P0 |
| `src/ask_chart_mcp.ts` | 把聚合后的 `AskChart` 交给 AntV GPT-Vis（MCP 图表服务）生成 https 图表图片，嵌入 `zr_device_ask` 回复输出区域；只发标题/分类/数值，失败 fail-open | 0.4.0 |
| `src/types.ts` | 扩展 `AskQueryPlan` / `AskAnswer` / `AskErrorCode` 等契约 | P0 |
| `src/adapters/mes_erp.ts` | 暴露问数所需的快照/按时间窗修单查询；不破坏现有缓存与总览 | P0 |
| `src/server.ts` | 注册 `/api/ask-data*` 路由；沿用写保护头与 CORS | P0 |
| `src/index.ts` | 注册 `zr_device_ask` 工具；更新系统提示词 PROMPT | P0 |
| `src/client.js` | 第 4 个页签「问数」：输入、chips、澄清、答案卡、图表、证据折叠、追问 | P0 |
| `assets/prompts/ask-data.md` | 计划生成系统提示（含目录裁剪、JSON 约束、禁止项、few-shot） | P0 |
| `src/adapters/mes_alarm_report.ts` | 报警报表只读适配（Pid=`234732379861061`） | P1 |
| `src/adapters/mes_oee_report.ts` | 按日/按机稼动报表只读适配 | P1 |
| `src/self-test.ts` | 计划校验、指标执行、口径一致性、只读守卫单测 | P0 |
| `scripts/verify-ask-metrics.mjs` | 真实/缓存下校验问数结果与总览、排程一致 | P0（可选延后） |

**刻意不改**：`dsh-llm-meter`、MES 只读门禁白名单之外任何路径、现有三页签主流程与 KPI 口径。

---

## 4. 指标语义层（写死）

### 4.1 P0 指标注册表

> 所有指标必须声明：`id`、中文名、口径、来源、可用维度/过滤、默认时间窗、上限。实现前按此表逐项对齐字段。

| 指标 id | 中文名 | 口径（写死） | 来源（已接通接口/缓存） | 维度 | 过滤 | 默认时间 |
|---------|--------|--------------|--------------------------|------|------|----------|
| `device_count` | 设备台数 | 台账行按设备编号 `ENo` 去重计数（台账缓存缺失时回退缓存设备并写 gap） | 表单 Page Pid=`466217387008070`（台账缓存） | workshop(DeptNo) | workshop、equipment 模糊 | 当前（无时间维） |
| `device_status_current` | 当前状态台数 | 联机设备按归一状态计数：运行/报警/停机/离线/待机；**仅覆盖 CX/ZK 联机设备**，非联机车间写 gaps | `GetDeviceStatusBySp3` `type=MONITOR`（CX、ZK 全量） | workshop、status、equipment | workshop、status | 当前（无时间维） |
| `device_oee_current` | 当前实时 OEE | 有 `COEE` 设备的平均 `COEE`（0~1 → ×100 展示 %）；无 OEE 设备不计入分母并写 gaps | 同上 MONITOR | workshop、equipment | workshop、equipment | 当前 |
| `workshop_oee_current` | 车间综合稼动 | **实现落地**：P0 未新增 `type=WHOLE` 请求，按设备台账 `DeptNo` 分组取联机设备 `COEE` 平均（与 `device_oee_current` 同分母规则，缺 COEE 写 gaps）；后续如需 `CWHOLE_OEE` 再补只读 GET 并保留回退标注 | 同上 MONITOR（复用缓存） | workshop | workshop | 当前 |
| `downtime_today_nonplan` | 今日非计划停机时长 | 当日 00:00（上海时区）起累计；来源=粘性账本/EAP 轨迹积分 + MONITOR `AlarmTime` 单调取大；**只统计联机覆盖设备**（与总览 `unplannedStopHours` 同口径）；单位小时，**每设备小时数保留 2 位小数**，原因切片末段吸收四舍五入差以保证切片和=设备总时长；原因分桶：维修中/离线/报警/其他停机（有未关闭维修单整段归维修中） | `mes_erp.ts` 停机账本（`mesGetPdmContext` / `mesStopHoursState`） | workshop、equipment、reason | workshop、equipment、reason | 今日（固定） |
| `repair_count` | 维修单量 | 按 `CREPAIR_CODE` 去重计数；时间按 `CAPPLY_DATE`（按 `startTime/endTime` 只读查询，含首尾日）；状态取 `CSTATUS_NAME` 归一；**单次查询最多 3 页 × 100 条**（`repair_tickets.ts queryRepairTicketsRange`），截断写 gaps（这时计数为「已取样本量」并明确标注，不冒充全量） | `GET /api/eam/Repair/GetRepairDatas` | workshop、status、fault、urgent、equipment、date | workshop、status（待派工/已派工/维修中/已完成/已关闭，支持近义归一）、fault、urgent、equipment、时间窗 | 近 7 天 |
| `repair_open_count` | 未闭环维修单量 | `repair_count` 的快捷口径：无结束时间且状态名不匹配 关闭/完成/已完成/CLOSED/DONE/作废/取消；默认时间窗扩为近 30 天；截断 gap 同 `repair_count` | 同上 | workshop、status、fault、urgent、equipment、date | 同 `repair_count` | 近 30 天 |
| `maintain_pending_count` | 待保养任务数 | 复用 `normalizeMaintTaskRows` 过滤后计数；窗口按标准任务窗右端（`CTASK_STAND_TIME_E`）算逾期/今日/1–3 日/4–7 日/无日期；无日期不猜 dueAt，归「无日期」并写 gaps；超出 7 日主表的任务不计入并写 gaps；原始行达 200 行上限写截断 gap | `GET /api/eam/Maintain/GetWaitingTasks`（复用 `mesGetPdmContext().maintRaw` 缓存） | workshop、equipment、window、template | workshop、window、equipment、template | 当前待办（±7 日窗） |
| `inspect_pending_count` | 待点检任务数 | 同保养；**实现落地**：复用现有 `mes_erp` 缓存 `inspRaw`（上游点检请求已带今日 ±7 日窗 `startTime/endTime`，问数不新增接口调用）；分桶与 gaps 规则同保养 | `GET /api/dt/Report/GetWaitingTasks`（复用 `mesGetPdmContext().inspRaw` 缓存） | workshop、equipment、window、template | workshop、window、equipment、template | 当前待办（±7 日窗） |
| `pdm_schedule_count` | 提前排程条数 | 直接复用 `listPdmSchedule({ maxWindowDays: 7, page: 1, pageSize: 500 })` 的 `PdmScheduleItem` 计数，**与预测性维护页同源**；只统计 `windowDays ≤ 7`（分桶 immediate/within3d/within7d）；`total > items.length` 写截断 gap | `src/pdm_schedule.ts`（同源只读） | kind、window、priority、workshop | kind、window、priority、workshop | 当前排程 |

### 4.2 P1 指标（需补接适配）

| 指标 id | 中文名 | 口径 | 来源 |
|---------|--------|------|------|
| `alarm_count` | 报警次数 | 报表行按报警起止时间/设备/报警编码分组计数 | `POST /api/MD/ReportDesigner/Page` Pid=`234732379861061`（字段名以 Detail 返回为准补抓确认） |
| `oee_daily` | 按日 OEE / 稼动 | 按设备/日读取报表值（`CY_VALUE1/2/3` 语义以页面为准，实现前确认白/晚/日列） | `GetOeeReport` / `GetDrillOeeDay` / `GetCncOeeDay` |
| `repair_duration_avg` | 平均维修时长 | 有 `CSTART_REPAIR_DATE` 与 `CEND_REPAIR_DATE` 的闭环单，按小时平均 | `GetRepairDatas` 同源，无需新接口 |
| `repair_fault_top` | 故障类型 TopN | `repair_count` + groupBy `fault` + sort desc 的自然结果，无需单独实现（仅示例） | 同 `repair_count` |

### 4.3 维度 / 过滤注册表

| 维度 id | 说明 | 值来源 | 备注 |
|---------|------|--------|------|
| `workshop` | 车间 | 台账 `DeptNo`；CNC `WN`（`CX`→成型、`ZK`→钻孔） | **两类枚举不同源**：同一指标内只用自身来源；跨指标不按车间名硬拼，按设备编码对齐。P1 用 `GetWorkShop` 字典归一 |
| `equipment` | 设备 | `ENo`/`CEQUIPMENT_CODE`/`CWC_NO`（设备编码）+ 名称 | 过滤支持编码精确或名称包含 |
| `status` | 状态 | MONITOR `CREAL_STATUS` 归一：运行/报警/停机/离线/待机 | 台账 `WorkStatus` 不混用 |
| `reason` | 非计划停机原因 | 现有 `reasonParts`：维修中/离线/报警/其他停机 | 仅 `downtime_today_nonplan` |
| `fault` | 故障类型 | `CERROR_CODE` + `CERROR_NAME` | 仅维修类指标 |
| `urgent` | 是否紧急 | 复用 `RepairTicket.urgent`（`CIS_URGENT`）；过滤为 bool，分组展示为 紧急/普通 | 仅维修类指标 |
| `date` | 报修日期 | `CAPPLY_DATE` 前 10 位（YYYY-MM-DD，上海时区） | 仅维修类指标维度，趋势图用 |
| `window` | 排程/待办窗口 | 逾期 / 今日 / 1–3 日 / 4–7 日 / 无日期 | 复用 `pdm_schedule` 窗口算法 |
| `kind` / `priority` | 排程类型/优先级 | `maintain` / `inspect` / `repair_risk`；high/medium/low | 仅 `pdm_schedule_count` |
| `template` | 保养/点检模板 | `CTEMP_NAME` / `CTEMP_NO` | 仅保养/点检 |
| `time` | 时间窗 | 预设：`today` `yesterday` `last7d` `last30d` `thisMonth` `custom(from,to)` | 上海时区；P0 历史类指标最长 31 天；超限报 `over_limit` |

### 4.4 口径与新鲜度规则

1. **同一指标只认一个主口径**（上表写死），不允许模型自行换来源；需要多来源对照时拆成两个指标或写进 `gaps`。
2. 每个 `AskAnswer` 必须带 `asOf`（上海时区 ISO）与 `freshness`：
   - `cached: boolean`、`ageSec: number`（复用 `mes_erp` 缓存 90s TTL）；
   - 停机类指标若 `mesStopHoursState().pending === true`，`freshness.pending = true`，答案旁标注「停机汇总仍在补全，数值只升不降」。
3. 缓存优先：`downtime_today_nonplan` / `device_status_current` / `device_oee_current` / `pdm_schedule_count` 全部走已热缓存，正常 < 50ms；首次或缓存过期触发 MES 拉取，沿用现有超时与并行逻辑。
4. **历史查询限制**：维修单单次 ≤ 300 行；排程/待办单次 ≤ 200 行；P1 报警/稼动报表时间跨度 ≤ 31 天、行数 ≤ 1000；任何超限都必须进入 `gaps` 并在答案里可见，禁止静默截断。
5. 跨源对齐只能靠设备编码 `ENo/CWC_NO/CEQUIPMENT_CODE`，不得靠名称模糊匹配（名称只在展示层）。

---

## 5. 查询计划契约 `AskQueryPlan`

```ts
type AskTime =
  | { preset: 'today' | 'yesterday' | 'last7d' | 'last30d' | 'thisMonth' }
  | { preset: 'custom'; from: string; to: string } // YYYY-MM-DD（上海时区，含首尾）

type AskQueryPlan = {
  metric: string                 // 必须命中 ask_catalog 指标 id
  time?: AskTime                 // 缺省用指标默认时间窗
  filters?: {
    workshop?: string[]          // 归一后的车间名或代码
    equipment?: string[]         // 设备编码或名称关键词（OR）
    status?: string[]            // 运行/报警/停机/离线/待机
    reason?: string[]            // 维修中/离线/报警/其他停机
    fault?: string[]             // 故障编码或名称关键词
    urgent?: boolean
    window?: Array<'overdue' | 'today' | 'within3d' | 'within7d' | 'undated'>
    kind?: Array<'maintain' | 'inspect' | 'repair_risk'>
    priority?: Array<'high' | 'medium' | 'low'>
    template?: string[]
  }
  groupBy?: Array<'workshop' | 'equipment' | 'status' | 'reason' | 'fault' | 'window' | 'kind' | 'priority' | 'date'>
  sort?: { field: 'value' | 'dim'; dir: 'asc' | 'desc' }
  limit?: number                 // 默认 10，最大 50（KPI 类可 1）
}
```

**校验规则 `validatePlan(plan, catalog)`（硬门禁）**

1. `metric` 必须在注册表；`groupBy` 必须属于该指标的允许维度；`filters` 只能出现该指标允许的键，值必须在枚举内（车间/设备做归一后匹配，匹配不到就返回空结果 + `gaps`，不报错也不猜）。
2. 模型**不能**传接口路径、`Pid`、SQL、原始 condition 字符串；出现即 `invalid_plan`。
3. `limit` 夹在 `1..50`；`time` 跨度超上限 → `over_limit`（错误文案提示缩小时间窗）。
4. `needClarify`：允许计划生成器返回澄清对象而不是计划：

```ts
type AskClarify = {
  needClarify: string                       // 例如「你说的停机是指当前状态还是今日累计？」
  options: Array<{ label: string; plan: AskQueryPlan }>
}
```

5. 校验失败只允许带错误信息重试 1 次；仍失败返回错误码，不执行任何请求。
6. **实现补充**：`groupBy` 最多 2 个维度；`filters` 字符串列表最多 20 项、单项 ≤128 字符；`urgent` 仅接受布尔值；枚举值通过 `ask_catalog.ts` 的别名归一（如 `工作中→运行中`、`待派→待派工`）；`matchDeterministicClarify` 对无消歧词的「今天/今日…停机…多少/几台」固定返回 3 个澄清选项（当前停机台数（按车间）/今日非计划停机累计时长/今日停机最久前 10 台），不依赖 LLM。

---

## 6. 执行与回答

### 6.1 处理流程

```mermaid
flowchart TD
  Q["用户问题 / chip"] --> C{"是否带预置 plan？"}
  C -- 是 --> V
  C -- 否 --> L["llm.ts 生成计划<br/>(注入裁剪后的指标目录)"]
  L --> J{"输出是合法 JSON？"}
  J -- 否 --> R1["带错误重试 1 次"]
  R1 --> J
  J -- 是 --> CL{"needClarify？"}
  CL -- 是 --> CLR["返回澄清选项<br/>不取数"]
  CL -- 否 --> V["validatePlan() 白名单校验"]
  V -- 失败 --> ERR["返回 invalid_plan / unsupported_*"]
  V -- 通过 --> EX["ask_execute 确定性执行<br/>缓存快照 / 只读适配"]
  EX --> G{"有行？"}
  G -- 否 --> EMPTY["ok=true, rows=[], gaps 写明原因<br/>（如无该车间/无待办）"]
  G -- 是 --> N["ask_narrate 生成结论/表格/图表/口径/证据"]
  EMPTY --> OUT["AskAnswer"]
  N --> OUT
```

### 6.2 计划生成（LLM 纪律）

- 系统提示放 `assets/prompts/ask-data.md`：只输出 JSON；只能使用目录里出现的 `metric` / `dimensions` / `filters` / `values`；禁止输出接口路径、SQL、计算过程；歧义时输出 `needClarify`；默认选择注册表里的默认时间窗与 limit。
- 注入目录按问题裁剪（信息量控制在几百 token）：指标名 + 说明 + 允许维度 + 过滤枚举 + 2~3 个 few-shot。
- 复用现有 `llm.ts`（WorkBuddy deepseek 配置）；未配置时：
  - 自由问句 → `not_configured` + 提示去系统配置；不编答案；
  - 快捷 chips → **预置合法 plan**，不经过 LLM，直接走 `/api/ask-data/execute`，保证演示与离线可用。
- P0 **不做**多指标一次查询（如「同时告警数和维修单」）：遇到多意图时澄清或取主指标并在 `gaps` 说明未回答的部分；P1 再考虑计划数组。

### 6.3 确定性执行 `ask_execute`

- 每个指标一个纯函数式执行器：`executeMetric(metricId, plan, source) → { rows, totals, evidence, gaps, columns, calibre, chartHint }`；`source` 可注入，便于单测与 self-test。
- 取数优先级：
  1. 已热缓存（`mesGetPdmContext()`：devices / live / stopByCode / repairs / maintRaw / inspRaw）；
  2. 同源函数（`listPdmSchedule()`、`repair_tickets.ts` 的时间窗查询）；
  3. 统一经 `mes_http.ts` 出站（只读门禁），**禁止**执行器自己拼任意 URL。
- 聚合约定：计数按主键去重；时长统一秒→小时保留 2 位小数（与总览对账，原因切片末段吸收舍入差）；空值不参与均值分母并写 gap；排序默认 `value desc`；并列按展示维度升序稳定排序；`limit` 截断写「共 N 组，仅展示前 M 组」gap。
- 证据：每行/总计附 `sourceRef`（单号/设备码/任务号），`evidence` 最多取 5 条代表行 + 来源接口路径（不含任何 token/账号）。

### 6.4 回答结构 `AskAnswer`

```ts
type AskErrorCode =
  | 'not_configured' | 'llm_error' | 'invalid_plan' | 'unsupported_metric'
  | 'unsupported_dimension' | 'need_clarify' | 'over_limit'
  | 'mes_timeout' | 'mes_api_error' | 'empty' | 'cancelled'

type AskChart =
  | { type: 'kpi'; value: number; label: string; unit?: string }
  | { type: 'bar' | 'pie'; x: string[]; series: Array<{ name: string; data: number[] }>; unit?: string }
  | { type: 'line'; x: string[]; series: Array<{ name: string; data: number[] }>; unit?: string }
  | { type: 'table' }

type AskAnswer = {
  ok: boolean
  question: string
  plan: AskQueryPlan | null
  understood: string                    // 「我理解为：按设备统计今日非计划停机时长，降序 Top10」
  conclusion: string                    // 一句话模板结论（数字只来自 rows/totals；失败时为空串）
  asOf: string                          // 上海时区 ISO
  freshness: { cached: boolean; ageSec: number; pending?: boolean }
  source: { label: string; endpoints: string[] }   // 如 MONITOR GetDeviceStatusBySp3 WN=CX/ZK
  calibre: string                       // 口径说明（与 §4.1 一致，禁止模型改写）
  columns: Array<{ key: string; label: string; unit?: string; type: 'dim' | 'number' | 'datetime' | 'text' }>
  rows: Array<Record<string, string | number | null>>
  totals?: Record<string, number>
  chart: AskChart | null
  evidence: Array<{ ref: string; title: string; snippet: string }>
  gaps: string[]
  followups: string[]                   // 建议追问（基于已支持指标）
  error?: { code: AskErrorCode; message: string; hint?: string }
}
```

- 结论文本 P0 用模板（`ask_narrate.ts buildConclusion`）：无分组→`「{understood}：{value}{unit}」`；分组汇总→`「{understood}：共 {total}{unit}（共 N 组），最多的是 {top1}（{v1}{unit}）」`；OEE 均值→`「整体平均 {avg}{unit}，最高/最低的是 …」`；升序用「最少/最低」；空结果→`「…：当前无匹配数据」`；P1 可选 LLM 润色但本次未实现，UI 与 Markdown 直接使用 `conclusion`。
- `chart` 选择规则（实现，0.4.0 增强）：无分组单值→kpi；无行→`chart=null`；日期维度→line（第 2 维拆多系列折线）；两维非日期→透视成多系列 bar（首维为 x、次维为系列；计数/求和 `stacked=true`，OEE 均值不堆叠且缺失留白）；单维为 reason/status/kind/priority/window/urgent 且展示组数 ≤6→pie；其余单维→bar（项数 >6 或标签 >6 字转横向排行 `horizontal=true`）；超过 24 个点或 8 个系列时截断并写 `note`。宿主回复另由 §8.1 的 `buildAskMcpChart` 转成单图（多系列用 `group` 分组系列）。
- 错误时 `ok=false`，`error.message` 用中文说明与可行动提示；`rows=[]`。`runAskPlan` 校验失败时 `plan=null`，执行出错时保留已校验 `plan`；澄清态直接返回 `{ ok:true, needClarify, question, options }`（不返回 AskAnswer）。

---

## 7. API 与工具

### 7.1 HTTP（本机 :18794，沿用现有 CORS 与写保护头）

| 方法 | 路径 | 入参 | 返回 | 说明 |
|------|------|------|------|------|
| `GET` | `/api/ask-data/catalog` | — | `{ ok, metrics, dimensions, chips, limits, llmConfigured, mesConfigured }` | 前端渲染 chips/下拉；不含任何凭证 |
| `POST` | `/api/ask-data` | `{ question: string, lastPlan?: AskQueryPlan }` | `AskAnswer \| AskClarifyResponse` | 自由问句；`lastPlan` 用于追问沿用条件；须带 `X-DSH-Device-Assist: 1` |
| `POST` | `/api/ask-data/execute` | `{ plan: AskQueryPlan, question?: string }` | `AskAnswer` | 不调 LLM；供 chips、澄清选项点击、筛选调整 |
| `POST` | `/api/ask-data/report` | `{ plan: AskQueryPlan }` | `{ ok, reportId }` | **P1 未实现**：当前只读问数不落盘；如需存报告再按本行接入 `store.ts` |

**实现补充**：三个 P0 路由已注册于 `src/server.ts`；前两项 POST 受既有 `rejectUnsafeMutation`（`X-DSH-Device-Assist: 1`，缺头 403）与跨站 CORS 白名单保护。未注入 source 时先做 live guard：`forceMock` 演示模式或未配置 MES 直接返回 `ok:false, error.code='not_configured'`，不发起任何 MES 请求；错误响应统一 HTTP 200，MES 失败映射 `mes_timeout`/`mes_api_error`，不返回编造数据。

**错误处理**：错误统一 HTTP 200 + `{ ok:false, error }`（与现有前端消费方式一致），仅跨站写保护维持 403；MES 超时映射 `mes_timeout` 并提示检查 MES 连接 / 稍后重试，不返回部分编造数据。

### 7.2 宿主工具

| 工具名 | 参数 | 行为 |
|--------|------|------|
| `zr_device_ask` | `{ question: string }` | 走与 HTTP 相同的 plan→validate→execute→narrate 内部函数；输出 Markdown 文本（结论、图表图片、表格、口径、来源、gaps、错误提示）。数据可支撑（≥2 个有效点）时由 `buildAskChartMarkdown` 调 AntV GPT-Vis 生成 https 图片，以 `![说明](https://...)` + 一行来源透明度说明插在结论之后、表格之前（详见 §8.1）；出图禁用/失败/超时自动降级为仅文字与表格。`PROMPT` 要求模型原样保留返回的图表 Markdown 与表格，不得改写数字或删除图片；数据类问题（多少/最多/分布/趋势/明细）优先调 `zr_device_ask`，不要用 `zr_device_list` 等自行拼算 |

### 7.3 配置

- 不新增密钥配置：MES 凭证继续由「系统设置 → 设备MES」写 `~/.dsh/workbuddy-mes.yaml`；LLM 继续读 WorkBuddy deepseek 配置。
- 限制常量写死在 `src/ask_catalog.ts ASK_LIMITS = { maxRows: 50, repairRowCap: 300, pendingRowCap: 200, historyMaxDays: 31 }`（`pendingRowCap` 用于保养/点检原始行截断提示，`repairRowCap` 为 3×100 行维修单上限）；问数不新增任何密钥配置，不把账号/密码放进插件 `config.json`。
- 图表出图开关（0.4.0）：`config.mcpChart` 默认 `true`；环境变量 `DSH_DEVICE_ASSIST_MCP_CHART=0/false` 可关闭（也可通过 `PATCH /api/settings {"mcpChart":false}` 或 `config.json` 关闭）；`DSH_DEVICE_ASSIST_MCP_CHART_URL` 仅允许公网 `https://` 且禁止凭证/内网主机，非法值按关闭处理。关闭后宿主回复只保留文字与表格；侧栏答案卡图表始终由本地 ECharts 渲染，不依赖该开关与外网。

---

## 8. UI 改造要点（`client.js`）

1. **页签**：`tabs` 数组末尾追加 `['ask', '问数']`，不改变原有三页流程与自动取数（`needsOverview` 未包含 ask）；页签头部标签显示「鼎泰 MES · 只读问数」。
2. **输入区**：单行输入框 + 查询/清空按钮 + 9 个 chips 来自 `/api/ask-data/catalog`（状态/车间/OEE/停机 Top10/停机原因/近7天维修/待派工/待保养/待点检/排程）；chips 预置 plan 直走 `/api/ask-data/execute`，不依赖 LLM；目录未配置 MES/LLM 时在表单下方给出配置提示。
3. **答案卡**：
   - 顶部：`question` + 新鲜度标签（缓存约 Ns 前/实时查询/停机汇总补全中）+ `understood` + `conclusion` + `asOf` + 来源（只读）；
   - 主体：KPI 大数字 / ECharts 图（复用 `EChartBox`，`askChartOption` 支持多系列 bar/line/pie、横向排行、堆叠、环形合计、统一配色、图例、单位 tooltip、截断说明 `chart.note`，横向多项自适应高度 `tall/xtall`）/ 表格（`da-ask-table`）；
   - 折叠区：「口径说明」（含只读接口清单）、「证据（≤5 条）」、「数据缺口」（默认展开）；
   - 底部：建议追问按钮（前 3 个；命中 chip 走 `/api/ask-data/execute`，否则带 `lastPlan` 走 `/api/ask-data`）。**「存为报告」P1 未实现**。
4. **澄清态**：展示 `needClarify` 文案 + 选项按钮，点击走 `/api/ask-data/execute`。
5. **错误/空态**：错误显示 code 中文消息 + `下一步：hint`，不展示空图表；空结果（`ok:true, rows:[]`）显示「当前条件下没有匹配数据」+ gaps。
6. **跳转**：答案表设备编码列渲染为可点击链接，复用现有右侧设备抽屉 `peekDevice`（先查已加载 overview，必要时懒加载 `/api/overview` 后打开；不切页签、不新造详情页）。
7. **对话入口**：不新增 UI，由宿主会话通过 `zr_device_ask` 工具自然呈现；工具返回的 Markdown 内含图表图片（见 §8.1），直接显示在回复输出区域。

### 8.1 输出区域图表增强（0.4.0）

> 目标：问数回复不再只有生硬的文字/表格——侧栏答案卡用本地 ECharts 出交互图，宿主对话输出区域用 `zr_device_ask` 返回的 Markdown 图片直接出专业图表；无数据/出图失败时不阻塞文字结论。

**链路**

```mermaid
flowchart TD
  A["AskAnswer（确定性 rows/totals）"] --> B["ask_narrate.buildChart<br/>2维透视 / 横向排行 / 环形 / 趋势 / note"]
  B --> C["侧栏答案卡<br/>本地 ECharts askChartOption 渲染（不访问外网）"]
  B --> D["zr_device_ask<br/>buildAskChartMarkdown"]
  D --> E{"mcpChart 开启 且<br/>单图数据≥2个有效点?"}
  E -- 否 --> F["仅输出结论/表格（fail-open）"]
  E -- 是 --> G["buildAskMcpChart<br/>仅标题/分类/数值（多系列用 group）"]
  G --> H["POST AntV GPT-Vis<br/>theme=academy，超时 8s"]
  H --> I{"返回公网 https 图链<br/>且无凭证/内网/括号?"}
  I -- 否 --> F
  I -- 是 --> J["Markdown: ![说明](https://...)<br/>+ 一行来源透明度说明"]
  J --> K["formatAskAnswerMarkdown<br/>插入结论之后、表格之前 → 宿主回复输出区域"]
```

**外发与安全边界**

| 项目 | 约束 |
|------|------|
| 发送内容 | 仅图表标题（由 `understood` 去除“我理解为：”后截断 ≤80 字）、分类/时间标签（≤24 字）、数值、系列名（≤16 字）；**不发** MES 账号/密码/Token、原始明细行、证据、口径、设备台账全量 |
| 单图规模 | 单系列最多 12 点（柱/饼超出截断标 `·前 12 项`；折线取最近并标 `·近 12 项`）；多系列最多 16 个分类 × 8 个系列（超出截断并在标题标注）；饼图 >12 类直接不出图 |
| 出图服务 | 复用 `@antvis/mcp-server-chart` 默认 GPT-Vis HTTP：`https://antv-studio.alipay.com/api/gpt-vis`；**不**另起 MCP 子进程、不占端口、不跨插件 import；请求 `redirect=error` 防 30x 跳进内网 |
| 返回校验 | 只接受公网 `https://` 图链，拒绝 http、内网/回环/链路本地/IPv4 映射 IPv6/字面量 IPv6/尾点主机名、带用户名密码、空白/括号/反斜杠；Markdown caption 去除换行与 `[]()` |
| 失败策略 | 未开启、无足够数据、HTTP 非 2xx、非 JSON、返回非法 URL、超时（8s）一律返回空串，保留原文字/表格回复（fail-open） |
| 可关闭 | `DSH_DEVICE_ASSIST_MCP_CHART=0` 或 `PATCH /api/settings {"mcpChart":false}` / `config.json`；侧栏本地 ECharts 不受影响 |
| XSS | 侧栏 tooltip 对分类/系列名做 HTML 转义；不拼接未转义的 MES 文本 |

**图表呈现规则（侧栏 ECharts）**

| 数据形态 | 呈现 | 交互/可读性 |
|----------|------|-------------|
| 无分组单值 | KPI 大数字卡 | 单位后缀 |
| 日期单维 / 日期×第2维 | 平滑折线（单条带渐变面积；多车间多条折线+图例） | 轴 tooltip 带单位，缺失点留空（不补 0） |
| 两维非日期（如车间×状态） | 透视成多系列柱状/堆叠柱（均值指标不堆叠，缺失留白） | 图例滚动，tooltip 显示各系列值 |
| 单维分类占比（原因/状态/窗口等 ≤6 组） | 环形图 + 中心合计 | 图例+百分比标签（>6 组隐藏标签改滚动图例） |
| 单维排行（>6 项或标签 >6 字） | 横向条形排行，柱数 >6/14 分别加高 `tall/xtall` | 顶部开始降序、值标签在右侧、tooltip 格式化 |
| 截断 | `chart.note` 在图表下方小字说明（如「仅展示前 24 项（共 35 项）」） | 不静默丢数据 |

**渲染验证与限制**：本机网络已实测 GPT-Vis 返回 1800×1200 PNG，端到端合成答案经 `buildAskChartMarkdown` 生成 `![...](https://...)` 并插入结论后；宿主桌面端对远程 Markdown 图片的实际点击级显示尚未在本次执行浏览器走查（与 ESC 图表同一 Markdown 图片机制）。真实 MES 当前上游超时/LLM 401 阻塞，真实数据下的出图对账待复测。

---

## 9. 实施任务拆分

| # | 任务 | 主要文件 | 完成标准 |
|---|------|----------|----------|
| 1 | 契约与目录 | `types.ts`、`ask_catalog.ts` | 10 个 P0 指标 + 维度/过滤/限制/口径齐备；`GET /api/ask-data/catalog` 可返回 |
| 2 | 执行器（静态/当前态） | `ask_execute.ts`、`mes_erp.ts` | `device_count`、`device_status_current`、`device_oee_current`、`workshop_oee_current`、`downtime_today_nonplan` 可执行，数字与总览一致 |
| 3 | 执行器（维修/保养/点检/排程） | `ask_execute.ts`、`repair_tickets.ts`、`pdm_schedule.ts` | `repair_count`、`repair_open_count`、`maintain_pending_count`、`inspect_pending_count`、`pdm_schedule_count` 可执行；截断/无日期写 gaps |
| 4 | 计划生成与校验 | `ask_plan.ts`、`assets/prompts/ask-data.md`、`llm.ts` | 合法计划通过；伪造指标/路径/超限被拒；歧义返回 `needClarify`；未配置 LLM 时 chips 仍可用 |
| 5 | 回答编排与 HTTP | `ask_narrate.ts`、`server.ts` | `/api/ask-data`、`/api/ask-data/execute`、`/api/ask-data/catalog` 打通；`AskAnswer` 字段齐全（口径/asOf/gaps/证据） |
| 6 | 对话工具 | `index.ts` | `zr_device_ask` 注册并返回 Markdown；系统提示词更新 |
| 7 | 面板 UI | `client.js` | 第 4 页签完成输入/chips/澄清/答案卡/图表/证据/追问；错误与空态完备 |
| 8 | 自测与一致性 | `self-test.ts`、`scripts/verify-ask-metrics.mjs` | 计划校验/注入拒绝/只读守卫/执行器用例通过；停机总量、待保养/点检条数、排程条数与总览/预测页一致 |
| 9 | （P1）扩展数据源 | `mes_alarm_report.ts`、`mes_oee_report.ts`、字典适配 | `alarm_count`、`oee_daily` 等按 §4.2 可问；时间跨度与行数受控 |
| 10 | 文档与口径表更新 | 本文件状态、`AI设备分析助手.md` | 状态改为已实现时更新版本与日期；联调字段确认结果回填 §4.2/§7 |
| 11 | 输出区域图表增强（0.4.0） | `ask_narrate.ts`、`types.ts`、`config.ts`、`ask_chart_mcp.ts`、`index.ts`、`client.js`、`self-test.ts` | 侧栏多系列/横向/环形/截断说明；宿主回复结论后嵌入 AntV 图表图片，安全校验+fail-open+可关闭；自测 `ask-chart-mcp` 通过 |

**实现状态（2026-12-17，0.4.0）**：任务 1–8、10–11 已完成（`ask_catalog.ts` / `ask_plan.ts` / `ask_execute.ts` / `ask_narrate.ts` / `ask_chart_mcp.ts` / `assets/prompts/ask-data.md` / `mes_erp.ts` / `repair_tickets.ts` / `server.ts` / `index.ts` / `client.js` / `self-test.ts`）；任务 9（P1 报表数据源与指标）未开始；`scripts/verify-ask-metrics.mjs` 未新增，口径一致性改由 `self-test.ts` 的注入源与 stub MES 用例覆盖（停机 1.02h 与 EAP 积分一致、切片和=设备总时长、未闭环维修/保养/点检/状态计数）。0.4.0 新增：`AskChart` 支持多系列/横向/堆叠/`note`；侧栏 ECharts 视觉与交互增强；`zr_device_ask` 回复输出区域通过 AntV GPT-Vis 嵌入图表图片（仅发标题/分类/数值、https 校验、8s 超时、fail-open、`mcpChart` 可关）；自测新增 `ask-chart-mcp`（mock fetch，不访问外网）并扩展 `ask-execute-injected` 图表断言。真实现场 MES 联调与打包上传尚未执行。

---

## 10. 风险与缓解

| 风险 | 影响 | 缓解 |
|------|------|------|
| 模型识别错指标/维度或编造参数 | 答非所问或取错数 | 白名单注册表 + `validatePlan` 硬拦 + 目录裁剪 + 歧义澄清 + 一次重试上限 |
| 多来源口径漂移（MONITOR 停机 vs 台账 WorkStatus vs OEE `CSTOP`） | 与驾驶舱数字对不上 | 每指标固定主口径并写 `calibre`；一致性脚本校验；跨源只用设备编码对齐 |
| 维修单/待办分页截断 | 计数看起来偏小 | 明确上限常量；截断必须写入 `gaps` 并标注「仅前 N 条」；不冒充全量 |
| 台账 `DeptNo` 与 CNC `WN` 车间枚举不同源 | 车间过滤掉数据或漏数据 | 各指标内用自身车间维度；跨指标只按设备码对齐；P1 用 `GetWorkShop` 字典归一 |
| MES 内网慢/超时/大数据表 | 响应慢或失败 | 复用 90s 缓存与停机粘性账本；禁止扫 `TBL_EAP_OEE`；历史走报表接口并限 31 天；超时返回 `mes_timeout` 不造数 |
| 问答接口被本机恶意页面调用 | 数据泄露/误用 | 沿用 CORS 白名单 + `X-DSH-Device-Assist` 头校验；只读门禁不变；响应不回传凭证/本机路径 |
| 用户把问数结果当承诺/预测 | 误导决策 | 答案只陈述已发生数据 + 口径；预测类问题引导到「预测性维护」页，不在问数里推断寿命 |
| 追问上下文丢失或多意图混淆 | 体验差 | P0 只继承 `lastPlan` 的时间/过滤；多指标问题澄清或主指标 + gaps 说明 |

---

## 11. 明确不做（P0）

- Text2SQL / 任意表单 `Pid` 透传 / 任意 `condition` 拼接；
- 写回 MES 任何业务数据；
- 扫描 `TBL_EAP_OEE` 表单拿历史 OEE；
- 跨模块（产量、质量、库存）问数（等有只读接口与字段确认后按同一注册表扩展）；
- 机器学习预测/寿命推断类问数（属预测性维护，不在问数编造）；
- 在插件 `config.json` 存 MES/LLM 凭证；
- 保存完整对话历史或上传问句到外部服务（仅本机 LLM 配置允许的调用）。

---

## 12. 成功标准（可验收）

1. 10 个 P0 指标全部可问，答案同时具备 `rows`、`calibre`、`asOf`、`source`、`gaps`，无“只有一句结论没证据”的答案。（自测已覆盖；真实 MES 联调待做）
2. 同一时点，问数「今日非计划停机总时长」与总览驾驶舱一致（±缓存时间差内）；「待保养/待点检条数」与预测性维护页一致；「提前排程条数」与排程页一致。
3. 未知指标/维度、伪造接口/`Pid`、超时间窗/行数全部被拦截并返回明确错误码，且不发起越界请求。
4. 任意问数流程中对 MES 只有只读请求（self-test 守卫通过）。
5. LLM 未配置时 chips 可用；MES 不可用时明确报错与提示、无假数字。
6. 疑问句（如「今天停机多少」）会触发澄清而不是静默猜口径。
7. 对话工具 `zr_device_ask` 与面板回答同源、数字一致。
8. 数据可支撑时，宿主回复输出区域（`zr_device_ask` 返回的 Markdown 图片）与侧栏答案卡（本地 ECharts）均包含可读图表；出图失败/禁用时自动降级为文字与表格，不回退或编造数字。

---

## 13. 建议排期

| 段 | 内容 | 预估 |
|----|------|------|
| D1 | 任务 1–2：契约、目录、当前态/停机执行器 | 0.75–1 日 |
| D2 | 任务 3：维修/保养/点检/排程执行器与截断 gaps | 0.5–0.75 日 |
| D3 | 任务 4–5：计划生成校验、回答编排、HTTP 路由 | 0.75–1 日 |
| D4 | 任务 6–7：工具与面板 UI 联调 | 1 日 |
| D5 | 任务 8：自测、一致性校验、本机验收 | 0.5 日 |
| 缓冲 | 字段误差、文案与空态打磨 | 0.5 日 |
| P1 | 任务 9：报警/稼动报表与字典补接 | 1–1.5 日 |

---

## 14. 开口确认（开工前）

1. **P0 范围**：是否按 §4.1 的 10 个指标（设备/状态/停机/维修/保养/点检/排程）开工？——方案默认是。
2. **入口**：面板加第 4 页签「问数」+ 宿主工具 `zr_device_ask` 同时做？——方案默认都做。
3. **维修默认时间窗**：`repair_count` 默认为近 7 天、`repair_open_count` 默认为近 30 天？——方案默认是；待派工可能跨月，若现场单量多可放宽到 60 天（需调分页上限）。
4. **是否 P0 就接报警报表 / 按日稼动报表**：方案默认放到 P1，先把已通接口跑稳。
5. **问数结果是否需要落盘历史**：方案默认不落盘（仅报告可存）；如要审计留存，P1 再在 `store.ts` 加轻量 `ask-history.jsonl`。

---

## 15. 排查表

| 现象 | 可能原因 | 排查 | 处理 |
|------|----------|------|------|
| 自由问句提示未配置 | WorkBuddy deepseek 未配置 | `GET /api/settings` 看 `llmConfigured` | 到系统配置填模型；先用快捷 chips |
| 问数返回 `mes_timeout` / `mes_api_error` | MES 不在内网、账号失效、接口慢 | `/api/settings` 看 `mes.configured`；看本机服务日志 | 去「系统设置 → 设备MES」检查；稍后重试；不要手改插件 `config.json` |
| 数字与驾驶舱不一致 | 缓存时间差（90s）或口径不同（MONITOR 状态 vs 台账 `WorkStatus`）；OEE 为 MONITOR `COEE` 平均（无 `type=WHOLE`） | 对比两边 `asOf` 与 `source`/`calibre`；看 `gaps` 的覆盖/缺 COEE 说明 | 等缓存刷新重问；跑 `node lib/self-test.js`；确认没混用口径 |
| 某车间问不到数据 | 台账 `DeptNo` 与 CNC `WN` 枚举不同源；非联机车间无 MONITOR | 看答案 `gaps` 与 `understood` | 用设备编码过滤或改问台账类指标；P1 接 `GetWorkShop` 字典归一 |
| 维修/保养计数偏小 | 维修单超过 3×100 行分页上限被截断；保养/点检原始行达到 200 行上限 | 看 `gaps` 是否有「维修单查询已截断」/「达到 200 行上限」 | 缩小时间窗/加车间或故障过滤；不要默认输出为全量 |
| 演示模式或未配置 MES 下问数报 `not_configured` | forceMock 开启或 `workbuddy-mes.yaml` 无 base_url | `/api/ask-data/catalog` 看 `mesConfigured`；系统设置是否勾选演示模式 | 关闭 forceMock 并在「系统设置 → 设备MES」填写只读账号；问数不会把演示数据当现场数据 |
| 历史 OEE / 报警次数问不了 | 属于 P1 指标，尚未接适配 | `/api/ask-data/catalog` 是否列出该指标 | 按 §9 任务 9 补接；临时改用驾驶舱/公开报表页面人工查询 |
| POST `/api/ask-data` 返回 403「拒绝跨站写请求」 | 缺插件请求头 | Network 看请求头 | 前端/脚本补 `X-DSH-Device-Assist: 1` |
| 答非所问 / 指标识别错 | 问句多意图或目录未覆盖该说法 | 看 `answer.plan` 与 `understood` | 拆成单指标问；补充 chips 或目录关键词；必要时用澄清选项 |
| 停机数值偏小且标「补全中」 | 当日 EAP 轨迹积分异步进行中 | `freshness.pending` | 等待 10 分钟刷新窗口后重问（数值只升不降） |
| 宿主回复里没有图表图片，只有结论/表格 | 数据不足（单值 KPI、<2 个有效点、多系列饼图）；`mcpChart` 被关闭；GPT-Vis 超时/返回非法图链；问题只走了 clarify 或错误态 | 看 `config.mcpChart`/环境变量；看回复是否已含 KPI 数字；重试一次；`node lib/self-test.js` 验证 `ask-chart-mcp` | 默认 fail-open 属预期；确认不是 KPI 单值；需要强制关闭时设 `DSH_DEVICE_ASSIST_MCP_CHART=0`；若需换图表服务，仅可配公网 `https://` 的 `DSH_DEVICE_ASSIST_MCP_CHART_URL` |
| 宿主回复有图片语法但不显示 | 宿主 Markdown 渲染器未加载远程图片 / 网络访问受限 | 复制图片 URL 在浏览器打开验证；对比 ESC 图表是否可显示 | 检查网络/图床可访问性；侧栏「问数」页签本地 ECharts 图不受影响 |
| 图片标题显示「前 12 项 / 前 N 项」或侧栏下方有截断说明 | 图表可读性上限截断（单系列 12 点；侧栏 24 点/8 系列） | 看 `chart.note` 与标题 | 属预期；缩小筛选范围或提高分组过滤后重问，完整明细仍在表格与 `rows` |
| 侧栏图表标签被截断/柱太挤 | 标签过长或分类过多触发横向排行与高度自适应 | 看 `horizontal` 与 `tall/xtall` class | 缩小分组维度；tooltip 可看完整值；最高/最低仍由结论与表格给出 |

---

## 16. 修订记录

| 日期 | 说明 |
|------|------|
| 2026-12-17 | 首版：基于已接通 MES 只读接口（台账/CNC 状态/停机账本/维修/保养/点检/排程）规划问数方案；明确指标语义层、查询计划契约、防注入与只读门禁、P0/P1 分期 |
| 2026-12-17 | P0 落地（`@zhongruan/dsh-device-assist` 0.3.0）：实现 10 指标注册表/9 chips、`validatePlan` 白名单与注入拦截、确定性歧义澄清（3 选项）、注入源执行器、模板结论与 ECharts 图、3 个 HTTP 路由、宿主工具 `zr_device_ask`、侧栏第 4 页签「问数」与设备抽屉联动；新增 self-test 三组用例（`ask-plan-validate` / `ask-execute-injected` / stub MES 问数）并全部通过。落地偏差：`workshop_oee_current` 复用 MONITOR COEE 按车间平均（未新增 `type=WHOLE`）；停机小时按 2 位小数且切片末段吸收舍入差；待点检复用现有缓存 `inspRaw` 不新增点检请求；`AskAnswer` 增加 `conclusion` 字段；P1 `/api/ask-data/report`、`scripts/verify-ask-metrics.mjs` 与真实 MES 联调未做；关联文档 `AI设备分析助手.md` 已补实现状态 |
| 2026-12-17 | 输出区域图表增强（`@zhongruan/dsh-device-assist` 0.4.0）：`AskChart` 扩展多系列/横向/堆叠/截断说明，`buildChart` 支持日期多系列折线、两维透视堆叠柱、横向排行；侧栏 ECharts 升级配色/图例/单位 tooltip/环形合计/自适应高度/note 与 HTML 转义；新增 `src/ask_chart_mcp.ts` 对接 AntV GPT-Vis（MCP 图表服务 HTTP，不自起进程/端口，只发聚合标题/分类/数值，https 公网校验、8s 超时、fail-open、`mcpChart` 可关），`zr_device_ask` 回复在结论后嵌入 Markdown 图表图片并更新 PROMPT 要求原样保留；自测新增 `ask-chart-mcp` 并扩展 `ask-execute-injected` 图表断言；版本四处同步 0.4.0 / `device-assist-0.4.0-ask`。未打包/未同步/未提交 |
