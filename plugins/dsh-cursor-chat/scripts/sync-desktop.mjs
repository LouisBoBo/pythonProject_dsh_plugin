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

function runEsbuildFallback() {
  // 本机缺 @deepseek-ai/dsh-tools 类型时 tsc 会挂；关键服务端模块用 esbuild 出 lib。
  const entries = [
    'src/verify.ts',
    'src/orchestrator/runJob.ts',
    'src/cursor/runner.ts',
    'src/deleteIntent.ts',
    'src/serviceEnsure.ts',
    'src/backendRestart.ts',
    'src/completionAudit.ts',
    'src/deleteVerify.ts',
    'src/deliveryAudit.ts',
    'src/conclusion.ts',
    'src/projectRelease.ts',
    'src/self-test.ts',
  ]
  const r = spawnSync(
    process.execPath,
    [
      join(pluginRoot, 'node_modules', 'esbuild', 'bin', 'esbuild'),
      ...entries,
      '--outdir=lib',
      '--platform=node',
      '--format=esm',
      '--packages=external',
    ],
    { cwd: pluginRoot, stdio: 'inherit' },
  )
  if (r.status !== 0) {
    // 无本地 esbuild 时试 npx
    const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx'
    const r2 = spawnSync(
      npx,
      ['--yes', 'esbuild', ...entries, '--outdir=lib', '--platform=node', '--format=esm', '--packages=external'],
      { cwd: pluginRoot, stdio: 'inherit', shell: true },
    )
    if (r2.status !== 0) die('esbuild fallback failed')
  }
  console.log('[sync-desktop] tsc unavailable — used esbuild for verify/runJob')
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
  if (tsc.status !== 0) {
    console.warn('[sync-desktop] tsc failed — falling back to esbuild for critical modules')
    runEsbuildFallback()
  }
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
  const verifyJs = join(profilePkg, 'lib', 'verify.js')
  const runJobJs = join(profilePkg, 'lib', 'orchestrator', 'runJob.js')
  if (!existsSync(verifyJs) || !readFileSync(verifyJs, 'utf8').includes('isVerifyTimeout')) {
    die('profile verify.js missing isVerifyTimeout')
  }
  if (!existsSync(runJobJs) || !readFileSync(runJobJs, 'utf8').includes('isVerifyTimeout')) {
    die('profile runJob.js missing isVerifyTimeout')
  }
  if (!clientSrc.includes('cc-0.3.121-pack-release-assemblies')) die('client BUILD_MARK not updated')
  if (patched < 1) {
    console.warn('[sync-desktop] warning: no shell js patched (plugin id not found?)')
  }

  console.log(`[sync-desktop] ok version=${ver} mark=${mark} shellPatched=${patched}`)
  console.log('[sync-desktop] 请完全退出「江西中软工作助手」再开；本次已预刷 desktop-shell')
}

main()
