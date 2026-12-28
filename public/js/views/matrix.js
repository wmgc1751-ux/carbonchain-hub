/* =====================================================================
   碳账本总览（page-matrix）—— 工业碳资产大盘（真实数据库 + 权威链驱动）
   ---------------------------------------------------------------------
   数据流（零硬编码企业名，零前端伪造数据）：
     · /api/plant3d/plants  拉取库内脱敏案例点位列表
     · /api/public/dashboard 拉取真实 MySQL 业务库排放总量、行业结构与季度趋势
     · /api/chain/stats & /api/chain/txs?pageSize=5 拉取权威链真实高度与最近存证
     · App.Sources.powerFactors.national（0.5703）官方电网排放因子台账
     · App.showChainProof 复用全局验真抽屉（链上凭证穿透核验）
   ===================================================================== */
(function () {
  'use strict';
  const { defineComponent, ref, reactive, computed, onMounted, onUnmounted } = Vue;
  const h = App.h;

  const PageMatrix = defineComponent({
    name: 'page-matrix',
    setup() {
      const CEMS = App.Cems;
      const SOURCES = App.Sources;

      /* ---- 状态（全部由后端真实接口填充） ---- */
      const points = ref([]);
      const pointIdx = ref(0);
      const point = computed(() => points.value[pointIdx.value] || {
        code: 'loading',
        name: '脱敏案例点位加载中…',
        short: '加载中',
        did: 'did:cch:pending',
        process: '工业排放监测与核算',
        layout: '—',
        structureCount: 0,
      });

      const dash = ref({
        reportYear: new Date().getFullYear(),
        kpi: { totalEmission: 0, enterpriseCount: 0, reportCount: 0, verifyRate: 0 },
        byIndustry: [],
        trend: [],
      });
      const chainTxs = ref([]);
      const chainStats = ref({ height: 0, confirmed: 0, totalTxs: 0, nodes: 5 });
      const loading = ref(true);
      const hjModal = reactive({ show: false, packet: '', crc: '', sm3: '', sig: '', body: '', fields: null });

      let refreshTimer = null;

      /* ---- 拉取全部真实数据 ---- */
      async function loadAll() {
        loading.value = true;
        try {
          const [pl, dbData, st, txPage] = await Promise.all([
            App.API.request('GET', '/plant3d/plants', null, { noAuth: true }).catch(() => []),
            App.API.request('GET', '/public/dashboard', null, { noAuth: true }).catch(() => null),
            App.API.request('GET', '/chain/stats', null, { noAuth: true }).catch(() => null),
            App.API.request('GET', '/chain/txs?pageSize=5', null, { noAuth: true }).catch(() => null),
          ]);

          if (Array.isArray(pl) && pl.length) {
            points.value = pl.map((p) => ({
              code: p.code,
              entId: p.entId,
              name: p.name || p.short || p.code,
              short: p.short || p.code,
              did: 'did:cch:' + String(p.code || '').toLowerCase(),
              process: '生活垃圾焚烧发电（公开 CEMS 脱敏案例）',
              layout: p.layout || '—',
              structureCount: p.structureCount || 0,
            }));
          }

          if (dbData) {
            dash.value = {
              reportYear: dbData.reportYear || new Date().getFullYear(),
              kpi: dbData.kpi || dash.value.kpi,
              byIndustry: Array.isArray(dbData.byIndustry) ? dbData.byIndustry : [],
              trend: Array.isArray(dbData.trend) ? dbData.trend : [],
            };
          }

          if (st) {
            chainStats.value = {
              height: st.height || 0,
              confirmed: st.confirmed ?? st.totalTxs ?? 0,
              totalTxs: st.totalTxs || 0,
              nodes: (Array.isArray(st.nodes) && st.nodes.length) ? st.nodes.length : (st.nodeCount || 5),
            };
          }

          if (txPage && Array.isArray(txPage.rows)) {
            chainTxs.value = txPage.rows.slice(0, 5);
          }
        } finally {
          loading.value = false;
        }
      }

      /* ---- HJ 212 协议帧结构示例抽屉 ---- */
      function openHj212() {
        const s = CEMS ? CEMS.initialState() : { flow: 180000, co2Pct: 12.4, temp: 127.5, pressure: -120, o2Pct: 6.6 };
        const frame = CEMS.buildHj212(s, new Date());
        const fp = CEMS.fingerprint(frame.packet);
        const sig = CEMS.gatewaySign(frame.packet);
        hjModal.packet = frame.packet;
        hjModal.crc = frame.crc;
        hjModal.body = frame.body;
        hjModal.sm3 = fp.sm3 || '(SM3 未就绪)';
        hjModal.sig = sig;
        hjModal.fields = frame.fields;
        hjModal.show = true;
      }

      /* ---- 点击 TxHash 触发全局真实链验真抽屉 ---- */
      function verifyTx(row) {
        if (row && row.blockIndex !== undefined && row.blockIndex !== null) {
          App.showChainProof('区块 #' + row.blockIndex, '/chain/blocks/' + row.blockIndex);
        }
      }

      /* ---- 导出产品数字护照（基于真实库与权威链统计） ---- */
      function exportDPP() {
        const pf = SOURCES.powerFactors.national;
        const dpp = {
          '数字护照': '碳链通 · 工业碳资产动态核算可信存证平台',
          '数据口径': '后端数据库实时聚合 + 权威链实查（脱敏主体）',
          '脱敏点位': point.value.name,
          '点位编码': point.value.code,
          '设备DID': point.value.did,
          '公示年度': dash.value.reportYear,
          '年度公示排放总量_tCO2e': dash.value.kpi.totalEmission,
          '覆盖控排企业数': dash.value.kpi.enterpriseCount,
          '核查通过率_pct': dash.value.kpi.verifyRate,
          '全国电网平均因子': pf.value,
          '因子文号': pf.ref,
          '因子数据年度': pf.dataYear,
          '权威链高度': chainStats.value.height,
          '链上已确认存证': chainStats.value.confirmed,
          '联盟节点数': chainStats.value.nodes,
          '行业结构分布': industryRows.value.map((r) => ({
            行业: r.industry,
            排放量_tCO2e: r.emission,
            占比_pct: r.pct,
          })),
          '防篡改证据链': ['业务库实算', '边缘协议/国密 SM3 指纹', '权威链 PoA 共识存证', '七道递进校验'],
          '导出时刻': new Date().toISOString(),
        };
        const blob = new Blob([JSON.stringify(dpp, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url; a.download = 'DPP-' + point.value.code + '-' + Date.now() + '.json';
        document.body.appendChild(a); a.click(); document.body.removeChild(a);
        URL.revokeObjectURL(url);
        App.notify && App.notify.info && App.notify.info('数字护照已导出（JSON）');
      }

      /* ---- 真实排放趋势折线图（/api/public/dashboard trend） ---- */
      const trendOption = computed(() => {
        const list = dash.value.trend || [];
        if (!list.length) return null;
        return App.chartBase({
          legend: { data: ['周期排放总量 (tCO₂e)'], textStyle: { color: '#8d9cb5', fontSize: 11.5 }, top: 0, right: 8 },
          grid: { left: 12, right: 18, top: 34, bottom: 8, containLabel: true },
          tooltip: Object.assign(App.chartBase().tooltip, {
            trigger: 'axis',
          }),
          xAxis: App.catAxis(list.map((w) => w.period || w.label || ''), { boundaryGap: false }),
          yAxis: App.valAxis({ name: 'tCO₂e', nameTextStyle: { color: '#00C07F', fontSize: 10.5 } }),
          series: [
            {
              name: '周期排放总量 (tCO₂e)',
              type: 'line',
              smooth: true,
              symbol: 'circle',
              symbolSize: 5,
              data: list.map((w) => Number(w.total || w.emission || 0)),
              lineStyle: { width: 2.4, color: '#00C07F' },
              itemStyle: { color: '#00C07F' },
              areaStyle: { color: App.areaGrad('rgba(0,192,127,.28)', 'rgba(0,192,127,.02)') },
            },
          ],
        });
      });

      /* ---- 真实行业碳排结构（替代静态 BOM_SPLIT） ---- */
      const industryRows = computed(() => {
        const list = dash.value.byIndustry || [];
        const sum = list.reduce((acc, x) => acc + Number(x.emission || x.total || 0), 0) || 1;
        return list.slice(0, 6).map((x) => {
          const em = Number(x.emission || x.total || 0);
          return {
            industry: x.industry || x.name || '其他',
            count: Number(x.count || x.cnt || 0),
            emission: em,
            pct: +((em / sum) * 100).toFixed(1),
          };
        });
      });

      /* ---- 权威链真实最近 5 笔存证 ---- */
      const txRows = computed(() => chainTxs.value.map((t) => ({
        bizNo: t.biz_no || t.bizNo || '—',
        txTypeCn: t.txTypeCn || t.tx_type || '存证',
        blockIndex: t.block_index ?? t.blockIndex ?? 0,
        time: App.fmt.dt(t.created_at || t.createdAt),
        txHash: t.tx_id || t.txId || '',
      })));

      onMounted(() => {
        loadAll();
        refreshTimer = setInterval(loadAll, 30000);
      });
      onUnmounted(() => {
        if (refreshTimer) clearInterval(refreshTimer);
      });

      return () => {
        const pf = SOURCES.powerFactors.national;
        const kpi = dash.value.kpi || {};
        const indRows = industryRows.value;
        const rows = txRows.value;

        return h('div', { class: 'matrix' }, [
          /* ===== 顶部全局状态栏 ===== */
          h('div', { class: 'matrix-head' }, [
            h('div', { class: 'matrix-head-left' }, [
              h('img', { src: './img/logo-hanhai.svg', alt: 'HANHAI | CarbonChain Hub', style: 'height:26px;width:auto;display:block;flex:none' }),
              h('div', { class: 'matrix-title-block' }, [
                h('h1', { class: 'matrix-title' }, '碳链通 · 工业碳资产动态核算可信存证平台'),
                h('div', { class: 'matrix-sub' }, 'Carbon Matrix · 数据库实时聚合 + 权威链存证 · 国密 SM2/SM3 验签'),
              ]),
            ]),
            h('div', { class: 'matrix-head-mid' }, [
              h('div', { class: 'matrix-point' }, [
                h('label', { class: 'matrix-point-label' }, '脱敏案例'),
                h('select', {
                  class: 'matrix-point-sel',
                  value: pointIdx.value,
                  onChange: (e) => { pointIdx.value = +e.target.value; },
                }, (points.value.length ? points.value : [point.value]).map((p, i) => h('option', { value: i }, p.name))),
              ]),
              h('div', { class: 'matrix-leds' }, [
                h('div', { class: 'matrix-led led-green' }, [h('i', { class: 'led-dot' }), h('span', {}, '权威链接口实时同步')]),
                h('div', { class: 'matrix-led led-blue' }, [h('i', { class: 'led-dot' }), h('span', {}, '数据库口径直连')]),
              ]),
            ]),
            h('div', { class: 'matrix-head-right' }, [
              h('div', { class: 'matrix-chain' }, [
                h('x-icon', { name: 'chain', size: 16 }),
                h('div', { class: 'matrix-chain-info' }, [
                  h('div', { class: 'matrix-chain-h mono' }, 'Block #' + (chainStats.value.height || '—').toLocaleString()),
                  h('div', { class: 'matrix-chain-sub' }, chainStats.value.nodes + ' 节点治理 · 七道递进校验'),
                ]),
              ]),
            ]),
          ]),

          /* ===== 口径说明条 ===== */
          h('div', { class: 'alertbar info mb-16' }, [
            h('x-icon', { name: 'info', size: 15 }),
            h('span', {}, [
              '数据口径声明：本页指标与图表均来自后端 MySQL 业务库（',
              h('code', {}, '/api/public/dashboard'),
              '）与权威链账本库（',
              h('code', {}, '/api/chain/*'),
              '）实时查询，点位主体均为脱敏案例编号，无前端写死企业或伪造曲线。如需查看小时级公开 CEMS 实测，请前往 ',
              h('a', {
                href: 'javascript:void(0)',
                style: 'color:var(--brand-l);text-decoration:underline',
                onClick: () => App.go('/real/enterprise-cems'),
              }, '真实公开 CEMS 实测页'),
              '。',
            ]),
          ]),

          /* ===== KPI 四卡（全部真库 / 权威链 / 官方台账） ===== */
          h('div', { class: 'grid g4 mb-16' }, [
            h('x-kpi', {
              label: dash.value.reportYear + ' 年度公示排放总量',
              value: App.fmt.num(kpi.totalEmission || 0, 0),
              unit: 'tCO₂e',
              icon: 'fire',
              tone: 'carbon',
              foot: '覆盖 ' + (kpi.enterpriseCount || 0) + ' 家控排企业（业务库实时聚合）',
            }),
            h('x-kpi', {
              label: '权威链已确认存证',
              value: (chainStats.value.confirmed || 0).toLocaleString(),
              unit: '笔',
              icon: 'shield',
              tone: 'chain',
              foot: '权威链当前高度 #' + (chainStats.value.height || '—'),
            }),
            h('x-kpi', {
              label: '第三方核查通过率',
              value: Number(kpi.verifyRate || 0).toFixed(1),
              unit: '%',
              icon: 'factory',
              tone: 'sky',
              foot: '已纳入 ' + (kpi.reportCount || 0) + ' 份排放上报单',
            }),
            h('x-kpi', {
              label: '全国电网平均因子',
              value: pf.value.toFixed(4),
              unit: 'tCO₂/MWh',
              icon: 'leaf',
              tone: 'violet',
              foot: pf.ref + ' · ' + pf.dataYear + ' 年度',
            }),
          ]),

          /* ===== 趋势图 + 真实行业碳排结构 ===== */
          h('div', { class: 'grid g-3-2 mb-16' }, [
            h('x-card', {
              title: '周期排放趋势（数据库实时聚合）',
              sub: '数据来源：GET /api/public/dashboard · 按系统时钟口径过滤未来测试年度',
              actions: () => h('span', { class: 'chip live mono' }, '真库'),
            }, {
              default: () => trendOption.value
                ? h('x-chart', { option: trendOption.value, height: 'h340' })
                : h('div', { class: 'empty', style: 'padding:48px 0' }, loading.value ? '正在加载趋势数据…' : '暂无趋势数据'),
            }),
            h('x-card', {
              title: '行业碳排结构分布',
              sub: dash.value.reportYear + ' 年度 · 来自业务库按行业实时汇总',
            }, {
              default: () => indRows.length
                ? h('div', { class: 'bom-flow' }, indRows.map((b, i) => {
                  const maxVal = Math.max(...indRows.map((x) => x.emission), 1);
                  const widthPct = ((b.emission / maxVal) * 100).toFixed(1);
                  return h('div', { class: 'bom-step' }, [
                    h('div', { class: 'bom-step-head' }, [
                      h('div', { class: 'bom-step-idx mono' }, String(i + 1).padStart(2, '0')),
                      h('div', { class: 'bom-step-name' }, b.industry),
                      h('div', { class: 'bom-step-pct mono' }, b.pct + '%'),
                    ]),
                    h('div', { class: 'bom-bar' }, [
                      h('div', { class: 'bom-bar-fill', style: 'width:' + widthPct + '%' }),
                    ]),
                    h('div', { class: 'bom-step-meta mono tiny' }, [
                      h('span', {}, b.count + ' 家企业'),
                      h('span', { style: 'margin-left:12px' }, App.fmt.num(b.emission, 0) + ' tCO₂e'),
                    ]),
                  ]);
                }))
                : h('div', { class: 'empty', style: 'padding:40px 0' }, loading.value ? '加载中…' : '暂无行业汇总数据'),
            }),
          ]),

          /* ===== 权威链最新 5 笔存证 + 脱敏点位信息 ===== */
          h('div', { class: 'grid g-2-1' }, [
            h('x-card', {
              title: '权威链最新 5 笔存证记录',
              sub: '数据来源：GET /api/chain/txs?pageSize=5 · 点击行打开区块穿透核验抽屉',
              flush: true,
            }, {
              actions: () => h('div', { class: 'flex gap-8' }, [
                h('button', { class: 'btn sm ghost', onClick: openHj212 }, [h('x-icon', { name: 'report', size: 13 }), 'HJ 212 报文示例']),
                h('button', { class: 'btn sm ghost', onClick: loadAll }, [h('x-icon', { name: 'refresh', size: 13 }), '刷新']),
              ]),
              default: () => h('div', { class: 'card-body' }, [
                h('x-table', {
                  columns: [
                    { key: 'bizNo', title: '业务单号', width: '140px' },
                    { key: 'txTypeCn', title: '存证类型', width: '110px' },
                    { key: 'blockIndex', title: '区块高度', align: 'right', width: '96px' },
                    { key: 'time', title: '上链时间', width: '150px' },
                    { key: 'txHash', title: 'TxId' },
                  ],
                  rows,
                  rowKey: 'txHash',
                  rowClick: verifyTx,
                  empty: '权威链暂无存证记录',
                }, {
                  'col-txHash': ({ row }) => h('span', { class: 'mono tiny hash-link', title: row.txHash }, App.fmt.short(row.txHash, 14)),
                  'col-blockIndex': ({ row }) => h('span', { class: 'mono', style: 'color:#00C07F' }, '#' + row.blockIndex),
                  'col-bizNo': ({ row }) => h('span', { class: 'mono tiny' }, row.bizNo),
                }),
              ]),
            }),
            h('div', { class: 'col gap-16' }, [
              h('x-card', { title: '脱敏案例点位信息', sub: point.value.name }, {
                default: () => h('dl', { class: 'kv', style: 'grid-template-columns:88px 1fr' }, [
                  h('dt', {}, '设备 DID'), h('dd', { class: 'hashbox mono tiny' }, point.value.did),
                  h('dt', {}, '案例类型'), h('dd', {}, point.value.process),
                  h('dt', {}, '厂区构筑物'), h('dd', { class: 'mono' }, (point.value.structureCount || 0) + ' 处（卫星量测）'),
                  h('dt', {}, '接入协议'), h('dd', {}, [h('span', { class: 'tag t-info' }, 'HJ 212-2017')]),
                  h('dt', {}, '密码套件'), h('dd', {}, [h('span', { class: 'tag t-ok' }, 'ECDSA + SM2/SM3')]),
                ]),
              }),
              h('x-card', { title: '防篡改证据链', sub: '四级存证 · 穿透式核验' }, {
                default: () => h('div', { class: 'col gap-8' }, [
                  ['1. 设备/台账采集与质量门控', '2. 发起方私钥签名（ECDSA / SM2）', '3. 业务库与账本库分离落盘', '4. 联盟链 PoA 共识与七道校验'].map((t) =>
                    h('div', { class: 'proof-step' }, [h('i', { class: 'proof-dot' }), h('span', {}, t)])),
                  h('button', { class: 'btn primary mt-12', onClick: exportDPP }, [h('x-icon', { name: 'report', size: 14 }), '导出数字护照']),
                ]),
              }),
            ]),
          ]),

          /* ===== HJ 212 报文示例抽屉 ===== */
          h('x-modal', {
            modelValue: hjModal.show,
            title: 'HJ 212-2017 协议报文帧结构示例 · ' + point.value.code,
            width: '760px',
            'onUpdate:modelValue': (v) => { hjModal.show = v; },
          }, {
            default: () => hjModal.packet ? h('div', { class: 'hj212-frame' }, [
              h('div', { class: 'alertbar info mb-16' }, [
                h('x-icon', { name: 'info', size: 15 }),
                '本帧用于展示生态环境部 HJ 212-2017 协议编码、CRC-16 与国密 SM3 指纹计算规则（协议演示，不写入权威链）。',
              ]),
              h('div', { class: 'grid g2 mb-16' }, [
                h('div', {}, [
                  h('div', { class: 'tiny dim mb-8' }, '完整报文帧'),
                  h('pre', { class: 'mono-pre hj212-packet' }, hjModal.packet),
                ]),
                h('div', { class: 'col gap-12' }, [
                  h('div', {}, [
                    h('div', { class: 'tiny dim mb-8' }, 'CRC16 校验和'),
                    h('div', { class: 'mono hj212-crc' }, hjModal.crc),
                  ]),
                  h('div', {}, [
                    h('div', { class: 'tiny dim mb-8' }, 'SM3 摘要指纹'),
                    h('div', { class: 'mono hj212-sm3' }, hjModal.sm3),
                  ]),
                  h('div', {}, [
                    h('div', { class: 'tiny dim mb-8' }, '网关演示摘要'),
                    h('div', { class: 'mono hj212-sig' }, hjModal.sig),
                  ]),
                ]),
              ]),
              h('div', { class: 'tiny dim mb-8' }, '数据段字段（CP=&& ... &&）'),
              h('pre', { class: 'mono-pre hj212-body' }, hjModal.body),
            ]) : h('div', { class: 'skel', style: 'height:200px' }),
            footer: () => [
              h('button', { class: 'btn', onClick: () => { hjModal.show = false; } }, '关闭'),
              h('button', { class: 'btn chain', onClick: exportDPP }, [h('x-icon', { name: 'report', size: 14 }), '导出数字护照']),
            ],
          }),
        ]);
      };
    },
  });

  App.views = App.views || {};
  App.views['page-matrix'] = PageMatrix;
})();
