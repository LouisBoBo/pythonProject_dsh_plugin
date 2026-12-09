/**
 * 本机验收同步：Profile node_modules + desktop-shell 界面缓存一并盖上。
 * 用法（插件根目录）：node scripts/sync-desktop.mjs
 */
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PLUGIN_ID = '@zhongruan/dsh-cursor-chat'
const __dirname = dirname(fileURLToPath(import.meta.url))
const pluginRoot = join(__dirname, '..')
const localAppData = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
const profilePkg = join(
  localAppData,
  'ZR_DSH',
  'dsh-home',
  'profiles',
  'desktop',
  'node_modules',
  '@zhongruan',
  'dsh-cursor-chat',
)
const shellDir = join(localAppData, 'ZR_DSH', 'dsh-home', 'desktop-shell')

function die(msg) {
  console.error(`[sync-desktop] ${msg}`)
  process.exit(1)
}

function runBuild() {
  // 避免 pnpm 再动私服依赖：直接 tsc + 拷贝 client
  const tscJs = join(pluginRoot, 'node_modules', 'typescript', 'bin', 'tsc')
  if (!existsSync(tscJs)) die(`missing tsc: ${tscJs}`)
  const syncBr = spawnSync(process.execPath, [join(pluginRoot, 'scripts', 'sync-batch-review.mjs')], {
    cwd: pluginRoot,
    stdio: 'inherit',
  })
  if (syncBr.status !== 0) die('sync-batch-review failed')
  const tsc = spawnSync(process.execPath, [tscJs], { cwd: pluginRoot, stdio: 'inherit' })
  if (tsc.status !== 0) die('tsc failed')
  mkdirSync(join(pluginRoot, 'lib', 'ui'), { recursive: true })
  copyFileSync(join(pluginRoot, 'src', 'client.js'), join(pluginRoot, 'lib', 'client.js'))
  copyFileSync(join(pluginRoot, 'src', 'ui', 'console.html'), join(pluginRoot, 'lib', 'ui', 'console.html'))
}

function copyTree(src, dst) {
  mkdirSync(dst, { recursive: true })
  for (const name of readdirSync(src)) {
    const from = join(src, name)
    const to = join(dst, name)
    const st = statSync(from)
    if (st.isDirectory()) copyTree(from, to)
    else copyFileSync(from, to)
  }
}

function replaceClientBlock(bundle, clientSrc) {
  // 精确主 id，避免先命中 …/git-deliver 等子块
  const markers = [
    `id: '${PLUGIN_ID}',`,
    `id: "${PLUGIN_ID}",`,
    `id: '${PLUGIN_ID}'`,
    `id: "${PLUGIN_ID}"`,
  ]
  let idPos = -1
  for (const m of markers) {
    idPos = bundle.indexOf(m)
    if (idPos >= 0) break
  }
  if (idPos < 0) return null

  const loadPos = bundle.lastIndexOf('window.__ModuleLoader__.load(', idPos)
  if (loadPos < 0) return null

  let start = bundle.lastIndexOf('/**', loadPos)
  if (start < 0 || loadPos - start > 800) start = loadPos

  const braceStart = bundle.indexOf('{', loadPos)
  if (braceStart < 0) return null
  let depth = 0
  let end = -1
  for (let i = braceStart; i < bundle.length; i++) {
    const ch = bundle[i]
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) {
        end = i + 1
        if (bundle[end] === ')') end++
        if (bundle[end] === ';') end++
        while (bundle[end] === '\r' || bundle[end] === '\n') end++
        break
      }
    }
  }
  if (end < 0) return null

  return `${bundle.slice(0, start)}${clientSrc.replace(/\s*$/, '')}\n${bundle.slice(end)}`
}

function patchDesktopShell(clientSrc) {
  if (!existsSync(shellDir)) {
    console.warn(`[sync-desktop] no desktop-shell yet: ${shellDir}`)
    return { patched: 0 }
  }
  let patched = 0
  for (const name of readdirSync(shellDir)) {
    if (!name.endsWith('.js')) continue
    const file = join(shellDir, name)
    let text
    try {
      text = readFileSync(file, 'utf8')
    } catch {
      continue
    }
    if (!text.includes(PLUGIN_ID)) continue
    let next = replaceClientBlock(text, clientSrc)
    // 独立 client 包（非整包合并）若括号配对失败：整文件覆盖
    if ((!next || next === text) && /^\/\*\*[\s\S]*BUILD_MARK:[\s\S]*window\.__ModuleLoader__\.load\(/.test(text.slice(0, 400)) && text.includes(`id: '${PLUGIN_ID}'`)) {
      next = clientSrc.endsWith('\n') ? clientSrc : `${clientSrc}\n`
    }
    if (!next || next === text) continue
    writeFileSync(file, next, 'utf8')
    patched++
    console.log(`[sync-desktop] patched shell ${name}`)
  }
  return { patched }
}

function main() {
  if (process.env.SKIP_BUILD === '1') {
    console.log('[sync-desktop] SKIP_BUILD=1 — reuse existing lib/')
  } else {
    runBuild()
  }
  const clientSrcPath = join(pluginRoot, 'lib', 'client.js')
  if (!existsSync(clientSrcPath)) die(`missing ${clientSrcPath}`)
  if (!existsSync(profilePkg)) die(`profile plugin missing: ${profilePkg}`)

  copyTree(join(pluginRoot, 'lib'), join(profilePkg, 'lib'))
  copyFileSync(join(pluginRoot, 'package.json'), join(profilePkg, 'package.json'))
  const vendorSrc = join(pluginRoot, 'vendor')
  if (existsSync(vendorSrc)) copyTree(vendorSrc, join(profilePkg, 'vendor'))
  for (const name of ['cordis.patch.yml', 'compat-matrix.json']) {
    const p = join(pluginRoot, name)
    if (existsSync(p)) copyFileSync(p, join(profilePkg, name))
  }

  const clientSrc = readFileSync(clientSrcPath, 'utf8')
  const mark = (clientSrc.match(/BUILD_MARK:\s*(\S+)/) || [])[1] || '?'
  const { patched } = patchDesktopShell(clientSrc)

  const ver = JSON.parse(readFileSync(join(profilePkg, 'package.json'), 'utf8')).version
  const emptyRun = join(profilePkg, 'lib', 'emptyRun.js')
  const runner = join(profilePkg, 'lib', 'cursor', 'runner.js')
  if (!existsSync(emptyRun)) die('profile missing lib/emptyRun.js')
  if (!readFileSync(emptyRun, 'utf8').includes('buildNoWriteForcePrompt')) {
    die('profile emptyRun.js missing buildNoWriteForcePrompt')
  }
  if (!readFileSync(runner, 'utf8').includes('CODE_EXPLORE_NO_WRITE_MS')) {
    die('profile runner.js missing CODE_EXPLORE_NO_WRITE_MS')
  }
  if (!clientSrc.includes('cc-0.3.115-deploy-agent-online')) die('client BUILD_MARK not updated')
  if (patched < 1) {
    console.warn('[sync-desktop] warning: no shell js patched (plugin id not found?)')
  }

  console.log(`[sync-desktop] ok version=${ver} mark=${mark} shellPatched=${patched}`)
  console.log('[sync-desktop] 请完全退出「江西中软工作助手」再开；本次已预刷 desktop-shell')
}

main()
