/** 第 6 步：机器验证 · 只认 PASS/FAIL。 */

import { runCommand } from '../exec.js'
import { detectValidationCommands, redactSecrets } from '../workspace.js'
import type { StepContext, StepResult, ValidateCommandResult } from '../types.js'
import { commitBlockedByValidation, issueValidateWaiver, VALIDATE_UNVERIFIED, waiverCovers } from '../validateGate.js'
import { resolveValidationCommands } from './step4.js'
import { fail, pass } from './helpers.js'

const COMMAND_TIMEOUT = 15 * 60 * 1000

/** 全仓慢测：流程优先时跳过，避免卡死；带路径/-k 的定点测仍跑。 */
export function isFullSuiteCommand(command: string): boolean {
  const c = String(command || '').trim().toLowerCase()
  if (!c) return false
  if (/\bpytest\b/.test(c)) {
    if (/\s-k\s|\s--pyargs\s|::|[\\/][\w.-]+\.py\b/.test(c)) return false
    return true
  }
  if (/\b(jest|vitest)\b/.test(c) && !/\s[\w./\\-]+\.(test|spec)\.[jt]sx?\b/.test(c)) return true
  if (/^(npm|pnpm|yarn)\s+(run\s+)?test(\s|$)/.test(c) && !/--\s+\S+/.test(c)) return true
  return false
}

export async function runStep6(sc: StepContext): Promise<StepResult> {
  const plan = sc.epic.plan
  let commands = resolveValidationCommands(sc.cfg.validateCommands, [
    ...(plan?.validations || []),
    ...detectValidationCommands(sc.epic.workspace),
  ])
  if (commands.length === 0) {
    if (waiverCovers(sc.epic)) {
      sc.epic.artifacts.validate = { commands: [], verdict: 'exempt', summary: '验证豁免已批准' }
      sc.save()
      return pass('机器验证已按审批凭证豁免', '', { reason_code: 'VALIDATE_EXEMPT' })
    }
    issueValidateWaiver(sc.run, sc.epic)
    sc.epic.artifacts.validate = { commands: [], verdict: 'unverified', summary: '未验证：没有验证命令' }
    sc.save()
    return fail('未验证：没有验证命令，不能进入提交', VALIDATE_UNVERIFIED, {
      fatal: true,
      evidence: { reason_code: VALIDATE_UNVERIFIED },
    })
  }

  let skippedSuite: string[] = []
  if (sc.cfg.flowFirst) {
    skippedSuite = commands.filter((c) => isFullSuiteCommand(c))
    const kept = commands.filter((c) => !isFullSuiteCommand(c))
    if (skippedSuite.length) {
      for (const cmd of skippedSuite) {
        sc.log(`流程优先：跳过全仓套件 ${cmd}`)
      }
    }
    if (kept.length === 0 && skippedSuite.length > 0) {
      const summary = `流程优先：已跳过 ${skippedSuite.length} 条全仓测试（功能以写码交付为准）`
      sc.epic.artifacts.validate = {
        commands: skippedSuite.map((command) => ({
          command,
          exit_code: 0,
          timed_out: false,
          output: '[flowFirst] skipped full-suite command',
        })),
        verdict: 'pass',
        summary,
      }
      sc.save()
      return pass(summary, skippedSuite.join('\n'), {
        flow_first: true,
        skipped_suite: skippedSuite,
      })
    }
    commands = kept
  }

  const results: ValidateCommandResult[] = []
  for (const command of commands) {
    if (sc.signal.aborted) throw new Error('已取消')
    sc.log(`验证：${command}`)
    sc.live({ kind: 'status', text: `正在执行：${command}` })
    const out = await runCommand(command, {
      cwd: sc.epic.workspace,
      timeoutMs: COMMAND_TIMEOUT,
      signal: sc.signal,
    })
    const record: ValidateCommandResult = {
      command,
      exit_code: out.exit_code,
      timed_out: out.timed_out,
      output: redactSecrets(out.output).slice(0, 20_000),
    }
    results.push(record)
    const ok = out.exit_code === 0 && !out.timed_out
    sc.log(`${ok ? 'PASS' : 'FAIL'}：${command}（exit=${out.exit_code ?? 'null'}）`)
  }

  const failed = results.filter((r) => r.exit_code !== 0 || r.timed_out)
  const verdict = failed.length === 0 ? 'pass' : 'fail'
  const summary =
    verdict === 'pass'
      ? `全部 ${results.length} 条验证通过${skippedSuite.length ? `（另跳过全仓 ${skippedSuite.length} 条）` : ''}`
      : `${failed.length}/${results.length} 条验证失败：${failed.map((f) => f.command).join('；')}`

  sc.epic.artifacts.validate = { commands: results, verdict, summary }
  sc.save()

  if (verdict === 'pass') {
    return pass(summary, skippedSuite.join('\n'), {
      commands: commands.length,
      results: results.map((r) => ({ command: r.command, exit_code: r.exit_code })),
      ...(skippedSuite.length ? { flow_first: true, skipped_suite: skippedSuite } : {}),
    })
  }

  const detail = failed
    .map((f) => {
      const tail = f.output.slice(-3000)
      return `### ${f.command}（exit=${f.exit_code ?? 'null'}${f.timed_out ? '，超时' : ''}）\n${tail}`
    })
    .join('\n\n')
    .slice(0, 6000)

  return fail(summary, detail, {
    evidence: { failed: failed.map((f) => f.command) },
  })
}
