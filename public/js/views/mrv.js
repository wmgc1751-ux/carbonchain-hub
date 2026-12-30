/* =====================================================================
   mrv.js —— MRV 生产作业流（监测 / 核算 / 核查）
   ---------------------------------------------------------------------
   这一组页面把平台从「看板」变成「能干活的工作台」：
     /mrv/activity   活动数据台账   企业按月填报 → 双人复核 → 缺口可见
     /mrv/calc       核算作业       一键核算 → 分源可核对 → 可复算校验
     /mrv/factor     因子台账       三要素复算明细（任何人不登录也能查）
     /mrv/compliance 履约与清缴     应缴/实缴/缺口/凭证/链上存证
     /mrv/cbam       CBAM 证书      8 步计算链 + 证书台账

   设计立场（与 uncertainty.js 一致）：
     · 缺口就画出来，不给"估算补充后算完整"；
     · 每个数字旁边给出它怎么来的（推导式 / 依据编号）；
     · 不能履约的理由必须写在页面上，而不是藏在日志里。
   ===================================================================== */
(function () {
  'use strict';
  const { defineComponent, ref, computed, reactive, onMounted, watch } = Vue;
  const h = App.h;

  const STYLE_ID = 'mrv-page-style';
  function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const el = document.createElement('style');
    el.id = STYLE_ID;
    el.textContent = `
.mrv-steps{counter-reset:mrv}
.mrv-step{display:flex;gap:11px;padding:9px 0;border-bottom:1px solid var(--hair)}
.mrv-step:last-child{border-bottom:none}
.mrv-step .no{flex:none;width:20px;height:20px;border-radius:6px;background:rgba(16,185,129,.16);
  color:var(--ok-tx);font-family:var(--mono);font-size:11px;display:flex;align-items:center;justify-content:center;margin-top:1px}
.mrv-step .tt{font-size:12.6px;color:var(--tx-0);font-weight:500}
.mrv-step .fx{font-family:var(--mono);font-size:11.4px;color:var(--tx-3);margin-top:3px;word-break:break-all;line-height:1.65}
.mrv-step .vv{font-family:var(--mono);font-size:12px;color:var(--brand-l);margin-top:3px}
.mrv-warn{border-left:3px solid rgba(245,165,36,.55);padding:9px 12px;background:rgba(245,165,36,.06);
  border-radius:0 8px 8px 0;font-size:12.3px;line-height:1.75;color:var(--tx-1);margin-top:8px}
.mrv-bad{border-left:3px solid rgba(244,63,94,.55);padding:9px 12px;background:rgba(244,63,94,.06);
  border-radius:0 8px 8px 0;font-size:12.3px;line-height:1.75;color:var(--tx-1);margin-top:8px}
.mrv-ok{border-left:3px solid rgba(16,185,129,.5);padding:9px 12px;background:rgba(16,185,129,.05);
  border-radius:0 8px 8px 0;font-size:12.3px;line-height:1.75;color:var(--tx-1);margin-top:8px}
.mrv-mono{font-family:var(--mono);font-size:11.5px;color:var(--tx-2);word-break:break-all}
.mrv-tabs{display:flex;gap:6px;margin-bottom:14px;flex-wrap:wrap}
.mrv-tab{padding:6px 13px;border-radius:8px;font-size:12.6px;cursor:pointer;color:var(--tx-2);
  background:var(--bg-1);border:1px solid var(--hair);transition:.15s}
.mrv-tab.on{background:rgba(16,185,129,.14);color:var(--ok-tx);border-color:rgba(16,185,129,.4)}
.mrv-tier{display:inline-flex;align-items:center;gap:5px;font-family:var(--mono);font-size:11px;
  padding:1.5px 7px;border-radius:5px}
.mrv-tier.L3{background:rgba(16,185,129,.16);color:var(--ok-tx)}
.mrv-tier.L2{background:rgba(6,182,212,.16);color:#67e8f9}
.mrv-tier.L1{background:rgba(245,165,36,.16);color:var(--warn-tx)}
.mrv-tier.L0{background:rgba(244,63,94,.16);color:var(--danger-tx)}
.mrv-miss{color:var(--danger-tx);font-family:var(--mono);font-size:11px}
.mrv-form{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin-bottom:12px}
.mrv-form label{display:block;font-size:11.6px;color:var(--tx-3);margin-bottom:4px}
.mrv-form input,.mrv-form select{width:100%;padding:6px 9px;border-radius:7px;font-size:12.4px;
  background:var(--bg-0);border:1px solid var(--hair);color:var(--tx-0)}
`;
    document.head.appendChild(el);
  }

  const num = (v, d = 2) => (v === null || v === undefined || !isFinite(v)) ? '—' : App.fmt.num(v, d);
  const pct = (v, d = 2) => (v === null || v === undefined || !isFinite(v)) ? '—' : (Number(v) * 100).toFixed(d) + '%';
  const tierTag = (t) => h('span', { class: 'mrv-tier ' + (t || 'L2') }, t || '—');

  /* 写操作的角色边界，必须与 server/routes/mrv.js 的 requireRole 一致。
   * 这三张 MRV 页面是跨角色共用的：企业端来干活，核查/监管端来复核。
   * 此前不区分角色，监管端打开 /reg/mrv/activity 会看到"填报/修正一条记录"
   * 表单，填完点保存必然收到 403 —— 界面允许的操作被服务端拒绝，
   * 比不显示按钮更糟。 */
  const role = () => (App.Store.user && App.Store.user.role) || '';
  /** 填报活动数据：仅企业（POST /mrv/activity 要求 ENTERPRISE） */
  const canEditActivity = () => role() === 'ENTERPRISE';
  /** 核算并落库：企业/核查可写，管理端与监管端只读（与 ADR-0004 RBAC 矩阵一致） */
  const canWriteCalc = () => ['ENTERPRISE', 'VERIFIER'].includes(role());

  /** 企业选择器（非企业角色可见全部） */
  function useEntPicker() {
    const isEnt = role() === 'ENTERPRISE';
    const entId = ref(isEnt ? Number(App.Store.user.orgId) : null);
    const ents = ref([]);
    async function loadEnts() {
      if (isEnt) return;
      try {
        /* 企业名录走公开名录接口：/regulator/enterprises 只对 REGULATOR 开放，
           核查端/管理端打开同一页面会 403（实测 /ver/mrv/activity、/ver/mrv/calc）。 */
        const d = await App.API.get('/public/enterprises', { page: 1, size: 200 });
        ents.value = ((d && (d.rows || d)) || []).map((x) => ({ id: x.id, name: x.ent_name }));
        if (!entId.value && ents.value.length) entId.value = Number(ents.value[0].id);
      } catch (e) { ents.value = []; }
    }
    return { isEnt, entId, ents, loadEnts };
  }

  function entSelect(picker) {
    if (picker.isEnt) return null;
    return h('div', { style: 'min-width:220px' }, [
      h('label', { style: 'font-size:11.6px;color:var(--tx-3);display:block;margin-bottom:4px' }, '查看企业'),
      h('select', {
        value: picker.entId.value || '',
        onChange: (e) => { picker.entId.value = Number(e.target.value); },
        style: 'width:100%;padding:6px 9px;border-radius:7px;background:var(--bg-0);border:1px solid var(--hair);color:var(--tx-0);font-size:12.4px',
      }, picker.ents.value.map((x) => h('option', { value: x.id }, `${x.id} · ${x.name}`))),
    ]);
  }

  /** MRV 4 步作业进度指示 + L0~L3 / Q1~Q4 质量等级色标图例 */
  function mrvWorkflowBar(activeStep) {
    const steps = [
      { no: 1, label: '① 活动数据登记' },
      { no: 2, label: '② 双人复核锁定' },
      { no: 3, label: '③ 正向核算与存证' },
      { no: 4, label: '④ 履约清缴' },
    ];
    return h('div', { class: 'card mb-12' }, [
      h('div', { class: 'card-body', style: 'padding:11px 14px;display:flex;flex-direction:column;gap:8px' }, [
        h('div', { class: 'flex gap-8 wrap', style: 'align-items:center' }, steps.map((s) => h('span', {
          style: `padding:4px 10px;border-radius:7px;font-size:12px;border:1px solid;${s.no === activeStep
            ? 'background:rgba(16,185,129,.16);border-color:rgba(16,185,129,.48);color:#6ee7b7;font-weight:600'
            : (s.no < activeStep
              ? 'background:rgba(16,185,129,.06);border-color:rgba(16,185,129,.22);color:var(--tx-1)'
              : 'background:rgba(255,255,255,.02);border-color:var(--hair);color:var(--tx-3)')}`,
        }, s.label))),
        h('div', { class: 'flex gap-8 wrap tiny dim', style: 'align-items:center' }, [
          h('span', {}, '数据质量分级：'),
          tierTag('L3'), h('span', {}, '实测计量(Q1)'),
          tierTag('L2'), h('span', {}, '结算单据(Q2)'),
          tierTag('L1'), h('span', {}, '折算推算(Q3)'),
          tierTag('L0'), h('span', {}, '缺省值(Q4·超1%禁履约)'),
        ]),
      ]),
    ]);
  }

  /* ==================================================================
   * 1. 活动数据台账
   * ================================================================== */
  const PageMrvActivity = defineComponent({
    name: 'page-mrv-activity',
    setup() {
      injectStyle();
      const picker = useEntPicker();
      const year = ref(new Date().getFullYear());
      const data = ref(null);
      const loading = ref(false);
      const err = ref('');
      const saving = ref(false);

      /* 录入表单 */
      const form = reactive({ month: new Date().getMonth() + 1, sourceCode: 'COAL', quantity: '', dataOrigin: 'L3', voucherNo: '', remark: '' });
      const editCode = ref('');

      /* ── ADR-0007 + HP-V2-03：多模态单据 / .xlsx 多 Sheet 批量导入 + 合规 OCR 对照 ── */
      const canParseDoc = computed(() => ['ENTERPRISE', 'VERIFIER'].includes(role()));
      const canCommitDoc = computed(() => role() === 'ENTERPRISE');
      const docBusy = ref(false);
      const docCommitBusy = ref(false);
      const docBatchBusy = ref(false);
      const docBatchRes = ref(null);
      const docBatchCommitted = ref(false);
      /* V3.7 模块 A：可插拔因子包管理（Factor Packs） */
      const fpOpen = ref(false);
      const fpList = ref([]);
      const fpLoading = ref(false);
      const fpImportOpen = ref(false);
      const fpImportText = ref('');
      const fpImportName = ref('企业自定义因子包-2026');
      const fpImportSource = ref('CLCD / 企业实测化验');
      const fpImportBusy = ref(false);
      const fpImportRes = ref(null);
      const fpImportErr = ref('');
      const fpRowErrors = ref([]);
      const fpActivating = ref('');

      async function loadFactorPacks() {
        fpLoading.value = true;
        try {
          const r = await App.API.get('/factor-packs');
          fpList.value = Array.isArray(r) ? r : ((r && (r.items || r.packs || r.rows)) || []);
        } catch (e) { fpList.value = []; }
        finally { fpLoading.value = false; }
      }

      function onFpFileUpload(e) {
        const file = e && e.target && e.target.files && e.target.files[0];
        if (!file) return;
        const rd = new FileReader();
        rd.onload = () => { fpImportText.value = String(rd.result || ''); };
        rd.readAsText(file, 'utf-8');
        e.target.value = '';
      }

      async function submitFactorPackImport() {
        fpImportErr.value = ''; fpImportRes.value = null; fpRowErrors.value = [];
        const raw = fpImportText.value.trim();
        if (!raw) { fpImportErr.value = '请粘贴或上传 CLCD/CPCD/Ecoinvent 格式的 JSON 或 CSV 因子内容'; return; }
        fpImportBusy.value = true;
        try {
          let payload = { name: fpImportName.value.trim() || '自定义因子包', sourceRef: fpImportSource.value.trim() || '企业自定义导入' };
          if (raw.startsWith('{') || raw.startsWith('[')) {
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed)) payload.factors = parsed;
            else payload = Object.assign(payload, parsed);
          } else {
            payload.csvText = raw;
            payload.format = 'csv';
          }
          const r = await App.API.post('/factor-packs/import', payload);
          fpImportRes.value = r;
          if (r && Array.isArray(r.rowErrors)) fpRowErrors.value = r.rowErrors;
          App.notify.ok(`自定义因子包已导入（SM3 指纹：${String((r && r.factorPackHash) || '').slice(0, 16)}…）`);
          await loadFactorPacks();
        } catch (e) {
          fpImportErr.value = (e && e.message) || '导入自定义因子包失败';
          if (e && e.data && Array.isArray(e.data.rowErrors)) fpRowErrors.value = e.data.rowErrors;
        } finally { fpImportBusy.value = false; }
      }

      async function activateFactorPack(packId) {
        if (!packId) return;
        fpActivating.value = packId;
        try {
          await App.API.post('/factor-packs/' + encodeURIComponent(packId) + '/activate', {});
          App.notify.ok(`已将因子包 ${packId} 设为新批次默认（历史已核查批次保持原版本冻结）`);
          await loadFactorPacks();
        } catch (e) { App.notify.err(e.message || '激活因子包失败'); }
        finally { fpActivating.value = ''; }
      }

      /* V3.7 模块 B：边缘签名数采接入（Webhook / MQTT / OPC-UA） */
      const edgeLogs = ref([]);
      const edgeLoading = ref(false);
      async function loadEdgeLogs() {
        edgeLoading.value = true;
        try {
          const r = await App.API.get('/edge/ingest-logs', { limit: 20 });
          edgeLogs.value = Array.isArray(r) ? r : ((r && (r.items || r.logs || r.rows)) || []);
        } catch (e) { edgeLogs.value = []; }
        finally { edgeLoading.value = false; }
      }
      const docSamples = ref([]);
      const docParsed = ref(null);
      const docCommitRes = ref(null);
      const docErr = ref('');
      const docDragOver = ref(false);
      const DOC_FACTOR_KEY = 'cch_mrv_factor_version';
      const savedDocFactor = (() => {
        try { return localStorage.getItem(DOC_FACTOR_KEY) || 'v2026.2-MEE47'; } catch (e) { return 'v2026.2-MEE47'; }
      })();
      const docFactorVersion = ref(savedDocFactor);
      const docErpTemplate = ref('standard');
      const docSelectedSheet = ref('');
      const ocrStatus = ref(null);
      const lastRawUpload = ref(null);
      const docPreviewDataUrl = ref('');
      const docDraft = reactive({
        fileName: '',
        sourceSha256: '',
        period: '',
        sourceType: '',
        code: '',
        quantity: '',
        unit: '',
        extractorMode: '',
        evidenceSummary: '',
      });

      function fillDraftFromItem(r, fallbackName) {
        docDraft.fileName = r.fileName || fallbackName || docDraft.fileName || '';
        if (r.sourceSha256) docDraft.sourceSha256 = r.sourceSha256;
        docDraft.period = r.period || `${year.value}-${String(new Date().getMonth() + 1).padStart(2, '0')}`;
        docDraft.sourceType = r.sourceType || '';
        docDraft.code = r.code || '';
        docDraft.quantity = r.normalizedValue !== undefined && r.normalizedValue !== null
          ? String(r.normalizedValue)
          : (r.activityValue !== undefined && r.activityValue !== null ? String(r.activityValue) : '');
        docDraft.unit = r.normalizedUnit || r.unit || '';
        if (r.extractorMode) docDraft.extractorMode = r.extractorMode;
        if (r.evidenceSnippets) docDraft.evidenceSummary = (r.evidenceSnippets || []).slice(0, 3).join(' | ');
      }

      async function parseDocPayload(payload, opts = {}) {
        docBusy.value = true; docErr.value = ''; docCommitRes.value = null; docBatchRes.value = null; docBatchCommitted.value = false;
        const reqBody = Object.assign({}, payload, {
          factorVersion: opts.factorVersion || docFactorVersion.value,
          erpTemplate: opts.erpTemplate || docErpTemplate.value,
        });
        if (opts.sheetName) reqBody.sheetName = opts.sheetName;
        if (opts.sheetIndex) reqBody.sheetIndex = opts.sheetIndex;
        try {
          const r = await App.API.post('/mrv/ingest-doc/parse', reqBody);
          docParsed.value = r;
          lastRawUpload.value = {
            fileName: payload.fileName,
            mimeType: payload.mimeType,
            contentText: payload.contentText,
            contentBase64: payload.contentBase64,
          };
          docSelectedSheet.value = opts.sheetName || '';
          fillDraftFromItem(r, payload.fileName);
          App.notify.ok(r.isWorkbook
            ? `Excel 工作簿解析完成：${r.sheetCount || 0} 个 Sheet，有效行 ${(r.batchSummary && r.batchSummary.validRows) || 0} 条`
            : `单据取证完成：${docDraft.fileName}（SHA-256 已生成）`);
        } catch (e) {
          docParsed.value = null;
          docErr.value = (e && e.message) || '单据取证解析失败';
          App.notify.err(docErr.value);
        } finally {
          docBusy.value = false;
        }
      }

      function processLocalFile(file) {
        if (!file) return;
        const isText = /\.(csv|txt|json)$/i.test(file.name)
          || /^text\//i.test(file.type || '')
          || file.type === 'application/json';
        const isImage = /\.(png|jpg|jpeg|webp)$/i.test(file.name) || /^image\//i.test(file.type || '');
        docPreviewDataUrl.value = '';
        const reader = new FileReader();
        reader.onerror = () => { docErr.value = '读取本地文件失败'; App.notify.err(docErr.value); };
        reader.onload = () => {
          if (isText) {
            parseDocPayload({
              fileName: file.name,
              mimeType: file.type || 'text/plain',
              contentText: String(reader.result || ''),
            });
          } else {
            const raw = String(reader.result || '');
            if (isImage) docPreviewDataUrl.value = raw;
            const idx = raw.indexOf(',');
            const contentBase64 = idx >= 0 ? raw.slice(idx + 1) : raw;
            const inferredMime = file.type || (/\.xlsx$/i.test(file.name)
              ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
              : 'application/octet-stream');
            parseDocPayload({
              fileName: file.name,
              mimeType: inferredMime,
              contentBase64,
            });
          }
        };
        if (isText) reader.readAsText(file, 'utf-8');
        else reader.readAsDataURL(file);
      }

      function onDocFileChange(e) {
        const input = e && e.target;
        const file = input && input.files && input.files[0];
        if (!file) return;
        processLocalFile(file);
        input.value = '';
      }

      function onDocDrop(e) {
        e.preventDefault();
        docDragOver.value = false;
        if (docBusy.value) return;
        const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
        if (file) processLocalFile(file);
      }

      function switchSheet(sheet) {
        if (!lastRawUpload.value || docBusy.value) return;
        if (!sheet) {
          parseDocPayload(lastRawUpload.value, { factorVersion: docFactorVersion.value });
        } else {
          parseDocPayload(lastRawUpload.value, {
            sheetName: sheet.name,
            sheetIndex: sheet.index,
            factorVersion: docFactorVersion.value,
          });
        }
      }

      async function loadDemoSample(kind) {
        docBusy.value = true; docErr.value = '';
        try {
          if (!docSamples.value.length) {
            const list = await App.API.get('/mrv/ingest-doc/samples');
            docSamples.value = Array.isArray(list) ? list : ((list && (list.samples || list.items)) || []);
          }
          const arr = docSamples.value;
          if (!arr.length) throw new Error('未获取到内置演示样单');
          let sample = null;
          if (kind === 'power') {
            sample = arr.find((s) => /电|power|txt/i.test(`${s.id || ''} ${s.title || ''} ${s.fileName || ''}`)) || arr[0];
          } else {
            sample = arr.find((s) => /煤|coal|csv/i.test(`${s.id || ''} ${s.title || ''} ${s.fileName || ''}`)) || arr[1] || arr[0];
          }
          await parseDocPayload({
            fileName: sample.fileName || (kind === 'power' ? '电费结算单.txt' : '燃煤质检与消耗单.csv'),
            mimeType: sample.mimeType || (kind === 'power' ? 'text/plain' : 'text/csv'),
            contentText: sample.contentText,
            contentBase64: sample.contentBase64,
          });
        } catch (e) {
          docBusy.value = false;
          docErr.value = (e && e.message) || '加载演示样单失败';
          App.notify.err(docErr.value);
        }
      }

      async function commitBatchDoc() {
        if (!canCommitDoc.value || !docParsed.value) return;
        const validItems = (docParsed.value.batchItems || []).filter((x) => x.valid);
        if (!validItems.length) { App.notify.err('当前工作簿没有可批量入账的有效行'); return; }
        if (!(await App.confirm(`确认将全部 ${validItems.length} 条有效行一键批量入账至活动数据台账（待双人复核）？`))) return;
        docBatchBusy.value = true; docErr.value = ''; docBatchRes.value = null;
        try {
          const r = await App.API.post('/mrv/ingest-doc/commit-batch', {
            items: validItems,
            factorVersion: docParsed.value.factorVersion || docFactorVersion.value,
            fileName: docParsed.value.fileName || docDraft.fileName,
            fileSha256: docParsed.value.sourceSha256 || docDraft.sourceSha256,
          });
          docBatchRes.value = r;
          docBatchCommitted.value = true;
          App.notify.ok(`批量入账完成：成功 ${r.committedCount || 0} 条，失败 ${r.failedCount || 0} 条`);
          await load();
        } catch (e) {
          docErr.value = (e && e.message) || '批量入账失败';
          App.notify.err(docErr.value);
        } finally {
          docBatchBusy.value = false;
        }
      }

      async function commitDoc() {
        if (!canCommitDoc.value || !docParsed.value) return;
        const qty = Number(docDraft.quantity);
        if (!Number.isFinite(qty) || qty <= 0) { App.notify.err('请确认有效的活动数据数量'); return; }
        docCommitBusy.value = true; docErr.value = '';
        try {
          const r = await App.API.post('/mrv/ingest-doc/commit', {
            fileName: docDraft.fileName,
            sourceSha256: docDraft.sourceSha256,
            period: docDraft.period,
            sourceType: docDraft.sourceType,
            code: docDraft.code,
            quantity: qty,
            unit: docDraft.unit,
            extractorMode: docDraft.extractorMode,
            evidenceSummary: docDraft.evidenceSummary || undefined,
          });
          docCommitRes.value = r;
          App.notify.ok(`原件已锚定区块 #${(r.chain && r.chain.blockIndex) ?? '—'} 并提交双人复核`);
          await load();
        } catch (e) {
          docErr.value = (e && e.message) || '原件上链入账失败';
          App.notify.err(docErr.value);
        } finally {
          docCommitBusy.value = false;
        }
      }

      async function load() {
        if (!picker.entId.value) return;
        loading.value = true; err.value = '';
        try {
          data.value = await App.API.get('/mrv/activity', { entId: picker.entId.value, year: year.value });
          /* 默认选中第一个有缺口的源，帮用户先补最要紧的那个 */
          const miss = data.value.missingMonths || {};
          const firstMiss = Object.keys(miss)[0];
          if (firstMiss) { form.sourceCode = firstMiss; form.month = miss[firstMiss][0]; }
        } catch (e) { err.value = e.message; data.value = null; }
        finally { loading.value = false; }
      }

      async function save() {
        if (!picker.entId.value) return;
        if (form.quantity === '' || !isFinite(Number(form.quantity))) { App.notify.err('请填写数量'); return; }
        saving.value = true;
        try {
          const r = await App.API.post('/mrv/activity', {
            entId: picker.entId.value, year: year.value, month: form.month,
            sourceCode: form.sourceCode, quantity: Number(form.quantity),
            dataOrigin: form.dataOrigin, voucherNo: form.voucherNo || undefined,
            remark: form.remark || undefined,
          });
          App.notify.ok(`已保存：${form.sourceCode} ${year.value}-${form.month} = ${form.quantity}`);
          if (r && r.hint) App.notify.warn(r.hint);
          await load();
        } catch (e) { App.notify.err(e.message); }
        finally { saving.value = false; }
      }

      onMounted(async () => {
        await picker.loadEnts();
        await load();
        if (canParseDoc.value) {
          ocrStatus.value = await App.API.get('/mrv/ingest-doc/ocr-status').catch(() => ({ ocrAvailable: false, mode: 'unconfigured' }));
          loadFactorPacks();
          loadEdgeLogs();
        }
      });
      watch(() => picker.entId.value, load);

      const sum = computed(() => (data.value && data.value.summary) || {});

      return () => h('x-page', {
        title: '活动数据台账',
        desc: '核算的唯一输入：按月填报 → 双人复核 → 缺口可见。缺项不会被估算补齐，而是列为缺口。',
      }, {
        actions: () => [entSelect(picker), h('div', { style: 'min-width:110px' }, [
          h('label', { style: 'font-size:11.6px;color:var(--tx-3);display:block;margin-bottom:4px' }, '年度'),
          h('select', {
            value: year.value,
            onChange: (e) => { year.value = Number(e.target.value); },
            style: 'width:100%;padding:6px 9px;border-radius:7px;background:var(--bg-0);border:1px solid var(--hair);color:var(--tx-0);font-size:12.4px',
          }, [2025, 2026, 2027].map((y) => h('option', { value: y }, String(y)))),
        ]), h('button', { class: 'btn sm', onClick: load, disabled: loading.value }, '刷新')],
        default: () => {
          if (loading.value) return h('div', { class: 'card' }, [h('div', { class: 'card-body' }, '加载中…')]);
          if (err.value) return h('div', { class: 'card' }, [h('div', { class: 'card-body' }, [h('div', { class: 'mrv-bad' }, err.value)])]);
          if (!data.value) return h('div', { class: 'card' }, [h('div', { class: 'card-body' }, '请选择企业')]);

          const kpis = h('div', { style: 'font-variant-numeric:tabular-nums' }, [
            mrvWorkflowBar(1),
            h('div', { class: 'grid', style: 'grid-template-columns:repeat(auto-fit,minmax(168px,1fr));margin-bottom:14px' }, [
              h('x-kpi', { label: '记录数', value: String(data.value.count), sub: '条' }),
              h('x-kpi', { label: '覆盖月份', value: `${sum.value.coveredMonths || 0}/12`, sub: '满 12 月才构成完整年' }),
              h('x-kpi', { label: '待复核', value: String(sum.value.pendingReview || 0), sub: '条 SUBMITTED' }),
              h('x-kpi', { label: 'L0 缺省值', value: String(sum.value.l0Count || 0), sub: '占比 >1% 即不可履约' }),
            ]),
          ]);

          /* 分源汇总表 */
          const srcRows = (data.value.bySource || []).map((s) => ({
            ...s,
            missing: (data.value.missingMonths || {})[s.sourceCode] || [],
          }));
          const srcTable = h('x-card', { title: '按排放源汇总' }, {
            default: () => h('x-table', {
              columns: [
                { key: 'sourceCode', title: '排放源', width: '140px' },
                { key: 'sourceType', title: '类型', width: '90px' },
                { key: 'total', title: '年度合计', align: 'right' },
                { key: 'unit', title: '单位', width: '70px' },
                { key: 'months', title: '已报月', align: 'right', width: '80px' },
                { key: 'missing', title: '缺报月份' },
              ],
              rows: srcRows,
              rowKey: 'sourceCode',
            }, {
              'col-sourceCode': ({ row }) => h('span', { class: 'mono' }, row.sourceCode),
              'col-sourceType': ({ row }) => h('span', { class: 'tag t-mute plain' }, row.sourceType),
              'col-total': ({ row }) => h('b', {}, num(row.total)),
              'col-months': ({ row }) => h('span', { class: row.months === 12 ? '' : 'mrv-miss' }, String(row.months)),
              'col-missing': ({ row }) => row.missing.length
                ? h('span', { class: 'mrv-miss' }, row.missing.join(','))
                : h('span', { class: 'dim' }, '无缺报'),
            }),
          });

          /* 录入表单 —— 仅企业端。监管/核查角色在这一页是"查数据、看缺口"，
           * 服务端 POST /mrv/activity 也只允许 ENTERPRISE，展示表单等于给出
           * 一个必然被 403 拒绝的入口。 */
          const formCard = canEditActivity() ? h('x-card', { title: '填报 / 修正一条记录' }, {
            default: () => h('div', { class: 'card-body' }, [
              h('div', { class: 'mrv-form' }, [
                h('div', {}, [h('label', {}, '排放源'), h('select', {
                  value: form.sourceCode,
                  onChange: (e) => { form.sourceCode = e.target.value; },
                }, ['COAL', 'COKE', 'GAS', 'DIESEL', 'FUEL_OIL', 'GASOLINE', 'LPG', 'COKE_OVEN_GAS', 'POWER', 'HEAT',
                  'CEMENT_CLINKER', 'ALU_ANODE', 'ALU_ANODE_EFFECT', 'AMMONIA_FEEDSTOCK', 'REFINERY_COKE_BURN']
                  .map((c) => h('option', { value: c }, c)))]),
                h('div', {}, [h('label', {}, '月份'), h('select', {
                  value: form.month,
                  onChange: (e) => { form.month = Number(e.target.value); },
                }, Array.from({ length: 12 }, (_, i) => h('option', { value: i + 1 }, `${i + 1} 月`)))]),
                h('div', {}, [h('label', {}, '数量'), h('input', {
                  type: 'number', step: '0.001', value: form.quantity,
                  onInput: (e) => { form.quantity = e.target.value; },
                })]),
                h('div', {}, [h('label', {}, '数据来源'), h('select', {
                  value: form.dataOrigin,
                  onChange: (e) => { form.dataOrigin = e.target.value; },
                }, [
                  h('option', { value: 'L3' }, 'L3 实测（计量+检定）'),
                  h('option', { value: 'L2' }, 'L2 台账（原始凭证）'),
                  h('option', { value: 'L1' }, 'L1 估算（需补录）'),
                  h('option', { value: 'L0' }, 'L0 缺省（不可履约）'),
                ])]),
                h('div', {}, [h('label', {}, '凭证号'), h('input', {
                  value: form.voucherNo, onInput: (e) => { form.voucherNo = e.target.value; },
                })]),
              ]),
              h('div', { style: 'display:flex;gap:8px;align-items:center' }, [
                h('button', { class: 'btn sm primary', onClick: save, disabled: saving.value },
                  saving.value ? '保存中…' : '保存并提交复核'),
                h('span', { class: 'tiny dim' }, '保存后状态为「已提交」，需核查端复核才计入核算'),
              ]),
              form.dataOrigin === 'L0'
                ? h('div', { class: 'mrv-warn' }, 'L0 = 活动数据缺失、按缺省值暂代。该记录会使整年不可用于履约（阈值 1%），请尽快补录原始凭证后改为 L2/L3。')
                : null,
            ]),
          }) : null;

          /* 明细表 */
          const detailTable = h('x-card', { title: `月度明细（${data.value.count} 条）` }, {
            default: () => h('x-table', {
              columns: [
                { key: 'month', title: '月', width: '56px', align: 'right' },
                { key: 'sourceCode', title: '排放源', width: '150px' },
                { key: 'quantity', title: '数量', align: 'right' },
                { key: 'unit', title: '单位', width: '70px' },
                { key: 'dataOrigin', title: '来源', width: '70px' },
                { key: 'voucherNo', title: '凭证号' },
                { key: 'status', title: '状态', width: '100px' },
              ],
              rows: data.value.records || [],
              rowKey: 'id',
            }, {
              'col-month': ({ row }) => h('span', { class: 'mono' }, String(row.month)),
              'col-sourceCode': ({ row }) => h('span', { class: 'mono' }, row.sourceCode),
              'col-quantity': ({ row }) => num(row.quantity, 3),
              'col-dataOrigin': ({ row }) => tierTag(row.dataOrigin),
              'col-voucherNo': ({ row }) => row.voucherNo ? h('span', { class: 'mono tiny' }, row.voucherNo) : h('span', { class: 'dim' }, '—'),
              'col-status': ({ row }) => h('span', {
                class: 'tag ' + (row.status === 'REVIEWED' ? 't-chain plain' : (row.status === 'REJECTED' ? 't-alert plain' : 't-warn plain')),
              }, row.status === 'REVIEWED' ? '已复核' : (row.status === 'REJECTED' ? '已驳回' : '待复核')),
            }),
          });

          /* ADR-0007 + HP-V2-03：单据与 .xlsx 多 Sheet 批量导入 + 合规 OCR 左右对照确认 */
          const docIngestCard = canParseDoc.value ? h('x-card', {
            title: '单据与 .xlsx 台账导入（原件上链 · FILE_ANCHOR）',
            sub: '支持 .xlsx 多 Sheet 批量导入与电费/质检单据取证 → 自动计算 SHA-256 指纹 + MEE 2025-47 因子正向预演 → 锚定权威链进入双人复核',
            class: 'mb-14',
          }, {
            actions: () => [
              h('select', {
                value: docErpTemplate.value,
                title: '选择来源 ERP 导出表模板映射',
                onChange: (e) => {
                  docErpTemplate.value = e.target.value;
                  if (lastRawUpload.value) parseDocPayload(lastRawUpload.value, { sheetName: docSelectedSheet.value || undefined, factorVersion: docFactorVersion.value, erpTemplate: docErpTemplate.value });
                },
                style: 'padding:5px 8px;background:var(--bg-0);border:1px solid var(--hair);color:var(--tx-0);font-size:12px',
              }, [
                h('option', { value: 'standard' }, '标准碳链通模板 (standard)'),
                h('option', { value: 'yonyou' }, '用友 YonSuite·U8 导出表 (yonyou)'),
                h('option', { value: 'kingdee' }, '金蝶云星空导出表 (kingdee)'),
                h('option', { value: 'sap' }, 'SAP MM·FI 导出表 (sap)'),
              ]),
              h('select', {
                value: docFactorVersion.value,
                title: '选择核算电网因子版本（本厂偏好自动记忆）',
                onChange: (e) => {
                  docFactorVersion.value = e.target.value;
                  try { localStorage.setItem(DOC_FACTOR_KEY, docFactorVersion.value); } catch (err) { /* ignore */ }
                  if (lastRawUpload.value) parseDocPayload(lastRawUpload.value, { sheetName: docSelectedSheet.value || undefined, factorVersion: docFactorVersion.value });
                },
                style: 'padding:5px 8px;border-radius:7px;background:var(--bg-0);border:1px solid var(--hair);color:var(--tx-0);font-size:12px',
              }, [
                h('option', { value: 'v2026.2-MEE47' }, 'MEE 2025-47 (0.5306 · 推荐)'),
                h('option', { value: 'v2026.1' }, 'v2026.1 历史兼容 (0.5703)'),
              ]),
              h('button', {
                class: 'btn sm',
                disabled: docBusy.value,
                onClick: () => loadDemoSample('power'),
              }, '加载电费样单'),
              h('button', {
                class: 'btn sm',
                disabled: docBusy.value,
                onClick: () => loadDemoSample('coal'),
              }, '加载燃煤样单'),
            ],
            default: () => h('div', { class: 'card-body', style: 'display:flex;flex-direction:column;gap:12px' }, [
              h('div', {
                class: ['mrv-dropzone', docDragOver.value && 'is-drag'],
                onDragover: (e) => { e.preventDefault(); docDragOver.value = true; },
                onDragleave: () => { docDragOver.value = false; },
                onDrop: onDocDrop,
              }, [
                h('div', { class: 'flex between wrap gap-10', style: 'align-items:center' }, [
                  h('div', { class: 'flex gap-10 wrap', style: 'align-items:center' }, [
                    h('label', { class: 'btn sm primary', style: 'cursor:pointer;margin:0' }, [
                      docBusy.value ? '正在解析工作簿 / 单据…' : '拖拽或选择文件（.xlsx / .csv / .txt / .json / .pdf / 图片）',
                      h('input', {
                        type: 'file',
                        accept: '.xlsx,.csv,.txt,.json,.pdf,.png,.jpg,.jpeg',
                        style: 'display:none',
                        disabled: docBusy.value,
                        onChange: onDocFileChange,
                      }),
                    ]),
                    h('span', { class: 'tiny dim' }, '支持真实多 Sheet .xlsx 台账（≤ 5 MB），零重依赖原生 OOXML 解析'),
                  ]),
                  ocrStatus.value ? h('span', {
                    class: ['hh-badge', ocrStatus.value.ocrAvailable ? 'hh-badge--ok' : 'hh-badge--degraded'],
                    title: ocrStatus.value.ocrAvailable
                      ? `已接入合规 OCR 适配器（${ocrStatus.value.mode}）`
                      : '当前未配置 OCR_API_ENDPOINT / OCR_API_KEY；扫描件/图片将提供左右对照人工确认引导，绝不编造数字',
                  }, [
                    h('span', { class: 'hh-pulse' }),
                    ocrStatus.value.ocrAvailable ? '合规 OCR 已就绪' : 'OCR 未配置 · 人工对照模式',
                  ]) : null,
                ]),
              ]),

              docErr.value && h('div', { class: 'mrv-bad' }, docErr.value),

              docParsed.value && (() => {
                const dp = docParsed.value;
                const isLlm = dp.extractorMode === 'llm-multimodal';
                const isXlsx = dp.extractorMode === 'xlsx-ooxml-native' || dp.isWorkbook;
                const bs = dp.batchSummary || null;
                const sheets = Array.isArray(dp.sheets) ? dp.sheets : [];
                const batchItems = Array.isArray(dp.batchItems) ? dp.batchItems : [];
                const sbs = dp.sideBySideConfirm || null;
                const showOcrSplit = !!(sbs || dp.ocrAvailable === false && dp.confidence === 0);

                const draftFieldsEl = h('div', { class: 'mrv-form' }, [
                  h('div', {}, [h('label', {}, '核算周期（period）'), h('input', {
                    value: docDraft.period, onInput: (e) => { docDraft.period = e.target.value; },
                  })]),
                  h('div', {}, [h('label', {}, '排放源类型（sourceType）'), h('input', {
                    value: docDraft.sourceType, onInput: (e) => { docDraft.sourceType = e.target.value; },
                  })]),
                  h('div', {}, [h('label', {}, '源编码（code）'), h('input', {
                    value: docDraft.code, onInput: (e) => { docDraft.code = e.target.value; },
                  })]),
                  h('div', {}, [h('label', {}, '活动数据量（可微调确认）'), h('input', {
                    type: 'number', step: '0.001', value: docDraft.quantity,
                    onInput: (e) => { docDraft.quantity = e.target.value; },
                  })]),
                  h('div', {}, [h('label', {}, '单位（unit）'), h('input', {
                    value: docDraft.unit, onInput: (e) => { docDraft.unit = e.target.value; },
                  })]),
                ]);

                return h('div', {
                  style: 'border:1px solid var(--hh-line-2, var(--hair));border-radius:10px;padding:13px 15px;background:var(--hh-panel-2, rgba(255,255,255,.02))',
                }, [
                  h('div', { class: 'flex between wrap gap-8 mb-12', style: 'align-items:center' }, [
                    h('div', { class: 'flex gap-8 wrap', style: 'align-items:center' }, [
                      h('span', { class: ['hh-badge', (isLlm || isXlsx) ? 'hh-badge--ok' : 'hh-badge--degraded'] }, [
                        h('span', { class: 'hh-pulse' }),
                        isXlsx ? 'OOXML 多 Sheet 引擎' : (isLlm ? 'AI 多模态抽取' : '确定性离线引擎'),
                      ]),
                      tierTag(dp.qualityTier || 'L2'),
                      h('span', { class: 'hh-badge' }, `因子 ${dp.factorVersion || docFactorVersion.value}`),
                      h('span', { class: 'hh-badge' }, `置信度 ${Math.round(Number(dp.confidence || 0) * 100)}%`),
                      h('span', { class: 'tiny dim hh-num' }, `${dp.fileName} · ${num(dp.fileBytes || 0, 0)} B`),
                    ]),
                    h('span', {
                      class: 'hh-num',
                      style: 'font-size:15px;font-weight:700;color:var(--hh-ok-tx, #6ee7b7)',
                    }, `正向预演：${num(dp.estimatedEmissionTco2, 3)} tCO₂e`),
                  ]),

                  /* 多 Sheet 切换栏与 batchSummary（.xlsx 工作簿） */
                  sheets.length ? h('div', { class: 'mb-12' }, [
                    h('div', { class: 'tiny dim mb-6' }, `工作表选择（共 ${sheets.length} 个 Sheet，点击切换单独解析）：`),
                    h('div', { class: 'flex gap-6 wrap mb-8' }, [
                      h('button', {
                        class: ['btn xs', !docSelectedSheet.value && 'primary'],
                        disabled: docBusy.value,
                        onClick: () => switchSheet(null),
                      }, '全部 Sheet'),
                      ...sheets.map((sh) => h('button', {
                        class: ['btn xs', (docSelectedSheet.value === sh.name || (sh.selected && docSelectedSheet.value)) && 'primary'],
                        disabled: docBusy.value,
                        onClick: () => switchSheet(sh),
                      }, `${sh.name} (${sh.validCount}/${sh.itemCount})`)),
                    ]),
                    bs ? h('div', { class: 'mrv-ok', style: 'margin-top:0;display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap' }, [
                      h('div', {}, [
                        h('b', {}, '工作簿批量解析汇总（batchSummary）：'),
                        `共 ${bs.totalRows} 行 · 有效 ${bs.validRows} 行 · 缺口 ${bs.invalidRows} 行 · 合计预演碳排 ${num(bs.totalEstimatedEmissionTco2, 3)} tCO₂e`,
                      ]),
                      canCommitDoc.value && bs.validRows > 0
                        ? h('button', {
                          class: 'btn sm primary',
                          disabled: docBatchBusy.value || docBatchCommitted.value,
                          onClick: commitBatchDoc,
                        }, docBatchCommitted.value ? '✓ 本批次已批量入账' : (docBatchBusy.value ? '正在批量入账…' : `一键批量入账全部有效行（${bs.validRows} 条）`))
                        : null,
                    ]) : null,
                    (dp.cleanedWarnings && dp.cleanedWarnings.length)
                      ? h('div', { class: 'mrv-warn mt-8', style: 'margin-bottom:0' }, [
                        h('b', {}, `工业脏表清洗明细（cleanedWarnings · ${dp.cleanedWarnings.length} 条）：`),
                        ...dp.cleanedWarnings.map((w) => h('div', { class: 'tiny', style: 'margin-top:2px' }, '· ' + w)),
                      ])
                      : null,
                    (dp.outlierWarnings && dp.outlierWarnings.length)
                      ? h('div', {
                        style: 'margin-top:8px;padding:12px 14px;border:1px solid #f59e0b;border-left:4px solid #ef4444;background:rgba(245,158,11,.10)',
                      }, [
                        h('b', { style: 'display:block;margin-bottom:6px;color:#fcd34d;font-size:12.8px' },
                          `⚠ 统计离群异常预警（outlierWarnings · 检出 ${dp.outlierWarnings.length} 处显著偏离，建议人工核验原始计量凭证）：`),
                        h('x-table', {
                          columns: [
                            { key: 'row', title: '行号', width: '76px', align: 'right' },
                            { key: 'field', title: '字段 / 排放源', width: '140px' },
                            { key: 'value', title: '异常值', align: 'right', width: '110px' },
                            { key: 'deviation', title: '偏离幅度', width: '120px' },
                            { key: 'suggestion', title: '复核建议' },
                          ],
                          rows: dp.outlierWarnings,
                          rowKey: (r, idx) => String(idx),
                        }, {
                          'col-row': ({ row }) => h('span', { class: 'mono tiny', style: 'color:#fda4af' }, `第 ${row.row ?? row.rowIndex ?? '?'} 行`),
                          'col-field': ({ row }) => h('span', { class: 'mono tiny' }, row.field || row.code || row.sourceCode || '—'),
                          'col-value': ({ row }) => h('b', { class: 'mono', style: 'color:#fda4af' }, row.value !== undefined ? String(row.value) : (row.activityValue !== undefined ? String(row.activityValue) : '—')),
                          'col-deviation': ({ row }) => h('span', { class: 'mono tiny', style: 'color:#fcd34d' }, row.deviation || row.zScoreText || (row.deviationPct !== undefined ? `${row.deviationPct}%` : (row.zScore !== undefined ? `Z=${row.zScore}` : '显著离群'))),
                          'col-suggestion': ({ row }) => h('span', { class: 'tiny' }, row.suggestion || row.reason || row.message || '请核对单位换算（kg/t、kWh/MWh）与原始结算单'),
                        }),
                      ])
                      : null,
                    (dp.rowErrors && dp.rowErrors.length)
                      ? h('div', { class: 'mrv-bad mt-8', style: 'margin-bottom:0' }, [
                        h('b', { style: 'display:block;margin-bottom:6px' }, `行级报错定位（rowErrors · ${dp.rowErrors.length} 处缺口需修正）：`),
                        h('x-table', {
                          columns: [
                            { key: 'sheet', title: 'Sheet 名', width: '130px' },
                            { key: 'row', title: '行号', width: '76px', align: 'right' },
                            { key: 'field', title: '缺失/错误字段', width: '140px' },
                            { key: 'reason', title: '原因与修正指引' },
                          ],
                          rows: dp.rowErrors,
                          rowKey: (r, idx) => String(idx),
                        }, {
                          'col-sheet': ({ row }) => h('span', { class: 'mono tiny' }, row.sheet || row.sheetName || 'Sheet1'),
                          'col-row': ({ row }) => h('span', { class: 'mono tiny' }, `第 ${row.row ?? row.rowIndex ?? '?'} 行`),
                          'col-field': ({ row }) => h('span', { class: 'mono tiny', style: 'color:#fda4af' }, row.field || (Array.isArray(row.missingFields) ? row.missingFields.join(', ') : '—')),
                          'col-reason': ({ row }) => h('span', { class: 'tiny' }, row.reason || row.message || '字段缺失或格式非法'),
                        }),
                      ])
                      : null,
                    docBatchRes.value
                      ? h('div', { class: 'mrv-ok mt-8', style: 'margin-bottom:0' },
                        `✓ 批量入账回执：已成功写入 ${docBatchRes.value.committedCount || 0} 条（失败 ${docBatchRes.value.failedCount || 0} 条），状态为 SUBMITTED 待双人复核。`)
                      : null,
                    batchItems.length ? h('div', { class: 'mt-8', style: 'max-height:260px;overflow:auto;border:1px solid var(--hair)' }, [
                      h('x-table', {
                        columns: [
                          { key: 'period', title: '周期', width: '90px' },
                          { key: 'code', title: '源编码', width: '100px' },
                          { key: 'activityValue', title: '数量', align: 'right', width: '90px' },
                          { key: 'unit', title: '单位', width: '70px' },
                          { key: 'estimatedEmissionTco2', title: '预演排放(t)', align: 'right', width: '110px' },
                          { key: 'valid', title: '状态', width: '80px' },
                          { key: 'pick', title: '确认入账', width: '90px' },
                        ],
                        rows: batchItems,
                        rowKey: (r, idx) => String(idx),
                      }, {
                        'col-period': ({ row }) => h('span', { class: 'mono tiny' }, row.period || '—'),
                        'col-code': ({ row }) => h('span', { class: 'mono tiny' }, row.code || '—'),
                        'col-activityValue': ({ row }) => num(row.normalizedValue ?? row.activityValue, 3),
                        'col-estimatedEmissionTco2': ({ row }) => num(row.estimatedEmissionTco2, 3),
                        'col-valid': ({ row }) => h('span', { class: ['tag plain', row.valid ? 't-chain' : 't-warn'] }, row.valid ? '有效' : '缺口'),
                        'col-pick': ({ row }) => h('button', {
                          class: 'btn xs',
                          onClick: () => { fillDraftFromItem(row, dp.fileName); App.notify.info(`已填入第 ${row.rowIndex || ''} 行待入账`); },
                        }, '填入表单'),
                      }),
                    ]) : null,
                  ]) : null,

                  h('div', { class: 'mb-12' }, [
                    h('div', { class: 'tiny dim mb-4' }, '原件 SHA-256 指纹（点击复制，提交后写入权威链 FILE_ANCHOR 防篡改）'),
                    h('div', {
                      class: 'hashbox hh-hash',
                      style: 'cursor:pointer',
                      onClick: () => App.copyText(dp.sourceSha256),
                    }, dp.sourceSha256 || '—'),
                  ]),

                  /* OCR 左右对照确认区 vs 常规确认表单 */
                  showOcrSplit ? h('div', { class: 'mrv-ocr-split mb-12' }, [
                    h('div', { style: 'border:1px solid var(--hair);border-radius:8px;padding:12px;background:var(--bg-0)' }, [
                      h('div', { class: 'flex between mb-8', style: 'align-items:center' }, [
                        h('b', { style: 'font-size:12.5px' }, '左栏 · 原件 / OCR 识别对照'),
                        h('span', { class: ['hh-badge', dp.ocrAvailable ? 'hh-badge--ok' : 'hh-badge--degraded'] },
                          dp.ocrAvailable ? 'OCR 已提取' : '未配置 OCR · 人工核对'),
                      ]),
                      docPreviewDataUrl.value
                        ? h('img', { src: docPreviewDataUrl.value, alt: dp.fileName, style: 'max-width:100%;max-height:220px;border-radius:6px;border:1px solid var(--hair);margin-bottom:8px;display:block' })
                        : null,
                      sbs && sbs.ocrTextPreview
                        ? h('pre', { class: 'mono-pre', style: 'max-height:180px;font-size:11px' }, sbs.ocrTextPreview)
                        : h('div', { class: 'mrv-warn', style: 'margin:0' },
                          dp.ocrGuide || '当前环境未配置合规 OCR 服务（OCR_API_ENDPOINT / OCR_API_KEY）。系统绝不编造数字，请对照原始扫描件在右侧人工核对并填报活动数据，原件 SHA-256 仍会完整锚定上链。'),
                    ]),
                    h('div', { style: 'border:1px solid var(--hair);border-radius:8px;padding:12px;background:var(--bg-0)' }, [
                      h('b', { style: 'font-size:12.5px;display:block;margin-bottom:8px' }, '右栏 · 人工核对与结构化入账字段'),
                      draftFieldsEl,
                    ]),
                  ]) : draftFieldsEl,

                  h('div', { class: 'tiny muted mb-8', style: 'line-height:1.7' },
                    `匹配因子：${dp.factorName || '—'}（${dp.factorSource || 'methodology.js'}） · 推导式：${dp.formula || '—'}`),

                  (dp.evidenceSnippets && dp.evidenceSnippets.length)
                    ? h('div', { class: 'mb-8' }, [
                      h('div', { class: 'tiny dim mb-4' }, '原文佐证摘录（evidenceSnippets）'),
                      h('div', { class: 'mrv-ok', style: 'margin-top:0' }, dp.evidenceSnippets.map((s) => h('div', { class: 'mrv-mono' }, '· ' + s))),
                    ])
                    : null,

                  (dp.gaps && dp.gaps.length)
                    ? h('div', { class: 'mrv-warn mb-8' }, '缺失告警（gaps）：' + dp.gaps.join('；'))
                    : null,
                  (dp.warnings && dp.warnings.length)
                    ? h('div', { class: 'mrv-warn mb-8' }, '提示：' + dp.warnings.join('；'))
                    : null,

                  canCommitDoc.value
                    ? h('div', { class: 'flex gap-8 wrap mt-12', style: 'align-items:center' }, [
                      h('button', {
                        class: 'btn sm primary',
                        disabled: docCommitBusy.value,
                        onClick: commitDoc,
                      }, docCommitBusy.value ? '正在锚定权威链并提交…' : '原件哈希上链并提交双人复核'),
                      h('span', { class: 'tiny dim' }, '提交后状态为 SUBMITTED（L2），写入权威链 FILE_ANCHOR，不绕过双人复核'),
                    ])
                    : h('div', { class: 'tiny dim mt-8' }, '当前为核查端预览态：仅企业端可执行「原件哈希上链并提交双人复核」。'),
                ]);
              })(),

              docCommitRes.value && (() => {
                const cr = docCommitRes.value;
                const ch = cr.chain || {};
                return h('div', {
                  class: 'mrv-ok',
                  style: 'display:flex;flex-direction:column;gap:8px',
                }, [
                  h('div', { class: 'flex between wrap gap-8', style: 'align-items:center' }, [
                    h('span', { class: 'hh-badge hh-badge--ok' }, [
                      h('span', { class: 'hh-pulse' }),
                      `已入待双人复核队列（${cr.status || 'SUBMITTED'}）`,
                    ]),
                    h('span', { class: 'hh-num tiny' }, `单据号 ${cr.docNo || '—'} · 区块 #${ch.blockIndex ?? '—'}`),
                  ]),
                  h('div', { class: 'tiny' }, cr.nextStep || '已锚定原件哈希并提交至待双人复核队列，下方活动数据台账已自动刷新。'),
                  h('div', { class: 'flex gap-8 wrap', style: 'align-items:center' }, [
                    h('span', { class: 'hh-hash' }, `FILE_ANCHOR txId: ${App.fmt.short(ch.txId, 18)}`),
                    ch.txId && h('button', {
                      class: 'btn sm primary',
                      onClick: () => App.go('/explorer/tx/' + ch.txId),
                    }, '一键查链验真 ↗'),
                  ]),
                ]);
              })(),
            ]),
          }) : null;

          /* V3.7 模块 A：可插拔因子包管理（Factor Packs，内嵌于工作台，不新增侧边栏菜单） */
          const BUILTIN_PACK_FALLBACK = [
            { packId: 'v2026.1-MEE2024', name: 'MEE 2024 0.5703 [历史批次冻结]', version: 'v2026.1', sourceRef: '环办气候函〔2023〕43号', factorCount: 14, factorPackHash: 'builtin-frozen-05703', isActive: false, builtin: true },
            { packId: 'v2026.2-MEE47', name: 'MEE 2025-47 0.5306 [当前新批次生效]', version: 'v2026.2-MEE47', sourceRef: '生态环境部 2025 年第 47 号公告', factorCount: 14, factorPackHash: 'builtin-active-05306', isActive: true, builtin: true },
            { packId: 'eu-cbam-default-2026', name: 'EU CBAM 默认值因子包', version: 'EU-2023/1773', sourceRef: 'Regulation (EU) 2023/1773 / JRC', factorCount: 12, factorPackHash: 'builtin-cbam-jrc', isActive: false, builtin: true },
          ];
          const displayPacks = fpList.value.length ? fpList.value : BUILTIN_PACK_FALLBACK;
          const factorPacksCard = canParseDoc.value ? h('x-card', {
            title: '可插拔因子包管理（Factor Packs · 存量冻结 / 增量生效）',
            sub: '内置 MEE 2024 (0.5703 历史冻结)、MEE 2025-47 (0.5306 新批次生效) 与 EU CBAM 默认值，支持导入 CLCD/CPCD/Ecoinvent 自定义因子包',
            class: 'mt-16',
          }, {
            actions: () => [
              h('button', { class: 'btn sm', onClick: loadFactorPacks, disabled: fpLoading.value }, fpLoading.value ? '刷新中…' : '刷新因子包'),
              canCommitDoc.value ? h('button', { class: 'btn sm primary', onClick: () => { fpImportOpen.value = !fpImportOpen.value; } },
                fpImportOpen.value ? '收起导入面板' : '导入自定义因子包 (JSON/CSV)') : null,
            ],
            default: () => h('div', { class: 'card-body col gap-12' }, [
              fpImportOpen.value ? h('div', { style: 'padding:14px;background:#141436;border:1px solid #262648;display:flex;flex-direction:column;gap:10px' }, [
                h('div', { class: 'mrv-form', style: 'margin-bottom:0' }, [
                  h('div', {}, [h('label', {}, '因子包名称'), h('input', { value: fpImportName.value, onInput: (e) => { fpImportName.value = e.target.value; } })]),
                  h('div', {}, [h('label', {}, '出处文件号 / 数据库来源'), h('input', { value: fpImportSource.value, onInput: (e) => { fpImportSource.value = e.target.value; } })]),
                  h('div', { style: 'display:flex;align-items:flex-end' }, [
                    h('label', { class: 'btn sm', style: 'cursor:pointer;margin:0' }, [
                      '上传 JSON / CSV 文件',
                      h('input', { type: 'file', accept: '.json,.csv,.txt', style: 'display:none', onChange: onFpFileUpload }),
                    ]),
                  ]),
                ]),
                h('textarea', {
                  class: 'input mono',
                  style: 'width:100%;height:96px;font-size:11.5px',
                  placeholder: '粘贴 JSON（如 [{"code":"POWER","ef":0.5306,"unit":"tCO2/MWh"}]）或 CSV（code,name,ef,unit）',
                  value: fpImportText.value,
                  onInput: (e) => { fpImportText.value = e.target.value; },
                }),
                h('div', { class: 'flex gap-8 wrap', style: 'align-items:center' }, [
                  h('button', { class: 'btn sm primary', disabled: fpImportBusy.value, onClick: submitFactorPackImport },
                    fpImportBusy.value ? '校验并计算 SM3 指纹…' : '提交导入并计算 SM3 完整性哈希'),
                  h('span', { class: 'tiny dim' }, 'POST /api/factor-packs/import · 自动校验字段合法性与 SM3 摘要'),
                ]),
                fpImportErr.value ? h('div', { class: 'mrv-bad' }, fpImportErr.value) : null,
                fpImportRes.value ? h('div', { class: 'mrv-ok' }, `✓ 导入成功：packId=${fpImportRes.value.packId || '—'} · SM3 指纹=${String(fpImportRes.value.factorPackHash || '—').slice(0, 24)}…`) : null,
                fpRowErrors.value.length ? h('div', { class: 'mrv-bad' }, `校验报错（${fpRowErrors.value.length} 项）：` + fpRowErrors.value.map((x) => `第${x.row || '?'}行 ${x.reason || x.message}`).join('；')) : null,
              ]) : null,

              h('x-table', {
                columns: [
                  { key: 'name', title: '因子包名称' },
                  { key: 'version', title: '版本', width: '125px' },
                  { key: 'sourceRef', title: '出处文件号' },
                  { key: 'factorCount', title: '因子数', align: 'right', width: '76px' },
                  { key: 'hash', title: 'SM3 完整性哈希', width: '150px' },
                  { key: 'ops', title: '状态 / 操作', width: '140px' },
                ],
                rows: displayPacks,
                rowKey: (r, idx) => String(r.packId || r.id || idx),
              }, {
                'col-version': ({ row }) => h('span', { class: 'mono tiny' }, row.version || row.packId || '—'),
                'col-factorCount': ({ row }) => h('span', { class: 'mono' }, String(row.factorCount ?? (Array.isArray(row.factors) ? row.factors.length : '—'))),
                'col-hash': ({ row }) => h('span', { class: 'mono tiny dim' }, row.factorPackHash ? String(row.factorPackHash).slice(0, 16) : '—'),
                'col-ops': ({ row }) => row.isActive
                  ? h('span', { class: 'hh-badge hh-badge--ok' }, '当前新批次默认')
                  : (canCommitDoc.value
                    ? h('button', {
                      class: 'btn xs primary',
                      disabled: fpActivating.value === (row.packId || row.id),
                      onClick: () => activateFactorPack(row.packId || row.id),
                    }, fpActivating.value === (row.packId || row.id) ? '切换中…' : '设为新批次默认')
                    : h('span', { class: 'tiny dim' }, '已归档/备选')),
              }),
            ]),
          }) : null;

          /* V3.7 模块 B：边缘签名数采接入（Webhook / MQTT / OPC-UA） */
          const edgeIngestCard = canParseDoc.value ? h('x-card', {
            title: '边缘签名数采接入（Webhook / MQTT / OPC-UA）',
            sub: '支持工业网关与 SCADA/PLC 通过国密 SM2 签名 + ±300s 时间窗防重放直推实测指标至平台',
            class: 'mt-16',
          }, {
            actions: () => [
              h('button', { class: 'btn sm', onClick: loadEdgeLogs, disabled: edgeLoading.value }, edgeLoading.value ? '刷新中…' : '刷新推送记录'),
            ],
            default: () => h('div', { class: 'card-body col gap-12' }, [
              h('div', { style: 'display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:10px;background:#141436;border:1px solid #262648;padding:12px 14px;font-size:12px' }, [
                h('div', {}, [
                  h('div', { class: 'tiny dim' }, '标准边缘接入端点（支持 Webhook / MQTT 桥 / OPC-UA）'),
                  h('div', { class: 'mono', style: 'color:#00ffb9;margin-top:4px;cursor:pointer', onClick: () => App.copyText('POST /api/edge/webhook/ingest') }, 'POST /api/edge/webhook/ingest'),
                ]),
                h('div', {}, [
                  h('div', { class: 'tiny dim' }, '安全防伪与防重放机制'),
                  h('div', { style: 'color:#ffffff;margin-top:4px' }, '国密 SM2 报文签名验签 + ±300s 时间窗 + Nonce 防重放'),
                ]),
                h('div', {}, [
                  h('div', { class: 'tiny dim' }, '一键联调模拟网关命令'),
                  h('div', { class: 'mono', style: 'color:#00cccc;margin-top:4px;cursor:pointer', onClick: () => App.copyText('node tools/edge-gateway-sim.mjs') }, 'node tools/edge-gateway-sim.mjs'),
                ]),
              ]),
              h('x-table', {
                columns: [
                  { key: 'deviceId', title: '设备 ID', width: '150px' },
                  { key: 'protocol', title: '协议', width: '96px' },
                  { key: 'metricCount', title: '指标数', align: 'right', width: '76px' },
                  { key: 'sigValid', title: 'SM2 验签', width: '110px' },
                  { key: 'digest', title: '存证摘要' },
                  { key: 'receivedAt', title: '推送时间', width: '155px' },
                ],
                rows: edgeLogs.value,
                rowKey: (r, idx) => String(r.id || r.ingestId || idx),
                empty: '暂无边缘设备推送记录（可运行 node tools/edge-gateway-sim.mjs 发起一键模拟推送）',
              }, {
                'col-deviceId': ({ row }) => h('span', { class: 'mono tiny' }, row.deviceId || '—'),
                'col-protocol': ({ row }) => h('span', { class: 'tag plain t-chain' }, row.protocol || 'WEBHOOK'),
                'col-metricCount': ({ row }) => h('span', { class: 'mono' }, String(row.metricCount ?? (Array.isArray(row.metrics) ? row.metrics.length : 1))),
                'col-sigValid': ({ row }) => {
                  const ok = row.sigValid !== false && row.signatureValid !== false && row.verified !== false;
                  return h('span', { class: ['hh-badge', ok ? 'hh-badge--ok' : 'hh-badge--tamper'] }, ok ? 'SM2 验签 PASS' : '验签失败');
                },
                'col-digest': ({ row }) => h('span', { class: 'mono tiny dim' }, String(row.payloadDigest || row.digest || row.txId || '—').slice(0, 22) + (row.payloadDigest || row.digest || row.txId ? '…' : '')),
                'col-receivedAt': ({ row }) => h('span', { class: 'tiny dim mono' }, String(row.receivedAt || row.createdAt || '—').slice(0, 19)),
              }),
            ]),
          }) : null;

          return h('div', {}, [kpis, docIngestCard, srcTable, formCard, detailTable, factorPacksCard, edgeIngestCard]);
        },
      });
    },
  });

  /* ==================================================================
   * 2. 核算作业
   * ================================================================== */
  const PageMrvCalc = defineComponent({
    name: 'page-mrv-calc',
    setup() {
      injectStyle();
      const picker = useEntPicker();
      const year = ref(new Date().getFullYear());
      const preview = ref(null);
      const batch = ref(null);
      const verify = ref(null);
      const batches = ref([]);
      const busy = ref(false);
      const err = ref('');
      const tab = ref('overview');

      async function loadBatches() {
        if (!picker.entId.value) return;
        try {
          const d = await App.API.get('/mrv/calc/batches', { entId: picker.entId.value, year: year.value });
          batches.value = (d && d.items) || [];
        } catch (e) { batches.value = []; }
      }

      async function doPreview() {
        if (!picker.entId.value) return;
        busy.value = true; err.value = ''; batch.value = null; verify.value = null;
        try {
          preview.value = await App.API.post('/mrv/calc/preview', { entId: picker.entId.value, year: year.value });
          tab.value = 'overview';
        } catch (e) { err.value = e.message; preview.value = null; }
        finally { busy.value = false; }
      }

      async function doCalc() {
        if (!picker.entId.value) return;
        if (!(await App.confirm('将本次核算结果落库为一个核算批次？\n\n落库后该批次会计算输入/结果摘要，可用于事后复算校验。'))) return;
        busy.value = true;
        try {
          const r = await App.API.post('/mrv/calc', { entId: picker.entId.value, year: year.value });
          batch.value = r;
          App.notify.ok(`核算已落库：${r.batchNo}（${r.result.total} tCO₂e）`);
          await loadBatches();
          await doVerify(r.batchNo);
        } catch (e) { App.notify.err(e.message); }
        finally { busy.value = false; }
      }

      async function doVerify(batchNo) {
        const no = batchNo || (batch.value && batch.value.batchNo);
        if (!no) return;
        try { verify.value = await App.API.get(`/mrv/calc/batch/${no}/verify`); }
        catch (e) { verify.value = { ok: false, reason: e.message }; }
      }

      /* 2026-10-29（QA-P1-01）：核查端/监管端打开的是"复核核算批次"语境，
       * 此前挂载与企业切换时会自动跑一次正向 preview——对没有活动数据的企业
       * 必然收到 409 冲突，页面刚打开就弹红色报错。
       *
       * 2026-10-30 修正：完全关掉自动试算走过了头。监管/核查端进入本页后
       * "核算结果"标签页只剩一块红字「尚未试算」，必须先点一次按钮才有内容，
       * 而监管端连"重新试算"都不该点（那是企业侧的写操作入口）。实测
       * POST /mrv/calc/preview 对全部角色放开（纯试算、不落库、不改数据），
       * 因此复核语境也自动试算；失败（该企业本年度无活动数据）则静默切到
       * 批次列表——那里有已落库的历史批次可看，不需要弹红。 */
      const isVerifierReview = role() !== 'ENTERPRISE';
      async function previewOrFallback() {
        if (!picker.entId.value) return;
        await doPreview();
        if (!preview.value) { err.value = ''; tab.value = 'batch'; await loadBatches(); }
      }
      onMounted(async () => {
        await picker.loadEnts();
        if (!isVerifierReview) await loadBatches();
        await previewOrFallback();
      });
      watch(() => picker.entId.value, async () => {
        if (!isVerifierReview) await loadBatches();
        await previewOrFallback();
      });

      const p = computed(() => preview.value || {});

      function overviewTab() {
        if (!preview.value) {
          return h('div', { class: 'card' }, [
            h('div', { class: 'card-body' }, [
              h('div', { class: 'mrv-bad' }, err.value || '尚未试算'),
            ]),
          ]);
        }
        const u = p.value.uncertainty || {};
        const kpis = h('div', { style: 'font-variant-numeric:tabular-nums' }, [
          mrvWorkflowBar(3),
          h('div', { class: 'grid', style: 'grid-template-columns:repeat(auto-fit,minmax(172px,1fr));margin-bottom:14px' }, [
            h('x-kpi', { label: '排放总量', value: num(p.value.total, 1), sub: 'tCO₂e' }),
            h('x-kpi', { label: '范围一', value: num(p.value.scope1, 1), sub: 'tCO₂e · 直接' }),
            h('x-kpi', { label: '范围二', value: num(p.value.scope2, 1), sub: 'tCO₂e · 间接' }),
            h('x-kpi', { label: 'U95 相对', value: u.u95Rel ? pct(u.u95Rel, 2) : '—', sub: `k=${u.k || '—'}` }),
          ]),
        ]);

        /* 完整性 / 可履约状态 —— 必须显眼 */
        const banner = p.value.complete
          ? h('div', { class: 'mrv-ok' }, `核算完整：${p.value.rows.length} 个排放源全部有数据，覆盖率 ${pct(p.value.coverageRatio, 0)}。`)
          : h('div', { class: 'mrv-bad' }, `核算不完整：缺 ${p.value.gapCount} 项。缺口如下：`
            + (p.value.gaps || []).map((g) => `${g.cn || g.code}（${g.msg}）`).join('；'));

        const usable = p.value.usableForCompliance
          ? h('div', { class: 'mrv-ok' }, `数据质量 ${p.value.quality.code}（${p.value.quality.reason}），可用于履约清缴。`)
          : h('div', { class: 'mrv-warn' }, `不可用于履约：${(p.value.notUsableReason || []).join('；')}`);

        /* 【2026-11-03】必须写清"这个数为什么与总览差几个量级"。
         * /ent/overview 的累计排放来自**上报单**（企业按季度申报的能源消耗），
         * 本页只算**活动数据台账**里已录入的明细。台账几乎空白时（实测部分试点企业
         * 仅录入 1 条柴油 10t），本页 29.5 t 与总览 12.1 万 t 会并排出现，
         * 读者第一反应是"数据串了"。这里给出两处数字的来源与差额解释。 */
        const crossNote = h('div', {
          style: 'font-size:11.6px;color:var(--tx-3);line-height:1.7;padding:8px 12px;'
            + 'border-left:2px solid var(--hair);background:rgba(255,255,255,.02);border-radius:4px;margin-top:8px',
        }, [
          h('b', { style: 'color:var(--tx-2)' }, '与「企业总览」累计排放的口径差异：'),
          '总览的年度排放来自碳排放上报单（按季度申报的能源消耗），',
          '本页只汇总活动数据台账中已录入的月度明细。',
          '台账未录满时，本页数值会显著小于总览 —— 这是"未录入"，不是"未排放"。',
          '两处都只统计本企业；要补齐差额，请在「活动数据台账」按月录入。',
        ]);

        /* 分源明细 —— 一个总数变 N 条可核对推导 */
        const rowsCard = h('x-card', { title: '分源明细（逐项可核对）' }, {
          default: () => h('x-table', {
            columns: [
              { key: 'code', title: '排放源', width: '150px' },
              { key: 'scope', title: '范围', width: '60px', align: 'right' },
              { key: 'emission', title: '排放量', align: 'right' },
              { key: 'unit', title: '单位', width: '70px' },
              { key: 'ef', title: '因子', align: 'right', width: '100px' },
              { key: 'tier', title: '因子等级', width: '130px' },
              { key: 'dataOrigin', title: '数据', width: '70px' },
              { key: 'status', title: '状态', width: '100px' },
            ],
            rows: p.value.rows || [],
            rowKey: 'code',
          }, {
            'col-code': ({ row }) => h('span', { class: 'mono' }, row.code),
            'col-emission': ({ row }) => row.emission === null ? h('span', { class: 'mrv-miss' }, '未核算') : h('b', {}, num(row.emission, 3)),
            'col-unit': ({ row }) => h('span', { class: 'tiny dim' }, row.unit || ''),
            'col-ef': ({ row }) => row.ef === undefined ? h('span', { class: 'dim' }, '—') : num(row.ef, 6),
            'col-tier': ({ row }) => h('span', { class: 'tiny' }, row.tier || '—'),
            'col-dataOrigin': ({ row }) => tierTag(row.dataOrigin),
            'col-status': ({ row }) => h('span', { class: row.status === 'OK' ? 'tag t-chain plain' : 'tag t-alert plain' }, row.status),
          }),
        });

        /* 不确定度分解 */
        const uRow = (u.contributions || []).slice(0, 6);
        const uCard = uRow.length ? h('x-card', { title: '不确定度分量（贡献占比）' }, {
          default: () => h('div', { class: 'card-body' }, [
            h('div', { class: 'mrv-mono', style: 'margin-bottom:9px' }, u.formula || ''),
            ...uRow.map((c) => h('div', { style: 'display:flex;align-items:center;gap:10px;padding:5px 0;border-bottom:1px solid var(--hair)' }, [
              h('span', { class: 'mono', style: 'width:150px;font-size:11.5px' }, c.key),
              h('div', { style: 'flex:1;height:6px;background:var(--bg-0);border-radius:3px;overflow:hidden' }, [
                h('div', { style: `height:100%;width:${Math.min(100, c.sharePct)}%;background:linear-gradient(90deg,#10b981,#06b6d4)` }),
              ]),
              h('span', { class: 'mono', style: 'width:60px;text-align:right;font-size:11.5px' }, c.sharePct + '%'),
              h('span', { class: 'tiny dim', style: 'width:120px;text-align:right' }, `u_rel ${(c.uRel * 100).toFixed(2)}%`),
            ])),
            u.dominant ? h('div', { class: 'tiny dim', style: 'margin-top:8px' },
              `主导分量：${u.dominant.key}（${u.dominant.sharePct}%）—— 降不确定度应优先从这里入手`) : null,
          ]),
        }) : null;

        /* 双路径互证 + 闸门 */
        const cv = u.crossValidation || {};
        const gate = u.priorGate || {};
        const checkCard = h('x-card', { title: '验证链（三路径 + 闸门）' }, {
          default: () => h('div', { class: 'card-body' }, [
            h('div', { class: 'mrv-step' }, [
              h('div', { class: 'no' }, '1'),
              h('div', {}, [
                h('div', { class: 'tt' }, `GUM 解析 vs 蒙特卡洛：${cv.verdict || '—'}`),
                h('div', { class: 'fx' }, cv.reason || ''),
                cv.checks ? h('div', { class: 'fx' }, cv.checks.map((c) => `${c.name} ${c.value}%（阈值 ${c.tol}%）${c.pass ? '✔' : '✘'}`).join('；')) : null,
              ]),
            ]),
            h('div', { class: 'mrv-step' }, [
              h('div', { class: 'no' }, '2'),
              h('div', {}, [
                h('div', { class: 'tt' }, `先验敏感性闸门：${gate.status || '—'}`),
                h('div', { class: 'fx' }, gate.reason || ''),
              ]),
            ]),
            h('div', { class: 'mrv-step' }, [
              h('div', { class: 'no' }, '3'),
              h('div', {}, [
                h('div', { class: 'tt' }, `区间是否可对外发布：${u.publishable ? '可发布' : '不可发布'}`),
                h('div', { class: 'fx' }, u.publishBlockReason || `95% 区间 [${num(u.interval && u.interval.low, 1)}, ${num(u.interval && u.interval.high, 1)}] tCO₂e`),
              ]),
            ]),
            h('div', { class: 'mrv-mono', style: 'margin-top:8px' },
              `输入摘要 ${String(p.value.inputDigest || '').slice(0, 32)}…　结果摘要 ${String(p.value.resultDigest || '').slice(0, 32)}…`),
          ]),
        });

        return h('div', {}, [kpis, h('div', { class: 'card' }, [h('div', { class: 'card-body' }, [banner, usable, crossNote])]), rowsCard, uCard, checkCard]);
      }

      function verifyTab() {
        if (!verify.value) {
          return h('div', { class: 'card' }, [h('div', { class: 'card-body' }, '尚未校验。先执行「核算并落库」，或从下方批次列表点「复算」。')]);
        }
        const v = verify.value;
        return h('div', {}, [
          h('div', { class: 'card' }, [h('div', { class: 'card-body' }, [
            v.ok
              ? h('div', { class: 'mrv-ok' }, `可复现：${v.verdict}（${v.passed}/${v.total} 项通过）。同一输入重算得到逐位相同的摘要，这是"结果没被改过"的直接证据。`)
              : h('div', { class: 'mrv-bad' }, `不可复现：${v.verdict || v.reason}。可能原因：活动数据被改动、因子版本被替换、或核算引擎版本变了。`),
          ])]),
          h('x-card', { title: '逐项校验' }, {
            default: () => h('div', { class: 'card-body' }, (v.checks || []).map((c) => h('div', { class: 'mrv-step' }, [
              h('div', { class: 'no' }, c.pass ? '✓' : '✗'),
              h('div', {}, [h('div', { class: 'tt' }, c.name), h('div', { class: 'fx' }, c.detail || '')]),
            ]))),
          }),
        ]);
      }

      function batchTab() {
        return h('x-card', { title: '核算批次' }, {
          default: () => h('x-table', {
            columns: [
              { key: 'batchNo', title: '批次号' },
              { key: 'total', title: '排放量', align: 'right' },
              { key: 'complete', title: '完整', width: '70px' },
              { key: 'qualityTier', title: '质量', width: '64px' },
              { key: 'usableForCompliance', title: '可履约', width: '80px' },
              { key: 'u95Rel', title: 'U95', align: 'right', width: '80px' },
              { key: 'createdAt', title: '时间', width: '150px' },
              { key: 'act', title: '', width: '80px' },
            ],
            rows: batches.value,
            rowKey: 'batchNo',
            empty: '本年度尚无核算批次',
          }, {
            'col-batchNo': ({ row }) => h('span', { class: 'mono tiny' }, row.batchNo),
            'col-total': ({ row }) => num(row.total, 1),
            'col-complete': ({ row }) => h('span', { class: row.complete ? 'tag t-chain plain' : 'tag t-alert plain' }, row.complete ? '完整' : '有缺口'),
            'col-qualityTier': ({ row }) => h('span', { class: 'mono' }, row.qualityTier || '—'),
            'col-usableForCompliance': ({ row }) => row.usableForCompliance
              ? h('span', { class: 'tag t-chain plain' }, '可')
              : h('span', { class: 'tag t-mute plain' }, '否'),
            'col-u95Rel': ({ row }) => row.u95Rel ? pct(row.u95Rel, 2) : '—',
            'col-createdAt': ({ row }) => h('span', { class: 'tiny dim' }, String(row.createdAt || '').slice(0, 16)),
            'col-act': ({ row }) => h('button', {
              class: 'btn xs', onClick: () => doVerify(row.batchNo),
            }, '复算'),
          }),
        });
      }

      return () => h('x-page', {
        title: '核算作业',
        desc: '活动数据 → 正向核算（AD×EF）→ 分源明细 → 可复算摘要 → 双路径互证。配额不参与核算，只用于事后比对缺口。',
      }, {
        actions: () => [entSelect(picker),
          h('button', { class: 'btn sm', onClick: doPreview, disabled: busy.value }, busy.value ? '计算中…' : '重新试算'),
          /* 「核算并落库」是写操作，服务端只放行 ENTERPRISE/ADMIN/VERIFIER；
           * 监管端在这一页是复核语境（看历史批次、验摘要），不显示落库按钮。 */
          canWriteCalc()
            ? h('button', { class: 'btn sm primary', onClick: doCalc, disabled: busy.value || !preview.value }, '核算并落库')
            : null],
        default: () => {
          const tabs = h('div', { class: 'mrv-tabs' }, [
            ['overview', '核算结果'], ['verify', '可复算校验'], ['batch', '批次列表'],
          ].map(([k, label]) => h('div', {
            class: 'mrv-tab' + (tab.value === k ? ' on' : ''), onClick: () => { tab.value = k; if (k === 'batch') loadBatches(); },
          }, label)));

          let body;
          if (busy.value && !preview.value) body = h('div', { class: 'card' }, [h('div', { class: 'card-body' }, '核算中…')]);
          else if (tab.value === 'overview') body = overviewTab();
          else if (tab.value === 'verify') body = verifyTab();
          else body = batchTab();

          return h('div', {}, [tabs, body]);
        },
      });
    },
  });

  /* ==================================================================
   * 3. 因子台账（公开，无需登录）
   * ================================================================== */
  const PageMrvFactor = defineComponent({
    name: 'page-mrv-factor',
    setup() {
      injectStyle();
      const data = ref(null);
      const loading = ref(false);
      const err = ref('');
      const cat = ref('');

      async function load() {
        loading.value = true; err.value = '';
        try { data.value = await App.API.get('/mrv/factor', cat.value ? { category: cat.value } : {}); }
        catch (e) { err.value = e.message; }
        finally { loading.value = false; }
      }
      onMounted(load);

      return () => h('x-page', {
        title: '排放因子台账',
        desc: '每个因子都给出三要素（NCV/CC/OF）与文号出处，任何人不登录也能逐条复算。核算是科学，不是相信。',
      }, {
        actions: () => [
          h('select', {
            value: cat.value, onChange: (e) => { cat.value = e.target.value; load(); },
            style: 'padding:6px 9px;border-radius:7px;background:var(--bg-0);border:1px solid var(--hair);color:var(--tx-0);font-size:12.4px',
          }, [
            h('option', { value: '' }, '全部类别'),
            h('option', { value: 'FUEL' }, '燃料'),
            h('option', { value: 'POWER' }, '电力'),
            h('option', { value: 'HEAT' }, '热力'),
            h('option', { value: 'PROCESS' }, '工业过程'),
          ]),
          h('button', { class: 'btn sm', onClick: load }, '刷新'),
        ],
        default: () => {
          if (loading.value) return h('div', { class: 'card' }, [h('div', { class: 'card-body' }, '加载中…')]);
          if (err.value) return h('div', { class: 'card' }, [h('div', { class: 'card-body' }, [h('div', { class: 'mrv-bad' }, err.value)])]);
          if (!data.value) return null;

          const rows = (data.value.items || []);
          const fuelRows = rows.filter((r) => r.derivation);
          const allOk = fuelRows.length > 0 && fuelRows.every((r) => r.derivation.ok);

          const banner = h('div', { class: allOk ? 'mrv-ok' : 'mrv-warn' },
            `共 ${rows.length} 条因子。其中 ${fuelRows.length} 条燃料因子带三要素，`
            + (allOk ? '全部通过独立复算（EF = NCV/1000 × CC × OF × 44/12），可被第三方逐条验证。'
              : '存在复算不通过的因子，请立即核查因子表 —— 这会直接导致所有核算结果错误。'));

          const table = h('x-card', { title: '因子清单' }, {
            default: () => h('x-table', {
              columns: [
                { key: 'code', title: '代码', width: '130px' },
                { key: 'nameCn', title: '名称', width: '150px' },
                { key: 'category', title: '类别', width: '80px' },
                { key: 'ef', title: '因子', align: 'right' },
                { key: 'efUnit', title: '单位', width: '70px' },
                { key: 'derivation', title: '三要素复算' },
                { key: 'region', title: '区域', width: '70px' },
              ],
              rows,
              rowKey: 'code',
              /* 【新增增强】因子台账的两个高频下游动作：
               *   ① 把某几条因子代码贴到核算表单里（原来只能一条条手抄）
               *   ② 导出当前清单做离线复核 / 归档
               * 未勾选时批量条不出现，表格外观与升级前一致。 */
              selectable: true,
              exportName: '排放因子台账',
            }, {
              /* 【新增增强】批量动作：复制已选因子的代码（逗号分隔，可直接粘贴） */
              bulk: ({ rows: picked }) => h('button', {
                class: 'btn sm',
                title: '复制已选因子的代码，可直接粘贴到核算表单',
                onClick: () => App.copyText(picked.map((r) => r.code).join(', ')),
              }, [h('x-icon', { name: 'copy', size: 14 }), '复制代码']),
              'col-code': ({ row }) => h('span', { class: 'mono tiny' }, row.code),
              'col-category': ({ row }) => h('span', { class: 'tag t-mute plain' }, row.category),
              'col-ef': ({ row }) => h('b', {}, num(row.ef, 6)),
              'col-derivation': ({ row }) => row.derivation
                ? h('div', {}, [
                  h('div', { class: 'mrv-mono' }, row.derivation.step),
                  h('div', { class: 'mrv-mono', style: 'color:' + (row.derivation.ok ? 'var(--ok-tx)' : 'var(--danger-tx)') },
                    `${row.derivation.ok ? '✔ 复算通过' : '✘ 复算不符'}（偏差 ${row.derivation.diff}）`),
                ])
                : h('span', { class: 'tiny dim' }, '间接/过程因子，无三要素'),
              'col-region': ({ row }) => row.region ? h('span', { class: 'tiny' }, row.region) : h('span', { class: 'dim' }, '全国'),
            }),
          });

          const stdCard = h('x-card', { title: '方法学依据' }, {
            default: () => h('div', { class: 'card-body' }, [
              h('div', { class: 'mrv-mono', style: 'margin-bottom:8px' }, '计算法：' + (data.value.methodology.formulas.calc || '')),
              h('div', { class: 'mrv-mono', style: 'margin-bottom:8px' }, '在线监测法：' + (data.value.methodology.formulas.cems || '')),
              h('div', { class: 'mrv-mono', style: 'margin-bottom:12px' }, '一致性判据：' + (data.value.methodology.formulas.consistency || '')),
              ...(data.value.methodology.standards || []).map((s) =>
                h('div', { style: 'font-size:12.2px;color:var(--tx-2);padding:3px 0' }, '· ' + s)),
            ]),
          });

          return h('div', {}, [h('div', { class: 'card' }, [h('div', { class: 'card-body' }, [banner])]), table, stdCard]);
        },
      });
    },
  });

  /* ==================================================================
   * 4. 履约与清缴
   * ================================================================== */
  const PageMrvCompliance = defineComponent({
    name: 'page-mrv-compliance',
    setup() {
      injectStyle();
      const picker = useEntPicker();
      const curYear = new Date().getFullYear();
      const years = [curYear, curYear - 1, curYear - 2];
      const year = ref(curYear);
      const st = ref(null);
      const list = ref([]);
      const busy = ref(false);
      const err = ref('');

      async function load(autoFallback = false) {
        if (!picker.entId.value) return;
        err.value = '';
        try {
          const [s, l] = await Promise.all([
            App.API.get('/settlement/surrender/status', { entId: picker.entId.value, year: year.value }),
            App.API.get('/settlement/surrender', { entId: picker.entId.value, year: year.value }).catch(() => ({ items: [] })),
          ]);
          if (autoFallback && year.value === curYear && s && s.assessment && s.assessment.state === 'NO_BASIS') {
            const prevY = curYear - 1;
            const [sPrev, lPrev] = await Promise.all([
              App.API.get('/settlement/surrender/status', { entId: picker.entId.value, year: prevY }).catch(() => null),
              App.API.get('/settlement/surrender', { entId: picker.entId.value, year: prevY }).catch(() => ({ items: [] })),
            ]);
            if (sPrev && sPrev.assessment && sPrev.assessment.state !== 'NO_BASIS') {
              year.value = prevY;
              st.value = sPrev;
              list.value = (lPrev && lPrev.items) || [];
              return;
            }
          }
          st.value = s; list.value = (l && l.items) || [];
        } catch (e) { err.value = e.message; st.value = null; }
      }

      async function prepare() {
        busy.value = true;
        try {
          const r = await App.API.post('/settlement/surrender/prepare', { entId: picker.entId.value, year: year.value });
          App.notify.ok(r.alreadySurrendered
            ? `本年度已完成清缴（${r.certificateNo || '已出具凭证'}）`
            : `清缴单已生成：应缴 ${num(r.requiredQuota, 3)} t，可用 ${num(r.availableQuota, 3)} t`
              + (r.willShortfall > 0 ? `，缺口 ${num(r.willShortfall, 3)} t` : ''));
          await load();
        } catch (e) { App.notify.err(e.message); }
        finally { busy.value = false; }
      }

      async function execute() {
        const pending = list.value.find((x) => x.status === 'PENDING');
        if (!pending) { App.notify.err('没有待执行的清缴单，请先「生成清缴单」'); return; }
        const shortfallWarn = pending.shortfall > 0 ? `\n\n⚠ 该单存在缺口，将按缺口清缴并计罚款。` : '';
        if (!(await App.confirm(`确认执行清缴 ${pending.surrenderNo}？\n\n将从可用配额中扣减 ${num(pending.requiredQuota, 3)} tCO₂e，并上链存证。${shortfallWarn}`))) return;
        busy.value = true;
        try {
          const r = await App.API.post('/settlement/surrender/execute', {
            surrenderNo: pending.surrenderNo, allowShortfall: true,
          });
          App.notify.ok(`清缴完成：${r.status}，实缴 ${num(r.surrendered, 3)} t，凭证 ${r.certificateNo || '—'}`);
          await load();
        } catch (e) { App.notify.err(e.message); }
        finally { busy.value = false; }
      }

      onMounted(async () => { await picker.loadEnts(); await load(true); });
      watch(() => picker.entId.value, () => load(true));

      return () => h('x-page', {
        title: '履约与清缴',
        desc: '碳市场闭环的最后一环：核定排放 → 扣抵销 → 应缴配额 → 实际清缴 → 出具凭证 → 上链存证。配额若不消耗，碳价就没有意义。',
      }, {
        actions: () => [
          entSelect(picker),
          h('select', {
            class: 'inp sm',
            style: 'width:104px',
            value: year.value,
            onChange: (e) => { year.value = Number(e.target.value); load(false); },
          }, years.map((y) => h('option', { value: y }, `${y} 年度`))),
          h('button', { class: 'btn sm', onClick: prepare, disabled: busy.value }, '生成清缴单'),
          h('button', { class: 'btn sm primary', onClick: execute, disabled: busy.value }, '执行清缴'),
        ],
        default: () => {
          if (err.value) return h('div', { class: 'card' }, [h('div', { class: 'card-body' }, [h('div', { class: 'mrv-bad' }, err.value)])]);
          if (!st.value) return h('div', { class: 'card' }, [h('div', { class: 'card-body' }, '加载中…')]);

          const a = st.value.assessment || {};
          const eb = st.value.emissionBasis || {};
          const q = st.value.quota || {};
          const off = st.value.offset || {};
          const s = st.value.surrender;

          const stateMap = {
            COMPLIANT: ['t-chain', '已足额清缴'],
            SHORTFALL: ['t-alert', '按缺口清缴'],
            PARTIAL: ['t-warn', '清缴不足'],
            NOT_SURRENDERED: ['t-warn', '尚未清缴'],
            NO_BASIS: ['t-mute', '无排放依据'],
          };
          const [cls, label] = stateMap[a.state] || ['t-mute', a.state || '—'];

          const kpis = h('div', { style: 'font-variant-numeric:tabular-nums' }, [
            mrvWorkflowBar(4),
            h('div', { class: 'grid', style: 'grid-template-columns:repeat(auto-fit,minmax(168px,1fr));margin-bottom:14px' }, [
              h('x-kpi', { label: '核定排放', value: num(eb.value, 1), sub: eb.source === 'VERIFY_REPORT' ? '核查报告认定值' : '平台核算值' }),
              h('x-kpi', { label: '已抵销', value: num(off.usedForYear, 1), sub: 'tCO₂e · 碳信用' }),
              h('x-kpi', { label: '可用配额', value: num(q.available, 1), sub: `已分配 ${num(q.allocated, 1)}` }),
              h('x-kpi', { label: '缺口', value: num(a.gap, 1), sub: a.riskLevel || '' }),
            ]),
          ]);

          const stateCard = h('div', { class: 'card' }, [h('div', { class: 'card-body' }, [
            h('div', { style: 'display:flex;align-items:center;gap:10px;margin-bottom:8px' }, [
              h('span', { class: 'tag ' + cls + ' plain' }, label),
              h('span', { class: 'tiny dim' }, `${year.value} 年度 · ${eb.basisStrength || (eb.available === false ? '无依据' : '')}`),
            ]),
            eb.conflict ? h('div', { class: 'mrv-warn' }, eb.conflictDetail) : null,
            eb.available === false ? h('div', { class: 'mrv-bad' }, eb.reason || '无排放依据，无法清缴。') : null,
            a.note ? h('div', { class: 'mrv-ok' }, a.note) : null,
          ])]);

          const sCard = s ? h('x-card', { title: '清缴单' }, {
            default: () => h('div', { class: 'card-body' }, [
              h('div', { class: 'mrv-step' }, [h('div', { class: 'no' }, '1'), h('div', {}, [
                h('div', { class: 'tt' }, '应缴配额'), h('div', { class: 'fx' }, `核定排放 − 已抵销 = ${num(s.required, 3)} tCO₂e`),
              ])]),
              h('div', { class: 'mrv-step' }, [h('div', { class: 'no' }, '2'), h('div', {}, [
                h('div', { class: 'tt' }, '实际清缴'), h('div', { class: 'fx' }, `${num(s.surrendered, 3)} tCO₂e，状态 ${s.status}`),
              ])]),
              s.shortfall > 0 ? h('div', { class: 'mrv-step' }, [h('div', { class: 'no' }, '3'), h('div', {}, [
                h('div', { class: 'tt' }, '缺口与罚款'),
                h('div', { class: 'fx' }, `缺口 ${num(s.shortfall, 3)} tCO₂e，罚款 ${num(s.penalty, 2)} 元`),
              ])]) : null,
              s.certificateNo ? h('div', { class: 'mrv-step' }, [h('div', { class: 'no' }, '✓'), h('div', {}, [
                h('div', { class: 'tt' }, '清缴凭证'), h('div', { class: 'fx' }, s.certificateNo),
              ])]) : null,
              s.chain && s.chain.blockIndex ? h('div', { class: 'mrv-mono', style: 'margin-top:8px' },
                `链上存证：区块 #${s.chain.blockIndex}　tx ${String(s.chain.txId || '').slice(0, 24)}…`) : null,
            ]),
          }) : null;

          const listCard = list.value.length ? h('x-card', { title: '清缴记录' }, {
            default: () => h('x-table', {
              columns: [
                { key: 'surrenderNo', title: '清缴单号' },
                { key: 'requiredQuota', title: '应缴', align: 'right' },
                { key: 'surrenderedQuota', title: '实缴', align: 'right' },
                { key: 'shortfall', title: '缺口', align: 'right' },
                { key: 'status', title: '状态', width: '110px' },
                { key: 'certificateNo', title: '凭证', width: '150px' },
              ],
              rows: list.value,
              rowKey: 'surrenderNo',
            }, {
              'col-surrenderNo': ({ row }) => h('span', { class: 'mono tiny' }, row.surrenderNo),
              'col-requiredQuota': ({ row }) => num(row.requiredQuota, 2),
              'col-surrenderedQuota': ({ row }) => num(row.surrenderedQuota, 2),
              'col-shortfall': ({ row }) => Number(row.shortfall) > 0 ? h('span', { class: 'mrv-miss' }, num(row.shortfall, 2)) : '0',
              'col-status': ({ row }) => h('span', {
                class: 'tag ' + (row.status === 'SURRENDERED' || row.status === 'CERTIFIED' ? 't-chain plain' : 'tag t-warn plain'),
              }, row.status),
              'col-certificateNo': ({ row }) => row.certificateNo ? h('span', { class: 'mono tiny' }, row.certificateNo) : h('span', { class: 'dim' }, '—'),
            }),
          }) : null;

          return h('div', {}, [kpis, stateCard, sCard, listCard]);
        },
      });
    },
  });

  /* ==================================================================
   * 5. CBAM 证书（V2.0：产线级分摊 + 前体材料 + Annex II 边界 + 欧盟官方模板导出）
   * ================================================================== */
  const PageMrvCbam = defineComponent({
    name: 'page-mrv-cbam',
    setup() {
      injectStyle();
      const picker = useEntPicker();
      const year = ref(new Date().getFullYear());
      const cnCode = ref('76011000');
      const qty = ref('5000');
      const originPaid = ref('');
      const paidQuotaShare = ref('0.05');
      const cetsClearanceHash = ref('');
      const factorVersion = ref('v2026.2-MEE47');
      const useLineMode = ref(false);
      const lineForm = reactive({ name: '1号出口精轧产线', exportQtyTon: '5000', lineDirectTco2: '6800', lineIndirectTco2: '0' });
      const precursors = ref([]);
      const calc = ref(null);
      const certs = ref([]);
      const busy = ref(false);
      const exportBusy = ref(false);
      const lastXsdValidation = ref(null);
      const checklistOpen = ref(false);
      const checklistOnlyFail = ref(false);
      const factorTable = ref(null);

      const PRODUCTS = [
        ['72083900', '热轧板卷（钢铁 · Annex II 仅 Scope 1）'], ['72149100', '型钢棒材（钢铁 · 仅 Scope 1）'],
        ['76011000', '未锻轧铝（铝 · Annex II 仅 Scope 1）'], ['76061200', '铝板带（铝 · 仅 Scope 1）'],
        ['25231000', '水泥熟料（水泥 · Scope 1+2）'], ['25232900', '硅酸盐水泥（水泥 · Scope 1+2）'],
        ['31021000', '氮肥/尿素（化肥 · Scope 1+2）'], ['27160000', '电力（电力 · Scope 1+2）'],
        ['28041000', '工业氢（氢 · Annex II 仅 Scope 1）'],
      ];

      function addPrecursor() {
        precursors.value.push({ name: '粗钢坯/氧化铝', cnCode: '72071100', qtyTon: '1000', seeFactor: '1.25' });
      }
      function removePrecursor(idx) {
        precursors.value.splice(idx, 1);
      }

      function buildCbamPayload() {
        const body = {
          entId: picker.entId.value,
          year: year.value,
          cnCode: cnCode.value,
          quantity: Number(useLineMode.value && lineForm.exportQtyTon ? lineForm.exportQtyTon : qty.value),
          factorVersion: factorVersion.value,
          originCarbonPriceCny: originPaid.value ? Number(originPaid.value) : undefined,
          paidQuotaShare: paidQuotaShare.value !== '' ? Number(paidQuotaShare.value) : 0.05,
          cetsClearanceHash: cetsClearanceHash.value.trim() || undefined,
        };
        if (useLineMode.value) {
          body.productionLine = {
            name: lineForm.name || '指定出口产线',
            exportQtyTon: Number(lineForm.exportQtyTon || qty.value),
            lineDirectTco2: Number(lineForm.lineDirectTco2 || 0),
            lineIndirectTco2: Number(lineForm.lineIndirectTco2 || 0),
          };
          if (precursors.value.length) {
            body.precursors = precursors.value.map((p) => ({
              name: p.name || '前体材料',
              cnCode: p.cnCode || undefined,
              qtyTon: Number(p.qtyTon || 0),
              seeFactor: Number(p.seeFactor || 0),
            }));
          }
        }
        return body;
      }

      async function loadCerts() {
        if (!picker.entId.value) return;
        try {
          const d = await App.API.get('/settlement/cbam/certificates', { entId: picker.entId.value, year: year.value });
          certs.value = (d && d.items) || [];
        } catch (e) { certs.value = []; }
      }

      async function doCalc() {
        const qVal = Number(useLineMode.value && lineForm.exportQtyTon ? lineForm.exportQtyTon : qty.value);
        if (!qVal || !isFinite(qVal) || qVal <= 0) { App.notify.err('请填写有效的申报数量'); return; }
        busy.value = true;
        try {
          calc.value = await App.API.post('/settlement/cbam/calculate', buildCbamPayload());
          App.notify.ok('CBAM 证书测算完成');
        } catch (e) { App.notify.err(e.message); calc.value = null; }
        finally { busy.value = false; }
      }

      async function issue() {
        if (!calc.value) return;
        if (!(await App.confirm(`生成 CBAM 证书并上链？\n\n应缴排放 ${num(calc.value.payableEmission, 3)} tCO₂e\n净应付 ${num(calc.value.netPayableCny, 2)} 元`))) return;
        busy.value = true;
        try {
          const r = await App.API.post('/settlement/cbam/certificate', buildCbamPayload());
          App.notify.ok(`证书已生成：${r.certNo}`);
          await loadCerts();
        } catch (e) { App.notify.err(e.message); }
        finally { busy.value = false; }
      }

      async function exportOfficialTemplate(fmt) {
        exportBusy.value = true;
        try {
          const payload = Object.assign(buildCbamPayload(), { format: fmt });
          const r = await App.API.post('/intl/cbam/export-template', payload);
          if (!r || (!r.content && !r.contentBase64)) throw new Error('导出返回内容为空');
          let blob;
          if (r.contentBase64) {
            const bin = atob(String(r.contentBase64));
            const bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
            blob = new Blob([bytes], { type: r.contentType || 'application/zip' });
          } else {
            blob = new Blob([r.content], { type: r.contentType || (fmt === 'xml' ? 'application/xml;charset=utf-8' : 'text/csv;charset=utf-8') });
          }
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          const ext = fmt === 'dossier-zip' ? 'zip' : fmt;
          a.download = r.fileName || `CBAM_Communication_Template_${cnCode.value}_${year.value}.${ext}`;
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
          URL.revokeObjectURL(url);
          if (r.xsdValidation) lastXsdValidation.value = r.xsdValidation;
          const xsdNote = r.xsdValidation && r.xsdValidation.valid ? '（结构完整性预检通过，非欧盟官方 XSD 引擎）' : '';
          App.notify.ok(`已导出欧盟 CBAM ${fmt === 'dossier-zip' ? '核查证据包 (ZIP)' : '官方模板 (' + fmt.toUpperCase() + ')'}${xsdNote}：${a.download}`);
        } catch (e) { App.notify.err(e.message || '导出欧盟 CBAM 官方模板失败'); }
        finally { exportBusy.value = false; }
      }

      onMounted(async () => {
        await picker.loadEnts();
        factorTable.value = await App.API.get('/settlement/cbam/factor').catch(() => null);
        await loadCerts();
      });
      watch(() => picker.entId.value, loadCerts);

      return () => h('x-page', {
        title: '欧盟 CBAM 申报与证书',
        desc: '支持产线级分摊 + 前体材料 + EU 2023/956 Annex II 边界校验 + 一键导出欧盟官方 Communication Template（XML / CSV）。',
      }, {
        actions: () => [
          entSelect(picker),
          h('span', { class: 'hh-badge hh-badge--ok', title: '生态环境部 2025 年第 47 号公告最新全国电网平均二氧化碳排放因子' }, [
            h('span', { class: 'hh-pulse' }),
            factorVersion.value === 'v2026.2-MEE47' ? 'MEE 2025-47 (0.5306)' : 'v2026.1 (0.5703)',
          ]),
          h('button', {
            class: 'btn sm primary',
            disabled: exportBusy.value,
            onClick: () => exportOfficialTemplate('dossier-zip'),
          }, exportBusy.value ? '打包中…' : '导出欧盟核查证据包 (ZIP)'),
          h('button', {
            class: 'btn sm',
            disabled: exportBusy.value,
            onClick: () => exportOfficialTemplate('xml'),
          }, '官方模板 (XML)'),
          h('button', {
            class: 'btn sm',
            disabled: exportBusy.value,
            onClick: () => exportOfficialTemplate('csv'),
          }, '官方模板 (CSV)'),
        ],
        default: () => {
          const formCard = h('x-card', {
            title: 'CBAM 证书测算与产线/前体分摊',
            sub: '优先按出口产线实测直接排放 + 前体材料精准核算 SEE；未开启产线明细时自动降级为全厂均值并显式打标',
          }, {
            default: () => h('div', { class: 'card-body' }, [
              h('div', { class: 'mrv-form' }, [
                h('div', {}, [h('label', {}, '商品（CN Code）'), h('select', {
                  value: cnCode.value, onChange: (e) => { cnCode.value = e.target.value; },
                }, PRODUCTS.map(([c, n]) => h('option', { value: c }, `${c} ${n}`)))]),
                h('div', {}, [h('label', {}, '申报数量（吨）'), h('input', {
                  type: 'number', step: '1', value: qty.value, placeholder: '如 5000',
                  onInput: (e) => { qty.value = e.target.value; if (useLineMode.value) lineForm.exportQtyTon = e.target.value; },
                })]),
                h('div', {}, [h('label', {}, '原产国已付碳价（元）'), h('input', {
                  type: 'number', step: '1', value: originPaid.value, placeholder: '可空（EU Art.9 抵扣）',
                  onInput: (e) => { originPaid.value = e.target.value; },
                })]),
                h('div', {}, [h('label', {}, '有效已付碳价比例（paidQuotaShare）'), h('input', {
                  type: 'number', step: '0.01', min: '0', max: '1', value: paidQuotaShare.value, placeholder: '默认 0.05（仅实付有偿配额可抵扣）',
                  onInput: (e) => { paidQuotaShare.value = e.target.value; },
                })]),
                h('div', {}, [h('label', {}, '中碳登清缴哈希（可选）'), h('input', {
                  value: cetsClearanceHash.value, placeholder: 'SM3 / SHA-256 清缴回执摘要',
                  onInput: (e) => { cetsClearanceHash.value = e.target.value; },
                })]),
                h('div', {}, [h('label', {}, '电网排放因子版本'), h('select', {
                  value: factorVersion.value, onChange: (e) => { factorVersion.value = e.target.value; },
                }, [
                  h('option', { value: 'v2026.2-MEE47' }, 'MEE 2025-47 (0.5306 tCO₂/MWh · 最新)'),
                  h('option', { value: 'v2026.1' }, 'v2026.1 历史兼容 (0.5703 tCO₂/MWh)'),
                ])]),
              ]),

              /* 可选产线级分摊与前体材料表单 */
              h('div', { style: 'margin:10px 0 12px;padding:11px 13px;border-radius:9px;border:1px solid var(--hair);background:var(--bg-0)' }, [
                h('div', { class: 'flex between wrap gap-8', style: 'align-items:center' }, [
                  h('label', { style: 'display:inline-flex;align-items:center;gap:8px;font-size:12.8px;font-weight:600;color:var(--tx-0);cursor:pointer;margin:0' }, [
                    h('input', {
                      type: 'checkbox',
                      checked: useLineMode.value,
                      onChange: (e) => { useLineMode.value = e.target.checked; },
                    }),
                    '启用产线/产品级精准分摊（productionLine + precursors）',
                  ]),
                  useLineMode.value
                    ? h('button', { class: 'btn xs', onClick: addPrecursor }, '+ 添加前体材料')
                    : h('span', { class: 'tiny dim' }, '未启用时默认采用全厂均值（PLANT_AVERAGE_FALLBACK）'),
                ]),
                useLineMode.value ? h('div', { class: 'mt-12' }, [
                  h('div', { class: 'mrv-form' }, [
                    h('div', {}, [h('label', {}, '产线名称（name）'), h('input', {
                      value: lineForm.name, onInput: (e) => { lineForm.name = e.target.value; },
                    })]),
                    h('div', {}, [h('label', {}, '产线出口量（exportQtyTon）'), h('input', {
                      type: 'number', value: lineForm.exportQtyTon,
                      onInput: (e) => { lineForm.exportQtyTon = e.target.value; qty.value = e.target.value; },
                    })]),
                    h('div', {}, [h('label', {}, '产线实测直接排放（lineDirectTco2）'), h('input', {
                      type: 'number', step: '0.1', value: lineForm.lineDirectTco2,
                      onInput: (e) => { lineForm.lineDirectTco2 = e.target.value; },
                    })]),
                    h('div', {}, [h('label', {}, '产线间接排放（仅水泥/化肥/电力生效）'), h('input', {
                      type: 'number', step: '0.1', value: lineForm.lineIndirectTco2,
                      onInput: (e) => { lineForm.lineIndirectTco2 = e.target.value; },
                    })]),
                  ]),
                  precursors.value.length ? h('div', { class: 'mt-8', style: 'display:flex;flex-direction:column;gap:8px' }, [
                    h('div', { class: 'tiny dim' }, '前体材料明细（EU 2023/1773 Annex III）：'),
                    ...precursors.value.map((pr, idx) => h('div', { class: 'mrv-form', style: 'margin-bottom:0;align-items:flex-end' }, [
                      h('div', {}, [h('label', {}, '前体名称'), h('input', { value: pr.name, onInput: (e) => { pr.name = e.target.value; } })]),
                      h('div', {}, [h('label', {}, 'CN 编码'), h('input', { value: pr.cnCode, onInput: (e) => { pr.cnCode = e.target.value; } })]),
                      h('div', {}, [h('label', {}, '消耗量(t)'), h('input', { type: 'number', value: pr.qtyTon, onInput: (e) => { pr.qtyTon = e.target.value; } })]),
                      h('div', {}, [h('label', {}, '前体 SEE(tCO₂e/t)'), h('input', { type: 'number', step: '0.01', value: pr.seeFactor, onInput: (e) => { pr.seeFactor = e.target.value; } })]),
                      h('div', {}, [h('button', { class: 'btn xs danger', onClick: () => removePrecursor(idx) }, '移除')]),
                    ])),
                  ]) : null,
                ]) : null,
              ]),

              h('div', { class: 'flex gap-8 wrap', style: 'align-items:center' }, [
                h('button', { class: 'btn sm primary', onClick: doCalc, disabled: busy.value }, busy.value ? '计算中…' : '测算 CBAM 证书'),
                calc.value ? h('button', { class: 'btn sm', onClick: issue, disabled: busy.value }, '生成正式证书并上链') : null,
                h('button', { class: 'btn sm', onClick: () => exportOfficialTemplate('dossier-zip'), disabled: exportBusy.value }, '导出欧盟核查证据包 (ZIP)'),
                h('button', { class: 'btn sm ghost', onClick: () => exportOfficialTemplate('xml'), disabled: exportBusy.value }, '一键导出欧盟官方 XML'),
                h('button', { class: 'btn sm ghost', onClick: () => exportOfficialTemplate('csv'), disabled: exportBusy.value }, '一键导出欧盟官方 CSV'),
              ]),

              factorTable.value && factorTable.value.schedule
                ? h('div', { style: 'margin-top:12px' }, [
                  h('div', { class: 'tiny dim', style: 'margin-bottom:5px' }, 'CBAM 免费配额退坡系数（EU 2023/956 Art.10a 阶梯表，2034 年起归零）：'),
                  h('div', { style: 'display:flex;gap:6px;flex-wrap:wrap' }, factorTable.value.schedule.map((s) =>
                    h('span', {
                      class: 'mrv-tier', style: s.year === year.value ? 'background:rgba(16,185,129,.24);color:var(--ok-tx)' : 'background:var(--bg-0);color:var(--tx-3)',
                    }, `${s.year}: ${(s.factor * 100).toFixed(1)}%`))),
                ]) : null,
              lastXsdValidation.value && Array.isArray(lastXsdValidation.value.checklist) && lastXsdValidation.value.checklist.length
                ? (() => {
                  const allList = lastXsdValidation.value.checklist;
                  const isItemPass = (x) => (x.passed !== undefined ? !!x.passed : (x.ok !== undefined ? !!x.ok : x.status === 'PASS'));
                  const passCount = allList.filter(isItemPass).length;
                  const failCount = allList.length - passCount;
                  const visibleRows = checklistOnlyFail.value ? allList.filter((x) => !isItemPass(x)) : allList;
                  return h('div', { style: 'margin-top:16px;border-top:1px solid var(--hair);padding-top:14px' }, [
                    h('div', { class: 'flex between wrap gap-8 mb-8', style: 'align-items:center' }, [
                      h('div', { class: 'flex gap-8 wrap', style: 'align-items:center' }, [
                        h('b', { style: 'font-size:13px;color:var(--tx-0)' },
                          `EU 2023/1773 规则结构体检表（${passCount}/${allList.length} 项通过）`),
                        h('span', { class: ['hh-badge', lastXsdValidation.value.valid ? 'hh-badge--ok' : 'hh-badge--tamper'] },
                          lastXsdValidation.value.valid ? '结构完整性预检 PASS（非欧盟官方 XSD 引擎）' : `存在 ${failCount} 项异常`),
                      ]),
                      h('div', { class: 'flex gap-6' }, [
                        h('button', {
                          class: ['btn xs', checklistOnlyFail.value && 'primary'],
                          onClick: () => { checklistOnlyFail.value = !checklistOnlyFail.value; checklistOpen.value = true; },
                        }, checklistOnlyFail.value ? '显示全部项' : `仅看异常项 (${failCount})`),
                        h('button', {
                          class: 'btn xs',
                          onClick: () => { checklistOpen.value = !checklistOpen.value; },
                        }, checklistOpen.value ? '收起明细' : `展开全部 ${allList.length} 项`),
                      ]),
                    ]),
                    checklistOpen.value ? h('x-table', {
                      columns: [
                        { key: 'ruleId', title: 'RuleID', width: '110px' },
                        { key: 'category', title: '分类', width: '110px' },
                        { key: 'field', title: '核验字段', width: '160px' },
                        { key: 'status', title: '状态', width: '88px' },
                        { key: 'detail', title: '检查明细' },
                      ],
                      rows: visibleRows,
                      rowKey: (row, idx) => String(row.ruleId || row.id || idx),
                      empty: '当前无异常项，全部规则均已通过',
                    }, {
                      'col-ruleId': ({ row }) => h('span', { class: 'mono tiny' }, row.ruleId || row.id || '—'),
                      'col-category': ({ row }) => h('span', { class: 'tiny dim' }, row.category || 'Schema'),
                      'col-field': ({ row }) => h('span', { class: 'mono tiny' }, row.field || row.xpath || '—'),
                      'col-status': ({ row }) => {
                        const pass = isItemPass(row);
                        return h('span', { class: ['hh-badge', pass ? 'hh-badge--ok' : 'hh-badge--tamper'] }, pass ? 'PASS' : 'FAIL');
                      },
                      'col-detail': ({ row }) => h('span', { class: 'tiny' }, row.detail || row.message || row.value || '—'),
                    }) : null,
                  ]);
                })() : null,
            ]),
          });

          let resultCard = null;
          if (calc.value) {
            const c = calc.value;
            const ab = c.annexIIBoundary || null;
            const isLine = c.allocationMode === 'PRODUCTION_LINE_PRECURSORS';
            resultCard = h('div', {}, [
              /* 分摊口径 + Annex II 边界 + MEE 2025-47 因子标识条 */
              h('div', { class: 'card mb-14' }, [
                h('div', { class: 'card-body', style: 'display:flex;flex-direction:column;gap:8px' }, [
                  h('div', { class: 'flex gap-8 wrap', style: 'align-items:center' }, [
                    h('span', { class: ['hh-badge', isLine ? 'hh-badge--ok' : 'hh-badge--degraded'] }, [
                      h('span', { class: 'hh-pulse' }),
                      isLine ? `分摊口径：产线+前体精准核算 (${c.allocationMode})` : `分摊口径：全厂均值降级 (${c.allocationMode || 'PLANT_AVERAGE_FALLBACK'})`,
                    ]),
                    ab ? h('span', { class: ['hh-badge', ab.scopeRule === 'SCOPE_1_ONLY' ? 'hh-badge--degraded' : 'hh-badge--ok'] },
                      ab.scopeRule === 'SCOPE_1_ONLY' ? 'Annex II：仅 Scope 1（禁用绿电抵扣）' : 'Annex II：Scope 1 + Scope 2') : null,
                    h('span', { class: 'hh-badge' },
                      factorVersion.value === 'v2026.2-MEE47' ? '电网因子：MEE 2025-47 (0.5306)' : '电网因子：v2026.1 (0.5703)'),
                    h('span', { class: 'hh-badge', title: 'EU 2023/956 Art.9：仅国内有偿实付配额部分可抵扣欧盟碳税，严禁拿 100% 免费配额虚抵' },
                      `Art.9 有效有偿比例 paidQuotaShare: ${Math.round(((c.paidQuotaShare !== undefined ? Number(c.paidQuotaShare) : Number(paidQuotaShare.value || 0.05))) * 100)}%`),
                  ]),
                  ab && ab.note ? h('div', { class: ab.scopeRule === 'SCOPE_1_ONLY' ? 'mrv-warn' : 'mrv-ok', style: 'margin:0' }, [
                    h('b', {}, `${ab.regulation || 'EU 2023/956 Annex II'}：`),
                    ab.note,
                  ]) : null,
                ]),
              ]),

              h('div', { class: 'grid', style: 'grid-template-columns:repeat(auto-fit,minmax(168px,1fr));margin-bottom:14px' }, [
                h('x-kpi', { label: '内含排放', value: num(c.embeddedTotal, 1), sub: `强度 ${num(c.embeddedIntensity, 4)} ${c.embeddedIntensityUnit}` }),
                h('x-kpi', { label: '免费配额', value: num(c.freeAllocation, 1), sub: `系数 ${c.cbamFactor}` }),
                h('x-kpi', { label: '应缴排放', value: num(c.payableEmission, 1), sub: `${c.certificateCount} 张证书` }),
                h('x-kpi', { label: '净应付', value: num(c.netPayableCny, 0), sub: '元' }),
              ]),
              h('x-card', { title: '计算链（逐步可复核）' }, {
                default: () => h('div', { class: 'card-body' }, (c.steps || []).map((s) => h('div', { class: 'mrv-step' }, [
                  h('div', { class: 'no' }, String(s.step)),
                  h('div', {}, [
                    h('div', { class: 'tt' }, `${s.name} = ${num(s.value, 3)} ${s.unit || ''}`),
                    h('div', { class: 'fx' }, s.formula || ''),
                    s.note ? h('div', { class: 'fx', style: 'color:var(--tx-3)' }, '注：' + s.note) : null,
                  ]),
                ]))),
              }),
              c.limitations && c.limitations.length
                ? h('div', { class: 'card' }, [h('div', { class: 'card-body' }, [
                  h('div', { class: 'tiny', style: 'color:var(--warn-tx);margin-bottom:6px' }, `⚠ 本测算的局限（${c.limitations.length} 条，必须一并阅读）`),
                  ...c.limitations.map((l) => h('div', { class: 'fx', style: 'color:var(--tx-2);line-height:1.7;padding:2px 0' }, '· ' + l)),
                ])]) : null,
            ]);
          }

          const certCard = certs.value.length ? h('x-card', { title: '证书台账' }, {
            default: () => h('x-table', {
              columns: [
                { key: 'certNo', title: '证书号' },
                { key: 'payableEmission', title: '应缴(t)', align: 'right' },
                { key: 'amountEur', title: '金额(EUR)', align: 'right' },
                { key: 'netPayableCny', title: '净应付(元)', align: 'right' },
                { key: 'status', title: '状态', width: '110px' },
                { key: 'createdAt', title: '时间', width: '150px' },
              ],
              rows: certs.value,
              rowKey: 'certNo',
            }, {
              'col-certNo': ({ row }) => h('span', { class: 'mono tiny' }, row.certNo),
              'col-payableEmission': ({ row }) => num(row.payableEmission, 2),
              'col-amountEur': ({ row }) => num(row.amountEur, 2),
              'col-netPayableCny': ({ row }) => num(row.netPayableCny, 2),
              'col-status': ({ row }) => h('span', { class: 'tag t-mute plain' }, row.status),
              'col-createdAt': ({ row }) => h('span', { class: 'tiny dim' }, String(row.createdAt || '').slice(0, 16)),
            }),
          }) : null;

          return h('div', {}, [formCard, resultCard, certCard]);
        },
      });
    },
  });

  App.views['page-mrv-activity'] = PageMrvActivity;
  App.views['page-mrv-calc'] = PageMrvCalc;
  App.views['page-mrv-factor'] = PageMrvFactor;
  App.views['page-mrv-compliance'] = PageMrvCompliance;
  App.views['page-mrv-cbam'] = PageMrvCbam;
})();
