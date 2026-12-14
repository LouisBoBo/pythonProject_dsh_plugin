/** 自测：三类筛选池数量与首页机台是否可区分 */
const res = await fetch('http://127.0.0.1:18794/api/overview', { cache: 'no-store' })
if (!res.ok) throw new Error('overview HTTP ' + res.status)
const data = await res.json()
const devices = data.devices || []

function sortByRisk(list) {
  return list.slice().sort((a, b) => {
    const ra = a.health?.downtimeRisk || 0
    const rb = b.health?.downtimeRisk || 0
    if (rb !== ra) return rb - ra
    return (a.health?.score || 0) - (b.health?.score || 0)
  })
}
function isDecide(d) {
  const h = d.health || {}
  return !d.online || h.level === 'offline' || h.pdmWindowDays === 0 || (h.criticalAlarms || 0) > 0
}
function isBad(d) {
  if (isDecide(d)) return false
  const h = d.health || {}
  return h.level === 'alarm' || h.level === 'watch' || (h.openAlarms || 0) > 0
}
function isMaint(d) {
  if (isDecide(d)) return false
  const w = Number(d.health?.pdmWindowDays)
  return Number.isFinite(w) && w >= 1 && w <= 3
}
function sortByMaint(list) {
  return list.slice().sort((a, b) => {
    const wa = Number(a.health?.pdmWindowDays ?? 99)
    const wb = Number(b.health?.pdmWindowDays ?? 99)
    if (wa !== wb) return wa - wb
    return (b.health?.downtimeRisk || 0) - (a.health?.downtimeRisk || 0)
  })
}

const decide = sortByRisk(devices.filter(isDecide))
const bad = sortByRisk(devices.filter(isBad))
const maint = sortByMaint(devices.filter(isMaint))
const page = (list) => list.slice(0, 10).map((d) => d.name)

const out = {
  total: devices.length,
  counts: { decide: decide.length, bad: bad.length, maint: maint.length },
  pageDecide: page(decide),
  pageBad: page(bad),
  pageMaint: page(maint),
  pages: {
    decide: Math.max(1, Math.ceil(decide.length / 10) || 1),
    bad: Math.max(1, Math.ceil(bad.length / 10) || 1),
    maint: Math.max(1, Math.ceil(maint.length / 10) || 1),
  },
}
if (JSON.stringify(out.pageDecide) === JSON.stringify(out.pageBad)) {
  throw new Error('拍板 vs 不对劲 首页相同')
}
if (out.counts.maint > 0 && JSON.stringify(out.pageDecide) === JSON.stringify(out.pageMaint)) {
  throw new Error('拍板 vs 保养 首页相同')
}
if (!(out.counts.bad > 0 && out.counts.decide > 0)) throw new Error('decide/bad 不应为空')
console.log(JSON.stringify({ ok: true, ...out }, null, 2))
