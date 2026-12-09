import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deployProjectRelease, packageProjectRelease, rollbackProjectRelease } from './projectRelease.js'
import {
  createMockRestoreAdapter,
  createMockUploadAdapter,
  isMockProjectReleaseEnabled,
  livePluginDir,
  mockLiveStatus,
} from './projectReleaseMockHost.js'

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(msg)
}

async function main(): Promise<void> {
  assert(isMockProjectReleaseEnabled({ mockProjectRelease: false }) === false, 'default off')
  assert(isMockProjectReleaseEnabled({ mockProjectRelease: true }) === true, 'config on')
  assert(
    isMockProjectReleaseEnabled({ mockProjectRelease: false, env: { CURSOR_CHAT_MOCK_PROJECT_RELEASE: '1' } }) === true,
    'env overrides on',
  )

  const workspace = mkdtempSync(join(tmpdir(), 'mock-host-ws-'))
  const dataRoot = mkdtempSync(join(tmpdir(), 'mock-host-data-'))
  const id = 'rel_' + '77'.repeat(8)
  try {
    const plugin = join(workspace, '30.Web', 'Plugins', 'CI.Web.Plugins.UD.JYDZ')
    mkdirSync(plugin, { recursive: true })
    const packed = await packageProjectRelease(
      {
        release_id: id,
        workspace,
        end: 'Web',
        name: 'JYDZ',
        files: ['30.Web/Plugins/CI.Web.Plugins.UD.JYDZ/src/a.vue'],
      },
      {
        dataRoot,
        run: async (_c, _a, cwd) => {
          mkdirSync(join(cwd, 'dist'), { recursive: true })
          writeFileSync(join(cwd, 'dist', 'index.html'), 'v1-page')
          return 0
        },
      },
    )
    assert(packed.result === '已打包', 'pack web for mock')

    const upload = createMockUploadAdapter(dataRoot)
    const restore = createMockRestoreAdapter(dataRoot)
    const deployed = await deployProjectRelease(
      { release_id: id, end: 'Web', name: 'JYDZ', target: '开发' },
      { dataRoot, upload },
    )
    assert(deployed.result === '已部署' && deployed.can_rollback === true, 'mock deploy succeeds with rollback')
    const live = livePluginDir(dataRoot, 'Web', 'JYDZ', '开发')
    assert(readFileSync(join(live, 'index.html'), 'utf8') === 'v1-page', 'mock host has new page')
    assert(readFileSync(join(live, '__mock_deploy.json'), 'utf8').includes('mock-project-release'), 'mock marker')

    const status = mockLiveStatus(dataRoot, 'Web', 'JYDZ', '开发')
    assert(status.files.includes('index.html'), 'status lists live files')

    // 第二次部署：先换包，再回退应回到 v1
    const id2 = 'rel_' + '88'.repeat(8)
    mkdirSync(join(dataRoot, 'project-releases', id2, 'dist'), { recursive: true })
    writeFileSync(join(dataRoot, 'project-releases', id2, 'dist', 'index.html'), 'v2-page')
    const second = await deployProjectRelease(
      { release_id: id2, end: 'Web', name: 'JYDZ', target: '开发' },
      { dataRoot, upload },
    )
    assert(second.result === '已部署' && second.can_rollback === true, 'second mock deploy')
    assert(readFileSync(join(live, 'index.html'), 'utf8') === 'v2-page', 'live is v2')

    const rolled = await rollbackProjectRelease(
      {
        release_id: id2,
        snapshot_id: second.snapshot_id,
        end: 'Web',
        name: 'JYDZ',
        target: '开发',
      },
      { dataRoot, restore },
    )
    assert(rolled.result === '已撤回', 'mock rollback ok')
    assert(readFileSync(join(live, 'index.html'), 'utf8') === 'v1-page', 'live restored to v1')
    assert(readFileSync(join(live, '__mock_rollback.json'), 'utf8').includes('模拟宿主已回退'), 'rollback marker')
  } finally {
    rmSync(workspace, { recursive: true, force: true })
    rmSync(dataRoot, { recursive: true, force: true })
  }
  console.log('[cursor-chat mock project release host] ok')
}

void main()
