/** 一体化流水线：运行态与账本类型。 */

import type { DeliveryAction, DeliveryDecision } from './policy.js'

export type StepId = '1' | '2' | '3' | '4' | '5' | '6' | '7' | '8' | '9' | '10' | '11'

export const STEP_IDS: readonly StepId[] = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11']

export type StepStatus =
  | 'pending'
  | 'running'
  | 'pass'
  | 'fail'
  | 'skipped'
  | 'waiting_hitl'
  | 'waiting_acceptance'
  | 'cancelled'

export type RunStatus =
  | 'queued'
  | 'running'
  | 'paused'
  | 'waiting_hitl'
  | 'waiting_gate'
  | 'waiting_acceptance'
  | 'frozen'
  | 'needs_human_review'
  | 'succeeded'
  | 'failed'
  | 'cancelled'

export type GateMode = 'auto' | 'hitl' | 'hard'

export const GATE_IDS = ['G0', 'G1', 'G2', 'G3', 'G4', 'G5', 'G6', 'G7'] as const
export type GateId = (typeof GATE_IDS)[number]

export const RISK_SIGNALS = [
  'cross_module',
  'permission',
  'no_tests',
  'over_change_limit',
  'denylist_near',
] as const
export type RiskSignal = (typeof RISK_SIGNALS)[number]

export type RiskLevel = 'L0' | 'L1' | 'L2' | 'L3'

export type ReviewerRole = 'business_user' | 'reviewer' | 'platform_admin'

export interface GateSpec {
  mode: GateMode
  escalate_on: RiskSignal[]
  timeout_ms?: number
  reviewer_role?: ReviewerRole
}

export interface RiskPolicy {
  max_changed_files: number
  max_scope_paths: number
  /** 为 false 时不因“没有测试”升级。避免现有空验证命令的工程在 G2 被挂起。 */
  require_regression: boolean
  /** null 表示工程没声明；true 视为有回归；false 且 require_regression 时记 no_tests。 */
  has_regression_tests: boolean | null
  blocked_paths: string[]
  blocked_actions: string[]
}

export interface PendingGate {
  gate_id: GateId
  step_id: StepId
  artifact_hash: string
  risk_level: RiskLevel
  mode: GateMode
  at: string
  /** before=步骤开工前；after=步骤通过后。旧挂起没有此字段时按 after。 */
  phase?: 'before' | 'after'
  /** 一次性凭证材料。旧挂起记录没有这些字段。 */
  nonce?: string
  secret?: string
  expires_at?: string
  used?: boolean
  token?: string
  /** 超时后只记一次告警。不放行，也不作废凭证。 */
  timeout_warned?: boolean
}

export type DataPolicy = 'keep' | 'replay_migration' | 'manual_only'

export interface DownMigration {
  id: string
  up: string
  down: string
}

export interface PipelineConfig {
  dataRoot: string
  cursorChatBase: string
  maxFixRounds: number
  maxDeployAttempts: number
  autoRun: boolean
  push: boolean
  prProvider: 'auto' | 'skip'
  stepPaceMs: number
  cursorTimeoutMs: number
  /**
   * 流程优先（跑通期默认开）：跳过全仓慢测、审码高危暂降为提醒不打断。
   * 关掉后恢复严格 PASS/FAIL 与高危打回。
   */
  flowFirst: boolean
  validateCommands: string[]
  deploy: {
    command: string
    /** 已部署后的回切命令。空串时只恢复检查点文件，不调外部回切。 */
    rollbackCommand: string
    /**
     * 执行已登记 down 脚本的命令模板。须含 `{down}` 占位，替换为工程内脚本路径。
     * 空串时 replay_migration 仍恢复代码，但 down 脚本不执行并记告警。
     */
    downCommand: string
    healthUrl: string
    timeoutMs: number
    /** 在基线 PATH/HOME 之外，允许透传给部署子进程的环境变量名。 */
    envAllowlist: string[]
  }
  llm: {
    provider: string
    model: string
  }
  gates: Record<GateId, GateSpec>
  risk: RiskPolicy
  /** 已登记的 down 脚本。空的 down 或内联 SQL 不算登记。 */
  downMigrations: DownMigration[]
  warnings: string[]
}

export interface FileSnippet {
  path: string
  bytes: number
  excerpt: string
}

export interface RawIntake {
  text: string
  chars: number
  images: string[]
  one_liner: string
  source: 'text' | 'image' | 'mixed'
}

export interface Prd {
  rev: number
  what: string
  how: string
  done: string[]
  non_goals: string[]
  scope: string[]
  scenario: string
  delivery: string
  change_limit: number
  created_at: string
}

export interface ContextPack {
  summary: string
  dirs: string[]
  stack: string[]
  key_files: FileSnippet[]
  must_read: string[]
  risks: string[]
  created_at: string
}

export interface Plan {
  rev: number
  problem: string
  changes: string[]
  validations: string[]
  paths: string[]
  created_at: string
}

export interface ImplementState {
  job_id: string
  status: string
  detail: string
  /** 已真正落盘的源码变更（不是插件沙箱里的全部改动）。 */
  changed_files: string[]
  deleted_files: string[]
  /** 插件报告但未同步/被写范围过滤的文件，仅作审计。 */
  deferred_files?: string[]
  gate: { class: string; reason: string; summary: string }
  /** 等待人工确认时的一次性票据，确认后立即清空。 */
  confirm_token?: string
  /** 写码供应商用量。没有数字时不进配额账。 */
  usage?: {
    model?: string
    prompt_tokens?: number
    completion_tokens?: number
    cache_read_tokens?: number
    cache_write_tokens?: number
    total_tokens?: number
  }
  started_at: string
  ended_at: string
}

/** 写码前的工程脏文件基线；用于区分“本次写码改动”和“用户原有未提交改动”。 */
export interface ScopeBaseline {
  git: boolean
  paths: Record<string, string>
  created_at: string
}

export interface ValidateCommandResult {
  command: string
  exit_code: number | null
  timed_out: boolean
  output: string
}

export interface ValidateState {
  commands: ValidateCommandResult[]
  verdict: 'pass' | 'fail' | 'skipped' | 'unverified' | 'exempt'
  summary: string
}

export interface ReviewState {
  verdict: 'pass' | 'fail' | 'skipped'
  blockers: string[]
  warnings: string[]
  summary: string
  diff_bytes: number
}

export interface CommitState {
  sha: string
  message: string
  pushed: boolean
  files: string[]
  soft_skip: boolean
  summary: string
}

export interface CiState {
  conclusion: 'green' | 'red' | 'pending' | 'absent'
  summary: string
}

export interface BatchFinding {
  file: string
  severity: string
  title: string
  line?: number
  description?: string
  fix_suggestion?: string
}

/** 本批审码。只认 high_count 和 findings.severity，不认结论文本。 */
export interface BatchReviewState {
  high_count?: number
  findings?: BatchFinding[]
  /** 引擎不可用时为 true。开 PR 前记成告警，不终止流水线。 */
  unavailable?: boolean
  summary?: string
}

export interface PrState {
  provider: string
  url: string
  skipped: boolean
  reason: string
  /** 验收不通过时写下的回退标注。没有 PR 时不填。 */
  rollback_note?: string
}

export interface DeployState {
  attempts: number
  command: string
  exit_code: number | null
  health_ok: boolean | null
  status: 'pass' | 'fail' | 'skipped'
  summary: string
  /** 部署前快照编号。没有快照时不能回切。 */
  snapshot_id?: string
  /** 最近一次回切命令的退出码。未执行时为空。 */
  rollback_exit_code?: number | null
  /** 回切命令原文（脱敏后）。 */
  rollback_command?: string
}

export interface FixMandate {
  round: number
  must_fix: string[]
  source: string
}

export interface IncidentTicket {
  ticket_id: string
  run_id: string
  epic_id: string
  failed_step: StepId
  reason_code: string
  attempt_count: number
  all_artifacts: EpicArtifacts
  diff: string
  ci_report: string
  review_comments: string[]
  checkpoint_id: string
  tried_fixes: string[]
  owner: string
  state: 'open' | 'frozen' | 'resolved'
}

export interface AcceptanceItem {
  id: string
  text: string
  checked: boolean
  checked_by: string
  at: string
}

export interface AcceptanceRecord {
  run_id: string
  requirements_hash: string
  ac_items: AcceptanceItem[]
  hard_gates: {
    spec_unchanged: boolean
    validate_all_green: boolean
    review_no_blocker: boolean
    /** 已开 PR 时必须 CI 绿；跳过 PR 时视为不适用并通过。 */
    ci_green: boolean
    /** 已通过或跳过的第 5–8 步都要有检查点编号。 */
    checkpoint_chain_complete: boolean
  }
  verdict: 'pending' | 'accepted' | 'rejected'
  accepted_by: string
  accepted_at: string
}

export interface EpicArtifacts {
  scope_baseline?: ScopeBaseline
  implement?: ImplementState
  validate?: ValidateState
  /** 无验证命令时的一次性豁免。只由审批凭证写入。 */
  validate_waiver?: { nonce: string; artifact_hash: string; granted_at: string }
  review?: ReviewState
  ci?: CiState
  batch_review?: BatchReviewState
  commit?: CommitState
  pr?: PrState
  deploy?: DeployState
  implement_fix_mandate?: FixMandate
  acceptance?: AcceptanceRecord
  /** 修复触顶或连续验收不过时的人工工单。只有一张。 */
  ticket?: IncidentTicket
}

export interface Epic {
  id: string
  workspace: string
  raw_intake: RawIntake
  prd?: Prd
  context_pack?: ContextPack
  plan?: Plan
  artifacts: EpicArtifacts
  created_at: string
  updated_at: string
}

export interface RunEvent {
  ts: string
  step_id?: StepId
  kind: 'status' | 'step' | 'log' | 'warn' | 'error' | 'cursor' | 'think' | 'tool'
  message: string
}

export interface StepState {
  step_id: StepId
  skill: string
  title: string
  status: StepStatus
  summary: string
  detail: string
  attempts: number
  started_at: string
  ended_at: string
  evidence: Record<string, unknown>
}

export interface Run {
  id: string
  epic_id: string
  session_id: string
  workspace: string
  status: RunStatus
  current_step: StepId
  steps: StepState[]
  /** 进程内与读盘后的最近事件。完整记录在 events/<run_id>.jsonl，不随运行态 JSON 落盘。 */
  events: RunEvent[]
  /** 上次保存时 jsonl 行数，供对账。权威仍是哈希链。 */
  audit_count?: number
  fix_round: number
  max_fix_rounds: number
  /** PR 评审要求修改后回到第 6 步的次数。满 3 次转工单，不占用写码打回。 */
  pr_review_rounds?: number
  /** 已经试过的修复说明。触顶时写入工单，不另起循环。 */
  tried_fixes?: string[]
  /** 已经按验收不通过回退过的次数。满 2 次后冻结。 */
  acceptance_rejects?: number
  cancel_requested: boolean
  /** 用户要求停在当前步。只打断进行中的执行，不把任务结成取消或失败。 */
  pause_requested?: boolean
  /** 基建类重试次数（不占写码打回轮次）。 */
  infra_retries?: number
  mode: 'auto' | 'manual'
  message: string
  created_at: string
  updated_at: string
  started_at: string
  ended_at: string
  error: string
  /** 最近一次门禁定级。旧账本没有此字段。 */
  risk_level?: RiskLevel
  /** 仅在 waiting_gate 时有值。 */
  current_gate?: GateId
  pending_gate?: PendingGate
  /** 无验证命令时待核销的豁免凭证。核销后清空。 */
  validate_waiver_pending?: {
    nonce: string
    secret: string
    artifact_hash: string
    expires_at: string
    token: string
  }
  /** 已消耗的审批 nonce。用来拒绝重复使用，不保存凭证原文。 */
  used_approval_nonces?: string[]
  /**
   * 已批准的开工前门禁：gateId → 产物哈希。
   * 避免批准后重入同一步时再次挂起。
   */
  cleared_before_gates?: Partial<Record<GateId, string>>
  /** 各步骤锚点编号。旧任务没有此字段。 */
  checkpoints?: Partial<Record<StepId, string>>
  /** 回退对账失败后保持挂起。对账通过时清掉。 */
  rollback_hold?: { reason_code: string; step_id: StepId; checkpoint_id: string }
  /** 人工门挂起起点（用于人工介入分钟数）。 */
  gate_wait_started_at?: string
}

export interface StepResult {
  status: 'pass' | 'fail' | 'skipped' | 'waiting_hitl' | 'waiting_acceptance'
  summary: string
  detail?: string
  evidence?: Record<string, unknown>
  /** 不可通过打回写码修复的失败（基建、配置、权限）。 */
  fatal?: boolean
  /** infra=临时断连/上游网络失败，可原步重试且不占打回轮次。 */
  retryable?: 'infra'
}

export type LiveKind = 'thinking' | 'assistant' | 'tool' | 'status'

/** 当前步骤的临时过程态：只存进程内存，不写审计链、不落盘。 */
export interface LivePatch {
  kind: LiveKind
  text?: string
  name?: string
  path?: string
  pattern?: string
  command?: string
  tool_status?: string
}

export interface StepContext {
  ctx: PipelineCtx
  cfg: PipelineConfig
  epic: Epic
  run: Run
  signal: AbortSignal
  log: (message: string) => void
  /** 追加一条过程事件（think/tool 等），与 log 一样进审计链。 */
  note: (kind: RunEvent['kind'], message: string) => void
  /** 更新当前步骤的临时过程态；只影响时间轴，不落盘。 */
  live: (patch: LivePatch) => void
  save: () => void
  /** 写码阶段拒绝 commit / push / pr / deploy，并写入审计链。 */
  guardDelivery: (action: DeliveryAction) => DeliveryDecision
}

/** 只声明用到的宿主服务，避免把 cordis 类型带进业务模块。 */
export interface PipelineCtx {
  llm: {
    listProviders(): Array<{ id: string; name: string }>
    listModels(provider: string): Promise<Array<{ id: string; name?: string }>>
    stream(options: Record<string, unknown>): AsyncIterable<Record<string, unknown>>
  }
  skills: {
    register(skill: Record<string, unknown>): () => void
  }
  tools: {
    register(tool: unknown): () => void
  }
}

export interface StepDefinition {
  id: StepId
  skill: string
  title: string
  run: (sc: StepContext) => Promise<StepResult>
}

export const STEP_TITLES: Record<StepId, string> = {
  '1': '需求采集',
  '2': '需求理解 · PRD-lite',
  '3': '读库上下文 · Prime',
  '4': '规划实现 · validation-first',
  '5': '写代码 · Cursor 插件',
  '6': '机器验证 · 只认 PASS/FAIL',
  '7': '复核 · 审码（仅本次改动）',
  '8': '提交 · Git commit/push',
  '9': '开 PR',
  '10': '部署上线',
  '11': '验收 · AC 逐项',
}

export const STEP_SKILLS: Record<StepId, string> = {
  '1': 'req-intake-multimodal',
  '2': 'plan-create-prd',
  '3': 'prime-codebase',
  '4': 'piv-plan-implementation',
  '5': 'piv-implement',
  '6': 'piv-validate',
  '7': 'piv-review-changes',
  '8': 'piv-commit',
  '9': 'piv-create-pr',
  '10': 'piv-deploy',
  '11': 'piv-accept',
}
