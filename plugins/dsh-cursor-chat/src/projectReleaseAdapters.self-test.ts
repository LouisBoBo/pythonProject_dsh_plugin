import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRoutedRestoreAdapter, createRoutedUploadAdapter, schemaRunsWithFileDeploy } from './projectReleaseAdapters.js'
import { deployProjectRelease } from './projectRelease.js'
import {
  probeProductionUploadConfig,
  readSysDeployConfigForTarget,
} from './projectReleaseProduction.js'

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(msg)
}

async function main(): Promise<void> {
  const dataRoot = mkdtempSync(join(tmpdir(), 'pr-adapt-'))
  const id = 'rel_' + 'aa'.repeat(8)
  try {
    const dir = join(dataRoot, 'project-releases', id)
    mkdirSync(join(dir, 'dist'), { recursive: true })
    writeFileSync(join(dir, 'dist', 'index.html'), 'x')
    writeFileSync(join(dir, 'CI.Server.Plugins.X.dll'), 'dll')

    // 正式未配 / 注入未接通 → 已打包
    const upload = createRoutedUploadAdapter({
      dataRoot,
      productionUpload: async () => ({ configured: false }),
      developmentUpload: async () => ({ configured: false }),
    })
    const formal = await deployProjectRelease(
      { release_id: id, end: 'Web', name: 'DEMO', target: '正式', workspace: dataRoot },
      { dataRoot, upload },
    )
    assert(formal.result === '已打包', 'formal stays packaged when Sys.Deploy missing')

    const idDev = 'rel_' + 'bb'.repeat(8)
    mkdirSync(join(dataRoot, 'project-releases', idDev, 'dist'), { recursive: true })
    writeFileSync(join(dataRoot, 'project-releases', idDev, 'dist', 'index.html'), 'y')
    const uploadDev = createRoutedUploadAdapter({
      dataRoot,
      developmentUpload: async ({ snapshotDir }) => {
        mkdirSync(snapshotDir, { recursive: true })
        writeFileSync(join(snapshotDir, 'sys-deploy.json'), JSON.stringify({ task_id: 1 }))
        return { configured: true, ok: true }
      },
    })
    const dev = await deployProjectRelease(
      { release_id: idDev, end: 'Web', name: 'DEMO', target: '开发', workspace: dataRoot },
      { dataRoot, upload: uploadDev },
    )
    assert(dev.result === '已部署' && !!dev.snapshot_id, 'dev Sys.Deploy path deploys when configured')

    const restore = createRoutedRestoreAdapter({
      dataRoot,
      productionRestore: async () => ({ ok: false, reason: '正式回退接口尚未接通' }),
      developmentRestore: async () => ({ ok: true }),
    })
    const formalRestore = await restore!({
      release_id: idDev,
      snapshot_id: String(dev.snapshot_id),
      end: 'Web',
      name: 'DEMO',
      target: '正式',
      snapshotDir: join(dataRoot, 'project-releases', idDev, 'snapshot'),
      meta: {
        snapshot_id: String(dev.snapshot_id),
        release_id: idDev,
        end: 'Web',
        name: 'DEMO',
        target: '正式',
        created_at: new Date().toISOString(),
        restorable: true,
        entries: [],
      },
    })
    assert(!formalRestore.ok, 'formal restore refused without API')
    assert(String(formalRestore.reason || '').includes('正式'), 'formal restore reason names 正式')

    const yamlBoth = `
project_release:
  production:
    sys_deploy_base_url: "http://prod:6684"
  development:
    sys_deploy_base_url: "http://dev:6684"
`
    assert(readSysDeployConfigForTarget('正式', yamlBoth).baseUrl === 'http://prod:6684', 'prod url')
    assert(readSysDeployConfigForTarget('开发', yamlBoth).baseUrl === 'http://dev:6684', 'dev url')
    const yamlOnlyProd = `
project_release:
  production:
    sys_deploy_base_url: "http://127.0.0.1:6684"
`
    assert(
      readSysDeployConfigForTarget('开发', yamlOnlyProd).baseUrl === 'http://127.0.0.1:6684',
      'dev falls back to production url',
    )

    assert(typeof schemaRunsWithFileDeploy('开发') === 'boolean', 'dev schema gated')
    assert(typeof schemaRunsWithFileDeploy('正式') === 'boolean', 'formal schema gated')

    const probeEmpty = probeProductionUploadConfig('')
    assert(probeEmpty.keys_declared === false && probeEmpty.api_implemented === false, 'empty yaml')
    const probeDecl = probeProductionUploadConfig(
      'project_release:\n  production:\n    sys_deploy_base_url: http://127.0.0.1:6684\n',
    )
    assert(probeDecl.keys_declared === true && probeDecl.api_implemented === true, 'base url means implemented')

    console.log('[projectReleaseAdapters] ok')
  } finally {
    rmSync(dataRoot, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
