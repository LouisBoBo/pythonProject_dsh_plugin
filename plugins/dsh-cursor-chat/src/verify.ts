/**
 * 编译验证闭环：Cursor 改完后在沙箱里自动跑 build / typecheck / test，
 * 失败则把错误日志喂回 Cursor 续修一轮（最多两轮，避免死循环）。
 *
 * 仅在沙箱 cwd 执行，不碰真实工程。超时保护 120s/命令，用 spawn + SIGKILL 兜底
 * （spawnSync 即使带 timeout 也是同步阻塞整个 Node 进程，会卡住其他 job）。
 */
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import type { ProjectStack } from './detect.js'
import { sandboxSafeEnv } from './sandboxEnv.js'

export type ParsedError = {
  file: string
  line: number
  col?: number
  code?: string
  message: string
}

export type VerifyResult = {
  ok: boolean
  /** 执行过的命令（按顺序） */
  commands: Array<{ cmd: string; ok: boolean; exit: number; output: string; durationMs: number }>
  /** 总计耗时 ms */
  totalMs: number
  /** 首个失败命令的精简日志（给 Cursor 续修用，≤ 4000 字） */
  firstFailureSummary: string
  /** 结构化错误列表（从 output 中解析，tsc/go/pytest/jest 格式） */
  parsedErrors: ParsedError[]
  /** 失败命令类型：build / typecheck / test / '' */
  failureKind: 'build' | 'typecheck' | 'test' | ''
}

export type VerifyKind = 'build' | 'typecheck' | 'test'

export type VerifyProgress = {
  kind: VerifyKind
  cmd: string
  elapsedMs: number
  phase: 'start' | 'tick' | 'done'
  ok?: boolean
  exit?: number
}

export type VerifyOptions = {
  onProgress?: (p: VerifyProgress) => void
  isCancel?: () => boolean
  /** 跳过指定阶段（超时自愈时跳过二次全量 test，避免再卡 120s） */
  skipKinds?: VerifyKind[]
}

/** 单命令超时；超时 exit=124，供上层判定「卡死类失败」 */
export const VERIFY_CMD_TIMEOUT_MS = 120_000
const CMD_TIMEOUT_MS = VERIFY_CMD_TIMEOUT_MS
const MAX_OUTPUT_LEN = 8_000   // 单条命令输出上限
const SUMMARY_MAX = 4_000      // 给 Cursor 的错误摘要上限
const PROGRESS_TICK_MS = 15_000

/** 是否因单命令超时被 SIGKILL（不是断言失败） */
export function isVerifyTimeout(vr: VerifyResult): boolean {
  const failed = vr.commands.find((c) => !c.ok)
  if (!failed) return false
  if (failed.exit === 124) return true
  return /\[timeout\s+\d+ms/i.test(failed.output || '')
}

/**
 * 删改主导：有删除、改动面小（删文件 + 少量菜单/路由/文档清理）。
 * 条件宁窄勿宽：改动过多时仍走全量验证，避免大重构误跳过。
 */
export function isDeleteHeavyDiff(changed: string[], deleted: string[]): boolean {
  const d = (deleted || []).map((x) => String(x || '').trim()).filter(Boolean).length
  const c = (changed || []).map((x) => String(x || '').trim()).filter(Boolean).length
  if (d < 1) return false
  if (c > 16) return false
  return c <= d + 8
}

/**
 * 轻量验证策略：删除类诉求或删改主导时跳过全量 test，只跑 build/typecheck。
 * 避免「删几个文件」被 120s pytest + 超时扩修拖死。
 */
export function decideLightVerify(input: {
  requirement: string
  changed: string[]
  deleted: string[]
  isDeleteIntent?: boolean
}): { skipKinds: VerifyKind[]; reason: string; light: boolean } {
  const deleteIntent = Boolean(input.isDeleteIntent)
  const heavy = isDeleteHeavyDiff(input.changed, input.deleted)
  const changedN = (input.changed || []).filter(Boolean).length
  if (deleteIntent && changedN <= 20) {
    return {
      light: true,
      skipKinds: ['test'],
      reason: '删除类诉求：跳过全量测试，仅 build/typecheck',
    }
  }
  if (heavy) {
    return {
      light: true,
      skipKinds: ['test'],
      reason: '删改主导且改动面小：跳过全量测试，仅 build/typecheck',
    }
  }
  // 跑通期：小改动同样跳过全仓慢测（仍跑 build/typecheck）
  const deletedN = (input.deleted || []).filter(Boolean).length
  if (changedN + deletedN > 0 && changedN + deletedN <= 12) {
    return {
      light: true,
      skipKinds: ['test'],
      reason: '小改动：跳过全量测试，仅 build/typecheck',
    }
  }
  return { light: false, skipKinds: [], reason: '' }
}

/**
 * 命令安全校验：禁止 shell 元字符（; | & && || $() `），
 * 只允许字母/数字/常见包管理器字符（npx/npm/pip/mvn/go/cargo/make/./脚本 等）。
 * 风险：shell: true 下如果未来 detect.ts 产出恶意命令会被执行。
 */
const ALLOW_CMD = /^[a-zA-Z0-9_.\-/@:=, \[\]()]+$/
export function isSafeCmd(cmd: string): boolean {
  const trimmed = cmd.trim()
  if (!trimmed) return false
  if (trimmed.length > 200) return false // 过长命令可疑
  if (!ALLOW_CMD.test(trimmed)) return false
  // 二次兜底：显式禁止 shell 元字符
  if (/[;|&!${}`\\]/.test(trimmed)) return false
  return true
}

/** 在指定 cwd 跑一条 shell 命令，异步非阻塞，超时后 SIGKILL 兜底 */
function runOne(
  cmd: string,
  cwd: string,
  opts?: {
    kind?: VerifyKind
    onProgress?: (p: VerifyProgress) => void
    isCancel?: () => boolean
  },
): Promise<{ ok: boolean; exit: number; output: string; durationMs: number }> {
  return new Promise((resolve) => {
    const start = Date.now()
    let child: ChildProcess | null = null
    let settled = false
    const kind = opts?.kind || 'test'
    const finish = (result: { ok: boolean; exit: number; output: string; durationMs: number }) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearInterval(tickTimer)
      clearInterval(cancelTimer)
      opts?.onProgress?.({
        kind,
        cmd,
        elapsedMs: result.durationMs,
        phase: 'done',
        ok: result.ok,
        exit: result.exit,
      })
      resolve(result)
    }

    opts?.onProgress?.({ kind, cmd, elapsedMs: 0, phase: 'start' })

    // 超时兜底：SIGKILL 确保子进程不变成孤儿
    const timer = setTimeout(() => {
      if (child && !child.killed) {
        try { child.kill('SIGKILL') } catch { /* 已退出或无法 kill，忽略 */ }
      }
      finish({
        ok: false,
        exit: 124,
        output: `[timeout ${CMD_TIMEOUT_MS}ms — 已 SIGKILL]`,
        durationMs: Date.now() - start,
      })
    }, CMD_TIMEOUT_MS)

    const tickTimer = setInterval(() => {
      opts?.onProgress?.({ kind, cmd, elapsedMs: Date.now() - start, phase: 'tick' })
    }, PROGRESS_TICK_MS)

    const cancelTimer = setInterval(() => {
      if (!opts?.isCancel?.()) return
      if (child && !child.killed) {
        try { child.kill('SIGKILL') } catch { /* ignore */ }
      }
      finish({
        ok: false,
        exit: 130,
        output: '[cancelled — 用户或看门狗中止验证]',
        durationMs: Date.now() - start,
      })
    }, 1_000)

    try {
      child = spawn(cmd, [], {
        cwd,
        shell: true,
        env: sandboxSafeEnv({ CI: '1', NODE_ENV: 'test', npm_config_yes: 'true' }),
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (err: unknown) {
      const durationMs = Date.now() - start
      const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err)
      finish({ ok: false, exit: 1, output: msg, durationMs })
      return
    }

    let stdout = ''
    let stderr = ''
    const maxBufferBytes = 1024 * 1024 * 16 // 16MB

    child.stdout?.on('data', (d: Buffer) => { stdout += d.toString(); if (stdout.length > maxBufferBytes) stdout = stdout.slice(-maxBufferBytes) })
    child.stderr?.on('data', (d: Buffer) => { stderr += d.toString(); if (stderr.length > maxBufferBytes) stderr = stderr.slice(-maxBufferBytes) })

    child.on('error', (err) => {
      finish({ ok: false, exit: 1, output: `spawn error: ${err.message}`, durationMs: Date.now() - start })
    })

    child.on('close', (code) => {
      const durationMs = Date.now() - start
      const exit = code ?? 1
      const combined = [stdout, stderr].join('\n')
      const output = combined.length > MAX_OUTPUT_LEN
        ? combined.slice(0, MAX_OUTPUT_LEN) + `\n…[truncated ${combined.length - MAX_OUTPUT_LEN} chars]`
        : combined
      finish({ ok: exit === 0, exit, output, durationMs })
    })
  })
}

/** 主入口：按 build → typecheck → test 顺序跑，第一条失败即停（async 非阻塞） */
export async function verifyInSandbox(
  cwd: string,
  ps: ProjectStack,
  opts: VerifyOptions = {},
): Promise<VerifyResult> {
  const start = Date.now()
  const commands: VerifyResult['commands'] = []
  const skip = new Set(opts.skipKinds || [])

  const runList: Array<{ kind: VerifyKind; cmds: string[] }> = [
    { kind: 'build', cmds: ps.buildCmds },
    { kind: 'typecheck', cmds: ps.typecheckCmds },
    { kind: 'test', cmds: ps.testCmds },
  ]

  let firstFailure: VerifyResult['commands'][number] | null = null
  let failureKind: VerifyResult['failureKind'] = ''

  for (const { kind, cmds } of runList) {
    if (skip.has(kind)) continue
    for (const cmd of cmds) {
      if (opts.isCancel?.()) {
        commands.push({
          cmd,
          ok: false,
          exit: 130,
          output: '[cancelled — 用户或看门狗中止验证]',
          durationMs: 0,
        })
        return buildResult(false, commands, Date.now() - start, commands[commands.length - 1], kind)
      }
      if (!isSafeCmd(cmd)) {
        // 跳过不安全命令，继续下一个
        commands.push({ cmd, ok: false, exit: 1, output: `[blocked] 命令安全校验未通过：${cmd.slice(0, 80)}`, durationMs: 0 })
        if (!firstFailure) {
          firstFailure = commands[commands.length - 1]
          failureKind = kind
        }
        return buildResult(false, commands, Date.now() - start, firstFailure, failureKind)
      }
      const r = await runOne(cmd, cwd, {
        kind,
        onProgress: opts.onProgress,
        isCancel: opts.isCancel,
      })
      commands.push({ cmd, ...r })
      if (!r.ok) {
        if (!firstFailure) {
          firstFailure = commands[commands.length - 1]
          failureKind = kind
        }
        // 第一条失败即停：build 没过就不跑 test
        return buildResult(false, commands, Date.now() - start, firstFailure, failureKind)
      }
    }
  }

  return buildResult(true, commands, Date.now() - start, null, '')
}

function buildResult(
  ok: boolean,
  commands: VerifyResult['commands'],
  totalMs: number,
  firstFailure: VerifyResult['commands'][number] | null,
  failureKind: VerifyResult['failureKind'],
): VerifyResult {
  let summary = ''
  let parsedErrors: ParsedError[] = []
  if (!ok && firstFailure) {
    // 解析结构化错误列表（优先给 Cursor 用）
    parsedErrors = parseErrorsFromOutput(firstFailure.output)

    // 精简：取最后 3500 字符（错误通常在末尾）+ 命令行 + exit code
    const tail = firstFailure.output.length > SUMMARY_MAX
      ? firstFailure.output.slice(-SUMMARY_MAX)
      : firstFailure.output
    summary =
      `[verify 失败] kind=${failureKind} cmd=${firstFailure.cmd}\n` +
      `exit=${firstFailure.exit} duration=${firstFailure.durationMs}ms\n` +
      `---\n${tail}`
  }
  return { ok, commands, totalMs, firstFailureSummary: summary, parsedErrors, failureKind }
}

/**
 * 从命令输出中解析结构化错误，支持：
 *   - tsc:   src/x.ts(42,10): error TS2345: 不能将类型...
 *   - go:    src/main.go:42: undefined: Foo
 *   - py:    src/m.py:15:  [pytest] FAILED 或 SyntaxError: name 'x' is not defined
 *   - jest:  FAIL src/my.test.ts  ✕ should do xxx
 * 同一行可能匹配多个 pattern，取第一个命中的。
 */
export function parseErrorsFromOutput(output: string): ParsedError[] {
  const errs: ParsedError[] = []
  if (!output) return errs
  const lines = output.split('\n')
  const seen = new Set<string>()

  for (const line of lines) {
    let m: RegExpMatchArray | null

    // tsc: src/x.ts(42,10): error TS2345: 不能将类型 'string' 分配给 'number'
    m = line.match(/^([^\s(]+\.\w+)\((\d+)(?:,(\d+))?\):\s*(error|warning)\s+(\w+):\s*(.+)$/)
    if (m) {
      const key = `${m[1]}:${m[2]}:${m[5]}`
      if (!seen.has(key)) { seen.add(key); errs.push({ file: m[1], line: Number(m[2]), col: m[3] ? Number(m[3]) : undefined, code: m[5], message: m[6]!.trim() }) }
      continue
    }

    // go: src/main.go:42:10: undefined: Foo  或  src/main.go:42: 语法错误
    m = line.match(/^([^\s:]+\.\w+):(\d+)(?::(\d+))?:\s*(.+)$/)
    if (m && /error|undefined|cannot|not enough|missing|expected|invalid|panic/.test(m[4] || '')) {
      const key = `${m[1]}:${m[2]}:${m[4]?.slice(0, 30)}`
      if (!seen.has(key)) { seen.add(key); errs.push({ file: m[1], line: Number(m[2]), col: m[3] ? Number(m[3]) : undefined, message: m[4]!.trim() }) }
      continue
    }

    // python traceback 最后一行：File "src/m.py", line 15, in <module>
    m = line.match(/^[A-Z]\w+Error:\s*(.+)$/)
    if (m) {
      // 往前找最近一行 File "xxx", line N
      const idx = lines.indexOf(line)
      let pyFile = '', pyLine = 0
      for (let i = Math.max(0, idx - 8); i < idx; i++) {
        const fm = lines[i].match(/File\s+["']([^"']+)["'],\s+line\s+(\d+)/)
        if (fm) { pyFile = fm[1]; pyLine = Number(fm[2]) }
      }
      if (pyFile && pyLine) {
        const key = `${pyFile}:${pyLine}:${m[1]?.slice(0, 30)}`
        if (!seen.has(key)) { seen.add(key); errs.push({ file: pyFile, line: pyLine, message: m[1]!.trim() }) }
      }
      continue
    }

    // pytest/vitest FAIL 行
    m = line.match(/^FAIL\s+([^\s]+\.\w+)/)
    if (m) {
      const key = `fail:${m[1]}`
      if (!seen.has(key)) { seen.add(key); errs.push({ file: m[1], line: 0, message: '测试失败（详情见上方日志）' }) }
      continue
    }

    // jest/vitest ✕ 行：  ✕ should work (2ms)
    m = line.match(/✕\s+(.+?)\s*\(/)
    if (m) {
      const key = `fail:${m[1]}`
      if (!seen.has(key)) { seen.add(key); errs.push({ file: '<test>', line: 0, message: `测试失败: ${m[1]?.trim()}` }) }
      continue
    }
  }

  return errs.slice(0, 20) // 最多 20 条，避免过长
}

/** 构建给 Cursor 续修用的追加 prompt（失败时喂回去） */
export function buildVerifyHints(verify: VerifyResult): string {
  if (verify.ok) return ''
  const cmds = verify.commands.map((c) => `${c.ok ? '✅' : '❌'} ${c.cmd} (exit=${c.exit}, ${c.durationMs}ms)`).join('\n')

  if (isVerifyTimeout(verify)) {
    return (
      `\n【编译/测试验证超时（不是断言失败）】\n` +
      `单命令已超过 ${Math.round(CMD_TIMEOUT_MS / 1000)}s 被中止，避免流水线卡死。\n` +
      `本轮命令：\n${cmds}\n` +
      `\n【硬性要求】\n` +
      `1. 禁止再跑全仓慢测空等；不要再次执行整包 pytest/jest 全量。\n` +
      `2. 优先修拖慢根因（如每个用例重复灌种子、连真实文件库）。\n` +
      `3. 只对本次改动相关文件做最小自检；说明如何人工抽测即可。\n` +
      `\n【原始日志】\n${verify.firstFailureSummary}\n`
    )
  }

  // 结构化错误优先——让 Cursor 直接知道哪个文件哪一行错了
  let structuredBlock = ''
  if (verify.parsedErrors.length) {
    const grouped = new Map<string, ParsedError[]>()
    for (const e of verify.parsedErrors) {
      const arr = grouped.get(e.file) || []
      arr.push(e)
      grouped.set(e.file, arr)
    }
    structuredBlock = `\n【结构化错误（优先看这个）】\n`
    for (const [file, errs] of grouped) {
      structuredBlock += `\n${file}:\n`
      for (const e of errs) {
        const loc = e.line > 0 ? `  L${e.line}${e.col ? `:${e.col}` : ''}` : '  L?'
        const code = e.code ? ` [${e.code}]` : ''
        structuredBlock += `${loc}${code} ${e.message}\n`
      }
    }
    if (verify.parsedErrors.length > 15) {
      structuredBlock += `\n…共解析 ${verify.parsedErrors.length} 条错误，以上是前 15 条\n`
    }
  }

  const rawBlock = verify.parsedErrors.length
    ? `\n【原始日志（仅供参考，以结构化错误为准）】\n${verify.firstFailureSummary}`
    : `\n【原始日志】\n${verify.firstFailureSummary}`

  return (
    `\n【编译/测试验证失败，请在现有改动上续修一轮】\n` +
    `本轮已自动跑以下命令（沙箱 cwd）：\n${cmds}\n` +
    structuredBlock +
    rawBlock +
    `\n\n请按结构化错误定位根因、精准修代码。修完后我会再跑一次验证。\n`
  )
}

/** 跳过验证的原因（环境变量或项目无可用命令） */
export function shouldSkipVerify(ps: ProjectStack): string {
  const raw = String(process.env.CURSOR_CHAT_SKIP_VERIFY || '').trim().toLowerCase()
  if (raw === '1' || raw === 'true' || raw === 'off' || raw === 'no') {
    return 'CURSOR_CHAT_SKIP_VERIFY=1'
  }
  const hasCmd = ps.buildCmds.length || ps.typecheckCmds.length || ps.testCmds.length
  if (!hasCmd) return `无可验证命令（stack=${ps.stack}）`
  return ''
}
