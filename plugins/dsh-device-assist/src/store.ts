import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ReportRecord } from './types.js'
import {
  assertPathInside,
  ensurePrivateDir,
  ensurePrivateFile,
  safeFileToken,
  writeJsonAtomic,
} from './util.js'

type StoreShape = {
  reports: ReportRecord[]
}

function storePath(dataRoot: string): string {
  return join(dataRoot, 'reports-index.json')
}

function empty(): StoreShape {
  return { reports: [] }
}

export function loadStore(dataRoot: string): StoreShape {
  ensurePrivateDir(dataRoot)
  const file = storePath(dataRoot)
  if (!existsSync(file)) return empty()
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as StoreShape
    if (!raw || !Array.isArray(raw.reports)) return empty()
    return { reports: raw.reports }
  } catch {
    return empty()
  }
}

function saveStore(dataRoot: string, store: StoreShape): void {
  writeJsonAtomic(storePath(dataRoot), store)
}

export function listReports(dataRoot: string): ReportRecord[] {
  return loadStore(dataRoot).reports.slice().sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
}

export function getReport(dataRoot: string, id: string): ReportRecord | null {
  const safeId = safeFileToken(id)
  return loadStore(dataRoot).reports.find((r) => r.id === id || r.id === safeId) || null
}

export function addReport(dataRoot: string, report: ReportRecord): ReportRecord {
  const store = loadStore(dataRoot)
  store.reports = [report, ...store.reports.filter((r) => r.id !== report.id)].slice(0, 100)
  saveStore(dataRoot, store)
  return report
}

function reportMarkdownPath(dataRoot: string, id: string): string {
  const dir = join(dataRoot, 'reports')
  ensurePrivateDir(dir)
  const safeId = safeFileToken(id)
  return assertPathInside(dir, join(dir, `${safeId}.md`))
}

export function writeReportFile(dataRoot: string, id: string, markdown: string): string {
  const path = reportMarkdownPath(dataRoot, id)
  writeFileSync(path, markdown, { encoding: 'utf8', mode: 0o600 })
  ensurePrivateFile(path)
  return path
}

export function readReportMarkdown(dataRoot: string, id: string): string | null {
  const rec = getReport(dataRoot, id)
  if (!rec) return null
  // 不信任 index 里的绝对 path：只读 dataRoot/reports 下与 id 对应的文件
  let path: string
  try {
    path = reportMarkdownPath(dataRoot, rec.id)
  } catch {
    return null
  }
  if (!existsSync(path)) return null
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}
