/** 部署命令白名单，以及写码阶段对提交类动作的拦截。不改 git/gh 的参数数组调用。 */

import { AsyncLocalStorage } from 'node:async_hooks'

export const POLICY_COMMAND_NOT_ALLOWED = 'POLICY_COMMAND_NOT_ALLOWED'
export const POLICY_WRITE_PHASE_FORBIDDEN = 'POLICY_WRITE_PHASE_FORBIDDEN'
export const FROZEN_READONLY = 'FROZEN_READONLY'

/** 写码阶段禁止的交付动作。第 8/9/10 步自己的动作不在此列。 */
export type DeliveryAction = 'commit' | 'push' | 'pr' | 'deploy'

export type DeliveryDecision =
  | { ok: true }
  | { ok: false; reason_code: typeof POLICY_WRITE_PHASE_FORBIDDEN | typeof FROZEN_READONLY }

const FROZEN_ACTIONS: ReadonlySet<DeliveryAction> = new Set(['commit', 'push', 'deploy'])

const WRITE_PHASE_ACTIONS: ReadonlySet<DeliveryAction> = new Set(['commit', 'push', 'pr', 'deploy'])

/**
 * 只有第 5 步是写码阶段。这一步里的 commit / push / pr / deploy 一律拒绝。
 * 其它步骤放行，避免挡住第 8 步提交、第 9 步开 PR、第 10 步部署。
 */
export function authorizeDelivery(action: DeliveryAction, stepId: string, frozen = false): DeliveryDecision {
  if (frozen && FROZEN_ACTIONS.has(action)) {
    return { ok: false, reason_code: FROZEN_READONLY }
  }
  if (stepId === '5' && WRITE_PHASE_ACTIONS.has(action)) {
    return { ok: false, reason_code: POLICY_WRITE_PHASE_FORBIDDEN }
  }
  return { ok: true }
}

interface DeliveryFrame {
  stepId: string
  frozen?: boolean
  onDeny?: (action: DeliveryAction) => void
}

const deliveryFrame = new AsyncLocalStorage<DeliveryFrame>()

/** 编排器在执行某一步时套上。这一步里的 git/gh/shell 能看到步骤号，步骤结束后自动去掉。 */
export function withDeliveryStep<T>(
  stepId: string,
  fn: () => Promise<T>,
  onDeny?: (action: DeliveryAction) => void,
  frozen = false,
): Promise<T> {
  return deliveryFrame.run({ stepId, frozen, onDeny }, fn)
}

function commandBase(bin: string): string {
  const name = bin.split(/[/\\]/).pop() || bin
  return name.toLowerCase().replace(/\.exe$/, '')
}

function gitSubcommand(args: readonly string[]): string {
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]
    if (token === '--') return ''
    if (
      token === '-C' ||
      token === '-c' ||
      token === '--git-dir' ||
      token === '--work-tree' ||
      token === '--namespace'
    ) {
      i += 1
      continue
    }
    if (token.startsWith('-')) continue
    return token
  }
  return ''
}

function ghCreatesPr(args: readonly string[]): boolean {
  let i = 0
  while (i < args.length && args[i].startsWith('-')) i += 1
  if (args[i] !== 'pr') return false
  i += 1
  while (i < args.length && args[i].startsWith('-')) i += 1
  return args[i] === 'create'
}

/** 只认 argv 里的子命令。git status / gh pr list 不是提交类动作。 */
export function classifyDelivery(bin: string, args: readonly string[]): DeliveryAction | null {
  const base = commandBase(bin)
  if (base === 'git') {
    const sub = gitSubcommand(args)
    if (sub === 'commit' || sub === 'push') return sub
    return null
  }
  if (base === 'gh' && ghCreatesPr(args)) return 'pr'
  return null
}

export function refusalCode(action: DeliveryAction): '' | typeof POLICY_WRITE_PHASE_FORBIDDEN | typeof FROZEN_READONLY {
  const frame = deliveryFrame.getStore()
  if (!frame) return ''
  if (frame.frozen && FROZEN_ACTIONS.has(action)) return FROZEN_READONLY
  if (frame.stepId === '5' && WRITE_PHASE_ACTIONS.has(action)) return POLICY_WRITE_PHASE_FORBIDDEN
  return ''
}

export function notifyDeliveryRefusal(action: DeliveryAction): void {
  deliveryFrame.getStore()?.onDeny?.(action)
}

function refuse(action: DeliveryAction): boolean {
  const code = refusalCode(action)
  if (!code) return false
  notifyDeliveryRefusal(action)
  return true
}

/** 第 5 步里的 git commit/push、gh pr create 在拉起进程前拒绝。其它步骤不拦。 */
export function refuseArgvDelivery(bin: string, args: readonly string[]): boolean {
  const action = classifyDelivery(bin, args)
  if (!action) return false
  return refuse(action)
}

/** 部署走 shell。第 5 步里的 shell 一律视为直调部署，不解析命令文本。 */
export function refuseShellDelivery(): boolean {
  return refuse('deploy')
}

/** 单条命令：拒绝串联、管道、替换与重定向。验证命令与部署命令共用。 */
export function safeCommand(command: string): string {
  const cmd = String(command || '').trim()
  if (!cmd) return ''
  if (cmd.length > 300) return ''
  if (/[;&|`<>\n\r]/.test(cmd)) return ''
  if (cmd.includes('$(')) return ''
  return cmd
}

/** 空串保持空串；非法非空命令返回 null，由配置层清空并记警告。 */
export function acceptDeployCommand(raw: string): string | null {
  const trimmed = String(raw || '').trim()
  if (!trimmed) return ''
  const command = safeCommand(trimmed)
  return command || null
}

/**
 * 子进程能找到解释器所需的最小环境。
 * 密钥、网关令牌不在此列；需要额外变量时由 deploy.envAllowlist 显式追加。
 */
const BASELINE_ENV = [
  'PATH',
  'Path',
  'PATHEXT',
  'SystemRoot',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'ComSpec',
  'SystemDrive',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'TEMP',
  'TMP',
  'APPDATA',
  'LOCALAPPDATA',
  'USERNAME',
  'LANG',
  'LC_ALL',
] as const

export function pickEnv(
  source: NodeJS.ProcessEnv,
  allow: readonly string[],
): NodeJS.ProcessEnv {
  const names = new Set<string>(BASELINE_ENV)
  for (const name of allow) {
    if (typeof name === 'string' && name) names.add(name)
  }
  const out: NodeJS.ProcessEnv = {}
  for (const name of names) {
    const value = source[name]
    if (value !== undefined) out[name] = value
  }
  return out
}

export type PolicyDecision =
  | { ok: true; command: string }
  | { ok: false; reason_code: typeof POLICY_COMMAND_NOT_ALLOWED }

/** 部署执行前的确定性检查。角色目前只接受编排器，避免旁路调用。 */
export function authorize(
  action: string,
  target: string,
  actorRole: string,
): PolicyDecision {
  if (action !== 'deploy.exec' || actorRole !== 'orchestrator') {
    return { ok: false, reason_code: POLICY_COMMAND_NOT_ALLOWED }
  }
  const command = safeCommand(target)
  if (!command) return { ok: false, reason_code: POLICY_COMMAND_NOT_ALLOWED }
  return { ok: true, command }
}
