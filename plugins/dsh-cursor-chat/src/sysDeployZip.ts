/**
 * 将 artifactDir 打成 Sys.Deploy 可接受的 zip（仅 STORE，避免 Compress-Archive 只读问题）。
 */

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync, copyFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

export type BuildSysDeployZipArgs = {
  artifactDir: string
  end: 'Server' | 'Web' | 'App'
  name: string
}

const SKIP = new Set(['snapshot', 'snapshot.json', '_sys_deploy_upload.zip'])

function listFiles(root: string, dir: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue
    const abs = join(dir, name)
    const st = statSync(abs)
    if (st.isDirectory()) {
      if (name === 'snapshot') continue
      listFiles(root, abs, out)
    } else if (st.isFile()) {
      out.push(abs)
    }
  }
}

function crc32(buf: Buffer): number {
  let c = ~0
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]!
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1
  }
  return ~c >>> 0
}

function u16(n: number): Buffer {
  const b = Buffer.alloc(2)
  b.writeUInt16LE(n >>> 0, 0)
  return b
}

function u32(n: number): Buffer {
  const b = Buffer.alloc(4)
  b.writeUInt32LE(n >>> 0, 0)
  return b
}

/** 最小 ZIP（stored）；满足 UploadPackage 对 .zip 的要求。 */
export function writeStoredZip(files: Array<{ name: string; data: Buffer }>, outPath: string): void {
  const chunks: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const file of files) {
    const nameBuf = Buffer.from(file.name.replace(/\\/g, '/'), 'utf8')
    const data = file.data
    const crc = crc32(data)
    const local = Buffer.concat([
      u32(0x04034b50),
      u16(20),
      u16(0),
      u16(0),
      u16(0),
      u16(0),
      u32(crc),
      u32(data.length),
      u32(data.length),
      u16(nameBuf.length),
      u16(0),
      nameBuf,
      data,
    ])
    chunks.push(local)
    central.push(
      Buffer.concat([
        u32(0x02014b50),
        u16(20),
        u16(20),
        u16(0),
        u16(0),
        u16(0),
        u16(0),
        u32(crc),
        u32(data.length),
        u32(data.length),
        u16(nameBuf.length),
        u16(0),
        u16(0),
        u16(0),
        u16(0),
        u32(0),
        u32(offset),
        nameBuf,
      ]),
    )
    offset += local.length
  }
  const centralDir = Buffer.concat(central)
  const end = Buffer.concat([
    u32(0x06054b50),
    u16(0),
    u16(0),
    u16(files.length),
    u16(files.length),
    u32(centralDir.length),
    u32(offset),
    u16(0),
  ])
  writeFileSync(outPath, Buffer.concat([...chunks, centralDir, end]))
}

export async function buildSysDeployZip(args: BuildSysDeployZipArgs): Promise<string> {
  const root = args.artifactDir
  if (!root || !existsSync(root)) throw new Error('没有可部署的安装包')

  const outPath = join(root, '_sys_deploy_upload.zip')
  const all: string[] = []
  listFiles(root, root, all)

  const zips = all.filter((p) => p.toLowerCase().endsWith('.zip') && !p.endsWith('_sys_deploy_upload.zip'))
  const nonZip = all.filter((p) => !p.toLowerCase().endsWith('.zip'))
  if (zips.length === 1 && nonZip.length === 0) {
    copyFileSync(zips[0]!, outPath)
    return outPath
  }

  if (args.end === 'Server') {
    const entries: Array<{ name: string; data: Buffer }> = []
    for (const abs of all) {
      const base = abs.split(/[/\\]/).pop() || ''
      if (!base.toLowerCase().endsWith('.dll') && !base.toLowerCase().endsWith('.xml')) continue
      entries.push({ name: base, data: readFileSync(abs) })
    }
    const named = entries.filter(
      (e) => e.name === `${args.name}.dll` || e.name === `${args.name}.xml`,
    )
    const use = named.length
      ? named
      : entries.filter((e) => e.name.toLowerCase().endsWith('.dll') || e.name.toLowerCase().endsWith('.xml'))
    if (!use.some((e) => e.name.toLowerCase().endsWith('.dll'))) throw new Error('安装包里没有 dll')
    writeStoredZip(use, outPath)
    return outPath
  }

  if (args.end === 'Web') {
    const distFiles = all.filter((p) => {
      const rel = relative(root, p).split(sep).join('/')
      return rel === 'dist' || rel.startsWith('dist/')
    })
    const source = distFiles.length ? distFiles : all
    if (!source.length) throw new Error('没有可部署的前端文件')
    const entries: Array<{ name: string; data: Buffer }> = []
    for (const abs of source) {
      let name = relative(root, abs).split(sep).join('/')
      if (name.startsWith('dist/')) name = name.slice(5)
      // 拒绝绝对路径与 ..，避免远端解压 Zip Slip
      if (!name || name.startsWith('/') || name.includes(':/') || /(^|\/)\.\.(\/|$)/.test(name)) continue
      entries.push({ name, data: readFileSync(abs) })
    }
    if (!entries.length) throw new Error('没有可部署的前端文件')
    writeStoredZip(entries, outPath)
    return outPath
  }

  throw new Error('App 还不能走系统部署')
}
