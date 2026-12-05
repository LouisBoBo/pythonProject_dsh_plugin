/** zr_pipeline_start 的旧任务接管判定。 */

/** 用户只说了「继续」类的话时，是在恢复旧任务，不是新需求。 */
export const CONTINUE_ONLY =
  /^(继续|接着|继续做|接着做|继续吧|接着跑|继续任务|接着干|continue|resume|go on)[。.!！~～\s]*$/i

export interface StartGateItem {
  id: string
  status: string
  active: boolean
}

export type StartGateDecision =
  | { action: 'fresh'; replaced: string[] }
  | { action: 'blocked'; runId: string }

/**
 * 新需求自动放弃同工程未执行中、未冻结的旧任务（跨会话也算），
 * 只拦三类：明确说「继续」、有任务正在执行（需 restart:true 明确放弃）、只剩冻结任务。
 */
export function decideStartGate(
  openRuns: StartGateItem[],
  message: string,
  restart: boolean,
): StartGateDecision {
  const fresh = openRuns.filter((r) => r.status !== 'frozen')
  if (restart) return { action: 'fresh', replaced: fresh.map((r) => r.id) }
  if (fresh.length === 0) return { action: 'fresh', replaced: [] }
  const continuing = CONTINUE_ONLY.test(String(message || '').trim())
  const acting = fresh.filter((r) => r.active)
  if (!continuing && acting.length === 0) {
    return { action: 'fresh', replaced: fresh.map((r) => r.id) }
  }
  const blocking = acting[0] ?? fresh[0]
  return { action: 'blocked', runId: blocking.id }
}
