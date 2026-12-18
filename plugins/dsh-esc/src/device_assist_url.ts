/** ESC → 设备分析本机口；禁止把 DSH_DEVICE_ASSIST_URL 指到非本机（防 SSRF）。 */

const DEFAULT_ASK_BASE = 'http://127.0.0.1:18794'

export function deviceAssistBaseUrl(): string {
  const raw = String(process.env.DSH_DEVICE_ASSIST_URL || DEFAULT_ASK_BASE)
    .trim()
    .replace(/\/+$/, '')
  const candidate = raw || DEFAULT_ASK_BASE
  try {
    const u = new URL(candidate)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return DEFAULT_ASK_BASE
    const host = u.hostname.toLowerCase()
    if (host !== '127.0.0.1' && host !== 'localhost') return DEFAULT_ASK_BASE
    // 禁止带 userinfo 的 URL（凭证进日志/转发面）
    if (u.username || u.password) return DEFAULT_ASK_BASE
    return `${u.protocol}//${u.hostname}${u.port ? `:${u.port}` : ''}`
  } catch {
    return DEFAULT_ASK_BASE
  }
}

export { DEFAULT_ASK_BASE }
