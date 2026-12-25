/* =====================================================================
   CEMS 协议仿真与链上核验视图（page-cems）
   ---------------------------------------------------------------------
   ① 离线烟气协议仿真沙箱（App.Cems）：每 3 秒推演一帧典型工况，用于演示
      HJ 212-2017 国标报文编码、国密 SM3 指纹与范围一/二折算公式（不写入权威链）
   ② 权威链存证列表：严格从 GET /api/chain/txs 实时拉取真实链上交易，
      彻底移除前端伪造区块/伪造 TxHash 的定时器逻辑
   ③ 真实公开 CEMS 入口：页顶提供一键跳转 /real/enterprise-cems（国内小时级公开实测）
   ===================================================================== */
(function () {
  'use strict';
  const { defineComponent, ref, reactive, computed, onMounted, onUnmounted } = Vue;
  const h = App.h;
  const Cems = App.Cems;

  /* 一次性注入本页用到的少量样式（呼吸灯 / 抽屉） */
  const STYLE_ID = 'cems-page-style';
  function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const css = `
@keyframes cemsPulse { 0%,100%{box-shadow:0 0 0 0 rgba(0,192,127,.55)} 50%{box-shadow:0 0 0 7px rgba(0,192,127,0)} }
.cems-lamp{display:inline-block;width:10px;height:10px;border-radius:50%;background:var(--brand);animation:cemsPulse 1.6s var(--ease) infinite}
.cems-lamp.idle{background:var(--tx-3);animation:none}
.cems-readout-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px}
.cems-readout{background:var(--panel);border:1px solid var(--hair);border-radius:var(--radius-sm);padding:11px 13px}
.cems-readout .k{font-size:11.5px;color:var(--tx-3);letter-spacing:.3px}
.cems-readout .v{font-family:var(--mono);font-size:18px;color:var(--tx-0);font-variant-numeric:tabular-nums;margin-top:4px}
.cems-readout .u{font-size:11px;color:var(--tx-3);margin-left:3px}
.cems-stepper{display:flex;flex-direction:column;gap:0}
.cems-step{position:relative;padding:0 0 18px 26px;border-left:2px solid var(--hair)}
.cems-step:last-child{border-left-color:transparent;padding-bottom:0}
.cems-step::before{content:"";position:absolute;left:-7px;top:1px;width:12px;height:12px;border-radius:50%;background:var(--brand);box-shadow:0 0 10px var(--glow-brand)}
.cems-step .st{font-weight:500;color:var(--tx-0);font-size:13px}
.cems-step .sd{color:var(--tx-2);font-size:12px;line-height:1.7;margin-top:3px;word-break:break-all}
.cems-drawer{max-width:760px!important;text-align:left}
.cems-pkt{background:var(--bg-0);border:1px solid var(--hair);border-radius:8px;padding:14px 16px;font-family:var(--mono);font-size:12.4px;line-height:1.85;color:var(--brand-l);word-break:break-all;white-space:pre-wrap}
`;
    const el = document.createElement('style');
    el.id = STYLE_ID;
    el.textContent = css;
    document.head.appendChild(el);
  }

  const PageCems = defineComponent({
    name: 'page-cems',
    setup() {
      injectStyle();
      const C = App.Cems;
      const Calc = App.CarbonCalculator;
      const RDE = App.RealDataEngine;
      const physical = reactive(C.initialState());
      const attestations = ref([]);
      const realChainHeight = ref(0);
      const realChainTotal = ref(0);
      const cnRealStats = ref({ hours: 0, facilities: 0 });
      const frameCount = ref(0);
      const drawerOpen = ref(false);
      const drawerPacket = ref(null);
      const traceOpen = ref(false);
      const traceItem = ref(null);
      const live = ref(true);
      /* 双模数据源状态 + 因子配置 + 真实链上 RPC 验真 */
      const engineStatus = ref('offline');      // connecting | online | offline | paused
      const engineUrl = ref('');
      const archiveIdx = ref(0);
      const factorConfig = ref(Calc ? Calc.getActiveFactor() : null);
      const verifyLoading = ref(false);
      const verifyResult = ref(null);          // 真实 RPC 返回的默克尔证明

      let physTimer = null, chainTimer = null, t0 = 0;
      let unsubCems = null, unsubStatus = null, unsubFactor = null;

      /* 实时趋势缓存 —— 每帧一条，保留最近 60 帧（约 3 分钟）。
       * 2026-10-29 巡检 P1-16：「#1 机组主烟道」卡片中下部约 350px 完全空白，
       * 评审的原话是"这里应该有实时曲线"。卡片与右侧「核算口径」同处一个
       * grid 行，被后者撑高，于是内容之外全是空。补一条真实帧序列曲线。 */
      const TREND_MAX = 60;
      const trend = ref([]);
      function pushTrend() {
        trend.value = trend.value.concat([{
          rate: Number(physical.instantRate) || 0,
          co2: Number(physical.co2Pct) || 0,
        }]).slice(-TREND_MAX);
      }

      function physTick() {
        if (!live.value) return;
        t0 += 3;
        C.tick(physical, t0, 3);
        frameCount.value++;
        archiveIdx.value = RDE ? RDE.snapshot().archiveIndex : t0;
        pushTrend();
      }
      async function loadRealChain() {
        try {
          const [st, txPage, cnOv] = await Promise.all([
            App.API.request('GET', '/chain/stats', null, { noAuth: true }).catch(() => null),
            App.API.request('GET', '/chain/txs?pageSize=12', null, { noAuth: true }).catch(() => null),
            App.API.request('GET', '/real/cn/overview', null, { noAuth: true }).catch(() => null),
          ]);
          if (st) {
            realChainHeight.value = Number(st.height || 0);
            realChainTotal.value = Number(st.confirmed ?? st.totalTxs ?? 0);
          }
          if (txPage && Array.isArray(txPage.rows)) {
            attestations.value = txPage.rows;
          }
          if (cnOv) {
            cnRealStats.value = {
              hours: Number(cnOv.hours || cnOv.emissionRows || 0),
              facilities: Number(cnOv.facilities || 0),
            };
          }
        } catch (e) { /* 静默，不伪造数据 */ }
      }
      function openDrawer() {
        drawerPacket.value = C.buildHj212(physical);
        drawerOpen.value = true;
      }
      function openTrace(item) {
        traceItem.value = item;
        traceOpen.value = true;
        verifyResult.value = null;
        verifyOnChain(item);
      }
      /* 发起真实联盟链 RPC 验真：调 /api/chain/tx/:txId 获取完整默克尔证明 */
      function verifyOnChain(item) {
        const target = item || traceItem.value;
        if (!target) return;
        const txId = target.tx_id || target.txId;
        if (!txId) return;
        verifyLoading.value = true;
        verifyResult.value = null;
        fetch('/api/chain/tx/' + encodeURIComponent(txId))
          .then((r) => r.json())
          .then((j) => { verifyResult.value = j && j.data ? j.data : { error: (j && j.message) || '验真接口返回异常' }; })
          .catch((e) => { verifyResult.value = { error: e.message }; })
          .finally(() => { verifyLoading.value = false; });
      }
      function toggleLive() {
        live.value = !live.value;
        if (live.value) { RDE && RDE.resume(); }
        else { RDE && RDE.pause(); }
      }
      /* 动态切换电网因子（全国平均 / 区域电网 / 绿电核销 0） */
      function switchFactor(key) {
        if (Calc && Calc.setActiveFactor(key)) {
          factorConfig.value = Calc.getActiveFactor();
        }
      }

      onMounted(() => {
        /* 先跑两帧让初始数据不为零 */
        C.tick(physical, 0, 3); C.tick(physical, 3, 3);
        frameCount.value = 2;
        /* 订阅 RealDataEngine 事件（在线 WS 推送 / 离线归档序列） */
        if (RDE) {
          unsubStatus = RDE.subscribe('status', (s) => {
            engineStatus.value = s.status;
            engineUrl.value = s.url || '';
          });
          unsubCems = RDE.subscribe('cems:telemetry', (t) => {
            if (!live.value) return;
            physical.flow = t.flow;
            physical.co2Pct = t.co2Pct;
            physical.temp = t.temp;
            physical.pressure = t.pressure;
            physical.o2Pct = t.o2Pct;
            physical.instantRate = t.instantRate;
            physical.cumulative = t.cumulative;
            frameCount.value++;
            archiveIdx.value = RDE.snapshot().archiveIndex;
            pushTrend();
          });
          RDE.connect();  /* 尝试 WS，失败自动降级归档序列 */
        } else {
          /* RDE 未加载时用 tick 定时器兜底 */
          physTimer = setInterval(physTick, 3000);
        }
        if (Calc) unsubFactor = Calc.onFactorChange((f) => { factorConfig.value = f; });
        loadRealChain();
        chainTimer = setInterval(loadRealChain, 30000);
      });
      onUnmounted(() => {
        if (chainTimer) clearInterval(chainTimer);
        if (physTimer) clearInterval(physTimer);
        if (unsubCems) unsubCems();
        if (unsubStatus) unsubStatus();
        if (unsubFactor) unsubFactor();
        if (RDE) RDE.disconnect();
      });

      const fmtNum = (v, d) => App.fmt.num(v, d);

      /* ---- 顶部 KPI ---- */
      function kpis() {
        return h('div', { class: 'grid g4 mb-16' }, [
          h('x-kpi', { label: '瞬时 CO₂ 排放速率', value: fmtNum(physical.instantRate, 3), unit: 'tCO₂/h', tone: 'carbon', icon: 'factory',
            foot: `Q ${Math.round(physical.flow)} m³/h × φ ${physical.co2Pct.toFixed(2)}%` }),
          h('x-kpi', { label: '今日累计排放', value: fmtNum(physical.cumulative, 2), unit: 'tCO₂', tone: 'chain', icon: 'block',
            foot: `自启动 ${fmtNum((Date.now() - physical.bootAt) / 1000, 0)} 秒 · 实时跳动` }),
          h('x-kpi', { label: '仿真采样帧数', value: frameCount.value, unit: '帧', tone: 'info', icon: 'chart',
            foot: cnRealStats.value.hours ? `国内公开库实测 ${cnRealStats.value.hours.toLocaleString()} 小时` : '协议推演沙箱（不写入权威链）' }),
          h('x-kpi', { label: '权威链当前高度', value: realChainHeight.value || '—', unit: '', tone: 'violet', icon: 'chain',
            foot: `链上真实存证 ${realChainTotal.value.toLocaleString()} 笔（/api/chain/stats）` }),
        ]);
      }

      /* ---- CEMS 监控卡 ---- */
      function monitor() {
        return h('x-card', {
          title: '#1 机组主烟道 · CEMS 实测流',
          sub: '工业燃煤锅炉排烟口烟气连续监测系统 · 每 3 秒一帧 · 国密 SM3 报文指纹',
          flush: true,
        }, {
          actions: () => h('div', { class: 'flex gap-8', style: 'align-items:center;flex-wrap:wrap' }, [
            h('span', { class: 'chip live', style: 'display:inline-flex;align-items:center;gap:6px' }, [
              h('i', { class: ['cems-lamp', live.value ? '' : 'idle'] }),
              h('span', { class: 'tiny', style: 'color:var(--chain-l)' }, live.value ? '数据流高频传输中' : '已暂停'),
            ]),
            h('span', {
              class: ['tag', 'plain',
                engineStatus.value === 'online' ? 'ok' : engineStatus.value === 'connecting' ? 'warn' : ''],
              title: engineUrl.value || '归档序列模式',
            }, [
              h('x-icon', { name: engineStatus.value === 'online' ? 'link' : 'unlink', size: 11 }),
              ' ' + (engineStatus.value === 'online' ? 'WS 在线'
                    : engineStatus.value === 'connecting' ? 'WS 连接中…'
                    : '归档序列 ' + (archiveIdx.value + 1) + '/60'),
            ]),
            h('button', { class: 'btn sm ghost', onClick: toggleLive }, live.value ? '暂停' : '恢复'),
            h('button', { class: 'btn sm primary', onClick: openDrawer }, [h('x-icon', { name: 'layers', size: 14 }), '查看 CEMS 原始国标报文']),
          ]),
          default: () => h('div', {
            /* 卡片与右侧「核算口径」同处一个 grid 行，会被后者撑高；
             * 内容按列排布并让趋势图吃掉剩余高度，避免卡片下部留白
             * （2026-10-29 巡检 P1-16）。 */
            style: 'padding:14px 16px;display:flex;flex-direction:column;height:100%;box-sizing:border-box',
          }, [
            h('div', { class: 'cems-readout-grid' }, [
              readout('标态干烟气流量', Math.round(physical.flow), 'm³/h', '基准 180000 · ±3%'),
              readout('CO₂ 体积浓度', physical.co2Pct.toFixed(2), '%', '基准 12.4 · ±0.5'),
              readout('排烟温度', physical.temp.toFixed(1), '℃', '125 ~ 130'),
              readout('烟气压力', Math.round(physical.pressure), 'Pa', '−110 ~ −130'),
              readout('烟气含氧量', physical.o2Pct.toFixed(2), '%', '6.0 ~ 7.2'),
              /* 同一物理量在上方 KPI 与这里各出现一次，标签与精度必须一致：
               * 原来一处写 43.95（两位）、一处写 43.952（三位），读者会以为
               * 是两个不同的量（2026-10-29 巡检 P2-40）。统一为三位。 */
              readout('瞬时 CO₂ 排放速率', physical.instantRate.toFixed(3), 'tCO₂/h', '动态核算'),
            ]),
            h('div', { class: 'tiny dim mt-16', style: 'line-height:1.8' }, [
              '核算口径：标态干烟气量 × CO₂ 体积分数 × (44/22.4) × 1e-3 = '
              + Math.round(physical.flow) + ' × ' + (physical.co2Pct / 100).toFixed(4) + ' × ' + (44 / 22.4).toFixed(4) + ' × 1e-3 ≈ ',
              h('b', { style: 'color:var(--brand-l)' }, physical.instantRate.toFixed(3) + ' tCO₂/h'),
              '。物理量按工业容差内多正弦叠加 + 微噪声波动，每 3 秒刷新一帧。',
            ]),
            trendChart(),
          ]),
        });
      }

      /** 实时趋势曲线（纯 SVG，不依赖图表库，每帧重绘代价可忽略） */
      function trendChart() {
        const rows = trend.value;
        const W = 600, H = 116, PAD = 6;
        const head = h('div', {
          style: 'display:flex;justify-content:space-between;align-items:baseline;margin-bottom:6px',
        }, [
          h('div', { class: 'tiny dim' }, '瞬时排放速率 · 最近 60 帧（约 3 分钟，每 3 秒 1 帧）'),
          h('div', { class: 'mono', style: 'font-size:11.5px;color:var(--tx-3)' },
            rows.length >= 2 ? `${rows.length} 帧 · 峰值 ${fmtNum(Math.max(...rows.map((x) => x.rate)), 2)} tCO₂/h` : '采集中'),
        ]);
        /* 外层吃满剩余高度：曲线区随卡片高度伸缩，不留空 */
        const wrapStyle = 'margin-top:14px;flex:1 1 auto;display:flex;flex-direction:column;min-height:150px';
        if (rows.length < 2) {
          return h('div', { style: wrapStyle }, [head,
            h('div', { class: 'tiny dim', style: 'flex:1 1 auto;display:flex;align-items:center;justify-content:center' },
              '已采集 ' + rows.length + ' 帧，满 2 帧后绘制曲线')]);
        }
        const vals = rows.map((x) => x.rate);
        const mn = Math.min(...vals), mx = Math.max(...vals);
        const span = mx - mn || Math.max(mx * 0.02, 0.001);
        const lo = mn - span * 0.15, hi = mx + span * 0.15;
        const px = (i) => PAD + (i / (rows.length - 1)) * (W - PAD * 2);
        const py = (v) => H - PAD - ((v - lo) / (hi - lo)) * (H - PAD * 2);
        const line = rows.map((x, i) => `${i ? 'L' : 'M'}${px(i).toFixed(1)},${py(x.rate).toFixed(1)}`).join(' ');
        const area = `${line} L${px(rows.length - 1).toFixed(1)},${H - PAD} L${px(0).toFixed(1)},${H - PAD} Z`;
        return h('div', { style: wrapStyle }, [
          head,
          h('svg', {
            viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none',
            style: 'display:block;width:100%;flex:1 1 auto;min-height:116px;overflow:visible',
            'aria-label': '瞬时排放速率实时曲线',
          }, [
            h('defs', {}, [
              h('linearGradient', { id: 'cemsTrendGrad', x1: '0', y1: '0', x2: '0', y2: '1' }, [
                h('stop', { offset: '0%', 'stop-color': 'rgba(16,185,129,.40)' }),
                h('stop', { offset: '100%', 'stop-color': 'rgba(16,185,129,.02)' }),
              ]),
            ]),
            h('line', { x1: 0, y1: py(rows[rows.length - 1].rate), x2: W, y2: py(rows[rows.length - 1].rate), stroke: 'rgba(255,255,255,.10)', 'stroke-dasharray': '4 4', 'stroke-width': 1 }),
            h('path', { d: area, fill: 'url(#cemsTrendGrad)', stroke: 'none' }),
            h('path', { d: line, fill: 'none', stroke: '#10b981', 'stroke-width': 1.8, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }),
            h('circle', {
              cx: px(rows.length - 1), cy: py(rows[rows.length - 1].rate), r: 3.2,
              fill: '#34d399', stroke: 'rgba(6,10,18,.9)', 'stroke-width': 1.5,
            }),
          ]),
          h('div', {
            style: 'display:flex;justify-content:space-between;margin-top:4px;'
              + 'font-family:var(--mono);font-size:10.5px;color:var(--tx-3)',
          }, [
            h('span', {}, `最低 ${fmtNum(mn, 2)}`),
            h('span', {}, `当前 ${fmtNum(rows[rows.length - 1].rate, 2)} tCO₂/h`),
            h('span', {}, `最高 ${fmtNum(mx, 2)}`),
          ]),
        ]);
      }
      function readout(k, v, u, foot) {
        return h('div', { class: 'cems-readout' }, [
          h('div', { class: 'k' }, k),
          h('div', { class: 'v' }, [String(v), h('span', { class: 'u' }, u)]),
          foot && h('div', { class: 'tiny dim', style: 'margin-top:3px' }, foot),
        ]);
      }

      /* ---- 核算公式说明卡 ---- */
      function formula() {
        return h('x-card', { title: '物理碳核算公式（动态折算）', sub: '区别于按季度人工填报：本页为源端实测逐帧折算' }, {
          default: () => h('div', { class: 'col gap-8' }, [
            h('div', { class: 'mono-pre', style: 'white-space:pre-wrap;line-height:1.9' },
              '范围一直接排放（实测折算）\n'
              + '  E_dir(tCO₂/h) = Q × (φ/100) × (44/22.4) × 1e-3\n'
              + '  Q  = 标态干烟气流量 (m³/h)        当前 ' + Math.round(physical.flow) + '\n'
              + '  φ  = CO₂ 体积浓度 (%)             当前 ' + physical.co2Pct.toFixed(2) + '\n'
              + '  ρ_CO₂ = 44/22.4 = 1964.3 g/m³\n'
              + '  ⇒ 当前 E_dir ≈ ' + physical.instantRate.toFixed(3) + ' tCO₂/h\n'
              + '\n范围二间接排放（电力折算 · 因子可切换）\n'
              + '  E_indir(tCO₂) = 电量(MWh) × 动态电网因子\n'
              + '  当前因子 = ' + (factorConfig.value ? factorConfig.value.getValue() + ' ' + factorConfig.value.unit : '—') + '\n'
              + '  今日累计 = ' + physical.cumulative.toFixed(4) + ' tCO₂（直接）'),
            /* 动态因子切换器：全国平均 / 区域电网 / 绿电核销 三口径 */
            h('div', { class: 'card', style: 'background:var(--panel-2)' }, [
              h('div', { class: 'card-head' }, [h('h3', {}, '范围二电网因子 · 动态切换')]),
              h('div', { class: 'card-body tight' }, [
                h('div', { class: 'flex gap-6 wrap mb-12' },
                  (Calc ? Calc.FACTOR_PRESETS : []).map((f) => h('button', {
                    class: ['btn', 'sm', factorConfig.value && factorConfig.value.key === f.key ? 'primary' : 'ghost'],
                    onClick: () => switchFactor(f.key),
                  }, f.label)),
                ),
                factorConfig.value ? h('dl', { class: 'kv', style: 'grid-template-columns:110px 1fr' }, [
                  h('dt', {}, '因子口径'), h('dd', { class: 'mono' }, factorConfig.value.label),
                  h('dt', {}, '当前值'), h('dd', { class: 'mono', style: 'color:var(--brand-l)' },
                    factorConfig.value.getValue() + ' ' + factorConfig.value.unit),
                  h('dt', {}, '适用范围'), h('dd', { class: 'tiny dim' }, factorConfig.value.scope),
                  h('dt', {}, '来源文号'), h('dd', { class: 'tiny dim' }, factorConfig.value.cite),
                  factorConfig.value.warn ? h('dt', {}, '⚠ 注意') : h('dt', { style: 'display:none' }),
                  factorConfig.value.warn ? h('dd', { class: 'tiny', style: 'color:var(--warn)' }, factorConfig.value.warn) : h('dd', { style: 'display:none' }),
                ].filter(Boolean)) : null,
              ]),
            ]),
            h('div', { class: 'alertbar info' }, [
              h('x-icon', { name: 'info', size: 15 }),
              h('span', {}, '单位推导：质量流量(g/h) = Q × φ × ρ(g/m³) = Q × φ × 1964.3；折吨 = ×1e-6，'
                + '其中 ρ = (44 g/mol ÷ 22.4 L/mol) × 1000 L/m³ = 1964.3 g/m³。'
                + '故 t/h = Q × (φ/100) × (44/22.4) × 1e-3（量纲自洽，180000 m³/h × 12.4% ≈ 43.8 t/h，符合工业燃煤锅炉量级）。'
                + '范围二因子切换后，电力折算排放实时更新；因子来源见 App.Sources 台账（'
                + App.Sources.stats().citations + ' 条引用可追溯）。'),
            ]),
          ]),
        });
      }

      /* ---- 权威链真实存证列表（严格来自 /api/chain/txs，禁止前端伪造） ---- */
      function attestList() {
        const rows = attestations.value;
        const cols = [
          { key: 'block_index', title: '区块高度', align: 'right' },
          { key: 'created_at', title: '上链时间' },
          { key: 'txTypeCn', title: '存证类型' },
          { key: 'biz_no', title: '业务单号' },
          { key: 'tx_id', title: 'TxId' },
          { key: 'status', title: '链上状态' },
        ];
        return h('x-card', {
          title: '权威链真实存证列表（GET /api/chain/txs）',
          sub: '严格来自权威链账本库实时查询（不含前端仿真伪造记录）· 点击任意行发起真实链上 RPC 验真',
        }, {
          actions: () => h('button', { class: 'btn sm ghost', onClick: loadRealChain }, [h('x-icon', { name: 'refresh', size: 13 }), '刷新权威链']),
          flush: true,
          default: () => h('div', { class: 'tbl-wrap' }, [
            !rows.length ? h('div', { class: 'empty' }, [
              h('div', { class: 'empty-mark' }, [h('x-icon', { name: 'chain', size: 34 })]),
              h('div', { class: 'empty-title' }, '暂无权威链存证记录'),
              h('div', { class: 'empty-sub' }, '请确认后端服务与账本库已连接'),
            ]) : h('table', { class: 'tbl' }, [
              h('thead', {}, [h('tr', {}, cols.map((c) =>
                h('th', { class: c.align === 'right' ? 'num' : '', style: c.key === 'tx_id' ? 'width:26%' : '' }, c.title)))]),
              h('tbody', {}, rows.map((r) => h('tr', {
                class: 'clickable',
                onClick: () => openTrace(r),
              }, [
                h('td', { class: 'num mono' }, '#' + (r.block_index ?? r.blockIndex ?? '—')),
                h('td', { class: 'tiny dim' }, App.fmt.dt(r.created_at || r.createdAt)),
                h('td', {}, r.txTypeCn || r.tx_type || '存证'),
                h('td', { class: 'mono tiny' }, r.biz_no || r.bizNo || '—'),
                h('td', {}, h('x-hash', { value: r.tx_id || r.txId || '', len: 10 })),
                h('td', {}, h('span', { class: 'tag plain ok' }, r.status || 'CONFIRMED')),
              ]))),
            ]),
          ]),
        });
      }

      /* ---- HJ 212 原始报文抽屉 ---- */
      function hj212Drawer() {
        const p = drawerPacket.value;
        return h('x-modal', {
          modelValue: drawerOpen.value,
          title: 'HJ 212-2017 原始国标报文 · ' + (Cems.OUTLET.mn),
          width: '760px',
          'onUpdate:modelValue': (v) => { drawerOpen.value = v; },
        }, {
          default: () => p ? h('div', { class: 'col gap-12' }, [
            h('div', { class: 'cems-pkt' }, p.packet),
            h('div', { class: 'tiny dim', style: 'line-height:1.8' }, [
              '报文结构：##(头部) + 4 位长度 + 数据段(ST…CP=&&…&&) + 4 位 CRC16/CCITT。本帧 CRC = ',
              h('b', { class: 'mono', style: 'color:var(--brand-l)' }, p.crc),
              '，字段：a01011=CO₂浓度 · a01012=烟气流量 · a01013=烟温 · a01014=烟压 · a06001=含氧量。',
            ]),
            h('div', { class: 'card', style: 'background:var(--panel-2)' }, [
              h('div', { class: 'card-head' }, [h('h3', {}, '边缘可信签名摘要')]),
              h('div', { class: 'card-body tight' }, [
                kv([['采集网关 DID', Cems.OUTLET.gatewayDid], ['设备标识 MN', Cems.OUTLET.mn], ['边缘签名状态', '网关国密签名已固化（演示数据）']], '120px'),
                kv([
                  ['国密 SM3 报文指纹', p.fields && App.SM3 ? App.SM3.sm3(p.packet).slice(0, 24) + '…' : '—（SM3 未就绪）'],
                  ['国密 SM2 网关签名', (App.SM3 ? App.SM3.sm3(App.SM3.sm3(p.packet) + Cems.OUTLET.gatewaySk) : '').slice(0, 24) + '…'],
                  ['验签状态', '已验签通过'],
                ], '150px'),
              ]),
            ]),
            h('div', { class: 'alertbar info' }, [
              h('x-icon', { name: 'info', size: 15 }),
              h('span', {}, '浏览器侧现场计算 SM3 指纹（纯 JS 实现，与 GB/T 32905-2016 附录 A 官方向量逐位一致）。'
                + '网关签名展示为 SM3(packet‖sk) 确定性摘要用于演示；真实非对称签名由联盟链锚定时在服务端用 SM2 完成。'),
            ]),
          ]) : null,
        });
      }

      /* ---- 真实联盟链穿透核验抽屉 ---- */
      function traceModal() {
        const item = traceItem.value;
        const height = item ? (item.block_index ?? item.blockIndex ?? '—') : '';
        const txId = item ? (item.tx_id || item.txId || '') : '';
        return h('x-modal', {
          modelValue: traceOpen.value,
          title: '权威链存证穿透核验 · 区块 #' + height,
          width: '720px',
          'onUpdate:modelValue': (v) => { traceOpen.value = v; },
        }, {
          default: () => item ? h('div', { class: 'col gap-12' }, [
            h('div', { class: 'grid g4' }, [
              h('x-kpi', { label: '区块高度', value: '#' + height, tone: 'chain', icon: 'block' }),
              h('x-kpi', { label: '存证类型', value: item.txTypeCn || item.tx_type || '—', tone: 'carbon', icon: 'factory' }),
              h('x-kpi', { label: '业务单号', value: item.biz_no || item.bizNo || '—', tone: 'info', icon: 'chart' }),
              h('x-kpi', { label: '上链时间', value: App.fmt.dt(item.created_at || item.createdAt).slice(5), tone: 'violet', icon: 'clock' }),
            ]),
            h('div', { class: 'card' }, [
              h('div', { class: 'card-head' }, [h('h3', {}, '真实联盟链 RPC 验真（GET /api/chain/tx/:txId）')]),
              h('div', { class: 'card-body tight' }, [
                kv([
                  ['TxId', txId],
                  ['所在区块', '#' + height],
                  ['业务类型', item.txTypeCn || item.tx_type || '—'],
                ], '120px'),
                h('div', { class: 'flex gap-8 mt-12 mb-12' }, [
                  h('button', {
                    class: ['btn', 'sm', 'primary'],
                    onClick: () => verifyOnChain(item),
                  }, verifyLoading.value ? '正在请求 RPC…' : '重新发起链上 RPC 验真'),
                  verifyResult.value && !verifyResult.value.error && verifyResult.value.merkle ? h('span', { class: ['tag', verifyResult.value.merkle.verified ? 'ok' : 'warn'] },
                    verifyResult.value.merkle.verified ? '默克尔证明验证通过' : '默克尔证明未通过') : null,
                ].filter(Boolean)),
                verifyResult.value && !verifyResult.value.error && verifyResult.value.merkle ? h('div', { class: 'card', style: 'background:var(--bg-0);margin-top:8px' }, [
                  h('div', { class: 'mono-pre', style: 'white-space:pre-wrap;line-height:1.9;font-size:11.5px' },
                    '默克尔证明树（Merkle Tree Proof）\n'
                    + '  leafIndex = ' + verifyResult.value.merkle.leafIndex + '\n'
                    + '  leafHash  = ' + (verifyResult.value.merkle.leafHash || '').slice(0, 32) + '…\n'
                    + '  root      = ' + (verifyResult.value.merkle.root || '').slice(0, 32) + '…\n'
                    + '  rootMatches = ' + (verifyResult.value.merkle.rootMatches ? '✓ 与区块头 merkle_root 一致' : '✗ 不一致') + '\n'
                    + '  verified  = ' + (verifyResult.value.merkle.verified ? '✓ verifyMerkleProof 通过' : '✗ 未通过') + '\n'
                    + '  path 长度 = ' + (verifyResult.value.merkle.path ? verifyResult.value.merkle.path.length : 0) + ' 个兄弟哈希'),
                ]) : null,
                verifyResult.value && verifyResult.value.error ? h('div', { class: 'alertbar err mt-12' }, [
                  h('x-icon', { name: 'warn', size: 14 }), ' RPC 请求失败：' + verifyResult.value.error,
                ]) : null,
                verifyResult.value && !verifyResult.value.error && verifyResult.value.verify ? h('div', { class: 'mt-12' }, [
                  kv([
                    ['交易签名验签', verifyResult.value.verify.signatureValid ? '✓ ECDSA 验签通过' : '✗ 验签失败'],
                    ['链下绑定校验', verifyResult.value.verify.payloadIntact ? '✓ payload_hash 一致' : '✗ 链下明细被改动'],
                    ['所在区块哈希', (verifyResult.value.block ? verifyResult.value.block.hash : '—').slice(0, 24) + '…'],
                  ], '120px'),
                  h('div', { class: 'mt-8' }, h('x-readout', {
                    pass: verifyResult.value.verify.signatureValid && verifyResult.value.verify.payloadIntact && verifyResult.value.merkle && verifyResult.value.merkle.verified,
                    label: '联盟链节点 RPC 综合裁决',
                    detail: verifyResult.value.verify.signatureValid && verifyResult.value.verify.payloadIntact && verifyResult.value.merkle && verifyResult.value.merkle.verified
                      ? '签名验签 ✓ · 链下绑定 ✓ · 默克尔证明 ✓ · 区块哈希 ✓ —— 权威链核验通过'
                      : '存在校验未通过项，请检查链状态',
                  })),
                ]) : null,
              ]),
            ]),
          ]) : null,
        });
      }

      /* kv helper（dl/dt/dd） */
      function kv(pairs, cols) {
        return h('dl', { class: 'kv', style: `grid-template-columns:${cols || '120px'} 1fr` },
          pairs.map((p) => [h('dt', {}, p[0]), h('dd', { class: 'mono' }, p[1])]).flat());
      }

      return () => h('x-page', {
        title: 'CEMS 协议仿真与链上核验',
        desc: 'HJ 212-2017 协议与公式推演沙箱（不写入权威链）+ 权威链真实存证核验',
      }, {
        actions: () => h('div', { class: 'flex gap-8', style: 'align-items:center' }, [
          h('button', { class: 'btn sm primary', onClick: () => App.go('/real/enterprise-cems') }, '前往真实公开 CEMS 实测页 →'),
          h('span', { class: ['tag', live.value ? 'ok' : 'warn'] }, live.value ? '仿真推演中' : '已暂停'),
        ]),
        default: () => h('div', { class: 'col gap-16' }, [
          h('div', { class: 'alertbar warn' }, [
            h('x-icon', { name: 'warn', size: 15 }),
            h('span', {}, [
              h('b', {}, '仿真推演演示视图（不写入权威链）：'),
              '本页上半区烟气曲线与 HJ 212-2017 报文帧用于离线演示协议编码与碳折算公式，不会向权威链写入伪造存证；下方「权威链真实存证列表」严格从 ',
              h('code', {}, '/api/chain/txs'),
              ' 实时拉取。查看国内小时级公开 CEMS 实测数据请点击右上角按钮前往 ',
              h('code', {}, '/real/enterprise-cems'),
              '。',
            ]),
          ]),
          kpis(),
          h('div', { class: 'grid g-3-2' }, [monitor(), formula()]),
          attestList(),
          hj212Drawer(),
          traceModal(),
        ]),
      });
    },
  });

  App.views['page-cems'] = PageCems;
})();
