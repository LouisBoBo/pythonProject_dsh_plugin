/**
 * 读一体化输入栏开关。只认 JSON 布尔 true。
 * 路径与 dsh-dev-pipeline 的 composer-switch.json 相同，不在这里写开关。
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

function expandHome(value: string): string {
  const s = String(value || '').trim()
  if (!s) return s
  if (s === '~') return homedir()
  if (s.startsWith('~/') || s.startsWith('~\\')) return resolve(homedir(), s.slice(2))
  return s
}

/** 与桌面安装版一致：优先 DSH_HOME，否则认 %LOCALAPPDATA%/ZR_DSH/dsh-home，再退 ~/.dsh。 */
export function dshHome(): string {
  const fromEnv = String(process.env.DSH_HOME || '').trim()
  if (fromEnv) return expandHome(fromEnv)
  const local = String(process.env.LOCALAPPDATA || '').trim()
  if (local) {
    const zr = join(local, 'ZR_DSH', 'dsh-home')
    if (existsSync(zr)) return zr
  }
  return join(homedir(), '.dsh')
}

export function pipelineComposerSwitchPath(): string {
  return join(dshHome(), 'dev-pipeline', 'composer-switch.json')
}

export function readPipelineComposerSwitch(file = pipelineComposerSwitchPath()): boolean {
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
    return (raw as { enabled?: unknown }).enabled === true
  } catch {
    return false
  }
}
