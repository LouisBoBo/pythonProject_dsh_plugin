/**
 * 模拟部署宿主（仅联调）。
 * 正式上传/回退 API 到位后：关掉 mockProjectRelease，改接真适配器即可，本文件可删或留作自检。
 *
 * 本机目录：%USERPROFILE%\.zhongruan\cursor-chat\mock-project-release-host\<环境>\<端>\<插件名>\
 * 不碰真实 6684 / Web 宿主。
 */

import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, join, relative, resolve, sep } from 'node:path'
import type { RestoreAdapter, UploadAdapter } from './projectRelease.js'

export const MOCK_HOST_MARKER = 'mock-project-release'
const SEED_NAME = '__mock_seed.txt'

export function mockHostRoot(dataRoot: string): string {
  return join(dataRoot, 'mock-project-release-host')
}

export function isMockProjectReleaseEnabled(opts: {
  mockProjectRelease?: boolean
  env?: NodeJS.ProcessEnv
}): boolean {
  const env = opts.env || process.env
  const raw = String(env.CURSOR_CHAT_MOCK_PROJECT_RELEASE || '').trim().toLowerCase()
  if (raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on') return true
  if (raw === '0' || raw === 'false' || raw === 'no' || raw === 'off') return false
  return opts.mockProjectRelease === true
}

export function livePluginDir(
  dataRoot: string,
  end: 'Server' | 'Web' | 'App',
  name: string,
  target: '开发' | '正式',
): string {
  const safeName = sanitizeSegment(name)
  const safeTarget = target === '正式' ? '正式' : '开发'
  return join(mockHostRoot(dataRoot), safeTarget, end, safeName)
}

function sanitizeSegment(value: string): string {
  const s = String(value || '').trim()
  if (!s || s.includes('..') || s.includes('/') || s.includes('\\') || s.includes('\0')) {
    return '_invalid'
  }
  return s
}

/** 上传适配器：先备份模拟线上物到 snapshotDir，再把本机包拷进模拟宿主。 */
export function createMockUploadAdapter(dataRoot: string): UploadAdapter {
  return async ({ end, name, target, artifactDir, snapshotDir }) => {
    const live = livePluginDir(dataRoot, end, name, target)
    mkdirSync(live, { recursive: true })
    mkdirSync(snapshotDir, { recursive: true })
    ensureSeed(live, end, name, target)
    clearDirContents(snapshotDir)
    copyTree(live, snapshotDir)
    clearDirContents(live)
    publishArtifact(end, name, artifactDir, live)
    writeFileSync(
      join(live, '__mock_deploy.json'),
      JSON.stringify(
        {
          mock: true,
          marker: MOCK_HOST_MARKER,
          end,
          name,
          target,
          deployed_at: new Date().toISOString(),
          note: '模拟宿主部署成功；正式 API 接通后将替换本适配器',
        },
        null,
        2,
      ),
      'utf8',
    )
    return { configured: true, ok: true }
  }
}

/** 回退适配器：用快照覆盖模拟宿主。 */
export function createMockRestoreAdapter(dataRoot: string): RestoreAdapter {
  return async ({ end, name, target, snapshotDir }) => {
    const live = livePluginDir(dataRoot, end, name, target)
    mkdirSync(live, { recursive: true })
    if (!dirHasAnyFile(snapshotDir)) {
      return { ok: false, reason: '模拟快照为空' }
    }
    clearDirContents(live)
    copyTree(snapshotDir, live)
    writeFileSync(
      join(live, '__mock_rollback.json'),
      JSON.stringify(
        {
          mock: true,
          marker: MOCK_HOST_MARKER,
          end,
          name,
          target,
          rolled_back_at: new Date().toISOString(),
          note: '模拟宿主已回退；正式 API 接通后将替换本适配器',
        },
        null,
        2,
      ),
      'utf8',
    )
    return { ok: true }
  }
}

export function mockLiveStatus(
  dataRoot: string,
  end: 'Server' | 'Web' | 'App',
  name: string,
  target: '开发' | '正式',
): { mock: true; live_dir_rel: string; files: string[] } {
  const live = livePluginDir(dataRoot, end, name, target)
  const root = mockHostRoot(dataRoot)
  const rel = existsSync(live) ? relative(root, live).split(sep).join('/') : ''
  return {
    mock: true,
    live_dir_rel: rel,
    files: existsSync(live) ? listRelFiles(live) : [],
  }
}

/** 模拟「对方上传 API」请求体校验（便于对照正式接口字段）。 */
export function parseMockUploadApiBody(body: unknown): {
  end: 'Server' | 'Web' | 'App'
  name: string
  target: '开发' | '正式'
  release_id: string
} | null {
  if (!body || typeof body !== 'object') return null
  const row = body as Record<string, unknown>
  if (row.end !== 'Server' && row.end !== 'Web' && row.end !== 'App') return null
  const name = String(row.name || '').trim()
  if (!name || name.includes('/') || name.includes('\\') || name.includes('..')) return null
  const target = row.target === '正式' ? '正式' : row.target === '开发' || !row.target ? '开发' : ''
  if (!target) return null
  const releaseId = String(row.release_id || '')
  if (!/^rel_[a-f0-9]{16}$/.test(releaseId)) return null
  return { end: row.end, name, target, release_id: releaseId }
}

function ensureSeed(live: string, end: string, name: string, target: string): void {
  if (dirHasAnyFile(live)) return
  writeFileSync(
    join(live, SEED_NAME),
    `mock-seed\nend=${end}\nname=${name}\ntarget=${target}\ncreated=${new Date().toISOString()}\n`,
    'utf8',
  )
}

function publishArtifact(
  end: 'Server' | 'Web' | 'App',
  name: string,
  artifactDir: string,
  live: string,
): void {
  if (end === 'Web') {
    const dist = join(artifactDir, 'dist')
    if (existsSync(dist) && statSync(dist).isDirectory()) {
      copyTree(dist, live)
      return
    }
    throw new Error('web dist missing')
  }
  if (end === 'App') {
    const zipName = `dist@${name}.zip`
    const zip = join(artifactDir, zipName)
    if (!existsSync(zip) || !statSync(zip).isFile()) throw new Error('app zip missing')
    cpSync(zip, join(live, zipName))
    return
  }
  const prefer = `${name}.dll`
  const names = readdirSync(artifactDir).filter((n) => n.toLowerCase().endsWith('.dll'))
  const dll = names.includes(prefer) ? prefer : names[0]
  if (!dll) throw new Error('server dll missing')
  cpSync(join(artifactDir, dll), join(live, dll))
}

function clearDirContents(dir: string): void {
  if (!existsSync(dir)) return
  for (const name of readdirSync(dir)) {
    rmSync(join(dir, name), { recursive: true, force: true })
  }
}

function copyTree(from: string, to: string): void {
  if (!existsSync(from)) return
  mkdirSync(to, { recursive: true })
  for (const name of readdirSync(from)) {
    if (!name || name.includes('..')) continue
    const src = join(from, name)
    const dst = join(to, name)
    const st = statSync(src)
    if (st.isDirectory()) copyTree(src, dst)
    else cpSync(src, dst)
  }
}

function dirHasAnyFile(dir: string): boolean {
  try {
    return listRelFiles(dir).length > 0
  } catch {
    return false
  }
}

function listRelFiles(root: string, base = root): string[] {
  const out: string[] = []
  for (const name of readdirSync(root)) {
    if (!name || name.includes('..')) continue
    const full = join(root, name)
    const st = statSync(full)
    if (st.isDirectory()) out.push(...listRelFiles(full, base))
    else out.push(relative(base, full).split(sep).join('/'))
  }
  return out.sort()
}

/** 防止测到路径逃逸（自检用）。 */
export function assertInsideMockHost(dataRoot: string, absPath: string): boolean {
  const root = resolve(mockHostRoot(dataRoot))
  const real = resolve(absPath)
  const rel = relative(root, real)
  return !!rel && !rel.startsWith('..') && !rel.includes(`..${sep}`)
}

export function mockContractDoc(): Record<string, unknown> {
  return {
    mock: true,
    marker: MOCK_HOST_MARKER,
    replace_with: '正式部署/回退 API（服务端人员提供后替换适配器）',
    enable: {
      config: 'mockProjectRelease: true in ~/.zhongruan/cursor-chat/config.json',
      env: 'CURSOR_CHAT_MOCK_PROJECT_RELEASE=1',
    },
    endpoints: {
      upload_via_desk: '项目管理页点「部署」→ 写码口 /project-release 打包 → /project-release/deploy（mock 适配器）',
      rollback_via_desk: '发布记录「回退」→ /project-release/rollback（mock 适配器）',
      inspect_live: 'GET /api/cursor-chat/mock-project-release/live?end=&name=&target=',
      contract: 'GET /api/cursor-chat/mock-project-release/contract',
    },
    body_shape_for_real_api: {
      upload: {
        release_id: 'rel_…',
        end: 'Server|Web|App',
        name: '插件名或 Web subapp',
        target: '开发|正式',
        note: '正式接口可改为收 multipart 包体；当前模拟直接读本机 project-releases/<id>/',
      },
      rollback: {
        release_id: 'rel_…',
        snapshot_id: 'snap_…',
        end: 'Server|Web|App',
        name: '…',
        target: '开发|正式',
      },
    },
    host_layout: 'mock-project-release-host/<环境>/<端>/<插件名>/',
  }
}

export function readMockDeployMeta(liveDir: string): Record<string, unknown> | null {
  try {
    const p = join(liveDir, '__mock_deploy.json')
    if (!existsSync(p)) return null
    return JSON.parse(readFileSync(p, 'utf8')) as Record<string, unknown>
  } catch {
    return null
  }
}

export function basenameSafe(path: string): string {
  return basename(path)
}
