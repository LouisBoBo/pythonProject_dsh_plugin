/**
 * 开 PR 前的本批审码。只通过相邻的 dsh-cursor-chat 调用现有引擎，不改审码插件源码。
 * 高危条目带回写码修复；审码不可用只记 unavailable，不当成高危。
 */

import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { fileURLToPath } from 'node:url'

import type { BatchFinding, BatchReviewState } from './types.js'

export const REVIEW_UNAVAILABLE = 'REVIEW_UNAVAILABLE'

export interface BatchReviewRecord extends BatchReviewState {
  unavailable?: boolean
  summary?: string
}

export type BatchReviewRunner = (opts: {
  workspace: string
  files: string[]
}) => Promise<BatchReviewRecord>

let testRunner: BatchReviewRunner | null = null

/** 仅自检注入。正式路径走相邻的对话写码插件。 */
export function setBatchReviewRunnerForTest(runner: BatchReviewRunner | null): void {
  testRunner = runner
}

function peerReviewModule(): string {
  const here = dirname(fileURLToPath(import.meta.url))
  const candidates = [
    join(here, '..', '..', 'dsh-cursor-chat', 'lib', 'gitDeliverReview.js'),
    join(here, '..', 'node_modules', '@zhongruan', 'dsh-cursor-chat', 'lib', 'gitDeliverReview.js'),
  ]
  for (const path of candidates) {
    if (existsSync(path)) return path
  }
  return ''
}

function asFindings(raw: unknown): BatchFinding[] {
  if (!Array.isArray(raw)) return []
  const out: BatchFinding[] = []
  for (const row of raw) {
    if (!row || typeof row !== 'object') continue
    const item = row as {
      file?: unknown
      severity?: unknown
      title?: unknown
      line?: unknown
      description?: unknown
      fix_suggestion?: unknown
      fix?: unknown
    }
    const file = String(item.file || '').trim()
    if (!file) continue
    const line = Number(item.line)
    const description = String(item.description || '').trim()
    const suggestion = String(item.fix_suggestion || item.fix || '').trim()
    out.push({
      file,
      severity: String(item.severity || '').trim(),
      title: String(item.title || '').trim(),
      line: Number.isFinite(line) && line > 0 ? line : undefined,
      description: description || undefined,
      fix_suggestion: suggestion || undefined,
    })
  }
  return out.slice(0, 80)
}

async function runPeerReview(workspace: string, files: string[]): Promise<BatchReviewRecord> {
  const path = peerReviewModule()
  if (!path) {
    return {
      unavailable: true,
      high_count: 0,
      findings: [],
      summary: '未找到对话写码插件的本批审码入口',
    }
  }
  try {
    const mod = (await import(pathToFileURL(path).href)) as {
      runBatchCodeReview?: (opts: {
        workspace: string
        files: string[]
        focus?: string
      }) => Promise<{
        unavailable?: boolean
        high_count?: number
        findings?: unknown
        high_findings?: unknown
        summary?: string
        detail?: string
        passed?: boolean
      }>
    }
    if (typeof mod.runBatchCodeReview !== 'function') {
      return {
        unavailable: true,
        high_count: 0,
        findings: [],
        summary: '对话写码插件未导出 runBatchCodeReview',
      }
    }
    const result = await mod.runBatchCodeReview({
      workspace,
      files,
      focus: `流水线开 PR 前本批审码：仅审 ${files.length} 个文件，有高危须挡`,
    })
    const findings = asFindings(
      Array.isArray(result.findings) && result.findings.length > 0 ? result.findings : result.high_findings,
    )
    if (result.unavailable) {
      return {
        unavailable: true,
        high_count: 0,
        findings,
        summary: String(result.detail || result.summary || '本批审码不可用').slice(0, 400),
      }
    }
    const high = Number(result.high_count)
    return {
      unavailable: false,
      high_count: Number.isFinite(high) && high >= 0 ? high : 0,
      findings,
      summary: String(result.summary || result.detail || '').slice(0, 400),
    }
  } catch (err) {
    return {
      unavailable: true,
      high_count: 0,
      findings: [],
      summary: `本批审码调用失败：${String((err as Error)?.message || err).slice(0, 300)}`,
    }
  }
}

/** 对本批改动跑审码。文件为空时记通过且可用，不拉引擎。 */
export async function collectBatchReview(workspace: string, files: string[]): Promise<BatchReviewRecord> {
  const scoped = [...new Set(files.map((item) => String(item || '').trim().replace(/\\/g, '/')).filter(Boolean))]
  if (scoped.length === 0) {
    return { unavailable: false, high_count: 0, findings: [], summary: '本批无可审文件' }
  }
  if (testRunner) return testRunner({ workspace, files: scoped })
  return runPeerReview(workspace, scoped)
}
