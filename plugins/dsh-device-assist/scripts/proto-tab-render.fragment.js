          tab === 'decide' && overview
            ? (function () {
                var queue =
                  (mission && mission.priorityQueue) ||
                  sortByRisk(devices).slice(0, 12).map(function (d) {
                    return {
                      deviceId: d.id,
                      name: d.name,
                      title: (d.health && d.health.leaderHint) || d.name,
                      detail: (d.health && d.health.leaderHint) || '',
                      downtimeRisk: (d.health && d.health.downtimeRisk) || 0,
                      pdmWindowDays: (d.health && d.health.pdmWindowDays) || 99,
                    }
                  })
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
                  if (r.downtimeRisk >= 55) return { tag: 'alert', label: '预警', icon: 'o' }
                  return { tag: 'warn', label: '注意', icon: 'w' }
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
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'da-btn primary',
                          onClick: function () {
                            var top =
                              (queue[0] && queue[0].deviceId) ||
                              (decidePool[0] && decidePool[0].id)
                            if (top) openDevice(top, 'plan')
                            else setTab('plan')
                          },
                        },
                        '进入 AI 研判',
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
                      h('div', { className: 'da-kpi-label' }, '离线/停机'),
                      h('div', { className: 'da-kpi-val' }, [
                        String(summary.offline || 0),
                        h('small', null, '台'),
                      ]),
                      h('div', { className: 'da-kpi-delta' }, [
                        '联机 ',
                        summary.total ? summary.total - summary.offline : 0,
                        h('span', null, ' / ' + summary.total + ' 台'),
                      ]),
                    ]),
                    h('div', { className: 'da-kpi k3' }, [
                      h('div', { className: 'da-kpi-label' }, '活跃预警设备'),
                      h('div', { className: 'da-kpi-val' }, [
                        String(summary.alarm + summary.watch || activeWarnCount),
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
                      h('div', { className: 'da-kpi-label' }, '三天内保养'),
                      h('div', { className: 'da-kpi-val' }, [
                        String(decideCounts.maint),
                        h('small', null, '台'),
                      ]),
                      h('div', { className: 'da-kpi-delta' }, [
                        '立即 ' + ((mission && mission.pdm && mission.pdm.immediate) || 0),
                        h('span', null, ' · 7日内 ' + ((mission && mission.pdm && mission.pdm.within7d) || 0)),
                      ]),
                    ]),
                    h('div', { className: 'da-kpi k6' }, [
                      h('div', { className: 'da-kpi-label' }, '全厂停机风险'),
                      h('div', { className: 'da-kpi-val' }, [
                        (mission && mission.loss && mission.loss.unplannedRiskPlant) != null
                          ? String(mission.loss.unplannedRiskPlant)
                          : '—',
                        h('small', null, '分'),
                      ]),
                      h('div', { className: 'da-kpi-delta' }, [
                        mission && mission.loss && mission.loss.bottleneckName
                          ? '瓶颈 ' + mission.loss.bottleneckName
                          : '各台风险综合',
                        h('span', null, ' · MES 证据'),
                      ]),
                    ]),
                  ]),
                  h('div', { className: 'da-grid-2' }, [
                    h('div', { className: 'da-panel' }, [
                      h('div', { className: 'da-panel-head' }, [
                        h('div', { className: 'da-panel-title' }, [
                          h('span', { className: 'bar' }),
                          '全工序设备健康矩阵 ',
                          h(
                            'span',
                            { className: 'da-panel-sub' },
                            onlineN + ' 台在线 · 点击机台查看画像',
                          ),
                        ]),
                        h('div', { className: 'da-legend' }, [
                          h('span', null, [h('i', { style: { background: '#12a150' } }), '正常']),
                          h('span', null, [h('i', { style: { background: '#e5a11a' } }), '注意']),
                          h('span', null, [h('i', { style: { background: '#ee6c33' } }), '预警']),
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
                                          openDevice(d.id, 'warn')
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
                                  openDevice(r.deviceId, 'plan')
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
                  ]),
                  h('div', { className: 'da-grid-2' }, [
                    h('div', { className: 'da-panel' }, [
                      h('div', { className: 'da-panel-head' }, [
                        h('div', { className: 'da-panel-title' }, [
                          h('span', { className: 'bar' }),
                          '优先处置清单',
                        ]),
                        h('span', { className: 'da-panel-sub' }, 'Top 5 · 来自 MES 风险排序'),
                      ]),
                      (queue.length ? queue : decidePool.slice(0, 5).map(function (d) {
                        return {
                          deviceId: d.id,
                          name: d.name,
                          title: (d.health && d.health.leaderHint) || '',
                          detail: '',
                          downtimeRisk: (d.health && d.health.downtimeRisk) || 0,
                          pdmWindowDays: (d.health && d.health.pdmWindowDays) || 99,
                          pillar: 'loss',
                        }
                      }))
                        .slice(0, 5)
                        .map(function (r, idx) {
                          var m = alertMeta(r)
                          return h(
                            'div',
                            {
                              className: 'da-alert-item',
                              key: 'pri-' + r.deviceId,
                              onClick: function () {
                                openDevice(r.deviceId, 'plan')
                              },
                            },
                            [
                              h('div', { className: 'da-a-icon' + (m.icon ? ' ' + m.icon : '') }, idx + 1),
                              h('div', { className: 'da-a-body' }, [
                                h('div', { className: 'da-a-title' }, [
                                  h('span', null, r.name),
                                  h('em', null, '风险 ' + r.downtimeRisk),
                                ]),
                                h(
                                  'div',
                                  { className: 'da-a-desc' },
                                  r.detail || r.title || '—',
                                ),
                                h('div', { className: 'da-a-meta' }, [
                                  h('span', { className: 'da-tag ' + m.tag }, m.label),
                                  r.pdmWindowDays <= 7
                                    ? h('span', { className: 'da-tag blue' }, r.pdmWindowDays + ' 天内窗口')
                                    : null,
                                ]),
                              ]),
                            ],
                          )
                        }),
                    ]),
                    h('div', { className: 'da-panel' }, [
                      h('div', { className: 'da-panel-head' }, [
                        h('div', { className: 'da-panel-title' }, [
                          h('span', { className: 'bar' }),
                          '今日 AI 洞察',
                        ]),
                        h('span', { className: 'da-tag blue' }, '自动生成'),
                      ]),
                      h('div', { className: 'da-ai-banner', style: { marginBottom: 0 } }, [
                        h('div', { className: 'ai-mark' }, 'AI'),
                        h('div', null, [
                          h('h4', null, insightTitle),
                          h('p', null, insightBody),
                        ]),
                      ]),
                      mission && mission.loss && mission.loss.bottleneckName
                        ? h('div', { className: 'da-info-box', style: { marginTop: 12 } }, [
                            h('h5', null, '产能瓶颈提示'),
                            h(
                              'p',
                              { style: { fontSize: '11.5px', color: 'var(--ink2)', margin: 0, lineHeight: 1.7 } },
                              '当前瓶颈机台：' +
                                mission.loss.bottleneckName +
                                '（只读 MES 汇总，不含金额测算）。',
                            ),
                          ])
                        : null,
                    ]),
                  ]),
                  h('div', { className: 'da-foot-note' }, 'MES 只读 · 不含虚构振动/金额指标'),
                ])
              })()
            : tab === 'decide' && !loading && !overview
              ? h('div', { className: 'da-empty' }, err || '还没拉到数据')
              : null,

          tab === 'warn' && overview
            ? (function () {
                var warnList = sortByRisk(devices)
                var warnTotalPages = Math.max(1, Math.ceil(warnList.length / WARN_PAGE_SIZE) || 1)
                var warnPageSafe = Math.min(warnPage, warnTotalPages)
                var warnSlice = warnList.slice(
                  (warnPageSafe - 1) * WARN_PAGE_SIZE,
                  warnPageSafe * WARN_PAGE_SIZE,
                )
                var prof =
                  warnList.find(function (d) {
                    return d.id === profileDevId
                  }) || warnList[0]
                var pht = (prof && prof.health) || {}
                var st = prof ? healthStatusTag(prof) : { cls: 'grey', text: '—' }

                return h('div', { key: 'health-proto' }, [
                  h('div', { className: 'da-page-head' }, [
                    h('div', null, [
                      h('h1', null, '设备健康画像'),
                      h(
                        'p',
                        null,
                        '不只报「超标」，而是回答「还剩多少余量、什么时候要保养、该先盯哪台」',
                      ),
                    ]),
                    h('div', { className: 'da-head-actions' }, [
                      h('span', { className: 'da-chip' }, '健康度来自 MES 联机 / 维修 / 保养证据'),
                    ]),
                  ]),
                  h(
                    'div',
                    { className: 'da-grid-2', style: { gridTemplateColumns: '1.25fr 1fr' } },
                    [
                      h('div', { className: 'da-panel' }, [
                        h('div', { className: 'da-panel-head' }, [
                          h('div', { className: 'da-panel-title' }, [
                            h('span', { className: 'bar' }),
                            '设备健康清单',
                          ]),
                          h('span', { className: 'da-panel-sub' }, '按风险优先排序'),
                        ]),
                        h(
                          'div',
                          { className: 'da-scroll-x' },
                          h('table', { className: 'da-table' }, [
                            h('thead', null, [
                              h('tr', null, [
                                h('th', null, '设备编号'),
                                h('th', null, '工序 / 机型'),
                                h('th', null, '健康度'),
                                h('th', null, '关键指标'),
                                h('th', null, '维护窗口'),
                                h('th', null, '状态'),
                              ]),
                            ]),
                            h(
                              'tbody',
                              null,
                              warnSlice.map(function (d) {
                                var t = healthStatusTag(d)
                                var ht = d.health || {}
                                return h(
                                  'tr',
                                  {
                                    key: d.id,
                                    onClick: function () {
                                      setProfileDevId(d.id)
                                    },
                                  },
                                  [
                                    h('td', null, [h('b', null, d.id), ' ', d.name]),
                                    h(
                                      'td',
                                      null,
                                      (d.line || '—') + ' · ' + (d.model || '—'),
                                    ),
                                    h('td', null, barMiniEl(ht.score)),
                                    h('td', null, ht.leaderHint || '—'),
                                    h(
                                      'td',
                                      null,
                                      ht.pdmWindowDays == null
                                        ? '—'
                                        : ht.pdmWindowDays === 0
                                          ? '立即'
                                          : '约 ' + ht.pdmWindowDays + ' 天',
                                    ),
                                    h('td', null, h('span', { className: 'da-tag ' + t.cls }, t.text)),
                                  ],
                                )
                              }),
                            ),
                          ]),
                        ),
                        warnList.length > WARN_PAGE_SIZE
                          ? h('div', { className: 'da-pager' }, [
                              h(
                                'button',
                                {
                                  type: 'button',
                                  className: 'da-btn sm',
                                  disabled: warnPageSafe <= 1,
                                  onClick: function () {
                                    setWarnPage(Math.max(1, warnPageSafe - 1))
                                  },
                                },
                                '上一页',
                              ),
                              h(
                                'span',
                                { className: 'da-muted' },
                                warnPageSafe + ' / ' + warnTotalPages,
                              ),
                              h(
                                'button',
                                {
                                  type: 'button',
                                  className: 'da-btn sm',
                                  disabled: warnPageSafe >= warnTotalPages,
                                  onClick: function () {
                                    setWarnPage(Math.min(warnTotalPages, warnPageSafe + 1))
                                  },
                                },
                                '下一页',
                              ),
                            ])
                          : null,
                      ]),
                      h('div', { className: 'da-panel' }, [
                        h('div', { className: 'da-panel-head' }, [
                          h('div', { className: 'da-panel-title' }, [
                            h('span', { className: 'bar' }),
                            '画像详情 ',
                            h('span', { className: 'da-panel-sub' }, prof ? prof.id : '—'),
                          ]),
                          prof
                            ? h(
                                'button',
                                {
                                  type: 'button',
                                  className: 'da-btn sm',
                                  onClick: function () {
                                    openDevice(prof.id, 'plan')
                                  },
                                },
                                'AI 根因研判',
                              )
                            : null,
                        ]),
                        prof
                          ? [
                              h('div', { className: 'da-profile', key: 'prof' }, [
                                h(ProfileRing, {
                                  score: pht.score,
                                  label: '综合健康度 · ' + st.text,
                                }),
                                h('div', null, [
                                  h(
                                    'div',
                                    { className: 'da-muted', style: { fontSize: '12px' } },
                                    prof.name + ' · ' + (prof.line || '') + ' · ' + (prof.model || ''),
                                  ),
                                ]),
                              ]),
                              h('div', { className: 'da-hr', key: 'hr' }),
                              h('div', { className: 'da-metric-grid', key: 'mg' }, [
                                h('div', { className: 'da-metric' }, [
                                  h('div', { className: 'm-name' }, '健康分'),
                                  h('div', { className: 'm-val' }, pht.score == null ? '—' : pht.score),
                                ]),
                                h('div', { className: 'da-metric' }, [
                                  h('div', { className: 'm-name' }, '稼动 OEE'),
                                  h('div', { className: 'm-val' }, [
                                    pht.oee ? Math.round(pht.oee * 1000) / 10 : '—',
                                    h('small', null, ' %'),
                                  ]),
                                ]),
                                h('div', { className: 'da-metric' }, [
                                  h('div', { className: 'm-name' }, '停机风险'),
                                  h('div', { className: 'm-val' }, pht.downtimeRisk != null ? pht.downtimeRisk : '—'),
                                ]),
                                h('div', { className: 'da-metric' }, [
                                  h('div', { className: 'm-name' }, '维护窗口'),
                                  h('div', { className: 'm-val' }, [
                                    pht.pdmWindowDays == null ? '—' : pht.pdmWindowDays,
                                    h('small', null, ' 天'),
                                  ]),
                                ]),
                                h('div', { className: 'da-metric' }, [
                                  h('div', { className: 'm-name' }, '未完成事项'),
                                  h('div', { className: 'm-val' }, pht.openAlarms != null ? pht.openAlarms : '—'),
                                ]),
                                h('div', { className: 'da-metric' }, [
                                  h('div', { className: 'm-name' }, '置信度'),
                                  h('div', { className: 'm-val' }, [
                                    pht.confidence != null ? Math.round(pht.confidence * 100) : '—',
                                    h('small', null, ' %'),
                                  ]),
                                ]),
                              ]),
                            ]
                          : h('div', { className: 'da-empty' }, '暂无设备'),
                      ]),
                    ],
                  ),
                ])
              })()
            : tab === 'warn' && !loading && !overview
              ? h('div', { className: 'da-empty' }, err || '还没拉到数据')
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
                  if (r.downtimeRisk >= 55) return { cls: 'alert', text: '预警' }
                  return { cls: 'warn', text: '注意' }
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