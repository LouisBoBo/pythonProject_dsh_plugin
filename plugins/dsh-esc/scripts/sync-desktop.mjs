/**
 * 本机验收同步：Profile node_modules + desktop-shell 界面缓存一并盖上。
 * 用法（插件根目录）：node scripts/sync-desktop.mjs
 */
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PLUGIN_ID = '@zhongruan/dsh-esc'
const EXPECT_MARK = 'esc-0.1.70-mes-cred-samefile'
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
  'dsh-esc',
)
const shellDir = join(localAppData, 'ZR_DSH', 'dsh-home', 'desktop-shell')

function die(msg) {
  console.error(`[sync-desktop] ${msg}`)
  process.exit(1)
}

function runBuild() {
  const tscJs = join(pluginRoot, 'node_modules', 'typescript', 'bin', 'tsc')
  if (!existsSync(tscJs)) die(`missing tsc: ${tscJs}`)
  const tsc = spawnSync(process.execPath, [tscJs], { cwd: pluginRoot, stdio: 'inherit' })
  if (tsc.status !== 0) die('tsc failed')
  mkdirSync(join(pluginRoot, 'lib'), { recursive: true })
  copyFileSync(join(pluginRoot, 'src', 'client.js'), join(pluginRoot, 'lib', 'client.js'))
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
    if (
      (!next || next === text) &&
      /^\/\*\*[\s\S]*BUILD_MARK:[\s\S]*window\.__ModuleLoader__\.load\(/.test(text.slice(0, 400)) &&
      text.includes(`id: '${PLUGIN_ID}'`)
    ) {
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
  const utilPath = join(pluginRoot, 'lib', 'util.js')
  if (!existsSync(clientSrcPath)) die(`missing ${clientSrcPath}`)
  if (!existsSync(utilPath)) die(`missing ${utilPath}`)
  if (!existsSync(profilePkg)) die(`profile plugin missing: ${profilePkg}`)

  copyTree(join(pluginRoot, 'lib'), join(profilePkg, 'lib'))
  copyTree(join(pluginRoot, 'assets'), join(profilePkg, 'assets'))
  copyFileSync(join(pluginRoot, 'package.json'), join(profilePkg, 'package.json'))
  const patchYml = join(pluginRoot, 'cordis.patch.yml')
  if (existsSync(patchYml)) copyFileSync(patchYml, join(profilePkg, 'cordis.patch.yml'))

  const clientSrc = readFileSync(clientSrcPath, 'utf8')
  const utilSrc = readFileSync(join(profilePkg, 'lib', 'util.js'), 'utf8')
  // tsc 产物形如 .replace(/\r\n/g, "\n")
  if (!utilSrc.includes('.replace(/\\r\\n/g,')) die('profile util.js missing CRLF normalize')
  if (!clientSrc.includes(EXPECT_MARK)) die(`client missing BUILD_MARK ${EXPECT_MARK}`)

  const mark = (clientSrc.match(/BUILD_MARK:\s*(\S+)/) || [])[1] || '?'
  const { patched } = patchDesktopShell(clientSrc)
  if (patched < 1) {
    console.warn('[sync-desktop] warning: no shell js patched (plugin id not found?)')
  }

  const ver = JSON.parse(readFileSync(join(profilePkg, 'package.json'), 'utf8')).version
  const shellHasMark = existsSync(shellDir)
    ? readdirSync(shellDir).some((name) => {
        if (!name.endsWith('.js')) return false
        try {
          return readFileSync(join(shellDir, name), 'utf8').includes(EXPECT_MARK)
        } catch {
          return false
        }
      })
    : false
  if (patched >= 1 && !shellHasMark) die('desktop-shell patched but BUILD_MARK not found')

  console.log(`[sync-desktop] ok version=${ver} mark=${mark} shellPatched=${patched}`)
  console.log('[sync-desktop] 请完全退出「江西中软工作助手」再开；本次已预刷 desktop-shell')
}

main()
