import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, parse, resolve, sep } from 'node:path'
import { PortraitError } from './types.js'

export interface ResolvedWorkspace {
  path: string
  key: string
}

export function resolveWorkspace(raw: string): ResolvedWorkspace {
  const text = String(raw || '').trim()
  if (!text || text.includes('\0')) {
    throw new PortraitError('directory_invalid', '目录为空')
  }
  const expanded = text.replace(/^~(?=$|[/\\])/, homedir())
  if (!isAbsolute(expanded)) {
    throw new PortraitError('directory_invalid', '需要工作区绝对路径')
  }
  const abs = resolve(expanded)
  if (!existsSync(abs)) {
    throw new PortraitError('directory_invalid', '目录不存在')
  }
  let real = ''
  try {
    real = realpathSync(abs)
  } catch {
    throw new PortraitError('directory_invalid', '目录无法解析')
  }
  let info
  try {
    info = statSync(real)
  } catch {
    throw new PortraitError('directory_invalid', '目录无法读取')
  }
  if (!info.isDirectory()) {
    throw new PortraitError('directory_invalid', '不是目录')
  }
  if (isBlocked(real)) {
    throw new PortraitError('directory_invalid', '这个目录不能当作项目')
  }
  const key = process.platform === 'win32' ? real.toLowerCase() : real
  return { path: real, key }
}

function isBlocked(real: string): boolean {
  if (real === resolve(homedir())) return true
  return resolve(real) === resolve(parse(real).root)
}

export function isRealDirectory(path: string): boolean {
  try {
    const info = lstatSync(path)
    return info.isDirectory() && !info.isSymbolicLink()
  } catch {
    return false
  }
}

export function isRealFile(path: string): boolean {
  try {
    const info = lstatSync(path)
    return info.isFile() && !info.isSymbolicLink()
  } catch {
    return false
  }
}
