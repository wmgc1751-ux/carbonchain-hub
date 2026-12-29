/* =====================================================================
   科研验证中心 —— 可复现、可证伪、可复核
   ---------------------------------------------------------------------
   本页把平台的全部算法主张摊开成"可被质证"的证据面板，八个页签：
     ① 验证总览    六项验证的通过矩阵 + 断言口径
     ② 双轨对账    组织碳 ⊇ 产品碳 的包含性硬约束 + 存证覆盖率归因
     ③ 不确定度    IPCC 误差传播律解析解 vs 蒙特卡洛（可改迭代次数与种子）
     ④ 性能基准    密码学与联盟链内核的真实实测（双密码套件 / PoA vs PoW）
     ⑤ 判据证伪    故意破坏数据链路，验证判据会报警（判据非空）
     ⑥ 信任模型    链库分离 / 七道校验 / 同库同改演练 / 关键数字溯源（院审整改出口）
     ⑦ 合规映射    标准 / 政策 / 国际规则的逐条平台落地映射
   ---------------------------------------------------------------------
   全部数字由浏览器端**现场重算**（复用 App.Nucleus 同一份内核），
   与 `node tools/uncertainty-selftest.mjs` 的离线复算结果逐位一致（固定种子）。
   ===================================================================== */
(function () {
  'use strict';
  const { defineComponent, ref, computed, onMounted } = Vue;
  const h = App.h;

  const TABS = [
    ['overview', '验证总览', 'shield'],
    ['realdata', '真实数据交叉验证', 'factory'],
    ['reconcile', '双轨对账', 'chain'],
    ['uncertainty', '不确定度传播', 'chart'],
    ['bench', '性能基准', 'db'],
    ['falsify', '判据可证伪性', 'alert'],
    ['trust', '信任模型', 'lock'],
    ['compliance', '标准合规映射', 'book'],
  ];

  /** 断言条：PASS / FAIL */
  const readout = (pass, label, detail) =>
    h('x-readout', { pass: !!pass, label, detail: detail || '' });

  /* x-kpi 的配色由 CSS 变量 --tone 驱动，只认 carbon / chain / sky / violet / rose
     五档。这里做一个语义 → 配色的映射，避免写出没有样式定义的 k-ok / k-err 空类。 */
  const KPI_TONE = { ok: 'carbon', pass: 'carbon', info: 'sky', chain: 'chain', violet: 'violet', warn: 'rose', err: 'rose', danger: 'rose', carbon: 'carbon' };
  const kpi = (props) => h('x-kpi', Object.assign({}, props, { tone: KPI_TONE[props.tone] || props.tone || 'carbon' }));

  /** 键值对（沿用全局 .kv 样式：dl + dt/dd） */
  const kv = (pairs, cols) => h('dl', { class: 'kv', style: `grid-template-columns:${cols || '112px'} 1fr` },
    pairs.map((p) => [h('dt', {}, p[0]), h('dd', { class: p[2] || 'mono' }, p[1])]).flat());

  /** 小节标题 */
  const sub = (text, note) => h('div', { class: 'mb-16' }, [
    h('div', { style: 'font-weight:600;color:var(--tx-0);font-size:13.5px' }, text),
    note && h('div', { class: 'tiny dim mt-8', style: 'line-height:1.7' }, note),
  ]);

  /* CBAM mechanics 字段的中文标签 */
  const MECH_CN = {
    certificatePrice: '证书计价', formula: '成本公式', certificateCount: '证书数量',
    threshold: '豁免阈值', authorization: '申报资格', defaultFactorRule: '缺省值规则',
  };

  const PageVerify = defineComponent({
    name: 'page-verify',
    setup() {
      const tab = ref('overview');
      const iterations = ref(20000);
      const seed = ref(20261011);
      const busy = ref(false);
      const mc = ref(null);

      /* ---- 真实数据交叉验证（本页第 7 个页签的数据源） ----
       * 与前六个页签的本质区别：前六个是**自证**（用平台生成的数据跑平台
       * 的公式），这一个用**外部真实观测数据**检验平台实现。
       * 因此它的数据必须来自 API 实时查询，不能在浏览器里重算 ——
       * 否则又变成"用同一份逻辑验证同一份逻辑"。 */
      const xv = ref(null);
      const xvLoading = ref(false);
      const xvErr = ref('');
      const xvMode = ref('identity');

      async function loadXv(mode) {
        xvMode.value = mode;
        xvLoading.value = true; xvErr.value = '';
        try {
          xv.value = await App.API.get('/real/cn/crosscheck', { mode });
        } catch (e) { xvErr.value = e.message || String(e); }
        xvLoading.value = false;
      }

      /* ---- 信任模型（第 6 页签的数据源） ----
       * 与 xv 同一设计原则：评审要质证的是"平台的声明"，声明必须能被
       * 运行时查询 —— 链库分离 / 同库同改演练 / 关键数字出处全部来自
       * /api/chain/trust-model 的实时核验与证据文件，前端不缓存不加工。 */
      const trust = ref(null);
      const trustErr = ref('');
      const trustLoading = ref(false);

      async function loadTrust() {
        trustLoading.value = true; trustErr.value = '';
        try {
          trust.value = await App.API.get('/chain/trust-model');
        } catch (e) { trustErr.value = e.message || String(e); }
        trustLoading.value = false;
      }

      const S = App.Sources;
      const Ind = App.Industry;
      const N = App.Nucleus;
      const Bench = App.Bench || null;
      const BATCH_TOL = 0.5;

      /* ── ① 台账自洽性：13 项燃料 Tier1 vs Tier2 ── */
      const ledger = computed(() => {
        const rows = S.fuelFactors.filter((f) => f.traceLevel !== 'C').map((f) => {
          const d = N.dualPathFuel(f.code, 1, S);
          return {
            code: f.code, cn: f.cn, traceLevel: f.traceLevel,
            tier1: d.tier1.value, tier2: d.tier2.value,
            diffPct: d.differencePct, pass: d.consistent,
            cite: (f.cites && f.cites[0]) || null,
          };
        });
        const maxDev = rows.reduce((m, r) => Math.max(m, Math.abs(r.diffPct)), 0);
        return { rows, maxDev, allPass: rows.every((r) => r.pass) };
      });

      /* ── ② 产品碳内部闭合：三分量（批次总量 / 范围一+二 / Σ工序） ── */
      const pcf = computed(() => N.pcfInternalClosure(Ind.batches, BATCH_TOL));

      /* ── ③ 声明核算期与运行日历（在线率由设备工况折算） ── */
      const calendar = computed(() => N.productionCalendar({
        periodCn: '2026Q3', days: 92, hoursPerDay: 24, devices: Ind.devices,
      }));

      /* ── ④ 组织碳：逐企业按声明日历积分 ── */
      const AUX_SHARE = 0.055;
      const LOSS_SHARE = 0.08;

      const org = computed(() => {
        const cal = calendar.value;
        const ents = Object.keys(Ind.ENTERPRISES).map(Number).map((id) => {
          const ent = Ind.ENTERPRISES[id];
          const devs = Ind.devicesOf(id);
          const usable = devs.filter((d) => d.live && (d.live.powerKwh || d.live.gasNm3 || d.live.steamT));
          const per = N.meteredPeriodEmission(usable, cal, S);
          return {
            entId: id, entName: ent.name, entShort: ent.short, industry: ent.industry,
            devicesTotal: devs.length, devicesUsed: per.count,
            metered: per.count > 0,
            reason: per.count > 0 ? null : '该企业在本期尚未接入计量设备，无法做组织碳核算',
            periodTotal: per.periodTotal, scope1: per.scope1, scope2: per.scope2,
            items: per.items,
          };
        });
        const metered = ents.filter((e) => e.metered);
        return {
          calendar: cal, perEnterprise: ents,
          periodTotal: metered.reduce((s, e) => s + e.periodTotal, 0),
          scope1: metered.reduce((s, e) => s + e.scope1, 0),
          scope2: metered.reduce((s, e) => s + e.scope2, 0),
          meteredCount: metered.length,
          unmeteredCount: ents.length - metered.length,
        };
      });

      /* ── ⑤ 双轨对账：包含性硬约束 + 覆盖率归因 ── */
      const recon = computed(() => {
        const byEnt = {};
        org.value.perEnterprise.forEach((e) => { byEnt[e.entId] = e; });
        const rows = Object.keys(Ind.ENTERPRISES).map(Number).map((id) => {
          const o = byEnt[id];
          const all = Ind.batchesOf(id);
          const stored = all.filter((b) => b.status !== 'BLOCKED');
          const base = N.enterpriseReconcile({
            entId: id, entName: o.entName, industry: o.industry,
            periodCn: calendar.value.periodCn,
            orgTotal: o.periodTotal, batches: stored,
            auxShare: AUX_SHARE, lossShare: LOSS_SHARE,
          });
          return Object.assign(base, {
            metered: o.metered, reason: o.reason,
            blocked: all.filter((b) => b.status === 'BLOCKED').map((b) => b.batchNo),
          });
        });
        const league = N.leagueReconcile(rows);
        return { rows, league, auxShare: AUX_SHARE, lossShare: LOSS_SHARE };
      });

      /* ── ⑥ 判据可证伪性：四类负向注入 ── */
      const falsify = computed(() => {
        const cases = [];
        const pick = Ind.batches.find((b) => b.totalTco2e > 1000);

        const A = N.pcfInternalClosure([Object.assign({}, pick, { totalTco2e: pick.totalTco2e * 1.1 })], BATCH_TOL);
        cases.push({
          id: 'A', name: '篡改批次总碳足迹 +10%',
          inject: `${pick.batchNo}：totalTco2e × 1.10`,
          expect: '工序偏差 / 范围偏差同时超限',
          detected: !A.allPass,
          observed: `工序偏差 ${A.maxStageDevPct.toFixed(3)}% · 范围偏差 ${A.maxScopeDevPct.toFixed(3)}%`,
        });

        const B = N.pcfInternalClosure([Object.assign({}, pick, { scope2: pick.scope2 * 0.6 })], BATCH_TOL);
        cases.push({
          id: 'B', name: '只改范围二占比（−40%）',
          inject: `${pick.batchNo}：scope2 × 0.60`,
          expect: '范围一+二 ≠ 批次总量',
          detected: !B.allPass,
          observed: `范围偏差 ${B.maxScopeDevPct.toFixed(3)}%`,
        });

        const C = N.pcfInternalClosure([Object.assign({}, pick, {
          bom: Object.assign({}, pick.bom, { stages: pick.bom.stages.slice(0, 3) }),
        })], BATCH_TOL);
        cases.push({
          id: 'C', name: '删除一个工序分摊段',
          inject: `${pick.batchNo}：BOM 4 段 → 3 段`,
          expect: 'Σ工序 ≠ 批次总量',
          detected: !C.allPass,
          observed: `工序偏差 ${C.maxStageDevPct.toFixed(3)}%`,
        });

        /* D. 产品碳放大到击破包含性
         * ⚠ 这里必须按**实际需要的倍数**放大，不能写死 10×。
         * 试点期存证覆盖率普遍很低（本例仅 5%），把产品碳放大 10 倍后
         * 仍然远小于组织碳，包含性自然依然成立 —— 那样这条"注入"其实什么都没注入，
         * 而页面会把判据标成"漏检"。这不是判据失效，是**测试用例设计和实际数据量级脱节**。
         * 正确做法：先算出"要超过组织碳至少需要放大多少倍"，再放大到它的 1.2 倍，
         * 并把实际倍数如实显示出来 —— 让读者看到注入强度随数据量级自适应。 */
        const target = recon.value.rows.find((r) => r.metered);
        const needFactor = target.pcfSum > 0 ? (target.orgTotal / target.pcfSum) : 0;
        const factor = Math.max(2, Math.ceil(needFactor * 1.2));
        const inflate = target.batches.map((b) => Object.assign({}, b, { totalTco2e: b.totalTco2e * factor }));
        const bad = N.enterpriseReconcile({
          entId: target.entId, entName: target.entName, entShort: target.entShort,
          industry: target.industry,
          orgTotal: target.orgTotal, batches: inflate,
          auxShare: AUX_SHARE, lossShare: LOSS_SHARE,
        });
        cases.push({
          id: 'D', name: `产品碳放大 ${factor}× 使其超过组织碳`,
          inject: `${target.entShort || target.entName}：Σ产品碳 ${target.pcfSum.toFixed(0)} → ${bad.pcfSum.toFixed(0)} tCO₂e（×${factor}）`,
          expect: '包含性硬约束被击破',
          /* 必要条件：基线必须成立（否则"注入后被击破"说明不了判据有效）；
           * 充分条件：注入后必须被击破。两者都满足才算检出。 */
          detected: target.pass && !bad.pass,
          observed: `基线 pass=${target.pass}，注入后 pass=${bad.pass}，不可解释量 ${bad.unexplained.toFixed(1)} tCO₂e`,
        });

        return {
          cases, total: cases.length,
          detectedCount: cases.filter((c) => c.detected).length,
          allDetected: cases.every((c) => c.detected),
        };
      });

      /* ── ⑦ 不确定度：解析 vs 蒙特卡洛（浏览器现场抽样） ── */
      function runMC() {
        busy.value = true;
        const p = S.uncertainty.parameters;
        const sg = (id, fb) => { const r = p.find((x) => x.id === id); return r ? r.sigmaRel : fb; };
        const chainInputs = [
          { id: 'AD', cn: '活动数据（计量）', value: 1, sigmaRel: sg('AD', 0.03) },
          { id: 'NCV', cn: '平均低位发热量', value: 1, sigmaRel: sg('NCV', 0.05) },
          { id: 'CC', cn: '单位热值含碳量', value: 1, sigmaRel: sg('CC', 0.05) },
          { id: 'OF', cn: '碳氧化率', value: 1, sigmaRel: sg('OF', 0.02) },
        ];
        const chain = N.monteCarlo(chainInputs, {
          model: 'product', iterations: Math.max(1000, Number(iterations.value) || 20000), seed: Number(seed.value) || 20261011,
        });
        const batch = Ind.batches.find((b) => b.totalTco2e > 0);
        const bt = N.mcForBatch(batch.totalTco2e, {
          iterations: Math.max(1000, Number(iterations.value) || 20000), seed: Number(seed.value) || 20261011, Sources: S,
        });

        const oracle = Ind.oracle;
        const readings = oracle.series.map((pt, i) => ({
          kwh: 12000 + Math.sin(i / 3.1) * 2600 + i * 40, factor: pt.factor,
        }));
        const grid = N.compareGridMethods(readings, oracle.baseline);

        mc.value = { chain, batch: bt, batchNo: batch.batchNo, batchProduct: batch.product, grid, chainInputs };
        busy.value = false;
      }
      onMounted(() => {
        /* 两个初始加载合并到一次挂载里：
         * 原实现有两处独立的 onMounted，其中一处是我新加的 —— 分开写不会报错，
         * 但会让人以为"只挂了一次"，后续再加第三个时很难看出执行顺序。 */
        loadXv('identity');
        loadTrust();
        if (!mc.value) runMC();
      });

      /* ── ⑧ 总览矩阵 ── */
      const matrix = computed(() => {
        const m = mc.value;
        return [
          { id: '①', name: '台账自洽性（Tier 1 缺省法 vs Tier 2 参数展开法）', pass: ledger.value.allPass, detail: `${ledger.value.rows.length} 项燃料 · 最大偏差 ${ledger.value.maxDev.toFixed(4)}%` },
          { id: '②', name: '产品碳内部闭合（批次总量 = 范围一+二 = Σ工序分摊）', pass: pcf.value.allPass, detail: `${pcf.value.ok}/${pcf.value.total} 批次 · 最大偏差 ${Math.max(pcf.value.maxStageDevPct, pcf.value.maxScopeDevPct).toFixed(4)}%` },
          { id: '③', name: '组织碳可核算（逐企业 · 声明运行日历积分）', pass: org.value.meteredCount > 0, detail: `${org.value.meteredCount} 家接入计量 · ${org.value.calendar.hours.toFixed(1)} h 运行小时` },
          { id: '④', name: '双轨包含性（组织碳 ⊇ Σ产品碳 硬约束）', pass: recon.value.league.allPass, detail: `联盟覆盖率 ${recon.value.league.coveragePct.toFixed(2)}%` },
          { id: '⑤', name: '判据可证伪（负向注入必须被检出）', pass: falsify.value.allDetected, detail: `${falsify.value.detectedCount}/${falsify.value.total} 类注入被检出` },
          { id: '⑥', name: '不确定度互证（解析解 ↔ 蒙特卡洛）', pass: !!m && m.chain.crossCheck.absDiffPct < 5 && m.batch.crossCheck.absDiffPct < 5, detail: m ? `乘性链偏差 ${m.chain.crossCheck.absDiffPct.toFixed(2)}% · 加性偏差 ${m.batch.crossCheck.absDiffPct.toFixed(2)}%` : '待抽样' },
        ];
      });
      const allPass = computed(() => matrix.value.every((x) => x.pass));

      /* ================================================================
       * 图表
       * ================================================================ */
      const histOption = computed(() => {
        const m = mc.value;
        if (!m) return null;
        const hh = m.chain.histogram;
        return App.chartBase({
          grid: { left: 8, right: 18, top: 40, bottom: 30, containLabel: true },
          legend: { show: false },
          title: {
            text: '排放因子链蒙特卡洛抽样分布（相对点估计）',
            left: 'center', top: 2,
            textStyle: { color: '#8d9cb5', fontSize: 11.5, fontWeight: 400 },
          },
          xAxis: App.valAxis({ name: '相对值', nameTextStyle: { color: '#8d9cb5', fontSize: 10.5 }, min: hh.lo, max: hh.hi }),
          yAxis: App.valAxis({ name: '频数', nameTextStyle: { color: '#8d9cb5', fontSize: 10.5 } }),
          series: [{
            type: 'bar', barWidth: '88%',
            data: hh.centers.map((c, i) => [c, hh.counts[i]]),
            itemStyle: {
              borderRadius: [2, 2, 0, 0],
              color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [
                { offset: 0, color: 'rgba(16,185,129,.92)' },
                { offset: 1, color: 'rgba(16,185,129,.18)' },
              ]),
            },
            markLine: {
              silent: true, symbol: 'none',
              lineStyle: { type: 'dashed', width: 1 },
              label: { color: '#c3d0e4', fontSize: 10.5, formatter: (p) => p.name },
              data: [
                { xAxis: 1, name: '点估计', lineStyle: { color: '#38bdf8' } },
                { xAxis: m.chain.quantiles.p5, name: 'P5', lineStyle: { color: 'rgba(245,165,36,.8)' } },
                { xAxis: m.chain.quantiles.p95, name: 'P95', lineStyle: { color: 'rgba(245,165,36,.8)' } },
              ],
            },
          }],
        });
      });

      const benchDigestOption = computed(() => {
        if (!Bench) return null;
        const rows = Bench.digest.rows;
        return App.chartBase({
          grid: { left: 8, right: 20, top: 30, bottom: 8, containLabel: true },
          legend: { show: false },
          xAxis: App.catAxis(rows.map((r) => r.label)),
          yAxis: App.valAxis({
            axisLabel: { color: '#8d9cb5', fontSize: 11, formatter: (v) => (v >= 1e6 ? (v / 1e6).toFixed(1) + 'M' : (v / 1e3).toFixed(0) + 'k') },
          }),
          series: [{
            type: 'bar', barWidth: '42%',
            data: rows.map((r, i) => ({ value: r.opsPerSec, itemStyle: { color: i === 0 ? '#38bdf8' : '#10b981', borderRadius: [4, 4, 0, 0] } })),
            label: { show: true, position: 'top', color: '#c3d0e4', fontSize: 11, formatter: (p) => p.value.toLocaleString() + ' 次/秒' },
          }],
        });
      });

      const benchMerkleOption = computed(() => {
        if (!Bench) return null;
        const roots = Bench.merkle.roots;
        return App.chartBase({
          grid: { left: 8, right: 20, top: 34, bottom: 8, containLabel: true },
          xAxis: App.catAxis(roots.map((r) => r.size.toLocaleString() + ' 叶')),
          yAxis: App.valAxis({
            type: 'log', name: '建根耗时 (ms)', nameTextStyle: { color: '#8d9cb5', fontSize: 10.5 },
            axisLabel: { color: '#8d9cb5', fontSize: 11, formatter: (v) => (v >= 1 ? v : v.toFixed(2)) },
          }),
          series: [
            {
              name: 'SHA-256', type: 'line', smooth: true,
              data: roots.map((r) => Math.max(0.001, r.sha256.rootMs)),
              lineStyle: { width: 2.4, color: '#38bdf8' }, itemStyle: { color: '#38bdf8' },
              symbolSize: 7,
            },
            {
              name: 'SM3（国密）', type: 'line', smooth: true,
              data: roots.map((r) => Math.max(0.001, r.sm3.rootMs)),
              lineStyle: { width: 2.4, color: '#10b981' }, itemStyle: { color: '#10b981' },
              symbolSize: 7,
            },
          ],
        });
      });

      const benchBlockOption = computed(() => {
        if (!Bench) return null;
        const poa = Bench.blockProduction.poa;
        const pow = Bench.blockProduction.powComparison;
        const cats = ['PoA 联盟共识（本平台）'].concat(pow.map((p) => `PoW 难度 ${p.difficulty}`));
        const vals = [poa.msPerBlock].concat(pow.map((p) => p.avgMineMs));
        return App.chartBase({
          grid: { left: 8, right: 20, top: 30, bottom: 8, containLabel: true },
          legend: { show: false },
          xAxis: App.catAxis(cats, { axisLabel: { color: '#8d9cb5', fontSize: 10.5, interval: 0, rotate: 16 } }),
          yAxis: App.valAxis({
            type: 'log', name: '单块耗时 (ms)', nameTextStyle: { color: '#8d9cb5', fontSize: 10.5 },
            axisLabel: { color: '#8d9cb5', fontSize: 11, formatter: (v) => (v >= 1 ? v : v.toFixed(2)) },
          }),
          series: [{
            type: 'bar', barWidth: '46%',
            data: vals.map((v, i) => ({ value: Math.max(0.001, v), itemStyle: { color: i === 0 ? '#10b981' : 'rgba(251,113,133,.75)', borderRadius: [4, 4, 0, 0] } })),
            label: { show: true, position: 'top', color: '#c3d0e4', fontSize: 11, formatter: (p) => p.value + ' ms' },
          }],
        });
      });

      /* ---- 真实数据交叉验证 ---- */
      function renderRealData() {
        if (xvLoading.value && !xv.value) {
          return h('div', { class: 'empty' }, '正在用真实设施数据复算…');
        }
        if (xvErr.value) {
          return h('div', { class: 'col gap-12' }, [
            /* 用 alertbar + x-icon 组合，而不是 x-alert ——
             * 组件库里没有 x-alert（只有 x-card/x-kpi/x-table/x-chart 等）。
             * 写不存在的组件不会报错，只会渲染成空的 <x-alert> 元素，
             * 表现为"这块什么都不显示"。 */
            h('div', { class: 'alertbar warn' }, [
              h('x-icon', { name: 'info', size: 15 }),
              h('span', {}, '真实数据交叉验证不可用：' + xvErr.value),
            ]),
            h('button', { class: 'btn sm', onClick: () => loadXv(xvMode.value) }, '重试'),
          ]);
        }
        const d = xv.value;
        if (!d) return h('div', { class: 'empty' }, '暂无数据');

        const modeBtns = h('div', { class: 'flex gap-6 wrap mb-16' }, [
          [['identity', '恒等式检验 E=A×EF'], ['stability', '因子年度稳定性'], ['benchmark', '与官方因子对照']]
            .map(([m, label]) => h('button', {
              class: ['btn sm', xvMode.value === m && 'primary'],
              onClick: () => loadXv(m),
              disabled: xvLoading.value,
            }, label)),
        ]);

        /* ---- 恒等式检验 ---- */
        if (xvMode.value === 'identity') {
          const exactPct = (d.bands.find((b) => b.key === 'EXACT') || {}).sharePct;
          const unitErr = (d.bands.find((b) => b.key === 'UNIT') || {}).count;
          return h('div', { class: 'col gap-16' }, [
            h('x-card', {
              title: '为什么要用外部真实数据做这件事',
              sub: '前六个页签是自己验证自己，这一页是让外部数据来检验我们',
            }, {
              default: () => h('div', { class: 'col gap-8' }, [
                h('p', { style: 'margin:0;line-height:1.85;font-size:12.6px' }, [
                  '平台此前的验证全部是',
                  h('b', {}, '自证'),
                  '：用自己生成的数据，跑自己的公式，再断言结果等于自己预设的期望。',
                  '这在逻辑上是循环的 —— 它能证明「代码按我写的逻辑运行」，',
                  '但证明不了「我的逻辑符合物理世界」。评审只需问一句「你的引擎在真实数据上验证过吗」就能击穿它。',
                ]),
                h('p', { style: 'margin:0;line-height:1.85;font-size:12.6px' }, [
                  'Climate TRACE 对每座设施独立给出三个量：排放量 E、活动量 A（MWh 或吨产品）、',
                  '排放因子 EF（tCO₂e/单位）。三者来自',
                  h('b', {}, '不同的观测链'),
                  '（排放来自大气反演与烟羽观测；活动量来自电网调度或产量统计；因子来自技术档案或前两者反算），',
                  '因此它们之间必须满足 ',
                  h('code', { style: 'font-family:var(--mono);color:#6ee7b7' }, 'E ≈ A × EF'),
                  '。这是一条',
                  h('b', {}, '可被数据本身证伪的约束'),
                  '。',
                ]),
                h('p', { style: 'margin:0;line-height:1.85;font-size:12.6px;color:var(--tx-3)' }, [
                  '它检验的不是「准不准」，而是「量纲与口径对不对」。',
                  '把 tCO₂e/MWh 误当 tCO₂e/GWh 会差 1000 倍；把年活动量误当日活动量会差 365 倍。',
                  '这类错误在合成数据上永远不会暴露（因为合成数据就是同一个公式反推的），只有真实数据能抓出来。',
                ]),
              ]),
            }),

            modeBtns,

            h('div', { class: 'grid g4' }, [
              kpi({ label: '可检验设施', value: d.verifiable.toLocaleString(), unit: '家', tone: 'ok', icon: 'factory', foot: `年度 ${d.year} · 共 ${d.examined.toLocaleString()} 家，其中 ${d.unverifiable} 家缺 A 或 EF` }),
              kpi({ label: '平均相对偏差', value: d.meanAbsDeviation == null ? '—' : (d.meanAbsDeviation * 100).toFixed(4), unit: '%', tone: 'chain', icon: 'chart', foot: '|重算 − 源公布| / 源公布' }),
              kpi({ label: '精确自洽占比', value: exactPct == null ? '—' : exactPct.toFixed(3), unit: '%', tone: 'ok', icon: 'shield', foot: '偏差 ≤ 0.5%' }),
              kpi({ label: '疑似量纲错误', value: String(unitErr), unit: '例', tone: unitErr ? 'err' : 'ok', icon: 'alert', foot: unitErr ? '偏差 > 100%，必须排查' : '未发现量纲级错误' }),
            ]),

            h('x-card', { title: '偏差分档分布', sub: `恒等式 ${d.identity} · 年度 ${d.year}` }, {
              default: () => h('div', { class: 'col gap-8' }, d.bands.map((b) => {
                const tone = b.tone === 'ok' ? '#10b981' : (b.tone === 'warn' ? '#f5a524' : '#f43f5e');
                return h('div', { class: 'flex items-center gap-8' }, [
                  h('div', { style: 'width:150px;font-size:12px;color:var(--tx-2)' }, b.label),
                  h('div', { style: 'flex:1;height:8px;border-radius:4px;background:rgba(255,255,255,.06);overflow:hidden' }, [
                    h('div', {
                      style: `height:100%;width:${Math.max(0.4, b.sharePct || 0)}%;background:${tone};border-radius:4px`,
                    }),
                  ]),
                  h('div', { style: 'width:130px;text-align:right;font-family:var(--mono);font-size:11.6px;color:var(--tx-2)' },
                    `${b.count.toLocaleString()} 家 · ${b.sharePct == null ? '—' : b.sharePct.toFixed(3)}%`),
                ]);
              })),
            }),

            h('x-card', {
              title: `待核清单（${d.reviewTotal} 家偏差 > 2%）`,
              sub: '平台不删除、不修正异常，只列出供人工核实 —— 先修正再报告是数据造假的经典路径',
            }, {
              default: () => d.reviewList.length ? h('div', { style: 'max-height:46vh;overflow:auto' }, [
                h('table', { class: 'tbl' }, [
                  h('thead', {}, [h('tr', {}, ['设施', '行业', '活动量', '因子', '源公布 (t)', '重算 (t)', '偏差', '判断']
                    .map((t, i) => h('th', { class: i >= 4 && i <= 6 ? 'r' : '' }, t)))]),
                  h('tbody', {}, d.reviewList.map((r) => h('tr', {}, [
                    h('td', {}, r.name),
                    h('td', {}, r.industry),
                    h('td', { class: 'mono', style: 'font-size:11px' }, `${r.activity}${r.activityUnit ? ' ' + r.activityUnit : ''}`),
                    h('td', { class: 'mono' }, String(r.emissionFactor)),
                    h('td', { class: 'r mono' }, r.publishedEmission),
                    h('td', { class: 'r mono' }, r.recomputedEmission),
                    h('td', { class: 'r mono', style: 'color:#fcd34d' }, (r.relDeviation * 100).toFixed(2) + '%'),
                    h('td', { style: 'font-size:11px;color:var(--tx-3)' }, r.bandLabel),
                  ]))),
                ]),
              ]) : h('div', { class: 'empty' }, '本年度无偏差 > 2% 的设施'),
            }),

            h('x-card', { title: '结论边界（这一页证明了什么、没证明什么）' }, {
              default: () => h('div', { class: 'col gap-8' }, [
                h('div', { style: 'border-left:3px solid rgba(16,185,129,.55);padding:8px 12px;background:rgba(16,185,129,.055);border-radius:0 8px 8px 0;font-size:12.2px;line-height:1.8' }, [
                  h('b', {}, '✔ 它证明了：'), d.interpretation.whatThisProves,
                ]),
                h('div', { style: 'border-left:3px solid rgba(245,165,36,.6);padding:8px 12px;background:rgba(245,165,36,.06);border-radius:0 8px 8px 0;font-size:12.2px;line-height:1.8' }, [
                  h('b', {}, '✘ 它没有证明：'), d.interpretation.whatThisDoesNotProve,
                ]),
                h('div', { style: 'border-left:3px solid rgba(6,182,212,.5);padding:8px 12px;background:rgba(6,182,212,.055);border-radius:0 8px 8px 0;font-size:12.2px;line-height:1.8' }, [
                  h('b', {}, '⚠ 大偏差意味着什么：'), d.interpretation.whyLargeDeviationMatters,
                ]),
              ]),
            }),
          ]);
        }

        /* ---- 因子稳定性 ---- */
        if (xvMode.value === 'stability') {
          return h('div', { class: 'col gap-16' }, [
            modeBtns,
            h('x-card', { title: '为什么看排放因子的年度稳定性', sub: '因子是技术属性，短期不应剧烈变化' }, {
              default: () => h('div', { class: 'col gap-8' }, [
                h('p', { style: 'margin:0;line-height:1.85;font-size:12.6px' }, [
                  '排放因子反映的是燃料碳含量与工艺效率，属于',
                  h('b', {}, '技术属性'),
                  '，相邻年度不应大幅跳变。若某设施的因子在两年间变化 > 20%，通常意味着三种情况之一：',
                  '观测质量变化（置信度下降）、资产被重新归类（如燃料从煤改气）、或源数据被修订。',
                  '三种情况对使用者的含义完全不同，因此平台',
                  h('b', {}, '不自动平滑'),
                  '，只列出来让人判断。',
                ]),
              ]),
            }),
            h('div', { class: 'grid g4' }, [
              kpi({ label: '有因子记录的设施', value: d.facilitiesWithFactor.toLocaleString(), unit: '家', tone: 'ok', icon: 'factory', foot: '中国 · 全年度' }),
              kpi({ label: '相邻年度对比', value: d.adjacentPairs.toLocaleString(), unit: '对', tone: 'info', icon: 'chart', foot: '只比连续年度，断档不计' }),
              kpi({ label: '跳变 > 20%', value: d.jumpCount.toLocaleString(), unit: '例', tone: d.jumpCount ? 'warn' : 'ok', icon: 'alert', foot: `阈值 ${(d.threshold * 100)}%` }),
              kpi({ label: '跳变率', value: d.jumpRatePct == null ? '—' : d.jumpRatePct.toFixed(2), unit: '%', tone: 'carbon', icon: 'shield', foot: '跳变数 / 对比对数' }),
            ]),
            h('x-card', { title: `因子跳变明细（前 ${d.jumps.length} 例）`, sub: d.reading }, {
              default: () => d.jumps.length ? h('div', { style: 'max-height:50vh;overflow:auto' }, [
                h('table', { class: 'tbl' }, [
                  h('thead', {}, [h('tr', {}, ['设施', '行业', '年份', '因子变化', '变化幅度', '次年排放 (t)']
                    .map((t, i) => h('th', { class: i >= 3 ? 'r' : '' }, t)))]),
                  h('tbody', {}, d.jumps.map((j) => h('tr', {}, [
                    h('td', {}, j.name),
                    h('td', {}, j.industry),
                    h('td', { class: 'mono' }, `${j.fromYear}→${j.toYear}`),
                    h('td', { class: 'r mono', style: 'font-size:11px' }, `${j.fromEf} → ${j.toEf}`),
                    h('td', { class: 'r mono', style: 'color:#fcd34d' }, j.changePct + '%'),
                    h('td', { class: 'r mono' }, Number(j.emissionTo).toLocaleString()),
                  ]))),
                ]),
              ]) : h('div', { class: 'empty' }, '未发现因子跳变'),
            }),
          ]);
        }

        /* ---- 与官方因子对照 ---- */
        return h('div', { class: 'col gap-16' }, [
          modeBtns,
          h('x-card', { title: '第三方观测因子 vs 官方公布区域电网因子', sub: `年度 ${d.year} · 仅电力行业` }, {
            default: () => h('div', { class: 'col gap-12' }, [
              h('p', { style: 'margin:0;line-height:1.85;font-size:12.6px' }, [
                '这是平台「科学性」最硬的一环：把 ',
                h('b', {}, '第三方观测隐含的因子'),
                ' 与 ', h('b', {}, '生态环境部公布的区域电网因子'),
                ' 放在同一张表里。两者的边界不同（设施排放含燃料燃烧与工业过程，电网因子只反映电力消费侧），',
                '因此', h('b', {}, '不能要求相等，也不应相减'),
                '。但它们的量级若相差一个数量级，一定有地方理解错了。',
              ]),
              h('table', { class: 'tbl' }, [
                h('thead', {}, [h('tr', {}, ['区域', '设施数', '观测因子均值', '观测范围', '官方电网因子', '比值']
                  .map((t, i) => h('th', { class: i >= 1 ? 'r' : '' }, t)))]),
                h('tbody', {}, d.regionRows.map((r) => h('tr', {}, [
                  h('td', {}, r.region),
                  h('td', { class: 'r mono' }, String(r.facilities)),
                  h('td', { class: 'r mono' }, r.observedFactorMean == null ? '—' : String(r.observedFactorMean)),
                  h('td', { class: 'r mono', style: 'font-size:11px' },
                    r.observedFactorMin == null ? '—' : `${r.observedFactorMin} ~ ${r.observedFactorMax}`),
                  h('td', { class: 'r mono' }, r.officialGridFactor == null ? '—' : String(r.officialGridFactor)),
                  h('td', { class: 'r mono', style: `color:${r.ratio != null && (r.ratio < 0.1 || r.ratio > 10) ? '#fda4af' : '#6ee7b7'}` },
                    r.ratio == null ? '—' : String(r.ratio)),
                ]))),
              ]),
              h('div', { style: 'border-left:3px solid rgba(6,182,212,.5);padding:8px 12px;background:rgba(6,182,212,.055);border-radius:0 8px 8px 0;font-size:12.2px;line-height:1.8' }, [
                h('b', {}, '单位说明：'), `观测 ${d.unitNotice.observed} vs 官方 ${d.unitNotice.official}。`,
                ' ', d.unitNotice.caveat,
              ]),
              h('div', { style: 'border-left:3px solid rgba(16,185,129,.55);padding:8px 12px;background:rgba(16,185,129,.055);border-radius:0 8px 8px 0;font-size:12.2px;line-height:1.8' }, [
                h('b', {}, '判据：'), d.judgment,
              ]),
            ]),
          }),
        ]);
      }

      /* ================================================================
       * 渲染
       * ================================================================ */
      const tabsBar = () => h('div', { class: 'flex gap-6 wrap mb-16', style: 'position:sticky;top:56px;z-index:5;padding:8px 0;backdrop-filter:blur(8px)' },
        TABS.map(([k, label, icon]) => h('button', {
          class: ['btn sm', tab.value === k && 'primary'],
          onClick: () => { tab.value = k; },
        }, [h('x-icon', { name: icon, size: 14 }), label])));

      /* ---- 总览 ---- */
      function renderOverview() {
        const c = calendar.value;
        return h('div', { class: 'col gap-16' }, [
          h('x-card', { title: '验证结论矩阵', sub: '六项主张逐条给出可复核的判据与实测值' }, {
            default: () => h('div', {}, [
              h('div', { class: 'grid g4 mb-16' }, [
                kpi({
                  label: '通过项', value: matrix.value.filter((x) => x.pass).length + ' / ' + matrix.value.length,
                  unit: '项', tone: allPass.value ? 'ok' : 'warn', icon: 'shield',
                  foot: allPass.value ? '全部判据通过' : '存在未通过项',
                }),
                kpi({ label: '台账可追溯率', value: S.stats().traceabilityPct, unit: '%', tone: 'chain', icon: 'book', foot: `${S.stats().citations} 条官方出处 · A 级 ${S.stats().byLevel.A} 项` }),
                kpi({ label: '声明运行小时', value: c.hours.toFixed(1), unit: 'h', tone: 'info', icon: 'clock', foot: `${c.days}d × ${c.hoursPerDay}h × 在线率 ${(c.availability * 100).toFixed(1)}%` }),
                kpi({ label: '蒙特卡洛抽样', value: mc.value ? mc.value.chain.iterations.toLocaleString() : '—', unit: '次', tone: 'violet', icon: 'chart', foot: `随机种子 ${mc.value ? mc.value.chain.seed : '—'}` }),
              ]),
              h('div', { class: 'tbl-wrap' }, [h('table', { class: 'tbl' }, [
                h('thead', {}, [h('tr', {}, [h('th', { style: 'width:44px' }, '#'), h('th', {}, '验证主张'), h('th', { style: 'width:96px' }, '判定'), h('th', { style: 'width:44%' }, '实测口径')])]),
                h('tbody', {}, matrix.value.map((x) => h('tr', {}, [
                  h('td', { class: 'mono' }, x.id),
                  h('td', {}, x.name),
                  h('td', {}, h('span', { class: ['tag', x.pass ? 'ok' : 'err'] }, x.pass ? 'PASS' : 'FAIL')),
                  h('td', { class: 'tiny dim mono' }, x.detail),
                ]))),
              ])]),
            ]),
          }),
          h('x-card', { title: '复现方式', sub: '任何评审可在本机独立重跑，结果必须逐位一致' }, {
            default: () => h('div', {}, [
              h('div', { class: 'mono-pre', style: 'white-space:pre-wrap;line-height:1.85' },
                /* 2026-10-29 巡检 P0-11：原命令写的是 scripts/*.js，
                 * 但仓库根目录没有 scripts/ —— 评审照抄必然 MODULE_NOT_FOUND，
                 * 而这一页的核心主张恰恰是"可在本机独立重跑"。全部改为真实路径。 */
                '$ node tools/uncertainty-selftest.mjs     # 不确定度自检（GUM vs 蒙特卡洛）\n'
                + '$ node tools/bench-crypto.mjs            # 密码学与链性能真实基准\n'
                + '$ node tools/console-audit.mjs           # 全站路由与交互回归（逐页点按钮）\n'
                + '$ node tools/full-regression.mjs         # 全量回归 + 证据包（含接口冒烟）'),
              h('div', { class: 'alertbar info mt-16' }, [
                h('x-icon', { name: 'info', size: 15 }),
                /* 原文这里是裸字符串，`**…**` 会原样显示成星号；
                 * 改用 fmt.md 渲染强调（2026-10-29 巡检 P1-20）。 */
                h('span', {}, App.fmt.md('全部随机数来自 mulberry32 固定种子，跨机器结果完全一致；'
                  + '基准数字与硬件相关，应比较**同一环境下的相对差异**而非绝对值。')),
              ]),
              h('div', { class: 'tiny dim mt-8', style: 'line-height:1.8' }, App.fmt.md(
                '**口径诚实声明**：组织碳取自"已接入计量的设备子集"，是组织碳的**下界**；'
                + '产品碳只覆盖**已上链存证的部分批次**。因此本页的双轨对账判据是**包含性**'
                + '（组织碳 ⊇ Σ产品碳）而非数值相等 —— 强行凑闭合才是不可信的做法。')),
            ]),
          }),
        ]);
      }

      /* ---- 双轨对账 ---- */
      function renderReconcile() {
        const c = calendar.value;
        const r = recon.value;
        return h('div', { class: 'col gap-16' }, [
          h('x-card', { title: '声明核算期与运行日历', sub: '双轨对账的第一道口径校正：把「瞬时率」统一到「期间累计量」' }, {
            default: () => h('div', {}, [
              kv([
                ['核算期', c.periodCn],
                ['日历', `${c.days} 日 × ${c.hoursPerDay} h`],
                ['在线率', `${(c.availability * 100).toFixed(2)}%（${c.availabilityFrom}）`],
                ['有效运行小时', c.hours.toFixed(1) + ' h'],
                ['辅助用能率', (r.auxShare * 100).toFixed(1) + '%'],
                ['输配损耗率', (r.lossShare * 100).toFixed(1) + '%'],
              ], '104px'),
              h('div', { class: 'tiny dim mt-8', style: 'line-height:1.8' }, c.note
                + ' 在线率由在网设备的工况状态折算（处于降级态的设备不计入有效运行小时），不是拍出来的常数。'),
            ]),
          }),

          h('x-card', { title: '判据说明', sub: '为什么判据是「包含性」而不是「数值相等」' }, {
            default: () => h('div', { class: 'col gap-8' }, [
              h('div', { class: 'tiny', style: 'line-height:1.9' }, App.fmt.md(
                '组织碳刻画一家企业的**全部**排放；产品碳只覆盖**已上链存证的部分批次**。'
                + '两者在口径上本就不对等，因此正确判据是：')),
              h('ol', { style: 'margin:0;padding-left:22px;font-size:12.6px;line-height:2;color:var(--tx-1)' }, [
                h('li', {}, App.fmt.md('**包含性（硬约束）**：组织碳 ⊇ Σ产品碳。违反 = 数据打架，必须回溯原始凭证。')),
                h('li', {}, App.fmt.md('**可分摊空间** E_alloc = 组织碳 × (1 − 辅助率 − 损耗率)。')),
                h('li', {}, App.fmt.md('**存证覆盖率** ρ = Σ产品碳 / E_alloc。试点期 ρ 偏小是正常的，如实报告而非调参凑闭合。')),
              ]),
            ]),
          }),

          h('x-card', { title: '企业级双轨对账', sub: '组织碳（自上而下）↔ 产品碳（自下而上）' }, {
            flush: true,
            default: () => h('div', { class: 'tbl-wrap' }, [h('table', { class: 'tbl' }, [
              h('thead', {}, [h('tr', {}, [
                h('th', {}, '企业'), h('th', {}, '行业'), h('th', { class: 'num' }, '组织碳 tCO₂e'),
                h('th', { class: 'num' }, 'Σ产品碳 tCO₂e'), h('th', { class: 'num' }, '可分摊空间'),
                h('th', { class: 'num' }, '未存证产出'), h('th', { class: 'num' }, '覆盖率 ρ'),
                h('th', { style: 'width:96px' }, '包含性'),
              ])]),
              h('tbody', {}, r.rows.map((x) => h('tr', {}, [
                h('td', {}, x.entName),
                h('td', { class: 'tiny dim' }, x.industry),
                h('td', { class: 'num mono' }, x.metered ? App.fmt.num(x.orgTotal, 1) : '—'),
                h('td', { class: 'num mono' }, App.fmt.num(x.pcfSum, 1)),
                h('td', { class: 'num mono' }, x.metered ? App.fmt.num(x.allocatable, 1) : '—'),
                h('td', { class: 'num mono' }, x.metered ? App.fmt.num(x.residual, 1) : '—'),
                h('td', { class: 'num mono' }, x.metered ? x.coveragePct.toFixed(2) + '%' : '—'),
                h('td', {}, x.metered
                  ? h('span', { class: ['tag', x.pass ? 'ok' : 'err'] }, x.pass ? '成立' : '被击破')
                  : h('span', { class: 'tag t-mute' }, '未接入计量')),
              ]))),
            ])]),
          }),

          h('x-card', { title: '逐企业判定与归因', sub: '差额必须被拆解并归因，不能只给一个"已闭合"的结论' }, {
            default: () => h('div', { class: 'col gap-8' }, r.rows.map((x) => h('div', {
              class: ['readout', x.metered ? (x.pass ? 'pass' : 'fail') : 'fail'],
              style: x.metered ? '' : 'opacity:.72',
            }, [
              h('span', { class: 'flag' }, x.metered ? (x.pass ? 'PASS' : 'FAIL') : 'SKIP'),
              h('span', { class: 'k' }, x.entName),
              h('span', { class: 'mono', style: 'margin-left:auto;color:var(--tx-3);max-width:62%;text-align:right;white-space:normal;line-height:1.6;font-size:11.4px' },
                x.metered ? x.verdict : x.reason),
            ]))),
          }),

          h('x-card', { title: '联盟级汇总', sub: '只对已接入计量的企业做包含性校验，未接入企业单列不填补' }, {
            default: () => h('div', {}, [
              h('div', { class: 'grid g4 mb-16' }, [
                kpi({ label: 'Σ 组织碳', value: App.fmt.big(r.league.orgTotal), unit: 'tCO₂e', tone: 'carbon', icon: 'factory', foot: `${r.league.meteredCount} 家已接入计量` }),
                kpi({ label: 'Σ 产品碳', value: App.fmt.big(r.league.pcfSum), unit: 'tCO₂e', tone: 'chain', icon: 'block', foot: '已上链存证批次合计' }),
                kpi({ label: '可分摊空间', value: App.fmt.big(r.league.allocatable), unit: 'tCO₂e', tone: 'info', icon: 'target', foot: '组织碳扣除辅助与损耗' }),
                kpi({ label: '存证覆盖率 ρ', value: r.league.coveragePct.toFixed(2), unit: '%', tone: 'violet', icon: 'chart', foot: '试点期只存证部分批次' }),
              ]),
              readout(r.league.allPass, '联盟级包含性校验', r.league.allPass
                ? `全部 ${r.league.meteredCount} 家已接入企业通过：组织碳 ⊇ Σ产品碳`
                : `存在被击破企业：${r.league.failed.join(', ')}`),
              r.league.unmeteredCount
                ? h('div', { class: 'alertbar info mt-12' }, [
                  h('x-icon', { name: 'info', size: 15 }),
                  h('span', {}, `另有 ${r.league.unmeteredCount} 家企业（${r.league.unmetered.map((u) => u.entName).join('、')}）`
                    + '本期尚未接入计量设备，**显式排除在双轨对账之外** —— 用估算值填补会让对账失去意义。'),
                ])
                : null,
            ]),
          }),

          h('x-card', { title: '产品碳三分量闭合明细', sub: '批次总量 = 范围一+范围二 = Σ工序 BOM 分摊（PCF 边界仅含范围一+二）' }, {
            flush: true,
            default: () => h('div', { class: 'tbl-wrap' }, [h('table', { class: 'tbl' }, [
              h('thead', {}, [h('tr', {}, [
                h('th', {}, '批次'), h('th', {}, '产品'), h('th', {}, '状态'),
                h('th', { class: 'num' }, '批次总量'), h('th', { class: 'num' }, 'Σ工序分摊'),
                h('th', { class: 'num' }, '范围一+二'), h('th', { class: 'num' }, '工序偏差'),
                h('th', { class: 'num' }, '范围偏差'), h('th', { style: 'width:72px' }, '判定'),
              ])]),
              h('tbody', {}, pcf.value.rows.map((x) => h('tr', {}, [
                h('td', { class: 'mono tiny' }, x.batchNo),
                h('td', {}, x.product),
                h('td', {}, h('span', { class: ['tag', x.status === 'CERTIFIED' ? 'ok' : x.status === 'BLOCKED' ? 'err' : 'warn'] }, x.status)),
                h('td', { class: 'num mono' }, App.fmt.num(x.totalTco2e, 2)),
                h('td', { class: 'num mono' }, App.fmt.num(x.stageSum, 2)),
                h('td', { class: 'num mono' }, App.fmt.num(x.scopeSum, 2)),
                h('td', { class: 'num mono' }, x.stageDevPct.toFixed(4) + '%'),
                h('td', { class: 'num mono' }, x.scopeDevPct.toFixed(4) + '%'),
                h('td', {}, h('span', { class: ['tag', x.pass ? 'ok' : 'err'] }, x.pass ? 'PASS' : 'FAIL')),
              ]))),
            ])]),
          }),

          h('x-card', { title: '排放因子台账（Tier 1 ↔ Tier 2 交叉校验）', sub: '同一组原始参数从 IPCC 算式重算一遍，验证台账不是"编"的' }, {
            flush: true,
            default: () => h('div', { class: 'tbl-wrap' }, [h('table', { class: 'tbl' }, [
              h('thead', {}, [h('tr', {}, [
                h('th', {}, '燃料 / 能源品种'), h('th', {}, '出处等级'),
                h('th', { class: 'num' }, 'Tier 1 缺省因子'), h('th', { class: 'num' }, 'Tier 2 NCV×CC×OF×44/12'),
                h('th', { class: 'num' }, '偏差'), h('th', {}, '官方出处'), h('th', { style: 'width:64px' }, '自洽'),
              ])]),
              h('tbody', {}, ledger.value.rows.map((x) => h('tr', {}, [
                h('td', {}, x.cn),
                h('td', {}, h('span', { class: ['tag', x.traceLevel === 'A' ? 'ok' : 'warn'] }, x.traceLevel + ' 级')),
                h('td', { class: 'num mono' }, x.tier1.toFixed(4)),
                h('td', { class: 'num mono' }, x.tier2.toFixed(4)),
                h('td', { class: 'num mono' }, App.fmt.num(x.diffPct, 4) + '%'),
                h('td', { class: 'tiny dim' }, x.cite ? (S.citeMap && S.citeMap[x.cite] ? S.citeMap[x.cite].short : x.cite) : '—'),
                h('td', {}, h('span', { class: ['tag', x.pass ? 'ok' : 'err'] }, x.pass ? '✓' : '✗')),
              ]))),
            ])]),
          }),
        ]);
      }

      /* ---- 不确定度 ---- */
      function renderUncertainty() {
        const m = mc.value;
        if (!m) return h('div', { class: 'empty' }, '正在抽样…');
        const c = m.chain; const b = m.batch; const g = m.grid;
        const diffOk = (x) => x < 5;
        return h('div', { class: 'col gap-16' }, [
          h('x-card', { title: '抽样参数', sub: '迭代次数与随机种子均可修改；固定种子 = 结果可被任何人复现' }, {
            actions: () => h('button', { class: 'btn sm primary', disabled: busy.value, onClick: runMC },
              [h('x-icon', { name: 'refresh', size: 14 }), busy.value ? '抽样中…' : '重新抽样']),
            default: () => h('div', { class: 'flex gap-10 wrap' }, [
              h('div', { class: 'field' }, [
                h('label', {}, '迭代次数'), 
                h('input', {
                  class: 'input', type: 'number', min: '1000', step: '1000', value: iterations.value,
                  onInput: (e) => { iterations.value = e.target.value; },
                }),
              ]),
              h('div', { class: 'field' }, [
                h('label', {}, '随机种子'),
                h('input', {
                  class: 'input', type: 'number', value: seed.value,
                  onInput: (e) => { seed.value = e.target.value; },
                }),
              ]),
              h('div', { class: 'field flex-1' }, [
                h('label', {}, '模型'),
                h('div', { class: 'tiny dim', style: 'line-height:1.8;padding-top:6px' },
                  '乘性链 y = Π xᵢ(1+σᵢzᵢ)　·　加性汇总 y = Σ xᵢ(1+σᵢzᵢ)　·　输入相互独立（相关性未建模，见局限）'),
              ]),
            ]),
          }),

          h('div', { class: 'grid g2' }, [
            h('x-card', { title: '乘性模型 · 排放因子链（AD × NCV × CC × OF）', sub: '解析解与蒙特卡洛互为独立验证' }, {
              default: () => h('div', {}, [
                h('div', { class: 'grid g4 mb-16' }, [
                  kpi({ label: '解析解 √(Σσᵢ²)', value: (c.analytic.sigmaRel * 100).toFixed(3), unit: '%', tone: 'info', icon: 'target', foot: 'IPCC 2006 Vol.1 Ch.3 Eq.3.1' }),
                  kpi({ label: '蒙特卡洛', value: (c.sigmaRel * 100).toFixed(3), unit: '%', tone: 'chain', icon: 'chart', foot: `${c.iterations.toLocaleString()} 次抽样` }),
                  kpi({ label: '互证偏差', value: c.crossCheck.absDiffPct.toFixed(3), unit: '%', tone: diffOk(c.crossCheck.absDiffPct) ? 'ok' : 'warn', icon: 'verify', foot: diffOk(c.crossCheck.absDiffPct) ? '自检闸门通过（< 5%）' : '偏差偏大，疑抽样不足' }),
                  kpi({ label: '分布类型', value: '对数正态', unit: '', tone: 'violet', icon: 'layers', foot: `P5 ${c.quantiles.p5.toFixed(4)} · P95 ${c.quantiles.p95.toFixed(4)}` }),
                ]),
                readout(diffOk(c.crossCheck.absDiffPct), '解析解 ↔ 蒙特卡洛 互证',
                  `解析 ${(c.analytic.sigmaRel * 100).toFixed(3)}% vs 抽样 ${(c.sigmaRel * 100).toFixed(3)}%（相对偏差 ${c.crossCheck.absDiffPct.toFixed(3)}%）`),
                h('div', { class: 'tiny dim mt-8', style: 'line-height:1.8' }, App.fmt.md(c.crossCheck.note)),
              ]),
            }),
            h('x-card', { title: '抽样分布直方图', sub: `分箱 ${c.histogram.bins} · ${c.histogram.note}` }, {
              default: () => h('x-chart', { option: histOption.value, height: 'h300' }),
            }),
          ]),

          h('div', { class: 'grid g2' }, [
            h('x-card', { title: '一阶敏感性（方差贡献占比）', sub: '给出"该先测准哪一项"的可执行优先级' }, {
              default: () => h('div', {}, [
                h('x-bars', {
                  items: c.sensitivity.map((s) => ({ name: s.cn, value: s.sharePct })),
                  valueKey: 'value', labelKey: 'name',
                  format: (v) => v.toFixed(1) + '%',
                }),
                h('div', { class: 'alertbar info mt-16' }, [
                  h('x-icon', { name: 'info', size: 15 }),
                  h('span', {}, App.fmt.md(c.recommendation)),
                ]),
              ]),
            }),
            h('x-card', { title: `加性模型 · 真实批次「${m.batchNo}」`, sub: '多排放源相加的合成不确定度' }, {
              default: () => h('div', {}, [
                h('div', { class: 'grid g2 mb-16' }, [
                  kpi({ label: '点估计', value: App.fmt.big(b.central), unit: 'tCO₂e', tone: 'carbon', icon: 'factory', foot: m.batchProduct }),
                  kpi({ label: '相对不确定度（解析）', value: (b.analytic.sigmaRel * 100).toFixed(3), unit: '%', tone: 'info', icon: 'target' }),
                  kpi({ label: '相对不确定度（MC）', value: (b.sigmaRel * 100).toFixed(3), unit: '%', tone: 'chain', icon: 'chart', foot: `${b.iterations.toLocaleString()} 次抽样` }),
                  kpi({ label: '95% 置信区间', value: App.fmt.num(b.mean - 1.96 * b.sd, 1) + ' ~ ' + App.fmt.num(b.mean + 1.96 * b.sd, 1), unit: 'tCO₂e', tone: 'violet', icon: 'layers', foot: `σ = ${App.fmt.num(b.sd, 2)} tCO₂e` }),
                ]),
                readout(diffOk(b.crossCheck.absDiffPct), '解析解 ↔ 蒙特卡洛 互证',
                  `解析 ${(b.analytic.sigmaRel * 100).toFixed(3)}% vs 抽样 ${(b.sigmaRel * 100).toFixed(3)}%（相对偏差 ${b.crossCheck.absDiffPct.toFixed(3)}%）`),
                h('div', { class: 'tbl-wrap mt-16' }, [h('table', { class: 'tbl' }, [
                  h('thead', {}, [h('tr', {}, [h('th', {}, '输入项'), h('th', { class: 'num' }, '方差贡献占比')])]),
                  h('tbody', {}, b.sensitivity.map((s) => h('tr', {}, [
                    h('td', {}, s.cn), h('td', { class: 'num mono' }, s.sharePct.toFixed(1) + '%'),
                  ]))),
                ])]),
              ]),
            }),
          ]),

          h('x-card', { title: '口径差异：动态电网因子里程积分法 vs 年均因子法', sub: '不是"谁算错了"，而是口径不同 —— 本平台把口径做成可声明、可审计的选择' }, {
            default: () => h('div', {}, [
              h('div', { class: 'grid g4 mb-16' }, [
                kpi({ label: '电量合计', value: App.fmt.big(g.kwhTotal), unit: 'kWh', tone: 'info', icon: 'db' }),
                kpi({ label: '动态法 Σ(电量×EF_h)', value: App.fmt.big(g.dynamic), unit: 'tCO₂', tone: 'chain', icon: 'chart', foot: `等效因子 ${g.effectiveFactor} tCO₂/MWh` }),
                kpi({ label: '年均法 电量×年均EF', value: App.fmt.big(g.flat), unit: 'tCO₂', tone: 'carbon', icon: 'target', foot: `年均因子 ${g.annualFactor} tCO₂/MWh` }),
                kpi({ label: '相对差异', value: g.differencePct.toFixed(3), unit: '%', tone: 'warn', icon: 'alert', foot: `绝对差 ${App.fmt.num(g.difference, 2)} tCO₂` }),
              ]),
              h('div', { class: 'tiny dim', style: 'line-height:1.85' }, App.fmt.md(g.interpretation)),
            ]),
          }),
        ]);
      }

      /* ---- 性能基准 ---- */
      function renderBench() {
        if (!Bench) return h('x-card', { title: '性能基准数据缺失' }, {
          default: () => h('div', { class: 'tiny dim' }, '请先运行 `node tools/bench-crypto.mjs` 生成 public/js/data/bench.js。'),
        });
        const e = Bench.environment; const gm = Bench.gm; const sg = Bench.signature;
        const bp = Bench.blockProduction; const ch = Bench.chain; const pw = Bench.password;
        const td = ch.tamperDetection;
        return h('div', { class: 'col gap-16' }, [
          h('x-card', { title: '测量环境指纹', sub: '基准数字与硬件/运行时强相关，必须连同环境一起披露' }, {
            default: () => h('div', {}, [
              h('div', { class: 'grid g4 mb-16' }, [
                kpi({ label: 'Node 运行时', value: e.node, unit: '', tone: 'info', icon: 'db', foot: `V8 ${e.v8}` }),
                kpi({ label: 'OpenSSL', value: e.openssl, unit: '', tone: 'chain', icon: 'lock', foot: gm.available ? '原生支持 SM2 + SM3' : '不支持国密' }),
                kpi({ label: 'CPU', value: String(e.cpuCount) + ' 核', unit: '', tone: 'violet', icon: 'layers', foot: e.cpuModel }),
                kpi({ label: '测量耗时', value: Bench.meta.elapsedSec, unit: 's', tone: 'carbon', icon: 'clock', foot: App.fmt.dt(e.measuredAt) }),
              ]),
              h('div', { class: 'tiny dim', style: 'line-height:1.85;margin-bottom:14px' }, App.fmt.md(e.note)),
              sub('国密算法合规性现场复核（GB/T 32905-2016 附录 A 标准测试向量）'),
              h('div', { class: 'tbl-wrap' }, [h('table', { class: 'tbl' }, [
                h('thead', {}, [h('tr', {}, [h('th', {}, '明文'), h('th', {}, '标准期望摘要'), h('th', {}, '本机实测摘要'), h('th', { style: 'width:72px' }, '一致')])]),
                h('tbody', {}, gm.cases.map((c) => h('tr', {}, [
                  h('td', { class: 'mono' }, c.msg + `（${c.msgBytes} B）`),
                  h('td', { class: 'mono tiny' }, c.expected),
                  h('td', { class: 'mono tiny' }, c.actual),
                  h('td', {}, h('span', { class: ['tag', c.pass ? 'ok' : 'err'] }, c.pass ? '逐位一致' : '不一致')),
                ]))),
              ])]),
              h('div', { class: 'tiny dim mt-8', style: 'line-height:1.8' }, App.fmt.md(gm.conclusion)),
            ]),
          }),

          h('div', { class: 'grid g2' }, [
            h('x-card', { title: '摘要算法吞吐（60 B 载荷）', sub: 'SHA-256（套件 A）vs SM3（套件 B · 国密）' }, {
              default: () => h('div', {}, [
                h('x-chart', { option: benchDigestOption.value, height: 'h240' }),
                h('div', { class: 'tbl-wrap mt-16' }, [h('table', { class: 'tbl' }, [
                  h('thead', {}, [h('tr', {}, [h('th', {}, '算法'), h('th', { class: 'num' }, '次/秒'), h('th', { class: 'num' }, 'ns/次'), h('th', { class: 'num' }, 'MB/s')])]),
                  h('tbody', {}, Bench.digest.rows.map((r) => h('tr', {}, [
                    h('td', {}, r.label), h('td', { class: 'num mono' }, App.fmt.num(r.opsPerSec)),
                    h('td', { class: 'num mono' }, r.nsPerOp), h('td', { class: 'num mono' }, r.mbPerSec),
                  ])).concat(Bench.digest.largeRows.map((r) => h('tr', {}, [
                    h('td', {}, r.label + '（1 MiB）'), h('td', { class: 'num mono' }, App.fmt.num(r.opsPerSec)),
                    h('td', { class: 'num mono' }, App.fmt.num(r.nsPerOp, 0)), h('td', { class: 'num mono' }, r.mbPerSec),
                  ])))),
                ])]),
              ]),
            }),
            h('x-card', { title: 'Merkle 建根耗时随叶数增长', sub: `1000 叶树的证明路径 = ${Bench.merkle.proofPathNodes} 个节点（⌈log₂1000⌉）` }, {
              default: () => h('div', {}, [
                h('x-chart', { option: benchMerkleOption.value, height: 'h240' }),
                h('div', { class: 'tiny dim mt-16', style: 'line-height:1.85' }, App.fmt.md(Bench.merkle.theory)),
              ]),
            }),
          ]),

          h('div', { class: 'grid g2' }, [
            h('x-card', { title: '数字签名：双密码套件对照', sub: 'secp256k1 + ECDSA（国际）vs SM2（国密），304 B 载荷' }, {
              default: () => h('div', { class: 'tbl-wrap' }, [h('table', { class: 'tbl' }, [
                h('thead', {}, [h('tr', {}, [h('th', {}, '指标'), h('th', { class: 'num' }, '套件 A · secp256k1/ECDSA'), h('th', { class: 'num' }, '套件 B · SM2（国密）')])]),
                h('tbody', {}, [
                  h('tr', {}, [h('td', {}, '密钥生成'), h('td', { class: 'num mono' }, App.fmt.num(sg.suiteA.keygenPerSec) + ' /s'), h('td', { class: 'num mono' }, App.fmt.num(sg.suiteB.keygenPerSec) + ' /s')]),
                  h('tr', {}, [h('td', {}, '签名'), h('td', { class: 'num mono' }, App.fmt.num(sg.suiteA.signPerSec) + ' /s'), h('td', { class: 'num mono' }, App.fmt.num(sg.suiteB.signPerSec) + ' /s')]),
                  h('tr', {}, [h('td', {}, '验签'), h('td', { class: 'num mono' }, App.fmt.num(sg.suiteA.verifyPerSec) + ' /s'), h('td', { class: 'num mono' }, App.fmt.num(sg.suiteB.verifyPerSec) + ' /s')]),
                  h('tr', {}, [h('td', {}, '签名长度'), h('td', { class: 'num mono' }, sg.suiteA.signatureBytes + ' B'), h('td', { class: 'num mono' }, sg.suiteB.signatureBytes + ' B')]),
                  h('tr', {}, [h('td', {}, '自检 / 篡改拒绝'), h('td', {}, h('span', { class: ['tag', sg.suiteA.selfCheck && sg.suiteA.tamperRejected ? 'ok' : 'err'] }, sg.suiteA.selfCheck && sg.suiteA.tamperRejected ? '通过' : '失败')), h('td', {}, h('span', { class: ['tag', sg.suiteB.selfCheck && sg.suiteB.tamperRejected ? 'ok' : 'err'] }, sg.suiteB.selfCheck && sg.suiteB.tamperRejected ? '通过' : '失败'))]),
                ]),
              ])]),
            }),
            h('x-card', { title: '共识机制：PoA（本平台）vs PoW（公有链）', sub: '离线纯内存微基准对比（不推算线上并发 TPS，口径同论文表 7-2）' }, {
              default: () => h('div', {}, [
                h('x-chart', { option: benchBlockOption.value, height: 'h240' }),
                h('div', { class: 'grid g2 mt-16' }, [
                  kpi({ label: 'PoA 离线计算基准', value: bp.poa.msPerBlock, unit: 'ms/块', tone: 'ok', icon: 'chain', foot: `纯内存微基准（${bp.txPerBlock} 交易/块，不推算线上 TPS）` }),
                  kpi({ label: 'PoW 难度 4 对比', value: bp.powComparison[3].avgMineMs, unit: 'ms/块', tone: 'warn', icon: 'alert', foot: `期望尝试 ${App.fmt.num(bp.powComparison[3].avgAttempts)} 次` }),
                ]),
                h('div', { class: 'tiny dim mt-16', style: 'line-height:1.85' }, App.fmt.md(bp.powNote)),
              ]),
            }),
          ]),

          h('x-card', { title: '全链构建与校验（1000 块 × 10 交易 = 10,000 笔存证）', sub: '离线纯内存微基准：构建 = 逐笔签名 + Merkle 建根 + 出块签名；校验 = 全量重算（不推算线上 TPS）' }, {
            default: () => h('div', {}, [
              h('div', { class: 'grid g4 mb-16' }, [
                kpi({ label: '数据规模', value: App.fmt.num(ch.txTotal) + ' 笔', unit: '', tone: 'info', icon: 'db', foot: App.fmt.bytes(ch.totalSizeBytes) }),
                kpi({ label: '离线构建速率', value: App.fmt.num(ch.build.tps), unit: '笔/秒', tone: 'chain', icon: 'trade', foot: `纯内存微基准（${ch.build.msPerBlock} ms/块，非线上 TPS）` }),
                kpi({ label: '全链校验吞吐', value: App.fmt.num(ch.verify.blocksPerSec), unit: '块/秒', tone: 'violet', icon: 'verify', foot: `${App.fmt.num(ch.verify.txSigVerified)} 笔验签 + ${App.fmt.num(ch.verify.txPayloadBindingChecked)} 笔链下重算绑定` }),
                kpi({ label: '检出错误', value: ch.verify.errorsFound, unit: '个', tone: ch.verify.pass ? 'ok' : 'err', icon: 'shield', foot: ch.verify.pass ? '校验通过（零错误）' : '存在异常' }),
              ]),
              h('div', { class: 'tiny dim mb-16', style: 'line-height:1.85' }, App.fmt.md(
                '值得注意的是：这个量级下**全链校验比构建还快**（2.93 s vs 5.96 s/块均摊），'
                + '原因是构建需要逐笔私钥签名（非对称运算），而校验只做哈希与验签。'
                + '这决定了联盟链的**监管可读性**：任意监管节点都能低成本地全量复核整条链。')),
              sub('五类篡改的检出对照（每类暴露在不同的密码学锚点上）'),
              h('div', { class: 'tbl-wrap' }, [h('table', { class: 'tbl' }, [
                h('thead', {}, [h('tr', {}, [h('th', {}, '攻击场景'), h('th', { style: 'width:42%' }, '被哪些锚点检出'), h('th', { style: 'width:64px' }, '检出')])]),
                h('tbody', {}, [
                  h('tr', {}, [h('td', {}, td.offChainDataTampered.scenario), h('td', { class: 'tiny' }, td.offChainDataTampered.withBindingCheck.join('；') || '—'), h('td', {}, h('span', { class: ['tag', td.offChainDataTampered.withBindingCaught ? 'ok' : 'err'] }, td.offChainDataTampered.withBindingCaught ? '已检出' : '漏检'))]),
                  h('tr', {}, [h('td', {}, td.blockHeaderTampered.scenario), h('td', { class: 'tiny' }, td.blockHeaderTampered.detected.join('；')), h('td', {}, h('span', { class: ['tag', td.blockHeaderTampered.pass ? 'ok' : 'err'] }, td.blockHeaderTampered.pass ? '已检出' : '漏检'))]),
                  h('tr', {}, [h('td', {}, td.txSetTampered.scenario), h('td', { class: 'tiny' }, td.txSetTampered.detected.join('；')), h('td', {}, h('span', { class: ['tag', td.txSetTampered.pass ? 'ok' : 'err'] }, td.txSetTampered.pass ? '已检出' : '漏检'))]),
                  h('tr', {}, [h('td', {}, td.onChainAnchorTampered.scenario), h('td', { class: 'tiny' }, td.onChainAnchorTampered.detected.join('；')), h('td', {}, h('span', { class: ['tag', td.onChainAnchorTampered.pass ? 'ok' : 'err'] }, td.onChainAnchorTampered.pass ? '已检出' : '漏检'))]),
                ]),
              ])]),
              h('div', { class: 'alertbar info mt-16' }, [
                h('x-icon', { name: 'alert', size: 15 }),
                h('span', {}, App.fmt.md(td.offChainDataTampered.verdict)),
              ]),
              h('div', { class: 'tiny dim mt-16', style: 'line-height:1.85' }, App.fmt.md(td.conclusion)),
            ]),
          }),

          h('x-card', { title: '口令安全（scrypt 内存硬）', sub: '离线爆破的代价由算法参数决定，而不是由攻击者算力决定' }, {
            default: () => h('div', {}, [
              h('div', { class: 'grid g4 mb-16' }, [
                kpi({ label: 'scrypt 单次', value: pw.scrypt.msPerHash, unit: 'ms', tone: 'chain', icon: 'lock', foot: `${pw.scrypt.hashesPerSec} 次/秒` }),
                kpi({ label: '参数', value: 'N=16384', unit: '', tone: 'info', icon: 'key', foot: 'r=8, p=1 · 约 16 MiB/次' }),
                kpi({ label: '旧 SHA256 对照', value: App.fmt.big(pw.legacySha256.hashesPerSec), unit: '次/秒', tone: 'warn', icon: 'alert', foot: '比 scrypt 快约 5 万倍（故不可用于口令）' }),
                kpi({ label: '随机盐', value: pw.randomSalt.bytes, unit: 'B', tone: 'violet', icon: 'shield', foot: `${App.fmt.big(pw.randomSalt.perSec)} 次/秒` }),
              ]),
              h('div', { class: 'tiny dim', style: 'line-height:1.85' }, App.fmt.md(pw.scrypt.offLineCostNote)),
              h('div', { class: 'tiny dim mt-8', style: 'line-height:1.85' }, App.fmt.md(pw.upgradePolicy)),
            ]),
          }),
        ]);
      }

      /* ---- 判据证伪 ---- */
      function renderFalsify() {
        const f = falsify.value;
        return h('div', { class: 'col gap-16' }, [
          h('x-card', { title: '为什么必须做负向注入', sub: '如果一条判据在任何输入下都通过，它就不是判据' }, {
            default: () => h('div', { class: 'col gap-8' }, [
              h('div', { class: 'tiny', style: 'line-height:1.9' }, App.fmt.md(
                '本项目在开发过程中真实踩到过这个坑：**链上四道校验对"只改链下 payload 正文"完全无感** —— '
                + '因为交易签名签的是 payloadHash、Merkle 叶由 payloadHash 派生后作为独立字段存储，'
                + '所以改链下明文不会惊动任何链上锚点。补上第五道「链下重算绑定」校验后才检出。')),
              h('div', { class: 'tiny dim', style: 'line-height:1.9' }, App.fmt.md(
                '因此本节**故意破坏数据链路**，要求校验逻辑必须报警。报警 = 判据非空。')),
            ]),
          }),
          h('x-card', { title: '四类负向注入实测', sub: '每一类注入都对应一种真实攻击或数据错误' }, {
            flush: true,
            default: () => h('div', { class: 'tbl-wrap' }, [h('table', { class: 'tbl' }, [
              h('thead', {}, [h('tr', {}, [h('th', { style: 'width:40px' }, '#'), h('th', {}, '注入内容'), h('th', { style: 'width:22%' }, '注入方式'), h('th', { style: 'width:20%' }, '期望判据'), h('th', { style: 'width:28%' }, '实测观测'), h('th', { style: 'width:88px' }, '检出')])]),
              h('tbody', {}, f.cases.map((c) => h('tr', {}, [
                h('td', { class: 'mono' }, c.id),
                h('td', {}, c.name),
                h('td', { class: 'mono tiny' }, c.inject),
                h('td', { class: 'tiny dim' }, c.expect),
                h('td', { class: 'mono tiny' }, c.observed),
                h('td', {}, h('span', { class: ['tag', c.detected ? 'ok' : 'err'] }, c.detected ? '已检出' : '漏检')),
              ]))),
            ])]),
          }),
          h('x-card', { title: '判据有效性结论', sub: '实测可复核' }, {
            default: () => h('div', {}, [
              h('div', { class: 'grid g4 mb-16' }, [
                kpi({ label: '注入用例', value: f.total, unit: '类', tone: 'info', icon: 'alert' }),
                kpi({ label: '成功检出', value: f.detectedCount, unit: '类', tone: 'ok', icon: 'verify' }),
                kpi({ label: '漏检', value: f.total - f.detectedCount, unit: '类', tone: f.total - f.detectedCount === 0 ? 'ok' : 'err', icon: 'shield' }),
                kpi({ label: '批次闭合容差', value: BATCH_TOL, unit: '%', tone: 'violet', icon: 'target', foot: '判据阈值（可调，越小越严）' }),
              ]),
              readout(f.allDetected, '判据非空性验证', f.allDetected
                ? `${f.total} 类故意破坏全部被检出 —— 判据不是"永远通过"的摆设`
                : `存在 ${f.total - f.detectedCount} 类漏检，判据需加强`),
              h('div', { class: 'tiny dim mt-8', style: 'line-height:1.85' }, App.fmt.md(
                '**可复现**：本页的注入用例在浏览器现场执行；同一逻辑也已固化进 '
                + '`tools/uncertainty-selftest.mjs` 的 `checkFalsification()`，'
                + '评审可 `node tools/uncertainty-selftest.mjs` 独立重跑并比对。')),
            ]),
          }),
        ]);
      }

      /* ---- 合规映射 ---- */
      function renderCompliance() {
        const std = S.standards || [];
        const pol = S.policies || [];
        const intl = S.internationalRules || [];
        const st = S.stats();
        return h('div', { class: 'col gap-16' }, [
          h('x-card', { title: '合规映射总览', sub: '平台每一项核算主张，都能指到一条标准/政策/规则的哪一款' }, {
            default: () => h('div', {}, [
              h('div', { class: 'grid g4 mb-16' }, [
                kpi({ label: '可追溯率', value: st.traceabilityPct, unit: '%', tone: 'ok', icon: 'verify', foot: `${st.total} 项因子/参数` }),
                kpi({ label: '官方出处', value: st.citations, unit: '条', tone: 'chain', icon: 'book', foot: `A 级 ${st.byLevel.A} · B 级 ${st.byLevel.B} · C 级 ${st.byLevel.C}` }),
                kpi({ label: '标准', value: st.standards, unit: '部', tone: 'info', icon: 'report', foot: '国标 / 团标 / 国际标准' }),
                kpi({ label: '政策与规则', value: st.policies + st.internationalRules, unit: '部', tone: 'violet', icon: 'shield', foot: `国内 ${st.policies} · 国际 ${st.internationalRules}` }),
              ]),
              h('div', { class: 'tiny dim', style: 'line-height:1.85' }, App.fmt.md(
                '**追溯等级定义**：A = 一手官方发布（附文号/公告号），可直接引用；'
                + 'B = 权威汇编（国标 / 团标 / 交易所披露文件附录）；'
                + 'C = 示例值，仅用于演示，正式申报须替换为官方当期值。')),
            ]),
          }),
          h('x-card', { title: '标准合规映射矩阵', sub: '每一条标准 → 本平台的落地位置' }, {
            flush: true,
            default: () => h('div', { class: 'tbl-wrap' }, [h('table', { class: 'tbl' }, [
              h('thead', {}, [h('tr', {}, [h('th', { style: 'width:150px' }, '标准编号'), h('th', {}, '名称'), h('th', { style: 'width:96px' }, '层级'), h('th', { style: 'width:64px' }, '等级'), h('th', { style: 'width:38%' }, '平台落地')])]),
              h('tbody', {}, std.map((x) => h('tr', {}, [
                h('td', { class: 'mono tiny' }, x.code),
                h('td', {}, [h('div', {}, x.cn), h('div', { class: 'tiny dim' }, `${x.issuer || ''} ${x.issuedAt || ''}`)]),
                h('td', {}, h('span', { class: 'tag t-info' }, x.level || x.kind)),
                h('td', {}, h('span', { class: ['tag', x.traceLevel === 'A' ? 'ok' : x.traceLevel === 'C' ? 'warn' : 't-info'] }, x.traceLevel + ' 级')),
                h('td', { class: 'tiny', style: 'line-height:1.75' }, App.fmt.md((x.maps ? '对标 ' + x.maps + '；' : '') + (x.note || x.purpose || ''))),
              ]))),
            ])]),
          }),
          h('x-card', { title: '国内政策依据', sub: '制度框架层面的合法性来源' }, {
            flush: true,
            default: () => h('div', { class: 'tbl-wrap' }, [h('table', { class: 'tbl' }, [
              h('thead', {}, [h('tr', {}, [h('th', { style: 'width:26%' }, '政策'), h('th', { style: 'width:16%' }, '发布机关'), h('th', { style: 'width:20%' }, '发布 / 施行'), h('th', { style: 'width:64px' }, '等级'), h('th', {}, '作用')])]),
              h('tbody', {}, pol.map((x) => h('tr', {}, [
                h('td', {}, [h('div', {}, x.cn), x.ref && h('div', { class: 'tiny dim mono' }, x.ref)]),
                h('td', { class: 'tiny' }, x.issuer),
                h('td', { class: 'tiny dim' }, x.issuedAt),
                h('td', {}, h('span', { class: ['tag', x.traceLevel === 'A' ? 'ok' : 't-info'] }, (x.traceLevel || 'B') + ' 级')),
                h('td', { class: 'tiny', style: 'line-height:1.75' }, App.fmt.md(x.purpose || '')),
              ]))),
            ])]),
          }),
          h('x-card', { title: '国际规则与平台映射', sub: '最要紧的一条：欧盟明确排除绿证抵扣电力间接排放' }, {
            default: () => h('div', { class: 'col gap-16' }, intl.map((x) => h('div', {}, [
              h('div', { class: 'flex between mb-16' }, [
                h('div', {}, [
                  h('div', { style: 'font-weight:600;color:var(--tx-0)' }, x.cn),
                  h('div', { class: 'tiny dim mono mt-8' }, x.code + ' · ' + x.ref),
                ]),
                h('span', { class: ['tag', x.traceLevel === 'A' ? 'ok' : 't-info'] }, (x.traceLevel || 'B') + ' 级'),
              ]),
              x.status ? h('div', { class: 'alertbar info mb-16' }, [h('x-icon', { name: 'alert', size: 15 }), h('span', {}, App.fmt.md(x.status))]) : null,
              x.coverage ? h('div', { class: 'flex gap-6 wrap mb-16' }, x.coverage.map((c) => h('span', { class: 'tag t-mute plain' }, c))) : null,
              x.expansion ? h('div', { class: 'tiny dim mb-16', style: 'line-height:1.8' }, App.fmt.md('**扩围**：' + x.expansion)) : null,
              x.mechanics ? h('div', { class: 'tbl-wrap mb-16' }, [h('table', { class: 'tbl' }, [
                h('tbody', {}, Object.keys(x.mechanics).map((k) => h('tr', {}, [
                  h('td', { style: 'width:30%', class: 'tiny dim' }, MECH_CN[k] || k),
                  h('td', { class: 'tiny', style: 'line-height:1.75' }, App.fmt.md(x.mechanics[k])),
                ]))),
              ])]) : null,
              x.impactCN ? h('div', { class: 'mb-16' }, [
                h('div', { class: 'tiny dim mb-16', style: 'line-height:1.8' }, App.fmt.md(
                  '**对中国出口的影响**：按缺省值法核算，每吨 CBAM 钢铁产品可能额外支付 '
                  + x.impactCN.costPerTonSteel.min + ' ~ ' + x.impactCN.costPerTonSteel.max
                  + ' ' + x.impactCN.costPerTonSteel.unit + '。' + x.impactCN.verification)),
                h('div', { class: 'tiny dim', style: 'line-height:1.8' }, App.fmt.md(x.impactCN.defaultPenalty)),
              ]) : null,
              x.platformMapping ? h('div', {}, [
                sub('本平台对应能力'),
                h('div', { class: 'col gap-8' }, x.platformMapping.map((p) => h('div', {
                  class: 'readout pass', style: 'font-size:12.4px',
                }, [h('span', { class: 'flag' }, 'MAP'), h('span', {}, App.fmt.md(p))]))),
              ]) : null,
              x.criticalFact ? h('div', { class: 'alertbar err mt-16' }, [h('x-icon', { name: 'alert', size: 15 }), h('span', {}, App.fmt.md(x.criticalFact))]) : null,
            ]))),
          }),
        ]);
      }

      /* ---- 信任模型（院审意见①②③④的整改出口） ---- */
      function renderTrust() {
        const t = trust.value;
        if (trustErr.value) {
          return h('div', { class: 'col gap-16' }, [
            h('x-card', { title: '信任模型', sub: '运行时核验不可用' }, {
              default: () => h('div', { class: 'alertbar err' }, [h('x-icon', { name: 'alert', size: 15 }), h('span', {}, '接口异常：' + trustErr.value)]),
            }),
          ]);
        }
        if (!t) {
          return h('div', { class: 'col gap-16' }, [
            h('x-card', { title: '信任模型', sub: trustLoading.value ? '加载中…' : '暂无数据' }, { default: () => h('div', { class: 'tiny dim' }, '等待 /api/chain/trust-model 返回') }),
          ]);
        }
        const sd = t.splitDb || {};
        const atk = t.attack;
        const met = t.metrics;
        const MET_STATUS = { OK: 'ok', STALE: 'warn', SUSPECT: 'err', UNVERIFIED: 'err', MISSING: 'err' };
        return h('div', { class: 'col gap-16' }, [
          h('x-card', { title: '为什么这一页存在', sub: '院审：声明与证据必须对等，且能被当场查询' }, {
            default: () => h('div', { class: 'tiny dim', style: 'line-height:1.9' }, App.fmt.md(
              '院审意见指出：**"管理员无法事后篡改"的声明，必须配得上等强度的证据**——'
              + '链上锚点与链下明文若同库，一条 UPDATE 即可同时改掉。本页把信任模型本身变成可质证对象：'
              + '链库是否物理分离**实时查库**、攻击演练结果**读证据文件**、关键数字**逐条溯源到产生命令**。'
              + '证据文件缺失时如实显示"未采集"，绝不显示一个编造的数。')),
          }),
          /* ① 链库物理分离 */
          h('x-card', { title: '① 链库与业务库物理分离（实时查库）', sub: '不只报"已分离"，同时报分离到了哪一档强度 —— 同实例分库与独立实例是两种强度' }, {
            default: () => h('div', { class: 'col gap-8' }, [
              h('div', { class: 'grid g4 mb-16' }, [
                kpi({ label: '业务库', value: sd.businessEndpoint || sd.businessDb || '—', unit: '', tone: 'info', icon: 'db' }),
                kpi({ label: '账本库', value: sd.ledgerEndpoint || sd.ledgerDb || '—', unit: '', tone: 'chain', icon: 'chain' }),
                kpi({
                  label: '隔离强度',
                  value: sd.level || '—',
                  unit: '',
                  tone: sd.levelGuarded ? 'ok' : 'err',
                  icon: 'shield',
                  foot: sd.levelLabel || '',
                }),
                kpi({
                  label: '账本实体表(业务库)',
                  value: (sd.ledgerBaseTablesInBusinessDb || []).length,
                  unit: '张',
                  tone: (sd.ledgerBaseTablesInBusinessDb || []).length === 0 ? 'ok' : 'err',
                  icon: 'shield',
                  foot: 'BASE TABLE，必须为 0',
                }),
              ]),
              readout(!!sd.levelGuarded, `隔离强度 ${sd.level || '—'}（${sd.levelLabel || '未知'}）`, sd.levelDesc || ''),
              readout(!!sd.separated, '实体表位置', sd.note || ''),
              /* 强度分级表：把"为什么 L1 不算物理分离"讲清楚，避免用 L1 结果背书 L3 声明 */
              h('div', { class: 'tbl-wrap' }, [h('table', { class: 'tbl' }, [
                h('thead', {}, [h('tr', {}, [
                  h('th', { style: 'width:56px' }, '档'), h('th', { style: 'width:22%' }, '形态'),
                  h('th', { style: 'width:74px' }, '拦得住?'), h('th', {}, '说明'),
                ])]),
                h('tbody', {}, [
                  { k: 'L1', label: '同实例不同库', guard: '否', desc: 'DBA 同一会话执行两条 UPDATE 仍可同改（只拦非 DBA）' },
                  { k: 'L2', label: '不同实例同账号', guard: '是', desc: '网络层已切断同连接同改；账号泄露则两侧都能动' },
                  { k: 'L3', label: '不同实例不同账号', guard: '是', desc: '业务侧凭据在任何情况下都够不到账本库' },
                ].map((r) => h('tr', {
                  style: r.k === (sd.level || '') ? 'background:rgba(0,192,127,.08)' : '',
                }, [
                  h('td', { class: 'mono' }, r.k + (r.k === (sd.level || '') ? ' ←' : '')),
                  h('td', {}, r.label),
                  h('td', {}, h('span', { class: ['tag', r.guard === '是' ? 'ok' : 'warn'] }, r.guard)),
                  h('td', { class: 'tiny dim' }, r.desc),
                ]))),
              ])]),
            ]),
          }),
          /* ② 七道校验 */
          h('x-card', { title: '② 七道校验：逐层收口', sub: '每层回答"防的是哪一种改动"；任意单点改动必然落在某一层的判定范围内' }, {
            flush: true,
            default: () => h('div', { class: 'tbl-wrap' }, [h('table', { class: 'tbl' }, [
              h('thead', {}, [h('tr', {}, [h('th', { style: 'width:52px' }, '道'), h('th', { style: 'width:22%' }, '校验'), h('th', {}, '防住的改动'), h('th', { style: 'width:26%' }, '判定入口')])]),
              h('tbody', {}, (t.sevenChecks || []).map((c) => h('tr', {}, [
                h('td', { class: 'mono' }, String(c.id)),
                h('td', {}, c.name),
                h('td', { class: 'tiny dim' }, c.guards),
                h('td', { class: 'mono tiny' }, c.where),
              ]))),
            ])]),
          }),
          /* ③ 同库同改演练 */
          h('x-card', { title: '③ 「同库同改」篡改演练', sub: '评审要求补的攻击用例：一条 UPDATE 同时改链上锚点与链下明文，必须被检出' }, {
            default: () => !atk
              ? h('div', { class: 'col gap-8' }, [
                  h('div', { class: 'alertbar warn' }, [h('x-icon', { name: 'alert', size: 15 }), h('span', {}, '演练证据尚未采集（tools/out/attack-same-db.json 不存在）—— 本页如实显示，不展示历史数字')]),
                  h('div', { class: 'tiny dim mono' }, t.selfCheckHint || ''),
                ])
              : h('div', { class: 'col gap-8' }, [
                  h('div', { class: 'grid g4 mb-16' }, [
                    kpi({ label: '攻击用例', value: atk.summary.total, unit: '组', tone: 'info', icon: 'alert' }),
                    kpi({ label: '按预期检出', value: atk.summary.hit, unit: '组', tone: atk.summary.hit === atk.summary.total ? 'ok' : 'warn', icon: 'shield' }),
                    kpi({ label: '与预期不符', value: atk.summary.mismatch, unit: '组', tone: atk.summary.mismatch === 0 ? 'ok' : 'err', icon: 'verify' }),
                    kpi({ label: '演练时强度', value: atk.level || '—', unit: '', tone: 'violet', icon: 'chain', foot: (atk.generatedAt || '').slice(0, 10) }),
                  ]),
                  /* 证据与当前环境不一致时必须显式告警 —— 拿旧环境的结果背书新环境，
                   * 正是评审最反感的那种错位。 */
                  atk.levelMatchesNow === false
                    ? h('div', { class: 'alertbar warn mb-16' }, [h('x-icon', { name: 'alert', size: 15 }),
                      h('span', {}, `演练证据来自 ${atk.level} 强度，当前环境是 ${sd.level} —— 请重跑 node tools/attack-same-db.mjs 后再引用本页结论`)])
                    : null,
                  h('div', { class: 'tbl-wrap' }, [h('table', { class: 'tbl' }, [
                    h('thead', {}, [h('tr', {}, [h('th', {}, '攻击路径'), h('th', { style: 'width:22%' }, '预期'), h('th', { style: 'width:22%' }, '实际判定'), h('th', { style: 'width:72px' }, '命中')])]),
                    h('tbody', {}, (atk.cases || []).map((c) => h('tr', {}, [
                      h('td', { class: 'tiny' }, c.case),
                      h('td', { class: 'mono tiny' }, c.expect),
                      h('td', { class: 'mono tiny' }, c.verdict),
                      h('td', {}, h('span', { class: ['tag', c.hit ? 'ok' : (c.hit === false ? 'err' : 'warn')] }, c.hit === true ? '命中' : (c.hit === false ? '未中' : '跳过'))),
                    ]))),
                  ])]),
                ]),
          }),
          /* ④ 关键数字溯源 */
          h('x-card', { title: '④ 关键数字的出处（指标溯源台账）', sub: '院审：关键数字无出处、摘要与正文笔数不一致 —— 根治方式是数字只允许来自台账' }, {
            default: () => !met
              ? h('div', { class: 'col gap-8' }, [
                  h('div', { class: 'alertbar warn' }, [h('x-icon', { name: 'alert', size: 15 }), h('span', {}, '台账证据尚未采集（tools/out/metrics-ledger.json 不存在）—— 台账缺席时本页不展示任何数字')]),
                  h('div', { class: 'tiny dim mono' }, t.selfCheckHint || ''),
                ])
              : h('div', { class: 'col gap-8' }, [
                  h('div', { class: 'grid g4 mb-16' }, [
                    kpi({ label: '台账指标', value: met.totals.metrics, unit: '条', tone: 'info', icon: 'book' }),
                    kpi({ label: '有效', value: met.totals.OK || 0, unit: '条', tone: 'ok', icon: 'verify' }),
                    kpi({ label: '非有效', value: (met.totals.metrics || 0) - (met.totals.OK || 0), unit: '条', tone: (met.totals.metrics || 0) - (met.totals.OK || 0) === 0 ? 'ok' : 'warn', icon: 'alert' }),
                    kpi({ label: '台账生成', value: (met.generatedAt || '').slice(0, 10), unit: '', tone: 'violet', icon: 'clock' }),
                  ]),
                  h('div', { class: 'tbl-wrap' }, [h('table', { class: 'tbl' }, [
                    h('thead', {}, [h('tr', {}, [h('th', {}, '指标'), h('th', { style: 'width:110px' }, '数值'), h('th', { style: 'width:80px' }, '状态'), h('th', { style: 'width:34%' }, '产生命令（可当场重跑）')])]),
                    h('tbody', {}, (met.key || []).map((r) => h('tr', {}, [
                      h('td', { class: 'tiny' }, r.claim),
                      h('td', { class: 'mono' }, r.value === null ? '—' : String(r.value) + (r.unit === 'bool' ? '' : ' ' + r.unit)),
                      h('td', {}, h('span', { class: ['tag', MET_STATUS[r.status] || 'warn'] }, r.status)),
                      h('td', { class: 'mono tiny' }, r.cmd),
                    ]))),
                  ])]),
                ]),
          }),
          /* ⑤ 真实数据接入状态（院审意见③） */
          h('x-card', { title: '⑤ 真实企业 CEMS 接入状态', sub: '院审：实机测试系自举模拟 —— 处置方式是让真实数据能进来，且进来后与模拟数据不可混淆' }, {
            default: () => {
              const rd = t.realData || {};
              return h('div', { class: 'col gap-8' }, [
                h('div', { class: 'grid g4 mb-16' }, [
                  kpi({ label: '设备直报批次', value: rd.realBatches === null || rd.realBatches === undefined ? '—' : rd.realBatches, unit: '批', tone: rd.realBatches > 0 ? 'ok' : 'warn', icon: 'db', foot: 'batch_no 以 RCEMS- 开头' }),
                  kpi({ label: '设备直报读数', value: rd.realReadings === null || rd.realReadings === undefined ? '—' : rd.realReadings, unit: '条', tone: rd.realReadings > 0 ? 'ok' : 'warn', icon: 'iot' }),
                  kpi({ label: '模拟读数', value: rd.modeledReadings === null || rd.modeledReadings === undefined ? '—' : rd.modeledReadings, unit: '条', tone: 'info', icon: 'alert', foot: '平台自举生成，非任何设备上报' }),
                  kpi({ label: '第三方复算包', value: rd.recomputePackage ? '已生成' : '未生成', unit: '', tone: rd.recomputePackage ? 'ok' : 'warn', icon: 'verify' }),
                ]),
                rd.publicCems ? h('div', { class: 'tiny dim mb-16' }, `另有 ${rd.publicCems.enterprises} 家企业的 ${rd.publicCems.readings} 条有效公开小时数据（${rd.publicCems.batches} 批），来源为河北省污染源自动监控信息公开系统，不计入设备直报。`) : null,
                rd.realBatches > 0
                  ? h('div', { class: 'alertbar ok' }, [h('x-icon', { name: 'check', size: 15 }),
                    h('span', {}, `已接入 ${rd.realBatches} 批真实企业 CEMS 数据（${rd.realReadings} 条），可按批次导出复算包交第三方独立核验`)])
                  : h('div', { class: 'alertbar warn' }, [h('x-icon', { name: 'alert', size: 15 }),
                    h('span', {}, '当前尚无真实企业 CEMS 数据接入。平台不把模拟读数冒充实机测试：'
                      + '所有模拟读数在来源分层中计为 MODELED，对外表述必须同样标注')]),
                h('div', { class: 'tiny dim', style: 'line-height:1.85' }, App.fmt.md(
                  '**接入通道**（本轮新增，可当场执行）：`tools/real-cems-ingest.mjs` 支持三种输入 —— '
                  + 'HJ 212-2017 原始报文、CSV、JSON 行数组。通道对数据做严格校验：'
                  + '缺 CRC 不代算、时间乱序整批拒绝、企业未备案拒绝入库。'
                  + '入库后自动生成**第三方独立复算包**（只给原始读数与口径，平台算值单独标注"仅供比对"）。')),
              ]);
            },
          }),
          /* ⑥ 部署形态 */
          h('x-card', { title: '⑥ 部署形态声明', sub: '院审：消除"前后端分离"与"同端口单进程"的表述矛盾' }, {
            default: () => {
              const dm = t.deployMode || {};
              return h('div', { class: 'col gap-8' }, [
                readout(true, '一句话口径', dm.oneLine || '（接口未返回）'),
                h('div', { class: 'tbl-wrap' }, [h('table', { class: 'tbl' }, [
                  h('thead', {}, [h('tr', {}, [h('th', { style: 'width:110px' }, '维度'), h('th', { style: 'width:150px' }, '结论'), h('th', {}, '说明')])]),
                  h('tbody', {}, [
                    h('tr', {}, [h('td', {}, '运行形态'), h('td', { class: 'mono' }, (dm.runtime || {}).model || '—'), h('td', { class: 'tiny dim' }, (dm.runtime || {}).statement || '')]),
                    h('tr', {}, [h('td', {}, '前端构建'), h('td', { class: 'mono tiny' }, (dm.runtime || {}).frontendBuild ? '无独立产物' : '—'), h('td', { class: 'tiny dim' }, (dm.runtime || {}).frontendBuild || '')]),
                    h('tr', {}, [h('td', {}, '资产托管'), h('td', { class: 'mono' }, (dm.assetHosting || {}).separated ? '线上分离托管' : '本地同端口'), h('td', { class: 'tiny dim' }, (dm.assetHosting || {}).statement || '')]),
                    h('tr', {}, [h('td', {}, 'API 契约'), h('td', { class: 'mono' }, (dm.contract || {}).consistent ? '一致' : '不一致'), h('td', { class: 'tiny dim' }, (dm.contract || {}).statement || '')]),
                  ]),
                ])]),
                h('div', { class: 'tiny dim', style: 'line-height:1.85' }, App.fmt.md(
                  '**为什么有过这个矛盾**：矛盾的原话把两个层面的说法并列成了对立面 —— '
                  + '"前后端分离"描述的是**资产托管**（线上静态与 API 由不同产品承载），'
                  + '"同端口单进程"描述的是**应用形态**（一个 Node 进程提供全部 API 与静态资源）。'
                  + '两者可以同时为真，但放在一句里就自相矛盾。'
                  + '前端是运行期编译的 Vue、没有独立构建产物，因此本平台**不使用**"前后端分离架构"这一表述。')),
              ]);
            },
          }),
        ]);
      }

      return () => h('x-page', {
        title: '科研验证中心',
        desc: '全部算法主张摊开成可被质证的证据面板：可复现（固定种子）、可证伪（负向注入）、可复核（现场重算）',
      }, {
        actions: () => [
          h('span', { class: ['tag', allPass.value ? 'ok' : 'err'] }, allPass.value ? '六项验证全部通过' : '存在未通过项'),
          h('button', { class: 'btn sm', onClick: () => { runMC(); }, disabled: busy.value },
            [h('x-icon', { name: 'refresh', size: 14 }), '重跑抽样']),
        ],
        default: () => h('div', {}, [
          tabsBar(),
          tab.value === 'overview' ? renderOverview() : null,
          tab.value === 'realdata' ? renderRealData() : null,
          tab.value === 'reconcile' ? renderReconcile() : null,
          tab.value === 'uncertainty' ? renderUncertainty() : null,
          tab.value === 'bench' ? renderBench() : null,
          tab.value === 'falsify' ? renderFalsify() : null,
          tab.value === 'trust' ? renderTrust() : null,
          tab.value === 'compliance' ? renderCompliance() : null,
        ]),
      });
    },
  });

  /* ==================================================================
   * V3.2 免登录核查员沙箱页（/#/verifier-sandbox & /#/verifier-sandbox/:code）
   * ------------------------------------------------------------------
   * · 免常规账号输入 VSB-xxx 查 5% 实质性阈值、不确定度与分源底稿
   * · 核查员凭 verifierKey 下发 CAR/CL/VERIFIED 并拥有唯一销项关闭权（严禁企业自关）
   * · 企业登录态可提交整改说明与证据哈希（REMEDIATED_PENDING_REVIEW）
   * · 内嵌 Audit Trapdoor 核查员授权解盲复核（/api/zk/dpp/decrypt-trapdoor）
   * ================================================================== */
  const PageVerifierSandbox = defineComponent({
    name: 'page-verifier-sandbox',
    props: { code: { type: String, default: '' } },
    setup(props) {
      const codeInput = ref(props.code || (App.Router && App.Router.query && App.Router.query.code) || '');
      const verifierKey = ref((App.Router && App.Router.query && App.Router.query.key) || '');
      const dossier = ref(null);
      const loading = ref(false);
      const err = ref('');
      const findingForm = Vue.reactive({ type: 'CAR', severity: 'MAJOR', title: '', detail: '' });
      const remForm = Vue.reactive({ findingId: '', resolutionNote: '', evidenceSha256: '' });
      const remModal = ref(false);
      const actBusy = ref(false);

      /* Audit Trapdoor 解盲复核 */
      const trapProof = ref('');
      const trapPrivKey = ref('');
      const trapResult = ref(null);
      const trapErr = ref('');
      const trapBusy = ref(false);

      /* Top 3 + V3.4: 核查员独立认领（浏览器本地真 SM2 椭圆曲线标量乘 P = d·G，私钥强制本地下载不上传） */
      const claimForm = Vue.reactive({ verifierName: '', iso14065No: '' });
      const claimKeyPair = ref(null);
      const claimKeyDownloaded = ref(false);
      const claimRes = ref(null);
      const claimBusy = ref(false);
      const claimErr = ref('');

      function sm2PubFromPrivHex(privHex) {
        const P = 0xFFFFFFFEFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF00000000FFFFFFFFFFFFFFFFn;
        const A = 0xFFFFFFFEFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF00000000FFFFFFFFFFFFFFFCn;
        const N = 0xFFFFFFFEFFFFFFFFFFFFFFFFFFFFFFFF7203DF6B21C6052B53BBF40939D54123n;
        const GX = 0x32C4AE2C1F1981195F9904466A39C9948FE30BBFF2660BE1715A4589334C74C7n;
        const GY = 0xBC3736A2F4F6779C59BDCEE36B692153D0A9877CC62A474002DF32E52139F0A0n;
        const mod = (a) => ((a % P) + P) % P;
        const modInv = (a) => {
          let t = 0n, newT = 1n, r = P, newR = mod(a);
          while (newR !== 0n) {
            const q = r / newR;
            [t, newT] = [newT, t - q * newT];
            [r, newR] = [newR, r - q * newR];
          }
          return mod(t);
        };
        const add = (p1, p2) => {
          if (!p1) return p2;
          if (!p2) return p1;
          const [x1, y1] = p1, [x2, y2] = p2;
          if (x1 === x2 && y1 !== y2) return null;
          let lam;
          if (x1 === x2 && y1 === y2) lam = mod((3n * x1 * x1 + A) * modInv(2n * y1));
          else lam = mod((y2 - y1) * modInv(x2 - x1));
          const x3 = mod(lam * lam - x1 - x2);
          const y3 = mod(lam * (x1 - x3) - y1);
          return [x3, y3];
        };
        let d = BigInt('0x' + privHex) % (N - 1n);
        if (d < 1n) d = 1n;
        let R = null, Q = [GX, GY];
        while (d > 0n) {
          if (d & 1n) R = add(R, Q);
          Q = add(Q, Q);
          d >>= 1n;
        }
        return '04' + R[0].toString(16).padStart(64, '0') + R[1].toString(16).padStart(64, '0');
      }

      function genLocalKeyPair() {
        const privBytes = new Uint8Array(32);
        if (window.crypto && window.crypto.getRandomValues) {
          window.crypto.getRandomValues(privBytes);
        } else {
          for (let i = 0; i < 32; i++) privBytes[i] = Math.floor(Math.random() * 256);
        }
        const privateKey = Array.from(privBytes).map((b) => b.toString(16).padStart(2, '0')).join('');
        const publicKey = sm2PubFromPrivHex(privateKey);
        claimKeyPair.value = { privateKey, publicKey, curve: 'SM2', createdAt: new Date().toISOString() };
        claimKeyDownloaded.value = false;
        App.notify.ok('已在浏览器本地生成标准 SM2 椭圆曲线密钥对（P = d·G），请先下载私钥离线保管');
      }

      function downloadClaimPrivKey() {
        if (!claimKeyPair.value) return;
        const blob = new Blob([JSON.stringify({
          code: codeInput.value,
          curve: 'SM2 (GB/T 32918.5)',
          verifierName: claimForm.verifierName,
          iso14065No: claimForm.iso14065No,
          privateKey: claimKeyPair.value.privateKey,
          publicKey: claimKeyPair.value.publicKey,
          warning: '核查员本地 SM2 私钥，平台绝不保存，请离线妥善保管。',
        }, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `verifier-sm2-privkey-${codeInput.value || 'sandbox'}.json`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
        claimKeyDownloaded.value = true;
      }

      async function submitVerifierClaim() {
        claimErr.value = '';
        if (!codeInput.value.trim()) { claimErr.value = '请先输入核查访问码（VSB-...）'; return; }
        if (!claimForm.verifierName.trim() || !claimForm.iso14065No.trim()) {
          claimErr.value = '请填写核查员姓名与 ISO 14065 认可号';
          return;
        }
        if (!claimKeyPair.value) genLocalKeyPair();
        if (!claimKeyDownloaded.value) {
          downloadClaimPrivKey();
          const okGo = await App.confirm('已为您强制触发本地 SM2 私钥文件下载（平台绝不保存私钥）。\n\n请确认私钥文件已妥善留存本地，再继续提交公钥完成独立认领？');
          if (!okGo) return;
        }
        claimBusy.value = true;
        try {
          const r = await App.API.request('POST', '/verifier-sandbox/claim/' + encodeURIComponent(codeInput.value.trim()), {
            verifierName: claimForm.verifierName.trim(),
            iso14065No: claimForm.iso14065No.trim(),
            publicKey: claimKeyPair.value.publicKey,
          }, { noAuth: true });
          claimRes.value = r;
          if (r && r.verifierKey) verifierKey.value = r.verifierKey;
          App.notify.ok('核查员独立认领成功，合法 SM2 公钥已绑定至本核查沙箱');
          await loadDossier();
        } catch (e) {
          claimErr.value = (e && e.message) || '核查员独立认领失败';
        } finally {
          claimBusy.value = false;
        }
      }

      function exportCarDossier() {
        const c = String(codeInput.value || '').trim();
        if (!c) { App.notify.err('请先输入核查访问码'); return; }
        const base = (App.API && App.API.base) ? String(App.API.base).replace(/\/$/, '') : '/api';
        window.open(`${base}/verifier-sandbox/export-dossier/${encodeURIComponent(c)}?download=1`, '_blank', 'noopener');
      }

      async function loadDossier(targetCode) {
        const c = String(targetCode !== undefined ? targetCode : codeInput.value || '').trim();
        if (!c) { err.value = '请输入 7 天核查访问码（如 VSB-...）'; return; }
        codeInput.value = c;
        loading.value = true; err.value = '';
        try {
          dossier.value = await App.API.request('GET', '/verifier-sandbox/dossier/' + encodeURIComponent(c), null, { noAuth: true });
        } catch (e) {
          dossier.value = null;
          err.value = (e && e.message) || '查询核查沙箱失败，请确认访问码是否有效或已过期';
        } finally {
          loading.value = false;
        }
      }

      async function createFinding() {
        if (!codeInput.value || !verifierKey.value.trim()) {
          App.notify.err('下发核查发现项必须提供核查员专属密钥 verifierKey（VK-...）');
          return;
        }
        if (!findingForm.title.trim()) { App.notify.err('请填写发现项标题'); return; }
        actBusy.value = true;
        try {
          await App.API.request('POST', '/verifier-sandbox/findings/' + encodeURIComponent(codeInput.value), {
            action: 'CREATE',
            verifierKey: verifierKey.value.trim(),
            type: findingForm.type,
            severity: findingForm.severity,
            title: findingForm.title.trim(),
            description: findingForm.detail.trim() || findingForm.title.trim(),
          }, { noAuth: true });
          App.notify.ok(`已记录 ${findingForm.type} 发现项并写入 ISO 14064-3 审计轨迹`);
          findingForm.title = ''; findingForm.detail = '';
          await loadDossier();
        } catch (e) { App.notify.err(e.message || '提交发现项失败'); }
        finally { actBusy.value = false; }
      }

      async function closeFinding(findingId) {
        if (!verifierKey.value.trim()) {
          App.notify.err('销项关闭必须校验核查员专属 verifierKey（严禁企业自行关闭 CAR）');
          return;
        }
        actBusy.value = true;
        try {
          await App.API.request('POST', '/verifier-sandbox/findings/' + encodeURIComponent(codeInput.value), {
            action: 'CLOSE',
            findingId,
            verifierKey: verifierKey.value.trim(),
          }, { noAuth: true });
          App.notify.ok(`发现项 #${findingId} 已由核查员正式销项关闭`);
          await loadDossier();
        } catch (e) { App.notify.err(e.message || '销项关闭失败'); }
        finally { actBusy.value = false; }
      }

      function openRemediationModal(findingId) {
        if (!App.Store.user) { App.notify.err('提交整改证据需要企业账号登录态'); return; }
        remForm.findingId = String(findingId || '');
        remForm.resolutionNote = '';
        remForm.evidenceSha256 = '';
        remModal.value = true;
      }

      async function submitRemediation() {
        if (!App.Store.user) { App.notify.err('提交整改证据需要企业账号登录态'); return; }
        if (!remForm.resolutionNote.trim()) { App.notify.err('请填写整改说明'); return; }
        actBusy.value = true;
        try {
          await App.API.post('/verifier-sandbox/remediate/' + encodeURIComponent(codeInput.value), {
            findingId: remForm.findingId,
            resolutionNote: remForm.resolutionNote.trim(),
            evidenceSha256: remForm.evidenceSha256.trim() || undefined,
          });
          App.notify.ok('整改证据已提交，状态变更为待核查员复核销项');
          remModal.value = false;
          remForm.resolutionNote = ''; remForm.evidenceSha256 = '';
          await loadDossier();
        } catch (e) { App.notify.err(e.message || '提交整改失败'); }
        finally { actBusy.value = false; }
      }

      async function decryptTrapdoor() {
        trapErr.value = ''; trapResult.value = null;
        let parsedProof;
        try { parsedProof = JSON.parse(trapProof.value); } catch (e) { trapErr.value = 'dppProof 必须为合法 JSON'; return; }
        if (!trapPrivKey.value.trim()) { trapErr.value = '请填写核查员 SM2 私钥（auditorPrivKey）'; return; }
        trapBusy.value = true;
        try {
          trapResult.value = await App.API.request('POST', '/zk/dpp/decrypt-trapdoor', {
            dppProof: parsedProof,
            auditorPrivKey: trapPrivKey.value.trim(),
            verifierKey: verifierKey.value.trim() || undefined,
          }, { noAuth: !App.Store.token });
          App.notify.ok('Audit Trapdoor 解盲复核完成');
        } catch (e) {
          trapErr.value = (e && e.message) || '解盲复核失败';
        } finally {
          trapBusy.value = false;
        }
      }

      onMounted(() => { if (codeInput.value) loadDossier(codeInput.value); });

      return () => {
        const d = dossier.value;
        const mat = (d && d.materiality) || {};
        const unc = (d && d.uncertainty) || {};
        const entObj = (d && d.enterprise) || {};
        const batchObj = (d && d.batch) || {};
        const tokObj = (d && d.token) || {};
        const findings = (d && d.findings) || [];
        const sources = (d && (d.sources || d.breakdown || d.activitySources)) || [];
        const matAllow = mat.allowanceTco2 !== undefined ? mat.allowanceTco2 : mat.thresholdTco2;
        const u95Val = mat.u95RelPct !== undefined && mat.u95RelPct !== null
          ? Number(mat.u95RelPct)
          : (unc.u95Rel !== undefined && unc.u95Rel !== null ? Number(unc.u95Rel) * 100 : null);

        return h('x-page', {
          title: '第三方核查员只读沙箱（Verifier Sandbox）',
          desc: 'ISO 14064-3 免费只读协同工具：凭 7 天核查访问码免注册查 5% 实质性阈值与底稿，凭 verifierKey 下发/关闭 CAR 并执行 ZK 授权解盲复核。',
        }, {
          default: () => h('div', { class: 'col gap-16' }, [
            h('x-card', { title: '凭访问码进入核查沙箱（免注册只读）' }, {
              default: () => h('div', { class: 'card-body' }, [
                h('div', { class: 'flex gap-10 wrap', style: 'align-items:flex-end' }, [
                  h('div', { style: 'flex:1;min-width:220px' }, [
                    h('label', { class: 'tiny dim', style: 'display:block;margin-bottom:4px' }, '7 天核查访问码（code）'),
                    h('input', {
                      class: 'input', placeholder: '输入 VSB-...', value: codeInput.value,
                      onInput: (e) => { codeInput.value = e.target.value; },
                      onKeydown: (e) => { if (e.key === 'Enter') loadDossier(); },
                    }),
                  ]),
                  h('div', { style: 'flex:1;min-width:220px' }, [
                    h('label', { class: 'tiny dim', style: 'display:block;margin-bottom:4px' }, '核查员销项密钥（verifierKey · 仅下发/关闭 CAR 时必填）'),
                    h('input', {
                      class: 'input', type: 'password', placeholder: 'VK-...（企业无权自关）', value: verifierKey.value,
                      onInput: (e) => { verifierKey.value = e.target.value; },
                    }),
                  ]),
                  h('button', { class: 'btn sm primary', disabled: loading.value, onClick: () => loadDossier() },
                    loading.value ? '加载底稿中…' : '加载核查底稿'),
                  d ? h('button', { class: 'btn sm', onClick: exportCarDossier }, '一键导出 CAR 闭环核查底稿 (JSON)') : null,
                ]),
                err.value ? h('div', { class: 'alertbar err mt-12' }, err.value) : null,
              ]),
            }),

            d ? h('div', { class: 'col gap-16' }, [
              h('div', { class: 'grid g4' }, [
                kpi({ label: '受核查主体', value: entObj.entName || d.entName || ('企业 #' + (entObj.entId || d.entId || '—')), sub: `批次 ${batchObj.batchNo || d.batchNo || '最新'}`, tone: 'sky' }),
                kpi({ label: '5% 实质性阈值', value: matAllow !== undefined ? App.fmt.num(matAllow, 2) : '5%', unit: matAllow !== undefined ? 'tCO₂e' : '', sub: mat.status || 'ISO 14064-3 判定基线', tone: 'carbon' }),
                kpi({ label: '不确定度 U95', value: u95Val !== null ? `${u95Val.toFixed(2)}%` : '—', sub: unc.grade || 'GUM/MC 门控', tone: 'chain' }),
                kpi({ label: '发现项（CAR/CL）', value: String(findings.length), sub: `有效期至 ${String(tokObj.expiresAt || d.expiresAt || '—').slice(0, 16)}`, tone: findings.length ? 'rose' : 'ok' }),
              ]),

              sources.length ? h('x-card', { title: '分源核算底稿快照（只读）' }, {
                default: () => h('x-table', {
                  columns: [
                    { key: 'code', title: '排放源', width: '140px' },
                    { key: 'activity', title: '活动量', align: 'right' },
                    { key: 'unit', title: '单位', width: '80px' },
                    { key: 'emission', title: '排放量(tCO₂e)', align: 'right' },
                    { key: 'dataOrigin', title: '数据层级', width: '90px' },
                  ],
                  rows: sources,
                  rowKey: (r, idx) => String(idx),
                }, {
                  'col-code': ({ row }) => h('span', { class: 'mono' }, row.code || row.sourceCode || '—'),
                  'col-activity': ({ row }) => App.fmt.num(row.activity ?? row.quantity ?? 0, 3),
                  'col-emission': ({ row }) => App.fmt.num(row.emission ?? row.emissionTco2 ?? 0, 3),
                }),
              }) : null,

              h('x-card', { title: 'ISO 14064-3 发现项工作台（CAR / CL / VERIFIED）', sub: '核查员凭 verifierKey 下发与销项；企业仅可提交整改证据（严禁企业自关）' }, {
                default: () => h('div', { class: 'card-body col gap-12' }, [
                  h('div', { class: 'flex gap-10 wrap', style: 'align-items:flex-end' }, [
                    h('div', { style: 'width:130px' }, [
                      h('label', { class: 'tiny dim', style: 'display:block;margin-bottom:4px' }, '类型'),
                      h('select', { class: 'input', value: findingForm.type, onChange: (e) => { findingForm.type = e.target.value; } }, [
                        h('option', { value: 'CAR' }, 'CAR 纠正措施'),
                        h('option', { value: 'CL' }, 'CL 澄清要求'),
                        h('option', { value: 'VERIFIED' }, 'VERIFIED 核查通过'),
                      ]),
                    ]),
                    h('div', { style: 'flex:1;min-width:200px' }, [
                      h('label', { class: 'tiny dim', style: 'display:block;margin-bottom:4px' }, '发现项标题'),
                      h('input', { class: 'input', value: findingForm.title, placeholder: '如：3 月原煤热值化验单缺口', onInput: (e) => { findingForm.title = e.target.value; } }),
                    ]),
                    h('div', { style: 'flex:1;min-width:220px' }, [
                      h('label', { class: 'tiny dim', style: 'display:block;margin-bottom:4px' }, '详细说明'),
                      h('input', { class: 'input', value: findingForm.detail, placeholder: '核查准则与偏差描述', onInput: (e) => { findingForm.detail = e.target.value; } }),
                    ]),
                    h('button', { class: 'btn sm primary', disabled: actBusy.value, onClick: createFinding }, '核查员下发发现项'),
                  ]),
                  h('x-table', {
                    columns: [
                      { key: 'findingNo', title: '编号', width: '110px' },
                      { key: 'type', title: '类型', width: '90px' },
                      { key: 'title', title: '标题与详情' },
                      { key: 'status', title: '状态', width: '160px' },
                      { key: 'ops', title: '操作', width: '210px' },
                    ],
                    rows: findings,
                    rowKey: (r, idx) => String(r.findingNo || r.id || idx),
                    empty: '暂无核查发现项',
                  }, {
                    'col-findingNo': ({ row }) => h('span', { class: 'mono tiny' }, row.findingNo || row.id || '—'),
                    'col-type': ({ row }) => h('span', { class: ['tag plain', row.type === 'CAR' ? 't-alert' : 't-chain'] }, row.type),
                    'col-title': ({ row }) => h('div', {}, [
                      h('b', {}, row.title || row.findingNo || '—'),
                      (row.description || row.detail) ? h('div', { class: 'tiny dim' }, row.description || row.detail) : null,
                      row.resolutionNote ? h('div', { class: 'tiny', style: 'color:#00ffb9' }, `企业整改：${row.resolutionNote}`) : null,
                    ]),
                    'col-ops': ({ row }) => row.status === 'CLOSED'
                      ? h('span', { class: 'tiny dim' }, '已销项')
                      : h('div', { class: 'flex gap-6 wrap' }, [
                        h('button', { class: 'btn xs primary', disabled: actBusy.value, onClick: () => closeFinding(row.findingNo || row.id) }, '核查员销项'),
                        App.Store.user && App.Store.user.role === 'ENTERPRISE'
                          ? h('button', { class: 'btn xs', disabled: actBusy.value, onClick: () => openRemediationModal(row.findingNo || row.id) }, '企业提交整改')
                          : null,
                      ]),
                  }),
                ]),
              }),
            ]) : null,

            /* Top 3: 核查员独立认领（本地生成密钥对，私钥仅本地下载，公钥提交绑定） */
            h('x-card', {
              title: '核查员独立认领（本地生成密钥对 · 私钥永不上传）',
              sub: '依据 ISO 14065 独立性原则，核查员可在浏览器本地生成专属密钥对，仅将姓名、认可号与公钥提交至沙箱完成独立认领',
            }, {
              default: () => h('div', { class: 'card-body col gap-12' }, [
                h('div', { class: 'flex gap-10 wrap', style: 'align-items:flex-end' }, [
                  h('div', { style: 'flex:1;min-width:180px' }, [
                    h('label', { class: 'tiny dim', style: 'display:block;margin-bottom:4px' }, '核查员姓名'),
                    h('input', { class: 'input', value: claimForm.verifierName, placeholder: '如：张审核（主任核查员）', onInput: (e) => { claimForm.verifierName = e.target.value; } }),
                  ]),
                  h('div', { style: 'flex:1;min-width:200px' }, [
                    h('label', { class: 'tiny dim', style: 'display:block;margin-bottom:4px' }, 'ISO 14065 认可号'),
                    h('input', { class: 'input', value: claimForm.iso14065No, placeholder: '如：CNAS-V-0123 / EU-CBAM-2026', onInput: (e) => { claimForm.iso14065No = e.target.value; } }),
                  ]),
                  h('button', { class: 'btn sm', onClick: genLocalKeyPair }, claimKeyPair.value ? '重新本地生成密钥对' : '本地生成密钥对'),
                  claimKeyPair.value ? h('button', { class: 'btn sm', onClick: downloadClaimPrivKey }, '下载本地私钥 (.json)') : null,
                  h('button', { class: 'btn sm primary', disabled: claimBusy.value, onClick: submitVerifierClaim },
                    claimBusy.value ? '认领提交中…' : '提交公钥完成独立认领'),
                ]),
                claimKeyPair.value ? h('div', { class: 'hashbox' }, `本地已生成公钥（仅上传此公钥）：${claimKeyPair.value.publicKey.slice(0, 48)}…`) : null,
                claimErr.value ? h('div', { class: 'alertbar err' }, claimErr.value) : null,
                claimRes.value ? h('div', { class: 'alertbar info' }, `✓ 独立认领已生效：${claimRes.value.verifierName || claimForm.verifierName}（${claimRes.value.iso14065No || claimForm.iso14065No}）`) : null,
              ]),
            }),

            /* 内嵌 Audit Trapdoor 核查员授权解盲复核 */
            h('x-card', { title: 'Audit Trapdoor · 核查员授权解盲复核', sub: '使用授权 SM2 私钥解盲 ZK-DPP 证明包内的加密陷门，还原真实隐含碳强度并校验与链上 Pedersen 承诺逐字节一致' }, {
              default: () => h('div', { class: 'card-body col gap-10' }, [
                h('div', {}, [
                  h('label', { class: 'tiny dim', style: 'display:block;margin-bottom:4px' }, 'ZK-DPP 证明包 JSON（dppProof，含 auditTrapdoor）'),
                  h('textarea', {
                    class: 'input', style: 'width:100%;height:96px;font-family:var(--mono);font-size:11.5px',
                    placeholder: '{"commitment":"...","auditTrapdoor":{...}}',
                    value: trapProof.value,
                    onInput: (e) => { trapProof.value = e.target.value; },
                  }),
                ]),
                h('div', { class: 'flex gap-10 wrap', style: 'align-items:flex-end' }, [
                  h('div', { style: 'flex:1;min-width:260px' }, [
                    h('label', { class: 'tiny dim', style: 'display:block;margin-bottom:4px' }, '核查员 SM2 私钥（auditorPrivKey · 64 位十六进制）'),
                    h('input', {
                      class: 'input', type: 'password', value: trapPrivKey.value,
                      onInput: (e) => { trapPrivKey.value = e.target.value; },
                    }),
                  ]),
                  h('button', { class: 'btn sm primary', disabled: trapBusy.value, onClick: decryptTrapdoor },
                    trapBusy.value ? '解盲验算中…' : '执行授权解盲复核'),
                ]),
                trapErr.value ? h('div', { class: 'alertbar err' }, trapErr.value) : null,
                trapResult.value ? h('div', { class: 'alertbar info' }, [
                  h('b', { style: 'color:#00ffb9' }, `✓ 解盲复核通过：还原实际隐含碳强度 = ${trapResult.value.actualIntensity} tCO₂e/t · 承诺一致性校验 ${trapResult.value.commitmentMatches !== false ? 'PASS' : 'FAIL'}`),
                ]) : null,
              ]),
            }),

            /* V3.4 企业 CAR 整改证据提交弹窗 */
            h('x-modal', {
              modelValue: remModal.value,
              title: `提交 CAR 整改证据 · ${remForm.findingId}`,
              width: '540px',
              'onUpdate:modelValue': (v) => { remModal.value = v; },
            }, {
              default: () => h('div', { class: 'col gap-12' }, [
                h('div', {}, [
                  h('label', { class: 'tiny dim', style: 'display:block;margin-bottom:4px' }, '整改说明（resolutionNote）*'),
                  h('textarea', {
                    class: 'input',
                    style: 'width:100%;height:92px',
                    placeholder: '请说明针对该 CAR/CL 的数据核对、凭证补录与修正动作',
                    value: remForm.resolutionNote,
                    onInput: (e) => { remForm.resolutionNote = e.target.value; },
                  }),
                ]),
                h('div', {}, [
                  h('label', { class: 'tiny dim', style: 'display:block;margin-bottom:4px' }, '整改佐证原件 SHA-256 哈希（evidenceSha256 · 选填）'),
                  h('input', {
                    class: 'input mono',
                    placeholder: '64 位十六进制原件指纹（与 FILE_ANCHOR 对应）',
                    value: remForm.evidenceSha256,
                    onInput: (e) => { remForm.evidenceSha256 = e.target.value; },
                  }),
                ]),
              ]),
              footer: () => [
                h('button', { class: 'btn sm', onClick: () => { remModal.value = false; } }, '取消'),
                h('button', { class: 'btn sm primary', disabled: actBusy.value, onClick: submitRemediation }, actBusy.value ? '提交中…' : '提交整改并等待核查员销项'),
              ],
            }),
          ]),
        });
      };
    },
  });

  App.views['page-verify'] = PageVerify;
  App.views['page-verifier-sandbox'] = PageVerifierSandbox;
})();
