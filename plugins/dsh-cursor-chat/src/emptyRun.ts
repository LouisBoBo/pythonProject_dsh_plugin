/**
 * 写码空跑：归因 + 自动续修提示 + 结论引导。
 * 禁止只报「未交付」而不说本轮原因与可执行对策。
 */
import { isLocalDbRel } from './pathScope.js'

export type EmptyRunKind =
  | 'noise_only'
  | 'already_satisfied'
  | 'claimed_no_disk'
  | 'no_diff'
  | 'repair_failed'

export type EmptyRunDiagnosis = {
  kind: EmptyRunKind
  /** 本轮具体原因（给用户看，单条） */
  reason: string
  /** 可执行对策（引导用户把任务做完） */
  advice: string[]
}

export type EmptyRunJobSnap = {
  requirement?: string
  detail?: string
  changed_files?: string[]
  deleted_files?: string[]
  assistant_text?: string
  status?: string
}

function hasMeaningfulSource(files: string[]): boolean {
  return files.some((p) => String(p || '').trim() && !isLocalDbRel(p))
}

/** 过程文案里声称改了源码文件（诊断用，不参与取消/终态控制流）。 */
function assistantClaimsFileEdits(asst: string): boolean {
  const t = String(asst || '')
  if (!t.trim()) return false
  if (/\*\*改动文件\*\*|改动文件\s*[:：]|变更文件\s*[:：]/.test(t)) return true
  if (/(?:^|\n)\s*[-*]\s*`?[\w./\\-]+\.(?:vue|js|ts|tsx|jsx|py|cs|html|css|json)\b/m.test(t)) {
    return true
  }
  return /已(?:补|改|增|删|新建|新增|移除).{0,24}(?:路由|菜单|页面|接口|文件|组件)/.test(t)
}

/** 写码侧倾向「工程里已有、不必再改」（诊断用）。 */
function assistantSaysAlreadySatisfied(asst: string): boolean {
  const t = String(asst || '')
  return /无需(?:再)?(?:修改|改动)|不必再改|已经实现|已存在完整|与需求一致|代码里已有|工程中已有|无需落盘|没有需要修改/.test(
    t,
  )
}

/**
 * 根据账本字段给出本轮空跑归因与对策。
 * 优先认 changed_files / detail；assistant_text 只作诊断，不当控制信号。
 */
export function diagnoseEmptyCodeRun(job: EmptyRunJobSnap): EmptyRunDiagnosis {
  const changed = Array.isArray(job.changed_files) ? job.changed_files : []
  const deleted = Array.isArray(job.deleted_files) ? job.deleted_files : []
  const detail = String(job.detail || '')
  const asst = String(job.assistant_text || '')
  const repaired = /空跑续修/.test(detail)
  const noiseOnly =
    !hasMeaningfulSource(changed) &&
    !hasMeaningfulSource(deleted) &&
    (changed.length > 0 || deleted.length > 0)

  if (noiseOnly) {
    return {
      kind: 'noise_only',
      reason:
        '本轮只动了本地库等噪音文件（如 `*.db`），平台故意不同步这些文件，所以没有有效源码落盘。',
      advice: [
        '直接续改，写明要改的页面路径或接口路径（可附图）',
        '必须改 vue / js / ts / py / cs 等源码，不要改数据库文件来凑交付',
        '续改后看结论里的同步文件数是否大于 0，再按页面验收',
      ],
    }
  }

  if (assistantSaysAlreadySatisfied(asst)) {
    return {
      kind: repaired ? 'repair_failed' : 'already_satisfied',
      reason: repaired
        ? '已自动续修一轮，写码侧仍认为工程里可能已有实现，相对开工快照仍无新的可同步源码。'
        : '写码侧核对后认为相关实现可能已在工程里，相对开工快照没有新的源码 diff，也没有可补的沙箱↔目标漂移。',
      advice: [
        '若页面或接口仍异常：续改时附上仍复现的 URL 或截图，并写清期望行为',
        '先确认本机 Vite / 后端加载的是当前工作区，避免看了旧进程误判「已修好」',
        '若本机接口其实是 404：本机编译后端插件并拷入 `.ci-server-home` 的 Plugins，重启本机后端后再验，不要空改前端',
        '若确认本机已可用：直接说要验的页面路径，下一轮按运行态核对，而不是再空改文件',
      ],
    }
  }

  if (assistantClaimsFileEdits(asst)) {
    return {
      kind: repaired ? 'repair_failed' : 'claimed_no_disk',
      reason: repaired
        ? '已自动续修一轮，过程文案仍写出了改动文件，但沙箱相对开工快照仍没有可同步源码（文案≠落盘）。'
        : '过程文案里出现了改动文件清单，但沙箱相对开工快照没有可同步源码（文案≠落盘）。',
      advice: [
        '直接续改，明确要求「必须改磁盘上的源码，禁止只写说明」',
        '写明仍异常的页面 / 接口；若知道文件路径可直接点名',
        '续改后先看结论「同步文件数」是否大于 0，再按页面验收',
      ],
    }
  }

  return {
    kind: repaired ? 'repair_failed' : 'no_diff',
    reason: repaired
      ? '已自动续修一轮，相对开工快照仍无有效源码变更，且无可补同步的沙箱↔目标漂移。'
      : '沙箱相对开工快照无可同步源码变更，且无沙箱↔目标漂移可补。',
    advice: [
      '直接续改并说明具体要改什么（页面 / 接口 / 截图）',
      '若本机工作区其实已有未提交修复：先确认前后端是否加载当前工作区，再决定是否续改',
      '空数据类问题：先打本机接口看 HTTP 状态；404 则更新本机 Plugins DLL 并重启后端，不要只改说明文案',
      '不要把过程里的「改动 / 验收」长文当成已交付清单',
    ],
  }
}

/** 写入 Job.detail 的短句（结论区再展开原因与建议）。 */
export function formatEmptyRunDetail(diagnosis: EmptyRunDiagnosis): string {
  const tip = diagnosis.advice[0] ? `建议：${diagnosis.advice[0]}` : '建议：直接续改并说明具体现象'
  return `写码空跑已拦截：${diagnosis.reason} ${tip}`
}

/** 空跑后强制再改一轮的 Cursor 提示（禁止只核对不落盘）。 */
export function buildEmptyRunRepairPrompt(
  requirement: string,
  diagnosis: EmptyRunDiagnosis,
): string {
  return (
    `写码空跑拦截：相对开工快照没有有效源码落盘，禁止只写说明不改文件。\n\n` +
    `【本轮判定】\n${diagnosis.reason}\n\n` +
    `【硬性要求】\n` +
    `- 必须推进到可验收：业务源码缺口用 Write/StrReplace 改盘；若根因是本机接口 404/运行包未加载，则本机编译并把 DLL 拷入 \`.ci-server-home\` 的 Plugins 后重启复验（本机联调，算有效交付）。\n` +
    `- 若工程里已有主体实现但缺接线：补路由 / 菜单 / API 挂载 / 参数契约等缺口。\n` +
    `- 空数据类：先查本机接口 HTTP；禁止只写「库里没数据」就收工。\n` +
    `- 若确认完全无需改动：终稿写明具体文件路径与已有依据，且不要伪造「改动文件」清单；优先补缺口而不是空跑收工。\n` +
    `- 不要改 *.db 等本地库来凑变更。\n` +
    `- 终稿仍须含「## 说明方案」。\n\n` +
    `【原始诉求】\n${String(requirement || '').trim()}\n`
  )
}

/**
 * 本轮工具轨迹里没有任何写盘动作时，立刻追加一轮强制落盘（同 Agent，避免空读拖到数分钟）。
 */
export function buildNoWriteForcePrompt(requirement: string): string {
  return (
    `【防空跑】上一轮只有探索/核对，没有改任何源码文件。现在立刻改磁盘，禁止再只读收工。\n\n` +
    `【硬性要求】\n` +
    `- 使用 Write / StrReplace 实际改源码，或对本机 404/插件未加载根因更新 Plugins DLL 并复验接口。\n` +
    `- 若主体已在工程里：打开路由/菜单/API 挂载/参数契约，把缺口补上。\n` +
    `- 空数据：先打本机接口 HTTP 状态，禁止直接当成无业务数据。\n` +
    `- 不要改 *.db 等本地库凑数；不要只更新说明文案。\n` +
    `- 终稿仍须含「## 说明方案」。\n\n` +
    `【原始诉求】\n${String(requirement || '').trim()}\n`
  )
}
