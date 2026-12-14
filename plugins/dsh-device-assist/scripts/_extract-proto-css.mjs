import { readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const src = join(process.env.TEMP || '/tmp', 'equipai-prototype.html')
const html = readFileSync(src, 'utf8')
const m = html.match(/<style>([\s\S]*?)<\/style>/)
if (!m) throw new Error('no style')
let css = m[1]
// scope under .da-root (skip :root / html / body / .app absolute)
css = css
  .replace(/:root\s*\{[^}]+\}/g, '')
  .replace(/html,\s*body\s*\{[^}]+\}/g, '')
  .replace(/body\s*\{[^}]+\}/g, '')
  .replace(/\.app\s*\{[^}]+\}/g, '')

writeFileSync(join(import.meta.dirname, '_proto-css-raw.txt'), css, 'utf8')
console.log('css chars', css.length)
