/** 变更范围：路径净化、库/二进制过滤、写码前后基线对齐。 */

import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, lstatSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'

import { readCheckpointBlob } from './checkpoint.js'
import { gitStatus, git, isGitRepo } from './exec.js'
import type { ScopeBaseline } from './types.js'
import { insideWorkspace } from './workspace.js'

const CONTENT_SHA = /^[a-f0-9]{40}$/

const DB_NAMES = new Set(['erp.db', 'data.db', 'app.db'])
const DB_SUFFIXES = ['.db', '.sqlite', '.sqlite3', '.db-journal', '.db-wal', '.db-shm']
const BLOCKED_SEGMENTS = new Set(['.venv', 'node_modules', '__pycache__', 'dist', '.git'])

/** 数据库/缓存/依赖目录都不属于源码交付面。 */
export function isDbOrBinaryPath(raw: string): boolean {
  const p = String(raw || '').replace(/\\/g, '/').toLowerCase().trim()
  if (!p) return true
  if (DB_SUFFIXES.some((x) => p.endsWith(x))) return true
  const name = p.split('/').pop() || ''
  if (DB_NAMES.has(name)) return true
  return p.split('/').some((seg) => BLOCKED_SEGMENTS.has(seg))
}

/**
 * 相对路径净化：拒绝绝对路径、`..`、NUL/换行、git pathspec magic（`:` 开头）
 * 和 `.git` 目录，防止插件回传的路径把 `git add` 带到工程外或扩大范围。
 */
export function sanitizeRelPath(workspace: string, raw: unknown): string {
  let p = String(raw || '').trim().replace(/\\/g, '/')
  if (!p || p.length > 400) return ''
  if (p.includes('\u0000') || /[\r\n]/.test(p)) return ''
  if (p.startsWith('/') || /^[A-Za-z]:/.test(p) || p.startsWith('~')) return ''
  if (p.startsWith(':')) return ''
  while (p.startsWith('./')) p = p.slice(2)
  if (!p || p === '.' || p === '..') return ''
  const segments = p.split('/').filter(Boolean)
  if (!segments.length) return ''
  if (segments.some((s) => s === '.' || s === '..')) return ''
  if (segments.some((s) => s.toLowerCase() === '.git')) return ''
  const rel = segments.join('/')
  return insideWorkspace(workspace, rel) ? rel : ''
}

/** 净化 + 去重 + 过滤数据库/二进制路径。 */
export function filterScopePaths(workspace: string, paths: unknown): string[] {
  if (!Array.isArray(paths)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of paths) {
    if (typeof raw !== 'string') continue
    const rel = sanitizeRelPath(workspace, raw)
    if (!rel || isDbOrBinaryPath(rel) || seen.has(rel)) continue
    seen.add(rel)
    out.push(rel)
    if (out.length >= 500) break
  }
  return out
}

function hashPath(abs: string): string {
  try {
    const st = statSync(abs)
    if (!st.isFile()) return 'nonfile'
    if (st.size > 8 * 1024 * 1024) {
      return `big:${st.size}:${Math.floor(st.mtimeMs)}`
    }
    return createHash('sha1').update(readFileSync(abs)).digest('hex')
  } catch {
    return 'missing'
  }
}

/** git status 默认把整目录未跟踪收敛成 `dir/`；展开成文件才能做基线对齐。 */
async function expandStatusPaths(
  workspace: string,
  rel: string,
  code: string,
  signal?: AbortSignal,
): Promise<string[]> {
  if (code !== '??') return [rel]
  try {
    if (!statSync(resolve(workspace, rel)).isDirectory()) return [rel]
  } catch {
    return []
  }
  const out = await git(['ls-files', '--others', '--exclude-standard', '-z', '--', rel], workspace, {
    timeoutMs: 30_000,
    signal,
  })
  if (out.exit_code !== 0) return []
  return out.stdout.split('\u0000').filter(Boolean).slice(0, 500)
}

/** 记录写码前工作区脏文件及内容指纹；干净路径不入基线。 */
export async function snapshotScope(
  workspace: string,
  signal?: AbortSignal,
): Promise<ScopeBaseline> {
  const baseline: ScopeBaseline = {
    git: await isGitRepo(workspace),
    paths: {},
    created_at: new Date().toISOString(),
  }
  if (!baseline.git) return baseline
  for (const row of await gitStatus(workspace, signal)) {
    const baseRel = sanitizeRelPath(workspace, row.path)
    if (!baseRel) continue
    for (const rel of await expandStatusPaths(workspace, baseRel, row.code, signal)) {
      if (!sanitizeRelPath(workspace, rel)) continue
      baseline.paths[rel] = hashPath(resolve(workspace, rel))
    }
  }
  return baseline
}

export interface ScopeDelta {
  /** 本次写码真正落盘的变更（含原脏文件被继续修改）。 */
  changed: string[]
  deleted: string[]
  /** changed + deleted，已净化过滤。 */
  all: string[]
  /** 基线里已存在、内容未变的脏文件，不计入本次改动。 */
  untouched_baseline: string[]
}

/**
 * 当前工作区相对基线的增量。
 * 基线内且内容指纹未变的文件视为用户原有改动，不进入本次审码/提交范围。
 */
export async function deltaSinceBaseline(
  workspace: string,
  baseline: ScopeBaseline | undefined,
  signal?: AbortSignal,
): Promise<ScopeDelta> {
  const delta: ScopeDelta = {
    changed: [],
    deleted: [],
    all: [],
    untouched_baseline: [],
  }
  if (!baseline?.git) return delta
  const rows = await gitStatus(workspace, signal)
  for (const row of rows) {
    const baseRel = sanitizeRelPath(workspace, row.path)
    if (!baseRel) continue
    for (const rel of await expandStatusPaths(workspace, baseRel, row.code, signal)) {
      if (!sanitizeRelPath(workspace, rel) || isDbOrBinaryPath(rel)) continue
      const before = baseline.paths[rel]
      const now = hashPath(resolve(workspace, rel))
      if (before !== undefined && before === now) {
        delta.untouched_baseline.push(rel)
        continue
      }
      const exists = existsSync(resolve(workspace, rel))
      const deleted = row.code.includes('D') || !exists
      if (deleted) delta.deleted.push(rel)
      else delta.changed.push(rel)
    }
  }
  delta.all = [...new Set([...delta.changed, ...delta.deleted])]
  return delta
}

/** 基线里有内容指纹的文件，当前内容对不上的路径。 */
export function baselineDrift(workspace: string, baseline: ScopeBaseline): string[] {
  const bad: string[] = []
  for (const [rel, want] of Object.entries(baseline.paths)) {
    if (!CONTENT_SHA.test(want)) continue
    const safe = sanitizeRelPath(workspace, rel)
    if (!safe || hashPath(resolve(workspace, safe)) !== want) bad.push(safe || rel)
  }
  return bad
}

export interface RestoreReport {
  restored: string[]
  deleted: string[]
  skipped: string[]
  mismatched: string[]
}

function realInside(workspace: string, abs: string): boolean {
  try {
    const root = realpathSync(resolve(workspace))
    const real = realpathSync(abs)
    return real === root || real.startsWith(`${root}${sep}`)
  } catch {
    return false
  }
}

function parentInside(workspace: string, abs: string): boolean {
  try {
    const root = realpathSync(resolve(workspace))
    const parent = realpathSync(dirname(abs))
    return parent === root || parent.startsWith(`${root}${sep}`)
  } catch {
    return false
  }
}

/** 只删除工程内的普通文件，不跟随符号链接，不删目录。 */
function removeNewFile(workspace: string, rel: string): boolean {
  const safe = sanitizeRelPath(workspace, rel)
  if (!safe) return false
  const abs = resolve(workspace, safe)
  if (!insideWorkspace(workspace, safe)) return false
  let st: ReturnType<typeof lstatSync>
  try {
    st = lstatSync(abs)
  } catch {
    return false
  }
  if (st.isSymbolicLink() || !st.isFile()) return false
  if (!realInside(workspace, abs)) return false
  unlinkSync(abs)
  return true
}

/** 把内容写回工程内的普通文件。已存在的符号链接不覆盖。 */
function writeRestoredFile(workspace: string, rel: string, body: Buffer): boolean {
  const safe = sanitizeRelPath(workspace, rel)
  if (!safe) return false
  const abs = resolve(workspace, safe)
  if (!insideWorkspace(workspace, safe) || !parentInside(workspace, abs)) return false
  if (existsSync(abs)) {
    try {
      const st = lstatSync(abs)
      if (st.isSymbolicLink() || !st.isFile()) return false
    } catch {
      return false
    }
    if (!realInside(workspace, abs)) return false
  }
  const tmp = join(dirname(abs), `.restore-${process.pid}.tmp`)
  writeFileSync(tmp, body)
  copyFileSync(tmp, abs)
  unlinkSync(tmp)
  return true
}

/**
 * 按基线把这次改动收回。
 * 基线里有内容、但现在对不上的文件会写回，包括已经提交、工作区干净的文件。
 * 本次新增的文件只在 git 增量里删除。不在基线里的文件不动。
 */
export async function restoreScope(
  workspace: string,
  baseline: ScopeBaseline,
  opts: { dryRun?: boolean; dataRoot: string; checkpointId: string },
): Promise<RestoreReport> {
  const report: RestoreReport = { restored: [], deleted: [], skipped: [], mismatched: [] }
  const current = await deltaSinceBaseline(workspace, baseline)
  for (const rel of current.all) {
    const safe = sanitizeRelPath(workspace, rel)
    if (!safe || isDbOrBinaryPath(safe)) {
      report.skipped.push(rel)
      continue
    }
    const want = baseline.paths[safe] ?? baseline.paths[rel]
    if (want === undefined) {
      if (opts.dryRun || removeNewFile(workspace, safe)) report.deleted.push(safe)
      else report.skipped.push(safe)
      continue
    }
    if (!CONTENT_SHA.test(want)) {
      report.skipped.push(safe)
      continue
    }
    const blob = readCheckpointBlob(opts.dataRoot, opts.checkpointId, want)
    if (!blob) {
      report.mismatched.push(safe)
      continue
    }
    if (opts.dryRun) {
      report.restored.push(safe)
      continue
    }
    if (!writeRestoredFile(workspace, safe, blob) || hashPath(resolve(workspace, safe)) !== want) {
      report.mismatched.push(safe)
      continue
    }
    report.restored.push(safe)
  }
  for (const [rel, want] of Object.entries(baseline.paths)) {
    if (!CONTENT_SHA.test(want)) continue
    const safe = sanitizeRelPath(workspace, rel)
    if (!safe || isDbOrBinaryPath(safe)) continue
    if (current.all.includes(safe) || current.all.includes(rel)) continue
    if (hashPath(resolve(workspace, safe)) === want) continue
    const blob = readCheckpointBlob(opts.dataRoot, opts.checkpointId, want)
    if (!blob) {
      report.mismatched.push(safe)
      continue
    }
    if (opts.dryRun) {
      report.restored.push(safe)
      continue
    }
    if (!writeRestoredFile(workspace, safe, blob) || hashPath(resolve(workspace, safe)) !== want) {
      report.mismatched.push(safe)
      continue
    }
    report.restored.push(safe)
  }
  return report
}
