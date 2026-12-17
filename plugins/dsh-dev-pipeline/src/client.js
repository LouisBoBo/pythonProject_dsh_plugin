/**
 * 输入栏「一体化」开关 + 流水线时间轴（只挂 conversation.chat.turnTail）。
 * 对齐宿主 Agent 步骤轨：只显示已开始的步骤，当前步展开；
 * 已经展开过的步骤完成后保持展开，避免过程刚写出来就被收起。
 * 过程用轮询推送，人工介入在输出区里出确认卡，不再弹全屏模态。
 * 宿主在回合完成时折叠工具组。时间轴必须挂在 turnTail（折叠区外），
 * 并用本回合的起止时间认领任务，回合结束后继续留在这条消息下面。
 * BUILD_MARK: dp-0.1.3-step5-inplace
 */
window.__ModuleLoader__.load({
  id: '@zhongruan/dsh-dev-pipeline',
  factory: (require) => {
    var module = { exports: {} }
    var React = require('react')
    var h = React.createElement
    var useState = React.useState
    var useEffect = React.useEffect
    var useRef = React.useRef

    var API_BASE = 'http://127.0.0.1:18793'
    var SWITCH_URL = API_BASE + '/switch'
    var OPEN = {
      queued: 1,
      running: 1,
      paused: 1,
      waiting_hitl: 1,
      waiting_gate: 1,
      waiting_acceptance: 1,
      frozen: 1,
      needs_human_review: 1,
    }
    var COMPLETE = { pass: 1, skipped: 1, fail: 1, cancelled: 1 }

    function ensureCss() {
      if (typeof document === 'undefined') return
      if (document.getElementById('dsh-pipe-ui-css')) return
      var style = document.createElement('style')
      style.id = 'dsh-pipe-ui-css'
      style.textContent = [
        '.dsh-pipe-switch{box-sizing:border-box;flex:none;height:28px;margin:0;padding:0 10px;border:1px solid var(--border,#e5e7eb);border-radius:8px;background:transparent;color:inherit;cursor:pointer;font:inherit;font-size:12px;line-height:20px;white-space:nowrap}',
        '.dsh-pipe-switch:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}',
        '.dsh-pipe-switch.is-on{color:var(--dsw-alias-label-primary,#111827);background:var(--dsw-alias-interactive-bg-hover,rgba(17,24,39,.08));font-weight:600}',
        '.dsh-pipe-switch:disabled{cursor:default;opacity:.55}',
        '.dsh-pipe-rewind{margin:0 0 12px;padding:10px 12px;border:1px solid rgba(210,153,34,.35);border-radius:8px;background:rgba(210,153,34,.08);font-size:12.5px;line-height:1.5}',
        '.dsh-pipe-rewind-title{font-weight:600;margin:0 0 6px;color:#d29922}',
        '.dsh-pipe-rewind-list{margin:0;padding-left:1.2em}',
        '.dsh-pipe-rewind-list li{margin:2px 0}',

        '.dsh-pipe-card{font-size:14px;line-height:1.55;color:inherit;max-width:100%;padding:2px 0 10px}',
        '.dsh-pipe-head{display:flex;align-items:center;gap:8px;cursor:pointer;user-select:none;padding:2px 0 10px;color:inherit;min-width:0}',
        '.dsh-pipe-pause{margin-left:auto;flex:none;height:24px;padding:0 8px;border:1px solid var(--border,#e5e7eb);border-radius:6px;background:transparent;color:inherit;cursor:pointer;font:inherit;font-size:12px;line-height:22px}',
        '.dsh-pipe-pause:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}',
        '.dsh-pipe-pause:disabled{opacity:.55;cursor:default}',
        '.dsh-pipe-badge{width:18px;height:18px;flex:none;border-radius:50%;border:1.5px solid rgba(127,127,127,.5);display:inline-flex;align-items:center;justify-content:center;font-size:11px;line-height:1;opacity:.9}',
        '.dsh-pipe-badge.is-done{border-color:#3fb950;color:#3fb950}',
        '.dsh-pipe-badge.is-fail{border-color:#f85149;color:#f85149}',
        '.dsh-pipe-badge.is-wait{border-color:#d29922;color:#d29922}',
        '.dsh-pipe-badge.is-cancel{color:rgba(127,127,127,.8)}',
        '.dsh-pipe-badge.is-run{border-color:rgba(47,111,237,.55)}',
        '.dsh-pipe-badge.is-run:before{content:"";width:6px;height:6px;border-radius:50%;background:#2f6fed;animation:dsh-pipe-glow 1.6s ease-out infinite}',
        '.dsh-pipe-head-title{font-weight:600;font-size:14px;letter-spacing:.01em;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
        '.dsh-pipe-head-meta{font-size:12px;opacity:.55;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}',
        '.dsh-pipe-head-chev{margin-left:auto;flex:none;opacity:.45;font-size:11px;transform:rotate(-90deg);transition:transform .18s ease}',
        '.dsh-pipe-card.is-open .dsh-pipe-head-chev{transform:none}',

        '.dsh-pipe-rail{position:relative;margin:0;padding:2px 0 0 30px}',
        '.dsh-pipe-step{position:relative;padding:0 0 16px 0;animation:dsh-pipe-in .3s cubic-bezier(.22,.61,.36,1) both}',
        '.dsh-pipe-step.is-last{padding-bottom:2px}',
        '.dsh-pipe-step:before{content:"";position:absolute;left:-21px;top:24px;bottom:0;width:1.5px;border-radius:1px;background:rgba(127,127,127,.16)}',
        '.dsh-pipe-step.is-last:before{display:none}',
        '.dsh-pipe-step.is-pass:before{background:linear-gradient(180deg,rgba(63,185,80,.5),rgba(63,185,80,.24))}',
        '.dsh-pipe-step.is-fail:before{background:linear-gradient(180deg,rgba(248,81,73,.55),rgba(248,81,73,.24))}',
        '.dsh-pipe-step.is-run:before{background:linear-gradient(180deg,rgba(47,111,237,.55),rgba(47,111,237,.1))}',
        '.dsh-pipe-step.is-wait:before{background:linear-gradient(180deg,rgba(210,153,34,.5),rgba(210,153,34,.16))}',
        '.dsh-pipe-step.is-skip:before{background:rgba(127,127,127,.16)}',
        '.dsh-pipe-node{position:absolute;left:-30px;top:0;width:20px;height:20px;box-sizing:border-box;border-radius:50%;display:inline-flex;align-items:center;justify-content:center;font-size:10.5px;font-weight:600;line-height:1;z-index:1;color:rgba(127,127,127,.85);background:rgba(127,127,127,.14);border:1px solid rgba(127,127,127,.32);font-variant-numeric:tabular-nums;animation:dsh-pipe-pop .34s cubic-bezier(.34,1.56,.64,1) both}',
        '.dsh-pipe-node.is-run{color:#2f6fed;background:transparent;border-color:transparent}',
        '.dsh-pipe-node.is-run:before{content:"";position:absolute;inset:0;border-radius:50%;border:2px solid rgba(47,111,237,.2);border-top-color:#2f6fed;animation:dsh-pipe-rotate 1s linear infinite}',
        '.dsh-pipe-node.is-pass{color:#fff;background:#3fb950;border-color:#3fb950;animation:dsh-pipe-pop .34s cubic-bezier(.34,1.56,.64,1) both,dsh-pipe-pass .7s ease-out .06s both}',
        '.dsh-pipe-node.is-fail{color:#fff;background:#f85149;border-color:#f85149;animation:dsh-pipe-pop .34s cubic-bezier(.34,1.56,.64,1) both,dsh-pipe-fail .8s ease-out .06s both}',
        '.dsh-pipe-node.is-wait{color:#fff;background:#d29922;border-color:#d29922;animation:dsh-pipe-pop .34s cubic-bezier(.34,1.56,.64,1) both,dsh-pipe-breathe 2.2s ease-in-out .45s infinite}',
        '.dsh-pipe-node.is-cancel{color:rgba(127,127,127,.9);background:rgba(127,127,127,.16);border-color:rgba(127,127,127,.32)}',
        '.dsh-pipe-step-head{display:flex;align-items:baseline;gap:8px;min-width:0;cursor:pointer;user-select:none}',
        '.dsh-pipe-step-title{font-size:13px;font-weight:600;letter-spacing:.01em;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;opacity:.92;transition:opacity .2s ease,color .2s ease}',
        '.dsh-pipe-step.is-pass .dsh-pipe-step-title,.dsh-pipe-step.is-cancel .dsh-pipe-step-title{opacity:.6;font-weight:500}',
        '.dsh-pipe-step.is-fail .dsh-pipe-step-title{color:#f85149;opacity:.95}',
        '.dsh-pipe-step.is-pending .dsh-pipe-step-title{opacity:.5;font-weight:500}',
        '.dsh-pipe-step-state{margin-left:auto;flex:none;font-size:11px;opacity:.5;white-space:nowrap;font-variant-numeric:tabular-nums;transition:color .2s ease,opacity .2s ease}',
        '.dsh-pipe-step.is-pass .dsh-pipe-step-state{color:#3fb950;opacity:.78}',
        '.dsh-pipe-step.is-skip .dsh-pipe-step-state{color:inherit;opacity:.45}',
        '.dsh-pipe-step.is-run .dsh-pipe-step-state{color:#2f6fed;opacity:.9}',
        '.dsh-pipe-step.is-wait .dsh-pipe-step-state{color:#d29922;opacity:.95}',
        '.dsh-pipe-step.is-fail .dsh-pipe-step-state{color:#f85149;opacity:.95}',
        '.dsh-pipe-thought{margin:4px 0 0;font-size:13px;line-height:1.5;opacity:.72;color:inherit;overflow-wrap:anywhere}',
        '.dsh-pipe-step.is-run .dsh-pipe-thought{opacity:.95}',
        '.dsh-pipe-step.is-pass .dsh-pipe-thought{opacity:.55}',
        '.dsh-pipe-step.is-pending .dsh-pipe-thought{opacity:.45}',
        '.dsh-pipe-action{margin:8px 0 0}',
        '.dsh-pipe-fold{display:grid;grid-template-rows:0fr;opacity:0;transition:grid-template-rows .3s cubic-bezier(.4,0,.2,1),opacity .22s ease}',
        '.dsh-pipe-fold.is-open{grid-template-rows:1fr;opacity:1}',
        '.dsh-pipe-fold-inner{min-height:0;overflow:hidden}',

        '.dsh-pipe-workbox{position:relative;margin:8px 0 0 2px;padding:0 0 0 14px;max-height:320px;overflow:auto;scrollbar-width:thin;overscroll-behavior:contain}',
        '.dsh-pipe-workbox:before{content:"";position:absolute;left:3px;top:3px;bottom:6px;border-left:1px dashed rgba(127,127,127,.22)}',
        '.dsh-pipe-work{position:relative;padding:1px 0 7px 0;font-size:12.5px;line-height:1.5;opacity:.62}',
        '.dsh-pipe-work:last-child{padding-bottom:2px}',
        '.dsh-pipe-work:before{content:"";position:absolute;left:-14px;top:7px;width:5px;height:5px;border-radius:50%;background:rgba(127,127,127,.38)}',
        '.dsh-pipe-work.is-live:before{background:#2f6fed}',
        '.dsh-pipe-work.is-status{opacity:.45;font-size:12px}',
        '.dsh-pipe-work.is-warn{opacity:.9;color:#d29922}',
        '.dsh-pipe-work.is-error{opacity:.95;color:#f85149}',
        '.dsh-pipe-work-msg{margin:0;overflow-wrap:anywhere;white-space:pre-wrap}',
        '.dsh-pipe-toolchip{display:inline-flex;align-items:center;gap:7px;max-width:100%;padding:4px 9px;border-radius:8px;border:1px solid rgba(127,127,127,.25);background:rgba(127,127,127,.07);font-size:12.5px;line-height:1.35}',
        '.dsh-pipe-toolchip .ico{flex:none;opacity:.65;font-size:11px;width:1.2em;text-align:center;letter-spacing:-.5px}',
        '.dsh-pipe-toolchip .txt{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500}',

        '.dsh-pipe-live{margin-top:2px;animation:dsh-pipe-in .22s ease-out both}',
        '.dsh-pipe-live-label{display:inline-flex;align-items:center;gap:5px;font-size:11px;opacity:.5;margin-right:6px}',
        '.dsh-pipe-live-text{margin:2px 0 0;font-size:12.5px;line-height:1.55;opacity:.8;white-space:pre-wrap;overflow-wrap:anywhere;max-height:190px;overflow:hidden;-webkit-mask-image:linear-gradient(transparent 0,rgba(0,0,0,.9) 14px);mask-image:linear-gradient(transparent 0,rgba(0,0,0,.9) 14px)}',
        '.dsh-pipe-live-status{display:flex;align-items:center;gap:6px;font-size:12px;opacity:.55}',
        '.dsh-pipe-spin{width:7px;height:7px;border-radius:50%;background:#2f6fed;animation:dsh-pipe-glow 1.5s ease-out infinite;flex:none}',
        '.dsh-pipe-caret{display:inline-block;width:2px;height:12px;margin-left:2px;vertical-align:-2px;background:currentColor;opacity:.75;animation:dsh-pipe-blink 1s steps(1,end) infinite}',
        '.dsh-pipe-skeleton{height:10px;width:min(220px,70%);border-radius:5px;background:linear-gradient(90deg,rgba(127,127,127,.1) 25%,rgba(127,127,127,.22) 37%,rgba(127,127,127,.1) 63%);background-size:400px 100%;animation:dsh-pipe-shimmer 1.3s linear infinite}',

        '.dsh-pipe-hitl{margin:2px 0 6px;padding:11px 12px;border:1px solid rgba(210,153,34,.42);border-left-width:3px;border-radius:9px;background:rgba(210,153,34,.07);animation:dsh-pipe-in .24s ease-out both}',
        '.dsh-pipe-hitl-title{display:flex;align-items:center;gap:7px;font-size:13px;font-weight:600;line-height:1.4}',
        '.dsh-pipe-hitl-tag{flex:none;font-size:10px;font-weight:600;letter-spacing:.02em;padding:1px 6px;border-radius:999px;border:1px solid rgba(210,153,34,.5);color:#d29922;opacity:.95}',
        '.dsh-pipe-hitl-detail{margin:4px 0 0;font-size:12px;opacity:.62;overflow-wrap:anywhere}',
        '.dsh-pipe-ac{display:flex;align-items:flex-start;gap:8px;margin:8px 0 0;font-size:13px;line-height:1.45;cursor:pointer}',
        '.dsh-pipe-ac input{flex:none;margin:2px 0 0;accent-color:#2f6fed;cursor:pointer}',
        '.dsh-pipe-hitl-foot{display:flex;align-items:center;gap:8px;margin-top:11px;flex-wrap:wrap}',
        '.dsh-pipe-hitl-hint{font-size:11px;opacity:.45;margin-right:auto}',
        '.dsh-pipe-btn{border:1px solid rgba(127,127,127,.35);background:transparent;color:inherit;border-radius:7px;padding:5px 11px;font:inherit;font-size:12.5px;line-height:1.4;cursor:pointer;transition:background .15s ease,border-color .15s ease}',
        '.dsh-pipe-btn:hover:not(:disabled){background:rgba(127,127,127,.1)}',
        '.dsh-pipe-btn.primary{background:#2f6fed;border-color:#2f6fed;color:#fff}',
        '.dsh-pipe-btn.primary:hover:not(:disabled){background:#2a63d4;border-color:#2a63d4}',
        '.dsh-pipe-btn.danger{color:#f85149;border-color:rgba(248,81,73,.5)}',
        '.dsh-pipe-btn:disabled{opacity:.5;cursor:default}',
        '.dsh-pipe-runerr{margin:6px 0 0;font-size:12px;color:#f85149;overflow-wrap:anywhere}',
        '.dsh-pipe-artifacts{display:flex;flex-wrap:wrap;gap:4px 12px;padding:2px 0 0 30px;font-size:11.5px;opacity:.5;overflow-wrap:anywhere;animation:dsh-pipe-in .24s ease-out both}',
        '.dsh-pipe-note{font-size:12px;opacity:.5}',

        '@keyframes dsh-pipe-in{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}',
        '@keyframes dsh-pipe-pop{0%{transform:scale(.4);opacity:.2}60%{transform:scale(1.08);opacity:1}100%{transform:scale(1)}}',
        '@keyframes dsh-pipe-rotate{to{transform:rotate(360deg)}}',
        '@keyframes dsh-pipe-breathe{0%,100%{box-shadow:0 0 0 0 rgba(210,153,34,.32)}50%{box-shadow:0 0 0 5px rgba(210,153,34,0)}}',
        '@keyframes dsh-pipe-pass{0%{box-shadow:0 0 0 0 rgba(63,185,80,.45)}100%{box-shadow:0 0 0 7px rgba(63,185,80,0)}}',
        '@keyframes dsh-pipe-fail{0%{box-shadow:0 0 0 0 rgba(248,81,73,.5)}100%{box-shadow:0 0 0 7px rgba(248,81,73,0)}}',
        '@keyframes dsh-pipe-blink{0%,100%{opacity:.15}50%{opacity:.9}}',
        '@keyframes dsh-pipe-glow{0%{box-shadow:0 0 0 0 rgba(47,111,237,.4)}70%{box-shadow:0 0 0 6px rgba(47,111,237,0)}100%{box-shadow:0 0 0 0 rgba(47,111,237,0)}}',
        '@keyframes dsh-pipe-shimmer{0%{background-position:-160px 0}100%{background-position:220px 0}}',
        '@media (prefers-reduced-motion: reduce){.dsh-pipe-card,.dsh-pipe-step,.dsh-pipe-hitl,.dsh-pipe-badge.is-run:before,.dsh-pipe-node,.dsh-pipe-node.is-run:before,.dsh-pipe-spin,.dsh-pipe-caret,.dsh-pipe-skeleton,.dsh-pipe-live,.dsh-pipe-artifacts{animation:none !important}.dsh-pipe-fold,.dsh-pipe-head-chev,.dsh-pipe-step-title,.dsh-pipe-step-state{transition:none !important}}',
      ].join('')
      document.head.appendChild(style)
    }

    function readSwitch() {
      return fetch(SWITCH_URL, { cache: 'no-store' }).then(function (res) {
        return res.json().then(function (body) {
          return { ok: res.ok && body && body.ok === true, enabled: body && body.enabled === true }
        })
      })
    }

    function writeSwitch(enabled) {
      return fetch(SWITCH_URL, {
        method: 'POST',
        cache: 'no-store',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: enabled === true }),
      }).then(function (res) {
        return res.json().then(function (body) {
          return {
            ok: res.ok && body && body.ok === true && body.enabled === (enabled === true),
            enabled: body && body.enabled === true,
          }
        })
      })
    }

    function paintSwitch(button, on, hint) {
      if (!button) return
      button.className = 'dsh-pipe-switch' + (on ? ' is-on' : '')
      button.setAttribute('aria-pressed', on ? 'true' : 'false')
      button.title = hint
    }

    function rememberSwitch(button) {
      if (!button || button.dataset.dshPipeReady === '1') return
      button.dataset.dshPipeReady = '1'
      readSwitch()
        .then(function (result) {
          if (!result.ok) return
          paintSwitch(
            button,
            result.enabled,
            result.enabled ? '已开启，本轮可以使用一体化需求开发' : '关闭时不会使用一体化需求开发',
          )
        })
        .catch(function () {
          paintSwitch(button, false, '开关服务未就绪，当前不会使用一体化需求开发')
        })
    }

    function toggleSwitch(event) {
      var button = event.currentTarget
      if (!button || button.dataset.dshPipeBusy === '1') return
      var next = button.getAttribute('aria-pressed') !== 'true'
      button.dataset.dshPipeBusy = '1'
      writeSwitch(next)
        .then(function (result) {
          button.dataset.dshPipeBusy = '0'
          if (!result.ok) {
            paintSwitch(button, false, '开关没有保存成功，当前仍按关闭处理')
            return
          }
          paintSwitch(
            button,
            result.enabled,
            result.enabled ? '已开启，本轮可以使用一体化需求开发' : '关闭时不会使用一体化需求开发',
          )
        })
        .catch(function () {
          button.dataset.dshPipeBusy = '0'
          paintSwitch(button, false, '开关服务未就绪，当前不会使用一体化需求开发')
        })
    }

    function DevPipelineSwitch() {
      return h(
        'button',
        {
          type: 'button',
          className: 'dsh-pipe-switch',
          'aria-pressed': 'false',
          'aria-label': '一体化需求开发',
          title: '关闭时不会使用一体化需求开发',
          ref: rememberSwitch,
          onClick: toggleSwitch,
        },
        '一体化',
      )
    }

    function fetchUi(runId) {
      return fetch(API_BASE + '/api/pipeline/runs/' + encodeURIComponent(runId), {
        cache: 'no-store',
      }).then(function (res) {
        return res.json().then(function (body) {
          return { ok: res.ok && body && body.ok === true, body: body }
        })
      })
    }

    function fetchLatest() {
      return fetch(API_BASE + '/api/pipeline/latest', { cache: 'no-store' }).then(function (res) {
        return res.json().then(function (body) {
          return { ok: res.ok && body && body.ok === true, body: body }
        })
      })
    }

    // 工具卡会随回合折叠卸载。这里记下「这条消息启动了哪个 run」，
    // turnTail 用回合起止时间认领，折叠后正文区仍能接着刷新。
    var PIPE_BIND_KEY = 'dsh-pipe-binds'
    var PIPE_BIND_EVENT = 'dsh-pipe-bind'
    var pipeBinds = []
    var latestShared = { at: 0, pending: null, got: null }

    function loadPipeBinds() {
      if (pipeBinds.length) return pipeBinds
      try {
        var raw = sessionStorage.getItem(PIPE_BIND_KEY)
        var parsed = raw ? JSON.parse(raw) : []
        if (Array.isArray(parsed)) {
          pipeBinds = parsed
            .filter(function (row) {
              return row && row.runId && Number(row.at) > 0
            })
            .slice(-20)
        }
      } catch (e0) {}
      return pipeBinds
    }

    function rememberPipeRun(runId, atMs) {
      var id = String(runId || '')
      if (!id) return
      var at = Number(atMs)
      if (!Number.isFinite(at) || at <= 0) at = Date.now()
      loadPipeBinds()
      for (var i = 0; i < pipeBinds.length; i += 1) {
        if (String(pipeBinds[i].runId) !== id) continue
        if (at < Number(pipeBinds[i].at)) {
          pipeBinds[i].at = at
          try {
            sessionStorage.setItem(PIPE_BIND_KEY, JSON.stringify(pipeBinds))
          } catch (e1) {}
        }
        return
      }
      pipeBinds.push({ runId: id, at: at })
      if (pipeBinds.length > 20) pipeBinds = pipeBinds.slice(-20)
      try {
        sessionStorage.setItem(PIPE_BIND_KEY, JSON.stringify(pipeBinds))
      } catch (e2) {}
      try {
        window.dispatchEvent(new CustomEvent(PIPE_BIND_EVENT))
      } catch (e3) {}
    }

    function runStartedInTurn(startedMs, start, end) {
      if (!start || !Number.isFinite(startedMs)) return false
      var hi = end > 0 ? end + 8000 : Date.now() + 5000
      return startedMs >= start - 5000 && startedMs <= hi
    }

    function runIdForWindow(start, end) {
      var list = loadPipeBinds()
      var best = ''
      var bestAt = -1
      for (var i = 0; i < list.length; i += 1) {
        var at = Number(list[i].at) || 0
        if (!runStartedInTurn(at, start, end)) continue
        if (at >= bestAt) {
          bestAt = at
          best = String(list[i].runId || '')
        }
      }
      return best
    }

    function fetchLatestShared() {
      var now = Date.now()
      if (latestShared.got && latestShared.got.ok && now - latestShared.at < 800) {
        return Promise.resolve(latestShared.got)
      }
      if (latestShared.pending) return latestShared.pending
      latestShared.pending = fetchLatest()
        .then(function (got) {
          latestShared.pending = null
          if (got && got.ok) {
            latestShared.got = got
            latestShared.at = Date.now()
          }
          return got
        })
        .catch(function () {
          latestShared.pending = null
          return { ok: false, body: null }
        })
      return latestShared.pending
    }

    function postAction(payload) {
      return fetch(API_BASE + '/api/pipeline/action', {
        method: 'POST',
        cache: 'no-store',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload || {}),
      }).then(function (res) {
        return res.json().then(function (body) {
          return { ok: res.ok && body && body.ok === true, body: body }
        })
      })
    }

    function formatElapsed(startIso, endMs) {
      var start = Date.parse(startIso || '')
      if (!Number.isFinite(start)) return ''
      var sec = Math.max(0, Math.floor((endMs - start) / 1000))
      var h = Math.floor(sec / 3600)
      var m = Math.floor((sec % 3600) / 60)
      var s = sec % 60
      function pad(n) {
        return n < 10 ? '0' + String(n) : String(n)
      }
      return h > 0 ? String(h) + ':' + pad(m) + ':' + pad(s) : pad(m) + ':' + pad(s)
    }

    function stripThink(text) {
      return String(text || '')
        .replace(/^[·•*\-–—]\s*/, '')
        .trim()
    }

    function oneLine(text, max) {
      var line = String(text || '')
        .replace(/\s+/g, ' ')
        .trim()
      return line.length > max ? line.slice(0, max) + '…' : line
    }

    function actionIcon(kind) {
      if (kind === 'code') return '</>'
      if (kind === 'shell') return '>_'
      if (kind === 'review') return '◎'
      if (kind === 'ship') return '↑'
      if (kind === 'check') return '☑'
      return '·'
    }

    function toolIcon(name) {
      var n = String(name || '').toLowerCase()
      if (/delete|remove/.test(n)) return '⌫'
      if (/edit|write|replace|patch|apply/.test(n)) return '✎'
      if (/read|open|get|view|cat/.test(n)) return '▤'
      if (/search|grep/.test(n)) return '⌕'
      if (/find|glob|list|ls/.test(n)) return '☰'
      if (/shell|bash|command|terminal|exec|run/.test(n)) return '>_'
      if (/plan|todo/.test(n)) return '☑'
      return '›'
    }

    function toolVerb(name) {
      var n = String(name || '').toLowerCase()
      if (/delete|remove/.test(n)) return '删除'
      if (/edit|write|replace|patch|apply/.test(n)) return '编辑'
      if (/read|open|get|view|cat/.test(n)) return '读取'
      if (/search|grep/.test(n)) return '搜索'
      if (/find|glob/.test(n)) return '查找'
      if (/list|ls/.test(n)) return '列出'
      if (/shell|bash|command|terminal|exec|run/.test(n)) return '执行'
      if (/plan|todo/.test(n)) return '更新计划'
      return ''
    }

    function isToolRunning(status) {
      var s = String(status || '').toLowerCase()
      if (!s) return true
      return /^(running|pending|start|started|progress|queued|working|in_progress)/.test(s)
    }

    function liveToolLabel(live) {
      var target = String(live.path || live.pattern || live.command || '').trim()
      var verb = toolVerb(live.name)
      if (target) return verb ? verb + ' ' + target : target
      return String(live.name || '').trim() || '工具调用'
    }

    /** 只保留已经开始的大步；还没轮到的步不渲染，避免 11 步一起出现。 */
    function visibleSteps(view) {
      var steps = (view && view.steps) || []
      var active = !!(view && OPEN[view.status])
      var out = []
      for (var i = 0; i < steps.length; i += 1) {
        var step = steps[i]
        if (!step || !step.status) continue
        if (step.status !== 'pending') out.push(step)
        else if (active && String(step.step_id) === String(view.current_step)) out.push(step)
        // 打回后 6/7 会变 pending，但仍要保留上轮痕迹，不能整段消失。
        else if (Number(step.attempts || 0) > 0 || String(step.summary || '').trim()) out.push(step)
      }
      if (!out.length && active) {
        var current = null
        for (var j = 0; j < steps.length; j += 1) {
          if (String(steps[j].step_id) === String(view.current_step)) {
            current = steps[j]
            break
          }
        }
        if (current) out.push(current)
      }
      return out
    }

    function stepClass(status, current, runStatus) {
      if (status === 'pass' || status === 'skipped') return 'is-pass'
      if (status === 'fail') return 'is-fail'
      if (status === 'cancelled') return 'is-cancel'
      if (status === 'running') return 'is-run'
      if (status === 'waiting_hitl' || status === 'waiting_acceptance') return 'is-wait'
      if (current && OPEN[runStatus]) return 'is-run'
      return 'is-pending'
    }

    function stepStateText(step, current, runStatus, now) {
      if (step.status === 'running') {
        var running = formatElapsed(step.started_at, now)
        return running ? '执行中 ' + running : '执行中'
      }
      if (step.status === 'waiting_hitl') return '等待确认'
      if (step.status === 'waiting_acceptance') return '人工验收'
      if (step.status === 'pass') {
        var spent =
          step.started_at && step.ended_at
            ? formatElapsed(step.started_at, Date.parse(step.ended_at))
            : ''
        return spent ? '完成 · ' + spent : '完成'
      }
      if (step.status === 'skipped') return '跳过'
      if (step.status === 'fail') return '失败'
      if (step.status === 'cancelled') return '已取消'
      if (current && OPEN[runStatus]) return runStatus === 'queued' ? '待开始' : '准备中'
      return '待执行'
    }

    function useNow(active) {
      var state = useState(Date.now())
      var now = state[0]
      var setNow = state[1]
      useEffect(
        function () {
          if (!active) return undefined
          var timer = setInterval(function () {
            setNow(Date.now())
          }, 1000)
          return function () {
            clearInterval(timer)
          }
        },
        [active],
      )
      return now
    }

    function ToolChip(props) {
      return h(
        'span',
        { className: 'dsh-pipe-toolchip', title: props.label },
        h('span', { className: 'ico' }, props.icon || '›'),
        h('span', { className: 'txt' }, props.label),
      )
    }

    function WorkRow(props) {
      var row = props.row || {}
      if (row.kind === 'think') {
        var thought = stripThink(row.message)
        if (!thought) return null
        return h(
          'div',
          { className: 'dsh-pipe-work' },
          h('p', { className: 'dsh-pipe-work-msg' }, thought),
        )
      }
      if (row.kind === 'tool') {
        return h(
          'div',
          { className: 'dsh-pipe-work' },
          h(ToolChip, { icon: '›', label: String(row.message || '工具调用') }),
        )
      }
      if (row.kind === 'warn' || row.kind === 'error') {
        return h(
          'div',
          { className: 'dsh-pipe-work ' + (row.kind === 'error' ? 'is-error' : 'is-warn') },
          h('p', { className: 'dsh-pipe-work-msg' }, String(row.message || '')),
        )
      }
      var text = String(row.message || '').trim()
      if (!text) return null
      return h(
        'div',
        { className: 'dsh-pipe-work is-status' },
        h('p', { className: 'dsh-pipe-work-msg' }, text),
      )
    }

    function LiveRow(props) {
      var live = props.live
      if (!live) return null
      var kind = String(live.kind || '')
      var text = String(live.text || '')
      if (kind === 'tool') {
        if (!isToolRunning(live.tool_status)) return null
        return h(
          'div',
          { className: 'dsh-pipe-work is-live' },
          h('div', { className: 'dsh-pipe-live-status' }, [
            h('span', { className: 'dsh-pipe-spin', key: 's' }),
            h('span', { key: 't' }, liveToolLabel(live)),
          ]),
        )
      }
      if (kind === 'thinking' || kind === 'assistant') {
        var lines = text.split(/\r?\n/)
        if (lines.length > 12) text = lines.slice(-12).join('\n')
        text = stripThink(text)
        if (!text.trim()) return null
        return h(
          'div',
          { className: 'dsh-pipe-work is-live' },
          h('div', { className: 'dsh-pipe-live' }, [
            h('div', { className: 'dsh-pipe-live-label', key: 'l' }, [
              h('span', { className: 'dsh-pipe-spin', key: 'd' }),
              h('span', { key: 't' }, kind === 'thinking' ? '思考中' : '旁白'),
            ]),
            h(
              'p',
              { className: 'dsh-pipe-live-text', key: 'x' },
              text,
              h('span', { className: 'dsh-pipe-caret' }, ''),
            ),
          ]),
        )
      }
      if (!text.trim()) return null
      return h(
        'div',
        { className: 'dsh-pipe-work is-live' },
        h('div', { className: 'dsh-pipe-live-status' }, [
          h('span', { className: 'dsh-pipe-spin', key: 's' }),
          h('span', { key: 't' }, oneLine(text, 180)),
        ]),
      )
    }

    function PipelineStepRow(props) {
      var step = props.step
      var current = props.current
      var runStatus = props.runStatus
      var live = props.live
      var now = props.now
      var stateCls = stepClass(step.status, current, runStatus)
      var complete = !!COMPLETE[step.status]
      var initialOpen = step.status === 'fail' || (!complete && !!current)
      var openState = useState(initialOpen)
      var open = openState[0]
      var setOpen = openState[1]
      var everState = useState(initialOpen)
      var ever = everState[0]
      var setEver = everState[1]
      var boxRef = useRef(null)
      var stickRef = useRef(true)
      var rows = step.work || []
      var liveSeq = live ? Number(live.seq) || 0 : 0

      useEffect(
        function () {
          // 只负责打开，不在变成 pass/skipped 的同一拍收起。
          // 挂载时已经完成的历史步 initialOpen 为 false，这里也不会把它们撑开。
          if (step.status === 'fail') setOpen(true)
          else if (current && !complete) setOpen(true)
        },
        [step.status, current, complete],
      )

      useEffect(
        function () {
          if (open && !ever) setEver(true)
        },
        [open, ever],
      )

      useEffect(
        function () {
          if (!open) return
          var box = boxRef.current
          if (box && stickRef.current) box.scrollTop = box.scrollHeight
        },
        [rows.length, liveSeq, open, ever],
      )

      function onScroll() {
        var box = boxRef.current
        if (!box) return
        stickRef.current = box.scrollHeight - box.scrollTop - box.clientHeight < 24
      }

      function toggle() {
        setOpen(function (prev) {
          return !prev
        })
      }

      var nodeCls =
        'dsh-pipe-node ' +
        (step.status === 'skipped' || step.status === 'cancelled' ? 'is-cancel' : stateCls)
      var glyph = String(step.step_id || '')
      if (step.status === 'pass') glyph = '✓'
      else if (step.status === 'fail') glyph = '✕'
      else if (step.status === 'skipped' || step.status === 'cancelled') glyph = '–'
      else if (step.status === 'waiting_hitl' || step.status === 'waiting_acceptance') glyph = '…'

      var stepCls = 'dsh-pipe-step ' + stateCls
      if (step.status === 'skipped') stepCls += ' is-skip'
      if (props.last) stepCls += ' is-last'

      var children = [
        h('span', { className: nodeCls, key: 'node-' + step.status }, glyph),
        h('div', { className: 'dsh-pipe-step-head', key: 'head', onClick: toggle }, [
          h(
            'span',
            { className: 'dsh-pipe-step-title', key: 'title' },
            '第 ' + step.step_id + ' 步 · ' + step.title,
          ),
          h('span', { className: 'dsh-pipe-step-state', key: 'state' }, stepStateText(step, current, runStatus, now)),
        ]),
        h('p', { className: 'dsh-pipe-thought', key: 'thought' }, step.thought),
      ]

      var body = []
      if (ever) {
        if (step.action) {
          body.push(
            h(
              'div',
              { className: 'dsh-pipe-action', key: 'action' },
              h(ToolChip, { icon: actionIcon(step.action_kind), label: step.action }),
            ),
          )
        }
        var workChildren = []
        for (var i = 0; i < rows.length; i += 1) {
          workChildren.push(h(WorkRow, { key: 'w' + String(i), row: rows[i] }))
        }
        var showLive = liveVisible(live) && !liveDuplicate(rows, live)
        if (showLive) {
          workChildren.push(h(LiveRow, { key: 'live', live: live }))
        }
        var booting = step.status === 'running' || (current && (runStatus === 'queued' || runStatus === 'running'))
        if (!workChildren.length && booting) {
          workChildren.push(
            h(
              'div',
              { className: 'dsh-pipe-work is-live', key: 'skeleton' },
              h('div', { className: 'dsh-pipe-skeleton' }),
            ),
          )
        }
        if (workChildren.length) {
          body.push(
            h(
              'div',
              {
                className: 'dsh-pipe-workbox',
                key: 'work',
                ref: boxRef,
                onScroll: onScroll,
              },
              workChildren,
            ),
          )
        }
      }
      children.push(
        h(
          'div',
          { className: 'dsh-pipe-fold' + (open ? ' is-open' : ''), key: 'fold' },
          h('div', { className: 'dsh-pipe-fold-inner' }, body),
        ),
      )

      return h('div', { className: stepCls }, children)
    }

    function liveVisible(live) {
      if (!live) return false
      var kind = String(live.kind || '')
      if (kind === 'tool') return isToolRunning(live.tool_status)
      return !!String(live.text || '').trim()
    }

    /** 思考封口后会记一行账本事件；同一段内容不要同时以实时块再显示一遍。 */
    function liveDuplicate(rows, live) {
      if (!live || String(live.kind || '') !== 'thinking') return false
      var norm = String(live.text || '').replace(/\s+/g, ' ').trim()
      if (!norm) return false
      var list = rows || []
      for (var i = Math.max(0, list.length - 4); i < list.length; i += 1) {
        var row = list[i]
        if (!row || row.kind !== 'think') continue
        var msg = String(row.message || '').replace(/\s+/g, ' ').trim()
        if (msg && norm.indexOf(msg) >= 0) return true
      }
      return false
    }

    function checkedMap(hitl) {
      var map = {}
      ;((hitl && hitl.ac_items) || []).forEach(function (item) {
        map[item.id] = item.checked === true
      })
      return map
    }

    function HitlCard(props) {
      var view = props.view
      var hitl = (view && view.hitl) || {}
      var busy = props.busy
      var initial = checkedMap(hitl)
      var checkedState = useState(initial)
      var checked = checkedState[0]
      var setChecked = checkedState[1]
      var items = hitl.ac_items || []

      useEffect(
        function () {
          setChecked(checkedMap(hitl))
        },
        [view.run_id, view.status, hitl.kind, hitl.token],
      )

      var allChecked =
        items.length === 0 ||
        items.every(function (item) {
          return checked[item.id] === true
        })
      var checkedIds = items
        .filter(function (item) {
          return checked[item.id] === true
        })
        .map(function (item) {
          return item.id
        })

      var tag = hitl.kind === 'gate' ? '门禁' : hitl.kind === 'acceptance' ? '验收' : hitl.kind === 'review' ? '复核' : '确认'
      var buttons = []
      if (hitl.kind === 'gate') {
        buttons.push(
          h(
            'button',
            {
              key: 'reject',
              type: 'button',
              className: 'dsh-pipe-btn danger',
              disabled: busy,
              onClick: function () {
                props.onAction({ action: 'reject', token: hitl.token })
              },
            },
            '拒绝',
          ),
          h(
            'button',
            {
              key: 'approve',
              type: 'button',
              className: 'dsh-pipe-btn primary',
              disabled: busy,
              onClick: function () {
                props.onAction({ action: 'approve', token: hitl.token })
              },
            },
            '批准继续',
          ),
        )
      } else if (hitl.kind === 'confirm') {
        buttons.push(
          h(
            'button',
            {
              key: 'confirm',
              type: 'button',
              className: 'dsh-pipe-btn primary',
              disabled: busy,
              onClick: function () {
                props.onAction({ action: 'confirm', token: hitl.token })
              },
            },
            busy ? '处理中…' : '确认开工',
          ),
        )
      } else if (hitl.kind === 'acceptance') {
        buttons.push(
          h(
            'button',
            {
              key: 'accept',
              type: 'button',
              className: 'dsh-pipe-btn primary',
              disabled: busy || !allChecked,
              onClick: function () {
                props.onAction({ action: 'accept', checked_ids: checkedIds })
              },
            },
            busy ? '提交中…' : '提交验收',
          ),
        )
      } else if (hitl.kind === 'review' && hitl.token) {
        buttons.push(
          h(
            'button',
            {
              key: 'waiver',
              type: 'button',
              className: 'dsh-pipe-btn primary',
              disabled: busy,
              onClick: function () {
                props.onAction({ action: 'approve', token: hitl.token })
              },
            },
            '批准豁免',
          ),
        )
      } else if (hitl.kind === 'review' && hitl.reason_code === 'REVIEW_MODEL_UNAVAILABLE') {
        buttons.push(
          h(
            'button',
            {
              key: 'skip',
              type: 'button',
              className: 'dsh-pipe-btn primary',
              disabled: busy,
              onClick: function () {
                props.onAction({ action: 'skip_review' })
              },
            },
            '跳过复核继续',
          ),
        )
      }

      var hint = '确认后流水线自动继续'
      if (!buttons.length) hint = '请按提示人工处理后再继续'
      if (hitl.kind === 'acceptance') {
        hint = items.length && !allChecked ? '还有 ' + String(items.length - checkedIds.length) + ' 项未勾选' : '提交后流水线自动收尾'
      }

      var titleText = hitl.title || '需要确认'
      var titleChildren = []
      if (titleText.indexOf(tag) !== 0) {
        titleChildren.push(h('span', { className: 'dsh-pipe-hitl-tag', key: 'tag' }, tag))
      }
      titleChildren.push(h('span', { key: 'text' }, titleText))
      var body = [h('div', { className: 'dsh-pipe-hitl-title', key: 'title' }, titleChildren)]
      if (hitl.detail) {
        body.push(h('p', { className: 'dsh-pipe-hitl-detail', key: 'detail' }, hitl.detail))
      }
      if (hitl.kind === 'acceptance') {
        items.forEach(function (item) {
          body.push(
            h(
              'label',
              { className: 'dsh-pipe-ac', key: item.id },
              h('input', {
                type: 'checkbox',
                checked: checked[item.id] === true,
                disabled: busy,
                onChange: function (event) {
                  var on = event.currentTarget.checked
                  setChecked(function (prev) {
                    var next = {}
                    Object.keys(prev).forEach(function (id) {
                      next[id] = prev[id]
                    })
                    next[item.id] = on
                    return next
                  })
                },
              }),
              h('span', null, item.text),
            ),
          )
        })
      }
      body.push(
        h('div', { className: 'dsh-pipe-hitl-foot', key: 'foot' }, [
          h('span', { className: 'dsh-pipe-hitl-hint', key: 'hint' }, hint),
          h('span', { style: { flex: 'none' }, key: 'btns' }, buttons),
        ]),
      )
      var children = [h('div', { className: 'dsh-pipe-hitl', key: 'card' }, body)]
      if (props.err) {
        children.push(h('p', { className: 'dsh-pipe-runerr', key: 'err' }, props.err))
      }
      return h('div', null, children)
    }

    function PipelineRail(props) {
      var view = props.view
      var active = !!(view && OPEN[view.status])
      var ticking = !!(view && (view.status === 'running' || view.status === 'queued'))
      var now = useNow(ticking)
      var collapsedState = useState(false)
      var collapsed = collapsedState[0]
      var setCollapsed = collapsedState[1]
      if (!view) return null

      var steps = visibleSteps(view)
      var elapsedEnd = view.ended_at
        ? Date.parse(view.ended_at)
        : view.status === 'paused' && view.updated_at
          ? Date.parse(view.updated_at)
          : now
      var elapsed = formatElapsed(view.started_at, elapsedEnd)
      var meta =
        String(view.done_count || 0) +
        '/' +
        String(view.total_count || 11) +
        ' 步 · ' +
        (view.status_zh || view.status)
      if (view.fix_round > 0) meta += ' · 打回 ' + view.fix_round + '/' + view.max_fix_rounds
      if (elapsed) meta += ' · 已用 ' + elapsed

      var badgeChar = ''
      var badgeCls = 'is-wait'
      if (view.status === 'succeeded') {
        badgeChar = '✓'
        badgeCls = 'is-done'
      } else if (view.status === 'failed') {
        badgeChar = '!'
        badgeCls = 'is-fail'
      } else if (view.status === 'cancelled') {
        badgeChar = '–'
        badgeCls = 'is-cancel'
      } else if (view.status === 'running' || view.status === 'queued') {
        badgeCls = 'is-run'
      } else {
        badgeChar = '…'
      }

      var pauseLabel = ''
      var pauseAction = ''
      if (view.status === 'running' || view.status === 'queued') {
        pauseLabel = '暂停'
        pauseAction = 'pause'
      } else if (view.status === 'paused') {
        pauseLabel = '继续'
        pauseAction = 'resume'
      }
      var head = h('div', { className: 'dsh-pipe-head', key: 'head', onClick: function () { setCollapsed(!collapsed) } }, [
        h('span', { className: 'dsh-pipe-badge ' + badgeCls, key: 'badge' }, badgeChar || null),
        h('span', { className: 'dsh-pipe-head-title', key: 'title' }, '一体化开发'),
        h('span', { className: 'dsh-pipe-head-meta', key: 'meta' }, meta),
        pauseLabel
          ? h(
              'button',
              {
                type: 'button',
                className: 'dsh-pipe-pause',
                key: 'pause',
                disabled: !!props.busy,
                onClick: function (event) {
                  event.stopPropagation()
                  if (props.onAction) props.onAction({ action: pauseAction })
                },
              },
              props.busy ? '处理中…' : pauseLabel,
            )
          : null,
        h('span', { className: 'dsh-pipe-head-chev', key: 'chev' }, '⌄'),
      ])

      var railChildren = []
      var rewind = view.rewind
      if (rewind && (rewind.reason || (rewind.must_fix && rewind.must_fix.length))) {
        var fixItems = Array.isArray(rewind.must_fix) ? rewind.must_fix.slice(0, 6) : []
        railChildren.push(
          h('div', { className: 'dsh-pipe-rewind', key: 'rewind' }, [
            h(
              'div',
              { className: 'dsh-pipe-rewind-title', key: 'rt' },
              rewind.round
                ? '第 ' + rewind.round + ' 轮打回写码' + (rewind.source ? '（来自第 ' + rewind.source + ' 步）' : '')
                : '已打回写码',
            ),
            h('div', { key: 'rr' }, String(rewind.reason || '').trim() || '需按打回项改盘后继续'),
            fixItems.length
              ? h(
                  'ul',
                  { className: 'dsh-pipe-rewind-list', key: 'rl' },
                  fixItems.map(function (line, idx) {
                    return h('li', { key: 'rf-' + idx }, String(line || '').slice(0, 220))
                  }),
                )
              : null,
          ]),
        )
      }
      if (!steps.length) {
        railChildren.push(
          h(
            'div',
            { className: 'dsh-pipe-step is-run is-last', key: 'booting' },
            h('span', { className: 'dsh-pipe-node is-run' }),
            h(
              'div',
              { className: 'dsh-pipe-workbox', style: { maxHeight: 'none' } },
              h('div', { className: 'dsh-pipe-skeleton' }),
            ),
          ),
        )
      }
      steps.forEach(function (step, stepIndex) {
        // 打回会追加同号步骤：只有「该 step_id 的最后一条」才是当前焦点/live。
        var lastOfId = true
        for (var k = stepIndex + 1; k < steps.length; k += 1) {
          if (String(steps[k].step_id) === String(step.step_id)) {
            lastOfId = false
            break
          }
        }
        var isCurrent =
          String(step.step_id) === String(view.current_step) && lastOfId
        railChildren.push(
          h(PipelineStepRow, {
            key: String(step.step_id) + '-' + stepIndex,
            step: step,
            current: isCurrent,
            runStatus: view.status,
            now: now,
            active: active,
            last: stepIndex === steps.length - 1,
            live:
              isCurrent && view.live && String(view.live.step_id) === String(step.step_id)
                ? view.live
                : null,
          }),
        )
      })

      var arts = []
      if (view.artifacts && view.artifacts.commit_sha) arts.push('commit ' + view.artifacts.commit_sha)
      if (view.artifacts && view.artifacts.pr_url) arts.push('PR ' + oneLine(view.artifacts.pr_url, 72))
      if (view.artifacts && view.artifacts.deploy_summary) arts.push(view.artifacts.deploy_summary)
      if (arts.length) {
        railChildren.push(h('div', { className: 'dsh-pipe-artifacts', key: 'artifacts' }, arts.join(' · ')))
      }

      if (view.hitl && view.hitl.kind) {
        railChildren.push(
          h(HitlCard, {
            key: 'hitl-' + (view.hitl.token || view.hitl.kind || ''),
            view: view,
            busy: props.busy,
            err: props.err,
            onAction: props.onAction,
          }),
        )
      } else if (props.err) {
        railChildren.push(h('p', { className: 'dsh-pipe-runerr', key: 'err' }, props.err))
      }

      if (view.error && (view.status === 'failed' || view.status === 'needs_human_review')) {
        railChildren.push(h('p', { className: 'dsh-pipe-runerr', key: 'runerr' }, view.error))
      }

      return h(
        'div',
        { className: 'dsh-pipe-card' + (collapsed ? '' : ' is-open') },
        [
          head,
          collapsed ? null : h('div', { className: 'dsh-pipe-rail', key: 'rail' }, railChildren),
        ],
      )
    }

    function useRailController(runId0, opts) {
      var quiet = !!(opts && opts.quiet)
      var preferPoll = !!(opts && opts.preferPoll)
      // 已结算的 run 不再轮询：历史回合的 turnTail 卡每个都挂着轮询太浪费。
      var stopWhenDone = !!(opts && opts.stopWhenDone)
      var explicit = !!runId0
      var uiState = useState(null)
      var ui = uiState[0]
      var setUi = uiState[1]
      var errState = useState('')
      var err = errState[0]
      var setErr = errState[1]
      var busyState = useState(false)
      var busy = busyState[0]
      var setBusy = busyState[1]
      var runIdRef = useRef(runId0 || '')

      function applyResult(body) {
        if (!body || body.ok !== true || !body.pipeline_ui) {
          if (explicit && !quiet) setErr((body && body.summary) || '无法读取流水线状态')
          return false
        }
        var next = body.pipeline_ui
        setErr('')
        setUi(next)
        var id = String(next.run_id || '')
        if (id) {
          runIdRef.current = id
        }
        return true
      }

      useEffect(
        function () {
          var alive = true
          var es = null
          var timer = null
          var failures = 0
          var polling = false

          if (!runId0) return undefined

          function startPolling(interval) {
            if (polling || !alive) return
            polling = true
            if (es) {
              try {
                es.close()
              } catch (e0) {}
              es = null
            }
            function tick() {
              if (!alive) return
              var job = fetchUi(runId0)
              job
                .then(function (got) {
                  if (!alive) return
                  applyResult(got.body)
                  if (!got.ok && explicit && !quiet) {
                    setErr((got.body && got.body.summary) || '无法读取流水线状态')
                  }
                  var next = got.body && got.body.pipeline_ui
                  if (stopWhenDone && next && !OPEN[next.status]) return
                  var wait = next && !OPEN[next.status] ? 6000 : interval || 1200
                  timer = setTimeout(tick, wait)
                })
                .catch(function () {
                  if (!alive) return
                  if (explicit && !quiet) setErr('时间轴服务未就绪（127.0.0.1:18793）')
                  timer = setTimeout(tick, 6000)
                })
            }
            tick()
          }

          var url = API_BASE + '/api/pipeline/stream' + (explicit ? '?run_id=' + encodeURIComponent(runId0) : '')
          if (preferPoll || typeof EventSource === 'undefined') {
            startPolling(1500)
          } else {
            try {
              es = new EventSource(url)
            } catch (e1) {
              es = null
              startPolling()
            }
            if (es) {
              es.onopen = function () {
                failures = 0
              }
              es.addEventListener('pipeline', function (event) {
                failures = 0
                try {
                  applyResult(JSON.parse(event.data))
                } catch (e2) {}
              })
              es.addEventListener('error', function () {
                failures += 1
                if (failures >= 4) startPolling()
              })
            }
          }

          return function () {
            alive = false
            if (timer) clearTimeout(timer)
            if (es) {
              try {
                es.close()
              } catch (e3) {}
            }
          }
        },
        [runId0],
      )

      function onAction(payload) {
        var runId = ui && ui.run_id ? String(ui.run_id) : runIdRef.current || runId0
        if (!runId) return
        setBusy(true)
        setErr('')
        postAction(Object.assign({ run_id: runId }, payload || {}))
          .then(function (got) {
            setBusy(false)
            if (!got.ok) {
              setErr((got.body && got.body.summary) || '操作失败')
              return
            }
            if (got.body && got.body.pipeline_ui) applyResult({ ok: true, pipeline_ui: got.body.pipeline_ui })
          })
          .catch(function (e) {
            setBusy(false)
            setErr(String((e && e.message) || e || '操作失败'))
          })
      }

      return { ui: ui, err: err, busy: busy, onAction: onAction }
    }

    /** 工具卡与 turnTail 共用的轨视图（含读取中占位）。 */
    function renderRail(ctrl) {
      if (!ctrl.ui) {
        if (ctrl.err) {
          return h('div', { className: 'dsh-pipe-card' }, h('p', { className: 'dsh-pipe-runerr' }, ctrl.err))
        }
        return h(
          'div',
          { className: 'dsh-pipe-card' },
          h(
            'div',
            { className: 'dsh-pipe-head' },
            [
              h('span', { className: 'dsh-pipe-badge is-run', key: 'b' }),
              h('span', { className: 'dsh-pipe-head-title', key: 't' }, '一体化开发'),
              h('span', { className: 'dsh-pipe-head-meta', key: 'm' }, '正在读取流水线…'),
            ],
          ),
        )
      }
      return h(PipelineRail, {
        view: ctrl.ui,
        err: ctrl.err,
        busy: ctrl.busy,
        onAction: ctrl.onAction,
      })
    }

    /**
     * 轮次级时间轴。工具卡在「已完成」里会被宿主收起；
     * turnTail 挂在折叠区外，按本回合起止时间认领 run，收起后继续留在这条消息下。
     */
    var PIPE_TURN_KEY = 'dev-pipeline-run'

    function turnWindow(turn) {
      return {
        start: Number(turn && turn.start && turn.start.time) || 0,
        end: Number(turn && turn.end && turn.end.time) || 0,
      }
    }

    function runIdFromTurnData(turn) {
      try {
        var data = turn && turn.data && typeof turn.data.get === 'function' ? turn.data.get(PIPE_TURN_KEY) : null
        return data && data.runId ? String(data.runId) : ''
      } catch (e0) {
        return ''
      }
    }

    /**
     * list 槽忽略 select；chain 槽要求 {start, end}，缺了回合一结束就把条目卸掉。
     * 与 Git 交付卡相同：进行中用一段未来的 end 撑住，闭合后用真实 end。
     */
    function pipeTailSelect(owner) {
      try {
        var turn = owner && owner.turn
        var span = turnWindow(turn)
        if (!span.start) return null
        return {
          start: span.start,
          end: span.end || Date.now() + 120000,
        }
      } catch (e0) {
        return null
      }
    }

    function PipelineTurnTailCard(props) {
      ensureCss()
      return renderRail(
        useRailController(String(props.runId || ''), { preferPoll: true, stopWhenDone: true }),
      )
    }

    function PipelineTurnTail(props) {
      var turn = props && props.turn
      var span = turnWindow(turn)
      // 只认本回合真正开跑的任务。记下的编号如果只是「刚才瞥到的上一条」，started_at 对不上就丢掉。
      var seeded = runIdFromTurnData(turn)
      var runState = useState(seeded)
      var runId = runState[0]
      var setRunId = runState[1]
      useEffect(
        function () {
          if (runId || !span.start) return undefined
          var alive = true
          var tries = 0
          var timer = 0
          function claim(id, at) {
            if (!alive || !id) return
            rememberPipeRun(id, at)
            setRunId(id)
          }
          function consider(ui) {
            var id = ui && ui.run_id ? String(ui.run_id) : ''
            var started = Date.parse(ui && ui.started_at)
            if (!id || !runStartedInTurn(started, span.start, span.end)) return false
            claim(id, started)
            return true
          }
          function tick() {
            var hinted = runIdForWindow(span.start, span.end)
            var job = hinted ? fetchUi(hinted) : fetchLatestShared()
            job.then(function (got) {
              if (!alive) return
              var ui = got && got.ok && got.body && got.body.pipeline_ui
              if (consider(ui)) return true
              if (!hinted) return false
              return fetchLatestShared().then(function (latest) {
                if (!alive) return false
                var latestUi = latest && latest.ok && latest.body && latest.body.pipeline_ui
                return consider(latestUi)
              })
            }).then(function (claimed) {
              if (!alive || claimed) return
              tries += 1
              var recent = !span.end || Date.now() - span.end < 30000
              if (recent && tries < 12) timer = setTimeout(tick, 500)
            }).catch(function () {
              if (!alive) return
              tries += 1
              if (tries < 12) timer = setTimeout(tick, 500)
            })
          }
          tick()
          function onBind() {
            if (alive) tick()
          }
          window.addEventListener(PIPE_BIND_EVENT, onBind)
          return function () {
            alive = false
            if (timer) clearTimeout(timer)
            window.removeEventListener(PIPE_BIND_EVENT, onBind)
          }
        },
        [runId, span.start, span.end],
      )
      if (!runId) return null
      return h(PipelineTurnTailCard, { key: 'pipe-tail-' + runId, runId: runId })
    }

    function apply(ctx) {
      if (!ctx || !ctx.slots || typeof ctx.slots.inject !== 'function') {
        console.error('[dev-pipeline] 无 slots，无法注册输入栏开关 / 时间轴')
        return
      }
      ensureCss()
      ctx.slots.inject('conversation.input.left', function () {
        return ctx.slots.register(
          { name: 'conversation.input.left', id: 'dev-pipeline-switch', order: 30, label: '一体化' },
          DevPipelineSwitch,
        )
      })
      // 不往工具组里挂时间轴。工具卡在结果返回前会去拉「全局最近一条」，
      // 上一轮已经失败的任务会被冻在本回合里。本回合只认 started_at 落在这轮里的任务。
      ctx.slots.inject('conversation.chat.turnTail', function () {
        return ctx.slots.register(
          {
            name: 'conversation.chat.turnTail',
            id: '@zhongruan/dsh-dev-pipeline/turn-tail',
            order: 12,
            select: pipeTailSelect,
          },
          PipelineTurnTail,
        )
      })
      console.log('[dev-pipeline] 已注册输入栏开关「一体化」+ 正文 turnTail 时间轴')
    }

    module.exports = { inject: ['slots'], apply: apply }
    return module.exports
  },
})
