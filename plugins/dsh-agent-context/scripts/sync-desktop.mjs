/**
 * 本机验收同步：Profile node_modules + desktop-shell 界面缓存一并盖上。
 * 只盖 node_modules 会导致「重启仍是旧界面」（启动后才异步刷 shell，首屏吃到旧缓存）。
 *
 * 用法（在插件根目录）：
 *   node scripts/sync-desktop.mjs
 * 须先 npm run build；本脚本默认会再 build 一次。
 */
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PLUGIN_ID = '@zhongruan/dsh-agent-context'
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
  'dsh-agent-context',
)
const shellDir = join(localAppData, 'ZR_DSH', 'dsh-home', 'desktop-shell')

function die(msg) {
  console.error(`[sync-desktop] ${msg}`)
  process.exit(1)
}

function runBuild() {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
  const r = spawnSync(npm, ['run', 'build'], { cwd: pluginRoot, stdio: 'inherit', shell: true })
  if (r.status !== 0) die('build failed')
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

/** 在 desktop-shell 打包文件里替换本插件的 ModuleLoader 块为最新 client.js */
function replaceClientBlock(bundle, clientSrc) {
  const markers = [`id: '${PLUGIN_ID}'`, `id: "${PLUGIN_ID}"`]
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

  const next = `${bundle.slice(0, start)}${clientSrc.replace(/\s*$/, '')}\n${bundle.slice(end)}`
  return next
}

function patchDesktopShell(clientSrc) {
  if (!existsSync(shellDir)) {
    console.warn(`[sync-desktop] no desktop-shell yet: ${shellDir} (will build on next app start)`)
    return { patched: 0, skipped: 0 }
  }
  let patched = 0
  let skipped = 0
  for (const name of readdirSync(shellDir)) {
    if (!name.endsWith('.js')) continue
    const file = join(shellDir, name)
    let text
    try {
      text = readFileSync(file, 'utf8')
    } catch {
      skipped++
      continue
    }
    if (!text.includes(PLUGIN_ID)) continue
    const next = replaceClientBlock(text, clientSrc)
    if (!next || next === text) {
      skipped++
      continue
    }
    writeFileSync(file, next, 'utf8')
    patched++
    console.log(`[sync-desktop] patched shell ${name}`)
  }
  return { patched, skipped }
}

function main() {
  const clientSrcPath = join(pluginRoot, 'lib', 'client.js')
  runBuild()
  if (!existsSync(clientSrcPath)) die(`missing ${clientSrcPath}`)
  if (!existsSync(profilePkg)) die(`profile plugin missing: ${profilePkg}`)

  copyTree(join(pluginRoot, 'lib'), join(profilePkg, 'lib'))
  copyFileSync(join(pluginRoot, 'package.json'), join(profilePkg, 'package.json'))

  const clientSrc = readFileSync(clientSrcPath, 'utf8')
  const mark = (clientSrc.match(/BUILD_MARK:\s*(\S+)/) || [])[1] || '?'
  const { patched } = patchDesktopShell(clientSrc)

  const ver = JSON.parse(readFileSync(join(profilePkg, 'package.json'), 'utf8')).version
  console.log(`[sync-desktop] ok version=${ver} mark=${mark} shellPatched=${patched}`)
  console.log('[sync-desktop] 请完全退出「江西中软工作助手」再开；本次已预刷 desktop-shell，避免首启吃旧界面')
}

main()
