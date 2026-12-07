/**
 * 一次性问答：给流水线的 PRD / 计划 / 复核用。
 * 在空临时目录里跑 Cursor SDK，提示词禁止改文件、禁止跑命令。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { runCursorLocal } from './runner.js'

const ASK_RULE =
  '只输出最终答案正文。禁止创建、修改、删除任何文件，禁止执行命令，禁止调用工具。'

export async function askCursorOnce(opts: {
  apiKey: string
  model?: string
  system?: string
  prompt: string
}): Promise<string> {
  const prompt = [String(opts.system || '').trim(), ASK_RULE, String(opts.prompt || '').trim()]
    .filter(Boolean)
    .join('\n\n')
  if (!prompt.trim()) throw new Error('Cursor SDK 问答缺少 prompt')
  const sandbox = mkdtempSync(join(tmpdir(), 'cchat-ask-'))
  try {
    const result = await runCursorLocal({
      sandbox,
      apiKey: opts.apiKey,
      prompt,
      model: opts.model,
      phase: 'ops',
      absoluteMaxMs: 90_000,
      idleMs: 45_000,
      onEvent() {},
      isCancel: () => false,
    })
    const text = String(result.text || '').trim()
    if (!result.ok || !text) {
      throw new Error(result.error || 'Cursor SDK 未返回文本')
    }
    return text
  } finally {
    rmSync(sandbox, { recursive: true, force: true })
  }
}
