import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PortraitError } from './types.js'
import { ensurePortrait, formatPortrait, readPortrait } from './portrait.js'

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(msg)
}

function assertCode(run: () => void, code: string): void {
  try {
    run()
  } catch (err) {
    assert(err instanceof PortraitError && err.code === code, `expected ${code}, got ${String(err)}`)
    return
  }
  throw new Error(`expected ${code}`)
}

function write(path: string, content: string): void {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, content)
}

function junya(root: string): void {
  write(
    join(root, '06.CoreServer', 'Plugins', 'CI.Server.Plugins.UD.JYDZ', 'CI.Server.Plugins.UD.JYDZ.csproj'),
    '<Project />',
  )
  write(
    join(root, '06.CoreServer', 'Plugins', 'CI.Server.Plugins.UD.JYDZ', 'obj', 'Debug', 'nope.csproj'),
    '<Project />',
  )
  write(join(root, '30.Web', 'Plugins', 'CI.Web.Plugins.UD.JYDZ', 'package.json'), '{"name":"jydz"}')
  write(
    join(root, '30.Web', 'Plugins', 'CI.Web.Plugins.UD.JYDZ', 'vue.config.js'),
    "module.exports = { publicPath: '/subapp/JYDZ', output: { library: 'JYDZ' } }",
  )
  write(join(root, '30.Web', 'Plugins', 'CI.Web.Plugins.UD.JYDZ', 'node_modules', 'leftpad', 'package.json'), '{}')
  write(join(root, '40.APP', 'Plugins', 'UDTEST', 'package.json'), '{"name":"udtest"}')
}

function testJunyaPortrait(): void {
  const root = mkdtempSync(join(tmpdir(), 'desk-junya-'))
  const dataRoot = mkdtempSync(join(tmpdir(), 'desk-data-'))
  try {
    junya(root)
    const first = ensurePortrait(root + '\\', {
      dataRoot,
      now: new Date('2026-12-03T01:00:00.000Z'),
    })
    assert(first.matched && first.portrait, 'matched three ends')
    const portrait = first.portrait!
    assert(portrait.architecture === 'three-end-plugins', 'architecture')
    assert(portrait.server.plugins.length === 1, 'one server plugin')
    assert(portrait.server.plugins[0]!.assembly === 'CI.Server.Plugins.UD.JYDZ', 'assembly from csproj')
    assert(portrait.server.plugins[0]!.artifact === 'CI.Server.Plugins.UD.JYDZ.dll', 'dll name')
    assert(portrait.web.plugins[0]!.subapp === 'JYDZ', 'subapp from publicPath')
    assert(portrait.web.plugins[0]!.public_path === '/subapp/JYDZ', 'public path')
    assert(portrait.app.plugins[0]!.name === 'UDTEST', 'app folder name')
    assert(portrait.app.plugins[0]!.zip === 'dist@UDTEST.zip', 'zip rule')
    assert(portrait.app.plugins[0]!.version_type === 'RS@UDTEST', 'version type rule')
    assert(portrait.order === 'server-first-when-server-changes', 'order rule')
    const text = formatPortrait(portrait)
    assert(text.includes('CI.Server.Plugins.UD.JYDZ'), 'text names server')
    assert(text.includes('先发 Server'), 'text states order')
    assert(!text.includes('dotnet'), 'text has no build command')
    assert(!text.includes('npm'), 'text has no npm command')
    assert(!JSON.stringify(portrait).includes('dotnet'), 'portrait stores no command')

    const again = ensurePortrait(root, {
      dataRoot,
      now: new Date('2026-12-03T02:00:00.000Z'),
    })
    assert(again.portrait!.project_id === portrait.project_id, 'same workspace same id')
    assert(again.portrait!.created_at === portrait.created_at, 'created_at stays')
    assert(again.portrait!.updated_at === portrait.updated_at, 'unchanged scan does not touch updated_at')
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(dataRoot, { recursive: true, force: true })
  }
}

function testPartialAndNone(): void {
  const root = mkdtempSync(join(tmpdir(), 'desk-partial-'))
  const dataRoot = mkdtempSync(join(tmpdir(), 'desk-data-'))
  try {
    write(join(root, '30.Web', 'Plugins', 'CI.Web.Plugins.UD.ABC', 'package.json'), '{}')
    write(join(root, '40.APP', 'Plugins', 'StandApp', 'package.json'), '{}')
    const partial = ensurePortrait(root, { dataRoot, now: new Date('2026-12-03T01:00:00.000Z') })
    assert(partial.matched, 'missing server still matches')
    assert(partial.portrait!.server.root_present === false, 'server marked absent')
    assert(partial.portrait!.web.plugins[0]!.subapp === 'ABC', 'subapp falls back to last segment')
    assert(formatPortrait(partial.portrait!).includes('Server：没有这一端'), 'absent lane sentence')

    const plain = mkdtempSync(join(tmpdir(), 'desk-plain-'))
    try {
      write(join(plain, 'README.md'), 'hello')
      const none = ensurePortrait(plain, { dataRoot })
      assert(!none.matched && none.portrait === null, 'unrelated tree has no portrait')
      assert(readPortrait(plain, { dataRoot }) === null, 'nothing stored')
    } finally {
      rmSync(plain, { recursive: true, force: true })
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(dataRoot, { recursive: true, force: true })
  }
}

function testRefreshKeepsReleases(): void {
  const root = mkdtempSync(join(tmpdir(), 'desk-refresh-'))
  const dataRoot = mkdtempSync(join(tmpdir(), 'desk-data-'))
  try {
    junya(root)
    const first = ensurePortrait(root, { dataRoot, now: new Date('2026-12-03T01:00:00.000Z') })
    const projectDir = join(dataRoot, 'projects', first.project_id)
    const releases = join(projectDir, 'releases.jsonl')
    writeFileSync(releases, '{"release_id":"rel-1"}\n')
    write(join(root, '40.APP', 'Plugins', 'ExtraApp', 'package.json'), '{}')
    rmSync(join(root, '40.APP', 'Plugins', 'UDTEST'), { recursive: true, force: true })
    const next = ensurePortrait(root, { dataRoot, now: new Date('2026-12-03T03:00:00.000Z') })
    assert(next.portrait!.created_at === first.portrait!.created_at, 'refresh keeps created_at')
    assert(next.portrait!.updated_at === '2026-12-03T03:00:00.000Z', 'refresh moves updated_at')
    const names = next.portrait!.app.plugins.map((item) => item.name).sort()
    assert(names.join(',') === 'ExtraApp', 'plugin list replaced')
    assert(readFileSync(releases, 'utf8') === '{"release_id":"rel-1"}\n', 'releases untouched')

    rmSync(join(root, '06.CoreServer'), { recursive: true, force: true })
    rmSync(join(root, '30.Web'), { recursive: true, force: true })
    rmSync(join(root, '40.APP'), { recursive: true, force: true })
    const gone = ensurePortrait(root, { dataRoot, now: new Date('2026-12-03T04:00:00.000Z') })
    assert(!gone.matched, 'roots removed')
    assert(readPortrait(root, { dataRoot }) === null, 'portrait removed')
    assert(readFileSync(releases, 'utf8') === '{"release_id":"rel-1"}\n', 'releases survive')
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(dataRoot, { recursive: true, force: true })
  }
}

function testIsolation(): void {
  const dataRoot = mkdtempSync(join(tmpdir(), 'desk-data-'))
  const alpha = mkdtempSync(join(tmpdir(), 'desk-alpha-'))
  const beta = mkdtempSync(join(tmpdir(), 'desk-beta-'))
  try {
    junya(alpha)
    write(join(beta, '06.CoreServer', 'Plugins', 'Other.Plugin', 'Other.Plugin.csproj'), '<Project />')
    const a = ensurePortrait(alpha, { dataRoot })
    const b = ensurePortrait(beta, { dataRoot })
    assert(a.project_id !== b.project_id, 'different workspaces')
    assert(readPortrait(alpha, { dataRoot })!.server.plugins[0]!.assembly === 'CI.Server.Plugins.UD.JYDZ', 'alpha stays')
    assert(readPortrait(beta, { dataRoot })!.web.root_present === false, 'beta has no web')
    const child = join(alpha, '30.Web')
    const childResult = ensurePortrait(child, { dataRoot })
    assert(!childResult.matched, 'child workspace does not inherit')
    assert(readPortrait(alpha, { dataRoot })!.project_id === a.project_id, 'parent portrait remains')
  } finally {
    rmSync(dataRoot, { recursive: true, force: true })
    rmSync(alpha, { recursive: true, force: true })
    rmSync(beta, { recursive: true, force: true })
  }
}

function testRejectsAndSkipsLinks(): void {
  const dataRoot = mkdtempSync(join(tmpdir(), 'desk-data-'))
  const root = mkdtempSync(join(tmpdir(), 'desk-link-'))
  const outside = mkdtempSync(join(tmpdir(), 'desk-out-'))
  try {
    assertCode(() => ensurePortrait('', { dataRoot }), 'directory_invalid')
    assertCode(() => ensurePortrait('relative\\project', { dataRoot }), 'directory_invalid')
    write(join(root, '06.CoreServer', 'Plugins', 'Real.Plugin', 'Real.Plugin.csproj'), '<Project />')
    write(join(outside, 'Evil', 'package.json'), '{}')
    const link = join(root, '30.Web', 'Plugins', 'Evil')
    mkdirSync(join(root, '30.Web', 'Plugins'), { recursive: true })
    let linked = false
    try {
      symlinkSync(join(outside, 'Evil'), link, 'junction')
      linked = true
    } catch {
      linked = false
    }
    const saved = ensurePortrait(root, { dataRoot })
    assert(saved.matched, 'real server plugin still matches')
    if (linked) {
      assert(saved.portrait!.web.plugins.length === 0, 'symlink plugin is ignored')
      assert(!JSON.stringify(saved.portrait).includes('Evil'), 'outside name stays out')
    }
  } finally {
    rmSync(dataRoot, { recursive: true, force: true })
    rmSync(root, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
}

function main(): void {
  testJunyaPortrait()
  testPartialAndNone()
  testRefreshKeepsReleases()
  testIsolation()
  testRejectsAndSkipsLinks()
  console.log('[cursor-chat three-end portrait] ok')
}

main()
