import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildSysDeployZip } from './sysDeployZip.js'

async function run(): Promise<void> {
  const empty = mkdtempSync(join(tmpdir(), 'sdz-empty-'))
  await assert.rejects(() => buildSysDeployZip({ artifactDir: empty, end: 'Server', name: 'CI.Server.Plugins.X' }))

  const withDll = mkdtempSync(join(tmpdir(), 'sdz-dll-'))
  try {
    writeFileSync(join(withDll, 'CI.Server.Plugins.X.dll'), Buffer.from('dll'))
    writeFileSync(join(withDll, 'CI.Server.Plugins.X.xml'), Buffer.from('<doc/>'))
    mkdirSync(join(withDll, 'snapshot'), { recursive: true })
    writeFileSync(join(withDll, 'snapshot', 'sys-deploy.json'), '{}')
    const zipPath = await buildSysDeployZip({
      artifactDir: withDll,
      end: 'Server',
      name: 'CI.Server.Plugins.X',
    })
    assert.match(zipPath, /_sys_deploy_upload\.zip$/)
    assert.equal(existsSync(zipPath), true)
  } finally {
    rmSync(withDll, { recursive: true, force: true })
    rmSync(empty, { recursive: true, force: true })
  }
  console.log('sysDeployZip.self-test: ok')
}

run().catch((err) => {
  console.error(err)
  process.exit(1)
})
