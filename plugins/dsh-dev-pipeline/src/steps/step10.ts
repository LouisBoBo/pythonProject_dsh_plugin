/** 第 10 步：部署上线。优先配置，其次从工程脚本探测；不得空跳过。 */

import { existsSync, lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { isAbsolute, normalize, relative, resolve, sep } from 'node:path'

import { captureStepCheckpoint, type StepCheckpoint } from '../checkpoint.js'
import { detectDeployConfig, readWorkbuddyDeploy } from '../deployDetect.js'
import { runCommand } from '../exec.js'
import { authorize, POLICY_WRITE_PHASE_FORBIDDEN, safeCommand } from '../policy.js'
import { redactSecrets } from '../workspace.js'
import type {
  DeployState,
  DownMigration,
  Epic,
  PipelineConfig,
  StepContext,
  StepResult,
} from '../types.js'
import { fail, pass, skip } from './helpers.js'

export const DEPLOY_NOT_CONFIGURED = 'DEPLOY_NOT_CONFIGURED'

const HEALTH_POLL_MS = 60_000

/** Windows 下 CRLF 的 .sh 会让 bash 报 `set: pipefail\r`；部署前就地改成 LF。 */
export function normalizeBashScriptCrlf(workspace: string, command: string): string | null {
  const m = String(command || '')
    .trim()
    .match(/^(?:bash|sh)(?:\.exe)?(?:\s+-[a-zA-Z0-9]+)*\s+((?:\.\/)?(?:[\w./\\-]+)\.sh)(?:\s|$)/i)
  if (!m) return null
  const rel = m[1].replace(/\\/g, '/')
  const abs = insideWorkspace(workspace, rel)
  if (!abs) return null
  const full = resolve(workspace, abs)
  try {
    const st = lstatSync(full)
    if (st.isSymbolicLink()) return null
    const real = realpathSync(full)
    const rootReal = realpathSync(resolve(workspace))
    const relReal = relative(rootReal, real)
    if (!relReal || relReal.startsWith('..') || isAbsolute(relReal)) return null
  } catch {
    return null
  }
  let raw: Buffer
  try {
    raw = readFileSync(full)
  } catch {
    return null
  }
  if (!raw.includes(0x0d)) return null
  const lf = Buffer.from(raw.toString('utf8').replace(/\r\n/g, '\n').replace(/\r/g, '\n'), 'utf8')
  writeFileSync(full, lf)
  return abs
}

function deployFailHint(output: string): string {
  const text = String(output || '').replace(/\r/g, '').trim()
  if (!text) return ''
  const line =
    text
      .split('\n')
      .map((s) => s.trim())
      .find((s) => s && !/^\+/.test(s)) || text.slice(0, 160)
  if (/pipefail\\?r|invalid option name/i.test(text)) {
    return '脚本含 CRLF（bash 无法解析 pipefail），已应改为 LF'
  }
  return line.slice(0, 160)
}

async function healthOnce(url: string, signal: AbortSignal): Promise<boolean> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 5_000)
  const onAbort = () => controller.abort()
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    const res = await fetch(url, { signal: controller.signal, headers: { Accept: '*/*' } })
    return res.ok || (res.status >= 200 && res.status < 400)
  } catch {
    return false
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', onAbort)
  }
}

async function waitHealthy(url: string, signal: AbortSignal): Promise<boolean> {
  const deadline = Date.now() + HEALTH_POLL_MS
  while (Date.now() < deadline) {
    if (signal.aborted) throw new Error('已取消')
    if (await healthOnce(url, signal)) return true
    await new Promise((r) => setTimeout(r, 2000))
  }
  return false
}

function insideWorkspace(workspace: string, rel: string): string | null {
  const clean = String(rel || '').replace(/\\/g, '/').trim()
  if (!clean || clean.includes('..') || isAbsolute(clean) || /^[A-Za-z]:/.test(clean)) return null
  const root = resolve(workspace)
  const abs = resolve(root, clean)
  const relPath = relative(root, abs)
  if (!relPath || relPath.startsWith('..') || isAbsolute(relPath)) return null
  if (!existsSync(abs)) return null
  return normalize(clean).split(sep).join('/')
}

function fillDownPlaceholder(template: string, downRel: string): string {
  return template.split('{down}').join(downRel)
}

async function captureDeploySnapshot(sc: StepContext): Promise<string> {
  const paths = [
    ...Object.keys(sc.epic.artifacts.scope_baseline?.paths || {}),
    ...(sc.epic.artifacts.implement?.changed_files || []),
  ]
  if (paths.length === 0) return ''
  try {
    const captured = await captureStepCheckpoint(
      sc.cfg.dataRoot,
      sc.epic.workspace,
      sc.run,
      '10',
      paths,
      sc.cfg.downMigrations,
    )
    return captured?.checkpoint_id || ''
  } catch {
    return ''
  }
}

export async function runStep10(sc: StepContext): Promise<StepResult> {
  const phase = sc.guardDelivery('deploy')
  if (!phase.ok) {
    const state: DeployState = {
      attempts: 0,
      command: '',
      exit_code: null,
      health_ok: null,
      status: 'fail',
      summary: `写码阶段拒绝 deploy（${phase.reason_code}）`,
    }
    sc.epic.artifacts.deploy = state
    sc.save()
    return fail(state.summary, phase.reason_code, {
      fatal: true,
      evidence: { reason_code: phase.reason_code },
    })
  }

  let rawCommand = String(sc.cfg.deploy.command || '').trim()
  let healthUrl = String(sc.cfg.deploy.healthUrl || '').trim()
  let detectedSource = ''
  const wb = readWorkbuddyDeploy(sc.epic.workspace)
  if (!healthUrl && wb?.healthUrl) {
    healthUrl = wb.healthUrl
    sc.log(`健康检查取自 .workbuddy/deploy.yaml：${healthUrl}`)
  }
  if (!rawCommand) {
    const detected = detectDeployConfig(sc.epic.workspace)
    if (detected?.command) {
      rawCommand = detected.command
      detectedSource = detected.source
      if (!healthUrl && detected.healthUrl) healthUrl = detected.healthUrl
      sc.log(`未配 deploy.command，已从工程脚本探测：${detected.source} → ${redactSecrets(detected.command)}`)
      if (healthUrl) sc.log(`探测到健康检查：${healthUrl}`)
    }
  }
  if (!rawCommand) {
    const state: DeployState = {
      attempts: 0,
      command: '',
      exit_code: null,
      health_ok: null,
      status: 'fail',
      summary: '未配置且未探测到部署命令，部署不能跳过',
    }
    sc.epic.artifacts.deploy = state
    sc.save()
    return fail(
      '部署失败：未配置部署命令',
      '请在工程 .dsh/dev-pipeline.json 或宿主 config.json 配置 deploy.command（可选 healthUrl）；' +
        '或在工程放置 scripts/deploy.sh / scripts/safe-deploy.sh / scripts/dev-start.sh 供自动探测。',
      {
        fatal: true,
        evidence: { reason_code: DEPLOY_NOT_CONFIGURED },
      },
    )
  }

  const decision = authorize('deploy.exec', rawCommand, 'orchestrator')
  if (!decision.ok) {
    const state: DeployState = {
      attempts: 0,
      command: '',
      exit_code: null,
      health_ok: null,
      status: 'fail',
      summary: `部署命令被拒绝（${decision.reason_code}）`,
    }
    sc.epic.artifacts.deploy = state
    sc.save()
    return fail(state.summary, decision.reason_code, {
      fatal: true,
      evidence: { reason_code: decision.reason_code },
    })
  }
  const command = decision.command
  const crlfFixed = normalizeBashScriptCrlf(sc.epic.workspace, command)
  if (crlfFixed) {
    sc.log(`部署脚本 ${crlfFixed} 含 CRLF，已改为 LF（否则 bash 会报 pipefail 无效）`)
  }

  const maxAttempts = Math.max(1, sc.cfg.maxDeployAttempts)
  if (healthUrl) {
    try {
      const parsed = new URL(healthUrl)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error(`不支持的协议 ${parsed.protocol}`)
      }
    } catch (err) {
      return fail('deploy.healthUrl 无效', `${healthUrl}：${String(err)}`, {
        fatal: true,
        evidence: { healthUrl },
      })
    }
  }
  let lastExit: number | null = null
  let lastOutput = ''
  let healthOk: boolean | null = healthUrl ? false : null

  const snapshotId = await captureDeploySnapshot(sc)

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (sc.signal.aborted) throw new Error('已取消')
    sc.log(`部署第 ${attempt}/${maxAttempts} 次：${redactSecrets(command)}`)
    sc.live({ kind: 'status', text: `正在部署（第 ${attempt}/${maxAttempts} 次）…` })
    const out = await runCommand(command, {
      cwd: sc.epic.workspace,
      timeoutMs: sc.cfg.deploy.timeoutMs,
      signal: sc.signal,
      envAllowlist: sc.cfg.deploy.envAllowlist,
    })
    if (out.reason_code === POLICY_WRITE_PHASE_FORBIDDEN) {
      const denied: DeployState = {
        attempts: attempt,
        command: '',
        exit_code: null,
        health_ok: null,
        status: 'fail',
        summary: `写码阶段拒绝 deploy（${out.reason_code}）`,
      }
      sc.epic.artifacts.deploy = denied
      sc.save()
      return fail(denied.summary, out.reason_code, {
        fatal: true,
        evidence: { reason_code: out.reason_code },
      })
    }
    lastExit = out.exit_code
    lastOutput = redactSecrets(out.output).slice(-4000)
    if (out.exit_code !== 0 || out.timed_out) {
      sc.log(`部署命令失败（exit=${out.exit_code ?? 'null'}${out.timed_out ? '，超时' : ''}）`)
      continue
    }
    if (healthUrl) {
      sc.log(`等待健康检查：${healthUrl}`)
      sc.live({ kind: 'status', text: `等待健康检查：${healthUrl}` })
      healthOk = await waitHealthy(healthUrl, sc.signal)
      if (!healthOk) {
        sc.log('健康检查未通过')
        continue
      }
    }
    const state: DeployState = {
      attempts: attempt,
      command: redactSecrets(command),
      exit_code: out.exit_code,
      health_ok: healthOk,
      status: 'pass',
      summary:
        (detectedSource ? `（探测自 ${detectedSource}）` : '') +
        (healthUrl ? `部署完成，健康检查通过（第 ${attempt} 次）` : `部署命令成功（第 ${attempt} 次）`),
      snapshot_id: snapshotId || undefined,
    }
    sc.epic.artifacts.deploy = state
    sc.save()
    return pass(state.summary, '', {
      attempts: attempt,
      health_ok: healthOk,
      snapshot_id: snapshotId || '',
    })
  }

  const hint = deployFailHint(lastOutput)
  const state: DeployState = {
    attempts: maxAttempts,
    command: redactSecrets(command),
    exit_code: lastExit,
    health_ok: healthOk,
    status: 'fail',
    summary: hint
      ? `部署失败（已尝试 ${maxAttempts} 次）：${hint}`
      : `部署失败（已尝试 ${maxAttempts} 次）`,
    snapshot_id: snapshotId || undefined,
  }
  sc.epic.artifacts.deploy = state
  sc.save()
  return fail(state.summary, lastOutput, {
    fatal: true,
    evidence: { attempts: maxAttempts, exit_code: lastExit, health_ok: healthOk },
  })
}

/** 已经部署但没有快照时，不能假装回切。返回空串表示可以继续回退。 */
export function deployRollbackBlock(deploy: DeployState | undefined): string {
  if (!deploy || deploy.status !== 'pass') return ''
  if (!deploy.snapshot_id) return 'DEPLOY_NO_SNAPSHOT'
  return ''
}

/**
 * 执行已配置的部署回切命令。没有命令时只清部署态，不报错。
 * 返回空串表示成功；非空为原因码。
 */
export async function executeDeployRollback(
  cfg: PipelineConfig,
  epic: Epic,
  signal?: AbortSignal,
): Promise<string> {
  const deploy = epic.artifacts.deploy
  if (!deploy || deploy.status !== 'pass') return ''
  const raw = String(cfg.deploy.rollbackCommand || '').trim()
  if (!raw) {
    deploy.status = 'skipped'
    deploy.summary = '已回切：未配置 rollbackCommand，仅恢复检查点文件'
    deploy.rollback_command = ''
    deploy.rollback_exit_code = null
    return ''
  }
  const decision = authorize('deploy.exec', raw, 'orchestrator')
  if (!decision.ok) return decision.reason_code
  const out = await runCommand(decision.command, {
    cwd: epic.workspace,
    timeoutMs: cfg.deploy.timeoutMs,
    signal,
    envAllowlist: cfg.deploy.envAllowlist,
  })
  deploy.rollback_command = redactSecrets(decision.command)
  deploy.rollback_exit_code = out.exit_code
  if (out.exit_code !== 0 || out.timed_out) return 'DEPLOY_ROLLBACK_FAILED'
  deploy.status = 'skipped'
  deploy.summary = '部署已回切'
  return ''
}

/**
 * 执行检查点登记的 down 脚本。
 * keep / manual_only 不执行。replay_migration 且配置了 downCommand 时才跑。
 */
export async function executeDownMigration(
  cfg: PipelineConfig,
  epic: Epic,
  checkpoint: StepCheckpoint,
  signal?: AbortSignal,
): Promise<{ ok: boolean; reason_code: string; executed: boolean }> {
  if (checkpoint.data_policy !== 'replay_migration') {
    return { ok: true, reason_code: '', executed: false }
  }
  const migId = String(checkpoint.down_migration_id || '').trim()
  if (!migId) return { ok: false, reason_code: 'DOWN_MIGRATION_MISSING', executed: false }
  const mig: DownMigration | undefined = cfg.downMigrations.find((item) => item.id === migId)
  if (!mig) return { ok: false, reason_code: 'DOWN_MIGRATION_MISSING', executed: false }
  const downRel = insideWorkspace(epic.workspace, mig.down)
  if (!downRel) return { ok: false, reason_code: 'DOWN_SCRIPT_MISSING', executed: false }

  const template = String(cfg.deploy.downCommand || '').trim()
  if (!template) {
    return { ok: true, reason_code: 'DOWN_COMMAND_UNSET', executed: false }
  }
  if (!template.includes('{down}')) {
    return { ok: false, reason_code: 'DOWN_COMMAND_INVALID', executed: false }
  }
  const filled = fillDownPlaceholder(template, downRel)
  const command = safeCommand(filled)
  if (!command) return { ok: false, reason_code: 'DOWN_COMMAND_INVALID', executed: false }
  const decision = authorize('deploy.exec', command, 'orchestrator')
  if (!decision.ok) return { ok: false, reason_code: decision.reason_code, executed: false }
  const out = await runCommand(decision.command, {
    cwd: epic.workspace,
    timeoutMs: cfg.deploy.timeoutMs,
    signal,
    envAllowlist: cfg.deploy.envAllowlist,
  })
  if (out.exit_code !== 0 || out.timed_out) {
    return { ok: false, reason_code: 'DOWN_SCRIPT_FAILED', executed: true }
  }
  return { ok: true, reason_code: '', executed: true }
}

/** 自检 / 外部引用：拼装 down 命令。 */
export function buildDownCommand(template: string, downRel: string): string {
  return safeCommand(fillDownPlaceholder(template, downRel))
}
