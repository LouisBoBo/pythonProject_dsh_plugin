/**
 * 聊天正文「本轮结论」：只认 Job 账本字段，不扫用户可见对话原文。
 * 固定友好三段：任务结果 → 做了什么 → 如何验证（格式硬约束）。
 */
import { isLocalDbRel, normalizeRel } from './pathScope.js'
import { isSameWorkspaceRoot } from './sandbox.js'
import { criticalDeferredFiles } from './scopeCompanions.js'
import { preferredConclusionAssistantText } from './transcript.js'
import { readBackendPortFromViteProxy } from './backendRestart.js'
import { readFrontendDevPort } from './serviceEnsure.js'
import {
  classifyOpsTerminal,
  isInventoryOnlyRequirement,
  opsRestartVerifySteps,
  opsVerifyDefaults,
  parseOpsListenPorts,
} from './workKind.js'
import { diagnoseEmptyCodeRun } from './emptyRun.js'
import type { CursorCodingJob } from './types.js'
import { redactText } from './redact.js'
import { buildVisitTableLines } from './visitTable.js'
import { isAdvisoryAuditName } from './completionAudit.js'

const SECTION_NAMES = [
  '结论',
  '任务结果',
  '一句话结论',
  '结果',
  '做了什么',
  '行为约定',
  '改动说明',
  '处理说明',
  '根因',
  '原因与处理',
  '改动文件',
  '变更文件',
  '如何验证',
  '验收',
  '验收步骤',
  '验证',
  '请确认',
  '质量门控',
] as const

/** 一个已同步路径只归一类，避免同一文件被写成两种审计对象。 */
function syncedFileKind(rel: string): string {
  const r = String(rel || '').replace(/\\/g, '/').replace(/^\.?\//, '')
  const fe = r.startsWith('frontend/') || r.includes('/frontend/')
  const be = r.startsWith('backend/') || r.includes('/backend/')
  if (/\.(vue|tsx|jsx)$/.test(r) && r.includes('/views/')) return '前端页面文件'
  if (fe && (r.includes('/config/') || r.includes('/router/') || r.includes('/layouts/'))) return '菜单配置'
  if (r.includes('/tests/') || /(?:^|\/)test_[^/]+\.py$/.test(r)) return '后端测试'
  if (
    r.startsWith('backend/app/api/') ||
    r.includes('/backend/app/api/') ||
    r.startsWith('backend/app/routers/') ||
    r.includes('/backend/app/routers/') ||
    /(?:^|\/)backend\/(?:app\/)?main\.py$/.test(r)
  ) {
    return '后端接口文件'
  }
  if (fe) return '前端文件'
  if (be) return '后端代码'
  return '已同步文件'
}

function describeSyncedKinds(paths: string[]): string[] {
  const order = ['前端页面文件', '菜单配置', '前端文件', '后端接口文件', '后端代码', '后端测试', '已同步文件']
  const found = new Set<string>()
  for (const raw of paths) {
    const rel = String(raw || '').trim()
    if (!rel) continue
    found.add(syncedFileKind(rel))
  }
  return order.filter((k) => found.has(k))
}

/**
 * 只复述账本里真正跑过的检查。没打开页面、没请求接口，就不能写成审计了界面或服务。
 */
function auditScopeLines(
  checks: { name: string; ok: boolean; detail: string }[],
  syncedPaths: string[],
  inplace = false,
): string[] {
  const lines: string[] = []
  const seen = new Set<string>()
  for (const c of checks) {
    if (!c || !c.ok || seen.has(c.name)) continue
    seen.add(c.name)
    if (c.name === 'synced_bytes') {
      const kinds = describeSyncedKinds(syncedPaths)
      if (inplace) {
        lines.push(
          kinds.length
            ? `• 落盘：${kinds.join('、')}，文件已在本机工程`
            : '• 落盘：已同步文件仍在本机工程',
        )
      } else {
        lines.push(
          kinds.length
            ? `• 落盘：${kinds.join('、')}，本机内容与沙箱一致`
            : '• 落盘：已同步文件的本机内容与沙箱一致',
        )
      }
    } else if (c.name === 'api_mount') {
      lines.push('• 后端接口挂载：读了 FastAPI 挂载文件，新路由已写入')
    } else if (c.name === 'menu') {
      lines.push(
        String(c.detail || '').includes('跳过')
          ? `• 菜单：${String(c.detail).trim()}`
          : '• 菜单注册：读了本机报表目录，对应项已设为可见',
      )
    } else if ((c.name === 'delete_target' || c.name === 'delete_claim') && c.detail) {
      lines.push(`• 删除核对：${String(c.detail).trim()}`)
    } else if (c.name === 'frontend_service') {
      lines.push(`• 前端服务：${String(c.detail || '').trim()}`)
    } else if (c.name === 'backend_service') {
      lines.push(`• 后端服务：${String(c.detail || '').trim()}`)
    } else if (c.name === 'requirement_page') {
      lines.push(`• 需求·页面：${String(c.detail || '').trim()}`)
    } else if (c.name === 'requirement_api') {
      lines.push(`• 需求·接口：${String(c.detail || '').trim()}`)
    } else if (c.name === 'param_contract') {
      lines.push(`• 分页契约：${String(c.detail || '').trim()}`)
    } else if (c.name === 'schema_drift') {
      lines.push(`• 库表结构：${String(c.detail || '').trim()}`)
    } else if (c.name === 'pytest') {
      lines.push(`• 测试：${String(c.detail || '').trim()}`)
    } else if (c.detail) {
      lines.push(`• ${String(c.detail).trim()}`)
    }
  }
  return lines
}

function completionOf(audit: {
  checks?: { ok: boolean }[]
  completion?: { passed: number; total: number; percent: number }
}): { passed: number; total: number; percent: number } | null {
  if (audit.completion && audit.completion.total > 0) return audit.completion
  const checks = audit.checks || []
  if (!checks.length) return null
  const passed = checks.filter((c) => c.ok).length
  return { passed, total: checks.length, percent: Math.round((passed / checks.length) * 100) }
}

function auditHeadline(
  ok: boolean,
  hasItems: boolean,
  completion: { passed: number; total: number; percent: number } | null,
): string {
  const score = completion ? ` 完成度 ${completion.percent}%（${completion.passed}/${completion.total}）` : ''
  if (!ok) return `审计：❌ 未通过${score}`
  if (!hasItems) return `审计：⚠ 没有可核对的检查项${score}`
  return `审计：✅ 通过${score}`
}

function statusHeadline(status: string): string {
  if (status === 'succeeded') return '✅ 已完成'
  if (status === 'failed') return '❌ 未完成'
  if (status === 'cancelled') return '⏹ 已取消'
  if (status === 'pending_review') return '⏳ 待审同步'
  if (status === 'blocked_no_runner') return '⚠ 无法开工'
  return `状态：${status || '未知'}`
}

/**
 * 未完成收口：原因 + 可执行建议。禁止只堆报错；文案对用户友好。
 */
function incompleteGuide(input: {
  inplace: boolean
  landingDetail: string
  auditFailed: boolean
  serviceMiss: boolean
  hardFails: { name: string; detail: string }[]
  jobDetail: string
}): { reasons: string[]; advice: string[] } {
  const reasons: string[] = []
  const advice: string[] = []
  const seen = new Set<string>()
  const push = (list: string[], raw: string) => {
    const text = redactText(auditDetailForUser(String(raw || '').trim(), input.inplace), {
      maxChars: 240,
    }).value
    if (!text || seen.has(text)) return
    seen.add(text)
    list.push(text)
  }
  if (input.landingDetail) push(reasons, input.landingDetail)
  for (const fail of input.hardFails) {
    push(reasons, fail.detail || fail.name)
  }
  if (input.serviceMiss) push(reasons, '本轮需要的前端/后端服务未就绪，无法按需求验收')
  if (!reasons.length && input.jobDetail) push(reasons, input.jobDetail)
  if (!reasons.length) push(reasons, '交付评估未通过，本轮不能标为已完成')

  const names = new Set(input.hardFails.map((f) => f.name))
  if (input.landingDetail || names.has('synced_bytes') || names.has('delete_target')) {
    advice.push('在本对话补充要改的页面/接口或附图，继续说具体现象即可续改')
  }
  if (names.has('requirement_api') || names.has('api_mount') || names.has('requirement_page')) {
    const apiDetail = input.hardFails.find((f) => f.name === 'requirement_api')?.detail || ''
    if (/404/.test(apiDetail)) {
      advice.push(
        '本机接口 404：请本机编译后端插件，把 DLL 拷到 `.ci-server-home` 对应本机运行目录的 Plugins，重启本机后端后再查页面（联调加载，非上线）',
      )
    } else {
      advice.push('说明期望的页面路径或接口路径后继续；写码会按评估项再验一遍')
    }
  }
  if (input.serviceMiss || names.has('frontend_service') || names.has('backend_service')) {
    advice.push('确认本机前后端已启动，或在结论旁按提示重启后端后再验收')
  }
  if (names.has('menu') || names.has('delete_claim')) {
    advice.push('核对菜单/入口是否仍可见；若不对，直接说要隐藏或恢复哪一项')
  }
  if (!advice.length) {
    advice.push('直接在本对话说明卡在哪一步（可附图），继续修到评估通过为止')
  }
  advice.push('不会把评估失败当成已完成留给你')
  return { reasons: reasons.slice(0, 4), advice: advice.slice(0, 4) }
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** 按 **标题** / ### 标题 切段；支持「**结论**：同行正文」 */
function splitNamedSections(src: string): Record<string, string> {
  const text = String(src || '').replace(/\r\n/g, '\n')
  const out: Record<string, string> = {}
  if (!text.trim()) return out
  const nameAlt = SECTION_NAMES.map(escapeRe).join('|')
  const headerRe = new RegExp(
    `(?:^|\\n)(?:#{1,3}\\s*)?(?:\\*\\*)?(${nameAlt})(?:\\*\\*)?\\s*[:：]?\\s*`,
    'gi',
  )
  const hits: { name: string; start: number; bodyAt: number }[] = []
  let m: RegExpExecArray | null
  while ((m = headerRe.exec(text))) {
    hits.push({
      name: String(m[1] || '').trim(),
      start: m.index,
      bodyAt: m.index + m[0].length,
    })
  }
  for (let i = 0; i < hits.length; i++) {
    const cur = hits[i]!
    const sliceEnd = i + 1 < hits.length ? hits[i + 1]!.start : text.length
    const body = text.slice(cur.bodyAt, sliceEnd).trim()
    if (!body) continue
    if (!out[cur.name] || body.length > out[cur.name]!.length) out[cur.name] = body
  }
  return out
}

function pickSection(map: Record<string, string>, names: string[]): string {
  for (const n of names) {
    const v = map[n]
    if (v && v.trim()) return v.trim()
  }
  // 大小写不敏感兜底
  const keys = Object.keys(map)
  for (const n of names) {
    const hit = keys.find((k) => k.toLowerCase() === n.toLowerCase())
    if (hit && map[hit]?.trim()) return map[hit]!.trim()
  }
  return ''
}

function firstUsefulSentence(src: string, max = 320): string {
  const lines = String(src || '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.replace(/^#+\s*/, '').replace(/\*\*/g, '').trim())
    .filter((l) => {
      if (!l) return false
      if (/^说明方案$/.test(l)) return false
      if (/^(结论|做了什么|验收|改动文件|质量门控)/.test(l)) return false
      return true
    })
  if (!lines.length) return ''
  const one = lines.join(' ').replace(/\s+/g, ' ').trim()
  if (one.length <= max) return one
  return one.slice(0, max - 1) + '…'
}

function bulletize(block: string, fallback: string[]): string[] {
  const raw = String(block || '').trim()
  if (!raw) return fallback.filter(Boolean)
  const lines = raw
    .split('\n')
    .map((l) => l.replace(/^\s*(?:[-*•]+|\d+[.)、］]|（?\d+）)\s*/, '').trim())
    .filter((l) => l && !/^#{1,3}\s/.test(l) && !/^\*\*[^*]+\*\*$/.test(l))
  if (!lines.length) return fallback.filter(Boolean)
  return lines.slice(0, 12)
}

/** Markdown 表格行（含分隔行）。进列表会破坏渲染，须整表原样输出。 */
function isMdTableRow(line: string): boolean {
  const t = String(line || '').trim()
  if (!t.includes('|')) return false
  if (/^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(t)) return true
  return /^\|(.+\|)+/.test(t) || /\|(.+\|)+$/.test(t)
}

function splitLooseColumns(line: string): string[] {
  const t = String(line || '').trim()
  if (!t) return []
  if (t.includes('|') && isMdTableRow(t)) {
    let s = t
    if (s.startsWith('|')) s = s.slice(1)
    if (s.endsWith('|')) s = s.slice(0, -1)
    return s.split('|').map((c) => c.trim())
  }
  if (t.includes('\t')) return t.split(/\t+/).map((c) => c.trim()).filter(Boolean)
  if (/\s{2,}/.test(t)) return t.split(/\s{2,}/).map((c) => c.trim()).filter(Boolean)
  return []
}

/** 制表符 / 多空格分列 /「--- ---」：Cursor 有时不写管道符 */
function isLooseTableRow(line: string): boolean {
  const t = String(line || '').trim()
  if (!t) return false
  if (isMdTableRow(t)) return true
  if (/^[-–—.]{3,}(\s+[-–—.]{3,})+$/.test(t)) return true
  const cols = splitLooseColumns(t)
  if (cols.length < 2) return false
  // 多空格分列时要求短单元格，避免把普通长句误收成表
  if (!t.includes('\t') && !t.includes('|') && cols.some((c) => c.length > 64)) return false
  if (/[。；]$/.test(t) && cols.length === 2 && t.length > 48) return false
  return true
}

/** 统一成 GFM 管道表行，供 lightMdHtml / renderMd 转 <table> */
function toPipeTableRow(line: string): string {
  const t = String(line || '').trim()
  if (isMdTableRow(t)) return t
  if (/^[-–—.]{3,}(\s+[-–—.]{3,})+$/.test(t)) {
    const n = Math.max(2, t.split(/\s+/).filter(Boolean).length)
    return `| ${Array.from({ length: n }, () => '---').join(' | ')} |`
  }
  const cells = splitLooseColumns(t)
  if (cells.length >= 2) return `| ${cells.join(' | ')} |`
  return t
}

function collectTableBlock(rows: string[], start: number): { lines: string[]; next: number } {
  const first = String(rows[start] || '').trim()
  if (!isLooseTableRow(first)) return { lines: [], next: start }
  const wantCols = splitLooseColumns(first).length || 2
  const table: string[] = []
  let i = start
  while (i < rows.length) {
    const row = String(rows[i] || '').trim()
    if (!row) break
    if (!isLooseTableRow(row)) break
    const cols = splitLooseColumns(row)
    // 多空格表：列数差太多就停，避免吞进下文
    if (!row.includes('|') && !row.includes('\t') && cols.length && Math.abs(cols.length - wantCols) > 1) {
      break
    }
    table.push(toPipeTableRow(row))
    i += 1
    if (table.length >= 24) break
  }
  // 单行不像表
  if (table.length < 2) return { lines: [], next: start }
  return { lines: table, next: i }
}

function collectFenceBlock(rows: string[], start: number): { lines: string[]; next: number } {
  const first = String(rows[start] || '').trim()
  if (!/^```/.test(first)) return { lines: [], next: start }
  const fence: string[] = [String(rows[start] || '').trimEnd()]
  let i = start + 1
  while (i < rows.length) {
    fence.push(String(rows[i] || '').trimEnd())
    if (/^```\s*$/.test(String(rows[i] || '').trim())) {
      i += 1
      break
    }
    i += 1
    if (fence.length >= 80) break
  }
  return { lines: fence, next: i }
}

function looksLikeVerifyStep(text: string): boolean {
  const t = String(text || '').trim()
  if (!t || t.length > 160) return false
  // 「前端：http://…」访问行用 bullet，接近可点链接列表，不占验收序号
  if (/^(前端|后端|健康检查)[:：]\s*https?:\/\//i.test(t)) return false
  if (/^(打开|查看|确认|浏览器|curl|对照|执行|在项目|在本机|任务管理器)/.test(t)) return true
  if (/应(看到|返回|有|为|仍在)/.test(t)) return true
  if (/^https?:\/\//.test(t)) return true
  return false
}

/**
 * 开发操作「做了什么」：普通句仍用 •；连续表格整块保留（含制表符表），供结论壳渲染。
 */
function formatOpsDidOutput(block: string, fallback: string[]): string[] {
  const raw = String(block || '').replace(/\r\n/g, '\n').trim()
  if (!raw) {
    return fallback.filter(Boolean).map((b) => `• ${String(b).replace(/\s+/g, ' ').trim()}`)
  }
  const rows = raw.split('\n')
  const out: string[] = []
  let i = 0
  while (i < rows.length) {
    const trimmed = String(rows[i] || '').trim()
    if (!trimmed) {
      i += 1
      continue
    }
    if (isLooseTableRow(trimmed)) {
      const blockTbl = collectTableBlock(rows, i)
      i = blockTbl.next
      if (blockTbl.lines.length >= 2) {
        if (out.length && out[out.length - 1] !== '') out.push('')
        out.push(...blockTbl.lines)
        out.push('')
      } else if (blockTbl.lines.length === 1) {
        out.push(`• ${blockTbl.lines[0]}`)
      }
      continue
    }
    const text = trimmed
      .replace(/^\s*(?:[-*•]+|\d+[.)、］]|（?\d+）)\s*/, '')
      .replace(/\*\*/g, '')
      .trim()
    if (!text || /^#{1,3}\s/.test(text)) {
      i += 1
      continue
    }
    // 「失败用例摘要：」一类小标题单独成行，不进 bullet，紧挨后面的表格
    if (/[:：]$/.test(text) && text.length <= 40) {
      if (out.length && out[out.length - 1] !== '') out.push('')
      out.push(text)
      i += 1
      continue
    }
    out.push(`• ${text.replace(/\s+/g, ' ')}`)
    i += 1
  }
  while (out.length && out[out.length - 1] === '') out.pop()
  if (!out.length) {
    return fallback.filter(Boolean).map((b) => `• ${String(b).replace(/\s+/g, ' ').trim()}`)
  }
  return out
}

/**
 * 「请你验收」：
 * - 真正的验收步骤才 1.2.3.
 * - 表格 / 代码围栏整块保留，禁止编进序号
 * - 说明性长文改用 •，避免把日志摘录编成第 15 步
 */
function formatOpsVerifyOutput(block: string, fallback: string[]): string[] {
  const raw = String(block || '').replace(/\r\n/g, '\n').trim()
  if (!raw) {
    // 缺省验收也走同一套分类，避免把「访问地址 / 前端：http…」一律编成 1.2.3.
    const fb = fallback
      .filter(Boolean)
      .map((b) => String(b).replace(/\s+/g, ' ').trim())
      .filter(Boolean)
    if (!fb.length) return []
    return formatOpsVerifyOutput(fb.join('\n'), [])
  }
  const rows = raw.split('\n')
  const out: string[] = []
  let step = 1
  let i = 0
  while (i < rows.length) {
    const trimmed = String(rows[i] || '').trim()
    if (!trimmed) {
      i += 1
      continue
    }
    if (/^```/.test(trimmed)) {
      const fence = collectFenceBlock(rows, i)
      i = fence.next
      if (fence.lines.length) {
        if (out.length && out[out.length - 1] !== '') out.push('')
        out.push(...fence.lines)
        out.push('')
      }
      continue
    }
    const blockTbl = collectTableBlock(rows, i)
    if (blockTbl.lines.length >= 2) {
      i = blockTbl.next
      if (out.length && out[out.length - 1] !== '') out.push('')
      out.push(...blockTbl.lines)
      out.push('')
      continue
    }
    const text = trimmed
      .replace(/^\s*(?:[-*•]+|\d+[.)、］]|（?\d+）)\s*/, '')
      .replace(/\*\*/g, '')
      .trim()
    if (!text || /^#{1,3}\s/.test(text)) {
      i += 1
      continue
    }
    if (/[:：]$/.test(text) && text.length <= 40 && !/^(请你)?验收/.test(text)) {
      if (out.length && out[out.length - 1] !== '') out.push('')
      out.push(text)
      i += 1
      continue
    }
    const compact = text.replace(/\s+/g, ' ')
    if (step <= 8 && looksLikeVerifyStep(compact)) {
      out.push(`${step}. ${compact}`)
      step += 1
    } else {
      out.push(`• ${compact}`)
    }
    i += 1
  }
  while (out.length && out[out.length - 1] === '') out.pop()
  if (!out.length) {
    // 已有正文却仍空时不要递归同一段，退回 bullet，避免死循环
    return fallback
      .filter(Boolean)
      .map((b) => `• ${String(b).replace(/\s+/g, ' ').trim()}`)
      .filter((b) => b !== '• ')
  }
  return out
}

function uniqPaths(paths: string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const p of paths) {
    const s = String(p || '').trim()
    if (!s || seen.has(s)) continue
    seen.add(s)
    out.push(s)
  }
  return out
}

/**
 * 结论区「已编辑 N 个文件」数据源。
 * - 写码：同步结果优先，空时退回审阅范围（与历史行为一致）
 * - Git 交付：仅成功 commit 后展示；取消/失败不得用 review_in_scope（确认前候选）冒充已编辑
 */
export function conclusionSyncedFiles(job: CursorCodingJob): string[] {
  if (job.work_kind === 'git_deliver') {
    if (job.status !== 'succeeded') return []
    return uniqPaths(job.synced_files || job.last_synced_files || [])
  }
  return uniqPaths([
    ...(job.synced_files || []),
    ...(job.last_synced_files || []),
    ...(job.review_in_scope || []),
    ...(job.changed_files || []),
  ])
}

/** 结论区删除文件列表；Git 取消/失败一律空 */
export function conclusionDeletedFiles(job: CursorCodingJob): string[] {
  if (job.work_kind === 'git_deliver') {
    if (job.status !== 'succeeded') return []
    return uniqPaths(job.deleted_files || [])
  }
  return uniqPaths([...(job.deleted_files || []), ...(job.review_deleted || [])])
}

/** 重启验收用端口：先认进度/详情里的「已在听」，缺了再读项目配置（与拉起同源）。 */
function resolveRestartListenPorts(
  job: CursorCodingJob,
  detailText: string,
  stepLines: string[],
): { frontend?: number; backend?: number } {
  const fromText = parseOpsListenPorts([detailText, ...stepLines].join('\n'))
  const ws = String(job.workspace || '').trim()
  if (!ws) return fromText
  try {
    if (!fromText.frontend) {
      const fe = readFrontendDevPort(ws)
      if (fe) fromText.frontend = fe
    }
  } catch {
    /* 读配置失败则保持缺省，验收退回笼统文案 */
  }
  try {
    if (!fromText.backend) {
      const be = readBackendPortFromViteProxy(ws)
      if (be) fromText.backend = be
    }
  } catch {
    /* 同上 */
  }
  return fromText
}

/** 重启/测试/看日志：结论按终端操作写，不提沙箱、不提空跑。 */
function formatOpsConclusion(
  job: CursorCodingJob,
  asst: string,
  sections: Record<string, string>,
): string {
  const resultSec =
    pickSection(sections, ['结论', '任务结果', '一句话结论', '结果']) ||
    firstUsefulSentence(asst) ||
    String(job.detail || '').trim() ||
    '开发操作已结束。'
  const didSec = pickSection(sections, ['做了什么', '处理说明', '根因', '原因与处理'])
  const verifySec = pickSection(sections, ['如何验证', '验收', '验收步骤', '验证', '请确认'])
  const stepLines = (job.transcript || [])
    .filter((item) => item.kind === 'status')
    .map((item) => String(item.text || '').replace(/\s+/g, ' ').trim())
    .filter((text) => /已在听|没有起来|已在后台执行/.test(text))
  const detailText = String(job.detail || '').replace(/\s+/g, ' ').trim()
  // 插件按项目命令拉起时，进度里已有「已在听」；不要再用 Cursor 长文充「做了什么」
  const pluginRestart =
    stepLines.length > 0 || /已按项目命令|没有找到启动命令/.test(detailText)
  const didOutput = stepLines.length
    ? stepLines
        .map((b) => b.replace(/\s+/g, ' ').trim())
        .filter((b) => b && b !== detailText)
        .map((b) => `• ${b}`)
    : formatOpsDidOutput(didSec, [detailText || '已在项目目录执行，未改代码']).filter(
        (b) => b !== `• ${detailText}` && b !== detailText,
      )
  const cancelled = job.status === 'cancelled'
  const terminalKind = pluginRestart ? 'restart' : classifyOpsTerminal(job.requirement || '')
  const verifyFallback =
    terminalKind === 'restart'
      ? opsRestartVerifySteps(resolveRestartListenPorts(job, detailText, stepLines))
      : opsVerifyDefaults(terminalKind)
  let verifyOutput = cancelled ? [] : formatOpsVerifyOutput(verifySec, verifyFallback)
  // 重启成功且已有端口时：若 Cursor 验收段没带本机链接，改用带链接的步骤，避免只剩「打开原来的前端地址」
  if (!cancelled && terminalKind === 'restart') {
    const ports = resolveRestartListenPorts(job, detailText, stepLines)
    if ((ports.frontend || ports.backend) && !/https?:\/\/127\.0\.0\.1:\d+/i.test(verifyOutput.join('\n'))) {
      verifyOutput = formatOpsVerifyOutput('', opsRestartVerifySteps(ports))
    }
  }
  const failed = job.status === 'failed' || cancelled
  const status = statusHeadline(job.status || '')
  // 结果行仍单行；去掉 Cursor 偶发漏配的 **，避免「5 失败**」
  const cursorResult = resultSec
    .replace(/^说明方案\s*/i, '')
    .replace(/\*\*/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  const authoritative = String(job.detail || '').replace(/\s+/g, ' ').trim()
  // 失败时只认端口探测写进 detail 的结果。Cursor 正文里的「已拉起/正常」不能盖过未监听。
  const resultOne = failed && authoritative ? authoritative : cursorResult
  const lines = [
    `## 本轮结论`,
    ``,
    `结果：${status}。${resultOne}`,
    ``,
    `改动：`,
    `• 本轮未改代码`,
    ...didOutput,
  ]
  // 失败或已取消：不要再套「打开前端/健康检查」，避免未监听还请用户去验收
  if (!cancelled && !failed && verifyOutput.length) {
    lines.push(``)
    lines.push(`请你验收：`)
    lines.push(...verifyOutput)
  }
  if (failed && authoritative && authoritative !== resultOne) {
    lines.push(``)
    lines.push(`说明：${authoritative}`)
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n'
}

/** 汇总 detail / 轨迹 / 事件，供启动与鉴权失败判定（不当正文控制流）。 */
function failureSignalBlob(job: CursorCodingJob): string {
  const parts: string[] = [String(job.detail || '')]
  for (const it of job.transcript || []) {
    if (!it) continue
    if (it.kind === 'status' || it.kind === 'tool') {
      const t = String(it.text || it.name || '')
      if (t) parts.push(t)
    }
  }
  for (const ev of job.events || []) {
    if (!ev) continue
    if (ev.type === 'error' || ev.type === 'status') parts.push(String(ev.message || ''))
  }
  return parts.join('\n')
}

/**
 * Cursor 未真正开写就失败：启动超时 / API Key 无效 / 执行失败占位。
 * 这类不是写码空跑；禁止套「无可同步源码变更」结论。
 */
function isStartupFailure(job: CursorCodingJob): boolean {
  const asst = String(job.assistant_text || '').trim()
  if (asst.length >= 80) return false
  const edited = [...(job.changed_files || []), ...(job.synced_files || [])].filter(
    (p) => String(p || '').trim() && !isLocalDbRel(p),
  )
  if (edited.length) return false

  const detail = String(job.detail || '')
  const blob = failureSignalBlob(job)
  if (/超时（>|已自动重试 \d+ 次，仍未开始写码/.test(detail) || /已自动重试 \d+ 次，仍未开始写码/.test(blob)) {
    return true
  }
  if (/Invalid User API Key|未配置 Cursor API Key|API[_ ]?Key.*(invalid|无效|错误)|unauthorized|authentication failed/i.test(blob)) {
    return true
  }
  // SDK 把错误对象写成 "[object Object]"，但轨迹里仍有鉴权原文
  if (/\[object Object\]/.test(detail) && /Invalid|API[_ ]?Key|unauthorized|401\b/i.test(blob)) {
    return true
  }
  if (/^Cursor 执行失败$/.test(detail.trim())) return true
  return false
}

/** 给用户看的启动/鉴权失败说明：优先可读原文，丢掉 [object Object]。 */
function startupFailureDetail(job: CursorCodingJob): string {
  const detail = String(job.detail || '').replace(/\s+/g, ' ').trim()
  if (detail && detail !== '[object Object]') return detail
  const blob = failureSignalBlob(job)
  const m = blob.match(/Invalid User API Key[^\n]*|未配置 Cursor API Key[^\n]*|API[_ ]?Key[^\n]{0,80}/i)
  if (m && m[0]) return m[0].replace(/\s+/g, ' ').trim()
  if (/Invalid User API Key/i.test(blob)) return 'Invalid User API Key（请到「设置 → AI写码」更新 Cursor API Key）'
  return detail && detail !== '[object Object]' ? detail : 'Cursor 未能开始写码。'
}

/**
 * 按 work_kind 钉死结论标题：
 * - 写码/ops → ## 本轮结论
 * - git_deliver → ## Git 交付结论
 * 禁止两套结论互相冒充。
 */
export function ensureConclusionTitle(md: string, workKind: string): string {
  let t = String(md || '').trim()
  if (!t) return ''
  if (workKind === 'git_deliver') {
    if (/^##\s*Git\s*交付结论/m.test(t)) return t.endsWith('\n') ? t : `${t}\n`
    if (/^##\s*本轮结论/m.test(t)) t = t.replace(/^##\s*本轮结论/m, '## Git 交付结论')
    else t = `## Git 交付结论\n\n${t}`
    return t.endsWith('\n') ? t : `${t}\n`
  }
  if (/^##\s*本轮结论/m.test(t)) return t.endsWith('\n') ? t : `${t}\n`
  if (/^##\s*Git\s*交付结论/m.test(t)) {
    t = t.replace(/^##\s*Git\s*交付结论/m, '## 本轮结论')
    return t.endsWith('\n') ? t : `${t}\n`
  }
  return t.endsWith('\n') ? t : `${t}\n`
}

type ShownAudit = NonNullable<CursorCodingJob['delivery_audit']>

/**
 * 直改时文件在 Cursor 写盘时就已删掉，旧审计把「unlink 返回 0」写成沙箱没删。
 * 账本里已有删除清单时，这条检查作废，不再拿它把本轮打成未完成。
 */
function dropFalseZeroDeleteClaim(
  audit: ShownAudit | null | undefined,
  inplace: boolean,
  deletedCount: number,
): { audit: ShownAudit | null | undefined; cleared: boolean } {
  if (!inplace || deletedCount < 1 || !audit?.checks?.length) return { audit, cleared: false }
  const checks = audit.checks.filter((check) => {
    if (check.ok || check.name !== 'delete_claim') return true
    return !/未产生文件删除（0\s*个）|沙箱未产生文件删除/.test(String(check.detail || ''))
  })
  if (checks.length === audit.checks.length) return { audit, cleared: false }
  const failed = checks.some((check) => !check.ok)
  const passed = checks.filter((check) => check.ok).length
  const next: ShownAudit = {
    ...audit,
    checks,
    ok: !failed && checks.length > 0,
    completion: checks.length
      ? { passed, total: checks.length, percent: Math.round((100 * passed) / checks.length) }
      : audit.completion,
    detail: failed ? audit.detail : '删除已在本机工程完成',
  }
  return { audit: next, cleared: next.ok === true }
}

function auditDetailForUser(detail: string, inplace: boolean): string {
  const text = String(detail || '').trim()
  if (!inplace) return text
  return text.replace(/落盘指纹与沙箱一致/g, '本机工程文件仍在')
}

/** 终态结论：写入 DSH 聊天壳正文（卡片外），进度卡完成态亦展示同一份。 */
export function formatChatConclusion(job: CursorCodingJob): string {
  const asst = preferredConclusionAssistantText(job.assistant_text || '')
  const sections = splitNamedSections(asst)
  const synced = uniqPaths(job.synced_files || job.last_synced_files || job.review_in_scope || [])
  const deleted = uniqPaths(job.deleted_files || job.review_deleted || [])
  const deferred = uniqPaths(job.review_deferred || job.deferred_files || [])
  const heldSensitive = uniqPaths(job.held_sensitive_files || [])
  const changedRaw = uniqPaths([...(job.changed_files || []), ...synced])
  // sqlite 等本机库不算「有效代码变更」
  const changed = changedRaw.filter((p) => !isLocalDbRel(p))
  const delivered = synced.length > 0 || deleted.length > 0
  const inplaceRoot = Boolean(
    job.sandbox_path && job.workspace && isSameWorkspaceRoot(job.sandbox_path, job.workspace),
  )
  const heldSet = new Set(heldSensitive.map((p) => normalizeRel(p)))
  const heldBase = new Set(
    heldSensitive.map((p) => {
      const n = normalizeRel(p)
      const parts = n.split('/')
      return parts[parts.length - 1] || n
    }),
  )

  // 开发操作本来就不改文件。禁止套用「写码空跑 / 未交付代码」。
  if (job.work_kind === 'ops') {
    return formatOpsConclusion(job, asst, sections)
  }

  // Git 交付：优先用已写好的 assistant_text；标题强制「Git 交付结论」，绝不套写码「本轮结论」
  if (job.work_kind === 'git_deliver') {
    if (asst.trim()) return ensureConclusionTitle(asst.trim(), 'git_deliver')
    const g = job.git_deliver
    const lines = ['## Git 交付结论', '']
    if (job.status === 'cancelled') {
      lines.push('结果：⏹ 已取消 Git 交付。工作区改动仍在，未执行 commit。')
    } else if (
      job.status === 'succeeded' &&
      /没有未提交改动|无需 Git 交付|没有可安全提交|仅有敏感文件未提交/.test(String(job.detail || ''))
    ) {
      lines.push('结果：ℹ 当前没有可提交的改动，本次无需 Git 交付。')
      lines.push('')
      lines.push(`说明：`)
      lines.push(`• ${String(job.detail || '').trim()}`)
      lines.push('• 未执行 commit，也未开 PR。')
    } else if (job.status === 'succeeded') {
      lines.push('结果：✅ Git 交付完成。')
      if (g?.remote_url) lines.push(`• 仓库：${g.remote_url}`)
      if (g?.target_branch) lines.push(`• 分支：${g.target_branch}`)
      if (g?.commit_short) lines.push(`• Commit：${g.commit_short}`)
      if (g?.pr_url) lines.push(`• PR：${g.pr_url}`)
    } else {
      lines.push(`结果：❌ Git 交付未完成。${job.detail || ''}`.trim())
    }
    return lines.join('\n') + '\n'
  }

  // Cursor 没连上 / 鉴权失败：不是空跑，也还没进入审计。结论只报启动失败。
  if (!delivered && job.status === 'failed' && isStartupFailure(job)) {
    const detail = startupFailureDetail(job)
    const authFail = /Invalid User API Key|未配置 Cursor API Key|API[_ ]?Key/i.test(detail)
    const lines = [
      `## 本轮结论`,
      ``,
      authFail
        ? `结果：❌ 写码没有开始。Cursor 鉴权失败（API Key 无效或未配置），所以没有改任何文件。`
        : `结果：❌ 写码没有开始。Cursor 启动未成功，自动重试后仍未连上，所以没有改任何文件。`,
      ``,
      `说明：`,
      `• ${detail || 'Cursor 未能开始写码。'}`,
      ``,
      `请你验收：`,
      authFail
        ? `1. 到「设置 → AI写码」检查并更新 Cursor API Key，保存后直接再发同样需求。`
        : `1. 直接再发一次同样的需求即可。`,
    ]
    return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n'
  }

  // 本轮合同就是清单、不改文件。零 diff 时把清单交给用户，不套空跑。
  if (
    !delivered &&
    isInventoryOnlyRequirement(job.requirement) &&
    asst.trim().length >= 80 &&
    (job.status === 'succeeded' || job.status === 'failed')
  ) {
    const lines: string[] = []
    lines.push(`## 本轮结论`)
    lines.push(``)
    lines.push(`结果：✅ 清单已给出。本轮按要求没有改文件，目标工程保持原样。`)
    lines.push(``)
    lines.push(asst.trim())
    lines.push(``)
    lines.push(`请你验收：`)
    lines.push(`1. 对照清单确认范围。`)
    lines.push(`2. 确认后直接回复，下一轮才会改文件。`)
    return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n'
  }

  // 显式 writeScope（source=config）硬闸：范围外变更未纳入交付——不是空跑
  if (
    !delivered &&
    deferred.length > 0 &&
    job.write_scope_source === 'config' &&
    (job.status === 'succeeded' || job.status === 'failed')
  ) {
    const mark = job.status === 'failed' ? '❌' : '⚠'
    const lines: string[] = []
    lines.push(`## 本轮结论`)
    lines.push(``)
    lines.push(
      inplaceRoot
        ? `结果：${mark} 硬配置拦截。本机 writeScope 为硬边界，范围外变更已直改真工程但未纳入交付。`
        : `结果：${mark} 硬配置拦截，未同步。本机 writeScope 为硬边界，变更落在范围外，目标工程未改写。`,
    )
    lines.push(``)
    lines.push(`改动：`)
    lines.push(`• 本轮同步文件数：0`)
    lines.push(
      inplaceRoot
        ? `• 范围外已直改真工程 ${deferred.length} 个：`
        : `• 范围外未同步 ${deferred.length} 个：`,
    )
    for (const f of deferred.slice(0, 15)) lines.push(`• \`${f}\``)
    if (deferred.length > 15) lines.push(`• …另有 ${deferred.length - 15} 个`)
    const scope = uniqPaths(job.write_scope || [])
    if (scope.length) {
      lines.push(``)
      lines.push(`当前硬配置写范围：`)
      for (const s of scope.slice(0, 8)) lines.push(`• \`${s}\``)
      if (scope.length > 8) lines.push(`• …另有 ${scope.length - 8} 条`)
    }
    lines.push(``)
    lines.push(`说明：`)
    lines.push(`• 这是本机 \`config.json\` 的 \`writeScope\` 硬闸生效，不是写码空跑。`)
    lines.push(
      inplaceRoot
        ? `• 真工程直改模式下范围外文件已落盘；请用 Git 核对/撤销，或扩大 writeScope 后完全退出客户端再开。`
        : `• 若确需同步这些文件：扩大 writeScope 后完全退出客户端再开，或清空 writeScope 恢复画像自动范围。`,
    )
    lines.push(``)
    lines.push(`请你验收：`)
    lines.push(
      inplaceRoot
        ? `1. 用 Git 核对上述范围外文件是否被本轮改写，不需要则自行撤销。`
        : `1. 确认真工程中上述范围外文件未被本轮改写。`,
    )
    lines.push(`2. 若本轮是在测硬配置：结果符合预期；测完请把 writeScope 改回 \`[]\` 并重启客户端。`)
    lines.push(``)
    lines.push(`如需微调或修 bug，直接说具体问题即可（小改续改，大改会先澄清）。`)
    return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n'
  }

  // 账本里已有源码改动，但同步清单是空的：这是认账/拷贝失败，不是空跑。
  // 典型现场：真工程直改已写入 cs/js，dotnet build 产出的 dll 超过 2MB，
  // 旧逻辑整批抛错后 synced_files=[]，结论却写成「同步文件数 0 / 无可同步变更」。
  const edited = uniqPaths([
    ...(job.changed_files || []),
    ...(job.review_in_scope || []),
  ]).filter((p) => !isLocalDbRel(p))
  if (!delivered && edited.length > 0 && (job.status === 'succeeded' || job.status === 'failed')) {
    const detail = String(job.detail || '').replace(/\s+/g, ' ').trim()
    const lines: string[] = []
    lines.push(`## 本轮结论`)
    lines.push(``)
    lines.push(
      inplaceRoot
        ? `结果：❌ 本轮改了 ${edited.length} 个文件，文件已在真工程里，但同步认账没有完成。${detail}`
        : `结果：❌ 本轮改了 ${edited.length} 个文件，但没有同步进目标工程。${detail}`,
    )
    lines.push(``)
    lines.push(`改动：`)
    lines.push(`• 已改文件 ${edited.length} 个，清单在下方「已编辑」卡片`)
    lines.push(``)
    lines.push(`说明：`)
    lines.push(
      inplaceRoot
        ? `• 真工程直改不会回滚。下方「已编辑」卡片里的文件就是本轮落盘内容。`
        : `• 同步在写入目标前中断，目标工程仍是开工时的内容。`,
    )
    if (/文件过大/.test(detail)) {
      lines.push(`• 构建产物（如 dll）超过单文件上限时，会把同批认账打断；源码改动仍然有效。`)
    }
    lines.push(``)
    lines.push(`请你验收：`)
    lines.push(`1. 按下方「已编辑」卡片打开源码核对。`)
    lines.push(`2. 若页面仍异常，直接续改并说明仍看到的 URL 或截图。`)
    lines.push(``)
    lines.push(`如需微调或修 bug，直接说具体问题即可（小改续改，大改会先澄清）。`)
    return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n'
  }

  // 空跑：无同步/无删除，且没有有效源码改动——必须写本轮原因 + 可执行对策，禁止只报「未交付」
  if (!delivered && (job.status === 'succeeded' || job.status === 'failed')) {
    const diagnosis = diagnoseEmptyCodeRun(job)
    const lines: string[] = []
    lines.push(`## 本轮结论`)
    lines.push(``)
    const mark = job.status === 'failed' ? '❌' : '⚠'
    lines.push(
      `结果：${mark} 未完成` +
        (job.status === 'failed' ? `（写码空跑已拦截）。` : `。`) +
        `未向目标工程交付新代码。`,
    )
    lines.push(``)
    lines.push(`原因：`)
    lines.push(`• ${diagnosis.reason}`)
    lines.push(``)
    lines.push(`建议：`)
    for (const a of diagnosis.advice) lines.push(`• ${a}`)
    lines.push(``)
    lines.push(`改动：`)
    lines.push(`• 本轮同步文件数：0（请勿把过程文案当成已落盘改动）`)
    if (deferred.length) {
      lines.push(`• 另有范围外未处理 ${deferred.length} 个`)
    }
    lines.push(``)
    lines.push(`请你验收：`)
    lines.push(`1. 本轮没有同步，不要按过程里的「已改路由/菜单」去验交付。`)
    lines.push(`2. 按上方「建议」续改或核对运行环境；把任务做完为止，不要停在空跑结论上。`)
    lines.push(``)
    lines.push(`如需微调或修 bug，直接说具体问题即可（小改续改，大改会先澄清）。`)
    return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n'
  }

  const resultSec =
    pickSection(sections, ['结论', '任务结果', '一句话结论', '结果']) ||
    firstUsefulSentence(asst) ||
    String(job.detail || '').trim() ||
    '写码流程已结束。'

  const didSec =
    pickSection(sections, ['做了什么', '行为约定', '改动说明', '处理说明', '根因', '原因与处理']) ||
    pickSection(sections, ['改动文件', '变更文件'])

  const verifySec = pickSection(sections, ['如何验证', '验收', '验收步骤', '验证', '请确认'])

  const didBullets = bulletize(didSec, [
    deleted.length ? `已删除 ${deleted.length} 个相关文件/入口` : '',
    changed.length ? `已改动并同步相关文件 ${Math.max(changed.length, synced.length)} 处` : '',
    String(job.detail || '').trim(),
  ])

  const verifyBullets = bulletize(verifySec, [
    '打开系统对应页面，确认功能与菜单是否符合预期',
    deleted.length ? '确认已下线入口在菜单中消失，旧地址不再进入该功能' : '刷新前端后点进相关页面走一遍主流程',
    '若有筛选/导出/保存，各试一次关键路径',
    '如需调整，直接在本对话说明具体现象（可附图）',
  ])

  // 图二样式：短标签 + 冒号、段间空一行、改动用 • 列表。
  // 改动文件列表：不写进正文。交给 DSH 底座「已编辑 N 个文件」卡片（workspace/changes）。
  const shownAudit = dropFalseZeroDeleteClaim(job.delivery_audit, Boolean(inplaceRoot), deleted.length)
  const audit = shownAudit.audit
  const auditFailed = Boolean(audit && audit.ok === false)
  const svc = job.service_check
  // 只有指纹落盘失败才算「没有写码结果」；其余审计/服务问题只提示，不拦结论
  const fingerprintMiss = (audit?.checks || []).find(
    (check) => check.name === 'synced_bytes' && check.ok === false,
  )
  const hasCodingResult =
    job.status !== 'cancelled' &&
    !fingerprintMiss &&
    (synced.length > 0 || deleted.length > 0)
  const landed = hasCodingResult
  const landingText = [
    synced.length ? `已同步 ${synced.length} 个文件` : '',
    deleted.length ? `已删除 ${deleted.length} 个文件` : '',
  ].filter(Boolean).join('，')
  const serviceMiss = Boolean(svc && svc.required && !svc.skipped && svc.ok === false)
  // 有写码结果时不把审计/服务当成「验收未过」拦结论
  const verifyMiss = !hasCodingResult && (auditFailed || serviceMiss || Boolean(fingerprintMiss))
  const landedOk = hasCodingResult
  const resultOne = (
    landedOk
      ? `${landingText}。`
      : fingerprintMiss
        ? String(fingerprintMiss.detail || '落盘未完成').trim()
        : resultSec.replace(/^说明方案\s*/i, '').trim() || '写码流程已结束。'
  ).replace(/\s+/g, ' ')
  const didLines = didBullets.map((b) => b.replace(/\s+/g, ' ').trim()).filter(Boolean)
  const modelPoint = resultSec
    .replace(/^说明方案\s*/i, '')
    .replace(/\*\*/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  const changeLines = [...didLines]
  if (
    landed &&
    modelPoint &&
    !/^已完成[。.]?$/.test(modelPoint) &&
    !changeLines.some((line) => line.includes(modelPoint))
  ) {
    changeLines.unshift(modelPoint)
  }
  // 去掉「已新增 .env」这类易误解为已落盘的模型句子（敏感扣留时）
  const changeLinesSafe = heldSensitive.length
    ? changeLines.filter((line) => {
        const lower = line.toLowerCase()
        const mentionsHeld =
          [...heldBase].some((b) => b && lower.includes(String(b).toLowerCase())) ||
          [...heldSet].some((rel) => rel && line.includes(rel))
        if (!mentionsHeld) return true
        return /未同步|仅沙箱|安全拦截|不会写入|未进入真工程/.test(line)
      })
    : changeLines
  let verifyLines = verifyBullets.map((b) => b.replace(/\s+/g, ' ').trim()).filter(Boolean)
  // 模型常把「沙箱里写了 .env」写进验收步骤；有敏感扣留时改成以真工程为准，避免误判闸失效
  if (heldSensitive.length) {
    verifyLines = verifyLines.filter((line) => {
      const t = line.toLowerCase()
      if (t.includes('sandbox') || t.includes('沙箱')) return false
      for (const base of heldBase) {
        if (base && t.includes(base.toLowerCase())) return false
      }
      for (const rel of heldSet) {
        if (rel && line.includes(rel)) return false
      }
      return true
    })
    verifyLines.unshift(
      `确认真工程没有新增/改写敏感文件：${heldSensitive
        .slice(0, 6)
        .map((f) => `\`${f}\``)
        .join('、')}` + (heldSensitive.length > 6 ? ' 等' : ''),
    )
  }
  const status = job.status === 'cancelled'
    ? statusHeadline('cancelled')
    : landedOk
      ? '✅ 已完成'
      : statusHeadline(fingerprintMiss || verifyMiss || job.status === 'failed' ? 'failed' : job.status || '')
  // synced / deleted / changed 仍参与上方 didBullets 兜底与「未同步」告警；路径清单本身由底座卡片展示

  const lines: string[] = []
  lines.push(`## 本轮结论`)
  lines.push(``)
  lines.push(`结果：${status}。${resultOne}`)
  lines.push(``)
  if (audit && delivered) {
    const score = completionOf(audit)
    const softFails = (audit.checks || []).filter((c) => !c.ok)
    const scope = auditScopeLines(audit.checks || [], synced, Boolean(inplaceRoot))
    // 有写码结果：审计问题一律当提示，不写「未通过」拦结论
    if (hasCodingResult && softFails.length) {
      lines.push(
        `审计：⚠ 有提示` +
          (score ? ` 完成度 ${score.percent}%（${score.passed}/${score.total}）` : ''),
      )
      for (const line of scope) lines.push(line)
      for (const c of softFails) {
        const text = auditDetailForUser(String(c.detail || c.name || ''), Boolean(inplaceRoot))
        if (text) lines.push(`• 提示：${text}`)
      }
    } else if (auditFailed && !hasCodingResult) {
      lines.push(auditHeadline(false, true, score))
      for (const c of audit.checks || []) {
        const text = auditDetailForUser(String(c.detail || c.name || ''), Boolean(inplaceRoot))
        if (!text) continue
        lines.push(`• ${c.ok ? '通过' : '未过'}：${text}`)
      }
    } else if (audit.ok) {
      if (softFails.length) {
        lines.push(
          `审计：⚠ 通过（含环境提示）` +
            (score ? ` 完成度 ${score.percent}%（${score.passed}/${score.total}）` : ''),
        )
        for (const line of scope) lines.push(line)
        for (const c of softFails) {
          const text = auditDetailForUser(String(c.detail || c.name || ''), Boolean(inplaceRoot))
          if (text) lines.push(`• 提示：${text}`)
        }
      } else {
        lines.push(auditHeadline(true, scope.length > 0, score))
        for (const line of scope) lines.push(line)
      }
    }
    lines.push(``)
  }
  // 仅无写码结果时出「原因/建议」；有结果不拦结论
  const incomplete = job.status !== 'cancelled' && !hasCodingResult
  if (incomplete) {
    const hardFails = (audit?.checks || [])
      .filter((c) => !c.ok && !isAdvisoryAuditName(String(c.name || '')))
      .map((c) => ({ name: String(c.name || ''), detail: String(c.detail || '') }))
    const guide = incompleteGuide({
      inplace: Boolean(inplaceRoot),
      landingDetail: fingerprintMiss ? String(fingerprintMiss.detail || '落盘未完成') : '',
      auditFailed: Boolean(auditFailed && !hasCodingResult),
      serviceMiss: Boolean(serviceMiss && !hasCodingResult),
      hardFails,
      jobDetail: String(job.detail || ''),
    })
    lines.push(`原因：`)
    for (const r of guide.reasons) lines.push(`• ${r}`)
    lines.push(``)
    lines.push(`建议：`)
    for (const a of guide.advice) lines.push(`• ${a}`)
    lines.push(``)
  }
  const visitTable =
    job.status === 'cancelled' || verifyMiss
      ? []
      : buildVisitTableLines({
          workspace: job.workspace || '',
          changed: uniqPaths([
            ...(job.synced_files || []),
            ...(job.last_synced_files || []),
            ...(job.changed_files || []),
            ...(job.review_in_scope || []),
          ]),
          deleted,
        })
  const shownChanges =
    visitTable.length && changeLinesSafe.length > 2
      ? [...changeLinesSafe.slice(0, 2), '页面、地址、文件和接口见下方验收表']
      : changeLinesSafe
  lines.push(`改动：`)
  if (shownChanges.length) {
    for (const b of shownChanges) lines.push(`• ${b}`)
  } else {
    lines.push(`• 见上方结果说明`)
  }
  if (deferred.length) {
    const crit = criticalDeferredFiles(deferred)
    lines.push(``)
    lines.push(
      inplaceRoot
        ? `范围外已直改真工程（未纳入交付） ${deferred.length} 个：`
        : `范围外未同步 ${deferred.length} 个：`,
    )
    for (const f of deferred.slice(0, 15)) lines.push(`• \`${f}\``)
    if (deferred.length > 15) lines.push(`• …另有 ${deferred.length - 15} 个`)
    if (crit.length) {
      lines.push(
        inplaceRoot
          ? `⚠ 契约文件已直改未纳入交付（${crit.join(', ')}）：请用 Git 核对，并扩大可写范围后续改。`
          : `⚠ 契约文件未同步（${crit.join(', ')}）：易出现「页面已改但接口失败」。请扩大可写范围后续改，或在设置里补上 \`schemas.py\` / \`models.py\`。`,
      )
    }
  }

  if (heldSensitive.length) {
    lines.push(``)
    lines.push(
      inplaceRoot
        ? `安全警示（敏感文件已在真工程被改写） ${heldSensitive.length} 个：`
        : `安全拦截（仅沙箱、未同步真工程） ${heldSensitive.length} 个：`,
    )
    for (const f of heldSensitive.slice(0, 15)) lines.push(`• \`${f}\``)
    if (heldSensitive.length > 15) lines.push(`• …另有 ${heldSensitive.length - 15} 个`)
    lines.push(
      inplaceRoot
        ? `说明：方案 B 不做自动回滚；请立即核对上述密钥/环境文件，不需要则用 Git 撤销。`
        : `说明：敏感/密钥类文件不会写入目标工程；请勿按沙箱路径验收这些文件，以真工程为准。`,
    )
  }

  const sandboxSkipped = uniqPaths(job.sandbox_skipped_files || [])
  if (sandboxSkipped.length) {
    lines.push(``)
    lines.push(`未进入沙箱 ${sandboxSkipped.length} 个（拷贝超时/失败，Cursor 未读到）：`)
    for (const f of sandboxSkipped.slice(0, 15)) lines.push(`• \`${f}\``)
    if (sandboxSkipped.length > 15) lines.push(`• …另有 ${sandboxSkipped.length - 15} 个`)
  }

  // 已取消或验收未过：不再要求用户按成功路径去点
  if (job.status !== 'cancelled' && !verifyMiss) {
    lines.push(``)
    lines.push(`请你验收：`)
    if (visitTable.length) {
      lines.push(``)
      lines.push(...visitTable)
      lines.push(``)
      lines.push(`打开上表地址，核对页面是否与文件、接口一致。`)
    } else {
      for (let i = 0; i < verifyLines.length; i++) {
        lines.push(`${i + 1}. ${verifyLines[i]}`)
      }
    }
  }

  const beOffer = job.backend_restart
  const beHint = String(job.backend_restart_hint || '').trim()
  if (svc && svc.required && !svc.skipped) {
    lines.push(``)
    lines.push(`服务：`)
    if (svc.frontend) lines.push(`- 前端：${svc.frontend}`)
    if (svc.backend) lines.push(`- 后端：${svc.backend}`)
    if (svc.api) lines.push(`- 接口：${svc.api}`)
    const softRestart = /未自动重启|按工程方式|无法自动重启/.test(
      `${svc.detail || ''}${svc.backend || ''}`,
    )
    if (svc.ok && softRestart && svc.detail) lines.push(svc.detail)
    else if (svc.ok) lines.push(`可以打开页面看效果。`)
  } else if (beOffer && beOffer.offered) {
    lines.push(``)
    if (beOffer.executed && beOffer.started_at) {
      lines.push(
        `⚠ 后端已自动重启：本轮改了后端（端口 ${beOffer.port}），本机已新开终端执行重启。` +
          `${beOffer.last_detail ? `（${beOffer.last_detail}）` : ''}请稍候再打开页面验收。`,
      )
    } else if (beOffer.started_at && beOffer.executed === false) {
      lines.push(
        `⚠ 后端重启未执行成功（端口 ${beOffer.port}）：${beOffer.last_detail || '请点结论旁按钮重试'}。`,
      )
    } else {
      lines.push(
        `⚠ 后端将自动重启：本轮改了后端（端口 ${beOffer.port}），由本机写码服务执行重启（会新开终端窗），无需手工停起进程。`,
      )
    }
  } else if (beHint) {
    lines.push(``)
    lines.push(`⚠ ${beHint}`)
  }

  if (job.status === 'succeeded' && !synced.length && !deleted.length && deferred.length) {
    lines.push(``)
    lines.push(`⚠ 本轮未同步有效代码：请补充报错 URL/截图后继续，或说明要改的接口/页面路径。`)
  }

  lines.push(``)
  lines.push(`如需微调或修 bug，直接说具体问题即可（小改续改，大改会先澄清）。`)
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n'
}
