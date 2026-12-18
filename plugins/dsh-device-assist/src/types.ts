export type HealthLevel = 'ok' | 'watch' | 'alarm' | 'offline'

/** 测点数据质量（企业采集口径） */
export type PointQuality = 'good' | 'stale' | 'suspect' | 'offline'

export type DeviceAssistConfig = {
  listen: string
  port: number
  dataRoot: string
  /** 看板轮询秒数（仅本地调度，不是业务凭证） */
  pollSec: number
  /** 仅显式 true 时走演示厂；默认 false，三模块只读 MES/采集真源 */
  forceMock: boolean
  /** 宿主对话问数输出区域嵌入图表图片（AntV GPT-Vis，仅发送图表标题/分类/数值） */
  mcpChart: boolean
}

/** MES 联机/台账运行状态（界面只展示中文 label） */
export type MesRunKind = 'work' | 'stop' | 'idle' | 'alarm' | 'offline' | 'unknown'

export type MesRunStatus = {
  kind: MesRunKind
  /** 用户可见：运行中 / 停机 / 待机 / 报警中 / 离线 */
  label: string
  /** MES 原始字段，仅内部对账 */
  raw: string
  at: string
}

/** 今日某一整点小时的状态汇总（用于时段色带图） */
export type HourlyRunBucket = {
  /** 0–23，Asia/Shanghai */
  hour: number
  /** 如「08时」 */
  label: string
  /** 该小时主导状态 */
  kind: MesRunKind
  kindLabel: string
  /** 各状态秒数（可对账，界面用占比上色） */
  secs: {
    work: number
    stop: number
    idle: number
    alarm: number
    offline: number
    unknown: number
  }
}

export type DeviceRecord = {
  id: string
  name: string
  line: string
  /** ERP 资产编码 */
  assetCode: string
  /** MES 设备编码 */
  mesCode: string
  /** ERP 成本中心 */
  costCenter: string
  model: string
  vendor: string
  online: boolean
  updatedAt: string
  /** MES 当前运行状态文案（有联机覆盖时优先） */
  runStatus?: string
}

export type HealthSnapshot = {
  deviceId: string
  score: number
  level: HealthLevel
  /** 诊断置信度 0–1（证据充分度） */
  confidence: number
  oee: number
  availability: number
  performance: number
  quality: number
  openAlarms: number
  criticalAlarms: number
  /**
   * 可进「故障根因研判」的开修单 id（待派工/已派工/维修中且有描述）。
   * 无则画像抽屉不展示研判按钮，避免空跳转。
   */
  rcaTicketId?: string | null
  /** 与 rcaTicketId 对应，是否 diagnosable（描述≥4字） */
  rcaDiagnosable?: boolean
  updatedAt: string
  reasons: string[]
  /** 健康分计算说明（可对账） */
  formulaNote: string
  /** 非计划停机风险 0–100 */
  downtimeRisk: number
  /** 健康劣化斜率（%/日，负=变差） */
  degradeSlope: number
  /** 本班次预估产能损失（元）；无单价时必须为 0 */
  lossYuanPerShift: number
  /**
   * 今日非计划停机时长（小时，Asia/Shanghai 自然日）。
   * 来自 MES 稼动秒 CSTOP/COFFLINE/CALARM 或轨迹积分；无数据为 0。
   */
  unplannedStopHours: number
  /**
   * 非计划停机分类小时（停机/离线/报警）；合计应对齐 unplannedStopHours。
   */
  unplannedStopParts?: {
    stop: number
    offline: number
    alarm: number
  }
  /** 建议介入窗口（天）；0=立即 */
  pdmWindowDays: number
  /** 一句话工况洞察 */
  leaderHint: string
}

/** 厂级非计划停机某一分类份额 */
export type StopLossShare = {
  key: string
  label: string
  hours: number
  pct: number
  deviceCount: number
}

/** 单机非计划停机时长份额（今日 Top） */
export type StopDeviceShare = {
  deviceId: string
  name: string
  hours: number
  /** 占全厂今日非计划时长的百分比 */
  pct: number
}

export type TelemetryPoint = {
  metric: string
  label: string
  unit: string
  value: number
  thresholdLow?: number
  thresholdHigh?: number
  breached: boolean
  /** 采样时刻（上海时区） */
  sampledAt: string
  /** 相对看板拉取的滞后 ms */
  lagMs: number
  /** 数据质量 */
  quality: PointQuality
  /** 采集源标签 */
  sourceTag: 'scada' | 'mes' | 'edge'
  /** 该点置信度 0–1 */
  confidence: number
}

export type TelemetrySeries = {
  metric: string
  label: string
  unit: string
  points: { t: string; v: number; quality?: PointQuality }[]
  thresholdHigh?: number
  thresholdLow?: number
}

export type TelemetryBundle = {
  deviceId: string
  windowMin: number
  asOf: string
  /** 采集契约版本，便于真 API 对账 */
  schemaVersion: string
  latest: TelemetryPoint[]
  series: TelemetrySeries[]
  /** 本窗平均滞后 */
  avgLagMs: number
  /** good 点占比 0–1 */
  goodRatio: number
  /** MES 当前运行状态（MONITOR / 台账 / 轨迹末点） */
  mesStatus?: MesRunStatus
  /** 今日按小时汇总的运行状态（侧栏时段图） */
  hourlyStatus?: HourlyRunBucket[]
}

export type AlarmRecord = {
  id: string
  deviceId: string
  code: string
  level: 'info' | 'warning' | 'critical'
  title: string
  detail: string
  startedAt: string
  endedAt: string | null
  source: 'mes' | 'scada' | 'erp'
}

export type DataSourceMeta = {
  mode: 'mock' | 'api' | 'mes'
  label: string
  asOf: string
  note: string
}

/** 总览「今日必断」行：领导拍板用，MES 只读证据 */
export type MustDecideSource = 'matrix' | 'pdm' | 'rca'

export type MustDecideItem = {
  rank: number
  deviceId: string
  name: string
  sources: MustDecideSource[]
  ask: string
  why: string
  ifIgnore: string
  action: string
  /** peek=画像；plan=根因列表；reports=预测；rca=带开修单进根因 */
  goto: 'peek' | 'plan' | 'reports' | 'rca'
  openRepairTicketId: string | null
  pdmItemId: string | null
  downtimeRisk: number
  pdmWindowDays: number
}

/** 紧扣需求五要点的厂级可对账指标 */
export type MissionOverview = {
  /** ① 实时采集 */
  collect: {
    onlineDevices: number
    totalDevices: number
    avgLagMs: number
    stalePoints: number
    coveragePct: number
  }
  /** ② 健康诊断 */
  health: {
    avgScore: number
    alarm: number
    watch: number
    ok: number
    offline: number
  }
  /** ③ 故障根因研判 */
  rootCause: {
    openCritical: number
    openWarning: number
    devicesNeedingDiag: number
    /** AI 研判命中率 %；无命中记录为 0 */
    aiHitRatePct: number
    /** 命中次数 */
    aiHits: number
    /** 研判发起次数 */
    aiJudges: number
  }
  /** ④ 预测性维护（与 /api/pdm/schedule 同源，按条计数） */
  pdm: {
    immediate: number
    within3d: number
    within7d: number
    watch: number
    byKind?: { maintain: number; inspect: number; repair_risk: number }
    overdueMaintain?: number
    overdueInspect?: number
  }
  /** ⑤ 非计划停机产能损失（先时长、后金额） */
  loss: {
    yuanShift: number
    /** 全厂今日非计划停机小时合计（MES 秒数/轨迹，可对账） */
    unplannedStopHoursPlant: number
    /** 今日有停机时长记录的机台数 */
    stopDeviceCount: number
    /** 时长来源说明，如 oee.cstop / monitor.alarm / none */
    stopHoursSource: string
    /** 稼动表异步汇总未完成（首屏可能仍是 AlarmTime/0） */
    stopHoursPending: boolean
    /**
     * 按联机状态分类：停机 / 离线 / 报警（EAP 轨迹积分）。
     * 用于看风险占比与工作重点。
     */
    stopByKind: StopLossShare[]
    /**
     * 按 MES 证据归因（只读，不编造）：
     * 故障维修中 / 离线且未报修 / 报警未复位 / 停机未报修。
     * MES 无换料/产能不足/操作不当原因码时不得伪造这些类。
     */
    stopByReason: StopLossShare[]
    /** 维修中按时故障类型（机械/电气…）再拆，仅有开修单证据时出现 */
    stopByRepairFault: StopLossShare[]
    /** 按车间/产线分类（成型联机 / 钻孔联机等） */
    stopByLine: StopLossShare[]
    /** 今日非计划停机时长 Top 机台（无原因码时用机台结构对症） */
    stopTopDevices: StopDeviceShare[]
    /** 一句话：哪类损失最大、建议先盯什么 */
    stopFocusHint: string
    unplannedRiskPlant: number
    bottleneckDeviceId: string
    bottleneckName: string
    /** 昨日厂级非计划小时（本机账本）；无则 null */
    yesterdayStopHoursPlant: number | null
    /** 今日相对昨日差值（正=更多）；无昨日对照则 null */
    stopHoursDeltaVsYesterday: number | null
  }
  insight: string
  priorityQueue: Array<{
    deviceId: string
    name: string
    pillar: 'collect' | 'health' | 'rootCause' | 'pdm' | 'loss'
    title: string
    detail: string
    downtimeRisk: number
    lossYuanPerShift: number
    pdmWindowDays: number
  }>
  /**
   * 今日必断（三源合成）：高危矩阵 + 预测立即窗 + 待研判开修。
   * 与 priorityQueue 并存；失败时为空数组，不得拖垮总览。
   */
  mustDecide: MustDecideItem[]
}

/** @deprecated 兼容旧字段；看板以 mission 为准 */
export type LeaderOverview = {
  downtimeRiskPlant: number
  lossYuanShift: number
  pdmDueCount: number
  crossSystemOpen: number
  bottleneckDeviceId: string
  bottleneckName: string
  insight: string
  topRisks: Array<{
    deviceId: string
    name: string
    downtimeRisk: number
    lossYuanPerShift: number
    pdmWindowDays: number
    leaderHint: string
  }>
}

export type OverviewPayload = {
  ok: true
  source: DataSourceMeta
  devices: Array<DeviceRecord & { health: HealthSnapshot }>
  summary: {
    total: number
    ok: number
    watch: number
    alarm: number
    offline: number
    openAlarms: number
  }
  mission: MissionOverview
  leaders: LeaderOverview
}

export type RootCauseItem = {
  rank: number
  cause: string
  evidence: string
  /** 0–1，仅基于已给证据 */
  confidence: number
  /** 引用的测点 metric 或告警 code */
  refs: string[]
}

export type PdMAction = {
  urgency: 'immediate' | 'within_3d' | 'within_7d' | 'watch'
  windowDays: number
  action: string
  evidence: string
  /** 若按建议执行，预计可规避的班次损失（元） */
  expectedLossAvoidYuan: number
}

export type DiagnoseResult = {
  deviceId: string
  asOf: string
  health: HealthSnapshot
  evidence: string[]
  summary: string
  /** 综合结论置信度 */
  confidence: number
  rootCauses: RootCauseItem[]
  actions: string[]
  pdm: PdMAction[]
  gaps: string[]
  llmUsed: boolean
}

export type ReportRecord = {
  id: string
  deviceId: string
  deviceName: string
  createdAt: string
  status: 'succeeded' | 'failed'
  title: string
  path: string
}

/** 维修故障研判：MES 待修/历史工单 */
export type RepairTicket = {
  id: string
  repairId: number
  repairCode: string
  equipmentCode: string
  equipmentName: string
  faultCode: string
  faultName: string
  faultDesc: string
  status: string
  statusName: string
  urgent: boolean
  affectProduct: boolean
  applyAt: string
  applyBy: string
  startAt: string | null
  endAt: string | null
  workshop: string
  /** 有可检索故障描述才允许调知识库 */
  diagnosable: boolean
}

export type RepairEvidenceRef = {
  source: 'kb' | 'history'
  ref: string
  title: string
  snippet: string
}

/** KB 未命中时的结构化空态（缺什么 / 补什么 / 相似对照） */
export type KbMissGuide = {
  title: string
  reason: string
  missing: string[]
  suggest: string[]
  similar: Array<{
    repairCode: string
    equipmentName: string
    faultName: string
    faultDesc: string
    score: number
    why: string
  }>
}

export type RepairDiagnoseResult = {
  ticketId: string
  equipmentCode: string
  asOf: string
  summary: string
  confidence: number
  rootCauses: Array<{
    rank: number
    cause: string
    evidence: string
    confidence: number
    refs: RepairEvidenceRef[]
  }>
  solutions: Array<{ step: string; refs: RepairEvidenceRef[] }>
  kb: {
    /** HTTP/解析拿到诊断正文 */
    ok: boolean
    /** 是否有可写入根因/方案的实质命中（「没有记录」不算命中） */
    hit: boolean
    rawSummary: string
    hits: RepairEvidenceRef[]
    error?: string
  }
  similar: Array<{
    ticket: RepairTicket
    score: number
    why: string
  }>
  gaps: string[]
  /** 仅知识库未采纳时给出；命中则为 null */
  kbMissGuide: KbMissGuide | null
  thinkLog: string[]
  llmUsed: boolean
}

/** 领导决策简报：MES 没有的「今日该拍什么」 */
export type LeadershipBrief = {
  asOf: string
  source: DataSourceMeta
  /** 给领导的三句话 */
  headline: string
  decisions: Array<{
    rank: number
    deviceId: string
    deviceName: string
    ask: string
    why: string
    rootCauses: RootCauseItem[]
    pdm: PdMAction[]
    ifIgnore: string
    evidence: string[]
    confidence: number
  }>
  plant: {
    coveragePct: number
    avgScore: number
    unplannedRiskPlant: number
    needingDiag: number
    pdmDue: number
  }
  markdown: string
}

/** 提前排程类型 */
export type PdmKind = 'maintain' | 'inspect' | 'repair_risk'

export type PdmEvidenceRef = {
  source: 'maintain' | 'inspect' | 'repair_history' | 'stop' | 'monitor'
  ref: string
  title: string
  /** MES 原文摘要，禁止模型改写事实 */
  snippet: string
}

/** 有据提前排程条目 */
export type PdmScheduleItem = {
  id: string
  deviceId: string
  equipmentCode: string
  equipmentName: string
  workshop: string
  kind: PdmKind
  /** 建议介入窗口：0=立即/逾期，1..N=未来第 N 天 */
  windowDays: number
  priority: 'high' | 'medium' | 'low'
  reasonSummary: string
  actionHint: string
  /** 0~1，证据充分度（非寿命概率） */
  confidence: number
  /** 规则结论人话（侧栏 AI 叙事，可对账） */
  narrative?: string
  /** 建议落在哪类班次/可停机窗（P1，规则） */
  scheduleWindowHint?: string
  /** 闭环回灌说明（有才写） */
  calibrationNote?: string
  dueAt: string | null
  overdueDays: number | null
  openRepairTicketId: string | null
  evidence: PdmEvidenceRef[]
  gaps: string[]
}

export type PdmScheduleSummary = {
  total: number
  immediate: number
  within3d: number
  within7d: number
  watch: number
  byKind: { maintain: number; inspect: number; repair_risk: number }
  overdueMaintain: number
  overdueInspect: number
}

/** 近窗坏演员（复发主导，只读旁证） */
export type PdmBadActor = {
  equipmentCode: string
  equipmentName: string
  workshop: string
  /** 近窗报修总次数 */
  ticketCount: number
  topFault: string
  topFaultCount: number
  /** 是否已出现在维修风险队列 */
  inRiskQueue: boolean
}

export type PdmScheduleListResult = {
  items: PdmScheduleItem[]
  total: number
  page: number
  pageSize: number
  summary: PdmScheduleSummary
  asOf: string
  /** 近 30 天坏演员 Top（与 history 池同源） */
  badActors?: PdmBadActor[]
}

/** 保养/点检归一化行（适配层输出） */
export type MaintTaskKind = 'maintain' | 'inspect'

export type MaintTaskRow = {
  kind: MaintTaskKind
  taskId: string
  equipmentCode: string
  equipmentName: string
  workshop: string
  templateName: string
  /** 鼎泰 CTEMP_NO */
  templateNo: string
  /** 鼎泰 CTASK_TAG，如「3次/班->第1次」「1次/季->第1次」 */
  cycleTag: string
  /** 标准任务窗起止原文 */
  standTimeS: string | null
  standTimeE: string | null
  statusRaw: string
  parentWcNo: string
  /** 原始计划/到期字段原文（优先 STAND_TIME_E） */
  dueRaw: string | null
  title: string
  snippet: string
  gaps: string[]
  /** 对账用 MES 只读路径 */
  mesPath: string
}

/** 问数：时间窗（上海时区，custom 含首尾） */
export type AskTimePreset =
  | 'today'
  | 'yesterday'
  | 'last7d'
  | 'last10d'
  | 'last30d'
  | 'thisMonth'

export type AskTime =
  | { preset: AskTimePreset }
  | { preset: 'custom'; from: string; to: string }

export type AskDimension =
  | 'workshop'
  | 'equipment'
  | 'status'
  | 'reason'
  | 'fault'
  | 'urgent'
  | 'window'
  | 'kind'
  | 'priority'
  | 'template'
  | 'date'

export type AskFilters = {
  workshop?: string[]
  equipment?: string[]
  status?: string[]
  reason?: string[]
  fault?: string[]
  urgent?: boolean
  window?: string[]
  kind?: string[]
  priority?: string[]
  template?: string[]
}

/** 模型只允许产出此查询计划；校验层硬拦白名单外内容 */
export type AskQueryPlan = {
  metric: string
  time?: AskTime
  filters?: AskFilters
  groupBy?: AskDimension[]
  sort?: { field: 'value' | 'dim'; dir: 'asc' | 'desc' }
  limit?: number
}

export type AskClarifyOption = { label: string; plan: AskQueryPlan }

export type AskClarifyResponse = {
  ok: true
  needClarify: string
  question: string
  options: AskClarifyOption[]
}

export type AskErrorCode =
  | 'not_configured'
  | 'llm_error'
  | 'invalid_plan'
  | 'unsupported_metric'
  | 'unsupported_dimension'
  | 'need_clarify'
  | 'over_limit'
  | 'mes_timeout'
  | 'mes_api_error'
  | 'empty'
  | 'cancelled'

export type AskChartSeries = { name: string; data: Array<number | null> }

export type AskChartPlot = {
  type: 'bar' | 'pie' | 'line'
  x: string[]
  series: AskChartSeries[]
  unit?: string
  /** 横向条形（排行/长标签/多项） */
  horizontal?: boolean
  /** 堆叠多系列（计数/求和；均值不堆叠） */
  stacked?: boolean
  /** 图表截断/抽样说明 */
  note?: string
}

export type AskChart =
  | { type: 'kpi'; value: number; label: string; unit?: string }
  | AskChartPlot
  | { type: 'table' }

export type AskColumn = {
  key: string
  label: string
  unit?: string
  type: 'dim' | 'number' | 'datetime' | 'text'
}

export type AskEvidence = { ref: string; title: string; snippet: string }

export type AskAnswer = {
  ok: boolean
  question: string
  plan: AskQueryPlan | null
  understood: string
  /** 一句话模板结论（数字仅来自 rows/totals） */
  conclusion: string
  asOf: string
  freshness: { cached: boolean; ageSec: number; pending?: boolean }
  source: { label: string; endpoints: string[] }
  calibre: string
  columns: AskColumn[]
  rows: Array<Record<string, string | number | null>>
  totals?: Record<string, number>
  chart: AskChart | null
  evidence: AskEvidence[]
  gaps: string[]
  followups: string[]
  error?: { code: AskErrorCode; message: string; hint?: string }
}

export type AskCatalogMetric = {
  id: string
  label: string
  description: string
  calibre: string
  unit: string
  valueLabel: string
  timeMode: 'current' | 'today' | 'range'
  defaultTime: AskTime | null
  defaultLimit: number
  defaultGroupBy: AskDimension[]
  dimensions: AskDimension[]
  filters: string[]
  filterValues: Record<string, string[]>
  sourceLabel: string
  endpoints: string[]
}

export type AskCatalogDimension = {
  id: AskDimension
  label: string
  description: string
}

export type AskChip = {
  id: string
  label: string
  question: string
  plan: AskQueryPlan
}

export type AskLimits = {
  maxRows: number
  repairRowCap: number
  pendingRowCap: number
  historyMaxDays: number
}

export type AskCatalogPayload = {
  ok: true
  metrics: AskCatalogMetric[]
  dimensions: AskCatalogDimension[]
  chips: AskChip[]
  limits: AskLimits
  llmConfigured: boolean
  mesConfigured: boolean
}
