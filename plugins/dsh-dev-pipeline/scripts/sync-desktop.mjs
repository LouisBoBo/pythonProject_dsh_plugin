/**
 * 本机验收同步：Profile node_modules + desktop-shell 界面缓存一并盖上。
 * 用法（插件根目录）：node scripts/sync-desktop.mjs
 */
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PLUGIN_ID = '@zhongruan/dsh-dev-pipeline'
const BUILD_MARK = 'dp-0.1.3-step5-inplace'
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
  'dsh-dev-pipeline',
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

let tsModule
function loadTypescript() {
  if (!tsModule) tsModule = createRequire(join(pluginRoot, 'package.json'))('typescript')
  return tsModule
}

function replaceClientBlock(bundle, clientSrc) {
  // 用 TS 语法树定位顶层 window.__ModuleLoader__.load({ id: PLUGIN_ID, ... }) 块；
  // 字符串/注释里的括号不再干扰边界，替换后再解析一遍确保语法有效。
  const ts = loadTypescript()
  const source = ts.createSourceFile('desktop-shell.js', bundle, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  for (const stmt of source.statements) {
    if (!ts.isExpressionStatement(stmt)) continue
    const expr = stmt.expression
    if (!ts.isCallExpression(expr)) continue
    const callee = expr.expression
    if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== 'load') continue
    if (callee.expression.getText(source) !== 'window.__ModuleLoader__') continue
    const arg = expr.arguments[0]
    if (!arg || !ts.isObjectLiteralExpression(arg)) continue
    let id = ''
    for (const prop of arg.properties) {
      if (
        ts.isPropertyAssignment(prop) &&
        ts.isIdentifier(prop.name) &&
        prop.name.text === 'id' &&
        ts.isStringLiteral(prop.initializer)
      ) {
        id = prop.initializer.text
        break
      }
    }
    if (id !== PLUGIN_ID) continue
    let start = stmt.getStart(source)
    const leading = ts.getLeadingCommentRanges(bundle, stmt.getFullStart())
    if (leading && leading.length > 0) start = leading[0].pos
    const next = `${bundle.slice(0, start)}${clientSrc.replace(/\s+$/, '')}${bundle.slice(expr.end)}`
    const check = ts.createSourceFile('desktop-shell.js', next, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS)
    if (check.parseDiagnostics && check.parseDiagnostics.length > 0) return null
    return next
  }
  return null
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
      /^\/\*\*[\s\S]*BUILD_MARK:[\s\S]*window\.__ModuleLoader__\.load\(/.test(text.slice(0, 500)) &&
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
  runBuild()
  const clientSrcPath = join(pluginRoot, 'lib', 'client.js')
  if (!existsSync(clientSrcPath)) die(`missing ${clientSrcPath}`)
  if (!existsSync(profilePkg)) die(`profile plugin missing: ${profilePkg}`)

  copyTree(join(pluginRoot, 'lib'), join(profilePkg, 'lib'))
  copyFileSync(join(pluginRoot, 'package.json'), join(profilePkg, 'package.json'))
  for (const name of ['cordis.patch.yml', 'compat-matrix.json', 'README.md']) {
    const p = join(pluginRoot, name)
    if (existsSync(p)) copyFileSync(p, join(profilePkg, name))
  }
  const skillsSrc = join(pluginRoot, 'skills')
  if (existsSync(skillsSrc)) copyTree(skillsSrc, join(profilePkg, 'skills'))

  const clientSrc = readFileSync(clientSrcPath, 'utf8')
  if (!clientSrc.includes(BUILD_MARK)) die(`client missing BUILD_MARK ${BUILD_MARK}`)
  const { patched } = patchDesktopShell(clientSrc)
  if (patched < 1) die('no desktop-shell js patched — abort (would leave stale UI)')

  const ver = JSON.parse(readFileSync(join(profilePkg, 'package.json'), 'utf8')).version
  const runner = join(profilePkg, 'lib', 'runner.js')
  if (!existsSync(runner) || !readFileSync(runner, 'utf8').includes('markStepsRewoundToCode')) {
    die('profile runner.js missing markStepsRewoundToCode')
  }
  console.log(`[sync-desktop] ok version=${ver} mark=${BUILD_MARK} shellPatched=${patched}`)
  console.log('[sync-desktop] 请完全退出「江西中软工作助手」再开；本次已预刷 desktop-shell')
}

main()
