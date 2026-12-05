/** 步骤通过后的门禁。只看结构化字段，不扫描需求正文。 */

import { createHash } from 'node:crypto'

import { nowIso } from './store.js'
import type {
  Epic,
  GateId,
  GateMode,
  GateSpec,
  PipelineConfig,
  RiskLevel,
  RiskSignal,
  Run,
  StepId,
} from './types.js'
import { RISK_SIGNALS, STEP_IDS } from './types.js'

/**
 * G1 接在需求之后，G2 接在计划之后，G4 接在写码落盘后，
 * G5 接在复核之后（提交前），G6 接在开 PR 之后。
 * 默认 mode=auto，L1 不挂起；配成 hitl / 命中 escalate_on 才停。
 */
export const GATE_AFTER_STEP: Partial<Record<StepId, GateId>> = {
  '2': 'G1',
  '4': 'G2',
  '5': 'G4',
  '7': 'G5',
  '9': 'G6',
}

/** G3 写码开工前。挂起时 current_step 停在第 5 步，批准后才开跑。 */
export const GATE_BEFORE_STEP: Partial<Record<StepId, GateId>> = {
  '5': 'G3',
}

const PERMISSION_SEGMENTS = new Set(['auth', 'permission', 'permissions', 'rbac', 'acl'])

export interface GateOutcome {
  effect: 'none' | 'continue' | 'suspend' | 'block'
  gate_id?: GateId
  level: RiskLevel
  mode: GateMode
  artifact_hash: string
  signals: RiskSignal[]
  phase?: 'before' | 'after'
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(stabilize(value))
}

function stabilize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stabilize)
  if (value && typeof value === 'object') {
    const src = value as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(src).sort()) out[key] = stabilize(src[key])
    return out
  }
  return value
}

export function artifactHash(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex')
}

export function gateArtifactHash(
  epic: Epic,
  stepId: StepId,
  phase: 'before' | 'after' = 'after',
): string {
  return artifactHash(stepArtifact(epic, stepId, phase))
}

function normPath(value: string): string {
  return value.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '')
}

function globToRegExp(pattern: string): RegExp {
  const src = pattern.replace(/\\/g, '/').trim()
  let out = '^'
  for (let i = 0; i < src.length; i += 1) {
    if (src.startsWith('**/', i)) {
      out += '(?:.*/)?'
      i += 2
      continue
    }
    if (src.startsWith('**', i)) {
      out += '.*'
      i += 1
      continue
    }
    const ch = src[i] || ''
    if (ch === '*') out += '[^/]*'
    else if ('.\\[]{}()+?^$|'.includes(ch)) out += `\\${ch}`
    else out += ch
  }
  return new RegExp(`${out}$`)
}

function matchesBlocked(path: string, patterns: string[]): boolean {
  const rel = normPath(path)
  if (!rel) return false
  return patterns.some((pattern) => {
    const src = pattern.trim()
    if (!src) return false
    return globToRegExp(src).test(rel)
  })
}

function nextStepId(stepId: StepId): StepId | null {
  const index = STEP_IDS.indexOf(stepId)
  if (index < 0 || index + 1 >= STEP_IDS.length) return null
  return STEP_IDS[index + 1] || null
}

function stepArtifact(epic: Epic, stepId: StepId, phase: 'before' | 'after' = 'after'): unknown {
  if (stepId === '2') return epic.prd || null
  if (stepId === '4') return epic.plan || null
  if (stepId === '5' && phase === 'before') {
    return {
      prd: epic.prd || null,
      plan: epic.plan || null,
      workspace: epic.workspace || '',
    }
  }
  if (stepId === '5') {
    return {
      plan_paths: epic.plan?.paths || [],
      files: epic.artifacts.implement?.changed_files || [],
      job_id: epic.artifacts.implement?.job_id || '',
    }
  }
  if (stepId === '7') {
    return {
      review: epic.artifacts.review || null,
      validate: epic.artifacts.validate || null,
      files: epic.artifacts.implement?.changed_files || [],
    }
  }
  if (stepId === '9') {
    return {
      pr: epic.artifacts.pr || null,
      ci: epic.artifacts.ci || null,
      batch_review: epic.artifacts.batch_review || null,
      sha: epic.artifacts.commit?.sha || '',
    }
  }
  return null
}

function missingRegression(epic: Epic, cfg: PipelineConfig): boolean {
  if (!cfg.risk.require_regression) return false
  if (cfg.risk.has_regression_tests === true) return false
  if (cfg.risk.has_regression_tests === false) return true
  if (!epic.plan) return false
  return epic.plan.validations.length === 0 && cfg.validateCommands.length === 0
}

function riskPaths(epic: Epic): string[] {
  const changed = epic.artifacts.implement?.changed_files || []
  if (changed.length > 0) return changed.map(normPath).filter(Boolean)
  return (epic.plan?.paths || []).map(normPath).filter(Boolean)
}

export function collectSignals(epic: Epic, cfg: PipelineConfig): RiskSignal[] {
  const found = new Set<RiskSignal>()
  const paths = riskPaths(epic)
  const fileCap = cfg.risk.max_changed_files
  const scopeCap = cfg.risk.max_scope_paths
  if (paths.length > fileCap || paths.length > scopeCap) found.add('over_change_limit')
  const changeLimit = epic.prd?.change_limit
  if (typeof changeLimit === 'number' && changeLimit >= 0 && paths.length > changeLimit) {
    found.add('over_change_limit')
  }

  const layoutRoots = new Set([
    'frontend',
    'front',
    'web',
    'client',
    'backend',
    'back',
    'server',
    'api',
    'src',
    'app',
    'apps',
    'packages',
    'deploy',
    'docs',
    'doc',
    'zr',
    'scripts',
    'script',
    'test',
    'tests',
  ])
  const tops = new Set<string>()
  for (const path of paths) {
    const parts = path.split('/').filter(Boolean)
    const root = parts[0] ? parts[0].toLowerCase() : ''
    if (parts.length > 1 && root && !layoutRoots.has(root)) tops.add(root)
  }
  if (tops.size > 1) found.add('cross_module')

  for (const path of paths) {
    const segments = path.split('/').filter(Boolean).map((seg) => seg.toLowerCase())
    if (segments.some((seg) => PERMISSION_SEGMENTS.has(seg))) found.add('permission')
    if (matchesBlocked(path, cfg.risk.blocked_paths)) found.add('denylist_near')
  }
  if (missingRegression(epic, cfg)) found.add('no_tests')

  for (const item of epic.context_pack?.risks || []) {
    const code = item.trim()
    if ((RISK_SIGNALS as readonly string[]).includes(code)) found.add(code as RiskSignal)
  }
  return RISK_SIGNALS.filter((signal) => found.has(signal))
}

export function classifyRisk(epic: Epic, cfg: PipelineConfig): { level: RiskLevel; signals: RiskSignal[] } {
  const signals = collectSignals(epic, cfg)
  return { level: signals.length > 0 ? 'L2' : 'L1', signals }
}

function effectiveMode(
  gateId: GateId,
  spec: GateSpec,
  level: RiskLevel,
  signals: RiskSignal[],
  cfg: PipelineConfig,
): GateMode {
  if (spec.mode === 'hard' || spec.mode === 'hitl') return spec.mode
  if (gateId === 'G3' && !cfg.autoRun) return 'hitl'
  if (gateId === 'G2' && level === 'L2') return 'hitl'
  if (signals.some((signal) => spec.escalate_on.includes(signal))) return 'hitl'
  return 'auto'
}

function resolveNamedGate(
  cfg: PipelineConfig,
  epic: Epic,
  stepId: StepId,
  gateId: GateId,
  phase: 'before' | 'after',
): GateOutcome {
  const classified = classifyRisk(epic, cfg)
  const spec = cfg.gates[gateId]
  const mode = effectiveMode(gateId, spec, classified.level, classified.signals, cfg)
  const hash = artifactHash(stepArtifact(epic, stepId, phase))
  const effect = mode === 'hard' ? 'block' : mode === 'hitl' ? 'suspend' : 'continue'
  return {
    effect,
    gate_id: gateId,
    level: classified.level,
    mode,
    artifact_hash: hash,
    signals: classified.signals,
    phase,
  }
}

/** 不改运行态。挂起与阻断由 applyGateAfterStep 写入。 */
export function resolveGate(cfg: PipelineConfig, epic: Epic, stepId: StepId): GateOutcome {
  const gateId = GATE_AFTER_STEP[stepId]
  const classified = classifyRisk(epic, cfg)
  if (!gateId) {
    return {
      effect: 'none',
      level: classified.level,
      mode: 'auto',
      artifact_hash: '',
      signals: classified.signals,
      phase: 'after',
    }
  }
  return resolveNamedGate(cfg, epic, stepId, gateId, 'after')
}

export function resolveGateBefore(
  cfg: PipelineConfig,
  epic: Epic,
  stepId: StepId,
): GateOutcome {
  const gateId = GATE_BEFORE_STEP[stepId]
  const classified = classifyRisk(epic, cfg)
  if (!gateId) {
    return {
      effect: 'none',
      level: classified.level,
      mode: 'auto',
      artifact_hash: '',
      signals: classified.signals,
      phase: 'before',
    }
  }
  return resolveNamedGate(cfg, epic, stepId, gateId, 'before')
}

/**
 * 步骤开工前调用。
 * suspend：任务改为 waiting_gate，current_step 停在本步，不消耗打回轮次。
 * 已批准且产物未变时直接放行，避免重入再次挂起。
 */
export function applyGateBeforeStep(
  cfg: PipelineConfig,
  epic: Epic,
  run: Run,
  stepId: StepId,
): GateOutcome {
  const outcome = resolveGateBefore(cfg, epic, stepId)
  if (outcome.effect === 'none' || !outcome.gate_id) return outcome

  run.risk_level = outcome.level
  if (
    outcome.effect === 'suspend' &&
    run.cleared_before_gates?.[outcome.gate_id] === outcome.artifact_hash
  ) {
    return { ...outcome, effect: 'continue' }
  }

  if (outcome.effect === 'continue') {
    run.current_gate = undefined
    run.pending_gate = undefined
    return outcome
  }
  if (outcome.effect === 'block') {
    run.status = 'failed'
    run.error = `硬门 ${outcome.gate_id} 不能自动放行`
    run.ended_at = nowIso()
    run.current_gate = outcome.gate_id
    run.pending_gate = undefined
    return outcome
  }

  run.status = 'waiting_gate'
  run.error = ''
  run.ended_at = ''
  run.current_step = stepId
  run.current_gate = outcome.gate_id
  run.gate_wait_started_at = nowIso()
  run.pending_gate = {
    gate_id: outcome.gate_id,
    step_id: stepId,
    artifact_hash: outcome.artifact_hash,
    risk_level: outcome.level,
    mode: outcome.mode,
    phase: 'before',
    at: nowIso(),
  }
  return outcome
}

/**
 * 步骤已 pass / skipped 之后调用。
 * suspend：任务改为 waiting_gate，current_step 移到下一步，不消耗打回轮次。
 * block：硬门没有自动校验时不能放行，任务失败。
 */
export function applyGateAfterStep(
  cfg: PipelineConfig,
  epic: Epic,
  run: Run,
  stepId: StepId,
): GateOutcome {
  const outcome = resolveGate(cfg, epic, stepId)
  if (outcome.effect === 'none' || !outcome.gate_id) return outcome

  run.risk_level = outcome.level
  if (outcome.effect === 'continue') {
    run.current_gate = undefined
    run.pending_gate = undefined
    return outcome
  }
  if (outcome.effect === 'block') {
    run.status = 'failed'
    run.error = `硬门 ${outcome.gate_id} 不能自动放行`
    run.ended_at = nowIso()
    run.current_gate = outcome.gate_id
    run.pending_gate = undefined
    return outcome
  }

  const next = nextStepId(stepId)
  run.status = 'waiting_gate'
  run.error = ''
  run.ended_at = ''
  run.current_gate = outcome.gate_id
  run.gate_wait_started_at = nowIso()
  run.pending_gate = {
    gate_id: outcome.gate_id,
    step_id: stepId,
    artifact_hash: outcome.artifact_hash,
    risk_level: outcome.level,
    mode: outcome.mode,
    phase: 'after',
    at: nowIso(),
  }
  if (next) run.current_step = next
  return outcome
}

/** 批准开工前门禁后记下哈希，重入同一步不再挂起。 */
export function rememberBeforeGateApproval(run: Run, gateId: GateId, artifactHashValue: string): void {
  run.cleared_before_gates = {
    ...(run.cleared_before_gates || {}),
    [gateId]: artifactHashValue,
  }
}
