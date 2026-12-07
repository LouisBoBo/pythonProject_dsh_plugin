/**
 * 验收表：只认本轮改动文件和这些文件里的路由/接口，不采信结论文案。
 * 直改后文件就在真工程里，地址按工程自己的路由和 dev 端口拼。
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { normalizeRel } from './pathScope.js'

export type VisitTableInput = {
  workspace: string
  changed: string[]
  deleted?: string[]
}

type FileHit = { rel: string; deleted: boolean }

type Screen = {
  id: string
  title: string
  address: string
  origin: string
  mode: 'hash' | 'history' | 'query' | ''
  files: FileHit[]
  apis: string[]
  backendHas: Set<string>
}

const NOISE = /\.(dll|pdb|xml|log|db|cache)$/i
const PAGE_RE = /\/(?:views|pages)\/(?:App\/)?([^/]+)\/index\.(vue|jsx|tsx|js)$/i
const SERVICE_RE = /\/services\/([^/]+)\.(js|ts|jsx|tsx)$/i
const API_FILE_RE = /\/(?:views|pages)\/(?:App\/)?([^/]+)\/Api\.(js|ts)$/i

function readHead(path: string, limit = 80_000): string {
  try {
    if (!existsSync(path)) return ''
    if (statSync(path).size > 2_000_000) return ''
    return readFileSync(path, 'utf8').slice(0, limit)
  } catch {
    return ''
  }
}

function cell(text: string): string {
  const t = String(text || '').replace(/\|/g, '/').replace(/\s+/g, ' ').trim()
  return t || '—'
}

function shortRel(rel: string): string {
  const parts = rel.split('/').filter(Boolean)
  return parts.slice(-2).join('/') || rel
}

function routeToken(raw: string): string {
  const text = String(raw || '').trim()
  const hashed = text.includes('#') ? text.slice(text.indexOf('#') + 1) : text
  const noQuery = (hashed.split('?').pop() || hashed).split('&')[0] || ''
  const parts = noQuery.split('/').filter(Boolean)
  return parts[parts.length - 1] || ''
}

function pushUnique(list: string[], value: string): void {
  const v = value.trim()
  if (!v || list.includes(v)) return
  list.push(v)
}

function looksLikeApiName(name: string): boolean {
  return /^(Get|Post|Put|Delete|Save|Query|Export|Add|Update|Remove|List)[A-Z][A-Za-z0-9]+$/.test(name)
}

function extractApis(text: string): string[] {
  const out: string[] = []
  const add = (name: string) => {
    if (looksLikeApiName(name)) pushUnique(out, name)
  }
  for (const match of text.matchAll(/export\s+(?:async\s+)?function\s+([A-Za-z0-9]+)/g)) {
    add(match[1] || '')
  }
  for (const match of text.matchAll(
    /(?:\burl\s*:\s*|request\.(?:get|post|put|delete|patch)\(\s*)['"`]([^'"`]+)['"`]/g,
  )) {
    add(routeToken((match[1] || '').split('?')[0] || ''))
  }
  for (const match of text.matchAll(/request\.(?:get|post|put|delete|patch)\(\s*`([^`$]+)/g)) {
    add(routeToken((match[1] || '').split('?')[0] || ''))
  }
  return out.slice(0, 3)
}

function chineseTitle(text: string): string {
  const titled = text.match(/title\s*=\s*["']([\u4e00-\u9fff][^"']{1,24})["']/)
  if (titled && /报表|页面|管理|查询|列表/.test(titled[1] || '')) return titled[1] || ''
  const head = text.slice(0, 500)
  const comment = head.match(/(?:^|\n)\s*(?:\/\*\*?\s*)?([\u4e00-\u9fff][\u4e00-\u9fffA-Za-z0-9]{1,20})/)
  if (comment && /报表|页面|管理|查询|列表/.test(comment[1] || '')) return comment[1] || ''
  return ''
}

function menuEntries(text: string): { name: string; path: string; token: string }[] {
  const out: { name: string; path: string; token: string }[] = []
  const seen = new Set<string>()
  const add = (name: string, path: string) => {
    const token = routeToken(path)
    if (!name || !path || !token || seen.has(token)) return
    seen.add(token)
    out.push({ name: name.trim(), path: path.trim(), token })
  }
  for (const match of text.matchAll(/name\s*:\s*['"]([^'"]{1,40})['"][^}]{0,120}?path\s*:\s*['"]([^'"]+)['"]/g)) {
    add(match[1] || '', match[2] || '')
  }
  for (const match of text.matchAll(/path\s*:\s*['"]([^'"]+)['"][^}]{0,120}?name\s*:\s*['"]([^'"]{1,40})['"]/g)) {
    add(match[2] || '', match[1] || '')
  }
  return out
}

function componentName(text: string): string {
  const match = text.match(/\bname\s*:\s*['"]([A-Za-z][A-Za-z0-9_]*)['"]/)
  return match?.[1] || ''
}

function readPortNumber(text: string): number {
  const found =
    text.match(/(?:^|\n)\s*PORT\s*=\s*(\d{2,5})\s*(?:\n|$)/) ||
    text.match(/devServer[\s\S]{0,600}?port\s*:\s*(\d{2,5})/) ||
    text.match(/\bserver\s*:\s*\{[\s\S]{0,400}?port\s*:\s*(\d{2,5})/) ||
    text.match(/\bport\s*:\s*(\d{2,5})/)
  const n = found ? Number(found[1]) : 0
  return n > 0 && n <= 65535 ? n : 0
}

function devTarget(
  workspace: string,
  pageRel: string,
): { origin: string; mode: 'hash' | 'history' | 'query' | '' } {
  const root = resolve(workspace)
  let dir = join(root, dirname(pageRel))
  let port = 0
  let mode: 'hash' | 'history' | 'query' | '' = ''
  let umi = false
  for (let i = 0; i < 8; i++) {
    if (!dir.startsWith(root)) break
    if (!port) {
      for (const name of [
        '.env',
        '.env.local',
        '.env.development',
        'vue.config.js',
        'vite.config.ts',
        'vite.config.js',
        '.umirc.js',
        '.umirc.ts',
        'package.json',
      ]) {
        const text = readHead(join(dir, name), 20_000)
        if (!text) continue
        if (name === 'package.json' && /"umi"\s*:/.test(text)) umi = true
        const n = readPortNumber(text)
        if (n) {
          port = n
          break
        }
      }
    }
    if (!mode) {
      for (const rel of ['src/router/index.js', 'src/router/index.ts', 'router/index.js', 'router/index.ts']) {
        const text = readHead(join(dir, rel), 20_000)
        if (!text) continue
        const found = text.match(/mode\s*:\s*['"](hash|history)['"]/)
        if (found) mode = found[1] as 'hash' | 'history'
        else if (/createWebHashHistory/.test(text)) mode = 'hash'
        else if (/createWebHistory/.test(text)) mode = 'history'
        else if (/new\s+VueRouter/.test(text)) mode = 'hash'
        if (mode) break
      }
      if (!mode) {
        const layout = readHead(join(dir, 'src/layouts/index.js'), 20_000)
        if (/split\(["']\?["']\)/.test(layout) || /\?\/App\//.test(layout)) mode = 'query'
      }
    }
    if (dir === root) break
    dir = dirname(dir)
  }
  if (!port && umi) port = 8000
  return { origin: port ? `http://127.0.0.1:${port}` : '', mode }
}

function absoluteAddress(
  origin: string,
  mode: 'hash' | 'history' | 'query' | '',
  routePath: string,
  pageName: string,
): string {
  const path = String(routePath || '').trim()
  if (/^https?:\/\//i.test(path)) return path
  if (!origin) return path
  if (path.startsWith('?/')) return `${origin}/${path}`
  if (mode === 'query' && path.startsWith('/')) return `${origin}/?${path}`
  if (mode === 'history') {
    const leaf = path.replace(/^\//, '') || pageName
    return `${origin}/${leaf.replace(/^App\//, '')}`
  }
  if (mode === 'hash') {
    const leaf = path.startsWith('/') ? path : `/${pageName}`
    return `${origin}/#${leaf}`
  }
  if (pageName) return `${origin}/#/${pageName}`
  return path
}

function ensure(screens: Map<string, Screen>, id: string): Screen {
  const key = id.trim()
  let screen = screens.get(key)
  if (!screen) {
    screen = {
      id: key,
      title: '',
      address: '',
      origin: '',
      mode: '',
      files: [],
      apis: [],
      backendHas: new Set(),
    }
    screens.set(key, screen)
  }
  return screen
}

function addFile(screen: Screen, hit: FileHit): void {
  if (screen.files.some((item) => item.rel === hit.rel)) return
  screen.files.push(hit)
}

function isBackendRel(rel: string): boolean {
  return /\.(cs|py|java)$/i.test(rel)
}

function fileRank(rel: string): number {
  if (PAGE_RE.test(rel)) return 0
  if (/\.(less|css|scss)$/i.test(rel)) return 1
  if (SERVICE_RE.test(rel) || API_FILE_RE.test(rel)) return 2
  if (isBackendRel(rel)) return 3
  return 4
}

function addressCell(address: string): string {
  const text = address.trim()
  if (!text) return '—'
  if (/^https?:\/\//i.test(text)) return `[${text}](${text})`
  return `\`${text.replace(/\|/g, '/')}\``
}

function isWiringRel(rel: string): boolean {
  return /\/(?:pages\/index|layouts\/index|router\/index|routes\/index)\.(js|ts|jsx|tsx)$/i.test(rel)
}

/** 有页面或接口证据才出表；纯文案任务返回空数组。 */
export function buildVisitTableLines(input: VisitTableInput): string[] {
  const root = resolve(String(input.workspace || '').trim())
  if (!root) return []
  const hits: FileHit[] = []
  const seen = new Set<string>()
  const pushHit = (raw: string, deleted: boolean) => {
    const rel = normalizeRel(raw)
    if (!rel || seen.has(rel) || NOISE.test(rel) || /\/logs\//i.test(rel)) return
    seen.add(rel)
    hits.push({ rel, deleted })
  }
  for (const raw of input.changed || []) pushHit(raw, false)
  for (const raw of input.deleted || []) pushHit(raw, true)
  if (!hits.length) return []

  const texts = new Map<string, string>()
  for (const hit of hits) {
    if (hit.deleted) continue
    const text = readHead(join(root, hit.rel))
    if (text) texts.set(hit.rel, text)
  }

  const menus: { name: string; path: string; token: string }[] = []
  for (const text of texts.values()) {
    for (const entry of menuEntries(text)) {
      if (!menus.some((item) => item.token === entry.token)) menus.push(entry)
    }
  }

  const screens = new Map<string, Screen>()
  for (const hit of hits) {
    const page = hit.rel.match(PAGE_RE)
    const service = hit.rel.match(SERVICE_RE)
    const apiFile = hit.rel.match(API_FILE_RE)
    const id = page?.[1] || service?.[1] || apiFile?.[1] || ''
    if (!id || id === 'index') continue
    const screen = ensure(screens, id)
    addFile(screen, hit)
    const text = texts.get(hit.rel) || ''
    if (!screen.title) screen.title = chineseTitle(text)
    for (const api of extractApis(text)) pushUnique(screen.apis, api)
    if (page) {
      const dev = devTarget(root, hit.rel)
      if (!screen.origin && dev.origin) screen.origin = dev.origin
      if (!screen.mode && dev.mode) screen.mode = dev.mode
      const name = componentName(text) || id
      if (!screen.address && screen.origin) {
        screen.address = absoluteAddress(screen.origin, screen.mode || 'hash', '', name)
      }
    }
  }
  if (!screens.size) return []

  for (const hit of hits) {
    const dir = hit.rel.slice(0, hit.rel.lastIndexOf('/'))
    if (!dir) continue
    for (const screen of screens.values()) {
      const page = screen.files.find((item) => PAGE_RE.test(item.rel))
      if (!page) continue
      const pageDir = page.rel.slice(0, page.rel.lastIndexOf('/'))
      if (dir === pageDir) addFile(screen, hit)
    }
  }

  for (const hit of hits) {
    if (!isBackendRel(hit.rel)) continue
    const text = texts.get(hit.rel) || ''
    for (const screen of screens.values()) {
      const mentioned = screen.apis.some((api) => text.includes(api)) || text.includes(screen.id)
      if (!mentioned && !hit.rel.toLowerCase().includes(screen.id.toLowerCase())) continue
      addFile(screen, hit)
      if (!hit.deleted) {
        for (const api of screen.apis) {
          if (text.includes(api)) screen.backendHas.add(api)
        }
      }
    }
  }

  for (const hit of hits) {
    if (hit.deleted || !isWiringRel(hit.rel)) continue
    const text = texts.get(hit.rel) || ''
    for (const screen of screens.values()) {
      if (!text.includes(screen.id)) continue
      addFile(screen, hit)
    }
  }

  const rows: string[] = []
  const ordered = [...screens.values()].sort((a, b) => a.id.localeCompare(b.id))
  for (const screen of ordered) {
    const menu = menus.find((item) => item.token === screen.id)
    const title = menu?.name || screen.title || screen.id
    let address = screen.address
    if (menu) {
      const abs = absoluteAddress(screen.origin, screen.mode, menu.path, screen.id)
      if (/^https?:\/\//i.test(abs)) address = abs
      else if (!address) address = menu.path
    }
    if (!/^https?:\/\//i.test(address) && screen.origin) {
      address = absoluteAddress(screen.origin, screen.mode || 'hash', address, screen.id)
    }
    const files = screen.files
      .slice()
      .sort((a, b) => fileRank(a.rel) - fileRank(b.rel) || Number(a.deleted) - Number(b.deleted))
      .slice(0, 5)
      .map((item) => `\`${item.deleted ? '删 ' : ''}${shortRel(item.rel)}\``)
    const apis = screen.apis.slice(0, 3).map((api) => `\`${screen.backendHas.has(api) ? api : `已有 ${api}`}\``)
    if (!files.length && !apis.length) continue
    rows.push(`| ${cell(title)} | ${addressCell(address)} | ${cell(files.join('、') || '—')} | ${cell(apis.join('、') || '—')} |`)
  }
  if (!rows.length) return []
  return ['| 页面 | 地址 | 文件 | 接口 |', '| --- | --- | --- | --- |', ...rows.slice(0, 8)]
}
