/** 自检：不依赖宿主、不碰网络，验证纯逻辑与本地文件行为。 */
process.env.DSH_PIPELINE_SELF_TEST = '1'

import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'

import { EVT_AUDIT_INTEGRITY_ALERT, verifyChain } from './audit.js'
import { captureStepCheckpoint, resolveDataPolicy, saveCheckpointBlobs } from './checkpoint.js'
import { configDefaults, loadConfig, mergeConfigLayer } from './config.js'
import { decideApproval, issueApprovalNonce } from './approval.js'
import {
  FIX_ROUNDS_EXHAUSTED,
  PR_REVIEW_ROUNDS_EXHAUSTED,
  formatReviewCard,
  fuseIfAuditBroken,
  notifyGateReview,
  settleFixCap,
  unfreezeRun,
  type ReviewCard,
} from './incident.js'
import { openAcceptance, promoteIfAccepted, submitAcceptance } from './steps/step11.js'
import { applyGateAfterStep, applyGateBeforeStep, artifactHash } from './gate.js'
import {
  appendMetric,
  formatMetricsSummary,
  readMetrics,
  summarizeMetrics,
} from './metrics.js'
import { appendCursorQuotaRow, buildCursorQuotaRow } from './quotaBridge.js'
import { buildDownCommand, deployRollbackBlock } from './steps/step10.js'
import { buildPipelineUi, extractRunIdFromText, formatElapsed } from './timeline.js'
import { decideStartGate, type StartGateItem } from './startGate.js'
import { parseJsonLoose, rankProviderIds, resetModelCacheForTest, resolveModel } from './llm.js'
import { git, gitStatus, resolveGitBash, runCommand, runBinary } from './exec.js'
import {
  authorize,
  pickEnv,
  POLICY_COMMAND_NOT_ALLOWED,
  POLICY_WRITE_PHASE_FORBIDDEN,
  withDeliveryStep,
} from './policy.js'
import {
  commitGateSuspend,
  guardDelivery,
  applyHighRiskRewind,
  applyPauseInterrupt,
  applyPrReviewResult,
  holdIfReviewUnavailable,
  holdIfValidationUnverified,
  reopenUnverifiedValidation,
  humanReviewLead,
  resumeAfterValidateWaiver,
  resumeAfterReviewUnavailable,
  pauseIfComposerSwitchOff,
  requestPause,
  reconcileConcurrentApproval,
  resumeBlockedReason,
  resetForFixRound,
  rollbackToCheckpoint,
  shouldResumeAfterApproval,
} from './runner.js'
import { prepareImages } from './images.js'
import { isAllowedValidationCommand, resolveValidationCommands, safeCommand } from './steps/step4.js'
import { detectDeployConfig, healthUrlFromScript, readWorkbuddyDeploy, yamlScalar } from './deployDetect.js'
import { isFullSuiteCommand, runStep6 } from './steps/step6.js'
import { DEPLOY_NOT_CONFIGURED, normalizeBashScriptCrlf, runStep10 } from './steps/step10.js'
import { runStep8 } from './steps/step8.js'
import { REVIEW_MODEL_UNAVAILABLE, runStep7 } from './steps/step7.js'
import { buildPrBody, prReviewRequested, runStep9 } from './steps/step9.js'
import { setBatchReviewRunnerForTest } from './batchReview.js'
import {
  CI_NOT_GREEN,
  ciConclusionFromRuns,
  highFindingLines,
  prCreateBlock,
  REVIEW_HIGH_RISK,
  REVIEW_UNAVAILABLE,
} from './prGate.js'
import {
  acceptValidateWaiver,
  commitBlockedByValidation,
  VALIDATE_FAILED,
  VALIDATE_UNVERIFIED,
} from './validateGate.js'
import {
  deltaSinceBaseline,
  filterScopePaths,
  isDbOrBinaryPath,
  restoreScope,
  sanitizeRelPath,
  snapshotScope,
} from './scope.js'
import {
  acquireWorkspaceLock,
  appendEvent,
  findOpenRunForSession,
  LOCK_HELD,
  noteGateTimeout,
  recoverOrphanedRuns,
  resolveStoredRun,
  saveEpic,
  saveRun,
  loadEpic,
  loadRun,
  initSteps,
  nowIso,
  newId,
  workspaceLockPath,
} from './store.js'
import { STEPS } from './steps/index.js'
import { STEP_IDS, type Epic, type PipelineConfig, type Plan, type Prd, type Run, type StepId } from './types.js'
import {
  detectValidationCommands,
  normalizeWorkspace,
  redactSecrets,
  scanSecrets,
} from './workspace.js'
import {
  assertRunLink,
  assessProtocol,
  createPending,
  CursorHttpError,
  getJob,
  latestPending,
  liveWrittenPaths,
  parseCursorJob,
  progressPhaseHint,
  probe,
  TERMINAL,
} from './cursorChat.js'
import { startComposerSwitchServer } from './switch-server.js'
import {
  composerSwitchBlock,
  composerSwitchPath,
  parseSwitchUpdate,
  readComposerSwitch,
  SWITCH_OFF_MESSAGE,
  writeComposerSwitch,
} from './switch.js'

let failed = 0

function check(label: string, ok: boolean, detail = ''): void {
  if (ok) {
    console.log(`  ✓ ${label}`)
  } else {
    failed += 1
    console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`)
  }
}

async function testComposerSwitchHttp(): Promise<void> {
  console.log('输入栏开关服务')
  const root = mkdtempSync(join(tmpdir(), 'dsh-switch-http-'))
  const started = await startComposerSwitchServer({ root, port: 0 })
  try {
    const got = await fetch(`${started.url}/switch`)
    const body = (await got.json()) as { ok?: boolean; enabled?: boolean }
    check('未设置时接口为关闭', got.status === 200 && body.ok === true && body.enabled === false)
    const turned = await fetch(`${started.url}/switch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'dsh-app://app' },
      body: '{"enabled":true}',
    })
    const turnedBody = (await turned.json()) as { ok?: boolean; enabled?: boolean }
    check(
      '本机页面可以打开',
      turned.status === 200 && turnedBody.enabled === true && readComposerSwitch(root) === true,
    )
    const evil = await fetch(`${started.url}/switch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
      body: '{"enabled":false}',
    })
    check('外站不能改开关', evil.status === 403 && readComposerSwitch(root) === true)
    const fuzzy = await fetch(`${started.url}/switch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1' },
      body: '{"enabled":"true"}',
    })
    check('字符串不能当打开', fuzzy.status === 400 && readComposerSwitch(root) === true)
  } finally {
    await started.close()
    rmSync(root, { recursive: true, force: true })
  }
}

function testComposerSwitchPausesRun(): void {
  console.log('输入栏开关暂停任务')
  const root = mkdtempSync(join(tmpdir(), 'dsh-switch-run-'))
  try {
    const cfg = makeCfg(root)
    const run = blankRun('run-switch-off', root, 'session-switch', nowIso())
    run.status = 'running'
    saveRun(cfg, run)
    writeComposerSwitch(false, root)
    const held = pauseIfComposerSwitchOff(cfg, run, root)
    const loaded = loadRun(cfg, run.id)
    check('关闭时暂停且不结案', held === true && loaded?.status === 'paused' && loaded.ended_at === '' && loaded.error === '')
    check('暂停不消耗打回', loaded?.fix_round === 0)
    writeComposerSwitch(true, root)
    run.status = 'running'
    check('打开时不暂停', pauseIfComposerSwitchOff(cfg, run, root) === false && run.status === 'running')
    const done = blankRun('run-switch-done', root, 'session-switch', nowIso())
    done.status = 'succeeded'
    done.ended_at = nowIso()
    writeComposerSwitch(false, root)
    check(
      '已完成不被开关改写',
      pauseIfComposerSwitchOff(cfg, done, root) === false && done.status === 'succeeded' && done.ended_at !== '',
    )

    const created = nowIso()
    const pausing = blankRun('run-pause', root, 'session-pause', created)
    pausing.status = 'running'
    pausing.current_step = '5'
    const step5 = pausing.steps.find((item) => item.step_id === '5')
    if (step5) step5.status = 'running'
    const epic: Epic = {
      id: 'epic-pause',
      workspace: root,
      raw_intake: { text: '改一处', chars: 3, images: [], one_liner: '改一处', source: 'text' },
      artifacts: {
        implement: {
          job_id: 'job-pause',
          status: 'running',
          detail: '',
          changed_files: [],
          deleted_files: [],
          gate: { class: 'running', reason: '写码进行中', summary: '写码进行中' },
          started_at: created,
          ended_at: '',
        },
      },
      created_at: created,
      updated_at: created,
    }
    pausing.epic_id = epic.id
    saveEpic(cfg, epic)
    saveRun(cfg, pausing)
    const asked = requestPause(cfg, epic, pausing)
    const pausedRun = loadRun(cfg, pausing.id)
    const pausedEpic = loadEpic(cfg, epic.id)
    check(
      '执行中可以暂停且不结案',
      asked === 'paused' &&
        pausedRun?.status === 'paused' &&
        pausedRun.ended_at === '' &&
        pausedRun.error === '' &&
        pausedRun.pause_requested !== true &&
        pausedRun.steps.find((item) => item.step_id === '5')?.status === 'pending' &&
        !pausedEpic?.artifacts.implement,
    )
    check('已暂停再暂停不改状态', requestPause(cfg, epic, pausedRun || pausing) === 'already')
    const finished = blankRun('run-pause-done', root, 'session-pause', created)
    finished.status = 'succeeded'
    finished.ended_at = created
    check('已完成不能暂停', requestPause(cfg, epic, finished) === 'rejected' && finished.status === 'succeeded')
    const heldRun = blankRun('run-pause-hold', root, 'session-pause', created)
    heldRun.status = 'running'
    heldRun.current_step = '5'
    heldRun.pause_requested = true
    const heldStep = heldRun.steps.find((item) => item.step_id === '5')
    if (heldStep) heldStep.status = 'running'
    const heldEpic: Epic = {
      ...epic,
      id: 'epic-pause-hold',
      artifacts: {
        implement: {
          job_id: 'job-hold',
          status: 'running',
          detail: '',
          changed_files: ['a.ts'],
          deleted_files: [],
          gate: { class: 'running', reason: '写码进行中', summary: '写码进行中' },
          started_at: created,
          ended_at: '',
        },
      },
    }
    check(
      '暂停打断不把任务写成取消',
      applyPauseInterrupt(cfg, heldEpic, heldRun, '5') === true &&
        String(heldRun.status) === 'paused' &&
        heldRun.ended_at === '' &&
        heldRun.steps.find((item) => item.step_id === '5')?.status === 'pending' &&
        !heldEpic.artifacts.implement,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

function testComposerSwitch(): void {
  console.log('输入栏开关')
  const root = mkdtempSync(join(tmpdir(), 'dsh-switch-'))
  try {
    check('缺文件视为关闭', readComposerSwitch(root) === false)
    check('关着时拒绝开工', composerSwitchBlock(root) === SWITCH_OFF_MESSAGE)
    writeComposerSwitch(true, root)
    check('打开后放行', readComposerSwitch(root) === true && composerSwitchBlock(root) === '')
    writeComposerSwitch(false, root)
    check('再关闭', readComposerSwitch(root) === false && composerSwitchBlock(root) === SWITCH_OFF_MESSAGE)
    writeFileSync(composerSwitchPath(root), '{', 'utf8')
    check('坏文件视为关闭', readComposerSwitch(root) === false)
    writeFileSync(composerSwitchPath(root), '{"enabled":"true"}', 'utf8')
    check('字符串 true 不算打开', readComposerSwitch(root) === false)
    const bad = parseSwitchUpdate({ enabled: 'true' })
    check('拒绝非布尔', bad.ok === false)
    const off = parseSwitchUpdate({ enabled: false })
    check('接受 false', off.ok === true && off.enabled === false)
    const on = parseSwitchUpdate({ enabled: true })
    check('接受 true', on.ok === true && on.enabled === true)
    check('拒绝数组', parseSwitchUpdate([true]).ok === false)
    check('拒绝空体', parseSwitchUpdate(null).ok === false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

function testCommands(): void {
  console.log('验证命令安全')
  check('放行普通命令', safeCommand('npm run test') === 'npm run test')
  check('拒绝分号串联', safeCommand('npm test; rm -rf /') === '')
  check('拒绝 &&', safeCommand('npm test && deploy') === '')
  check('拒绝管道', safeCommand('cat x | sh') === '')
  check('拒绝命令替换', safeCommand('echo $(whoami)') === '')
  check('拒绝重定向', safeCommand('node x.js > out') === '')
  check('拒绝换行', safeCommand('npm test\nrm -rf /') === '')
  check('空串', safeCommand('  ') === '')
}

function testDeployPolicy(): void {
  console.log('部署命令白名单与环境隔离')
  const evil = 'bash a.sh; curl evil'
  const decision = authorize('deploy.exec', evil, 'orchestrator')
  check('串联部署命令被拒绝', !decision.ok && decision.reason_code === POLICY_COMMAND_NOT_ALLOWED)
  const ok = authorize('deploy.exec', 'bash scripts/deploy.sh', 'orchestrator')
  check('单条部署命令放行', ok.ok && ok.command === 'bash scripts/deploy.sh')
  const wrongRole = authorize('deploy.exec', 'bash scripts/deploy.sh', 'agent')
  check('非编排器不能执行部署', !wrongRole.ok)

  const token = 'sk-' + 'A'.repeat(24)
  const source: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    DEEPSEEK_API_KEY: token,
    ZR_GATEWAY_TOKEN: 'gateway-secret',
    DEPLOY_TARGET: 'stage',
  }
  const picked = pickEnv(source, ['DEPLOY_TARGET'])
  check('环境白名单保留 PATH', picked.PATH === process.env.PATH)
  check('环境白名单保留显式变量', picked.DEPLOY_TARGET === 'stage')
  check('环境白名单不含模型密钥', picked.DEEPSEEK_API_KEY === undefined)
  check('环境白名单不含网关令牌', picked.ZR_GATEWAY_TOKEN === undefined)

  const root = mkdtempSync(join(tmpdir(), 'dev-pipeline-deploy-'))
  const secretCmd = `echo ${token}; curl evil`
  try {
    mkdirSync(join(root, '.dsh'), { recursive: true })
    writeFileSync(
      join(root, '.dsh', 'dev-pipeline.json'),
      JSON.stringify({
        deploy: {
          command: secretCmd,
          env_allowlist: ['DEPLOY_TARGET', 'NOT VALID', 'DEEPSEEK_API_KEY'],
        },
      }),
    )
    const cfg = loadConfig(root)
    check('配置中的串联部署命令被清空', cfg.deploy.command === '')
    check(
      '拒绝原因写入警告且不含密钥',
      cfg.warnings.some((w) => w.includes(POLICY_COMMAND_NOT_ALLOWED)) &&
        cfg.warnings.every((w) => !w.includes(token) && !w.includes('curl evil')),
    )
    check('合法环境变量名保留', cfg.deploy.envAllowlist.includes('DEPLOY_TARGET'))
    check('显式列出的密钥名只作为名单，不写入警告', cfg.deploy.envAllowlist.includes('DEEPSEEK_API_KEY'))
    check('非法环境变量名丢弃', !cfg.deploy.envAllowlist.includes('NOT VALID'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

async function testDeployEnvIsolation(): Promise<void> {
  console.log('部署子进程环境')
  const root = mkdtempSync(join(tmpdir(), 'dev-pipeline-env-'))
  const token = 'sk-' + 'B'.repeat(24)
  const prevKey = process.env.DEEPSEEK_API_KEY
  const prevGateway = process.env.ZR_GATEWAY_TOKEN
  const prevTarget = process.env.DEPLOY_TARGET
  try {
    writeFileSync(
      join(root, 'print-env.js'),
      [
        "process.stdout.write(process.env.DEEPSEEK_API_KEY ? 'LEAK' : 'ABSENT')",
        "process.stdout.write('|')",
        "process.stdout.write(process.env.ZR_GATEWAY_TOKEN ? 'LEAK2' : 'ABSENT2')",
        "process.stdout.write('|')",
        "process.stdout.write(process.env.DEPLOY_TARGET || 'NO_TARGET')",
      ].join('\n'),
    )
    process.env.DEEPSEEK_API_KEY = token
    process.env.ZR_GATEWAY_TOKEN = 'gateway-secret'
    process.env.DEPLOY_TARGET = 'stage'
    const isolated = await runCommand('node print-env.js', {
      cwd: root,
      timeoutMs: 15_000,
      envAllowlist: ['DEPLOY_TARGET'],
    })
    check(
      '隔离子进程不带出密钥和网关令牌',
      isolated.exit_code === 0 && isolated.stdout === 'ABSENT|ABSENT2|stage',
      isolated.stdout || isolated.stderr,
    )
    check('隔离输出不含密钥原文', !isolated.output.includes(token))
    const inherited = await runCommand('node print-env.js', {
      cwd: root,
      timeoutMs: 15_000,
    })
    check(
      '未指定白名单时仍继承宿主环境',
      inherited.exit_code === 0 && inherited.stdout.startsWith('LEAK|LEAK2|'),
      inherited.stdout || inherited.stderr,
    )
    if (process.platform === 'win32' && resolveGitBash()) {
      const bashOut = await runCommand('bash --version', {
        cwd: root,
        timeoutMs: 15_000,
        envAllowlist: [],
      })
      check(
        'Windows 下 bash 命令走 Git Bash 而非 WSL',
        bashOut.exit_code === 0 &&
          /cygwin|msys/i.test(bashOut.stdout) &&
          !/linux-gnu/i.test(bashOut.stdout),
        bashOut.stdout.split('\n')[0] || bashOut.stderr,
      )
    }
  } finally {
    if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY
    else process.env.DEEPSEEK_API_KEY = prevKey
    if (prevGateway === undefined) delete process.env.ZR_GATEWAY_TOKEN
    else process.env.ZR_GATEWAY_TOKEN = prevGateway
    if (prevTarget === undefined) delete process.env.DEPLOY_TARGET
    else process.env.DEPLOY_TARGET = prevTarget
    rmSync(root, { recursive: true, force: true })
  }
}

function testRegistry(): void {
  console.log('步骤注册表')
  check('步骤数 11', STEPS.length === 11, String(STEPS.length))
  check(
    '顺序与 STEP_IDS 一致',
    STEPS.every((s, i) => s.id === STEP_IDS[i]),
  )
  check('第 10 步仍是部署', STEPS[9]?.id === '10' && STEPS[9].title.includes('部署'))
  check('第 11 步是验收', STEPS[10]?.id === '11' && STEPS[10].title.includes('验收'))
  check(
    '每步有技能名与标题',
    STEPS.every((s) => Boolean(s.skill && s.title && typeof s.run === 'function')),
  )
}

function testSecrets(): void {
  console.log('密钥扫描')
  const fakeToken = ['s', 'k', '-'].join('') + 'A'.repeat(24)
  check('识别 API Token', scanSecrets(`const key = "${fakeToken}"`).length > 0)
  check('识别私钥', scanSecrets('-----BEGIN RSA PRIVATE KEY-----').length > 0)
  check('识别明文口令', scanSecrets('password = "supersecretvalue"').length > 0)
  check('普通代码不误报', scanSecrets('const password = process.env.PASSWORD').length === 0)
}

function testScopeSanitize(): void {
  console.log('路径净化与范围过滤')
  const ws = '/tmp/ws-demo'
  check('放行普通相对路径', sanitizeRelPath(ws, 'src/a.ts') === 'src/a.ts')
  check('反斜杠归一', sanitizeRelPath(ws, 'src\\b.ts') === 'src/b.ts')
  check('拒绝上级目录', sanitizeRelPath(ws, '../etc/passwd') === '')
  check('拒绝嵌套上级目录', sanitizeRelPath(ws, 'src/../../x') === '')
  check('拒绝绝对路径', sanitizeRelPath(ws, '/etc/passwd') === '')
  check('拒绝盘符路径', sanitizeRelPath(ws, 'C:/Windows/win.ini') === '')
  check('拒绝 pathspec magic', sanitizeRelPath(ws, ':(glob)**/*') === '')
  check('拒绝 .git', sanitizeRelPath(ws, '.git/config') === '')
  check('拒绝换行', sanitizeRelPath(ws, 'a\nb') === '')
  check('数据库被过滤', isDbOrBinaryPath('engine/data/erp.db'))
  check('依赖目录被过滤', isDbOrBinaryPath('node_modules/x/index.js'))
  check('源码不过滤', !isDbOrBinaryPath('src/index.ts'))
  const filtered = filterScopePaths(ws, ['src/a.ts', './src/a.ts', 'foo.db', '../x', 42])
  check('范围过滤去重净化', filtered.length === 1 && filtered[0] === 'src/a.ts', JSON.stringify(filtered))
}

function testValidationAllowlist(): void {
  console.log('验证命令白名单')
  const allowed = [
    'npm test',
    'npm run build',
    'pnpm run typecheck',
    'yarn lint',
    'pytest -q',
    'python3 -m pytest',
    'go test ./...',
    'cargo test',
    'make test',
    'git diff --check',
  ]
  for (const cmd of allowed) check(`放行 ${cmd}`, isAllowedValidationCommand(cmd))
  const denied = ['rm -rf /', 'npm test; rm -rf /', 'curl http://127.0.0.1:22', 'node evil.js', 'npm install left-pad']
  for (const cmd of denied) check(`拒绝 ${cmd}`, !isAllowedValidationCommand(cmd))
}

function testRedact(): void {
  console.log('输出脱敏')
  const token = ['s', 'k', '-'].join('') + 'B'.repeat(24)
  const bearer = 'abc123def456ghi789jkl0'
  const out = redactSecrets(`Authorization: Bearer ${bearer}\nkey=${token}`)
  check('Bearer 被掩码', !out.includes(bearer))
  check('sk- Token 被掩码', !out.includes(token))
  check('普通文本保留', redactSecrets('build ok').includes('build ok'))
}

function testImages(): void {
  console.log('附图转交')
  const home = mkdtempSync(join(tmpdir(), 'dev-pipeline-img-'))
  const prev = process.env.CURSOR_CHAT_HOME
  process.env.CURSOR_CHAT_HOME = home
  try {
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    )
    const out = prepareImages([
      `data:image/png;base64,${png.toString('base64')}`,
      'https://example.com/x.png',
      '../secret.png',
    ])
    check('data URL 落盘为引用', out.refs.length === 1 && out.refs[0].mimeType === 'image/png', JSON.stringify(out.refs))
    check('远程图片被拒绝', out.warnings.some((w) => w.includes('远程图片')))
    check('落盘在 cursor-chat 目录', out.refs[0]?.path.startsWith(join(home, 'uploads')), out.refs[0]?.path)
  } finally {
    if (prev === undefined) delete process.env.CURSOR_CHAT_HOME
    else process.env.CURSOR_CHAT_HOME = prev
    rmSync(home, { recursive: true, force: true })
  }
}

async function testScopeBaseline(): Promise<void> {
  console.log('写码基线增量（git）')
  const root = mkdtempSync(join(tmpdir(), 'dev-pipeline-git-'))
  try {
    const init = await runBinary('git', ['init', '-q'], { cwd: root })
    if (init.exit_code !== 0) {
      check('git 可用', false, init.stderr.slice(0, 200))
      return
    }
    await git(['config', 'user.email', 'test@example.com'], root)
    await git(['config', 'user.name', 'test'], root)
    writeFileSync(join(root, 'a.txt'), 'one\n')
    writeFileSync(join(root, 'b.txt'), 'one\n')
    writeFileSync(join(root, 'r1.txt'), 'rename\n')
    await git(['add', '-A'], root)
    await git(['commit', '-q', '-m', 'init'], root)

    writeFileSync(join(root, 'a.txt'), 'user-edit\n')
    writeFileSync(join(root, 'b.txt'), 'user-edit-b\n')
    mkdirSync(join(root, 'newdir'))
    writeFileSync(join(root, 'newdir', 'f.txt'), 'keep\n')
    const baseline = await snapshotScope(root)
    check(
      '基线记录脏文件',
      baseline.git && Object.keys(baseline.paths).length === 3,
      JSON.stringify(Object.keys(baseline.paths)),
    )
    check('未跟踪目录展开成文件', Boolean(baseline.paths['newdir/f.txt']))

    writeFileSync(join(root, 'a.txt'), 'run-edit\n')
    writeFileSync(join(root, 'c.txt'), 'new\n')
    const delta = await deltaSinceBaseline(root, baseline)
    check('识别本次修改', delta.changed.includes('a.txt'), JSON.stringify(delta.changed))
    check('识别本次新建', delta.changed.includes('c.txt'))
    check(
      '原有脏文件不误算',
      delta.untouched_baseline.includes('b.txt') && delta.untouched_baseline.includes('newdir/f.txt'),
      JSON.stringify(delta.untouched_baseline),
    )

    await git(['mv', 'r1.txt', 'r2.txt'], root)
    const rows = await gitStatus(root)
    const rename = rows.find((r) => r.code.startsWith('R'))
    check('重命名取新路径', Boolean(rename && rename.path === 'r2.txt'), JSON.stringify(rows))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

function testAuditChain(): void {
  console.log('审计哈希链')
  const root = mkdtempSync(join(tmpdir(), 'dev-pipeline-audit-'))
  try {
    const cfg = makeCfg(root)
    const now = nowIso()
    const run: Run = {
      id: newId('run'),
      epic_id: 'epic-audit',
      session_id: 's-audit',
      workspace: root,
      status: 'running',
      current_step: '3',
      steps: initSteps(),
      events: [],
      fix_round: 0,
      max_fix_rounds: 3,
      cancel_requested: false,
      mode: 'auto',
      message: '审计',
      created_at: now,
      updated_at: now,
      started_at: now,
      ended_at: '',
      error: '',
    }
    for (let i = 0; i < 1200; i += 1) appendEvent(cfg, run, 'log', `n=${i}`, '3')
    saveRun(cfg, run)
    const chain = verifyChain(cfg.dataRoot, run.id)
    check('1200 条哈希链通过', chain.ok && chain.count === 1200, chain.ok ? '' : chain.detail)
    const lines = readFileSync(join(root, 'events', `${run.id}.jsonl`), 'utf8')
      .split(/\n/)
      .filter(Boolean)
    check(
      'jsonl 保留首尾事件',
      lines.length === 1200 && lines[0].includes('n=0') && lines[1199].includes('n=1199'),
      String(lines.length),
    )
    const raw = JSON.parse(readFileSync(join(root, 'runs', `${run.id}.json`), 'utf8')) as {
      events?: unknown
      audit_count?: number
    }
    check('运行态 JSON 不再内嵌 events', !Object.prototype.hasOwnProperty.call(raw, 'events'))
    check('对账计数等于链长', raw.audit_count === 1200)
    const loaded = loadRun(cfg, run.id)
    check(
      '状态仍能读到最近 500 条',
      loaded?.events.length === 500 && loaded.events[loaded.events.length - 1]?.message === 'n=1199',
      String(loaded?.events.length || 0),
    )
    check('最近窗口不含已被拆出的最早事件', !loaded?.events.some((e) => e.message === 'n=0'))

    const tamper: Run = { ...run, id: newId('run'), events: [] }
    for (let i = 0; i < 5; i += 1) appendEvent(cfg, tamper, 'log', `t=${i}`, '3')
    saveRun(cfg, tamper)
    const tamperFile = join(root, 'events', `${tamper.id}.jsonl`)
    const tamperLines = readFileSync(tamperFile, 'utf8').split(/\n/).filter(Boolean)
    const third = JSON.parse(tamperLines[2]) as { message: string }
    third.message = 'tampered'
    tamperLines[2] = JSON.stringify(third)
    writeFileSync(tamperFile, `${tamperLines.join('\n')}\n`)
    const bad = verifyChain(cfg.dataRoot, tamper.id)
    check(
      '篡改第 3 行校验失败',
      !bad.ok && bad.line === 3 && bad.code === EVT_AUDIT_INTEGRITY_ALERT,
      bad.ok ? 'chain ok' : bad.detail,
    )
    const alerts = readFileSync(join(root, 'events', `${tamper.id}.alerts.jsonl`), 'utf8')
    check('篡改触发告警', alerts.includes(EVT_AUDIT_INTEGRITY_ALERT))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

function blankRun(id: string, workspace: string, sessionId: string, createdAt: string): Run {
  return {
    id,
    epic_id: 'epic-lock',
    session_id: sessionId,
    workspace,
    status: 'paused',
    current_step: '1',
    steps: initSteps(),
    events: [],
    fix_round: 0,
    max_fix_rounds: 3,
    cancel_requested: false,
    mode: 'auto',
    message: workspace,
    created_at: createdAt,
    updated_at: createdAt,
    started_at: createdAt,
    ended_at: '',
    error: '',
  }
}

function testLockAndResolve(): void {
  console.log('跨进程锁与任务定位')
  const root = mkdtempSync(join(tmpdir(), 'dev-pipeline-lock-'))
  const projectA = join(root, 'project-a')
  const projectB = join(root, 'project-b')
  try {
    const cfg = makeCfg(root)
    mkdirSync(projectA, { recursive: true })
    mkdirSync(projectB, { recursive: true })
    const older = blankRun('run-lock-older', projectA, 'session-a', '2026-12-01T00:00:00.000Z')
    const newer = blankRun('run-lock-newer', projectB, 'session-b', '2026-12-01T01:00:00.000Z')
    saveRun(cfg, older)
    saveRun(cfg, newer)
    check('无 id、无会话时不取全局最近任务', resolveStoredRun(cfg, '', '') === null)
    check(
      '会话只命中自己的任务',
      resolveStoredRun(cfg, '', 'session-a')?.id === older.id,
    )
    check(
      '会话加另一工程时不命中',
      resolveStoredRun(cfg, '', 'session-a', projectB) === null,
    )
    check(
      '会话加本工程命中',
      resolveStoredRun(cfg, '', 'session-a', projectA)?.id === older.id,
    )
    check('精确 id 受工程约束', resolveStoredRun(cfg, newer.id, '', projectA) === null)
    check('精确 id 在本工程命中', resolveStoredRun(cfg, newer.id, '', projectB)?.id === newer.id)

    const first = acquireWorkspaceLock(cfg, projectA)
    check('第一个进程拿到锁', first.ok)
    const second = acquireWorkspaceLock(cfg, projectA)
    check(
      '同工程第二个进程被拒绝',
      !second.ok && second.code === LOCK_HELD && second.pid === process.pid,
    )
    const other = acquireWorkspaceLock(cfg, projectB)
    check('另一工程不受影响', other.ok)
    if (first.ok) first.release()
    if (other.ok) other.release()
    const again = acquireWorkspaceLock(cfg, projectA)
    check('释放后可以重新获取', again.ok)
    if (again.ok) again.release()

    const stalePath = workspaceLockPath(cfg.dataRoot, projectA)
    check('锁路径可计算', Boolean(stalePath))
    if (stalePath) {
      mkdirSync(dirname(stalePath), { recursive: true })
      writeFileSync(
        stalePath,
        JSON.stringify({ pid: 2_147_483_646, token: 'dead', workspace: projectA, at: nowIso() }),
      )
      const recovered = recoverOrphanedRuns(cfg)
      check('过期锁被启动回收', recovered === 0 && !existsSync(stalePath))
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

function testRecoverLeavesLiveOwner(): void {
  console.log('启动恢复不打断持锁进程')
  const root = mkdtempSync(join(tmpdir(), 'dev-pipeline-live-lock-'))
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  try {
    const cfg = makeCfg(root)
    const now = nowIso()
    const run: Run = {
      id: newId('run'),
      epic_id: newId('epic'),
      session_id: 'live-lock',
      workspace: root,
      status: 'running',
      current_step: '5',
      steps: initSteps(),
      events: [],
      fix_round: 0,
      max_fix_rounds: 3,
      cancel_requested: false,
      mode: 'auto',
      message: '运行中',
      created_at: now,
      updated_at: now,
      started_at: now,
      ended_at: '',
      error: '',
    }
    run.steps[4].status = 'running'
    saveRun(cfg, run)
    const lockPath = workspaceLockPath(cfg.dataRoot, root)
    check('能算出对方的锁路径', Boolean(lockPath && child.pid))
    if (!lockPath || !child.pid) return
    mkdirSync(dirname(lockPath), { recursive: true })
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: child.pid, token: 'other', workspace: root, at: now }),
    )
    const kept = recoverOrphanedRuns(cfg)
    const still = loadRun(cfg, run.id)
    const eventsFile = join(root, 'events', `${run.id}.jsonl`)
    const eventsText = existsSync(eventsFile) ? readFileSync(eventsFile, 'utf8') : ''
    check('其他存活进程持锁时不暂停', kept === 0 && still?.status === 'running')
    check('不给持锁任务追加暂停记录', !eventsText.includes('宿主重启'))

    writeFileSync(
      lockPath,
      JSON.stringify({ pid: 2_147_483_646, token: 'dead', workspace: root, at: now }),
    )
    const paused = recoverOrphanedRuns(cfg)
    const after = loadRun(cfg, run.id)
    check('锁失效后仍暂停遗留任务', paused === 1 && after?.status === 'paused')
  } finally {
    child.kill()
    rmSync(root, { recursive: true, force: true })
  }
}

function makeCfg(root: string): PipelineConfig {
  const cfg = loadConfig()
  cfg.dataRoot = root
  cfg.warnings = []
  return cfg
}

function testStore(): void {
  console.log('账本与恢复')
  const root = mkdtempSync(join(tmpdir(), 'dev-pipeline-test-'))
  try {
    const cfg = makeCfg(root)
    mkdirSync(join(root, 'runs'), { recursive: true })
    mkdirSync(join(root, 'epics'), { recursive: true })
    const now = nowIso()
    const epic: Epic = {
      id: newId('epic'),
      workspace: root,
      raw_intake: { text: '测试', chars: 2, images: [], one_liner: '测试', source: 'text' },
      artifacts: {},
      created_at: now,
      updated_at: now,
    }
    saveEpic(cfg, epic)
    const run: Run = {
      id: newId('run'),
      epic_id: epic.id,
      session_id: 's1',
      workspace: root,
      status: 'running',
      current_step: '3',
      steps: initSteps(),
      events: [],
      fix_round: 0,
      max_fix_rounds: 3,
      cancel_requested: false,
      mode: 'auto',
      message: '测试',
      created_at: now,
      updated_at: now,
      started_at: now,
      ended_at: '',
      error: '',
    }
    run.steps[2].status = 'running'
    saveRun(cfg, run)
    const loaded = loadRun(cfg, run.id)
    check('Run 落盘可读', Boolean(loaded && loaded.id === run.id))
    const recovered = recoverOrphanedRuns(cfg)
    const after = loadRun(cfg, run.id)
    check('遗留 running 被暂停', recovered === 1 && after?.status === 'paused')
    check('运行中的步骤回到 pending', after?.steps[2].status === 'pending')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

async function testWorkspace(): Promise<void> {
  console.log('工程画像与命令探测')
  const root = mkdtempSync(join(tmpdir(), 'dev-pipeline-ws-'))
  try {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'x', scripts: { test: 'node -e ""', typecheck: 'tsc --noEmit' } }),
    )
    writeFileSync(join(root, 'README.md'), '# demo')
    const ws = normalizeWorkspace(root)
    check('工作区规范化', ws === root)
    let rejected = false
    try {
      normalizeWorkspace(join(root, 'missing'))
    } catch {
      rejected = true
    }
    check('拒绝不存在的目录', rejected)
    const commands = detectValidationCommands(root)
    check('探测到 npm 验证命令', commands.some((c) => c.startsWith('npm run ')), commands.join(', '))
    const nested = mkdtempSync(join(tmpdir(), 'dev-pipeline-py-'))
    try {
      mkdirSync(join(nested, 'backend', 'tests'), { recursive: true })
      writeFileSync(
        join(nested, 'pyproject.toml'),
        '[project]\nname = "demo"\n\n[tool.pytest.ini_options]\ntestpaths = ["backend/tests"]\n',
      )
      writeFileSync(join(nested, 'backend', 'tests', 'test_demo.py'), 'def test_ok():\n    assert True\n')
      const found = detectValidationCommands(nested)
      const pytestCmd = found.find((c) => c.includes('pytest'))
      check('pyproject 的 testpaths 能探测到 pytest', Boolean(pytestCmd), found.join(', '))
    } finally {
      rmSync(nested, { recursive: true, force: true })
    }
    const out = await runCommand('echo dev-pipeline-ok', { cwd: root, timeoutMs: 10_000 })
    check('子进程执行', out.exit_code === 0 && out.stdout.includes('dev-pipeline-ok'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

function testProtocol(): void {
  console.log('协议版本与 Job 校验')
  const missing = assessProtocol(undefined)
  check('旧服务未声明版本时放行', missing.ok && Boolean(missing.warning))
  const current = assessProtocol(1)
  check('版本 1 通过且不警告', current.ok && !current.warning)
  const mismatch = assessProtocol(2)
  check('版本不一致拒绝', !mismatch.ok && mismatch.detail.includes('不一致'))
  check('空字符串视为未声明', assessProtocol('').ok)

  let forged = false
  try {
    parseCursorJob({ ok: true, job: { foo: 1 } }, 'job-1')
  } catch (err) {
    forged = err instanceof CursorHttpError && err.schema && !err.network
  }
  check('伪造 Job 被 schema 挡住', forged)

  let badStatus = false
  try {
    parseCursorJob({ job: { id: 'job-1' } }, 'job-1')
  } catch (err) {
    badStatus = err instanceof CursorHttpError && err.schema
  }
  check('缺少 status 被拒绝', badStatus)

  let wrongId = false
  try {
    parseCursorJob({ job: { id: 'other', status: 'running' } }, 'job-1')
  } catch (err) {
    wrongId = err instanceof CursorHttpError && err.schema
  }
  check('响应 id 对不上请求', wrongId)

  const job = parseCursorJob(
    {
      ok: true,
      job: {
        id: 'job-1',
        status: 'succeeded',
        changed_files: ['src/a.ts'],
        deleted_files: [],
        pipeline_run_id: 'run-1',
      },
    },
    'job-1',
  )
  check('合法 Job 保留改动文件和流水线编号', job.pipeline_run_id === 'run-1' && job.changed_files?.[0] === 'src/a.ts')
  const editing = parseCursorJob(
    {
      job: {
        id: 'job-live',
        status: 'running',
        changed_files: [],
        deleted_files: [],
        transcript: [
          { id: 'r1', kind: 'tool', name: 'read', path: 'README.md', tool_status: 'completed' },
          { id: 'e1', kind: 'tool', name: 'edit', path: 'frontend/src/views/reports/EquipmentDowntimeReportView.vue', tool_status: 'completed' },
          { id: 'e2', kind: 'tool', name: 'edit', path: 'backend/tests/test_downtime_report.py', tool_status: 'running' },
          { id: 'd1', kind: 'tool', name: 'delete', path: 'frontend/src/views/reports/Old.vue', tool_status: 'completed' },
          { id: 'x1', kind: 'tool', name: 'edit', path: 'skip.py', tool_status: 'error' },
        ],
      },
    },
    'job-live',
  )
  const live = liveWrittenPaths(editing)
  check(
    '进行中的编辑按工具路径计数',
    live.changed.length === 2 &&
      live.changed[0].endsWith('EquipmentDowntimeReportView.vue') &&
      live.changed[1] === 'backend/tests/test_downtime_report.py' &&
      live.deleted.length === 1 &&
      live.deleted[0].endsWith('Old.vue'),
  )
  check(
    '快照里的改动优先于过程工具',
    liveWrittenPaths({ ...editing, changed_files: ['src/a.ts'], deleted_files: [] }).changed[0] === 'src/a.ts' &&
      liveWrittenPaths({ id: 'job-live', status: 'running' }).changed.length === 0,
  )
  check(
    '写码阶段提示优先 detail（验证心跳）',
    progressPhaseHint({
      id: 'job-phase',
      status: 'running',
      detail: '编译验证仍在跑：test · 已 45s · python -m pytest -x -q',
      transcript: [{ id: 's1', kind: 'status', text: '旧状态' }],
    }).includes('编译验证仍在跑'),
  )
  check(
    '无 detail 时用 transcript 最新 status',
    progressPhaseHint({
      id: 'job-phase2',
      status: 'running',
      transcript: [
        { id: 's1', kind: 'status', text: '质量门控：YELLOW' },
        { id: 's2', kind: 'status', text: '验证超时，Cursor 续修一轮…' },
      ],
    }).includes('验证超时'),
  )
  check('空删除列表仍保留', Array.isArray(job.deleted_files) && job.deleted_files.length === 0)

  const bare = parseCursorJob({ job: { id: 'job-1', status: 'running' } }, 'job-1')
  let absentOk = true
  try {
    assertRunLink(bare, 'run-1')
  } catch {
    absentOk = false
  }
  check('旧 Job 没有流水线编号时继续', absentOk)

  let linked = false
  try {
    assertRunLink(job, 'run-other')
  } catch (err) {
    linked = err instanceof CursorHttpError && err.schema
  }
  check('流水线编号对不上时拒绝', linked)
  let same = true
  try {
    assertRunLink(job, 'run-1')
  } catch {
    same = false
  }
  check('流水线编号一致时通过', same)
}

async function testWritePhase(): Promise<void> {
  console.log('写码阶段动作拦截')
  const root = mkdtempSync(join(tmpdir(), 'dev-pipeline-phase-'))
  try {
    const cfg = makeCfg(root)
    const now = nowIso()
    const run: Run = {
      id: newId('run'),
      epic_id: newId('epic'),
      session_id: 'phase',
      workspace: root,
      status: 'running',
      current_step: '5',
      steps: initSteps(),
      events: [],
      fix_round: 0,
      max_fix_rounds: 3,
      cancel_requested: false,
      mode: 'auto',
      message: '写码',
      created_at: now,
      updated_at: now,
      started_at: now,
      ended_at: '',
      error: '',
    }
    saveRun(cfg, run)
    const push = guardDelivery(cfg, run, 'push')
    const deploy = guardDelivery(cfg, run, 'deploy')
    const commit = guardDelivery(cfg, run, 'commit')
    const pr = guardDelivery(cfg, run, 'pr')
    check('写码阶段拒绝 push', !push.ok && push.reason_code === POLICY_WRITE_PHASE_FORBIDDEN)
    check('写码阶段拒绝 deploy', !deploy.ok && deploy.reason_code === POLICY_WRITE_PHASE_FORBIDDEN)
    check('写码阶段拒绝 commit', !commit.ok && commit.reason_code === POLICY_WRITE_PHASE_FORBIDDEN)
    check('写码阶段拒绝 pr', !pr.ok && pr.reason_code === POLICY_WRITE_PHASE_FORBIDDEN)
    const chain = verifyChain(cfg.dataRoot, run.id)
    const file = join(root, 'events', `${run.id}.jsonl`)
    const text = existsSync(file) ? readFileSync(file, 'utf8') : ''
    check('拒绝写入哈希链', chain.ok && chain.count === 4)
    check('留痕含原因码且不含命令文本', text.includes(POLICY_WRITE_PHASE_FORBIDDEN) && !text.includes('bash '))
    check('push 与 deploy 都留痕', text.includes('拒绝 push') && text.includes('拒绝 deploy'))

    run.current_step = '8'
    const pushLater = guardDelivery(cfg, run, 'push')
    run.current_step = '10'
    const deployLater = guardDelivery(cfg, run, 'deploy')
    const after = verifyChain(cfg.dataRoot, run.id)
    check('第 8 步允许 push', pushLater.ok)
    check('第 10 步允许 deploy', deployLater.ok)
    check('放行不追加拒绝记录', after.ok && after.count === 4)

    run.current_step = '5'
    const marker = 'dev-pipeline-phase-marker'
    const deny = (action: 'commit' | 'push' | 'pr' | 'deploy') => {
      guardDelivery(cfg, run, action)
    }
    const deniedShell = await withDeliveryStep(
      '5',
      () => runCommand(`echo ${marker}`, { cwd: root, timeoutMs: 10_000 }),
      deny,
    )
    const deniedPush = await withDeliveryStep(
      '5',
      () => git(['push', 'origin', 'HEAD'], root, { timeoutMs: 10_000 }),
      deny,
    )
    const deniedPr = await withDeliveryStep(
      '5',
      () => runBinary('gh', ['pr', 'create', '--title', 'x'], { cwd: root, timeoutMs: 10_000 }),
      deny,
    )
    const readonlyGit = await withDeliveryStep('5', () =>
      git(['rev-parse', '--is-inside-work-tree'], root, { timeoutMs: 10_000 }),
    )
    const stepTen = await withDeliveryStep('10', () =>
      runCommand(`echo ${marker}`, { cwd: root, timeoutMs: 10_000 }),
    )
    const stepSix = await withDeliveryStep('6', () =>
      runCommand(`echo ${marker}`, { cwd: root, timeoutMs: 10_000 }),
    )
    const traced = existsSync(file) ? readFileSync(file, 'utf8') : ''
    const tracedChain = verifyChain(cfg.dataRoot, run.id)
    check(
      '第 5 步的 shell 不拉起进程',
      deniedShell.reason_code === POLICY_WRITE_PHASE_FORBIDDEN && !deniedShell.stdout.includes(marker),
    )
    check(
      '第 5 步的 git push 不拉起进程',
      deniedPush.reason_code === POLICY_WRITE_PHASE_FORBIDDEN && deniedPush.exit_code === null,
    )
    check('第 5 步的 gh pr create 不拉起进程', deniedPr.reason_code === POLICY_WRITE_PHASE_FORBIDDEN)
    check('第 5 步仍允许 git 只读', readonlyGit.reason_code !== POLICY_WRITE_PHASE_FORBIDDEN)
    check('第 10 步仍执行命令', stepTen.exit_code === 0 && stepTen.stdout.includes(marker))
    check('第 6 步验证命令仍执行', stepSix.exit_code === 0 && stepSix.stdout.includes(marker))
    check('执行层拒绝也写入哈希链', tracedChain.ok && tracedChain.count === 7)
    check('执行层留痕不含命令文本', !traced.includes(marker))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

function samplePrd(changeLimit = 20): Prd {
  return {
    rev: 1,
    what: '改一处文案',
    how: '最小改动',
    done: ['文案已更新'],
    non_goals: [],
    scope: ['src'],
    scenario: 'custom',
    delivery: 'incremental',
    change_limit: changeLimit,
    created_at: 't',
  }
}

function samplePlan(paths: string[], validations: string[] = ['npm test']): Plan {
  return {
    rev: 1,
    problem: '改文案',
    changes: ['改文案'],
    validations,
    paths,
    created_at: 't',
  }
}

function sampleEpic(prd: Prd, plan?: Plan, risks: string[] = []): Epic {
  return {
    id: 'epic_gate',
    workspace: 'ws',
    raw_intake: { text: '改文案', chars: 3, images: [], one_liner: '改文案', source: 'text' },
    prd,
    plan,
    context_pack: plan
      ? {
          summary: '单模块',
          dirs: ['src'],
          stack: [],
          key_files: [],
          must_read: [],
          risks,
          created_at: 't',
        }
      : undefined,
    artifacts: {},
    created_at: 't',
    updated_at: 't',
  }
}

function sampleRun(stepId: StepId, fixRound = 0): Run {
  const run: Run = {
    id: 'run-gate',
    epic_id: 'epic_gate',
    session_id: 's1',
    workspace: 'ws',
    status: 'running',
    current_step: stepId,
    steps: initSteps(),
    events: [],
    fix_round: fixRound,
    max_fix_rounds: 3,
    cancel_requested: false,
    mode: 'auto',
    message: '改文案',
    created_at: 't',
    updated_at: 't',
    started_at: 't',
    ended_at: '',
    error: '',
  }
  const step = run.steps.find((item) => item.step_id === stepId)
  if (step) step.status = 'pass'
  return run
}

function testGates(): void {
  console.log('门禁与风险定级')
  const cfg = configDefaults()
  const l1 = sampleEpic(samplePrd(), samplePlan(['src/a.ts']), ['缺少 AGENTS.md，工程约定需自行确认'])
  const l1Run = sampleRun('4')
  const l1Gate = applyGateAfterStep(cfg, l1, l1Run, '4')
  check('L1 计划在 G2 自动通过', l1Gate.effect === 'continue' && l1Gate.level === 'L1')
  check('L1 不改任务状态', l1Run.status === 'running' && l1Run.fix_round === 0 && !l1Run.pending_gate)

  const l1Step2 = applyGateAfterStep(cfg, l1, sampleRun('2'), '2')
  check('默认 G1 不拦住第 2 步', l1Step2.effect === 'continue' && l1Step2.gate_id === 'G1')

  const crossed = sampleEpic(samplePrd(), samplePlan(['mod-a/a.ts', 'mod-b/b.ts']))
  const crossedRun = sampleRun('4', 1)
  const crossedGate = applyGateAfterStep(cfg, crossed, crossedRun, '4')
  check('跨模块定为 L2', crossedGate.level === 'L2' && crossedGate.signals.includes('cross_module'))
  const layout = sampleEpic(samplePrd(), samplePlan(['frontend/src/a.js', 'backend/app/b.py']))
  const layoutGate = applyGateAfterStep(cfg, layout, sampleRun('5'), '5')
  check(
    '前后端标准目录不算跨模块，G4 自动通过',
    layoutGate.effect === 'continue' && !layoutGate.signals.includes('cross_module'),
  )
  check(
    'L2 计划在 G2 挂起',
    crossedGate.effect === 'suspend' &&
      crossedRun.status === 'waiting_gate' &&
      crossedRun.pending_gate?.gate_id === 'G2' &&
      crossedRun.pending_gate.step_id === '4' &&
      crossedRun.current_step === '5' &&
      crossedRun.fix_round === 1,
  )
  check(
    '挂起记下计划哈希',
    crossedRun.pending_gate?.artifact_hash === artifactHash(crossed.plan) &&
      artifactHash(samplePlan(['mod-a/a.ts'])) !== crossedRun.pending_gate?.artifact_hash,
  )
  const passed = crossedRun.steps.find((step) => step.step_id === '4')
  check('挂起不把已通过的步骤改掉', passed?.status === 'pass')

  const stillG1 = applyGateAfterStep(cfg, crossed, sampleRun('2'), '2')
  check('L2 不在 G1 停下', stillG1.effect === 'continue' && stillG1.level === 'L2')

  const hitl = configDefaults()
  hitl.gates.G1.mode = 'hitl'
  const held = sampleRun('2')
  const heldGate = applyGateAfterStep(hitl, l1, held, '2')
  check(
    'G1 配成 hitl 后第 2 步停下',
    heldGate.effect === 'suspend' &&
      held.status === 'waiting_gate' &&
      held.pending_gate?.gate_id === 'G1' &&
      held.pending_gate.artifact_hash === artifactHash(l1.prd) &&
      held.current_step === '3' &&
      held.fix_round === 0,
  )

  const many = samplePlan(Array.from({ length: 13 }, (_, i) => `src/f${i}.ts`))
  const over = applyGateAfterStep(cfg, sampleEpic(samplePrd(), many), sampleRun('4'), '4')
  check('超过文件上限在 G2 挂起', over.effect === 'suspend' && over.signals.includes('over_change_limit'))

  const denied = applyGateAfterStep(
    cfg,
    sampleEpic(samplePrd(), samplePlan(['.github/workflows/ci.yml'])),
    sampleRun('4'),
    '4',
  )
  check('命中禁区路径在 G2 挂起', denied.effect === 'suspend' && denied.signals.includes('denylist_near'))

  const auth = applyGateAfterStep(
    cfg,
    sampleEpic(samplePrd(), samplePlan(['src/auth/login.ts'])),
    sampleRun('4'),
    '4',
  )
  check('权限目录在 G2 挂起', auth.effect === 'suspend' && auth.signals.includes('permission'))

  const needsTests = configDefaults()
  needsTests.risk.require_regression = true
  const untested = applyGateAfterStep(
    needsTests,
    sampleEpic(samplePrd(), samplePlan(['src/a.ts'], [])),
    sampleRun('4'),
    '4',
  )
  check('要求回归且没有验证命令时挂起', untested.effect === 'suspend' && untested.signals.includes('no_tests'))
  const covered = configDefaults()
  covered.risk.require_regression = true
  covered.risk.has_regression_tests = true
  const coveredGate = applyGateAfterStep(
    covered,
    sampleEpic(samplePrd(), samplePlan(['src/a.ts'], [])),
    sampleRun('4'),
    '4',
  )
  check('声明有回归测试时不因空验证升级', coveredGate.effect === 'continue' && coveredGate.level === 'L1')

  const coded = applyGateAfterStep(
    cfg,
    sampleEpic(samplePrd(), samplePlan(['src/a.ts']), ['cross_module']),
    sampleRun('4'),
    '4',
  )
  check('只认完整风险码', coded.effect === 'suspend' && coded.signals.includes('cross_module'))

  const before5 = sampleRun('5')
  const g3 = applyGateBeforeStep(cfg, l1, before5, '5')
  check('第 5 步前默认自动过 G3', g3.effect === 'continue' && g3.gate_id === 'G3' && before5.status === 'running')
  const manualG3 = configDefaults()
  manualG3.autoRun = false
  const g3Hold = sampleRun('5')
  const g3Gate = applyGateBeforeStep(manualG3, l1, g3Hold, '5')
  check(
    'autoRun 关闭时 G3 挂起且停在第 5 步',
    g3Gate.effect === 'suspend' &&
      g3Hold.status === 'waiting_gate' &&
      g3Hold.current_step === '5' &&
      g3Hold.pending_gate?.phase === 'before',
  )
  const step5 = sampleRun('5')
  const g4 = applyGateAfterStep(cfg, l1, step5, '5')
  check('第 5 步后默认自动过 G4', g4.effect === 'continue' && g4.gate_id === 'G4' && step5.status === 'running')
  const riskyG4 = sampleEpic(samplePrd(), samplePlan(['mod-a/a.ts', 'mod-b/b.ts']))
  const g4Hold = sampleRun('5')
  const g4Gate = applyGateAfterStep(cfg, riskyG4, g4Hold, '5')
  check(
    '跨模块写码后 G4 挂起',
    g4Gate.effect === 'suspend' &&
      g4Hold.status === 'waiting_gate' &&
      g4Hold.current_step === '6' &&
      g4Hold.pending_gate?.phase === 'after',
  )
  const step7 = sampleRun('7')
  const g5 = applyGateAfterStep(cfg, l1, step7, '7')
  check('第 7 步默认自动过 G5', g5.effect === 'continue' && g5.gate_id === 'G5' && step7.status === 'running')
  const hitlG5 = configDefaults()
  hitlG5.gates.G5.mode = 'hitl'
  const g5Hold = sampleRun('7')
  const g5Gate = applyGateAfterStep(hitlG5, l1, g5Hold, '7')
  check(
    'G5 配成 hitl 后第 7 步停下',
    g5Gate.effect === 'suspend' && g5Hold.status === 'waiting_gate' && g5Hold.current_step === '8',
  )
  const step9 = sampleRun('9')
  const g6 = applyGateAfterStep(cfg, l1, step9, '9')
  check('第 9 步默认自动过 G6', g6.effect === 'continue' && g6.gate_id === 'G6')
  const step10 = sampleRun('10')
  check('第 10 步不走新门禁', applyGateAfterStep(cfg, l1, step10, '10').effect === 'none')

  const hard = configDefaults()
  hard.gates.G1.mode = 'hard'
  const blocked = sampleRun('2')
  const blockedGate = applyGateAfterStep(hard, l1, blocked, '2')
  check(
    '硬门不能自动放行',
    blockedGate.effect === 'block' &&
      blocked.status === 'failed' &&
      blocked.error.includes('硬门 G1') &&
      blocked.current_step === '2' &&
      blocked.fix_round === 0 &&
      !blocked.pending_gate,
  )

  const host = configDefaults()
  mergeConfigLayer(host, { gates: { G1: { mode: 'hitl', escalate_on: ['cross_module'] } } }, 'host', false)
  mergeConfigLayer(host, { gates: { G1: { mode: 'auto', escalate_on: ['permission'] } } }, 'workspace', true)
  check('工程配置不能把 hitl 放宽成 auto', host.gates.G1.mode === 'hitl')
  check(
    '工程配置只能追加升级条件',
    host.gates.G1.escalate_on.includes('cross_module') && host.gates.G1.escalate_on.includes('permission'),
  )
  mergeConfigLayer(host, { risk_overrides: { max_changed_files: 30 } }, 'workspace', true)
  check('工程配置不能放大文件上限', host.risk.max_changed_files === 12)
  mergeConfigLayer(host, { risk_overrides: { max_changed_files: 8 } }, 'workspace', true)
  check('工程配置可以收紧文件上限', host.risk.max_changed_files === 8)
  host.risk.require_regression = true
  mergeConfigLayer(host, { risk: { require_regression: false } }, 'workspace', true)
  check('工程配置不能关掉回归要求', host.risk.require_regression === true)
  mergeConfigLayer(host, { risk: { blocked_paths: ['src/**'] } }, 'workspace', true)
  check(
    '工程配置不能删掉禁区路径',
    host.risk.blocked_paths.includes('.github/**') && host.risk.blocked_paths.includes('src/**'),
  )

  const root = mkdtempSync(join(tmpdir(), 'dev-pipeline-gate-'))
  try {
    const stored = makeCfg(root)
    const run = sampleRun('3')
    run.session_id = 'gate-session'
    run.workspace = root
    run.status = 'waiting_gate'
    saveRun(stored, run)
    check('挂起任务仍算进行中', findOpenRunForSession(stored, 'gate-session')?.id === run.id)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

function testApproval(): void {
  console.log('审批凭证')
  const cfg = configDefaults()
  const now = 1_700_000_000_000
  const epic = sampleEpic(samplePrd(), samplePlan(['mod-a/a.ts', 'mod-b/b.ts']))
  const run = sampleRun('4')
  const held = applyGateAfterStep(cfg, epic, run, '4')
  check('L2 先挂起', held.effect === 'suspend' && run.status === 'waiting_gate')
  const token = issueApprovalNonce(run, { now, ttlMs: 60_000 })
  check(
    '未批准时仍停在门禁',
    run.status === 'waiting_gate' && run.current_step === '5' && run.fix_round === 0 && token.length > 20,
  )

  const stale = sampleEpic(samplePrd(), samplePlan(['mod-a/a.ts', 'mod-b/b.ts', 'mod-c/c.ts']))
  const changed = decideApproval(run, stale, token, 'approve', now + 1_000)
  const replacement = 'replacement_token' in changed ? changed.replacement_token || '' : ''
  check(
    '产物变化后批准作废',
    changed.ok === false &&
      changed.reason_code === 'GATE_ARTIFACT_CHANGED' &&
      run.status === 'waiting_gate' &&
      run.current_step === '5' &&
      run.fix_round === 0 &&
      replacement.length > 20 &&
      replacement !== token,
  )
  const replayChanged = decideApproval(run, stale, token, 'approve', now + 1_000)
  check(
    '作废后的旧凭证不能再用',
    replayChanged.ok === false && replayChanged.reason_code === 'GATE_REPLAY' && run.status === 'waiting_gate',
  )
  const accepted = decideApproval(run, stale, replacement, 'approve', now + 1_000)
  check(
    '新凭证按新产物放行',
    accepted.ok === true &&
      accepted.decision === 'approved' &&
      run.status === 'running' &&
      run.current_step === '5' &&
      run.fix_round === 0 &&
      !run.pending_gate,
  )
  const replay = decideApproval(run, stale, replacement, 'approve', now + 1_000)
  check('批准凭证不能重复使用', replay.ok === false && replay.reason_code === 'GATE_REPLAY' && run.status === 'running')

  const expiredRun = sampleRun('4')
  expiredRun.id = 'run-expired'
  applyGateAfterStep(cfg, epic, expiredRun, '4')
  const expiredToken = issueApprovalNonce(expiredRun, { now, ttlMs: 1_000 })
  if (expiredRun.pending_gate) expiredRun.pending_gate.timeout_warned = true
  const expired = decideApproval(expiredRun, epic, expiredToken, 'approve', now + 5_000)
  const renewed = expired.replacement_token || ''
  const warnedAfterReissue = expiredRun.pending_gate?.timeout_warned === true
  check(
    '过期凭证被拒且不放行',
    expired.ok === false && expired.reason_code === 'GATE_EXPIRED' && expiredRun.status === 'waiting_gate',
  )
  const replayExpired = decideApproval(expiredRun, epic, expiredToken, 'approve', now + 5_000)
  const statusWhileWaiting: string = expiredRun.status
  const renewedDecision = decideApproval(expiredRun, epic, renewed, 'approve', now + 6_000)
  const statusAfterRenew: string = expiredRun.status
  check(
    '过期后补发新凭证且旧凭证不能批准',
    renewed.length > 20 &&
      renewed !== expiredToken &&
      replayExpired.reason_code === 'GATE_REPLAY' &&
      statusWhileWaiting === 'waiting_gate' &&
      !warnedAfterReissue &&
      renewedDecision.decision === 'approved' &&
      statusAfterRenew === 'running',
  )

  const expiredReject = sampleRun('4')
  expiredReject.id = 'run-expired-reject'
  applyGateAfterStep(cfg, epic, expiredReject, '4')
  const expiredRejectToken = issueApprovalNonce(expiredReject, { now, ttlMs: 1_000 })
  const expiredRejection = decideApproval(expiredReject, epic, expiredRejectToken, 'reject', now + 5_000)
  check(
    '过期后仍可拒绝',
    expiredRejection.ok === true &&
      expiredRejection.decision === 'rejected' &&
      expiredReject.status === 'failed' &&
      !expiredReject.pending_gate,
  )

  const owner = sampleRun('4')
  owner.id = 'run-owner'
  applyGateAfterStep(cfg, epic, owner, '4')
  const ownerToken = issueApprovalNonce(owner, { now, ttlMs: 60_000 })
  const other = sampleRun('4')
  other.id = 'run-other'
  other.status = 'waiting_gate'
  const mismatch = decideApproval(other, epic, ownerToken, 'approve', now)
  check(
    'run_id 不符被拒',
    mismatch.ok === false &&
      mismatch.reason_code === 'GATE_RUN_MISMATCH' &&
      other.status === 'waiting_gate' &&
      owner.status === 'waiting_gate',
  )
  const still = decideApproval(owner, epic, ownerToken, 'approve', now)
  check('原任务凭证不受影响', still.ok === true && still.decision === 'approved' && owner.status === 'running')

  const rejected = sampleRun('4')
  rejected.id = 'run-reject'
  applyGateAfterStep(cfg, epic, rejected, '4')
  const rejectToken = issueApprovalNonce(rejected, { now, ttlMs: 60_000 })
  const rejection = decideApproval(rejected, epic, rejectToken, 'reject', now)
  check(
    '拒绝后不推进',
    rejection.ok === true &&
      rejection.decision === 'rejected' &&
      rejected.status === 'failed' &&
      rejected.current_step === '5' &&
      rejected.fix_round === 0,
  )
  const afterReject = decideApproval(rejected, epic, rejectToken, 'approve', now)
  check('拒绝后不能用同一凭证批准', afterReject.ok === false && rejected.status === 'failed')
}

function readyAcceptance(run: Run): void {
  for (const id of ['5', '6', '7', '8'] as const) {
    const step = run.steps.find((item) => item.step_id === id)
    if (step) step.status = 'pass'
  }
  run.checkpoints = { '5': 'ckpt-5', '6': 'ckpt-6', '7': 'ckpt-7', '8': 'ckpt-8' }
}

function testAcceptance(): void {
  console.log('验收终态')
  const prd = samplePrd()
  prd.done = ['第一条', '第二条', '第三条', '第四条', '第五条']
  const epic = sampleEpic(prd, samplePlan(['src/a.ts']))
  const run = sampleRun('10')
  const deployed = run.steps.find((step) => step.step_id === '10')
  if (deployed) deployed.status = 'pass'
  readyAcceptance(run)
  check('仅第 10 步通过不能结案', promoteIfAccepted(run) === false && run.status === 'running')

  const opened = openAcceptance(epic, run)
  check(
    '第 10 步通过后进入验收',
    opened.reason_code === '' &&
      run.status === 'waiting_acceptance' &&
      epic.artifacts.acceptance?.ac_items.length === 5 &&
      epic.artifacts.acceptance.ac_items.every((item) => !item.checked) &&
      epic.artifacts.acceptance.hard_gates.ci_green === true &&
      epic.artifacts.acceptance.hard_gates.checkpoint_chain_complete === true,
  )
  const partial = submitAcceptance(epic, run, ['ac-1', 'ac-2', 'ac-3', 'ac-4'])
  check(
    '5 项只勾 4 项不能通过',
    partial.ok === false &&
      partial.reason_code === 'AC_NOT_ALL_CHECKED' &&
      run.status === 'waiting_acceptance' &&
      epic.artifacts.acceptance?.ac_items.filter((item) => item.checked).length === 4 &&
      run.fix_round === 0,
  )
  const full = submitAcceptance(epic, run, ['ac-1', 'ac-2', 'ac-3', 'ac-4', 'ac-5'])
  const step11 = run.steps.find((step) => step.step_id === '11')
  check(
    '5 项全勾后才完成',
    full.ok === true && run.status === 'succeeded' && step11?.status === 'pass' && run.fix_round === 0,
  )

  const openPr = sampleEpic(prd, samplePlan(['src/a.ts']))
  openPr.artifacts.pr = { provider: 'github', url: 'https://github.com/example/repo/pull/1', skipped: false, reason: '' }
  openPr.artifacts.ci = { conclusion: 'absent', summary: '未取到 CI' }
  const blockedCi = sampleRun('10')
  readyAcceptance(blockedCi)
  openAcceptance(openPr, blockedCi)
  const noCi = submitAcceptance(openPr, blockedCi, ['ac-1', 'ac-2', 'ac-3', 'ac-4', 'ac-5'])
  check('已开 PR 但 CI 未绿不能验收', noCi.ok === false && noCi.reason_code === 'CI_NOT_GREEN')

  const missingCp = sampleEpic(prd, samplePlan(['src/a.ts']))
  const bare = sampleRun('10')
  for (const id of ['5', '6', '7', '8'] as const) {
    const step = bare.steps.find((item) => item.step_id === id)
    if (step) step.status = 'pass'
  }
  openAcceptance(missingCp, bare)
  const noCp = submitAcceptance(missingCp, bare, ['ac-1', 'ac-2', 'ac-3', 'ac-4', 'ac-5'])
  check('缺少检查点不能验收', noCp.ok === false && noCp.reason_code === 'CHECKPOINT_INCOMPLETE')

  const other = sampleEpic(samplePrd(), samplePlan(['src/a.ts']))
  other.prd = samplePrd()
  if (other.prd) other.prd.done = ['甲', '乙', '丙', '丁', '戊']
  const held = sampleRun('10')
  held.id = 'run-accept'
  openAcceptance(other, held)
  if (other.prd) other.prd.done = ['甲', '乙', '丙', '丁', '己']
  const drifted = submitAcceptance(other, held, ['ac-1', 'ac-2', 'ac-3', 'ac-4', 'ac-5'])
  check(
    '验收条目变化后不能通过',
    drifted.ok === false && drifted.reason_code === 'AC_SPEC_CHANGED' && held.status === 'waiting_acceptance',
  )
}

function timeoutWarnCount(root: string, runId: string): number {
  const file = join(root, 'events', `${runId}.jsonl`)
  if (!existsSync(file)) return 0
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.includes('GATE_TIMEOUT')).length
}

function testSuspendResume(): void {
  console.log('挂起恢复')
  const root = mkdtempSync(join(tmpdir(), 'dev-pipeline-suspend-'))
  try {
    const cfg = makeCfg(root)
    const now = Date.now()
    const gate = sampleRun('4')
    gate.id = 'run-suspend'
    gate.workspace = root
    gate.status = 'waiting_gate'
    gate.current_step = '5'
    gate.pending_gate = {
      gate_id: 'G2',
      step_id: '4',
      artifact_hash: 'abc',
      risk_level: 'L2',
      mode: 'hitl',
      at: '2026-11-30T00:00:00.000Z',
      nonce: 'n1',
      secret: 's1',
      expires_at: new Date(now - 60_000).toISOString(),
      used: false,
      token: 'keep-me',
    }
    saveRun(cfg, gate)

    const held = sampleRun('11')
    held.id = 'run-hold-accept'
    held.workspace = root
    held.status = 'waiting_acceptance'
    held.current_step = '11'
    saveRun(cfg, held)

    const live = sampleRun('3')
    live.id = 'run-live-step'
    live.workspace = root
    live.status = 'running'
    const runningStep = live.steps.find((step) => step.step_id === '3')
    if (runningStep) runningStep.status = 'running'
    saveRun(cfg, live)

    const paused = recoverOrphanedRuns(cfg)
    const restored = loadRun(cfg, gate.id)
    check(
      '跨天重启仍停在门禁',
      paused === 1 &&
        restored?.status === 'waiting_gate' &&
        restored.current_step === '5' &&
        restored.pending_gate?.token === 'keep-me' &&
        restored.fix_round === 0,
    )
    check(
      '超时只告警且不放行',
      timeoutWarnCount(root, gate.id) === 1 &&
        restored?.status === 'waiting_gate' &&
        restored.pending_gate?.used !== true &&
        restored.pending_gate?.token === 'keep-me',
    )
    const again = recoverOrphanedRuns(cfg)
    check(
      '再次启动不重复告警',
      again === 0 &&
        timeoutWarnCount(root, gate.id) === 1 &&
        loadRun(cfg, gate.id)?.status === 'waiting_gate',
    )
    check('等待验收不被重启暂停', loadRun(cfg, held.id)?.status === 'waiting_acceptance')
    check('遗留运行仍会暂停', loadRun(cfg, live.id)?.status === 'paused')

    const fresh = sampleRun('4')
    fresh.id = 'run-fresh-gate'
    fresh.workspace = root
    fresh.status = 'waiting_gate'
    fresh.pending_gate = {
      gate_id: 'G2',
      step_id: '4',
      artifact_hash: 'abc',
      risk_level: 'L2',
      mode: 'hitl',
      at: new Date(now).toISOString(),
      expires_at: new Date(now + 60_000).toISOString(),
      used: false,
      token: 'fresh',
    }
    const warned = noteGateTimeout(cfg, fresh, now)
    check(
      '未超时不告警',
      warned === false && fresh.status === 'waiting_gate' && fresh.pending_gate?.timeout_warned !== true,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }

  const cfg = configDefaults()
  const now = 1_700_000_000_000
  const epic = sampleEpic(samplePrd(), samplePlan(['mod-a/a.ts', 'mod-b/b.ts']))
  const run = sampleRun('4')
  run.id = 'run-once'
  applyGateAfterStep(cfg, epic, run, '4')
  const token = issueApprovalNonce(run, { now, ttlMs: 60_000 })
  const first = decideApproval(run, epic, token, 'approve', now)
  const replay = decideApproval(run, epic, token, 'approve', now)
  const again = reconcileConcurrentApproval(run, replay)
  check(
    '同一任务并发批准幂等',
    first.ok === true &&
      shouldResumeAfterApproval(first) &&
      again.ok === true &&
      again.decision === 'approved' &&
      again.reason_code === 'GATE_ALREADY_APPLIED' &&
      !shouldResumeAfterApproval(again) &&
      run.status === 'running' &&
      run.fix_round === 0 &&
      !run.pending_gate,
  )

  const rejected = sampleRun('4')
  rejected.id = 'run-once-reject'
  applyGateAfterStep(cfg, epic, rejected, '4')
  const rejectToken = issueApprovalNonce(rejected, { now, ttlMs: 60_000 })
  decideApproval(rejected, epic, rejectToken, 'reject', now)
  const rejectReplay = decideApproval(rejected, epic, rejectToken, 'approve', now)
  const reconciled = reconcileConcurrentApproval(rejected, rejectReplay)
  check(
    '已拒绝的重复批准不改成通过',
    reconciled.ok === false && rejected.status === 'failed' && !shouldResumeAfterApproval(reconciled),
  )
}

function fileSha1(path: string): string {
  return createHash('sha1').update(readFileSync(path)).digest('hex')
}

async function testCheckpointRestore(): Promise<void> {
  console.log('检查点回退')
  const root = mkdtempSync(join(tmpdir(), 'dev-pipeline-cp-'))
  const dataRoot = mkdtempSync(join(tmpdir(), 'dev-pipeline-cpdata-'))
  try {
    const init = await runBinary('git', ['init', '-q'], { cwd: root })
    if (init.exit_code !== 0) {
      check('git 可用', false, init.stderr.slice(0, 200))
      return
    }
    await git(['config', 'user.email', 'test@example.com'], root)
    await git(['config', 'user.name', 'test'], root)
    const outside = 'keep-outside\n'
    writeFileSync(join(root, 'keep.txt'), outside)
    await git(['add', 'keep.txt'], root)
    await git(['commit', '-q', '-m', 'init'], root)

    const names = Array.from({ length: 10 }, (_, i) => `f${i}.txt`)
    for (const name of names) writeFileSync(join(root, name), `before-${name}\n`)
    const baseline = await snapshotScope(root)
    const saved = await saveCheckpointBlobs(dataRoot, 'cp-blob-1', root, baseline)
    check(
      '写码前存下 10 份内容',
      saved === 10 && names.every((name) => Boolean(baseline.paths[name])),
      String(saved),
    )

    for (const name of names) writeFileSync(join(root, name), `after-${name}\n`)
    writeFileSync(join(root, 'extra.txt'), 'new-file\n')
    const preview = await restoreScope(root, baseline, {
      dataRoot,
      checkpointId: 'cp-blob-1',
      dryRun: true,
    })
    const stillEdited = names.every((name) => readFileSync(join(root, name), 'utf8') === `after-${name}\n`)
    check('预演不改文件', preview.restored.length === 10 && stillEdited && existsSync(join(root, 'extra.txt')))

    const report = await restoreScope(root, baseline, { dataRoot, checkpointId: 'cp-blob-1' })
    const restoredOk = names.every((name) => {
      const abs = join(root, name)
      return fileSha1(abs) === baseline.paths[name] && readFileSync(abs, 'utf8') === `before-${name}\n`
    })
    check(
      '回退后 10 个文件与基线一致',
      restoredOk && report.restored.length === 10 && report.mismatched.length === 0,
      JSON.stringify(report),
    )
    check('范围外文件不动', readFileSync(join(root, 'keep.txt'), 'utf8') === outside)
    check('本次新增文件被移除', !existsSync(join(root, 'extra.txt')) && report.deleted.includes('extra.txt'))
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(dataRoot, { recursive: true, force: true })
  }
}

async function testJointRollback(): Promise<void> {
  console.log('联合回退')
  const root = mkdtempSync(join(tmpdir(), 'dev-pipeline-rb-'))
  const dataRoot = mkdtempSync(join(tmpdir(), 'dev-pipeline-rbdata-'))
  try {
    const init = await runBinary('git', ['init', '-q'], { cwd: root })
    if (init.exit_code !== 0) {
      check('git 可用', false, init.stderr.slice(0, 200))
      return
    }
    await git(['config', 'user.email', 'test@example.com'], root)
    await git(['config', 'user.name', 'test'], root)
    await git(['config', 'core.autocrlf', 'false'], root)
    const outside = 'keep-outside\n'
    const anchored = 'at-step-6\n'
    writeFileSync(join(root, 'keep.txt'), outside)
    writeFileSync(join(root, 'f.txt'), anchored)
    await git(['add', 'keep.txt', 'f.txt'], root)
    await git(['commit', '-q', '-m', 'base'], root)

    const cfg = makeCfg(dataRoot)
    const epic = sampleEpic(samplePrd())
    epic.id = 'epic-rollback'
    epic.workspace = root
    const run = sampleRun('11')
    run.id = 'run-rollback-1'
    run.epic_id = epic.id
    run.workspace = root
    run.status = 'waiting_acceptance'
    epic.artifacts.acceptance = {
      run_id: run.id,
      requirements_hash: 'hash',
      ac_items: [{ id: 'ac-1', text: '文案已更新', checked: true, checked_by: 'user', at: 't' }],
      hard_gates: {
        spec_unchanged: true,
        validate_all_green: true,
        review_no_blocker: true,
        ci_green: false,
        checkpoint_chain_complete: false,
      },
      verdict: 'pending',
      accepted_by: '',
      accepted_at: '',
    }
    epic.artifacts.pr = { provider: 'github', url: 'https://github.com/example/repo/pull/1', skipped: false, reason: '' }
    const captured = await captureStepCheckpoint(dataRoot, root, run, '6', ['f.txt'])
    check('记下第 6 步锚点', Boolean(captured && run.checkpoints?.['6']))

    writeFileSync(join(root, 'f.txt'), 'later\n')
    await git(['add', 'f.txt'], root)
    await git(['commit', '-q', '-m', 'feature'], root)
    const feature = (await git(['rev-parse', 'HEAD'], root)).stdout.trim()
    epic.artifacts.commit = {
      sha: feature,
      message: 'feature',
      pushed: false,
      files: ['f.txt'],
      soft_skip: false,
      summary: 'feature',
    }
    epic.artifacts.deploy = {
      attempts: 1,
      command: 'bash scripts/deploy.sh',
      exit_code: 0,
      health_ok: true,
      status: 'pass',
      summary: '已部署',
    }

    const heldDeploy = await rollbackToCheckpoint(cfg, epic, run, '6')
    check(
      '已部署但没有快照时保持挂起',
      heldDeploy.reason_code === 'DEPLOY_NO_SNAPSHOT' &&
        resumeBlockedReason(run) === 'DEPLOY_NO_SNAPSHOT' &&
        run.status === 'waiting_acceptance' &&
        readFileSync(join(root, 'f.txt'), 'utf8') === 'later\n' &&
        readFileSync(join(root, 'keep.txt'), 'utf8') === outside,
    )

    check(
      '有快照时部署回切不再硬挡',
      deployRollbackBlock({
        attempts: 1,
        command: 'bash scripts/deploy.sh',
        exit_code: 0,
        health_ok: true,
        status: 'pass',
        summary: '已部署',
        snapshot_id: 'snap-1',
      }) === '',
    )

    writeFileSync(
      join(root, 'do-rollback.js'),
      "require('fs').writeFileSync('rollback.marker', 'rolled\\n')\n",
    )
    cfg.deploy.rollbackCommand = 'node do-rollback.js'
    epic.artifacts.deploy = {
      attempts: 1,
      command: 'bash scripts/deploy.sh',
      exit_code: 0,
      health_ok: true,
      status: 'pass',
      summary: '已部署',
      snapshot_id: captured?.checkpoint_id || 'snap-1',
    }
    const rolled = await rollbackToCheckpoint(cfg, epic, run, '6')
    const head = (await git(['rev-parse', 'HEAD'], root)).stdout.trim()
    const stepAfter: string = run.current_step
    const statusAfter: string = run.status
    check(
      '验收不通过恢复到目标步骤并执行回切',
      rolled.ok === true &&
        rolled.reason_code === '' &&
        stepAfter === '6' &&
        statusAfter === 'paused' &&
        resumeBlockedReason(run) === '' &&
        fileSha1(join(root, 'f.txt')) === captured?.scope_baseline.paths['f.txt'] &&
        readFileSync(join(root, 'keep.txt'), 'utf8') === outside &&
        head !== feature &&
        epic.artifacts.pr?.rollback_note?.includes('6') === true &&
        epic.artifacts.acceptance?.ac_items[0]?.checked === false &&
        epic.artifacts.deploy?.status === 'skipped' &&
        epic.artifacts.deploy?.rollback_exit_code === 0 &&
        epic.artifacts.deploy?.rollback_command === 'node do-rollback.js',
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(dataRoot, { recursive: true, force: true })
  }

  const dirty = mkdtempSync(join(tmpdir(), 'dev-pipeline-rbmiss-'))
  const dirtyData = mkdtempSync(join(tmpdir(), 'dev-pipeline-rbmissdata-'))
  try {
    const init = await runBinary('git', ['init', '-q'], { cwd: dirty })
    if (init.exit_code !== 0) return
    await git(['config', 'user.email', 'test@example.com'], dirty)
    await git(['config', 'user.name', 'test'], dirty)
    await git(['config', 'core.autocrlf', 'false'], dirty)
    writeFileSync(join(dirty, 'keep.txt'), 'keep\n')
    writeFileSync(join(dirty, 'f.txt'), 'anchored\n')
    await git(['add', 'keep.txt', 'f.txt'], dirty)
    await git(['commit', '-q', '-m', 'base'], dirty)
    const cfg = makeCfg(dirtyData)
    const epic = sampleEpic(samplePrd())
    epic.id = 'epic-rollback-miss'
    epic.workspace = dirty
    const run = sampleRun('11')
    run.id = 'run-rollback-miss'
    run.epic_id = epic.id
    run.workspace = dirty
    run.status = 'waiting_acceptance'
    const captured = await captureStepCheckpoint(dirtyData, dirty, run, '6', ['f.txt'])
    const sha = captured?.scope_baseline.paths['f.txt'] || ''
    rmSync(join(dirtyData, 'checkpoints', captured?.checkpoint_id || '', 'files', sha), { force: true })
    writeFileSync(join(dirty, 'f.txt'), 'changed\n')
    const missed = await rollbackToCheckpoint(cfg, epic, run, '6')
    check(
      '对账不一致则告警并保持挂起',
      missed.ok === false &&
        missed.reason_code === 'FINGERPRINT_MISMATCH' &&
        resumeBlockedReason(run) === 'FINGERPRINT_MISMATCH' &&
        run.status === 'waiting_acceptance' &&
        run.current_step === '11' &&
        run.events.some((event) => event.kind === 'warn' && event.message.includes('FINGERPRINT_MISMATCH')) &&
        readFileSync(join(dirty, 'keep.txt'), 'utf8') === 'keep\n',
    )
  } finally {
    rmSync(dirty, { recursive: true, force: true })
    rmSync(dirtyData, { recursive: true, force: true })
  }
}

async function testFuse(): Promise<void> {
  console.log('熔断冻结')
  const root = mkdtempSync(join(tmpdir(), 'dev-pipeline-fuse-'))
  const dataRoot = mkdtempSync(join(tmpdir(), 'dev-pipeline-fusedata-'))
  try {
    const init = await runBinary('git', ['init', '-q'], { cwd: root })
    if (init.exit_code !== 0) {
      check('git 可用', false, init.stderr.slice(0, 200))
      return
    }
    await git(['config', 'user.email', 'test@example.com'], root)
    await git(['config', 'user.name', 'test'], root)
    await git(['config', 'core.autocrlf', 'false'], root)
    const anchored = 'before-fuse\n'
    writeFileSync(join(root, 'f.txt'), anchored)
    await git(['add', 'f.txt'], root)
    await git(['commit', '-q', '-m', 'base'], root)

    const cfg = makeCfg(dataRoot)
    const epic = sampleEpic(samplePrd())
    epic.id = 'epic-fuse'
    epic.workspace = root
    const run = sampleRun('8')
    run.id = 'run-fuse-1'
    run.epic_id = epic.id
    run.workspace = root
    run.status = 'running'
    const token = 'fuse-token-secret'
    run.pending_gate = {
      gate_id: 'G2',
      step_id: '4',
      artifact_hash: 'abc12345',
      risk_level: 'L2',
      mode: 'hitl',
      at: 't',
      nonce: 'nonce-fuse',
      secret: 'secret-fuse',
      expires_at: '2099-01-01T00:00:00.000Z',
      used: false,
      token,
    }
    epic.artifacts.implement = {
      job_id: 'job-1',
      status: 'running',
      detail: '',
      changed_files: ['f.txt'],
      deleted_files: [],
      gate: { class: '', reason: '', summary: '' },
      confirm_token: 'confirm-secret',
      started_at: 't',
      ended_at: '',
    }
    await captureStepCheckpoint(dataRoot, root, run, '6', ['f.txt'])
    writeFileSync(join(root, 'f.txt'), 'after-fuse\n')
    appendEvent(cfg, run, 'log', 'before-tamper', '8')
    saveRun(cfg, run)
    const tamperFile = join(dataRoot, 'events', `${run.id}.jsonl`)
    const lines = readFileSync(tamperFile, 'utf8').split(/\n/).filter(Boolean)
    const row = JSON.parse(lines[0]) as { message: string }
    row.message = 'tampered'
    lines[0] = JSON.stringify(row)
    writeFileSync(tamperFile, `${lines.join('\n')}\n`)

    const fused = await fuseIfAuditBroken(cfg, epic, run)
    const statusAfter: string = run.status
    const commitDenied = guardDelivery(cfg, run, 'commit')
    const pushDenied = guardDelivery(cfg, run, 'push')
    const deployDenied = guardDelivery(cfg, run, 'deploy')
    const auditText = run.events.map((event) => event.message).join('\n')
    check(
      '断链后按顺序撤凭证、恢复快照并挂起',
      fused.tripped === true &&
        fused.steps.join(',') === 'revoke_credential,restore_snapshot,freeze' &&
        !run.pending_gate &&
        run.used_approval_nonces?.includes('nonce-fuse') === true &&
        !epic.artifacts.implement?.confirm_token &&
        readFileSync(join(root, 'f.txt'), 'utf8') === anchored &&
        statusAfter === 'frozen' &&
        !auditText.includes(token) &&
        !auditText.includes('confirm-secret'),
      fused.steps.join(','),
    )
    check(
      '冻结期间拒绝提交、推送和部署',
      commitDenied.ok === false &&
        commitDenied.reason_code === 'FROZEN_READONLY' &&
        pushDenied.ok === false &&
        pushDenied.reason_code === 'FROZEN_READONLY' &&
        deployDenied.ok === false &&
        deployDenied.reason_code === 'FROZEN_READONLY',
    )

    unfreezeRun(cfg, run)
    const thawed: string = run.status
    const thawedDisk: string = loadRun(cfg, run.id)?.status || ''
    run.current_step = '8'
    const commitAllowed = guardDelivery(cfg, run, 'commit')
    check('解冻后可以提交', thawed === 'paused' && thawedDisk === 'paused' && commitAllowed.ok === true)
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(dataRoot, { recursive: true, force: true })
  }
}

async function testReviewFixes(): Promise<void> {
  console.log('评审修复')
  const root = mkdtempSync(join(tmpdir(), 'dev-pipeline-review-'))
  const dataRoot = mkdtempSync(join(tmpdir(), 'dev-pipeline-reviewdata-'))
  try {
    const init = await runBinary('git', ['init', '-q'], { cwd: root })
    if (init.exit_code !== 0) {
      check('git 可用', false, init.stderr.slice(0, 200))
      return
    }
    await git(['config', 'user.email', 'test@example.com'], root)
    await git(['config', 'user.name', 'test'], root)
    await git(['config', 'core.autocrlf', 'false'], root)
    writeFileSync(join(root, 'f.txt'), 'base\n')
    await git(['add', 'f.txt'], root)
    await git(['commit', '-q', '-m', 'base'], root)
    writeFileSync(join(root, 'f.txt'), 'anchored\n')
    const cfg = makeCfg(dataRoot)
    const epic = sampleEpic(samplePrd())
    epic.id = 'epic-review'
    epic.workspace = root
    const driftRun = sampleRun('11')
    driftRun.id = 'run-review-drift'
    driftRun.epic_id = epic.id
    driftRun.workspace = root
    driftRun.status = 'waiting_acceptance'
    const captured = await captureStepCheckpoint(dataRoot, root, driftRun, '6', ['f.txt'])
    writeFileSync(join(root, 'f.txt'), 'feature\n')
    await git(['add', 'f.txt'], root)
    await git(['commit', '-q', '-m', 'feature'], root)
    const feature = (await git(['rev-parse', 'HEAD'], root)).stdout.trim()
    epic.artifacts.commit = {
      sha: feature,
      message: 'feature',
      pushed: false,
      files: ['f.txt'],
      soft_skip: false,
      summary: 'feature',
    }
    const blob = captured?.scope_baseline.paths['f.txt'] || ''
    rmSync(join(dataRoot, 'checkpoints', captured?.checkpoint_id || '', 'files', blob), { force: true })
    const missed = await rollbackToCheckpoint(cfg, epic, driftRun, '6')
    const head = (await git(['rev-parse', 'HEAD'], root)).stdout.trim()
    const missedStatus: string = driftRun.status
    check(
      '对账失败时撤掉已经做出的回退提交',
      missed.ok === false &&
        missed.reason_code === 'FINGERPRINT_MISMATCH' &&
        missedStatus === 'waiting_acceptance' &&
        head === feature &&
        readFileSync(join(root, 'f.txt'), 'utf8') === 'feature\n',
    )

    writeFileSync(join(root, 'f.txt'), 'before-commit\n')
    await git(['add', 'f.txt'], root)
    await git(['commit', '-q', '-m', 'anchor'], root)
    const fuseRun = sampleRun('8')
    fuseRun.id = 'run-review-fuse'
    fuseRun.epic_id = epic.id
    fuseRun.workspace = root
    fuseRun.status = 'running'
    await captureStepCheckpoint(dataRoot, root, fuseRun, '6', ['f.txt'])
    writeFileSync(join(root, 'f.txt'), 'committed-after\n')
    await git(['add', 'f.txt'], root)
    await git(['commit', '-q', '-m', 'after'], root)
    appendEvent(cfg, fuseRun, 'log', 'clean-tree', '8')
    saveRun(cfg, fuseRun)
    const chainFile = join(dataRoot, 'events', `${fuseRun.id}.jsonl`)
    const chainLines = readFileSync(chainFile, 'utf8').split(/\n/).filter(Boolean)
    const chainRow = JSON.parse(chainLines[0]) as { message: string }
    chainRow.message = 'tampered'
    chainLines[0] = JSON.stringify(chainRow)
    writeFileSync(chainFile, `${chainLines.join('\n')}\n`)
    const fused = await fuseIfAuditBroken(cfg, epic, fuseRun)
    const fusedStatus: string = fuseRun.status
    check(
      '已提交的改动也会恢复到锚点',
      fused.tripped === true &&
        fusedStatus === 'frozen' &&
        readFileSync(join(root, 'f.txt'), 'utf8') === 'before-commit\n',
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(dataRoot, { recursive: true, force: true })
  }
}

async function testHumanTicket(): Promise<void> {
  console.log('降级工单')
  const dataRoot = mkdtempSync(join(tmpdir(), 'dev-pipeline-ticket-'))
  try {
    const cfg = makeCfg(dataRoot)
    const epic = sampleEpic(samplePrd())
    epic.id = 'epic-ticket'
    epic.workspace = dataRoot
    saveEpic(cfg, epic)
    const under = sampleRun('6', 2)
    under.id = 'run-ticket-under'
    under.epic_id = epic.id
    under.workspace = dataRoot
    under.max_fix_rounds = 3
    const kept = settleFixCap(cfg, epic, under, '6', '仍失败')
    check(
      '未触顶不生成工单',
      kept === false && under.status === 'running' && under.fix_round === 2 && !epic.artifacts.ticket,
    )

    const run = sampleRun('6', 3)
    run.id = 'run-ticket-cap'
    run.epic_id = epic.id
    run.workspace = dataRoot
    run.max_fix_rounds = 3
    run.tried_fixes = ['（第 6 步）上一轮测试失败']
    epic.artifacts.implement = {
      job_id: 'job-1',
      status: 'done',
      detail: '改了文案',
      changed_files: ['src/a.ts'],
      deleted_files: [],
      gate: { class: 'ok', reason: '', summary: '' },
      confirm_token: 'confirm-secret',
      started_at: 't',
      ended_at: 't',
    }
    epic.artifacts.review = {
      verdict: 'fail',
      blockers: ['文案未改'],
      warnings: [],
      summary: '未通过',
      diff_bytes: 12,
    }
    epic.artifacts.implement_fix_mandate = {
      round: 3,
      must_fix: ['（第 6 步）必须改文案'],
      source: '6',
    }
    const opened = settleFixCap(cfg, epic, run, '6', '第三轮仍失败')
    const ticket = epic.artifacts.ticket
    const status: string = run.status
    const step: string = run.current_step
    const audit = run.events.map((event) => event.message).join('\n')
    const packed = JSON.stringify(ticket || {})
    check(
      '修复触顶生成工单且不再打回',
      opened === true &&
        status === 'needs_human_review' &&
        step === '6' &&
        run.fix_round === 3 &&
        run.ended_at === '' &&
        ticket?.reason_code === FIX_ROUNDS_EXHAUSTED &&
        ticket.attempt_count === 3 &&
        ticket.failed_step === '6' &&
        ticket.state === 'open' &&
        ticket.diff.includes('src/a.ts') &&
        ticket.ci_report === '' &&
        ticket.tried_fixes.includes('（第 6 步）上一轮测试失败') &&
        ticket.tried_fixes.includes('（第 6 步）必须改文案') &&
        ticket.tried_fixes.includes('第三轮仍失败') &&
        ticket.review_comments?.includes('文案未改') === true &&
        ticket.all_artifacts.implement?.changed_files[0] === 'src/a.ts' &&
        ticket.all_artifacts.implement?.confirm_token === undefined &&
        epic.artifacts.implement?.confirm_token === 'confirm-secret' &&
        !packed.includes('confirm-secret') &&
        !audit.includes('confirm-secret') &&
        audit.includes(FIX_ROUNDS_EXHAUSTED),
    )
    const again = settleFixCap(cfg, epic, run, '6', '第三轮仍失败')
    const statusAgain: string = run.status
    check(
      '重复触顶不另开工单',
      again === true &&
        epic.artifacts.ticket?.ticket_id === ticket?.ticket_id &&
        run.fix_round === 3 &&
        statusAgain === 'needs_human_review',
    )

    const partialEpic = sampleEpic(samplePrd())
    partialEpic.id = 'epic-ticket-partial'
    partialEpic.workspace = dataRoot
    const partialRun = sampleRun('11')
    partialRun.id = 'run-ticket-partial'
    partialRun.epic_id = partialEpic.id
    partialRun.workspace = dataRoot
    openAcceptance(partialEpic, partialRun)
    const partial = submitAcceptance(partialEpic, partialRun, [])
    const partialStatus: string = partialRun.status
    check(
      '未勾选验收不生成工单',
      partial.reason_code === 'AC_NOT_ALL_CHECKED' &&
        partialStatus === 'waiting_acceptance' &&
        !partialEpic.artifacts.ticket,
    )
  } finally {
    rmSync(dataRoot, { recursive: true, force: true })
  }

  const root = mkdtempSync(join(tmpdir(), 'dev-pipeline-ticket-ac-'))
  const acData = mkdtempSync(join(tmpdir(), 'dev-pipeline-ticket-acdata-'))
  try {
    const init = await runBinary('git', ['init', '-q'], { cwd: root })
    if (init.exit_code !== 0) {
      check('git 可用', false, init.stderr.slice(0, 200))
      return
    }
    await git(['config', 'user.email', 'test@example.com'], root)
    await git(['config', 'user.name', 'test'], root)
    await git(['config', 'core.autocrlf', 'false'], root)
    writeFileSync(join(root, 'f.txt'), 'before-ticket\n')
    await git(['add', 'f.txt'], root)
    await git(['commit', '-q', '-m', 'base'], root)
    const cfg = makeCfg(acData)
    const epic = sampleEpic(samplePrd())
    epic.id = 'epic-ticket-ac'
    epic.workspace = root
    const run = sampleRun('11')
    run.id = 'run-ticket-ac'
    run.epic_id = epic.id
    run.workspace = root
    run.status = 'waiting_acceptance'
    epic.artifacts.acceptance = {
      run_id: run.id,
      requirements_hash: 'hash',
      ac_items: [{ id: 'ac-1', text: '文案已更新', checked: true, checked_by: 'user', at: 't' }],
      hard_gates: {
        spec_unchanged: true,
        validate_all_green: true,
        review_no_blocker: true,
        ci_green: false,
        checkpoint_chain_complete: false,
      },
      verdict: 'pending',
      accepted_by: '',
      accepted_at: '',
    }
    await captureStepCheckpoint(acData, root, run, '6', ['f.txt'])
    const first = await rollbackToCheckpoint(cfg, epic, run, '6')
    const afterFirst: string = run.status
    check(
      '第一次验收不通过仍回退',
      first.ok === true && afterFirst === 'paused' && run.acceptance_rejects === 1 && !epic.artifacts.ticket,
    )
    run.status = 'waiting_acceptance'
    run.current_step = '11'
    writeFileSync(join(root, 'f.txt'), 'stay-put\n')
    const second = await rollbackToCheckpoint(cfg, epic, run, '6')
    const afterSecond: string = run.status
    const stepAfter: string = run.current_step
    const acTicket = epic.artifacts.ticket
    check(
      '连续两次验收不过则冻结并生成工单',
      second.ok === false &&
        second.reason_code === 'ACCEPTANCE_REPEAT_REJECT' &&
        afterSecond === 'frozen' &&
        stepAfter === '11' &&
        readFileSync(join(root, 'f.txt'), 'utf8') === 'stay-put\n' &&
        acTicket?.reason_code === 'ACCEPTANCE_REPEAT_REJECT' &&
        acTicket.state === 'frozen' &&
        acTicket.attempt_count === 2 &&
        acTicket.ci_report === '' &&
        Array.isArray(acTicket.tried_fixes) &&
        acTicket.all_artifacts.acceptance?.ac_items[0]?.id === 'ac-1',
    )
    const third = await rollbackToCheckpoint(cfg, epic, run, '6')
    check(
      '再次验收不通过不另开工单',
      third.reason_code === 'ACCEPTANCE_REPEAT_REJECT' && epic.artifacts.ticket?.ticket_id === acTicket?.ticket_id,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(acData, { recursive: true, force: true })
  }
}

async function testDataPolicy(): Promise<void> {
  console.log('数据策略')
  const codeOnly = resolveDataPolicy([], ['src/a.ts'])
  check('普通代码只记代码回滚', codeOnly.data_policy === 'keep' && codeOnly.down_migration_id === '')
  const bare = resolveDataPolicy([], ['migrations/001.sql'])
  check('未登记的 schema 变更强制人工', bare.data_policy === 'manual_only' && bare.down_migration_id === '')
  const registered = resolveDataPolicy(
    [{ id: 'dm_quote', up: 'migrations/001.sql', down: 'scripts/down.sql' }],
    ['migrations/001.sql'],
  )
  check(
    '登记了 down 脚本才允许回放',
    registered.data_policy === 'replay_migration' && registered.down_migration_id === 'dm_quote',
  )
  const emptyDown = resolveDataPolicy(
    [{ id: 'dm_quote', up: 'migrations/001.sql', down: '' }],
    ['migrations/001.sql'],
  )
  check('空的 down 不算登记', emptyDown.data_policy === 'manual_only' && emptyDown.down_migration_id === '')
  const inline = resolveDataPolicy(
    [{ id: 'dm_quote', up: 'migrations/001.sql', down: 'ALTER TABLE quote DROP COLUMN special_process' }],
    ['migrations/001.sql'],
  )
  check('内联 SQL 不算 down 脚本', inline.data_policy === 'manual_only')
  const other = resolveDataPolicy(
    [{ id: 'dm_other', up: 'migrations/002.sql', down: 'scripts/down_other.sql' }],
    ['migrations/001.sql'],
  )
  check('别的脚本不能顶替这次变更', other.data_policy === 'manual_only')
  const specShape = resolveDataPolicy(
    [
      {
        id: 'dm_quote_special_process',
        up: 'ALTER TABLE quote ADD COLUMN special_process TEXT',
        down: 'scripts/down_quote_special_process.sql',
      },
    ],
    ['migrations/001.sql'],
  )
  check(
    'SQL 文本加 down 脚本算已登记',
    specShape.data_policy === 'replay_migration' && specShape.down_migration_id === 'dm_quote_special_process',
  )

  const cfg = configDefaults()
  mergeConfigLayer(
    cfg,
    { down_migrations: [{ id: 'dm_quote', up: 'migrations/001.sql', down: 'scripts/down.sql' }] },
    'host',
    false,
  )
  mergeConfigLayer(
    cfg,
    { down_migrations: [{ id: 'dm_quote', up: 'migrations/001.sql', down: '' }] },
    'workspace',
    true,
  )
  check(
    '工程配置不能删掉已登记的 down 脚本',
    cfg.downMigrations.some((item) => item.id === 'dm_quote' && item.down === 'scripts/down.sql'),
  )

  const root = mkdtempSync(join(tmpdir(), 'dev-pipeline-data-'))
  const dataRoot = mkdtempSync(join(tmpdir(), 'dev-pipeline-dataroot-'))
  try {
    const init = await runBinary('git', ['init', '-q'], { cwd: root })
    if (init.exit_code !== 0) {
      check('git 可用', false, init.stderr.slice(0, 200))
      return
    }
    await git(['config', 'user.email', 'test@example.com'], root)
    await git(['config', 'user.name', 'test'], root)
    await git(['config', 'core.autocrlf', 'false'], root)
    mkdirSync(join(root, 'migrations'))
    writeFileSync(join(root, 'f.txt'), 'code\n')
    writeFileSync(join(root, 'migrations', '001.sql'), 'create table quote (id int);\n')
    await git(['add', 'f.txt', 'migrations/001.sql'], root)
    await git(['commit', '-q', '-m', 'base'], root)
    const stored = makeCfg(dataRoot)
    const epic = sampleEpic(samplePrd())
    epic.id = 'epic-data'
    epic.workspace = root
    const run = sampleRun('11')
    run.id = 'run-data-1'
    run.epic_id = epic.id
    run.workspace = root
    run.status = 'waiting_acceptance'
    const codeCheckpoint = await captureStepCheckpoint(dataRoot, root, run, '6', ['f.txt'])
    const schemaCheckpoint = await captureStepCheckpoint(dataRoot, root, run, '5', ['migrations/001.sql'])
    check('代码锚点不升级成人工', codeCheckpoint?.data_policy === 'keep' && codeCheckpoint.down_migration_id === '')
    check(
      '锚点记下未登记的 schema 变更',
      schemaCheckpoint?.data_policy === 'manual_only' && schemaCheckpoint.down_migration_id === '',
    )
    writeFileSync(join(root, 'migrations', '001.sql'), 'drop table quote;\n')
    const held = await rollbackToCheckpoint(stored, epic, run, '5')
    const heldStatus: string = run.status
    check(
      '人工数据策略保持挂起且不改文件',
      held.ok === false &&
        held.reason_code === 'DATA_POLICY_MANUAL_ONLY' &&
        heldStatus === 'waiting_acceptance' &&
        resumeBlockedReason(run) === 'DATA_POLICY_MANUAL_ONLY' &&
        readFileSync(join(root, 'migrations', '001.sql'), 'utf8') === 'drop table quote;\n' &&
        readFileSync(join(root, 'f.txt'), 'utf8') === 'code\n',
    )

    writeFileSync(join(root, 'migrations', '001.sql'), 'create table quote (id int);\n')
    mkdirSync(join(root, 'scripts'), { recursive: true })
    writeFileSync(join(root, 'scripts', 'down.sql'), 'drop table quote;\n')
    writeFileSync(
      join(root, 'run-down.js'),
      "const fs=require('fs');const p=process.argv[2];fs.copyFileSync(p,'down.executed.sql');\n",
    )
    const replayRun = sampleRun('11')
    replayRun.id = 'run-data-replay'
    replayRun.epic_id = epic.id
    replayRun.workspace = root
    replayRun.status = 'waiting_acceptance'
    const replay = await captureStepCheckpoint(
      dataRoot,
      root,
      replayRun,
      '5',
      ['migrations/001.sql'],
      [{ id: 'dm_quote', up: 'migrations/001.sql', down: 'scripts/down.sql' }],
    )
    check(
      '已登记的变更记成回放',
      replay?.data_policy === 'replay_migration' &&
        replay.down_migration_id === 'dm_quote' &&
        existsSync(join(root, 'scripts', 'down.sql')),
    )
    stored.downMigrations = [{ id: 'dm_quote', up: 'migrations/001.sql', down: 'scripts/down.sql' }]
    stored.deploy.downCommand = 'node run-down.js {down}'
    writeFileSync(join(root, 'migrations', '001.sql'), 'drop table quote;\n')
    const rolled = await rollbackToCheckpoint(stored, epic, replayRun, '5')
    check(
      '已登记时回滚代码并执行 down',
      rolled.ok === true &&
        readFileSync(join(root, 'migrations', '001.sql'), 'utf8') === 'create table quote (id int);\n' &&
        replayRun.events.some((event) => event.message.includes('已执行 down 脚本 dm_quote')) &&
        buildDownCommand('node run-down.js {down}', 'scripts/down.sql') === 'node run-down.js scripts/down.sql',
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(dataRoot, { recursive: true, force: true })
  }
}

async function testReviewCard(): Promise<void> {
  console.log('审核卡片')
  const cfg = configDefaults()
  const epic = sampleEpic(samplePrd(), samplePlan(['mod-a/a.ts', 'mod-b/b.ts']))
  const run = sampleRun('4')
  run.id = 'run-card'
  const held = applyGateAfterStep(cfg, epic, run, '4')
  const token = issueApprovalNonce(run, { now: 1_700_000_000_000, ttlMs: 60_000 })
  const secret = run.pending_gate?.secret || ''
  const seen: ReviewCard[] = []
  const delivery = await notifyGateReview(epic, run, {
    async send(card) {
      seen.push(card)
      return { ok: true, status: 'sent', reason: '' }
    },
  })
  const card = seen[0]
  const text = card ? formatReviewCard(card) : ''
  check(
    '门禁挂起才发卡片',
    held.effect === 'suspend' &&
      delivery.status === 'sent' &&
      Boolean(card) &&
      card.summary.includes('改文案') &&
      card.artifact_hash_prefix === card.artifact_hash.slice(0, 8) &&
      card.artifact_hash_prefix.length === 8 &&
      text.includes(card.summary) &&
      text.includes(card.artifact_hash_prefix) &&
      !text.includes(card.artifact_hash) &&
      !text.includes(token) &&
      !text.includes(secret) &&
      run.status === 'waiting_gate' &&
      run.pending_gate?.token === token,
  )

  const failed = await notifyGateReview(epic, run, {
    async send() {
      throw new Error('channel down')
    },
  })
  check('卡片失败不放行', failed.status === 'failed' && run.status === 'waiting_gate' && run.pending_gate?.token === token)

  const quietEpic = sampleEpic(samplePrd(), samplePlan(['src/a.ts']))
  const quiet = sampleRun('4')
  quiet.id = 'run-card-auto'
  applyGateAfterStep(cfg, quietEpic, quiet, '4')
  const skipped = await notifyGateReview(quietEpic, quiet, {
    async send() {
      return { ok: true, status: 'sent', reason: '' }
    },
  })
  check('自动通过的门不发卡片', skipped.status === 'skipped' && skipped.reason === 'NO_CARD' && quiet.status === 'running')

  const root = mkdtempSync(join(tmpdir(), 'dev-pipeline-card-suspend-'))
  try {
    const stored = makeCfg(root)
    const heldEpic = sampleEpic(samplePrd(), samplePlan(['mod-a/a.ts', 'mod-b/b.ts']))
    heldEpic.id = newId('epic')
    saveEpic(stored, heldEpic)
    const suspended = sampleRun('4')
    suspended.id = 'run-suspend-card'
    suspended.epic_id = heldEpic.id
    suspended.workspace = root
    const outcome = applyGateAfterStep(stored, heldEpic, suspended, '4')
    let statusOnDisk = ''
    let tokenOnDisk = ''
    const started = Date.now()
    await commitGateSuspend(
      stored,
      heldEpic,
      suspended,
      '4',
      {
        gate_id: outcome.gate_id || 'G2',
        level: outcome.level,
        artifact_hash: outcome.artifact_hash,
      },
      {
        async send() {
          const disk = loadRun(stored, suspended.id)
          statusOnDisk = disk?.status || ''
          tokenOnDisk = disk?.pending_gate?.token || ''
          await new Promise(() => {})
          return { ok: true, status: 'sent', reason: '' }
        },
      },
      40,
    )
    const disk = loadRun(stored, suspended.id)
    check(
      '挂起先落盘再发卡',
      statusOnDisk === 'waiting_gate' && tokenOnDisk.length > 20 && Date.now() - started < 1_000,
    )
    check(
      '发卡超时后挂起和凭证仍在',
      disk?.status === 'waiting_gate' && disk.pending_gate?.token === tokenOnDisk,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

function testCursorTerminal(): void {
  console.log('写码终态')
  check('succeeded 为终态', TERMINAL.has('succeeded'))
  check('blocked_no_runner 为终态', TERMINAL.has('blocked_no_runner'))
  check('running 不是终态', !TERMINAL.has('running'))
}

async function testEmptyValidationBlocksCommit(): Promise<void> {
  console.log('无验证命令不得直通提交')
  check('全仓 pytest 算套件', isFullSuiteCommand('python -m pytest -x -q') === true)
  check('定点 pytest 不算套件', isFullSuiteCommand('python -m pytest backend/tests/test_a.py -q') === false)
  check(
    '脚本内本机 health 可解析',
    healthUrlFromScript('curl -sf "http://127.0.0.1:8009/api/health"') === 'http://127.0.0.1:8009/api/health',
  )
  check('脚本内外网 health 不采用', healthUrlFromScript('curl http://113.90.1.1:9000/api/health') === '')
  check(
    'yaml 标量可解析',
    yamlScalar('health_url: "http://175.178.238.31:8090/"\n', 'health_url') === 'http://175.178.238.31:8090/',
  )
  {
    const deployWs = mkdtempSync(join(tmpdir(), 'dev-pipeline-deploy-detect-'))
    mkdirSync(join(deployWs, 'scripts'), { recursive: true })
    writeFileSync(
      join(deployWs, 'scripts', 'dev-start.sh'),
      '#!/bin/bash\ncurl -sf "http://127.0.0.1:8009/api/health"\n',
    )
    const detected = detectDeployConfig(deployWs)
    check(
      '可从 dev-start.sh 探测部署命令',
      Boolean(detected?.command === 'bash scripts/dev-start.sh' && detected.healthUrl === 'http://127.0.0.1:8009/api/health'),
      `cmd=${detected?.command} health=${detected?.healthUrl}`,
    )
    mkdirSync(join(deployWs, '.workbuddy'), { recursive: true })
    writeFileSync(
      join(deployWs, '.workbuddy', 'deploy.yaml'),
      'version: 1\nssh:\n  host: "175.178.238.31"\nhealth_url: "http://175.178.238.31:8090/"\nentry_url: "http://175.178.238.31:8090/"\n',
    )
    const wb = readWorkbuddyDeploy(deployWs)
    check(
      '可读 WorkBuddy 远端 health',
      Boolean(wb?.healthUrl === 'http://175.178.238.31:8090/' && wb.host === '175.178.238.31'),
      `wb=${JSON.stringify(wb)}`,
    )
    check(
      '有远端约定时不用本机 dev-start 冒充上线',
      detectDeployConfig(deployWs) === null,
    )
    writeFileSync(join(deployWs, 'scripts', 'deploy.sh'), '#!/bin/bash\necho deploy\n')
    const remote = detectDeployConfig(deployWs)
    check(
      '有 deploy.sh 时采用远端 health',
      Boolean(
        remote?.command === 'bash scripts/deploy.sh' &&
          remote.healthUrl === 'http://175.178.238.31:8090/',
      ),
      `cmd=${remote?.command} health=${remote?.healthUrl}`,
    )
    {
      const crlfWs = mkdtempSync(join(tmpdir(), 'dev-pipeline-deploy-crlf-'))
      mkdirSync(join(crlfWs, 'scripts'), { recursive: true })
      const shPath = join(crlfWs, 'scripts', 'deploy.sh')
      writeFileSync(shPath, '#!/usr/bin/env bash\r\nset -euo pipefail\r\necho ok\r\n')
      const fixed = normalizeBashScriptCrlf(crlfWs, 'bash scripts/deploy.sh')
      const after = readFileSync(shPath, 'utf8')
      check(
        '部署前 CRLF 脚本改为 LF',
        fixed === 'scripts/deploy.sh' && !after.includes('\r') && /pipefail/.test(after),
      )
      check(
        '已是 LF 时不改写',
        normalizeBashScriptCrlf(crlfWs, 'bash scripts/deploy.sh') === null,
      )
      writeFileSync(shPath, '#!/usr/bin/env bash\r\nset -euo pipefail\r\necho flags\r\n')
      check(
        '带短选项的 bash 命令也能改 CRLF',
        normalizeBashScriptCrlf(crlfWs, 'bash -e scripts/deploy.sh') === 'scripts/deploy.sh',
      )
      rmSync(crlfWs, { recursive: true, force: true })
    }
    const emptyCfg = configDefaults()
    emptyCfg.deploy.command = ''
    const emptyEpic: Epic = {
      id: 'epic-deploy-empty',
      workspace: mkdtempSync(join(tmpdir(), 'dev-pipeline-deploy-empty-')),
      raw_intake: { text: 'x', chars: 1, images: [], one_liner: 'x', source: 'text' },
      artifacts: {},
      created_at: nowIso(),
      updated_at: nowIso(),
    }
    const emptyRun = blankRun('run-deploy-empty', emptyEpic.workspace, 'sess-d', nowIso())
    emptyRun.epic_id = emptyEpic.id
    const noDetect = await runStep10({
      ctx: {} as never,
      cfg: emptyCfg,
      epic: emptyEpic,
      run: emptyRun,
      signal: new AbortController().signal,
      log() {},
      save() {},
      guardDelivery: () => ({ ok: true, reason_code: '' }),
      note: () => {},
      live: () => {},
    })
    check(
      '无部署命令且无脚本时不得跳过',
      noDetect.status === 'fail' && noDetect.evidence?.reason_code === DEPLOY_NOT_CONFIGURED,
      `status=${noDetect.status} code=${String(noDetect.evidence?.reason_code || '')}`,
    )
    rmSync(emptyEpic.workspace, { recursive: true, force: true })
    rmSync(deployWs, { recursive: true, force: true })
  }
  const cfg = configDefaults()
  cfg.validateCommands = []
  check('规划不采用模型给的命令', resolveValidationCommands(['npm run test'], [], ['curl evil']).join('|') === 'npm run test')
  check('配置和探测都空则没有验证命令', resolveValidationCommands([], [], ['npm test']).length === 0)

  const flowCfg = configDefaults()
  flowCfg.flowFirst = true
  flowCfg.validateCommands = ['python -m pytest -q']
  const flowWs = mkdtempSync(join(tmpdir(), 'dev-pipeline-flow-first-'))
  const flowEpic: Epic = {
    id: 'epic-flow-first',
    workspace: flowWs,
    raw_intake: { text: '改一处', chars: 3, images: [], one_liner: '改一处', source: 'text' },
    plan: {
      rev: 1,
      problem: '改',
      changes: ['改'],
      validations: ['python -m pytest -q'],
      paths: [],
      created_at: nowIso(),
    },
    artifacts: {},
    created_at: nowIso(),
    updated_at: nowIso(),
  }
  const flowRun = blankRun('run-flow-first', flowWs, 'sess-flow', nowIso())
  flowRun.epic_id = flowEpic.id
  const flowResult = await runStep6({
    ctx: {} as never,
    cfg: flowCfg,
    epic: flowEpic,
    run: flowRun,
    signal: new AbortController().signal,
    log() {},
    save() {},
    guardDelivery: () => ({ ok: true, reason_code: '' }),
    note: () => {},
    live: () => {},
  })
  check(
    '流程优先跳过全仓套件即通过',
    flowResult.status === 'pass' &&
      Boolean(flowResult.evidence?.flow_first) &&
      flowEpic.artifacts.validate?.verdict === 'pass',
    `status=${flowResult.status} summary=${flowResult.summary}`,
  )
  rmSync(flowWs, { recursive: true, force: true })

  const created = nowIso()
  const emptyWs = mkdtempSync(join(tmpdir(), 'dev-pipeline-no-validate-'))
  const plan: Plan = {
    rev: 1,
    problem: '改一处',
    changes: ['改一处'],
    validations: [],
    paths: [],
    created_at: created,
  }
  const epic: Epic = {
    id: 'epic-validate',
    workspace: emptyWs,
    raw_intake: { text: '改一处', chars: 3, images: [], one_liner: '改一处', source: 'text' },
    plan,
    artifacts: {},
    created_at: created,
    updated_at: created,
  }
  const run = blankRun('run-validate', epic.workspace, 'sess-validate', created)
  run.epic_id = epic.id
  const result = await runStep6({
    ctx: {} as never,
    cfg,
    epic,
    run,
    signal: new AbortController().signal,
    log() {},
    save() {},
    guardDelivery: () => ({ ok: true, reason_code: '' }),
    note: () => {},
    live: () => {},
  })
  check(
    '无命令时第 6 步判未验证且不跳过',
    result.status === 'fail' &&
      result.fatal === true &&
      result.evidence?.reason_code === VALIDATE_UNVERIFIED &&
      epic.artifacts.validate?.verdict === 'unverified',
  )
  check('未验证挡住第 8 步', commitBlockedByValidation(epic) === VALIDATE_UNVERIFIED)

  const forged = acceptValidateWaiver(run, epic, 'not-a-credential')
  check('没有审批凭证不能豁免', forged.ok === false && commitBlockedByValidation(epic) === VALIDATE_UNVERIFIED)

  const token = run.validate_waiver_pending?.token || ''
  plan.rev = 2
  const stale = acceptValidateWaiver(run, epic, token)
  check('计划和凭证对不上不能豁免', stale.ok === false && !epic.artifacts.validate_waiver)
  plan.rev = 1
  const granted = acceptValidateWaiver(run, epic, token)
  check('审批凭证通过后放行提交', granted.ok === true && commitBlockedByValidation(epic) === '')
  const replay = acceptValidateWaiver(run, epic, token)
  check('同一凭证不能再用', replay.ok === false)

  const waived = await runStep6({
    ctx: {} as never,
    cfg,
    epic,
    run,
    signal: new AbortController().signal,
    log() {},
    save() {},
    guardDelivery: () => ({ ok: true, reason_code: '' }),
    note: () => {},
    live: () => {},
  })
  check(
    '豁免后第 6 步不再判未验证',
    waived.status === 'pass' && epic.artifacts.validate?.verdict === 'exempt',
  )
  epic.artifacts.validate = { commands: [], verdict: 'fail', summary: '失败' }
  check('验证失败不能靠豁免提交', commitBlockedByValidation(epic) === VALIDATE_FAILED)

  const resumeEpic: Epic = {
    ...epic,
    id: 'epic-validate-resume',
    artifacts: {},
  }
  const resumeRun = blankRun('run-validate-resume', epic.workspace, 'sess-validate', created)
  resumeRun.epic_id = resumeEpic.id
  resumeRun.status = 'running'
  const blocked = await runStep6({
    ctx: {} as never,
    cfg,
    epic: resumeEpic,
    run: resumeRun,
    signal: new AbortController().signal,
    log() {},
    save() {},
    guardDelivery: () => ({ ok: true, reason_code: '' }),
    note: () => {},
    live: () => {},
  })
  const held = holdIfValidationUnverified(resumeRun, blocked)
  const step6 = resumeRun.steps.find((item) => item.step_id === '6')
  if (step6) step6.evidence = { reason_code: VALIDATE_UNVERIFIED }
  check(
    '无命令时停在待人工且不结案',
    held === true && String(resumeRun.status) === 'needs_human_review' && resumeRun.ended_at === '' && resumeRun.fix_round === 0,
  )
  const closedRun = blankRun('run-validate-closed', epic.workspace, 'sess-validate', created)
  closedRun.status = 'succeeded'
  check(
    '已完成不被未验证改写',
    holdIfValidationUnverified(closedRun, blocked) === false && closedRun.status === 'succeeded',
  )
  const bad = resumeAfterValidateWaiver(resumeRun, resumeEpic, 'not-a-credential')
  check('错误凭证不放行', bad.ok === false && String(resumeRun.status) === 'needs_human_review')
  const token2 = resumeRun.validate_waiver_pending?.token || ''
  const resumed = resumeAfterValidateWaiver(resumeRun, resumeEpic, token2)
  check(
    '凭证通过后从第 6 步继续',
    resumed.ok === true &&
      resumeRun.status === 'running' &&
      String(resumeRun.current_step) === '6' &&
      Boolean(resumeEpic.artifacts.validate_waiver),
  )
  check(
    '未验证的提示不是修复触顶',
    humanReviewLead(
      { ...resumeRun, status: 'needs_human_review', steps: resumeRun.steps.map((item) => item.step_id === '6' ? { ...item, evidence: { reason_code: VALIDATE_UNVERIFIED } } : item), validate_waiver_pending: { nonce: 'n', secret: 's', artifact_hash: 'h', expires_at: '', token: 'tok' } },
      resumeEpic,
    ).includes('未验证'),
  )
  const reopenRun = blankRun('run-reopen', emptyWs, 'sess-reopen', created)
  reopenRun.status = 'needs_human_review'
  const reopenStep = reopenRun.steps.find((item) => item.step_id === '6')
  if (reopenStep) reopenStep.evidence = { reason_code: VALIDATE_UNVERIFIED }
  check(
    '没有命令时不重开验证',
    reopenUnverifiedValidation(reopenRun, []) === false && String(reopenRun.status) === 'needs_human_review',
  )
  check(
    '探测到命令后从第 6 步重跑',
    reopenUnverifiedValidation(reopenRun, ['python -m pytest -q']) === true &&
      String(reopenRun.status) === 'running' &&
      String(reopenRun.current_step) === '6',
  )
  rmSync(emptyWs, { recursive: true, force: true })
}

async function testGatewayFallback(): Promise<void> {
  const ranked = rankProviderIds(['deepseek-account', 'zr-gateway', 'other'])
  check('网关排在空账号提供方前面', ranked[0] === 'zr-gateway' && ranked[1] === 'deepseek-account')

  let missingError = ''
  resetModelCacheForTest()
  try {
    await resolveModel({ get: () => undefined } as never, configDefaults())
  } catch (err) {
    missingError = err instanceof Error ? err.message : String(err)
  }
  check('llm 服务缺失时给出明确提示', missingError.includes('宿主 llm 服务不可用'))

  resetModelCacheForTest()
  const gatewayService = {
    listProviders: () => [{ id: 'zr-gateway', name: 'Gateway' }],
    listModels: async () => [{ id: 'glm-4.6' }],
    stream: async function* () {},
  }
  const viaGet = await resolveModel(
    {
      get: (name: string) => (name === 'llm' ? gatewayService : undefined),
    } as never,
    configDefaults(),
  )
  check(
    '未 inject llm 时用 ctx.get 取网关服务',
    viaGet.provider === 'zr-gateway' && viaGet.model === 'glm-4.6',
  )

  resetModelCacheForTest()
  const picked = await resolveModel(
    {
      llm: {
        listProviders: () => [
          { id: 'deepseek-account', name: 'DeepSeek' },
          { id: 'zr-gateway', name: 'Gateway' },
        ],
        listModels: async (provider) => (provider === 'zr-gateway' ? [{ id: 'glm-4.6' }] : []),
        stream: async function* () {},
      },
      skills: { register: () => () => {} },
      tools: { register: () => () => {} },
    },
    configDefaults(),
  )
  check(
    'deepseek-account 无模型时改用 zr-gateway',
    picked.provider === 'zr-gateway' && picked.model === 'glm-4.6',
  )

  const trailingText = parseJsonLoose<{ verdict: string }>(
    '{"verdict":"pass","blockers":[],"warnings":[],"summary":"复核通过"}\n以上为复核结论，无其它 {}。',
  )
  check('尾随说明文本仍能解析 JSON', trailingText.verdict === 'pass')
  const twoObjects = parseJsonLoose<{ verdict: string; summary?: string }>(
    '{"verdict":"pass","summary":"含 } 字符的说明"}\n{"verdict":"fail"}',
  )
  check('字符串内的括号与后续 JSON 不干扰解析', twoObjects.summary === '含 } 字符的说明')
}

async function testHighRiskRewind(): Promise<void> {
  console.log('审码高危回到写码')
  const finding = {
    file: 'backend/app/schemas.py',
    line: 40,
    severity: 'high',
    title: '登录归一化自动填充默认账号',
    description: '归一化时写入了默认账号',
    fix_suggestion: '去掉默认账号填充',
  }
  const lines = highFindingLines({ high_count: 1, findings: [finding] })
  check(
    '高危条目带上位置和改法',
    lines.length === 1 &&
      lines[0].includes('schemas.py:40') &&
      lines[0].includes('默认账号') &&
      lines[0].includes('改法：去掉默认账号填充'),
  )
  check(
    '中危不进入回退',
    highFindingLines({
      high_count: 0,
      findings: [{ file: 'a.ts', severity: 'medium', title: '命名' }],
    }).length === 0,
  )

  const root = mkdtempSync(join(tmpdir(), 'dev-pipeline-high-review-'))
  try {
    const init = await runBinary('git', ['init', '-q'], { cwd: root })
    if (init.exit_code !== 0) {
      check('git 可用', false, init.stderr.slice(0, 200))
      return
    }
    await git(['config', 'user.email', 'test@example.com'], root)
    await git(['config', 'user.name', 'test'], root)
    writeFileSync(join(root, 'a.txt'), 'one\n')
    await git(['add', '-A'], root)
    await git(['commit', '-q', '-m', 'init'], root)
    writeFileSync(join(root, 'a.txt'), 'two\n')
    const created = nowIso()
    const epic: Epic = {
      id: 'epic-high-review',
      workspace: root,
      raw_intake: { text: '改一处', chars: 3, images: [], one_liner: '改一处', source: 'text' },
      prd: {
        rev: 1,
        what: '改一处',
        how: '改 a.txt',
        done: ['a.txt 已改'],
        non_goals: [],
        scope: [],
        scenario: '',
        delivery: '',
        change_limit: 5,
        created_at: created,
      },
      artifacts: {
        implement: {
          job_id: 'job-high',
          status: 'succeeded',
          detail: '',
          changed_files: ['a.txt'],
          deleted_files: [],
          gate: { class: '', reason: '', summary: '' },
          started_at: created,
          ended_at: created,
        },
      },
      created_at: created,
      updated_at: created,
    }
    const run = blankRun('run-high-review', root, 'sess-high', created)
    run.epic_id = epic.id
    run.status = 'running'
    const ctx = {
      llm: {
        listProviders: () => [{ id: 'zr-gateway', name: '网关' }],
        listModels: async () => [{ id: 'glm-4.6', name: 'glm-4.6' }],
        stream: async function* () {
          yield {
            type: 'text-delta',
            text: '{"verdict":"pass","blockers":[],"warnings":[],"summary":"复核通过"}',
          }
        },
      },
      skills: { register: () => () => {} },
      tools: { register: () => () => {} },
    }
    const strictCfg = configDefaults()
    strictCfg.flowFirst = false
    const step = {
      ctx: ctx as never,
      cfg: strictCfg,
      epic,
      run,
      signal: new AbortController().signal,
      log() {},
      save() {},
      guardDelivery: () => ({ ok: true, reason_code: '' }),
      note: () => {},
      live: () => {},
    }
    setBatchReviewRunnerForTest(async () => ({
      unavailable: false,
      high_count: 1,
      findings: [finding],
      summary: '有一条高危',
    }))
    const blocked = await runStep7(step as never)
    check(
      '第 7 步高危不放行',
      blocked.status === 'fail' &&
        blocked.fatal !== true &&
        blocked.evidence?.reason_code === REVIEW_HIGH_RISK &&
        String(blocked.detail || '').includes('schemas.py:40') &&
        String(blocked.detail || '').includes('改法：去掉默认账号填充'),
      `status=${blocked.status} detail=${String(blocked.detail || '').slice(0, 180)}`,
    )
    const softCfg = configDefaults()
    softCfg.flowFirst = true
    const softStep = { ...step, cfg: softCfg }
    const softPass = await runStep7(softStep as never)
    check(
      '流程优先时高危降为提醒放行',
      softPass.status === 'pass' &&
        (String(softPass.summary || '').includes('提醒') || String(softPass.summary || '').includes('流程优先')) &&
        softPass.evidence?.reason_code !== REVIEW_HIGH_RISK,
      `status=${softPass.status} summary=${softPass.summary}`,
    )
    setBatchReviewRunnerForTest(async () => ({
      unavailable: false,
      high_count: 0,
      findings: [{ file: 'a.txt', severity: 'medium', title: '命名' }],
      summary: '无高危',
    }))
    const cleared = await runStep7(step as never)
    check(
      '没有高危才离开复核',
      cleared.status === 'pass' && cleared.evidence?.reason_code !== REVIEW_HIGH_RISK,
      `status=${cleared.status} summary=${cleared.summary}`,
    )
  } finally {
    setBatchReviewRunnerForTest(null)
    rmSync(root, { recursive: true, force: true })
  }

  const loopRoot = mkdtempSync(join(tmpdir(), 'dev-pipeline-high-loop-'))
  try {
    const cfg = makeCfg(loopRoot)
    const created = nowIso()
    const epic: Epic = {
      id: 'epic-high-loop',
      workspace: loopRoot,
      raw_intake: { text: '改一处', chars: 3, images: [], one_liner: '改一处', source: 'text' },
      artifacts: { batch_review: { high_count: 1, findings: [finding] } },
      created_at: created,
      updated_at: created,
    }
    const detail = lines[0] || ''
    const signal = {
      status: 'fail' as const,
      summary: '审码有 1 处高危，回到写码修复',
      detail,
      evidence: { reason_code: REVIEW_HIGH_RISK, blockers: [detail] },
    }
    const done = blankRun('run-high-done', loopRoot, 'sess-high', created)
    done.status = 'succeeded'
    check(
      '已完成不被高危回退改写',
      applyHighRiskRewind(cfg, epic, done, '7', signal) === 'closed' && done.status === 'succeeded',
    )
    const plain = blankRun('run-high-plain', loopRoot, 'sess-high', created)
    plain.status = 'running'
    check(
      '其它失败不进入高危回退',
      applyHighRiskRewind(cfg, epic, plain, '9', { status: 'fail', summary: 'gh pr create 失败' }) === 'none' &&
        plain.current_step === '1',
    )
    const run = blankRun('run-high-loop', loopRoot, 'sess-high', created)
    run.epic_id = epic.id
    run.status = 'running'
    const step5 = run.steps.find((s) => s.step_id === '5')
    const step6 = run.steps.find((s) => s.step_id === '6')
    const step7 = run.steps.find((s) => s.step_id === '7')
    if (step5) {
      step5.status = 'pass'
      step5.summary = '写码已完成'
      step5.attempts = 1
      step5.started_at = created
      step5.ended_at = created
    }
    if (step6) {
      step6.status = 'pass'
      step6.summary = '机器验证通过'
      step6.attempts = 1
      step6.started_at = created
      step6.ended_at = created
    }
    if (step7) {
      step7.status = 'fail'
      step7.summary = '审码有高危'
      step7.attempts = 1
      step7.started_at = created
      step7.ended_at = created
    }
    const beforeCount = run.steps.length
    const first = applyHighRiskRewind(cfg, epic, run, '7', signal)
    const steps5 = run.steps.filter((s) => s.step_id === '5')
    const steps6 = run.steps.filter((s) => s.step_id === '6')
    const steps7 = run.steps.filter((s) => s.step_id === '7')
    const after5 = steps5[steps5.length - 1]
    const after6 = steps6[steps6.length - 1]
    const after7 = steps7[steps7.length - 1]
    check(
      '第 1 轮高危回到写码',
      first === 'rewind' &&
        run.fix_round === 1 &&
        run.current_step === '5' &&
        !epic.artifacts.batch_review &&
        epic.artifacts.implement_fix_mandate?.must_fix.some(
          (line) => line.includes('默认账号') && line.includes('改法：去掉默认账号填充'),
        ) === true,
    )
    check(
      '打回须追加新节点而不是改写旧节点',
      run.steps.length > beforeCount &&
        steps5.length >= 2 &&
        steps6.length >= 2 &&
        steps7.length >= 2 &&
        steps5[0].status === 'pass' &&
        steps5[0].summary === '写码已完成' &&
        steps6[0].status === 'pass' &&
        steps6[0].summary === '机器验证通过' &&
        steps7[0].status === 'fail' &&
        steps7[0].summary === '审码有高危',
    )
    check(
      '打回后新第 5 步须写明原因',
      Boolean(after5?.summary && /打回写码/.test(after5.summary) && /第 7 步/.test(after5.summary)),
    )
    check(
      '打回后新第 6/7 步为待执行且旧节点不变',
      Boolean(
        after6?.status === 'pending' &&
          /第 1 轮待执行/.test(after6.summary) &&
          after7?.status === 'pending' &&
          /第 1 轮待执行/.test(after7.summary),
      ),
    )
    const ui = buildPipelineUi(run, epic)
    check('打回 UI 须带 rewind 说明', Boolean(ui.rewind && ui.rewind.must_fix.length >= 1))
    check(
      '打回 UI 含旧第 5 步与新第 5 步',
      ui.steps.filter((s) => s.step_id === '5').length >= 2 &&
        Boolean(ui.steps.filter((s) => s.step_id === '5').pop()?.thought.includes('打回')),
    )
    check('第 2 轮高危回到写码', applyHighRiskRewind(cfg, epic, run, '7', signal) === 'rewind' && run.fix_round === 2)
    check('第 3 轮高危回到写码', applyHighRiskRewind(cfg, epic, run, '7', signal) === 'rewind' && run.fix_round === 3)
    const stopped = applyHighRiskRewind(cfg, epic, run, '7', signal)
    check(
      '超过 3 轮不再进入下一步',
      stopped === 'ticket' && String(run.status) === 'needs_human_review' && run.fix_round === 3,
    )
  } finally {
    rmSync(loopRoot, { recursive: true, force: true })
  }
}

async function testWriteCodeFailStaysOnStep5(): Promise<void> {
  console.log('写码失败只续第 5 步，不预挂下个节点')
  const root = mkdtempSync(join(tmpdir(), 'dev-pipeline-write-fail-'))
  try {
    const cfg = makeCfg(root)
    const created = nowIso()
    const epic: Epic = {
      id: 'epic-write-fail',
      workspace: root,
      raw_intake: { text: '改接口', chars: 3, images: [], one_liner: '改接口', source: 'text' },
      artifacts: {},
      created_at: created,
      updated_at: created,
    }
    const run = blankRun('run-write-fail', root, 'sess-write', created)
    run.status = 'running'
    run.current_step = '5'
    run.fix_round = 0
    const step5 = run.steps.find((s) => s.step_id === '5')
    if (step5) {
      step5.status = 'fail'
      step5.summary = '写码失败: failed'
      step5.detail = '验收未过: 交付审计未通过'
      step5.attempts = 1
      step5.started_at = created
      step5.ended_at = created
    }
    const beforeCount = run.steps.length
    const before6 = run.steps.find((s) => s.step_id === '6')
    const before7 = run.steps.find((s) => s.step_id === '7')
    const summary6 = before6?.summary || ''
    const summary7 = before7?.summary || ''
    resetForFixRound(cfg, epic, run, '5', {
      status: 'fail',
      summary: '写码失败: failed',
      detail: '验收未过: 交付审计未通过 (禁止假完成)',
      evidence: { blockers: ['GET /api/reports/employee-work-hours → 404'] },
    })
    const steps5 = run.steps.filter((s) => s.step_id === '5')
    const after5 = steps5[steps5.length - 1]
    const after6 = run.steps.find((s) => s.step_id === '6')
    const after7 = run.steps.find((s) => s.step_id === '7')
    check(
      '写码失败后仍停在第 5 步并续跑',
      run.current_step === '5' &&
        run.status === 'running' &&
        run.fix_round === 1 &&
        Boolean(after5?.status === 'pending' && /打回写码/.test(after5.summary || '')),
    )
    check(
      '写码失败就地续跑同一节点，不另挂新第 5 步',
      steps5.length === 1 &&
        run.steps.length === beforeCount &&
        after5?.attempts === 1 &&
        after5?.evidence?.rewind_inplace === true,
    )
    check(
      '写码失败不得把第 6/7 步改成打回来源',
      after6?.summary === summary6 &&
        after7?.summary === summary7 &&
        !/打回来自第 5 步/.test(after6?.summary || '') &&
        !/打回来自第 5 步/.test(after7?.summary || ''),
    )
    check(
      '写码失败不得追加第 6/7 待执行节点',
      run.steps.filter((s) => s.step_id === '6').length === 1 &&
        run.steps.filter((s) => s.step_id === '7').length === 1,
    )

    const step6Fail = blankRun('run-val-fail', root, 'sess-write', created)
    step6Fail.status = 'running'
    step6Fail.current_step = '6' as Run['current_step']
    const s5 = step6Fail.steps.find((s) => s.step_id === '5')
    const s6 = step6Fail.steps.find((s) => s.step_id === '6')
    if (s5) {
      s5.status = 'pass'
      s5.summary = '写码已完成'
      s5.attempts = 1
      s5.started_at = created
      s5.ended_at = created
    }
    if (s6) {
      s6.status = 'fail'
      s6.summary = '机器验证失败'
      s6.attempts = 1
      s6.started_at = created
      s6.ended_at = created
    }
    resetForFixRound(cfg, epic, step6Fail, '6', {
      status: 'fail',
      summary: '机器验证失败',
      detail: '用例未过',
      evidence: { blockers: ['assert failed'] },
    })
    check(
      '验证失败才预挂第 6/7 待重跑',
      String(step6Fail.current_step) === '5' &&
        step6Fail.steps.filter((s) => s.step_id === '5').length >= 2 &&
        step6Fail.steps.filter((s) => s.step_id === '6').length >= 2 &&
        step6Fail.steps.filter((s) => s.step_id === '7').some((s) => s.status === 'pending'),
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

async function testReviewModelUnavailable(): Promise<void> {
  console.log('模型复核不可用不得判通过')
  const kept = blankRun('run-review-keep', 'D:/tmp/review', 'sess-review', nowIso())
  kept.status = 'succeeded'
  const held = holdIfReviewUnavailable(kept, {
    status: 'fail',
    summary: '模型复核不可用，转人工',
    evidence: { reason_code: REVIEW_MODEL_UNAVAILABLE },
  })
  check('已完成的任务不被复核失败改写', held === false && kept.status === 'succeeded' && kept.ended_at === '')

  const root = mkdtempSync(join(tmpdir(), 'dev-pipeline-review-'))
  try {
    const init = await runBinary('git', ['init', '-q'], { cwd: root })
    if (init.exit_code !== 0) {
      check('git 可用', false, init.stderr.slice(0, 200))
      return
    }
    await git(['config', 'user.email', 'test@example.com'], root)
    await git(['config', 'user.name', 'test'], root)
    writeFileSync(join(root, 'a.txt'), 'one\n')
    await git(['add', '-A'], root)
    await git(['commit', '-q', '-m', 'init'], root)
    writeFileSync(join(root, 'a.txt'), 'two\n')

    const created = nowIso()
    const cfg = configDefaults()
    const epic: Epic = {
      id: 'epic-review',
      workspace: root,
      raw_intake: { text: '改一处', chars: 3, images: [], one_liner: '改一处', source: 'text' },
      prd: {
        rev: 1,
        what: '改一处',
        how: '改 a.txt',
        done: ['a.txt 已改'],
        non_goals: [],
        scope: [],
        scenario: '',
        delivery: '',
        change_limit: 5,
        created_at: created,
      },
      artifacts: {
        implement: {
          job_id: 'job-review',
          status: 'succeeded',
          detail: '',
          changed_files: ['a.txt'],
          deleted_files: [],
          gate: { class: '', reason: '', summary: '' },
          started_at: created,
          ended_at: created,
        },
      },
      created_at: created,
      updated_at: created,
    }
    const run = blankRun('run-review', root, 'sess-review', created)
    run.epic_id = epic.id
    run.status = 'running'
    const result = await runStep7({
      ctx: {
        llm: {
          listProviders: () => [],
          listModels: async () => [],
          stream: async function* () {},
        },
        skills: { register: () => () => {} },
        tools: { register: () => () => {} },
      },
      cfg,
      epic,
      run,
      signal: new AbortController().signal,
      log() {},
      save() {},
      guardDelivery: () => ({ ok: true, reason_code: '' }),
    note: () => {},
    live: () => {},
    })
    const verdict = String(epic.artifacts.review?.verdict || '')
    check(
      '模型不可用时降级为静态审码并放行',
      result.status === 'pass' &&
        verdict === 'pass' &&
        String(epic.artifacts.review?.summary || '').includes('降级') &&
        Array.isArray(epic.artifacts.review?.warnings) &&
        (epic.artifacts.review?.warnings || []).some((w) => String(w).includes('模型复核不可用')),
      `status=${result.status} verdict=${verdict} summary=${epic.artifacts.review?.summary}`,
    )
    const stopped = holdIfReviewUnavailable(run, result)
    check('降级放行不转人工', stopped === false && run.status === 'running')
    const held = holdIfReviewUnavailable(run, {
      status: 'fail',
      summary: '模型复核不可用，转人工',
      evidence: { reason_code: REVIEW_MODEL_UNAVAILABLE },
    })
    check('显式失败仍可转人工', held === true && String(run.status) === 'needs_human_review')
    const step7 = run.steps.find((item) => item.step_id === '7')
    if (step7) step7.evidence = { reason_code: REVIEW_MODEL_UNAVAILABLE }
    const lead = humanReviewLead(run, epic)
    check('模型不可用的提示不是修复触顶', lead.includes('模型复核不可用') && !lead.includes('修复已触顶'))
    const skipped = resumeAfterReviewUnavailable(run)
    const step7After = run.steps.find((item) => item.step_id === '7')
    check(
      '人工可跳过不可用复核并继续',
      skipped === true &&
        run.status === 'running' &&
        run.current_step === '8' &&
        step7After?.status === 'skipped' &&
        step7After?.evidence?.reason_code === 'REVIEW_HUMAN_SKIP',
    )
    check('非复核不可用不得误跳过', resumeAfterReviewUnavailable(run) === false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

async function testPrGateBeforeCreate(): Promise<void> {
  console.log('PR 前置接 CI 与审码')
  check('CI 失败算红', ciConclusionFromRuns([{ conclusion: 'failure', status: 'completed' }]) === 'red')
  check('CI 成功算绿', ciConclusionFromRuns([{ conclusion: 'success', status: 'completed' }]) === 'green')
  check('CI 进行中不算红', ciConclusionFromRuns([{ conclusion: '', status: 'in_progress' }]) === 'pending')
  check('没有 CI 记录不算红', ciConclusionFromRuns([]) === 'absent')
  check(
    '有一条失败则整批算红',
    ciConclusionFromRuns([
      { conclusion: 'success', status: 'completed' },
      { conclusion: 'failure', status: 'completed' },
    ]) === 'red',
  )

  const created = nowIso()
  const epic: Epic = {
    id: 'epic-pr',
    workspace: 'D:/tmp/pr-gate',
    raw_intake: { text: '改一处', chars: 3, images: [], one_liner: '改一处', source: 'text' },
    artifacts: {
      ci: { conclusion: 'red', summary: 'CI 未通过' },
      batch_review: { high_count: 0, findings: [{ file: 'a.ts', severity: 'medium', title: '命名' }] },
    },
    created_at: created,
    updated_at: created,
  }
  check('CI 红记为告警', prCreateBlock(epic) === CI_NOT_GREEN)
  epic.artifacts.ci = { conclusion: 'green', summary: 'CI 通过' }
  check('只有中危不挡', prCreateBlock(epic) === '')
  epic.artifacts.batch_review = {
    high_count: 0,
    findings: [{ file: 'a.ts', severity: 'critical', title: '注入' }],
  }
  check('critical 记为告警', prCreateBlock(epic) === REVIEW_HIGH_RISK)
  epic.artifacts.batch_review = { high_count: 1, findings: [] }
  check('high_count 记为告警', prCreateBlock(epic) === REVIEW_HIGH_RISK)
  epic.artifacts.batch_review = {
    high_count: 0,
    findings: [{ file: 'a.ts', severity: '高危', title: '这是标题不是级别' }],
  }
  check('标题或中文级别不当高危', prCreateBlock(epic) === '')
  epic.artifacts.ci = { conclusion: 'absent', summary: '未取到 CI' }
  epic.artifacts.batch_review = undefined
  check('没有 CI 也没有审码时不挡', prCreateBlock(epic) === '')
  epic.artifacts.batch_review = { unavailable: true, high_count: 0, findings: [], summary: '审码不可用' }
  check('审码不可用记为告警', prCreateBlock(epic) === REVIEW_UNAVAILABLE)
  epic.artifacts.batch_review = undefined

  const run = blankRun('run-pr', epic.workspace, 'sess-pr', created)
  run.epic_id = epic.id
  epic.artifacts.ci = { conclusion: 'red', summary: 'CI 未通过' }
  const blocked = await runStep9({
    ctx: {} as never,
    cfg: configDefaults(),
    epic,
    run,
    signal: new AbortController().signal,
    log() {},
    save() {},
    guardDelivery: () => ({ ok: true, reason_code: '' }),
    note: () => {},
    live: () => {},
  })
  check(
    'CI 红不终止流水线',
    blocked.status === 'skipped' &&
      blocked.fatal !== true &&
      epic.artifacts.pr?.provider !== 'blocked' &&
      epic.artifacts.pr?.skipped === true,
  )

  const bodyEpic: Epic = {
    ...epic,
    id: 'epic-pr-body',
    prd: {
      rev: 1,
      what: '改一处',
      how: '改 a.txt',
      done: ['页面能打开'],
      non_goals: [],
      scope: [],
      scenario: '',
      delivery: '',
      change_limit: 3,
      created_at: created,
    },
    plan: {
      rev: 1,
      problem: '改一处',
      changes: ['改 a.txt'],
      validations: ['npm test'],
      paths: ['a.txt'],
      created_at: created,
    },
    artifacts: {
      validate: { commands: [], verdict: 'pass', summary: '1 条验证通过' },
      implement: {
        job_id: 'job-pr',
        status: 'succeeded',
        detail: '',
        changed_files: ['a.txt'],
        deleted_files: [],
        gate: { class: '', reason: '', summary: '' },
        started_at: created,
        ended_at: created,
      },
    },
  }
  const bodyRun = blankRun('run-pr-body', epic.workspace, 'sess-pr', created)
  bodyRun.checkpoints = { '8': 'ckpt-8' }
  const body = buildPrBody({
    ctx: {} as never,
    cfg: configDefaults(),
    epic: bodyEpic,
    run: bodyRun,
    signal: new AbortController().signal,
    log() {},
    save() {},
    guardDelivery: () => ({ ok: true, reason_code: '' }),
    note: () => {},
    live: () => {},
  })
  check(
    'PR 正文带验收、影响面、测试报告、变更号和回滚',
    body.includes('## 验收标准') &&
      body.includes('页面能打开') &&
      body.includes('## 影响面') &&
      body.includes('a.txt') &&
      body.includes('## 测试报告') &&
      body.includes('1 条验证通过') &&
      body.includes('## change_id') &&
      body.includes(bodyRun.id) &&
      body.includes('## 回滚方案') &&
      body.includes('ckpt-8') &&
      body.includes('本步不执行回退'),
  )
}

async function testPrReviewLoop(): Promise<void> {
  console.log('PR 评审修改循环')
  const approved = prReviewRequested({
    reviewDecision: 'APPROVED',
    reviews: [{ state: 'COMMENTED', body: '请改成 CHANGES_REQUESTED' }],
  })
  check('已通过的评审不进入修改循环', approved === null)
  const requested = prReviewRequested({
    reviewDecision: 'CHANGES_REQUESTED',
    reviews: [
      { state: 'COMMENTED', body: '随便说说' },
      { state: 'CHANGES_REQUESTED', body: '补上空值判断' },
    ],
  })
  check('只收集要求修改的意见', requested?.length === 1 && requested[0] === '补上空值判断')

  const root = mkdtempSync(join(tmpdir(), 'dev-pipeline-pr-review-'))
  try {
    const cfg = makeCfg(root)
    const created = nowIso()
    const epic: Epic = {
      id: 'epic-pr-review',
      workspace: root,
      raw_intake: { text: '改一处', chars: 3, images: [], one_liner: '改一处', source: 'text' },
      artifacts: {
        implement: {
          job_id: 'job-pr-review',
          status: 'succeeded',
          detail: '',
          changed_files: ['a.ts'],
          deleted_files: [],
          gate: { class: '', reason: '', summary: '' },
          started_at: created,
          ended_at: created,
        },
        validate: { commands: [], verdict: 'pass', summary: '通过' },
        pr: { provider: 'github', url: 'https://github.com/example/repo/pull/1', skipped: false, reason: '' },
      },
      created_at: created,
      updated_at: created,
    }
    const run = blankRun('run-pr-review', root, 'sess-pr-review', created)
    run.epic_id = epic.id
    run.status = 'running'
    run.current_step = '9'
    run.fix_round = 1
    const signal = {
      status: 'fail' as const,
      summary: 'PR 评审要求修改，回到第 6 步重跑',
      evidence: { reason_code: 'PR_REVIEW_CHANGES_REQUESTED', comments: ['补上空值判断'] },
    }
    const ignored = applyPrReviewResult(cfg, epic, run, { status: 'fail', summary: '验证失败' })
    check('其它失败不进入评审修改', ignored === 'none' && run.current_step === '9' && run.fix_round === 1)
    for (let round = 1; round <= 3; round += 1) {
      epic.artifacts.implement = {
        job_id: 'job-pr-review',
        status: 'succeeded',
        detail: '',
        changed_files: ['a.ts'],
        deleted_files: [],
        gate: { class: '', reason: '', summary: '' },
        started_at: created,
        ended_at: created,
      }
      epic.artifacts.validate = { commands: [], verdict: 'pass', summary: '通过' }
      const outcome = applyPrReviewResult(cfg, epic, run, signal)
      check(
        `第 ${round} 轮回到第 5 步`,
        outcome === 'rewind' &&
          String(run.current_step) === '5' &&
          run.pr_review_rounds === round &&
          run.fix_round === 1 &&
          run.status === 'running' &&
          !epic.artifacts.validate &&
          !epic.artifacts.implement &&
          epic.artifacts.implement_fix_mandate?.must_fix[0] === '补上空值判断' &&
          epic.artifacts.pr?.url === 'https://github.com/example/repo/pull/1',
      )
    }
    const stopped = applyPrReviewResult(cfg, epic, run, signal)
    const status = String(run.status)
    check(
      '超过 3 轮转工单',
      stopped === 'ticket' &&
        status === 'needs_human_review' &&
        run.ended_at === '' &&
        run.pr_review_rounds === 3 &&
        epic.artifacts.ticket?.reason_code === PR_REVIEW_ROUNDS_EXHAUSTED &&
        epic.artifacts.ticket.review_comments.includes('补上空值判断'),
    )
    const done = blankRun('run-pr-review-done', root, 'sess-pr-review', created)
    done.status = 'succeeded'
    done.ended_at = created
    const closed = applyPrReviewResult(cfg, epic, done, signal)
    check('已完成不被评审循环改写', closed === 'closed' && done.status === 'succeeded' && done.ended_at === created)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

async function testQuietCommitKeepsRecord(): Promise<void> {
  console.log('已有提交不被空跳过清掉')
  const root = mkdtempSync(join(tmpdir(), 'dev-pipeline-quiet-commit-'))
  try {
    const init = await runBinary('git', ['init', '-q'], { cwd: root })
    if (init.exit_code !== 0) {
      check('git 可用', false, init.stderr.slice(0, 200))
      return
    }
    await git(['config', 'user.email', 'test@example.com'], root)
    await git(['config', 'user.name', 'test'], root)
    writeFileSync(join(root, 'a.txt'), 'two\n')
    await git(['add', 'a.txt'], root)
    await git(['commit', '-q', '-m', 'change'], root)
    const head = await git(['rev-parse', 'HEAD'], root)
    const sha = head.stdout.trim()
    const created = nowIso()
    const epic: Epic = {
      id: 'epic-quiet',
      workspace: root,
      raw_intake: { text: '改一处', chars: 3, images: [], one_liner: '改一处', source: 'text' },
      artifacts: {
        scope_baseline: { git: false, paths: {}, created_at: created },
        implement: {
          job_id: 'job-quiet',
          status: 'succeeded',
          detail: '',
          changed_files: ['a.txt'],
          deleted_files: [],
          gate: { class: '', reason: '', summary: '' },
          started_at: created,
          ended_at: created,
        },
        validate: { commands: [], verdict: 'pass', summary: '通过' },
        commit: {
          sha,
          message: 'change',
          pushed: true,
          files: ['a.txt'],
          soft_skip: false,
          summary: '已提交',
        },
      },
      created_at: created,
      updated_at: created,
    }
    const result = await runStep8({
      ctx: {} as never,
      cfg: configDefaults(),
      epic,
      run: blankRun('run-quiet', root, 'sess-quiet', created),
      signal: new AbortController().signal,
      log() {},
      save() {},
      guardDelivery: () => ({ ok: true, reason_code: '' }),
    note: () => {},
    live: () => {},
    })
    check(
      '没有新差异时保留已推送的提交',
      result.status === 'skipped' && epic.artifacts.commit?.sha === sha && epic.artifacts.commit.pushed === true,
      `${result.status} ${epic.artifacts.commit?.sha || ''} pushed=${String(epic.artifacts.commit?.pushed)}`,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

async function testPushFailContinues(): Promise<void> {
  console.log('推送失败不卡流程')
  const root = mkdtempSync(join(tmpdir(), 'dev-pipeline-push-fail-'))
  try {
    const init = await runBinary('git', ['init', '-q'], { cwd: root })
    if (init.exit_code !== 0) {
      check('git 可用', false, init.stderr.slice(0, 200))
      return
    }
    await git(['config', 'user.email', 'test@example.com'], root)
    await git(['config', 'user.name', 'test'], root)
    writeFileSync(join(root, 'a.txt'), 'one\n')
    await git(['add', 'a.txt'], root)
    await git(['commit', '-q', '-m', 'init'], root)
    await git(['checkout', '-q', '-b', 'feature'], root)
    await git(['remote', 'add', 'origin', 'https://127.0.0.1:9/no-such-repo.git'], root)
    writeFileSync(join(root, 'a.txt'), 'two\n')
    const created = nowIso()
    const cfg = configDefaults()
    cfg.push = true
    cfg.validateCommands = ['git diff --check']
    const epic: Epic = {
      id: 'epic-push-fail',
      workspace: root,
      raw_intake: { text: '改一处', chars: 3, images: [], one_liner: '改一处', source: 'text' },
      artifacts: {
        scope_baseline: { git: false, paths: {}, created_at: created },
        implement: {
          job_id: 'job-push-fail',
          status: 'succeeded',
          detail: '',
          changed_files: ['a.txt'],
          deleted_files: [],
          gate: { class: 'ok', reason: 'applied', summary: '落盘' },
          started_at: created,
          ended_at: created,
        },
        validate: { commands: [{ command: 'git diff --check', exit_code: 0, timed_out: false, output: '' }], verdict: 'pass', summary: '通过' },
      },
      created_at: created,
      updated_at: created,
    }
    const run = blankRun('run-push-fail', root, 'sess-push', created)
    run.current_step = '8'
    run.status = 'running'
    const result = await runStep8({
      ctx: {} as never,
      cfg,
      epic,
      run,
      signal: new AbortController().signal,
      log() {},
      save() {},
      guardDelivery: () => ({ ok: true, reason_code: '' }),
      note() {},
      live() {},
    })
    check(
      '推送失败仍判通过并保留本地提交',
      result.status === 'pass' &&
        result.fatal !== true &&
        result.evidence?.push_failed === true &&
        result.evidence?.pushed === false &&
        Boolean(epic.artifacts.commit?.sha) &&
        epic.artifacts.commit?.pushed === false &&
        /推送失败/.test(result.summary) &&
        /已继续/.test(result.summary),
      `${result.status} ${result.summary} sha=${epic.artifacts.commit?.sha || ''}`,
    )

    const acceptRun = blankRun('run-accept-copy', root, 'sess-push', created)
    acceptRun.status = 'running'
    const step10 = acceptRun.steps.find((s) => s.step_id === '10')
    if (step10) step10.status = 'pass'
    for (const id of ['5', '6', '7', '8'] as const) {
      const step = acceptRun.steps.find((s) => s.step_id === id)
      if (step) step.status = 'pass'
    }
    acceptRun.checkpoints = { '5': 'c5', '6': 'c6', '7': 'c7', '8': 'c8' }
    const acceptEpic: Epic = {
      ...epic,
      id: 'epic-accept-copy',
      prd: { ...samplePrd(), done: ['验收一项'] },
      artifacts: { ...epic.artifacts },
    }
    const opened = openAcceptance(acceptEpic, acceptRun)
    const ui = buildPipelineUi(acceptRun, acceptEpic)
    check(
      '第 11 步文案标明自动化已完成仅人工验收',
      opened.ok &&
        /自动化已完成/.test(acceptRun.steps.find((s) => s.step_id === '11')?.summary || '') &&
        ui.hitl?.kind === 'acceptance' &&
        /自动化已完成/.test(ui.hitl.detail || ''),
      `summary=${acceptRun.steps.find((s) => s.step_id === '11')?.summary || ''} hitl=${ui.hitl?.detail || ''}`,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

async function testIntegrationMocks(): Promise<void> {
  console.log('集成：写码替身、git/gh 替身、失败注入、门恢复、回退对账')
  const coding = await new Promise<{
    base: string
    close: () => Promise<void>
    state: { protocol: number; forged: boolean; pendingRunId: string }
  }>((resolve, reject) => {
    const state = { protocol: 1, forged: false, pendingRunId: '' }
    const server = createServer((req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1')
      const send = (code: number, body: unknown) => {
        res.writeHead(code, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(body))
      }
      if (req.method === 'GET' && url.pathname === '/api/config') {
        send(200, { ok: true, protocol_version: state.protocol, cursor_key_configured: true })
        return
      }
      if (req.method === 'GET' && url.pathname === '/api/cursor-chat/pending-latest') {
        send(200, {
          ok: true,
          pending: { confirm_token: 'tok-recovered', job_id: 'job-recovered', status: 'running' },
        })
        return
      }
      if (req.method === 'POST' && url.pathname === '/api/cursor-chat/pending') {
        const chunks: Buffer[] = []
        req.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
        req.on('end', () => {
          try {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { pipeline_run_id?: string }
            state.pendingRunId = String(body.pipeline_run_id || '')
          } catch {
            state.pendingRunId = ''
          }
          send(200, { ok: true, confirm_token: 'tok-1', pending: { image_count: 0 } })
        })
        return
      }
      if (req.method === 'GET' && url.pathname === '/api/cursor-chat/jobs/job-1') {
        if (state.forged) {
          send(200, { ok: true, job: { foo: 1 } })
          return
        }
        send(200, {
          ok: true,
          job: {
            id: 'job-1',
            status: 'succeeded',
            changed_files: ['a.ts'],
            deleted_files: [],
            pipeline_run_id: 'run-int',
          },
        })
        return
      }
      send(404, { ok: false, detail: '未知路径' })
    })
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo
      resolve({
        base: `http://127.0.0.1:${addr.port}`,
        state,
        close: () =>
          new Promise((done) => {
            server.close(() => done())
          }),
      })
    })
    server.on('error', reject)
  })

  try {
    const ready = await probe(coding.base)
    const created = await createPending(coding.base, {
      workspace: 'D:/tmp/integration',
      requirement: '改一处',
      runId: 'run-int',
      epicId: 'epic-int',
      stepId: '5',
    })
    const job = await getJob(coding.base, 'job-1', undefined, 'run-int')
    check(
      '写码替身返回正常终态',
      ready.ok === true &&
        ready.protocol_version === 1 &&
        created.confirm_token === 'tok-1' &&
        coding.state.pendingRunId === 'run-int' &&
        job.status === 'succeeded' &&
        job.changed_files?.[0] === 'a.ts',
    )
    coding.state.forged = true
    let forged = false
    try {
      await getJob(coding.base, 'job-1')
    } catch (err) {
      forged = err instanceof CursorHttpError && err.schema === true && err.network === false
    }
    check('写码替身伪造响应被拒绝', forged)
    coding.state.protocol = 2
    const mismatch = await probe(coding.base)
    check('写码替身版本不匹配', mismatch.ok === false && mismatch.version_mismatch === true)
    const recovered = await latestPending(coding.base, {
      workspace: 'D:/tmp/integration',
      requirement: '改一处',
    })
    check(
      '确认响应丢失后能找回任务',
      recovered?.job_id === 'job-recovered' && recovered.confirm_token === 'tok-recovered',
    )
  } finally {
    await coding.close()
  }
  const down = await probe(coding.base)
  check('写码替身关闭后视为网络断连', down.ok === false && down.detail.includes('不可达'))

  const repo = mkdtempSync(join(tmpdir(), 'dev-pipeline-int-git-'))
  const bin = mkdtempSync(join(tmpdir(), 'dev-pipeline-int-bin-'))
  const ghLog = join(bin, 'gh.log')
  const whereGit = spawnSync('where', ['git'], { encoding: 'utf8', windowsHide: true })
  const realGit = String(whereGit.stdout || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.toLowerCase().endsWith('git.exe') || line.toLowerCase().endsWith('git'))
  try {
    if (!realGit) {
      check('本机有 git', false, 'where git 没有结果')
    } else {
      const shimCs = (role: 'git' | 'gh') => [
        'using System;',
        'using System.Diagnostics;',
        'using System.IO;',
        'using System.Text;',
        'public class Program {',
        '  public static int Main(string[] args) {',
        `    string role = "${role}";`,
        '    string log = Environment.GetEnvironmentVariable("MOCK_LOG");',
        '    if (!string.IsNullOrEmpty(log)) {',
        '      var line = new StringBuilder();',
        '      line.Append(role);',
        '      for (int i = 0; i < args.Length; i++) { line.Append(\' \'); line.Append(args[i]); }',
        '      line.Append(\'\\n\');',
        '      File.AppendAllText(log, line.ToString());',
        '    }',
        '    if (role == "git" && args.Length > 0 && args[0] == "push") {',
        '      Console.Error.WriteLine("push rejected");',
        '      return 1;',
        '    }',
        '    if (role == "gh") {',
        '      string mode = Environment.GetEnvironmentVariable("GH_MOCK_MODE");',
        '      if (mode == null) mode = "";',
        '      if (mode == "red" && args.Length >= 1 && args[0] == "run") {',
        '        Console.WriteLine("[{\\"conclusion\\":\\"failure\\",\\"status\\":\\"completed\\"}]");',
        '        return 0;',
        '      }',
        '      if (mode == "create-fail") {',
        '        if (args.Length >= 1 && args[0] == "run") { Console.WriteLine("[]"); return 0; }',
        '        if (args.Length >= 2 && args[0] == "pr" && args[1] == "list") { Console.WriteLine("[]"); return 0; }',
        '        if (args.Length >= 2 && args[0] == "pr" && args[1] == "create") {',
        '          Console.Error.WriteLine("gh auth login");',
        '          return 1;',
        '        }',
        '      }',
        '      if (args.Length >= 2 && args[0] == "pr" && args[1] == "list") {',
        '        Console.WriteLine("[{\\"url\\":\\"https://github.com/example/repo/pull/9\\",\\"number\\":9}]");',
        '        return 0;',
        '      }',
        '      if (args.Length >= 2 && args[0] == "pr" && args[1] == "view") {',
        '        Console.WriteLine("{\\"reviewDecision\\":\\"APPROVED\\",\\"reviews\\":[]}");',
        '        return 0;',
        '      }',
        '      Console.Error.WriteLine("gh mock refused");',
        '      return 1;',
        '    }',
        '    string real = Environment.GetEnvironmentVariable("REAL_GIT");',
        '    if (string.IsNullOrEmpty(real)) { Console.Error.WriteLine("REAL_GIT missing"); return 1; }',
        '    var psi = new ProcessStartInfo();',
        '    psi.FileName = real;',
        '    psi.UseShellExecute = false;',
        '    psi.RedirectStandardOutput = true;',
        '    psi.RedirectStandardError = true;',
        '    psi.CreateNoWindow = true;',
        '    psi.WorkingDirectory = Directory.GetCurrentDirectory();',
        '    psi.Arguments = string.Join(" ", args);',
        '    Process child = Process.Start(psi);',
        '    if (child == null) return 1;',
        '    string stdout = child.StandardOutput.ReadToEnd();',
        '    string stderr = child.StandardError.ReadToEnd();',
        '    child.WaitForExit();',
        '    Console.Out.Write(stdout);',
        '    Console.Error.Write(stderr);',
        '    return child.ExitCode;',
        '  }',
        '}',
        '',
      ].join('\n')
      const csc = [
        'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe',
        'C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe',
      ].find((file) => existsSync(file)) || ''
      const compileShim = (role: 'git' | 'gh') => {
        const src = join(bin, `${role}-shim.cs`)
        const exe = join(bin, `${role}.exe`)
        writeFileSync(src, shimCs(role))
        if (!csc) return '没有 csc.exe'
        const compiled = spawnSync(csc, ['/nologo', '/t:exe', `/out:${exe}`, src], {
          encoding: 'utf8',
          windowsHide: true,
        })
        if (compiled.status !== 0 || !existsSync(exe)) {
          return `${compiled.stdout || ''} ${compiled.stderr || ''}`.trim().slice(0, 300)
        }
        return ''
      }
      const gitShimErr = compileShim('git')
      const ghShimErr = compileShim('gh')
      if (gitShimErr || ghShimErr) {
        check('能编译 git/gh 替身', false, gitShimErr || ghShimErr)
      }
      const init = await runBinary(realGit, ['init', '-q'], { cwd: repo })
      check('集成仓库可初始化', init.exit_code === 0, init.stderr.slice(0, 200))
      await runBinary(realGit, ['config', 'user.email', 'test@example.com'], { cwd: repo })
      await runBinary(realGit, ['config', 'user.name', 'test'], { cwd: repo })
      writeFileSync(join(repo, 'a.txt'), 'one\n')
      writeFileSync(join(repo, 'b.txt'), 'one\n')
      await runBinary(realGit, ['add', 'a.txt', 'b.txt'], { cwd: repo })
      await runBinary(realGit, ['commit', '-q', '-m', 'init'], { cwd: repo })
      writeFileSync(join(repo, 'a.txt'), 'two\n')
      writeFileSync(join(repo, 'b.txt'), 'two\n')
      const scoped = await git(['commit', '--only', '-m', 'only-a', '--', 'a.txt'], repo)
      const names = await runBinary(realGit, ['show', '--name-only', '--pretty=format:', 'HEAD'], { cwd: repo })
      const listed = names.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
      check(
        'commit --only 只提交点名文件',
        scoped.exit_code === 0 && listed.includes('a.txt') && !listed.includes('b.txt'),
        listed.join(','),
      )

      const prevPath = process.env.PATH
      process.env.PATH = `${bin}${delimiter}${prevPath || ''}`
      process.env.Path = process.env.PATH
      process.env.GH_MOCK_MODE = 'red'
      process.env.MOCK_LOG = ghLog
      process.env.REAL_GIT = realGit
      setBatchReviewRunnerForTest(async () => ({
        unavailable: false,
        high_count: 0,
        findings: [],
        summary: '集成替身审码通过',
      }))
      try {
        const pushed = await git(['push', '-u', 'origin', 'feature'], repo)
        const pushLog = existsSync(ghLog) ? readFileSync(ghLog, 'utf8') : ''
        check(
          '替身 git 让 push 失败',
          pushed.exit_code !== 0 && pushed.stderr.includes('push rejected'),
          `exit=${pushed.exit_code} log=${pushLog.slice(0, 200)} err=${pushed.stderr.slice(0, 160)}`,
        )

        await runBinary(realGit, ['checkout', '-q', '-b', 'feature'], { cwd: repo })
        await runBinary(realGit, ['remote', 'add', 'origin', 'https://github.com/example/repo.git'], { cwd: repo })
        const head = await runBinary(realGit, ['rev-parse', 'HEAD'], { cwd: repo })
        const createdAt = nowIso()
        const epic: Epic = {
          id: 'epic-int-pr',
          workspace: repo,
          raw_intake: { text: '改一处', chars: 3, images: [], one_liner: '改一处', source: 'text' },
          artifacts: {
            commit: {
              sha: head.stdout.trim(),
              message: 'only-a',
              pushed: true,
              files: ['a.txt'],
              soft_skip: false,
              summary: '已提交',
            },
          },
          created_at: createdAt,
          updated_at: createdAt,
        }
        const run = blankRun('run-int-pr', repo, 'sess-int', createdAt)
        run.epic_id = epic.id
        run.status = 'running'
        const red = await runStep9({
          ctx: {} as never,
          cfg: configDefaults(),
          epic,
          run,
          signal: new AbortController().signal,
          log() {},
          save() {},
          guardDelivery: () => ({ ok: true, reason_code: '' }),
    note: () => {},
    live: () => {},
        })
        const redLog = existsSync(ghLog) ? readFileSync(ghLog, 'utf8') : ''
        check(
          'CI 红只告警，已有 PR 照常认下',
          red.status === 'pass' &&
            red.fatal !== true &&
            red.evidence?.reason_code === 'CI_NOT_GREEN' &&
            epic.artifacts.pr?.url === 'https://github.com/example/repo/pull/9' &&
            redLog.includes('run') &&
            redLog.includes('list') &&
            !redLog.includes('create'),
          `status=${red.status} code=${String(red.evidence?.reason_code || '')} log=${redLog.slice(0, 180)}`,
        )

        writeFileSync(ghLog, '')
        delete process.env.GH_MOCK_MODE
        epic.artifacts.ci = { conclusion: 'green', summary: 'CI 通过' }
        const exists = await runStep9({
          ctx: {} as never,
          cfg: configDefaults(),
          epic,
          run,
          signal: new AbortController().signal,
          log() {},
          save() {},
          guardDelivery: () => ({ ok: true, reason_code: '' }),
    note: () => {},
    live: () => {},
        })
        const existLog = readFileSync(ghLog, 'utf8')
        check(
          'PR 已存在时不重复创建',
          exists.status === 'pass' &&
            epic.artifacts.pr?.url === 'https://github.com/example/repo/pull/9' &&
            existLog.includes('pr') &&
            existLog.includes('list') &&
            !existLog.includes('create'),
          `status=${exists.status} url=${epic.artifacts.pr?.url || ''} summary=${exists.summary} log=${existLog.slice(0, 180)}`,
        )

        writeFileSync(ghLog, '')
        process.env.GH_MOCK_MODE = 'create-fail'
        setBatchReviewRunnerForTest(async () => ({
          unavailable: false,
          high_count: 1,
          findings: [{
            file: 'backend/app/schemas.py',
            line: 40,
            severity: 'high',
            title: '登录归一化自动填充默认账号',
            description: '归一化时写入了默认账号',
            fix_suggestion: '去掉默认账号填充',
          }],
          summary: '有一条高危',
        }))
        const warnedEpic: Epic = {
          ...epic,
          id: 'epic-int-pr-warn',
          artifacts: {
            commit: epic.artifacts.commit,
          },
        }
        const strictPrCfg = configDefaults()
        strictPrCfg.flowFirst = false
        const warned = await runStep9({
          ctx: {} as never,
          cfg: strictPrCfg,
          epic: warnedEpic,
          run,
          signal: new AbortController().signal,
          log() {},
          save() {},
          guardDelivery: () => ({ ok: true, reason_code: '' }),
          note: () => {},
          live: () => {},
        })
        const warnLog = readFileSync(ghLog, 'utf8')
        check(
          '审码高危不进入开 PR，带回写码',
          warned.status === 'fail' &&
            warned.fatal !== true &&
            warned.evidence?.reason_code === 'REVIEW_HIGH_RISK' &&
            String(warned.detail || '').includes('schemas.py:40') &&
            String(warned.detail || '').includes('默认账号') &&
            String(warned.detail || '').includes('改法：去掉默认账号填充') &&
            !warnLog.includes('create'),
          `status=${warned.status} code=${String(warned.evidence?.reason_code || '')} detail=${String(warned.detail || '').slice(0, 180)} log=${warnLog.slice(0, 180)}`,
        )
      } finally {
        setBatchReviewRunnerForTest(null)
        process.env.PATH = prevPath
        process.env.Path = prevPath
        delete process.env.GH_MOCK_MODE
        delete process.env.MOCK_LOG
        delete process.env.REAL_GIT
      }
    }
  } finally {
    rmSync(repo, { recursive: true, force: true })
    rmSync(bin, { recursive: true, force: true })
  }

  const failRoot = mkdtempSync(join(tmpdir(), 'dev-pipeline-int-fail-'))
  try {
    const cfg = configDefaults()
    cfg.validateCommands = ['exit /b 1']
    const createdAt = nowIso()
    const epic: Epic = {
      id: 'epic-int-fail',
      workspace: failRoot,
      raw_intake: { text: '改一处', chars: 3, images: [], one_liner: '改一处', source: 'text' },
      plan: {
        rev: 1,
        problem: '改一处',
        changes: ['改一处'],
        validations: [],
        paths: [],
        created_at: createdAt,
      },
      artifacts: {},
      created_at: createdAt,
      updated_at: createdAt,
    }
    const failed = await runStep6({
      ctx: {} as never,
      cfg,
      epic,
      run: blankRun('run-int-fail', failRoot, 'sess-int', createdAt),
      signal: new AbortController().signal,
      log() {},
      save() {},
      guardDelivery: () => ({ ok: true, reason_code: '' }),
    note: () => {},
    live: () => {},
    })
    check(
      '失败命令注入后验证不通过',
      failed.status === 'fail' && epic.artifacts.validate?.verdict === 'fail',
      `${failed.status} ${epic.artifacts.validate?.verdict || ''} ${failed.summary}`,
    )
  } finally {
    rmSync(failRoot, { recursive: true, force: true })
  }

  const gateRoot = mkdtempSync(join(tmpdir(), 'dev-pipeline-int-gate-'))
  try {
    const cfg = makeCfg(gateRoot)
    const gate = sampleRun('4')
    gate.id = 'run-int-gate'
    gate.workspace = gateRoot
    gate.status = 'waiting_gate'
    gate.current_step = '5'
    gate.pending_gate = {
      gate_id: 'G2',
      step_id: '4',
      artifact_hash: 'abc',
      risk_level: 'L2',
      mode: 'hitl',
      at: '2026-11-30T00:00:00.000Z',
      nonce: 'n-int',
      secret: 's-int',
      expires_at: new Date(Date.now() + 60_000).toISOString(),
      used: false,
      token: 'keep-int',
    }
    saveRun(cfg, gate)
    const paused = recoverOrphanedRuns(cfg)
    const restored = loadRun(cfg, gate.id)
    check(
      '集成里门禁挂起能恢复且不放行',
      paused === 0 && restored?.status === 'waiting_gate' && restored.pending_gate?.token === 'keep-int',
    )
  } finally {
    rmSync(gateRoot, { recursive: true, force: true })
  }

  const rollRoot = mkdtempSync(join(tmpdir(), 'dev-pipeline-int-roll-'))
  const rollData = mkdtempSync(join(tmpdir(), 'dev-pipeline-int-rolldata-'))
  try {
    const rollInit = await runBinary('git', ['init', '-q'], { cwd: rollRoot })
    if (rollInit.exit_code !== 0) {
      check('回退对账需要 git', false, rollInit.stderr.slice(0, 200))
      return
    }
    writeFileSync(join(rollRoot, 'keep.txt'), 'keep\n')
    writeFileSync(join(rollRoot, 'f.txt'), 'before\n')
    const baseline = await snapshotScope(rollRoot)
    const saved = await saveCheckpointBlobs(rollData, 'cp-int', rollRoot, baseline)
    writeFileSync(join(rollRoot, 'f.txt'), 'after\n')
    writeFileSync(join(rollRoot, 'extra.txt'), 'new\n')
    const report = await restoreScope(rollRoot, baseline, { dataRoot: rollData, checkpointId: 'cp-int' })
    check(
      '回退后内容与检查点指纹一致',
      saved >= 1 &&
        report.mismatched.length === 0 &&
        readFileSync(join(rollRoot, 'f.txt'), 'utf8') === 'before\n' &&
        readFileSync(join(rollRoot, 'keep.txt'), 'utf8') === 'keep\n' &&
        !existsSync(join(rollRoot, 'extra.txt')),
    )
  } finally {
    rmSync(rollRoot, { recursive: true, force: true })
    rmSync(rollData, { recursive: true, force: true })
  }
}

async function main(): Promise<void> {
  testComposerSwitch()
  await testComposerSwitchHttp()
  testComposerSwitchPausesRun()
  testCommands()
  testDeployPolicy()
  testRegistry()
  testSecrets()
  testScopeSanitize()
  testValidationAllowlist()
  testRedact()
  testImages()
  testStore()
  testAuditChain()
  testLockAndResolve()
  testRecoverLeavesLiveOwner()
  testProtocol()
  await testWritePhase()
  await testDeployEnvIsolation()
  await testWorkspace()
  await testScopeBaseline()
  await testCheckpointRestore()
  await testJointRollback()
  await testFuse()
  await testReviewFixes()
  await testHumanTicket()
  await testDataPolicy()
  await testEmptyValidationBlocksCommit()
  await testGatewayFallback()
  await testHighRiskRewind()
  await testWriteCodeFailStaysOnStep5()
  await testReviewModelUnavailable()
  await testPrGateBeforeCreate()
  await testPrReviewLoop()
  await testQuietCommitKeepsRecord()
  await testPushFailContinues()
  await testIntegrationMocks()
  testGates()
  testApproval()
  testAcceptance()
  testSuspendResume()
  await testReviewCard()
  testCursorTerminal()
  testMetricsAndQuota()
  testTimelineUi()
  testStartGate()
  await testControlledL1()
  if (failed > 0) {
    console.error(`\n自检失败：${failed} 项`)
    process.exit(1)
  }
  console.log('\n自检通过')
}

function testStartGate(): void {
  console.log('启动接管判定')
  const item = (id: string, status: string, active = false): StartGateItem => ({ id, status, active })
  const take = decideStartGate([item('run-old', 'needs_human_review')], '删除停机报表', false)
  check(
    '新需求自动接管待人工旧任务',
    take.action === 'fresh' && take.replaced.length === 1 && take.replaced[0] === 'run-old',
  )
  const paused = decideStartGate([item('run-p', 'paused')], '新增一个导出按钮', false)
  check('新需求接管暂停旧任务', paused.action === 'fresh' && paused.replaced[0] === 'run-p')
  const same = decideStartGate([item('run-p', 'paused')], '删除停机报表', false)
  check('重复同一句需求也按新需求接管', same.action === 'fresh' && same.replaced[0] === 'run-p')
  const running = decideStartGate([item('run-r', 'running', true)], '删除停机报表', false)
  check(
    '执行中的任务需要 restart 才放弃',
    running.action === 'blocked' && running.runId === 'run-r',
  )
  const cont = decideStartGate([item('run-p', 'paused')], '继续', false)
  check('「继续」不重开而是指向 advance', cont.action === 'blocked' && cont.runId === 'run-p')
  const contEn = decideStartGate([item('run-p', 'paused')], 'continue', false)
  check('英文 continue 同样拦下', contEn.action === 'blocked')
  const frozen = decideStartGate([item('run-f', 'frozen')], '删除停机报表', false)
  check('只剩冻结任务时不拦新需求也不动它', frozen.action === 'fresh' && frozen.replaced.length === 0)
  const mixed = decideStartGate(
    [item('run-f', 'frozen'), item('run-p', 'paused'), item('run-w', 'waiting_hitl')],
    '删除停机报表',
    false,
  )
  check(
    '冻结任务保留、其余旧任务全部接管',
    mixed.action === 'fresh' &&
      mixed.replaced.length === 2 &&
      mixed.replaced.includes('run-p') &&
      mixed.replaced.includes('run-w'),
  )
  const forced = decideStartGate([item('run-r', 'running', true), item('run-f', 'frozen')], '删除停机报表', true)
  check(
    'restart 放弃执行中任务但不碰冻结',
    forced.action === 'fresh' &&
      forced.replaced.length === 1 &&
      forced.replaced[0] === 'run-r',
  )
  const blank = decideStartGate([], '任意需求', false)
  check('没有旧任务时直接开跑', blank.action === 'fresh' && blank.replaced.length === 0)
}

function testTimelineUi(): void {
  console.log('时间轴结构化状态')
  const epic = sampleEpic(samplePrd(), samplePlan(['src/a.ts']))
  const run = sampleRun('5')
  run.id = 'run-20261202-timeline'
  run.status = 'waiting_gate'
  run.pending_gate = {
    gate_id: 'G4',
    step_id: '5',
    artifact_hash: 'abc12345hash',
    risk_level: 'L2',
    mode: 'hitl',
    at: nowIso(),
    token: 'tok-timeline',
    phase: 'after',
  }
  run.steps.find((step) => step.step_id === '4')!.status = 'pass'
  run.steps.find((step) => step.step_id === '4')!.summary = '计划已冻结'
  const ui = buildPipelineUi(run, epic)
  check(
    '时间轴含步骤与门禁弹层',
    ui.v === 1 &&
      ui.run_id === run.id &&
      ui.steps.length === 11 &&
      ui.done_count >= 2 &&
      ui.hitl.kind === 'gate' &&
      ui.hitl.gate_id === 'G4' &&
      ui.hitl.token === 'tok-timeline',
  )
  check(
    '时间轴步骤含 Agent 轨旁白与工具块',
    ui.steps.every((step) => !!step.thought && !!step.action && !!step.action_kind) &&
      ui.steps.find((step) => step.step_id === '4')?.thought === '计划已冻结',
  )
  check('时间轴 HITL 含 reason_code 字段', typeof ui.hitl.reason_code === 'string')
  check(
    '整段耗时从起点算到指定时刻',
    formatElapsed('2026-12-02T00:00:00.000Z', Date.parse('2026-12-02T00:01:05.000Z')) === '01:05' &&
      ui.started_at === run.started_at,
  )
  check(
    '时间轴 11 大步均含 work 数组',
    ui.steps.length === 11 && ui.steps.every((step) => Array.isArray(step.work)),
  )
  check(
    '从状态文案可抠 run_id',
    extractRunIdFromText(`任务：${run.id}\n状态：waiting_gate`) === run.id,
  )
  run.events = [
    { ts: '2026-12-02T00:00:01.000Z', step_id: '5', kind: 'log', message: '写码 running · 已用 00:08 · 改动 0、删除 0' },
    { ts: '2026-12-02T00:00:16.000Z', step_id: '5', kind: 'log', message: '写码 running · 已用 00:16 · 改动 0、删除 0' },
    { ts: '2026-12-02T00:00:31.000Z', step_id: '5', kind: 'log', message: '写码 running · 已用 00:31 · 改动 0、删除 0' },
    { ts: '2026-12-02T00:00:40.000Z', step_id: '5', kind: 'log', message: '写码 running · 已用 00:40 · 改动 2、删除 1' },
  ]
  const deduped = buildPipelineUi(run, epic)
  const liveWork = deduped.steps.find((step) => step.step_id === '5')?.work || []
  check(
    '重复进度只留最新一条',
    liveWork.length === 2 && String(liveWork[1]?.message || '').includes('已用 00:40'),
  )
}

function testMetricsAndQuota(): void {
  console.log('指标与配额桥')
  const root = mkdtempSync(join(tmpdir(), 'dev-pipeline-metrics-'))
  const home = mkdtempSync(join(tmpdir(), 'dev-pipeline-quota-home-'))
  try {
    appendMetric(root, {
      name: 'acceptance_first_pass',
      value: 1,
      run_id: 'run-a',
      epic_id: 'epic-a',
    })
    appendMetric(root, {
      name: 'acceptance_reject',
      value: 1,
      run_id: 'run-b',
      epic_id: 'epic-b',
    })
    appendMetric(root, {
      name: 'gate_wait_minutes',
      value: 150,
      run_id: 'run-c',
      epic_id: 'epic-c',
    })
    appendMetric(root, {
      name: 'policy_denied',
      value: 1,
      run_id: 'run-d',
      epic_id: 'epic-d',
      reason_code: 'POLICY_WRITE_PHASE_FORBIDDEN',
    })
    const summary = summarizeMetrics(readMetrics(root))
    const text = formatMetricsSummary(summary)
    check(
      '指标汇总含首次通过率与告警',
      summary.acceptance_first_pass_rate === 0.5 &&
        summary.policy_denied === 1 &&
        summary.alerts.some((item) => item.includes('GATE_WAIT_OVER_120M')) &&
        text.includes('首次验收通过率'),
    )

    const row = buildCursorQuotaRow({
      jobId: 'job-1',
      runId: 'run-q',
      promptTokens: 10,
      completionTokens: 5,
      totalTokens: 15,
    })
    check(
      '有 token 才生成配额行',
      Boolean(row && row.source === 'cursor' && row.total_tokens === 15 && row.pipeline_run_id === 'run-q'),
    )
    check('无 token 不生成配额行', buildCursorQuotaRow({ jobId: 'job-2', runId: 'run-q' }) === null)
    const written = appendCursorQuotaRow(
      {
        jobId: 'job-1',
        runId: 'run-q',
        promptTokens: 3,
        completionTokens: 2,
      },
      home,
    )
    check('配额行写入本机账本路径', written.ok && !written.skipped && existsSync(written.path))
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(home, { recursive: true, force: true })
  }
}

async function testControlledL1(): Promise<void> {
  console.log('受控 L1 主路径')
  const root = mkdtempSync(join(tmpdir(), 'dev-pipeline-l1-'))
  const dataRoot = mkdtempSync(join(tmpdir(), 'dev-pipeline-l1data-'))
  try {
    const init = await runBinary('git', ['init', '-q'], { cwd: root })
    if (init.exit_code !== 0) {
      check('受控 L1 需要 git', false, init.stderr.slice(0, 200))
      return
    }
    await git(['config', 'user.email', 'test@example.com'], root)
    await git(['config', 'user.name', 'test'], root)
    await git(['config', 'core.autocrlf', 'false'], root)
    mkdirSync(join(root, 'src'), { recursive: true })
    writeFileSync(join(root, 'src', 'a.ts'), 'export const a = 1\n')
    await git(['add', 'src/a.ts'], root)
    await git(['commit', '-q', '-m', 'base'], root)

    const cfg = makeCfg(dataRoot)
    cfg.autoRun = true
    cfg.validateCommands = []
    writeFileSync(
      join(root, 'do-rollback.js'),
      "require('fs').writeFileSync('rollback.marker', 'rolled\\n')\n",
    )
    cfg.deploy.rollbackCommand = 'node do-rollback.js'

    const epic = sampleEpic(samplePrd(), samplePlan(['src/a.ts']))
    epic.id = 'epic-l1'
    epic.workspace = root
    epic.artifacts.implement = {
      job_id: 'job-l1',
      status: 'succeeded',
      detail: 'ok',
      changed_files: ['src/a.ts'],
      deleted_files: [],
      gate: { class: '', reason: '', summary: '' },
      usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18, model: 'cursor' },
      started_at: nowIso(),
      ended_at: nowIso(),
    }
    epic.artifacts.validate = { commands: [], verdict: 'exempt', summary: '豁免' }
    epic.artifacts.review = {
      verdict: 'pass',
      summary: 'ok',
      blockers: [],
      warnings: [],
      diff_bytes: 0,
    }
    epic.artifacts.commit = {
      sha: (await git(['rev-parse', 'HEAD'], root)).stdout.trim(),
      message: 'base',
      pushed: false,
      files: ['src/a.ts'],
      soft_skip: true,
      summary: '已有提交',
    }
    epic.artifacts.pr = { provider: 'skip', url: '', skipped: true, reason: 'skip' }
    epic.artifacts.deploy = {
      attempts: 1,
      command: 'node -e 1',
      exit_code: 0,
      health_ok: null,
      status: 'pass',
      summary: '已部署',
      snapshot_id: '',
    }

    const run = sampleRun('5')
    run.id = 'run-l1'
    run.epic_id = epic.id
    run.workspace = root
    run.status = 'running'

    const g3 = applyGateBeforeStep(cfg, epic, run, '5')
    const g1 = applyGateAfterStep(cfg, epic, sampleRun('2'), '2')
    const g2 = applyGateAfterStep(cfg, epic, sampleRun('4'), '4')
    const g4 = applyGateAfterStep(cfg, epic, run, '5')
    const g5 = applyGateAfterStep(cfg, epic, sampleRun('7'), '7')
    const g6 = applyGateAfterStep(cfg, epic, sampleRun('9'), '9')
    check(
      'L1 主路径门禁全自动',
      g3.effect === 'continue' &&
        g3.gate_id === 'G3' &&
        g1.effect === 'continue' &&
        g2.effect === 'continue' &&
        g4.effect === 'continue' &&
        g4.gate_id === 'G4' &&
        g5.effect === 'continue' &&
        g6.effect === 'continue' &&
        epic.artifacts.implement?.changed_files.length === 1,
    )

    const captured = await captureStepCheckpoint(dataRoot, root, run, '6', ['src/a.ts'])
    epic.artifacts.deploy.snapshot_id = captured?.checkpoint_id || 'snap-l1'
    writeFileSync(join(root, 'src', 'a.ts'), 'export const a = 2\n')
    run.status = 'waiting_acceptance'
    run.current_step = '11'
    run.checkpoints = { ...(run.checkpoints || {}), '6': captured?.checkpoint_id || '' }
    epic.artifacts.acceptance = {
      run_id: run.id,
      requirements_hash: 'x',
      ac_items: [{ id: 'ac-1', text: 'ok', checked: false, checked_by: '', at: '' }],
      hard_gates: {
        spec_unchanged: true,
        validate_all_green: true,
        review_no_blocker: true,
        ci_green: true,
        checkpoint_chain_complete: true,
      },
      verdict: 'pending',
      accepted_by: '',
      accepted_at: '',
    }
    const rolled = await rollbackToCheckpoint(cfg, epic, run, '6')
    const quota = appendCursorQuotaRow({
      jobId: epic.artifacts.implement.job_id,
      runId: run.id,
      promptTokens: epic.artifacts.implement.usage?.prompt_tokens,
      completionTokens: epic.artifacts.implement.usage?.completion_tokens,
      totalTokens: epic.artifacts.implement.usage?.total_tokens,
      model: epic.artifacts.implement.usage?.model,
    })
    check(
      'L1 回切执行且配额可记账',
      rolled.ok === true &&
        readFileSync(join(root, 'src', 'a.ts'), 'utf8') === 'export const a = 1\n' &&
        epic.artifacts.deploy?.rollback_exit_code === 0 &&
        epic.artifacts.deploy?.status === 'skipped' &&
        quota.ok &&
        !quota.skipped,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(dataRoot, { recursive: true, force: true })
  }
}

void main()
