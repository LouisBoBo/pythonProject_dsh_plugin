/** 检查点内容块：按 SHA1 去重存放写码前的文件内容，不写进目标仓库。 */

import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'

import { git, isGitRepo } from './exec.js'
import type { DataPolicy, DownMigration, Run, ScopeBaseline, StepId } from './types.js'
import { STEP_IDS } from './types.js'

const ID_RE = /^[A-Za-z0-9-]{1,120}$/
const SHA_RE = /^[a-f0-9]{40}$/
const MAX_BLOB = 8 * 1024 * 1024

function checkpointFilesDir(dataRoot: string, checkpointId: string): string | null {
  if (!dataRoot || !ID_RE.test(checkpointId)) return null
  return join(resolve(dataRoot), 'checkpoints', checkpointId, 'files')
}

function insideRoot(root: string, path: string): boolean {
  const base = resolve(root)
  const abs = resolve(path)
  return abs === base || abs.startsWith(`${base}${sep}`)
}

/** 只读真实路径仍在工程内的普通文件。符号链接指向工程外时不读。 */
function readInsideFile(workspace: string, rel: string): Buffer | null {
  if (!rel || rel.includes('..') || rel.startsWith('/') || /^[A-Za-z]:/.test(rel)) return null
  const root = resolve(workspace)
  const abs = resolve(root, rel)
  if (!insideRoot(root, abs)) return null
  try {
    const st = lstatSync(abs)
    if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_BLOB) return null
    const real = realpathSync(abs)
    if (!insideRoot(realpathSync(root), real)) return null
    return readFileSync(abs)
  } catch {
    return null
  }
}

/** 把基线里有内容指纹的文件存成内容块。同一 SHA1 只写一次。返回实际存下的文件数。 */
export function saveCheckpointBlobs(
  dataRoot: string,
  checkpointId: string,
  workspace: string,
  baseline: ScopeBaseline,
): number {
  const dir = checkpointFilesDir(dataRoot, checkpointId)
  if (!dir) return 0
  let saved = 0
  for (const [rel, sha] of Object.entries(baseline.paths)) {
    if (!SHA_RE.test(sha)) continue
    const body = readInsideFile(workspace, rel)
    if (!body) continue
    const got = createHash('sha1').update(body).digest('hex')
    if (got !== sha) continue
    mkdirSync(dir, { recursive: true })
    const dest = join(dir, sha)
    if (!insideRoot(dir, dest) || !SHA_RE.test(sha)) continue
    if (!existsSync(dest)) {
      const tmp = join(dir, `.${sha}.tmp`)
      writeFileSync(tmp, body)
      renameSync(tmp, dest)
    }
    saved += 1
  }
  return saved
}

export function readCheckpointBlob(dataRoot: string, checkpointId: string, sha: string): Buffer | null {
  const dir = checkpointFilesDir(dataRoot, checkpointId)
  if (!dir || !SHA_RE.test(sha)) return null
  const dest = join(dir, sha)
  if (!insideRoot(dir, dest)) return null
  try {
    const st = lstatSync(dest)
    if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_BLOB) return null
    const body = readFileSync(dest)
    if (createHash('sha1').update(body).digest('hex') !== sha) return null
    return body
  } catch {
    return null
  }
}

export interface StepCheckpoint {
  checkpoint_id: string
  step_id: StepId
  scope_baseline: ScopeBaseline
  /** 记下锚点时的 HEAD。之后新产生的提交才需要 revert。 */
  commit_sha: string
  pr_url: string
  deploy_snapshot_id: string
  /** 代码回滚不代表数据回滚。旧锚点没有此字段时按 keep 读。 */
  data_policy: DataPolicy
  down_migration_id: string
}

const MIGRATION_ID = /^[A-Za-z][A-Za-z0-9_-]{0,80}$/
const DOWN_SCRIPT = /^[A-Za-z0-9_./-]{1,200}\.sql$/

function isSchemaPath(rel: string): boolean {
  const path = rel.toLowerCase()
  if (path.endsWith('.sql')) return true
  if (path === 'schema.prisma' || path.endsWith('/schema.prisma')) return true
  return /(^|\/)alembic\/versions\/[^/]+\.py$/.test(path)
}

/** 只有带安全相对路径的 down 脚本才算登记。内联 SQL 和空串都不算。 */
export function registeredDownMigration(id: string, up: string, down: string): DownMigration | null {
  const cleanId = id.trim()
  const cleanUp = up.trim()
  const cleanDown = down.trim().replace(/\\/g, '/')
  if (!MIGRATION_ID.test(cleanId)) return null
  if (!cleanUp || cleanUp.length > 400 || /[\r\n]/.test(cleanUp)) return null
  if (!DOWN_SCRIPT.test(cleanDown) || cleanDown.split('/').some((part) => !part || part === '.' || part === '..')) {
    return null
  }
  return { id: cleanId, up: cleanUp.replace(/\\/g, '/'), down: cleanDown }
}

/** schema 文件没有对应的 down 脚本时强制 manual_only。普通代码保持 keep。 */
export function resolveDataPolicy(
  migrations: DownMigration[],
  changedPaths: string[],
): { data_policy: DataPolicy; down_migration_id: string } {
  const schema = [
    ...new Set(changedPaths.map((raw) => safeRel(raw)).filter((rel) => rel && isSchemaPath(rel))),
  ]
  if (schema.length === 0) return { data_policy: 'keep', down_migration_id: '' }
  const registered = migrations
    .map((item) => registeredDownMigration(item.id, item.up, item.down))
    .filter((item): item is DownMigration => Boolean(item))
  let migrationId = ''
  for (const path of schema) {
    const hit = registered.find((item) => item.up === path || item.down === path)
    const general = registered.find((item) => !isRelativeFilePath(item.up))
    const chosen = hit || general
    if (!chosen) return { data_policy: 'manual_only', down_migration_id: '' }
    if (!migrationId) migrationId = chosen.id
  }
  return { data_policy: 'replay_migration', down_migration_id: migrationId }
}

function isRelativeFilePath(raw: string): boolean {
  const rel = safeRel(raw)
  if (!rel || /\s/.test(rel)) return false
  return rel === raw.trim().replace(/\\/g, '/')
}

function safeRel(raw: string): string {
  const rel = String(raw || '').replace(/\\/g, '/').trim()
  if (!rel || rel.length > 400) return ''
  if (rel.startsWith('/') || /^[A-Za-z]:/.test(rel) || rel.includes('..')) return ''
  if (rel.split('/').some((part) => !part || part === '.' || part === '..')) return ''
  return rel
}

function checkpointIdFor(run: Run, stepId: StepId): string {
  return `cp-${stepId}-${run.id}`.slice(0, 120)
}

function writeJson(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.tmp`
  writeFileSync(tmp, JSON.stringify(value))
  renameSync(tmp, file)
}

/** 把指定路径的当前内容记成该步骤的锚点。没有可读文件时不记。 */
export async function captureStepCheckpoint(
  dataRoot: string,
  workspace: string,
  run: Run,
  stepId: StepId,
  paths: string[],
  migrations: DownMigration[] = [],
): Promise<StepCheckpoint | null> {
  const checkpointId = checkpointIdFor(run, stepId)
  if (!ID_RE.test(checkpointId)) return null
  const baseline: ScopeBaseline = {
    git: await isGitRepo(workspace),
    paths: {},
    created_at: new Date().toISOString(),
  }
  for (const raw of paths) {
    const rel = safeRel(raw)
    if (!rel || baseline.paths[rel]) continue
    const body = readInsideFile(workspace, rel)
    if (!body) continue
    baseline.paths[rel] = createHash('sha1').update(body).digest('hex')
  }
  if (Object.keys(baseline.paths).length === 0) return null
  const saved = saveCheckpointBlobs(dataRoot, checkpointId, workspace, baseline)
  if (saved !== Object.keys(baseline.paths).length) return null
  let commitSha = ''
  if (baseline.git) {
    const head = await git(['rev-parse', 'HEAD'], workspace)
    const sha = head.stdout.trim()
    if (head.exit_code === 0 && /^[0-9a-f]{40}$/i.test(sha)) commitSha = sha
  }
  const policy = resolveDataPolicy(migrations, Object.keys(baseline.paths))
  const record: StepCheckpoint = {
    checkpoint_id: checkpointId,
    step_id: stepId,
    scope_baseline: baseline,
    commit_sha: commitSha,
    pr_url: '',
    deploy_snapshot_id: '',
    data_policy: policy.data_policy,
    down_migration_id: policy.down_migration_id,
  }
  const dir = checkpointFilesDir(dataRoot, checkpointId)
  if (!dir) return null
  writeJson(join(dirname(dir), 'meta.json'), record)
  run.checkpoints = { ...(run.checkpoints || {}), [stepId]: checkpointId }
  return record
}

export function loadStepCheckpoint(dataRoot: string, checkpointId: string): StepCheckpoint | null {
  const dir = checkpointFilesDir(dataRoot, checkpointId)
  if (!dir) return null
  try {
    const parsed = JSON.parse(readFileSync(join(dirname(dir), 'meta.json'), 'utf8')) as StepCheckpoint
    if (!parsed || parsed.checkpoint_id !== checkpointId) return null
    if (!STEP_IDS.includes(parsed.step_id)) return null
    if (!parsed.scope_baseline || typeof parsed.scope_baseline.paths !== 'object') return null
    if (parsed.data_policy !== 'keep' && parsed.data_policy !== 'replay_migration' && parsed.data_policy !== 'manual_only') {
      parsed.data_policy = parsed.data_policy ? 'manual_only' : 'keep'
    }
    if (typeof parsed.down_migration_id !== 'string') parsed.down_migration_id = ''
    return parsed
  } catch {
    return null
  }
}
