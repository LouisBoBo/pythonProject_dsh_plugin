/**
 * 输入栏「一体化」开关。缺文件、坏文件、非布尔都视为关闭。
 * 账本在宿主数据目录，不跟工程配置走，工作区 json 改不了这个开关。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { defaultDataRoot } from './config.js'

export const SWITCH_OFF_MESSAGE =
  '一体化需求开发未开启。请先打开输入栏的「一体化」开关，再使用此功能。'

export const COMPOSER_SWITCH_PORT = 18793

export function composerSwitchPath(root = defaultDataRoot()): string {
  return join(root, 'composer-switch.json')
}

export function readComposerSwitch(root = defaultDataRoot()): boolean {
  try {
    const raw = JSON.parse(readFileSync(composerSwitchPath(root), 'utf8')) as unknown
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
    return (raw as { enabled?: unknown }).enabled === true
  } catch {
    return false
  }
}

export function writeComposerSwitch(enabled: boolean, root = defaultDataRoot()): void {
  const file = composerSwitchPath(root)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify({ enabled: enabled === true }), 'utf8')
}

/** 关闭时返回拒绝文案；打开时返回空串。 */
export function composerSwitchBlock(root = defaultDataRoot()): string {
  return readComposerSwitch(root) ? '' : SWITCH_OFF_MESSAGE
}

export type SwitchUpdate = { ok: true; enabled: boolean } | { ok: false }

export function parseSwitchUpdate(body: unknown): SwitchUpdate {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false }
  const enabled = (body as { enabled?: unknown }).enabled
  if (typeof enabled !== 'boolean') return { ok: false }
  return { ok: true, enabled }
}
