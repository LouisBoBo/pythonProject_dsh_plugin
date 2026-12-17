import { createHash } from 'node:crypto'
import { allowMockDelivery, loadConfig } from '../config.js'
import { clampAssistantText, mergeAssistantDelta } from '../assistantText.js'
import { buildPrompt, runCursorLocal, type CursorRunEvent } from '../cursor/runner.js'
import { buildLiveEditSnippet, shouldAttachEditSnippet } from '../editSnippet.js'
import { nudgeAfterSync } from '../viteNudge.js'
import { readBackendPortFromViteProxy, settleBackendRestartAfterSync } from '../backendRestart.js'
import { portOpen, readFrontendDevPort, runServiceCheck, type ServiceCheck } from '../serviceEnsure.js'
import { launchNeedsSdkRepair, planProjectServices, startRequestedServices } from '../opsRestart.js'
import {
  buildOpsPrompt,
  classifyOpsTerminal,
  classifyWork,
  codingParentLink,
  isEmptyDataDiagnosisRequirement,
  isInventoryOnlyRequirement,
  opsPortExpectation,
  opsRunningStatus,
  opsWantsRunningService,
} from '../workKind.js'
import { looksLikeEmptyDataComplaint } from '../completionAudit.js'
import { appendEvent, forceCancelJob, listJobs, loadJob, patchJob, setStatus } from '../jobs.js'
import { compactParentHandoff } from '../sessionMemory.js'
import {
  opsEvidenceProblem,
  transcriptDeployedRuntimePlugins,
  transcriptMutatedProject,
} from '../transcript.js'
import {
  isLocalDbRel,
  isSensitiveRel,
  normalizeRel,
  normalizeWriteScope,
  partitionChangedPaths,
  pathInScope,
} from '../pathScope.js'
import {
  criticalDeferredFiles,
  expandWriteScopeWithCompanions,
  isIdlePendingReview,
  selectCompanionPromotions,
  buildImpactHintForChangedFiles,
} from '../scopeCompanions.js'
import {
  coerceWriteScopeSource,
  resolveEffectiveWriteScope,
  selectAutoScopePromotions,
  type WriteScopeSource,
} from '../autoWriteScope.js'
import {
  detectProject,
  describeProject,
  type ProjectStack,
} from '../detect.js'
import {
  isVerifyTimeout,
  verifyInSandbox,
  buildVerifyHints,
  shouldSkipVerify,
  decideLightVerify,
  type VerifyResult,
} from '../verify.js'
import { runQualityGate, type QualityReport } from '../qualityGate.js'
import {
  loadPreferences,
  rememberModel,
  rememberProjectStack,
  formatPrefsForPrompt,
  recordFailures,
} from '../preferences.js'
import { finishAudit, probeLiveAudit } from '../completionAudit.js'
import {
  auditBlocksDelivery,
  auditNeedsRepair,
  buildAuditRepairPrompt,
  fixableAuditFailures,
  runDeliveryAudit,
  type DeliveryAuditResult,
} from '../deliveryAudit.js'
import {
  buildEmptyRunRepairPrompt,
  diagnoseEmptyCodeRun,
  formatEmptyRunDetail,
  type EmptyRunDiagnosis,
} from '../emptyRun.js'
import { formatUnknownError } from '../formatError.js'
import { verifyPageSizeContractOnTarget } from '../paramContractVerify.js'
import { verifySchemaDriftOnTarget } from '../schemaDriftVerify.js'
import { verifyApiMountedOnTarget } from '../apiVerify.js'
import {
  applyDeletesToTarget,
  deliveredDeleteRels,
  diffSnapshots,
  filterMeaningfulRels,
  inferSparseBeforeAfter,
  isSameWorkspaceRoot,
  listHeldSensitiveRels,
  listSandboxTargetDrift,
  prepareSandboxForJob,
  snapshotSandbox,
  snapshotSensitiveFiles,
  syncChangedToTarget,
  type PrepareResult,
} from '../sandbox.js'
import {
  clampText,
  newTranscriptId,
  normalizeStatusDisplay,
  refineAssistantSegmentText,
  relativizeToolPath,
  stripFinalPlanSection,
  trimTranscript,
  type TranscriptItem,
} from '../transcript.js'
import {
  auditDeleteTarget,
  deliveryIndicatesAlreadyDone,
} from '../deletePreflight.js'
import {
  buildEngineDeleteDelivery,
  parseDeletePlanFromText,
  reconcileDeleteArtifacts,
  validateDeletePlan,
} from '../deleteEnforce.js'
import {
  isDeleteIntent,
} from '../deleteIntent.js'
import {
  verifyDeleteOnTarget,
} from '../deleteVerify.js'

/** 开工时解析写范围：显式配置硬闸；否则项目画像自动；认不出则整仓开放。 */
function resolveScopeForJob(opts: {
  workspace: string
  cfgScope: string[]
  hintRels?: string[]
}): { scope: string[]; source: WriteScopeSource } {
  return resolveEffectiveWriteScope({
    workspace: opts.workspace,
    configScope: opts.cfgScope,
    hintRels: opts.hintRels || [],
  })
}

/**
 * 分区 + 契约连带；auto 模式下再软放行可交付的范围外改动（宁宽勿窄）。
 */
function partitionWithPromotions(
  changed: string[],
  writeScope: string[],
  scopeSource: WriteScopeSource,
): { inScope: string[]; deferred: string[]; promoted: string[]; scopeOut: string[] } {
  const scoped = expandWriteScopeWithCompanions(writeScope)
  const { inScope: inScope0, deferred: deferred0 } = partitionChangedPaths(changed, scoped)
  const companion = selectCompanionPromotions(inScope0, deferred0, scoped)
  let deferred = deferred0.filter((p) => !companion.includes(normalizeRel(p)))
  const promoted = [...companion]
  if (scopeSource === 'auto') {
    const soft = selectAutoScopePromotions(deferred)
    for (const p of soft) {
      if (!promoted.includes(p)) promoted.push(p)
    }
    const softSet = new Set(soft.map(normalizeRel))
    deferred = deferred.filter((p) => !softSet.has(normalizeRel(p)))
  }
  const inScope = [
    ...inScope0,
    ...promoted.filter((p) => !inScope0.includes(p)),
  ]
  const scopeOut = normalizeWriteScope([...scoped, ...promoted])
  return { inScope, deferred, promoted, scopeOut }
}

export function hashAcceptList(paths: string[]): string {
  const norm = [...paths].map(normalizeRel).filter(Boolean).sort()
  return createHash('sha256').update(JSON.stringify(norm)).digest('hex').slice(0, 16)
}

const running = new Set<string>()

export function isJobRunning(jobId: string): boolean {
  return running.has(jobId)
}

export function runJobBackground(jobId: string): void {
  // Git 交付不进写码/运维编排；由 zr_cchat_git_deliver + 确认卡车道执行。
  const early = loadJob(jobId)
  if (early?.work_kind === 'git_deliver') {
    console.warn('[cursor-chat] ignore runJobBackground for git_deliver', jobId)
    return
  }
  if (running.has(jobId)) return
  running.add(jobId)
  void executeJob(jobId).finally(() => {
    running.delete(jobId)
  })
}

/** 卡内追问：在 pending_review 上对同一沙箱 resume 再跑一轮 */
export function steerJobBackground(jobId: string, message: string): { ok: boolean; detail: string } {
  if (running.has(jobId)) return { ok: false, detail: '任务正在跑，请稍候' }
  const job = loadJob(jobId)
  if (!job) return { ok: false, detail: '任务不存在' }
  if (job.status !== 'pending_review') {
    return { ok: false, detail: `仅 pending_review 可追问（当前 ${job.status}）` }
  }
  if (!job.sandbox_path) return { ok: false, detail: '缺少沙箱' }
  const msg = String(message || '').trim()
  if (!msg) return { ok: false, detail: '追问内容为空' }
  running.add(jobId)
  void executeSteer(jobId, msg).finally(() => {
    running.delete(jobId)
  })
  return { ok: true, detail: '已接受追问，Cursor 续跑中' }
}

function bindEmit(jobId: string) {
  let thinkingId: string | null = null
  /** 当前 Thinking 气泡只展示 thinking_text 从此偏移起的增量，避免工具后整段复读 */
  let thinkingSegmentStart = 0
  let assistantId: string | null = null
  const toolMap = new Map<string, string>()
  /** 同 job 内各文件最近一次已展示片断时的内容，用于连续 edit 出增量 diff */
  const editBaseline = new Map<string, string>()

  const sealThinkingSegment = () => {
    thinkingId = null
    const t = loadJob(jobId)?.thinking_text || ''
    thinkingSegmentStart = t.length
  }

  const upsertTranscript = (mutator: (items: TranscriptItem[]) => TranscriptItem[]) => {
    const j = loadJob(jobId)
    if (!j) return
    const next = trimTranscript(mutator([...(j.transcript || [])]))
    patchJob(jobId, { transcript: next })
  }

  const emit = (ev: CursorRunEvent) => {
    const j = loadJob(jobId)
    if (!j) return
    const at = new Date().toISOString()

    if (ev.type === 'user' && ev.message) {
      upsertTranscript((items) => [
        ...items,
        {
          id: newTranscriptId('user'),
          kind: 'user',
          at,
          text: clampText(ev.message!, 20_000),
        },
      ])
      appendEvent(loadJob(jobId)!, { type: 'user', message: ev.message, status: j.status })
      return
    }

    if (ev.type === 'thinking') {
      const merged = mergeAssistantDelta(j.thinking_text || '', ev.message || ev.full || '')
      if (!merged.delta && !(ev.full && ev.full !== j.thinking_text)) return
      const full = clampText(ev.full || merged.full)
      patchJob(jobId, { thinking_text: full })
      const segment = full.length > thinkingSegmentStart ? full.slice(thinkingSegmentStart) : merged.delta || full
      upsertTranscript((items) => {
        if (!thinkingId) {
          thinkingId = newTranscriptId('think')
          return [
            ...items,
            {
              id: thinkingId,
              kind: 'thinking',
              at,
              text: segment,
              streaming: true,
              thinking_duration_ms: ev.thinking_duration_ms,
            },
          ]
        }
        return items.map((it) =>
          it.id === thinkingId
            ? {
                ...it,
                text: segment,
                streaming: true,
                thinking_duration_ms: ev.thinking_duration_ms || it.thinking_duration_ms,
              }
            : it,
        )
      })
      appendEvent(loadJob(jobId)!, {
        type: 'thinking',
        message: (merged.delta || '').slice(0, 4000),
        status: loadJob(jobId)!.status,
        thinking_duration_ms: ev.thinking_duration_ms,
      })
      return
    }

    if (ev.type === 'assistant' && ev.message) {
      const merged = mergeAssistantDelta(j.assistant_text || '', ev.message)
      if (!merged.delta) return
      sealThinkingSegment()
      patchJob(jobId, { assistant_text: clampAssistantText(merged.full) })
      // transcript 只存过程增量：相对上一段去复读前缀，并去掉终稿「说明方案」
      upsertTranscript((items) => {
        const sealed = items.map((it) =>
          it.kind === 'thinking' && it.streaming ? { ...it, streaming: false } : it,
        )
        if (!assistantId) {
          const prevAsst = sealed
            .filter((it) => it.kind === 'assistant')
            .map((it) => String(it.text || ''))
          const refined = refineAssistantSegmentText(merged.delta, prevAsst)
          if (!refined) return sealed
          assistantId = newTranscriptId('asst')
          return [
            ...sealed,
            {
              id: assistantId,
              kind: 'assistant',
              at,
              text: refined,
              streaming: true,
            },
          ]
        }
        const prevAsst = sealed
          .filter((it) => it.kind === 'assistant' && it.id !== assistantId)
          .map((it) => String(it.text || ''))
        return sealed.map((it) => {
          if (it.id !== assistantId) return it
          // 同段续写：追加增量后剥终稿（含粘连标题 / 结论体）；空则清掉，避免结论留在进度卡
          const next = stripFinalPlanSection(String(it.text || '') + merged.delta)
          if (!next) return { ...it, text: '', streaming: false }
          return { ...it, text: next, streaming: true }
        })
      })
      const stored =
        merged.delta.length > 8000
          ? merged.delta.slice(0, 8000) + `\n…[+${merged.delta.length - 8000} 字]`
          : merged.delta
      appendEvent(loadJob(jobId)!, {
        type: 'assistant',
        message: stored,
        status: loadJob(jobId)!.status,
      })
      return
    }

    if (ev.type === 'tool_event') {
      sealThinkingSegment()
      assistantId = null
      const displayPath = relativizeToolPath(ev.path, j.sandbox_path || undefined)
      const key =
        ev.call_id ||
        `${ev.name || 'tool'}:${displayPath || ev.path || ev.pattern || ev.command || ''}`
      const st = String(ev.tool_status || '').toLowerCase()
      let snippet = ev.snippet
      if (
        !snippet &&
        shouldAttachEditSnippet(ev.name) &&
        displayPath &&
        j.sandbox_path &&
        j.workspace
      ) {
        if (st === 'running' || st === 'in_progress') {
          buildLiveEditSnippet({
            sandbox: j.sandbox_path,
            workspace: j.workspace,
            relPath: displayPath,
            baseline: editBaseline,
            phase: 'running',
          })
        } else if (st === 'completed' || st === 'done' || st === 'success' || !st) {
          snippet =
            buildLiveEditSnippet({
              sandbox: j.sandbox_path,
              workspace: j.workspace,
              relPath: displayPath,
              baseline: editBaseline,
              phase: 'completed',
            }) || undefined
        }
      }
      upsertTranscript((items) => {
        const sealed = items.map((it) =>
          it.streaming ? { ...it, streaming: false } : it,
        )
        const existing = toolMap.get(key)
        if (!existing) {
          const id = newTranscriptId('tool')
          toolMap.set(key, id)
          return [
            ...sealed,
            {
              id,
              kind: 'tool',
              at,
              name: ev.name || 'tool',
              path: displayPath,
              pattern: ev.pattern,
              command: ev.command,
              tool_status: ev.tool_status || 'running',
              call_id: ev.call_id,
              snippet,
            },
          ]
        }
        return sealed.map((it) =>
          it.id === existing
            ? {
                ...it,
                name: ev.name || it.name,
                path: displayPath || it.path,
                pattern: ev.pattern || it.pattern,
                command: ev.command || it.command,
                tool_status: ev.tool_status || it.tool_status,
                snippet: snippet || it.snippet,
                at,
              }
            : it,
        )
      })
      appendEvent(loadJob(jobId)!, {
        type: 'tool_event',
        message: ev.message,
        name: ev.name,
        path: displayPath || ev.path,
        pattern: ev.pattern,
        command: ev.command,
        tool_status: ev.tool_status,
        call_id: ev.call_id,
        snippet,
        status: loadJob(jobId)!.status,
      })
      return
    }

    if (ev.type === 'status' || ev.type === 'error') {
      if (ev.type === 'status' && ev.message) {
        const shown = normalizeStatusDisplay(ev.message)
        upsertTranscript((items) => [
          ...items,
          { id: newTranscriptId('st'), kind: 'status', at, text: shown || ev.message },
        ])
      }
      appendEvent(loadJob(jobId)!, {
        type: ev.type === 'error' ? 'error' : 'status',
        message: ev.message,
        status: loadJob(jobId)!.status,
      })
    }
  }

  return emit
}

/**
 * 代码已经进真实项目之后：改了后台，或前端没在听，就让 Cursor 在项目终端里把服务跑起来。
 * 只转发终端/状态，不把这一回合的说明写进写码结论文案。
 */
export async function confirmSyncedServices(
  jobId: string,
  synced: string[],
  deleted: string[],
): Promise<ServiceCheck | null> {
  const job = loadJob(jobId)
  if (!job) return null
  const cfg = loadConfig()
  const emit = bindEmit(jobId)
  const check = await runServiceCheck({
    workspace: job.workspace,
    syncedFiles: synced,
    deletedFiles: deleted,
    apiKey: cfg.cursorApiKey,
    model: cfg.model,
    isCancel: () => Boolean(loadJob(jobId)?.cancelled),
    onEvent: (ev) => {
      if (ev.type === 'assistant' || ev.type === 'thinking' || ev.type === 'user') return
      emit(ev)
    },
  })
  // 无法自动重启（如 .NET）时保留柔和提示；能自动重启时由 service_check 覆盖，不再挂旧 hint
  const settled = settleBackendRestartAfterSync({
    workspace: job.workspace,
    syncedFiles: synced,
    deletedFiles: deleted,
  })
  const keepHint =
    Boolean(check.ok) &&
    !settled.offer &&
    Boolean(settled.hint) &&
    /未自动重启|按工程|无法自动/.test(`${check.detail || ''}${check.backend || ''}${settled.hint || ''}`)
  patchJob(jobId, {
    service_check: check,
    backend_restart: null,
    backend_restart_hint: keepHint ? settled.hint : null,
  })
  return check
}

/**
 * 磁盘审计已经判了未完成时，仍补看正在跑的前端、后端、接口和测试。
 * 只读探测，不重启服务。探测失败不改已有结论。
 */
export async function foldLiveAudit(jobId: string): Promise<void> {
  if (process.env.CURSOR_CHAT_MOCK === '1') return
  const job = loadJob(jobId)
  const audit = job?.delivery_audit
  if (!job || !audit?.checks?.length) return
  try {
    const extra = await probeLiveAudit({
      workspace: job.workspace,
      requirement: job.requirement || '',
      synced: job.synced_files || job.last_synced_files || [],
      prior: audit.checks,
    })
    if (!extra.length) return
    const merged = finishAudit([...(audit.checks || []), ...extra])
    patchJob(jobId, auditBlocksDelivery(merged)
      ? { delivery_audit: merged, detail: merged.detail }
      : { delivery_audit: merged })
  } catch {
    /* 运行中探测失败时保留已经做出的磁盘结论 */
  }
}

/**
 * 落盘之后再核对服务/补探测。
 * 结论只对写码结果负责：有同步或删除 → 一律 succeeded；审计/服务问题只留在账本里提示，不拦完成。
 * 无写码结果时仍可 succeeded（空说明），空跑闸门另管。
 */
export async function sealWithServices(
  jobId: string,
  synced: string[],
  deleted: string[],
  detail: string,
): Promise<void> {
  try {
    await confirmSyncedServices(jobId, synced, deleted)
  } catch (err) {
    patchJob(jobId, {
      service_check: {
        required: true,
        ok: false,
        detail: `代码已同步，Cursor 终端确认失败：${String(err).slice(0, 160)}`,
        frontend: '',
        backend: '',
        api: '',
      },
      backend_restart: null,
      backend_restart_hint: null,
    })
  }
  if (process.env.CURSOR_CHAT_MOCK !== '1') {
    try {
      const current = loadJob(jobId)
      const prior = current?.delivery_audit
      const extra = await probeLiveAudit({
        workspace: current?.workspace || '',
        requirement: current?.requirement || '',
        synced,
        prior: prior?.checks || [],
      })
      if (extra.length) {
        const merged = finishAudit([...(prior?.checks || []), ...extra])
        patchJob(jobId, { delivery_audit: merged })
      }
    } catch {
      /* 运行中探测失败时保留已经做出的落盘结论 */
    }
  }
  const parts = [
    synced.length ? `已同步 ${synced.length} 个文件` : '',
    deleted.length ? `已删除 ${deleted.length} 个` : '',
  ].filter(Boolean)
  const message = parts.join('，') || detail.trim() || '写码流程已结束'
  // 有写码结果：不因审计/服务失败改 failed（提示留给结论正文）
  setStatus(loadJob(jobId)!, 'succeeded', message)
  appendEvent(loadJob(jobId)!, { type: 'done', status: 'succeeded', message })
}

function outOfScopeDeferredDetail(count: number, inplace: boolean): string {
  if (inplace) {
    return `写码已结束；变更均在写范围外，但已直改真工程（${count}）；未纳入交付清单，请用 Git 核对/撤销或扩大写范围后续改。`
  }
  return `写码已结束；变更均在写范围外未同步（${count}）。`
}

async function enterReviewFromDiff(
  jobId: string,
  meta: PrepareResult,
  before: ReturnType<typeof snapshotSandbox>,
  cre: {
    ok: boolean
    text: string
    thinking: string
    mocked?: boolean
    error?: string
    idle_timed_out?: boolean
    explore_no_write?: boolean
    disk_write_forced?: boolean
    agent_id?: string
    run_id?: string
  },
  beforeSensitive: ReturnType<typeof snapshotSensitiveFiles> = new Map(),
): Promise<void> {
  patchJob(jobId, {
    assistant_text: clampAssistantText(cre.text || loadJob(jobId)?.assistant_text || ''),
    thinking_text: clampText(cre.thinking || loadJob(jobId)?.thinking_text || ''),
  })

  // 封住仍 streaming 的片段；同步前补齐缺失的 edit 代码片断（进度卡必须可见）
  {
    const j0 = loadJob(jobId)
    if (j0?.transcript?.length) {
      const baseline = new Map<string, string>()
      const next = j0.transcript.map((it) => {
        const sealed = it.streaming ? { ...it, streaming: false } : it
        if (sealed.kind !== 'tool' || sealed.snippet) return sealed
        if (!shouldAttachEditSnippet(sealed.name) || !sealed.path) return sealed
        if (!j0.sandbox_path || !j0.workspace) return sealed
        const snip = buildLiveEditSnippet({
          sandbox: j0.sandbox_path,
          workspace: j0.workspace,
          relPath: sealed.path,
          baseline,
          phase: 'completed',
        })
        return snip ? { ...sealed, snippet: snip } : sealed
      })
      patchJob(jobId, { transcript: next })
    }
  }

  // 用户取消：禁止继续同步。其它 !cre.ok 若沙箱已有 diff，仍走自动同步（平台自交付，少人工）。
  {
    const jCancel = loadJob(jobId)!
    if (jCancel.cancelled || cre.error === '已取消') {
      // 必须走 forceCancel：只 setStatus 会留下 cancelled=false，后续 isCancel 读不到
      forceCancelJob(jobId)
      return
    }
  }

  if (cre.mocked && !allowMockDelivery()) {
    const detail =
      '写码进入了 Mock 模式，已中止同步以免污染工程。请完全退出客户端后重开，确认未设置 CURSOR_CHAT_MOCK 后再试。'
    setStatus(loadJob(jobId)!, 'failed', detail)
    patchJob(jobId, {
      assistant_text: cre.text || loadJob(jobId)?.assistant_text || '',
      review_gate: null,
      last_synced_files: [],
      synced_files: [],
    })
    appendEvent(loadJob(jobId)!, { type: 'done', status: 'failed', message: detail })
    return
  }

  const after = snapshotSandbox(meta.sandbox)
  const diff = diffSnapshots(before, after)
  const job = loadJob(jobId)!
  const scopeSource = coerceWriteScopeSource(job.write_scope_source, job.write_scope)
  // 配置连带 + auto 软放行：改 routers 时 schemas/models 不得永久 defer；画像略窄不挡真改动
  const part = partitionWithPromotions(diff.changed, job.write_scope || [], scopeSource)
  const deletedPart = partitionChangedPaths(diff.deleted, part.scopeOut)
  const deletedScoped =
    scopeSource === 'auto'
      ? (() => {
          const softDel = selectAutoScopePromotions(deletedPart.deferred)
          const softSet = new Set(softDel.map(normalizeRel))
          return {
            inScope: [
              ...deletedPart.inScope,
              ...softDel.filter((p) => !deletedPart.inScope.includes(p)),
            ],
            deferred: deletedPart.deferred.filter((p) => !softSet.has(normalizeRel(p))),
          }
        })()
      : deletedPart
  const inScope = part.inScope
  const deferred = part.deferred
  if (part.promoted.length || part.scopeOut.join('\n') !== (job.write_scope || []).join('\n')) {
    patchJob(jobId, {
      write_scope: part.scopeOut,
    })
  }

  // 敏感文件不进 diff 快照：沙箱模式记「未同步」；inplace 对比开工基线记「真工程已改」
  const heldSensitive = listHeldSensitiveRels(
    meta.sandbox,
    job.workspace,
    20,
    beforeSensitive,
  )
  const inplaceRoot = isSameWorkspaceRoot(meta.sandbox, job.workspace)
  patchJob(jobId, {
    changed_files: diff.changed,
    deleted_files: diff.deleted,
    deferred_files: deferred,
    review_in_scope: inScope,
    review_deleted: deletedScoped.inScope,
    review_deferred: [...deferred, ...deletedScoped.deferred],
    held_sensitive_files: heldSensitive,
  })

  if (
    !inScope.length &&
    !deletedScoped.inScope.length &&
    !deferred.length &&
    !deletedScoped.deferred.length
  ) {
    if (!cre.ok) {
      const detail =
        formatUnknownError(cre.error, 400) ||
        String(cre.error || '').trim() ||
        'Cursor 执行失败'
      const safeDetail = detail === '[object Object]' ? 'Cursor 执行失败' : detail
      setStatus(loadJob(jobId)!, 'failed', safeDetail)
      patchJob(jobId, { last_synced_files: [] })
      appendEvent(loadJob(jobId)!, { type: 'done', status: 'failed', message: safeDetail })
      return
    }
    // 空闲超时 / 只读探索打断且无 diff：不得直接甩失败（会跳过空跑续修，白跑几分钟后毫无补救）。
    // 与空跑同一条路：漂移补同步 → 强制落盘续修 → 归因失败。
    // —— 空跑拦截 ——
    // 1) 相对开工快照无有效 diff 时，再比对沙箱↔目标漂移并强制补同步（防父沙箱/拷贝残留「看着已修好」）
    // 2) 仍无落盘 → 自动续修一轮；仍空 → failed（禁止 succeeded + 假改动结论）
    const drift = filterMeaningfulRels(
      listSandboxTargetDrift(meta.sandbox, job.workspace, part.scopeOut),
    )
    if (drift.length) {
      try {
        const synced = syncChangedToTarget(meta.sandbox, job.workspace, drift)
        if (synced.length) {
          let compileNote = ''
          try {
            compileNote = await nudgeAfterSync({
              workspace: job.workspace,
              syncedFiles: synced,
              deletedFiles: [],
            })
          } catch (e) {
            compileNote = `编译刷新跳过：${String(e).slice(0, 120)}`
          }
          const settled = settleBackendRestartAfterSync({
            workspace: job.workspace,
            syncedFiles: synced,
            deletedFiles: [],
          })
          const audit = runDeliveryAudit({
            workspace: job.workspace,
            sandbox: meta.sandbox,
            requirement: job.requirement,
            synced_files: synced,
            deleted_files: [],
            deferred_files: [],
            assistant_text: job.assistant_text,
          })
          // 仅指纹落盘失败才拦；其它审计问题有写码结果 → 仍封口成功，结论里提示
          if (auditBlocksDelivery(audit)) {
            const detail =
              `${audit.detail}` +
              (compileNote ? `；${compileNote}` : '') +
              '。已拦截假完成（无有效落盘），请按审计项续改。'
            patchJob(jobId, {
              review_gate: null,
              changed_files: [...new Set([...(diff.changed || []), ...synced])],
              review_in_scope: synced,
              synced_files: synced,
              last_synced_files: synced,
              deferred_files: [],
              delivery_audit: audit,
              backend_restart: null,
              backend_restart_hint: settled.hint || null,
            })
            setStatus(loadJob(jobId)!, 'failed', detail)
            appendEvent(loadJob(jobId)!, { type: 'done', status: 'failed', message: detail })
            await foldLiveAudit(jobId)
            return
          }
          const detail = audit.ok
            ? `空跑拦截后已按沙箱↔目标漂移补同步 ${synced.length} 个文件；交付审计通过；${compileNote}。`
            : `已同步 ${synced.length} 个文件。`
          patchJob(jobId, {
            review_gate: null,
            changed_files: [...new Set([...(diff.changed || []), ...synced])],
            review_in_scope: synced,
            synced_files: synced,
            last_synced_files: synced,
            deferred_files: [],
            delivery_audit: audit,
            backend_restart: null,
            backend_restart_hint: null,
          })
          await sealWithServices(jobId, synced, [], detail)
          return
        }
      } catch (err) {
        const detail =
          `空跑拦截：漂移补同步失败（${String(err).slice(0, 180)}）。未交付，请续改。` +
          (cre.mocked ? '（Mock）' : '')
        setStatus(loadJob(jobId)!, 'failed', detail)
        patchJob(jobId, { last_synced_files: [], synced_files: [] })
        appendEvent(loadJob(jobId)!, { type: 'done', status: 'failed', message: detail })
        return
      }
    }

    const listText = String(job.assistant_text || cre.text || '').trim()
    if (isInventoryOnlyRequirement(job.requirement) && listText.length >= 80) {
      const detail = '本轮按要求只输出清单，未改文件。'
      setStatus(loadJob(jobId)!, 'succeeded', detail)
      patchJob(jobId, { last_synced_files: [], synced_files: [] })
      appendEvent(loadJob(jobId)!, { type: 'done', status: 'succeeded', message: detail })
      return
    }

    // 本机运行目录 Plugins 已更新（.ci-server-home）算有效交付：空数据/本机 404 根因常在此，禁止再逼空改进程源码
    {
      const liveJob = loadJob(jobId)!
      if (
        transcriptDeployedRuntimePlugins(liveJob.transcript || []) &&
        (looksLikeEmptyDataComplaint(job.requirement) ||
          isEmptyDataDiagnosisRequirement(job.requirement) ||
          /404|Plugins|加载|运行目录/.test(String(job.requirement || '')))
      ) {
        const detail =
          '本轮已更新本机运行目录 Plugins 中的插件（无业务源码 diff）。请刷新页面或复验本机接口；若仍异常继续说明现象。' +
          (cre.mocked ? '（Mock）' : '')
        setStatus(liveJob, 'succeeded', detail)
        patchJob(jobId, { last_synced_files: [], synced_files: [] })
        appendEvent(loadJob(jobId)!, { type: 'done', status: 'succeeded', message: detail })
        return
      }
    }

    // 空跑不得直接甩给用户：先归因，再自动续修一轮（与审计续修同级）
    const emptySnap = loadJob(jobId)!
    const emptyCfg = loadConfig()
    const emptyEmit = bindEmit(jobId)
    let diagnosis = diagnoseEmptyCodeRun({
      requirement: emptySnap.requirement,
      detail: cre.disk_write_forced
        ? '空跑续修后仍无有效源码变更'
        : cre.explore_no_write
          ? '只读探索过久已打断并转入强制落盘'
          : emptySnap.detail,
      changed_files: emptySnap.changed_files,
      deleted_files: emptySnap.deleted_files,
      assistant_text: emptySnap.assistant_text || cre.text,
      status: emptySnap.status,
    })
    // runner 里已强制落盘过一轮仍空 → 不再叠第二轮空跑续修（避免再浪费数分钟）
    const canRepairEmpty =
      process.env.CURSOR_CHAT_MOCK !== '1' &&
      !cre.mocked &&
      !cre.disk_write_forced &&
      Boolean(cre.agent_id || emptyCfg.cursorApiKey)
    if (canRepairEmpty) {
      const repaired = await repairEmptyRunAndSync({
        jobId,
        meta,
        before,
        beforeSensitive,
        cre,
        emit: emptyEmit,
        scopeSource,
        diagnosis,
      })
      if (repaired === 'synced' || repaired === 'cancelled' || repaired === 'failed') return
      // still_empty：用续修后的账本再归因一次
      const afterRepair = loadJob(jobId)!
      diagnosis = diagnoseEmptyCodeRun({
        requirement: afterRepair.requirement,
        detail: '空跑续修后仍无有效源码变更',
        changed_files: afterRepair.changed_files,
        deleted_files: afterRepair.deleted_files,
        assistant_text: afterRepair.assistant_text,
        status: afterRepair.status,
      })
    }
    const sensitiveNote =
      heldSensitive.length > 0
        ? inplaceRoot
          ? `；另检测到敏感文件已在真工程被改写：${heldSensitive.slice(0, 3).join(', ')}（方案 B 不回滚，请自行核对）`
          : `；另有敏感文件仅在沙箱：${heldSensitive.slice(0, 3).join(', ')}`
        : ''
    const detail =
      formatEmptyRunDetail(diagnosis) + sensitiveNote + (cre.mocked ? '（Mock）' : '')
    setStatus(loadJob(jobId)!, 'failed', detail)
    patchJob(jobId, { last_synced_files: [], synced_files: [] })
    appendEvent(loadJob(jobId)!, { type: 'done', status: 'failed', message: detail })
    return
  }

  const accept = [...inScope, ...deletedScoped.inScope]
  const deferredAll = [...deferred, ...deletedScoped.deferred]

  // 企业体验：范围内变更自动同步，用户只确认页面效果（可用 CURSOR_CHAT_AUTO_APPLY=0 回退人工审）
  const autoRaw = String(process.env.CURSOR_CHAT_AUTO_APPLY || '1').trim().toLowerCase()
  const envAuto = !(autoRaw === '0' || autoRaw === 'false' || autoRaw === 'off' || autoRaw === 'no')
  // 质量红 / 沙箱编译失败：禁止自动同步（改人工审），避免假完成落盘
  const preGate = loadJob(jobId)!
  const blockAuto =
    preGate.quality_report?.status === 'red' || preGate.verify_ok === false
  const autoApply = envAuto && !blockAuto

  // 自动模式但无可同步项：必须收口为终态，禁止永久「自动同步中」转圈（追问/续改同主流程）
  if (autoApply && !accept.length) {
    const crit = criticalDeferredFiles(deferredAll)
    const detail = crit.length
      ? inplaceRoot
        ? `写码已结束；契约文件已在真工程直改但未纳入交付：${crit.join(', ')}。请确认写范围含 schemas/models 后走续改，并用 Git 核对。`
        : `写码已结束；契约文件未同步：${crit.join(', ')}。请确认写范围含 schemas/models 后走续改。`
      : outOfScopeDeferredDetail(deferredAll.length, inplaceRoot)
    setStatus(loadJob(jobId)!, 'failed', detail)
    patchJob(jobId, {
      last_synced_files: [],
      review_in_scope: [],
      review_deferred: deferredAll,
      review_gate: null,
    })
    appendEvent(loadJob(jobId)!, { type: 'done', status: 'failed', message: detail })
    return
  }

  if (!autoApply) {
    const crit = criticalDeferredFiles(deferredAll)
    const gateWhy = blockAuto
      ? preGate.quality_report?.status === 'red'
        ? '质量门控红色，已阻止自动同步；请审完问题后再勾选同步。'
        : '沙箱编译验证未通过，已阻止自动同步；请审完后再勾选同步。'
      : ''
    const detail =
      (gateWhy ? `${gateWhy} ` : '') +
      `待审：范围内 ${inScope.length} 改 / ${deletedScoped.inScope.length} 删；范围外 ${deferredAll.length}` +
      (inplaceRoot && deferredAll.length ? '（已直改真工程）' : '') +
      (cre.mocked ? '（Mock）' : '') +
      (accept.length
        ? '。请勾选后同步。'
        : inplaceRoot
          ? '。范围内无可认账项（范围外已在真工程，请用 Git 核对）。'
          : '。范围内无可同步项（均在范围外）。') +
      (crit.length
        ? inplaceRoot
          ? ` ⚠ 契约文件已直改未纳入交付：${crit.slice(0, 5).join(', ')}——扩大写范围后续改并用 Git 核对。`
          : ` ⚠ 契约文件未进范围：${crit.slice(0, 5).join(', ')}——扩大写范围或勾选同步，否则易「请求失败」。`
        : '')
    patchJob(jobId, { review_gate: 'await_user' })
    setStatus(loadJob(jobId)!, 'pending_review', detail)
    appendEvent(loadJob(jobId)!, {
      type: 'review',
      status: 'pending_review',
      message: JSON.stringify({
        in_scope: inScope,
        deleted: deletedScoped.inScope,
        deferred: deferredAll,
        promoted_companions: part.promoted,
        write_scope_source: scopeSource,
      }),
    })
    return
  }

  patchJob(jobId, { review_gate: 'auto_applying' })
  setStatus(loadJob(jobId)!, 'pending_review', '自动同步中…')
  appendEvent(loadJob(jobId)!, {
    type: 'review',
    status: 'pending_review',
    message: JSON.stringify({
      in_scope: inScope,
      deleted: deletedScoped.inScope,
      deferred: deferredAll,
      promoted_companions: part.promoted,
      write_scope_source: scopeSource,
      auto_apply: true,
    }),
  })

  let applied = applyJobReview({
    job_id: jobId,
    accept,
    expand_scope: part.promoted,
    seal: false,
  })
  if (!applied.ok) {
    // 交付审计失败：applyJobReview 已标 failed，禁止改写成 pending_review
    if (applied.code === 'delivery_audit') {
      await foldLiveAudit(jobId)
      return
    }
    // 可修审计：Cursor 续修沙箱 → 再同步 → 再验；不得把审计问题留给用户
    if (applied.code === 'audit_repair') {
      const emit = bindEmit(jobId)
      const repaired = await repairAuditAndReapply({
        jobId,
        meta,
        before,
        beforeSensitive,
        cre,
        emit,
        firstAccept: accept,
        promoted: part.promoted,
        audit: applied.audit,
      })
      if (!repaired.ok) {
        await foldLiveAudit(jobId)
        return
      }
      applied = repaired.applied
    } else {
      patchJob(jobId, { review_gate: 'auto_failed' })
      setStatus(loadJob(jobId)!, 'pending_review', applied.detail || '自动同步失败，请手动同步')
      return
    }
  }

  let compileNote = ''
  try {
    compileNote = await nudgeAfterSync({
      workspace: loadJob(jobId)!.workspace,
      syncedFiles: applied.synced_files || [],
      deletedFiles: applied.deleted_files || [],
    })
  } catch (e) {
    compileNote = `编译刷新跳过：${String(e).slice(0, 120)}`
  }

  const critLeft = criticalDeferredFiles(deferredAll)
  const deferredNote = deferredAll.length
    ? inplaceRoot
      ? `；另有 ${deferredAll.length} 个范围外已直改真工程（未纳入交付）`
      : `；另有 ${deferredAll.length} 个范围外未同步`
    : ''
  const critNote = critLeft.length
    ? inplaceRoot
      ? `；⚠ 契约文件已直改未纳入交付：${critLeft.slice(0, 5).join(', ')}`
      : `；⚠ 仍有契约文件未同步：${critLeft.slice(0, 5).join(', ')}`
    : ''
  const detail =
    `${applied.detail || '已自动同步'}；${compileNote}` +
    (part.promoted.length ? `；已连带/软放行 ${part.promoted.length} 个` : '') +
    deferredNote +
    critNote +
    (!cre.ok && cre.error
      ? `；Cursor 未正常收口（${String(cre.error).slice(0, 120)}），已按落盘变更自动同步`
      : '') +
    '。'
  patchJob(jobId, {
    review_gate: null,
    backend_restart: null,
    backend_restart_hint: null,
  })
  await sealWithServices(
    jobId,
    applied.synced_files || [],
    applied.deleted_files || [],
    detail,
  )
}

/**
 * 空跑 → Cursor 强制再改一轮 → 有 diff 则走同步/审计；仍无 diff 则交调用方标 failed。
 * 禁止把「未交付」直接甩给用户而不先自动续修。
 */
async function repairEmptyRunAndSync(opts: {
  jobId: string
  meta: PrepareResult
  before: ReturnType<typeof snapshotSandbox>
  beforeSensitive?: ReturnType<typeof snapshotSensitiveFiles>
  cre: {
    ok: boolean
    text: string
    thinking: string
    agent_id?: string
    run_id?: string
    error?: string
    mocked?: boolean
  }
  emit: (ev: CursorRunEvent) => void
  scopeSource: WriteScopeSource
  diagnosis: EmptyRunDiagnosis
}): Promise<'synced' | 'still_empty' | 'cancelled' | 'failed'> {
  const { jobId, meta, before, beforeSensitive, cre, emit, scopeSource, diagnosis } = opts
  const cfg = loadConfig()
  const job = loadJob(jobId)
  if (!job?.sandbox_path) return 'still_empty'
  if (!cre.agent_id && !cfg.cursorApiKey) return 'still_empty'

  emit({ type: 'status', message: '写码空跑，自动续修一轮…' })
  setStatus(loadJob(jobId)!, 'running', '空跑续修中…')
  const repairCre = await runCursorLocal({
    sandbox: meta.sandbox,
    apiKey: cfg.cursorApiKey,
    prompt: buildEmptyRunRepairPrompt(job.requirement, diagnosis),
    resumeAgentId: cre.agent_id,
    model: cfg.model,
    userPreface: job.requirement,
    ledgerJobId: `${jobId}-empty-repair`,
    onEvent: emit,
    isCancel: () => Boolean(loadJob(jobId)?.cancelled),
  })
  if (loadJob(jobId)?.cancelled || repairCre.error === '已取消') {
    forceCancelJob(jobId)
    return 'cancelled'
  }
  if (repairCre.text) {
    patchJob(jobId, {
      assistant_text: clampAssistantText(repairCre.text),
      agent_id: repairCre.agent_id || cre.agent_id || null,
    })
  }

  const after = snapshotSandbox(meta.sandbox)
  const diff = diffSnapshots(before, after)
  const jobAfter = loadJob(jobId)!
  const repairPart = partitionWithPromotions(
    diff.changed,
    jobAfter.write_scope || [],
    scopeSource,
  )
  const repairDeleted0 = partitionChangedPaths(diff.deleted, repairPart.scopeOut)
  const repairDeleted =
    scopeSource === 'auto'
      ? (() => {
          const softDel = selectAutoScopePromotions(repairDeleted0.deferred)
          const softSet = new Set(softDel.map(normalizeRel))
          return {
            inScope: [
              ...repairDeleted0.inScope,
              ...softDel.filter((p) => !repairDeleted0.inScope.includes(p)),
            ],
            deferred: repairDeleted0.deferred.filter((p) => !softSet.has(normalizeRel(p))),
          }
        })()
      : repairDeleted0

  patchJob(jobId, {
    changed_files: diff.changed,
    deleted_files: diff.deleted,
    deferred_files: repairPart.deferred,
    review_in_scope: repairPart.inScope,
    review_deleted: repairDeleted.inScope,
    review_deferred: [...repairPart.deferred, ...repairDeleted.deferred],
    write_scope: repairPart.scopeOut,
    held_sensitive_files: listHeldSensitiveRels(
      meta.sandbox,
      jobAfter.workspace,
      20,
      beforeSensitive,
    ),
  })

  const accept = [...new Set([...repairPart.inScope, ...repairDeleted.inScope])]
  if (!accept.length) {
    patchJob(jobId, {
      detail: '空跑续修后仍无有效源码变更',
      last_synced_files: [],
      synced_files: [],
    })
    return 'still_empty'
  }

  setStatus(loadJob(jobId)!, 'pending_review', '空跑续修后自动同步…')
  patchJob(jobId, { review_gate: 'auto_applying' })
  let applied = applyJobReview({
    job_id: jobId,
    accept,
    expand_scope: repairPart.promoted,
    seal: false,
  })
  if (!applied.ok) {
    if (applied.code === 'delivery_audit') {
      await foldLiveAudit(jobId)
      return 'failed'
    }
    if (applied.code === 'audit_repair') {
      const again = await repairAuditAndReapply({
        jobId,
        meta,
        before,
        beforeSensitive,
        cre: {
          ...cre,
          text: repairCre.text || cre.text,
          agent_id: repairCre.agent_id || cre.agent_id,
        },
        emit,
        firstAccept: accept,
        promoted: repairPart.promoted,
        audit: applied.audit,
      })
      if (!again.ok) {
        await foldLiveAudit(jobId)
        return 'failed'
      }
      applied = again.applied
    } else {
      const detail = applied.detail || '空跑续修后同步失败'
      setStatus(loadJob(jobId)!, 'failed', detail)
      patchJob(jobId, { review_gate: 'auto_failed', last_synced_files: [], synced_files: [] })
      appendEvent(loadJob(jobId)!, { type: 'done', status: 'failed', message: detail })
      return 'failed'
    }
  }

  let compileNote = ''
  try {
    compileNote = await nudgeAfterSync({
      workspace: loadJob(jobId)!.workspace,
      syncedFiles: applied.synced_files || [],
      deletedFiles: applied.deleted_files || [],
    })
  } catch (e) {
    compileNote = `编译刷新跳过：${String(e).slice(0, 120)}`
  }
  patchJob(jobId, { review_gate: null, backend_restart: null, backend_restart_hint: null })
  await sealWithServices(
    jobId,
    applied.synced_files || [],
    applied.deleted_files || [],
    `空跑续修后已同步 ${applied.synced_files?.length || 0} 个文件；${compileNote}`,
  )
  return 'synced'
}

/**
 * 审计可修失败 → Cursor 续修一轮 → 按新 diff 再同步。
 * 仍失败则标 failed（不甩「已完成+审计❌」给用户）。
 */
async function repairAuditAndReapply(opts: {
  jobId: string
  meta: PrepareResult
  before: ReturnType<typeof snapshotSandbox>
  beforeSensitive?: ReturnType<typeof snapshotSensitiveFiles>
  cre: {
    ok: boolean
    text: string
    thinking: string
    agent_id?: string
    run_id?: string
    error?: string
    mocked?: boolean
  }
  emit: (ev: CursorRunEvent) => void
  firstAccept: string[]
  promoted: string[]
  audit?: DeliveryAuditResult
}): Promise<
  | { ok: true; applied: Extract<ApplyResult, { ok: true }> }
  | { ok: false }
> {
  const { jobId, meta, before, beforeSensitive, cre, emit, promoted, audit } = opts
  const cfg = loadConfig()
  const job = loadJob(jobId)
  if (!job?.sandbox_path) return { ok: false }
  const failures = fixableAuditFailures(audit)
  /** 首轮已落盘时：续修走不通也不拦完成（结论只对写码结果负责） */
  const softFromLanded = ():
    | { ok: true; applied: Extract<ApplyResult, { ok: true }> }
    | null => {
    const cur = loadJob(jobId)
    if (!cur) return null
    const synced = Array.isArray(cur.synced_files) ? cur.synced_files : []
    const deleted = Array.isArray(cur.deleted_files) ? cur.deleted_files : []
    if (!synced.length && !deleted.length) return null
    const tip = String(audit?.detail || '交付审计有提示').trim()
    const detail =
      (synced.length ? `已同步 ${synced.length} 个文件` : '') +
      (deleted.length ? `${synced.length ? '，' : ''}删除 ${deleted.length} 个` : '') +
      (tip ? `。${tip}（已按写码结果收口）` : '。已按写码结果收口')
    emit({ type: 'status', message: '审计仍有提示，已按写码结果收口' })
    return {
      ok: true,
      applied: {
        ok: true,
        job_id: jobId,
        synced_files: synced,
        deleted_files: deleted,
        detail,
      },
    }
  }
  if (!failures.length || process.env.CURSOR_CHAT_MOCK === '1') {
    const soft = softFromLanded()
    if (soft) return soft
    const detail = audit?.detail || '交付审计未通过'
    setStatus(loadJob(jobId)!, 'failed', detail)
    appendEvent(loadJob(jobId)!, { type: 'done', status: 'failed', message: detail })
    return { ok: false }
  }
  if (!cre.agent_id && !cfg.cursorApiKey) {
    const soft = softFromLanded()
    if (soft) return soft
    const detail = `${audit?.detail || '交付审计未通过'}（无法续修：无 Agent）`
    setStatus(loadJob(jobId)!, 'failed', detail)
    appendEvent(loadJob(jobId)!, { type: 'done', status: 'failed', message: detail })
    return { ok: false }
  }

  emit({ type: 'status', message: '交付审计未过，自动续修…' })
  setStatus(loadJob(jobId)!, 'running', '审计续修中…')
  const repairCre = await runCursorLocal({
    sandbox: meta.sandbox,
    apiKey: cfg.cursorApiKey,
    prompt: buildAuditRepairPrompt(job.requirement, failures),
    resumeAgentId: cre.agent_id,
    model: cfg.model,
    userPreface: job.requirement,
    ledgerJobId: `${jobId}-audit-repair`,
    onEvent: emit,
    isCancel: () => Boolean(loadJob(jobId)?.cancelled),
  })
  if (loadJob(jobId)?.cancelled || repairCre.error === '已取消') {
    forceCancelJob(jobId)
    return { ok: false }
  }
  if (repairCre.text) {
    patchJob(jobId, {
      assistant_text: clampAssistantText(repairCre.text),
      agent_id: repairCre.agent_id || cre.agent_id || null,
    })
  }

  const after = snapshotSandbox(meta.sandbox)
  const diff = diffSnapshots(before, after)
  const jobAfterRepair = loadJob(jobId)!
  const repairSource = coerceWriteScopeSource(
    jobAfterRepair.write_scope_source,
    jobAfterRepair.write_scope,
  )
  const repairPart = partitionWithPromotions(
    diff.changed,
    jobAfterRepair.write_scope || [],
    repairSource,
  )
  const repairDeleted0 = partitionChangedPaths(diff.deleted, repairPart.scopeOut)
  const repairDeleted =
    repairSource === 'auto'
      ? (() => {
          const softDel = selectAutoScopePromotions(repairDeleted0.deferred)
          const softSet = new Set(softDel.map(normalizeRel))
          return {
            inScope: [
              ...repairDeleted0.inScope,
              ...softDel.filter((p) => !repairDeleted0.inScope.includes(p)),
            ],
            deferred: repairDeleted0.deferred.filter((p) => !softSet.has(normalizeRel(p))),
          }
        })()
      : repairDeleted0
  patchJob(jobId, {
    changed_files: diff.changed,
    deleted_files: diff.deleted,
    deferred_files: repairPart.deferred,
    review_in_scope: repairPart.inScope,
    review_deleted: repairDeleted.inScope,
    review_deferred: [...repairPart.deferred, ...repairDeleted.deferred],
    write_scope: repairPart.scopeOut,
    held_sensitive_files: listHeldSensitiveRels(
      meta.sandbox,
      jobAfterRepair.workspace,
      20,
      beforeSensitive,
    ),
  })

  // 回到 pending_review 才能再 apply
  setStatus(loadJob(jobId)!, 'pending_review', '审计续修后重新同步…')
  patchJob(jobId, { review_gate: 'auto_applying' })
  const accept = [...new Set([...repairPart.inScope, ...repairDeleted.inScope])]
  if (!accept.length) {
    const soft = softFromLanded()
    if (soft) return soft
    const detail = '审计续修后无可同步变更，交付仍未通过'
    setStatus(loadJob(jobId)!, 'failed', detail)
    appendEvent(loadJob(jobId)!, { type: 'done', status: 'failed', message: detail })
    return { ok: false }
  }
  const applied2 = applyJobReview({
    job_id: jobId,
    accept,
    expand_scope: [...promoted, ...repairPart.promoted],
    seal: false,
  })
  if (applied2.ok) {
    emit({ type: 'status', message: '审计续修后已通过 ✅' })
    return { ok: true, applied: applied2 }
  }
  // 指纹假落盘仍硬失败；可修项续修后仍未过但已有写码结果 → 软收口（提示进结论）
  if (applied2.code === 'delivery_audit') {
    const detail = applied2.detail || audit?.detail || '交付审计续修后仍未通过'
    setStatus(loadJob(jobId)!, 'failed', detail)
    appendEvent(loadJob(jobId)!, { type: 'done', status: 'failed', message: detail })
    return { ok: false }
  }
  if (applied2.code === 'audit_repair') {
    const synced = applied2.synced_files || []
    const deleted = applied2.deleted_files || []
    if (synced.length || deleted.length) {
      emit({ type: 'status', message: '审计仍有提示，已按写码结果收口' })
      return {
        ok: true,
        applied: {
          ok: true,
          job_id: jobId,
          synced_files: synced,
          deleted_files: deleted,
          detail:
            (synced.length ? `已同步 ${synced.length} 个文件` : '') +
            (deleted.length ? `${synced.length ? '，' : ''}删除 ${deleted.length} 个` : '') +
            '。审计仍有提示，已按写码结果收口',
        },
      }
    }
    const soft = softFromLanded()
    if (soft) return soft
  }
  const detail = applied2.detail || audit?.detail || '交付审计续修后仍未通过'
  setStatus(loadJob(jobId)!, 'failed', detail)
  appendEvent(loadJob(jobId)!, { type: 'done', status: 'failed', message: detail })
  return { ok: false }
}


async function probeDevPorts(
  workspace: string,
  expect: { frontend: boolean; backend: boolean },
): Promise<{ missing: string[]; line: string }> {
  const fe = expect.frontend ? readFrontendDevPort(workspace) : null
  const be = expect.backend ? readBackendPortFromViteProxy(workspace) : null
  // 无 vite 前后端端口时（如 Gradio 单仓），用项目启动计划里的端口探测
  const appPorts =
    !fe && !be
      ? planProjectServices(workspace, expect)
          .plans.map((p) => ({ label: p.label, port: p.port }))
          .filter((p): p is { label: string; port: number } => typeof p.port === 'number' && p.port > 0)
      : []
  const read = async () => {
    const base = {
      feUp: fe ? await portOpen(fe) : false,
      beUp: be ? await portOpen(be) : false,
      app: [] as boolean[],
    }
    for (const ap of appPorts) {
      base.app.push(await portOpen(ap.port))
    }
    return base
  }
  let snap = await read()
  const down =
    (fe && !snap.feUp) || (be && !snap.beUp) || appPorts.some((_, i) => !snap.app[i])
  if (down) {
    await new Promise((r) => setTimeout(r, 8000))
    snap = await read()
  }
  const missing: string[] = []
  const parts: string[] = []
  if (fe) {
    parts.push(`前端 ${fe}${snap.feUp ? ' 在听' : ' 未监听'}`)
    if (!snap.feUp) missing.push('前端')
  }
  if (be) {
    parts.push(`后端 ${be}${snap.beUp ? ' 在听' : ' 未监听'}`)
    if (!snap.beUp) missing.push('后端')
  }
  for (let i = 0; i < appPorts.length; i++) {
    const ap = appPorts[i]!
    const up = Boolean(snap.app[i])
    parts.push(`${ap.label}${up ? ' 在听' : ' 未监听'}`)
    if (!up) missing.push(ap.label)
  }
  return { missing, line: parts.join('；') }
}

/**
 * 不改代码的开发需求：不拷沙箱，Cursor 按 IDE 的方式在真实项目终端里做。
 * 无文件 diff 是正常结果，禁止再走写码空跑拦截。
 */
function jobOpsTerminal(job: { ops_terminal?: string | null; requirement: string }) {
  const saved = job.ops_terminal
  if (
    saved === 'restart' ||
    saved === 'test' ||
    saved === 'install' ||
    saved === 'logs' ||
    saved === 'env' ||
    saved === 'troubleshoot' ||
    saved === 'generic'
  ) {
    return saved
  }
  return classifyOpsTerminal(job.requirement)
}

function jobWantsRunningService(job: { ops_terminal?: string | null; requirement: string }): boolean {
  if (job.ops_terminal) return job.ops_terminal === 'restart'
  return opsWantsRunningService(job.requirement)
}

async function executeOpsJob(jobId: string): Promise<void> {
  const cfg = loadConfig()
  const emit = bindEmit(jobId)
  let job = loadJob(jobId)
  if (!job) return
  try {
    if (job.cancelled) {
      forceCancelJob(jobId)
      return
    }
    let restartFallback = false
    let restartAttemptDetail = ''
    if (jobWantsRunningService(job)) {
      setStatus(job, 'running', '正在按项目命令重启，不改代码…')
      emit({ type: 'status', message: '本轮是开发操作，不准备写码沙箱' })
      const expectPorts = opsPortExpectation(job.requirement)
      const reportLaunch = (ev: {
        type: 'status' | 'command'
        message?: string
        command?: string
        snippet?: string
        tool_status?: string
        call_id?: string
      }) => {
        if (ev.type === 'status' && ev.message) {
          emit({ type: 'status', message: ev.message })
          return
        }
        if (ev.type === 'command' && ev.command) {
          emit({
            type: 'tool_event',
            name: 'Shell',
            command: ev.command,
            snippet: ev.snippet,
            tool_status: ev.tool_status || 'running',
            call_id: ev.call_id,
          })
        }
      }
      // 与写码交付审计同一条：先拉起，再按端口验收。过了才完成；不过把缺的一侧抛出来，再拉起一次。
      // 缺端口不得再交给 Cursor：Agent 终端里的 nohup 会随会话被回收，结论还会和探测结果打架。
      const maxAuditRounds = 2
      let started = await startRequestedServices(
        job.workspace,
        expectPorts,
        () => Boolean(loadJob(jobId)?.cancelled),
        undefined,
        reportLaunch,
      )
      for (let round = 1; round <= maxAuditRounds; round++) {
        const fresh = loadJob(jobId)
        if (fresh?.cancelled || started.detail === '用户取消') {
          forceCancelJob(jobId)
          return
        }
        if (started.no_commands) break
        emit({ type: 'status', message: '正在验收端口是否在听…' })
        const probe = await probeDevPorts(job.workspace, expectPorts)
        const listened = /在听/.test(probe.line) && !/未监听/.test(probe.line)
        if (!probe.missing.length && (started.ok || listened)) {
          const detail = `验收通过。${probe.line || started.detail}`.trim()
          emit({ type: 'status', message: detail })
          setStatus(loadJob(jobId)!, 'succeeded', detail)
          appendEvent(loadJob(jobId)!, { type: 'done', status: 'succeeded', message: detail })
          return
        }
        const problem = probe.missing.length
          ? `验收未过：${probe.missing.join('、')}没有在听。${probe.line} ${started.detail}`.replace(/\s+/g, ' ').trim()
          : (started.detail || '验收未过：按项目命令拉起后端口仍未响应').replace(/\s+/g, ' ').trim()
        if (round >= maxAuditRounds || launchNeedsSdkRepair(started.detail)) {
          if (launchNeedsSdkRepair(started.detail)) {
            // 缺的是运行模块，同一条命令再拉仍会失败。交给 Cursor 修环境，结束后仍由插件稳拉。
            restartFallback = true
            restartAttemptDetail = problem
            setStatus(loadJob(jobId)!, 'running', '解释器缺模块，改由 Cursor 处理环境…')
            emit({
              type: 'status',
              message: '启动命令已认出，但解释器缺少模块。改由 Cursor 建环境并安装缺的包，随后再由插件稳拉…',
            })
            break
          }
          setStatus(loadJob(jobId)!, 'failed', problem)
          appendEvent(loadJob(jobId)!, { type: 'done', status: 'failed', message: problem })
          return
        }
        emit({
          type: 'status',
          message: `${problem}。按同一项目命令再拉起一次…`,
        })
        setStatus(loadJob(jobId)!, 'running', '验收未过，继续纠错拉起…')
        started = await startRequestedServices(
          job.workspace,
          expectPorts,
          () => Boolean(loadJob(jobId)?.cancelled),
          undefined,
          reportLaunch,
        )
      }
      if (!restartFallback && started.no_commands) {
        // 一张启动命令都没有：才降级 Cursor。已认出命令的失败在上面收口。
        restartFallback = true
        restartAttemptDetail = started.detail
        setStatus(loadJob(jobId)!, 'running', '未认出项目启动命令，改由 Cursor 在项目终端处理…')
        emit({
          type: 'status',
          message: '未认出项目启动命令，改由 Cursor 按 IDE 方式在项目终端继续处理…',
        })
      } else if (!restartFallback && (started.start_failed || !started.no_commands)) {
        // 命令已认出但没拉起来，且日志不是缺模块：不得交给 Cursor
        setStatus(loadJob(jobId)!, 'failed', started.detail)
        appendEvent(loadJob(jobId)!, { type: 'done', status: 'failed', message: started.detail })
        return
      }
    } else {
      const terminalKind = jobOpsTerminal(job)
      setStatus(job, 'running', opsRunningStatus(terminalKind))
      emit({ type: 'status', message: '本轮是开发操作，不准备写码沙箱' })
    }
    job = loadJob(jobId)
    if (!job) return
    const terminalKind = restartFallback ? ('restart' as const) : jobOpsTerminal(job)
    const restartWanted = jobWantsRunningService(job)
    const opsWorkspace = job.workspace
    const opsRequirement = job.requirement
    const opsImages = job.images
    const { toSdkImages } = await import('../images.js')
    const runOpsCursor = async (attemptDetail: string) =>
      runCursorLocal({
        sandbox: opsWorkspace,
        apiKey: cfg.cursorApiKey,
        prompt: buildOpsPrompt({
          requirement: opsRequirement,
          workspace: opsWorkspace,
          restartFallback: restartFallback || restartWanted,
          restartAttemptDetail: attemptDetail,
          terminalKind,
        }),
        model: cfg.model,
        userPreface: opsRequirement,
        images: toSdkImages(opsImages),
        ledgerJobId: jobId,
        phase: 'ops',
        // 重启走 Cursor IDE：允许装依赖/写脚本，心跳续命；绝对上限防永久挂死
        idleMs: restartWanted ? 90_000 : 3 * 60_000,
        absoluteMaxMs: restartWanted ? 12 * 60_000 : 6 * 60_000,
        onEvent: emit,
        isCancel: () => Boolean(loadJob(jobId)?.cancelled),
      })
    let cre = await runOpsCursor(restartAttemptDetail)
    patchJob(jobId, {
      agent_id: cre.agent_id || null,
      run_id: cre.run_id || null,
      assistant_text: clampAssistantText(cre.text || ''),
      thinking_text: clampText(cre.thinking || ''),
      changed_files: [],
      synced_files: [],
      deleted_files: [],
    })
    job = loadJob(jobId)!
    if (job.cancelled || cre.error === '已取消') {
      forceCancelJob(jobId)
      return
    }
    let probe = restartWanted
      ? await probeDevPorts(opsWorkspace, opsPortExpectation(opsRequirement))
      : { missing: [] as string[], line: '' }
    // 重启仍未起来：再给 Cursor 一次完整 IDE 式机会（可装依赖、可写启动脚本）
    const needRestartRetry =
      restartWanted &&
      restartFallback &&
      !Boolean(loadJob(jobId)?.cancelled) &&
      (cre.idle_timed_out || (cre.ok && probe.missing.length > 0) || !cre.ok)
    if (needRestartRetry) {
      const why = cre.idle_timed_out
        ? '上一轮等待超时或依赖安装疑似网络挂死，尚未确认服务在听'
        : probe.missing.length
          ? `上一轮后仍未在听：${probe.line || probe.missing.join('、')}`
          : `上一轮未完成：${cre.error || '无结果'}`
      emit({
        type: 'status',
        message: `${why}。继续按 Cursor IDE 方式处理：可装依赖、可写启动脚本，直到服务起来…`,
      })
      setStatus(loadJob(jobId)!, 'running', '重启未成功，继续由 Cursor 灵活处理…')
      cre = await runOpsCursor(
        `${why}\n请像 Cursor IDE 一样继续排查并处理：先读日志/报错定根因，再针对性装最小依赖、建 venv 或写启动脚本，后台拉起。` +
          `若刚才整包安装挂死或遇 WinError 5：不要重复同一命令；缩小依赖集，或立刻 ask_user_choice 让用户选「项目内 .venv / pip --user / 自行安装」。` +
          `需要密钥或用户决策时必须互动，禁止只把问题抛回；外部依赖不可用则写清根因与可选下一步后收口，不要空等。`,
      )
      patchJob(jobId, {
        agent_id: cre.agent_id || null,
        run_id: cre.run_id || null,
        assistant_text: clampAssistantText(
          [String(loadJob(jobId)?.assistant_text || ''), cre.text || ''].filter(Boolean).join('\n\n'),
        ),
        thinking_text: clampText(cre.thinking || ''),
      })
      job = loadJob(jobId)
      if (!job || job.cancelled || cre.error === '已取消') {
        if (job?.cancelled || cre.error === '已取消') forceCancelJob(jobId)
        return
      }
      probe = await probeDevPorts(opsWorkspace, opsPortExpectation(opsRequirement))
    }
    // Cursor 短会话里 nohup 常被回收：排障后再交回插件 POSIX/Windows 稳拉一次。
    if (restartWanted && probe.missing.length && !Boolean(loadJob(jobId)?.cancelled)) {
      emit({
        type: 'status',
        message: 'Cursor 排障结束后改由插件按项目命令稳拉（脱离会话，避免进程被回收）…',
      })
      setStatus(loadJob(jobId)!, 'running', '插件稳拉前后端…')
      const durable = await startRequestedServices(
        opsWorkspace,
        opsPortExpectation(opsRequirement),
        () => Boolean(loadJob(jobId)?.cancelled),
        undefined,
        (ev) => {
          if (ev.type === 'status' && ev.message) {
            emit({ type: 'status', message: ev.message })
            return
          }
          if (ev.type === 'command' && ev.command) {
            emit({
              type: 'tool_event',
              name: 'Shell',
              command: ev.command,
              snippet: ev.snippet,
              tool_status: ev.tool_status || 'running',
              call_id: ev.call_id,
            })
          }
        },
      )
      if (durable.detail === '用户取消' || Boolean(loadJob(jobId)?.cancelled)) {
        forceCancelJob(jobId)
        return
      }
      probe = await probeDevPorts(opsWorkspace, opsPortExpectation(opsRequirement))
      if (!probe.missing.length) {
        const mutatedAfter = transcriptMutatedProject(cre.transcript || [])
        const detail = mutatedAfter
          ? `已在项目目录完成重启；为启动做了必要处理。${probe.line}`.trim()
          : [durable.detail, probe.line].filter(Boolean).join(' ')
        setStatus(loadJob(jobId)!, 'succeeded', detail)
        appendEvent(loadJob(jobId)!, { type: 'done', status: 'succeeded', message: detail })
        return
      }
    }
    if (!cre.ok && !(restartWanted && !probe.missing.length)) {
      const detail = cre.error || '开发操作未完成'
      setStatus(loadJob(jobId)!, 'failed', detail)
      appendEvent(loadJob(jobId)!, { type: 'done', status: 'failed', message: detail })
      return
    }
    const mutated = transcriptMutatedProject(cre.transcript || [])
    // 非重启降级：改文件一律不采用。重启降级且端口已齐：允许为启动做的最小改动。
    if (mutated && !(restartWanted && restartFallback && !probe.missing.length)) {
      const detail = probe.missing.length
        ? `为启动改过文件，但${probe.missing.join('、')}仍未在听。改动还在磁盘上。${probe.line}`
        : '这次是开发操作，Cursor 已经改到真实项目上的文件，这些改动还在磁盘上，本轮结果不采用。改代码请另说具体要改什么。'
      setStatus(loadJob(jobId)!, 'failed', detail)
      appendEvent(loadJob(jobId)!, { type: 'done', status: 'failed', message: detail })
      return
    }
    if (cre.idle_timed_out && !String(cre.text || '').trim() && probe.missing.length) {
      const detail = probe.line
        ? `重启未完成：等待超时且服务未在听。${probe.line} 请根据结论中的原因处理后，再说「重启服务」。`
        : '重启未完成：等待超时，且没有可用结果。请说明环境后重试。'
      setStatus(loadJob(jobId)!, 'failed', detail)
      appendEvent(loadJob(jobId)!, { type: 'done', status: 'failed', message: detail })
      return
    }
    if (restartWanted && probe.missing.length) {
      const detail =
        `重启未成功：${probe.missing.join('、')}没有在听。${probe.line}` +
        ` 结论应已写清根因与已尝试处理；若仍缺决策（venv/装法/密钥），按结论里的选项回复后再说「重启服务」。`
      setStatus(loadJob(jobId)!, 'failed', detail)
      appendEvent(loadJob(jobId)!, { type: 'done', status: 'failed', message: detail })
      return
    }
    if (!restartWanted && !cre.mocked) {
      const evidenceKind = terminalKind === 'restart' ? 'generic' : terminalKind
      let problem = opsEvidenceProblem(cre.transcript, evidenceKind)
      if (problem) {
        emit({ type: 'status', message: `${problem}。按同一诉求再处理一次…` })
        setStatus(loadJob(jobId)!, 'running', '验收未过，继续纠错…')
        cre = await runOpsCursor(problem)
        patchJob(jobId, {
          agent_id: cre.agent_id || null,
          run_id: cre.run_id || null,
          assistant_text: clampAssistantText(
            [String(loadJob(jobId)?.assistant_text || ''), cre.text || ''].filter(Boolean).join('\n\n'),
          ),
          thinking_text: clampText(cre.thinking || ''),
        })
        if (loadJob(jobId)?.cancelled || cre.error === '已取消') {
          forceCancelJob(jobId)
          return
        }
        if (transcriptMutatedProject(cre.transcript || [])) {
          const detail = '这次是开发操作，纠错时改到了真实项目上的文件，这些改动还在磁盘上，本轮结果不采用。'
          setStatus(loadJob(jobId)!, 'failed', detail)
          appendEvent(loadJob(jobId)!, { type: 'done', status: 'failed', message: detail })
          return
        }
        if (!cre.ok) {
          const detail = cre.error || problem
          setStatus(loadJob(jobId)!, 'failed', detail)
          appendEvent(loadJob(jobId)!, { type: 'done', status: 'failed', message: detail })
          return
        }
        problem = opsEvidenceProblem(cre.transcript, evidenceKind)
        if (problem) {
          setStatus(loadJob(jobId)!, 'failed', problem)
          appendEvent(loadJob(jobId)!, { type: 'done', status: 'failed', message: problem })
          return
        }
      }
    }
    const detail = mutated
      ? `验收通过。已在项目目录完成重启；为启动做了必要处理。${probe.line}`.trim()
      : probe.line
        ? `验收通过。已在项目目录完成开发操作，未改代码。${probe.line}`
        : '验收通过。已在项目目录完成开发操作，未改代码。'
    setStatus(loadJob(jobId)!, 'succeeded', detail)
    appendEvent(loadJob(jobId)!, { type: 'done', status: 'succeeded', message: detail })
  } catch (err) {
    const msg = String(err).slice(0, 500)
    const j = loadJob(jobId)
    if (j && !['succeeded', 'failed', 'cancelled'].includes(j.status)) {
      setStatus(j, 'failed', msg)
      appendEvent(loadJob(jobId)!, { type: 'done', status: 'failed', message: msg.slice(0, 300) })
    }
  }
}

async function executeJob(jobId: string): Promise<void> {
  let job = loadJob(jobId)
  if (!job) return
  const cfg = loadConfig()
  const emit = bindEmit(jobId)

  // 跨 session 偏好：加载 + 记录 model 选择（如果用户改了）
  const prefs = loadPreferences(cfg.dataRoot)
  rememberModel(cfg.dataRoot, cfg.model)
  // 简易 cache：workspace → ProjectStack，detectProject 只跑一次
  let _psCache: ProjectStack | null = null
  const psForJob = (_ws: string) => {
    if (_psCache) return _psCache
    _psCache = detectProject(_ws)
    return _psCache
  }

  try {
    if (job.cancelled) {
      setStatus(job, 'cancelled', '用户取消')
      return
    }

    const workKind =
      job.work_kind === 'ops' || job.work_kind === 'code' ? job.work_kind : classifyWork(job.requirement)
    if (workKind === 'ops') {
      await executeOpsJob(jobId)
      return
    }

    setStatus(job, 'running', '准备工作区…')

    const parent = job.parent_job_id ? loadJob(job.parent_job_id) : null
    let parentSummary = ''
    let resumeAgentId: string | null = null
    let parentSandbox: string | null = null
    if (parent) {
      parentSummary = compactParentHandoff(parent)
      const link = codingParentLink(parent)
      resumeAgentId = link.resumeAgentId
      parentSandbox = link.parentSandbox
      patchJob(jobId, { continue_count: (parent.continue_count || 0) + 1 })
    }

    const hintRels = parent
      ? [...(parent.synced_files || []), ...(parent.changed_files || []), ...(parent.write_scope || [])]
          .map(normalizeRel)
          .filter(Boolean)
          .slice(0, 40)
      : []
    const resolved = resolveScopeForJob({
      workspace: job.workspace,
      cfgScope: cfg.writeScope,
      hintRels,
    })
    const writeScope = resolved.scope
    patchJob(jobId, {
      write_scope: writeScope,
      write_scope_source: resolved.source,
    })
    if (resolved.source === 'auto' && writeScope.length) {
      appendEvent(loadJob(jobId)!, {
        type: 'status',
        message: `可写范围（项目画像）：${writeScope.slice(0, 6).join(', ')}${writeScope.length > 6 ? '…' : ''}`,
      })
    }

    const meta = await prepareSandboxForJob({
      dataRoot: cfg.dataRoot,
      jobId,
      targetWorkspace: job.workspace,
      writeScope,
      parentSandbox,
      onProgress: (msg: string) => {
        const j = loadJob(jobId)
        if (j) setStatus(j, 'running', msg)
      },
    })
    patchJob(jobId, {
      sandbox_path: meta.sandbox,
      sandbox_skipped_files: meta.skipped_files || [],
    })
    {
      if (meta.mode === 'inplace') {
        emit({ type: 'status', message: '工作区就绪' })
      } else {
        let extra = ''
        if (meta.mode === 'reuse') {
          extra = ` · 父克隆 ${meta.parent_files ?? '?'} · 刷新 ${meta.refreshed_files ?? '?'}`
        } else if (meta.mode === 'sparse' && (meta.context_files || 0) > 0) {
          extra = ` · 写范围 ${meta.scope_files ?? '?'} + 只读上下文 ${meta.context_files}`
        }
        emit({ type: 'status', message: `沙箱就绪（${meta.mode} · ${meta.copied_files} 文件${extra}）` })
      }
    }

    job = loadJob(jobId)!
    if (job.cancelled) {
      setStatus(job, 'cancelled', '用户取消')
      return
    }

    // ========== 删除分支 ①：预检跳过 Cursor ==========
    // 删除 intent → 本机工程读盘核验是否已达成。skip_cursor=True → 零成本成功返回。
    const deletePreflight = isDeleteIntent(job.requirement)
      ? auditDeleteTarget(job.workspace, job.requirement)
      : null
    if (deletePreflight?.skip_cursor) {
      const delivery = buildEngineDeleteDelivery(
        job.requirement,
        { forced_deletes: [], patched: [], detail: '' },
        { mode: 'already_done' },
      )
      setStatus(job, 'succeeded', delivery)
      patchJob(jobId, {
        assistant_text: delivery,
        synced_files: [] as string[],
        deleted_files: [] as string[],
        review_deleted: [] as string[],
        review_deferred: [] as string[],
      })
      appendEvent(loadJob(jobId)!, { type: 'done', status: 'succeeded', message: delivery })
      emit({ type: 'status', message: `预检发现「${deletePreflight.feature}」已清除，跳过 Cursor` })
      return
    }
    if (deletePreflight) {
      emit({ type: 'status', message: `删除预检发现残留 ${deletePreflight.checks.length} 处，将调用 Cursor 定位清单` })
    }

    const before = snapshotSandbox(meta.sandbox)
    const beforeSensitive = snapshotSensitiveFiles(meta.sandbox)
    const { copyImagesIntoSandbox, toSdkImages } = await import('../images.js')
    const imageRels = copyImagesIntoSandbox(job.images, meta.sandbox)
    const sdkImages = toSdkImages(job.images)
    if (sdkImages.length) {
      emit({ type: 'status', message: `已附带 ${sdkImages.length} 张图给 Cursor（多模态）` })
    }
    // 记录本次 workspace 的 stack + cmd 偏好（只追加不覆盖）
    const ps = psForJob(job.workspace)
    rememberProjectStack(cfg.dataRoot, job.workspace, ps)
    const prefsHint = formatPrefsForPrompt(prefs, job.workspace)

    const prompt = buildPrompt({
      requirement: job.requirement,
      workspaceHint: job.workspace,
      parentSummary: parentSummary || undefined,
      imageSandboxRels: imageRels,
      prefsHint,
    })

    setStatus(job, 'running', 'Cursor 正在改码…')
    const cre = await runCursorLocal({
      sandbox: meta.sandbox,
      apiKey: cfg.cursorApiKey,
      prompt,
      resumeAgentId,
      model: cfg.model,
      userPreface: job.requirement,
      images: sdkImages,
      ledgerJobId: jobId,
      onEvent: emit,
      isCancel: () => Boolean(loadJob(jobId)?.cancelled),
      // 清单-only 允许 0 diff；普通写码禁止只读空跑
      forceDiskWrites: !isInventoryOnlyRequirement(job.requirement),
    })

    patchJob(jobId, {
      agent_id: cre.agent_id || null,
      run_id: cre.run_id || null,
    })

    job = loadJob(jobId)!
    if (job.cancelled || (!cre.ok && cre.error === '已取消')) {
      forceCancelJob(jobId)
      return
    }

    // 正式工程禁止 Mock 落盘：误继承 CURSOR_CHAT_MOCK 时不得把 .cursor-chat-mock.md 同步进真仓库
    if (cre.mocked && !allowMockDelivery()) {
      const detail =
        '写码进入了 Mock 模式，已中止同步以免污染工程。请完全退出客户端后重开，确认未设置 CURSOR_CHAT_MOCK 后再试。'
      emit({ type: 'error', message: detail })
      setStatus(loadJob(jobId)!, 'failed', detail)
      patchJob(jobId, {
        assistant_text: cre.text || '',
        review_gate: null,
        last_synced_files: [],
        synced_files: [],
      })
      appendEvent(loadJob(jobId)!, { type: 'done', status: 'failed', message: detail })
      return
    }

    // ========== 删除分支 ②：Cursor 结束 → 解析清单 → 引擎强制执行 ==========
    // 只有删除 intent 才走。普通写码任务不受影响。
    if (deletePreflight && cre.ok) {
      // Cursor 终稿表明"目标已达成/无需再改" → 验尸确认后 already_done 收工
      if (deliveryIndicatesAlreadyDone(cre.text || '')) {
        const verify = verifyDeleteOnTarget(job.workspace, job.requirement)
        if (verify.ok) {
          const delivery = buildEngineDeleteDelivery(
            job.requirement,
            { forced_deletes: [], patched: [], detail: '' },
            { mode: 'already_done' },
          )
          await enterReviewFromDiff(
            jobId,
            meta,
            before,
            { ...cre, text: delivery },
            beforeSensitive,
          )
          return
        }
      }

      // 解析 Cursor 删除清单 + 校验 + 引擎强制执行
      const cursorPlan = parseDeletePlanFromText(cre.text || '')
      const { approved, rejected } = validateDeletePlan(
        cursorPlan, job.requirement, job.workspace,
        { write_scope: job.write_scope, assistant_text: cre.text || '' },
      )
      if (rejected.length) emit({
        type: 'status',
        message: `删除清单：批准 ${approved.length} 个，拒绝 ${rejected.length} 个`,
      })

      const rec = reconcileDeleteArtifacts({
        sandbox: meta.sandbox,
        target: job.workspace,
        requirement: job.requirement,
        assistant_text: cre.text || '',
        explicit_planned: approved.length ? approved : undefined,
        onStatus: (msg: string) => emit({ type: 'status', message: msg }),
      })

      // 引擎已删 sandbox 文件 → diffSnapshots 会自动记为 deleted
      if (rec.forced_deletes.length || rec.patched.length) {
        emit({
          type: 'status',
          message: `引擎删除 ${rec.forced_deletes.length} 个文件 + 修补 ${rec.patched.length} 个接线文件`,
        })
      }
      // 仅当引擎确实删/补了文件时，才用引擎 delivery 覆盖 Cursor 文案。
      // 禁止 checks=[]（含 feature_unknown）空套「已下线」——会把「新增…含 CRUD 删除字样」打成假成功。
      if (rec.forced_deletes.length > 0 || rec.patched.length > 0) {
        const finalMode: 'engine_first' | 'cursor_plan' = cursorPlan.length > 0 ? 'cursor_plan' : 'engine_first'
        const delivery = buildEngineDeleteDelivery(job.requirement, rec, { mode: finalMode })
        cre.text = delivery
      }
    }

    // ========== 质量链（非删除任务才跑） ==========
    if (!deletePreflight && cre.ok) {
      // 先算一次 diff，拿到 changed 列表供质量链使用
      const afterSandbox = snapshotSandbox(meta.sandbox)
      let diff = diffSnapshots(before, afterSandbox)
      let changed = diff.changed
      const deleted = diff.deleted
      const ps = psForJob(job.workspace)
      const mockMode = process.env.CURSOR_CHAT_MOCK === '1'

      // ① 质量门控（静态扫描，10ms 级）
      if (!mockMode && !process.env.CURSOR_CHAT_SKIP_QUALITY) {
        emit({ type: 'status', message: '质量门控：扫描 diff…' })
        const qr = runQualityGate(meta.sandbox, changed, deleted)
        patchJob(jobId, { quality_report: qr })
        job = loadJob(jobId)!
        emit({
          type: 'status',
          message: `质量门控：${qr.status.toUpperCase()} 分=${qr.score} 问题=${qr.issues.length}`,
        })
      }

      // ② 编译验证闭环 + 失败续修一轮（失败写入 verify_ok=false，阻断自动同步）
      // 删除/删改主导：跳过全量 test；超时禁止扩范围续修（避免为删几个文件去改测试基建）。
      let verifyOk = false
      /** 轻量验证（跳过全量 test）标记，仅影响文案与超时扩修策略。 */
      let lightVerify = false
      if (!mockMode && !shouldSkipVerify(ps) && cre.agent_id) {
        if (!process.env.CURSOR_CHAT_SKIP_VERIFY) {
          const light = decideLightVerify({
            requirement: job.requirement,
            changed,
            deleted,
            isDeleteIntent: isDeleteIntent(job.requirement),
          })
          lightVerify = light.light
          const verifyOpts = {
            isCancel: () => Boolean(loadJob(jobId)?.cancelled),
            skipKinds: light.skipKinds,
            onProgress: (p: {
              kind: string
              cmd: string
              elapsedMs: number
              phase: string
              ok?: boolean
              exit?: number
            }) => {
              if (loadJob(jobId)?.cancelled) return
              const sec = Math.max(0, Math.round(p.elapsedMs / 1000))
              const shortCmd = String(p.cmd || '').slice(0, 72)
              let message = ''
              if (p.phase === 'start') {
                message = `编译验证进行中：${p.kind} · ${shortCmd}`
              } else if (p.phase === 'tick') {
                message = `编译验证仍在跑：${p.kind} · 已 ${sec}s · ${shortCmd}`
              } else if (p.phase === 'done') {
                message = p.ok
                  ? `编译验证段完成：${p.kind} · ${sec}s`
                  : `编译验证段失败：${p.kind} · exit=${p.exit ?? '?'} · ${sec}s`
              }
              if (!message) return
              patchJob(jobId, { detail: message })
              emit({ type: 'status', message })
            },
          }
          if (light.light) {
            emit({ type: 'status', message: light.reason })
            patchJob(jobId, { detail: light.reason })
          }
          emit({ type: 'status', message: `编译验证：${describeProject(ps)}` })
          patchJob(jobId, { detail: `编译验证：${describeProject(ps)}` })
          let vr = await verifyInSandbox(meta.sandbox, ps, verifyOpts)
          verifyOk = vr.ok
          // 记录失败到偏好，下次自动规避
          if (!vr.ok) recordFailures(cfg.dataRoot, job.workspace, vr.parsedErrors, 'verify')
          const timedOut = !vr.ok && isVerifyTimeout(vr)
          // 超时 + 删除/删改：禁止拉 Cursor 去改测试基建扩大改动面
          const skipTimeoutExpand =
            timedOut && (light.light || isDeleteIntent(job.requirement))
          if (skipTimeoutExpand) {
            emit({
              type: 'status',
              message: '验证超时且为删除/删改主导：跳过扩范围续修，保留已有改动进入审阅 ⚠️',
            })
            patchJob(jobId, { detail: '删除/删改：已跳过超时扩修，请人工抽测后同步' })
            verifyOk = false
          } else if (!vr.ok && vr.firstFailureSummary && changed.length > 0) {
            // 续修一轮：build/断言失败可修；超时仍禁止二次全量 test
            // 删除类续修：只修编译/引用，禁止动 conftest/种子
            emit({
              type: 'status',
              message: timedOut
                ? '验证超时，Cursor 续修一轮（禁止再跑全量慢测）…'
                : light.light
                  ? '轻量验证未过，Cursor 最小续修（禁止改测试基建）…'
                  : '编译失败，Cursor 续修一轮…',
            })
            const impactHint = buildImpactHintForChangedFiles(changed)
            const deleteRepairGuard =
              light.light || isDeleteIntent(job.requirement)
                ? `\n【硬性·删除/删改】只修与本次删除直接相关的编译/引用错误；禁止改 conftest、种子、TestClient、全局测试基建；禁止扩大删除范围。\n`
                : ''
            const retryPrompt =
              (timedOut
                ? `编译验证超时（套件过慢被中止），请按下列约束续修，避免再次卡死。\n\n`
                : `编译验证失败，请修复后重新输出完整代码。\n\n`) +
              deleteRepairGuard +
              buildVerifyHints(vr) +
              impactHint +
              `\n【原始诉求】\n${job.requirement}`
            const retryCre = await runCursorLocal({
              sandbox: meta.sandbox,
              apiKey: cfg.cursorApiKey,
              prompt: retryPrompt,
              resumeAgentId: cre.agent_id,
              model: cfg.model,
              userPreface: job.requirement,
              ledgerJobId: `${jobId}-retry`,
              onEvent: emit,
              isCancel: () => Boolean(loadJob(jobId)?.cancelled),
            })
            if (retryCre.ok) {
              cre.text = retryCre.text || cre.text
              if (timedOut || light.light) {
                emit({
                  type: 'status',
                  message: timedOut
                    ? '超时续修后：跳过二次全量测试，仅复验 build/typecheck…'
                    : '删除/删改续修后：仍跳过全量测试，仅复验 build/typecheck…',
                })
                vr = await verifyInSandbox(meta.sandbox, ps, {
                  ...verifyOpts,
                  skipKinds: ['test'],
                })
                if (!vr.ok) recordFailures(cfg.dataRoot, job.workspace, vr.parsedErrors, 'verify')
                if (timedOut) {
                  verifyOk = false
                  emit({
                    type: 'status',
                    message: vr.ok
                      ? '超时续修后 build/typecheck 通过；全量测试已跳过以免卡死，请人工抽测 ⚠️'
                      : '续修后 build/typecheck 仍未通过，保持原状 ⚠️',
                  })
                  patchJob(jobId, {
                    detail: '验证超时自愈：已续修并跳过二次全量测试',
                  })
                } else {
                  verifyOk = vr.ok
                  emit({
                    type: 'status',
                    message: vr.ok
                      ? '轻量续修后验证通过（已跳过全量测试）✅'
                      : '轻量续修后仍未通过，保持原状 ⚠️',
                  })
                }
              } else {
                vr = await verifyInSandbox(meta.sandbox, ps, verifyOpts)
                verifyOk = vr.ok
                if (!vr.ok) recordFailures(cfg.dataRoot, job.workspace, vr.parsedErrors, 'verify')
                emit({
                  type: 'status',
                  message: vr.ok ? '续修后验证通过 ✅' : '续修后仍未通过，保持原状 ⚠️',
                })
              }
            } else if (timedOut) {
              emit({
                type: 'status',
                message: '验证超时且续修未完成；已跳过二次全量测试以免卡死 ⚠️',
              })
              patchJob(jobId, { detail: '验证超时：续修未完成，已跳过二次全量测试' })
            }
          } else if (vr.ok) {
            emit({
              type: 'status',
              message: light.light
                ? '轻量验证通过（已跳过全量测试）✅'
                : '编译验证通过 ✅',
            })
          }
          patchJob(jobId, { verify_ok: verifyOk })
          // 更新 diff（续修后 sandbox 可能变了）
          const afterRetry = snapshotSandbox(meta.sandbox)
          diff = diffSnapshots(before, afterRetry)
          changed = diff.changed
        }
      }

      // ②b 沙箱交付预检：默认只扫、不拉 Cursor 续修（写码节点禁止延伸改码）。
      // 显式 CURSOR_CHAT_ENABLE_AUDIT_REPAIR=1 才自动续修。
      if (!mockMode && cre.agent_id && changed.length > 0 && !process.env.CURSOR_CHAT_SKIP_AUDIT_REPAIR) {
        const pageSize = verifyPageSizeContractOnTarget(meta.sandbox, {
          synced_files: changed,
          backendRoot: job.workspace,
        })
        const api = verifyApiMountedOnTarget(meta.sandbox, job.requirement, {
          synced_files: changed,
        })
        const schema = verifySchemaDriftOnTarget(job.workspace, {
          synced_files: changed,
          modelRoot: meta.sandbox,
          dbRoot: job.workspace,
        })
        const preFails: { name: string; detail: string }[] = []
        if (!pageSize.ok) preFails.push({ name: 'param_contract', detail: pageSize.detail })
        if (!api.ok && api.detail) preFails.push({ name: 'api_mount', detail: api.detail })
        if (!schema.ok) preFails.push({ name: 'schema_drift', detail: schema.detail })
        if (preFails.length) {
          const allowRepair = process.env.CURSOR_CHAT_ENABLE_AUDIT_REPAIR === '1'
          if (!allowRepair) {
            emit({
              type: 'status',
              message: `沙箱审计有提醒（${preFails.map((f) => f.name).join('、')}），写码节点不延伸续修`,
            })
            patchJob(jobId, { detail: '审计提醒已记录，跳过延伸续修' })
          } else {
            emit({ type: 'status', message: '沙箱审计未过，自动续修…' })
            patchJob(jobId, { detail: '沙箱审计续修中…' })
            const repairCre = await runCursorLocal({
              sandbox: meta.sandbox,
              apiKey: cfg.cursorApiKey,
              prompt: buildAuditRepairPrompt(job.requirement, preFails),
              resumeAgentId: cre.agent_id,
              model: cfg.model,
              userPreface: job.requirement,
              ledgerJobId: `${jobId}-pre-audit-repair`,
              onEvent: emit,
              isCancel: () => Boolean(loadJob(jobId)?.cancelled),
            })
            if (repairCre.ok) {
              cre.text = repairCre.text || cre.text
              const afterPre = snapshotSandbox(meta.sandbox)
              diff = diffSnapshots(before, afterPre)
              changed = diff.changed
              const pageSize2 = verifyPageSizeContractOnTarget(meta.sandbox, {
                synced_files: changed,
                backendRoot: job.workspace,
              })
              const api2 = verifyApiMountedOnTarget(meta.sandbox, job.requirement, {
                synced_files: changed,
              })
              const schema2 = verifySchemaDriftOnTarget(job.workspace, {
                synced_files: changed,
                modelRoot: meta.sandbox,
                dbRoot: job.workspace,
              })
              const stillBad =
                (!pageSize2.ok ? 1 : 0) + (!api2.ok && api2.detail ? 1 : 0) + (!schema2.ok ? 1 : 0)
              emit({
                type: 'status',
                message: stillBad
                  ? '沙箱审计续修后仍有问题，将在同步后再次审计续修'
                  : '沙箱审计续修完成，继续后续检查…',
              })
            }
          }
        }
      }

      // ③ 自动格式化（prettier/ruff/gofmt）— 本地命令，不拉 Cursor
      if (!mockMode && !process.env.CURSOR_CHAT_SKIP_FMT) {
        try {
          const fmtCmd = ps.fmtCmds[0]
          if (fmtCmd) {
            emit({ type: 'status', message: `自动格式化：${fmtCmd}` })
            const sc = require('node:child_process').spawnSync(fmtCmd, [], {
              cwd: meta.sandbox, timeout: 60000,
            })
            if (sc.status === 0) emit({ type: 'status', message: '格式化完成 ✅' })
          }
        } catch { /* 格式化失败不致命 */ }
      }

      // ④⑤ 自动写测 / 自我评估：默认关闭（须 ENABLE_*=1）。写码节点只改码+宿主验证，不延伸二轮 SDK。
      if (
        !mockMode &&
        process.env.CURSOR_CHAT_ENABLE_AUTO_TEST === '1' &&
        !process.env.CURSOR_CHAT_SKIP_AUTO_TEST
      ) {
        if (verifyOk && ps.testCmds.length > 0 && changed.length > 0 && changed.length <= 5 && cre.agent_id) {
          emit({ type: 'status', message: '自动写测试：让 Cursor 补 2-3 个用例…' })
          patchJob(jobId, { detail: '自动写测试中…' })
          const testPrompt =
            `请为本次改动补 2-3 个单元测试用例（放在仓库已有 test 目录，沿用现有测试框架风格）。\n` +
            `写完后请自己跑一次 ${ps.testCmds[0]} 确认通过。\n\n` +
            `【本次改动文件】\n${changed.join('\n')}\n\n` +
            `【原始诉求】\n${job.requirement}`
          const testCre = await runCursorLocal({
            sandbox: meta.sandbox,
            apiKey: cfg.cursorApiKey,
            prompt: testPrompt,
            resumeAgentId: cre.agent_id,
            model: cfg.model,
            userPreface: job.requirement,
            ledgerJobId: `${jobId}-test`,
            onEvent: emit,
            isCancel: () => Boolean(loadJob(jobId)?.cancelled),
          })
          if (testCre.ok) {
            emit({ type: 'status', message: '自动写测试完成 ✅' })
          }
        }
      }

      if (
        !mockMode &&
        process.env.CURSOR_CHAT_ENABLE_SELF_EVAL === '1' &&
        !process.env.CURSOR_CHAT_SKIP_SELF_EVAL
      ) {
        if (verifyOk && ps.testCmds.length > 0 && changed.length > 0 && changed.length <= 10 && cre.agent_id) {
          emit({ type: 'status', message: '自我评估：Cursor 自检边界/异常/测试…' })
          patchJob(jobId, { detail: '自我评估进行中…' })
          const impactHint = buildImpactHintForChangedFiles(changed)
          const evalPrompt =
            `请自检本次改动：\n` +
            `1. 有没有遗漏边界条件？（空值/错误分支/异常处理）\n` +
            `2. 有没有可以补的测试用例？\n` +
            `3. 有没有明显的代码坏味道？\n` +
            `如发现问题，直接修复；如无问题，输出"自检通过"。\n\n` +
            impactHint +
            `\n【本次改动文件】\n${changed.join('\n')}\n\n` +
            `【原始诉求】\n${job.requirement}`
          for (let round = 0; round < 2; round++) {
            const evalCre = await runCursorLocal({
              sandbox: meta.sandbox,
              apiKey: cfg.cursorApiKey,
              prompt: evalPrompt,
              resumeAgentId: cre.agent_id,
              model: cfg.model,
              userPreface: job.requirement,
              ledgerJobId: `${jobId}-eval${round}`,
              onEvent: emit,
              isCancel: () => Boolean(loadJob(jobId)?.cancelled),
            })
            if (!evalCre.ok) break
            const vr = await verifyInSandbox(meta.sandbox, ps, {
              isCancel: () => Boolean(loadJob(jobId)?.cancelled),
            })
            if (!vr.ok) {
              emit({ type: 'status', message: `自评后验证失败，放弃本轮（${round + 1}/2）` })
              break
            }
            emit({ type: 'status', message: `自评第 ${round + 1} 轮通过 ✅` })
            patchJob(jobId, { detail: `自评第 ${round + 1} 轮通过` })
          }
        }
      } else if (verifyOk) {
        emit({ type: 'status', message: '写码节点收口：跳过自动写测与自我评估' })
        patchJob(jobId, {
          detail: lightVerify ? '轻量验证通过，进入审阅' : '验证通过，进入审阅',
        })
      }

      // ⑥ 质量报告追加到 assistant_text
      const finalJob = loadJob(jobId)!
      const finalQr = finalJob.quality_report
      if (finalQr) {
        const oldText = cre.text || ''
        const issueCount = finalQr.issues.length
        const qBlock =
          `\n\n---\n\n**质量门控**：${finalQr.status.toUpperCase()}（${finalQr.score}/100）\n` +
          `改动 ${finalQr.changedFileCount} 文件 / ${finalQr.totalLineCount} 行\n` +
          (issueCount > 0
            ? `\n**问题清单（${issueCount} 项）**：\n${finalQr.issues.slice(0, 10).map(
                (i) => `- ${i.severity === 'red' ? '🔴' : '🟡'} ${i.file}:${i.line} ${i.kind} — ${i.detail}`,
              ).join('\n')}\n`
            : '\n**无问题** ✅\n')
        cre.text = oldText + qBlock
      }
    }

    // ========== 质量 red / 编译失败 → enterReviewFromDiff 内改人工审 ==========
    const preSync = loadJob(jobId)!
    const qr = preSync.quality_report
    if (qr?.status === 'red') {
      emit({
        type: 'status',
        message: `🚨 质量红色预警，已阻止自动同步，请人工审完再决定是否 apply`,
      })
    } else if (preSync.verify_ok === false) {
      emit({
        type: 'status',
        message: `🚨 沙箱编译验证未通过，已阻止自动同步，请人工审完再决定是否 apply`,
      })
    }

    await enterReviewFromDiff(jobId, meta, before, cre, beforeSensitive)
  } catch (err) {
    const msg = String(err)
    const j = loadJob(jobId)
    if (j) {
      setStatus(j, 'failed', msg.slice(0, 500))
      appendEvent(loadJob(jobId)!, { type: 'done', status: 'failed', message: msg.slice(0, 300) })
    }
  }
}

async function executeSteer(jobId: string, message: string): Promise<void> {
  const cfg = loadConfig()
  const emit = bindEmit(jobId)
  let job = loadJob(jobId)
  if (!job || !job.sandbox_path) return

  try {
    setStatus(job, 'running', '追问续跑 Cursor…')
    const before = snapshotSandbox(job.sandbox_path)
    const beforeSensitive = snapshotSensitiveFiles(job.sandbox_path)
    const steerPrefs = loadPreferences(cfg.dataRoot)
    const prompt = buildPrompt({
      requirement: message,
      workspaceHint: job.workspace,
      parentSummary: (job.last_synced_files || job.review_in_scope || []).slice(0, 40).join('\n'),
      prefsHint: formatPrefsForPrompt(steerPrefs, job.workspace),
    })
    const cre = await runCursorLocal({
      sandbox: job.sandbox_path,
      apiKey: cfg.cursorApiKey,
      prompt,
      resumeAgentId: job.agent_id,
      model: cfg.model,
      userPreface: message,
      ledgerJobId: `${jobId}-steer`,
      onEvent: emit,
      isCancel: () => Boolean(loadJob(jobId)?.cancelled),
    })
    patchJob(jobId, {
      agent_id: cre.agent_id || job.agent_id,
      run_id: cre.run_id || job.run_id,
      continue_count: (job.continue_count || 0) + 1,
      requirement: `${job.requirement}\n\n【追问】${message}`,
    })
    job = loadJob(jobId)!
    if (job.cancelled || (!cre.ok && cre.error === '已取消')) {
      forceCancelJob(jobId)
      return
    }
    await enterReviewFromDiff(
      jobId,
      { sandbox: job.sandbox_path!, mode: 'sparse', copied_files: 0, total_bytes: 0 },
      before,
      cre,
      beforeSensitive,
    )
  } catch (err) {
    const msg = String(err).slice(0, 500)
    setStatus(loadJob(jobId)!, 'failed', msg)
    appendEvent(loadJob(jobId)!, { type: 'done', status: 'failed', message: msg })
  }
}

export type ApplyResult =
  | { ok: true; job_id: string; synced_files: string[]; deleted_files: string[]; detail: string }
  | {
      ok: false
      detail: string
      code?: string
      synced_files?: string[]
      deleted_files?: string[]
      /** code=audit_repair 时带回，供调用方续修后再同步 */
      audit?: DeliveryAuditResult
    }

/**
 * 审后同步。expand_scope 经前缀归一化 + 敏感路径拒绝后并入本次可选范围。
 */
export function applyJobReview(opts: {
  job_id: string
  accept: string[]
  reject?: string[]
  expand_scope?: string[]
  /** false：只落盘，由调用方再跑 Cursor 终端确认并写终态 */
  seal?: boolean
}): ApplyResult {
  const job = loadJob(opts.job_id)
  if (!job) return { ok: false, detail: '任务不存在', code: 'job_missing' }
  if (job.status !== 'pending_review') {
    return { ok: false, detail: `任务状态不是 pending_review（当前 ${job.status}）`, code: 'bad_status' }
  }
  if (!job.sandbox_path) {
    return { ok: false, detail: '缺少 sandbox_path', code: 'no_sandbox' }
  }

  const expand = normalizeWriteScope(opts.expand_scope || [])
  for (const e of expand) {
    const rel = e.replace(/\/$/, '')
    if (isSensitiveRel(rel)) {
      return { ok: false, detail: `expand_scope 含敏感路径，已拒绝：${e}`, code: 'sensitive' }
    }
  }
  const effectiveScope = normalizeWriteScope([...(job.write_scope || []), ...expand])

  const acceptRaw = (opts.accept || []).map(normalizeRel).filter(Boolean)
  const rejectSet = new Set((opts.reject || []).map(normalizeRel).filter(Boolean))
  const accept = [...new Set(acceptRaw)].filter((p) => !rejectSet.has(p))

  const changedAllowed = new Set([
    ...(job.review_in_scope || job.changed_files || []),
    ...(job.review_deferred || job.deferred_files || []),
  ])
  const deletedAllowed = new Set([...(job.review_deleted || [])])
  for (const d of job.deleted_files || []) {
    if (pathInScope(d, effectiveScope)) deletedAllowed.add(normalizeRel(d))
  }
  for (const c of job.changed_files || []) {
    if (pathInScope(c, effectiveScope)) changedAllowed.add(normalizeRel(c))
  }

  const toSync: string[] = []
  const toDelete: string[] = []
  for (const p of accept) {
    if (isSensitiveRel(p)) {
      return { ok: false, detail: `拒绝同步敏感路径：${p}`, code: 'sensitive' }
    }
    // 运行中 SQLite 常被占用；跳过库文件，继续同步代码，避免整单 failed
    if (isLocalDbRel(p)) continue
    if (!pathInScope(p, effectiveScope) && effectiveScope.length) {
      return {
        ok: false,
        detail: `路径不在允许范围（可 expand_scope）：${p}`,
        code: 'out_of_scope',
      }
    }
    if (deletedAllowed.has(p) || (job.deleted_files || []).map(normalizeRel).includes(p)) {
      toDelete.push(p)
      continue
    }
    if (!changedAllowed.has(p) && !(job.changed_files || []).map(normalizeRel).includes(p)) {
      return { ok: false, detail: `不在本次变更列表：${p}`, code: 'not_in_diff' }
    }
    toSync.push(p)
  }

  if (!toSync.length && !toDelete.length) {
    setStatus(job, 'succeeded', '未勾选任何文件，未同步')
    patchJob(job.id, { synced_files: [], last_synced_files: [] })
    appendEvent(loadJob(job.id)!, {
      type: 'done',
      status: 'succeeded',
      message: '未勾选同步',
    })
    return { ok: true, job_id: job.id, synced_files: [], deleted_files: [], detail: '未勾选任何文件' }
  }

  setStatus(loadJob(job.id)!, 'syncing', '正在按勾选同步…')
  try {
    let synced: string[] = []
    if (toSync.length) {
      synced = syncChangedToTarget(job.sandbox_path, job.workspace, toSync)
    }
    const unlinked = toDelete.length ? applyDeletesToTarget(job.workspace, toDelete) : []
    // 直改场景文件往往已不在盘上，unlink 返回空；仍按「目标已不存在」认删除
    const deleted = deliveredDeleteRels(job.workspace, toDelete, unlinked)
    const deferredLeft = (job.changed_files || []).filter(
      (p) => !synced.includes(normalizeRel(p)) && !toDelete.includes(normalizeRel(p)),
    )
    const audit = runDeliveryAudit({
      workspace: job.workspace,
      sandbox: job.sandbox_path,
      requirement: job.requirement,
      synced_files: synced,
      deleted_files: deleted,
      deferred_files: deferredLeft,
      assistant_text: job.assistant_text,
    })
    const settled = settleBackendRestartAfterSync({
      workspace: job.workspace,
      syncedFiles: synced,
      deletedFiles: deleted,
    })
    if (auditBlocksDelivery(audit)) {
      const detail = audit.detail
      patchJob(job.id, {
        write_scope: effectiveScope,
        synced_files: synced,
        last_synced_files: synced,
        deferred_files: deferredLeft,
        delivery_audit: audit,
        review_gate: null,
        backend_restart: null,
        backend_restart_hint: settled.hint || null,
      })
      setStatus(loadJob(job.id)!, 'failed', detail)
      appendEvent(loadJob(job.id)!, { type: 'done', status: 'failed', message: detail })
      return {
        ok: false,
        detail,
        code: 'delivery_audit',
        synced_files: synced,
        deleted_files: deleted,
      }
    }
    // 可修审计失败：先落盘证据（含删除），交调用方 Cursor 续修后再同步
    if (auditNeedsRepair(audit)) {
      patchJob(job.id, {
        write_scope: effectiveScope,
        synced_files: synced,
        last_synced_files: synced,
        deleted_files: deleted,
        deferred_files: deferredLeft,
        delivery_audit: audit,
        backend_restart: null,
        backend_restart_hint: settled.hint || null,
      })
      return {
        ok: false,
        detail: audit.detail || '交付审计未通过，需续修',
        code: 'audit_repair',
        synced_files: synced,
        deleted_files: deleted,
        audit,
      }
    }
    const detail =
      `已同步 ${synced.length} 个文件` +
      (deleted.length ? `，删除 ${deleted.length} 个` : '') +
      (audit.ok ? '；交付审计通过' : audit.detail ? `；${audit.detail}` : '')
    patchJob(job.id, {
      write_scope: effectiveScope,
      synced_files: synced,
      last_synced_files: synced,
      deferred_files: deferredLeft,
      delivery_audit: audit,
      backend_restart: null,
      backend_restart_hint: settled.hint || null,
    })
    // 有同步/删除结果：审计未过也封口成功（提示进结论）；假落盘已在上方 auditBlocksDelivery 拦截
    if (opts.seal === false) {
      return { ok: true, job_id: job.id, synced_files: synced, deleted_files: deleted, detail }
    }
    setStatus(loadJob(job.id)!, 'succeeded', detail)
    appendEvent(loadJob(job.id)!, { type: 'done', status: 'succeeded', message: detail })
    return { ok: true, job_id: job.id, synced_files: synced, deleted_files: deleted, detail }
  } catch (err) {
    const msg = String(err).slice(0, 500)
    setStatus(loadJob(job.id)!, 'failed', msg)
    appendEvent(loadJob(job.id)!, { type: 'done', status: 'failed', message: msg })
    return { ok: false, detail: msg, code: 'sync_error' }
  }
}

/**
 * 治愈卡死的 pending_review（FINISHED 但 UI 永久「自动同步中」）。
 * 追问/续改与首轮同一套状态机，禁止另搞加载态。
 */
export function healStalePendingReview(jobId: string): ReturnType<typeof loadJob> {
  const job = loadJob(jobId)
  if (!job || job.status !== 'pending_review') return job
  const inScope = job.review_in_scope || []
  const deferred = job.review_deferred || job.deferred_files || []
  if (!isIdlePendingReview(job.detail || '', inScope.length, job.review_gate)) return job
  // 人工勾选待审 / 自动同步中或失败待手工：禁止改写成 succeeded
  if (job.review_gate === 'await_user' && inScope.length > 0) return job
  if (job.review_gate === 'auto_applying' || job.review_gate === 'auto_failed') return job

  // 尝试把扩展写范围内的契约文件补同步
  const expanded = expandWriteScopeWithCompanions(job.write_scope || [])
  const promoted = selectCompanionPromotions(inScope, deferred, job.write_scope || [])
  const toSync = [
    ...new Set([
      ...promoted,
      ...deferred.filter((p) => pathInScope(p, expanded) && !/\.(db|sqlite3?)$/i.test(p)),
    ]),
  ]
  if (toSync.length && job.sandbox_path) {
    try {
      setStatus(job, 'pending_review', '自动同步中…')
      const applied = applyJobReview({
        job_id: jobId,
        accept: toSync,
        expand_scope: toSync,
      })
      // 成功或交付审计已标 failed：禁止再改写成 succeeded
      if (applied.ok || applied.code === 'delivery_audit') return loadJob(jobId)
    } catch {
      /* fall through to close out */
    }
  }

  const inplace = Boolean(
    job.sandbox_path && job.workspace && isSameWorkspaceRoot(job.sandbox_path, job.workspace),
  )
  const crit = criticalDeferredFiles(deferred)
  const detail = crit.length
    ? inplace
      ? `写码已结束；契约文件已在真工程直改但未纳入交付：${crit.join(', ')}。请确认写范围后走续改，并用 Git 核对。`
      : `写码已结束；契约文件未同步：${crit.join(', ')}。请确认写范围后走续改。`
    : inScope.length
      ? `写码已结束；请在进度卡勾选后同步（或已超时收口）。`
      : outOfScopeDeferredDetail(deferred.length, inplace)
  setStatus(loadJob(jobId)!, 'failed', detail)
  appendEvent(loadJob(jobId)!, { type: 'done', status: 'failed', message: detail })
  return loadJob(jobId)
}

/**
 * 宿主重启后：内存里的 Cursor run 已没了，磁盘上却仍是 running。
 * 按沙箱已改文件收口并自动同步，避免进度卡永远「正在等待 Vite」。
 */
export async function recoverOrphanRunningJobs(): Promise<number> {
  let n = 0
  for (const job of listJobs(40)) {
    if (job.status !== 'running' && job.status !== 'queued') continue
    if (isJobRunning(job.id)) continue
    if (!job.sandbox_path || !job.workspace) {
      setStatus(job, 'failed', '写码进程中断，沙箱不完整')
      appendEvent(loadJob(job.id)!, {
        type: 'done',
        status: 'failed',
        message: '写码进程中断',
      })
      n += 1
      continue
    }
    try {
      running.add(job.id)
      setStatus(loadJob(job.id)!, 'running', '写码中断后按已改文件收口…')
      // 崩溃收口不推断删除：拷贝阶段可能跳过文件，误判会删掉真实工程文件
      const { before } = inferSparseBeforeAfter(
        job.workspace,
        job.sandbox_path,
        job.write_scope || [],
        false,
      )
      // 崩溃收口无开工敏感基线：inplace 下不误报仓内已有 .env；沙箱模式仍走 listHeld 对照
      const beforeSensitive = isSameWorkspaceRoot(job.sandbox_path, job.workspace)
        ? snapshotSensitiveFiles(job.sandbox_path)
        : new Map()
      await enterReviewFromDiff(
        job.id,
        {
          sandbox: job.sandbox_path,
          mode: 'sparse',
          copied_files: 0,
          total_bytes: 0,
        },
        before,
        {
          ok: true,
          text: job.assistant_text || '',
          thinking: (job.thinking_text || '') + '\n（空等 Vite / 进程中断，已按沙箱改动收口）',
        },
        beforeSensitive,
      )
      n += 1
    } catch (err) {
      const j = loadJob(job.id)
      if (j && (j.status === 'running' || j.status === 'queued')) {
        setStatus(j, 'failed', `收口失败：${String(err).slice(0, 240)}`)
      }
    } finally {
      running.delete(job.id)
    }
  }
  return n
}
