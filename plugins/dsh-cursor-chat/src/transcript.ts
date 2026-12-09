/**
 * Cursor 对话时间线：thinking / tool / assistant / user 交错，逼近 IDE 对话观感。
 * 只加厚过程内容字段；不改变主流程与输出通道。
 */

export type TranscriptKind = 'thinking' | 'assistant' | 'tool' | 'status' | 'user'

export type TranscriptItem = {
  id: string
  kind: TranscriptKind
  at: string
  text?: string
  name?: string
  /** 主路径（文件）；不含 pattern/command */
  path?: string
  /** Grep/Glob 等模式 */
  pattern?: string
  /** Shell 命令 */
  command?: string
  tool_status?: string
  call_id?: string
  /** 写码片断，或 Todo/结果短摘要（进度卡，限长） */
  snippet?: string
  /** 仍在流式追加 */
  streaming?: boolean
  thinking_duration_ms?: number
}

const MAX_ITEMS = 240
const MAX_TEXT = 120_000

let seq = 0

export function newTranscriptId(prefix: string): string {
  seq += 1
  return `${prefix}-${Date.now().toString(36)}-${seq}`
}

export function clampText(text: string, max = MAX_TEXT): string {
  const t = String(text || '')
  if (t.length <= max) return t
  return t.slice(0, max) + '\n\n…[已截断]'
}

export function trimTranscript(items: TranscriptItem[]): TranscriptItem[] {
  if (items.length <= MAX_ITEMS) return items
  return items.slice(-MAX_ITEMS)
}

/** 仅文件路径类字段（禁止把 pattern 填进 path） */
export function toolPathFromArgs(args: unknown): string {
  if (!args || typeof args !== 'object') return ''
  const a = args as Record<string, unknown>
  return String(a.path || a.file_path || a.filePath || a.target || a.target_file || '').trim()
}

export function toolPatternFromArgs(args: unknown): string {
  if (!args || typeof args !== 'object') return ''
  const a = args as Record<string, unknown>
  return String(a.pattern || a.glob || a.glob_pattern || a.globPattern || a.query || '').trim()
}

export function toolCommandFromArgs(args: unknown): string {
  if (!args || typeof args !== 'object') return ''
  const a = args as Record<string, unknown>
  const cmd = String(a.command || a.cmd || a.shell_command || '').trim()
  if (!cmd) return ''
  if (looksSensitivePathOrText('', cmd)) return '[已隐藏敏感命令]'
  return cmd.length > 240 ? cmd.slice(0, 237) + '…' : cmd
}

const SNIPPET_MAX_LINES = 8
const SNIPPET_MAX_CHARS = 480
const RESULT_MAX_CHARS = 360

function looksSensitivePathOrText(path: string, text: string): boolean {
  if (/\.env|\.pem|\.key$|credentials|id_rsa|secrets?\//i.test(path)) return true
  if (/-----BEGIN |api[_-]?key\s*[:=]|password\s*[:=]|secret\s*[:=]/i.test(text)) return true
  if (/\b(bearer|authorization)\s*[:=]?\s+\S+/i.test(text)) return true
  if (/\bsk-[a-zA-Z0-9]{8,}/.test(text)) return true
  if (/\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}/.test(text)) return true
  if (/\bAKIA[0-9A-Z]{16}\b/.test(text)) return true
  if (/\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/.test(text)) return true
  if (/\bxox[baprs]-/i.test(text)) return true
  return false
}

function clampSnippet(raw: string): string {
  const lines = String(raw || '')
    .replace(/\r\n/g, '\n')
    .split('\n')
  const cut = lines.slice(0, SNIPPET_MAX_LINES)
  let out = cut.join('\n').trimEnd()
  if (lines.length > SNIPPET_MAX_LINES) out += '\n…'
  if (out.length > SNIPPET_MAX_CHARS) out = out.slice(0, SNIPPET_MAX_CHARS - 1) + '…'
  return out
}

function clampResultPreview(raw: string): string {
  let out = String(raw || '')
    .replace(/\r\n/g, '\n')
    .trim()
  if (!out) return ''
  const lines = out.split('\n')
  if (lines.length > SNIPPET_MAX_LINES) {
    out = lines.slice(0, SNIPPET_MAX_LINES).join('\n') + '\n…'
  }
  if (out.length > RESULT_MAX_CHARS) out = out.slice(0, RESULT_MAX_CHARS - 1) + '…'
  return out
}

function textFromUnknown(v: unknown, depth = 0): string {
  if (v == null || depth > 4) return ''
  if (typeof v === 'string') return v
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  if (Array.isArray(v)) {
    return v
      .slice(0, 20)
      .map((x) => textFromUnknown(x, depth + 1))
      .filter(Boolean)
      .join('\n')
  }
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>
    for (const k of ['content', 'text', 'output', 'stdout', 'stderr', 'result', 'message', 'data']) {
      const inner = textFromUnknown(o[k], depth + 1)
      if (inner.trim()) return inner
    }
  }
  return ''
}

/**
 * 从 Write / StrReplace 等工具参数抽出短代码片断，供进度卡增强真实感。
 * 非写码类工具（read/grep/shell）不抽，避免噪音。
 */
export function toolSnippetFromArgs(args: unknown, toolName?: string, pathHint?: string): string | undefined {
  if (!args || typeof args !== 'object') return undefined
  const a = args as Record<string, unknown>
  const n = String(toolName || '').toLowerCase()
  const path = String(pathHint || toolPathFromArgs(args) || '')
  const writeish =
    /write|edit|strreplace|search_replace|apply_patch|patch|replace/.test(n) ||
    typeof a.new_string === 'string' ||
    typeof a.contents === 'string' ||
    typeof a.content === 'string' ||
    typeof a.new_text === 'string'
  if (!writeish) return undefined

  let body = ''
  let asDiffPlus = false
  if (typeof a.new_string === 'string' && a.new_string.trim()) {
    body = a.new_string
    asDiffPlus = typeof a.old_string === 'string'
  } else if (typeof a.contents === 'string' && a.contents.trim()) {
    body = a.contents
  } else if (typeof a.content === 'string' && a.content.trim()) {
    body = a.content
  } else if (typeof a.new_text === 'string' && a.new_text.trim()) {
    body = a.new_text
  } else if (typeof a.code === 'string' && a.code.trim()) {
    body = a.code
  } else if (typeof a.patch === 'string' && a.patch.trim()) {
    return clampSnippet(a.patch)
  }
  if (!body.trim()) return undefined
  if (looksSensitivePathOrText(path, body)) return undefined

  if (asDiffPlus) {
    const lined = body
      .replace(/\r\n/g, '\n')
      .split('\n')
      .slice(0, SNIPPET_MAX_LINES)
      .map((l) => '+ ' + l)
      .join('\n')
    const more = body.split('\n').length > SNIPPET_MAX_LINES
    let out = lined + (more ? '\n…' : '')
    if (out.length > SNIPPET_MAX_CHARS) out = out.slice(0, SNIPPET_MAX_CHARS - 1) + '…'
    return out
  }
  return clampSnippet(body)
}

/** TodoWrite：进度清单短摘要 */
export function toolTodoSnippetFromArgs(args: unknown, toolName?: string): string | undefined {
  if (!args || typeof args !== 'object') return undefined
  const n = String(toolName || '').toLowerCase()
  const todos = (args as { todos?: unknown }).todos
  if (!Array.isArray(todos) || !todos.length) return undefined
  if (n && !/todo/.test(n)) return undefined
  const lines: string[] = []
  for (const raw of todos.slice(0, 8)) {
    if (!raw || typeof raw !== 'object') continue
    const t = raw as Record<string, unknown>
    const st = String(t.status || '').toLowerCase()
    const mark =
      st === 'completed' || st === 'done'
        ? '[x]'
        : st === 'in_progress' || st === 'running'
          ? '[~]'
          : '[ ]'
    const title = String(t.content || t.title || t.id || '').trim()
    if (!title) continue
    lines.push(`${mark} ${title}`)
  }
  if (!lines.length) return undefined
  if (todos.length > 8) lines.push('…')
  return lines.join('\n')
}

/**
 * Read / Grep / Shell 完成态结果短摘要（限长；敏感内容跳过）。
 */
export function toolResultPreview(
  result: unknown,
  toolName?: string,
  pathHint?: string,
): string | undefined {
  const n = String(toolName || '').toLowerCase()
  if (!/read|grep|rg|search|shell|bash|terminal|exec/.test(n)) return undefined

  const path = String(pathHint || '')
  const text = clampResultPreview(textFromUnknown(result))
  if (!text) return undefined
  if (looksSensitivePathOrText(path, text)) return undefined
  return text
}

export function isShellToolName(name?: string): boolean {
  const n = String(name || '').toLowerCase()
  return n === 'shell' || n === 'bash' || n === 'terminal' || n === 'exec' || n.indexOf('shell') >= 0
}

export function isAskUserToolName(name?: string): boolean {
  const n = String(name || '').toLowerCase()
  return /ask_user_choice|ask_user_question|askquestion|ask_user/.test(n)
}

/** 只认权威字段（exitCode / status / success），禁止扫输出正文猜失败。 */
function readExitCode(result: unknown, depth = 0): number | null {
  if (result == null || depth > 4) return null
  if (typeof result === 'number' && Number.isFinite(result)) return result
  if (typeof result !== 'object') return null
  const o = result as Record<string, unknown>
  for (const k of ['exitCode', 'exit_code', 'code', 'statusCode', 'status_code']) {
    const v = o[k]
    if (typeof v === 'number' && Number.isFinite(v)) return v
    if (typeof v === 'string' && /^-?\d+$/.test(v.trim())) return Number(v.trim())
  }
  for (const k of ['result', 'output', 'data', 'payload']) {
    const inner = readExitCode(o[k], depth + 1)
    if (inner != null) return inner
  }
  return null
}

function resultExplicitFailed(result: unknown): boolean {
  if (!result || typeof result !== 'object') return false
  const o = result as Record<string, unknown>
  if (o.success === false || o.ok === false) return true
  if (o.is_error === true || o.isError === true) return true
  return false
}

/** 失败根因短句：优先 stderr / message / 退出码，仍不扫整段正文做控制判断。 */
export function shellFailureReasonFromResult(result: unknown): string | undefined {
  if (result == null) return undefined
  if (typeof result === 'object') {
    const o = result as Record<string, unknown>
    const stderr = textFromUnknown(o.stderr)
    if (stderr.trim()) return clampResultPreview(stderr)
    const msg = textFromUnknown(o.message || o.error || o.detail)
    if (msg.trim()) return clampResultPreview(msg)
  }
  const exit = readExitCode(result)
  if (exit != null && exit !== 0) return `exit ${exit}`
  const text = clampResultPreview(textFromUnknown(result))
  return text || undefined
}

/**
 * Shell/终端工具的展示态。
 * - status=error → failed
 * - 有 exitCode≠0 → failed（即便 SDK 标 completed）
 * - 其它保持 running / completed
 */
export function inferShellToolOutcome(opts: {
  toolName?: string
  status?: string
  result?: unknown
  hasCommand?: boolean
}): { status: string; failureReason?: string } {
  const raw = String(opts.status || '').trim().toLowerCase()
  const shellish = isShellToolName(opts.toolName) || Boolean(opts.hasCommand)
  if (raw === 'error' || raw === 'failed' || raw === 'cancelled' || raw === 'canceled') {
    return {
      status: 'failed',
      failureReason: shellFailureReasonFromResult(opts.result) || '执行失败',
    }
  }
  if (raw === 'running' || raw === 'in_progress') {
    return { status: 'running' }
  }
  if (!shellish) {
    if (raw === 'completed' || raw === 'done' || raw === 'success') return { status: 'completed' }
    return { status: raw || 'running' }
  }
  const exit = readExitCode(opts.result)
  if (exit != null && exit !== 0) {
    return {
      status: 'failed',
      failureReason: shellFailureReasonFromResult(opts.result) || `exit ${exit}`,
    }
  }
  if (resultExplicitFailed(opts.result)) {
    return {
      status: 'failed',
      failureReason: shellFailureReasonFromResult(opts.result) || '执行失败',
    }
  }
  if (raw === 'completed' || raw === 'done' || raw === 'success' || exit === 0) {
    return { status: 'completed' }
  }
  return { status: raw || 'running' }
}

function toolStatusDone(status?: string): boolean {
  const st = String(status || '').toLowerCase()
  return st === 'completed' || st === 'done' || st === 'success'
}

function toolStatusFailed(status?: string): boolean {
  const st = String(status || '').toLowerCase()
  return st === 'failed' || st === 'error'
}

/**
 * 运维收口。只认工具终态：最后一条 Shell 失败，或该跑的命令一条都没跑完，即未过。
 * 不扫模型正文里的「已完成」。
 */
export function opsEvidenceProblem(
  items: TranscriptItem[] | undefined,
  kind: 'test' | 'install' | 'logs' | 'env' | 'troubleshoot' | 'generic',
): string {
  const tools = (items || []).filter((it) => it && it.kind === 'tool')
  const shells = tools.filter((it) => {
    if (!(isShellToolName(it.name) || Boolean(it.command))) return false
    return toolStatusDone(it.tool_status) || toolStatusFailed(it.tool_status)
  })
  const last = shells[shells.length - 1]
  const lastFailed = Boolean(last && toolStatusFailed(last.tool_status))
  const reason = lastFailed
    ? String(last?.snippet || '命令未成功').replace(/\s+/g, ' ').trim().slice(0, 180)
    : ''
  const completedTool = tools.some(
    (it) => !isAskUserToolName(it.name) && toolStatusDone(it.tool_status),
  )
  if (kind === 'test' || kind === 'install') {
    if (!last || lastFailed) return `验收未过：${reason || '没有执行成功的命令'}`
    return ''
  }
  if (lastFailed) return `验收未过：${reason || '命令未成功'}`
  if (!completedTool) return '验收未过：没有可核对的执行结果'
  return ''
}

/** 简易行级 diff 片断（进度卡用；非完整 unified diff） */
export function snippetFromTextDiff(before: string, after: string): string | undefined {
  const a = String(before || '').replace(/\r\n/g, '\n').split('\n')
  const b = String(after || '').replace(/\r\n/g, '\n').split('\n')
  if (a.length === b.length && a.every((line, i) => line === b[i])) return undefined

  let i = 0
  while (i < a.length && i < b.length && a[i] === b[i]) i += 1
  let ae = a.length - 1
  let be = b.length - 1
  while (ae >= i && be >= i && a[ae] === b[be]) {
    ae -= 1
    be -= 1
  }

  // Cursor 式 unified：@@ 头 + 上下文夹着 +/-，行号才可读，不致整块裸删/裸增
  const CTX = 1
  const ctxLo = Math.max(0, i - CTX)
  const ctxHiB = Math.min(b.length - 1, be + CTX)
  const dels = ae >= i ? a.slice(i, ae + 1) : []
  const adds = be >= i ? b.slice(i, be + 1) : []
  const beforeCtx = a.slice(ctxLo, i)
  const afterCtx = b.slice(be + 1, ctxHiB + 1)
  const oldStart = ctxLo + 1
  const newStart = ctxLo + 1
  const oldCount = beforeCtx.length + dels.length + afterCtx.length
  const newCount = beforeCtx.length + adds.length + afterCtx.length

  const out: string[] = []
  out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`)
  for (const line of beforeCtx) out.push(' ' + line)
  for (const line of dels) out.push('-' + (line ? ' ' + line : ''))
  for (const line of adds) out.push('+' + (line ? ' ' + line : ''))
  for (const line of afterCtx) out.push(' ' + line)

  if (!dels.length && !adds.length) {
    out.length = 0
    for (let k = Math.max(0, b.length - SNIPPET_MAX_LINES); k < b.length; k += 1) {
      out.push('+' + (b[k] ? ' ' + b[k] : ''))
    }
  }
  if (!out.length) return undefined
  let text = out.join('\n')
  const bodyLines = out.length - (out[0]?.startsWith('@@') ? 1 : 0)
  if (bodyLines > SNIPPET_MAX_LINES) {
    const head = out[0]?.startsWith('@@') ? [out[0]] : []
    const body = out.slice(head.length, head.length + SNIPPET_MAX_LINES)
    text = [...head, ...body, '…'].join('\n')
  }
  if (text.length > SNIPPET_MAX_CHARS) text = text.slice(0, SNIPPET_MAX_CHARS - 1) + '…'
  return text
}

export function isWriteToolName(name?: string): boolean {
  const n = String(name || '').toLowerCase()
  return (
    n === 'edit' ||
    n === 'write' ||
    /write|edit|strreplace|search_replace|apply_patch|patch/.test(n)
  )
}

/** 重定向目标是空设备或句柄时不改盘。`2>$null`、`2>nul`、`2>&1` 都算只读。 */
function redirectTargetIsFile(target: string): boolean {
  const t = target.replace(/^['"]|['"]$/g, '')
  if (!t) return false
  if (/^&[12]$/.test(t)) return false
  if (/^(nul|null|\$null)$/i.test(t)) return false
  return true
}

/** Shell 命令会改或删文件。写到文件的重定向算；丢到空设备或句柄的不算。 */
export function shellCommandMutatesFiles(command?: string): boolean {
  const c = String(command || '')
  if (!c.trim()) return false
  const redirects = /(?:^|[^&])>{1,2}\s*([^\s;&|]+)/g
  let match: RegExpExecArray | null
  while ((match = redirects.exec(c))) {
    if (redirectTargetIsFile(match[1])) return true
  }
  return /\b(set-content|out-file|add-content|new-item|remove-item|clear-content|copy-item|move-item|robocopy|xcopy|git\s+commit|git\s+push|git\s+reset|git\s+checkout)\b/i.test(
    c,
  )
    || /\b(rm|del|erase|unlink|rmdir|copy|cp|mv|move)\b/i.test(c)
}

/**
 * 本轮是否把编译产物拷入了本机运行目录 Plugins（.ci-server-home）。
 * 这是本机联调加载，不等于改业务源码，也不是上线发布；空跑拦截不得把它当「零交付」。
 */
export function transcriptDeployedRuntimePlugins(
  items: { kind?: string; name?: string; command?: string }[],
): boolean {
  return (items || []).some((it) => {
    if (!it || it.kind !== 'tool') return false
    const cmd = String(it.command || '')
    if (!cmd.trim()) return false
    if (!/Plugins/i.test(cmd)) return false
    return (
      /\b(copy-item|move-item|robocopy|xcopy|copy|cp|mv|move)\b/i.test(cmd) ||
      /ci-server-home/i.test(cmd)
    )
  })
}

/**
 * 开发操作 / 服务确认跑在真实项目上。
 * 写文件工具，或会改盘的 shell，都算已经动过工程。
 */
export function transcriptMutatedProject(items: { kind?: string; name?: string; command?: string }[]): boolean {
  return (items || []).some((it) => {
    if (!it || it.kind !== 'tool') return false
    const name = String(it.name || '')
    if (isWriteToolName(name)) return true
    if (/^(delete|remove|unlink)/i.test(name) || /delete_file|remove_file/i.test(name)) return true
    return shellCommandMutatesFiles(it.command)
  })
}

/**
 * 进度卡是否展示该 assistant 段：过程短句可展示；终稿标题段留给正文结论。
 */
export function isProcessAssistantText(text: string): boolean {
  const t = String(text || '').trim()
  if (!t) return false
  if (looksLikeFinalPlanBody(t)) return false
  // 勿用 \b：中文后无 JS word boundary，会漏匹配
  if (/##\s*说明方案/.test(t)) return false
  if (/##\s*本轮结论/.test(t)) return false
  if (/【本轮结论】/.test(t)) return false
  return true
}

/** 无「## 说明方案」标题时的终稿体（流式拆段常见） */
export function looksLikeFinalPlanBody(text: string): boolean {
  const s = String(text || '').trim()
  if (!s) return false
  if (/^\*\*结论[：:]?\*\*/.test(s)) return true
  if (/^结论[：:]/.test(s)) return true
  const hits = [
    /\*\*结论[：:]?\*\*/,
    /\*\*改动文件/,
    /\*\*说明[：:]?\*\*/,
    /\*\*验收步骤[：:]?\*\*/,
    /验收步骤[：:]/,
  ].filter((re) => re.test(s)).length
  return hits >= 2
}

/**
 * 去掉段内终稿标题及之后（终稿只进正文结论）。
 * 兼容：行首标题、粘在行尾的 `…正常## 说明方案`、流式残留孤立 `##`。
 */
export function stripFinalPlanSection(text: string): string {
  let t = String(text || '')
  const markers = [/##\s*说明方案/, /##\s*本轮结论/, /【本轮结论】/]
  let cut = -1
  for (const re of markers) {
    const m = t.match(re)
    if (m && m.index != null && (cut < 0 || m.index < cut)) cut = m.index
  }
  if (cut === 0) return ''
  if (cut > 0) t = t.slice(0, cut)
  t = t.trim()
  // 流式半截标题（含 ##\n\n**结论**）
  t = t.replace(/^#{1,6}\s*(?:\n+|$)/, '').trim()
  if (!t || /^#{1,6}\s*$/.test(t)) return ''
  if (looksLikeFinalPlanBody(t)) return ''
  return t
}

/**
 * 若 curr 以 prev 为前缀（模型整段重述再追加），只保留增量。
 */
export function stripRepeatedAssistantPrefix(previous: string, current: string): string {
  const prev = String(previous || '').trim()
  const curr = String(current || '').trim()
  if (!curr) return ''
  if (!prev) return curr
  if (curr === prev) return ''
  if (curr.startsWith(prev)) {
    return curr.slice(prev.length).replace(/^\s+/, '')
  }
  return curr
}

/**
 * 入库/展示共用：相对此前 assistant 段去复读前缀，并去掉终稿段。
 * previousTexts：时间序上更早的 assistant 正文（建议最近一段即可，可传多段从新到旧）。
 */
export function refineAssistantSegmentText(incoming: string, previousTexts: string[] = []): string {
  let t = stripFinalPlanSection(incoming)
  if (!t) return ''
  for (let i = previousTexts.length - 1; i >= 0; i -= 1) {
    const next = stripRepeatedAssistantPrefix(previousTexts[i] || '', t)
    if (next !== t) {
      t = next
      break
    }
  }
  t = stripFinalPlanSection(t)
  if (!t || !isProcessAssistantText(t)) return ''
  return t
}

/** 状态行展示文案（不改 Job.status，只改可见字） */
export function normalizeStatusDisplay(message: string): string {
  const msg = String(message || '').trim()
  if (!msg) return ''
  if (/^RUNNING$/i.test(msg)) return 'Cursor 运行中，请稍候…'
  return String(message || '')
}

/**
 * 正文结论取材：优先最后一段「## 说明方案」；否则取尾部，避免整段过程噪声。
 * 不改变结论外壳结构，只优化正文主体。
 */
export function preferredConclusionAssistantText(assistant: string, maxLen = 3500): string {
  const asst = String(assistant || '').trim()
  if (!asst) return ''
  const markers = ['## 说明方案', '## 本轮结论', '## Git 交付结论']
  let start = -1
  for (const m of markers) {
    const i = asst.lastIndexOf(m)
    if (i > start) start = i
  }
  let body = start >= 0 ? asst.slice(start).trim() : asst
  // 同一终稿被模型刷两遍时去重
  if (start >= 0) {
    const again = body.indexOf('## 说明方案', 3)
    const again2 = body.indexOf('## 本轮结论', 3)
    const again3 = body.indexOf('## Git 交付结论', 3)
    const second = [again, again2, again3].filter((i) => i > 0).sort((a, b) => a - b)[0]
    if (second != null && second > 0) {
      const a = body.slice(0, second).trim()
      const b = body.slice(second).trim()
      if (a === b || b.startsWith(a) || a.startsWith(b)) body = a.length >= b.length ? a : b
    }
  }
  if (start < 0 && body.length > maxLen) {
    body = '…\n\n' + body.slice(-(maxLen - 6))
  } else if (body.length > maxLen) {
    body = body.slice(0, maxLen) + '\n\n…[已截断]'
  }
  return body
}

/**
 * 工具路径展示成相对沙箱根（Composer 时间线风格）；失败则尽量剥掉 …/sandboxes/<id>/。
 */
export function relativizeToolPath(raw: string | undefined, sandboxRoot?: string): string | undefined {
  const p = String(raw || '').trim()
  if (!p) return undefined
  if (sandboxRoot) {
    const root = sandboxRoot.replace(/[/\\]+$/, '')
    const normP = p.replace(/\\/g, '/')
    const normR = root.replace(/\\/g, '/')
    if (normP === normR) return '.'
    if (normP.startsWith(normR + '/')) return normP.slice(normR.length + 1)
  }
  const m = p.replace(/\\/g, '/').match(/\/sandboxes\/[^/]+\/(.+)$/)
  if (m) return m[1]
  return p
}

export function formatDialogMarkdown(opts: {
  jobId: string
  workspace: string
  thinking: string
  assistant: string
  transcript: TranscriptItem[]
}): string {
  const lines: string[] = [
    `# Cursor 对话回放`,
    ``,
    `- job: ${opts.jobId}`,
    `- workspace: ${opts.workspace}`,
    `- thinking chars: ${(opts.thinking || '').length}`,
    `- assistant chars: ${(opts.assistant || '').length}`,
    `- transcript items: ${opts.transcript.length}`,
    ``,
    `---`,
    ``,
  ]
  for (const it of opts.transcript) {
    if (it.kind === 'thinking') {
      lines.push(`### 💭 Thinking`)
      lines.push(``)
      lines.push(it.text || '')
      lines.push(``)
    } else if (it.kind === 'assistant') {
      lines.push(`### Assistant`)
      lines.push(``)
      lines.push(it.text || '')
      lines.push(``)
    } else if (it.kind === 'tool') {
      const bits = [
        it.name || 'tool',
        it.tool_status || '',
        it.path ? `\`${it.path}\`` : '',
        it.pattern ? `pattern=\`${it.pattern}\`` : '',
        it.command ? `cmd=\`${it.command}\`` : '',
      ].filter(Boolean)
      lines.push(`- **Tool** ${bits.join(' ')}`)
      if (it.snippet) {
        lines.push('```')
        lines.push(it.snippet)
        lines.push('```')
      }
    } else if (it.kind === 'user') {
      lines.push(`### You`)
      lines.push(``)
      lines.push(it.text || '')
      lines.push(``)
    } else if (it.kind === 'status') {
      lines.push(`- _${it.text || ''}_`)
    }
  }
  if (!opts.transcript.length) {
    lines.push(`### Thinking`)
    lines.push(``)
    lines.push(opts.thinking || '（空）')
    lines.push(``)
    lines.push(`### Assistant`)
    lines.push(``)
    lines.push(opts.assistant || '（空）')
  }
  return lines.join('\n')
}
