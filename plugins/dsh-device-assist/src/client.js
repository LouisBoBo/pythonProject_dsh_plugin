/**
 * 左侧栏「AI 设备分析助手」：紧扣实时采集 / 健康诊断 / 根因研判 / 预测维护 / 停机损失
 * BUILD_MARK: device-assist-0.2.38-review-harden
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
      var res = await fetch(apiBase() + path, Object.assign({ cache: 'no-store' }, opts || {}))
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
     * 侧栏「AI根因研判」是否展示：只认权威字段，正常/待机不打扰。
     * 需要：矩阵非正常，或联机停/离线/报警，或严重维修未闭环，或非计划时长/高风险。
     */
    function needsDrawerRca(opts) {
      var d = opts.device || {}
      var ht = opts.health || {}
      var st = opts.statusTag || healthStatusTag({ health: ht, online: d.online })
      var mesKind = String(opts.mesKind || '')
      if (st.cls === 'down' || st.cls === 'warn') return true
      if (!d.online) return true
      if (mesKind === 'stop' || mesKind === 'offline' || mesKind === 'alarm') return true
      if ((ht.criticalAlarms || 0) > 0) return true
      if ((ht.unplannedStopHours || 0) >= 1) return true
      if ((ht.downtimeRisk || 0) >= 70) return true
      return false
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
      if (old && old.getAttribute('data-v') === 'proto-12') return
      if (old && old.parentNode) old.parentNode.removeChild(old)
      var s = document.createElement('style')
      s.id = CSS_ID
      s.setAttribute('data-v', 'proto-12')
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
        '.da-rca-layout{display:grid;grid-template-columns:238px 1fr;gap:16px}',
        '.da-case-item{border:1px solid var(--line);border-radius:9px;padding:11px 12px;margin-bottom:9px;cursor:pointer;background:#fff;transition:.15s}',
        '.da-case-item:hover{border-color:var(--brand)}',
        '.da-case-item.on{border-color:var(--brand);background:var(--brand-soft);box-shadow:0 0 0 2px rgba(21,84,209,.08)}',
        '.da-case-item .c-top{display:flex;justify-content:space-between;align-items:center;gap:6px}',
        '.da-case-item .c-id{font-size:11px;color:var(--brand);font-weight:700}',
        '.da-case-item .c-name{font-size:12.5px;font-weight:600;margin-top:5px}',
        '.da-case-item .c-desc{font-size:11px;color:var(--ink3);margin-top:3px}',
        '.da-pipeline{display:flex;align-items:center;gap:0;background:#f8faff;border:1px solid #e4ecff;border-radius:9px;padding:12px 10px;margin-bottom:14px;overflow-x:auto}',
        '.da-step{display:flex;align-items:center;gap:7px;flex:1;min-width:112px}',
        '.da-step-n{width:22px;height:22px;border-radius:50%;background:#e6ecf8;color:#8fa1c2;display:flex;align-items:center;justify-content:center;font-size:11px;font-weight:700;flex:none}',
        '.da-step-t{font-size:11.5px;color:var(--ink3);white-space:nowrap}',
        '.da-step:after{content:"";flex:1;height:1px;background:#dfe6f5;margin:0 8px;min-width:8px}',
        '.da-step:last-child:after{display:none}',
        '.da-step.done .da-step-n{background:var(--brand);color:#fff}',
        '.da-step.done .da-step-t{color:var(--brand);font-weight:600}',
        '.da-step.run .da-step-n{background:#fff;border:2px solid var(--brand);color:var(--brand);animation:da-pulse2 1s infinite}',
        '.da-reason{border:1px solid var(--line);border-radius:9px;padding:11px 13px;margin-bottom:9px;display:flex;gap:12px;align-items:flex-start}',
        '.da-reason.top{background:#fbfdff;border-color:#bfd3f8}',
        '.da-r-rank{width:24px;height:24px;border-radius:6px;background:#f0f3f9;color:var(--ink2);display:flex;align-items:center;justify-content:center;font-size:12px;font-weight:700;flex:none}',
        '.da-reason.top .da-r-rank{background:var(--brand);color:#fff}',
        '.da-r-title{font-size:12.5px;font-weight:600;display:flex;justify-content:space-between;gap:10px}',
        '.da-r-pct{color:var(--brand);font-weight:700}',
        '.da-r-desc{font-size:11.5px;color:var(--ink2);margin-top:4px;line-height:1.6}',
        '.da-r-bar{height:5px;background:#eef1f6;border-radius:3px;margin-top:8px;overflow:hidden}',
        '.da-r-bar i{display:block;height:100%;border-radius:3px;background:linear-gradient(90deg,#1554d1,#5b9bff)}',
        '.da-evidence{display:flex;gap:9px;padding:9px 0;border-bottom:1px dashed var(--line2);font-size:11.8px;color:var(--ink2);line-height:1.6}',
        '.da-evidence:last-child{border-bottom:none}',
        '.da-ev-dot{width:6px;height:6px;border-radius:50%;background:var(--brand);margin-top:6px;flex:none}',
        '.da-two-col{display:grid;grid-template-columns:1fr 1fr;gap:14px}',
        '.da-info-box{border:1px solid var(--line);border-radius:9px;padding:12px 14px;background:#fbfcfe}',
        '.da-info-box h5{margin:0 0 8px;font-size:12px;font-weight:700}',
        '.da-info-box p{margin:0;font-size:11.5px;color:var(--ink2);line-height:1.7}',
        '.da-info-box.ok{background:#f3f9f5;border-color:#d5ecdd}',
        '.da-info-box.ok h5{color:#0d8a44}',
        '.da-info-box.ok b{color:#0d8a44}',
        '.da-info-box ul{list-style:none;font-size:11.5px;color:var(--ink2);line-height:1.9;margin:0;padding:0}',
        '.da-info-box li:before{content:"·";color:var(--brand);font-weight:700;margin-right:6px}',
        '.da-kv-row{display:flex;justify-content:space-between;align-items:center;font-size:11.8px;padding:6px 0;border-bottom:1px dashed var(--line2);gap:10px}',
        '.da-kv-row:last-child{border-bottom:none}',
        '.da-kv-row span{color:var(--ink3);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        '.da-kv-row b{color:var(--ink);font-weight:700;font-variant-numeric:tabular-nums;flex:none}',
        '.da-kv-click{cursor:pointer;border-radius:6px;margin:0 -6px;padding-left:6px;padding-right:6px}',
        '.da-kv-click:hover{background:#f3f6fc}',
        '.da-grid-2>.da-panel{display:flex;flex-direction:column;min-height:0}',
        '.da-insight-stack{display:flex;flex-direction:column;gap:10px;flex:1}',
        '.da-insight-stack .da-ai-banner{margin-bottom:0}',
        '.da-stat-row{display:flex;gap:22px;flex-wrap:wrap}',
        '.da-stat{min-width:96px}',
        '.da-stat .s-v{font-size:20px;font-weight:700;font-variant-numeric:tabular-nums}',
        '.da-stat .s-l{font-size:11px;color:var(--ink3);margin-top:2px}',
        '.da-gantt{display:grid;grid-template-columns:120px repeat(7,1fr);gap:0;font-size:11px;align-items:center}',
        '.da-gantt .gh{padding:7px 4px;text-align:center;color:var(--ink3);font-size:10.5px;border-bottom:1px solid var(--line)}',
        '.da-gantt .gl{padding:9px 4px;color:var(--ink2);font-weight:500;border-bottom:1px solid var(--line2)}',
        '.da-gantt .gc{height:34px;border-bottom:1px solid var(--line2);position:relative}',
        '.da-gantt .gbar{position:absolute;left:4px;right:4px;top:9px;height:16px;border-radius:4px;background:var(--brand-soft);color:var(--brand);font-size:10px;display:flex;align-items:center;padding-left:7px;white-space:nowrap;overflow:hidden}',
        '.da-gantt .gbar.warn{background:#fff3d8;color:#a56c00}',
        '.da-gantt .gbar.danger{background:#fde6e4;color:#c0261b}',
        '.da-scroll-x{overflow-x:auto}',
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
        '@media(max-width:1250px){.da-kpi-grid{grid-template-columns:repeat(3,1fr)}.da-grid-2{grid-template-columns:1fr}.da-rca-layout{grid-template-columns:200px 1fr}}',
        '@media(max-width:720px){.da-kpi-grid{grid-template-columns:repeat(2,1fr)}.da-metric-grid{grid-template-columns:1fr 1fr}.da-two-col{grid-template-columns:1fr}}',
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
      var settingsState = useState(null)
      var settings = settingsState[0]
      var setSettings = settingsState[1]
      var busyState = useState('')
      var busy = busyState[0]
      var setBusy = busyState[1]
      var diagState = useState(null)
      var diagnose = diagState[0]
      var setDiagnose = diagState[1]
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
        return t === 'decide' || t === 'plan' || t === 'reports'
      }

      function closeDrawer() {
        setDrawerOpen(false)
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

      function loadReports() {
        return api('/api/reports')
          .then(function (data) {
            setReports(data.items || [])
          })
          .catch(function (e) {
            flashToast(false, String(e.message || e))
          })
      }

      function loadSettings() {
        return api('/api/settings')
          .then(function (data) {
            setSettings(data)
          })
          .catch(function (e) {
            flashToast(false, String(e.message || e))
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
          if (tab === 'decide' || tab === 'plan' || tab === 'reports') {
            loadOverview(gen).then(function (data) {
              if (tab === 'decide') scheduleStopHoursPoll(data)
            })
          }
          if (tab === 'reports') {
            loadReports()
          } else if (tab === 'settings') {
            loadSettings()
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
                : tab === 'settings' || tab === 'reports' || tab === 'plan'
                  ? PANEL_LABEL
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
            ['settings', '设置'],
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
                var queue = (function () {
                  // 服务端已与洞察 Top 对齐；有 priorityQueue 时勿再客户端重排，否则 Top 机被挤出前 8
                  if (mission && mission.priorityQueue && mission.priorityQueue.length) {
                    return mission.priorityQueue.slice()
                  }
                  return sortByRisk(devices)
                    .slice(0, 12)
                    .map(function (d) {
                      return {
                        deviceId: d.id,
                        name: d.name,
                        title: (d.health && d.health.leaderHint) || d.name,
                        detail: (d.health && d.health.leaderHint) || '',
                        downtimeRisk: (d.health && d.health.downtimeRisk) || 0,
                        pdmWindowDays: (d.health && d.health.pdmWindowDays) || 99,
                      }
                    })
                })()
                var highRisk = decideCounts.decide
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

                function alertMeta(r) {
                  if (r.pdmWindowDays === 0 || r.downtimeRisk >= 70)
                    return { tag: 'down', label: '高危', icon: '' }
                  return { tag: 'warn', label: '预警', icon: 'o' }
                }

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
                        String((summary.alarm || 0) + (summary.watch || 0) || activeWarnCount),
                        h('small', null, '台'),
                      ]),
                      h('div', { className: 'da-kpi-delta down' }, [
                        highRisk + ' 高危',
                        h('span', null, ' · 需优先处置'),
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
                    h('div', { className: 'da-panel' }, [
                      h('div', { className: 'da-panel-head' }, [
                        h('div', { className: 'da-panel-title' }, [
                          h('span', { className: 'bar' }),
                          'AI 实时告警队列',
                        ]),
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'da-btn sm',
                            onClick: function () {
                              setTab('plan')
                            },
                          },
                          '查看全部',
                        ),
                      ]),
                      queue.length
                        ? queue.slice(0, 8).map(function (r) {
                            var m = alertMeta(r)
                            return h(
                              'div',
                              {
                                className: 'da-alert-item',
                                key: r.deviceId + r.title,
                                onClick: function () {
                                  peekDevice(r.deviceId)
                                },
                              },
                              [
                                h(
                                  'div',
                                  { className: 'da-a-icon' + (m.icon ? ' ' + m.icon : '') },
                                  '!',
                                ),
                                h('div', { className: 'da-a-body' }, [
                                  h('div', { className: 'da-a-title' }, [
                                    h('span', null, r.name + ' · ' + (r.title || r.detail)),
                                    h('em', null, pillarLabel(r.pillar)),
                                  ]),
                                  h('div', { className: 'da-a-desc' }, r.detail || r.title || '—'),
                                  h('div', { className: 'da-a-meta' }, [
                                    h('span', { className: 'da-tag ' + m.tag }, m.label),
                                    h('span', { className: 'da-tag grey' }, '风险 ' + r.downtimeRisk),
                                  ]),
                                ]),
                              ],
                            )
                          })
                        : h('div', { className: 'da-empty' }, '当前无活跃告警'),
                    ]),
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
                var caseQueue =
                  (mission && mission.priorityQueue && mission.priorityQueue.length
                    ? mission.priorityQueue
                    : sortByRisk(devices)
                        .slice(0, 8)
                        .map(function (d) {
                          return {
                            deviceId: d.id,
                            name: d.name,
                            title: (d.health && d.health.leaderHint) || d.name,
                            detail: (d.health && d.health.leaderHint) || '',
                            downtimeRisk: (d.health && d.health.downtimeRisk) || 0,
                            pdmWindowDays: (d.health && d.health.pdmWindowDays) || 99,
                          }
                        })) || []
                var selId = detail && detail.device && detail.device.id
                var pipeDone = !!diagnose
                var steps = [
                  '多源数据对齐',
                  '异常特征识别',
                  '工况与告警比对',
                  '知识库检索',
                  '结论与建议生成',
                ]

                function caseTag(r) {
                  if (r.pdmWindowDays === 0 || r.downtimeRisk >= 70)
                    return { cls: 'down', text: '高危' }
                  return { cls: 'warn', text: '预警' }
                }

                return h('div', { key: 'rca-proto' }, [
                  h('div', { className: 'da-page-head' }, [
                    h('div', null, [
                      h('h1', null, '故障根因智能研判'),
                      h(
                        'p',
                        null,
                        '从「一条告警」到「带证据链的处置建议」，工程师确认与决策',
                      ),
                    ]),
                    h('div', { className: 'da-head-actions' }, [
                      h('span', { className: 'da-chip' }, 'MES 只读 · 不生成工单'),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'da-btn primary',
                          disabled: !detail || busy === 'diag',
                          onClick: runDiag,
                        },
                        busy === 'diag' ? '研判中…' : '重新研判',
                      ),
                    ]),
                  ]),
                  h('div', { className: 'da-rca-layout' }, [
                    h('div', null, [
                      h('div', { className: 'da-panel', style: { padding: 14 } }, [
                        h('div', { className: 'da-panel-head', style: { marginBottom: 10 } }, [
                          h('div', { className: 'da-panel-title', style: { fontSize: '12.5px' } }, [
                            h('span', { className: 'bar' }),
                            '待研判队列',
                          ]),
                        ]),
                        caseQueue.length
                          ? caseQueue.map(function (r) {
                              var tg = caseTag(r)
                              return h(
                                'div',
                                {
                                  key: r.deviceId,
                                  className:
                                    'da-case-item' + (selId === r.deviceId ? ' on' : ''),
                                  onClick: function () {
                                    openDevice(r.deviceId, 'plan')
                                  },
                                },
                                [
                                  h('div', { className: 'c-top' }, [
                                    h('span', { className: 'c-id' }, r.deviceId),
                                    h('span', { className: 'da-tag ' + tg.cls }, tg.text),
                                  ]),
                                  h('div', { className: 'c-name' }, r.name),
                                  h('div', { className: 'c-desc' }, r.title || r.detail || '—'),
                                ],
                              )
                            })
                          : h('div', { className: 'da-empty' }, '暂无待研判设备'),
                      ]),
                    ]),
                    h('div', { className: 'da-panel' }, [
                      !detail
                        ? h('div', { className: 'da-empty' }, '请从左侧队列或总览选择一台设备')
                        : [
                            h('div', { className: 'da-panel-head', key: 'ph' }, [
                              h('div', { className: 'da-panel-title' }, [
                                h('span', { className: 'bar' }),
                                'AI 研判流水线 ',
                                h('span', { className: 'da-panel-sub' }, detail.device.name),
                              ]),
                              h(
                                'span',
                                { className: 'da-tag blue' },
                                pipeDone ? '已完成' : '待运行',
                              ),
                            ]),
                            h(
                              'div',
                              { className: 'da-pipeline', key: 'pipe' },
                              steps.map(function (label, i) {
                                var cls = 'da-step'
                                if (pipeDone) cls += ' done'
                                else if (i === 0) cls += ' run'
                                return h('div', { className: cls, key: 's' + i }, [
                                  h('i', { className: 'da-step-n' }, i + 1),
                                  h('span', { className: 'da-step-t' }, label),
                                ])
                              }),
                            ),
                            diagnose
                              ? h('div', { className: 'da-ai-banner', key: 'ban' }, [
                                  h('div', { className: 'ai-mark' }, 'AI'),
                                  h('div', null, [
                                    h('h4', null, diagnose.summary || '研判结论'),
                                    h(
                                      'p',
                                      null,
                                      '综合置信度 ' +
                                        pct(diagnose.confidence) +
                                        ' · 基于 MES / 测点证据',
                                    ),
                                  ]),
                                ])
                              : h('div', { className: 'da-ai-banner', key: 'ban2' }, [
                                  h('div', { className: 'ai-mark' }, 'AI'),
                                  h('div', null, [
                                    h('h4', null, '尚未运行研判'),
                                    h(
                                      'p',
                                      null,
                                      '点击「重新研判」基于当前设备 MES 证据生成根因排序与维护建议。',
                                    ),
                                  ]),
                                ]),
                            h('div', { className: 'da-two-col', key: 'cols' }, [
                              h('div', null, [
                                h(
                                  'div',
                                  { className: 'da-panel-title', style: { fontSize: '12.5px', marginBottom: 9 } },
                                  '可能根因排序（置信度）',
                                ),
                                (diagnose && diagnose.rootCauses && diagnose.rootCauses.length
                                  ? diagnose.rootCauses
                                  : []
                                ).map(function (c, i) {
                                  var p = Math.round(Number(c.confidence || 0) * 100)
                                  return h(
                                    'div',
                                    {
                                      className: 'da-reason' + (i === 0 ? ' top' : ''),
                                      key: 'rc' + c.rank,
                                    },
                                    [
                                      h('div', { className: 'da-r-rank' }, c.rank || i + 1),
                                      h('div', { style: { flex: 1 } }, [
                                        h('div', { className: 'da-r-title' }, [
                                          h('span', null, c.cause),
                                          h('span', { className: 'da-r-pct' }, p + '%'),
                                        ]),
                                        h('div', { className: 'da-r-desc' }, c.evidence || '—'),
                                        h('div', { className: 'da-r-bar' }, [
                                          h('i', { style: { width: p + '%' } }),
                                        ]),
                                      ]),
                                    ],
                                  )
                                }),
                                !diagnose
                                  ? h('div', { className: 'da-muted' }, '运行研判后显示根因列表')
                                  : null,
                              ]),
                              h('div', null, [
                                h(
                                  'div',
                                  { className: 'da-panel-title', style: { fontSize: '12.5px', marginBottom: 9 } },
                                  '证据链',
                                ),
                                (diagnose && diagnose.evidence && diagnose.evidence.length
                                  ? diagnose.evidence
                                  : diagnose && diagnose.rootCauses
                                    ? diagnose.rootCauses.map(function (c) {
                                        return c.evidence
                                      })
                                    : []
                                ).map(function (line, ei) {
                                  if (!line) return null
                                  return h('div', { className: 'da-evidence', key: 'ev' + ei }, [
                                    h('i', { className: 'da-ev-dot' }),
                                    h('div', null, line),
                                  ])
                                }),
                                diagnose &&
                                diagnose.pdm &&
                                diagnose.pdm.length
                                  ? h('div', { className: 'da-info-box', style: { marginTop: 10 } }, [
                                      h('h5', null, '预测性维护建议'),
                                      h(
                                        'ul',
                                        null,
                                        diagnose.pdm.map(function (p, pi) {
                                          return h(
                                            'li',
                                            { key: 'pdm' + pi },
                                            urgencyLabel(p.urgency) +
                                              '：' +
                                              p.action +
                                              (p.evidence ? '（' + p.evidence + '）' : ''),
                                          )
                                        }),
                                      ),
                                    ])
                                  : null,
                              ]),
                            ]),
                            h('div', { className: 'da-toolbar', style: { marginTop: 14 } }, [
                              h(
                                'button',
                                {
                                  type: 'button',
                                  className: 'da-btn sm',
                                  disabled: busy === 'rpt',
                                  onClick: function () {
                                    setBusy('rpt')
                                    api('/api/report', {
                                      method: 'POST',
                                      headers: { 'Content-Type': 'application/json' },
                                      body: JSON.stringify({
                                        deviceId: detail.device.id,
                                        windowMin: 30,
                                      }),
                                    })
                                      .then(function (data) {
                                        setReportMd(data.markdown || '')
                                        setDiagnose(data.diagnose || diagnose)
                                        flashToast(true, '报告已生成')
                                        loadReports()
                                      })
                                      .catch(function (e) {
                                        flashToast(false, String(e.message || e))
                                      })
                                      .finally(function () {
                                        setBusy('')
                                      })
                                  },
                                },
                                busy === 'rpt' ? '生成中…' : '生成报告',
                              ),
                              h(
                                'button',
                                {
                                  type: 'button',
                                  className: 'da-btn sm',
                                  onClick: function () {
                                    var draft =
                                      '请对设备 ' +
                                      detail.device.id +
                                      '（' +
                                      detail.device.name +
                                      '）调用 zr_device_diagnose，给出根因排序与维护建议。禁止编造金额。'
                                    if (tryFillComposer(draft)) flashToast(true, '已填入对话')
                                    else flashToast(false, '未找到对话输入框')
                                  },
                                },
                                '带到对话',
                              ),
                              reportMd
                                ? h(
                                    'button',
                                    {
                                      type: 'button',
                                      className: 'da-btn sm ghost',
                                      onClick: function () {
                                        setTab('reports')
                                      },
                                    },
                                    '查看报告列表',
                                  )
                                : null,
                            ]),
                          ],
                    ]),
                  ]),
                ])
              })()
            : null,

          tab === 'reports'
            ? (function () {
                var pdmList = sortByMaint(
                  devices.filter(function (d) {
                    var w = Number(d.health && d.health.pdmWindowDays)
                    return Number.isFinite(w) && w <= 7
                  }),
                )
                var ganttRows = pdmList.slice(0, 6)
                var dayLabels = ['今天', '+1', '+2', '+3', '+4', '+5', '+6']

                return h('div', { key: 'pdm-proto' }, [
                  h('div', { className: 'da-page-head' }, [
                    h('div', null, [
                      h('h1', null, '预测性维护'),
                      h(
                        'p',
                        null,
                        '按实际劣化状态与 MES 维护窗口安排检查（只读，不写回工单）',
                      ),
                    ]),
                    h('div', { className: 'da-head-actions' }, [
                      h('span', { className: 'da-chip' }, '状态驱动 CBM'),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'da-btn primary',
                          onClick: function () {
                            setTab('plan')
                          },
                        },
                        '查看高危研判',
                      ),
                    ]),
                  ]),
                  h('div', { className: 'da-panel' }, [
                    h('div', { className: 'da-panel-head' }, [
                      h('div', { className: 'da-panel-title' }, [
                        h('span', { className: 'bar' }),
                        '维护窗口统计',
                      ]),
                      h('span', { className: 'da-panel-sub' }, '来自 mission.pdm 汇总'),
                    ]),
                    h('div', { className: 'da-stat-row' }, [
                      h('div', { className: 'da-stat' }, [
                        h('div', { className: 's-v' }, String((mission && mission.pdm && mission.pdm.immediate) || 0)),
                        h('div', { className: 's-l' }, '立即'),
                      ]),
                      h('div', { className: 'da-stat' }, [
                        h(
                          'div',
                          { className: 's-v', style: { color: 'var(--brand)' } },
                          String((mission && mission.pdm && mission.pdm.within3d) || 0),
                        ),
                        h('div', { className: 's-l' }, '三天内'),
                      ]),
                      h('div', { className: 'da-stat' }, [
                        h(
                          'div',
                          { className: 's-v', style: { color: 'var(--ok)' } },
                          String((mission && mission.pdm && mission.pdm.within7d) || 0),
                        ),
                        h('div', { className: 's-l' }, '七天内'),
                      ]),
                    ]),
                  ]),
                  h('div', { className: 'da-panel' }, [
                    h('div', { className: 'da-panel-head' }, [
                      h('div', { className: 'da-panel-title' }, [
                        h('span', { className: 'bar' }),
                        '七日内维护优先级',
                      ]),
                      h('span', { className: 'da-panel-sub' }, '点击行查看研判'),
                    ]),
                    h(
                      'div',
                      { className: 'da-scroll-x' },
                      h('table', { className: 'da-table' }, [
                        h('thead', null, [
                          h('tr', null, [
                            h('th', null, '设备'),
                            h('th', null, '关键指标'),
                            h('th', null, '健康度'),
                            h('th', null, '窗口'),
                            h('th', null, '优先级'),
                            h('th', null, '操作'),
                          ]),
                        ]),
                        h(
                          'tbody',
                          null,
                          pdmList.length
                            ? pdmList.map(function (d) {
                                var ht = d.health || {}
                                var pri =
                                  ht.pdmWindowDays === 0
                                    ? { cls: 'down', text: '高' }
                                    : ht.pdmWindowDays <= 3
                                      ? { cls: 'alert', text: '中' }
                                      : { cls: 'warn', text: '低' }
                                return h(
                                  'tr',
                                  {
                                    key: d.id,
                                    onClick: function () {
                                      openDevice(d.id, 'plan')
                                    },
                                  },
                                  [
                                    h('td', null, [h('b', null, d.name), ' ', d.id]),
                                    h('td', null, ht.leaderHint || '—'),
                                    h('td', null, barMiniEl(ht.score)),
                                    h(
                                      'td',
                                      null,
                                      ht.pdmWindowDays === 0 ? '立即' : ht.pdmWindowDays + ' 天',
                                    ),
                                    h('td', null, h('span', { className: 'da-tag ' + pri.cls }, pri.text)),
                                    h('td', null, [
                                      h(
                                        'button',
                                        {
                                          type: 'button',
                                          className: 'da-btn sm',
                                          onClick: function (e) {
                                            e.stopPropagation()
                                            openDevice(d.id, 'plan')
                                          },
                                        },
                                        '查看研判',
                                      ),
                                    ]),
                                  ],
                                )
                              })
                            : h('tr', null, h('td', { colSpan: 6 }, '暂无 7 日内窗口设备')),
                        ),
                      ]),
                    ),
                  ]),
                  ganttRows.length && overview
                    ? h('div', { className: 'da-panel' }, [
                        h('div', { className: 'da-panel-head' }, [
                          h('div', { className: 'da-panel-title' }, [
                            h('span', { className: 'bar' }),
                            '未来 7 天窗口示意',
                          ]),
                          h('span', { className: 'da-panel-sub' }, '按 pdmWindowDays 只读映射'),
                        ]),
                        h(
                          'div',
                          { className: 'da-gantt' },
                          [h('div', { className: 'gh' })].concat(
                            dayLabels.map(function (lb) {
                              return h('div', { className: 'gh', key: lb }, lb)
                            }),
                          ).concat(
                            ganttRows.flatMap(function (d) {
                              var w = Math.max(0, Math.min(6, Number(d.health && d.health.pdmWindowDays) || 0))
                              var barCls =
                                w === 0 ? 'gbar danger' : w <= 3 ? 'gbar warn' : 'gbar'
                              return [
                                h('div', { className: 'gl', key: 'l' + d.id }, d.name),
                              ].concat(
                                dayLabels.map(function (_lb, col) {
                                  return h(
                                    'div',
                                    { className: 'gc', key: d.id + 'c' + col },
                                    col === w
                                      ? h(
                                          'div',
                                          { className: barCls },
                                          w === 0 ? '立即' : 'D+' + w,
                                        )
                                      : null,
                                  )
                                }),
                              )
                            }),
                          ),
                        ),
                      ])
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

          tab === 'settings' && settings
            ? h('div', { key: 'settings-proto' }, [
                h('div', { className: 'da-page-head' }, [
                  h('div', null, [
                    h('h1', null, '设置'),
                    h('p', null, '数据源与本机调度（业务凭证在系统设置 → 设备MES）'),
                  ]),
                ]),
                h('div', { className: 'da-panel' }, [
                  h('div', { className: 'da-panel-title' }, [
                    h('span', { className: 'bar' }),
                    '数据源（系统设置 → 设备MES）',
                  ]),
                  h(
                    'div',
                    { className: 'd', style: { color: 'var(--da-text2)', marginBottom: 10 } },
                    settings.hint,
                  ),
                  h(
                    'div',
                    { style: { display: 'grid', gap: 8 } },
                    [
                      '当前解析：' +
                        (settings.resolve || (settings.source && settings.source.mode) || '—'),
                      '数据源：' +
                        ((settings.source && settings.source.mode) || '—') +
                        ' · ' +
                        ((settings.source && settings.source.note) || ''),
                      'MES base_url：' +
                        ((settings.mes && settings.mes.baseUrl) || '未配置') +
                        (settings.mes && settings.mes.hasUser ? ' · 已配账号' : '') +
                        (settings.mes && settings.mes.hasToken ? ' · 已配 token' : ''),
                      '采集 API：' +
                        String(settings.api && settings.api.collectConfigured) +
                        ((settings.api && settings.api.baseUrl && settings.api.collectConfigured
                          ? ' · ' + settings.api.baseUrl
                          : '') || ''),
                      'LLM 已配：' + String(settings.llmConfigured),
                    ].map(function (lineText, i) {
                      return h('div', { key: i }, lineText)
                    }),
                  ),
                ]),
                h('div', { className: 'da-panel' }, [
                  h('div', { className: 'da-panel-title' }, [
                    h('span', { className: 'bar' }),
                    '本机调度',
                  ]),
                  h(
                    'div',
                    { style: { display: 'grid', gap: 8 } },
                    [
                      '端口：' + ((settings.view && settings.view.port) || port()),
                      '轮询：' + ((settings.view && settings.view.pollSec) || 20) + 's',
                      'forceMock：' + String(settings.view && settings.view.forceMock),
                      '数据目录：' + ((settings.view && settings.view.dataRoot) || ''),
                    ].map(function (lineText, i) {
                      return h('div', { key: 's' + i }, lineText)
                    }),
                  ),
                  h('div', { className: 'da-toolbar', style: { marginTop: 12 } }, [
                    h(
                      'button',
                      {
                        className: 'da-btn primary',
                        type: 'button',
                        disabled: busy === 'probe',
                        onClick: function () {
                          setBusy('probe')
                          api('/api/probe')
                            .then(function (data) {
                              var p = data.probe || {}
                              flashToast(
                                !!p.ok,
                                (p.ok ? '探测成功' : '探测失败') +
                                  ' · ' +
                                  (p.kind || '') +
                                  ' · ' +
                                  (p.detail || ''),
                              )
                              loadSettings()
                            })
                            .catch(function (e) {
                              flashToast(false, String(e.message || e))
                            })
                            .finally(function () {
                              setBusy('')
                            })
                        },
                      },
                      busy === 'probe' ? '探测中…' : '探测 MES/采集',
                    ),
                    h(
                      'button',
                      {
                        className: 'da-btn',
                        type: 'button',
                        onClick: function () {
                          api('/api/settings', {
                            method: 'PATCH',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({
                              forceMock: !(settings.view && settings.view.forceMock),
                            }),
                          })
                            .then(function () {
                              flashToast(true, '已切换 forceMock')
                              loadSettings()
                              loadOverview()
                            })
                            .catch(function (e) {
                              flashToast(false, String(e.message || e))
                            })
                        },
                      },
                      settings.view && settings.view.forceMock
                        ? '关闭 forceMock（启用真源）'
                        : '打开 forceMock（回 Mock）',
                    ),
                  ]),
                ]),
              ])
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
            if (!drawerOpen && !(detail && detail.device)) return null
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
                needsDrawerRca({
                  device: d,
                  health: ht,
                  statusTag: st,
                  mesKind: mesKind,
                })
                  ? h(
                      'button',
                      {
                        type: 'button',
                        className: 'da-btn primary sm',
                        title: '进入故障根因研判',
                        onClick: function () {
                          closeDrawer()
                          openDevice(d.id, 'plan')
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
