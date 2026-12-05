import type { Context } from '@deepseek-ai/cordis'
import { startProjectDeskServer } from './deskServer.js'
import { attachPortraitDocLifecycle } from './threeEnd/portraitDoc.js'

/** 与 cordis.patch.yml 的 id 一致。 */
export const name = 'agent-context'

/**
 * 薄面板：任务上下文 UI 在 client。
 * 项目管理页另有本机只读接口，不注册对话工具，避免抢写码 / ESC 车道。
 */
export function apply(ctx: Context): void {
  try {
    const host = ctx as unknown as { logger?: { info?: (m: string) => void } }
    host.logger?.info?.('agent-context: 任务上下文侧栏已加载（UI 见 client）')
  } catch {
    // 启动日志失败不影响宿主
  }
  try {
    attachPortraitDocLifecycle()
  } catch {
    // 说明页钩子挂不上时，画像 JSON 和项目管理页照常
  }
  try {
    startProjectDeskServer()
  } catch {
    // 项目管理页起不来时，任务上下文侧栏照常
  }
}
