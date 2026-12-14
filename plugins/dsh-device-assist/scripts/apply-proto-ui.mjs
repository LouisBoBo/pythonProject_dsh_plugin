/**
 * One-shot patch: rewrite AssistView UI to EquipAI prototype. Run from plugin root.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dir = dirname(fileURLToPath(import.meta.url))
const clientPath = join(__dir, '../src/client.js')
let src = readFileSync(clientPath, 'utf8')

src = src.replace(
  /BUILD_MARK: device-assist-0\.2\.8-cockpit/,
  'BUILD_MARK: device-assist-0.2.9-proto',
)

const cssStart = src.indexOf('    function ensureCss() {')
const cssEnd = src.indexOf('    function DeviceIcon(props) {')
if (cssStart < 0 || cssEnd < 0) throw new Error('ensureCss bounds not found')

const newEnsureCss = `    function cellClassForDevice(d) {
      var ht = d.health || {}
      var lv = ht.level
      if (!d.online || lv === 'offline') return 'down'
      if (lv === 'alarm') return 'alert'
      if (lv === 'watch') return 'warn'
      return 'ok'
    }

    function healthStatusTag(d) {
      var ht = d.health || {}
      var lv = ht.level
      if (!d.online || lv === 'offline') return { cls: 'down', text: '离线' }
      if (lv === 'alarm') return { cls: 'alert', text: '预警' }
      if (lv === 'watch') return { cls: 'warn', text: '注意' }
      return { cls: 'ok', text: '正常' }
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
      if (old && old.getAttribute('data-v') === 'proto-1') return
      if (old && old.parentNode) old.parentNode.removeChild(old)
      var s = document.createElement('style')
      s.id = CSS_ID
      s.setAttribute('data-v', 'proto-1')
      s.textContent = [
        '@keyframes da-fade-up{from{opacity:0;transform:translateY(5px)}to{opacity:1;transform:none}}',
        '@keyframes da-spin{to{transform:rotate(360deg)}}',
        '@keyframes da-pulse{50%{box-shadow:0 0 0 6px rgba(47,208,122,0)}}',
        '@keyframes da-pulse2{50%{box-shadow:0 0 0 5px rgba(21,84,209,.1)}}',
        '.da-root{--bg:#f3f5f9;--panel:#fff;--ink:#101828;--ink2:#475467;--ink3:#98a2b3;--line:#e6e9ef;--line2:#f0f2f6;--brand:#1554d1;--brand-soft:#eaf1ff;--cyan:#0e8fa8;--ok:#12a150;--warn:#e5a11a;--alert:#ee6c33;--down:#d92d20;--shadow:0 1px 2px rgba(16,24,40,.04),0 8px 22px rgba(16,24,40,.045);--da-text:var(--ink);--da-text2:var(--ink2);--da-text3:var(--ink3);--da-border:var(--line);--da-brand:var(--brand);--da-brand-soft:var(--brand-soft);--da-ok:var(--ok);--da-watch:var(--warn);--da-alarm:var(--down);--da-accent:var(--cyan);--da-bg2:var(--bg);--da-radius:11px;--da-shadow:var(--shadow);display:flex;flex-direction:column;height:100%;min-height:0;background:var(--bg);color:var(--ink);font-family:"PingFang SC","Microsoft YaHei","Segoe UI",system-ui,sans-serif;font-size:13px;line-height:1.5}',
        '.da-head{display:flex;align-items:center;gap:12px;padding:12px 20px;background:var(--panel);border-bottom:1px solid var(--line);flex-shrink:0}',
        '.da-brand{font-size:15px;font-weight:700}',
        '.da-brand small{display:block;font-weight:500;color:var(--ink3);font-size:12px;margin-top:2px}',
        '.da-pill{margin-left:auto;display:flex;align-items:center;gap:7px;padding:4px 10px;border-radius:999px;background:#f2f4f8;color:var(--ink2);font-size:11.5px;border:1px solid var(--line)}',
        '.da-pill:before{content:"";width:7px;height:7px;border-radius:50%;background:#2fd07a;box-shadow:0 0 0 3px rgba(47,208,122,.16);animation:da-pulse 2s infinite}',
        '.da-tabs{display:flex;gap:4px;padding:0 16px;background:var(--panel);border-bottom:1px solid var(--line);flex-shrink:0;overflow-x:auto}',
        '.da-tab{appearance:none;border:0;background:transparent;color:var(--ink2);padding:11px 12px;cursor:pointer;font:inherit;font-size:13px;position:relative;white-space:nowrap}',
        '.da-tab.on{color:var(--brand);font-weight:600}',
        '.da-tab.on:after{content:"";position:absolute;left:12px;right:12px;bottom:0;height:2px;background:var(--brand)}',
        '.da-body{flex:1;overflow:auto;padding:20px 22px 40px;animation:da-fade-up .25s ease both}',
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
        '.da-kpi-grid{display:grid;grid-template-columns:repeat(6,1fr);gap:12px;margin-bottom:16px}',
        '.da-kpi{background:#fff;border:1px solid var(--line);border-radius:11px;padding:14px 14px 12px;box-shadow:var(--shadow);position:relative;overflow:hidden}',
        '.da-kpi:before{content:"";position:absolute;left:0;top:0;bottom:0;width:3px;background:var(--brand)}',
        '.da-kpi.k2:before{background:var(--ok)}.da-kpi.k3:before{background:var(--alert)}.da-kpi.k4:before{background:var(--cyan)}.da-kpi.k5:before{background:#7c5cd6}.da-kpi.k6:before{background:var(--warn)}',
        '.da-kpi-label{font-size:11.5px;color:var(--ink2)}',
        '.da-kpi-val{font-size:23px;font-weight:700;letter-spacing:-.5px;margin:5px 0 2px;font-variant-numeric:tabular-nums}',
        '.da-kpi-val small{font-size:12px;font-weight:500;color:var(--ink2);margin-left:2px}',
        '.da-kpi-delta{font-size:11px;color:var(--ok)}',
        '.da-kpi-delta.down{color:var(--down)}',
        '.da-kpi-delta span{color:var(--ink3)}',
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
        '.da-info-box ul{list-style:none;font-size:11.5px;color:var(--ink2);line-height:1.9;margin:0;padding:0}',
        '.da-info-box li:before{content:"·";color:var(--brand);font-weight:700;margin-right:6px}',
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
      ].join('\\n')
      document.head.appendChild(s)
    }

`

src = src.slice(0, cssStart) + newEnsureCss + src.slice(cssEnd)

// Remove old PlantScoreGauge + gaugeColor if still there
src = src.replace(/    function gaugeColor[\s\S]*?    function pct\(/m, '    function pct(')

// AssistView patches
src = src.replace(
  /function needsOverview\(t\) \{\s*return t === 'warn' \|\| t === 'decide'\s*\}/,
  "function needsOverview(t) {\n        return t === 'warn' || t === 'decide' || t === 'plan' || t === 'reports'\n      }",
)

src = src.replace(
  /var pollRef = useRef\(null\)\s*var PAGE_SIZE = 10/,
  `var pollRef = useRef(null)
      var PAGE_SIZE = 10
      var WARN_PAGE_SIZE = 15
      var profileDevState = useState('')
      var profileDevId = profileDevState[0]
      var setProfileDevId = profileDevState[1]
      var warnPageState = useState(1)
      var warnPage = warnPageState[0]
      var setWarnPage = warnPageState[1]`,
)

src = src.replace(
  /if \(tab === 'decide'\) \{\s*loadOverview\(gen\)\s*\} else if \(tab === 'warn'\) \{\s*loadOverview\(gen\)\s*loadAlarms\(\)\s*\} else if \(tab === 'reports'\) \{\s*loadReports\(\)\s*\}/,
  `if (tab === 'decide' || tab === 'warn' || tab === 'plan' || tab === 'reports') {
            loadOverview(gen)
          }
          if (tab === 'warn') {
            loadAlarms()
          } else if (tab === 'reports') {
            loadReports()
          }`,
)

src = src.replace(
  /if \(tab === 'warn' \|\| tab === 'decide'\) \{/,
  "if (tab === 'warn' || tab === 'decide' || tab === 'plan' || tab === 'reports') {",
)

src = src.replace(
  /\['decide', '总览驾驶舱'\],\s*\['warn', '停机预警'\],\s*\['plan', 'AI 研判'\],\s*\['reports', '报告'\],/,
  `['decide', '总览驾驶舱'],
            ['warn', '设备健康画像'],
            ['plan', '故障根因研判'],
            ['reports', '预测性维护'],`,
)

const startMark = '          tab === \'decide\' && overview'
const endMark = '          tab === \'settings\' && settings'
const startIdx = src.indexOf(startMark)
const endIdx = src.indexOf(endMark)
if (startIdx < 0 || endIdx < 0) throw new Error('tab render bounds not found')

const newTabRender = readFileSync(join(__dir, 'proto-tab-render.fragment.js'), 'utf8')
src = src.slice(0, startIdx) + newTabRender + '\n\n          ' + src.slice(endIdx)

writeFileSync(clientPath, src)
console.log('Patched', clientPath)