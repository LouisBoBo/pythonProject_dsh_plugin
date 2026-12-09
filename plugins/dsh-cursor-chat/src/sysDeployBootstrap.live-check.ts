import { ensureSysDeployLoaded, probeSysDeployHome, unwrapSysDeployBody } from './sysDeployClient.js'
import { DEFAULT_SYS_DEPLOY_ARTIFACT_URL } from './sysDeployClient.js'

const base = process.env.SYS_DEPLOY_BASE || 'http://127.0.0.1:6684'

async function main(): Promise<void> {
  const before = await probeSysDeployHome({ baseUrl: base })
  console.log(JSON.stringify({ base, before }))

  // 诊断：直接打 Plugins/Upload 看真实响应
  const art = await fetch(DEFAULT_SYS_DEPLOY_ARTIFACT_URL)
  const bytes = Buffer.from(await art.arrayBuffer())
  console.log(JSON.stringify({ artifact_ok: art.ok, artifact_bytes: bytes.length }))
  const form = new FormData()
  form.append('File', new Blob([bytes], { type: 'application/octet-stream' }), 'CI.Server.Plugins.Sys.Deploy.dll')
  form.append('CFILE_DIRECTORY', 'Plugins')
  const now = new Date().toISOString()
  form.append('FileCreated', now)
  form.append('FileModified', now)
  const up = await fetch(`${base.replace(/\/$/, '')}/api/system/Plugins/Upload`, { method: 'POST', body: form })
  const text = await up.text()
  console.log(JSON.stringify({ upload_http: up.status, upload_body: text.slice(0, 800) }))
  console.log(JSON.stringify({ upload_unwrapped: unwrapSysDeployBody(JSON.parse(text || '{}')) }))

  const ensured = await ensureSysDeployLoaded({ baseUrl: base })
  console.log(JSON.stringify({ ensured }))
  const after = await probeSysDeployHome({ baseUrl: base })
  console.log(JSON.stringify({ after }))
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
