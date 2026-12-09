/**
 * 部署/回退审计用操作者：显示登录用户名称。
 * 权威：工作助手桌面 local-login/session.json；兜底 WorkBuddy auth/active.json。
 * 不设权限闸门。
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** 产品约定（P1）：当前不做分环境权限，任何登录/未登录均可部署与回退。 */
export const DEPLOY_PERMISSION_POLICY = 'unrestricted' as const

export function resolveActiveOperator(
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
  now = Date.now(),
): string {
  const fromDesktop = readDesktopDisplayName(env, home, now)
  if (fromDesktop) return fromDesktop
  return readEngineDisplayName(env, home, now)
}

function readDesktopDisplayName(env: NodeJS.ProcessEnv, home: string, now: number): string {
  for (const dir of desktopLoginDirs(env, home)) {
    const file = join(dir, 'session.json')
    if (!existsSync(file)) continue
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
      const username = String(raw.username || '').trim()
      if (!username) continue
      const exp = Number(raw.expiresAt)
      if (!Number.isFinite(exp) || exp <= 0) continue
      const expMs = exp > 1e12 ? exp : exp * 1000
      if (expMs <= now) continue
      const displayName = String(raw.displayName || '').trim()
      return sanitizeOperator(displayName || username)
    } catch {
      /* next */
    }
  }
  return ''
}

function readEngineDisplayName(env: NodeJS.ProcessEnv, home: string, now: number): string {
  let bestLabel = ''
  let bestMtime = -1
  let bestFresh = false
  for (const root of workBuddyDataRoots(env, home)) {
    const path = join(root, 'auth', 'active.json')
    let mtime = -1
    try {
      mtime = statSync(path).mtimeMs
    } catch {
      continue
    }
    try {
      const raw = JSON.parse(readFileSync(path, 'utf8')) as {
        id?: string
        user_id?: string
        username?: string
        name?: string
        display_name?: string
        exp?: number
      }
      const id = String(raw.id || raw.user_id || '').trim()
      if (!id && !raw.username) continue
      const exp = Number(raw.exp)
      const fresh = !(Number.isFinite(exp) && exp > 0 && exp * 1000 <= now)
      const label = String(raw.display_name || raw.name || raw.username || id).trim()
      if (!label) continue
      // 优先未过期；同级取较新文件
      if (bestLabel && bestFresh && !fresh) continue
      if (bestLabel && fresh === bestFresh && mtime < bestMtime) continue
      bestLabel = sanitizeOperator(label)
      bestMtime = mtime
      bestFresh = fresh
    } catch {
      /* next */
    }
  }
  return bestLabel
}

function sanitizeOperator(raw: string): string {
  return String(raw || '')
    .replace(/[\r\n\t]/g, ' ')
    .trim()
    .slice(0, 80)
}

function desktopLoginDirs(env: NodeJS.ProcessEnv, home: string): string[] {
  const out: string[] = []
  const push = (path: string) => {
    if (path && !out.includes(path)) out.push(path)
  }
  const appData = (env.APPDATA || '').trim()
  if (appData) push(join(appData, '@deepseek-ai', 'dsh-desktop', 'local-login'))
  push(join(home, 'Library', 'Application Support', '@deepseek-ai', 'dsh-desktop', 'local-login'))
  push(join(home, 'AppData', 'Roaming', '@deepseek-ai', 'dsh-desktop', 'local-login'))
  return out
}

function workBuddyDataRoots(env: NodeJS.ProcessEnv, home: string): string[] {
  const out: string[] = []
  const push = (path: string) => {
    if (path && !out.includes(path) && existsSync(path)) out.push(path)
  }
  const appData = (env.APPDATA || '').trim()
  const dsh = (env.DSH_HOME || '').trim() || join(home, '.dsh')
  const desktops: string[] = []
  if (appData) desktops.push(join(appData, 'zr-workbuddy-desktop'))
  desktops.push(join(home, 'Library', 'Application Support', 'zr-workbuddy-desktop'))
  for (const desktop of desktops) {
    push(join(desktop, 'persist', 'engine-data'))
    push(join(desktop, 'runtime-app', 'apps', 'zr-workbuddy', 'engine', 'data'))
    push(join(desktop, 'dsh-home', 'link', 'DSH-ZR-WorkBuddy', 'apps', 'zr-workbuddy', 'engine', 'data'))
  }
  push(join(dsh, 'link', 'DSH-ZR-WorkBuddy', 'apps', 'zr-workbuddy', 'engine', 'data'))
  push(join(home, '.dsh', 'link', 'DSH-ZR-WorkBuddy', 'apps', 'zr-workbuddy', 'engine', 'data'))
  return out
}
