export type HealthLevel = 'ok' | 'watch' | 'alarm' | 'offline'

/** 测点数据质量（企业采集口径） */
export type PointQuality = 'good' | 'stale' | 'suspect' | 'offline'

export type DeviceAssistConfig = {
  listen: string
  port: number
  dataRoot: string
  /** 看板轮询秒数（仅本地调度，不是业务凭证） */
  pollSec: number
  /** 强制 Mock；真 API 未配时也走 Mock */
  forceMock: boolean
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
  /** ④ 预测性维护 */
  pdm: {
    immediate: number
    within3d: number
    within7d: number
    watch: number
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
