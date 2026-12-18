/**
 * 本机验收同步：Profile node_modules + package.json bundles + desktop-shell。
 * 用法（插件根目录）：node scripts/sync-desktop.mjs
 * 租户：默认同步本机已有的 jxdt（鼎泰）与 jxzr（中软）；
 *       DSH_TENANT=jxdt|jxzr 或 DSH_PROFILE_DIR=... 可覆盖。
 */
import { spawnSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PLUGIN_ID = '@zhongruan/dsh-esc'
const SHORT = 'dsh-esc'
const EXPECT_MARK = 'esc-0.1.94-market-copy'
const __dirname = dirname(fileURLToPath(import.meta.url))
const pluginRoot = join(__dirname, '..')
const localAppData = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')

function resolveHomes() {
  const explicit = (process.env.DSH_PROFILE_DIR || '').trim()
  if (explicit) {
    const profileDir = explicit
    const home = dirname(dirname(profileDir))
    return [{ label: 'env', profileDir, shellDir: join(home, 'desktop-shell') }]
  }
  const tenant = (process.env.DSH_TENANT || '').trim().toLowerCase()
  const candidates = [
    {
      label: 'jxdt',
      profileDir: join(localAppData, 'ZR_DSH', 'jxdt', 'dsh-home', 'profiles', 'desktop'),
      shellDir: join(localAppData, 'ZR_DSH', 'jxdt', 'dsh-home', 'desktop-shell'),
    },
    {
      label: 'jxzr',
      profileDir: join(localAppData, 'ZR_DSH', 'dsh-home', 'profiles', 'desktop'),
      shellDir: join(localAppData, 'ZR_DSH', 'dsh-home', 'desktop-shell'),
    },
  ]
  if (tenant === 'jxdt' || tenant === 'dingtai') return candidates.filter((c) => c.label === 'jxdt')
  if (tenant === 'jxzr' || tenant === 'zhongruan') return candidates.filter((c) => c.label === 'jxzr')
  return candidates.filter((c) => existsSync(c.profileDir))
}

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
    if (name === 'node_modules') continue
    const from = join(src, name)
    const to = join(dst, name)
    const st = statSync(from)
    if (st.isDirectory()) copyTree(from, to)
    else copyFileSync(from, to)
  }
}

function ensureProfileManifest(profilePackageJson, version) {
  if (!existsSync(profilePackageJson)) die(`missing profile package.json: ${profilePackageJson}`)
  const doc = JSON.parse(readFileSync(profilePackageJson, 'utf8'))
  doc.dependencies = doc.dependencies || {}
  doc.dependencies[PLUGIN_ID] = version
  doc.dsh = doc.dsh || {}
  doc.dsh.profile = doc.dsh.profile || {}
  const bundles = Array.isArray(doc.dsh.profile.bundles) ? [...doc.dsh.profile.bundles] : []
  const without = bundles.filter((x) => x !== PLUGIN_ID)
  // ESC 尽量靠前，方便设备分析插在其后
  without.unshift(PLUGIN_ID)
  doc.dsh.profile.bundles = [...new Set(without)]
  writeFileSync(profilePackageJson, JSON.stringify(doc, null, 2) + '\n', 'utf8')
  console.log(`[sync-desktop] profile package.json → deps+bundles ${PLUGIN_ID}@${version}`)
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

function patchDesktopShell(shellDir, clientSrc) {
  if (!existsSync(shellDir)) {
    console.warn(`[sync-desktop] no desktop-shell yet: ${shellDir}`)
    return { patched: 0, appended: 0 }
  }
  let patched = 0
  let appended = 0
  const files = readdirSync(shellDir).filter((n) => n.endsWith('.js'))
  const ranked = files
    .map((name) => {
      const file = join(shellDir, name)
      let text = ''
      try {
        text = readFileSync(file, 'utf8')
      } catch {
        return null
      }
      const hits = [
        '@zhongruan/dsh-device-assist',
        '@zhongruan/dsh-mom-docs',
        '@zhongruan/dsh-knowledge',
        PLUGIN_ID,
      ].filter((id) => text.includes(id)).length
      return { name, file, text, hits, size: text.length }
    })
    .filter(Boolean)
    .sort((a, b) => b.hits - a.hits || b.size - a.size)

  for (const item of ranked) {
    if (item.text.includes(PLUGIN_ID)) {
      let next = replaceClientBlock(item.text, clientSrc)
      if (
        (!next || next === item.text) &&
        /^\/\*\*[\s\S]*BUILD_MARK:[\s\S]*window\.__ModuleLoader__\.load\(/.test(item.text.slice(0, 400)) &&
        item.text.includes(`id: '${PLUGIN_ID}'`)
      ) {
        next = clientSrc.endsWith('\n') ? clientSrc : `${clientSrc}\n`
      }
      if (!next || next === item.text) continue
      writeFileSync(item.file, next, 'utf8')
      patched++
      console.log(`[sync-desktop] patched shell ${item.name}`)
      continue
    }
    if (item.hits >= 1) {
      const block = clientSrc.endsWith('\n') ? clientSrc : `${clientSrc}\n`
      writeFileSync(item.file, `${item.text.replace(/\s*$/, '')}\n${block}`, 'utf8')
      appended++
      console.log(`[sync-desktop] appended client into shell ${item.name}`)
    }
  }
  return { patched, appended }
}

function syncOne(home, version, clientSrc) {
  const { label, profileDir, shellDir } = home
  console.log(`[sync-desktop] === tenant ${label} ===`)
  console.log(`[sync-desktop] profile ${profileDir}`)
  if (!existsSync(profileDir)) die(`profile missing: ${profileDir}`)

  const profilePkg = join(profileDir, 'node_modules', '@zhongruan', SHORT)
  mkdirSync(profilePkg, { recursive: true })
  copyTree(join(pluginRoot, 'lib'), join(profilePkg, 'lib'))
  if (existsSync(join(pluginRoot, 'assets'))) {
    copyTree(join(pluginRoot, 'assets'), join(profilePkg, 'assets'))
  }
  copyFileSync(join(pluginRoot, 'package.json'), join(profilePkg, 'package.json'))
  const patchYml = join(pluginRoot, 'cordis.patch.yml')
  if (existsSync(patchYml)) copyFileSync(patchYml, join(profilePkg, 'cordis.patch.yml'))

  const utilPath = join(profilePkg, 'lib', 'util.js')
  if (existsSync(utilPath)) {
    const utilSrc = readFileSync(utilPath, 'utf8')
    if (!utilSrc.includes('.replace(/\\r\\n/g,')) {
      die(`[${label}] profile util.js missing CRLF normalize`)
    }
  }

  ensureProfileManifest(join(profileDir, 'package.json'), version)

  const { patched, appended } = patchDesktopShell(shellDir, clientSrc)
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
  if (!shellHasMark) {
    die(`[${label}] desktop-shell 未写入 BUILD_MARK（patched=${patched} appended=${appended}）`)
  }
  if (patched + appended < 1) {
    console.log(`[sync-desktop] shell 已含 ${EXPECT_MARK}，无需重写`)
  }
  console.log(
    `[sync-desktop] ok tenant=${label} version=${version} mark=${EXPECT_MARK} shellPatched=${patched} shellAppended=${appended}`,
  )
}

function main() {
  if (process.env.SKIP_BUILD !== '1') runBuild()
  const clientSrcPath = join(pluginRoot, 'lib', 'client.js')
  if (!existsSync(clientSrcPath)) die(`missing ${clientSrcPath}`)
  const clientSrc = readFileSync(clientSrcPath, 'utf8')
  if (!clientSrc.includes(EXPECT_MARK)) die(`client missing BUILD_MARK ${EXPECT_MARK}`)

  const pkg = JSON.parse(readFileSync(join(pluginRoot, 'package.json'), 'utf8'))
  const version = String(pkg.version || '0.0.0')
  const homes = resolveHomes()
  if (!homes.length) die('未找到本机 Profile（jxdt/jxzr）')

  for (const home of homes) syncOne(home, version, clientSrc)
  console.log('[sync-desktop] 请完全退出「江西鼎泰 / 江西中软工作助手」后再开；已预刷对应 desktop-shell')
}

main()
