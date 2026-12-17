/**
 * 把 SDK / 运行时丢来的 unknown 收成可读短句。
 * 禁止 String(object) → "[object Object]" 写进账本与结论。
 */
export function formatUnknownError(v: unknown, limit = 400): string {
  const clamp = (s: string): string => {
    const t = String(s || '')
      .replace(/\s+/g, ' ')
      .trim()
    if (!t) return ''
    if (t === '[object Object]') return ''
    if (t.length <= limit) return t
    return t.slice(0, limit - 1) + '…'
  }

  if (v == null) return ''
  if (typeof v === 'string') return clamp(v)
  if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') {
    return clamp(String(v))
  }
  if (v instanceof Error) return clamp(v.message || v.name || 'Error')

  if (typeof v === 'object') {
    const o = v as Record<string, unknown>
    const pick = (...keys: string[]): string => {
      for (const k of keys) {
        const raw = o[k]
        if (typeof raw === 'string' && raw.trim()) return clamp(raw)
        if (raw instanceof Error) {
          const m = clamp(raw.message || raw.name)
          if (m) return m
        }
        if (raw && typeof raw === 'object') {
          const nested = formatUnknownError(raw, limit)
          if (nested) return nested
        }
      }
      return ''
    }
    const fromFields = pick('message', 'error', 'detail', 'reason', 'statusMessage', 'status')
    if (fromFields) {
      const code = typeof o.code === 'string' || typeof o.code === 'number' ? String(o.code) : ''
      if (code && !fromFields.includes(code)) return clamp(`${fromFields}（${code}）`)
      return fromFields
    }
    try {
      return clamp(JSON.stringify(v))
    } catch {
      return '未知错误'
    }
  }

  return clamp(String(v))
}
