/**
 * 按环境选择 Sys.Deploy 配置（同一套 UploadPackage / RollbackTask）。
 *
 * - 开发 / 正式：一律 Sys.Deploy；未配对应 base_url → 未接通（已打包尚未上传）
 * - 差别只在 WorkBuddy `project_release.development|production.sys_deploy_base_url`
 *
 * 本机宿主适配器保留供单测注入；默认路由不再走宿主。
 */

import {
  createSysDeployRestoreAdapter,
  createSysDeployUploadAdapter,
  readSysDeployConfigForTarget,
} from './projectReleaseProduction.js'
import type { RestoreAdapter, UploadAdapter } from './projectRelease.js'

export type ProjectReleaseAdapterOptions = {
  /** @deprecated 忽略 */
  mockEnabled?: boolean
  /** @deprecated 忽略 */
  mockHost?: 'local' | '6684'
  dataRoot: string
  /** 覆盖正式通道（默认 Sys.Deploy） */
  productionUpload?: UploadAdapter
  productionRestore?: RestoreAdapter
  /**
   * 覆盖开发通道。
   * - undefined：默认 Sys.Deploy
   * - null：强制未接通
   * - 函数：测试注入
   */
  developmentUpload?: UploadAdapter | null
  developmentRestore?: RestoreAdapter | null
}

/**
 * 结构脚本只在这次真的会换上文件时执行。
 * 开发/正式：各自已配置 Sys.Deploy base_url 才跑。
 */
export function schemaRunsWithFileDeploy(target: '开发' | '正式', _mockEnabled?: boolean): boolean {
  return !!readSysDeployConfigForTarget(target).baseUrl
}

export function createRoutedUploadAdapter(opts: ProjectReleaseAdapterOptions): UploadAdapter {
  const sysDeploy = createSysDeployUploadAdapter()
  const production = opts.productionUpload || sysDeploy
  const development =
    opts.developmentUpload === null
      ? async () => ({ configured: false as const })
      : opts.developmentUpload || sysDeploy

  return async (args) => {
    if (args.target === '正式') return production(args)
    return development(args)
  }
}

export function createRoutedRestoreAdapter(opts: ProjectReleaseAdapterOptions): RestoreAdapter | undefined {
  const sysDeploy = createSysDeployRestoreAdapter()
  const production = opts.productionRestore || sysDeploy
  const development =
    opts.developmentRestore === null
      ? async () => ({ ok: false as const, reason: '开发回退未接通' })
      : opts.developmentRestore || sysDeploy

  return async (args) => {
    if (args.target === '正式') return production(args)
    return development(args)
  }
}
