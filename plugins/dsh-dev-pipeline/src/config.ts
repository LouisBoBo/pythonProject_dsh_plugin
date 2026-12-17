/** 配置：宿主级 ~/.dsh/dev-pipeline/config.json + 工程级 .dsh/dev-pipeline.json。 */

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'

import { registeredDownMigration } from './checkpoint.js'
import { acceptDeployCommand, POLICY_COMMAND_NOT_ALLOWED, safeCommand } from './policy.js'
import type {
  DownMigration,
  GateId,
  GateMode,
  GateSpec,
  PipelineConfig,
  ReviewerRole,
  RiskPolicy,
  RiskSignal,
} from './types.js'
import { GATE_IDS, RISK_SIGNALS } from './types.js'

export function expandHome(value: string): string {
  const s = String(value || '').trim()
  if (!s) return s
  if (s === '~') return homedir()
  if (s.startsWith('~/') || s.startsWith('~\\')) return resolve(homedir(), s.slice(2))
  return s
}

export function dshHome(): string {
  const raw = String(process.env.DSH_HOME || '').trim()
  if (raw) return expandHome(raw)
  // 安装版桌面常把账本放在 %LOCALAPPDATA%/ZR_DSH/dsh-home；未注入 DSH_HOME 时对齐该路径
  const local = String(process.env.LOCALAPPDATA || '').trim()
  if (local) {
    const zr = join(local, 'ZR_DSH', 'dsh-home')
    if (existsSync(zr)) return zr
  }
  return join(homedir(), '.dsh')
}

export function defaultDataRoot(): string {
  return join(dshHome(), 'dev-pipeline')
}

function envBool(name: string, fallback: boolean): boolean {
  const raw = String(process.env[name] ?? '').trim().toLowerCase()
  if (!raw) return fallback
  if (raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on') return true
  if (raw === '0' || raw === 'false' || raw === 'no' || raw === 'off') return false
  return fallback
}

function envInt(name: string, fallback: number): number {
  const raw = String(process.env[name] ?? '').trim()
  if (!raw) return fallback
  const n = Number.parseInt(raw, 10)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

const MODE_RANK: Record<GateMode, number> = { auto: 0, hitl: 1, hard: 2 }
const REVIEWER_ROLES = new Set<ReviewerRole>(['business_user', 'reviewer', 'platform_admin'])

function isSignal(value: unknown): value is RiskSignal {
  return typeof value === 'string' && (RISK_SIGNALS as readonly string[]).includes(value)
}

function defaultGateSpec(id: GateId): GateSpec {
  if (id === 'G2') return { mode: 'auto', escalate_on: ['cross_module', 'over_change_limit'] }
  if (id === 'G3') return { mode: 'auto', escalate_on: [] }
  if (id === 'G4') {
    return {
      mode: 'auto',
      escalate_on: ['cross_module', 'permission', 'over_change_limit', 'denylist_near'],
    }
  }
  if (id === 'G5') return { mode: 'auto', escalate_on: ['cross_module'] }
  return { mode: 'auto', escalate_on: [] }
}

function defaultGates(): Record<GateId, GateSpec> {
  const gates = {} as Record<GateId, GateSpec>
  for (const id of GATE_IDS) gates[id] = defaultGateSpec(id)
  return gates
}

function defaultRisk(): RiskPolicy {
  return {
    max_changed_files: 12,
    max_scope_paths: 30,
    require_regression: false,
    has_regression_tests: null,
    blocked_paths: ['.github/**', '**/*.env', '**/secrets/**', 'packages/common/**'],
    blocked_actions: ['push_protected_branch', 'schema_destructive'],
  }
}

export function configDefaults(): PipelineConfig {
  return {
    dataRoot: defaultDataRoot(),
    cursorChatBase: 'http://127.0.0.1:18791',
    maxFixRounds: 3,
    maxDeployAttempts: 3,
    autoRun: true,
    push: true,
    prProvider: 'auto',
    stepPaceMs: 300,
    cursorTimeoutMs: 30 * 60 * 1000,
    // 跑通期默认开：机器验证跳过全仓套件，审码高危不打断流程。
    flowFirst: true,
    // 空列表不是“验证通过”。第 6 步会判未验证并挡住提交。
    validateCommands: [],
    deploy: {
      command: '',
      rollbackCommand: '',
      downCommand: '',
      healthUrl: '',
      timeoutMs: 10 * 60 * 1000,
      envAllowlist: [],
    },
    llm: {
      provider: '',
      model: '',
    },
    gates: defaultGates(),
    risk: defaultRisk(),
    downMigrations: [],
    warnings: [],
  }
}

function envNames(v: unknown): string[] {
  if (!Array.isArray(v)) return []
  const out: string[] = []
  for (const item of v) {
    const name = String(item || '').trim()
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) continue
    if (!out.includes(name)) out.push(name)
  }
  return out.slice(0, 64)
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v)
}

function regressionRank(value: boolean | null): number {
  if (value === false) return 2
  if (value === null) return 1
  return 0
}

function positiveInt(value: unknown): number | null {
  const n = typeof value === 'number' ? Math.floor(value) : Number.NaN
  return Number.isFinite(n) && n > 0 ? n : null
}

function stringList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null
  const out: string[] = []
  for (const item of value) {
    const text = String(item || '').trim()
    if (!text || text.length > 200 || /[\r\n]/.test(text)) continue
    if (!out.includes(text)) out.push(text)
  }
  return out.slice(0, 64)
}

function mergeGates(target: PipelineConfig, raw: unknown, source: string, tighten: boolean): void {
  if (raw === undefined) return
  if (!isRecord(raw)) {
    target.warnings.push(`${source} 的 gates 不是对象，已忽略`)
    return
  }
  for (const key of Object.keys(raw)) {
    if (!(GATE_IDS as readonly string[]).includes(key)) {
      target.warnings.push(`${source} 忽略未知门禁 ${key}`)
      continue
    }
    const id = key as GateId
    const spec = raw[key]
    if (!isRecord(spec)) {
      target.warnings.push(`${source} 的 ${id} 不是对象，已忽略`)
      continue
    }
    const current = target.gates[id]
    if (spec.mode === 'auto' || spec.mode === 'hitl' || spec.mode === 'hard') {
      if (tighten && MODE_RANK[spec.mode] < MODE_RANK[current.mode]) {
        target.warnings.push(`${source} 不能把 ${id} 从 ${current.mode} 放宽为 ${spec.mode}`)
      } else {
        current.mode = spec.mode
      }
    } else if (spec.mode !== undefined) {
      target.warnings.push(`${source} 的 ${id}.mode 无效，已忽略`)
    }
    if (spec.escalate_on !== undefined) {
      if (!Array.isArray(spec.escalate_on)) {
        target.warnings.push(`${source} 的 ${id}.escalate_on 不是数组，已忽略`)
      } else {
        const incoming = spec.escalate_on.filter(isSignal)
        if (tighten) {
          const removed = current.escalate_on.filter((signal) => !incoming.includes(signal))
          if (removed.length) {
            target.warnings.push(`${source} 不能减少 ${id} 的 escalate_on，已保留 ${removed.join(',')}`)
          }
          for (const signal of incoming) {
            if (!current.escalate_on.includes(signal)) current.escalate_on.push(signal)
          }
        } else {
          current.escalate_on = incoming
        }
      }
    }
    if (spec.timeout_ms !== undefined) {
      const timeout = positiveInt(spec.timeout_ms)
      if (timeout === null) {
        target.warnings.push(`${source} 的 ${id}.timeout_ms 无效，已忽略`)
      } else if (tighten && current.timeout_ms !== undefined && timeout > current.timeout_ms) {
        target.warnings.push(`${source} 不能把 ${id}.timeout_ms 从 ${current.timeout_ms} 放宽为 ${timeout}`)
      } else {
        current.timeout_ms = timeout
      }
    }
    if (spec.reviewer_role !== undefined) {
      if (typeof spec.reviewer_role === 'string' && REVIEWER_ROLES.has(spec.reviewer_role as ReviewerRole)) {
        current.reviewer_role = spec.reviewer_role as ReviewerRole
      } else {
        target.warnings.push(`${source} 的 ${id}.reviewer_role 无效，已忽略`)
      }
    }
  }
}

function mergeRiskFields(
  target: PipelineConfig,
  raw: Record<string, unknown>,
  source: string,
  tighten: boolean,
): void {
  if (raw.max_changed_files !== undefined) {
    const files = positiveInt(raw.max_changed_files)
    if (files === null) {
      target.warnings.push(`${source} 的 max_changed_files 无效，已忽略`)
    } else if (tighten && files > target.risk.max_changed_files) {
      target.warnings.push(
        `${source} 不能把 max_changed_files 从 ${target.risk.max_changed_files} 放宽为 ${files}`,
      )
    } else {
      target.risk.max_changed_files = files
    }
  }
  if (raw.max_scope_paths !== undefined) {
    const scope = positiveInt(raw.max_scope_paths)
    if (scope === null) {
      target.warnings.push(`${source} 的 max_scope_paths 无效，已忽略`)
    } else if (tighten && scope > target.risk.max_scope_paths) {
      target.warnings.push(`${source} 不能把 max_scope_paths 从 ${target.risk.max_scope_paths} 放宽为 ${scope}`)
    } else {
      target.risk.max_scope_paths = scope
    }
  }
  if (typeof raw.require_regression === 'boolean') {
    if (tighten && target.risk.require_regression && !raw.require_regression) {
      target.warnings.push(`${source} 不能把 require_regression 从 true 放宽为 false`)
    } else {
      target.risk.require_regression = raw.require_regression
    }
  }
  if (typeof raw.has_regression_tests === 'boolean') {
    const incoming = raw.has_regression_tests
    if (tighten && regressionRank(incoming) < regressionRank(target.risk.has_regression_tests)) {
      target.warnings.push(
        `${source} 不能把 has_regression_tests 从 ${String(target.risk.has_regression_tests)} 放宽为 ${String(incoming)}`,
      )
    } else {
      target.risk.has_regression_tests = incoming
    }
  }
  if (raw.blocked_paths !== undefined) {
    const paths = stringList(raw.blocked_paths)
    if (!paths) {
      target.warnings.push(`${source} 的 blocked_paths 不是数组，已忽略`)
    } else if (tighten) {
      const removed = target.risk.blocked_paths.filter((path) => !paths.includes(path))
      if (removed.length) target.warnings.push(`${source} 不能减少 blocked_paths，已保留`)
      for (const path of paths) {
        if (!target.risk.blocked_paths.includes(path)) target.risk.blocked_paths.push(path)
      }
    } else {
      target.risk.blocked_paths = paths
    }
  }
  if (raw.blocked_actions !== undefined) {
    const actions = stringList(raw.blocked_actions)
    if (!actions) {
      target.warnings.push(`${source} 的 blocked_actions 不是数组，已忽略`)
    } else if (tighten) {
      const removed = target.risk.blocked_actions.filter((action) => !actions.includes(action))
      if (removed.length) target.warnings.push(`${source} 不能减少 blocked_actions，已保留`)
      for (const action of actions) {
        if (!target.risk.blocked_actions.includes(action)) target.risk.blocked_actions.push(action)
      }
    } else {
      target.risk.blocked_actions = actions
    }
  }
}

function mergeRisk(target: PipelineConfig, raw: Record<string, unknown>, source: string, tighten: boolean): void {
  if (isRecord(raw.risk)) mergeRiskFields(target, raw.risk, source, tighten)
  if (isRecord(raw.risk_overrides)) mergeRiskFields(target, raw.risk_overrides, source, tighten)
  const profile = raw.project_profile
  if (isRecord(profile) && profile.has_regression_tests !== undefined) {
    mergeRiskFields(target, { has_regression_tests: profile.has_regression_tests }, source, tighten)
  }
}

function mergeInto(target: PipelineConfig, raw: unknown, source: string, tighten = false): void {
  if (!isRecord(raw)) {
    if (raw !== undefined) target.warnings.push(`${source} 不是 JSON 对象，已忽略`)
    return
  }
  const asString = (v: unknown, fallback: string): string =>
    typeof v === 'string' ? v : fallback
  const asBool = (v: unknown, fallback: boolean): boolean =>
    typeof v === 'boolean' ? v : fallback
  const asPosInt = (v: unknown, fallback: number): number => {
    const n = typeof v === 'number' ? Math.floor(v) : Number.NaN
    return Number.isFinite(n) && n > 0 ? n : fallback
  }

  if (raw.dataRoot !== undefined) {
    target.dataRoot = expandHome(asString(raw.dataRoot, target.dataRoot))
  }
  if (raw.cursorChatBase !== undefined) {
    target.cursorChatBase = asString(raw.cursorChatBase, target.cursorChatBase).replace(/\/+$/, '')
  }
  if (raw.maxFixRounds !== undefined) {
    target.maxFixRounds = asPosInt(raw.maxFixRounds, target.maxFixRounds)
  }
  if (raw.maxDeployAttempts !== undefined) {
    target.maxDeployAttempts = asPosInt(raw.maxDeployAttempts, target.maxDeployAttempts)
  }
  if (raw.autoRun !== undefined) target.autoRun = asBool(raw.autoRun, target.autoRun)
  if (raw.push !== undefined) target.push = asBool(raw.push, target.push)
  if (raw.prProvider === 'auto' || raw.prProvider === 'skip') target.prProvider = raw.prProvider
  if (raw.stepPaceMs !== undefined) {
    target.stepPaceMs = Math.max(0, asPosInt(raw.stepPaceMs, target.stepPaceMs))
  }
  if (raw.cursorTimeoutMs !== undefined) {
    target.cursorTimeoutMs = asPosInt(raw.cursorTimeoutMs, target.cursorTimeoutMs)
  }
  if (raw.flowFirst !== undefined) target.flowFirst = asBool(raw.flowFirst, target.flowFirst)
  if (Array.isArray(raw.validateCommands)) {
    target.validateCommands = raw.validateCommands
      .map((x) => safeCommand(String(x || '')))
      .filter(Boolean)
  }
  if (isRecord(raw.deploy)) {
    if (raw.deploy.command !== undefined) {
      const accepted = acceptDeployCommand(asString(raw.deploy.command, ''))
      if (accepted === null) {
        target.deploy.command = ''
        target.warnings.push(
          `deploy.command 未通过命令白名单（${POLICY_COMMAND_NOT_ALLOWED}），已清空，不会执行`,
        )
      } else {
        target.deploy.command = accepted
      }
    }
    if (raw.deploy.rollbackCommand !== undefined || raw.deploy.rollback_command !== undefined) {
      const rawRollback = raw.deploy.rollbackCommand ?? raw.deploy.rollback_command
      const accepted = acceptDeployCommand(asString(rawRollback, ''))
      if (accepted === null) {
        target.deploy.rollbackCommand = ''
        target.warnings.push(
          `deploy.rollbackCommand 未通过命令白名单（${POLICY_COMMAND_NOT_ALLOWED}），已清空，不会执行`,
        )
      } else {
        target.deploy.rollbackCommand = accepted
      }
    }
    if (raw.deploy.downCommand !== undefined || raw.deploy.down_command !== undefined) {
      const rawDown = raw.deploy.downCommand ?? raw.deploy.down_command
      const accepted = acceptDeployCommand(asString(rawDown, ''))
      if (accepted === null) {
        target.deploy.downCommand = ''
        target.warnings.push(
          `deploy.downCommand 未通过命令白名单（${POLICY_COMMAND_NOT_ALLOWED}），已清空，不会执行`,
        )
      } else if (accepted && !accepted.includes('{down}')) {
        target.deploy.downCommand = ''
        target.warnings.push('deploy.downCommand 必须包含 {down} 占位，已清空，不会执行')
      } else {
        target.deploy.downCommand = accepted
      }
    }
    const allowRaw = raw.deploy.envAllowlist ?? raw.deploy.env_allowlist
    if (allowRaw !== undefined) {
      target.deploy.envAllowlist = envNames(allowRaw)
    }
    if (raw.deploy.healthUrl !== undefined) {
      target.deploy.healthUrl = asString(raw.deploy.healthUrl, target.deploy.healthUrl).trim()
    }
    if (raw.deploy.timeoutMs !== undefined) {
      target.deploy.timeoutMs = asPosInt(raw.deploy.timeoutMs, target.deploy.timeoutMs)
    }
  }
  if (isRecord(raw.llm)) {
    if (raw.llm.provider !== undefined) {
      target.llm.provider = asString(raw.llm.provider, target.llm.provider).trim()
    }
    if (raw.llm.model !== undefined) {
      target.llm.model = asString(raw.llm.model, target.llm.model).trim()
    }
  }
  mergeGates(target, raw.gates, source, tighten)
  mergeRisk(target, raw, source, tighten)
  mergeDownMigrations(target, raw.down_migrations, source, tighten)
}

function mergeDownMigrations(target: PipelineConfig, raw: unknown, source: string, tighten: boolean): void {
  if (raw === undefined) return
  if (!Array.isArray(raw)) {
    target.warnings.push(`${source} 的 down_migrations 不是数组，已忽略`)
    return
  }
  const incoming: DownMigration[] = []
  for (const item of raw) {
    if (!isRecord(item)) continue
    const parsed = registeredDownMigration(String(item.id || ''), String(item.up || ''), String(item.down || ''))
    if (parsed) incoming.push(parsed)
    else target.warnings.push(`${source} 的 down migration 未登记可回放的脚本，已忽略`)
  }
  if (!tighten) {
    target.downMigrations = incoming
    return
  }
  for (const item of incoming) {
    const existing = target.downMigrations.find((row) => row.id === item.id)
    if (!existing) {
      target.downMigrations.push(item)
      continue
    }
    existing.up = item.up
    existing.down = item.down
  }
}

export function mergeConfigLayer(
  target: PipelineConfig,
  raw: unknown,
  source: string,
  tighten: boolean,
): void {
  mergeInto(target, raw, source, tighten)
}

function readConfigFile(path: string, target: PipelineConfig, tighten: boolean): void {
  if (!existsSync(path)) return
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8'))
    mergeInto(target, raw, path, tighten)
  } catch (err) {
    target.warnings.push(`${path} 读取失败：${String(err)}`)
  }
}

export function loadConfig(workspace = ''): PipelineConfig {
  const cfg = configDefaults()
  readConfigFile(join(cfg.dataRoot, 'config.json'), cfg, false)
  if (workspace) {
    const ws = expandHome(workspace)
    readConfigFile(join(isAbsolute(ws) ? ws : resolve(ws), '.dsh', 'dev-pipeline.json'), cfg, true)
  }

  const envBase = String(process.env.DEV_PIPELINE_CURSOR_BASE || '').trim()
  if (envBase) cfg.cursorChatBase = envBase.replace(/\/+$/, '')
  const envRoot = String(process.env.DEV_PIPELINE_DATA_ROOT || '').trim()
  if (envRoot) cfg.dataRoot = expandHome(envRoot)
  cfg.maxFixRounds = envInt('DEV_PIPELINE_MAX_FIX_ROUNDS', cfg.maxFixRounds)
  cfg.maxDeployAttempts = envInt('DEV_PIPELINE_MAX_DEPLOY_ATTEMPTS', cfg.maxDeployAttempts)
  cfg.autoRun = envBool('DEV_PIPELINE_AUTO_RUN', cfg.autoRun)
  cfg.push = envBool('DEV_PIPELINE_PUSH', cfg.push)
  cfg.flowFirst = envBool('DEV_PIPELINE_FLOW_FIRST', cfg.flowFirst)

  if (cfg.cursorChatBase.endsWith(':18788')) {
    cfg.cursorChatBase = 'http://127.0.0.1:18791'
    cfg.warnings.push('cursorChatBase 指向旧写码口 :18788，已改用对话写码 :18791')
  }
  return cfg
}
