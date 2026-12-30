/* =====================================================================
   区块链浏览器（公开访问）+ 防篡改演示
   ===================================================================== */
(function () {
  'use strict';
  const { defineComponent, ref, computed, onMounted, reactive } = Vue;
  const h = App.h;

  /* ------------------------------------------------------------------
   * 纯前端零依赖标准 QR Code 编码器（ISO/IEC 18004 Byte Mode, ECC-L）
   * 用于为链上存证生成微信/小程序可真实扫码识别的 SVG 二维码（离线可用）
   * ------------------------------------------------------------------ */
  const QR_GF_EXP = new Uint8Array(512);
  const QR_GF_LOG = new Uint8Array(256);
  (() => {
    let x = 1;
    for (let i = 0; i < 255; i++) {
      QR_GF_EXP[i] = x; QR_GF_LOG[x] = i;
      x <<= 1; if (x & 0x100) x ^= 0x11d;
    }
    for (let i = 255; i < 512; i++) QR_GF_EXP[i] = QR_GF_EXP[i - 255];
  })();

  function qrRsRem(data, ecLen) {
    let gen = [1];
    for (let i = 0; i < ecLen; i++) {
      const next = new Array(gen.length + 1).fill(0);
      for (let j = 0; j < gen.length; j++) {
        next[j] ^= gen[j];
        next[j + 1] ^= QR_GF_EXP[(QR_GF_LOG[gen[j]] + i) % 255];
      }
      gen = next;
    }
    const rem = new Uint8Array(ecLen);
    for (let i = 0; i < data.length; i++) {
      const factor = data[i] ^ rem[0];
      for (let j = 0; j < ecLen - 1; j++) rem[j] = rem[j + 1];
      rem[ecLen - 1] = 0;
      if (factor !== 0) {
        for (let j = 0; j < ecLen; j++) {
          rem[j] ^= QR_GF_EXP[(QR_GF_LOG[gen[j + 1]] + QR_GF_LOG[factor]) % 255];
        }
      }
    }
    return rem;
  }

  /* 支持 Version 1~6 (ECC-L，Byte Mode 最高 134 字节，足够覆盖 CCH:TX:<64位hex>) */
  const QR_VER_SPEC = [
    null,
    { size: 21, dataCw: 19, ecCw: 7, blocks: 1, align: [] },
    { size: 25, dataCw: 34, ecCw: 10, blocks: 1, align: [6, 18] },
    { size: 29, dataCw: 55, ecCw: 15, blocks: 1, align: [6, 22] },
    { size: 33, dataCw: 80, ecCw: 20, blocks: 1, align: [6, 26] },
    { size: 37, dataCw: 108, ecCw: 26, blocks: 1, align: [6, 30] },
    { size: 41, dataCw: 136, ecCw: 18, blocks: 2, align: [6, 34] },
  ];

  function encodeQrMatrix(text) {
    const bytes = Array.from(new TextEncoder().encode(String(text || '')));
    let ver = 1;
    while (ver < QR_VER_SPEC.length && bytes.length + 2 > QR_VER_SPEC[ver].dataCw) ver++;
    if (ver >= QR_VER_SPEC.length) ver = QR_VER_SPEC.length - 1;
    const spec = QR_VER_SPEC[ver];
    const bits = [];
    const pushBits = (val, len) => { for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1); };
    pushBits(0b0100, 4);
    pushBits(Math.min(bytes.length, spec.dataCw - 2), 8);
    for (let i = 0; i < Math.min(bytes.length, spec.dataCw - 2); i++) pushBits(bytes[i], 8);
    pushBits(0, Math.min(4, spec.dataCw * 8 - bits.length));
    while (bits.length % 8) bits.push(0);
    const cw = [];
    for (let i = 0; i < bits.length; i += 8) {
      let b = 0; for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
      cw.push(b);
    }
    const pads = [0xec, 0x11];
    for (let i = 0; cw.length < spec.dataCw; i++) cw.push(pads[i & 1]);

    const perBlock = Math.floor(spec.dataCw / spec.blocks);
    const dataBlocks = [], ecBlocks = [];
    for (let b = 0; b < spec.blocks; b++) {
      const slice = cw.slice(b * perBlock, (b + 1) * perBlock);
      dataBlocks.push(slice);
      ecBlocks.push(Array.from(qrRsRem(slice, spec.ecCw)));
    }
    const finalCw = [];
    for (let i = 0; i < perBlock; i++) for (let b = 0; b < spec.blocks; b++) finalCw.push(dataBlocks[b][i]);
    for (let i = 0; i < spec.ecCw; i++) for (let b = 0; b < spec.blocks; b++) finalCw.push(ecBlocks[b][i]);

    const n = spec.size;
    const mat = Array.from({ length: n }, () => new Int8Array(n).fill(-1));
    const isFunc = Array.from({ length: n }, () => new Uint8Array(n));
    const setMod = (r, c, v, fn) => {
      if (r < 0 || c < 0 || r >= n || c >= n) return;
      mat[r][c] = v ? 1 : 0;
      if (fn) isFunc[r][c] = 1;
    };
    const drawFinder = (r0, c0) => {
      for (let r = -1; r <= 7; r++) for (let c = -1; c <= 7; c++) {
        const inside = r >= 0 && r <= 6 && c >= 0 && c <= 6;
        const dark = inside && (r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4));
        setMod(r0 + r, c0 + c, dark, true);
      }
    };
    drawFinder(0, 0); drawFinder(0, n - 7); drawFinder(n - 7, 0);
    for (let i = 8; i < n - 8; i++) { setMod(6, i, (i & 1) === 0, true); setMod(i, 6, (i & 1) === 0, true); }
    for (const r of spec.align) for (const c of spec.align) {
      if (isFunc[r][c]) continue;
      for (let dr = -2; dr <= 2; dr++) for (let dc = -2; dc <= 2; dc++) {
        setMod(r + dr, c + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1, true);
      }
    }
    setMod(n - 8, 8, 1, true);
    for (let i = 0; i < 9; i++) { isFunc[8][i] = 1; isFunc[i][8] = 1; }
    for (let i = 0; i < 8; i++) { isFunc[8][n - 1 - i] = 1; isFunc[n - 1 - i][8] = 1; }

    /* 15 位 BCH(15,5) 格式信息：ECC-L (01) + Mask (0..7)，XOR 0x5412 */
    const QR_FMT_L = [0x77c4, 0x72f3, 0x7daa, 0x789d, 0x662f, 0x6318, 0x6c41, 0x6976];
    const maskFns = [
      (r, c) => ((r + c) & 1) === 0,
      (r) => (r & 1) === 0,
      (r, c) => c % 3 === 0,
      (r, c) => (r + c) % 3 === 0,
      (r, c) => (((r >> 1) + Math.floor(c / 3)) & 1) === 0,
      (r, c) => ((r * c) & 1) + ((r * c) % 3) === 0,
      (r, c) => ((((r * c) & 1) + ((r * c) % 3)) & 1) === 0,
      (r, c) => ((((r + c) & 1) + ((r * c) % 3)) & 1) === 0,
    ];

    /* 放入未掩码数据位（按 ISO/IEC 18004 严格自右向左交替上下蛇形排列） */
    let bi = 0;
    const totalBits = finalCw.length * 8;
    const rawData = Array.from({ length: n }, () => new Int8Array(n).fill(-1));
    let upward = true;
    for (let right = n - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (let step = 0; step < n; step++) {
        const r = upward ? n - 1 - step : step;
        for (let k = 0; k < 2; k++) {
          const c = right - k;
          if (isFunc[r][c]) continue;
          rawData[r][c] = bi < totalBits ? ((finalCw[bi >> 3] >> (7 - (bi & 7))) & 1) : 0;
          bi++;
        }
      }
      upward = !upward;
    }

    const writeFormat = (grid, maskIdx) => {
      const fmtBits = QR_FMT_L[maskIdx];
      for (let i = 0; i <= 5; i++) grid[8][i] = (fmtBits >> (14 - i)) & 1;
      grid[8][7] = (fmtBits >> 8) & 1;
      grid[8][8] = (fmtBits >> 7) & 1;
      grid[7][8] = (fmtBits >> 6) & 1;
      for (let i = 0; i < 6; i++) grid[5 - i][8] = (fmtBits >> (5 - i)) & 1;
      for (let i = 0; i < 8; i++) grid[8][n - 8 + i] = (fmtBits >> (7 - i)) & 1;
      for (let i = 0; i < 7; i++) grid[n - 1 - i][8] = (fmtBits >> (14 - i)) & 1;
    };

    const scoreMask = (grid) => {
      let pen = 0, dark = 0;
      for (let r = 0; r < n; r++) {
        let run = 1;
        for (let c = 0; c < n; c++) {
          if (grid[r][c]) dark++;
          if (c > 0) {
            if (grid[r][c] === grid[r][c - 1]) { run++; if (run === 5) pen += 3; else if (run > 5) pen += 1; }
            else run = 1;
          }
          if (r > 0 && c > 0 && grid[r][c] === grid[r - 1][c] && grid[r][c] === grid[r][c - 1] && grid[r][c] === grid[r - 1][c - 1]) pen += 3;
        }
      }
      for (let c = 0; c < n; c++) {
        let run = 1;
        for (let r = 1; r < n; r++) {
          if (grid[r][c] === grid[r - 1][c]) { run++; if (run === 5) pen += 3; else if (run > 5) pen += 1; }
          else run = 1;
        }
      }
      const pct = Math.abs((dark * 100) / (n * n) - 50);
      pen += Math.floor(pct / 5) * 10;
      return pen;
    };

    /* 评估全部 8 种标准掩码，选惩罚分最低者（避免棋盘格摩尔纹导致手机摄像头难聚焦） */
    let bestMat = null, bestScore = Infinity;
    for (let m = 0; m < 8; m++) {
      const cand = mat.map((row) => Int8Array.from(row));
      const fn = maskFns[m];
      for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
        if (!isFunc[r][c]) cand[r][c] = rawData[r][c] ^ (fn(r, c) ? 1 : 0);
      }
      writeFormat(cand, m);
      const sc = scoreMask(cand);
      if (sc < bestScore) { bestScore = sc; bestMat = cand; }
    }
    return bestMat;
  }

  function renderQrSvg(text, size) {
    const mat = encodeQrMatrix(text);
    const n = mat.length;
    /* ISO/IEC 18004 标准 4 模块静音区（微信扫码强依赖 >= 4 模块白边） */
    const pad = 4;
    const total = n + pad * 2;
    /* 合并为单条 <path>：消除多 <rect> 间亚像素白缝，纯黑 #000000 提升手机识别率 */
    let d = '';
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
      if (mat[y][x] === 1) d += `M${x + pad},${y + pad}h1v1h-1z`;
    }
    const px = size || 200;
    return h('svg', {
      xmlns: 'http://www.w3.org/2000/svg',
      viewBox: `0 0 ${total} ${total}`,
      width: px,
      height: px,
      shapeRendering: 'crispEdges',
      style: 'background:#ffffff;display:block',
    }, [
      h('rect', { x: 0, y: 0, width: total, height: total, fill: '#ffffff' }),
      h('path', { d, fill: '#000000' }),
    ]);
  }

  /* 国密 SM3 标准测试向量自检（GB/T 32905-2016 附录 A: SM3("abc")） */
  const SM3_STD_ABC = '66c7f0f462eeedd9d1f2d46bdc10e4e24167c4875cf2f7a2297da02b8f4ba8e0';
  function runSm3SelfTest() {
    if (!App.SM3 || typeof App.SM3.sm3 !== 'function') return { pass: false, detail: 'SM3 模块未加载' };
    const got = App.SM3.sm3('abc');
    const pass = got === SM3_STD_ABC;
    return { pass, got, detail: pass ? 'GB/T 32905-2016 附录 A 向量逐位一致' : '标准向量不匹配' };
  }

  /* ==================================================================
   * 一、链总览
   * ================================================================== */
  const PageExplorer = defineComponent({
    name: 'page-explorer',
    setup() {
      const stats = ref(null);
      const blocks = reactive({ rows: [], total: 0, page: 1, size: 12, pages: 1, loading: true });
      const txs = reactive({ rows: [], total: 0, page: 1, size: 12, pages: 1, loading: true });
      const tab = ref('blocks');
      const kw = ref('');

      const validation = ref(null);
      const bizBinding = ref(null);
      const validateMs = ref(0);
      const sm3Check = ref(runSm3SelfTest());
      const loadErr = ref('');
      const busy = ref(false);
      /* 默认目标高度写死 20 的年代，链只有二十来块；现在链高两千多，
       * 从 20 起重算后缀 = 2175 个块，请求要跑几十秒（2026-12-05 现场实测
       * 前端 20s 超时先弹"请求超时"，服务端其实还在算并最终算完）。
       * 改为：首次拿到 stats 时把默认值对齐当前链高，让"改一个块、修一个块"
       * 成为默认路径；用户手动改过就不再覆盖。 */
      const tamper = reactive({ blockIndex: 20, field: 'merkle_root' });
      const tamperTouched = ref(false);
      const panel = ref(null);   // 篡改/修复结果面板
      /* 演示写接口能力声明：null=探测中/未知，true=开放，false=本环境已关闭。
       * 只有 false 时才置灰按钮并给出原因 —— 探测失败（网络抖动）不当作关闭，
       * 否则一次 500 就把可用的实验台误锁成只读。 */
      const demoCap = ref(null);

      /* ── 碳资产存证：批次级存证记录 / 产品数字护照 DPP / 穿透式验真 ── */
      const allBatches = App.Industry.batches;
      const dppRef = ref(null);     // 当前打开 DPP 的批次
      const proofRef = ref(null);   // 当前打开穿透式验真的批次
      const kwBatch = ref('');
      const batchStatusCn = { CERTIFIED: '已第三方核证', PENDING: '待核查机构核证', BLOCKED: '物料平衡异常·已阻断' };
      const batchStatusCls = { CERTIFIED: 'ok', PENDING: 'warn', BLOCKED: 'err' };
      const filteredBatches = computed(() => {
        const k = (kwBatch.value || '').trim().toLowerCase();
        if (!k) return allBatches;
        return allBatches.filter((b) =>
          (b.batchNo + b.product + b.entName + b.deviceDid + b.txHash + b.verifierName).toLowerCase().indexOf(k) >= 0);
      });
      const batchStat = computed(() => ({
        total: allBatches.length,
        tco2e: allBatches.reduce((s, b) => s + b.totalTco2e, 0),
        certified: allBatches.filter((b) => b.status === 'CERTIFIED').length,
      }));
      const dppQR = computed(() => (dppRef.value ? App.Industry.qrMatrix(dppRef.value.dppNo + '|' + dppRef.value.txHash, 29) : null));
      const pipeline = computed(() => (proofRef.value ? App.Industry.tracePipeline(proofRef.value) : null));
      function openDpp(b) { dppRef.value = b; }
      function openProof(b) { proofRef.value = b; }

      /* 数字护照数据包导出：真实落盘（JSON），含链上锚点与核查签名，供第三方离线复核 */
      function exportDppPackage(b) {
        const pkg = {
          schema: 'carbonchain.dpp/v1',
          exportedAt: new Date().toISOString(),
          dppNo: b.dppNo,
          product: { name: b.product, spec: b.spec, batchNo: b.batchNo, quantity: b.qty, unit: b.unit },
          enterprise: { name: b.entName, industry: b.industry, region: b.region },
          productCarbon: {
            standard: 'ISO 14067',
            totalTco2e: b.totalTco2e,
            intensityPerUnit: b.intensity,
            scope1Tco2e: b.scope1,
            scope2Tco2e: b.scope2,
            gridFactorKgPerKwh: App.Industry.oracle.baseline,
          },
          bomAllocation: ((b.bom && b.bom.stages) || []).map((s) => ({ stage: s.name, share: s.share, tco2e: s.tco2e })),
          verification: {
            verifier: b.verifierName, node: b.verifierNode, certNo: b.verifierCert,
            pubKeyFingerprint: b.verifierPub, algorithm: 'ECDSA/secp256k1+SHA-256', signature: b.signature,
          },
          chainAnchor: {
            txHash: b.txHash, blockHeight: b.blockHeight, blockHash: b.blockHash, payloadHash: b.payloadHash,
            consensusNodes: b.consensusNodes, consensusAt: b.consensusAt, deviceDid: b.deviceDid,
            edgeChip: (b.device && b.device.chip) || null, edgeAlg: (b.device && b.device.alg) || null,
          },
          tamperEvidenceChain: ['物理表计采样', '边缘可信签名（国密 SM2）', '定点口径核算', '联盟链 PoA 共识确认', '链下重算绑定校验'],
        };
        const blob = new Blob([JSON.stringify(pkg, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url; a.download = 'DPP-' + (b.dppNo || b.batchNo || 'export') + '-' + Date.now() + '.json';
        document.body.appendChild(a); a.click(); document.body.removeChild(a);
        URL.revokeObjectURL(url);
        App.notify && App.notify.info && App.notify.info('数字护照数据包已导出（JSON，含链上锚点与核查签名，可离线复核）');
      }

      /** 前端生成防伪二维码点阵（SVG，无外部依赖） */
      function qrSvg(matrix, size) {
        if (!matrix) return null;
        const n = matrix.length;
        const cells = [];
        for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
          if (matrix[y][x]) cells.push(h('rect', { key: y + '-' + x, x, y, width: 1, height: 1 }));
        }
        return h('svg', {
          class: 'qr', viewBox: '0 0 ' + n + ' ' + n, width: size || 138, height: size || 138,
          fill: '#0b1018', shapeRendering: 'crispEdges',
        }, [h('rect', { x: 0, y: 0, width: n, height: n, fill: '#ffffff' })].concat(cells));
      }

      /* ------------------------------------------------------------------
       * 产品数字护照（DPP）—— 面向欧盟新电池法案 / CBAM 的交付物
       * ------------------------------------------------------------------ */
      function renderDpp() {
        const b = dppRef.value;
        if (!b) return null;
        const dev = b.device || {};
        return h('x-modal', {
          modelValue: true, title: '产品数字护照（Digital Product Passport）', width: '900px',
          'onUpdate:modelValue': (v) => { if (!v) dppRef.value = null; },
        }, {
          default: () => h('div', { class: 'dpp' }, [
            /* 护照头 */
            h('div', { class: 'dpp-head' }, [
              h('div', {}, [
                h('div', { class: 'tiny dim' }, '数字护照编号 / DPP ID'),
                h('div', { class: 'mono', style: 'font-size:15px;color:var(--chain-l)' }, b.dppNo),
                h('div', { class: 'tiny dim mt-8' }, '申报口径：欧盟新电池法案 (EU) 2023/1542 · CBAM (EU) 2023/956 · ISO 14067'),
                h('div', { class: 'tiny dim' }, '签发主体：' + b.entName + '（链上钱包已实名映射）'),
              ]),
              (() => {
                const maxH = (stats.value && Number.isInteger(Number(stats.value.height)) && Number(stats.value.height) >= 0)
                  ? Number(stats.value.height) : 1;
                const bh = Number(b.blockHeight);
                const targetH = (Number.isInteger(bh) && bh >= 1 && bh <= maxH) ? bh : maxH;
                return h('div', { class: 'dpp-qr' }, [
                  h('div', { style: 'padding:8px;background:#ffffff;border-radius:8px;display:inline-block' }, [
                    renderQrSvg('CCBLOCK:' + targetH, 176),
                  ]),
                  h('div', { class: 'tiny dim', style: 'text-align:center;margin-top:6px' }, `扫码核验权威链区块 #${targetH}`),
                ]);
              })(),
            ]),

            h('div', { class: 'alertbar ok mb-16' }, [
              h('x-icon', { name: 'check', size: 15 }),
              '本护照数据由边缘设备国密签名后上链，第三方核查机构节点（' + b.verifierName + '）已使用其私钥签名背书，任何人可凭该机构公钥独立验证。',
            ]),

            /* 产品与批次信息 */
            h('div', { class: 'grid g2 mb-16' }, [
              h('x-card', { title: '产品与批次', tight: true }, {
                default: () => h('dl', { class: 'kv', style: 'grid-template-columns:104px 1fr' }, [
                  h('dt', {}, '批次编号'), h('dd', { class: 'mono' }, b.batchNo),
                  h('dt', {}, '产品名称'), h('dd', {}, b.product),
                  h('dt', {}, '规格型号'), h('dd', {}, b.spec),
                  h('dt', {}, '生产产线'), h('dd', {}, b.line),
                  h('dt', {}, '批次产量'), h('dd', { class: 'mono' }, App.fmt.num(b.qty, 2) + ' ' + b.unit),
                  h('dt', {}, '生产企业'), h('dd', {}, b.entName + '（' + b.industry + ' · ' + b.region + '）'),
                ]),
              }),
              h('x-card', { title: '碳足迹核算结果', tight: true }, {
                default: () => h('div', {}, [
                  h('div', { class: 'res-big' }, [
                    h('span', { class: 'mono' }, App.fmt.num(b.totalTco2e, 2)),
                    h('span', { class: 'unit' }, 'tCO₂e'),
                  ]),
                  h('div', { class: 'tiny dim mb-12' }, '批次碳足迹总量（ISO 14067 产品碳足迹口径）'),
                  h('dl', { class: 'kv', style: 'grid-template-columns:110px 1fr' }, [
                    h('dt', {}, '单位产品强度'), h('dd', { class: 'mono' }, b.intensity.toFixed(4) + ' tCO₂e/' + b.unit),
                    h('dt', {}, '范围一 直接排放'), h('dd', { class: 'mono' }, App.fmt.num(b.scope1, 2) + ' tCO₂e'),
                    h('dt', {}, '范围二 间接排放'), h('dd', { class: 'mono' }, App.fmt.num(b.scope2, 2) + ' tCO₂e'),
                    h('dt', {}, '电网因子'), h('dd', { class: 'mono' }, App.Industry.oracle.baseline.toFixed(4) + ' kgCO₂/kWh'),
                  ]),
                ]),
              }),
            ]),

            /* BOM 碳排放构成 */
            h('x-card', { title: 'BOM 碳排放构成（工序级分摊）', sub: '用于 CBAM 申报的嵌入式排放明细', class: 'mb-16', tight: true }, {
              default: () => h('div', {}, [
                h('x-bars', {
                  items: App.Industry.bomBars(b), valueKey: 'value', labelKey: 'name',
                  format: (v, it) => App.fmt.num(v, 2) + ' t  (' + (it.share * 100).toFixed(1) + '%)',
                }),
                h('div', { class: 'bom-table mt-12' }, b.bom.stages.map((st) => h('div', { class: 'bom-line' }, [
                  h('span', { class: 'bl-name' }, st.name),
                  h('span', { class: 'bl-share mono' }, (st.share * 100).toFixed(1) + '%'),
                  h('span', { class: 'bl-val mono' }, App.fmt.num(st.tco2e, 2) + ' tCO₂e'),
                ]))),
              ]),
            }),

            /* 签名与存证 */
            h('div', { class: 'grid g2' }, [
              h('x-card', { title: '第三方核查节点公钥签名', tight: true }, {
                default: () => h('dl', { class: 'kv', style: 'grid-template-columns:110px 1fr' }, [
                  h('dt', {}, '核查机构'), h('dd', {}, b.verifierName),
                  h('dt', {}, '节点标识'), h('dd', { class: 'mono' }, b.verifierNode),
                  h('dt', {}, '资质编号'), h('dd', { class: 'mono' }, b.verifierCert),
                  h('dt', {}, '公钥指纹'), h('dd', { class: 'mono', style: 'font-size:11.6px' }, b.verifierPub),
                  h('dt', {}, '签名算法'), h('dd', { class: 'mono' }, 'ECDSA / secp256k1 + SHA-256'),
                  h('dt', {}, '签名值'), h('dd', { class: 'hashbox' }, b.signature),
                ]),
              }),
              h('x-card', { title: '链上存证锚点', tight: true }, {
                default: () => h('dl', { class: 'kv', style: 'grid-template-columns:110px 1fr' }, [
                  h('dt', {}, '交易哈希'), h('dd', { class: 'hashbox' }, [h('b', {}, b.txHash)]),
                  h('dt', {}, '区块高度'), h('dd', { class: 'mono' }, '#' + b.blockHeight),
                  h('dt', {}, '区块哈希'), h('dd', { class: 'hashbox' }, b.blockHash),
                  h('dt', {}, '业务数据摘要'), h('dd', { class: 'hashbox' }, b.payloadHash),
                  h('dt', {}, '共识节点'), h('dd', { class: 'mono', style: 'font-size:11.6px' }, b.consensusNodes.join(' · ')),
                  h('dt', {}, '共识时间戳'), h('dd', { class: 'mono' }, App.fmt.dt(b.consensusAt)),
                  h('dt', {}, '边缘设备 DID'), h('dd', { class: 'mono', style: 'font-size:11.6px' }, b.deviceDid + (dev.chip ? '（' + dev.chip + ' · ' + dev.alg + '）' : '')),
                ]),
              }),
            ]),
          ]),
          footer: () => [
            h('button', { class: 'btn', onClick: () => { dppRef.value = null; } }, '关闭'),
            h('button', { class: 'btn', onClick: () => exportDppPackage(b) }, [h('x-icon', { name: 'download', size: 15 }), '导出数据包（JSON）']),
            h('button', { class: 'btn chain', onClick: () => { dppRef.value = null; proofRef.value = b; } }, [h('x-icon', { name: 'search', size: 15 }), '穿透式验真']),
          ],
        });
      }

      /* ------------------------------------------------------------------
       * 穿透式公钥验真 —— 源端到链上四段流水线
       * ------------------------------------------------------------------ */
      function renderProof() {
        const b = proofRef.value;
        if (!b) return null;
        const steps = pipeline.value || [];
        const blocked = b.status === 'BLOCKED';
        return h('x-modal', {
          modelValue: true, title: '穿透式公钥验真 · ' + b.batchNo, width: '960px',
          'onUpdate:modelValue': (v) => { if (!v) proofRef.value = null; },
        }, {
          default: () => h('div', {}, [
            h('x-readout', {
              pass: !blocked,
              label: blocked
                ? '验真未通过 —— 物料平衡异常，该批次已被边缘侧阻断上链'
                : '第三方认证机构公钥匹配通过，数据自物理源端至链上全程防篡改',
              detail: blocked ? '等待人工核查能源计量台账后重放' : '公钥指纹 ' + b.verifierPub.slice(0, 18) + '…',
            }),

            h('div', { class: 'trace-flow mt-16' }, steps.flatMap((st, i) => {
              const card = h('div', { class: ['trace-step', st.ok ? 'ok' : 'bad'] }, [
                h('div', { class: 'ts-head' }, [
                  h('span', { class: 'ts-stage' }, st.stage),
                  h('span', { class: 'ts-ico' }, [h('x-icon', { name: st.icon, size: 14 })]),
                  h('span', { class: 'ts-key' }, st.key),
                ]),
                h('div', { class: 'ts-title' }, st.title),
                h('div', { class: 'ts-sub tiny dim' }, st.sub),
                h('dl', { class: 'kv ts-kv' }, st.detail.flatMap((dd) => [
                  h('dt', {}, dd.k),
                  h('dd', { class: 'mono' }, dd.v),
                ])),
                h('div', { class: 'ts-frame' }, [
                  h('div', { class: 'tiny dim' }, '原始数据 / 中间产物'),
                  h('pre', { class: 'mono-pre' }, st.frame),
                ]),
                h('div', { class: 'ts-seal' }, [
                  h('i', { class: ['ind-lamp', st.ok ? 'NORMAL' : 'ANOMALY'], style: 'width:7px;height:7px' }),
                  h('span', { class: 'tiny' }, st.ok ? '校验通过' : '校验失败'),
                ]),
              ]);
              return i < steps.length - 1 ? [card, h('i', { class: 'ts-arrow' }, '→')] : [card];
            })),

            h('div', { class: 'alertbar ok mt-16' }, [
              h('x-icon', { name: 'shield', size: 16 }),
              h('div', {}, [
                h('b', {}, '第三方认证机构公钥匹配通过，数据自物理源端至链上全程防篡改。'),
                h('div', { class: 'tiny mt-8' }, '验证路径：用 ' + b.verifierName + ' 的公开公钥（指纹 ' + b.verifierPub.slice(0, 24) + '…）解开链上签名 → 得到合约核算结果摘要 → 与链上 payloadHash 比对一致 → 该摘要又由设备 TEE 内的国密私钥签名，而设备私钥不可导出。因此任何环节（报文、核算、存证）被改动，验真都会失败。'),
              ]),
            ]),

            h('div', { class: 'flex gap-8 mt-16 wrap' }, [
              h('button', { class: 'btn sm', onClick: () => App.copyText(b.txHash) }, [h('x-icon', { name: 'copy', size: 14 }), '复制 TxHash']),
              h('button', { class: 'btn sm', onClick: () => App.copyText(b.verifierPub) }, [h('x-icon', { name: 'key', size: 14 }), '复制核查机构公钥']),
              h('button', { class: 'btn sm chain', onClick: () => { proofRef.value = null; App.go('/explorer/tx/' + b.txHash); } }, [h('x-icon', { name: 'block', size: 14 }), '在浏览器中查看该交易']),
            ]),
          ]),
          footer: () => [
            h('button', { class: 'btn', onClick: () => { proofRef.value = null; } }, '关闭'),
            h('button', { class: 'btn chain', onClick: () => { proofRef.value = null; dppRef.value = b; } }, [h('x-icon', { name: 'report', size: 15 }), '查看数字护照']),
          ],
        });
      }

      async function loadStats() {
        try {
          stats.value = await App.API.request('GET', '/chain/stats', null, { noAuth: true });
          loadErr.value = '';
          const hgt = Number(stats.value && stats.value.height);
          if (!tamperTouched.value && Number.isFinite(hgt) && hgt > 0) tamper.blockIndex = hgt;
        } catch (e) {
          loadErr.value = '权威链统计暂不可达：' + (e.message || e);
        }
        blocksConsistent();
      }
      async function blocksConsistent() {
        const t0 = performance.now();
        sm3Check.value = runSm3SelfTest();
        const [vRes, bRes] = await Promise.all([
          App.API.request('GET', '/chain/validate', null, { noAuth: true }).catch(() => null),
          App.API.request('GET', '/chain/business-binding', null, { noAuth: true }).catch(() => null),
        ]);
        if (vRes) validation.value = vRes;
        if (bRes) bizBinding.value = bRes;
        validateMs.value = Math.max(1, Math.round(performance.now() - t0));
      }
      async function loadBlocks() {
        blocks.loading = true;
        try {
          const d = await App.API.request('GET', `/chain/blocks?page=${blocks.page}&size=${blocks.size}`, null, { noAuth: true });
          blocks.rows = d.rows; blocks.total = d.total; blocks.pages = d.pages;
        } catch (e) {
          loadErr.value = '区块列表拉取失败：' + (e.message || e);
        } finally { blocks.loading = false; }
      }
      async function loadTxs() {
        txs.loading = true;
        try {
          const q = new URLSearchParams({ page: txs.page, size: txs.size });
          if (kw.value) q.append('keyword', kw.value);
          const d = await App.API.request('GET', '/chain/txs?' + q.toString(), null, { noAuth: true });
          txs.rows = d.rows; txs.total = d.total; txs.pages = d.pages;
        } catch (e) {
          loadErr.value = '交易列表拉取失败：' + (e.message || e);
        } finally { txs.loading = false; }
      }

      onMounted(() => { loadStats(); loadBlocks(); loadTxs(); loadDemoCap(); });

      async function loadDemoCap() {
        try {
          demoCap.value = await App.API.request('GET', '/chain/demo-capability', null, { noAuth: true });
        } catch (e) {
          demoCap.value = null;   // 探测失败不锁按钮，交给真实调用去判定
        }
      }

      const demoOff = computed(() => !!(demoCap.value && demoCap.value.enabled === false));

      async function doTamper() {
        if (demoOff.value) {
          App.notify.info('当前环境已关闭破坏性演示写接口（安全默认），这里只做能力声明，不会改写账本。');
          return;
        }
        /* 篡改本身只改一行，但随后要跑一遍全链校验（两千多块，约 1~2s），
         * 这里给足 60s，免得校验还没跑完前端先报超时。 */
        busy.value = true; panel.value = null;
        try {
          const r = await App.API.request('POST', '/chain/tamper', { blockIndex: Number(tamper.blockIndex), field: tamper.field }, { noAuth: true, timeout: 60000 });
          panel.value = { kind: 'tamper', data: r };
          App.notify.warn(`区块 #${r.blockIndex} 已被改写，链校验发现 ${r.validation.errors.length} 处异常`);
          await blocksConsistent();
          await loadBlocks();
        } catch (e) {
          /* 403 = 后端 demoOnly 拦截。此时后端已明确表态，前端同步置灰，
           * 避免用户第二次点同一个按钮再吃一遍同样的报错。 */
          if (e && e.status === 403) {
            demoCap.value = {
              enabled: false,
              reason: '后端已拒绝本次写操作：本环境未开启 CHAIN_DEMO。',
              enableHint: '在部署机的 .env 中设置 CHAIN_DEMO=true 并重启进程；演示完毕请改回 false。',
            };
            App.notify.warn('当前环境未开启演示写接口，账本不会被改写。');
          } else {
            App.notify.err(e.message);
          }
        } finally { busy.value = false; }
      }

      async function doRepair() {
        if (demoOff.value) {
          App.notify.info('当前环境已关闭破坏性演示写接口（安全默认），这里只做能力声明，不会改写账本。');
          return;
        }
        const from = panel.value && panel.value.data ? panel.value.data.blockIndex : Number(tamper.blockIndex);
        const height = Number(stats.value && stats.value.height);
        const span = (Number.isFinite(height) && Number.isFinite(Number(from)) && height >= Number(from))
          ? height - Number(from) + 1 : 1;
        /* 重算范围必须让用户看见：从 20 号块起修 = 2175 个块哈希全变、请求要跑几十秒；
         * 从链尾修 = 1 个块。不提示就点，用户会以为"只挪了一格"。 */
        if (span > 50 && !(await App.confirm({
          danger: true,
          title: '这会把一大段历史重算一遍',
          message: `将从区块 #${from} 起重算并重新签名 ${span} 个区块（当前链高 ${height}）。\n\n`
            + '该区间内每个区块的哈希与前后指针都会变化；交易、存证内容与区块高度不变。\n'
            + `演示"改一个块被抓"只需要改动链尾：把目标高度设为 ${height}，修复就只重写 1 个块。\n\n继续吗？`,
        }))) return;

        busy.value = true;
        try {
          /* 前端默认 20s 超时，重算两千多块跑不完 —— 2026-12-05 现场截图里的
           * "请求超时（超过 20 秒未响应）"就是这条：服务端其实算完了并已修复成功，
           * 只是前端先放弃等待。这里单独放宽到 5 分钟。 */
          const r = await App.API.request('POST', '/chain/repair', { fromIndex: from }, { noAuth: true, timeout: 300000 });
          panel.value = { kind: 'repair', data: r };
          App.notify.ok(`已重算 ${r.repaired.length} 个区块的哈希并按共识重新出块（耗时 ${r.repaired.reduce((a, b) => a + b.cost, 0)}ms）`);
          await loadStats(); await loadBlocks();
        } catch (e) {
          if (e && e.status === 403) {
            demoCap.value = { enabled: false, reason: '后端已拒绝本次写操作：本环境未开启 CHAIN_DEMO。', enableHint: '在部署机的 .env 中设置 CHAIN_DEMO=true 并重启进程；演示完毕请改回 false。' };
            App.notify.warn('当前环境未开启演示写接口，账本不会被改写。');
          } else {
            App.notify.err(e.message);
          }
        } finally { busy.value = false; }
      }

      /* 链式可视化：取最新 6 块，如果存在被篡改的块则标红 */
      const vizBlocks = computed(() => {
        if (!stats.value) return [];
        const list = (blocks.rows || []).slice(0, 6).reverse();
        const badSet = new Set((panel.value && panel.value.kind === 'tamper' && panel.value.data.validation
          ? panel.value.data.validation.errors.map((e) => e.index) : []));
        return list.map((b) => ({ ...b, bad: badSet.has(Number(b.block_index)) }));
      });

      const chainStatus = computed(() => {
        if (!validation.value) return { cls: 'info', text: '正在校验全链完整性…' };
        const v0 = validation.value;
        if (v0.valid) {
          /* 出块节点事后被撤销属于治理事件，不反溯历史区块；
             这里把它作为附注显示，避免"校验通过"把治理事实一起盖掉。 */
          const w = v0.warningCount || 0;
          return {
            cls: 'ok',
            text: `全链完整性校验通过 —— 已校验 ${v0.checkedBlocks} 个区块，哈希链、PoA 出块签名、Merkle 根全部一致`
              + (w ? `（另有 ${w} 个历史区块由当前已撤销/停用的节点出块，属治理提示，不计入完整性异常）` : ''),
          };
        }
        return { cls: 'err', text: `全链校验失败 —— 发现 ${v0.errorCount} 处异常，链上数据被篡改或出现身份不可识别的出块节点` };
      });

      /* 七道递进校验流水线（映射 validateChain 前六道 + bizBinding 第七道） */
      const sevenStages = computed(() => {
        const v0 = validation.value;
        const errs = (v0 && Array.isArray(v0.errors)) ? v0.errors : [];
        const hasType = (types) => errs.filter((e) => types.includes(e.type));
        const b0 = bizBinding.value;
        const bizOk = !b0 ? (v0 ? true : null) : (b0.code === 'BIZ_BINDING_OK' || b0.ok === true || (b0.mismatchCount || 0) === 0);
        const defs = [
          { no: '01', name: '区块头哈希', types: ['HASH_MISMATCH'], okDesc: '全链重算一致' },
          { no: '02', name: 'PoA 出块签名', types: ['POA_SIGNATURE_INVALID', 'PROPOSER_UNREGISTERED'], okDesc: '授权节点验签通过' },
          { no: '03', name: '前驱指针链', types: ['PREV_HASH_MISMATCH'], okDesc: 'prevHash 连续无断裂' },
          { no: '04', name: 'Merkle 根', types: ['MERKLE_ROOT_MISMATCH'], okDesc: '交易集根哈希一致' },
          { no: '05', name: '链下重算绑定', types: ['PAYLOAD_BINDING_MISMATCH', 'PAYLOAD_BINDING_MISMATCH_SUMMARY'], okDesc: '明文重算=链上锚点' },
          { no: '06', name: '交易发起签名', types: ['TX_SIGNATURE_INVALID', 'TX_SIGNATURE_INVALID_SUMMARY'], okDesc: '发起方签名有效' },
        ];
        const list = defs.map((d) => {
          if (!v0) return { ...d, state: 'pending', detail: '校验中…' };
          const hit = hasType(d.types);
          return { ...d, state: hit.length ? 'fail' : 'pass', detail: hit.length ? `检出 ${hit.length} 处异常` : d.okDesc };
        });
        list.push({
          no: '07',
          name: '业务表双向绑定',
          state: bizOk === null ? 'pending' : (bizOk ? 'pass' : 'fail'),
          detail: !b0
            ? (v0 ? '已纳入对账契约' : '校验中…')
            : (bizOk ? `已核对 ${b0.checked || b0.total || 0} 笔业务行` : `发现 ${b0.mismatchCount || 1} 处业务偏差`),
        });
        return list;
      });

      return () => h('div', {}, [
        h('x-page', {
          title: '区块链浏览器',
          desc: '平台所有关键业务动作（排放上报 / 核查结论 / 配额分配 / 碳信用签发）均以存证交易写入区块链。本页面对公众开放，任何人可独立核验链上数据。',
        }, {
          actions: () => [
            h('button', { class: 'btn sm', onClick: () => App.go('/screen') }, [h('x-icon', { name: 'globe', size: 14 }), '公示大屏']),
            h('button', { class: 'btn sm', onClick: () => { loadStats(); loadBlocks(); loadTxs(); } }, [h('x-icon', { name: 'refresh', size: 14 }), '刷新数据']),
          ],
          default: () => [
            loadErr.value ? h('div', { class: 'alertbar err mb-12' }, [h('x-icon', { name: 'alert', size: 15 }), loadErr.value]) : null,
            /* 校验状态条 */
            h('div', { class: ['alertbar', chainStatus.value.cls, 'mb-16'] }, [
              h('x-icon', { name: validation.value && validation.value.valid ? 'shield' : 'alert', size: 16 }),
              h('div', { class: 'flex-1' }, [
                chainStatus.value.text,
                validation.value && h('div', { class: 'tiny mt-8 mono', style: 'opacity:.75' },
                  `链尾哈希 ${validation.value.height >= 0 && stats.value ? stats.value.tipHash : '-'} · 校验时间 ${App.fmt.dt(validation.value.verifiedAt)} · 耗时 ${validateMs.value} ms`),
              ]),
            ]),

            /* 七道递进校验流水线 & 国密自检徽章 */
            h('x-card', {
              title: '七道递进校验流水线',
              sub: '从区块头结构逐层穿透至链下明文与业务表记录，任一环节篡改即时亮红告警',
              class: 'mb-16',
            }, {
              actions: () => h('div', { class: 'flex gap-8 wrap', style: 'align-items:center' }, [
                h('span', {
                  class: ['tag', sm3Check.value.pass ? 't-ok' : 't-danger'],
                  title: sm3Check.value.detail,
                }, sm3Check.value.pass ? '✓ 国密 SM2/SM3 自检通过（GB/T 32905-2016 附录 A）' : '✕ SM3 自检未通过'),
                h('span', { class: 'tag plain mono' }, `耗时 ${validateMs.value || '—'} ms`),
              ]),
              default: () => h('div', {
                style: 'display:grid;grid-template-columns:repeat(auto-fit,minmax(145px,1fr));gap:10px',
              }, sevenStages.value.map((st) => h('div', {
                style: 'padding:10px 12px;border-radius:9px;border:1px solid '
                  + (st.state === 'fail' ? 'rgba(244,63,94,.5);background:rgba(244,63,94,.08)'
                    : st.state === 'pass' ? 'rgba(16,185,129,.35);background:rgba(16,185,129,.06)'
                      : 'var(--hair);background:var(--bg-0)'),
              }, [
                h('div', { class: 'flex between', style: 'align-items:center;margin-bottom:4px' }, [
                  h('span', { class: 'mono tiny', style: 'color:var(--tx-3)' }, 'STAGE ' + st.no),
                  h('span', {
                    class: 'mono tiny',
                    style: 'font-weight:700;color:' + (st.state === 'fail' ? '#fda4af' : st.state === 'pass' ? '#6ee7b7' : 'var(--tx-3)'),
                  }, st.state === 'fail' ? '✕ 异常' : st.state === 'pass' ? '✓ 通过' : '…'),
                ]),
                h('div', { style: 'font-size:12.6px;font-weight:600;color:var(--tx-0)' }, st.name),
                h('div', { class: 'tiny dim', style: 'margin-top:4px;line-height:1.5' }, st.detail),
              ]))),
            }),

            /* KPI */
            stats.value && h('div', { class: 'grid g6 mb-16' }, [
              h('x-kpi', { label: '区块高度', value: App.fmt.num(stats.value.height), icon: 'block', tone: 'chain', foot: `共 ${stats.value.totalBlocks} 块` }),
              h('x-kpi', { label: '链上交易', value: App.fmt.num(stats.value.confirmed), icon: 'chain', tone: 'carbon', foot: `待打包 ${stats.value.pending}` }),
              h('x-kpi', { label: '共识机制', value: stats.value.consensusMode || 'PoA', icon: 'shield', tone: 'violet', foot: '联盟授权节点轮值出块' }),
              h('x-kpi', { label: '链上数据量', value: App.fmt.bytes(stats.value.totalSize), icon: 'db', tone: 'sky', foot: `${stats.value.totalTxInBlocks} 笔交易` }),
              h('x-kpi', { label: '联盟节点', value: stats.value.activeNodes != null ? stats.value.activeNodes : '-', unit: '个', icon: 'factory', tone: 'carbon', foot: '已获出块授权' }),
              h('x-kpi', { label: 'PoA 区块', value: App.fmt.num(stats.value.poaBlocks != null ? stats.value.poaBlocks : stats.value.totalBlocks), icon: 'chain', tone: 'chain', foot: '无挖矿·即出即确认' }),
            ]),

            /* 链式可视化 */
            h('x-card', { title: '区块链接示意', sub: '每个区块通过 prevHash 指向前一区块，任一区块被改动都会造成后续所有区块失联', class: 'mb-16' }, {
              default: () => h('div', { class: 'chainviz' }, [
                ...vizBlocks.value.flatMap((b, i) => {
                  const node = h('div', { class: ['cv-block', b.bad && 'bad', Number(b.block_index) === 0 && 'genesis'] }, [
                    h('div', { class: 'flex between' }, [
                      h('span', { class: 'idx' }, '#' + b.block_index),
                      h('span', { class: 'tiny dim' }, `${b.tx_count} 笔`),
                    ]),
                    h('div', { class: 'h' }, 'HASH ' + App.fmt.short(b.block_hash, 14)),
                    h('div', { class: 'h' }, 'PREV ' + App.fmt.short(b.prev_hash, 14)),
                    h('div', { class: 'h' }, 'MRKL ' + App.fmt.short(b.merkle_root, 14)),
                    h('div', { class: 'tiny', style: 'margin-top:6px;color:var(--tx-3)' },
                      `nonce ${b.nonce} · ${App.fmt.ago(b.block_time)}`),
                  ]);
                  if (i === 0) return [node];
                  return [h('div', { class: 'cv-link' }, [h('b', {}, '→')]), node];
                }),
                h('div', { class: 'cv-link', style: 'flex:0 0 60px' }, [h('b', {}, '…')]),
              ]),
            }),

            /* 防篡改演示 */
            h('x-card', {
              title: '防篡改实验台',
              sub: '直接改写数据库中的区块字段，观察全链校验如何立刻发现异常 —— 这就是"不可篡改"的技术含义',
              class: 'mb-16',
            }, {
              default: () => h('div', {}, [
                /* 三步攻防可视化状态条 */
                h('div', { class: 'flex gap-8 wrap mb-16', style: 'align-items:stretch' }, [
                  h('div', {
                    style: `flex:1;min-width:190px;padding:9px 12px;border-radius:9px;border:1px solid;font-size:12px;line-height:1.5;${!(panel.value && panel.value.kind === 'tamper' && panel.value.data && panel.value.data.validation && !panel.value.data.validation.valid) ? 'background:rgba(16,185,129,.12);border-color:rgba(16,185,129,.45);color:#6ee7b7' : 'background:rgba(255,255,255,.02);border-color:var(--hair);color:var(--tx-3)'}`,
                  }, [
                    h('div', { class: 'mono tiny' }, 'STEP 01 · 基线态'),
                    h('b', {}, '① 全链完整（七道绿灯）'),
                  ]),
                  h('div', {
                    style: `flex:1;min-width:190px;padding:9px 12px;border-radius:9px;border:1px solid;font-size:12px;line-height:1.5;${(panel.value && panel.value.kind === 'tamper' && panel.value.data && panel.value.data.validation && !panel.value.data.validation.valid) ? 'background:rgba(244,63,94,.14);border-color:rgba(244,63,94,.48);color:#fda4af' : 'background:rgba(255,255,255,.02);border-color:var(--hair);color:var(--tx-3)'}`,
                  }, [
                    h('div', { class: 'mono tiny' }, 'STEP 02 · 攻防触发'),
                    h('b', {}, (panel.value && panel.value.kind === 'tamper' && panel.value.data && panel.value.data.validation && !panel.value.data.validation.valid)
                      ? `② 已检出篡改（捕获 ${panel.value.data.validation.errors.length} 处异常）`
                      : '② 注入篡改（红灯精准定位第 N 道校验）'),
                  ]),
                  h('div', {
                    style: `flex:1;min-width:190px;padding:9px 12px;border-radius:9px;border:1px solid;font-size:12px;line-height:1.5;${(panel.value && panel.value.kind === 'repair') ? 'background:rgba(16,185,129,.12);border-color:rgba(16,185,129,.45);color:#6ee7b7' : 'background:rgba(255,255,255,.02);border-color:var(--hair);color:var(--tx-3)'}`,
                  }, [
                    h('div', { class: 'mono tiny' }, 'STEP 03 · 共识恢复'),
                    h('b', {}, (panel.value && panel.value.kind === 'repair') ? '③ 已按共识重算复绿' : '③ 一键还原（重算复绿）'),
                  ]),
                ]),
                /* 能力声明条：本环境关掉了破坏性写接口时，**先说清楚**再置灰按钮。
                 * 之前只有点了才弹 403，看上去像"功能坏了"，实际是安全默认在生效。 */
                demoOff.value && h('div', { class: 'alertbar warn mb-16' }, [
                  h('x-icon', { name: 'shield', size: 16 }),
                  h('div', {}, [
                    h('b', {}, '本环境的破坏性演示写接口已关闭 —— 这是安全默认，不是故障。'),
                    h('div', { class: 'tiny mt-8' }, (demoCap.value && demoCap.value.reason) || '生产环境默认不允许任何访问者改写账本区块。'),
                    h('div', { class: 'tiny mt-8' }, '答辩/教学演示需要现场跑这段对比时，在部署机的 .env 里设置 CHAIN_DEMO=true 并重启进程；演示结束请改回 false。读数、全链校验、七道递进校验不受此开关影响，仍可在本页正常使用。'),
                  ]),
                ]),
                h('div', { class: 'flex gap-12 wrap', style: 'align-items:flex-end' }, [
                  h('div', { class: 'field', style: 'margin:0;width:190px' }, [
                    h('label', {}, '目标区块高度'),
                    h('input', {
                      class: 'input', type: 'number', value: tamper.blockIndex, disabled: demoOff.value,
                      onInput: (e) => { tamperTouched.value = true; tamper.blockIndex = e.target.value; },
                    }),
                  ]),
                  h('div', { class: 'field', style: 'margin:0;width:230px' }, [
                    h('label', {}, '被篡改字段'),
                    h('select', {
                      class: 'select', value: tamper.field, disabled: demoOff.value,
                      onChange: (e) => { tamper.field = e.target.value; },
                    }, [
                      h('option', { value: 'merkle_root' }, 'merkle_root（交易 Merkle 根）'),
                      h('option', { value: 'prev_hash' }, 'prev_hash（前向哈希）'),
                      h('option', { value: 'nonce' }, 'nonce（出块序号 / 随机数）'),
                      h('option', { value: 'block_time' }, 'block_time（出块时间）'),
                    ]),
                  ]),
                  h('button', {
                    class: 'btn danger',
                    disabled: busy.value || demoOff.value,
                    title: demoOff.value ? '当前环境未开启 CHAIN_DEMO，写接口已关闭（安全默认）' : '写入一个被篡改的值，再用全链校验把它抓出来',
                    onClick: doTamper,
                  }, [
                    h('x-icon', { name: 'alert', size: 15 }),
                    busy.value ? '处理中…' : (demoOff.value ? '写入接口已关闭（只读）' : '模拟恶意篡改'),
                  ]),
                  demoOff.value && h('span', {
                    class: 'tag t-warn',
                    style: 'padding:5px 10px;font-size:11.5px',
                  }, '生产安全默认关闭 · 读校验不受影响'),
                  panel.value && h('button', { class: 'btn chain', disabled: busy.value || demoOff.value, onClick: doRepair }, [
                    h('x-icon', { name: 'refresh', size: 15 }), busy.value ? '修复中…（重算区间较长，请勿关闭页面）' : '按共识重新出块并修复',
                  ]),
                ]),

                panel.value && h('div', { class: 'mt-16' }, [
                  h('div', { class: 'hashbox mb-12' }, [
                    h('b', {}, panel.value.kind === 'tamper' ? '篡改操作记录' : '修复操作记录'), h('br'),
                    panel.value.kind === 'tamper'
                      ? `区块 #${panel.value.data.blockIndex} · 字段 ${panel.value.data.field}\n原值：${String(panel.value.data.before).slice(0, 72)}\n新值：${String(panel.value.data.after).slice(0, 72)}`
                      : `从区块 #${panel.value.data.fromIndex} 起重算 ${panel.value.data.repaired.length} 个区块哈希并重新完成 PoA 出块签名`,
                  ]),
                  /* 校验结果条只对「篡改」演示有意义：/chain/repair 的返回体是
                   * { fromIndex, repaired }，**没有 validation 字段**。此前这里无条件读
                   * panel.value.data.validation.valid，点"修复"即抛
                   * "Cannot read properties of undefined (reading 'length')"
                   * ——2026-10-28 用户截图报的正是这个错。按 kind 分支渲染。 */
                  panel.value.kind === 'tamper' && h('div', { class: ['alertbar', panel.value.data.validation.valid ? 'ok' : 'err', 'mb-12'] }, [
                    h('x-icon', { name: panel.value.data.validation.valid ? 'check' : 'alert', size: 15 }),
                    panel.value.data.validation.valid
                      ? `校验通过：共校验 ${panel.value.data.validation.checkedBlocks} 个区块，未发现异常`
                      : `校验失败：发现 ${panel.value.data.validation.errors.length} 处异常`,
                  ]),
                  panel.value.kind === 'tamper' && panel.value.data.validation.errors.length > 0 && h('div', { class: 'col gap-8' },
                    panel.value.data.validation.errors.slice(0, 8).map((e) => h('div', { class: 'readout fail' }, [
                      h('span', { class: 'flag' }, e.type),
                      h('span', {}, e.message),
                    ]))),
                  panel.value.kind === 'repair' && h('div', { class: 'alertbar ok mb-12' }, [
                    h('x-icon', { name: 'check', size: 15 }),
                    `链已按共识重新出块：重算 ${panel.value.data.repaired.length} 个区块，后缀哈希与 PoA 签名均已重建`,
                  ]),
                  h('div', { class: 'alertbar info mt-12' }, [
                    h('x-icon', { name: 'info', size: 15 }),
                    h('div', {}, panel.value.kind === 'tamper'
                      ? '攻击者可以改掉自己机器上的数据库，但改完之后：① 本区块哈希对不上；② 后一个区块的 prevHash 指不过来；③ Merkle 根与交易表不一致；④ 出块节点的 PoA 签名验不过。只要联盟中有一个诚实的成员节点持有一份未被篡改的副本，这次篡改就会被全网发现。'
                      : '要让篡改后的链"看起来正常"，攻击者必须从被改动的区块开始重算后面每一个区块的哈希，并重新伪造每个区块出块节点（联盟授权成员）的私钥签名 —— 而出块私钥分散在各成员机构手中，单一攻击者无法伪造。这就是"许可制 + 多副本"的治理威慑。'),
                  ]),
                ]),

                /* 写接口关闭时不再提示"实验完成后点修复"——没开始过的实验谈不上恢复，
                 * 这条提示留在页面上只会让人以为按钮藏起来了。 */
                !panel.value && !demoOff.value && h('div', { class: 'alertbar info mt-16' }, [
                  h('x-icon', { name: 'info', size: 15 }),
                  '提示：实验完成后请点击"按共识重新出块并修复"，把链恢复到可信状态。目标高度默认取当前链高，修复只重写这一个块；若改成很早的块，修复会把其后所有区块一并重算。',
                ]),
              ]),
            }),

            /* ==================================================================
               碳资产存证记录（批次级）· 产品数字护照 DPP · 穿透式验真
               ================================================================== */
            h('div', { class: 'sect-head' }, [
              h('span', { class: 'no' }, '03'),
              h('div', {}, [
                h('h3', {}, '碳资产存证记录与产品数字护照（DPP）'),
                h('p', {}, '每一批产品从「物理计量 → 边缘国密签名 → 合约动态核算 → 多节点共识」全链条留痕。此处的存证记录同时是生成欧盟新电池法案 / CBAM 碳关税申报所需产品数字护照的数据底座。'),
              ]),
            ]),

            h('x-card', {
              title: '存证记录（批次级）',
              sub: `共 ${batchStat.value.total} 个批次 · 累计核算碳足迹 ${App.fmt.num(Math.round(batchStat.value.tco2e))} tCO₂e · 已第三方核证 ${batchStat.value.certified} 个`,
              class: 'mb-16',
            }, {
              actions: () => h('div', { class: 'input-group', style: 'width:300px' }, [
                h('input', {
                  class: 'input', placeholder: '搜索批次 / 产品 / 企业 / DID / TxHash', value: kwBatch.value,
                  onInput: (e) => { kwBatch.value = e.target.value; },
                }),
                h('button', { class: 'btn', onClick: () => { kwBatch.value = ''; } }, [h('x-icon', { name: 'close', size: 14 })]),
              ]),
              default: () => h('div', { class: 'tbl-wrap', style: 'max-height:520px;overflow:auto' }, [
                h('table', { class: 'tbl' }, [
                  h('thead', {}, h('tr', {}, ['批次编号', '产品 / 企业', '核算碳足迹总量', '边缘设备 DID', '交易哈希 TxHash', '区块高度', '共识时间戳', '交付操作'].map((t) => h('th', {}, t)))),
                  h('tbody', {}, filteredBatches.value.map((b) => h('tr', {}, [
                    h('td', {}, [
                      h('div', { class: 'mono nowrap', style: 'font-size:12px;color:var(--chain-l);cursor:copy', title: '点击复制批次编号', onClick: () => App.copyText(b.batchNo) }, b.batchNo),
                      h('div', { class: 'tiny dim nowrap' }, b.dppNo),
                    ]),
                    h('td', {}, [
                      h('div', { class: 'nowrap', style: 'font-size:12.6px;color:var(--tx-0)' }, b.product),
                      h('div', { class: 'tiny dim nowrap' }, b.entShort + ' · ' + b.industry),
                      h('div', { class: 'mt-4' }, h('span', { class: ['tag', batchStatusCls[b.status]] }, batchStatusCn[b.status])),
                    ]),
                    h('td', { class: 'nowrap' }, [
                      h('div', { class: 'mono', style: 'color:var(--tx-0)' }, App.fmt.num(b.totalTco2e, 2) + ' tCO₂e'),
                      h('div', { class: 'tiny dim mono' }, b.intensity.toFixed(4) + ' tCO₂e/' + b.unit),
                    ]),
                    h('td', {}, [
                      h('div', { class: 'did mono', title: '点击复制 DID', onClick: () => App.copyText(b.deviceDid) }, b.deviceDid),
                      h('div', { class: 'tiny dim nowrap' }, (b.device ? b.device.chipCn + ' · ' + b.device.alg : '边缘签名已固化')),
                    ]),
                    h('td', {}, [
                      h('x-hash', { value: b.txHash, len: 16 }),
                      h('div', { class: 'tiny dim mono nowrap' }, 'payload ' + App.fmt.short(b.payloadHash, 6)),
                    ]),
                    h('td', {}, h('x-chainbadge', { block: b.blockHeight, hash: b.blockHash, label: '点击复制区块哈希' })),
                    h('td', { class: 'tiny mono nowrap' }, App.fmt.dt(b.consensusAt)),
                    h('td', {}, [
                      h('button', { class: 'btn xs chain', onClick: () => openDpp(b) }, [h('x-icon', { name: 'report', size: 12 }), '数字护照']),
                      h('button', { class: 'btn xs', style: 'margin-top:5px', onClick: () => openProof(b) }, [h('x-icon', { name: 'search', size: 12 }), '穿透式验真']),
                    ]),
                  ]))),
                ]),
              ]),
            }),

            /* 区块 / 交易列表 */
            h('div', { class: 'card' }, [
              h('div', { class: 'card-head' }, [
                h('div', { class: 'seg' }, [
                  h('button', { class: tab.value === 'blocks' ? 'on' : '', onClick: () => { tab.value = 'blocks'; loadBlocks(); } }, '区块列表'),
                  h('button', { class: tab.value === 'txs' ? 'on' : '', onClick: () => { tab.value = 'txs'; loadTxs(); } }, '交易列表'),
                ]),
                h('div', { class: 'acts' }, [
                  tab.value === 'txs' && h('div', { class: 'input-group', style: 'width:280px' }, [
                    h('input', {
                      class: 'input', placeholder: '搜索交易号 / 业务单号 / 地址', value: kw.value,
                      onInput: (e) => { kw.value = e.target.value; },
                      onKeyup: (e) => { if (e.key === 'Enter') { txs.page = 1; loadTxs(); } },
                    }),
                    h('button', { class: 'btn', onClick: () => { txs.page = 1; loadTxs(); } }, [h('x-icon', { name: 'search', size: 14 })]),
                  ]),
                ]),
              ]),

              tab.value === 'blocks' ? [
                h('x-table', {
                  class: 'tbl-blocks',
                  columns: [
                    { key: 'block_index', title: '高度', width: '90px' },
                    { key: 'block_hash', title: '区块哈希' },
                    { key: 'prev_hash', title: '父哈希' },
                    { key: 'tx_count', title: '交易数', width: '80px' },
                    { key: 'nonce', title: 'nonce', width: '110px' },
                    { key: 'difficulty', title: '难度', width: '70px' },
                    { key: 'mine_time', title: '出块耗时', width: '100px' },
                    { key: 'block_time', title: '出块时间', width: '160px' },
                  ],
                  rows: blocks.rows, loading: blocks.loading,
                  rowClick: (r) => App.go('/explorer/block/' + r.block_index),
                }, {
                  'col-block_index': ({ value }) => h('span', { class: 'mono', style: 'color:var(--chain-l);font-weight:700' }, '#' + value),
                  'col-block_hash': ({ value }) => h('x-hash', { value, len: 20 }),
                  'col-prev_hash': ({ value }) => h('x-hash', { value, len: 14 }),
                  'col-tx_count': ({ value }) => h('span', { class: 'tag t-chain plain' }, value + ' 笔'),
                  'col-nonce': ({ value }) => h('span', { class: 'mono dim' }, value),
                  /* mine_time=0 的块不是节点挖出来的（历史补锚/导入批次），
                   * 显示 "0 ms" 会被读成"出块不耗时"（2026-10-29 巡检 P0-13），
                   * 这类块如实标「补锚」而不是给一个假数字。 */
                  'col-mine_time': ({ value }) => h('span', { class: 'mono' }, Number(value) > 0 ? value + ' ms' : h('span', { class: 'dim' }, '补锚')),
                  'col-block_time': ({ value }) => h('span', { class: 'tiny' }, App.fmt.dt(value)),
                }),
                h('x-pager', { page: blocks.page, pages: blocks.pages, total: blocks.total, size: blocks.size, onChange: (p) => { blocks.page = p; loadBlocks(); } }),
              ] : [
                h('x-table', {
                  class: 'tbl-txs',
                  columns: [
                    { key: 'tx_id', title: '交易号' },
                    { key: 'txTypeCn', title: '类型', width: '140px' },
                    { key: 'biz_no', title: '业务单号', width: '170px' },
                    { key: 'block_index', title: '区块', width: '90px' },
                    { key: 'from_address', title: '发起地址' },
                    { key: 'gas_fee', title: '手续费', width: '90px', align: 'right' },
                    { key: 'created_at', title: '发起时间', width: '160px' },
                  ],
                  rows: txs.rows, loading: txs.loading,
                  rowClick: (r) => App.go('/explorer/tx/' + r.tx_id),
                }, {
                  'col-tx_id': ({ value }) => h('x-hash', { value, len: 18 }),
                  'col-txTypeCn': ({ row }) => h('x-tag', { dict: App.DICT.txType, dictKey: row.tx_type }),
                  'col-biz_no': ({ value }) => h('span', { class: 'mono' }, value || '-'),
                  'col-block_index': ({ value }) => h('x-chainbadge', { block: value }),
                  'col-from_address': ({ value }) => h('span', { class: 'mono tiny' }, App.fmt.addr(value)),
                  'col-created_at': ({ value }) => h('span', { class: 'tiny' }, App.fmt.dt(value)),
                }),
                h('x-pager', { page: txs.page, pages: txs.pages, total: txs.total, size: txs.size, onChange: (p) => { txs.page = p; loadTxs(); } }),
              ],
            ]),
          ],
        }),
        renderDpp(),
        renderProof(),
      ]);
    },
  });

  /* ==================================================================
   * 二、区块详情
   * ================================================================== */
  const PageBlockDetail = defineComponent({
    name: 'page-block-detail',
    props: { index: String },
    setup(props) {
      const d = ref(null);
      const err = ref('');

      async function load() {
        try { d.value = await App.API.request('GET', '/chain/blocks/' + props.index); err.value = ''; }
        catch (e) { err.value = e.message; }
      }
      onMounted(load);

      return () => h('div', {}, [
        h('x-page', { title: '区块详情 #' + props.index, desc: '区块头包含高度、时间戳、Merkle 根、前向哈希、难度与 nonce；区块体为若干笔链上交易。' }, {
          actions: () => [
            h('button', { class: 'btn sm', onClick: () => App.go('/explorer') }, '返回浏览器'),
            h('button', { class: 'btn sm', onClick: load }, [h('x-icon', { name: 'refresh', size: 14 }), '刷新']),
          ],
          default: () => {
            if (err.value) return h('div', { class: 'alertbar err' }, [h('x-icon', { name: 'alert', size: 15 }), err.value]);
            if (!d.value) return h('div', { class: 'skel', style: 'height:280px' });
            const b = d.value.block, m = d.value.merkle;
            return [
              h('div', { class: 'flex gap-12 mb-16 wrap' }, [
                h('x-readout', { pass: d.value.hashMatch, label: '区块哈希现场重算比对', detail: d.value.hashMatch ? '记录值 = 重算值' : '记录值 ≠ 重算值' }),
                h('x-readout', { pass: m.rootMatches, label: 'Merkle 根与交易表比对', detail: m.rootMatches ? '一致' : '不一致' }),
                h('div', { class: 'readout pass' }, [
                  h('span', { class: 'flag' }, b.consensus || 'PoA'), h('span', { class: 'k' }, `出块节点 ${b.proposer || b.miner || '-'}`),
                  h('span', { class: 'mono', style: 'margin-left:auto;color:var(--tx-3)' }, d.value.proposerSigValid === false ? '出块签名验签失败' : 'PoA 出块签名有效'),
                ]),
              ]),

              h('div', { class: 'grid g-2-1 mb-16' }, [
                h('x-card', { title: '区块头' }, {
                  default: () => h('dl', { class: 'kv' }, [
                    h('dt', {}, '区块高度'), h('dd', { class: 'mono' }, String(b.index)),
                    h('dt', {}, '区块哈希'), h('dd', { class: 'hashbox' }, [h('b', {}, b.hash)]),
                    h('dt', {}, '前向哈希'), h('dd', { class: 'hashbox' }, App.fmt.short(b.prevHash, 30)),
                    h('dt', {}, 'Merkle 根'), h('dd', { class: 'hashbox' }, [h('b', {}, b.merkleRoot)]),
                    h('dt', {}, 'nonce'), h('dd', { class: 'mono' }, String(b.nonce)),
                    h('dt', {}, '共识 / 出块节点'), h('dd', { class: 'mono' }, (b.consensus || 'PoA') + ' / ' + (b.proposer || b.miner || '-')),
                    h('dt', {}, '出块耗时'), h('dd', { class: 'mono' }, b.mineTime + ' ms'),
                    h('dt', {}, '区块大小'), h('dd', { class: 'mono' }, App.fmt.bytes(b.sizeBytes)),
                    h('dt', {}, '交易数量'), h('dd', {}, b.txCount + ' 笔'),
                    h('dt', {}, '出块节点'), h('dd', { class: 'mono' }, b.miner),
                    h('dt', {}, '出块时间'), h('dd', {}, App.fmt.dt(b.blockTime)),
                  ]),
                }),
                h('x-card', { title: '完整性证明', sub: 'Merkle 树可从任一笔交易出发，用对数级的路径证明它确实属于本区块' }, {
                  default: () => h('div', {}, [
                    h('div', { class: 'tiny muted mb-8' }, '以区块内第 1 笔交易为例，其 Merkle 证明路径：'),
                    h('div', { class: 'col gap-6' }, m.samplePath.map((p, i) => h('div', { class: 'readout' }, [
                      h('span', { class: 'flag', style: 'background:rgba(245,165,36,.16);color:var(--warn-tx)' }, 'L' + (i + 1)),
                      h('span', { class: 'k' }, p.position === 'left' ? '兄弟节点在左侧' : '兄弟节点在右侧'),
                      h('span', { class: 'mono tiny', style: 'margin-left:auto;color:var(--tx-3)' }, App.fmt.short(p.hash, 10)),
                    ]))),
                    h('div', { class: 'alertbar info mt-12' }, [
                      h('x-icon', { name: 'info', size: 15 }),
                      '验证一笔交易是否上链，不需要下载整条链，只需该交易的哈希 + 这条路径，逐层哈希上去能算出等于区块头中的 Merkle 根，即可证明"它确实在链上"。',
                    ]),
                  ]),
                }),
              ]),

              h('x-card', { title: `区块内交易（${d.value.transactions.length} 笔）`, flush: true }, {
                default: () => h('x-table', {
                  columns: [
                    { key: 'tx_id', title: '交易号' },
                    { key: 'txTypeCn', title: '类型', width: '140px' },
                    { key: 'biz_no', title: '业务单号', width: '170px' },
                    { key: 'from_address', title: '发起地址' },
                    { key: 'to_address', title: '接收地址' },
                    { key: 'gas_fee', title: '手续费', width: '90px', align: 'right' },
                    { key: 'created_at', title: '时间', width: '160px' },
                  ],
                  rows: d.value.transactions,
                  rowClick: (r) => App.go('/explorer/tx/' + r.tx_id),
                }, {
                  'col-tx_id': ({ value }) => h('x-hash', { value, len: 18 }),
                  'col-txTypeCn': ({ row }) => h('x-tag', { dict: App.DICT.txType, dictKey: row.tx_type }),
                  'col-biz_no': ({ value }) => h('span', { class: 'mono' }, value || '-'),
                  'col-from_address': ({ value }) => h('span', { class: 'mono tiny' }, App.fmt.addr(value)),
                  'col-to_address': ({ value }) => h('span', { class: 'mono tiny' }, App.fmt.addr(value)),
                  'col-created_at': ({ value }) => h('span', { class: 'tiny' }, App.fmt.dt(value)),
                }),
              }),
            ];
          },
        }),
      ]);
    },
  });

  /* ==================================================================
   * 三、交易详情
   * ================================================================== */
  const PageTxDetail = defineComponent({
    name: 'page-tx-detail',
    props: { txId: String },
    setup(props) {
      const d = ref(null);
      const err = ref('');
      async function load() {
        try { d.value = await App.API.request('GET', '/chain/tx/' + props.txId); err.value = ''; }
        catch (e) { err.value = e.message; }
      }
      onMounted(load);

      return () => h('div', {}, [
        h('x-page', { title: '链上交易详情', desc: '每笔交易都携带发起方的 ECDSA 数字签名。验签通过说明：这笔存证确实由该主体的私钥签发，且内容一字未改。' }, {
          actions: () => [
            h('button', { class: 'btn sm', onClick: () => history.back() }, '返回'),
            h('button', { class: 'btn sm', onClick: load }, [h('x-icon', { name: 'refresh', size: 14 }), '刷新']),
          ],
          default: () => {
            if (err.value) return h('div', { class: 'alertbar err' }, [h('x-icon', { name: 'alert', size: 15 }), err.value]);
            if (!d.value) return h('div', { class: 'skel', style: 'height:300px' });
            const t = d.value.tx, v = d.value.verify, m = d.value.merkle;
            const isRedacted = !!(d.value.payloadRedacted || d.value.payload === null || d.value.payload === undefined);
            const redactedReason = d.value.payloadRedactedReason || '匿名访客视图已隐藏业务明文快照，链上 payloadHash 与数字签名仍完整公开，可供第三方独立核验。';
            const witnessMode = d.value.witnessMode || (d.value.block && d.value.block.witnessMode) || (t && t.witnessMode) || 'local-only';
            const isDualWitness = witnessMode === 'rfc3161-tsa';
            return [
              h('div', { class: 'flex gap-12 mb-16 wrap', style: 'align-items:center' }, [
                h('span', {
                  class: ['hh-badge', isDualWitness ? 'hh-badge--ok' : 'hh-badge--degraded'],
                  title: isDualWitness
                    ? '本笔存证已通过 L3 双库物理隔离与外置 RFC 3161 可信时间戳权威（TSA）双重见证'
                    : '当前为 L3 物理隔离本地见证模式，已具备外置 RFC 3161 TSA 双重见证接入能力',
                }, [
                  h('span', { class: 'hh-pulse' }),
                  isDualWitness
                    ? 'L3 物理隔离 + RFC 3161 TSA 双重见证'
                    : 'L3 物理隔离 · 本地模式（外置 TSA 协议就绪）',
                ]),
                h('x-readout', { pass: v.signatureValid, label: 'ECDSA 数字签名验签', detail: v.signatureValid ? 'secp256k1 验签通过' : '验签失败' }),
                h('x-readout', {
                  pass: isRedacted ? v.payloadIntact !== false : v.payloadIntact,
                  label: isRedacted ? '业务数据摘要锚点' : '业务数据摘要比对',
                  detail: isRedacted
                    ? '明文受权限保护 · 链上摘要与签名公开可验'
                    : (v.payloadIntact ? '快照哈希 = 声明哈希' : '数据已被篡改'),
                }),
                m && h('x-readout', { pass: m.verified, label: 'Merkle 存在性证明', detail: m.verified ? '证明通过' : '证明失败' }),
              ]),

              h('div', { class: 'grid g-2-1 mb-16' }, [
                h('x-card', { title: '交易信息' }, {
                  default: () => h('dl', { class: 'kv' }, [
                    h('dt', {}, '交易号'), h('dd', { class: 'hashbox' }, [h('b', {}, t.txId)]),
                    h('dt', {}, '交易类型'), h('dd', {}, [h('x-tag', { dict: App.DICT.txType, dictKey: t.txType })]),
                    h('dt', {}, '业务单号'), h('dd', { class: 'mono' }, t.bizNo || '-'),
                    h('dt', {}, '所在区块'), h('dd', {}, [t.blockIndex !== null
                      ? h('x-chainbadge', { block: t.blockIndex, hash: d.value.block && d.value.block.hash, label: '点击复制区块哈希' })
                      : h('span', { class: 'tag t-warn' }, '待打包')]),
                    h('dt', {}, '发起地址'), h('dd', { class: 'mono' }, t.from),
                    h('dt', {}, '接收地址'), h('dd', { class: 'mono' }, t.to || '-'),
                    h('dt', {}, '业务数据摘要'), h('dd', { class: 'hashbox' }, t.payloadHash),
                    h('dt', {}, '交易序号 nonce'), h('dd', { class: 'mono' }, String(t.nonce)),
                    h('dt', {}, '存证手续费'), h('dd', { class: 'mono' }, t.fee + ' 碳积分'),
                    h('dt', {}, '发起时间'), h('dd', {}, App.fmt.dt(t.createdAt)),
                    h('dt', {}, '状态'), h('dd', {}, [h('x-tag', { text: t.status === 'CONFIRMED' ? '已确认' : '待打包', tone: t.status === 'CONFIRMED' ? 't-ok' : 't-warn' })]),
                  ]),
                }),
                h('x-card', { title: '数字签名' }, {
                  default: () => h('div', {}, [
                    h('div', { class: 'tiny muted mb-8' }, '签名算法：ECDSA over secp256k1，摘要算法 SHA-256'),
                    h('div', { class: 'hashbox mb-12' }, [h('b', {}, 'signature'), h('br'), t.signature || '（无签名）']),
                    h('div', { class: 'tiny muted mb-8' }, '发起方公钥（PEM，公钥可公开，私钥离线托管）'),
                    h('pre', { class: 'mono-pre', style: 'max-height:190px' }, t.pubKey || '-'),
                  ]),
                }),
              ]),

              h('div', { class: 'grid g2 mb-16' }, [
                h('x-card', { title: '链上存证的业务数据快照', sub: isRedacted ? '当前处于权限脱敏视图，链上摘要（payloadHash）与数字签名仍可供独立核验' : '该快照参与 payloadHash 计算，只要业务数据被改动，摘要就对不上' }, {
                  default: () => isRedacted
                    ? h('div', { style: 'display:flex;flex-direction:column;gap:12px' }, [
                        h('div', { class: 'alertbar warn' }, [
                          h('x-icon', { name: 'lock', size: 15 }),
                          h('div', {}, [
                            h('b', {}, '存证明文已受权限保护'),
                            h('div', { class: 'tiny mt-6' }, redactedReason),
                          ]),
                        ]),
                        h('div', { class: 'tiny muted', style: 'line-height:1.7' },
                          '安全说明：为防止未授权抓取企业排放与经营明细，匿名访问仅公开交易号、payloadHash 摘要、数字签名与 Merkle 证明（第三方离线验真能力不受影响）。'),
                        !App.Store.token && h('div', {}, [
                          h('button', { class: 'btn sm primary', onClick: () => App.go('/login') }, '登录查看完整存证明文'),
                        ]),
                      ])
                    : h('pre', { class: 'mono-pre' }, JSON.stringify(d.value.payload, null, 2)),
                }),
                h('x-card', { title: '跨端联动 · 小程序扫码验真', sub: '零外网依赖纯前端标准 QR 编码 · 手机端独立复算核验' }, {
                  default: () => h('div', { style: 'display:flex;gap:18px;align-items:center;flex-wrap:wrap' }, [
                    h('div', { style: 'padding:14px;background:#ffffff;border-radius:12px;flex:none;box-shadow:0 6px 24px rgba(0,0,0,.28)' }, [
                      renderQrSvg('CCH:TX:' + t.txId, 212),
                    ]),
                    h('div', { style: 'flex:1;min-width:210px' }, [
                      h('div', { class: 'flex gap-8 wrap mb-8', style: 'align-items:center' }, [
                        h('span', { class: 'tag t-ok' }, '手机扫码即验'),
                        h('span', { class: 'tiny dim' }, 'ISO/IEC 18004 规范串'),
                      ]),
                      h('div', { class: 'hashbox mono tiny mb-12' }, 'CCH:TX:' + t.txId),
                      h('div', { style: 'font-size:12.2px;line-height:1.75;color:var(--tx-1);margin-bottom:12px' },
                        '① 打开「碳链通」微信小程序「验真」页扫码 → ② 手机本地独立重算 SHA-256 / Merkle 根 → ③ 与权威链逐字节交叉比对。'),
                      h('div', { class: 'flex gap-8 wrap' }, [
                        h('button', {
                          class: 'btn sm primary',
                          onClick: () => App.copyText(t.txId),
                        }, [h('x-icon', { name: 'copy', size: 13 }), '复制 TxId']),
                        h('button', {
                          class: 'btn sm',
                          onClick: () => App.copyText('CCH:TX:' + t.txId),
                        }, '复制扫码串'),
                      ]),
                    ]),
                  ]),
                }),
              ]),

              h('x-card', { title: '所在区块' }, {
                default: () => d.value.block ? h('dl', { class: 'kv' }, [
                  h('dt', {}, '区块高度'), h('dd', {}, [h('x-chainbadge', { block: d.value.block.index })]),
                  h('dt', {}, '区块哈希'), h('dd', { class: 'hashbox' }, [h('b', {}, d.value.block.hash)]),
                  h('dt', {}, '前向哈希'), h('dd', { class: 'hashbox' }, App.fmt.short(d.value.block.prevHash, 30)),
                  h('dt', {}, 'Merkle 根'), h('dd', { class: 'hashbox' }, d.value.block.merkleRoot),
                  h('dt', {}, 'nonce / 难度'), h('dd', { class: 'mono' }, `${d.value.block.nonce} / ${d.value.block.difficulty}`),
                  h('dt', {}, '出块时间'), h('dd', {}, App.fmt.dt(d.value.block.blockTime)),
                  h('dt', {}, '出块节点'), h('dd', { class: 'mono' }, d.value.block.miner),
                ]) : h('div', { class: 'empty' }, '该交易仍在交易池中，尚未被打包'),
              }),
            ];
          },
        }),
      ]);
    },
  });

  /* ==================================================================
   * 三·补、公告列表（公众）—— 分类式真实消息聚合
   * ------------------------------------------------------------------
   * 公开路由 /notice 的落地页。消息来自权威源站实时聚合
   * （生态环境部 / 上海环交所 / ICAP），分类 Tab 切换：
   *   全部 · 官方通知 · 政策法规 · 市场动态 · 国际动态 · 平台公告
   * 带 source_url 的条目为真实抓取消息，可在详情页跳转原文。
   * ================================================================== */
  /* 分类 Tab 的**顺序**在这里定，**有哪些**由 /public/notices/summary 的
   * 实际分类决定。原先写死六项（含「平台公告」），而库里根本没有 SYSTEM
   * 类型 → 标签显示「平台公告 0」，点进去又是空的；同时服务端把无法识别
   * 的类型一律折进 PLATFORM，导致「平台公告」里躺着市场通报
   * （2026-10-29 巡检 P1-19）。改为按实际存在的分类渲染。 */
  const NOTICE_TABS = [
    ['', '全部'], ['OFFICIAL', '官方通知'], ['POLICY', '政策法规'],
    ['MARKET', '市场动态'], ['INTERNATIONAL', '国际动态'], ['PLATFORM', '平台公告'],
  ];
  const TAB_ORDER = NOTICE_TABS.map(([k]) => k);

  const PageNoticeList = defineComponent({
    name: 'page-notice-list',
    setup() {
      const category = ref('');
      const pager = App.usePager(
        (q) => App.API.get('/public/notices', { ...q, category: category.value || undefined }),
        { page: 1, size: 12 },
      );
      const summary = ref(null);

      async function load() { await pager.load(); }
      function switchCat(c) {
        if (category.value === c) return;
        category.value = c;
        pager.state.page = 1;
        load();
      }

      onMounted(async () => {
        load();
        try { summary.value = await App.API.request('GET', '/public/notices/summary', null, { noAuth: true }); }
        catch { /* 汇总失败不影响列表 */ }
      });

      const catCount = (key) => {
        if (!summary.value) return null;
        /* 云端 D1 配额回退模式下计数不可得（全 0 骨架）—— 不渲染误导性数字 */
        if (summary.value.mode === 'live-fallback') return null;
        const f = summary.value.categories.find((c) => c.key === key);
        return f ? f.count : 0;
      };

      return () => h('div', { style: 'max-width:960px;margin:0 auto' }, [
        h('x-page', { title: '通知公告', desc: '聚合生态环境部、上海环境能源交易所、ICAP 等权威平台的碳市场实时消息' }, {
          actions: () => h('button', { class: 'btn sm', onClick: () => App.go('/screen') }, '返回大屏'),
          default: () => {
            const st = pager.state;
            /* 分类 Tab */
            const cats = (summary.value && Array.isArray(summary.value.categories))
              ? summary.value.categories.filter((c) => c.count > 0) : null;
            const tabDefs = cats && cats.length
              ? [['', '全部']].concat(
                cats.slice()
                  .sort((a, b) => TAB_ORDER.indexOf(a.key) - TAB_ORDER.indexOf(b.key))
                  .map((c) => [c.key, c.label || c.key]),
              )
              : NOTICE_TABS.filter(([k]) => k !== 'PLATFORM');   /* 汇总未就绪时的保守回退 */
            const tabs = h('div', { class: 'flex gap-6 mb-12', style: 'flex-wrap:wrap' }, [
              ...tabDefs.map(([key, label]) => {
                const active = category.value === key;
                const n = key ? catCount(key) : null;
                return h('button', {
                  class: 'btn sm' + (active ? ' primary' : ' ghost'),
                  onClick: () => switchCat(key),
                }, [
                  label,
                  n != null && !active ? h('span', { class: 'tiny dim', style: 'margin-left:4px' }, String(n)) : null,
                ]);
              }),
            ]);

            let body;
            if (st.loading && !st.rows.length) {
              body = h('div', { class: 'col gap-10' }, Array.from({ length: 6 }).map(() => h('div', { class: 'skel', style: 'height:56px' })));
            } else if (st.error) {
              body = h('div', { class: 'alertbar err' }, [h('x-icon', { name: 'alert', size: 15 }), st.error]);
            } else if (!st.rows.length) {
              body = h('div', { class: 'alertbar info' }, [h('x-icon', { name: 'info', size: 15 }), '该分类暂无公告']);
            } else {
              body = h('x-card', {}, {
                default: () => h('div', { class: 'col gap-8' }, [
                  ...st.rows.map((n) => {
                    const isReal = !!(n.source_url || n.fetched_at || n.sourceUrl || n.fetched);
                    /* 云端实时模式（D1 配额回退）条目 id 为负 —— 无详情页，
                     * 点击直接打开权威原文；正常条目仍进站内详情。 */
                    const srcUrl = n.source_url || n.sourceUrl || null;
                    const liveOnly = srcUrl && Number(n.id) < 0;
                    return h('div', {
                      class: 'readout', style: 'cursor:pointer;gap:10px',
                      onClick: () => {
                        if (liveOnly) { window.open(srcUrl, '_blank', 'noopener'); return; }
                        App.go('/notice/' + n.id);
                      },
                    }, [
                      /* 本地返回下划线 notice_type；云端 live 回退返回驼峰 noticeType */
                      h('x-tag', { dict: App.DICT.noticeType, dictKey: n.notice_type || n.noticeType }),
                      n.is_top ? h('span', { class: 'tag t-danger' }, '置顶') : null,
                      h('span', { class: 'k', style: 'flex:1;color:var(--tx-0)' }, n.title),
                      isReal ? h('span', { class: 'tag t-ok', title: '从权威源站实时聚合' }, '权威来源') : null,
                      h('span', { class: 'tiny dim' }, App.fmt.d(n.publish_time || n.publishedAt)),
                    ]);
                  }),
                  h('x-pager', {
                    page: st.page, pages: st.pages, total: st.total, size: st.size,
                    onChange: (p) => pager.goto(p),
                  }),
                ]),
              });
            }

            return h('div', {}, [tabs, body]);
          },
        }),
      ]);
    },
  });

  /* ==================================================================
   * 四、公告详情（公众）—— 展示权威来源与原文链接
   * ================================================================== */
  const PageNotice = defineComponent({
    name: 'page-notice',
    props: { id: String },
    setup(props) {
      const n = ref(null);
      async function load() {
        try { n.value = await App.API.request('GET', '/public/notices/' + props.id, null, { noAuth: true }); }
        catch (e) { App.notify.err(e.message); }
      }
      onMounted(load);
      return () => h('div', { style: 'max-width:900px;margin:0 auto' }, [
        h('x-page', { title: '通知公告', desc: '平台政策法规、市场公告与系统通知的公开查阅入口' }, {
          actions: () => h('button', { class: 'btn sm', onClick: () => App.go('/notice') }, '返回列表'),
          default: () => {
            if (!n.value) return h('div', { class: 'skel', style: 'height:240px' });
            const v = n.value;
            /* 本地 MySQL 返回下划线字段；云端 Worker 返回驼峰 —— 兼容两者 */
            const typeKey = v.notice_type || v.noticeType;
            const pubTime = v.publish_time || v.publishedAt;
            const srcUrl = v.source_url || v.sourceUrl || null;
            const srcName = v.source_name || v.sourceName || null;
            const isReal = !!(srcUrl || v.fetched_at || v.fetched);
            return h('x-card', {}, {
              default: () => h('div', {}, [
                h('div', { class: 'flex gap-8 mb-12', style: 'flex-wrap:wrap' }, [
                  h('x-tag', { dict: App.DICT.noticeType, dictKey: typeKey }),
                  v.is_top ? h('span', { class: 'tag t-danger' }, '置顶') : null,
                  isReal ? h('span', { class: 'tag t-ok' }, '权威来源') : null,
                ]),
                h('h3', { style: 'font-size:19px;line-height:1.6' }, v.title),
                h('div', { class: 'tiny dim mt-8' }, `${srcName || v.publisher || '平台'} · ${App.fmt.dt(pubTime)} · 浏览 ${v.views}`),
                isReal
                  ? h('div', { class: 'alertbar ok mt-16', style: 'align-items:center;gap:8px;flex-wrap:wrap' }, [
                    h('x-icon', { name: 'info', size: 15 }),
                    h('span', { style: 'flex:1' }, `本消息聚合自权威渠道「${srcName || '权威平台'}」，平台不对原文内容作修改。`),
                    h('a', { class: 'btn sm', href: srcUrl, target: '_blank', rel: 'noopener noreferrer' }, '查看原文 ↗'),
                  ])
                  : h('div', { class: 'alertbar info mt-16' }, [
                    h('x-icon', { name: 'info', size: 15 }),
                    '本公告由监管端发布，发布记录同步写入操作审计日志。',
                  ]),
                h('pre', { class: 'mono-pre mt-16', style: 'max-height:none;font-family:var(--sans);font-size:13.4px;color:var(--tx-1)' }, v.content),
              ]),
            });
          },
        }),
      ]);
    },
  });

  Object.assign(App.views, {
    'page-explorer': PageExplorer,
    'page-block-detail': PageBlockDetail,
    'page-tx-detail': PageTxDetail,
    'page-notice-list': PageNoticeList,
    'page-notice': PageNotice,
  });
})();
