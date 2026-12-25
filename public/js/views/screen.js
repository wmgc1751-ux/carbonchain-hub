/* =====================================================================
   公众数据公示大屏（免登录）
   ===================================================================== */
(function () {
  'use strict';
  const { defineComponent, ref, computed, onMounted, onUnmounted } = Vue;
  const h = App.h;

  const PageScreen = defineComponent({
    name: 'page-screen',
    setup() {
      const d = ref(null);
      const err = ref('');
      const staleErr = ref('');
      const lastUpdated = ref('');
      const loadedOnce = ref(false);
      const cd = ref(30);
      let timer = null, tick = null;

      async function load() {
        try {
          const next = await App.API.request('GET', '/public/dashboard', null, { noAuth: true });
          const wasLoaded = !!d.value;
          d.value = next;
          if (wasLoaded) loadedOnce.value = true;
          err.value = '';
          staleErr.value = '';
          cd.value = 30;
          lastUpdated.value = new Date().toLocaleTimeString('zh-CN', { hour12: false });
        } catch (e) {
          const msg = (e && e.message) || '接口暂不可达';
          if (d.value) {
            /* 已有有效视图时平滑保留上次数据并浮现降级横幅，避免大屏突然白屏 */
            staleErr.value = msg;
          } else {
            err.value = msg;
          }
        }
      }

      onMounted(() => {
        load();
        timer = setInterval(load, 30000);
        tick = setInterval(() => { cd.value = cd.value <= 1 ? 30 : cd.value - 1; }, 1000);
      });
      onUnmounted(() => { clearInterval(timer); clearInterval(tick); });

      /* ---------------- 图表配置 ---------------- */
      const trendOption = computed(() => {
        if (!d.value) return null;
        const t = d.value.trend;
        return App.chartBase({
          animationDuration: loadedOnce.value ? 0 : 420,
          animationDurationUpdate: 420,
          legend: { data: ['排放总量', '排放强度'], textStyle: { color: '#8d9cb5', fontSize: 11.5 }, top: 0, right: 8 },
          grid: { left: 10, right: 30, top: 34, bottom: 6, containLabel: true },
          tooltip: Object.assign(App.chartBase().tooltip, {
            formatter: (ps) => {
              const p = ps[0];
              return `<b>${p.axisValue}</b><br/>排放总量：<b style="color:#34d399">${App.fmt.num(t[p.dataIndex].total)}</b> tCO₂e<br/>排放强度：<b style="color:#38bdf8">${t[p.dataIndex].intensity === null ? "—（无官方电量）" : t[p.dataIndex].intensity}</b> tCO₂e/万kWh`;
            },
          }),
          xAxis: App.catAxis(t.map((x) => x.period), { boundaryGap: false }),
          yAxis: [
            App.valAxis({ name: 'tCO₂e', nameTextStyle: { color: '#5f6d85', fontSize: 10.5 } }),
            App.valAxis({ name: '强度', nameTextStyle: { color: '#5f6d85', fontSize: 10.5 }, splitLine: { show: false } }),
          ],
          series: [
            {
              name: '排放总量', type: 'line', smooth: true, symbol: 'circle', symbolSize: 6,
              data: t.map((x) => x.total), lineStyle: { width: 2.6, color: '#10b981' },
              itemStyle: { color: '#10b981' },
              areaStyle: { color: App.areaGrad('rgba(16,185,129,.42)', 'rgba(16,185,129,.02)') },
            },
            {
              name: '排放强度', type: 'line', yAxisIndex: 1, smooth: true, symbol: 'circle', symbolSize: 5, connectNulls: true,
              data: t.map((x) => x.intensity), lineStyle: { width: 2, color: '#38bdf8', type: 'dashed' },
              itemStyle: { color: '#38bdf8' },
            },
          ],
        });
      });

      const industryOption = computed(() => {
        if (!d.value) return null;
        const list = d.value.byIndustry || [];
        return App.chartBase({
          animationDuration: loadedOnce.value ? 0 : 420,
          animationDurationUpdate: 420,
          tooltip: Object.assign(App.chartBase().tooltip, { trigger: 'item', formatter: '{b}<br/>{c} tCO₂e（{d}%）' }),
          legend: { orient: 'vertical', right: 4, top: 'center', textStyle: { color: '#8d9cb5', fontSize: 11.5 } },
          series: [{
            type: 'pie', radius: ['46%', '72%'], center: ['36%', '52%'], avoidLabelOverlap: true,
            itemStyle: { borderColor: 'rgba(6,10,18,.9)', borderWidth: 2, borderRadius: 4 },
            label: { show: false }, labelLine: { show: false },
            data: list.map((x) => ({ name: x.name, value: Math.round(x.value) })),
          }],
        });
      });

      const regionOption = computed(() => {
        if (!d.value) return null;
        const list = (d.value.byRegion || []).slice(0, 10).reverse();
        return App.chartBase({
          animationDuration: loadedOnce.value ? 0 : 420,
          animationDurationUpdate: 420,
          grid: { left: 10, right: 40, top: 14, bottom: 6, containLabel: true },
          tooltip: Object.assign(App.chartBase().tooltip, { formatter: (ps) => `${ps[0].name}<br/>排放量 <b>${App.fmt.num(ps[0].value)}</b> tCO₂e` }),
          xAxis: App.valAxis({ show: false }),
          yAxis: App.catAxis(list.map((x) => x.name), { axisLabel: { color: '#8d9cb5', fontSize: 11 } }),
          series: [{
            type: 'bar', data: list.map((x) => x.value), barWidth: 11,
            itemStyle: {
              borderRadius: [0, 6, 6, 0],
              color: new echarts.graphic.LinearGradient(0, 0, 1, 0, [
                { offset: 0, color: 'rgba(16,185,129,.35)' }, { offset: 1, color: '#34d399' },
              ]),
            },
            label: { show: true, position: 'right', color: '#8d9cb5', fontSize: 10.5, formatter: (p) => App.fmt.big(p.value) },
          }],
        });
      });

      /* ---------------- 渲染 ---------------- */
      return () => {
        if (err.value) {
          return h('div', { class: 'screen' }, [
            h('div', { class: 'alertbar err' }, [h('x-icon', { name: 'alert', size: 16 }),
              h('div', {}, ['数据加载失败：' + err.value, h('div', { class: 'tiny mt-8' }, '请确认后端服务已启动（npm start）且数据库已初始化（npm run initdb）。')])]),
            h('div', { class: 'mt-16 flex gap-8' }, [
              h('button', { class: 'btn', onClick: load }, [h('x-icon', { name: 'refresh', size: 15 }), '重新加载']),
              h('button', { class: 'btn primary', onClick: () => App.go('/login') }, '前往登录'),
            ]),
          ]);
        }
        if (!d.value) return h('div', { class: 'screen' }, [h('div', { class: 'skel', style: 'height:520px' })]);

        const k = d.value.kpi, c = d.value.chain;
        const latestBlock = (d.value.latestBlocks && d.value.latestBlocks[0]) || null;
        const tipShort = latestBlock && latestBlock.block_hash
          ? App.fmt.short(latestBlock.block_hash, 10)
          : (c.tipHash ? App.fmt.short(c.tipHash, 10) : '—');

        return h('div', { class: 'screen', style: 'font-variant-numeric:tabular-nums' }, [
          /* 503 / 断连平滑降级横幅（保留上次有效大屏视图不白屏） */
          staleErr.value && h('div', { class: 'alertbar warn mb-16', style: 'align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px' }, [
            h('div', { class: 'flex gap-8', style: 'align-items:center' }, [
              h('x-icon', { name: 'alert', size: 15 }),
              h('span', {}, `实时刷新受阻（${staleErr.value}），当前平滑保留 ${lastUpdated.value || '最近一次'} 有效视图。`),
            ]),
            h('button', { class: 'btn sm', onClick: load }, [h('x-icon', { name: 'refresh', size: 13 }), '重新连接']),
          ]),

          /* 头部 */
          h('div', { class: 'screen-head' }, [
            h('div', { class: 'brand-logo', style: 'width:56px;height:29px' }, [h('img', { src: './img/logo-mark.png', alt: '碳链通 CarbonChain Hub' })]),
            h('div', {}, [
              h('h1', {}, '碳链通 · 全国碳排放数据公示大屏'),
              /* 数据来源与性质（2026-11-19 终评整改）：链上数字来自权威链可逐块复算；
               * 业务数字来自自举仿真业务库，如实声明，不冒充真实企业接入（口径同论文表 6-3）。 */
              h('div', { class: 'sub' }, '数据来源：企业自主申报 + 第三方核查机构核证 + 区块链存证（联盟链权威节点，逐块可复算） · 演示环境：企业与业务数据均为平台自举仿真样本，非真实企业接入'),
            ]),
            h('div', { class: 'flex gap-8 wrap', style: 'margin-left:auto;align-items:center' }, [
              h('span', {
                class: ['hh-badge', staleErr.value ? 'hh-badge--degraded' : 'hh-badge--ok'],
                title: '权威链最新高度与链顶块哈希短码',
              }, [
                h('span', { class: 'hh-pulse' }),
                h('span', { class: 'hh-num' }, `权威链 #${c.height} · ${tipShort}`),
              ]),
              h('span', { class: 'hh-badge hh-badge--ok' }, [
                h('x-icon', { name: 'shield', size: 12 }),
                'L3 双库物理隔离',
              ]),
              h('span', { class: 'hh-badge', title: lastUpdated.value ? '上次同步：' + lastUpdated.value : '' }, [
                h('x-icon', { name: 'clock', size: 12 }),
                h('span', { class: 'hh-num' }, `${staleErr.value ? '降级保留' : '刷新'} ${cd.value}s`),
              ]),
              h('button', { class: 'btn sm ghost', onClick: load, title: '立即刷新大屏实时数据' }, [h('x-icon', { name: 'refresh', size: 13 })]),
              h('button', { class: 'btn sm', onClick: () => App.go('/explorer') }, [h('x-icon', { name: 'block', size: 14 }), '浏览器']),
              h('button', { class: 'btn sm primary', onClick: () => App.go('/login') }, [h('x-icon', { name: 'lock', size: 14 }), '登录']),
            ]),
          ]),

          /* 行情条。
           * 「年度排放」必须写明是哪一年 —— 默认取库中有核查数据的最新年度，
           * 不是系统当前年。不标注会让读者以为是本年数据。
           * 「平均强度」在无官方上网电量的年度返回 null，显示"—"而不是 0，
           * 因为 0 会被读成"零碳"。 */
          h('div', { class: 'ticker mb-16' }, [
            h('div', { class: 'tick' }, ['控排企业 ', h('b', {}, k.entCount), h('span', { class: 'tiny dim' }, '家 · 在营（持有配额账户）')]),
            h('div', { class: 'tick' }, ['覆盖省份 ', h('b', {}, k.regionCount), h('span', { class: 'tiny dim' }, '省')]),
            h('div', { class: 'tick' }, [
              `${d.value.reportYear || ''} 年度排放 `,
              h('b', {}, App.fmt.big(k.emissionYtd)),
              h('span', { class: 'tiny dim' }, 'tCO₂e'),
            ]),
            h('div', { class: 'tick' }, [
              '平均强度 ',
              h('b', {}, k.avgIntensity === null || k.avgIntensity === undefined ? '—' : k.avgIntensity),
              h('span', { class: 'tiny dim' }, k.avgIntensity === null ? '（无官方电量）' : 'tCO₂e/万kWh'),
            ]),
            h('div', { class: 'tick', style: 'margin-left:auto' }, ['链上存证 ', h('b', {}, App.fmt.num(c.totalTxs)), h('span', { class: 'tiny dim' }, '笔 · ' + (c.difficulty ? 'PoW 难度 ' + c.difficulty : 'PoA 共识'))]),
          ]),

          /* KPI */
          h('div', { class: 'grid g4 mb-16' }, [
            h('x-kpi', { label: `${d.value.reportYear || ''} 年度排放总量`, value: App.fmt.num(k.emissionYtd), unit: 'tCO₂e', icon: 'fire', tone: 'carbon', foot: `已纳入 ${k.reportCount} 份上报单` }),
            h('x-kpi', { label: '核查通过率', value: k.verifiedRate, unit: '%', icon: 'shield', tone: 'sky', foot: '第三方机构核证结论' }),
            h('x-kpi', { label: '区块高度', value: App.fmt.num(c.height), icon: 'block', tone: 'chain', foot: `${c.totalBlocks} 个区块 · PoA 授权轮值出块` }),
            h('x-kpi', { label: '链上存证总数', value: App.fmt.num(c.totalTxs), unit: '笔', icon: 'chain', tone: 'violet', foot: '核算结果可信存证' }),
          ]),

          /* 主图区 */
          h('div', { class: 'grid g-3-2 mb-16' }, [
            h('x-card', { title: '碳排放总量与强度趋势', sub: '按报告期汇总 · 排放 tCO₂e / 强度 tCO₂e/万kWh（分母为官方上网电量）' }, {
              default: () => h('div', {}, [
                h('x-chart', { option: trendOption.value, height: 'h300' }),
                h('div', { class: 'tiny dim', style: 'text-align:right;margin-top:6px' },
                  `口径：实时业务库聚合 · 报告期 ${(d.value.trend && d.value.trend.length) || 0} 期 · 最近同步 ${lastUpdated.value || '—'}`),
              ]),
            }),
            h('x-card', { title: '行业排放结构', sub: '按国民经济行业分类' }, {
              default: () => h('div', {}, [
                h('x-chart', { option: industryOption.value, height: 'h300' }),
                h('div', { class: 'tiny dim', style: 'text-align:right;margin-top:6px' },
                  `口径：${d.value.reportYear || '最新'} 年度 · 覆盖 ${k.entCount} 家在营控排企业`),
              ]),
            }),
          ]),

          h('div', { class: 'grid g-3-2 mb-16' }, [
            h('x-card', { title: '区域排放 TOP10', sub: '按省级行政区' }, {
              default: () => h('div', {}, [
                h('x-chart', { option: regionOption.value, height: 'h340' }),
                h('div', { class: 'tiny dim', style: 'text-align:right;margin-top:6px' },
                  `口径：${d.value.reportYear || '最新'} 年度 · 共覆盖 ${k.regionCount} 个省级行政区`),
              ]),
            }),
            h('x-card', { title: '链上存证构成', sub: '按业务类型统计上链存证笔数' }, {
              default: () => h('div', { class: 'card-body' }, [
                h('x-bars', {
                  items: c.byBizType.map((x) => ({
                    name: ({ EMISSION_REPORT: '排放上报', VERIFY_REPORT: '核查报告', QUOTA_ALLOC: '配额分配', ENTERPRISE_REG: '企业备案' })[x.tx_type] || x.tx_type,
                    value: x.cnt,
                  })),
                  format: (v) => App.fmt.num(v) + ' 笔',
                }),
                h('div', { class: 'flex gap-12 wrap mt-16' }, [
                  h('span', { class: 'tag t-ok' }, 'SHA-256'),
                  h('span', { class: 'tag t-info' }, 'secp256k1 ECDSA'),
                  h('span', { class: 'tag t-chain' }, 'Merkle Tree'),
                ]),
                h('div', { class: 'tiny dim mt-12' },
                  `口径：权威链账本库实时统计 · 共 ${App.fmt.num(c.totalBlocks)} 块 / ${App.fmt.num(c.totalTxs)} 笔`),
              ]),
            }),
          ]),

          /* 链上实时 */
          h('div', { class: 'grid g-2-1' }, [
            h('x-card', { title: '最新区块', sub: '实时出块记录 · 点击查看区块详情', flush: true }, {
              actions: () => h('button', { class: 'btn sm ghost', onClick: load }, [h('x-icon', { name: 'refresh', size: 13 }), '刷新']),
              default: () => h('div', { class: 'card-body' }, [
                h('div', { class: 'blockfeed' }, d.value.latestBlocks.map((b) => h('div', {
                  class: 'bf-item', style: 'cursor:pointer',
                  onClick: () => App.go('/explorer/block/' + b.block_index),
                }, [
                  h('div', { class: 'bf-idx' }, '#' + b.block_index),
                  h('div', { class: 'bf-main' }, [
                    h('div', { class: 'bf-hash' }, [h('x-hash', { value: b.block_hash, len: 18 })]),
                    h('div', { class: 'tiny dim mt-8' }, `父哈希 ${App.fmt.short(b.prev_hash, 10)}`),
                  ]),
                  h('div', { class: 'col right gap-4', style: 'align-items:flex-end' }, [
                    h('span', { class: 'tag t-chain', style: 'font-size:11.4px' }, `${b.tx_count} 笔`),
                    h('span', { class: 'tiny dim' }, App.fmt.ago(b.block_time)),
                  ]),
                ]))),
              ]),
            }),
            h('div', { class: 'col gap-16' }, [
              h('x-card', { title: '政策公告' }, {
                default: () => h('div', { class: 'col gap-12' }, d.value.notices.map((n) => h('div', {
                  class: 'flex gap-8', style: 'cursor:pointer;align-items:flex-start',
                  onClick: () => App.go('/notice/' + n.id),
                }, [
                  h('x-tag', { dict: App.DICT.noticeType, dictKey: n.notice_type }),
                  h('div', { class: 'flex-1' }, [
                    h('div', { style: 'font-size:12.8px;color:var(--tx-1)' }, n.title),
                    h('div', { class: 'tiny dim' }, `${n.publisher} · ${App.fmt.d(n.publish_time)}`),
                  ]),
                ]))),
              }),
            ]),
          ]),
        ]);
      };
    },
  });

  App.views = App.views || {};
  App.views['page-screen'] = PageScreen;
})();
