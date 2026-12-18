/**
 * 左侧栏「AI 设备分析助手」：紧扣实时采集 / 健康诊断 / 根因研判 / 预测维护 / 停机损失
 * BUILD_MARK: device-assist-0.4.16-common-phrase
 */
window.__ModuleLoader__.load({
  id: '@zhongruan/dsh-device-assist',
  factory: (require) => {
    var module = { exports: {} }
    var React = require('react')
    var h = React.createElement
    var useState = React.useState
    var useEffect = React.useEffect
    var useRef = React.useRef

    var PLUGIN_ID = '@zhongruan/dsh-device-assist'
    var PANEL_ID = 'device-assist'
    var PANEL_LABEL = '设备分析'
    var DEFAULT_PORT = '18794'
    var CSS_ID = 'dsh-device-assist-css'
    var WORKSPACE_EVENT = '@lemoncat7/dsh-plugin-ui/workspace-activate'

    function port() {
      try {
        var v = localStorage.getItem('dsh-device-assist-port')
        if (v && /^\d+$/.test(v)) return v
      } catch (e) {}
      return DEFAULT_PORT
    }

    function apiBase() {
      return 'http://127.0.0.1:' + port()
    }

    async function api(path, opts) {
      var o = Object.assign({ cache: 'no-store' }, opts || {})
      o.headers = Object.assign(
        { 'X-DSH-Device-Assist': '1' },
        o.headers || {},
      )
      var res = await fetch(apiBase() + path, o)
      var data = await res.json().catch(function () {
        return { ok: false, detail: '非 JSON 响应' }
      })
      if (!res.ok || data.ok === false) {
        var err = new Error((data && (data.detail || data.code)) || '请求失败 ' + res.status)
        err.payload = data
        throw err
      }
      return data
    }

    function flashToast(ok, text) {
      ensureCss()
      if (typeof document === 'undefined') return
      var el = document.createElement('div')
      el.className = 'da-toast' + (ok ? ' ok' : ok === false ? ' err' : '')
      el.textContent = text
      document.body.appendChild(el)
      setTimeout(function () {
        if (el.parentNode) el.parentNode.removeChild(el)
      }, 2800)
    }

    function tryFillComposer(text) {
      if (typeof document === 'undefined') return false
      var nodes = Array.prototype.slice.call(
        document.querySelectorAll('textarea, [contenteditable="true"]'),
      )
      var best = null
      var bestArea = 0
      nodes.forEach(function (el) {
        if (!el || !el.getBoundingClientRect) return
        if (el.closest && el.closest('.da-root')) return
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
        var desc =
          Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value') ||
          Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')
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

    function levelLabel(lv) {
      return (
        { ok: '正常', watch: '关注', alarm: '异常', offline: '离线' }[lv] || lv || '—'
      )
    }

    function pillarLabel(p) {
      return (
        {
          collect: '状态异常',
          health: '健康劣化',
          rootCause: '根因待拍',
          pdm: '提前维护',
          loss: '停机风险',
        }[p] || p
      )
    }

    function qualityLabel(q) {
      return { good: '良好', stale: '滞后', suspect: '可疑', offline: '离线' }[q] || q || '—'
    }

    function urgencyLabel(u) {
      return (
        {
          immediate: '马上做',
          within_3d: '三天内做',
          within_7d: '一周内做',
          watch: '先看着',
        }[u] || u
      )
    }

    function plainPlan(p) {
      if (!p) return '先去现场看一眼，对照维修/保养单把事情收尾。'
      return p.action || '先去现场看一眼。'
    }

    function pct(n) {
      return Math.round(Number(n || 0) * 100) + '%'
    }

    /** 运行状态编码：1=工作 0=停机 0.5=其它（界面只说中文，不甩 1/0） */
    function runStateText(v) {
      var n = Number(v)
      if (n >= 0.75) return '工作中'
      if (n <= 0.25) return '已停机'
      return '其它状态'
    }

    function formatMetricValue(metric, value, unit) {
      if (metric === 'run_state') return runStateText(value)
      var u = unit || ''
      return String(value) + u
    }

    /** 矩阵只三色：正常 / 预警（注意+预警合并）/ 高危停机，避免档位过多看花 */
    function cellClassForDevice(d) {
      var ht = d.health || {}
      var lv = ht.level
      if (!d.online || lv === 'offline') return 'down'
      if (lv === 'alarm' || lv === 'watch') return 'warn'
      return 'ok'
    }

    /** 健康档位文案/色与矩阵三档一致：正常 / 预警 / 高危·停机（与 MES 联机实况分开） */
    function healthStatusTag(d) {
      var ht = d.health || {}
      var lv = ht.level
      if (!d.online || lv === 'offline') return { cls: 'down', text: '高危/停机' }
      if (lv === 'alarm' || lv === 'watch' || (ht.criticalAlarms || 0) > 0) {
        return { cls: 'warn', text: '预警' }
      }
      return { cls: 'ok', text: '正常' }
    }

    /**
     * 画像抽屉「AI根因研判」：仅当 MES 有可研判开修单（待派工/已派工/维修中 + 有描述）。
     * 纯停机/离线无开修单不展示，避免跳进空工作台。
     */
    function canDrawerRca(ht) {
      return !!(ht && ht.rcaTicketId && ht.rcaDiagnosable)
    }

    function barMiniEl(score) {
      var s = score == null ? 0 : Number(score)
      var cls = s < 50 ? 'd' : s < 70 ? 'a' : s < 85 ? 'w' : ''
      return h(
        'span',
        { className: 'da-bar-mini-wrap' },
        h('span', { className: 'da-bar-mini' }, h('i', { className: cls })),
        h('span', { className: 'da-bar-txt' }, score == null ? '—' : String(score)),
      )
    }

    function ProfileRing(props) {
      var score = props.score == null ? 0 : Number(props.score)
      var r = 48
      var c = 2 * Math.PI * r
      var dash = (Math.max(0, Math.min(100, score)) / 100) * c
      var color =
        score >= 85 ? '#12a150' : score >= 70 ? '#e5a11a' : score >= 50 ? '#ee6c33' : '#d92d20'
      return h('div', { className: 'da-ring-box' }, [
        h(
          'svg',
          { viewBox: '0 0 118 118', 'aria-hidden': true },
          h('circle', {
            cx: 59,
            cy: 59,
            r: r,
            fill: 'none',
            stroke: '#eef1f6',
            strokeWidth: 9,
          }),
          h('circle', {
            cx: 59,
            cy: 59,
            r: r,
            fill: 'none',
            stroke: color,
            strokeWidth: 9,
            strokeLinecap: 'round',
            strokeDasharray: dash + ' ' + (c - dash),
            transform: 'rotate(-90 59 59)',
          }),
          h(
            'text',
            {
              x: 59,
              y: 56,
              textAnchor: 'middle',
              fontSize: 22,
              fontWeight: 700,
              fill: '#101828',
            },
            score == null ? '—' : String(Math.round(score)),
          ),
          h(
            'text',
            {
              x: 59,
              y: 72,
              textAnchor: 'middle',
              fontSize: 11,
              fill: '#98a2b3',
            },
            '/100',
          ),
        ),
        props.label
          ? h('div', { className: 'da-ring-label' }, props.label)
          : null,
      ])
    }

    function ensureCss() {
      if (typeof document === 'undefined') return
      var old = document.getElementById(CSS_ID)
      if (old && old.getAttribute('data-v') === 'ask-panel-v1') return
      if (old && old.parentNode) old.parentNode.removeChild(old)
      var s = document.createElement('style')
      s.id = CSS_ID
      s.setAttribute('data-v', 'ask-panel-v1')
      s.textContent = [
        '@keyframes da-fade-up{from{opacity:0;transform:translateY(5px)}to{opacity:1;transform:none}}',
        '@keyframes da-spin{to{transform:rotate(360deg)}}',
        '@keyframes da-pulse{50%{box-shadow:0 0 0 6px rgba(47,208,122,0)}}',
        '@keyframes da-pulse2{50%{box-shadow:0 0 0 5px rgba(21,84,209,.1)}}',
        '.da-root{--bg:#f3f5f9;--panel:#fff;--ink:#101828;--ink2:#475467;--ink3:#98a2b3;--line:#e6e9ef;--line2:#f0f2f6;--brand:#1554d1;--brand-soft:#eaf1ff;--cyan:#0e8fa8;--ok:#12a150;--warn:#e5a11a;--alert:#ee6c33;--down:#d92d20;--shadow:0 1px 2px rgba(16,24,40,.04),0 8px 22px rgba(16,24,40,.045);--da-text:var(--ink);--da-text2:var(--ink2);--da-text3:var(--ink3);--da-border:var(--line);--da-brand:var(--brand);--da-brand-soft:var(--brand-soft);--da-ok:var(--ok);--da-watch:var(--warn);--da-alarm:var(--down);--da-accent:var(--cyan);--da-bg2:var(--bg);--da-radius:11px;--da-shadow:var(--shadow);position:relative;display:flex;flex-direction:column;height:100%;min-height:0;background:var(--bg);color:var(--ink);font-family:"PingFang SC","Microsoft YaHei","Segoe UI",system-ui,sans-serif;font-size:13px;line-height:1.5;overflow:hidden}',
        /* 主界面永不跟着侧栏横移；遮罩/抽屉绝对定位叠在上方 */
        '.da-mask{position:absolute;inset:0;background:rgba(13,27,52,.36);opacity:0;pointer-events:none;transition:opacity .22s;z-index:40}',
        '.da-mask.show{opacity:1;pointer-events:auto}',
        '.da-drawer{position:absolute;right:0;top:0;bottom:0;width:min(448px,94%);background:#fff;z-index:41;transform:translateX(100%);transition:transform .26s cubic-bezier(.2,.8,.2,1);box-shadow:-8px 0 32px rgba(13,27,52,.16);overflow-x:hidden;overflow-y:auto;padding:18px 20px 28px;will-change:transform}',
        '.da-drawer.show{transform:translateX(0)}',
        '.da-drawer-head{display:flex;justify-content:space-between;align-items:flex-start;padding-bottom:12px;border-bottom:1px solid var(--line);margin-bottom:12px;gap:12px}',
        '.da-drawer-title{font-size:16px;font-weight:700;line-height:1.35}',
        '.da-drawer-sub{font-size:11.5px;color:var(--ink3);margin-top:2px}',
        '.da-x-btn{width:26px;height:26px;border-radius:6px;border:0;background:#f2f4f8;color:var(--ink2);display:flex;align-items:center;justify-content:center;cursor:pointer;flex:none;font-size:16px;line-height:1}',
        '.da-x-btn:hover{background:#e6e9ef}',
        '.da-drawer-tags{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-bottom:12px;justify-content:space-between}',
        '.da-drawer-tags .da-tag-pack{display:flex;flex-wrap:wrap;gap:8px;min-width:0;flex:1}',
        '.da-drawer-tags .da-btn{flex:none;white-space:nowrap}',
        '.da-drawer-actions{display:flex;flex-wrap:wrap;gap:9px;margin-top:14px}',
        '.da-drawer-sec{margin-top:2px}',
        '.da-drawer-sec>.da-panel-title{font-size:12.5px;margin-bottom:8px}',
        '.da-portrait-card{border:1px solid var(--line);border-radius:12px;background:linear-gradient(160deg,#f8fafc 0%,#fff 60%);padding:10px 12px 8px;overflow:hidden}',
        '.da-portrait-top{display:flex;align-items:center;gap:10px}',
        '.da-portrait-top .da-ring-box{flex:none}',
        '.da-portrait-top .da-ring-box svg{width:72px;height:72px;display:block}',
        '.da-portrait-top .da-ring-label{display:none}',
        '.da-portrait-meta{flex:1;min-width:0}',
        '.da-portrait-meta .t{font-size:12.5px;font-weight:650;line-height:1.3;color:var(--ink)}',
        '.da-portrait-meta .s{font-size:11px;color:var(--ink3);margin-top:2px}',
        '.da-portrait-meta .h{font-size:11px;color:var(--ink2);margin-top:5px;line-height:1.45}',
        '.da-portrait-stats{display:grid;grid-template-columns:repeat(3,1fr);gap:0;margin-top:8px;border-top:1px solid var(--line2)}',
        '.da-portrait-stats>div{padding:7px 4px 4px;text-align:center;border-right:1px solid var(--line2)}',
        '.da-portrait-stats>div:nth-child(3n){border-right:0}',
        '.da-portrait-stats>div:nth-child(n+4){border-top:1px solid var(--line2)}',
        '.da-portrait-stats .k{font-size:10px;color:var(--ink3);line-height:1.2}',
        '.da-portrait-stats .v{font-size:13px;font-weight:700;margin-top:2px;font-variant-numeric:tabular-nums;color:var(--ink);line-height:1.2}',
        '.da-portrait-stats .v small{font-size:10px;font-weight:500;color:var(--ink3)}',
        '.da-drawer .da-mes-hero{margin-top:10px;margin-bottom:0;padding:10px 12px}',
        '.da-drawer .da-mes-hero .dot{width:40px;height:40px;border-radius:10px;font-size:10px}',
        '.da-drawer .da-mes-hero .val{font-size:16px}',
        '.da-drawer .da-mes-hero .sub{font-size:11px;margin-top:3px}',
        '.da-stop-focus{font-size:11.5px;color:var(--ink2);line-height:1.55;margin:0 0 8px}',
        '.da-stop-bar{display:flex;height:10px;border-radius:999px;overflow:hidden;background:#eef1f6;border:1px solid var(--line)}',
        '.da-stop-bar i{display:block;height:100%;min-width:0}',
        '.da-stop-bar i.stop,.da-stop-bar i.stop_open{background:#d92d20}',
        '.da-stop-bar i.offline{background:#667085}',
        '.da-stop-bar i.alarm{background:#ee6c33}',
        '.da-stop-bar i.repair{background:#1554d1}',
        '.da-stop-shares{display:flex;flex-wrap:wrap;gap:6px 12px;margin-top:8px}',
        '.da-stop-shares .item{font-size:11.5px;color:var(--ink2);display:flex;align-items:center;gap:6px}',
        '.da-stop-shares .item b{color:var(--ink);font-variant-numeric:tabular-nums}',
        '.da-stop-shares .dot{width:8px;height:8px;border-radius:2px;flex:none}',
        '.da-stop-shares .dot.stop,.da-stop-shares .dot.stop_open{background:#d92d20}',
        '.da-stop-shares .dot.offline{background:#667085}',
        '.da-stop-shares .dot.alarm{background:#ee6c33}',
        '.da-stop-shares .dot.repair{background:#1554d1}',
        '.da-stop-lines{display:flex;flex-wrap:wrap;gap:6px 8px;margin-top:8px}',
        '.da-stop-lines span{font-size:11px;color:var(--ink3);background:#f8f9fc;border:1px solid var(--line2);border-radius:999px;padding:3px 9px}',
        '.da-stop-lines span b{color:var(--ink2);font-weight:650}',
        '.da-stop-note{font-size:10.5px;color:var(--ink3);margin:6px 0 0;line-height:1.45}',
        '.da-echart{width:100%;height:180px;min-height:160px}',
        '.da-echart.sm{height:160px;min-height:140px}',
        '.da-echart.drawer{height:168px;min-height:168px;width:100%}',
        '.da-state-strip{display:flex;align-items:stretch;height:44px;border-radius:8px;overflow:hidden;border:1px solid var(--line);margin:8px 0 4px}',
        '.da-state-strip .seg{flex:1;display:flex;align-items:center;justify-content:center;font-size:12px;font-weight:650}',
        '.da-state-strip .seg.on-work{background:#dff3e8;color:#0d8a44}',
        '.da-state-strip .seg.on-stop{background:#fdeaea;color:#c0261b}',
        '.da-state-strip .seg.on-other{background:#fff5e0;color:#b57a05}',
        '.da-state-strip .seg.off{background:#f8f9fc;color:#98a2b3;font-weight:500}',
        '.da-mes-hero{display:flex;align-items:center;gap:14px;padding:14px 14px;border-radius:12px;border:1px solid var(--line);background:linear-gradient(135deg,#f8fafc,#fff);margin-bottom:12px}',
        '.da-mes-hero .dot{width:52px;height:52px;border-radius:14px;display:flex;align-items:center;justify-content:center;font-size:11px;font-weight:800;color:#fff;flex:none;letter-spacing:.02em;text-align:center;line-height:1.15;padding:4px}',
        '.da-mes-hero .dot.work{background:#12a150}',
        '.da-mes-hero .dot.stop{background:#d92d20}',
        '.da-mes-hero .dot.idle{background:#e5a11a}',
        '.da-mes-hero .dot.alarm{background:#ee6c33}',
        '.da-mes-hero .dot.offline{background:#667085}',
        '.da-mes-hero .dot.unknown{background:#98a2b3}',
        '.da-mes-hero .lab{font-size:11px;color:var(--ink3);margin-bottom:2px}',
        '.da-mes-hero .val{font-size:20px;font-weight:760;letter-spacing:.02em;line-height:1.2}',
        '.da-mes-hero .sub{font-size:11.5px;color:var(--ink2);margin-top:4px;line-height:1.45}',
        '.da-hour-chart{border:1px solid var(--line);border-radius:12px;padding:12px 12px 10px;background:#fff}',
        '.da-hour-leg{display:flex;flex-wrap:wrap;gap:10px 14px;margin-bottom:10px}',
        '.da-hour-leg i{display:inline-block;width:10px;height:10px;border-radius:3px;margin-right:5px;vertical-align:-1px}',
        '.da-hour-leg span{font-size:11px;color:var(--ink2)}',
        '.da-hour-scroll{overflow-x:auto;-webkit-overflow-scrolling:touch;padding-bottom:6px;margin:0 -2px;scrollbar-width:thin}',
        '.da-hour-scroll::-webkit-scrollbar{height:6px}',
        '.da-hour-scroll::-webkit-scrollbar-thumb{background:#d0d5dd;border-radius:999px}',
        '.da-hour-track{display:flex;gap:4px;align-items:stretch;height:64px;width:max-content;min-width:100%;padding:0 2px}',
        '.da-hour-col{flex:0 0 30px;width:30px;display:flex;flex-direction:column;justify-content:flex-end;cursor:default;position:relative}',
        '.da-hour-col.now .hl{color:var(--brand);font-weight:700}',
        '.da-hour-col.now .da-hour-stack{outline:1px solid var(--brand);outline-offset:1px}',
        '.da-hour-stack{height:44px;border-radius:5px;overflow:hidden;display:flex;flex-direction:column-reverse;justify-content:flex-start;background:#f2f4f8;border:1px solid #eef1f6;position:relative}',
        '.da-hour-stack.empty{background:#f8f9fc;border-style:dashed}',
        '.da-hour-stack .da-hour-fill{width:100%;display:flex;flex-direction:column-reverse;min-height:0}',
        '.da-hour-stack b{display:block;width:100%;min-height:0;padding:0;margin:0}',
        '.da-hour-col .hl{font-size:9px;color:var(--ink3);text-align:center;margin-top:4px;line-height:1;white-space:nowrap}',
        '.da-hour-tip{margin-top:8px;font-size:11.5px;color:var(--ink2);line-height:1.5;min-height:34px;padding:8px 10px;background:#f8fafc;border-radius:8px;border:1px solid var(--line2)}',
        '.da-hour-empty{padding:16px;text-align:center;color:var(--ink3);font-size:12px;line-height:1.55}',
        '.da-head{display:flex;align-items:center;gap:12px;padding:12px 20px;background:var(--panel);border-bottom:1px solid var(--line);flex-shrink:0}',
        '.da-brand{font-size:15px;font-weight:700}',
        '.da-brand small{display:block;font-weight:500;color:var(--ink3);font-size:12px;margin-top:2px}',
        '.da-pill{margin-left:auto;display:flex;align-items:center;gap:7px;padding:4px 10px;border-radius:999px;background:#f2f4f8;color:var(--ink2);font-size:11.5px;border:1px solid var(--line)}',
        '.da-pill:before{content:"";width:7px;height:7px;border-radius:50%;background:#2fd07a;box-shadow:0 0 0 3px rgba(47,208,122,.16);animation:da-pulse 2s infinite}',
        '.da-tabs{display:flex;gap:4px;padding:0 16px;background:var(--panel);border-bottom:1px solid var(--line);flex-shrink:0;overflow-x:auto}',
        '.da-tab{appearance:none;border:0;background:transparent;color:var(--ink2);padding:11px 12px;cursor:pointer;font:inherit;font-size:13px;position:relative;white-space:nowrap}',
        '.da-tab.on{color:var(--brand);font-weight:600}',
        '.da-tab.on:after{content:"";position:absolute;left:12px;right:12px;bottom:0;height:2px;background:var(--brand)}',
        '.da-body{flex:1;overflow:auto;overflow-x:hidden;padding:20px 22px 40px;animation:da-fade-up .25s ease both}',
        '.da-page-head{display:flex;justify-content:space-between;align-items:flex-end;margin-bottom:16px;gap:12px}',
        '.da-page-head h1{margin:0;font-size:20px;font-weight:700;letter-spacing:.2px}',
        '.da-page-head p{font-size:12px;color:var(--ink3);margin:3px 0 0}',
        '.da-head-actions{display:flex;align-items:center;gap:9px;flex-shrink:0}',
        '.da-chip{font-size:11px;color:var(--ink2);background:#fff;border:1px solid var(--line);border-radius:20px;padding:5px 11px}',
        '.da-btn{border:1px solid var(--line);background:#fff;border-radius:7px;padding:7px 13px;font:inherit;font-size:12px;color:var(--ink2);font-weight:500;cursor:pointer;transition:.15s}',
        '.da-btn:hover{border-color:var(--brand);color:var(--brand)}',
        '.da-btn.primary{background:var(--brand);border-color:var(--brand);color:#fff;box-shadow:0 3px 9px rgba(21,84,209,.2)}',
        '.da-btn.primary:hover{background:#0f45b0;color:#fff}',
        '.da-btn.sm{padding:5px 10px;font-size:11.5px}',
        '.da-btn.ghost{background:var(--brand-soft);border-color:#d5e3ff;color:var(--brand)}',
        '.da-btn.ok{background:#f3f9f5;border-color:#d5ecdd;color:#0d8a44;font-weight:600}',
        '.da-btn.ok:hover{background:#e7f5ec;border-color:#0d8a44;color:#0d8a44}',
        '.da-btn.ok:disabled{opacity:.55;cursor:not-allowed}',
        '.da-btn:disabled{opacity:.45;cursor:not-allowed}',
        '.da-panel{background:var(--panel);border:1px solid var(--line);border-radius:11px;box-shadow:var(--shadow);padding:16px 18px;margin-bottom:16px}',
        '.da-panel-head{display:flex;align-items:center;justify-content:space-between;margin-bottom:14px;gap:10px}',
        '.da-panel-title{font-size:14px;font-weight:700;display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
        '.da-panel-title .bar{width:3px;height:14px;border-radius:2px;background:var(--brand);flex:none}',
        '.da-panel-sub{font-size:11.5px;color:var(--ink3);font-weight:400}',
        '.da-tag{display:inline-flex;align-items:center;gap:5px;font-size:10.5px;padding:2px 8px;border-radius:5px;background:#f2f4f8;color:var(--ink2);font-weight:500}',
        '.da-tag.ok{background:#e8f7ee;color:#0d8a44}.da-tag.warn{background:#fff5e0;color:#b57a05}',
        '.da-tag.alert{background:#fff0e7;color:#c6511c}.da-tag.down{background:#fdeaea;color:#c0261b}',
        '.da-tag.blue{background:var(--brand-soft);color:var(--brand)}.da-tag.grey{background:#f2f4f8;color:#667085}',
        '.da-grid-2{display:grid;grid-template-columns:1.55fr 1fr;gap:16px;margin-bottom:16px}',
        '.da-kpi-grid{display:grid;grid-template-columns:repeat(5,1fr);gap:12px;margin-bottom:16px}',
        '.da-kpi{background:#fff;border:1px solid var(--line);border-radius:11px;padding:14px 14px 12px;box-shadow:var(--shadow);position:relative;overflow:hidden}',
        '.da-kpi:before{content:"";position:absolute;left:0;top:0;bottom:0;width:3px;background:var(--brand)}',
        '.da-kpi.k2:before{background:var(--ok)}.da-kpi.k3:before{background:var(--alert)}.da-kpi.k4:before{background:var(--cyan)}.da-kpi.k5:before{background:#7c5cd6}.da-kpi.k6:before{background:var(--warn)}',
        '.da-kpi-label{font-size:11.5px;color:var(--ink2)}',
        '.da-kpi-val{font-size:23px;font-weight:700;letter-spacing:-.5px;margin:5px 0 2px;font-variant-numeric:tabular-nums}',
        '.da-kpi-val small{font-size:12px;font-weight:500;color:var(--ink2);margin-left:2px}',
        '.da-kpi-delta{font-size:11px;color:var(--ok)}',
        '.da-kpi-delta.down{color:var(--down)}',
        '.da-kpi-delta span{color:var(--ink3)}',
        '.da-kpi-spin{position:absolute;top:10px;right:10px;width:14px;height:14px;border:2px solid #d5e3ff;border-top-color:var(--brand);border-radius:50%;animation:da-spin .7s linear infinite;z-index:1}',
        '.da-kpi-spin[title]{cursor:help}',
        '.da-legend{display:flex;gap:12px;font-size:11px;color:var(--ink2);align-items:center;flex-wrap:wrap}',
        '.da-legend i{width:8px;height:8px;border-radius:2px;display:inline-block;margin-right:4px}',
        '.da-matrix-row{display:flex;align-items:center;gap:10px;padding:7px 0;border-bottom:1px dashed var(--line2)}',
        '.da-matrix-row:last-child{border-bottom:none}',
        '.da-mrow-name{width:88px;flex:none;font-size:12px;color:var(--ink2);font-weight:500}',
        '.da-mrow-sub{width:44px;flex:none;font-size:10.5px;color:var(--ink3)}',
        '.da-cells{display:flex;gap:5px;flex-wrap:wrap}',
        '.da-cell{width:23px;height:23px;border-radius:5px;display:flex;align-items:center;justify-content:center;font-size:9px;font-weight:700;cursor:pointer;transition:.15s;border:1px solid transparent}',
        '.da-cell:hover{transform:translateY(-2px);box-shadow:0 3px 8px rgba(16,24,40,.18)}',
        '.da-cell.ok{background:#dff3e8;color:#0d8a44;border-color:#c6ead6}',
        '.da-cell.warn{background:#fff1cf;color:#a56c00;border-color:#ffe2a6}',
        '.da-cell.alert{background:#ffe4d5;color:#b84d18;border-color:#ffd0b8}',
        '.da-cell.down{background:#d92d20;color:#fff;border-color:#c0261b}',
        '.da-cell.off{background:#f1f3f7;color:#b6becb;border-color:#e6e9ef}',
        '.da-alert-item{display:flex;gap:10px;padding:10px 8px;border-radius:8px;cursor:pointer;border-bottom:1px solid var(--line2);transition:.15s}',
        '.da-alert-item:hover{background:#f7f9fd}',
        '.da-alert-item:last-child{border-bottom:none}',
        '.da-a-icon{width:28px;height:28px;border-radius:7px;display:flex;align-items:center;justify-content:center;flex:none;background:#fdeaea;color:var(--down);font-size:12px;font-weight:700}',
        '.da-a-icon.w{background:#fff5e0;color:#b57a05}.da-a-icon.o{background:#fff0e7;color:#c6511c}',
        '.da-a-body{flex:1;min-width:0}',
        '.da-a-title{font-size:12.5px;font-weight:600;display:flex;justify-content:space-between;gap:8px}',
        '.da-a-title em{font-style:normal;font-size:10.5px;color:var(--ink3);font-weight:400;white-space:nowrap}',
        '.da-a-desc{font-size:11.5px;color:var(--ink2);margin-top:3px}',
        '.da-a-meta{display:flex;gap:7px;margin-top:6px;flex-wrap:wrap;align-items:center}',
        '.da-ai-banner{background:linear-gradient(100deg,#eef4ff,#f6fbff);border:1px solid #dbe7ff;border-radius:9px;padding:12px 14px;display:flex;gap:11px;margin-bottom:14px}',
        '.da-ai-banner .ai-mark{width:30px;height:30px;border-radius:8px;background:linear-gradient(135deg,#1554d1,#0e8fa8);color:#fff;display:flex;align-items:center;justify-content:center;flex:none;font-size:11px;font-weight:800}',
        '.da-ai-banner h4{margin:0;font-size:12.5px;font-weight:700;color:var(--brand)}',
        '.da-ai-banner p{margin:3px 0 0;font-size:11.5px;color:var(--ink2);line-height:1.65}',
        '.da-must-list{display:flex;flex-direction:column;gap:8px}',
        '.da-must-item{display:grid;grid-template-columns:28px 1fr;gap:8px;align-items:start;padding:9px 10px;border:1px solid var(--line2);border-radius:9px;background:#fbfcfe;cursor:pointer;transition:.15s}',
        '.da-must-item:hover{border-color:#c9d8f5;background:#f5f8ff}',
        '.da-must-rank{width:26px;height:26px;border-radius:7px;background:#fdeaea;color:var(--down);display:flex;align-items:center;justify-content:center;font-size:11px;font-weight:800}',
        '.da-must-ask{font-size:12.5px;font-weight:650;color:var(--ink);line-height:1.45}',
        '.da-must-why{font-size:11.5px;color:var(--ink2);margin-top:4px;line-height:1.55}',
        '.da-must-ignore{font-size:11px;color:#a15a12;margin-top:4px}',
        '.da-must-src{display:flex;gap:5px;flex-wrap:wrap;margin-top:6px;align-items:center}',
        '.da-must-go{font-size:11px;color:var(--brand);font-weight:600;margin-left:auto}',
        '.da-kb-miss{margin:8px 0 12px;padding:12px 14px;border-radius:9px;border:1px solid #f0d9b5;background:#fff9f0}',
        '.da-kb-miss h5{margin:0 0 6px;font-size:12.5px;font-weight:700;color:#9a5b08}',
        '.da-kb-miss .miss-reason{font-size:11.5px;color:var(--ink2);line-height:1.55;margin:0 0 10px}',
        '.da-kb-miss .miss-sec{margin-top:8px}',
        '.da-kb-miss .miss-sec .lab{font-size:10.5px;font-weight:650;color:#9a5b08;margin-bottom:4px}',
        '.da-kb-miss ul{margin:0;padding-left:16px;font-size:11.5px;color:var(--ink);line-height:1.55}',
        '.da-kb-miss .sim-row{padding:7px 0;border-top:1px dashed #f0e0c8;font-size:11.5px;line-height:1.45}',
        '.da-kb-miss .sim-row:first-of-type{border-top:none;padding-top:0}',
        '.da-kb-miss .sim-row b{font-weight:650}',
        '.da-kb-miss .sim-meta{color:var(--ink3);font-size:10.5px;margin-top:2px}',
        'table.da-table{width:100%;border-collapse:collapse;font-size:12px}',
        '.da-table th{text-align:left;font-size:11px;color:var(--ink3);font-weight:600;padding:9px 10px;background:#f8f9fc;border-bottom:1px solid var(--line);white-space:nowrap}',
        '.da-table td{padding:10px;border-bottom:1px solid var(--line2);color:var(--ink2);vertical-align:middle}',
        '.da-table tr:last-child td{border-bottom:none}',
        '.da-table tbody tr{cursor:pointer;transition:.12s}',
        '.da-table tbody tr:hover{background:#f7f9fd}',
        '.da-table td b{color:var(--ink);font-weight:600}',
        '.da-bar-mini-wrap{display:inline-flex;align-items:center;gap:7px}',
        '.da-bar-mini{height:6px;background:#eef1f6;border-radius:4px;overflow:hidden;width:88px;display:inline-block}',
        '.da-bar-mini i{display:block;height:100%;border-radius:4px;background:var(--ok)}',
        '.da-bar-mini i.w{background:var(--warn)}.da-bar-mini i.a{background:var(--alert)}.da-bar-mini i.d{background:var(--down)}',
        '.da-bar-txt{font-size:12px;font-weight:600;color:var(--ink)}',
        '.da-profile{display:grid;grid-template-columns:132px 1fr;gap:18px;align-items:center}',
        '.da-ring-box{text-align:center}',
        '.da-ring-box svg{width:118px;height:118px;display:block;margin:0 auto}',
        '.da-ring-label{font-size:11px;color:var(--ink3);margin-top:-4px}',
        '.da-metric-grid{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin-top:14px}',
        '.da-metric{border:1px solid var(--line);border-radius:8px;padding:9px 11px;background:#fbfcfe}',
        '.da-metric .m-name{font-size:11px;color:var(--ink3)}',
        '.da-metric .m-val{font-size:15px;font-weight:700;margin-top:2px;font-variant-numeric:tabular-nums}',
        '.da-metric .m-val small{font-size:10.5px;font-weight:400;color:var(--ink3)}',
        '.da-rca-layout{display:grid;grid-template-columns:minmax(268px,300px) minmax(0,1fr);gap:18px;align-items:start;width:100%;min-width:0}',
        '.da-rca-layout>*{min-width:0}',
        '.da-rca-queue.da-panel{padding:14px 14px 12px;position:sticky;top:8px}',
        '.da-rca-main{min-width:0;overflow:visible}',
        '.da-rca-main>.da-panel{overflow:visible;max-width:100%;padding:16px 18px 14px}',
        '.da-rca-ticket{display:flex;flex-wrap:wrap;gap:8px 10px;align-items:center;margin:0 0 14px;padding:12px 14px;border-radius:12px;border:1px solid var(--line);background:linear-gradient(180deg,#fbfcfe,#fff)}',
        '.da-rca-ticket .tk-name{font-size:14px;font-weight:700;color:var(--ink);margin-right:4px}',
        '.da-rca-ticket .tk-meta{display:flex;flex-wrap:wrap;gap:6px;align-items:center}',
        '.da-rca-ticket .tk-desc{flex:1 1 100%;margin:2px 0 0;font-size:12px;line-height:1.55;color:var(--ink2);word-break:break-word}',
        '.da-rca-ticket .tk-desc.missing{color:#b42318}',
        '.da-rca-sec{margin-top:2px}',
        '.da-rca-sec-h{display:flex;align-items:center;justify-content:space-between;gap:8px;margin:0 0 10px}',
        '.da-rca-sec-h .ttl{font-size:12.5px;font-weight:700;color:var(--ink);display:flex;align-items:center;gap:7px}',
        '.da-rca-sec-h .ttl:before{content:"";width:3px;height:12px;border-radius:2px;background:var(--brand)}',
        '.da-rca-sec-h .hint{font-size:11px;color:var(--ink3)}',
        '.da-rca-summary{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:8px 14px;margin-bottom:14px;padding:12px 14px;border-radius:10px;border:1px solid var(--line);background:#fbfcfe}',
        '.da-rca-summary .s-item{min-width:0}',
        '.da-rca-summary .s-k{font-size:10.5px;color:var(--ink3);margin-bottom:2px}',
        '.da-rca-summary .s-v{font-size:12px;font-weight:600;color:var(--ink);word-break:break-word;line-height:1.4}',
        '.da-rca-summary .s-desc{grid-column:1/-1}',
        '.da-case-item{border:1px solid var(--line);border-radius:10px;padding:11px 12px;margin-bottom:8px;cursor:pointer;background:#fff;transition:.15s;border-left:3px solid transparent}',
        '.da-case-item:hover{border-color:#c9d8f5;background:#f8fbff}',
        '.da-case-item.on{border-color:var(--brand);border-left-color:var(--brand);background:linear-gradient(100deg,#f3f7ff,#fff);box-shadow:0 4px 14px rgba(21,84,209,.08)}',
        '.da-case-item .c-top{display:flex;justify-content:space-between;align-items:flex-start;gap:8px}',
        '.da-case-item .c-id{font-size:11px;color:var(--brand);font-weight:700;word-break:break-all;white-space:normal;line-height:1.35;flex:1;min-width:0}',
        '.da-case-item .c-name{font-size:12.5px;font-weight:650;margin-top:5px;word-break:break-word;color:var(--ink)}',
        '.da-case-item .c-code{font-size:10.5px;color:var(--ink3);margin-top:3px;word-break:break-all;line-height:1.4}',
        '.da-case-item .c-desc{font-size:11px;color:var(--ink3);margin-top:5px;word-break:break-word;white-space:pre-wrap;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}',
        '.da-case-item .c-desc.missing{color:#b42318;-webkit-line-clamp:3}',
        '.da-case-item.dim{opacity:.7}',
        '.da-desc-box{margin-top:8px;padding:10px 12px;border-radius:9px;background:#f8fafc;border:1px solid var(--line2);font-size:12px;line-height:1.6;color:var(--ink2);word-break:break-word;white-space:pre-wrap}',
        '.da-desc-box.missing{background:#fff5f5;border-color:#fecdca;color:#b42318}',
        '.da-pipeline{display:flex;align-items:stretch;gap:0;flex-wrap:wrap;background:linear-gradient(180deg,#f5f8ff,#fafbff);border:1px solid #e0eaff;border-radius:12px;padding:12px 12px;margin-bottom:12px;overflow:visible;width:100%;box-sizing:border-box}',
        '.da-step{display:flex;align-items:center;gap:7px;flex:1 1 120px;min-width:0;max-width:100%}',
        '.da-step-n{width:22px;height:22px;border-radius:50%;background:#e6ecf8;color:#8fa1c2;display:flex;align-items:center;justify-content:center;font-size:11px;font-weight:700;flex:none}',
        '.da-step-t{font-size:11.5px;color:var(--ink3);white-space:normal;line-height:1.3;min-width:0}',
        '.da-step:after{content:"";flex:1;height:1px;background:#dfe6f5;margin:0 8px;min-width:6px}',
        '.da-step:last-child:after{display:none}',
        '.da-step.done .da-step-n{background:var(--brand);color:#fff}',
        '.da-step.done .da-step-t{color:var(--brand);font-weight:600}',
        '.da-step.run .da-step-n{background:#fff;border:2px solid var(--brand);color:var(--brand);animation:da-pulse2 1s infinite}',
        '.da-think{margin:0 0 14px;padding:12px 14px;border-radius:12px;border:1px solid #e4ecff;background:linear-gradient(180deg,#f8faff,#fff);max-height:160px;overflow:auto}',
        '.da-think-title{font-size:11px;font-weight:700;color:var(--brand);margin-bottom:8px;display:flex;align-items:center;gap:6px}',
        '.da-think-title i{width:6px;height:6px;border-radius:50%;background:var(--brand);box-shadow:0 0 0 3px rgba(21,84,209,.18);animation:da-pulse2 1.2s infinite}',
        '.da-think-line{font-size:11.5px;color:var(--ink2);line-height:1.7;padding:2px 0 2px 12px;position:relative;opacity:0;animation:da-think-in .28s ease forwards}',
        '.da-think-line:before{content:"";position:absolute;left:0;top:10px;width:5px;height:5px;border-radius:50%;background:#9db7e8}',
        '.da-think-line.live{color:var(--brand);font-weight:600;opacity:1;animation:none}',
        '.da-think-line.live:before{background:var(--brand);box-shadow:0 0 0 3px rgba(21,84,209,.18)}',
        '@keyframes da-think-in{from{opacity:0;transform:translateY(4px)}to{opacity:1;transform:none}}',
        '.da-pager-bar{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:12px;padding-top:10px;border-top:1px dashed var(--line2);flex-wrap:wrap}',
        '.da-pager-bar .muted{font-size:11px;color:var(--ink3)}',
        '.da-reason{border:1px solid var(--line);border-radius:11px;padding:12px 13px;margin-bottom:10px;display:flex;gap:12px;align-items:flex-start;background:#fff;transition:border-color .15s,box-shadow .15s}',
        '.da-reason.top{background:linear-gradient(145deg,#f5f8ff 0%,#fff 55%);border-color:#b7cff8;box-shadow:0 4px 12px rgba(21,84,209,.06)}',
        '.da-r-rank{width:26px;height:26px;border-radius:8px;background:#eef2f8;color:var(--ink2);display:flex;align-items:center;justify-content:center;font-size:12px;font-weight:800;flex:none}',
        '.da-reason.top .da-r-rank{background:linear-gradient(135deg,#1554d1,#3d7aef);color:#fff}',
        '.da-r-title{font-size:13px;font-weight:650;display:flex;justify-content:space-between;gap:10px;min-width:0;line-height:1.45}',
        '.da-r-title>span:first-child{min-width:0;word-break:break-word}',
        '.da-r-pct{color:var(--brand);font-weight:800;flex:none;font-variant-numeric:tabular-nums}',
        '.da-r-desc{font-size:11.5px;color:var(--ink2);margin-top:5px;line-height:1.55;word-break:break-word}',
        '.da-r-bar{height:5px;background:#eef1f6;border-radius:3px;margin-top:9px;overflow:hidden}',
        '.da-r-bar i{display:block;height:100%;border-radius:3px;background:linear-gradient(90deg,#1554d1,#5b9bff)}',
        '.da-evidence{display:flex;gap:10px;padding:0;border:1px solid var(--line);border-radius:11px;background:#fff;margin:0;font-size:12px;color:var(--ink2);line-height:1.55;min-width:0}',
        '.da-evidence>div{min-width:0;flex:1;padding:10px 12px;word-break:break-word;overflow-wrap:anywhere}',
        '.da-evidence b{display:block;font-size:11.5px;font-weight:700;color:var(--ink);margin-bottom:3px}',
        '.da-ev-dot{width:4px;align-self:stretch;flex:none;border-radius:11px 0 0 11px;background:var(--brand);margin:0}',
        '.da-evidence.kb{flex-direction:column;align-items:stretch;gap:0;padding:12px 14px;background:#fff}',
        '.da-evidence.kb .ev-cap{padding:0;margin:0 0 8px;font-size:12px;font-weight:700;color:var(--ink)}',
        '.da-evidence.kb .da-desc-box{margin:0;max-height:260px;overflow:auto;border-radius:8px;padding:10px 12px;background:#f6f8fc;border:1px solid var(--line2)}',
        '.da-two-col{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:14px;width:100%;min-width:0}',
        '.da-two-col>*{min-width:0}',
        '.da-rca-col{display:flex;flex-direction:column;gap:2px;min-width:0}',
        '.da-rca-flow{display:flex;flex-direction:column;gap:14px;width:100%;min-width:0;margin-top:2px}',
        '.da-rca-block{border:1px solid var(--line);border-radius:12px;background:#fff;padding:14px 14px 12px;min-width:0}',
        '.da-rca-block .da-rca-sec-h{margin-bottom:12px}',
        '.da-rca-causes{display:flex;flex-direction:column;gap:8px}',
        '.da-rca-causes .da-reason{margin-bottom:0}',
        '.da-rca-block .da-info-box{margin-top:12px}',
        '.da-rca-block .da-kb-miss{margin:10px 0 0}',
        '.da-rca-verdict{border:1px solid #d7e4ff;border-radius:14px;background:linear-gradient(180deg,#f7faff 0%,#fff 48%);padding:0;overflow:hidden;min-width:0}',
        '.da-rca-verdict-head{display:flex;flex-wrap:wrap;align-items:center;gap:10px 12px;padding:14px 16px;border-bottom:1px solid #e4ecff;background:linear-gradient(100deg,#eef4ff,#f8fbff)}',
        '.da-rca-verdict-head .vh-ai{width:28px;height:28px;border-radius:8px;background:linear-gradient(135deg,#1554d1,#0e8fa8);color:#fff;display:flex;align-items:center;justify-content:center;font-size:10px;font-weight:800;flex:none}',
        '.da-rca-verdict-head .vh-title{font-size:13px;font-weight:750;color:var(--brand);margin-right:4px}',
        '.da-rca-verdict-head .ai-stats{display:flex;flex-wrap:wrap;gap:6px;margin:0}',
        '.da-rca-verdict-body{padding:14px 16px 14px}',
        '.da-rca-verdict-body .da-rca-sec-h{margin-bottom:10px}',
        '.da-rca-verdict-body .da-info-box.ok{margin-top:12px}',
        '.da-rca-ev-grid{display:grid;grid-template-columns:minmax(0,1.15fr) minmax(0,.85fr);gap:12px;align-items:start;width:100%;min-width:0}',
        '.da-rca-ev-grid.solo{grid-template-columns:1fr}',
        '.da-rca-sim-stack{display:flex;flex-direction:column;gap:8px;min-width:0}',
        '.da-rca-sim-stack .da-evidence{background:#fbfcfe}',
        '.da-pipe-done{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:8px 12px;margin-bottom:12px;border-radius:10px;background:#f3f7ff;border:1px solid #dbe7ff;font-size:11.5px;color:var(--brand);font-weight:600}',
        '.da-pipe-done span{color:var(--ink3);font-weight:500}',
        '.da-ai-run{margin:0 0 14px;padding:14px 16px 12px;border-radius:14px;border:1px solid #c9dbff;background:linear-gradient(145deg,#eef4ff 0%,#f8fbff 42%,#fff 100%);box-shadow:0 8px 24px rgba(21,84,209,.1);position:relative;overflow:hidden}',
        '.da-ai-run:before{content:"";position:absolute;inset:0;background:linear-gradient(110deg,transparent 30%,rgba(255,255,255,.55) 48%,transparent 66%);transform:translateX(-120%);animation:da-ai-shimmer 1.8s ease-in-out infinite;pointer-events:none}',
        '@keyframes da-ai-shimmer{to{transform:translateX(120%)}}',
        '.da-ai-run-head{display:flex;align-items:center;gap:12px;margin-bottom:12px;position:relative;z-index:1}',
        '.da-ai-orb{width:42px;height:42px;border-radius:12px;background:linear-gradient(135deg,#1554d1,#0e8fa8);color:#fff;display:flex;align-items:center;justify-content:center;font-size:12px;font-weight:800;flex:none;position:relative;box-shadow:0 0 0 0 rgba(21,84,209,.35);animation:da-ai-pulse 1.4s ease-out infinite}',
        '.da-ai-orb:after{content:"";position:absolute;inset:-4px;border-radius:14px;border:2px solid rgba(21,84,209,.25);animation:da-ai-ring 1.4s ease-out infinite}',
        '@keyframes da-ai-pulse{0%{box-shadow:0 0 0 0 rgba(21,84,209,.4)}70%{box-shadow:0 0 0 12px rgba(21,84,209,0)}100%{box-shadow:0 0 0 0 rgba(21,84,209,0)}}',
        '@keyframes da-ai-ring{0%{opacity:1;transform:scale(.92)}100%{opacity:0;transform:scale(1.18)}}',
        '.da-ai-run-title{font-size:14px;font-weight:750;color:var(--brand);margin:0}',
        '.da-ai-run-sub{font-size:12px;color:var(--ink2);margin:3px 0 0;line-height:1.45}',
        '.da-ai-run .da-pipeline{margin-bottom:10px;background:rgba(255,255,255,.72);position:relative;z-index:1}',
        '.da-ai-run .da-think{margin:0;max-height:200px;border-color:#cfe0ff;background:rgba(255,255,255,.88);position:relative;z-index:1}',
        '.da-ai-run .da-think-title{font-size:12px}',
        '.da-ai-run .da-think-line{font-size:12px;color:var(--ink);opacity:1}',
        '.da-ai-run .da-think-line.live{color:var(--brand);font-weight:600}',
        '.da-think.done{margin:0 0 14px;max-height:140px;border-color:#e4ecff;background:#f8faff}',
        '.da-think.done .da-think-title{color:var(--ink2)}',
        '.da-skel{display:flex;flex-direction:column;gap:10px;margin:0 0 14px}',
        '.da-skel-line{height:12px;border-radius:6px;background:linear-gradient(90deg,#eef1f6 20%,#f7f9fc 40%,#eef1f6 60%);background-size:200% 100%;animation:da-skel 1.2s linear infinite}',
        '.da-skel-line.lg{height:56px;border-radius:10px}',
        '.da-skel-line.md{width:72%}',
        '.da-skel-line.sm{width:48%}',
        '@keyframes da-skel{0%{background-position:100% 0}100%{background-position:-100% 0}}',
        '.da-ai-banner{min-width:0;border-radius:12px;padding:14px 16px;margin-bottom:14px;box-shadow:0 2px 10px rgba(21,84,209,.05)}',
        '.da-ai-banner h4,.da-ai-banner p{word-break:break-word;overflow-wrap:anywhere}',
        '.da-ai-banner .ai-stats,.da-rca-verdict-head .ai-stats{display:flex;flex-wrap:wrap;gap:6px}',
        '.da-ai-banner .ai-stats{margin-top:8px}',
        '.ai-stat{font-size:11px;padding:2px 8px;border-radius:999px;background:rgba(21,84,209,.08);color:var(--brand);font-weight:600}',
        '.ai-stat.miss{background:#fff5e8;color:#a15a12}',
        '.da-adopt-bar{display:flex;gap:12px;flex-wrap:wrap;align-items:center;margin-top:14px;padding:12px 14px;border-radius:12px;border:1px solid var(--line);background:#f8fafc}',
        '.da-adopt-bar .da-muted{margin-left:0;flex:1;min-width:180px;line-height:1.45}',
        '.da-info-box{border:1px solid var(--line);border-radius:9px;padding:12px 14px;background:#fbfcfe}',
        '.da-info-box h5{margin:0 0 8px;font-size:12px;font-weight:700}',
        '.da-info-box p{margin:0;font-size:11.5px;color:var(--ink2);line-height:1.7}',
        '.da-info-box.ok{background:#f3f9f5;border-color:#d5ecdd}',
        '.da-info-box.ok h5{color:#0d8a44}',
        '.da-info-box.ok b{color:#0d8a44}',
        '.da-info-box.ok li:before{color:#0d8a44}',
        '.da-info-box ul{list-style:none;font-size:11.5px;color:var(--ink2);line-height:1.9;margin:0;padding:0}',
        '.da-info-box li:before{content:"·";color:var(--brand);font-weight:700;margin-right:6px}',
        '.da-kv-row{display:flex;justify-content:space-between;align-items:flex-start;font-size:11.8px;padding:6px 0;border-bottom:1px dashed var(--line2);gap:12px}',
        '.da-kv-row:last-child{border-bottom:none}',
        '.da-kv-row>span:first-child{color:var(--ink3);flex:0 0 72px;line-height:1.45}',
        '.da-kv-row b,.da-kv-row .da-kv-val{color:var(--ink);font-weight:700;font-variant-numeric:tabular-nums;flex:1;min-width:0;text-align:right;line-height:1.45;word-break:break-word;overflow-wrap:anywhere;white-space:normal}',
        '.da-kv-row.stack{flex-direction:column;align-items:stretch;gap:4px}',
        '.da-kv-row.stack>span:first-child{flex:none}',
        '.da-kv-row.stack .da-kv-val{text-align:left;font-weight:600}',
        '.da-ev-card{border:1px solid var(--line);border-radius:9px;padding:10px 12px;background:#fbfcfe;margin-top:8px}',
        '.da-ev-card .ev-h{font-size:11px;font-weight:700;color:var(--ink3);margin-bottom:8px}',
        '.da-ev-card .da-kv-row{padding:5px 0}',
        '.da-ev-card .da-kv-row>span:first-child{flex-basis:64px}',
        '.da-pdm-sheet{display:flex;flex-direction:column;gap:12px;margin-top:2px}',
        '.da-pdm-metrics{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px}',
        '.da-pdm-metric{background:#f8fafc;border:1px solid var(--line2);border-radius:10px;padding:10px 8px 9px;text-align:center;min-width:0}',
        '.da-pdm-metric .k{font-size:10.5px;color:var(--ink3);line-height:1.2}',
        '.da-pdm-metric .v{font-size:12.5px;font-weight:700;color:var(--ink);margin-top:5px;line-height:1.35;word-break:break-word}',
        '.da-pdm-metric .v.hi{color:var(--down)}',
        '.da-pdm-metric .v.mid{color:#c6511c}',
        '.da-pdm-block{border:1px solid var(--line);border-radius:10px;padding:12px 14px;background:#fff}',
        '.da-pdm-block .lbl{font-size:11px;font-weight:700;color:var(--ink3);margin:0 0 6px;letter-spacing:.02em}',
        '.da-pdm-block .body{font-size:12.5px;color:var(--ink);line-height:1.65;margin:0;font-weight:600;word-break:break-word}',
        '.da-pdm-block.action{background:linear-gradient(145deg,#f3f7ff 0%,#fff 70%);border-color:#d7e4ff}',
        '.da-pdm-block.action .lbl{color:var(--brand)}',
        '.da-pdm-block.action .body{font-weight:650}',
        '.da-pdm-ev-note{font-size:11px;color:var(--ink3);margin:0 0 2px;line-height:1.45}',
        '.da-pdm-ev-list{display:flex;flex-direction:column;gap:8px}',
        '.da-pdm-ev{display:flex;gap:10px;align-items:flex-start;padding:11px 12px;border:1px solid var(--line);border-radius:10px;background:#fbfcfe}',
        '.da-pdm-ev .ic{flex:none;min-width:40px;height:22px;padding:0 6px;border-radius:6px;background:var(--brand-soft);color:var(--brand);font-size:10px;font-weight:700;display:flex;align-items:center;justify-content:center;letter-spacing:.02em}',
        '.da-pdm-ev .ic.stop{background:#fff0e7;color:#c6511c}',
        '.da-pdm-ev .ic.monitor{background:#e8f7ee;color:#0d8a44}',
        '.da-pdm-ev .ic.repair_history{background:#fff0e7;color:#c6511c}',
        '.da-pdm-ev .ic.maintain{background:#e8f7ee;color:#0d8a44}',
        '.da-pdm-ev .ic.inspect{background:#e8f4fc;color:#0e6e8f}',
        '.da-pdm-ev .bd{flex:1;min-width:0}',
        '.da-pdm-ev .t{font-size:12px;font-weight:700;color:var(--ink);line-height:1.35}',
        '.da-pdm-ev .s{font-size:11.5px;color:var(--ink2);margin-top:3px;line-height:1.55;word-break:break-word}',
        '.da-pdm-sec-h{display:flex;align-items:center;gap:8px;margin:2px 0 2px}',
        '.da-pdm-sec-h .bar{width:3px;height:12px;border-radius:2px;background:var(--brand);flex:none}',
        '.da-pdm-sec-h .tt{font-size:12.5px;font-weight:700;color:var(--ink)}',
        '.da-pdm-sec-h .sub{font-size:11px;color:var(--ink3);margin-left:auto}',
        '.da-bad-list{display:flex;flex-direction:column;gap:6px;margin-top:4px}',
        '.da-bad-row{display:flex;align-items:flex-start;gap:10px;padding:8px 10px;border:1px solid var(--line);border-radius:9px;background:#fff;cursor:pointer;text-align:left;font:inherit;color:inherit;width:100%}',
        '.da-bad-row:hover{border-color:#c5d5f5;background:#f8fbff}',
        '.da-bad-row .rk{flex:none;width:22px;height:22px;border-radius:6px;background:#fff0e7;color:#c6511c;font-size:11px;font-weight:700;display:flex;align-items:center;justify-content:center}',
        '.da-bad-row .bd{flex:1;min-width:0}',
        '.da-bad-row .bn{font-size:12.5px;font-weight:700;color:var(--ink)}',
        '.da-bad-row .bm{font-size:11px;color:var(--ink2);margin-top:2px;line-height:1.45;word-break:break-word}',
        '.da-bad-row .bt{flex:none;font-size:10.5px;color:var(--ink3)}',
        '.da-risk-map{display:grid;grid-template-columns:minmax(200px,.85fr) minmax(0,1.15fr);gap:14px;align-items:stretch;margin-top:4px}',
        '.da-risk-map .chart-col{min-width:0;display:flex;flex-direction:column;justify-content:center}',
        '.da-risk-map .side-col{min-width:0;display:flex;flex-direction:column;gap:10px}',
        '.da-risk-insight{border:1px solid #f0d9c8;background:linear-gradient(135deg,#fff8f3,#fff);border-radius:10px;padding:12px 14px}',
        '.da-risk-insight .ri-k{font-size:11px;font-weight:700;color:#c6511c;letter-spacing:.02em;margin:0 0 6px}',
        '.da-risk-insight .ri-t{font-size:13px;font-weight:700;color:var(--ink);line-height:1.45;margin:0 0 6px}',
        '.da-risk-insight .ri-b{font-size:12px;color:var(--ink2);line-height:1.6;margin:0}',
        '.da-risk-insight .ri-b b{color:var(--ink)}',
        '.da-filter-chip{appearance:none;border:1px solid var(--line);background:#fff;border-radius:999px;padding:4px 10px;font:inherit;font-size:11.5px;color:var(--ink2);cursor:pointer}',
        '.da-filter-chip.on{border-color:var(--brand);background:var(--brand-soft);color:var(--brand);font-weight:600}',
        '.da-pdm-views{display:flex;gap:6px;flex-wrap:wrap;margin:0 0 14px}',
        '.da-pdm-view{appearance:none;border:1px solid var(--line);background:#fff;border-radius:10px;padding:10px 14px;font:inherit;cursor:pointer;text-align:left;min-width:140px;color:var(--ink);transition:.12s}',
        '.da-pdm-view:hover{border-color:#c5d5f5;background:#f8fbff}',
        '.da-pdm-view.on{border-color:var(--brand);background:var(--brand-soft);box-shadow:0 0 0 2px rgba(21,84,209,.1)}',
        '.da-pdm-view .v1{font-size:13px;font-weight:700}',
        '.da-pdm-view.on .v1{color:var(--brand)}',
        '.da-pdm-view .v2{font-size:11px;color:var(--ink3);margin-top:3px;line-height:1.4}',
        '.da-pdm-hint{font-size:12px;color:var(--ink2);margin:0 0 12px;line-height:1.55;padding:8px 12px;background:#f7f9fc;border-radius:8px;border:1px solid var(--line2)}',
        '.da-pdm-hint b{color:var(--ink)}',
        '.da-pdm-loop-bar{margin-bottom:14px}',
        '.da-pdm-loop-bar .da-kpi{padding:12px 14px}',
        '.da-pdm-loop-bar .da-kpi-label{font-size:11px}',
        '.da-pdm-loop-bar .da-kpi-val{font-size:22px}',
        '.da-pdm-loop-bar .da-kpi-delta{color:var(--ink3)}',
        '@media(max-width:900px){.da-risk-map{grid-template-columns:1fr}}',
        '.da-kv-click{cursor:pointer;border-radius:6px;margin:0 -6px;padding-left:6px;padding-right:6px}',
        '.da-kv-click:hover{background:#f3f6fc}',
        '.da-grid-2>.da-panel{display:flex;flex-direction:column;min-height:0}',
        '.da-insight-stack{display:flex;flex-direction:column;gap:10px;flex:1}',
        '.da-insight-stack .da-ai-banner{margin-bottom:0}',
        '.da-stat-row{display:flex;gap:28px;flex-wrap:wrap;align-items:flex-start}',
        '.da-stat{min-width:72px}',
        '.da-stat .s-v{font-size:28px;font-weight:700;font-variant-numeric:tabular-nums;letter-spacing:-.5px;line-height:1.15}',
        '.da-stat .s-l{font-size:12px;color:var(--ink3);margin-top:4px}',
        '.da-tag.maintain{background:#e8f7ee;color:#0d8a44}',
        '.da-tag.inspect{background:#e8f4fc;color:#0e6e8f}',
        '.da-tag.repair_risk{background:#fff0e7;color:#c6511c}',
        '.da-pdm-filters{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:12px}',
        '.da-pdm-row.on{background:#f0f5ff}',
        '.da-conf{font-variant-numeric:tabular-nums;font-size:11px;color:var(--ink3)}',
        '.da-stat.click{cursor:pointer;border-radius:8px;padding:4px 8px;margin:-4px -8px;transition:.12s}',
        '.da-stat.click:hover{background:#f3f6fc}',
        '.da-stat.click.on{background:var(--brand-soft)}',
        '.da-weekstrip{display:grid;grid-template-columns:repeat(8,minmax(88px,1fr));gap:8px;margin-bottom:14px;overflow-x:auto}',
        '.da-weekchip{border:1px solid var(--line);border-radius:10px;background:#fff;padding:10px 8px;cursor:pointer;text-align:left;transition:.15s;font:inherit;color:inherit}',
        '.da-weekchip:hover{border-color:#c5d5f5;background:#f8fbff}',
        '.da-weekchip.on{border-color:var(--brand);background:var(--brand-soft);box-shadow:0 0 0 2px rgba(21,84,209,.1)}',
        '.da-weekchip .d1{font-size:13px;font-weight:700;color:var(--ink)}',
        '.da-weekchip.on .d1{color:var(--brand)}',
        '.da-weekchip .d2{font-size:11px;color:var(--ink3);margin-top:2px}',
        '.da-weekchip .d3{font-size:18px;font-weight:700;margin-top:6px;font-variant-numeric:tabular-nums;letter-spacing:-.3px}',
        '.da-weekchip .d3 small{font-size:11px;font-weight:500;color:var(--ink3);margin-left:3px}',
        '.da-weekchip .d4{font-size:10.5px;color:var(--ink2);margin-top:4px;line-height:1.45}',
        '.da-weekchip .hi{color:var(--down);font-weight:700}',
        '.da-scroll-x{overflow-x:auto}',
        '@media(max-width:1100px){.da-weekstrip{grid-template-columns:repeat(4,minmax(0,1fr))}}',
        '@media(max-width:720px){.da-weekstrip{grid-template-columns:repeat(2,minmax(0,1fr))}}',
        '.da-hr{height:1px;background:var(--line);margin:14px 0}',
        '.da-muted{color:var(--ink3);font-size:12px}',
        '.da-foot-note{font-size:11px;color:var(--ink3);text-align:center;padding:8px 0 0}',
        '.da-loading-only{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;min-height:280px;color:var(--ink2)}',
        '.da-empty{color:var(--ink3);padding:28px;text-align:center}',
        '.da-spin{width:16px;height:16px;border:2px solid #d1d5db;border-top-color:#111827;border-radius:50%;animation:da-spin .7s linear infinite;margin:24px auto}',
        '.da-pager{display:flex;align-items:center;justify-content:center;gap:10px;margin-top:14px;flex-wrap:wrap}',
        '.da-toast{position:fixed;top:16px;left:50%;transform:translateX(-50%);z-index:2147483000;padding:8px 14px;border-radius:8px;background:#111827;color:#fff}',
        '.da-toast.ok{background:#166534}.da-toast.err{background:#991b1b}',
        '.da-launcher{display:inline-flex;align-items:center;gap:8px;border:0;background:transparent;color:inherit;cursor:pointer;padding:6px 8px;border-radius:12px;font:inherit;font-weight:600}',
        '.da-launcher.wide{width:100%;justify-content:flex-start;padding:8px 10px}',
        '.da-launcher:hover{background:rgba(127,127,127,.12)}',
        '.da-toolbar{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px;align-items:center}',
        '.da-input,.da-select{height:34px;border:1px solid var(--line);border-radius:7px;padding:0 10px;font:inherit;background:#fff;color:var(--ink2)}',
        '.da-kv{display:grid;grid-template-columns:120px 1fr;gap:6px 10px;font-size:12px}',
        '.da-md{white-space:pre-wrap;font-family:ui-monospace,Consolas,monospace;font-size:12px;line-height:1.55;max-height:420px;overflow:auto;background:#f9fafb;border-radius:12px;padding:12px;border:1px solid var(--line)}',
        '@media(max-width:1250px){.da-kpi-grid{grid-template-columns:repeat(3,1fr)}.da-grid-2{grid-template-columns:1fr}.da-rca-layout{grid-template-columns:minmax(240px,280px) minmax(0,1fr)}.da-two-col{grid-template-columns:1fr}.da-rca-ev-grid{grid-template-columns:1fr}}',
        '@media(max-width:900px){.da-rca-layout{grid-template-columns:1fr}.da-pipeline .da-step:after{display:none}.da-rca-queue.da-panel{position:static}}',
        '@media(max-width:720px){.da-kpi-grid{grid-template-columns:repeat(2,1fr)}.da-metric-grid{grid-template-columns:1fr 1fr}.da-two-col{grid-template-columns:1fr}.da-rca-layout{grid-template-columns:1fr}.da-rca-ev-grid{grid-template-columns:1fr}}',
        '.da-ask-form{display:flex;gap:8px;align-items:center;margin-bottom:10px}',
        '.da-ask-input{flex:1;min-width:0;height:36px}',
        '.da-ask-chips{display:flex;flex-wrap:wrap;gap:7px;margin-bottom:4px}',
        '.da-ask-chip{border:1px solid var(--line);background:#fff;border-radius:999px;padding:5px 11px;font:inherit;font-size:11.5px;color:var(--ink2);cursor:pointer;transition:.15s}',
        '.da-ask-chip:hover{border-color:var(--brand);color:var(--brand);background:var(--brand-soft)}',
        '.da-ask-chip:disabled{opacity:.5;cursor:not-allowed}',
        '.da-ask-tip{font-size:11.5px;color:#9a5b08;background:#fff9f0;border:1px solid #f0d9b5;border-radius:8px;padding:8px 11px;margin-bottom:10px;line-height:1.5}',
        '.da-ask-understood{font-size:13px;font-weight:600;color:var(--ink);line-height:1.5;margin-bottom:4px}',
        '.da-ask-conclusion{font-size:14px;font-weight:700;color:var(--brand);line-height:1.55;margin-bottom:6px}',
        '.da-ask-meta{display:flex;flex-wrap:wrap;gap:6px 14px;font-size:11.5px;color:var(--ink3);margin-bottom:12px}',
        '.da-ask-kpi-box{padding:14px 16px;border:1px solid var(--line2);border-radius:10px;background:linear-gradient(135deg,#f8fafc,#fff);margin-bottom:12px}',
        '.da-ask-kpi-val{font-size:30px;font-weight:800;letter-spacing:-.6px;font-variant-numeric:tabular-nums;color:var(--ink);line-height:1.25;margin-top:2px}',
        '.da-ask-kpi-val small{font-size:13px;font-weight:600;color:var(--ink2);margin-left:4px}',
        'div.da-ask-chart{height:250px;min-height:210px}',
        'div.da-ask-chart.tall{height:340px;min-height:320px}',
        'div.da-ask-chart.xtall{height:460px;min-height:440px}',
        '.da-ask-chart-note{font-size:11px;color:var(--ink3);margin:-6px 0 10px;line-height:1.45}',
        '.da-ask-table-wrap{overflow-x:auto;border:1px solid var(--line);border-radius:9px;margin-bottom:12px}',
        'table.da-ask-table tbody tr{cursor:default}',
        '.da-ask-link{border:0;background:none;padding:0;font:inherit;font-size:12px;color:var(--brand);font-weight:600;cursor:pointer;text-decoration:underline}',
        '.da-ask-link:hover{color:#0f45b0}',
        '.da-ask-details{border-top:1px dashed var(--line);padding:8px 0;font-size:12px;color:var(--ink2);line-height:1.6}',
        '.da-ask-details summary{cursor:pointer;font-weight:600;color:var(--ink2);outline:none;user-select:none}',
        '.da-ask-details .da-ask-calibre{margin:6px 0 0;color:var(--ink2);line-height:1.65}',
        '.da-ask-endpoints{margin-top:5px;font-size:11px;color:var(--ink3);word-break:break-all}',
        '.da-ask-list{margin:6px 0 0;padding-left:16px;line-height:1.6}',
        '.da-ask-list li{margin-bottom:3px}',
        '.da-ask-gap-list{margin:6px 0 0;padding-left:16px;line-height:1.6;color:#a15a12}',
        '.da-ask-followups{display:flex;flex-wrap:wrap;gap:7px;align-items:center;margin-top:10px}',
        '.da-ask-follow-label{font-size:11.5px;color:var(--ink3)}',
        '.da-ask-clarify-q{font-size:13px;font-weight:600;color:var(--ink);margin:8px 0 10px;line-height:1.55}',
        '.da-ask-clarify-opts{display:flex;flex-wrap:wrap;gap:8px}',
        '.da-ask-opt{border:1px solid #c9d8f5;background:var(--brand-soft);color:var(--brand);border-radius:8px;padding:8px 13px;font:inherit;font-size:12.5px;font-weight:600;cursor:pointer;transition:.15s;text-align:left}',
        '.da-ask-opt:hover{border-color:var(--brand);background:#ddeaff}',
        '.da-ask-opt:disabled{opacity:.5;cursor:not-allowed}',
        '.da-ask-err-line{display:flex;align-items:flex-start;gap:8px;font-size:12.5px;color:var(--ink);line-height:1.55;margin-top:8px}',
        '.da-ask-hint{font-size:12px;color:var(--ink2);margin:8px 0 0;line-height:1.55}',
      ].join('\n')
      document.head.appendChild(s)
    }

    function DeviceIcon(props) {
      var s = (props && props.size) || 18
      return h(
        'svg',
        { width: s, height: s, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true },
        h('rect', {
          x: 3,
          y: 6,
          width: 18,
          height: 12,
          rx: 2,
          stroke: 'currentColor',
          strokeWidth: 1.8,
        }),
        h('path', {
          d: 'M7 10h4M7 14h2M14 10h3M14 14h3',
          stroke: 'currentColor',
          strokeWidth: 1.8,
          strokeLinecap: 'round',
        }),
        h('circle', { cx: 12, cy: 4, r: 1.2, fill: 'currentColor' }),
      )
    }

    var echartsLoad = null
    function ensureEcharts() {
      if (typeof window !== 'undefined' && window.echarts) {
        return Promise.resolve(window.echarts)
      }
      if (echartsLoad) return echartsLoad
      echartsLoad = new Promise(function (resolve, reject) {
        var existing = document.querySelector('script[data-da-echarts="1"]')
        if (existing && window.echarts) {
          resolve(window.echarts)
          return
        }
        var s = document.createElement('script')
        s.src = apiBase() + '/vendor/echarts.min.js'
        s.async = true
        s.setAttribute('data-da-echarts', '1')
        s.onload = function () {
          if (window.echarts) resolve(window.echarts)
          else reject(new Error('ECharts 加载失败'))
        }
        s.onerror = function () {
          reject(new Error('无法加载 ECharts（本机 ' + port() + '）'))
        }
        document.head.appendChild(s)
      })
      return echartsLoad
    }

    function EChartBox(props) {
      var hostRef = useRef(null)
      var chartRef = useRef(null)
      var errState = useState('')
      var err = errState[0]
      var setErr = errState[1]
      var option = props.option
      var optionKey = props.optionKey || ''
      var heightClass =
        (props.className && String(props.className)) ||
        (props.sm ? 'da-echart sm' : 'da-echart')
      var resizeToken = props.resizeToken

      useEffect(
        function () {
          var disposed = false
          var timers = []
          var onResize = function () {
            if (chartRef.current) chartRef.current.resize()
          }
          ensureEcharts()
            .then(function (echarts) {
              if (disposed || !hostRef.current) return
              setErr('')
              if (!chartRef.current) {
                chartRef.current = echarts.init(hostRef.current, null, { renderer: 'canvas' })
              }
              if (option) chartRef.current.setOption(option, true)
              onResize()
              // 抽屉滑入后宽度才稳定，补几次 resize，避免空白画布
              ;[80, 280, 520].forEach(function (ms) {
                timers.push(
                  setTimeout(function () {
                    if (!disposed) onResize()
                  }, ms),
                )
              })
              window.addEventListener('resize', onResize)
            })
            .catch(function (e) {
              if (!disposed) setErr(String(e.message || e))
            })
          return function () {
            disposed = true
            timers.forEach(function (t) {
              clearTimeout(t)
            })
            window.removeEventListener('resize', onResize)
          }
        },
        [optionKey, resizeToken],
      )

      useEffect(function () {
        return function () {
          if (chartRef.current) {
            chartRef.current.dispose()
            chartRef.current = null
          }
        }
      }, [])

      if (err) return h('div', { className: 'da-empty' }, err)
      return h('div', { className: heightClass, ref: hostRef })
    }

    function TrendLineChart(props) {
      var series = props.series || null
      if (!series || !series.points || series.points.length < 2) {
        return h('div', { className: 'da-empty' }, '暂无趋势')
      }
      var isRunState = series.metric === 'run_state'
      var pts = series.points
      var labels = pts.map(function (p, i) {
        var t = String(p.t || '')
        if (t.length >= 16) return t.slice(5, 16).replace('T', ' ')
        if (t.length >= 10) return t.slice(5)
        return t || String(i + 1)
      })
      var vals = pts.map(function (p) {
        return Number(p.v)
      })
      var markLineData = []
      if (!isRunState && series.thresholdHigh != null) {
        markLineData.push({
          yAxis: series.thresholdHigh,
          name: '上限',
          lineStyle: { color: '#dc2626', type: 'dashed', width: 1 },
          label: { formatter: '上限', color: '#dc2626', fontSize: 10 },
        })
      }
      if (!isRunState && series.thresholdLow != null) {
        markLineData.push({
          yAxis: series.thresholdLow,
          name: '下限',
          lineStyle: { color: '#d97706', type: 'dashed', width: 1 },
          label: { formatter: '下限', color: '#d97706', fontSize: 10 },
        })
      }
      var option = {
        animationDuration: 450,
        grid: { left: isRunState ? 52 : 42, right: 12, top: 24, bottom: 28 },
        tooltip: {
          trigger: 'axis',
          backgroundColor: '#fff',
          borderColor: '#eceff3',
          textStyle: { color: '#111827', fontSize: 12 },
          valueFormatter: function (v) {
            if (isRunState) return runStateText(v)
            return v + (series.unit || '')
          },
        },
        xAxis: {
          type: 'category',
          data: labels,
          boundaryGap: false,
          axisLine: { lineStyle: { color: '#e5e7eb' } },
          axisTick: { show: false },
          axisLabel: { color: '#9ca3af', fontSize: 10, hideOverlap: true },
        },
        yAxis: isRunState
          ? {
              type: 'value',
              min: 0,
              max: 1,
              interval: 0.5,
              scale: false,
              splitLine: { lineStyle: { color: '#f3f4f6' } },
              axisLabel: {
                color: '#9ca3af',
                fontSize: 10,
                formatter: function (v) {
                  if (v >= 0.75) return '工作'
                  if (v <= 0.25) return '停机'
                  return '其它'
                },
              },
            }
          : {
              type: 'value',
              scale: true,
              splitLine: { lineStyle: { color: '#f3f4f6' } },
              axisLabel: {
                color: '#9ca3af',
                fontSize: 10,
                formatter: function (v) {
                  return v + (series.unit === '%' ? '%' : '')
                },
              },
            },
        series: [
          {
            type: 'line',
            name: isRunState ? '运行轨迹' : series.label || '测点',
            data: vals,
            smooth: !isRunState,
            step: isRunState ? 'end' : false,
            showSymbol: vals.length <= 12 || isRunState,
            symbolSize: 6,
            lineStyle: { width: 2.3, color: '#1554d1' },
            itemStyle: { color: '#1554d1' },
            areaStyle: isRunState
              ? undefined
              : {
                  color: {
                    type: 'linear',
                    x: 0,
                    y: 0,
                    x2: 0,
                    y2: 1,
                    colorStops: [
                      { offset: 0, color: 'rgba(21,84,209,0.20)' },
                      { offset: 1, color: 'rgba(21,84,209,0.01)' },
                    ],
                  },
                },
            markLine:
              markLineData.length > 0
                ? { symbol: 'none', data: markLineData, animation: false }
                : undefined,
          },
        ],
      }
      var key =
        series.metric +
        '|' +
        vals.join(',') +
        '|' +
        (series.thresholdHigh != null ? series.thresholdHigh : '') +
        '|' +
        (series.thresholdLow != null ? series.thresholdLow : '')
      return h(EChartBox, {
        option: option,
        optionKey: key,
        className: props.className,
        resizeToken: props.resizeToken,
        sm: props.sm,
      })
    }

    /** 今日 0–23 时状态色带：可左右滑动；柱内按运行/停机/待机/报警/离线占比堆叠 */
    function HourlyStatusChart(props) {
      var raw = (props.hourly || []).slice()
      var byH = {}
      raw.forEach(function (b) {
        byH[b.hour] = b
      })
      var hours = []
      for (var hi = 0; hi < 24; hi++) {
        hours.push(
          byH[hi] || {
            hour: hi,
            label: String(hi).padStart(2, '0') + '时',
            kind: 'unknown',
            kindLabel: '无数据',
            secs: { work: 0, stop: 0, idle: 0, alarm: 0, offline: 0, unknown: 0 },
          },
        )
      }
      var hasData = hours.some(function (b) {
        var s = b.secs || {}
        return (
          Number(s.work || 0) +
            Number(s.stop || 0) +
            Number(s.idle || 0) +
            Number(s.alarm || 0) +
            Number(s.offline || 0) >
          0
        )
      })
      var tipState = useState(null)
      var tip = tipState[0]
      var setTip = tipState[1]
      var scrollRef = useRef(null)
      var colors = {
        work: '#12a150',
        stop: '#d92d20',
        idle: '#e5a11a',
        alarm: '#ee6c33',
        offline: '#667085',
        unknown: '#c0c6d0',
      }
      var legend = [
        ['work', '运行中'],
        ['stop', '停机'],
        ['idle', '待机'],
        ['alarm', '报警'],
        ['offline', '离线'],
      ]
      /** 上海时区当前小时 0–23，侧栏打开时滚到可见 */
      function shanghaiHourNow() {
        try {
          var parts = new Intl.DateTimeFormat('en-GB', {
            timeZone: 'Asia/Shanghai',
            hour: '2-digit',
            hour12: false,
          }).formatToParts(new Date())
          var hp = parts.find(function (p) {
            return p.type === 'hour'
          })
          var n = Number(hp && hp.value)
          return Number.isFinite(n) ? Math.min(23, Math.max(0, n)) : new Date().getHours()
        } catch (e) {
          return new Date().getHours()
        }
      }
      useEffect(
        function () {
          if (!hasData) return
          var hour = shanghaiHourNow()
          var apply = function () {
            var el = scrollRef.current
            if (!el || !el.clientWidth) return false
            // 只改本容器 scrollLeft，禁止 scrollIntoView（会带动主界面横移闪烁）
            var col = el.querySelector('[data-hour="' + hour + '"]')
            var colW = 34
            var left = hour * colW - el.clientWidth / 2 + colW / 2
            if (col) {
              left = col.offsetLeft - el.clientWidth / 2 + col.offsetWidth / 2
            }
            el.scrollLeft = Math.max(0, left)
            return true
          }
          var t = setTimeout(apply, 0)
          var t2 = setTimeout(apply, 80)
          var t3 = setTimeout(apply, 200)
          return function () {
            clearTimeout(t)
            clearTimeout(t2)
            clearTimeout(t3)
          }
        },
        [hasData, props.deviceId, props.scrollToken],
      )
      if (!hasData) {
        return h('div', { className: 'da-hour-chart' }, [
          h(
            'div',
            { className: 'da-hour-empty' },
            props.emptyText ||
              '今日暂无按小时的运行记录。有联机采样的设备打开后会从 MES 汇总；无数据不编造。',
          ),
        ])
      }
      /** 时长文案：有秒绝不显示「0 分」（避免不足 1 分钟被 round 掉） */
      function fmtDur(sec) {
        var n = Number(sec || 0)
        if (!(n > 0)) return '0 分'
        if (n < 60) return '不足 1 分（' + Math.round(n) + ' 秒）'
        var m = Math.round(n / 60)
        if (m < 60) return m + ' 分'
        var h = Math.floor(m / 60)
        var rm = m % 60
        return rm ? h + ' 小时 ' + rm + ' 分' : h + ' 小时'
      }
      function tipText(b) {
        if (!b) return '左右滑动查看 0–23 时；悬停某一格可看该小时时长（柱高≈该小时内有采样占比）'
        var s = b.secs || {}
        var total =
          Number(s.work || 0) +
          Number(s.stop || 0) +
          Number(s.idle || 0) +
          Number(s.alarm || 0) +
          Number(s.offline || 0) +
          Number(s.unknown || 0)
        var parts = []
        if (s.work > 0) parts.push('运行 ' + fmtDur(s.work))
        if (s.stop > 0) parts.push('停机 ' + fmtDur(s.stop))
        if (s.idle > 0) parts.push('待机 ' + fmtDur(s.idle))
        if (s.alarm > 0) parts.push('报警 ' + fmtDur(s.alarm))
        if (s.offline > 0) parts.push('离线 ' + fmtDur(s.offline))
        if (!parts.length) return b.label + ' · 暂无采样'
        return (
          b.label +
          ' · 以「' +
          (b.kindLabel || '其它') +
          '」为主（' +
          parts.join(' · ') +
          '；合计 ' +
          fmtDur(total) +
          '）'
        )
      }
      return h('div', { className: 'da-hour-chart' }, [
        h(
          'div',
          { className: 'da-hour-leg' },
          legend.map(function (L) {
            return h('span', { key: L[0] }, [
              h('i', { style: { background: colors[L[0]] } }),
              L[1],
            ])
          }),
        ),
        h(
          'div',
          { className: 'da-hour-scroll', ref: scrollRef },
          h(
            'div',
            { className: 'da-hour-track' },
            hours.map(function (b) {
              var s = b.secs || {}
              var total =
                Number(s.work || 0) +
                Number(s.stop || 0) +
                Number(s.idle || 0) +
                Number(s.alarm || 0) +
                Number(s.offline || 0) +
                Number(s.unknown || 0)
              var empty = total <= 0
              var segTotal = empty ? 1 : total
              // 柱高按「该小时内有采样秒 / 3600」比例，避免只有几十秒也画成满格像停满 1 小时
              var fillPct = empty
                ? 0
                : Math.max(8, Math.min(100, (total / 3600) * 100))
              var segs = [
                ['work', s.work],
                ['stop', s.stop],
                ['idle', s.idle],
                ['alarm', s.alarm],
                ['offline', s.offline],
                ['unknown', s.unknown],
              ].filter(function (x) {
                return Number(x[1]) > 0
              })
              var isNow = b.hour === shanghaiHourNow()
              return h(
                'div',
                {
                  className: 'da-hour-col' + (isNow ? ' now' : ''),
                  key: 'h' + b.hour,
                  'data-hour': String(b.hour),
                  onMouseEnter: function () {
                    setTip(b)
                  },
                  onMouseLeave: function () {
                    setTip(null)
                  },
                  title: tipText(b),
                },
                [
                  h(
                    'div',
                    { className: 'da-hour-stack' + (empty ? ' empty' : '') },
                    empty
                      ? null
                      : h(
                          'div',
                          {
                            className: 'da-hour-fill',
                            style: { height: fillPct + '%' },
                          },
                          segs.map(function (sg) {
                            return h('b', {
                              key: sg[0],
                              style: {
                                background: colors[sg[0]] || colors.unknown,
                                height:
                                  Math.max(2, (Number(sg[1]) / segTotal) * 100) +
                                  '%',
                              },
                            })
                          }),
                        ),
                  ),
                  h('div', { className: 'hl' }, String(b.hour).padStart(2, '0')),
                ],
              )
            }),
          ),
        ),
        h('div', { className: 'da-hour-tip' }, tipText(tip)),
      ])
    }

    function HealthBarsChart(props) {
      var hth = props.health
      if (!hth) return null
      var risk = Number(hth.downtimeRisk || 0)
      var score = Number(hth.score || 0)
      var conf = Math.round(Number(hth.confidence || 0) * 100)
      var lossYuan = Number(hth.lossYuanPerShift || 0)
      var stopH = Number(hth.unplannedStopHours || 0)
      var lossBar =
        stopH > 0
          ? Math.min(100, (stopH / 8) * 100)
          : Math.min(100, (lossYuan / 20000) * 100)
      var cats = ['停机风险', '健康分', '置信度', stopH > 0 ? '停机小时' : '损失']
      var vals = [risk, score, conf, lossBar]
      var colors = [
        risk >= 55 ? '#dc2626' : '#111827',
        score < 70 ? '#dc2626' : '#111827',
        conf < 55 ? '#d97706' : '#111827',
        stopH >= 1 || lossYuan >= 5000 ? '#dc2626' : '#111827',
      ]
      var option = {
        animationDuration: 450,
        grid: { left: 36, right: 8, top: 16, bottom: 28 },
        tooltip: {
          trigger: 'axis',
          axisPointer: { type: 'shadow' },
          backgroundColor: '#fff',
          borderColor: '#eceff3',
          textStyle: { color: '#111827', fontSize: 12 },
          formatter: function (params) {
            var p = params && params[0]
            if (!p) return ''
            if (p.name === '停机小时') {
              return '今日非计划停机<br/>' + stopH + ' h'
            }
            if (p.name === '损失') {
              return '损失<br/>¥' + lossYuan.toLocaleString('zh-CN') + '/班'
            }
            if (p.name === '置信度') return '置信度<br/>' + conf + '%'
            return p.name + '<br/>' + p.value
          },
        },
        xAxis: {
          type: 'category',
          data: cats,
          axisTick: { show: false },
          axisLine: { lineStyle: { color: '#e5e7eb' } },
          axisLabel: { color: '#6b7280', fontSize: 11 },
        },
        yAxis: {
          type: 'value',
          min: 0,
          max: 100,
          splitLine: { lineStyle: { color: '#f3f4f6' } },
          axisLabel: { color: '#9ca3af', fontSize: 10 },
        },
        series: [
          {
            type: 'bar',
            data: vals.map(function (v, i) {
              return {
                value: v,
                itemStyle: { color: colors[i], borderRadius: [6, 6, 2, 2] },
              }
            }),
            barWidth: '42%',
          },
        ],
      }
      var key = [risk, score, conf, loss].join('|')
      return h(EChartBox, { option: option, optionKey: key, sm: true })
    }

    function AssistView() {
      var tabState = useState('decide')
      var tab = tabState[0]
      var setTab = tabState[1]
      var ovState = useState(null)
      var overview = ovState[0]
      var setOverview = ovState[1]
      var briefState = useState(null)
      var brief = briefState[0]
      var setBrief = briefState[1]
      var briefBusyState = useState(false)
      var briefBusy = briefBusyState[0]
      var setBriefBusy = briefBusyState[1]
      var errState = useState('')
      var err = errState[0]
      var setErr = errState[1]
      var loadingState = useState(false)
      var loading = loadingState[0]
      var setLoading = loadingState[1]
      var filterState = useState('all')
      var filter = filterState[0]
      var setFilter = filterState[1]
      var lineState = useState('all')
      var line = lineState[0]
      var setLine = lineState[1]
      var detailState = useState(null)
      var detail = detailState[0]
      var setDetail = detailState[1]
      var metricState = useState('')
      var metric = metricState[0]
      var setMetric = metricState[1]
      var reportsState = useState([])
      var reports = reportsState[0]
      var setReports = reportsState[1]
      var reportMdState = useState('')
      var reportMd = reportMdState[0]
      var setReportMd = reportMdState[1]
      var pdmListState = useState([])
      var pdmList = pdmListState[0]
      var setPdmList = pdmListState[1]
      var pdmSummaryState = useState(null)
      var pdmSummary = pdmSummaryState[0]
      var setPdmSummary = pdmSummaryState[1]
      var pdmLoadingState = useState(false)
      var pdmLoading = pdmLoadingState[0]
      var setPdmLoading = pdmLoadingState[1]
      var pdmKindState = useState('all')
      var pdmKind = pdmKindState[0]
      var setPdmKind = pdmKindState[1]
      var pdmWinState = useState('7')
      var pdmWin = pdmWinState[0]
      var setPdmWin = pdmWinState[1]
      var pdmWorkshopState = useState('all')
      var pdmWorkshop = pdmWorkshopState[0]
      var setPdmWorkshop = pdmWorkshopState[1]
      /** 车间下拉稳定池：只增不减，避免跟当前页/筛选列表联动变来变去 */
      var pdmWsOptsState = useState([])
      var pdmWsOpts = pdmWsOptsState[0]
      var setPdmWsOpts = pdmWsOptsState[1]
      var pdmSelState = useState(null)
      var pdmSel = pdmSelState[0]
      var setPdmSel = pdmSelState[1]
      var pdmBriefState = useState(null)
      var pdmBrief = pdmBriefState[0]
      var setPdmBrief = pdmBriefState[1]
      var pdmPageState = useState(1)
      var pdmPage = pdmPageState[0]
      var setPdmPage = pdmPageState[1]
      var pdmTotalState = useState(0)
      var pdmTotal = pdmTotalState[0]
      var setPdmTotal = pdmTotalState[1]
      var pdmCalState = useState([])
      var pdmCal = pdmCalState[0]
      var setPdmCal = pdmCalState[1]
      /** null=近7日全部；0..6=只看某一天（与上方队列同一张表，不重复第二套列表） */
      var pdmCalDayState = useState(null)
      var pdmCalDay = pdmCalDayState[0]
      var setPdmCalDay = pdmCalDayState[1]
      /** 近 30 天闭环：suggestions / adopted / hits / falseAlarms */
      var pdmLoopState = useState(null)
      var pdmLoop = pdmLoopState[0]
      var setPdmLoop = pdmLoopState[1]
      /** id → { adopted, outcome } */
      var pdmFeedbackMapState = useState({})
      var pdmFeedbackMap = pdmFeedbackMapState[0]
      var setPdmFeedbackMap = pdmFeedbackMapState[1]
      var pdmFbBusyState = useState('')
      var pdmFbBusy = pdmFbBusyState[0]
      var setPdmFbBusy = pdmFbBusyState[1]
      var pdmBadActorsState = useState([])
      var pdmBadActors = pdmBadActorsState[0]
      var setPdmBadActors = pdmBadActorsState[1]
      /** calendar=MES待办 · risk=设备风险占比+维修风险队列；闭环 KPI 常驻顶栏 */
      var pdmViewState = useState('calendar')
      var pdmView = pdmViewState[0]
      var setPdmView = pdmViewState[1]
      /** 预测/画像 → 根因页互链：带入设备与开修单偏好，不写 MES */
      var pdmRcaHandoffState = useState(null)
      var pdmRcaHandoff = pdmRcaHandoffState[0]
      var setPdmRcaHandoff = pdmRcaHandoffState[1]
      /** 切入根因页时由 useEffect 消费，避免与「无偏好拉队列」竞态 */
      var repairPreferRef = useRef(null)
      var repairPreferAfterRef = useRef(null)
      var PDM_PAGE_SIZE = 10
      var busyState = useState('')
      var busy = busyState[0]
      var setBusy = busyState[1]
      var diagState = useState(null)
      var diagnose = diagState[0]
      var setDiagnose = diagState[1]
      var repairListState = useState([])
      var repairList = repairListState[0]
      var setRepairList = repairListState[1]
      var repairTotalState = useState(0)
      var repairTotal = repairTotalState[0]
      var setRepairTotal = repairTotalState[1]
      var repairPageState = useState(1)
      var repairPage = repairPageState[0]
      var setRepairPage = repairPageState[1]
      var repairSelState = useState(null)
      var repairSel = repairSelState[0]
      var setRepairSel = repairSelState[1]
      var repairDiagState = useState(null)
      var repairDiag = repairDiagState[0]
      var setRepairDiag = repairDiagState[1]
      var repairBusyState = useState(false)
      var repairBusy = repairBusyState[0]
      var setRepairBusy = repairBusyState[1]
      /** ticketId+asOf → 已点「采纳AI研判」，防止重复计入命中 */
      var repairAdoptedState = useState({})
      var repairAdopted = repairAdoptedState[0]
      var setRepairAdopted = repairAdoptedState[1]
      var repairAdoptBusyState = useState(false)
      var repairAdoptBusy = repairAdoptBusyState[0]
      var setRepairAdoptBusy = repairAdoptBusyState[1]
      var repairLoadingState = useState(false)
      var repairLoading = repairLoadingState[0]
      var setRepairLoading = repairLoadingState[1]
      var pipeStepState = useState(-1)
      var pipeStep = pipeStepState[0]
      var setPipeStep = pipeStepState[1]
      var thinkLinesState = useState([])
      var thinkLines = thinkLinesState[0]
      var setThinkLines = thinkLinesState[1]
      /** 处理过程逐行播出中（与 repairBusy 解耦，避免结束后整块涌出） */
      var thinkStreamingState = useState(false)
      var thinkStreaming = thinkStreamingState[0]
      var setThinkStreaming = thinkStreamingState[1]
      var thinkStreamTimersRef = useRef([])
      var decideFilterState = useState('decide')
      var decideFilter = decideFilterState[0]
      var setDecideFilter = decideFilterState[1]
      var decidePageState = useState(1)
      var decidePage = decidePageState[0]
      var setDecidePage = decidePageState[1]
      var pollRef = useRef(null)
      /** 本页打开期间「今日非计划停机」只升不降，避免后台重扫把 KPI 打回 0；跨上海自然日清零 */
      var stopHoursFloorRef = useRef(0)
      var stopDeviceFloorRef = useRef(0)
      var stopHoursFloorDayRef = useRef('')
      var PAGE_SIZE = 10
      var drawerOpenState = useState(false)
      var drawerOpen = drawerOpenState[0]
      var setDrawerOpen = drawerOpenState[1]

      function needsOverview(t) {
        return t === 'decide' || t === 'reports'
      }

      function closeDrawer() {
        setDrawerOpen(false)
        setPdmSel(null)
      }

      function openPdmDetail(it) {
        setPdmSel(it)
        setDrawerOpen(true)
      }

      function pdmKindLabel(k) {
        return { maintain: '保养', inspect: '点检', repair_risk: '维修风险' }[k] || k || '—'
      }

      function pdmWinLabel(w) {
        return Number(w) === 0 ? '立即/逾期' : Number(w) + ' 日内'
      }

      function pdmPriLabel(p) {
        return { high: '高', medium: '中', low: '低' }[p] || p || '—'
      }

      function setDecideFilterAndReset(next) {
        setDecideFilter(next)
        setDecidePage(1)
      }

      function shanghaiYmdClient() {
        try {
          return new Intl.DateTimeFormat('en-CA', {
            timeZone: 'Asia/Shanghai',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
          }).format(new Date())
        } catch (e) {
          return ''
        }
      }

      function applyStopHoursFloor(data) {
        if (!data || !data.mission || !data.mission.loss) return data
        var day = shanghaiYmdClient()
        if (day && stopHoursFloorDayRef.current !== day) {
          stopHoursFloorDayRef.current = day
          stopHoursFloorRef.current = 0
          stopDeviceFloorRef.current = 0
        }
        var loss = data.mission.loss
        var h = Number(loss.unplannedStopHoursPlant || 0)
        var n = Number(loss.stopDeviceCount || 0)
        if (h > stopHoursFloorRef.current) stopHoursFloorRef.current = h
        if (n > stopDeviceFloorRef.current) stopDeviceFloorRef.current = n
        var floorH = stopHoursFloorRef.current
        var floorN = stopDeviceFloorRef.current
        /**
         * 仅认本次 overview 响应里的 stopHoursPending（服务端 EAP 汇总中）。
         * 禁止用上一轮写入的 stopHoursEnriching 回灌，否则动画永不消失。
         */
        var enriching = !!loss.stopHoursPending
        var pendingHint = enriching && floorH <= 0
        if (
          h === floorH &&
          n === floorN &&
          loss.stopHoursPending === pendingHint &&
          loss.stopHoursEnriching === enriching &&
          Number(loss.unplannedStopHoursPlant || 0) === floorH &&
          Number(loss.stopDeviceCount || 0) === floorN
        ) {
          return data
        }
        return Object.assign({}, data, {
          mission: Object.assign({}, data.mission, {
            loss: Object.assign({}, loss, {
              unplannedStopHoursPlant: floorH,
              stopDeviceCount: floorN,
              stopHoursPending: pendingHint,
              stopHoursEnriching: enriching,
            }),
          }),
        })
      }

      function loadOverview(gen, opts) {
        var soft = opts && opts.soft
        if (!soft) {
          setLoading(true)
          setErr('')
        }
        return api('/api/overview')
          .then(function (data) {
            if (gen && gen.cancelled) return null
            var next = applyStopHoursFloor(data)
            setOverview(next)
            return next
          })
          .catch(function (e) {
            if (gen && gen.cancelled) return null
            if (!soft) {
              setErr(String(e.message || e) + '。请确认宿主已加载插件，本机 ' + port() + ' 在听。')
            }
            return null
          })
          .finally(function () {
            if (gen && gen.cancelled) return
            if (!soft) setLoading(false)
          })
      }

      function loadBrief(gen) {
        setBriefBusy(true)
        return api('/api/brief?limit=3')
          .then(function (data) {
            if (gen && gen.cancelled) return
            setBrief(data.brief || null)
          })
          .catch(function (e) {
            if (gen && gen.cancelled) return
            flashToast(false, String(e.message || e))
          })
          .finally(function () {
            if (gen && gen.cancelled) return
            setBriefBusy(false)
          })
      }

      function openDevice(id, nextTab) {
        setBusy('detail')
        setDiagnose(null)
        setDrawerOpen(false)
        var dest = nextTab === 'warn' ? 'decide' : nextTab || 'plan'
        return api('/api/device/' + encodeURIComponent(id) + '?windowMin=720')
          .then(function (data) {
            setDetail(data)
            var first = data.telemetry && data.telemetry.series && data.telemetry.series[0]
            setMetric(first ? first.metric : '')
            setTab(dest)
            if (dest === 'decide') {
              setDrawerOpen(true)
            }
          })
          .catch(function (e) {
            flashToast(false, String(e.message || e))
          })
          .finally(function () {
            setBusy('')
          })
      }

      /** 矩阵点击：右侧抽屉（含健康画像）；数据来自 /api/device（MES 只读） */
      function peekDevice(id) {
        // 已打开时只换内容，不关不重开抽屉，避免主界面跟着横移闪一下
        setBusy('detail')
        setDiagnose(null)
        setPdmSel(null)
        setDrawerOpen(true)
        return api('/api/device/' + encodeURIComponent(id) + '?windowMin=720')
          .then(function (data) {
            setDetail(data)
            var first = data.telemetry && data.telemetry.series && data.telemetry.series[0]
            setMetric(first ? first.metric : '')
          })
          .catch(function (e) {
            flashToast(false, String(e.message || e))
            if (!detail || !detail.device) setDrawerOpen(false)
          })
          .finally(function () {
            setBusy('')
          })
      }

      /** 问数表格里的设备编码 → 复用右侧设备抽屉（不切页签） */
      function openEquipmentFromAsk(code) {
        var key = String(code || '').trim()
        if (!key) return
        function pick(list) {
          for (var i = 0; i < (list || []).length; i++) {
            var d = list[i]
            if (!d) continue
            if (d.id === key || d.mesCode === key || d.assetCode === key) return d
            if (equipmentCodeMatch(d.assetCode, key) || equipmentCodeMatch(d.mesCode, key)) return d
          }
          return null
        }
        var hit = pick(devices)
        if (hit) {
          peekDevice(hit.id)
          return
        }
        api('/api/overview')
          .then(function (data) {
            var found = pick((data && data.devices) || [])
            if (!found) {
              flashToast(false, '未找到设备 ' + key)
              return
            }
            setOverview(data)
            peekDevice(found.id)
          })
          .catch(function (e) {
            flashToast(false, String(e.message || e))
          })
      }

      function runDiag() {
        if (!detail || !detail.device) return
        setBusy('diag')
        api('/api/diagnose', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ deviceId: detail.device.id, windowMin: 30 }),
        })
          .then(function (data) {
            setDiagnose(data.diagnose)
            flashToast(true, '诊断完成')
          })
          .catch(function (e) {
            flashToast(false, String(e.message || e))
          })
          .finally(function () {
            setBusy('')
          })
      }

      function equipmentCodeMatch(a, b) {
        var x = String(a || '').trim()
        var y = String(b || '').trim()
        if (!x || !y) return false
        if (x === y) return true
        if (x.endsWith(y) || y.endsWith(x)) return true
        var sx = x.split(/[/\\]/).pop()
        var sy = y.split(/[/\\]/).pop()
        return !!(sx && sy && sx === sy)
      }

      function loadOpenRepairs(page, prefer) {
        var p = Math.max(1, Number(page) || 1)
        var preferTicket = prefer && prefer.ticketId ? String(prefer.ticketId).trim() : ''
        var preferCode = prefer && prefer.equipmentCode ? String(prefer.equipmentCode).trim() : ''
        var hadPrefer = !!(preferTicket || preferCode)
        // 带设备偏好时加大页宽，避免目标单在第 2 页时误判「无单」
        var pageSize = hadPrefer ? 50 : 10
        setRepairLoading(true)
        return api(
          '/api/repairs/open?page=' +
            encodeURIComponent(String(p)) +
            '&pageSize=' +
            encodeURIComponent(String(pageSize)) +
            '&days=30',
        )
          .then(function (data) {
            var items = data.items || []
            setRepairList(items)
            setRepairTotal(Number(data.total) || 0)
            setRepairPage(Number(data.page) || p)
            var pick = null
            if (preferTicket) {
              pick = items.find(function (t) {
                return t.id === preferTicket || t.repairCode === preferTicket
              }) || null
            }
            if (!pick && preferCode) {
              pick =
                items.find(function (t) {
                  return equipmentCodeMatch(t.equipmentCode, preferCode)
                }) || null
            }
            if (pick) {
              setRepairSel(pick)
              setRepairDiag(null)
              setThinkLines([])
              setPipeStep(-1)
            } else if (hadPrefer) {
              // 有指定机台/工单却没命中：禁止回落队列第一单（否则像「点了135却打开019」）
              setRepairSel(null)
              setRepairDiag(null)
              setThinkLines([])
              setPipeStep(-1)
            } else if (!repairSel && items.length) {
              setRepairSel(items[0])
              setRepairDiag(null)
              setThinkLines([])
              setPipeStep(-1)
            } else if (repairSel) {
              var still = items.find(function (t) {
                return t.id === repairSel.id
              })
              if (still) setRepairSel(still)
            }
            return pick
          })
          .catch(function (e) {
            flashToast(false, String(e.message || e))
            setRepairList([])
            setRepairTotal(0)
            if (hadPrefer) {
              setRepairSel(null)
              setRepairDiag(null)
            }
            return null
          })
          .finally(function () {
            setRepairLoading(false)
          })
      }

      /** 带偏好进根因页；已在根因页则直接拉队列，否则交给 tab effect 消费 ref */
      function enterRcaWithPrefer(prefer, afterPick) {
        var pref = {
          ticketId: (prefer && prefer.ticketId) || '',
          equipmentCode: (prefer && prefer.equipmentCode) || '',
        }
        repairPreferAfterRef.current =
          typeof afterPick === 'function' ? afterPick : null
        function finish(pick) {
          var fn = repairPreferAfterRef.current
          repairPreferAfterRef.current = null
          if (fn) fn(pick || null)
        }
        if (tab === 'plan') {
          repairPreferRef.current = null
          loadOpenRepairs(1, pref).then(finish)
          return
        }
        repairPreferRef.current = pref
        setTab('plan')
      }

      function goPdmToRca(sel) {
        if (!sel) return
        var handoff = {
          from: 'pdm',
          equipmentCode: sel.equipmentCode || '',
          equipmentName: sel.equipmentName || '',
          reasonSummary: sel.reasonSummary || '',
          actionHint: sel.actionHint || '',
          narrative: sel.narrative || '',
          scheduleWindowHint: sel.scheduleWindowHint || '',
          openRepairTicketId: sel.openRepairTicketId || null,
          fromPdmId: sel.id || '',
        }
        setPdmRcaHandoff(handoff)
        setPdmSel(null)
        setDrawerOpen(false)
        enterRcaWithPrefer(
          {
            ticketId: handoff.openRepairTicketId || '',
            equipmentCode: handoff.equipmentCode,
          },
          function (pick) {
            if (pick && pick.diagnosable) {
              flashToast(true, '已带入预测依据并定位开修单，开始研判')
              runRepairDiag(pick)
            } else if (pick) {
              flashToast(false, '已定位开修单，但缺故障描述，请先在 MES 补全后再研判')
            } else {
              flashToast(
                false,
                handoff.openRepairTicketId
                  ? '未在待研判队列找到该开修单（仅待派工/已派工/维修中）'
                  : '已带入预测依据；该机暂无待研判开修单，请先在 MES 报修',
              )
            }
          },
        )
      }

      /** 画像抽屉「AI根因研判」：须已有 rcaTicketId；按单号/设备编码定位并开研判 */
      function goDrawerToRca(device, health) {
        if (!device) return
        var ht = health || {}
        if (!canDrawerRca(ht)) {
          flashToast(false, '该机暂无可研判开修单，请先在 MES 报修并补描述')
          return
        }
        var code = String(device.assetCode || device.mesCode || '').trim()
        var ticketId = String(ht.rcaTicketId || '').trim()
        var handoff = {
          from: 'drawer',
          equipmentCode: code,
          equipmentName: device.name || '',
          reasonSummary:
            ht.leaderHint ||
            (ht.reasons && ht.reasons.length ? ht.reasons[0] : '') ||
            '开修单待研判',
          actionHint: '按该机开修单做根因研判',
          narrative: '',
          scheduleWindowHint: '',
          openRepairTicketId: ticketId,
          fromPdmId: '',
        }
        setPdmRcaHandoff(handoff)
        setDrawerOpen(false)
        enterRcaWithPrefer(
          { ticketId: ticketId, equipmentCode: code },
          function (pick) {
            if (pick && pick.diagnosable) {
              flashToast(true, '已定位「' + (device.name || code) + '」开修单，开始研判')
              runRepairDiag(pick)
            } else if (pick) {
              flashToast(false, '已定位开修单，但缺故障描述，请先在 MES 补全')
            } else {
              flashToast(
                false,
                '未在待研判队列找到该开修单，请刷新后再试或到 MES 核对工单状态',
              )
            }
          },
        )
      }

      /** 今日必断跳转：仅有开修单才进 rca；否则 peek / 根因列表 / 预测，不破坏主路径 */
      function goMustDecide(row) {
        if (!row) return
        var goto = row.goto || 'peek'
        if (goto === 'rca' && row.openRepairTicketId) {
          goPdmToRca({
            equipmentCode: '',
            equipmentName: row.name || '',
            reasonSummary: row.why || '',
            actionHint: row.action || '',
            narrative: row.ask || '',
            scheduleWindowHint: '',
            openRepairTicketId: row.openRepairTicketId,
            id: row.pdmItemId || '',
          })
          return
        }
        if (goto === 'plan' || (goto === 'rca' && !row.openRepairTicketId)) {
          setDrawerOpen(false)
          setTab('plan')
          loadOpenRepairs(1, {})
          flashToast(true, '已打开根因研判；请选择对应开修单')
          return
        }
        if (goto === 'reports') {
          setDrawerOpen(false)
          setTab('reports')
          flashToast(true, '已打开预测性维护 · 请按立即窗排程')
          return
        }
        if (row.deviceId) peekDevice(row.deviceId)
      }

      function mustSourceLabel(s) {
        if (s === 'matrix') return '高危'
        if (s === 'pdm') return '预测立即'
        if (s === 'rca') return '待研判'
        return s
      }

      function clearThinkStreamTimers() {
        ;(thinkStreamTimersRef.current || []).forEach(function (t) {
          clearTimeout(t)
        })
        thinkStreamTimersRef.current = []
      }

      /** 处理过程逐行追加；intervalMs 控制行间间隔 */
      function streamThinkLines(lines, intervalMs) {
        clearThinkStreamTimers()
        var list = (lines || []).map(function (x) {
          return String(x || '').trim()
        }).filter(Boolean)
        var gap = Math.max(280, Number(intervalMs) || 420)
        setThinkStreaming(true)
        setThinkLines([])
        if (!list.length) {
          setThinkStreaming(false)
          return
        }
        var i = 0
        function tick() {
          var line = list[i]
          i += 1
          setThinkLines(function (prev) {
            return (prev || []).concat([line])
          })
          if (i >= list.length) {
            setThinkStreaming(false)
            return
          }
          thinkStreamTimersRef.current.push(setTimeout(tick, gap))
        }
        thinkStreamTimersRef.current.push(setTimeout(tick, 80))
      }

      function selectRepairTicket(t) {
        clearThinkStreamTimers()
        setThinkStreaming(false)
        setRepairSel(t)
        setRepairDiag(null)
        setThinkLines([])
        setPipeStep(-1)
      }

      function adoptRepairKey(d, ticket) {
        if (!d || !ticket) return ''
        return String(ticket.id || '') + '|' + String(d.asOf || '')
      }

      function adoptAiDiagnose() {
        if (!repairSel || !repairDiag) return
        var key = adoptRepairKey(repairDiag, repairSel)
        if (repairAdopted[key]) {
          flashToast(true, '本单已采纳，勿重复计入')
          return
        }
        if (!(repairDiag.rootCauses || []).length && !(repairDiag.solutions || []).length) {
          flashToast(false, '当前无可用根因/方案，不能计为命中')
          return
        }
        setRepairAdoptBusy(true)
        api('/api/repair-diagnose/hit', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ticketId: repairSel.id,
            asOf: repairDiag.asOf,
          }),
        })
          .then(function (data) {
            setRepairAdopted(function (prev) {
              var next = Object.assign({}, prev || {})
              next[key] = true
              return next
            })
            var pctHit =
              data && data.hitRatePct != null ? Number(data.hitRatePct) : null
            flashToast(
              true,
              pctHit != null
                ? '已计入驾驶舱命中率（当前 ' + pctHit + '%）'
                : '已计入驾驶舱命中率',
            )
            try {
              loadOverview(null, { soft: true })
            } catch (e) {}
          })
          .catch(function (e) {
            flashToast(false, String(e.message || e))
          })
          .finally(function () {
            setRepairAdoptBusy(false)
          })
      }

      function runRepairDiag(ticketOverride) {
        // onClick 会把 event 当作首参；只认带 id 的工单对象，避免误报「无故障描述」
        var ticket =
          ticketOverride &&
          typeof ticketOverride === 'object' &&
          ticketOverride.id &&
          !ticketOverride.nativeEvent
            ? ticketOverride
            : repairSel
        if (!ticket || !ticket.id) return
        var desc = String(ticket.faultDesc || '').trim()
        if (desc.length < 4) {
          flashToast(false, '该工单无故障描述，无法有据研判')
          return
        }
        clearThinkStreamTimers()
        setThinkStreaming(false)
        setThinkLines([])
        setRepairBusy(true)
        setRepairDiag(null)
        setPipeStep(0)
        var timers = []
        var aborted = false
        // 进行中只推进流水线步骤，不往 thinkLines 堆阶段文案（避免与返回后的 thinkLog 播两遍）
        ;[1, 2, 3, 4].forEach(function (step, idx) {
          timers.push(
            setTimeout(function () {
              if (aborted) return
              setPipeStep(step)
            }, 520 * (idx + 1)),
          )
        })
        api('/api/repair-diagnose', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ticketId: ticket.id,
            faultDesc: ticket.faultDesc,
          }),
        })
          .then(function (data) {
            aborted = true
            timers.forEach(function (t) {
              clearTimeout(t)
            })
            var d = data.diagnose || null
            setRepairDiag(d)
            setPipeStep(5)
            setRepairBusy(false)
            var logs = (d && d.thinkLog) || []
            if (logs.length) {
              streamThinkLines(logs, 420)
            } else {
              setThinkLines(['研判结束（服务未返回思考日志）'])
              setThinkStreaming(false)
            }
            if (d && (d.rootCauses || []).length) flashToast(true, '研判完成')
            else flashToast(true, '研判结束（请查看证据缺口）')
          })
          .catch(function (e) {
            aborted = true
            timers.forEach(function (t) {
              clearTimeout(t)
            })
            setPipeStep(-1)
            setRepairBusy(false)
            setThinkStreaming(false)
            setThinkLines(['研判失败：' + String(e.message || e)])
            flashToast(false, String(e.message || e))
          })
      }

      function loadReports() {
        return api('/api/reports')
          .then(function (data) {
            setReports(data.items || [])
          })
          .catch(function (e) {
            flashToast(false, String(e.message || e))
          })
      }

      function pdmFilterQs(extra) {
        var qs = []
        if (pdmView === 'calendar') qs.push('scope=calendar')
        else if (pdmView === 'risk') qs.push('scope=risk')
        if (pdmKind && pdmKind !== 'all') qs.push('kind=' + encodeURIComponent(pdmKind))
        if (pdmWorkshop && pdmWorkshop !== 'all') qs.push('workshop=' + encodeURIComponent(pdmWorkshop))
        if (extra && extra.length) qs = qs.concat(extra)
        return qs
      }

      function switchPdmView(next) {
        var v = next === 'risk' ? 'risk' : 'calendar'
        setPdmView(v)
        setPdmCalDay(null)
        setPdmPage(1)
        if (v === 'risk') setPdmKind('all')
        else if (pdmKind === 'repair_risk') setPdmKind('all')
      }

      function applyPdmLoopPayload(data) {
        if (data && data.loop) setPdmLoop(data.loop)
        if (data && data.feedbackMap) setPdmFeedbackMap(data.feedbackMap)
      }

      /** 行动队列车间下拉：只留中文车间/部门，剔除 CT/DD/MES_SB_CJ 等工作中心码 */
      function isPdmWorkshopOption(w) {
        var s = String(w || '').trim()
        if (!s) return false
        if (/^[A-Za-z0-9_./\-]+$/.test(s)) return false
        if (/车间/.test(s) || /部$/.test(s)) return true
        return /[\u4e00-\u9fff]/.test(s)
      }

      function absorbPdmWorkshops(items, actors) {
        var extra = []
        ;(items || []).forEach(function (it) {
          var w = it && String(it.workshop || '').trim()
          if (w && isPdmWorkshopOption(w)) extra.push(w)
        })
        ;(actors || []).forEach(function (a) {
          var w = a && String(a.workshop || '').trim()
          if (w && isPdmWorkshopOption(w)) extra.push(w)
        })
        if (!extra.length) return
        setPdmWsOpts(function (prev) {
          var map = {}
          ;(prev || []).forEach(function (w) {
            if (isPdmWorkshopOption(w)) map[w] = 1
          })
          extra.forEach(function (w) {
            map[w] = 1
          })
          return Object.keys(map).sort(function (a, b) {
            return String(a).localeCompare(String(b), 'zh')
          })
        })
      }

      function refreshPdmWorkshopCatalog() {
        // 车间下拉专用：不带 scope/车间筛，只扩稳定选项池
        return api('/api/pdm/schedule?page=1&pageSize=500&maxWindowDays=14')
          .then(function (data) {
            absorbPdmWorkshops(data.items, data.badActors)
          })
          .catch(function () {
            /* 目录失败不挡主流程 */
          })
      }

      function loadPdmCalendar() {
        var qs = pdmFilterQs([
          'page=1',
          'pageSize=500',
          'maxWindowDays=7',
        ])
        return api('/api/pdm/schedule?' + qs.join('&'))
          .then(function (data) {
            setPdmCal(data.items || [])
            if (Array.isArray(data.badActors)) setPdmBadActors(data.badActors)
            applyPdmLoopPayload(data)
          })
          .catch(function () {
            /* 日历失败不挡列表 */
          })
      }

      function loadPdmSchedule(page) {
        var nextPage = Math.max(1, Number(page) || pdmPage || 1)
        setPdmLoading(true)
        var qs = pdmFilterQs([
          'page=' + nextPage,
          'pageSize=' + PDM_PAGE_SIZE,
          'maxWindowDays=' + encodeURIComponent(pdmWin || '7'),
        ])
        return api('/api/pdm/schedule?' + qs.join('&'))
          .then(function (data) {
            setPdmList(data.items || [])
            setPdmSummary(data.summary || null)
            setPdmTotal(Number(data.total) || (data.summary && data.summary.total) || 0)
            setPdmPage(Number(data.page) || nextPage)
            if (Array.isArray(data.badActors)) setPdmBadActors(data.badActors)
            applyPdmLoopPayload(data)
            setPdmSel(function (prev) {
              if (!prev) return null
              var next = (data.items || []).find(function (x) {
                return x.id === prev.id
              })
              return next || null
            })
            var after = [loadPdmCalendar()]
            // 无车间筛时刷新稳定目录；有筛时不重拉，避免选项跟表一起缩
            if (!pdmWorkshop || pdmWorkshop === 'all') {
              after.push(refreshPdmWorkshopCatalog())
            }
            return Promise.all(after)
          })
          .catch(function (e) {
            flashToast(false, String(e.message || e))
          })
          .finally(function () {
            setPdmLoading(false)
          })
      }

      function submitPdmFeedback(action) {
        if (!pdmSel || !pdmSel.id) return
        setPdmFbBusy(action)
        api('/api/pdm/feedback', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: pdmSel.id,
            action: action,
            kind: pdmSel.kind,
            equipmentCode: pdmSel.equipmentCode,
            equipmentName: pdmSel.equipmentName,
          }),
        })
          .then(function (data) {
            applyPdmLoopPayload(data)
            var tip =
              action === 'adopt'
                ? '已计入「被采纳」'
                : action === 'hit'
                  ? '已计入「确认命中」'
                  : '已计入「误报」'
            flashToast(true, tip)
          })
          .catch(function (e) {
            flashToast(false, String(e.message || e))
          })
          .finally(function () {
            setPdmFbBusy('')
          })
      }

      useEffect(
        function () {
          ensureCss()
          var gen = { cancelled: false }
          var stopPollTimer = null
          var stopPollTries = 0
          function clearStopPoll() {
            if (stopPollTimer) {
              clearTimeout(stopPollTimer)
              stopPollTimer = null
            }
          }
          /** EAP 汇总未完成时短刷；有粘性小时仍继续刷直到 enriching 结束（右上角加载动画） */
          function scheduleStopHoursPoll(data) {
            clearStopPoll()
            var loss = data && data.mission && data.mission.loss
            var enriching =
              loss && (loss.stopHoursEnriching || loss.stopHoursPending)
            if (!enriching) return
            if (gen.cancelled || tab !== 'decide') return
            if (stopPollTries >= 48) return
            stopPollTries += 1
            stopPollTimer = setTimeout(function () {
              loadOverview(gen, { soft: true }).then(function (next) {
                scheduleStopHoursPoll(next)
              })
            }, 2500)
          }
          // 旧「健康画像」Tab 已并入矩阵侧栏
          if (tab === 'warn') {
            setTab('decide')
            return function () {
              gen.cancelled = true
            }
          }
          // 总览/列表页只拉厂级轻量 overview；单机 EAP/轨迹仅 peekDevice → /api/device
          if (tab === 'decide' || tab === 'reports') {
            loadOverview(gen).then(function (data) {
              if (tab === 'decide') scheduleStopHoursPoll(data)
            })
          }
          if (tab === 'plan') {
            var pref = repairPreferRef.current
            repairPreferRef.current = null
            loadOpenRepairs(1, pref || undefined).then(function (pick) {
              var fn = repairPreferAfterRef.current
              repairPreferAfterRef.current = null
              if (fn) fn(pick || null)
            })
          }
          if (tab === 'reports') {
            setPdmPage(1)
            loadPdmSchedule(1)
            loadReports()
          }
          // 插件内「设置」页已去掉；MES 凭证在系统设置 → 设备MES
          if (tab === 'settings') {
            setTab('decide')
            return function () {
              gen.cancelled = true
            }
          }
          if (pollRef.current) clearInterval(pollRef.current)
          pollRef.current = null
          // 仅总览轻量刷新状态矩阵；停机小时靠粘性账本，不因重扫回零
          if (tab === 'decide') {
            pollRef.current = setInterval(function () {
              loadOverview(gen, { soft: true }).then(function (data) {
                scheduleStopHoursPoll(data)
              })
            }, 30000)
          }
          return function () {
            gen.cancelled = true
            clearStopPoll()
            if (pollRef.current) {
              clearInterval(pollRef.current)
              pollRef.current = null
            }
          }
        },
        [tab],
      )

      useEffect(
        function () {
          if (tab !== 'reports') return
          setPdmCalDay(null)
          setPdmPage(1)
          loadPdmSchedule(1)
        },
        [pdmKind, pdmWin, pdmWorkshop, pdmView],
      )

      useEffect(
        function () {
          if (pdmWorkshop && pdmWorkshop !== 'all' && !isPdmWorkshopOption(pdmWorkshop)) {
            setPdmWorkshop('all')
          }
        },
        [pdmWorkshop],
      )

      var devices = (overview && overview.devices) || []
      var lines = Array.from(
        new Set(
          devices.map(function (d) {
            return d.line
          }),
        ),
      )
      var filtered = devices.filter(function (d) {
        if (filter !== 'all' && d.health.level !== filter) return false
        if (line !== 'all' && d.line !== line) return false
        return true
      })
      var mission = (overview && overview.mission) || null
      var series =
        detail &&
        detail.telemetry &&
        detail.telemetry.series &&
        detail.telemetry.series.find(function (s) {
          return s.metric === metric
        })

      function sortByRisk(list) {
        return list.slice().sort(function (a, b) {
          var ra = (a.health && a.health.downtimeRisk) || 0
          var rb = (b.health && b.health.downtimeRisk) || 0
          if (rb !== ra) return rb - ra
          return ((a.health && a.health.score) || 0) - ((b.health && b.health.score) || 0)
        })
      }

      // 三类互斥：否则都按风险排序时首页几乎同一批机，点了像没切换
      function isDecideDevice(d) {
        var ht = d.health || {}
        return (
          !d.online ||
          ht.level === 'offline' ||
          ht.pdmWindowDays === 0 ||
          (ht.criticalAlarms || 0) > 0
        )
      }

      function isBadDevice(d) {
        if (isDecideDevice(d)) return false
        var ht = d.health || {}
        return ht.level === 'alarm' || ht.level === 'watch' || (ht.openAlarms || 0) > 0
      }

      function isMaintDevice(d) {
        if (isDecideDevice(d)) return false
        var w = Number(d.health && d.health.pdmWindowDays)
        return Number.isFinite(w) && w >= 1 && w <= 3
      }

      function sortByMaint(list) {
        return list.slice().sort(function (a, b) {
          var wa = Number((a.health && a.health.pdmWindowDays) || 99)
          var wb = Number((b.health && b.health.pdmWindowDays) || 99)
          if (wa !== wb) return wa - wb
          var ra = (a.health && a.health.downtimeRisk) || 0
          var rb = (b.health && b.health.downtimeRisk) || 0
          return rb - ra
        })
      }

      var decidePool = sortByRisk(devices.filter(isDecideDevice))
      var badPool = sortByRisk(devices.filter(isBadDevice))
      var maintPool = sortByMaint(devices.filter(isMaintDevice))
      var decideCounts = {
        decide: decidePool.length,
        bad: badPool.length,
        maint: maintPool.length,
      }

      // 整体健康总分：各台健康分算术平均（台分来自 MES 证据，不编造）
      function plantHealthFromDevices(list) {
        if (!list.length) {
          return {
            score: null,
            grade: '暂无',
            tip: '还没有设备数据',
            rule: '有数据后：全厂分 = 各台健康分的平均。',
          }
        }
        var sum = 0
        for (var i = 0; i < list.length; i++) {
          sum += Number((list[i].health && list[i].health.score) || 0)
        }
        var score = Math.round(sum / list.length)
        var grade =
          score >= 85 ? '稳当' : score >= 70 ? '还行' : score >= 50 ? '要盯' : '危险'
        return {
          score: score,
          grade: grade,
          tip: '共 ' + list.length + ' 台取平均',
          rule:
            '怎么算（不难）：①每台先打健康分（联机/维修/保养/稼动）；②全厂分=各台分相加÷台数。' +
            '等级：≥85 稳当 · 70-84 还行 · 50-69 要盯 · <50 危险。',
        }
      }
      var plantHealth = plantHealthFromDevices(devices)
      var decideList =
        decideFilter === 'bad' ? badPool : decideFilter === 'maint' ? maintPool : decidePool
      var decideTotalPages = Math.max(1, Math.ceil(decideList.length / PAGE_SIZE) || 1)
      var decidePageSafe = Math.min(decidePage, decideTotalPages)
      var decidePageItems = decideList.slice(
        (decidePageSafe - 1) * PAGE_SIZE,
        decidePageSafe * PAGE_SIZE,
      )
      var summary = (overview && overview.summary) || {
        total: 0,
        ok: 0,
        watch: 0,
        alarm: 0,
        offline: 0,
        openAlarms: 0,
      }
      var avgOeePct = (function () {
        var sum = 0
        var n = 0
        for (var oi = 0; oi < devices.length; oi++) {
          var ov = Number(devices[oi].health && devices[oi].health.oee)
          if (Number.isFinite(ov) && ov > 0) {
            sum += ov
            n += 1
          }
        }
        return n ? Math.round((sum / n) * 1000) / 10 : null
      })()
      var activeWarnCount = decideCounts.decide + decideCounts.bad
      var lineRiskRows = (function () {
        var map = {}
        for (var li = 0; li < devices.length; li++) {
          var d0 = devices[li]
          var ln = d0.line || '未分线'
          if (!map[ln]) map[ln] = { line: ln, hot: 0, warm: 0, total: 0 }
          map[ln].total += 1
          if (isDecideDevice(d0)) map[ln].hot += 1
          else if (isBadDevice(d0) || isMaintDevice(d0)) map[ln].warm += 1
        }
        return Object.keys(map)
          .map(function (k) {
            return map[k]
          })
          .filter(function (r) {
            return r.hot + r.warm > 0
          })
          .sort(function (a, b) {
            return b.hot + b.warm - (a.hot + a.warm)
          })
          .slice(0, 8)
      })()
      var topDecide = decidePool[0] || null
      var topMaint = maintPool[0] || null
      var bottleneckName =
        (mission && mission.loss && mission.loss.bottleneckName) ||
        (topDecide && topDecide.name) ||
        ''
      var topHint =
        (topDecide && topDecide.health && topDecide.health.leaderHint) ||
        (topDecide && !topDecide.online ? '台账离线/停机，容易卡住本班产量' : '')
      var stopFocus =
        (mission && mission.loss && mission.loss.stopFocusHint) || ''
      var plantStopH =
        mission && mission.loss && mission.loss.unplannedStopHoursPlant != null
          ? Number(mission.loss.unplannedStopHoursPlant)
          : 0
      var insightTitle = (function () {
        // 主线：减非计划停机 —— 标题优先跟停机结构/必断机，不把计划保养顶上来
        if (stopFocus) {
          if (topDecide) return '本班先盯「' + topDecide.name + '」'
          return '今日非计划停机工作重点'
        }
        if (topDecide) return '本班先盯「' + topDecide.name + '」'
        if (decideCounts.decide > 0) {
          return '有 ' + decideCounts.decide + ' 台必断项要拍板'
        }
        return '本班暂无必断项 · 继续盯非计划异常'
      })()
      var insightBody = (function () {
        if (stopFocus) return stopFocus
        if (topDecide) {
          return (
            '最大风险在「' +
            topDecide.name +
            '」' +
            (topHint ? '：' + topHint : '。') +
            (plantStopH > 0 ? ' 今日全厂非计划约 ' + plantStopH + 'h。' : '')
          )
        }
        return (
          '异常约 ' +
          (decideCounts.decide + decideCounts.bad) +
          ' 台' +
          (plantStopH > 0 ? '，今日非计划约 ' + plantStopH + 'h' : '') +
          '。有新离线/报警再升级。'
        )
      })()
      // 风险桶只保留非计划相关；保养不进洞察主结构（避免冲淡主线）
      var riskBucketTotal = decideCounts.decide + decideCounts.bad || 1
      function riskPct(n) {
        return Math.round((n / riskBucketTotal) * 100)
      }
      var riskStructure = [
        {
          label: '必断（离线/严重未闭环）',
          n: decideCounts.decide,
          pct: riskPct(decideCounts.decide),
        },
        {
          label: '活跃预警（还能开，要盯）',
          n: decideCounts.bad,
          pct: riskPct(decideCounts.bad),
        },
      ]
      var actionCaseBody = (function () {
        if (!topDecide) {
          return plantStopH > 0
            ? '保持轮询；非计划时长已累计，有新离线或严重告警再派人。'
            : '保持轮询；有新离线或严重告警再升级。'
        }
        return (
          '派人核对「' +
          topDecide.name +
          '」联机与报修：' +
          (topHint || '收尾后再开机') +
          '。' +
          (plantStopH > 0 ? '今日非计划已约 ' + plantStopH + 'h，拖过本班更难降。' : '')
        )
      })()

      function decideCardFor(d, rank) {
        var ht = d.health || {}
        var ask = isDecideDevice(d)
          ? '「' + d.name + '」要不要马上派人去看，把没做完的维修/保养收尾？'
          : ht.pdmWindowDays <= 3
            ? '「' + d.name + '」要不要在 ' + ht.pdmWindowDays + ' 天内安排一次保养？'
            : '「' + d.name + '」要不要先放进本周观察名单？'
        var why = ht.leaderHint
          ? ht.leaderHint
          : !d.online
            ? '这台现在看着是停着或连不上的。'
            : '突然停机风险 ' + (ht.downtimeRisk || 0) + ' 分。'
        var plan =
          ht.pdmWindowDays === 0 || !d.online
            ? '马上做——派人去看电、网和维修单，好了再开机。'
            : ht.pdmWindowDays <= 3
              ? '三天内做——找空档保养一下，别拖成突然停机。'
              : '先看着——有新告警再升级。'
        var ignore =
          ht.pdmWindowDays === 0 || (ht.downtimeRisk || 0) >= 70
            ? '很容易突然停机，耽误这班产量和交期。'
            : ht.pdmWindowDays <= 3
              ? '过几天还不管，小毛病容易变成突然停机。'
              : '这几天还能撑，但别忘了按计划看看。'
        return h(
          'div',
          {
            className: 'da-decide',
            key: d.id,
            onClick: function () {
              openDevice(d.id, 'plan')
            },
          },
          [
            h('span', { className: 'da-badge alarm' }, '第 ' + rank + ' 件'),
            h('div', { className: 'ask' }, ask),
            h('div', { className: 'd' }, why),
            h(
              'div',
              { className: 'd', style: { marginTop: 6 } },
              '风险 ' +
                (ht.downtimeRisk || 0) +
                ' 分' +
                (ht.openAlarms ? ' · 未完成事项 ' + ht.openAlarms + ' 条' : ''),
            ),
            h('div', { className: 'plan' }, '建议：' + plan),
            h('div', { className: 'ignore' }, '不管的话：' + ignore),
          ],
        )
      }

      function deviceFilters() {
        return h('div', { className: 'da-toolbar' }, [
          h(
            'select',
            {
              className: 'da-select',
              value: filter,
              onChange: function (e) {
                setFilter(e.target.value)
              },
            },
            [
              h('option', { value: 'all' }, '全部状态'),
              h('option', { value: 'ok' }, '正常'),
              h('option', { value: 'watch' }, '关注'),
              h('option', { value: 'alarm' }, '异常'),
              h('option', { value: 'offline' }, '离线'),
            ],
          ),
          h(
            'select',
            {
              className: 'da-select',
              value: line,
              onChange: function (e) {
                setLine(e.target.value)
              },
            },
            [h('option', { value: 'all' }, '全部产线')].concat(
              lines.map(function (ln) {
                return h('option', { key: ln, value: ln }, ln)
              }),
            ),
          ),
          h(
            'button',
            {
              className: 'da-btn',
              type: 'button',
              onClick: function () {
                loadOverview()
              },
            },
            '刷新',
          ),
        ])
      }

      return h(
        'div',
        { className: 'da-root' },
        h(
          'div',
          { className: 'da-head' },
          h(DeviceIcon, { size: 22 }),
          h('div', { className: 'da-brand' }, PANEL_LABEL),
          h(
            'div',
            { className: 'da-pill' },
            loading
              ? '加载中…'
              : overview && overview.source
                ? '实时 · ' + overview.source.label
                : tab === 'reports' || tab === 'plan'
                  ? PANEL_LABEL
                  : tab === 'ask'
                    ? '鼎泰 MES · 只读问数'
                    : '待加载',
          ),
        ),
        h(
          'div',
          { className: 'da-tabs' },
          [
            ['decide', '总览驾驶舱'],
            ['plan', '故障根因研判'],
            ['reports', '预测性维护'],
            ['ask', '问数'],
          ].map(function (t) {
            return h(
              'button',
              {
                key: t[0],
                className: 'da-tab' + (tab === t[0] ? ' on' : ''),
                type: 'button',
                onClick: function () {
                  setTab(t[0])
                },
              },
              t[1],
            )
          }),
        ),
        h(
          'div',
          { className: 'da-body' },
          needsOverview(tab) && err && !overview
            ? h('div', { className: 'da-empty' }, err)
            : null,

          // 需要总览的页：加载中只显示一个转圈，完成后再出界面（避免双转圈 + 空数据闪一下）
          needsOverview(tab) && loading && !overview
            ? h('div', { className: 'da-loading-only' }, [
                h('div', { className: 'da-spin' }),
                h('div', null, '正在拉取现场数据…'),
              ])
            : null,

          tab === 'decide' && overview
            ? (function () {
                // 与下方矩阵同一套着色：down=红高危/停机，warn=黄预警；禁止另套「处置队列」口径
                var matrixDown = 0
                var matrixWarn = 0
                for (var mi = 0; mi < devices.length; mi++) {
                  var band = cellClassForDevice(devices[mi])
                  if (band === 'down') matrixDown += 1
                  else if (band === 'warn') matrixWarn += 1
                }
                var matrixActive = matrixDown + matrixWarn
                var matrixLines = (function () {
                  var map = {}
                  devices.forEach(function (d) {
                    var ln = d.line || '未分线'
                    if (!map[ln]) map[ln] = []
                    map[ln].push(d)
                  })
                  return Object.keys(map)
                    .sort()
                    .map(function (ln) {
                      return { line: ln, list: map[ln] }
                    })
                })()
                var onlineN = devices.filter(function (d) {
                  return d.online
                }).length

                return h('div', { key: 'overview-proto' }, [
                  h('div', { className: 'da-page-head' }, [
                    h('div', null, [
                      h('h1', null, '总览驾驶舱'),
                      h(
                        'p',
                        null,
                        '把「设备状态」翻译成「产能风险」——异常早发现、根因可解释、维护排得进生产窗口',
                      ),
                    ]),
                    h('div', { className: 'da-head-actions' }, [
                      h(
                        'span',
                        { className: 'da-chip' },
                        overview.source && overview.source.label
                          ? '实时 · ' + overview.source.label
                          : 'MES 只读',
                      ),
                    ]),
                  ]),
                  h('div', { className: 'da-kpi-grid' }, [
                    h('div', { className: 'da-kpi' }, [
                      h('div', { className: 'da-kpi-label' }, '设备综合健康度'),
                      h('div', { className: 'da-kpi-val' }, [
                        plantHealth.score == null ? '—' : String(plantHealth.score),
                        h('small', null, '/100'),
                      ]),
                      h('div', { className: 'da-kpi-delta' }, [
                        plantHealth.grade,
                        h('span', null, ' · ' + plantHealth.tip),
                      ]),
                    ]),
                    h('div', { className: 'da-kpi k2' }, [
                      mission &&
                      mission.loss &&
                      (mission.loss.stopHoursEnriching || mission.loss.stopHoursPending)
                        ? h('i', {
                            className: 'da-kpi-spin',
                            title: '联机轨迹汇总中，非计划停机时长加载中',
                          })
                        : null,
                      h('div', { className: 'da-kpi-label' }, '今日非计划停机'),
                      h('div', { className: 'da-kpi-val' }, [
                        mission &&
                        mission.loss &&
                        mission.loss.unplannedStopHoursPlant != null
                          ? String(mission.loss.unplannedStopHoursPlant)
                          : '—',
                        h('small', null, 'h'),
                      ]),
                      h('div', { className: 'da-kpi-delta' }, (function () {
                        var loss = mission && mission.loss
                        if (
                          loss &&
                          (loss.stopHoursEnriching || loss.stopHoursPending)
                        ) {
                          return [
                            loss.stopHoursPending ? '汇总中，请稍候…' : '轨迹复核中…',
                            h('span', null, ' · 离线 ' + (summary.offline || 0) + ' 台'),
                          ]
                        }
                        var base =
                          String((loss && loss.stopDeviceCount) || 0) + ' 台有时长'
                        var delta = loss && loss.stopHoursDeltaVsYesterday
                        var vsY =
                          delta == null || !Number.isFinite(Number(delta))
                            ? '较昨日 —'
                            : Number(delta) === 0
                              ? '较昨日持平'
                              : Number(delta) > 0
                                ? '较昨日 +' + Number(delta) + 'h'
                                : '较昨日 ' + Number(delta) + 'h'
                        return [
                          base,
                          h('span', null, ' · ' + vsY),
                        ]
                      })()),
                    ]),
                    h('div', { className: 'da-kpi k3' }, [
                      h('div', { className: 'da-kpi-label' }, '活跃预警设备'),
                      h('div', { className: 'da-kpi-val' }, [
                        String(matrixActive),
                        h('small', null, '台'),
                      ]),
                      h('div', { className: 'da-kpi-delta down' }, [
                        matrixDown + ' 高危/停机',
                        h('span', null, ' · ' + matrixWarn + ' 预警（同矩阵）'),
                      ]),
                    ]),
                    h('div', { className: 'da-kpi k4' }, [
                      h('div', { className: 'da-kpi-label' }, '平均稼动 OEE'),
                      h('div', { className: 'da-kpi-val' }, [
                        avgOeePct != null
                          ? String(avgOeePct)
                          : String(
                              (mission && mission.collect && mission.collect.coveragePct) != null
                                ? mission.collect.coveragePct
                                : '—',
                            ),
                        h('small', null, '%'),
                      ]),
                      h('div', { className: 'da-kpi-delta' }, [
                        avgOeePct != null ? '来自 MES 稼动' : '联机覆盖率',
                        h('span', null, ' · 只读'),
                      ]),
                    ]),
                    h('div', { className: 'da-kpi k5' }, [
                      h('div', { className: 'da-kpi-label' }, 'AI 研判命中率'),
                      h('div', { className: 'da-kpi-val' }, [
                        String(
                          (mission &&
                            mission.rootCause &&
                            mission.rootCause.aiHitRatePct != null
                            ? mission.rootCause.aiHitRatePct
                            : 0),
                        ),
                        h('small', null, '%'),
                      ]),
                      h('div', { className: 'da-kpi-delta' }, [
                        '命中 ' +
                          String(
                            (mission && mission.rootCause && mission.rootCause.aiHits) || 0,
                          ),
                        h(
                          'span',
                          null,
                          ' · 研判 ' +
                            String(
                              (mission &&
                                mission.rootCause &&
                                mission.rootCause.aiJudges) ||
                                0,
                            ) +
                            ' 次',
                        ),
                      ]),
                    ]),
                  ]),
                  h('div', { className: 'da-panel' }, [
                    h('div', { className: 'da-panel-head' }, [
                      h('div', { className: 'da-panel-title' }, [
                        h('span', { className: 'bar' }),
                        '联机设备健康矩阵 ',
                        h(
                          'span',
                          { className: 'da-panel-sub' },
                          onlineN +
                            ' 台在线 / 共 ' +
                            devices.length +
                            ' 台（仅 MES 联机采样）· 点击查看',
                        ),
                      ]),
                      h('div', { className: 'da-legend' }, [
                        h('span', null, [h('i', { style: { background: '#12a150' } }), '正常']),
                        h('span', null, [h('i', { style: { background: '#e5a11a' } }), '预警']),
                        h('span', null, [h('i', { style: { background: '#d92d20' } }), '高危/停机']),
                      ]),
                    ]),
                    matrixLines.length
                      ? matrixLines.map(function (row) {
                          return h(
                            'div',
                            { className: 'da-matrix-row', key: row.line },
                            [
                              h('div', { className: 'da-mrow-name' }, row.line),
                              h('div', { className: 'da-mrow-sub' }, row.list.length + ' 台'),
                              h(
                                'div',
                                { className: 'da-cells' },
                                row.list.map(function (d) {
                                  var short =
                                    String(d.mesCode || d.id || '—').slice(-2) || '—'
                                  return h(
                                    'div',
                                    {
                                      key: d.id,
                                      className: 'da-cell ' + cellClassForDevice(d),
                                      title:
                                        d.id +
                                        ' · ' +
                                        d.name +
                                        ' · 健康 ' +
                                        ((d.health && d.health.score) || '—'),
                                      onClick: function () {
                                        peekDevice(d.id)
                                      },
                                    },
                                    short,
                                  )
                                }),
                              ),
                            ],
                          )
                        })
                      : h('div', { className: 'da-empty' }, '暂无设备'),
                  ]),
                  h('div', { className: 'da-grid-2', style: { gridTemplateColumns: '1fr 1fr' } }, [
                    (function () {
                      var mustRows =
                        (mission && mission.mustDecide && mission.mustDecide.slice()) || []
                      return h('div', { className: 'da-panel', key: 'must-decide' }, [
                        h('div', { className: 'da-panel-head' }, [
                          h('div', { className: 'da-panel-title' }, [
                            h('span', { className: 'bar' }),
                            '今日必断 ',
                            h(
                              'span',
                              { className: 'da-panel-sub' },
                              '高危 · 预测立即 · 待研判',
                            ),
                          ]),
                          h(
                            'span',
                            { className: 'da-tag blue' },
                            mustRows.length ? mustRows.length + ' 台' : '暂无',
                          ),
                        ]),
                        mustRows.length
                          ? h(
                              'div',
                              { className: 'da-must-list' },
                              mustRows.map(function (row) {
                                return h(
                                  'div',
                                  {
                                    className: 'da-must-item',
                                    key: 'must-' + row.deviceId + '-' + row.rank,
                                    onClick: function () {
                                      goMustDecide(row)
                                    },
                                  },
                                  [
                                    h(
                                      'div',
                                      { className: 'da-must-rank' },
                                      String(row.rank),
                                    ),
                                    h('div', null, [
                                      h(
                                        'div',
                                        { className: 'da-must-ask' },
                                        row.ask || row.name,
                                      ),
                                      h(
                                        'div',
                                        { className: 'da-must-why' },
                                        '为啥：' + (row.why || '—'),
                                      ),
                                      h(
                                        'div',
                                        { className: 'da-must-ignore' },
                                        '不管：' + (row.ifIgnore || '—'),
                                      ),
                                      h(
                                        'div',
                                        { className: 'da-must-src' },
                                        (row.sources || [])
                                          .map(function (s) {
                                            return h(
                                              'span',
                                              {
                                                className:
                                                  'da-tag ' +
                                                  (s === 'rca'
                                                    ? 'down'
                                                    : s === 'pdm'
                                                      ? 'warn'
                                                      : 'alert'),
                                                key: s,
                                              },
                                              mustSourceLabel(s),
                                            )
                                          })
                                          .concat([
                                            h(
                                              'span',
                                              {
                                                className: 'da-must-go',
                                                key: 'go',
                                              },
                                              row.action || '查看',
                                            ),
                                          ]),
                                      ),
                                    ]),
                                  ],
                                )
                              }),
                            )
                          : h(
                              'div',
                              { className: 'da-empty' },
                              '本班暂无必断项 · 可对照上方健康矩阵',
                            ),
                      ])
                    })(),
                    h('div', { className: 'da-panel' }, [
                      h('div', { className: 'da-panel-head' }, [
                        h('div', { className: 'da-panel-title' }, [
                          h('span', { className: 'bar' }),
                          '今日 AI 洞察',
                        ]),
                        h('span', { className: 'da-tag blue' }, '自动生成'),
                      ]),
                      h('div', { className: 'da-insight-stack' }, [
                        h('div', { className: 'da-ai-banner' }, [
                          h('div', { className: 'ai-mark' }, 'AI'),
                          h('div', null, [
                            h('h4', null, insightTitle),
                            h('p', null, insightBody),
                          ]),
                        ]),
                        (function () {
                          var loss = (mission && mission.loss) || {}
                          var byReason = loss.stopByReason || []
                          var byKind = loss.stopByKind || []
                          var byLine = loss.stopByLine || []
                          var focus = loss.stopFocusHint || ''
                          var plantH = Number(loss.unplannedStopHoursPlant || 0)
                          var primary =
                            byReason.length > 0 ? byReason : byKind
                          if (
                            !(plantH > 0) &&
                            !(primary && primary.length) &&
                            !loss.stopHoursPending
                          ) {
                            return null
                          }
                          var reasonColors = {
                            repair: 'repair',
                            offline: 'offline',
                            alarm: 'alarm',
                            stop_open: 'stop_open',
                            stop: 'stop',
                          }
                          return h(
                            'div',
                            { className: 'da-info-box', key: 'stop-struct' },
                            [
                              h('h5', null, '非计划停机结构'),
                              focus
                                ? h('p', { className: 'da-stop-focus' }, focus)
                                : loss.stopHoursPending
                                  ? h(
                                      'p',
                                      { className: 'da-stop-focus' },
                                      '联机轨迹汇总中，分类占比稍后给出…',
                                    )
                                  : null,
                              primary.length
                                ? h(
                                    'div',
                                    { className: 'da-stop-bar' },
                                    primary.map(function (s) {
                                      return h('i', {
                                        key: s.key,
                                        className:
                                          reasonColors[s.key] || 'stop',
                                        style: {
                                          width: Math.max(s.pct, 0) + '%',
                                        },
                                        title:
                                          s.label +
                                          ' ' +
                                          s.hours +
                                          'h · ' +
                                          s.pct +
                                          '%',
                                      })
                                    }),
                                  )
                                : null,
                              primary.length
                                ? h(
                                    'div',
                                    { className: 'da-stop-shares' },
                                    primary.map(function (s) {
                                      return h(
                                        'div',
                                        { className: 'item', key: s.key },
                                        [
                                          h('i', {
                                            className:
                                              'dot ' +
                                              (reasonColors[s.key] || 'stop'),
                                          }),
                                          s.label + ' ',
                                          h('b', null, s.hours + 'h'),
                                          h(
                                            'span',
                                            null,
                                            ' · ' +
                                              s.pct +
                                              '% · ' +
                                              s.deviceCount +
                                              ' 台',
                                          ),
                                        ],
                                      )
                                    }),
                                  )
                                : null,
                              byLine.length
                                ? h(
                                    'div',
                                    { className: 'da-stop-lines' },
                                    byLine.map(function (s) {
                                      return h('span', { key: s.key }, [
                                        s.label + ' ',
                                        h('b', null, s.hours + 'h'),
                                        ' · ' + s.pct + '%',
                                      ])
                                    }),
                                  )
                                : null,
                            ],
                          )
                        })(),
                        (function () {
                          var loss = (mission && mission.loss) || {}
                          var topDevs = loss.stopTopDevices || []
                          if (!topDevs.length) return null
                          return h(
                            'div',
                            { className: 'da-info-box', key: 'stop-top5' },
                            [
                              h('h5', null, '停机损失结构（今日）· Top5'),
                              topDevs.map(function (row, idx) {
                                return h(
                                  'div',
                                  {
                                    className: 'da-kv-row da-kv-click',
                                    key: row.deviceId || idx,
                                    title: '查看 ' + row.name,
                                    onClick: function () {
                                      if (row.deviceId) peekDevice(row.deviceId)
                                    },
                                  },
                                  [
                                    h(
                                      'span',
                                      null,
                                      idx + 1 + '. ' + (row.name || row.deviceId),
                                    ),
                                    h(
                                      'b',
                                      null,
                                      row.hours + 'h · ' + row.pct + '%',
                                    ),
                                  ],
                                )
                              }),
                            ],
                          )
                        })(),
                        riskStructure.some(function (r) {
                          return r.n > 0
                        })
                          ? h('div', { className: 'da-info-box' }, [
                              h('h5', null, '本班非计划相关'),
                              riskStructure.map(function (row) {
                                return h(
                                  'div',
                                  { className: 'da-kv-row', key: row.label },
                                  [
                                    h('span', null, row.label),
                                    h(
                                      'b',
                                      null,
                                      row.n + ' 台 · ' + row.pct + '%',
                                    ),
                                  ],
                                )
                              }),
                            ])
                          : null,
                        h('div', { className: 'da-info-box ok' }, [
                          h('h5', null, '建议动作'),
                          h('p', null, [
                            actionCaseBody,
                            topDecide
                              ? h(
                                  'b',
                                  null,
                                  ' 点「' +
                                    topDecide.name +
                                    '」进根因研判。',
                                )
                              : null,
                          ]),
                        ]),
                      ]),
                    ]),
                  ]),
                  h(
                    'div',
                    { className: 'da-foot-note' },
                    'MES 只读 · 总览仅含成型/钻机联机有采样的设备 · 无采集不展示',
                  ),
                ])
              })()
            : null,

          tab === 'plan'
            ? (function () {
                var pageSize = 10
                var pages = Math.max(1, Math.ceil((repairTotal || 0) / pageSize))
                var steps = [
                  '读取维修工单',
                  '知识库 AI 诊断',
                  '历史相似工单',
                  '证据交叉印证',
                  '结论与方案',
                ]
                var pipeDone = !!repairDiag && !repairBusy
                var canRun = !!(repairSel && repairSel.diagnosable && !repairBusy)

                function ticketTag(t) {
                  if (!t.diagnosable) return { cls: 'grey', text: '缺描述' }
                  if (t.urgent) return { cls: 'down', text: '紧急' }
                  if (/维修中/.test(t.statusName || '')) return { cls: 'alert', text: '维修中' }
                  if (/已派工/.test(t.statusName || '')) return { cls: 'warn', text: '已派工' }
                  if (/待派工/.test(t.statusName || '')) return { cls: 'warn', text: '待派工' }
                  return { cls: 'warn', text: t.statusName || '待修' }
                }

                function compactEvidenceText(s) {
                  return String(s || '')
                    .replace(/\r\n/g, '\n')
                    .replace(/[ \t]+\n/g, '\n')
                    .replace(/\n{3,}/g, '\n\n')
                    .trim()
                }

                function evidenceBlocks() {
                  var out = []
                  // 结论区=结构化根因/方案；证据区=原文 + 相似单，避免同一句话抄两遍
                  if (
                    repairDiag &&
                    repairDiag.kb &&
                    repairDiag.kb.rawSummary
                  ) {
                    var kbHit =
                      repairDiag.kb.hit === true
                    var kbBody = compactEvidenceText(repairDiag.kb.rawSummary)
                    if (kbBody) {
                      out.push({
                        key: 'kb-raw',
                        title: kbHit
                          ? '知识库诊断原文'
                          : '知识库诊断原文（未命中可施工条目）',
                        body: kbBody,
                      })
                    }
                  }
                  ;(repairDiag && repairDiag.similar ? repairDiag.similar : [])
                    .slice(0, 3)
                    .forEach(function (s, i) {
                      out.push({
                        key: 'h' + i,
                        title:
                          '相似工单（' +
                          s.why +
                          ' · ' +
                          Math.round(s.score * 100) +
                          '%）',
                        body: compactEvidenceText(
                          s.ticket.faultDesc || s.ticket.faultName || '—',
                        ),
                      })
                    })
                  return out
                }

                return h('div', { key: 'rca-repair' }, [
                  h('div', { className: 'da-page-head' }, [
                    h('div', null, [
                      h('h1', null, '故障根因智能研判'),
                      h(
                        'p',
                        null,
                        '维修知识库 AI 诊断 + MES 历史相似工单 → 带证据链的根因与方案（不瞎编）',
                      ),
                    ]),
                    h('div', { className: 'da-head-actions' }, [
                      h('span', { className: 'da-chip' }, 'MES 只读 · 不生成工单'),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'da-btn primary',
                          disabled: !canRun,
                          onClick: function () {
                            runRepairDiag()
                          },
                        },
                        repairBusy ? '研判中…' : '重新研判',
                      ),
                    ]),
                  ]),
                  pdmRcaHandoff
                    ? h(
                        'div',
                        {
                          className: 'da-ai-banner',
                          key: 'rca-handoff',
                          style: { marginBottom: 12 },
                        },
                        [
                          h(
                            'div',
                            { className: 'ai-mark' },
                            pdmRcaHandoff.from === 'drawer' ? '画像' : '预测',
                          ),
                          h('div', { style: { flex: 1, minWidth: 0 } }, [
                            h(
                              'h4',
                              null,
                              (pdmRcaHandoff.from === 'drawer'
                                ? '来自设备画像 · '
                                : '来自预测性维护 · ') +
                                (pdmRcaHandoff.equipmentName ||
                                  pdmRcaHandoff.equipmentCode ||
                                  '设备'),
                            ),
                            h(
                              'p',
                              null,
                              (pdmRcaHandoff.reasonSummary
                                ? '依据：' + pdmRcaHandoff.reasonSummary + '。'
                                : '') +
                                (pdmRcaHandoff.scheduleWindowHint
                                  ? '可排窗：' + pdmRcaHandoff.scheduleWindowHint + '。'
                                  : '') +
                                (pdmRcaHandoff.actionHint
                                  ? '建议：' + pdmRcaHandoff.actionHint
                                  : '') +
                                (repairSel
                                  ? ''
                                  : ' 当前队列未命中该机开修单时，请先到 MES 报修（仅待派工/已派工/维修中可研判）。'),
                            ),
                          ]),
                          h(
                            'button',
                            {
                              type: 'button',
                              className: 'da-btn sm',
                              onClick: function () {
                                setPdmRcaHandoff(null)
                              },
                            },
                            '关闭',
                          ),
                        ],
                      )
                    : null,
                  h('div', { className: 'da-rca-layout' }, [
                    h('div', null, [
                      h('div', { className: 'da-panel da-rca-queue' }, [
                        h('div', { className: 'da-panel-head', style: { marginBottom: 10 } }, [
                          h('div', { className: 'da-panel-title', style: { fontSize: '12.5px' } }, [
                            h('span', { className: 'bar' }),
                            '待研判队列',
                            h(
                              'span',
                              { className: 'da-tag down', style: { marginLeft: 'auto' } },
                              String(repairTotal || 0) + ' 单',
                            ),
                          ]),
                        ]),
                        repairLoading
                          ? h('div', { className: 'da-empty' }, [
                              h('div', { className: 'da-spin' }),
                              h('div', null, '正在拉取 MES 待维修工单…'),
                            ])
                          : repairList.length
                            ? repairList.map(function (t) {
                                var tg = ticketTag(t)
                                var hasDesc = !!(t.faultDesc && String(t.faultDesc).trim())
                                return h(
                                  'div',
                                  {
                                    key: t.id,
                                    className:
                                      'da-case-item' +
                                      (repairSel && repairSel.id === t.id ? ' on' : '') +
                                      (!t.diagnosable ? ' dim' : ''),
                                    onClick: function () {
                                      selectRepairTicket(t)
                                    },
                                  },
                                  [
                                    h('div', { className: 'c-top' }, [
                                      h(
                                        'span',
                                        { className: 'c-id', title: t.equipmentCode },
                                        t.equipmentCode || '—',
                                      ),
                                      h('span', { className: 'da-tag ' + tg.cls }, tg.text),
                                    ]),
                                    h(
                                      'div',
                                      { className: 'c-name' },
                                      t.equipmentName +
                                        (t.faultName ? ' · ' + t.faultName : ''),
                                    ),
                                    h(
                                      'div',
                                      {
                                        className:
                                          'c-desc' + (hasDesc ? '' : ' missing'),
                                      },
                                      hasDesc
                                        ? t.faultDesc
                                        : '无故障描述（MES 未填报修说明）· 不可研判',
                                    ),
                                  ],
                                )
                              })
                            : h(
                                'div',
                                { className: 'da-empty' },
                                '近 30 天无未闭环维修单',
                              ),
                        h('div', { className: 'da-pager-bar' }, [
                          h(
                            'span',
                            { className: 'muted' },
                            '第 ' +
                              repairPage +
                              '/' +
                              pages +
                              ' 页 · 每页 ' +
                              pageSize +
                              ' 条',
                          ),
                          h('div', { style: { display: 'flex', gap: 6 } }, [
                            h(
                              'button',
                              {
                                type: 'button',
                                className: 'da-btn sm',
                                disabled: repairPage <= 1 || repairLoading,
                                onClick: function () {
                                  loadOpenRepairs(repairPage - 1)
                                },
                              },
                              '上一页',
                            ),
                            h(
                              'button',
                              {
                                type: 'button',
                                className: 'da-btn sm',
                                disabled: repairPage >= pages || repairLoading,
                                onClick: function () {
                                  loadOpenRepairs(repairPage + 1)
                                },
                              },
                              '下一页',
                            ),
                          ]),
                        ]),
                      ]),
                    ]),
                    h('div', { className: 'da-rca-main' }, [
                      !repairSel
                        ? h(
                            'div',
                            { className: 'da-panel' },
                            h('div', { className: 'da-empty' }, '请从左侧选择一条 MES 待维修工单'),
                          )
                        : h('div', { className: 'da-panel' }, [
                            h('div', { className: 'da-panel-head', key: 'ph' }, [
                              h('div', { className: 'da-panel-title' }, [
                                h('span', { className: 'bar' }),
                                '研判工作台',
                              ]),
                              h(
                                'span',
                                {
                                  className:
                                    'da-tag ' +
                                    (pipeDone ? 'ok' : repairBusy ? 'blue' : 'grey'),
                                },
                                pipeDone ? '已完成' : repairBusy ? '运行中' : '待运行',
                              ),
                            ]),
                            (function () {
                              var tg = ticketTag(repairSel)
                              var hasDesc = !!(
                                repairSel.faultDesc && String(repairSel.faultDesc).trim()
                              )
                              return h(
                                'div',
                                { className: 'da-rca-ticket', key: 'ticket' },
                                [
                                  h(
                                    'span',
                                    { className: 'tk-name' },
                                    repairSel.equipmentName || repairSel.equipmentCode || '—',
                                  ),
                                  h('div', { className: 'tk-meta' }, [
                                    h(
                                      'span',
                                      { className: 'da-tag blue' },
                                      repairSel.equipmentCode || '无编码',
                                    ),
                                    repairSel.faultName
                                      ? h(
                                          'span',
                                          { className: 'da-tag grey' },
                                          repairSel.faultName,
                                        )
                                      : null,
                                    h('span', { className: 'da-tag ' + tg.cls }, tg.text),
                                    repairSel.repairCode
                                      ? h(
                                          'span',
                                          { className: 'da-tag grey' },
                                          repairSel.repairCode,
                                        )
                                      : null,
                                  ]),
                                  h(
                                    'div',
                                    {
                                      className: 'tk-desc' + (hasDesc ? '' : ' missing'),
                                    },
                                    hasDesc
                                      ? repairSel.faultDesc
                                      : '无故障描述（MES 未填报修说明）· 不可研判',
                                  ),
                                ],
                              )
                            })(),
                            repairBusy
                              ? h(
                                  'div',
                                  { className: 'da-ai-run', key: 'ai-run' },
                                  [
                                    h('div', { className: 'da-ai-run-head' }, [
                                      h('div', { className: 'da-ai-orb' }, 'AI'),
                                      h('div', { style: { flex: 1, minWidth: 0 } }, [
                                        h(
                                          'div',
                                          { className: 'da-ai-run-title' },
                                          'AI 正在研判…',
                                        ),
                                        h(
                                          'div',
                                          { className: 'da-ai-run-sub' },
                                          (function () {
                                            var cur =
                                              Math.max(
                                                0,
                                                Math.min(
                                                  steps.length - 1,
                                                  Number(pipeStep) || 0,
                                                ),
                                              )
                                            return (
                                              '当前步骤：' +
                                              steps[cur] +
                                              '（' +
                                              (cur + 1) +
                                              '/' +
                                              steps.length +
                                              '）· 知识库 + 相似工单双源处理中'
                                            )
                                          })(),
                                        ),
                                      ]),
                                    ]),
                                    h(
                                      'div',
                                      { className: 'da-pipeline' },
                                      steps.map(function (label, i) {
                                        var cls = 'da-step'
                                        if (pipeStep > i) cls += ' done'
                                        else if (pipeStep === i) cls += ' run'
                                        return h(
                                          'div',
                                          { className: cls, key: 's' + i },
                                          [
                                            h(
                                              'i',
                                              { className: 'da-step-n' },
                                              i + 1,
                                            ),
                                            h(
                                              'span',
                                              { className: 'da-step-t' },
                                              label,
                                            ),
                                          ],
                                        )
                                      }),
                                    ),
                                    h(
                                      'div',
                                      {
                                        className: 'da-muted',
                                        style: {
                                          position: 'relative',
                                          zIndex: 1,
                                          fontSize: '12px',
                                          color: 'var(--brand)',
                                          fontWeight: 600,
                                        },
                                      },
                                      '处理日志将在返回后逐行输出（仅一遍）…',
                                    ),
                                  ],
                                )
                              : pipeDone
                                ? h(
                                    'div',
                                    { className: 'da-pipe-done', key: 'pipe' },
                                    [
                                      '流水线已完成',
                                      h(
                                        'span',
                                        null,
                                        '知识库诊断 → 相似工单 → 交叉印证 → 结论与方案',
                                      ),
                                    ],
                                  )
                                : h(
                                    'div',
                                    { className: 'da-pipeline', key: 'pipe' },
                                    steps.map(function (label, i) {
                                      return h(
                                        'div',
                                        { className: 'da-step', key: 's' + i },
                                        [
                                          h(
                                            'i',
                                            { className: 'da-step-n' },
                                            i + 1,
                                          ),
                                          h(
                                            'span',
                                            { className: 'da-step-t' },
                                            label,
                                          ),
                                        ],
                                      )
                                    }),
                                  ),
                            !repairBusy &&
                            (thinkLines.length || thinkStreaming)
                              ? h(
                                  'div',
                                  {
                                    className:
                                      'da-think' +
                                      (pipeDone && !thinkStreaming
                                        ? ' done'
                                        : ''),
                                    key: 'think',
                                  },
                                  [
                                    h('div', { className: 'da-think-title' }, [
                                      h('i'),
                                      thinkStreaming
                                        ? 'AI 处理过程（逐行输出中…）'
                                        : pipeDone
                                          ? 'AI 处理过程（可回看）'
                                          : 'AI 思考过程',
                                    ]),
                                    thinkLines.map(function (line, li, arr) {
                                      var live =
                                        thinkStreaming && li === arr.length - 1
                                      return h(
                                        'div',
                                        {
                                          className:
                                            'da-think-line' +
                                            (live ? ' live' : ''),
                                          key: 'tl-' + li + '-' + line.slice(0, 12),
                                        },
                                        (live ? '▸ ' : '') + line,
                                      )
                                    }),
                                    thinkStreaming
                                      ? h(
                                          'div',
                                          {
                                            className: 'da-think-line live',
                                            key: 'tl-cursor',
                                          },
                                          '▍',
                                        )
                                      : null,
                                  ],
                                )
                              : null,
                            repairBusy
                              ? h('div', { className: 'da-skel', key: 'skel' }, [
                                  h('div', { className: 'da-skel-line lg' }),
                                  h('div', { className: 'da-skel-line md' }),
                                  h('div', { className: 'da-skel-line sm' }),
                                  h('div', {
                                    className: 'da-skel-line lg',
                                    style: { height: 72 },
                                  }),
                                ])
                              : null,
                            !repairBusy && !repairDiag
                              ? h(
                                  'div',
                                  { className: 'da-ai-banner', key: 'ban2' },
                                  [
                                    h('div', { className: 'ai-mark' }, 'AI'),
                                    h('div', null, [
                                      h(
                                        'h4',
                                        null,
                                        repairSel.diagnosable
                                          ? '尚未运行研判'
                                          : '缺少故障描述，无法研判',
                                      ),
                                      h(
                                        'p',
                                        null,
                                        repairSel.diagnosable
                                          ? '点右上角「重新研判」：知识库诊断 + 历史相似单；无命中只标缺口，不编造根因。'
                                          : '请先在 MES 补全报修说明（CREPAIR_DESC）后再研判。',
                                      ),
                                    ]),
                                  ],
                                )
                              : null,
                            repairBusy
                              ? null
                              : h('div', { className: 'da-rca-flow', key: 'flow' }, [
                              (function () {
                                var causes =
                                  (repairDiag && repairDiag.rootCauses) || []
                                var kbHit =
                                  repairDiag &&
                                  repairDiag.kb &&
                                  repairDiag.kb.hit === true
                                var simN =
                                  (repairDiag &&
                                    repairDiag.similar &&
                                    repairDiag.similar.length) ||
                                  0
                                var topCause =
                                  causes[0] && causes[0].cause
                                    ? String(causes[0].cause).trim()
                                    : ''
                                var summary = repairDiag
                                  ? String(repairDiag.summary || '').trim()
                                  : ''
                                if (!repairDiag) {
                                  return h(
                                    'div',
                                    { className: 'da-rca-block', key: 'verdict' },
                                    [
                                      h('div', { className: 'da-rca-sec-h' }, [
                                        h('div', { className: 'ttl' }, '研判结论'),
                                      ]),
                                      h(
                                        'div',
                                        { className: 'da-muted' },
                                        '运行研判后显示结论与方案',
                                      ),
                                    ],
                                  )
                                }
                                return h(
                                  'div',
                                  { className: 'da-rca-verdict', key: 'verdict' },
                                  [
                                    h('div', { className: 'da-rca-verdict-head' }, [
                                      h('div', { className: 'vh-ai' }, 'AI'),
                                      h(
                                        'span',
                                        { className: 'vh-title' },
                                        '研判结论',
                                      ),
                                      h('div', { className: 'ai-stats' }, [
                                        h(
                                          'span',
                                          { className: 'ai-stat' },
                                          '置信 ' + pct(repairDiag.confidence),
                                        ),
                                        h(
                                          'span',
                                          {
                                            className:
                                              'ai-stat' + (kbHit ? '' : ' miss'),
                                          },
                                          kbHit ? '知识库已命中' : '知识库未命中',
                                        ),
                                        h(
                                          'span',
                                          { className: 'ai-stat' },
                                          '相似 ' + simN + ' 条',
                                        ),
                                      ]),
                                    ]),
                                    h('div', { className: 'da-rca-verdict-body' }, [
                                      (function () {
                                        // 不再展示「可能根因」排序列表；一句话结论即可，细节看证据链
                                        var oneLine = summary || topCause || ''
                                        if (oneLine) {
                                          return h(
                                            'div',
                                            {
                                              style: {
                                                marginBottom: 12,
                                                fontSize: '13.5px',
                                                color: 'var(--ink)',
                                                fontWeight: 700,
                                                lineHeight: 1.55,
                                              },
                                            },
                                            oneLine,
                                          )
                                        }
                                        if (!repairDiag.kbMissGuide) {
                                          return h(
                                            'div',
                                            {
                                              className: 'da-muted',
                                              style: { marginBottom: 8 },
                                            },
                                            '暂无可用结论（知识库未命中可施工条目时不编造）',
                                          )
                                        }
                                        return null
                                      })(),
                                      (function () {
                                        var guide = repairDiag.kbMissGuide || null
                                        if (!guide) return null
                                        var sims = guide.similar || []
                                        return h(
                                          'div',
                                          { className: 'da-kb-miss', key: 'kb-miss' },
                                          [
                                            h(
                                              'h5',
                                              null,
                                              guide.title || '知识库未命中',
                                            ),
                                            h(
                                              'p',
                                              { className: 'miss-reason' },
                                              guide.reason || '',
                                            ),
                                            (guide.missing || []).length
                                              ? h('div', { className: 'miss-sec' }, [
                                                  h('div', { className: 'lab' }, '缺什么'),
                                                  h(
                                                    'ul',
                                                    null,
                                                    guide.missing.map(function (m, mi) {
                                                      return h(
                                                        'li',
                                                        { key: 'miss' + mi },
                                                        m,
                                                      )
                                                    }),
                                                  ),
                                                ])
                                              : null,
                                            (guide.suggest || []).length
                                              ? h('div', { className: 'miss-sec' }, [
                                                  h(
                                                    'div',
                                                    { className: 'lab' },
                                                    '建议补什么',
                                                  ),
                                                  h(
                                                    'ul',
                                                    null,
                                                    guide.suggest.map(function (s, si) {
                                                      return h(
                                                        'li',
                                                        { key: 'sug' + si },
                                                        s,
                                                      )
                                                    }),
                                                  ),
                                                ])
                                              : null,
                                            h('div', { className: 'miss-sec' }, [
                                              h(
                                                'div',
                                                { className: 'lab' },
                                                sims.length
                                                  ? '相似单对照（Top ' +
                                                      sims.length +
                                                      '）'
                                                  : '相似单对照',
                                              ),
                                              sims.length
                                                ? sims.map(function (s, si) {
                                                    return h(
                                                      'div',
                                                      {
                                                        className: 'sim-row',
                                                        key:
                                                          'sim' +
                                                          (s.repairCode || si),
                                                      },
                                                      [
                                                        h('div', null, [
                                                          h(
                                                            'b',
                                                            null,
                                                            (s.repairCode || '—') +
                                                              ' · ' +
                                                              (s.equipmentName ||
                                                                '—'),
                                                          ),
                                                          ' · ' +
                                                            (s.faultName || '未分类'),
                                                        ]),
                                                        h(
                                                          'div',
                                                          null,
                                                          s.faultDesc
                                                            ? s.faultDesc
                                                            : '（无描述）',
                                                        ),
                                                        h(
                                                          'div',
                                                          { className: 'sim-meta' },
                                                          '相关 ' +
                                                            Math.round(
                                                              Number(s.score || 0) *
                                                                100,
                                                            ) +
                                                            '%' +
                                                            (s.why
                                                              ? ' · ' + s.why
                                                              : ''),
                                                        ),
                                                      ],
                                                    )
                                                  })
                                                : h(
                                                    'div',
                                                    {
                                                      className: 'da-muted',
                                                      style: { fontSize: '11.5px' },
                                                    },
                                                    '暂无达标相似单；请先按上方建议补全描述后再研判',
                                                  ),
                                            ]),
                                          ],
                                        )
                                      })(),
                                      (function () {
                                        var sols = (
                                          repairDiag.solutions || []
                                        ).filter(function (s) {
                                          var t = String((s && s.step) || '').trim()
                                          return t && !/^参考工单/.test(t)
                                        })
                                        if (!sols.length) {
                                          if (repairDiag.kbMissGuide) return null
                                          return h(
                                            'div',
                                            {
                                              className: 'da-muted',
                                              style: { marginTop: 8 },
                                            },
                                            '无解决方案可展示（「暂无步骤 / 安全提示」不算方案）',
                                          )
                                        }
                                        return h(
                                          'div',
                                          {
                                            className: 'da-info-box ok',
                                            key: 'sols',
                                          },
                                          [
                                            h('h5', null, '解决方案'),
                                            h(
                                              'ul',
                                              null,
                                              sols.map(function (s, si) {
                                                return h(
                                                  'li',
                                                  { key: 'sol' + si },
                                                  s.step,
                                                )
                                              }),
                                            ),
                                          ],
                                        )
                                      })(),
                                      repairDiag.gaps && repairDiag.gaps.length
                                        ? h(
                                            'div',
                                            {
                                              className: 'da-info-box',
                                              style: {
                                                marginTop: 10,
                                                background: '#fff9f2',
                                                borderColor: '#f6e3c8',
                                              },
                                            },
                                            [
                                              h(
                                                'h5',
                                                { style: { color: '#b5700c' } },
                                                '证据缺口',
                                              ),
                                              h(
                                                'ul',
                                                null,
                                                repairDiag.gaps.map(function (g, gi) {
                                                  return h(
                                                    'li',
                                                    { key: 'g' + gi },
                                                    g,
                                                  )
                                                }),
                                              ),
                                            ],
                                          )
                                        : null,
                                    ]),
                                  ],
                                )
                              })(),
                              (function () {
                                var blocks = evidenceBlocks()
                                var kbEv = null
                                var simEvs = []
                                blocks.forEach(function (ev) {
                                  if (ev.key === 'kb-raw') kbEv = ev
                                  else simEvs.push(ev)
                                })
                                if (!repairDiag) {
                                  return h(
                                    'div',
                                    { className: 'da-rca-block', key: 'ev-empty' },
                                    [
                                      h('div', { className: 'da-rca-sec-h' }, [
                                        h('div', { className: 'ttl' }, '证据链'),
                                      ]),
                                      h(
                                        'div',
                                        { className: 'da-muted' },
                                        '运行研判后，知识库原文与相似工单显示在此',
                                      ),
                                    ],
                                  )
                                }
                                if (!blocks.length) {
                                  return h(
                                    'div',
                                    { className: 'da-rca-block', key: 'ev-none' },
                                    [
                                      h('div', { className: 'da-rca-sec-h' }, [
                                        h('div', { className: 'ttl' }, '证据链'),
                                      ]),
                                      h(
                                        'div',
                                        { className: 'da-muted' },
                                        '双源均无命中，不展示臆测证据',
                                      ),
                                    ],
                                  )
                                }
                                var solo = !kbEv || !simEvs.length
                                return h(
                                  'div',
                                  { className: 'da-rca-block', key: 'evidence' },
                                  [
                                    h('div', { className: 'da-rca-sec-h' }, [
                                      h('div', { className: 'ttl' }, '证据链'),
                                      h(
                                        'span',
                                        { className: 'hint' },
                                        '原文与相似单可核对',
                                      ),
                                    ]),
                                    h(
                                      'div',
                                      {
                                        className:
                                          'da-rca-ev-grid' + (solo ? ' solo' : ''),
                                      },
                                      [
                                        kbEv
                                          ? h(
                                              'div',
                                              {
                                                className: 'da-evidence kb',
                                                key: 'kb-raw',
                                              },
                                              [
                                                h(
                                                  'div',
                                                  { className: 'ev-cap' },
                                                  kbEv.title,
                                                ),
                                                h(
                                                  'div',
                                                  { className: 'da-desc-box' },
                                                  kbEv.body,
                                                ),
                                              ],
                                            )
                                          : null,
                                        simEvs.length
                                          ? h(
                                              'div',
                                              {
                                                className: 'da-rca-sim-stack',
                                                key: 'sims',
                                              },
                                              simEvs.map(function (ev) {
                                                return h(
                                                  'div',
                                                  {
                                                    className: 'da-evidence',
                                                    key: ev.key,
                                                  },
                                                  [
                                                    h('i', {
                                                      className: 'da-ev-dot',
                                                    }),
                                                    h('div', null, [
                                                      h('b', null, ev.title),
                                                      h(
                                                        'div',
                                                        { className: 'da-muted' },
                                                        ev.body,
                                                      ),
                                                    ]),
                                                  ],
                                                )
                                              }),
                                            )
                                          : null,
                                      ],
                                    ),
                                  ],
                                )
                              })(),
                            ]),
                            h('div', { className: 'da-adopt-bar', key: 'adopt' }, [
                              (function () {
                                var adoptKey = adoptRepairKey(repairDiag, repairSel)
                                var adopted = !!(adoptKey && repairAdopted[adoptKey])
                                var canAdopt =
                                  !!repairDiag &&
                                  !repairBusy &&
                                  !repairAdoptBusy &&
                                  !adopted &&
                                  ((repairDiag.rootCauses || []).length > 0 ||
                                    (repairDiag.solutions || []).length > 0)
                                return h(
                                  'button',
                                  {
                                    type: 'button',
                                    className: 'da-btn sm ok',
                                    disabled: !canAdopt,
                                    onClick: adoptAiDiagnose,
                                  },
                                  adopted ? '已采纳' : '采纳 AI 研判',
                                )
                              })(),
                              h(
                                'span',
                                { className: 'da-muted' },
                                '采纳后计入驾驶舱「AI 研判命中率」· AI 仅建议，最终由设备工程师确认',
                              ),
                            ]),
                          ]),
                    ]),
                  ]),
                ])
              })()
            : null,

          tab === 'reports'
            ? (function () {
                var sum = pdmSummary || (mission && mission.pdm) || {}
                var workshops = Array.from(
                  new Set(
                    (pdmWsOpts || [])
                      .concat(
                        devices.map(function (d) {
                          return d.line
                        }),
                      )
                      .concat(
                        (pdmBadActors || []).map(function (a) {
                          return a.workshop
                        }),
                      )
                      .filter(function (w) {
                        return isPdmWorkshopOption(w)
                      }),
                  ),
                ).sort(function (a, b) {
                  return String(a).localeCompare(String(b), 'zh')
                })
                function priCls(p) {
                  return p === 'high' ? 'down' : p === 'medium' ? 'alert' : 'warn'
                }
                function buildCalDays() {
                  var weekdays = ['日', '一', '二', '三', '四', '五', '六']
                  var base = new Date()
                  try {
                    var parts = new Intl.DateTimeFormat('en-CA', {
                      timeZone: 'Asia/Shanghai',
                      year: 'numeric',
                      month: '2-digit',
                      day: '2-digit',
                    })
                      .format(base)
                      .split('-')
                      .map(Number)
                    base = new Date(parts[0], parts[1] - 1, parts[2])
                  } catch (e) {}
                  var buckets = [[], [], [], [], [], [], []]
                  ;(pdmCal || []).forEach(function (it) {
                    var w = Math.max(0, Math.min(6, Number(it.windowDays) || 0))
                    buckets[w].push(it)
                  })
                  return buckets.map(function (items, offset) {
                    var d = new Date(base.getFullYear(), base.getMonth(), base.getDate() + offset)
                    var md =
                      String(d.getMonth() + 1).padStart(2, '0') +
                      '/' +
                      String(d.getDate()).padStart(2, '0')
                    var title =
                      offset === 0 ? '今天' : offset === 1 ? '明天' : '周' + weekdays[d.getDay()]
                    var counts = { maintain: 0, inspect: 0, repair_risk: 0, high: 0 }
                    items.forEach(function (it) {
                      if (counts[it.kind] != null) counts[it.kind] += 1
                      if (it.priority === 'high') counts.high += 1
                    })
                    return {
                      offset: offset,
                      title: title,
                      md: md,
                      items: items,
                      counts: counts,
                    }
                  })
                }
                var calDays = buildCalDays()
                var dayMode = pdmCalDay != null && pdmCalDay >= 0 && pdmCalDay <= 6
                var dayItems = dayMode ? (calDays[pdmCalDay] && calDays[pdmCalDay].items) || [] : null
                var viewItems = dayMode
                  ? dayItems.slice((pdmPage - 1) * PDM_PAGE_SIZE, pdmPage * PDM_PAGE_SIZE)
                  : pdmList
                var viewTotal = dayMode ? dayItems.length : pdmTotal || sum.total || 0
                var viewPages = Math.max(1, Math.ceil(viewTotal / PDM_PAGE_SIZE) || 1)
                var viewPage = Math.min(viewPages, Math.max(1, pdmPage || 1))
                if (dayMode && viewPage !== pdmPage && viewItems.length === 0 && viewTotal > 0) {
                  /* page 越界时下一轮渲染会纠正；此处用安全页切片 */
                  viewItems = dayItems.slice((viewPage - 1) * PDM_PAGE_SIZE, viewPage * PDM_PAGE_SIZE)
                }
                var dayFocus = dayMode ? calDays[pdmCalDay] : null

                var loopMesOpen =
                  (pdmLoop && pdmLoop.mesOpen != null ? pdmLoop.mesOpen : sum.total) || 0
                var actors = pdmBadActors || []
                var actorTicketSum = actors.reduce(function (n, a) {
                  return n + (Number(a.ticketCount) || 0)
                }, 0)
                var topActor = actors.length ? actors[0] : null
                var topSharePct =
                  topActor && actorTicketSum > 0
                    ? Math.round((Number(topActor.ticketCount) / actorTicketSum) * 100)
                    : 0
                var riskPieOption =
                  actors.length > 0
                    ? {
                        animationDuration: 400,
                        color: [
                          '#c6511c',
                          '#e07a3a',
                          '#1554d1',
                          '#0d8a44',
                          '#b57a05',
                          '#667085',
                          '#0e6e8f',
                          '#7c3aed',
                        ],
                        tooltip: {
                          trigger: 'item',
                          formatter: '{b}<br/>报修 {c} 次（{d}%）',
                        },
                        series: [
                          {
                            type: 'pie',
                            radius: ['48%', '72%'],
                            center: ['50%', '52%'],
                            avoidLabelOverlap: true,
                            itemStyle: { borderColor: '#fff', borderWidth: 2 },
                            label: {
                              formatter: '{b}\n{d}%',
                              fontSize: 10,
                              color: '#475467',
                            },
                            labelLine: { length: 8, length2: 6 },
                            data: actors.map(function (a) {
                              return {
                                name: a.equipmentName || a.equipmentCode,
                                value: Number(a.ticketCount) || 0,
                              }
                            }),
                          },
                        ],
                      }
                    : null
                var riskPieKey =
                  'risk-pie-' +
                  actors
                    .map(function (a) {
                      return a.equipmentCode + ':' + a.ticketCount
                    })
                    .join('|')

                return h('div', { key: 'pdm-proto' }, [
                h('div', { className: 'da-page-head' }, [
                  h('div', null, [
                    h('h1', null, '预测性维护'),
                    h(
                      'p',
                      null,
                      pdmView === 'risk'
                        ? '近 30 天设备风险占比 + 维修风险行动队列（规则旁证，非寿命模型）· 只读'
                        : 'MES 保养 / 点检日历待办 · 只读合表排程',
                    ),
                  ]),
                  h('div', { className: 'da-head-actions' }, [
                    h(
                      'span',
                      { className: 'da-chip' },
                      pdmView === 'risk' ? '风险预警' : '日历排程',
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'da-btn',
                        disabled: pdmLoading || busy === 'pdm-sum',
                        onClick: function () {
                          setBusy('pdm-sum')
                          api('/api/pdm/summary', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({
                              kind: pdmKind === 'all' ? undefined : pdmKind,
                              maxWindowDays: Number(pdmWin) || 7,
                            }),
                          })
                            .then(function (data) {
                              setPdmBrief({
                                items: data.items || [],
                                summary: data.summary || null,
                                asOf: data.asOf || '',
                                markdown: data.markdown || '',
                              })
                              flashToast(true, '已生成排程摘要')
                            })
                            .catch(function (e) {
                              flashToast(false, String(e.message || e))
                            })
                            .finally(function () {
                              setBusy('')
                            })
                        },
                      },
                      busy === 'pdm-sum' ? '生成中…' : '生成排程摘要',
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'da-btn primary',
                        onClick: function () {
                          loadPdmSchedule(pdmPage)
                        },
                      },
                      pdmLoading ? '刷新中…' : '刷新',
                    ),
                  ]),
                ]),
                h(
                  'div',
                  { className: 'da-kpi-grid da-pdm-loop-bar', key: 'pdm-loop-bar' },
                  [
                    h('div', { className: 'da-kpi' }, [
                      h('div', { className: 'da-kpi-label' }, 'MES 待办'),
                      h('div', { className: 'da-kpi-val' }, String(loopMesOpen)),
                      h('div', { className: 'da-kpi-delta' }, '实时库存 · 不进闭环'),
                    ]),
                    h('div', { className: 'da-kpi k2' }, [
                      h('div', { className: 'da-kpi-label' }, 'AI 建议'),
                      h(
                        'div',
                        { className: 'da-kpi-val' },
                        String((pdmLoop && pdmLoop.suggestions) || 0),
                      ),
                      h('div', { className: 'da-kpi-delta' }, '逾期 / 维修风险'),
                    ]),
                    h('div', { className: 'da-kpi' }, [
                      h('div', { className: 'da-kpi-label' }, '采纳率'),
                      h(
                        'div',
                        { className: 'da-kpi-val' },
                        [
                          String((pdmLoop && pdmLoop.adoptRatePct) || 0),
                          h('small', null, '%'),
                        ],
                      ),
                      h(
                        'div',
                        { className: 'da-kpi-delta' },
                        String((pdmLoop && pdmLoop.adopted) || 0) + ' 条已采纳',
                      ),
                    ]),
                    h('div', { className: 'da-kpi k3' }, [
                      h('div', { className: 'da-kpi-label' }, '命中率'),
                      h(
                        'div',
                        { className: 'da-kpi-val' },
                        [
                          String((pdmLoop && pdmLoop.hitRatePct) || 0),
                          h('small', null, '%'),
                        ],
                      ),
                      h(
                        'div',
                        { className: 'da-kpi-delta' },
                        String((pdmLoop && pdmLoop.hits) || 0) + ' 命中',
                      ),
                    ]),
                    h('div', { className: 'da-kpi' }, [
                      h('div', { className: 'da-kpi-label' }, '误报'),
                      h(
                        'div',
                        { className: 'da-kpi-val' },
                        String((pdmLoop && pdmLoop.falseAlarms) || 0),
                      ),
                      h('div', { className: 'da-kpi-delta' }, '近 30 天闭环 · 点开侧栏回写'),
                    ]),
                  ],
                ),
                h('div', { className: 'da-pdm-views', key: 'pdm-views' }, [
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'da-pdm-view' + (pdmView === 'calendar' ? ' on' : ''),
                      onClick: function () {
                        switchPdmView('calendar')
                      },
                    },
                    [
                      h('div', { className: 'v1' }, '① 日历排程'),
                      h('div', { className: 'v2' }, 'MES 待保 / 待检，按窗口排队'),
                    ],
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'da-pdm-view' + (pdmView === 'risk' ? ' on' : ''),
                      onClick: function () {
                        switchPdmView('risk')
                      },
                    },
                    [
                      h('div', { className: 'v1' }, '② 风险预警'),
                      h('div', { className: 'v2' }, '设备风险占比 · 行动队列另列'),
                    ],
                  ),
                ]),
                pdmView === 'risk'
                  ? h(
                      'div',
                      { className: 'da-pdm-hint', key: 'pdm-hint-risk' },
                      [
                        h('b', null, '怎么用：'),
                        '占比图看全厂近 30 天、不随下方车间变；行动队列才按车间筛。日历请切「①」。闭环在顶栏。',
                      ],
                    )
                  : h(
                      'div',
                      { className: 'da-pdm-hint', key: 'pdm-hint-cal' },
                      [
                        h('b', null, '怎么用：'),
                        '只看 MES 保养/点检。复发停机与占比图在「②」；顶栏是近 30 天闭环，不跟队列混排。',
                      ],
                    ),
                pdmView === 'risk'
                  ? h('div', { className: 'da-panel', key: 'pdm-risk-map' }, [
                      h('div', { className: 'da-panel-head' }, [
                        h('div', { className: 'da-panel-title' }, [
                          h('span', { className: 'bar' }),
                          '近 30 天设备风险占比',
                        ]),
                        h(
                          'span',
                          { className: 'da-panel-sub' },
                          '全厂近 30 天 · 不随下方车间筛选',
                        ),
                      ]),
                      actors.length
                        ? h('div', { className: 'da-risk-map' }, [
                            h('div', { className: 'chart-col' }, [
                              h(EChartBox, {
                                option: riskPieOption,
                                optionKey: riskPieKey,
                                className: 'da-echart',
                              }),
                            ]),
                            h('div', { className: 'side-col' }, [
                              topActor
                                ? h('div', { className: 'da-risk-insight' }, [
                                    h('div', { className: 'ri-k' }, '它山之石 · 最大风险'),
                                    h(
                                      'div',
                                      { className: 'ri-t' },
                                      (topActor.equipmentName || topActor.equipmentCode) +
                                        ' · 占坏演员池 ' +
                                        topSharePct +
                                        '%',
                                    ),
                                    h(
                                      'p',
                                      { className: 'ri-b' },
                                      [
                                        '近 30 天报修 ',
                                        h('b', null, String(topActor.ticketCount)),
                                        ' 次，最高发「',
                                        h('b', null, topActor.topFault || '—'),
                                        '」',
                                        h('b', null, String(topActor.topFaultCount)),
                                        ' 次',
                                        topActor.workshop ? ' · ' + topActor.workshop : '',
                                        '。提前备该类备件 / 工艺点检，并对照下方行动队列是否已入队（',
                                        topActor.inRiskQueue ? '已在队' : '暂未入队，仅旁证',
                                        '）。',
                                      ],
                                    ),
                                  ])
                                : null,
                              h(
                                'div',
                                { className: 'da-bad-list' },
                                actors.slice(0, 5).map(function (a, idx) {
                                  var pct =
                                    actorTicketSum > 0
                                      ? Math.round(
                                          ((Number(a.ticketCount) || 0) / actorTicketSum) * 100,
                                        )
                                      : 0
                                  return h(
                                    'button',
                                    {
                                      type: 'button',
                                      key: a.equipmentCode + '-' + idx,
                                      className: 'da-bad-row',
                                      title: '在行动队列中查找该机',
                                      onClick: function () {
                                        flashToast(
                                          true,
                                          '请在下方行动队列找「' +
                                            (a.equipmentName || a.equipmentCode) +
                                            '」',
                                        )
                                      },
                                    },
                                    [
                                      h('div', { className: 'rk' }, String(idx + 1)),
                                      h('div', { className: 'bd' }, [
                                        h(
                                          'div',
                                          { className: 'bn' },
                                          a.equipmentName || a.equipmentCode,
                                        ),
                                        h(
                                          'div',
                                          { className: 'bm' },
                                          pct +
                                            '% · 报修 ' +
                                            a.ticketCount +
                                            ' · 「' +
                                            (a.topFault || '—') +
                                            '」×' +
                                            a.topFaultCount +
                                            (a.inRiskQueue ? ' · 已在队' : ''),
                                        ),
                                      ]),
                                      h('div', { className: 'bt' }, a.inRiskQueue ? '在队' : '旁证'),
                                    ],
                                  )
                                }),
                              ),
                            ]),
                          ])
                        : h(
                            'div',
                            { className: 'da-empty' },
                            '近 30 天暂无达复发门槛的坏演员；行动队列仍可单独查看。',
                          ),
                    ])
                  : null,
                pdmView === 'calendar'
                  ? h('div', { className: 'da-panel', key: 'pdm-queue-cal' }, [
                    h('div', { className: 'da-panel-head' }, [
                      h('div', { className: 'da-panel-title' }, [
                        h('span', { className: 'bar' }),
                        '日历待办队列',
                      ]),
                      h(
                        'span',
                        { className: 'da-panel-sub' },
                        dayMode
                          ? dayFocus.title + ' ' + dayFocus.md + ' · ' + viewTotal + ' 条'
                          : '仅保养/点检 · 共 ' + viewTotal + ' 条',
                      ),
                    ]),
                    h(
                      'div',
                      { className: 'da-weekstrip' },
                      [
                        h(
                          'button',
                          {
                            type: 'button',
                            key: 'chip-all',
                            className: 'da-weekchip' + (!dayMode ? ' on' : ''),
                            onClick: function () {
                              setPdmCalDay(null)
                              setPdmPage(1)
                              loadPdmSchedule(1)
                            },
                          },
                          [
                            h('div', { className: 'd1' }, '全部'),
                            h('div', { className: 'd2' }, '近 7 日'),
                            h('div', { className: 'd3' }, [
                              String(pdmCal.length || viewTotal || 0),
                              h('small', null, '条'),
                            ]),
                            h('div', { className: 'd4' }, '不按日筛'),
                          ],
                        ),
                      ].concat(
                        calDays.map(function (day) {
                          return h(
                            'button',
                            {
                              type: 'button',
                              key: 'chip-' + day.offset,
                              className:
                                'da-weekchip' + (dayMode && pdmCalDay === day.offset ? ' on' : ''),
                              onClick: function () {
                                setPdmCalDay(day.offset)
                                setPdmPage(1)
                              },
                            },
                            [
                              h('div', { className: 'd1' }, day.title),
                              h('div', { className: 'd2' }, day.md),
                              h('div', { className: 'd3' }, [
                                String(day.items.length),
                                h('small', null, '条'),
                              ]),
                              h(
                                'div',
                                { className: 'd4' },
                                day.items.length
                                  ? [
                                      day.counts.high
                                        ? h(
                                            'span',
                                            { className: 'hi' },
                                            '高' + day.counts.high + ' ',
                                          )
                                        : null,
                                      '保' +
                                        day.counts.maintain +
                                        ' 检' +
                                        day.counts.inspect,
                                    ]
                                  : '暂无',
                              ),
                            ],
                          )
                        }),
                      ),
                    ),
                    h('div', { className: 'da-pdm-filters' }, [
                      h(
                        'select',
                        {
                          className: 'da-select',
                          value: pdmKind === 'repair_risk' ? 'all' : pdmKind,
                          onChange: function (e) {
                            setPdmKind(e.target.value)
                          },
                        },
                        [
                          h('option', { value: 'all' }, '保养+点检'),
                          h('option', { value: 'maintain' }, '仅保养'),
                          h('option', { value: 'inspect' }, '仅点检'),
                        ],
                      ),
                      workshops.length
                        ? h(
                            'select',
                            {
                              className: 'da-select',
                              value: pdmWorkshop,
                              onChange: function (e) {
                                setPdmWorkshop(e.target.value)
                              },
                            },
                            [h('option', { value: 'all' }, '全部车间')].concat(
                              workshops.map(function (w) {
                                return h('option', { key: w, value: w }, w)
                              }),
                            ),
                          )
                        : null,
                      h('span', { className: 'da-muted' }, '本页不含维修风险；请切「②」'),
                    ]),
                    h(
                      'div',
                      { className: 'da-scroll-x' },
                      h('table', { className: 'da-table' }, [
                        h('thead', null, [
                          h('tr', null, [
                            h('th', null, '设备'),
                            h('th', null, '类型'),
                            h('th', null, '窗口'),
                            h('th', null, '优先级'),
                            h('th', null, '依据摘要'),
                            h('th', null, '建议动作'),
                            h('th', null, '置信'),
                          ]),
                        ]),
                        h(
                          'tbody',
                          null,
                          pdmLoading && !viewItems.length
                            ? h('tr', null, h('td', { colSpan: 7 }, '排程加载中…'))
                            : viewItems.length
                              ? viewItems.map(function (it) {
                                  return h(
                                    'tr',
                                    {
                                      key: it.id,
                                      className:
                                        'da-pdm-row' + (pdmSel && pdmSel.id === it.id ? ' on' : ''),
                                      onClick: function () {
                                        openPdmDetail(it)
                                      },
                                    },
                                    [
                                      h('td', null, [
                                        h('b', null, it.equipmentName),
                                        h(
                                          'div',
                                          { className: 'da-muted', style: { fontSize: 11 } },
                                          it.equipmentCode,
                                        ),
                                      ]),
                                      h(
                                        'td',
                                        null,
                                        h(
                                          'span',
                                          { className: 'da-tag ' + it.kind },
                                          pdmKindLabel(it.kind),
                                        ),
                                      ),
                                      h('td', null, pdmWinLabel(it.windowDays)),
                                      h(
                                        'td',
                                        null,
                                        h(
                                          'span',
                                          {
                                            className: 'da-tag ' + priCls(it.priority),
                                          },
                                          pdmPriLabel(it.priority),
                                        ),
                                      ),
                                      h('td', null, it.reasonSummary || '—'),
                                      h('td', null, it.actionHint || '—'),
                                      h(
                                        'td',
                                        null,
                                        h(
                                          'span',
                                          { className: 'da-conf' },
                                          Math.round((it.confidence || 0) * 100) + '%',
                                        ),
                                      ),
                                    ],
                                  )
                                })
                              : h(
                                  'tr',
                                  null,
                                  h(
                                    'td',
                                    { colSpan: 7 },
                                    dayMode
                                      ? dayFocus.title + ' 暂无条目'
                                      : '近窗无保养/点检待办',
                                  ),
                                ),
                        ),
                      ]),
                    ),
                    h('div', { className: 'da-pager-bar' }, [
                      h(
                        'span',
                        { className: 'muted' },
                        '第 ' +
                          viewPage +
                          '/' +
                          viewPages +
                          ' 页 · 共 ' +
                          viewTotal +
                          ' 条 · 每页 ' +
                          PDM_PAGE_SIZE +
                          ' 条',
                      ),
                      h('div', { style: { display: 'flex', gap: 6 } }, [
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'da-btn sm',
                            disabled: viewPage <= 1 || pdmLoading,
                            onClick: function () {
                              if (dayMode) setPdmPage(viewPage - 1)
                              else loadPdmSchedule(viewPage - 1)
                            },
                          },
                          '上一页',
                        ),
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'da-btn sm',
                            disabled: viewPage >= viewPages || pdmLoading,
                            onClick: function () {
                              if (dayMode) setPdmPage(viewPage + 1)
                              else loadPdmSchedule(viewPage + 1)
                            },
                          },
                          '下一页',
                        ),
                      ]),
                    ]),
                  ])
                  : pdmView === 'risk'
                    ? h('div', { className: 'da-panel', key: 'pdm-queue-risk' }, [
                        h('div', { className: 'da-panel-head' }, [
                          h('div', { className: 'da-panel-title' }, [
                            h('span', { className: 'bar' }),
                            '维修风险 · 行动队列',
                          ]),
                          h(
                            'span',
                            { className: 'da-panel-sub' },
                            '仅达门槛的维修风险旁证 · 共 ' + viewTotal + ' 条 · 与占比图分栏',
                          ),
                        ]),
                        h('div', { className: 'da-pdm-filters' }, [
                          h('span', { className: 'da-chip' }, '类型：维修风险'),
                          workshops.length
                            ? h(
                                'select',
                                {
                                  className: 'da-select',
                                  value: pdmWorkshop,
                                  onChange: function (e) {
                                    setPdmWorkshop(e.target.value)
                                  },
                                },
                                [h('option', { value: 'all' }, '全部车间')].concat(
                                  workshops.map(function (w) {
                                    return h('option', { key: w, value: w }, w)
                                  }),
                                ),
                              )
                            : null,
                          h(
                            'span',
                            { className: 'da-muted' },
                            '车间只筛本表；上方占比始终全厂',
                          ),
                        ]),
                        h(
                          'div',
                          { className: 'da-scroll-x' },
                          h('table', { className: 'da-table' }, [
                            h('thead', null, [
                              h('tr', null, [
                                h('th', null, '设备'),
                                h('th', null, '类型'),
                                h('th', null, '窗口'),
                                h('th', null, '优先级'),
                                h('th', null, '依据摘要'),
                                h('th', null, '建议动作'),
                                h('th', null, '置信'),
                              ]),
                            ]),
                            h(
                              'tbody',
                              null,
                              pdmLoading && !viewItems.length
                                ? h('tr', null, h('td', { colSpan: 7 }, '风险加载中…'))
                                : viewItems.length
                                  ? viewItems.map(function (it) {
                                      return h(
                                        'tr',
                                        {
                                          key: it.id,
                                          className:
                                            'da-pdm-row' +
                                            (pdmSel && pdmSel.id === it.id ? ' on' : ''),
                                          onClick: function () {
                                            openPdmDetail(it)
                                          },
                                        },
                                        [
                                          h('td', null, [
                                            h('b', null, it.equipmentName),
                                            h(
                                              'div',
                                              { className: 'da-muted', style: { fontSize: 11 } },
                                              it.equipmentCode,
                                            ),
                                          ]),
                                          h(
                                            'td',
                                            null,
                                            h(
                                              'span',
                                              { className: 'da-tag ' + it.kind },
                                              pdmKindLabel(it.kind),
                                            ),
                                          ),
                                          h('td', null, pdmWinLabel(it.windowDays)),
                                          h(
                                            'td',
                                            null,
                                            h(
                                              'span',
                                              {
                                                className: 'da-tag ' + priCls(it.priority),
                                              },
                                              pdmPriLabel(it.priority),
                                            ),
                                          ),
                                          h('td', null, it.reasonSummary || '—'),
                                          h('td', null, it.actionHint || '—'),
                                          h(
                                            'td',
                                            null,
                                            h(
                                              'span',
                                              { className: 'da-conf' },
                                              Math.round((it.confidence || 0) * 100) + '%',
                                            ),
                                          ),
                                        ],
                                      )
                                    })
                                  : h(
                                      'tr',
                                      null,
                                      h('td', { colSpan: 7 }, '近窗无达门槛的维修风险旁证'),
                                    ),
                            ),
                          ]),
                        ),
                        h('div', { className: 'da-pager-bar' }, [
                          h(
                            'span',
                            { className: 'muted' },
                            '第 ' +
                              viewPage +
                              '/' +
                              viewPages +
                              ' 页 · 共 ' +
                              viewTotal +
                              ' 条 · 每页 ' +
                              PDM_PAGE_SIZE +
                              ' 条',
                          ),
                          h('div', { style: { display: 'flex', gap: 6 } }, [
                            h(
                              'button',
                              {
                                type: 'button',
                                className: 'da-btn sm',
                                disabled: viewPage <= 1 || pdmLoading,
                                onClick: function () {
                                  loadPdmSchedule(viewPage - 1)
                                },
                              },
                              '上一页',
                            ),
                            h(
                              'button',
                              {
                                type: 'button',
                                className: 'da-btn sm',
                                disabled: viewPage >= viewPages || pdmLoading,
                                onClick: function () {
                                  loadPdmSchedule(viewPage + 1)
                                },
                              },
                              '下一页',
                            ),
                          ]),
                        ]),
                      ])
                    : null,
                  pdmBrief
                    ? (function () {
                        var bs = pdmBrief.summary || {}
                        var bk = bs.byKind || { maintain: 0, inspect: 0, repair_risk: 0 }
                        var rows = pdmBrief.items || []
                        function priClsSum(p) {
                          return p === 'high' ? 'down' : p === 'medium' ? 'alert' : 'warn'
                        }
                        return h('div', { className: 'da-panel', key: 'pdm-brief' }, [
                          h('div', { className: 'da-panel-head' }, [
                            h('div', { className: 'da-panel-title' }, [
                              h('span', { className: 'bar' }),
                              '排程摘要',
                            ]),
                            h('div', { style: { display: 'flex', gap: 8, alignItems: 'center' } }, [
                              h(
                                'span',
                                { className: 'da-panel-sub' },
                                (pdmBrief.asOf ? '生成 ' + pdmBrief.asOf + ' · ' : '') +
                                  '共 ' +
                                  rows.length +
                                  ' 条',
                              ),
                              pdmBrief.markdown
                                ? h(
                                    'button',
                                    {
                                      type: 'button',
                                      className: 'da-btn sm',
                                      onClick: function () {
                                        var text = pdmBrief.markdown
                                        if (navigator.clipboard && navigator.clipboard.writeText) {
                                          navigator.clipboard.writeText(text).then(
                                            function () {
                                              flashToast(true, '已复制 Markdown')
                                            },
                                            function () {
                                              flashToast(false, '复制失败')
                                            },
                                          )
                                        } else {
                                          flashToast(false, '当前环境不支持复制')
                                        }
                                      },
                                    },
                                    '复制 Markdown',
                                  )
                                : null,
                              h(
                                'button',
                                {
                                  type: 'button',
                                  className: 'da-btn sm',
                                  onClick: function () {
                                    setPdmBrief(null)
                                  },
                                },
                                '关闭',
                              ),
                            ]),
                          ]),
                          h('div', { className: 'da-stat-row', style: { marginBottom: 12 } }, [
                            h('div', { className: 'da-stat' }, [
                              h('div', { className: 's-v' }, String(bs.immediate || 0)),
                              h('div', { className: 's-l' }, '立即'),
                            ]),
                            h('div', { className: 'da-stat' }, [
                              h(
                                'div',
                                { className: 's-v', style: { color: 'var(--brand)' } },
                                String(bs.within3d || 0),
                              ),
                              h('div', { className: 's-l' }, '3 日内'),
                            ]),
                            h('div', { className: 'da-stat' }, [
                              h(
                                'div',
                                { className: 's-v', style: { color: 'var(--ok)' } },
                                String(bs.within7d || 0),
                              ),
                              h('div', { className: 's-l' }, '7 日内'),
                            ]),
                            h('div', { className: 'da-stat' }, [
                              h('div', { className: 's-v' }, String(bk.maintain || 0)),
                              h('div', { className: 's-l' }, '保养'),
                            ]),
                            h('div', { className: 'da-stat' }, [
                              h('div', { className: 's-v' }, String(bk.inspect || 0)),
                              h('div', { className: 's-l' }, '点检'),
                            ]),
                            h('div', { className: 'da-stat' }, [
                              h(
                                'div',
                                { className: 's-v', style: { color: 'var(--alert)' } },
                                String(bk.repair_risk || 0),
                              ),
                              h('div', { className: 's-l' }, '维修风险'),
                            ]),
                          ]),
                          h(
                            'div',
                            { className: 'da-scroll-x', style: { maxHeight: 420, overflow: 'auto' } },
                            h('table', { className: 'da-table' }, [
                              h('thead', null, [
                                h('tr', null, [
                                  h('th', null, '设备'),
                                  h('th', null, '类型'),
                                  h('th', null, '窗口'),
                                  h('th', null, '优先级'),
                                  h('th', null, '依据'),
                                  h('th', null, '建议'),
                                ]),
                              ]),
                              h(
                                'tbody',
                                null,
                                rows.length
                                  ? rows.map(function (it, idx) {
                                      return h(
                                        'tr',
                                        {
                                          key: it.id || 'brief-' + idx,
                                          className: 'da-pdm-row',
                                          onClick: function () {
                                            openPdmDetail(it)
                                          },
                                        },
                                        [
                                          h('td', null, [
                                            h('b', null, it.equipmentName || '—'),
                                            h(
                                              'div',
                                              {
                                                className: 'da-muted',
                                                style: { fontSize: 11 },
                                              },
                                              it.equipmentCode || '',
                                            ),
                                          ]),
                                          h(
                                            'td',
                                            null,
                                            h(
                                              'span',
                                              { className: 'da-tag ' + (it.kind || '') },
                                              pdmKindLabel(it.kind),
                                            ),
                                          ),
                                          h('td', null, pdmWinLabel(it.windowDays)),
                                          h(
                                            'td',
                                            null,
                                            h(
                                              'span',
                                              {
                                                className:
                                                  'da-tag ' + priClsSum(it.priority),
                                              },
                                              pdmPriLabel(it.priority),
                                            ),
                                          ),
                                          h('td', null, it.reasonSummary || '—'),
                                          h('td', null, it.actionHint || '—'),
                                        ],
                                      )
                                    })
                                  : h(
                                      'tr',
                                      null,
                                      h('td', { colSpan: 6 }, '摘要暂无条目'),
                                    ),
                              ),
                            ]),
                          ),
                        ])
                      })()
                    : null,
                  reports.length
                    ? h('div', { className: 'da-panel' }, [
                        h('div', { className: 'da-panel-head' }, [
                          h('div', { className: 'da-panel-title' }, [
                            h('span', { className: 'bar' }),
                            '本地研判报告',
                          ]),
                        ]),
                        reports.slice(0, 5).map(function (r) {
                          return h(
                            'div',
                            {
                              className: 'da-alert-item',
                              key: r.id,
                              onClick: function () {
                                api('/api/reports/' + encodeURIComponent(r.id))
                                  .then(function (data) {
                                    setReportMd(data.markdown || '')
                                  })
                                  .catch(function (e) {
                                    flashToast(false, String(e.message || e))
                                  })
                              },
                            },
                            [
                              h('div', { className: 'da-a-body' }, [
                                h('div', { className: 'da-a-title' }, [
                                  h('span', null, r.title),
                                  h('em', null, r.createdAt),
                                ]),
                              ]),
                            ],
                          )
                        }),
                        reportMd
                          ? h('div', { className: 'da-md', style: { marginTop: 12 } }, reportMd)
                          : null,
                      ])
                    : null,
                ])
              })()
            : null,

          tab === 'ask'
            ? h(AskPanel, { onOpenEquipment: openEquipmentFromAsk })
            : null,

        ),
        h('div', {
          className: 'da-mask' + (drawerOpen ? ' show' : ''),
          onClick: closeDrawer,
        }),
        h(
          'div',
          {
            className: 'da-drawer' + (drawerOpen ? ' show' : ''),
            'aria-hidden': drawerOpen ? 'false' : 'true',
          },
          (function () {
            // 抽屉壳始终挂载，只靠 transform 开关；关闭时保留最后一帧内容避免主界面跟着抖
            if (!drawerOpen && !(detail && detail.device) && !pdmSel) return null

            // 预测性维护：点行 → 侧栏排程详情
            if (pdmSel) {
              var priClsDrawer =
                pdmSel.priority === 'high'
                  ? 'down'
                  : pdmSel.priority === 'medium'
                    ? 'alert'
                    : 'warn'
              return [
                h('div', { className: 'da-drawer-head', key: 'pdm-dh' }, [
                  h('div', null, [
                    h('div', { className: 'da-drawer-title' }, pdmSel.equipmentName || '排程详情'),
                    h(
                      'div',
                      { className: 'da-drawer-sub' },
                      (pdmSel.equipmentCode || '') +
                        (pdmSel.workshop ? ' · ' + pdmSel.workshop : ''),
                    ),
                  ]),
                  h(
                    'button',
                    { type: 'button', className: 'da-x-btn', onClick: closeDrawer, title: '关闭' },
                    '×',
                  ),
                ]),
                h('div', { className: 'da-drawer-tags', key: 'pdm-tags' }, [
                  h('div', { className: 'da-tag-pack' }, [
                    h('span', { className: 'da-tag ' + pdmSel.kind }, pdmKindLabel(pdmSel.kind)),
                    h(
                      'span',
                      { className: 'da-tag ' + priClsDrawer },
                      '优先级 ' + pdmPriLabel(pdmSel.priority),
                    ),
                    h('span', { className: 'da-tag blue' }, pdmWinLabel(pdmSel.windowDays)),
                    h(
                      'span',
                      { className: 'da-tag grey' },
                      '置信 ' + Math.round((pdmSel.confidence || 0) * 100) + '%',
                    ),
                  ]),
                ]),
                h(
                  'div',
                  { className: 'da-ai-banner', key: 'pdm-ai', style: { marginBottom: 12 } },
                  [
                    h('div', { className: 'ai-mark' }, 'AI'),
                    h('div', null, [
                      h(
                        'h4',
                        null,
                        pdmSel.kind === 'repair_risk'
                          ? '有据风险研判'
                          : pdmSel.kind === 'inspect'
                            ? '点检提前排程'
                            : '保养提前排程',
                      ),
                      h(
                        'p',
                        null,
                        pdmSel.narrative ||
                          pdmSel.actionHint ||
                          '规则引擎根据 MES 证据给出建议，不写回、不编造零件。',
                      ),
                    ]),
                  ],
                ),
                (function () {
                  var dueMetric =
                    pdmSel.dueAt
                      ? String(pdmSel.dueAt).slice(0, 16).replace('T', ' ') +
                        (pdmSel.overdueDays != null && pdmSel.overdueDays > 0
                          ? ' · 逾期' + pdmSel.overdueDays + '天'
                          : '')
                      : pdmSel.kind === 'repair_risk'
                        ? '旁证介入'
                        : '日期待补'
                  var priVCls =
                    pdmSel.priority === 'high' ? 'hi' : pdmSel.priority === 'medium' ? 'mid' : ''
                  function evIc(src) {
                    if (src === 'stop') return '停机'
                    if (src === 'repair_history') return '复发'
                    if (src === 'monitor') return '联机'
                    if (src === 'maintain') return '保养'
                    if (src === 'inspect') return '点检'
                    return '证据'
                  }
                  return h('div', { className: 'da-pdm-sheet', key: 'pdm-sheet' }, [
                    h('div', { className: 'da-pdm-metrics' }, [
                      h('div', { className: 'da-pdm-metric' }, [
                        h('div', { className: 'k' }, '介入窗口'),
                        h('div', { className: 'v' }, pdmWinLabel(pdmSel.windowDays)),
                      ]),
                      h('div', { className: 'da-pdm-metric' }, [
                        h('div', { className: 'k' }, '优先级'),
                        h(
                          'div',
                          { className: 'v' + (priVCls ? ' ' + priVCls : '') },
                          pdmPriLabel(pdmSel.priority),
                        ),
                      ]),
                      h('div', { className: 'da-pdm-metric' }, [
                        h('div', { className: 'k' }, '计划 / 置信'),
                        h(
                          'div',
                          { className: 'v' },
                          dueMetric +
                            ' · ' +
                            Math.round((pdmSel.confidence || 0) * 100) +
                            '%',
                        ),
                      ]),
                    ]),
                    h('div', { className: 'da-pdm-block' }, [
                      h('div', { className: 'lbl' }, '依据摘要'),
                      h('p', { className: 'body' }, pdmSel.reasonSummary || '—'),
                    ]),
                    h('div', { className: 'da-pdm-block action' }, [
                      h('div', { className: 'lbl' }, '建议动作'),
                      h('p', { className: 'body' }, pdmSel.actionHint || '—'),
                    ]),
                    pdmSel.scheduleWindowHint
                      ? h('div', { className: 'da-pdm-block' }, [
                          h('div', { className: 'lbl' }, '可排窗'),
                          h('p', { className: 'body' }, pdmSel.scheduleWindowHint),
                        ])
                      : null,
                    pdmSel.calibrationNote
                      ? h(
                          'div',
                          {
                            className: 'da-pdm-block',
                            style: { background: '#fff8f3', borderColor: '#f0d9c8' },
                          },
                          [
                            h('div', { className: 'lbl' }, '闭环回灌'),
                            h('p', { className: 'body' }, pdmSel.calibrationNote),
                          ],
                        )
                      : null,
                    h('div', { className: 'da-pdm-sec-h' }, [
                      h('span', { className: 'bar' }),
                      h('span', { className: 'tt' }, '证据链'),
                      h('span', { className: 'sub' }, '可对 MES 核对'),
                    ]),
                    h(
                      'p',
                      { className: 'da-pdm-ev-note' },
                      pdmSel.kind === 'repair_risk'
                        ? '旁证来自报修历史与联机停机，非 AI 编造零件方案。'
                        : '可在 MES 待检/待保养页按任务号核对，非 AI 编造。',
                    ),
                    (pdmSel.evidence || []).length
                      ? h(
                          'div',
                          { className: 'da-pdm-ev-list' },
                          (pdmSel.evidence || []).map(function (ev, i) {
                            var src = String(ev.source || '')
                            return h(
                              'div',
                              { className: 'da-pdm-ev', key: 'pdm-ev-' + i },
                              [
                                h(
                                  'div',
                                  { className: 'ic' + (src ? ' ' + src : '') },
                                  evIc(src),
                                ),
                                h('div', { className: 'bd' }, [
                                  h('div', { className: 't' }, ev.title || src || '证据'),
                                  h(
                                    'div',
                                    { className: 's' },
                                    ev.snippet || ev.ref || '—',
                                  ),
                                ]),
                              ],
                            )
                          }),
                        )
                      : h('div', { className: 'da-muted' }, '暂无证据片段'),
                    (pdmSel.gaps || []).length
                      ? h(
                          'div',
                          {
                            className: 'da-info-box',
                            style: { background: '#fff8f0', borderColor: '#f0d2b0' },
                          },
                          [
                            h('h5', { style: { color: 'var(--warn)' } }, '证据缺口'),
                            h('p', null, (pdmSel.gaps || []).join('；')),
                          ],
                        )
                      : null,
                  ])
                })(),
                pdmSel.kind === 'repair_risk'
                  ? h(
                      'div',
                      {
                        className: 'da-info-box',
                        key: 'pdm-risk',
                        style: { marginTop: 12 },
                      },
                      [
                        h('h5', null, '风险旁证说明'),
                        h(
                          'p',
                          null,
                          '本条仅为复发/停机/联机旁证达门槛后的提前介入提示，' +
                            '不调用知识库编造换件方案。开修单并补充描述后，再走故障根因研判。',
                        ),
                      ],
                    )
                  : null,
                (function () {
                  var fb = (pdmFeedbackMap && pdmFeedbackMap[pdmSel.id]) || {}
                  var adopted = !!fb.adopted
                  var outcome = fb.outcome || null
                  var closed = outcome === 'hit' || outcome === 'false_alarm'
                  return h(
                    'div',
                    { className: 'da-drawer-sec', key: 'pdm-fb', style: { marginTop: 14 } },
                    [
                      h('div', { className: 'da-panel-title' }, [
                        h('span', { className: 'bar' }),
                        '闭环反馈',
                      ]),
                      h(
                        'div',
                        { className: 'da-muted', style: { marginBottom: 10, lineHeight: 1.55 } },
                        closed
                          ? outcome === 'hit'
                            ? '本条已确认命中，计入近 30 天闭环。'
                            : '本条已标为误报，计入近 30 天闭环。'
                          : adopted
                            ? '已采纳。事后请标「确认命中」或「误报」。'
                            : '闭环只计 AI 档（逾期/维修风险）。先采纳，再标命中或误报；不写 MES。',
                      ),
                      h('div', { className: 'da-drawer-actions', style: { marginTop: 0 } }, [
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'da-btn primary',
                            disabled: adopted || closed || !!pdmFbBusy,
                            onClick: function () {
                              submitPdmFeedback('adopt')
                            },
                          },
                          pdmFbBusy === 'adopt' ? '提交中…' : adopted ? '已采纳' : '采纳建议',
                        ),
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'da-btn',
                            disabled: !adopted || closed || !!pdmFbBusy,
                            onClick: function () {
                              submitPdmFeedback('hit')
                            },
                          },
                          pdmFbBusy === 'hit'
                            ? '提交中…'
                            : outcome === 'hit'
                              ? '已命中'
                              : '确认命中',
                        ),
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'da-btn',
                            disabled: !adopted || closed || !!pdmFbBusy,
                            onClick: function () {
                              submitPdmFeedback('false_alarm')
                            },
                          },
                          pdmFbBusy === 'false_alarm'
                            ? '提交中…'
                            : outcome === 'false_alarm'
                              ? '已误报'
                              : '标记误报',
                        ),
                      ]),
                    ],
                  )
                })(),
                // 根因只服务已开修的确定性故障；维修风险旁证不进研判
                pdmSel.openRepairTicketId
                  ? h('div', { className: 'da-drawer-actions', key: 'pdm-act' }, [
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'da-btn primary',
                          onClick: function () {
                            goPdmToRca(pdmSel)
                          },
                        },
                        '已有开修单 · 去故障根因研判',
                      ),
                    ])
                  : null,
              ]
            }

            var loadingDrawer = busy === 'detail' && !(detail && detail.device)
            if (loadingDrawer) {
              return h('div', { className: 'da-loading-only', style: { minHeight: 200 } }, [
                h('div', { className: 'da-spin' }),
                h('div', null, '正在拉取该机台 MES 数据…'),
              ])
            }
            if (!(detail && detail.device)) {
              return h('div', { className: 'da-empty' }, '未拉到设备详情')
            }
            var d = detail.device
            var ht = detail.health || {}
            var st = healthStatusTag({ health: ht, online: d.online })
            var borderTint =
              st.cls === 'down'
                ? '#d92d2055'
                : st.cls === 'alert'
                  ? '#ee6c3355'
                  : st.cls === 'warn'
                    ? '#e5a11a55'
                    : '#e6e9ef'
            var tel = detail.telemetry || {}
            var latestPts = tel.latest || []
            var latestOee = latestPts.find(function (p) {
              return p.metric === 'oee_pct'
            })
            var mesSt = tel.mesStatus || null
            var mesKind = (mesSt && mesSt.kind) || (d.online ? 'unknown' : 'offline')
            var mesLabel =
              (mesSt && mesSt.label) ||
              (d.runStatus && d.runStatus !== '状态未知' ? d.runStatus : '') ||
              (d.online ? '未接入联机' : '离线')
            var mesAt = (mesSt && mesSt.at) || ''
            var noLiveMonitor =
              mesKind === 'unknown' ||
              mesLabel === '未接入联机' ||
              mesLabel === '状态未知'
            var hourly = tel.hourlyStatus || []
            var kvRows = []
            if (d.line) kvRows.push(['所属区域', d.line])
            kvRows.push(['MES 状态', mesLabel])
            if (ht.criticalAlarms != null && ht.criticalAlarms > 0) {
              kvRows.push(['严重维修未闭环', String(ht.criticalAlarms) + ' 条'])
            }
            if (ht.unplannedStopHours != null && Number(ht.unplannedStopHours) > 0) {
              var up = ht.unplannedStopParts || {}
              var upBits = []
              if (Number(up.stop) > 0) upBits.push('停机 ' + up.stop + 'h')
              if (Number(up.offline) > 0) upBits.push('离线 ' + up.offline + 'h')
              if (Number(up.alarm) > 0) upBits.push('报警 ' + up.alarm + 'h')
              kvRows.push([
                '今日非计划停机',
                String(ht.unplannedStopHours) +
                  ' h' +
                  (upBits.length ? '（' + upBits.join(' · ') + '）' : ''),
              ])
            }
            var statusText =
              ht.leaderHint ||
              (ht.reasons && ht.reasons.length ? ht.reasons.join('；') : '暂无额外工况说明')
            var oeeShow =
              ht.oee != null && Number(ht.oee) > 0
                ? Math.round(Number(ht.oee) * 1000) / 10
                : latestOee
                  ? Math.round(Number(latestOee.value) * 10) / 10
                  : null

            return [
              h('div', { className: 'da-drawer-head', key: 'dh' }, [
                h('div', null, [
                  h(
                    'div',
                    { className: 'da-drawer-title' },
                    d.name || d.mesCode || d.id,
                  ),
                  h(
                    'div',
                    { className: 'da-drawer-sub' },
                    [d.mesCode || d.assetCode, d.line].filter(Boolean).join(' · ') || '—',
                  ),
                ]),
                h(
                  'button',
                  { type: 'button', className: 'da-x-btn', onClick: closeDrawer, title: '关闭' },
                  '×',
                ),
              ]),
              h('div', { className: 'da-drawer-tags', key: 'tags' }, [
                h('div', { className: 'da-tag-pack' }, [
                  h(
                    'span',
                    {
                      className: 'da-tag ' + st.cls,
                      title: '与健康矩阵色档一致',
                    },
                    '矩阵 · ' + st.text,
                  ),
                  h(
                    'span',
                    { className: 'da-tag blue' },
                    '健康度 ' + (ht.score != null ? ht.score : '—'),
                  ),
                  ht.downtimeRisk != null
                    ? h('span', { className: 'da-tag grey' }, '风险 ' + ht.downtimeRisk)
                    : null,
                ]),
                canDrawerRca(ht)
                  ? h(
                      'button',
                      {
                        type: 'button',
                        className: 'da-btn primary sm',
                        title: '该机有可研判开修单，进入故障根因研判',
                        onClick: function () {
                          goDrawerToRca(d, ht)
                        },
                      },
                      'AI根因研判',
                    )
                  : null,
              ]),
              h('div', { className: 'da-drawer-sec', key: 'portrait' }, [
                h(
                  'div',
                  { className: 'da-panel-title' },
                  [h('span', { className: 'bar' }), '健康画像'],
                ),
                h('div', { className: 'da-portrait-card' }, [
                  h('div', { className: 'da-portrait-top' }, [
                    h(ProfileRing, { score: ht.score }),
                    h('div', { className: 'da-portrait-meta' }, [
                      h('div', { className: 't' }, '综合健康度 · ' + st.text),
                      h(
                        'div',
                        { className: 's' },
                        [d.line, d.model && d.model !== '—' ? d.model : '']
                          .filter(Boolean)
                          .join(' · ') || '联机设备',
                      ),
                      h('div', { className: 'h' }, statusText),
                    ]),
                  ]),
                  h('div', { className: 'da-portrait-stats' }, [
                    h('div', null, [
                      h('div', { className: 'k' }, '健康分'),
                      h('div', { className: 'v' }, ht.score == null ? '—' : ht.score),
                    ]),
                    h('div', null, [
                      h('div', { className: 'k' }, '稼动 OEE'),
                      h('div', { className: 'v' }, [
                        oeeShow != null ? oeeShow : '—',
                        oeeShow != null ? h('small', null, '%') : null,
                      ]),
                    ]),
                    h('div', null, [
                      h('div', { className: 'k' }, '停机风险'),
                      h(
                        'div',
                        { className: 'v' },
                        ht.downtimeRisk != null ? ht.downtimeRisk : '—',
                      ),
                    ]),
                    h('div', null, [
                      h('div', { className: 'k' }, '维护窗口'),
                      h('div', { className: 'v' }, [
                        ht.pdmWindowDays == null
                          ? '—'
                          : ht.pdmWindowDays === 0
                            ? '立即'
                            : ht.pdmWindowDays,
                        ht.pdmWindowDays != null && ht.pdmWindowDays > 0
                          ? h('small', null, '天')
                          : null,
                      ]),
                    ]),
                    h('div', null, [
                      h('div', { className: 'k' }, '未完成'),
                      h(
                        'div',
                        { className: 'v' },
                        ht.openAlarms != null ? ht.openAlarms : '—',
                      ),
                    ]),
                    h('div', null, [
                      h('div', { className: 'k' }, '置信度'),
                      h('div', { className: 'v' }, [
                        ht.confidence != null ? Math.round(ht.confidence * 100) : '—',
                        ht.confidence != null ? h('small', null, '%') : null,
                      ]),
                    ]),
                  ]),
                ]),
              ]),
              h(
                'div',
                { className: 'da-mes-hero', key: 'mes' },
                [
                  h('div', { className: 'dot ' + mesKind }, mesLabel),
                  h('div', null, [
                    h('div', { className: 'lab' }, 'MES 联机实况'),
                    h('div', { className: 'val' }, mesLabel),
                    h(
                      'div',
                      { className: 'sub' },
                      noLiveMonitor
                        ? '该机不在成型/钻机联机监控内，无实时状态（不编造）。'
                        : (mesAt
                            ? '采样 ' + String(mesAt).replace('T', ' ').slice(0, 19)
                            : '以联机采样为准') +
                          ' · 可与矩阵档位不同',
                    ),
                  ]),
                ],
              ),
              h('div', { key: 'hourly', className: 'da-drawer-sec', style: { marginTop: 12 } }, [
                h(
                  'div',
                  { className: 'da-panel-title' },
                  [h('span', { className: 'bar' }), '今日运行时段（0–23 时）'],
                ),
                h(HourlyStatusChart, {
                  hourly: hourly,
                  deviceId: d && d.id,
                  scrollToken: drawerOpen ? String(d && d.id) + '-open' : '',
                  emptyText:
                    '今日 MES 未返回该机的小时运行数据。当前状态仍以上方为准，不编造时段。',
                }),
              ]),
              kvRows.length
                ? h('div', { key: 'kv' }, [
                    h('div', { className: 'da-hr' }),
                    kvRows.map(function (row) {
                      return h('div', { className: 'da-kv-row', key: row[0] }, [
                        h('span', null, row[0]),
                        h('b', null, row[1]),
                      ])
                    }),
                  ])
                : null,
              h(
                'div',
                {
                  className: 'da-foot-note',
                  key: 'fn',
                  style: { textAlign: 'left', marginTop: 12 },
                },
                'MES 只读 · 画像与矩阵同源 · 不写回工单、不编造振动/金额',
              ),
            ]
          })(),
        ),
      )
    }

    function supportsDockedPanels(ctx) {
      return !!(ctx && ctx.layout && typeof ctx.layout.selectPanel === 'function')
    }

    function activatePluginWorkspace(pluginId) {
      window.dispatchEvent(new CustomEvent(WORKSPACE_EVENT, { detail: { pluginId: pluginId } }))
    }

    function observePluginWorkspace(pluginId, close) {
      function onActivate(event) {
        var detail = event && event.detail
        if (!detail || detail.pluginId !== pluginId) close()
      }
      window.addEventListener(WORKSPACE_EVENT, onActivate)
      return function () {
        window.removeEventListener(WORKSPACE_EVENT, onActivate)
      }
    }

    function registerMainPanel(ctx, id, render, onHidden) {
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
      try {
        ctx.layout.selectPanel(id)
      } catch (err) {
        remove()
        throw err
      }
      return function () {
        if (disposed) return
        disposed = true
        remove()
      }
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
      function isSelected() {
        if (!docked) return disposeWorkspace !== undefined
        try {
          return ctx.layout.panelInfo && typeof ctx.layout.panelInfo.getSnapshot === 'function'
            ? ctx.layout.panelInfo.getSnapshot().activePanelId === PANEL_ID
            : false
        } catch (err) {
          return false
        }
      }
      function close() {
        if (docked) {
          if (isSelected()) {
            try {
              ctx.layout.selectPanel(null)
            } catch (err) {}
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
            console.error('[device-assist] could not open panel', err)
          }
          notify()
          return
        }
        if (disposeWorkspace !== undefined) return
        disposeWorkspace = registerMainPanel(
          ctx,
          PANEL_ID,
          function () {
            return h(AssistView)
          },
          close,
        )
        notify()
      }
      return {
        close: close,
        open: open,
        toggle: function () {
          if (isSelected()) close()
          else open()
        },
        subscribe: function (fn) {
          listeners.add(fn)
          return function () {
            listeners.delete(fn)
          }
        },
      }
    }

    function Launcher(props) {
      var wide = !!(props && props.wide)
      var workspace = props && props.workspace
      return h(
        'button',
        {
          type: 'button',
          className: 'da-launcher' + (wide ? ' wide' : ''),
          title: PANEL_LABEL,
          'aria-label': PANEL_LABEL,
          onClick: function () {
            if (workspace && typeof workspace.toggle === 'function') workspace.toggle()
          },
        },
        [h(DeviceIcon, { size: wide ? 16 : 18 }), wide ? h('span', null, PANEL_LABEL) : null],
      )
    }

    var ASK_CHART_COLORS = [
      '#1554d1',
      '#0d9488',
      '#f59e0b',
      '#7c3aed',
      '#dc2626',
      '#2563eb',
      '#ea580c',
      '#64748b',
      '#db2777',
      '#0891b2',
    ]

    function askChartEsc(v) {
      return String(v === null || v === undefined ? '' : v)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
    }

    function askChartNum(v) {
      if (v === null || v === undefined || v === '') return null
      var n = Number(v)
      return isFinite(n) ? n : null
    }

    function askFmtValue(v, unit) {
      if (v === null || v === undefined || v === '') return '—'
      var n = Number(v)
      if (!isFinite(n)) return '—'
      var s = String(Math.round(n * 100) / 100)
      return unit ? s + ' ' + unit : s
    }

    function askHexAlpha(hex, alpha) {
      var h = String(hex || '').replace('#', '')
      if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2]
      var n = parseInt(h, 16)
      if (!isFinite(n)) return 'rgba(21,84,209,' + alpha + ')'
      return (
        'rgba(' +
        ((n >> 16) & 255) +
        ',' +
        ((n >> 8) & 255) +
        ',' +
        (n & 255) +
        ',' +
        alpha +
        ')'
      )
    }

    function askAxisTooltip(unit) {
      return function (params) {
        var list = params || []
        if (!list.length) return ''
        var head = list[0].axisValue != null ? list[0].axisValue : list[0].name
        var rows = ['<div style="font-weight:600;margin-bottom:3px">' + askChartEsc(head) + '</div>']
        for (var i = 0; i < list.length; i++) {
          var p = list[i]
          var val = p.value
          if (val && typeof val === 'object') val = val.value
          rows.push(
            '<div style="display:flex;align-items:center;gap:6px;line-height:1.6">' +
              '<span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:' +
              ASK_CHART_COLORS[i % ASK_CHART_COLORS.length] +
              '"></span>' +
              '<span style="color:#475467">' +
              askChartEsc(p.seriesName) +
              '</span>' +
              '<b style="margin-left:auto;color:#101828">' +
              askChartEsc(askFmtValue(val, unit)) +
              '</b></div>',
          )
        }
        return rows.join('')
      }
    }

    function askChartOption(chart) {
      if (!chart) return null
      var type = chart.type
      var unit = chart.unit ? String(chart.unit) : ''
      if (type === 'bar' || type === 'line') {
        var x = (chart.x || []).map(function (v) {
          return String(v)
        })
        var list = chart.series || []
        var isLine = type === 'line'
        var horizontal = !!chart.horizontal && !isLine
        var stacked = !!chart.stacked && !isLine
        var hasLegend = list.length > 1
        var longX = x.some(function (v) {
          return v.length > 6
        })
        var catAxis = {
          type: 'category',
          data: x,
          axisTick: { show: false },
          axisLine: { lineStyle: { color: '#e6e9ef' } },
          axisLabel: {
            color: '#667085',
            fontSize: 10,
            interval: 0,
            rotate: horizontal ? 0 : longX ? (x.length > 8 ? 38 : 28) : 0,
            width: horizontal ? 96 : 72,
            overflow: 'truncate',
          },
        }
        var valAxis = {
          type: 'value',
          axisLabel: { color: '#98a2b3', fontSize: 10 },
          splitLine: { lineStyle: { color: '#f0f2f5', type: 'dashed' } },
          axisLine: { show: false },
          axisTick: { show: false },
        }
        var showLabels = !isLine && !stacked && x.length <= 12 && list.length === 1
        var series = list.map(function (s, si) {
          var color = ASK_CHART_COLORS[si % ASK_CHART_COLORS.length]
          var raw = (s && s.data) || []
          var data = raw.map(askChartNum)
          return {
            name: (s && s.name) || '数值',
            type: type,
            data: data,
            stack: stacked ? 'total' : undefined,
            smooth: isLine,
            symbol: isLine ? 'circle' : 'none',
            symbolSize: isLine ? 5 : 0,
            connectNulls: isLine && list.length === 1,
            barMaxWidth: horizontal ? 16 : 32,
            barGap: '15%',
            itemStyle: {
              color: color,
              borderRadius: stacked
                ? horizontal
                  ? [0, 3, 3, 0]
                  : [0, 0, 0, 0]
                : horizontal
                  ? [0, 4, 4, 0]
                  : [4, 4, 0, 0],
            },
            lineStyle: { width: 2.2, color: color },
            areaStyle: isLine
              ? {
                  color: {
                    type: 'linear',
                    x: 0,
                    y: 0,
                    x2: 0,
                    y2: 1,
                    colorStops: [
                      { offset: 0, color: askHexAlpha(color, 0.18) },
                      { offset: 1, color: askHexAlpha(color, 0.01) },
                    ],
                  },
                }
              : undefined,
            label: {
              show: showLabels,
              position: horizontal ? 'right' : 'top',
              fontSize: 10,
              color: '#475467',
              formatter: function (p) {
                return askFmtValue(p.value, '')
              },
            },
            emphasis: { focus: 'series' },
          }
        })
        return {
          animationDuration: 360,
          grid: {
            left: horizontal ? 8 : 10,
            right: horizontal ? 34 : 16,
            top: hasLegend ? 34 : 22,
            bottom: horizontal ? 10 : longX ? 46 : 14,
            containLabel: true,
          },
          legend: hasLegend
            ? {
                show: true,
                top: 0,
                right: 0,
                type: 'scroll',
                itemWidth: 10,
                itemHeight: 8,
                itemGap: 10,
                textStyle: { color: '#475467', fontSize: 10 },
              }
            : { show: false },
          tooltip: {
            trigger: 'axis',
            confine: true,
            axisPointer: {
              type: isLine ? 'line' : 'shadow',
              shadowStyle: { color: 'rgba(21,84,209,.05)' },
            },
            formatter: askAxisTooltip(unit),
          },
          xAxis: horizontal ? valAxis : catAxis,
          yAxis: horizontal ? Object.assign({}, catAxis, { inverse: true }) : valAxis,
          series: series,
        }
      }
      if (type === 'pie') {
        var names = (chart.x || []).map(function (v) {
          return String(v)
        })
        var first = (chart.series && chart.series[0]) || { name: '数值', data: [] }
        var rawPie = first.data || []
        var data = names.map(function (name, i) {
          var v = askChartNum(rawPie[i])
          return {
            name: name,
            value: v === null ? 0 : v,
            itemStyle: { color: ASK_CHART_COLORS[i % ASK_CHART_COLORS.length] },
          }
        })
        var total = data.reduce(function (a, b) {
          return a + (Number(b.value) || 0)
        }, 0)
        var many = data.length > 6
        return {
          animationDuration: 360,
          tooltip: {
            trigger: 'item',
            confine: true,
            formatter: function (p) {
              return (
                '<div style="font-weight:600;margin-bottom:2px">' +
                askChartEsc(p.name) +
                '</div><div>' +
                askChartEsc(askFmtValue(p.value, unit)) +
                '（' +
                askChartEsc(p.percent) +
                '%）</div>'
              )
            },
          },
          title: {
            text: askFmtValue(total, unit),
            subtext: '合计',
            left: 'center',
            top: '34%',
            textStyle: { fontSize: 14, fontWeight: 700, color: '#101828' },
            subtextStyle: { fontSize: 10, color: '#98a2b3' },
          },
          legend: {
            bottom: 0,
            type: many ? 'scroll' : 'plain',
            itemWidth: 10,
            itemHeight: 8,
            itemGap: 10,
            textStyle: { color: '#475467', fontSize: 10 },
            formatter: function (name) {
              var s = String(name)
              return s.length > 10 ? s.slice(0, 9) + '…' : s
            },
          },
          series: [
            {
              name: first.name || '数值',
              type: 'pie',
              radius: ['46%', '68%'],
              center: ['50%', '44%'],
              minAngle: 2,
              avoidLabelOverlap: true,
              itemStyle: { borderColor: '#fff', borderWidth: 2, borderRadius: 3 },
              label: {
                show: !many,
                fontSize: 10,
                color: '#475467',
                formatter: '{b}\n{d}%',
              },
              labelLine: { show: !many, length: 8, length2: 6, lineStyle: { color: '#cbd5e1' } },
              data: data,
            },
          ],
        }
      }
      return null
    }

    function AskPanel(props) {
      ensureCss()
      var catState = useState(null)
      var catalog = catState[0]
      var setCatalog = catState[1]
      var catErrState = useState('')
      var catErr = catErrState[0]
      var setCatErr = catErrState[1]
      var qState = useState('')
      var question = qState[0]
      var setQuestion = qState[1]
      var busyState = useState(false)
      var busy = busyState[0]
      var setBusy = busyState[1]
      var resState = useState(null)
      var result = resState[0]
      var setResult = resState[1]
      var lastPlanState = useState(null)
      var lastPlan = lastPlanState[0]
      var setLastPlan = lastPlanState[1]
      var seqState = useState(0)
      var seq = seqState[0]
      var setSeq = seqState[1]
      var msgState = useState('')
      var msg = msgState[0]
      var setMsg = msgState[1]

      useEffect(function () {
        var dead = false
        api('/api/ask-data/catalog')
          .then(function (data) {
            if (!dead) setCatalog(data)
          })
          .catch(function (e) {
            if (!dead) setCatErr(String((e && e.message) || e))
          })
        return function () {
          dead = true
        }
      }, [])

      function applyPayload(data) {
        setResult(data)
        setSeq(function (n) {
          return n + 1
        })
        if (data && data.plan) setLastPlan(data.plan)
        setMsg('')
      }

      function handleErr(e, fallbackQuestion) {
        var p = e && e.payload
        if (p && typeof p === 'object' && (p.error || p.needClarify || p.ok === false)) {
          applyPayload(p)
          return
        }
        flashToast(false, String((e && e.message) || e))
        applyPayload({
          ok: false,
          question: fallbackQuestion || '',
          plan: null,
          understood: '',
          conclusion: '',
          asOf: '',
          freshness: { cached: false, ageSec: 0 },
          source: { label: '', endpoints: [] },
          calibre: '',
          columns: [],
          rows: [],
          chart: null,
          evidence: [],
          gaps: [],
          followups: [],
          error: {
            code: 'network',
            message: String((e && e.message) || e),
            hint: '请确认本机插件服务在运行（端口 ' + port() + '）',
          },
        })
      }

      function ask(qRaw, keepPlan) {
        if (busy) return
        var q = String(qRaw != null ? qRaw : question).trim()
        if (!q) {
          setMsg('请输入要查询的问题')
          return
        }
        setQuestion(q)
        setBusy(true)
        setMsg('')
        var body = { question: q }
        if (keepPlan !== false && lastPlan) body.lastPlan = lastPlan
        api('/api/ask-data', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
          .then(function (data) {
            applyPayload(data)
          })
          .catch(function (e) {
            handleErr(e, q)
          })
          .finally(function () {
            setBusy(false)
          })
      }

      function executePlan(plan, label) {
        if (busy) return
        setBusy(true)
        setMsg('')
        if (label) setQuestion(label)
        api('/api/ask-data/execute', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ plan: plan, question: label || '' }),
        })
          .then(function (data) {
            applyPayload(data)
          })
          .catch(function (e) {
            handleErr(e, label || '')
          })
          .finally(function () {
            setBusy(false)
          })
      }

      function findChip(text) {
        var chips = (catalog && catalog.chips) || []
        var key = String(text || '').replace(/\s+/g, '')
        for (var i = 0; i < chips.length; i++) {
          var c = chips[i]
          if (
            String(c.question || '').replace(/\s+/g, '') === key ||
            String(c.label || '').replace(/\s+/g, '') === key
          ) {
            return c
          }
        }
        return null
      }

      function askFollowup(text) {
        var chip = findChip(text)
        if (chip) {
          executePlan(chip.plan, chip.question)
          return
        }
        ask(text, true)
      }

      function openEquip(code) {
        if (props && typeof props.onOpenEquipment === 'function') props.onOpenEquipment(code)
      }

      var chips = (catalog && catalog.chips) || []
      var chipsNode = null
      if (!catalog && !catErr) {
        chipsNode = h('span', { className: 'da-muted' }, '正在加载指标目录…')
      } else if (catErr) {
        chipsNode = h(
          'div',
          { className: 'da-ask-tip', style: { marginBottom: 0 } },
          '指标目录加载失败：' + catErr + '（请确认本机插件服务在运行，端口 ' + port() + '）',
        )
      } else if (chips.length) {
        chipsNode = h(
          'div',
          { className: 'da-ask-chips' },
          chips.map(function (c) {
            return h(
              'button',
              {
                key: c.id,
                type: 'button',
                className: 'da-ask-chip',
                disabled: busy,
                title: '快捷问题（预置查询计划，不依赖 LLM）',
                onClick: function () {
                  executePlan(c.plan, c.question)
                },
              },
              c.label,
            )
          }),
        )
      }

      var configTips = []
      if (catalog && !catalog.mesConfigured) {
        configTips.push(
          h(
            'div',
            { className: 'da-ask-tip', key: 'mes-tip' },
            '尚未配置鼎泰 MES：请到「系统设置 → 设备MES」填写只读账号，否则问数无法取数。',
          ),
        )
      }
      if (catalog && !catalog.llmConfigured) {
        configTips.push(
          h(
            'div',
            { className: 'da-ask-tip', key: 'llm-tip' },
            '自由问句未配置 LLM：请到系统配置填写 WorkBuddy deepseek；快捷问题、澄清选项与追问仍可直接取数。',
          ),
        )
      }

      var heading = h('div', { className: 'da-page-head' }, [
        h('div', null, [
          h('h1', null, '问数'),
          h(
            'p',
            null,
            '用鼎泰 MES 只读接口直接取数：数字 + 图表 + 口径 + 证据；不写回、不扫大表',
          ),
        ]),
        h('div', { className: 'da-head-actions' }, [
          h(
            'span',
            { className: 'da-chip' },
            catalog
              ? catalog.mesConfigured
                ? '鼎泰 MES · 只读'
                : 'MES 未配置'
              : '鼎泰 MES · 只读',
          ),
        ]),
      ])

      var inputRow = h('div', { className: 'da-ask-form' }, [
        h('input', {
          className: 'da-input da-ask-input',
          type: 'text',
          value: question,
          placeholder: '例如：今天非计划停机最久的前 10 台设备 / 近 7 天各车间维修单量',
          disabled: busy,
          onChange: function (e) {
            setQuestion(e.target.value)
          },
          onKeyDown: function (e) {
            if (e.key === 'Enter') {
              e.preventDefault()
              ask()
            }
          },
        }),
        h(
          'button',
          {
            type: 'button',
            className: 'da-btn primary',
            disabled: busy,
            onClick: function () {
              ask()
            },
          },
          busy ? '查询中…' : '查询',
        ),
        result
          ? h(
              'button',
              {
                type: 'button',
                className: 'da-btn',
                disabled: busy,
                onClick: function () {
                  setResult(null)
                  setLastPlan(null)
                  setQuestion('')
                  setMsg('')
                },
              },
              '清空',
            )
          : null,
      ])

      var resultView = null
      if (result && result.needClarify) {
        resultView = h('div', { className: 'da-panel da-ask-panel' }, [
          h('div', { className: 'da-panel-title' }, [
            h('span', { className: 'bar' }),
            '需要先确认口径',
          ]),
          h('p', { className: 'da-ask-clarify-q' }, String(result.needClarify)),
          h(
            'div',
            { className: 'da-ask-clarify-opts' },
            (result.options || []).map(function (opt, i) {
              return h(
                'button',
                {
                  key: 'ask-opt-' + i,
                  type: 'button',
                  className: 'da-ask-opt',
                  disabled: busy,
                  onClick: function () {
                    executePlan(opt.plan, result.question || opt.label)
                  },
                },
                opt.label,
              )
            }),
          ),
        ])
      } else if (result && result.ok === false) {
        var er = result.error || {}
        resultView = h('div', { className: 'da-panel da-ask-panel' }, [
          h('div', { className: 'da-panel-title' }, [
            h('span', { className: 'bar' }),
            '未能完成查询',
          ]),
          h('div', { className: 'da-ask-err-line' }, [
            h('span', { className: 'da-tag down' }, String(er.code || 'error')),
            h('span', null, String(er.message || '未知错误')),
          ]),
          er.hint
            ? h('p', { className: 'da-ask-hint' }, '下一步：' + String(er.hint))
            : null,
        ])
      } else if (result) {
        var fresh = result.freshness || { cached: false, ageSec: 0 }
        var freshText = fresh.pending
          ? '停机汇总补全中（数值只升不降）'
          : fresh.cached
            ? '缓存约 ' + fresh.ageSec + 's 前'
            : '实时查询'
        var cols = result.columns || []
        var rows = result.rows || []
        var chart = result.chart || null
        var chartOpt =
          chart && chart.type !== 'kpi' && chart.type !== 'table' ? askChartOption(chart) : null
        var chartClass = 'da-echart da-ask-chart'
        if (chartOpt && chart && chart.horizontal) {
          var catCount = (chart.x || []).length
          if (catCount > 14) chartClass += ' xtall'
          else if (catCount > 6) chartClass += ' tall'
        }
        var nodes = [
          h('div', { className: 'da-panel-head', key: 'ask-head' }, [
            h('div', { className: 'da-panel-title' }, [
              h('span', { className: 'bar' }),
              result.question ? '问：' + result.question : '问数结果',
            ]),
            h('span', { className: 'da-tag ' + (fresh.pending ? 'warn' : 'blue') }, freshText),
          ]),
          h('div', { className: 'da-ask-understood', key: 'ask-understood' }, result.understood || ''),
          result.conclusion
            ? h('div', { className: 'da-ask-conclusion', key: 'ask-conclusion' }, result.conclusion)
            : null,
          h('div', { className: 'da-ask-meta', key: 'ask-meta' }, [
            h('span', null, '数据截至 ' + (result.asOf || '—')),
            h(
              'span',
              null,
              '来源 ' + ((result.source && result.source.label) || '—') + '（只读）',
            ),
          ]),
        ]
        if (!rows.length) {
          nodes.push(
            h('div', { className: 'da-empty', key: 'ask-empty' }, '当前条件下没有匹配数据'),
          )
        } else {
          if (chart && chart.type === 'kpi') {
            nodes.push(
              h('div', { className: 'da-ask-kpi-box', key: 'ask-kpi' }, [
                h('div', { className: 'da-kpi-label' }, String(chart.label || '')),
                h('div', { className: 'da-ask-kpi-val' }, [
                  String(chart.value),
                  h('small', null, chart.unit ? String(chart.unit) : ''),
                ]),
              ]),
            )
          } else if (chartOpt) {
            nodes.push(
              h(EChartBox, {
                key: 'ask-chart-' + seq,
                option: chartOpt,
                optionKey: 'ask-' + seq + '-' + ((result.plan && result.plan.metric) || ''),
                className: chartClass,
              }),
            )
            if (chart && chart.note) {
              nodes.push(
                h('div', { className: 'da-ask-chart-note', key: 'ask-chart-note' }, String(chart.note)),
              )
            }
          }
          if (cols.length) {
            nodes.push(
              h('div', { className: 'da-ask-table-wrap', key: 'ask-table' }, [
                h('table', { className: 'da-table da-ask-table' }, [
                  h(
                    'thead',
                    null,
                    h(
                      'tr',
                      null,
                      cols.map(function (c) {
                        return h(
                          'th',
                          { key: c.key },
                          c.label + (c.unit && c.type === 'number' ? '（' + c.unit + '）' : ''),
                        )
                      }),
                    ),
                  ),
                  h(
                    'tbody',
                    null,
                    rows.map(function (row, ri) {
                      return h(
                        'tr',
                        { key: 'ask-row-' + ri },
                        cols.map(function (c) {
                          var v = row ? row[c.key] : null
                          var show = v === null || v === undefined || v === '' ? '—' : String(v)
                          if (c.key === 'equipment' && show !== '—') {
                            return h(
                              'td',
                              { key: c.key },
                              h(
                                'button',
                                {
                                  type: 'button',
                                  className: 'da-ask-link',
                                  title: '打开设备详情',
                                  onClick: function () {
                                    openEquip(show)
                                  },
                                },
                                show,
                              ),
                            )
                          }
                          return h('td', { key: c.key }, show)
                        }),
                      )
                    }),
                  ),
                ]),
              ]),
            )
          }
        }
        nodes.push(
          h('details', { className: 'da-ask-details', key: 'ask-calibre' }, [
            h('summary', null, '口径说明'),
            h('p', { className: 'da-ask-calibre' }, result.calibre || '—'),
            result.source && result.source.endpoints && result.source.endpoints.length
              ? h(
                  'div',
                  { className: 'da-ask-endpoints' },
                  '只读接口：' + result.source.endpoints.join('；'),
                )
              : null,
          ]),
        )
        if ((result.evidence || []).length) {
          nodes.push(
            h('details', { className: 'da-ask-details', key: 'ask-evidence' }, [
              h('summary', null, '证据（' + result.evidence.length + ' 条）'),
              h(
                'ul',
                { className: 'da-ask-list' },
                result.evidence.slice(0, 5).map(function (ev, i) {
                  return h('li', { key: 'ask-ev-' + i }, [
                    h('b', null, '[' + (ev.ref || '—') + '] ' + (ev.title || '')),
                    h('span', null, '：' + (ev.snippet || '')),
                  ])
                }),
              ),
            ]),
          )
        }
        if ((result.gaps || []).length) {
          nodes.push(
            h('details', { className: 'da-ask-details', key: 'ask-gaps', open: true }, [
              h('summary', null, '数据缺口（' + result.gaps.length + ' 条）'),
              h(
                'ul',
                { className: 'da-ask-gap-list' },
                result.gaps.map(function (g, i) {
                  return h('li', { key: 'ask-gap-' + i }, String(g))
                }),
              ),
            ]),
          )
        }
        if ((result.followups || []).length) {
          nodes.push(
            h('div', { className: 'da-ask-followups', key: 'ask-followups' }, [
              h('span', { className: 'da-ask-follow-label' }, '继续问：'),
            ].concat(
              result.followups.slice(0, 3).map(function (f, i) {
                return h(
                  'button',
                  {
                    key: 'ask-fu-' + i,
                    type: 'button',
                    className: 'da-ask-chip',
                    disabled: busy,
                    onClick: function () {
                      askFollowup(f)
                    },
                  },
                  f,
                )
              }),
            )),
          )
        }
        resultView = h('div', { className: 'da-panel da-ask-panel' }, nodes)
      }

      return h(
        'div',
        { className: 'da-ask' },
        [heading]
          .concat([
            h('div', { className: 'da-panel', key: 'ask-form' }, [
              h('div', { className: 'da-panel-title', style: { marginBottom: '10px' } }, [
                h('span', { className: 'bar' }),
                '自然语言问数',
                h('span', { className: 'da-panel-sub' }, '只读鼎泰 MES 接口 · 模型只生成查询计划'),
              ]),
              inputRow,
              msg ? h('div', { className: 'da-ask-tip', style: { marginBottom: '8px' } }, msg) : null,
              chipsNode,
            ]),
          ])
          .concat(configTips)
          .concat(resultView ? [resultView] : []),
      )
    }

    var SECRET_MASK = '••••••••'

    function ensureMesSetCss() {
      if (typeof document === 'undefined') return
      if (document.getElementById('da-mes-set-css')) return
      var style = document.createElement('style')
      style.id = 'da-mes-set-css'
      style.textContent =
        '.da-mes-set{max-width:720px;padding:4px 2px 24px;font-size:13px;line-height:1.5;color:var(--color-text,inherit)}' +
        '.da-mes-set-lead{margin:0 0 12px;opacity:.85}' +
        '.da-mes-set-card{border:1px solid var(--color-border,rgba(127,127,127,.35));border-radius:10px;padding:12px 14px;margin:0 0 12px;background:var(--color-bg-subtle,transparent)}' +
        '.da-mes-set-card h3{margin:0 0 10px;font-size:14px}' +
        '.da-mes-set-grid{display:grid;grid-template-columns:1fr 1fr;gap:10px 12px}' +
        '.da-mes-set-field{display:flex;flex-direction:column;gap:4px}' +
        '.da-mes-set-field.full{grid-column:1/-1}' +
        '.da-mes-set-field label{font-size:12px;opacity:.8}' +
        '.da-mes-set-field .da-req{color:#cf222e;font-weight:700;margin-right:2px}' +
        '.da-mes-set-field input{padding:7px 9px;border-radius:8px;border:1px solid var(--color-border,rgba(127,127,127,.4));background:var(--color-bg,transparent);color:inherit;font:inherit}' +
        '.da-mes-set-hint{font-size:12px;opacity:.75;margin:6px 0 0}' +
        '.da-mes-set-actions{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-top:8px}' +
        '.da-mes-set-btn{padding:7px 12px;border-radius:8px;border:1px solid var(--color-border,rgba(127,127,127,.45));background:var(--color-bg-elevated,transparent);cursor:pointer;color:inherit}' +
        '.da-mes-set-btn:disabled{opacity:.5;cursor:not-allowed}' +
        '.da-mes-set-btn.primary{background:var(--color-primary,#2f6fed);border-color:transparent;color:#fff}' +
        '.da-mes-set-msg{font-size:12px}.da-mes-set-msg.ok{color:#1a7f37}.da-mes-set-msg.err{color:#cf222e}'
      document.head.appendChild(style)
    }

    function mesField(label, props, full, required) {
      return h(
        'div',
        { className: 'da-mes-set-field' + (full ? ' full' : '') },
        h(
          'label',
          null,
          required ? h('span', { className: 'da-req' }, '*') : null,
          required ? ' ' : null,
          label,
        ),
        h('input', props),
      )
    }

    function secretForSave(value) {
      var s = String(value || '').trim()
      if (!s || s === SECRET_MASK || /^•+$/.test(s)) return ''
      return s
    }

    function DeviceMesSettingsSection() {
      ensureMesSetCss()
      var draftState = useState({
        baseUrl: '',
        username: '',
        password: '',
        passwordConfigured: false,
        token: '',
        tokenConfigured: false,
        enterpriseCode: '100',
        instanceId: '',
        storePath: '',
      })
      var draft = draftState[0]
      var setDraft = draftState[1]
      var busyState = useState(false)
      var busy = busyState[0]
      var setBusy = busyState[1]
      var msgState = useState('')
      var msg = msgState[0]
      var setMsg = msgState[1]
      var msgOkState = useState(false)
      var msgOk = msgOkState[0]
      var setMsgOk = msgOkState[1]
      var healthState = useState('')
      var health = healthState[0]
      var setHealth = healthState[1]

      function applyMes(mes) {
        if (!mes) return
        setDraft({
          baseUrl: mes.baseUrl || '',
          username: mes.username || '',
          password: mes.passwordConfigured ? SECRET_MASK : '',
          passwordConfigured: !!mes.passwordConfigured,
          token: mes.tokenConfigured ? SECRET_MASK : '',
          tokenConfigured: !!mes.tokenConfigured,
          enterpriseCode: mes.enterpriseCode || '100',
          instanceId: mes.instanceId || '',
          storePath: mes.storePath || '',
        })
      }

      function loadConfig() {
        setBusy(true)
        setMsg('加载中…')
        setMsgOk(false)
        api('/api/mes-config')
          .then(function (d) {
            applyMes(d.mes)
            setMsg('已加载')
            setMsgOk(true)
          })
          .catch(function (e) {
            setMsg('加载失败：' + (e && e.message ? e.message : String(e)))
            setMsgOk(false)
          })
          .finally(function () {
            setBusy(false)
          })
      }

      function saveConfig() {
        setBusy(true)
        setMsg('保存中…')
        setMsgOk(false)
        var body = {
          baseUrl: String(draft.baseUrl || '').trim(),
          username: String(draft.username || '').trim(),
          enterpriseCode: String(draft.enterpriseCode || '').trim() || '100',
          instanceId: String(draft.instanceId || '').trim(),
        }
        var pwd = secretForSave(draft.password)
        var tok = secretForSave(draft.token)
        if (pwd) body.password = pwd
        else if (draft.passwordConfigured) body.password = SECRET_MASK
        if (tok) body.token = tok
        else if (draft.tokenConfigured) body.token = SECRET_MASK
        api('/api/mes-config', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
          .then(function (d) {
            applyMes(d.mes)
            setMsg('已保存到本机配置')
            setMsgOk(true)
          })
          .catch(function (e) {
            setMsg('保存失败：' + (e && e.message ? e.message : String(e)))
            setMsgOk(false)
          })
          .finally(function () {
            setBusy(false)
          })
      }

      function checkProbe() {
        setBusy(true)
        setHealth('探测中…')
        api('/api/probe')
          .then(function (d) {
            var p = d.probe || {}
            var ok = p.ok !== false && (p.reachable || p.live || p.source)
            var line =
              (ok ? '✅ ' : '⚠️ ') +
              'source=' +
              ((d.source && d.source.mode) || (p.source && p.source.mode) || '-') +
              (p.detail ? ' · ' + p.detail : '') +
              (p.error ? ' · ' + p.error : '')
            setHealth(line)
            setMsgOk(!!ok)
            setMsg(ok ? '探测完成' : '探测未就绪')
          })
          .catch(function (e) {
            setHealth('❌ ' + (e && e.message ? e.message : String(e)))
            setMsg('探测失败')
            setMsgOk(false)
          })
          .finally(function () {
            setBusy(false)
          })
      }

      useEffect(function () {
        loadConfig()
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [])

      function secretFocus(key) {
        return function () {
          setDraft(function (prev) {
            if (prev[key] === SECRET_MASK) {
              var next = Object.assign({}, prev)
              next[key] = ''
              return next
            }
            return prev
          })
        }
      }

      function secretBlur(key, configuredKey) {
        return function () {
          setDraft(function (prev) {
            if (prev[configuredKey] && !String(prev[key] || '').trim()) {
              var next = Object.assign({}, prev)
              next[key] = SECRET_MASK
              return next
            }
            return prev
          })
        }
      }

      return h(
        'div',
        { className: 'da-mes-set' },
        h(
          'p',
          { className: 'da-mes-set-lead' },
          '填写龙南鼎泰 MES 连接。仅本机保存，供「设备分析」只读拉台账/状态；不会写回 MES。卸载本插件后本设置页消失。',
        ),
        h(
          'div',
          { className: 'da-mes-set-card' },
          h('h3', null, '连接'),
          h(
            'div',
            { className: 'da-mes-set-grid' },
            mesField(
              'MES 访问地址',
              {
                value: draft.baseUrl,
                placeholder: 'http://192.168.x.x:6680',
                onChange: function (e) {
                  setDraft(Object.assign({}, draft, { baseUrl: e.target.value }))
                },
              },
              true,
              true,
            ),
            mesField(
              '账号',
              {
                value: draft.username,
                placeholder: 'MES 登录账号',
                autoComplete: 'username',
                onChange: function (e) {
                  setDraft(Object.assign({}, draft, { username: e.target.value }))
                },
              },
              false,
              true,
            ),
            mesField(
              draft.passwordConfigured ? '密码（已保存）' : '密码',
              {
                type: 'password',
                autoComplete: 'new-password',
                value: draft.password,
                placeholder: draft.passwordConfigured ? '点击后可改密；不改请保持密文' : 'MES 登录密码',
                onFocus: secretFocus('password'),
                onBlur: secretBlur('password', 'passwordConfigured'),
                onChange: function (e) {
                  setDraft(Object.assign({}, draft, { password: e.target.value }))
                },
              },
              false,
              true,
            ),
            mesField(
              draft.tokenConfigured ? 'Token（已保存，可选）' : 'Token（可选）',
              {
                type: 'password',
                autoComplete: 'new-password',
                value: draft.token,
                placeholder: draft.tokenConfigured
                  ? '点击后可改；不改请保持密文'
                  : '有现成 token 时可填，替代账号密码',
                onFocus: secretFocus('token'),
                onBlur: secretBlur('token', 'tokenConfigured'),
                onChange: function (e) {
                  setDraft(Object.assign({}, draft, { token: e.target.value }))
                },
              },
              true,
              false,
            ),
            mesField(
              '企业代码',
              {
                value: draft.enterpriseCode,
                placeholder: '100',
                onChange: function (e) {
                  setDraft(Object.assign({}, draft, { enterpriseCode: e.target.value }))
                },
              },
              false,
              false,
            ),
            mesField(
              'instance_id（可选）',
              {
                value: draft.instanceId,
                placeholder: '登录后可由响应覆盖',
                onChange: function (e) {
                  setDraft(Object.assign({}, draft, { instanceId: e.target.value }))
                },
              },
              false,
              false,
            ),
          ),
          h(
            'p',
            { className: 'da-mes-set-hint' },
            '账号密码与 token 二选一即可。落盘：' +
              (draft.storePath || '~/.dsh/workbuddy-mes.yaml') +
              '（权限 600）。',
          ),
        ),
        h(
          'div',
          { className: 'da-mes-set-actions' },
          h(
            'button',
            {
              type: 'button',
              className: 'da-mes-set-btn primary',
              disabled: busy,
              onClick: saveConfig,
            },
            '保存配置',
          ),
          h(
            'button',
            { type: 'button', className: 'da-mes-set-btn', disabled: busy, onClick: loadConfig },
            '重新加载',
          ),
          h(
            'button',
            { type: 'button', className: 'da-mes-set-btn', disabled: busy, onClick: checkProbe },
            '探测连接',
          ),
          msg ? h('span', { className: 'da-mes-set-msg' + (msgOk ? ' ok' : ' err') }, msg) : null,
        ),
        health ? h('p', { className: 'da-mes-set-hint' }, health) : null,
      )
    }

    function apply(ctx) {
      if (!ctx || !ctx.slots || typeof ctx.slots.inject !== 'function') {
        console.error('[device-assist] 无 slots，无法注册侧栏入口')
        return
      }
      ensureCss()
      ctx.slots.inject('settings.section', function () {
        return ctx.slots.register(
          {
            name: 'settings.section',
            id: 'device-mes',
            order: 7,
            label: '设备MES',
          },
          DeviceMesSettingsSection,
        )
      })
      var docked = supportsDockedPanels(ctx)
      var workspace = createWorkspace(ctx)
      if (typeof ctx.effect === 'function') {
        ctx.effect(function () {
          return observePluginWorkspace(PLUGIN_ID, function () {
            workspace.close()
          })
        }, 'dsh-device-assist: exclusive workspace')
        ctx.effect(function () {
          return function () {
            workspace.close()
          }
        }, 'dsh-device-assist: workspace lifecycle')
      }
      if (docked) {
        ctx.slots.inject('main', function () {
          return ctx.slots.register({ name: 'main', key: PANEL_ID }, function DeviceAssistMain() {
            return h(AssistView)
          })
        })
        ctx.slots.inject('sidebar.panellist', function () {
          return ctx.slots.register(
            {
              name: 'sidebar.panellist',
              id: PANEL_ID,
              order: -5,
              label: function () {
                return PANEL_LABEL
              },
            },
            function DeviceAssistIcon(props) {
              return h(DeviceIcon, { size: (props && props.size) || 18 })
            },
          )
        })
      } else {
        ctx.slots.inject('sidebar.footer.action', function () {
          return ctx.slots.register(
            { name: 'sidebar.footer.action', id: PANEL_ID, order: -5 },
            function DeviceAssistFooter(props) {
              return h(Launcher, { wide: props && props.wide, workspace: workspace })
            },
          )
        })
      }
      console.log(
        docked
          ? '[device-assist] 已注册侧栏 panellist「' + PANEL_LABEL + '」+ 系统设置「设备MES」'
          : '[device-assist] 已注册侧栏 footer「' + PANEL_LABEL + '」+ 系统设置「设备MES」',
      )
    }

    module.exports = { inject: ['slots', 'layout'], apply: apply }
    return module.exports
  },
})
