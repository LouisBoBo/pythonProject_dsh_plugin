/**
 * 对照：插件 overview vs 直连 MES 台账/OEE/维修。不打印密码。
 */
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)

// 用已编译 lib
const { readWorkbuddyMes } = await import('../lib/workbuddy_config.js')
const { mesLogin, mesGet, mesListAll, clearMesTokenCache } = await import('../lib/adapters/mes_http.js')
const { clearMesErpCache } = await import('../lib/adapters/mes_erp.js')

function pct01(n) {
  const x = Number(n)
  if (!Number.isFinite(x)) return null
  return x > 1.5 ? x / 100 : x
}

function almostEq(a, b, eps = 0.015) {
  if (a == null || b == null) return false
  return Math.abs(Number(a) - Number(b)) <= eps
}

const issues = []
const notes = []

clearMesTokenCache()
clearMesErpCache()

const cred = readWorkbuddyMes()
if (!cred.baseUrl) {
  console.log(JSON.stringify({ ok: false, detail: 'mes.base_url 未配置' }, null, 2))
  process.exit(1)
}

const assistBase = 'http://127.0.0.1:18794'
const health = await fetch(`${assistBase}/health`).then((r) => r.json())
const overview = await fetch(`${assistBase}/api/overview`).then((r) => r.json())

notes.push(`plugin forceMock=${health.view?.forceMock} source=${overview.source?.mode}`)
if (overview.source?.mode !== 'mes') {
  issues.push(`插件当前不是 mes 模式：${overview.source?.mode}`)
}

await mesLogin(cred)
const eq = await mesListAll(cred, '/api/equipment')
const plantOee = await mesGet(cred, '/api/device/oee')
const repairs = await mesListAll(cred, '/api/equipment-repairs')

const openRepairs = repairs.items.filter((r) => {
  const s = String(r.status || '').toLowerCase()
  return s !== 'completed' && s !== 'closed'
})

const mesIds = new Set(eq.items.map((r) => `eq-${r.id}`))
const plugIds = new Set((overview.devices || []).map((d) => d.id))

for (const id of mesIds) if (!plugIds.has(id)) issues.push(`MES 有台账 ${id} 插件缺失`)
for (const id of plugIds) if (!mesIds.has(id)) issues.push(`插件有 ${id} 但 MES 台账无`)

const byMes = new Map(eq.items.map((r) => [`eq-${r.id}`, r]))
for (const d of overview.devices || []) {
  const m = byMes.get(d.id)
  if (!m) continue
  if (d.name !== m.name) issues.push(`${d.id} 名称不一致 plugin=${d.name} mes=${m.name}`)
  if (d.assetCode !== m.equipment_code) {
    issues.push(`${d.id} 编码不一致 plugin=${d.assetCode} mes=${m.equipment_code}`)
  }
  const onlineExpect = !/停机|维修|离线|报废|禁用/.test(String(m.status || ''))
  if (Boolean(d.online) !== onlineExpect) {
    issues.push(`${d.id} online 不一致 plugin=${d.online} mes.status=${m.status}`)
  }
}

// 维修 critical 对齐
const repairByEq = new Map()
for (const r of openRepairs) {
  const id = `eq-${r.equipment_id}`
  repairByEq.set(id, (repairByEq.get(id) || 0) + 1)
}
for (const d of overview.devices || []) {
  const expect = repairByEq.get(d.id) || 0
  if ((d.health?.criticalAlarms || 0) !== expect) {
    // critical 只计维修；保养是 warning
    const open = d.health?.openAlarms || 0
    if (expect > 0 && (d.health?.criticalAlarms || 0) < 1) {
      issues.push(`${d.id} 有未关闭维修 ${expect} 条但 criticalAlarms=${d.health?.criticalAlarms}`)
    }
  }
}

// 抽 2 台核对 metrics OEE（百分数 vs 0-1）
const sample = (overview.devices || []).slice(0, 3)
const oeeChecks = []
for (const d of sample) {
  const eqId = Number(String(d.id).replace(/^eq-/, ''))
  const metrics = await mesGet(cred, '/api/reports/equipment-metrics', {
    equipment_id: eqId,
    page: 1,
    page_size: 5,
  })
  const sum = metrics?.summary || {}
  const mesOee = pct01(sum.oee)
  const plugOee = d.health?.oee
  const ok = almostEq(mesOee, plugOee)
  oeeChecks.push({
    id: d.id,
    mesOee,
    plugOee,
    mesAvail: pct01(sum.availability),
    plugAvail: d.health?.availability,
    match: ok && almostEq(pct01(sum.availability), d.health?.availability),
    lossYuan: d.health?.lossYuanPerShift,
    formula: d.health?.formulaNote,
  })
  if (!ok) issues.push(`${d.id} OEE 不一致 mes=${mesOee} plugin=${plugOee}`)
  if (d.health?.lossYuanPerShift !== 0) {
    issues.push(`${d.id} lossYuan 非 0（MES 无单价时不应编造）: ${d.health.lossYuanPerShift}`)
  }
}

// 详情遥测不得出现假工艺点
const detailId = overview.devices?.[0]?.id
let telemetryOk = true
if (detailId) {
  const det = await fetch(`${assistBase}/api/device/${encodeURIComponent(detailId)}?windowMin=30`).then((r) =>
    r.json(),
  )
  const labels = (det.telemetry?.latest || []).map((p) => p.label + '/' + p.metric)
  const bad = labels.filter((x) => /vib|真空|炉温|振动|抛料|残氧/i.test(x))
  if (bad.length) {
    telemetryOk = false
    issues.push(`遥测出现不应有的工艺编造点: ${bad.join(',')}`)
  }
  notes.push(`sample telemetry metrics: ${labels.join(', ') || '(empty)'}`)
}

const report = {
  ok: issues.length === 0,
  mesBase: cred.baseUrl,
  mesEquipmentTotal: eq.total,
  pluginDevices: overview.devices?.length,
  plantOeeRaw: plantOee,
  openRepairs: openRepairs.map((r) => ({
    no: r.repair_no,
    equipment_id: r.equipment_id,
    status: r.status,
  })),
  offlinePlugin: (overview.devices || []).filter((d) => !d.online).map((d) => d.name),
  offlineMes: eq.items.filter((r) => /停机|维修|离线|报废|禁用/.test(String(r.status || ''))).map((r) => r.name),
  oeeChecks,
  notes,
  issues,
}

console.log(JSON.stringify(report, null, 2))
process.exit(issues.length ? 2 : 0)
