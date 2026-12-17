import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { DeviceAssistConfig } from './types.js'
import { asBool, asNumber, asString, DEFAULT_PORT, ensurePrivateDir, ensurePrivateFile } from './util.js'

export function defaultDataRoot(): string {
  return join(homedir(), '.zhongruan', 'device-assist')
}

function emptyConfig(): DeviceAssistConfig {
  return {
    listen: '127.0.0.1',
    port: DEFAULT_PORT,
    dataRoot: defaultDataRoot(),
    pollSec: 20,
    // 默认走真源；仅联调/自测显式打开 forceMock 才用演示厂（禁止静默假数据）
    forceMock: false,
    // 问数回复内嵌图表图片（仅发送聚合后的标题/分类/数值；可关）
    mcpChart: true,
  }
}

function configPath(dataRoot?: string): string {
  return join(dataRoot || defaultDataRoot(), 'config.json')
}

function tightenDataRoot(dir: string): void {
  ensurePrivateDir(dir)
  ensurePrivateFile(configPath(dir))
  ensurePrivateDir(join(dir, 'reports'))
}

function clampListen(raw: string): string {
  const s = raw.trim() || '127.0.0.1'
  if (s === 'localhost' || s === '127.0.0.1') return '127.0.0.1'
  return '127.0.0.1'
}

export function loadConfig(overrideRoot?: string): DeviceAssistConfig {
  const env = process.env
  const base = emptyConfig()
  const file = configPath(overrideRoot || env.DSH_DEVICE_ASSIST_HOME || base.dataRoot)
  let disk: Record<string, unknown> = {}
  if (existsSync(file)) {
    try {
      disk = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    } catch {
      disk = {}
    }
  }
  const dataRoot = overrideRoot || env.DSH_DEVICE_ASSIST_HOME || asString(disk.dataRoot, base.dataRoot)
  const cfg: DeviceAssistConfig = {
    listen: clampListen(env.DSH_DEVICE_ASSIST_LISTEN || asString(disk.listen, base.listen)),
    port: asNumber(env.DSH_DEVICE_ASSIST_PORT || disk.port, base.port),
    dataRoot,
    pollSec: clampPoll(asNumber(env.DSH_DEVICE_ASSIST_POLL_SEC || disk.pollSec, base.pollSec)),
    forceMock: asBool(env.DSH_DEVICE_ASSIST_FORCE_MOCK ?? disk.forceMock, base.forceMock),
    mcpChart: asBool(env.DSH_DEVICE_ASSIST_MCP_CHART ?? disk.mcpChart, base.mcpChart),
  }
  tightenDataRoot(cfg.dataRoot)
  return cfg
}

function clampPoll(n: number): number {
  if (!Number.isFinite(n)) return 20
  return Math.min(120, Math.max(5, Math.round(n)))
}

export function saveConfig(partial: Partial<DeviceAssistConfig>, overrideRoot?: string): DeviceAssistConfig {
  const current = loadConfig(overrideRoot)
  const next: DeviceAssistConfig = {
    ...current,
    ...partial,
    listen: clampListen(partial.listen ?? current.listen),
    pollSec: clampPoll(partial.pollSec ?? current.pollSec),
  }
  tightenDataRoot(next.dataRoot)
  writeFileSync(
    configPath(next.dataRoot),
    JSON.stringify(
      {
        listen: next.listen,
        port: next.port,
        dataRoot: next.dataRoot,
        pollSec: next.pollSec,
        forceMock: next.forceMock,
        mcpChart: next.mcpChart,
      },
      null,
      2,
    ) + '\n',
    { encoding: 'utf8', mode: 0o600 },
  )
  try {
    chmodSync(configPath(next.dataRoot), 0o600)
  } catch {
    /* ignore */
  }
  return loadConfig(overrideRoot || next.dataRoot)
}

export function publicConfigView(cfg: DeviceAssistConfig) {
  return {
    listen: cfg.listen,
    port: cfg.port,
    addr: `http://${cfg.listen}:${cfg.port}`,
    dataRoot: cfg.dataRoot,
    pollSec: cfg.pollSec,
    forceMock: cfg.forceMock,
    mcpChart: cfg.mcpChart,
  }
}
