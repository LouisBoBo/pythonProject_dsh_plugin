/**
 * 左侧栏「专家·技能·连接器」：DSH 0.2.1+ 用 sidebar.panellist（与知识库同槽）；
 * 无 docked panel 时回退 sidebar.footer.action。
 * BUILD_MARK: esc-0.1.94-market-copy
 */
window.__ModuleLoader__.load({
  id: '@zhongruan/dsh-esc',
  factory: (require) => {
    var module = { exports: {} }
    var React = require('react')
    var h = React.createElement
    var useState = React.useState
    var useEffect = React.useEffect

    var PLUGIN_ID = '@zhongruan/dsh-esc'
    var PANEL_ID = 'esc'
    var WORKSPACE_EVENT = '@lemoncat7/dsh-plugin-ui/workspace-activate'
    /** apply() 里挂上，创建技能时关掉面板回到对话 */
    var escWorkspace = null
    var CREATE_SKILL_CHAT_DRAFT =
      '请帮我创建一个 ESC 技能：\n' +
      '- 名称：\n' +
      '- 何时用（触发词）：\n' +
      '- 步骤：\n' +
      '- 需要的连接器（如 mes / mcp-chart，没有可写无）：'

    function flashToast(ok, text) {
      ensureCss()
      if (typeof document === 'undefined') return
      var el = document.createElement('div')
      el.className = 'esc-toast' + (ok ? ' ok' : ok === false ? ' err' : '')
      el.textContent = text
      document.body.appendChild(el)
      setTimeout(function () {
        if (el.parentNode) el.parentNode.removeChild(el)
      }, 3200)
    }

    /** 尽量把草稿写入对话输入框（textarea / contenteditable）。 */
    function tryFillComposer(text) {
      if (typeof document === 'undefined') return false
      var nodes = Array.prototype.slice.call(document.querySelectorAll('textarea, [contenteditable="true"]'))
      var best = null
      var bestArea = 0
      nodes.forEach(function (el) {
        if (!el || !el.getBoundingClientRect) return
        if (el.closest && (el.closest('.esc-dialog') || el.closest('.esc-modal') || el.closest('.esc-root'))) return
        var r = el.getBoundingClientRect()
        if (r.width < 160 || r.height < 28 || r.bottom < 0 || r.top > window.innerHeight) return
        var area = r.width * r.height
        if (area > bestArea) {
          bestArea = area
          best = el
        }
      })
      if (!best) return false
      try {
        best.focus()
      } catch (e) {}
      var tag = String(best.tagName || '').toUpperCase()
      if (tag === 'TEXTAREA' || tag === 'INPUT') {
        var desc = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')
          || Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')
        if (desc && desc.set) desc.set.call(best, text)
        else best.value = text
        best.dispatchEvent(new Event('input', { bubbles: true }))
        best.dispatchEvent(new Event('change', { bubbles: true }))
        return true
      }
      try {
        document.execCommand('selectAll', false, null)
        document.execCommand('insertText', false, text)
        return true
      } catch (e2) {
        best.textContent = text
        best.dispatchEvent(new Event('input', { bubbles: true }))
        return true
      }
    }

    /** 创建技能主路径：关面板 → 回对话 → 预填草稿（不弹表单）。 */
    function beginCreateSkillViaChat() {
      if (escWorkspace && typeof escWorkspace.close === 'function') escWorkspace.close()
      setTimeout(function () {
        var filled = tryFillComposer(CREATE_SKILL_CHAT_DRAFT)
        flashToast(
          true,
          filled ? '已回到对话，补全后发送即可创建技能' : '请在对话里描述要创建的技能并发送',
        )
      }, 80)
    }

    function servicePort() {
      try {
        var p = localStorage.getItem('dsh-esc-port')
        if (p && /^\d+$/.test(p)) return p
      } catch (e) {}
      return '18786'
    }
    function serviceBase() {
      return 'http://127.0.0.1:' + servicePort()
    }
    function rememberPort(port) {
      try {
        if (port) localStorage.setItem('dsh-esc-port', String(port))
      } catch (e) {}
    }
    function fetchJson(url, opts) {
      opts = opts || {}
      var timeoutMs = opts.timeoutMs || 30000
      var rest = {}
      Object.keys(opts).forEach(function (k) {
        if (k !== 'timeoutMs') rest[k] = opts[k]
      })
      var headers = Object.assign({ 'X-DSH-Esc': '1' }, rest.headers || {})
      rest.headers = headers
      return fetch(url, Object.assign({ cache: 'no-store', signal: AbortSignal.timeout(timeoutMs) }, rest)).then(function (r) {
        return r.text().then(function (text) {
          var d = {}
          try {
            d = text ? JSON.parse(text) : {}
          } catch (e) {
            d = { ok: false, detail: text.slice(0, 200) || '非 JSON' }
          }
          return { http: r.status, ok: r.ok && d && d.ok !== false, d: d }
        })
      })
    }

    var ESC_CSS =
      ':has(> .esc-launcher),:has(> div > .esc-launcher){flex-wrap:wrap}' +
      ':has(> .esc-launcher--rail),:has(> div > .esc-launcher--rail){flex-direction:column;align-items:center}' +
      '.esc-launcher{display:flex;flex:0 0 calc(100% + 4px);order:-1;min-width:0;gap:4px;width:calc(100% + 4px);margin:4px -2px;box-sizing:border-box}' +
      '.esc-launcher--rail{flex:none;width:36px;margin:8px 0 10px;flex-direction:column;align-items:center}' +
      '.esc-trigger{position:relative;flex:1 1 auto;min-width:0;display:flex;align-items:center;gap:8px;height:36px;margin:0;padding:0 10px 0 8px;border:0;border-radius:12px;background:transparent;color:inherit;cursor:pointer;font:inherit;font-size:14px;line-height:22px;white-space:nowrap}' +
      '.esc-trigger:hover{background:var(--surface-hover,rgba(127,127,127,.12))}' +
      '.esc-trigger.is-active{background:var(--surface-hover,rgba(127,127,127,.16))}' +
      '.esc-trigger--rail{width:36px;height:36px;padding:0;justify-content:center;border-radius:50%}' +
      '.esc-root{--esc-bg:#fff;--esc-bg2:#f3f4f6;--esc-text:#111827;--esc-text2:#6b7280;--esc-text3:#9ca3af;--esc-border:#eceff3;--esc-brand:#111827;--esc-radius:16px;display:flex;flex-direction:column;height:100%;min-height:0;background:var(--esc-bg2);color:var(--esc-text);font-family:system-ui,"PingFang SC","Noto Sans SC",sans-serif;font-size:13px;line-height:1.5}' +
      '.esc-header{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:14px 20px 10px;background:var(--esc-bg);border-bottom:1px solid var(--esc-border);flex-shrink:0}' +
      '.esc-tabs{display:flex;gap:18px;align-items:center}' +
      '.esc-tab{padding:6px 0;border:none;background:transparent;color:var(--esc-text2);cursor:pointer;font:inherit;font-size:14px;position:relative}' +
      '.esc-tab.on{color:var(--esc-text);font-weight:600}' +
      '.esc-tab.on:after{content:"";position:absolute;left:0;right:0;bottom:-10px;height:2px;background:#111827;border-radius:1px}' +
      '.esc-search{flex:1;max-width:280px;height:34px;border:1px solid var(--esc-border);border-radius:18px;padding:0 12px;font:inherit;background:#f9fafb}' +
      '.esc-body{flex:1;overflow:auto;padding:16px 20px 32px}' +
      '.esc-banner{padding:10px 12px;border-radius:10px;background:#fff;color:var(--esc-text2);margin-bottom:14px;border:1px solid var(--esc-border)}' +
      '.esc-error{padding:10px 12px;border-radius:8px;background:#fef2f2;color:#dc2626;margin-bottom:16px}' +
      '.esc-chips{display:flex;flex-wrap:wrap;gap:8px;margin:0 0 14px}' +
      '.esc-chip{border:1px solid var(--esc-border);background:#fff;border-radius:16px;padding:4px 12px;font:inherit;cursor:pointer;color:var(--esc-text2)}' +
      '.esc-chip.on{background:#111827;color:#fff;border-color:#111827}' +
      '.esc-source{display:flex;gap:8px;margin:0 0 12px}' +
      '.esc-source-btn{border:1px solid var(--esc-border);background:#fff;border-radius:18px;padding:6px 14px;font:inherit;cursor:pointer;color:var(--esc-text2);font-weight:600}' +
      '.esc-source-btn.on{background:#111827;color:#fff;border-color:#111827}' +
      '.esc-pager{display:flex;align-items:center;justify-content:center;gap:10px;margin:16px 0 0}' +
      '.esc-pager button{border:1px solid var(--esc-border);background:#fff;border-radius:8px;padding:4px 10px;font:inherit;cursor:pointer}' +
      '.esc-pager button:disabled{opacity:.45;cursor:not-allowed}' +
      '.esc-hub-badge{display:inline-block;margin-left:6px;font-size:10px;padding:1px 6px;border-radius:999px;background:#eff6ff;color:#1d4ed8;vertical-align:middle}' +
      '.esc-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:14px;align-items:start}' +
      '.esc-card{text-align:left;padding:16px;border:1px solid var(--esc-border);border-radius:var(--esc-radius);background:#fff;display:flex;flex-direction:column;gap:8px;min-height:0}' +
      '.esc-card-skill{gap:0;padding:14px 16px;cursor:pointer}' +
      '.esc-card-skill:hover,.esc-card-scene:hover{border-color:#d1d5db}' +
      '.esc-card-scene{height:176px;box-sizing:border-box;overflow:hidden;cursor:pointer}' +
      '.esc-card-scene h3{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}' +
      '.esc-card-scene .esc-desc{min-height:38px}' +
      '.esc-card-scene .esc-tags{margin-top:auto;flex-wrap:nowrap;overflow:hidden}' +
      '.esc-card-scene .esc-actions{margin-top:0;flex-shrink:0}' +
      /* 专家卡：保持原先自然高度，不锁死 height；标签单行，过多用 … */
      '.esc-card-expert h3{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}' +
      '.esc-card-expert .esc-tags{flex-wrap:nowrap;overflow:hidden;flex-shrink:0}' +
      '.esc-card-expert .esc-tag{flex:0 0 auto;white-space:nowrap}' +
      '.esc-card-expert .esc-tag.esc-tag-more{flex:0 0 auto}' +
      '.esc-card-expert .esc-actions{flex-shrink:0}' +
      '.esc-card-conn{height:200px;box-sizing:border-box;gap:6px;overflow:hidden}' +
      '.esc-card-conn.esc-card-conn-wide{height:auto;min-height:200px;overflow:visible}' +
      '.esc-card-extra{flex:1;min-height:0;overflow:hidden}' +
      '.esc-card-conn-wide .esc-card-extra{overflow:visible}' +
      '.esc-conn-fold{margin:0;color:var(--esc-text3);font-size:12px;line-height:1.45}' +
      '.esc-field-2{display:grid;grid-template-columns:1fr 1fr;gap:4px}' +
      '.esc-field-2 input{min-width:0}' +
      '.esc-card-conn .esc-hint{margin:0;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}' +
      '.esc-card-conn .esc-actions{margin-top:auto}' +
      '.esc-card-conn .esc-field{gap:4px}' +
      '.esc-card-conn .esc-field input{padding:6px 10px}' +
      '.esc-card-hd{display:flex;gap:12px;align-items:flex-start}' +
      '.esc-avatar{width:44px;height:44px;border-radius:50%;object-fit:cover;background:#e5e7eb;flex-shrink:0}' +
      '.esc-avatar.sq{border-radius:12px}' +
      '.esc-card h3{margin:0;font-size:15px;font-weight:650}' +
      '.esc-muted{margin:0;color:var(--esc-text2);font-size:12px}' +
      '.esc-desc{margin:0;color:var(--esc-text3);font-size:12px;line-height:1.55;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}' +
      '.esc-tags{display:flex;flex-wrap:wrap;gap:6px;margin-top:auto}' +
      '.esc-tag{font-size:11px;padding:2px 8px;border-radius:999px;background:#f3f4f6;color:#4b5563}' +
      '.esc-actions{display:flex;justify-content:flex-end;align-items:center;gap:8px;margin-top:auto}' +
      '.esc-summon{border:0;border-radius:16px;padding:6px 14px;background:#111827;color:#fff;cursor:pointer;font:inherit;font-size:12px;font-weight:600}' +
      '.esc-summon.on{background:#166534;color:#fff}' +
      '.esc-banner{margin:0 0 12px;padding:10px 12px;border-radius:10px;background:#ecfdf3;color:#14532d;font-size:13px;font-weight:600}' +
      '.esc-plus{width:28px;height:28px;border:0;border-radius:8px;background:#f3f4f6;cursor:pointer;font:inherit;font-size:18px;line-height:1;color:#374151;display:inline-flex;align-items:center;justify-content:center;padding:0}' +
      '.esc-plus.on{background:#dcfce7;color:#166534}' +
      '.esc-plus.loading{cursor:wait;opacity:.9}' +
      '.esc-spin{width:14px;height:14px;border:2px solid #d1d5db;border-top-color:#111827;border-radius:50%;animation:esc-spin .7s linear infinite;box-sizing:border-box}' +
      '.esc-spin.light{border-color:rgba(255,255,255,.35);border-top-color:#fff}' +
      '@keyframes esc-spin{to{transform:rotate(360deg)}}' +
      '.esc-detail-install.loading{display:inline-flex;align-items:center;justify-content:center;gap:8px;cursor:wait}' +
      '.esc-row{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;padding:14px 16px;border:1px solid var(--esc-border);border-radius:var(--esc-radius);background:#fff;margin-bottom:10px}' +
      '.esc-btn{padding:7px 12px;border-radius:8px;border:1px solid var(--esc-border);background:#fff;cursor:pointer;font:inherit}' +
      '.esc-btn.primary{background:#111827;border-color:transparent;color:#fff}' +
      '.esc-btn:disabled{opacity:.5;cursor:not-allowed}' +
      '.esc-btn.icon{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border-radius:8px;color:#4b5563}' +
      '.esc-btn.icon:hover:not(:disabled){background:#f3f4f6;color:#111827}' +
      '.esc-btn.icon:disabled{opacity:.45}' +
      '.esc-btn.icon .esc-spin{width:14px;height:14px;border-width:2px}' +
      '.esc-field{display:flex;flex-direction:column;gap:6px;margin:0}' +
      '.esc-field input,.esc-field select,.esc-field textarea{padding:8px 10px;border-radius:8px;border:1px solid var(--esc-border);font:inherit}' +
      '.esc-field textarea{min-height:120px;resize:vertical;line-height:1.5}' +
      '.esc-field textarea::placeholder{color:var(--text-tertiary,#9ca3af);white-space:pre-wrap}' +
      '.esc-hint{font-size:12px;color:var(--esc-text3);margin:0 0 12px}' +
      '.esc-toast{position:fixed;top:16px;left:50%;transform:translateX(-50%);z-index:2147483000;padding:8px 14px;border-radius:8px;background:#111827;color:#fff}' +
      '.esc-card.summoned{outline:2px solid #86efac}' +
      '.esc-toast.ok{background:#166534}' +
      '.esc-toast.err{background:#991b1b}' +
      '.esc-toolbar{display:flex;justify-content:space-between;align-items:center;gap:8px;margin:0 0 12px}' +
      '.esc-issue{margin:6px 0 0;padding:8px 10px;border-radius:8px;font-size:12px;line-height:1.5}' +
      '.esc-issue.err{background:#fef2f2;color:#991b1b}' +
      '.esc-issue.warn{background:#fffbeb;color:#92400e}' +
      '.esc-modal{position:fixed;inset:0;z-index:2147483001;background:rgba(15,23,42,.45);display:flex;align-items:center;justify-content:center;padding:20px}' +
      '.esc-dialog{width:min(560px,100%);max-height:86vh;overflow:auto;background:#fff;border-radius:16px;padding:18px;color:#111}' +
      '.esc-detail{position:relative;width:min(520px,100%);max-height:86vh;overflow:auto;background:#fff;border-radius:24px;padding:22px 24px 24px;color:#111}' +
      '.esc-detail-close{position:absolute;top:16px;right:16px;width:32px;height:32px;border:0;border-radius:50%;background:transparent;cursor:pointer;font-size:20px;line-height:1;color:#6b7280}' +
      '.esc-detail-close:hover{background:#f3f4f6}' +
      '.esc-detail-hd{display:flex;gap:14px;align-items:center;padding-right:36px}' +
      '.esc-detail-hd .esc-avatar{width:56px;height:56px;border-radius:16px}' +
      '.esc-detail h2{margin:0;font-size:22px;font-weight:700}' +
      '.esc-detail-install{margin:14px 0 0;border:0;border-radius:22px;padding:8px 18px;background:#111827;color:#fff;cursor:pointer;font:inherit;font-size:14px;font-weight:650}' +
      '.esc-detail-install.on{background:#dcfce7;color:#166534}' +
      '.esc-detail-actions{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:14px 0 0}' +
      '.esc-detail-note{margin:10px 0 0;color:#9ca3af;font-size:12px;line-height:1.5}' +
      '.esc-detail-lead{margin:14px 0 0;color:#4b5563;font-size:14px;line-height:1.65}' +
      '.esc-detail-sec{margin:22px 0 8px;display:flex;align-items:center;gap:8px;color:#6b7280;font-size:13px;font-weight:600}' +
      '.esc-detail-pill{margin:0;padding:10px 14px;border-radius:12px;background:#f3f4f6;color:#111827;font-size:13px}' +
      '.esc-detail-tags{display:flex;flex-wrap:wrap;gap:6px;margin:8px 0 0}' +
      '.esc-detail-sop{margin:8px 0 0;padding:12px 14px;border-radius:12px;background:#f9fafb;white-space:pre-wrap;font-size:12px;line-height:1.65;max-height:36vh;overflow:auto}' +
      '.esc-detail-item{display:flex;gap:12px;align-items:flex-start;padding:10px 12px;border-radius:12px;background:#f9fafb;margin:8px 0 0}' +
      '.esc-detail-item .esc-avatar{width:40px;height:40px}' +
      '.esc-detail-item h4{margin:0;font-size:14px;font-weight:650}' +
      '.esc-detail-item p{margin:4px 0 0;color:#6b7280;font-size:13px;line-height:1.5}' +
      '.esc-detail-empty{margin:8px 0 0;color:#9ca3af;font-size:13px}' +
      '.esc-detail-list{margin:8px 0 0;padding-left:18px;color:#374151;font-size:13px;line-height:1.65}' +
      '.esc-detail-list li{margin:0 0 6px}' +
      '.esc-check{display:flex;align-items:flex-start;gap:8px;margin:6px 0;font-size:13px}' +
      '.esc-scene-chip-wrap{position:relative;display:inline-flex}' +
      '.esc-scene-chip{height:28px;max-width:176px;border:1px solid var(--border, #e5e7eb);border-radius:8px;padding:0 10px;background:transparent;color:inherit;cursor:pointer;font:inherit;font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}' +
      '.esc-scene-chip.on{background:#ecfdf3;border-color:#86efac;color:#14532d}' +
      '.esc-scene-chip-menu{position:absolute;bottom:34px;left:0;z-index:50;width:280px;max-height:min(380px,70vh);overflow:auto;background:var(--dialog-surface,#fff);color:var(--text,#111);border:1px solid var(--border,#e5e7eb);border-radius:16px;box-shadow:0 12px 32px rgba(0,0,0,.14);padding:8px}' +
      '.esc-scene-chip-search{display:flex;align-items:center;gap:8px;margin:2px 4px 8px;padding:8px 10px;border-radius:10px;background:rgba(127,127,127,.1)}' +
      '.esc-scene-chip-search input{border:0;outline:0;background:transparent;width:100%;min-width:0;color:inherit;font:inherit;font-size:13px}' +
      '.esc-scene-chip-search input::placeholder{color:var(--text-tertiary,#9ca3af)}' +
      '.esc-scene-chip-row{display:flex;align-items:center;gap:10px;width:100%;text-align:left;border:0;background:transparent;color:inherit;padding:8px 10px;border-radius:10px;cursor:pointer;font:inherit;font-size:14px}' +
      '.esc-scene-chip-row:hover,.esc-scene-chip-row.on{background:rgba(127,127,127,.12)}' +
      '.esc-scene-chip-ava{width:32px;height:32px;border-radius:50%;object-fit:cover;flex:none;background:#e5e7eb}' +
      '.esc-scene-chip-ava.letter{display:flex;align-items:center;justify-content:center;font-size:13px;font-weight:700}' +
      '.esc-scene-chip-empty{padding:16px 10px;font-size:13px;color:var(--text-tertiary,#9ca3af)}' +
      '.esc-scene-chip-foot{margin-top:4px;padding-top:6px;border-top:1px solid var(--border,#e5e7eb)}' +
      '.esc-scene-chip-more{color:var(--text-secondary,#6b7280);font-size:13px}' +
      '@media (max-width:900px){.esc-grid{grid-template-columns:1fr}}'

    function ensureCss() {
      if (typeof document === 'undefined') return
      var style = document.getElementById('esc-ui-css')
      if (!style) {
        style = document.createElement('style')
        style.id = 'esc-ui-css'
        document.head.appendChild(style)
      }
      style.textContent = ESC_CSS
    }

    function svgEl(attrs, children) {
      return React.createElement.apply(React, ['svg', attrs].concat(children || []))
    }
    function EscIcon(size) {
      size = size || 16
      return svgEl({ width: size, height: size, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' }, [
        h('circle', { cx: '6', cy: '6', r: '2.2', stroke: 'currentColor', strokeWidth: '1.2' }),
        h('rect', { x: '9.2', y: '8.8', width: '4.4', height: '4.4', rx: '1', stroke: 'currentColor', strokeWidth: '1.2' }),
        h('path', { d: 'M8 6h3.5M6 8v3', stroke: 'currentColor', strokeWidth: '1.2', strokeLinecap: 'round' }),
      ])
    }
    /** AI 扩写：星芒小图标 */
    function AiSparkIcon(size) {
      size = size || 16
      return svgEl({ width: size, height: size, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' }, [
        h('path', {
          d: 'M8 1.6l1.05 3.55L12.6 6.2l-3.55 1.05L8 10.8 6.95 7.25 3.4 6.2l3.55-1.05L8 1.6z',
          stroke: 'currentColor',
          strokeWidth: '1.2',
          strokeLinejoin: 'round',
        }),
        h('path', {
          d: 'M12.2 9.4l.55 1.85 1.85.55-1.85.55-.55 1.85-.55-1.85-1.85-.55 1.85-.55.55-1.85z',
          stroke: 'currentColor',
          strokeWidth: '1.1',
          strokeLinejoin: 'round',
        }),
      ])
    }
    /** 技能下载安装转圈 */
    function EscSpin(light) {
      return h('span', {
        className: 'esc-spin' + (light ? ' light' : ''),
        role: 'status',
        'aria-label': '正在下载安装',
      })
    }

    function activatePluginWorkspace(pluginId) {
      window.dispatchEvent(new CustomEvent(WORKSPACE_EVENT, { detail: { pluginId: pluginId } }))
    }
    function observePluginWorkspace(pluginId, close) {
      function onActivate(event) {
        var detail = event.detail
        if (!detail || detail.pluginId !== pluginId) close()
      }
      window.addEventListener(WORKSPACE_EVENT, onActivate)
      return function () {
        window.removeEventListener(WORKSPACE_EVENT, onActivate)
      }
    }
    function registerMainPanel(ctx, id, priority, render, onHidden) {
      var layout = ctx.layout
      if (!layout || typeof layout.selectPanel !== 'function') {
        return ctx.slots.register({ name: 'conversation', priority: priority }, render)
      }
      var disposed = false
      var generation = 0
      function Body() {
        useEffect(function () {
          var current = ++generation
          return function () {
            queueMicrotask(function () {
              if (!disposed && generation === current && typeof onHidden === 'function') onHidden()
            })
          }
        }, [])
        return render()
      }
      var remove = ctx.slots.register({ name: 'main', key: id }, Body)
      var dispose = function () {
        if (disposed) return
        disposed = true
        remove()
      }
      try {
        layout.selectPanel(id)
      } catch (err) {
        dispose()
        throw err
      }
      return dispose
    }

    function Toast(props) {
      if (!props.text) return null
      return h('div', { className: 'esc-toast' + (props.ok ? ' ok' : props.ok === false ? ' err' : '') }, props.text)
    }

    function EscView() {
      var tabState = useState('scenes')
      var tab = tabState[0]
      var setTab = tabState[1]
      var qState = useState('')
      var q = qState[0]
      var setQ = qState[1]
      var chipState = useState('全部')
      var chip = chipState[0]
      var setChip = chipState[1]
      var skillSourceState = useState('company')
      var skillSource = skillSourceState[0]
      var setSkillSource = skillSourceState[1]
      var expertSourceState = useState('company')
      var expertSource = expertSourceState[0]
      var setExpertSource = expertSourceState[1]
      var expertFormState = useState(null)
      var expertForm = expertFormState[0]
      var setExpertForm = expertFormState[1]
      var skillFormState = useState(null)
      var skillForm = skillFormState[0]
      var setSkillForm = skillFormState[1]
      var hubPageState = useState(1)
      var hubPage = hubPageState[0]
      var setHubPage = hubPageState[1]
      var hubState = useState({ items: [], total: 0, page: 1, pageSize: 12, categories: [], loading: false, error: '' })
      var hub = hubState[0]
      var setHub = hubState[1]
      var hubPreviewState = useState(null)
      var hubPreview = hubPreviewState[0]
      var setHubPreview = hubPreviewState[1]
      var hubBusySlugState = useState('')
      var hubBusySlug = hubBusySlugState[0]
      var setHubBusySlug = hubBusySlugState[1]
      var catalogStampState = useState(0)
      var catalogStamp = catalogStampState[0]
      var setCatalogStamp = catalogStampState[1]
      var dataState = useState(null)
      var data = dataState[0]
      var setData = dataState[1]
      var errState = useState('')
      var err = errState[0]
      var setErr = errState[1]
      var toastState = useState(null)
      var toast = toastState[0]
      var setToast = toastState[1]
      var busyState = useState(false)
      var busy = busyState[0]
      var setBusy = busyState[1]
      var draftsState = useState({})
      var drafts = draftsState[0]
      var setDrafts = draftsState[1]
      var createState = useState(null)
      var create = createState[0]
      var setCreate = createState[1]
      var skillDetailState = useState(null)
      var skillDetailId = skillDetailState[0]
      var setSkillDetailId = skillDetailState[1]
      var sceneDetailState = useState(null)
      var sceneDetailId = sceneDetailState[0]
      var setSceneDetailId = sceneDetailState[1]
      var reviewState = useState(null)
      var liveReview = reviewState[0]
      var setLiveReview = reviewState[1]
      var connOpenState = useState({})
      var connOpen = connOpenState[0]
      var setConnOpen = connOpenState[1]

      function toastMsg(ok, text) {
        setToast({ ok: ok, text: text })
        setTimeout(function () {
          setToast(null)
        }, 3600)
      }

      function loadAll() {
        return Promise.all([
          fetchJson(serviceBase() + '/api/catalog'),
          fetchJson(serviceBase() + '/api/session-state'),
          fetchJson(serviceBase() + '/health'),
        ]).then(function (rows) {
          if (!rows[0].ok) throw new Error(rows[0].d.detail || '目录加载失败')
          var catalog = rows[0].d
          var state = (rows[1].ok && rows[1].d.state) || {}
          if (rows[2].ok && rows[2].d.view && rows[2].d.view.port) rememberPort(rows[2].d.view.port)
          setData({ catalog: catalog, state: state, health: rows[2].ok ? rows[2].d : null, draft: rows[1].ok ? rows[1].d.draft : null })
          setDrafts(Object.assign({}, state.connectors || {}))
          setCatalogStamp(function (n) {
            return n + 1
          })
          setErr('')
        }).catch(function (e) {
          setErr(String(e.message || e) + '。请确认宿主已加载插件，本机 18786 在听。')
          throw e
        })
      }

      useEffect(function () {
        loadAll()
      }, [])

      useEffect(
        function () {
          if (!create) {
            setLiveReview(null)
            return
          }
          var cancelled = false
          fetchJson(serviceBase() + '/api/scenes/review', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              expertId: create.expertId,
              skillIds: create.skillIds,
              connectorIds: create.connectorIds,
              ignoreSceneId: create.mode === 'edit' && create.id ? create.id : undefined,
            }),
          }).then(function (r) {
            if (!cancelled) setLiveReview(r.d.review || null)
          })
          return function () {
            cancelled = true
          }
        },
        [
          create && create.mode,
          create && create.id,
          create && create.expertId,
          create && (create.skillIds || []).join(','),
          create && (create.connectorIds || []).join(','),
        ],
      )

      useEffect(
        function () {
          if (tab !== 'skills' || skillSource !== 'skillhub') return
          var cancelled = false
          var timer = setTimeout(function () {
            setHub(function (prev) {
              return Object.assign({}, prev, { loading: true, error: '' })
            })
            var cat = !chip || chip === '全部' ? '' : chip
            fetchJson(
              serviceBase() +
                '/api/skillhub/market?keyword=' +
                encodeURIComponent(q || '') +
                '&category=' +
                encodeURIComponent(cat) +
                '&page=' +
                hubPage,
            )
              .then(function (r) {
                if (cancelled) return
                if (!r.ok) throw new Error(r.d.detail || 'SkillHub 加载失败')
                setHub({
                  items: r.d.items || [],
                  total: r.d.total || 0,
                  page: r.d.page || 1,
                  pageSize: r.d.pageSize || 12,
                  categories: r.d.categories || [],
                  loading: false,
                  error: '',
                })
              })
              .catch(function (e) {
                if (cancelled) return
                setHub(function (prev) {
                  return Object.assign({}, prev, { loading: false, error: String(e.message || e) })
                })
              })
          }, 280)
          return function () {
            cancelled = true
            clearTimeout(timer)
          }
        },
        [tab, skillSource, q, chip, hubPage, catalogStamp],
      )

      function run(fn, okText) {
        setBusy(true)
        return Promise.resolve()
          .then(fn)
          .then(function () {
            return loadAll()
          })
          .then(function () {
            setBusy(false)
            if (okText) toastMsg(true, okText)
            return true
          })
          .catch(function (e) {
            setBusy(false)
            toastMsg(false, String(e.message || e))
            return false
          })
      }

      if (!data) {
        return h('div', { className: 'esc-root' }, [
          h('div', { className: 'esc-body' }, err ? h('div', { className: 'esc-error' }, err) : '正在连接本机服务…'),
        ])
      }

      var catalog = data.catalog
      var state = data.state || {}
      var expertId = state.sessionExpertId || state.activeExpertId || ''
      var summonedIds = (state.summonedSceneIds || []).slice()
      var summonedExpertIds = (state.summonedExpertIds || []).slice()
      var skills = state.skills || {}
      var connectors = state.connectors || {}
      var limits = catalog.limits || { maxSkills: 3, maxConnectors: 3, maxUserExperts: 20, maxUserSkills: 30 }

      function skillInUse(id) {
        return !!(skills[id] && skills[id].enabled)
      }

      var DEFAULT_EXPERT_FRAMEWORK =
        '你是【身份：岗位 + 几年经验 / 熟悉什么】。读者是【主管 / 工艺 / 质量 / …】。语气【专业、短句、表格优先】。不写代码、不部署、不闲聊。\n\n' +
        '职责边界：\n' +
        '1. 做什么：【本专家负责的分析 / 评审 / 辅导范围】\n' +
        '2. 不做什么：【明确排除项；查数步骤放技能手册，这里不写 kind、不写几节几张图】\n' +
        '3. 证据与禁编造：只解读当前技能 SOP 允许且工具已返回的数字；失败写 error.code，禁止编造。\n' +
        '4. 与其它能力并存：【例如未召唤本专家时不抢 mes_pcb】\n\n' +
        '## 排版\n\n' +
        '- 能成表的一律表格；不能成表用短段落，每段一个判断。\n' +
        '- 禁止大段连续叙述。\n'

      function expertFrameworkText() {
        return (data && data.catalog && data.catalog.expertBodyFramework) || DEFAULT_EXPERT_FRAMEWORK
      }

      function openExpertForm(prefill) {
        var isEdit = !!(prefill && prefill.id)
        var bodyText = (prefill && (prefill.body || prefill.preview)) || ''
        setExpertForm({
          id: (prefill && prefill.id) || '',
          title: (prefill && prefill.title) || '',
          role: (prefill && prefill.role) || '',
          tags: ((prefill && prefill.tags) || []).join('，'),
          // 新建人设为空，框架只当 placeholder；编辑保留原文。技能与连接器不在本表单配置。
          body: bodyText || '',
          expandBusy: false,
        })
      }

      function expandExpertBodyAi() {
        if (!expertForm) return
        if (!String(expertForm.title || '').trim()) {
          toastMsg(false, '请先填写专家名称')
          return
        }
        var brief = {
          title: expertForm.title,
          role: expertForm.role,
          tags: String(expertForm.tags || '')
            .split(/[,，]/)
            .map(function (x) {
              return x.trim()
            })
            .filter(Boolean),
          body: expertForm.body || expertFrameworkText(),
        }
        setExpertForm(function (prev) {
          return prev ? Object.assign({}, prev, { expandBusy: true }) : prev
        })
        fetchJson(serviceBase() + '/api/experts/expand-body', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(brief),
        })
          .then(function (r) {
            if (!r.ok) {
              var detail = r.d.detail || '扩写失败'
              if (detail === 'not found') detail = '本机服务版本过旧，请 ⌘⇧R 强刷或重启宿主后再试'
              throw new Error(detail)
            }
            setExpertForm(function (prev) {
              if (!prev) return prev
              return Object.assign({}, prev, { body: r.d.body || prev.body, expandBusy: false })
            })
            toastMsg(true, '已按框架扩写人设')
          })
          .catch(function (e) {
            setExpertForm(function (prev) {
              return prev ? Object.assign({}, prev, { expandBusy: false }) : prev
            })
            toastMsg(false, String(e.message || e))
          })
      }

      function openSkillForm(prefill) {
        setSkillForm({
          id: (prefill && prefill.id) || '',
          name: (prefill && prefill.name) || '',
          description: (prefill && prefill.description) || '',
          category: (prefill && prefill.category) || '自建',
          triggers: ((prefill && prefill.triggers) || []).join('，'),
          requiredConnectorIds: ((prefill && prefill.requiredConnectorIds) || []).slice(),
          optionalConnectorIds: ((prefill && prefill.optionalConnectorIds) || []).slice(),
          body: (prefill && (prefill.sop || prefill.body)) || '',
          enable: !(prefill && prefill.id),
        })
      }

      function saveExpertForm() {
        if (!expertForm) return
        var payload = {
          title: expertForm.title,
          role: expertForm.role,
          tags: String(expertForm.tags || '')
            .split(/[,，]/)
            .map(function (x) {
              return x.trim()
            })
            .filter(Boolean),
          body: expertForm.body,
          preferredSkillIds: [],
          preferredConnectorIds: [],
        }
        run(function () {
          var url = expertForm.id
            ? serviceBase() + '/api/experts/' + encodeURIComponent(expertForm.id)
            : serviceBase() + '/api/experts'
          return fetchJson(url, {
            method: expertForm.id ? 'PUT' : 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          }).then(function (r) {
            if (!r.ok) throw new Error(r.d.detail || '保存专家失败')
            setExpertForm(null)
            setExpertSource('mine')
            setCatalogStamp(function (n) {
              return n + 1
            })
          })
        }, expertForm.id ? '已更新专家' : '已创建专家')
      }

      function saveSkillForm() {
        if (!skillForm) return
        var payload = {
          name: skillForm.name,
          description: skillForm.description,
          category: skillForm.category || '自建',
          triggers: String(skillForm.triggers || '')
            .split(/[,，]/)
            .map(function (x) {
              return x.trim()
            })
            .filter(Boolean),
          requiredConnectorIds: skillForm.requiredConnectorIds || [],
          optionalConnectorIds: skillForm.optionalConnectorIds || [],
          body: skillForm.body,
          enable: !!skillForm.enable,
        }
        run(function () {
          var url = skillForm.id
            ? serviceBase() + '/api/skills/' + encodeURIComponent(skillForm.id)
            : serviceBase() + '/api/skills'
          return fetchJson(url, {
            method: skillForm.id ? 'PUT' : 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          }).then(function (r) {
            if (!r.ok) throw new Error(r.d.detail || '保存技能失败')
            setSkillForm(null)
            setSkillSource('created')
            setCatalogStamp(function (n) {
              return n + 1
            })
          })
        }, skillForm.id ? '已更新技能' : '已创建技能')
      }

      function removeExpert(id) {
        if (!window.confirm('删除这位自建专家？删除后不可恢复。')) return
        run(function () {
          return fetchJson(serviceBase() + '/api/experts/' + encodeURIComponent(id), { method: 'DELETE' }).then(function (r) {
            if (!r.ok) throw new Error(r.d.detail || '删除失败')
            setCatalogStamp(function (n) {
              return n + 1
            })
          })
        }, '已删除专家')
      }

      function removeUserSkill(id) {
        if (!window.confirm('删除这个自建技能？删除后不可恢复。')) return
        run(function () {
          return fetchJson(serviceBase() + '/api/skills/' + encodeURIComponent(id), { method: 'DELETE' }).then(function (r) {
            if (!r.ok) throw new Error(r.d.detail || '删除失败')
            if (skillDetailId === id) setSkillDetailId(null)
            setCatalogStamp(function (n) {
              return n + 1
            })
          })
        }, '已删除技能')
      }

      function importSkillFile(file) {
        if (!file) return
        var reader = new FileReader()
        reader.onload = function () {
          var result = reader.result || ''
          var isZip = /\.zip$/i.test(file.name) || String(file.type || '').indexOf('zip') >= 0
          var payload = isZip
            ? { zipBase64: String(result).split(',').pop(), enable: true }
            : { markdown: typeof result === 'string' ? result : '', enable: true }
          run(function () {
            return fetchJson(serviceBase() + '/api/skills/import', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(payload),
            }).then(function (r) {
              if (!r.ok) throw new Error(r.d.detail || '导入失败')
              setSkillSource('created')
              setCatalogStamp(function (n) {
                return n + 1
              })
            })
          }, '已导入技能')
        }
        if (/\.zip$/i.test(file.name)) reader.readAsDataURL(file)
        else reader.readAsText(file)
      }

      function issueList(review) {
        if (!review) return null
        var items = [].concat(review.errors || [], review.warnings || [])
        if (!items.length) return h('p', { className: 'esc-hint' }, '组合可用：1 位专家，技能/连接器未超限，必选连接器已齐。')
        return items.map(function (it, i) {
          return h('div', { key: it.code + i, className: 'esc-issue ' + (it.level === 'error' ? 'err' : 'warn') }, it.message)
        })
      }

      function toggleId(list, id, max) {
        var has = list.indexOf(id) >= 0
        if (has) return list.filter(function (x) { return x !== id })
        if (list.length >= max) return list
        return list.concat([id])
      }

      function openCreate(prefill) {
        setLiveReview(null)
        setCreate({
          id: (prefill && prefill.id) || null,
          title: (prefill && prefill.title) || '',
          description: (prefill && prefill.description) || '',
          expertId: (prefill && prefill.expertId) || expertId || ((catalog.experts[0] && catalog.experts[0].id) || ''),
          skillIds: ((prefill && prefill.skillIds) || []).slice(),
          connectorIds: ((prefill && prefill.connectorIds) || []).slice(),
          mode: (prefill && prefill.mode) || (prefill && prefill.id ? 'edit' : 'create'),
        })
      }

      function openEditScene(scene) {
        if (!scene || scene.source !== 'user' || String(scene.id || '').indexOf('user-') !== 0) return
        openCreate({
          id: scene.id,
          title: scene.title,
          description: scene.description || '',
          expertId: scene.expertId,
          skillIds: scene.skillIds || [],
          connectorIds: scene.connectorIds || [],
          mode: 'edit',
        })
      }

      /** 预制卡不可改绑；复制成自建后再自由改专家/技能/连接器 */
      function openCloneScene(scene) {
        if (!scene) return
        openCreate({
          id: null,
          title: (scene.title || '场景卡') + '（我的）',
          description: scene.description || '',
          expertId: scene.expertId,
          skillIds: scene.skillIds || [],
          connectorIds: scene.connectorIds || [],
          mode: 'clone',
        })
      }

      function saveCreate() {
        if (!create) return
        var editing = create.mode === 'edit' && create.id
        var url = editing
          ? serviceBase() + '/api/scenes/' + encodeURIComponent(create.id)
          : serviceBase() + '/api/scenes'
        run(function () {
          return fetchJson(url, {
            method: editing ? 'PUT' : 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              title: create.title,
              description: create.description || '',
              expertId: create.expertId,
              skillIds: create.skillIds,
              connectorIds: create.connectorIds,
            }),
          }).then(function (r) {
            if (!r.ok) {
              setLiveReview(r.d.review || null)
              throw new Error(r.d.detail || (editing ? '保存失败' : '创建失败'))
            }
            setCreate(null)
            setSceneDetailId(null)
          })
        }, editing ? '已更新场景卡（对话中请重新选用后生效）' : '已保存场景卡')
      }

      function removeScene(id) {
        if (!window.confirm('删除这张自建场景卡？删除后不可恢复。')) return
        run(function () {
          return fetchJson(serviceBase() + '/api/scenes/' + encodeURIComponent(id), { method: 'DELETE' }).then(function (r) {
            if (!r.ok) throw new Error(r.d.detail || '删除失败')
            if (sceneDetailId === id) setSceneDetailId(null)
          })
        }, '已删除')
      }

      function toggleSummon(id, title, summoned) {
        run(function () {
          return fetchJson(serviceBase() + (summoned ? '/api/scenes/unsummon' : '/api/scenes/summon'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ sceneId: id }),
          }).then(function (r) {
            if (!r.ok) throw new Error(r.d.detail || (summoned ? '取消召唤失败' : '召唤失败'))
          })
        }, summoned ? '已取消召唤「' + (title || id) + '」' : '已召唤「' + (title || id) + '」，可在对话中选用')
      }

      function toggleSummonExpert(id, title, summoned) {
        run(function () {
          return fetchJson(serviceBase() + (summoned ? '/api/experts/unsummon' : '/api/experts/summon'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ expertId: id }),
          }).then(function (r) {
            if (!r.ok) throw new Error(r.d.detail || (summoned ? '取消召唤失败' : '召唤失败'))
          })
        }, summoned ? '已取消召唤「' + (title || id) + '」' : '已召唤「' + (title || id) + '」')
      }

      function toggleSkill(id, enabled) {
        run(function () {
          return fetchJson(serviceBase() + '/api/session-state', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ skillId: id, enabled: enabled }),
          }).then(function (r) {
            if (!r.ok) throw new Error(r.d.detail || '更新失败')
          })
        }, enabled ? '已启用技能' : '已停用技能')
      }

      function installHub(slug, name) {
        setHubBusySlug(slug)
        return run(function () {
          return fetchJson(serviceBase() + '/api/skillhub/install', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ slug: slug, enable: true }),
            timeoutMs: 60000,
          }).then(function (r) {
            if (!r.ok) throw new Error(r.d.detail || '安装失败')
            var skillId = r.d.skill && r.d.skill.id
            // 安装较慢：先本地勾上，避免等市场列表刷新前仍显示 +
            setHub(function (prev) {
              return Object.assign({}, prev, {
                items: (prev.items || []).map(function (it) {
                  if (it.slug !== slug) return it
                  return Object.assign({}, it, {
                    installed: true,
                    enabled: true,
                    id: skillId || it.id,
                  })
                }),
              })
            })
          })
        }, '已安装并启用「' + (name || slug) + '」').then(function (ok) {
          setHubBusySlug('')
          return ok
        })
      }

      function uninstallHub(slug, name) {
        run(function () {
          return fetchJson(serviceBase() + '/api/skillhub/uninstall', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ slug: slug }),
          }).then(function (r) {
            if (!r.ok) throw new Error(r.d.detail || '卸载失败')
          })
        }, '已卸载「' + (name || slug) + '」')
      }

      function saveConnector(id) {
        run(function () {
          var draft = drafts[id] || {}
          return fetchJson(serviceBase() + '/api/connectors/' + id + '/config', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(draft),
          }).then(function (r) {
            if (!r.ok) throw new Error(r.d.detail || '保存失败')
            toastMsg(true, '已保存 ' + id)
          })
        })
      }

      function testConnector(id) {
        run(function () {
          var draft = drafts[id] || {}
          var opts = { method: 'POST' }
          if (id === 'mcp-feishu' || id === 'mcp-lexiang') {
            opts.headers = { 'Content-Type': 'application/json' }
            opts.body =
              id === 'mcp-lexiang'
                ? JSON.stringify({
                    docTarget: draft.docTarget || '',
                    apiKey: draft.apiKey || '',
                    password: draft.password || '',
                    token: draft.token || '',
                  })
                : JSON.stringify({ docTarget: draft.docTarget || '' })
          }
          return fetchJson(serviceBase() + '/api/connectors/' + id + '/test', opts).then(function (r) {
            var detail = (r.d.result && r.d.result.detail) || r.d.detail || ''
            if (!r.ok) throw new Error(detail || '测通失败')
            toastMsg(true, detail || '连通')
          })
        })
      }

      function hit(text) {
        var needle = (q || '').trim().toLowerCase()
        if (!needle) return true
        return String(text || '').toLowerCase().indexOf(needle) >= 0
      }

      function catalogById(list, id) {
        if (!id) return null
        var rows = list || []
        for (var i = 0; i < rows.length; i++) {
          if (rows[i].id === id) return rows[i]
        }
        return null
      }

      function Avatar(src, letter, sq) {
        if (src) {
          return h('img', {
            className: 'esc-avatar' + (sq ? ' sq' : ''),
            src: src,
            alt: '',
            referrerPolicy: 'no-referrer',
          })
        }
        return h(
          'div',
          { className: 'esc-avatar' + (sq ? ' sq' : ''), style: { display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: 700 } },
          letter || '·',
        )
      }

      var tabs = [
        { id: 'scenes', label: '精选场景' },
        { id: 'experts', label: '专家' },
        { id: 'skills', label: '技能' },
        { id: 'connectors', label: '连接器' },
      ]

      var body
      if (tab === 'scenes') {
        body = h('div', null, [
          h('div', { className: 'esc-toolbar' }, [
            h('p', { className: 'esc-hint', style: { margin: 0 } }, '点卡片看详情。自建卡可改专家/技能/连接器或删除；公司预制卡请「复制为自建」后再改。可同时召唤多张，对话输入框旁选用。'),
            h('button', { type: 'button', className: 'esc-btn primary', disabled: busy, onClick: function () { openCreate(null) } }, '创建场景卡'),
          ]),
          h(
            'div',
            { className: 'esc-grid' },
            (catalog.scenes || [])
              .filter(function (s) {
                return hit(s.title + s.description)
              })
              .map(function (s) {
                var summoned = summonedIds.indexOf(s.id) >= 0
                var userCard = s.source === 'user'
                return h(
                  'div',
                  {
                    key: s.id,
                    className: 'esc-card esc-card-scene' + (summoned ? ' summoned' : ''),
                    role: 'button',
                    tabIndex: 0,
                    title: '查看场景卡详情',
                    onClick: function () {
                      setSceneDetailId(s.id)
                    },
                    onKeyDown: function (ev) {
                      if (ev.key === 'Enter' || ev.key === ' ') {
                        ev.preventDefault()
                        setSceneDetailId(s.id)
                      }
                    },
                  },
                  [
                    h('h3', null, s.title + (userCard ? ' · 自建' : '')),
                    h('p', { className: 'esc-desc' }, s.description),
                    h('div', { className: 'esc-tags' }, [
                      h('span', { className: 'esc-tag' }, '1 专家'),
                      h('span', { className: 'esc-tag' }, (s.skillIds || []).length + ' 技能'),
                      h('span', { className: 'esc-tag' }, (s.connectorIds || []).length + ' 连接器'),
                    ]),
                    h('div', { className: 'esc-actions' }, [
                      userCard
                        ? h(
                            'button',
                            {
                              type: 'button',
                              className: 'esc-btn',
                              disabled: busy,
                              onClick: function (ev) {
                                ev.stopPropagation()
                                openEditScene(s)
                              },
                            },
                            '编辑',
                          )
                        : h(
                            'button',
                            {
                              type: 'button',
                              className: 'esc-btn',
                              disabled: busy,
                              title: '复制成自建卡后可改专家/技能/连接器',
                              onClick: function (ev) {
                                ev.stopPropagation()
                                openCloneScene(s)
                              },
                            },
                            '复制',
                          ),
                      userCard
                        ? h(
                            'button',
                            {
                              type: 'button',
                              className: 'esc-btn',
                              disabled: busy,
                              onClick: function (ev) {
                                ev.stopPropagation()
                                removeScene(s.id)
                              },
                            },
                            '删除',
                          )
                        : null,
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'esc-summon' + (summoned ? ' on' : ''),
                          disabled: busy,
                          title: summoned ? '点击取消召唤' : '召唤后可在对话中选用',
                          onClick: function (ev) {
                            ev.stopPropagation()
                            toggleSummon(s.id, s.title, summoned)
                          },
                        },
                        summoned ? '已召唤' : '召唤',
                      ),
                    ]),
                  ],
                )
              }),
          ),
        ])
      } else if (tab === 'experts') {
        var companyExperts = (catalog.experts || []).filter(function (x) {
          return x.source !== 'user'
        })
        var myExperts = (catalog.experts || []).filter(function (x) {
          return x.source === 'user'
        })
        var expertRows = (expertSource === 'mine' ? myExperts : companyExperts).filter(function (x) {
          return hit([x.title, x.role, x.author, (x.tags || []).join(' '), x.preview].join(' '))
        })
        var expertSourceBar = h('div', { className: 'esc-source' }, [
          h(
            'button',
            {
              type: 'button',
              className: 'esc-source-btn' + (expertSource === 'mine' ? ' on' : ''),
              onClick: function () {
                setExpertSource('mine')
              },
            },
            '我的专家' + (myExperts.length ? ' · ' + myExperts.length : ''),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'esc-source-btn' + (expertSource === 'company' ? ' on' : ''),
              onClick: function () {
                setExpertSource('company')
              },
            },
            '公司预制',
          ),
        ])
        body = h('div', null, [
          h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginBottom: 8, flexWrap: 'wrap' } }, [
            expertSourceBar,
            h(
              'button',
              {
                type: 'button',
                className: 'esc-btn primary',
                disabled: busy,
                onClick: function () {
                  openExpertForm(null)
                },
              },
              '创建专家',
            ),
          ]),
          h(
            'p',
            { className: 'esc-hint' },
            expertSource === 'mine'
              ? '本机自建专家（最多 ' + (limits.maxUserExperts || 20) + ' 位）。写清人设与边界；操作步骤请放到技能里。'
              : '公司预制专家，点召唤后可在对话里选用。',
          ),
          expertRows.length
            ? h(
                'div',
                { className: 'esc-grid' },
                expertRows.map(function (x) {
                  var summoned = summonedExpertIds.indexOf(x.id) >= 0
                  var isUser = x.source === 'user'
                  var tags = x.tags || []
                  var tagCap = 4
                  var tagShown = tags.slice(0, tagCap)
                  var tagMore = tags.length > tagCap
                  return h('div', { key: x.id, className: 'esc-card esc-card-expert' + (summoned ? ' summoned' : '') }, [
                    h('div', { className: 'esc-card-hd' }, [
                      Avatar(x.avatar, (x.title || '?').slice(0, 1), false),
                      h('div', { style: { minWidth: 0, flex: 1 } }, [
                        h('h3', null, x.title + (isUser ? ' · 自建' : '')),
                        h('p', { className: 'esc-muted' }, (x.author || x.role || '公司预制') + (x.role ? ' · ' + x.role : '')),
                      ]),
                    ]),
                    h('p', { className: 'esc-desc' }, x.preview || ''),
                    h(
                      'div',
                      { className: 'esc-tags', title: tags.join('、') },
                      tagShown
                        .map(function (t) {
                          return h('span', { key: t, className: 'esc-tag', title: t }, t)
                        })
                        .concat(
                          tagMore
                            ? [
                                h(
                                  'span',
                                  {
                                    key: '__more',
                                    className: 'esc-tag esc-tag-more',
                                    title: tags.slice(tagCap).join('、'),
                                  },
                                  '…',
                                ),
                              ]
                            : [],
                        ),
                    ),
                    h('div', { className: 'esc-actions' }, [
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'esc-summon' + (summoned ? ' on' : ''),
                          disabled: busy,
                          title: summoned ? '点击取消召唤' : '召唤该专家',
                          onClick: function () {
                            toggleSummonExpert(x.id, x.title, summoned)
                          },
                        },
                        summoned ? '已召唤' : '召唤',
                      ),
                      isUser
                        ? h(
                            'button',
                            {
                              type: 'button',
                              className: 'esc-btn',
                              disabled: busy,
                              onClick: function () {
                                openExpertForm(x)
                              },
                            },
                            '编辑',
                          )
                        : null,
                      isUser
                        ? h(
                            'button',
                            {
                              type: 'button',
                              className: 'esc-btn',
                              disabled: busy,
                              onClick: function () {
                                removeExpert(x.id)
                              },
                            },
                            '删除',
                          )
                        : null,
                    ]),
                  ])
                }),
              )
            : h(
                'p',
                { className: 'esc-hint' },
                expertSource === 'mine' ? '还没有自建专家。点右上角「创建专家」。' : '没有匹配的预制专家。',
              ),
        ])
      } else if (tab === 'skills') {
        var companySkills = (catalog.skills || []).filter(function (s) {
          return s.source !== 'skillhub' && s.source !== 'user'
        })
        var createdSkills = (catalog.skills || []).filter(function (s) {
          return s.source === 'user'
        })
        var mySkillsAll = (catalog.skills || []).filter(function (s) {
          return skillInUse(s.id)
        })
        var mySkillRows = mySkillsAll.filter(function (s) {
          return hit((s.name || '') + (s.description || '') + ((s.triggers || []).join(' ')))
        })
        var createdSkillRows = createdSkills.filter(function (s) {
          return hit((s.name || '') + (s.description || '') + ((s.triggers || []).join(' ')))
        })
        var sourceBar = h('div', { className: 'esc-source' }, [
          h(
            'button',
            {
              type: 'button',
              className: 'esc-source-btn' + (skillSource === 'mine' ? ' on' : ''),
              onClick: function () {
                setSkillSource('mine')
                setChip('全部')
              },
            },
            '我的技能' + (mySkillsAll.length ? ' · ' + mySkillsAll.length : ''),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'esc-source-btn' + (skillSource === 'created' ? ' on' : ''),
              onClick: function () {
                setSkillSource('created')
                setChip('全部')
              },
            },
            '我创建的' + (createdSkills.length ? ' · ' + createdSkills.length : ''),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'esc-source-btn' + (skillSource === 'company' ? ' on' : ''),
              onClick: function () {
                setSkillSource('company')
                setChip('全部')
              },
            },
            '公司预制',
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'esc-source-btn' + (skillSource === 'skillhub' ? ' on' : ''),
              onClick: function () {
                setSkillSource('skillhub')
                setChip('全部')
                setHubPage(1)
              },
            },
            'SkillHub',
          ),
        ])
        function skillCard(s, opts) {
          var on = !!(opts && opts.on != null ? opts.on : skillInUse(s.id))
          var isHub = s.source === 'skillhub' || !!(opts && opts.hub)
          var isUser = s.source === 'user'
          return h(
            'div',
            {
              key: s.id,
              className: 'esc-card esc-card-skill' + (on ? ' summoned' : ''),
              role: 'button',
              tabIndex: 0,
              title: isHub ? '查看 SkillHub 技能' : '查看技能详情',
              onClick: function () {
                if (opts && opts.onOpen) opts.onOpen()
                else setSkillDetailId(s.id)
              },
              onKeyDown: function (ev) {
                if (ev.key === 'Enter' || ev.key === ' ') {
                  ev.preventDefault()
                  if (opts && opts.onOpen) opts.onOpen()
                  else setSkillDetailId(s.id)
                }
              },
            },
            [
              h('div', { className: 'esc-card-hd' }, [
                Avatar(s.icon || s.avatar, ((s.name || s.title || '?') + '').slice(0, 1), true),
                h('div', { style: { flex: 1, minWidth: 0 } }, [
                  h('h3', null, [
                    s.name || s.title,
                    isHub ? h('span', { className: 'esc-hub-badge' }, 'SkillHub') : null,
                    isUser ? h('span', { className: 'esc-hub-badge' }, '自建') : null,
                  ]),
                  h('p', { className: 'esc-desc' }, s.description || s.summary || ''),
                ]),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'esc-plus' + (on ? ' on' : ''),
                    disabled: busy,
                    title: on ? '停用' : '启用',
                    onClick: function (ev) {
                      ev.stopPropagation()
                      if (opts && opts.onToggle) opts.onToggle(on)
                      else toggleSkill(s.id, !on)
                    },
                  },
                  on ? '✓' : '+',
                ),
              ]),
            ],
          )
        }
        if (skillSource === 'mine') {
          body = h('div', null, [
            sourceBar,
            h(
              'p',
              { className: 'esc-hint' },
              '当前已启用的技能（公司预制 + 自建 + SkillHub）。点 ✓ 可停用；去「我创建的 / 公司预制 / SkillHub」可继续添加。',
            ),
            mySkillRows.length
              ? h(
                  'div',
                  { className: 'esc-grid' },
                  mySkillRows.map(function (s) {
                    return skillCard(s)
                  }),
                )
              : h('p', { className: 'esc-hint' }, '还没有启用中的技能。到「我创建的」「公司预制」或 SkillHub 点 + 启用后，会出现在这里。'),
          ])
        } else if (skillSource === 'created') {
          body = h('div', null, [
            h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' } }, [
              sourceBar,
              h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } }, [
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'esc-btn primary',
                    disabled: busy,
                    title: '回到对话创建技能（不弹表单）',
                    onClick: function () {
                      beginCreateSkillViaChat()
                    },
                  },
                  '创建技能',
                ),
                h(
                  'label',
                  { className: 'esc-btn', style: { cursor: busy ? 'not-allowed' : 'pointer' } },
                  [
                    '上传手册',
                    h('input', {
                      type: 'file',
                      accept: '.md,.zip,text/markdown,application/zip',
                      style: { display: 'none' },
                      disabled: busy,
                      onChange: function (ev) {
                        var f = ev.target.files && ev.target.files[0]
                        ev.target.value = ''
                        if (f) importSkillFile(f)
                      },
                    }),
                  ],
                ),
              ]),
            ]),
            h(
              'p',
              { className: 'esc-hint' },
              '本机自建技能（最多 ' +
                (limits.maxUserSkills || 30) +
                ' 个）。点「创建技能」会回到对话里创建（与豆包/WorkBuddy 一致）；也可直接在对话里说，或上传含 SKILL.md 的手册/zip。已有技能可在详情里编辑。',
            ),
            createdSkillRows.length
              ? h(
                  'div',
                  { className: 'esc-grid' },
                  createdSkillRows.map(function (s) {
                    return skillCard(s)
                  }),
                )
              : h('p', { className: 'esc-hint' }, '还没有自建技能。点「创建技能」去对话里创建，或「上传手册」。'),
          ])
        } else if (skillSource === 'skillhub') {
          var hubCats = [{ key: '', label: '全部' }].concat(hub.categories || [])
          var hubPages = Math.max(1, Math.ceil((hub.total || 0) / (hub.pageSize || 12)))
          body = h('div', null, [
            sourceBar,
            h(
              'p',
              { className: 'esc-hint' },
              '对接 SkillHub 公开目录。点 + 将下载并启用（安装中按钮显示 …）。PCB/MES 公司技能仍在「公司预制」。',
            ),
            h(
              'div',
              { className: 'esc-chips' },
              hubCats.map(function (c) {
                var key = c.key || '全部'
                var onChip = (!chip || chip === '全部' ? '' : chip) === (c.key || '')
                return h(
                  'button',
                  {
                    key: key,
                    type: 'button',
                    className: 'esc-chip' + (onChip ? ' on' : ''),
                    onClick: function () {
                      setChip(c.key || '全部')
                      setHubPage(1)
                    },
                  },
                  c.label,
                )
              }),
            ),
            hub.loading && !(hub.items || []).length
              ? h('p', { className: 'esc-hint' }, '正在加载 SkillHub…')
              : hub.error
                ? h('div', { className: 'esc-error' }, hub.error)
                : h(
                    'div',
                    { className: 'esc-grid' },
                    (hub.items || []).map(function (s) {
                      var on = !!(s.enabled || (skills[s.id] && skills[s.id].enabled))
                      var installing = !!hubBusySlug && hubBusySlug === s.slug
                      return h(
                        'div',
                        {
                          key: s.id,
                          className: 'esc-card esc-card-skill' + (on ? ' summoned' : ''),
                          role: 'button',
                          tabIndex: 0,
                          title: '查看 SkillHub 技能',
                          onClick: function () {
                            if (installing) return
                            if (s.installed) setSkillDetailId(s.id)
                            else setHubPreview(s)
                          },
                        },
                        [
                          h('div', { className: 'esc-card-hd' }, [
                            Avatar(s.icon, (s.name || '?').slice(0, 1), true),
                            h('div', { style: { flex: 1, minWidth: 0 } }, [
                              h('h3', null, [s.name, h('span', { className: 'esc-hub-badge' }, 'SkillHub')]),
                              h('p', { className: 'esc-desc' }, installing ? '正在下载安装…' : s.description),
                            ]),
                            h(
                              'button',
                              {
                                type: 'button',
                                className: 'esc-plus' + (on ? ' on' : '') + (installing ? ' loading' : ''),
                                disabled: busy || !!hubBusySlug,
                                title: installing
                                  ? '正在下载安装…'
                                  : s.installed
                                    ? on
                                      ? '停用'
                                      : '启用'
                                    : '下载并启用',
                                onClick: function (ev) {
                                  ev.stopPropagation()
                                  if (installing || hubBusySlug) return
                                  if (s.installed) toggleSkill(s.id, !on)
                                  else installHub(s.slug, s.name)
                                },
                              },
                              on ? '✓' : installing ? EscSpin(false) : '+',
                            ),
                          ]),
                        ],
                      )
                    }),
                  ),
            hubPages > 1
              ? h('div', { className: 'esc-pager' }, [
                  h(
                    'button',
                    {
                      type: 'button',
                      disabled: busy || hub.page <= 1,
                      onClick: function () {
                        setHubPage(Math.max(1, hub.page - 1))
                      },
                    },
                    '上一页',
                  ),
                  h('span', { className: 'esc-muted' }, hub.page + ' / ' + hubPages + ' · 共 ' + (hub.total || 0)),
                  h(
                    'button',
                    {
                      type: 'button',
                      disabled: busy || hub.page >= hubPages,
                      onClick: function () {
                        setHubPage(hub.page + 1)
                      },
                    },
                    '下一页',
                  ),
                ])
              : null,
          ])
        } else {
          var cats = ['全部']
          companySkills.forEach(function (s) {
            var c = s.category || '全部'
            if (cats.indexOf(c) < 0) cats.push(c)
          })
          var skillRows = companySkills.filter(function (s) {
            if (chip !== '全部' && (s.category || '全部') !== chip) return false
            return hit(s.name + s.description + (s.triggers || []).join(' '))
          })
          body = h('div', null, [
            sourceBar,
            h(
              'div',
              { className: 'esc-chips' },
              cats.map(function (c) {
                return h(
                  'button',
                  {
                    key: c,
                    type: 'button',
                    className: 'esc-chip' + (chip === c ? ' on' : ''),
                    onClick: function () {
                      setChip(c)
                    },
                  },
                  c,
                )
              }),
            ),
            h(
              'div',
              { className: 'esc-grid' },
              skillRows.map(function (s) {
                return skillCard(s)
              }),
            ),
          ])
        }
      } else {
        body = h('div', null, [
          h('p', { className: 'esc-hint' }, '连接器默认关闭。MES / 企微 / 飞书读系统配置；乐享凭证填本卡片；AntV 图表、Excel 出图与网页阅读免费不必填密钥。定时推送仍走自动化。'),
          h(
            'div',
            { className: 'esc-grid' },
            (catalog.connectors || [])
              .filter(function (c) {
                return hit(c.title + c.summary + (c.marketplace || '') + (c.mcpServer || ''))
              })
              .map(function (c, i) {
                return { c: c, i: i }
              })
              .sort(function (a, b) {
                // 已启用的永远排在前面；同组内保持目录原序
                var aOn = !!(connectors[a.c.id] && connectors[a.c.id].enabled)
                var bOn = !!(connectors[b.c.id] && connectors[b.c.id].enabled)
                if (aOn !== bOn) return aOn ? -1 : 1
                return a.i - b.i
              })
              .map(function (item) {
                var c = item.c
                var live = connectors[c.id] || {}
                var draft = drafts[c.id] || {}
                var on = !!live.enabled
                var lexiangOpen = c.id === 'mcp-lexiang' && !!connOpen[c.id]
                var lexiangReady =
                  c.id === 'mcp-lexiang' &&
                  !!(live.apiKeyConfigured && live.passwordConfigured && live.tokenConfigured)
                return h(
                  'div',
                  {
                    key: c.id,
                    className: 'esc-card esc-card-conn' + (lexiangOpen ? ' esc-card-conn-wide' : ''),
                  },
                  [
                  h('div', { className: 'esc-card-hd' }, [
                    Avatar(c.avatar, (c.title || '?').slice(0, 1), true),
                    h('div', { style: { flex: 1, minWidth: 0 } }, [
                      h('h3', null, c.title),
                      h('p', { className: 'esc-muted' }, [c.marketplace || c.vendor || '', c.kind === 'mcp' ? 'MCP' : '']
                        .filter(Boolean)
                        .join(' · ')),
                      h('p', { className: 'esc-desc' }, c.summary),
                    ]),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'esc-plus' + (on ? ' on' : ''),
                        disabled: busy,
                        onClick: function () {
                          run(function () {
                            return fetchJson(serviceBase() + '/api/connectors/' + c.id + '/config', {
                              method: 'PUT',
                              headers: { 'Content-Type': 'application/json' },
                              body: JSON.stringify({ enabled: !on }),
                            }).then(function (r) {
                              if (!r.ok) throw new Error(r.d.detail || '更新失败')
                            })
                          })
                        },
                      },
                      on ? '✓' : '+',
                    ),
                  ]),
                  h(
                    'div',
                    { className: 'esc-card-extra' },
                    c.id === 'dify'
                      ? h('div', { className: 'esc-field' }, [
                          h('input', {
                            value: draft.datasetId || '',
                            placeholder: 'datasetId',
                            onChange: function (ev) {
                              setDrafts(Object.assign({}, drafts, { [c.id]: Object.assign({}, draft, { datasetId: ev.target.value }) }))
                            },
                          }),
                        ])
                      : c.id === 'mcp-feishu'
                        ? h('div', { className: 'esc-field' }, [
                            h('input', {
                              value: draft.docTarget || '',
                              placeholder: '知识库父节点 /wiki/…（在其下新建文档）',
                              onChange: function (ev) {
                                setDrafts(Object.assign({}, drafts, { [c.id]: Object.assign({}, draft, { docTarget: ev.target.value }) }))
                              },
                            }),
                            h(
                              'p',
                              { className: 'esc-hint' },
                              live.feishuFromWorkbuddy
                                ? '已从系统配置读取飞书应用。填知识库父节点 /wiki/ 链接，写入会在其下新建一篇，不会改父文档正文。'
                                : '未读到飞书 App。请到 WorkBuddy 系统配置 → 自动化推送填写 App ID/Secret。',
                            ),
                          ])
                        : c.id === 'mcp-lexiang'
                          ? lexiangOpen
                            ? h('div', { className: 'esc-field' }, [
                                h('div', { className: 'esc-field-2' }, [
                                  h('input', {
                                    value: draft.apiKey || '',
                                    placeholder: live.apiKeyConfigured ? 'AppKey 已保存' : 'AppKey',
                                    onChange: function (ev) {
                                      setDrafts(Object.assign({}, drafts, { [c.id]: Object.assign({}, draft, { apiKey: ev.target.value }) }))
                                    },
                                  }),
                                  h('input', {
                                    type: 'password',
                                    value: draft.password || '',
                                    placeholder: live.passwordConfigured ? 'AppSecret 已保存' : 'AppSecret',
                                    onChange: function (ev) {
                                      setDrafts(Object.assign({}, drafts, { [c.id]: Object.assign({}, draft, { password: ev.target.value }) }))
                                    },
                                  }),
                                  h('input', {
                                    value: draft.token || '',
                                    placeholder: live.tokenConfigured ? '成员帐号已保存' : '成员帐号',
                                    onChange: function (ev) {
                                      setDrafts(Object.assign({}, drafts, { [c.id]: Object.assign({}, draft, { token: ev.target.value }) }))
                                    },
                                  }),
                                  h('input', {
                                    value: draft.docTarget || '',
                                    placeholder: '知识库空间 ID / 链接',
                                    onChange: function (ev) {
                                      setDrafts(Object.assign({}, drafts, { [c.id]: Object.assign({}, draft, { docTarget: ev.target.value }) }))
                                    },
                                  }),
                                ]),
                                h(
                                  'p',
                                  { className: 'esc-hint' },
                                  '凭证在乐享后台【开发 → 接口凭证管理】，不读系统配置。',
                                ),
                              ])
                            : h(
                                'p',
                                { className: 'esc-conn-fold' },
                                lexiangReady
                                  ? '凭证已保存。点「展开」可改 AppKey / 空间。'
                                  : '点「展开」填写 AppKey、AppSecret、成员帐号与空间。',
                              )
                        : h(
                            'p',
                            { className: 'esc-hint' },
                            c.id === 'mes'
                              ? live.mesFromWorkbuddy
                                ? '已从「系统设置 → 设备MES」读取鼎泰 MES ' + (live.mesWorkbuddyBaseUrl || '') + '（与设备分析同一配置；http 取 OEE/稼动）'
                                : '未读到系统配置 MES。可 mock 演示，或到「系统设置 → 设备MES」填写（需已装设备分析插件）。'
                              : c.id === 'mcp-chart'
                                ? '默认对接 AntV GPT-Vis，不必再填密钥。'
                                : c.id === 'excel'
                                  ? '只读桌面/文档/下载下的 .xlsx/.csv；http 出图需同时开 AntV，分类/数值会发往 GPT-Vis。不必填密钥。'
                                  : c.id === 'mcp-wecom'
                                    ? live.wecomFromWorkbuddy
                                      ? '已从系统配置读取企微群机器人。测通不往群里发消息。'
                                      : '未读到企微 Webhook。请到 WorkBuddy 系统配置 → 自动化推送填写。'
                                    : c.id === 'mcp-web-read'
                                      ? '免费 Jina Reader，不必填密钥。只读公开 URL，不访问内网。'
                                      : '',
                          ),
                  ),
                  h('div', { className: 'esc-actions' }, [
                    c.id === 'mcp-lexiang'
                      ? h(
                          'button',
                          {
                            type: 'button',
                            className: 'esc-btn',
                            disabled: busy,
                            onClick: function () {
                              setConnOpen(Object.assign({}, connOpen, { [c.id]: !lexiangOpen }))
                            },
                          },
                          lexiangOpen ? '收起' : '展开',
                        )
                      : null,
                    c.id === 'dify' || c.id === 'mcp-feishu' || (c.id === 'mcp-lexiang' && lexiangOpen)
                      ? h('button', { type: 'button', className: 'esc-btn primary', disabled: busy, onClick: function () { saveConnector(c.id) } }, '保存')
                      : null,
                    h('button', { type: 'button', className: 'esc-btn', disabled: busy, onClick: function () { testConnector(c.id) } }, '测通'),
                  ]),
                ],
                )
              }),
          ),
        ])
      }

      return h('div', { className: 'esc-root' }, [
        h('div', { className: 'esc-header' }, [
          h(
            'div',
            { className: 'esc-tabs' },
            tabs.map(function (t) {
              return h(
                'button',
                {
                  key: t.id,
                  type: 'button',
                  className: 'esc-tab' + (tab === t.id ? ' on' : ''),
                  onClick: function () {
                    setTab(t.id)
                  },
                },
                t.label,
              )
            }),
          ),
          h('input', {
            className: 'esc-search',
            placeholder: '搜索' + (tab === 'experts' ? '专家' : tab === 'skills' ? '技能' : tab === 'connectors' ? '连接器' : '场景'),
            value: q,
            onChange: function (ev) {
              setQ(ev.target.value)
              setHubPage(1)
            },
          }),
        ]),
        h('div', { className: 'esc-body' }, [
          tab === 'scenes'
            ? h(
                'div',
                { className: 'esc-banner' },
                summonedIds.length
                  ? '已召唤 ' + summonedIds.length + ' 张场景卡。回对话输入框旁选用即可。'
                  : '还没召唤场景卡。点下面一张召唤，再回对话选用。',
              )
            : tab === 'experts'
              ? h(
                  'div',
                  { className: 'esc-banner' },
                  summonedExpertIds.length
                    ? '已召唤 ' + summonedExpertIds.length + ' 位专家。可同时召唤多位，再点一次「已召唤」即可取消。'
                    : '还没召唤专家。点下面一位召唤，可同时召多位。',
                )
              : null,
          err ? h('div', { className: 'esc-error' }, err) : null,
          body,
        ]),
        h(Toast, toast || {}),
        create
          ? h('div', { className: 'esc-modal', onClick: function () { setCreate(null) } }, [
              h(
                'div',
                {
                  className: 'esc-dialog',
                  onClick: function (ev) {
                    ev.stopPropagation()
                  },
                },
                [
                  h(
                    'h3',
                    { style: { marginTop: 0 } },
                    create.mode === 'edit' ? '编辑场景卡' : create.mode === 'clone' ? '复制为自建场景卡' : '创建场景卡',
                  ),
                  h(
                    'p',
                    { className: 'esc-hint' },
                    (create.mode === 'edit'
                      ? '可改名称、专家、技能、连接器。保存后若对话已选用该卡，请重新选用一次。'
                      : create.mode === 'clone'
                        ? '将按当前组合新建一张自建卡，原公司预制卡保留不动。'
                        : '必须 1 位专家；') +
                      '技能、连接器各最多 ' +
                      limits.maxSkills +
                      ' 个。缺必选连接器不能保存。',
                  ),
                  h('div', { className: 'esc-field' }, [
                    h('label', null, '名称'),
                    h('input', {
                      value: create.title,
                      placeholder: '例如 夜班 OEE 看板',
                      onChange: function (ev) {
                        setCreate(Object.assign({}, create, { title: ev.target.value }))
                      },
                    }),
                  ]),
                  h('div', { className: 'esc-field' }, [
                    h('label', null, '专家（必选 1 个）'),
                    (catalog.experts || []).map(function (x) {
                      return h('label', { key: x.id, className: 'esc-check' }, [
                        h('input', {
                          type: 'radio',
                          name: 'esc-expert',
                          checked: create.expertId === x.id,
                          onChange: function () {
                            setCreate(Object.assign({}, create, { expertId: x.id }))
                          },
                        }),
                        x.title + (x.source === 'user' ? ' · 自建' : ''),
                      ])
                    }),
                  ]),
                  h('div', { className: 'esc-field' }, [
                    h('label', null, '技能（最多 ' + limits.maxSkills + '）'),
                    (catalog.skills || []).map(function (s) {
                      var on = create.skillIds.indexOf(s.id) >= 0
                      return h('label', { key: s.id, className: 'esc-check' }, [
                        h('input', {
                          type: 'checkbox',
                          checked: on,
                          disabled: !on && create.skillIds.length >= limits.maxSkills,
                          onChange: function () {
                            setCreate(Object.assign({}, create, { skillIds: toggleId(create.skillIds, s.id, limits.maxSkills) }))
                          },
                        }),
                        s.name +
                          (s.source === 'skillhub' ? ' · SkillHub' : s.source === 'user' ? ' · 自建' : ''),
                      ])
                    }),
                  ]),
                  h('div', { className: 'esc-field' }, [
                    h('label', null, '连接器 / MCP（最多 ' + limits.maxConnectors + '）'),
                    (catalog.connectors || []).map(function (c) {
                      var on = create.connectorIds.indexOf(c.id) >= 0
                      return h('label', { key: c.id, className: 'esc-check' }, [
                        h('input', {
                          type: 'checkbox',
                          checked: on,
                          disabled: !on && create.connectorIds.length >= limits.maxConnectors,
                          onChange: function () {
                            setCreate(Object.assign({}, create, { connectorIds: toggleId(create.connectorIds, c.id, limits.maxConnectors) }))
                          },
                        }),
                        c.title || c.id,
                      ])
                    }),
                  ]),
                  issueList(liveReview),
                  h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 12 } }, [
                    h('button', { type: 'button', className: 'esc-btn', onClick: function () { setCreate(null) } }, '取消'),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'esc-btn primary',
                        disabled: busy || !create.title.trim() || (liveReview && liveReview.ok === false),
                        onClick: saveCreate,
                      },
                      '保存',
                    ),
                  ]),
                ],
              ),
            ])
          : null,
        expertForm
          ? h('div', { className: 'esc-modal', onClick: function () { setExpertForm(null) } }, [
              h(
                'div',
                {
                  className: 'esc-dialog',
                  onClick: function (ev) {
                    ev.stopPropagation()
                  },
                },
                [
                  h('h3', { style: { marginTop: 0 } }, expertForm.id ? '编辑专家' : '创建专家'),
                  h('p', { className: 'esc-hint' }, '只写人设与边界。技能、连接器请到场景卡里搭配，不要写在这里。'),
                  h('div', { className: 'esc-field' }, [
                    h('label', null, '名称'),
                    h('input', {
                      value: expertForm.title,
                      placeholder: '例如 来料检验专家',
                      onChange: function (ev) {
                        setExpertForm(Object.assign({}, expertForm, { title: ev.target.value }))
                      },
                    }),
                  ]),
                  h('div', { className: 'esc-field' }, [
                    h('label', null, '岗位'),
                    h('input', {
                      value: expertForm.role,
                      placeholder: '例如 质量',
                      onChange: function (ev) {
                        setExpertForm(Object.assign({}, expertForm, { role: ev.target.value }))
                      },
                    }),
                  ]),
                  h('div', { className: 'esc-field' }, [
                    h('label', null, '标签（逗号分隔）'),
                    h('input', {
                      value: expertForm.tags,
                      placeholder: '来料，检验',
                      onChange: function (ev) {
                        setExpertForm(Object.assign({}, expertForm, { tags: ev.target.value }))
                      },
                    }),
                  ]),
                  h('div', { className: 'esc-field' }, [
                    h(
                      'div',
                      { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' } },
                      [
                        h('label', { style: { margin: 0 } }, '人设与边界'),
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'esc-btn icon',
                            disabled: busy || expertForm.expandBusy || !String(expertForm.title || '').trim(),
                            title:
                              catalog.llmExpandReady === false
                                ? '需先在系统配置填写对话模型'
                                : expertForm.expandBusy
                                  ? '正在扩写…'
                                  : 'AI 扩写人设',
                            'aria-label': expertForm.expandBusy ? '正在扩写' : 'AI 扩写人设',
                            onClick: expandExpertBodyAi,
                          },
                          expertForm.expandBusy ? EscSpin(false) : AiSparkIcon(16),
                        ),
                      ],
                    ),
                    h('p', { className: 'esc-hint', style: { margin: '4px 0 0' } }, '灰色字是框架提示，开始输入后会消失；也可点右上角 ✦ 扩写（保留「你是 / 职责边界 / 排版」）。'),
                    h('textarea', {
                      value: expertForm.body,
                      rows: 12,
                      placeholder: expertFrameworkText(),
                      onChange: function (ev) {
                        setExpertForm(Object.assign({}, expertForm, { body: ev.target.value }))
                      },
                    }),
                  ]),
                  h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 12 } }, [
                    h('button', { type: 'button', className: 'esc-btn', onClick: function () { setExpertForm(null) } }, '取消'),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'esc-btn primary',
                        disabled: busy || !String(expertForm.title || '').trim() || !String(expertForm.body || '').trim(),
                        onClick: saveExpertForm,
                      },
                      '保存',
                    ),
                  ]),
                ],
              ),
            ])
          : null,
        skillForm
          ? h('div', { className: 'esc-modal', onClick: function () { setSkillForm(null) } }, [
              h(
                'div',
                {
                  className: 'esc-dialog',
                  onClick: function (ev) {
                    ev.stopPropagation()
                  },
                },
                [
                  h('h3', { style: { marginTop: 0 } }, skillForm.id ? '编辑技能' : '创建技能'),
                  h('p', { className: 'esc-hint' }, '手册只描述步骤与已有工具名（如 zr_esc_mes_query）。不能新增工具或跑脚本。'),
                  h('div', { className: 'esc-field' }, [
                    h('label', null, '名称'),
                    h('input', {
                      value: skillForm.name,
                      placeholder: '例如 来料异常分析',
                      onChange: function (ev) {
                        setSkillForm(Object.assign({}, skillForm, { name: ev.target.value }))
                      },
                    }),
                  ]),
                  h('div', { className: 'esc-field' }, [
                    h('label', null, '一句话说明'),
                    h('input', {
                      value: skillForm.description,
                      placeholder: '何时用、产出什么',
                      onChange: function (ev) {
                        setSkillForm(Object.assign({}, skillForm, { description: ev.target.value }))
                      },
                    }),
                  ]),
                  h('div', { className: 'esc-field' }, [
                    h('label', null, '分类'),
                    h('input', {
                      value: skillForm.category,
                      placeholder: '自建',
                      onChange: function (ev) {
                        setSkillForm(Object.assign({}, skillForm, { category: ev.target.value }))
                      },
                    }),
                  ]),
                  h('div', { className: 'esc-field' }, [
                    h('label', null, '触发短语（逗号分隔）'),
                    h('input', {
                      value: skillForm.triggers,
                      placeholder: '来料异常，进料检验',
                      onChange: function (ev) {
                        setSkillForm(Object.assign({}, skillForm, { triggers: ev.target.value }))
                      },
                    }),
                  ]),
                  h('div', { className: 'esc-field' }, [
                    h('label', null, '必选连接器'),
                    (catalog.connectors || []).map(function (c) {
                      var on = (skillForm.requiredConnectorIds || []).indexOf(c.id) >= 0
                      return h('label', { key: c.id, className: 'esc-check' }, [
                        h('input', {
                          type: 'checkbox',
                          checked: on,
                          onChange: function () {
                            setSkillForm(
                              Object.assign({}, skillForm, {
                                requiredConnectorIds: toggleId(skillForm.requiredConnectorIds || [], c.id, 20),
                              }),
                            )
                          },
                        }),
                        c.title || c.id,
                      ])
                    }),
                  ]),
                  h('div', { className: 'esc-field' }, [
                    h('label', null, '可选连接器'),
                    (catalog.connectors || []).map(function (c) {
                      var on = (skillForm.optionalConnectorIds || []).indexOf(c.id) >= 0
                      return h('label', { key: 'opt-' + c.id, className: 'esc-check' }, [
                        h('input', {
                          type: 'checkbox',
                          checked: on,
                          onChange: function () {
                            setSkillForm(
                              Object.assign({}, skillForm, {
                                optionalConnectorIds: toggleId(skillForm.optionalConnectorIds || [], c.id, 20),
                              }),
                            )
                          },
                        }),
                        c.title || c.id,
                      ])
                    }),
                  ]),
                  h('div', { className: 'esc-field' }, [
                    h('label', null, '操作手册（SOP）'),
                    h('textarea', {
                      value: skillForm.body,
                      rows: 10,
                      placeholder: '1. …\n2. 调用 zr_esc_mes_query，kind=…\n3. 按结构输出…',
                      onChange: function (ev) {
                        setSkillForm(Object.assign({}, skillForm, { body: ev.target.value }))
                      },
                    }),
                  ]),
                  !skillForm.id
                    ? h('label', { className: 'esc-check' }, [
                        h('input', {
                          type: 'checkbox',
                          checked: !!skillForm.enable,
                          onChange: function (ev) {
                            setSkillForm(Object.assign({}, skillForm, { enable: ev.target.checked }))
                          },
                        }),
                        '保存后立即启用',
                      ])
                    : null,
                  h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 12 } }, [
                    h('button', { type: 'button', className: 'esc-btn', onClick: function () { setSkillForm(null) } }, '取消'),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'esc-btn primary',
                        disabled:
                          busy ||
                          !String(skillForm.name || '').trim() ||
                          !String(skillForm.description || '').trim() ||
                          !String(skillForm.body || '').trim(),
                        onClick: saveSkillForm,
                      },
                      '保存',
                    ),
                  ]),
                ],
              ),
            ])
          : null,
        (function () {
          var detail = skillDetailId
            ? (catalog.skills || []).filter(function (x) {
                return x.id === skillDetailId
              })[0]
            : null
          var preview = !detail ? hubPreview : null
          if (!detail && !preview) return null
          var on = detail ? skillInUse(detail.id) : false
          var connIds = detail ? [].concat(detail.requiredConnectorIds || [], detail.optionalConnectorIds || []) : []
          var connNames = connIds.map(function (id) {
            var hit = (catalog.connectors || []).filter(function (c) {
              return c.id === id
            })[0]
            return hit ? hit.title : id
          })
          var name = (detail && detail.name) || (preview && preview.name) || ''
          var icon = (detail && detail.icon) || (preview && preview.icon) || ''
          var desc = (detail && detail.description) || (preview && preview.description) || ''
          var isHub = (detail && detail.source === 'skillhub') || !!preview
          var closeDetail = function () {
            setSkillDetailId(null)
            setHubPreview(null)
          }
          return h('div', { className: 'esc-modal', onClick: closeDetail }, [
            h(
              'div',
              {
                className: 'esc-detail',
                onClick: function (ev) {
                  ev.stopPropagation()
                },
              },
              [
                h(
                  'button',
                  { type: 'button', className: 'esc-detail-close', title: '关闭', onClick: closeDetail },
                  '×',
                ),
                h('div', { className: 'esc-detail-hd' }, [
                  Avatar(icon, (name || '?').slice(0, 1), true),
                  h('h2', null, [
                    name,
                    isHub ? h('span', { className: 'esc-hub-badge' }, 'SkillHub') : null,
                    detail && detail.source === 'user' ? h('span', { className: 'esc-hub-badge' }, '自建') : null,
                  ]),
                ]),
                detail
                  ? h(
                      'button',
                      {
                        type: 'button',
                        className: 'esc-detail-install' + (on ? ' on' : ''),
                        disabled: busy,
                        onClick: function () {
                          toggleSkill(detail.id, !on)
                        },
                      },
                      on ? '已启用' : '启用',
                    )
                  : h(
                      'button',
                      {
                        type: 'button',
                        className:
                          'esc-detail-install' +
                          (hubBusySlug && preview && hubBusySlug === preview.slug ? ' loading' : ''),
                        disabled: busy || !!hubBusySlug,
                        onClick: function () {
                          var slug = preview.slug
                          var nm = preview.name
                          installHub(slug, nm).then(function (ok) {
                            if (ok) closeDetail()
                          })
                        },
                      },
                      hubBusySlug && preview && hubBusySlug === preview.slug
                        ? [EscSpin(true), '正在下载安装…']
                        : '下载并启用',
                    ),
                detail && detail.source === 'skillhub' && detail.slug
                  ? h(
                      'button',
                      {
                        type: 'button',
                        className: 'esc-btn',
                        style: { marginLeft: 8 },
                        disabled: busy,
                        onClick: function () {
                          uninstallHub(detail.slug, detail.name)
                          closeDetail()
                        },
                      },
                      '卸载',
                    )
                  : null,
                detail && detail.source === 'user'
                  ? h(
                      'button',
                      {
                        type: 'button',
                        className: 'esc-btn',
                        style: { marginLeft: 8 },
                        disabled: busy,
                        onClick: function () {
                          openSkillForm(detail)
                          closeDetail()
                        },
                      },
                      '编辑',
                    )
                  : null,
                detail && detail.source === 'user'
                  ? h(
                      'button',
                      {
                        type: 'button',
                        className: 'esc-btn',
                        style: { marginLeft: 8 },
                        disabled: busy,
                        onClick: function () {
                          removeUserSkill(detail.id)
                        },
                      },
                      '删除',
                    )
                  : null,
                h('p', { className: 'esc-detail-lead' }, desc),
                h('div', { className: 'esc-detail-sec' }, '基本信息'),
                h(
                  'p',
                  { className: 'esc-detail-pill' },
                  isHub
                    ? 'SkillHub' + ((detail && detail.version) || (preview && preview.version) ? '  v' + ((detail && detail.version) || preview.version) : '')
                    : '版本  v' + (catalog.pluginVersion || '0'),
                ),
                h('div', { className: 'esc-detail-tags' }, [
                  h('span', { className: 'esc-tag' }, (detail && detail.category) || (preview && preview.categoryLabel) || '技能'),
                  connNames.length
                    ? h('span', { className: 'esc-tag' }, '连接器 ' + connNames.join('、'))
                    : h('span', { className: 'esc-tag' }, '不依赖连接器'),
                ]),
                detail && (detail.triggers || []).length
                  ? h('div', { className: 'esc-detail-tags' }, [
                      h('span', { className: 'esc-muted' }, '触发：'),
                    ].concat(
                      (detail.triggers || []).map(function (t) {
                        return h('span', { key: t, className: 'esc-tag' }, t)
                      }),
                    ))
                  : null,
                detail && detail.sop
                  ? [
                      h('div', { className: 'esc-detail-sec' }, '技能手册'),
                      h('pre', { className: 'esc-detail-sop' }, detail.sop),
                    ]
                  : preview
                    ? h('p', { className: 'esc-hint' }, '安装后会写入本机 SKILL.md，对话启用时注入手册。包内脚本不会执行。')
                    : null,
              ],
            ),
          ])
        })(),
        (function () {
          var scene = sceneDetailId
            ? (catalog.scenes || []).filter(function (x) {
                return x.id === sceneDetailId
              })[0]
            : null
          if (!scene) return null
          var summoned = summonedIds.indexOf(scene.id) >= 0
          var userCard = scene.source === 'user'
          var expert = catalogById(catalog.experts, scene.expertId)
          var skills = (scene.skillIds || []).map(function (id) {
            return catalogById(catalog.skills, id) || { id: id, name: id, description: '目录中未找到该技能' }
          })
          var conns = (scene.connectorIds || []).map(function (id) {
            return catalogById(catalog.connectors, id) || { id: id, title: id, summary: '目录中未找到该连接器' }
          })
          var handleLines = skills
            .map(function (sk) {
              return sk.description ? sk.name + '：' + sk.description : ''
            })
            .filter(Boolean)
          var triggers = []
          skills.forEach(function (sk) {
            ;(sk.triggers || []).forEach(function (t) {
              if (t && triggers.indexOf(t) < 0) triggers.push(t)
            })
          })
          function memberRow(key, avatar, letter, sq, title, sub) {
            return h('div', { key: key, className: 'esc-detail-item' }, [
              Avatar(avatar, letter, sq),
              h('div', { style: { minWidth: 0, flex: 1 } }, [
                h('h4', null, title),
                sub ? h('p', null, sub) : null,
              ]),
            ])
          }
          return h('div', { className: 'esc-modal', onClick: function () { setSceneDetailId(null) } }, [
            h(
              'div',
              {
                className: 'esc-detail',
                onClick: function (ev) {
                  ev.stopPropagation()
                },
              },
              [
                h(
                  'button',
                  { type: 'button', className: 'esc-detail-close', title: '关闭', onClick: function () { setSceneDetailId(null) } },
                  '×',
                ),
                h('div', { className: 'esc-detail-hd' }, [
                  Avatar(expert && expert.avatar, (scene.title || '?').slice(0, 1), true),
                  h('h2', null, scene.title + (userCard ? ' · 自建' : '')),
                ]),
                h('div', { className: 'esc-detail-actions' }, [
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'esc-detail-install' + (summoned ? ' on' : ''),
                      disabled: busy,
                      onClick: function () {
                        toggleSummon(scene.id, scene.title, summoned)
                      },
                    },
                    summoned ? '已召唤' : '召唤',
                  ),
                  userCard
                    ? h(
                        'button',
                        {
                          type: 'button',
                          className: 'esc-btn',
                          disabled: busy,
                          onClick: function () {
                            setSceneDetailId(null)
                            openEditScene(scene)
                          },
                        },
                        '编辑搭配',
                      )
                    : h(
                        'button',
                        {
                          type: 'button',
                          className: 'esc-btn',
                          disabled: busy,
                          title: '公司预制不能直接改；复制成自建后可自由改专家/技能/连接器',
                          onClick: function () {
                            setSceneDetailId(null)
                            openCloneScene(scene)
                          },
                        },
                        '复制为自建',
                      ),
                  userCard
                    ? h(
                        'button',
                        {
                          type: 'button',
                          className: 'esc-btn',
                          disabled: busy,
                          onClick: function () {
                            removeScene(scene.id)
                          },
                        },
                        '删除',
                      )
                    : null,
                ]),
                userCard
                  ? null
                  : h(
                      'p',
                      { className: 'esc-detail-note' },
                      '公司预制卡不能删除或直接改绑定。需要换专家/技能/连接器时，点「复制为自建」。',
                    ),
                h('div', { className: 'esc-detail-sec' }, '能处理什么'),
                h('p', { className: 'esc-detail-lead', style: { marginTop: 0 } }, scene.description || '未填写场景说明'),
                handleLines.length
                  ? h(
                      'ul',
                      { className: 'esc-detail-list' },
                      handleLines.map(function (line, i) {
                        return h('li', { key: i }, line)
                      }),
                    )
                  : null,
                triggers.length
                  ? h(
                      'div',
                      { className: 'esc-detail-tags' },
                      [h('span', { className: 'esc-muted' }, '适用提问：')].concat(
                        triggers.map(function (t) {
                          return h('span', { key: t, className: 'esc-tag' }, t)
                        }),
                      ),
                    )
                  : null,
                h('div', { className: 'esc-detail-sec' }, '专家'),
                expert
                  ? memberRow(
                      expert.id,
                      expert.avatar,
                      (expert.title || '?').slice(0, 1),
                      false,
                      expert.title,
                      [expert.role, expert.preview].filter(Boolean).join(' · '),
                    )
                  : h('p', { className: 'esc-detail-empty' }, '未绑定专家'),
                h('div', { className: 'esc-detail-sec' }, '技能（' + skills.length + '）'),
                skills.length
                  ? skills.map(function (sk) {
                      return memberRow(
                        sk.id,
                        sk.icon,
                        (sk.name || '?').slice(0, 1),
                        true,
                        sk.name,
                        sk.description || '',
                      )
                    })
                  : h('p', { className: 'esc-detail-empty' }, '这张卡没有绑定技能，对话里只注入专家人设。'),
                h('div', { className: 'esc-detail-sec' }, '连接器（' + conns.length + '）'),
                conns.length
                  ? conns.map(function (c) {
                      return memberRow(
                        c.id,
                        c.avatar,
                        (c.title || '?').slice(0, 1),
                        true,
                        c.title,
                        c.summary || (c.kind === 'mcp' ? 'MCP' : ''),
                      )
                    })
                  : h('p', { className: 'esc-detail-empty' }, '不依赖连接器。'),
              ],
            ),
          ])
        })(),
      ])
    }

    function EscFooterAction(props) {
      ensureCss()
      var wide = !!props.wide
      var workspace = props.workspace
      var openState = useState(workspace.isOpen())
      var open = openState[0]
      var setOpen = openState[1]
      useEffect(
        function () {
          return workspace.subscribe(function () {
            setOpen(workspace.isOpen())
          })
        },
        [workspace],
      )
      return h(
        'div',
        { className: 'esc-launcher' + (wide ? '' : ' esc-launcher--rail'), role: 'group', 'aria-label': '专家技能连接器入口' },
        h(
          'button',
          {
            type: 'button',
            className: 'esc-trigger' + (wide ? '' : ' esc-trigger--rail') + (open ? ' is-active' : ''),
            'aria-label': open ? '返回对话' : '打开专家·技能·连接器',
            'aria-pressed': open,
            title: open ? '返回对话' : '专家·技能·连接器',
            onClick: function () {
              workspace.toggle()
            },
          },
          [EscIcon(wide ? 16 : 18), wide ? h('span', null, '专家·技能·连接器') : null],
        ),
      )
    }

    function supportsDockedPanels(ctx) {
      return !!(ctx && ctx.layout && typeof ctx.layout.selectPanel === 'function')
    }

    function createWorkspace(ctx) {
      var listeners = new Set()
      var disposeWorkspace
      var docked = supportsDockedPanels(ctx)
      function notify() {
        listeners.forEach(function (fn) {
          fn()
        })
      }
      var controller
      function isSelected() {
        if (docked) {
          try {
            return ctx.layout.panelInfo && typeof ctx.layout.panelInfo.getSnapshot === 'function'
              ? ctx.layout.panelInfo.getSnapshot().activePanelId === PANEL_ID
              : false
          } catch (_err) {
            return false
          }
        }
        return disposeWorkspace !== undefined
      }
      function close() {
        if (docked) {
          if (isSelected()) {
            try {
              ctx.layout.selectPanel(null)
            } catch (_err) {
              /* panel already cleared */
            }
          }
          notify()
          return
        }
        if (disposeWorkspace === undefined) return
        var dispose = disposeWorkspace
        disposeWorkspace = undefined
        dispose()
        notify()
      }
      function open() {
        activatePluginWorkspace(PLUGIN_ID)
        if (docked) {
          try {
            ctx.layout.selectPanel(PANEL_ID)
          } catch (err) {
            console.error('[esc] could not open main panel', err)
          }
          notify()
          return
        }
        if (disposeWorkspace !== undefined) return
        disposeWorkspace = registerMainPanel(
          ctx,
          PANEL_ID,
          -1,
          function () {
            return h(EscView)
          },
          close,
        )
        notify()
      }
      controller = {
        isOpen: isSelected,
        open: open,
        toggle: function () {
          if (isSelected()) return close()
          open()
        },
        close: close,
        subscribe: function (listener) {
          listeners.add(listener)
          var offPanel =
            docked && ctx.layout.panelInfo && typeof ctx.layout.panelInfo.subscribe === 'function'
              ? ctx.layout.panelInfo.subscribe(function () {
                  listener()
                })
              : function () {}
          return function () {
            listeners.delete(listener)
            offPanel()
          }
        },
      }
      return controller
    }

    function SceneComposerChip(props) {
      ensureCss()
      var sessionId = String((props && props.sessionId) || (props && props.session && props.session.id) || '')
      var workspace = props && props.workspace
      var openState = useState(false)
      var open = openState[0]
      var setOpen = openState[1]
      var qState = useState('')
      var q = qState[0]
      var setQ = qState[1]
      var packState = useState(null)
      var pack = packState[0]
      var setPack = packState[1]
      var busyState = useState(false)
      var busy = busyState[0]
      var setBusy = busyState[1]
      function refresh() {
        if (!sessionId) return
        Promise.all([
          fetchJson(serviceBase() + '/api/catalog'),
          fetchJson(serviceBase() + '/api/session-state?sessionId=' + encodeURIComponent(sessionId)),
        ]).then(function (rows) {
          if (!rows[0].ok) return
          setPack({ catalog: rows[0].d, state: (rows[1].ok && rows[1].d.state) || {} })
        })
      }
      useEffect(
        function () {
          refresh()
        },
        [sessionId],
      )
      useEffect(
        function () {
          if (!open) return
          function onDoc() {
            setOpen(false)
          }
          var t = setTimeout(function () {
            document.addEventListener('click', onDoc)
          }, 0)
          return function () {
            clearTimeout(t)
            document.removeEventListener('click', onDoc)
          }
        },
        [open],
      )
      if (!sessionId) return null
      var catalog = (pack && pack.catalog) || {}
      var summonedIds = ((pack && pack.state && pack.state.summonedSceneIds) || []).slice()
      var byId = {}
      ;(catalog.scenes || []).forEach(function (s) {
        byId[s.id] = s
      })
      var scenes = []
      summonedIds.forEach(function (id) {
        if (byId[id]) scenes.push(byId[id])
      })
      var needle = (q || '').trim().toLowerCase()
      if (needle) {
        scenes = scenes.filter(function (s) {
          return String(s.title || '').toLowerCase().indexOf(needle) >= 0
        })
      }
      var boundId = pack && pack.state ? pack.state.sessionSceneId : ''
      var bound = null
      ;(catalog.scenes || []).forEach(function (s) {
        if (s.id === boundId) bound = s
      })
      function expertOf(scene) {
        var list = catalog.experts || []
        for (var i = 0; i < list.length; i++) {
          if (list[i].id === scene.expertId) return list[i]
        }
        return null
      }
      function rowAvatar(scene) {
        var ex = expertOf(scene)
        if (ex && ex.avatar) {
          return h('img', { className: 'esc-scene-chip-ava', src: ex.avatar, alt: '', referrerPolicy: 'no-referrer' })
        }
        var letter = ((ex && ex.title) || scene.title || '场').slice(0, 1)
        return h('div', { className: 'esc-scene-chip-ava letter' }, letter)
      }
      function bind(id) {
        setBusy(true)
        fetchJson(serviceBase() + '/api/scenes/apply', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sceneId: id, sessionId: sessionId }),
        })
          .then(function (r) {
            if (!r.ok) throw new Error(r.d.detail || '添加失败')
            setOpen(false)
            setQ('')
            refresh()
          })
          .catch(function () {})
          .then(function () {
            setBusy(false)
          })
      }
      function clear() {
        setBusy(true)
        fetchJson(serviceBase() + '/api/session-scene/clear', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId: sessionId }),
        })
          .then(function () {
            setOpen(false)
            refresh()
          })
          .then(function () {
            setBusy(false)
          })
      }
      function openPanel() {
        setOpen(false)
        if (workspace && typeof workspace.open === 'function') workspace.open()
      }
      return h(
        'div',
        {
          className: 'esc-scene-chip-wrap',
          onClick: function (ev) {
            ev.stopPropagation()
          },
        },
        [
          h(
            'button',
            {
              type: 'button',
              className: 'esc-scene-chip' + (bound ? ' on' : ''),
              disabled: busy,
              title: bound ? '本会话场景卡：' + bound.title : '选用已召唤的场景卡',
              onClick: function () {
                setOpen(!open)
                if (!open) refresh()
              },
            },
            bound ? bound.title : '选用场景卡',
          ),
          open
            ? h('div', { className: 'esc-scene-chip-menu' }, [
                h('div', { className: 'esc-scene-chip-search' }, [
                  svgEl({ width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' }, [
                    h('circle', { cx: '7', cy: '7', r: '4.2', stroke: 'currentColor', strokeWidth: '1.4' }),
                    h('path', { d: 'M10.2 10.2L13 13', stroke: 'currentColor', strokeWidth: '1.4', strokeLinecap: 'round' }),
                  ]),
                  h('input', {
                    type: 'text',
                    value: q,
                    placeholder: '搜索场景卡',
                    onChange: function (ev) {
                      setQ(ev.target.value)
                    },
                  }),
                ]),
                scenes.length
                  ? scenes.map(function (s) {
                      return h(
                        'button',
                        {
                          key: s.id,
                          type: 'button',
                          className: 'esc-scene-chip-row' + (s.id === boundId ? ' on' : ''),
                          disabled: busy,
                          onClick: function () {
                            bind(s.id)
                          },
                        },
                        [rowAvatar(s), h('span', null, s.title)],
                      )
                    })
                  : h(
                      'div',
                      { className: 'esc-scene-chip-empty' },
                      summonedIds.length ? '没有匹配的场景卡' : '还没有召唤过的场景卡',
                    ),
                h('div', { className: 'esc-scene-chip-foot' }, [
                  bound
                    ? h(
                        'button',
                        {
                          type: 'button',
                          className: 'esc-scene-chip-row esc-scene-chip-more',
                          disabled: busy,
                          onClick: clear,
                        },
                        '卸下本会话场景卡',
                      )
                    : null,
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'esc-scene-chip-row esc-scene-chip-more',
                      disabled: busy,
                      onClick: openPanel,
                    },
                    '↗  召唤更多场景卡',
                  ),
                ]),
              ])
            : null,
        ],
      )
    }

    function apply(ctx) {
      if (!ctx || !ctx.slots || typeof ctx.slots.inject !== 'function') {
        console.error('[esc] 无 slots，无法注册侧栏入口')
        return
      }
      ensureCss()
      var docked = supportsDockedPanels(ctx)
      var workspace = createWorkspace(ctx)
      escWorkspace = workspace
      if (typeof ctx.effect === 'function') {
        ctx.effect(function () {
          return observePluginWorkspace(PLUGIN_ID, function () {
            workspace.close()
          })
        }, 'dsh-esc: exclusive workspace')
        ctx.effect(function () {
          return function () {
            workspace.close()
          }
        }, 'dsh-esc: workspace lifecycle')
      }
      if (docked) {
        ctx.slots.inject('main', function () {
          return ctx.slots.register({ name: 'main', key: PANEL_ID }, function EscMain() {
            return h(EscView)
          })
        })
        ctx.slots.inject('sidebar.panellist', function () {
          return ctx.slots.register(
            {
              name: 'sidebar.panellist',
              id: PANEL_ID,
              order: -7,
              label: function () {
                return '专家·技能·连接器'
              },
            },
            function EscPanelIcon(props) {
              return EscIcon((props && props.size) || 18)
            },
          )
        })
      } else {
        ctx.slots.inject('sidebar.footer.action', function () {
          return ctx.slots.register(
            { name: 'sidebar.footer.action', id: PANEL_ID, order: -7 },
            function EscFooter(props) {
              return h(EscFooterAction, { wide: props && props.wide, workspace: workspace })
            },
          )
        })
      }
      ctx.slots.inject('conversation.input.left', function () {
        return ctx.slots.register(
          { name: 'conversation.input.left', id: 'esc-scene', order: 40, label: '场景卡' },
          function EscSceneChip(props) {
            return h(SceneComposerChip, Object.assign({}, props, { workspace: workspace }))
          },
        )
      })
      console.log(
        docked
          ? '[esc] 已注册侧栏 panellist「专家·技能·连接器」与对话栏场景卡'
          : '[esc] 已注册侧栏 footer「专家·技能·连接器」（无 docked panel 回退）与对话栏场景卡',
      )
    }

    module.exports = { inject: ['slots', 'layout'], apply: apply }
    return module.exports
  },
})
