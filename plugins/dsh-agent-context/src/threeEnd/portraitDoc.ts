/** 给业务人员看的项目画像说明页。跟着工作区账本走全生命周期，不写进工程目录，不含口令。 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { readDatabases, readEnvironments, type DeskDatabase, type DeskEnvironment } from './deskView.js'
import {
  ensurePortrait,
  onPortraitReady,
  PORTRAIT_DOC_NAME,
  portraitDataRoot,
  type PortraitOptions,
} from './portrait.js'
import type { Portrait } from './types.js'

export interface PortraitDocMeta {
  matched: boolean
  name: string
  title: string
  project_id: string
}

export interface PortraitDocFacts {
  environments: DeskEnvironment[]
  databases: DeskDatabase[]
}

const DOC_NAME = PORTRAIT_DOC_NAME

/** 挂到画像写入钩子：工作区认出三端后，说明页与 portrait.json 一起落在账本里。 */
export function attachPortraitDocLifecycle(): void {
  onPortraitReady((portrait, dataRoot, workspace) => {
    persistPortraitDoc(portrait, {
      environments: readEnvironments(workspace),
      databases: readDatabases(workspace),
    }, dataRoot)
  })
}

export function portraitDocPath(dataRoot: string, projectId: string): string {
  return join(dataRoot, 'projects', projectId, DOC_NAME)
}

export function persistPortraitDoc(
  portrait: Portrait,
  facts: PortraitDocFacts,
  dataRoot = portraitDataRoot(),
): string {
  const html = renderDoc(portrait, facts)
  const dir = join(dataRoot, 'projects', portrait.project_id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(portraitDocPath(dataRoot, portrait.project_id), html, 'utf8')
  return html
}

export function portraitDocMeta(workspace: string, options: PortraitOptions = {}): PortraitDocMeta {
  try {
    const ensured = ensurePortrait(workspace, options)
    if (!ensured.matched || !ensured.portrait) {
      return { matched: false, name: DOC_NAME, title: '', project_id: '' }
    }
    return {
      matched: true,
      name: DOC_NAME,
      title: `${ensured.portrait.display_name} · 项目画像`,
      project_id: ensured.project_id,
    }
  } catch {
    return { matched: false, name: DOC_NAME, title: '', project_id: '' }
  }
}

export function portraitDocHtml(workspace: string, options: PortraitOptions = {}): string | null {
  let ensured: ReturnType<typeof ensurePortrait>
  try {
    ensured = ensurePortrait(workspace, options)
  } catch {
    return null
  }
  if (!ensured.matched || !ensured.portrait) return null
  const dataRoot = options.dataRoot || portraitDataRoot()
  const file = portraitDocPath(dataRoot, ensured.project_id)
  if (existsSync(file)) {
    try {
      return readFileSync(file, 'utf8')
    } catch {
      /* 重新生成 */
    }
  }
  return persistPortraitDoc(ensured.portrait, {
    environments: readEnvironments(workspace),
    databases: readDatabases(workspace),
  }, dataRoot)
}

function renderDoc(portrait: Portrait, facts: PortraitDocFacts): string {
  const name = esc(portrait.display_name)
  const serverPlugins = portrait.server.plugins
  const webPlugins = portrait.web.plugins
  const appPlugins = portrait.app.plugins
  const envRows = facts.environments.map((row) => `
      <tr><td>${esc(row.name)}</td><td>${esc(row.server)}</td><td>${esc(row.project_port || '未配置')}</td></tr>`).join('')
  const dbRows = facts.databases.map((row) => `
      <tr><td>${esc(row.name)}</td><td>${esc(row.kind)}</td><td>${esc(row.host || '未标明地址')}</td><td>${esc(row.database)}</td></tr>`).join('')
  const serverList = listOrNone(serverPlugins.map((p) => `${esc(p.assembly)}（产物 ${esc(p.artifact)}）`))
  const webList = listOrNone(webPlugins.map((p) => `${esc(p.subapp)}（页面目录，路径 ${esc(p.public_path || `/subapp/${p.subapp}/`)}）`))
  const appList = listOrNone(appPlugins.map((p) => `${esc(p.name)}（安装包 ${esc(p.zip)}，版本类型 ${esc(p.version_type)}）`))

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${name} · 项目画像与打包部署说明</title>
<style>
:root{
  --font-sans:-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei","PingFang SC",Arial,sans-serif;
  --font-mono:"SFMono-Regular",Consolas,"Liberation Mono",Menlo,monospace;
  --text:#1f2328; --muted:#5f6b7a; --line:rgba(31,35,40,.12); --blue:#185fa5; --blue-bg:#e6f1fb;
}
*{box-sizing:border-box}
body{margin:0;background:#eef1f5;color:var(--text);font-family:var(--font-sans);font-size:14px;line-height:1.7}
.page{max-width:1080px;margin:0 auto;padding:36px 40px 64px;background:#fff;min-height:100vh}
header.top{display:flex;justify-content:space-between;align-items:flex-start;gap:20px;border-bottom:2px solid var(--blue);padding-bottom:18px;margin-bottom:22px}
h1{font-size:25px;font-weight:500;line-height:1.35;margin:0 0 8px}
.sub{font-size:13px;color:var(--muted);margin:0}
.lead{font-size:14px;margin:14px 0 0;padding:12px 16px;background:#eaf3fb;border-left:3px solid var(--blue);border-radius:0 8px 8px 0}
.print-btn{flex:0 0 auto;font:12px var(--font-sans);padding:7px 13px;border:1px solid #b5d4f4;border-radius:8px;background:#e6f1fb;color:#0c447c;cursor:pointer}
.toc{font-size:13px;background:#fafbfc;border:1px solid var(--line);border-radius:10px;padding:12px 18px;margin-bottom:30px}
.toc b{font-weight:500;margin-right:10px}
.toc a{color:var(--blue);text-decoration:none;margin-right:18px;white-space:nowrap}
section{margin-bottom:38px;scroll-margin-top:16px}
h2{font-size:19px;font-weight:500;margin:0 0 6px;padding-bottom:8px;border-bottom:1px solid #e3e8ee}
h3{font-size:15px;font-weight:500;margin:22px 0 8px}
h2 .num{display:inline-block;font-size:12px;font-weight:400;color:var(--blue);background:var(--blue-bg);border-radius:6px;padding:2px 8px;margin-right:10px;vertical-align:2px}
.desc{font-size:13px;color:var(--muted);margin:8px 0 16px}
table{width:100%;border-collapse:collapse;font-size:12.5px;margin:12px 0 18px}
th,td{border:1px solid #e3e8ee;padding:8px 10px;text-align:left;vertical-align:top}
th{background:#f4f7fa;font-weight:500;color:#0c447c;white-space:nowrap}
tbody tr:nth-child(even){background:#fafbfc}
code{font-family:var(--font-mono);font-size:11.5px;color:var(--blue);background:#f1f3f5;padding:1px 5px;border-radius:4px;word-break:break-word}
.note{font-size:13px;background:#eaf3fb;border-left:3px solid var(--blue);border-radius:0 8px 8px 0;padding:10px 14px;margin:14px 0}
.warn{font-size:13px;background:#fff7e8;border-left:3px solid #ba7517;border-radius:0 8px 8px 0;padding:10px 14px;margin:14px 0}
.cards{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin:16px 0 8px}
.mini{border:1px solid #e3e8ee;border-radius:10px;padding:12px 14px;background:#fafbfc}
.mini b{display:block;font-size:13px;font-weight:500;color:#0c447c;margin-bottom:4px}
.mini span{font-size:12px;color:var(--muted)}
.lane{border:1px solid var(--line);border-radius:12px;background:#fafbfc;padding:12px 16px;margin-bottom:10px}
.lane h3{margin:0 0 8px;border:0;padding:0}
.lane .tip{font-size:12px;color:var(--muted);margin:0 0 8px}
ul{margin:4px 0;padding-left:20px}
li{font-size:12.5px;margin:4px 0}
footer{border-top:1px solid #e3e8ee;padding-top:16px;margin-top:40px;font-size:12px;color:var(--muted)}
@media(max-width:820px){.page{padding:24px 18px 48px}.cards{grid-template-columns:repeat(2,1fr)}header.top{flex-direction:column}}
@media print{@page{size:A4;margin:12mm}body{background:#fff}.page{max-width:none;padding:0}.no-print{display:none !important}}
</style>
</head>
<body>
<div class="page">
<header class="top">
  <div>
    <h1>${name} · 项目画像与打包部署说明</h1>
    <p class="sub">业务人员可读　｜　三端插件工程　｜　按当前工作区自动生成</p>
  </div>
  <button class="print-btn no-print" type="button" onclick="window.print()">打印 / 存为 PDF</button>
</header>

<p class="lead">一句话记住这个项目：<b>后端出接口，浏览器端和手机端各自出页面</b>。三端分开打包、分开上线，页面代码不共用，但都访问同一套后端接口。</p>

<nav class="toc no-print">
  <b>目录</b>
  <a href="#s0">一分钟速记</a>
  <a href="#s1">本项目有什么</a>
  <a href="#s2">打包与上线怎么走</a>
  <a href="#s3">发版先后顺序</a>
  <a href="#s4">环境与数据库</a>
  <a href="#s5">在本助手里怎么点</a>
</nav>

<section id="s0">
  <h2><span class="num">速记</span>一分钟看懂，四条铁律</h2>
  <div class="cards">
    <div class="mini"><b>1　先分清三端</b><span>Server 出接口；Web 是电脑浏览器里的页面；App 是车间 PDA / 手持端页面。三端页面不互相拷贝。</span></div>
    <div class="mini"><b>2　产物形态不同</b><span>Server 是 DLL 程序文件；Web 是一整页静态目录；App 是一个安装包 zip。不要混着传。</span></div>
    <div class="mini"><b>3　发版有顺序</b><span>这次如果改了后端接口，必须先上 Server，再上 Web 或 App。只改页面时后端可以不动。</span></div>
    <div class="mini"><b>4　环境要对齐</b><span>打包前先选开发或正式。页面要连正在验证的那台服务器，否则看起来像「没发上去」。</span></div>
  </div>
</section>

<section id="s1">
  <h2><span class="num">画像</span>本项目现在有什么</h2>
  <p class="desc">下面是工作区自动扫出来的三端情况。业务人员只要知道：有没有这一端、产物叫什么、上线时大概做什么。</p>
  <table>
    <thead><tr><th>端</th><th>是什么</th><th>本项目状态</th><th>产物</th><th>上线时做什么</th></tr></thead>
    <tbody>
      <tr>
        <td><b>Server</b></td>
        <td>后端接口服务</td>
        <td>${laneState(portrait.server.root_present, serverPlugins.length)}</td>
        <td>DLL 程序文件</td>
        <td>停服务 → 备份 → 覆盖宿主插件目录同名文件 → 重启</td>
      </tr>
      <tr>
        <td><b>Web</b></td>
        <td>电脑浏览器子应用</td>
        <td>${laneState(portrait.web.root_present, webPlugins.length)}</td>
        <td>页面目录</td>
        <td>把页面目录发到 Web 宿主对应子应用路径</td>
      </tr>
      <tr>
        <td><b>App</b></td>
        <td>PDA / 手持端插件</td>
        <td>${laneState(portrait.app.root_present, appPlugins.length)}</td>
        <td>安装包 zip</td>
        <td>用资源升级上传；版本类型要对，版本号要往上加</td>
      </tr>
    </tbody>
  </table>

  <div class="lane">
    <h3>Server 插件</h3>
    <p class="tip">每个插件对应一个可替换的 DLL。</p>
    ${serverList}
  </div>
  <div class="lane">
    <h3>Web 子应用</h3>
    <p class="tip">每个子应用是浏览器里的一块业务页面。</p>
    ${webList}
  </div>
  <div class="lane">
    <h3>App 插件</h3>
    <p class="tip">安装包名和版本类型必须对得上，否则手机壳下载不到。</p>
    ${appList}
  </div>
</section>

<section id="s2">
  <h2><span class="num">流程</span>打包与上线怎么走</h2>
  <p class="desc">每一端都是同一条流水线：认出插件 → 打出产物 → 部署到对应位置 → 验证生效。当前本助手已经能在本机打包；真正上传到服务器仍按现场流程执行。</p>
  <table>
    <thead><tr><th>端</th><th>本机打包在做什么</th><th>打出来的东西</th><th>真正上线时</th><th>怎么确认生效</th></tr></thead>
    <tbody>
      <tr>
        <td><b>Server</b></td>
        <td>把该插件编译成发布版程序文件</td>
        <td>DLL</td>
        <td>覆盖宿主插件目录，并重启服务</td>
        <td>接口能直接调通，不是 404</td>
      </tr>
      <tr>
        <td><b>Web</b></td>
        <td>把页面构建成可发布的静态目录</td>
        <td>页面目录</td>
        <td>整目录发到 Web 宿主子应用路径</td>
        <td>主应用能打开对应业务页</td>
      </tr>
      <tr>
        <td><b>App</b></td>
        <td>构建并打成安装包</td>
        <td>zip 安装包</td>
        <td>资源升级上传，版本类型与版本号正确</td>
        <td>PDA 壳按版本下载到新包</td>
      </tr>
    </tbody>
  </table>
  <div class="note"><b>为什么产物长得不一样？</b>后端是程序文件，要嵌进服务里跑；Web 是浏览器直接打开的一串页面文件；App 要给手机壳下载，所以打成安装包。混传会发错地方。</div>
  <div class="warn"><b>当前能力说明：</b>在本助手「项目管理」里点「打包」，只会在本机生成安装包或程序文件，并记成「已打包，尚未上传」。不会自动停服务、不会自动覆盖服务器目录、也不会自动上传。</div>
</section>

<section id="s3">
  <h2><span class="num">顺序</span>发版先后顺序</h2>
  <p class="desc">每次准备上线前，先问一句：这次有没有改后端接口？</p>
  <table>
    <thead><tr><th>改动情况</th><th>怎么发</th><th>业务上怎么理解</th></tr></thead>
    <tbody>
      <tr>
        <td>只改了页面样式、筛选项、文案</td>
        <td>只发 Web 或 App</td>
        <td>后端不动，用户看到的是新页面</td>
      </tr>
      <tr>
        <td>已有接口够用，只接页面</td>
        <td>只发 Web 或 App</td>
        <td>后端不动</td>
      </tr>
      <tr>
        <td>新接口、改入参出参、新表新查询</td>
        <td>先 Server，验证接口后再发 Web / App</td>
        <td>先让服务器会算数，再让页面去取数</td>
      </tr>
    </tbody>
  </table>
  <div class="warn"><b>顺序反了会怎样？</b>常见现象是「本地有、服务器没有」：页面已经上去了，但服务器还是旧接口，页面一请求就失败。根因通常是漏发后端，或发了后端却没有重启服务。</div>
  <div class="note"><b>本项目约定：</b>清单里只要有 Server 变更，就先发 Server，再发 Web 或 App。</div>
</section>

<section id="s4">
  <h2><span class="num">环境</span>环境与数据库</h2>
  <p class="desc">开发：服务器=本机 Web 入口。正式/测试：服务器=配置中心。项目端口一律为本机后端 Port（各环境相同）。连接串、口令不会写进这份说明。</p>
  <h3>环境</h3>
  ${envRows
    ? `<table><thead><tr><th>环境</th><th>服务器</th><th>项目端口</th></tr></thead><tbody>${envRows}</tbody></table>`
    : '<p class="desc">还没有从项目配置里读到环境。</p>'}
  <h3>数据库</h3>
  ${dbRows
    ? `<table><thead><tr><th>环境</th><th>类型</th><th>连接地址</th><th>库名</th></tr></thead><tbody>${dbRows}</tbody></table>`
    : '<p class="desc">还没有从项目配置里读到数据库。</p>'}
</section>

<section id="s5">
  <h2><span class="num">操作</span>在本助手里怎么点</h2>
  <ol>
    <li>打开右侧「任务上下文」，点「项目管理」。</li>
    <li>在「环境」里确认开关：默认开发；打开后是正式。</li>
    <li>在「本次可部署」里找到这次改到的插件，点「打包」。</li>
    <li>若选了正式，会先提示确认，再点一次才开始。</li>
    <li>下方「发布记录」出现「已打包，尚未上传」后，可点「打开」查看本机安装包。</li>
    <li>真正上传到服务器，仍按现场运维流程执行；本页只帮你认清项目和打包结果。</li>
  </ol>
  <div class="note"><b>这份说明从哪来？</b>工作区被识别为「三端插件」工程后自动生成。普通文件夹不会出现。内容随项目插件清单、环境与数据库配置更新。</div>
</section>

<footer>
  <p>项目：${name}</p>
  <p>架构：三端插件　｜　生成位置：本机项目管理账本　｜　不写入工程目录</p>
</footer>
</div>
</body>
</html>`
}

function laneState(present: boolean, count: number): string {
  if (!present) return '没有这一端'
  if (count === 0) return '目录在，还没有插件'
  return `已识别 ${count} 个插件`
}

function listOrNone(items: string[]): string {
  if (!items.length) return '<p class="tip">暂无</p>'
  return `<ul>${items.map((item) => `<li>${item}</li>`).join('')}</ul>`
}

function esc(value: string): string {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}
