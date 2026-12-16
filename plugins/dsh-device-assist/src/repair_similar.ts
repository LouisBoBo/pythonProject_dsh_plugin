import type { RepairTicket } from './types.js'

function bigrams(s: string): Set<string> {
  const t = String(s || '')
    .toLowerCase()
    .replace(/\s+/g, '')
  const out = new Set<string>()
  if (t.length < 2) {
    if (t) out.add(t)
    return out
  }
  for (let i = 0; i < t.length - 1; i++) out.add(t.slice(i, i + 2))
  return out
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0
  let inter = 0
  for (const x of a) if (b.has(x)) inter++
  return inter / (a.size + b.size - inter)
}

export function scoreSimilarRepair(
  current: RepairTicket,
  other: RepairTicket,
): { score: number; why: string } {
  if (!other || other.id === current.id) return { score: 0, why: '' }
  let score = 0
  const why: string[] = []
  if (
    current.equipmentCode &&
    other.equipmentCode &&
    current.equipmentCode === other.equipmentCode
  ) {
    score += 0.35
    why.push('同设备')
  }
  if (current.faultCode && other.faultCode && current.faultCode === other.faultCode) {
    score += 0.25
    why.push('同故障代码')
  } else if (
    current.faultName &&
    other.faultName &&
    current.faultName === other.faultName
  ) {
    score += 0.18
    why.push('同故障类型')
  }
  const descA = current.faultDesc || current.faultName
  const descB = other.faultDesc || other.faultName
  const sim = jaccard(bigrams(descA), bigrams(descB))
  if (sim > 0) {
    const add = Math.min(0.4, sim * 0.4)
    score += add
    if (add >= 0.12) why.push('描述相近')
  }
  if (current.workshop && other.workshop && current.workshop === other.workshop) {
    score += 0.05
    why.push('同车间')
  }
  if (other.endAt) score += 0.02
  return { score: Math.min(1, Number(score.toFixed(3))), why: why.join(' · ') || '弱相关' }
}

/** 历史相似 TopN；score&lt;0.25 丢弃 */
export function findSimilarRepairs(
  current: RepairTicket,
  pool: RepairTicket[],
  topN = 5,
): Array<{ ticket: RepairTicket; score: number; why: string }> {
  const ranked = pool
    .filter((t) => t.id !== current.id)
    .filter((t) => (t.faultDesc && t.faultDesc.length >= 4) || t.faultCode || t.faultName)
    .map((t) => {
      const s = scoreSimilarRepair(current, t)
      return { ticket: t, score: s.score, why: s.why }
    })
    .filter((x) => x.score >= 0.25)
    .sort((a, b) => b.score - a.score)
  return ranked.slice(0, topN)
}
