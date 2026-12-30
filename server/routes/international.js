/**
 * routes/international.js —— WP5 国际互认与绿电溯源 API
 * ------------------------------------------------------------------
 * 挂载点：`/api`（与设计文档的端点命名逐字对齐）
 *   /api/cbam/*        CBAM 申报数据包（ISO 14067 口径）
 *   /api/greenpower/*  小时级绿电溯源
 *   /api/report/*      双轨报告导出（ISO 14064-1 / ISO 14067）
 *   /api/cost/*        成本量化对照
 *
 * 权限设计
 *   读接口：任意已登录角色（国际合规信息对外可见，符合"推广价值"的举证需要）
 *   写接口：企业只能操作**自己**的主体（ent_id 强制取自 req.user.orgId，不接受入参覆盖）；
 *           REGULATOR 可代为操作（ADMIN 遵循零业务决策旁路原则，禁止代写申报包）
 * ------------------------------------------------------------------
 */
'use strict';

const express = require('express');
const I = require('../services/international');
const CBAM = require('../services/cbam');
const GF = require('../services/greenFinance');
const { authRequired, requireRole, writeLog, ok, fail, wrap } = require('../middleware/auth');
const { rateLimit } = require('../middleware/rate-limit');

const router = express.Router();

/* V3.4 免登录银行尽调限流：单 IP 60 次/分钟，防枚举 BNK 尽调码 */
const bankViewLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  keyFn: (req) => `bnk|${req.ip}`,
  message: '银行尽调视图访问过于频繁（单 IP 每分钟最多 60 次），请稍后再试',
});

/* 免登录公开：CBAM 六大法定行业高频 CN 编码默认值下拉清单（HP-V3.6-BE） */
router.get('/intl/cbam/cn-codes', wrap(async (req, res) => {
  ok(res, CBAM.listCnCodes({ sector: req.query.sector, q: req.query.q }));
}));
router.get('/cbam/cn-codes', wrap(async (req, res) => {
  ok(res, CBAM.listCnCodes({ sector: req.query.sector, q: req.query.q }));
}));

/* 免登录只读：银行风控 7 天尽调视图（必须置于 router.use(authRequired) 之前，HP-V3.2-02） */
router.get('/intl/green-finance/bank-view/:code', bankViewLimiter, wrap(async (req, res) => {
  try {
    const r = await GF.getBankViewByCode(req.params.code, { ip: req.ip });
    ok(res, r);
  } catch (e) {
    fail(res, e.message, e.status || 400);
  }
}));

router.use(authRequired);

/**
 * 解析目标企业 ID。
 * 企业角色：一律用令牌里的 orgId（**忽略入参**，防止越权改别家数据）；
 * 其他角色：用显式入参，未给则返回 null 表示"全平台汇总"。
 */
function resolveEntId(req, raw) {
  if (req.user.role === 'ENTERPRISE') return Number(req.user.orgId);
  const v = raw === undefined || raw === null || raw === '' ? null : Number(raw);
  return v === null || Number.isNaN(v) ? null : v;
}

/** 写操作的授权：企业只能写自己，REGULATOR 可指定目标企业（ADMIN 零业务决策旁路，禁止代写） */
function writableEntId(req, raw) {
  if (req.user.role === 'ENTERPRISE') return Number(req.user.orgId);
  if (req.user.role === 'REGULATOR') return Number(raw);
  return null;
}

/* ==================================================================
 * 一、法规基准与目录（把"依据哪一版法规"摆在最前面）
 * ================================================================== */

router.get('/cbam/catalog', wrap(async (req, res) => {
  ok(res, await I.catalog());
}));

router.get('/cbam/overview', wrap(async (req, res) => {
  ok(res, await I.overview());
}));

/* ==================================================================
 * 二、CBAM 申报数据包
 * ================================================================== */

/** 试算（不落库、不上链）—— 用于企业在正式生成前反复调整参数 */
router.post('/cbam/calc', wrap(async (req, res) => {
  const b = req.body || {};
  const id = resolveEntId(req, b.entId);
  if (!id) return fail(res, '缺少 entId（企业角色由令牌自动带入）', 400);
  try {
    const r = await I.productCarbon(id, {
      period: b.period, cnCode: b.cnCode, quantity: b.quantity,
    });
    ok(res, r);
  } catch (e) { fail(res, e.message, 400); }
}));

/** 生成并上链存证 */
router.post('/cbam/generate', wrap(async (req, res) => {
  const b = req.body || {};
  const id = writableEntId(req, b.entId);
  if (!id) return fail(res, '缺少 entId，或当前角色无权限为其他主体生成申报包', 403);
  try {
    const r = await I.generateDeclaration(id, { period: b.period, cnCode: b.cnCode, quantity: b.quantity });
    await writeLog(req, '国际互认', '生成 CBAM 申报包', r.declNo,
      `${r.calc.cnGoods} · 隐含碳 ${r.calc.embeddedIntensity} tCO2e/${r.calc.unit} · 指纹 ${r.digest.algorithm}:${r.digest.digest.slice(0, 16)}…`);
    ok(res, r, `CBAM 申报包 ${r.declNo} 已生成并上链（区块 ${r.chain.blockIndex || '—'}）`);
  } catch (e) { fail(res, e.message, 400); }
}));

/** 1 分钟 CBAM 省税账单（ADR-0006 & HO-20261226-17：支持可选 calcBatchId 绑定实测批次 + 测算模拟声明） */
router.post('/cbam/savings-report', wrap(async (req, res) => {
  const b = req.body || {};
  try {
    const r = await CBAM.generateSavingsReport({
      cnCode: b.cnCode,
      productName: b.productName,
      quantityTon: b.quantityTon,
      actualIntensity: b.actualIntensity,
      year: b.year,
      euaPriceEur: b.euaPriceEur,
      fxCnyPerEur: b.fxCnyPerEur,
      domesticCarbonPriceCny: b.domesticCarbonPriceCny,
      paidQuotaShare: b.paidQuotaShare,
      cetsClearanceHash: b.cetsClearanceHash,
      calcBatchId: b.calcBatchId,
      entId: req.user.role === 'ENTERPRISE' ? Number(req.user.orgId) : null,
    });
    ok(res, r);
  } catch (e) {
    fail(res, e.message, 400);
  }
}));

/** 欧盟官方 CBAM Communication Template 一键导出（HP-V2-02：GET/POST /api/intl/cbam/export-template，支持 xml/csv） */
async function handleExportTemplate(req, res) {
  const src = req.method === 'GET' ? (req.query || {}) : (req.body || {});
  const id = resolveEntId(req, src.entId);
  let productionLine = src.productionLine;
  let precursors = src.precursors;
  if (typeof productionLine === 'string' && productionLine.trim()) {
    try { productionLine = JSON.parse(productionLine); } catch (e) { return fail(res, 'productionLine JSON 格式非法', 400); }
  }
  if (typeof precursors === 'string' && precursors.trim()) {
    try { precursors = JSON.parse(precursors); } catch (e) { return fail(res, 'precursors JSON 格式非法', 400); }
  }
  try {
    const r = await CBAM.exportCommunicationTemplate({
      format: src.format || 'xml',
      entId: id,
      year: src.year,
      reportingPeriod: src.reportingPeriod,
      cnCode: src.cnCode,
      quantity: src.quantity || src.quantityTon,
      actualIntensity: src.actualIntensity,
      productName: src.productName,
      installationName: src.installationName,
      countryCode: src.countryCode,
      unlocode: src.unlocode,
      productionLine,
      precursors,
      greenMwh: src.greenMwh,
      gridRegion: src.gridRegion,
      euaPriceEur: src.euaPriceEur,
      eurCny: src.eurCny,
      originCarbonPriceCny: src.originCarbonPriceCny,
      paidQuotaShare: src.paidQuotaShare,
      cetsClearanceHash: src.cetsClearanceHash,
    });
    const asDownload = String(src.download || '').toLowerCase() === '1' || src.download === true || String(src.download || '').toLowerCase() === 'true';
    if (asDownload) {
      res.setHeader('Content-Type', r.contentType);
      res.setHeader('Content-Disposition', `attachment; filename="${r.fileName}"`);
      return res.status(200).send(r.buffer ? r.buffer : r.content);
    }
    const { buffer, ...jsonOut } = r;
    ok(res, jsonOut);
  } catch (e) {
    fail(res, e.message, 400);
  }
}

router.get('/intl/cbam/export-template', wrap(handleExportTemplate));
router.post('/intl/cbam/export-template', wrap(handleExportTemplate));
router.get('/cbam/export-template', wrap(handleExportTemplate));
router.post('/cbam/export-template', wrap(handleExportTemplate));

router.get('/cbam/declarations', wrap(async (req, res) => {
  const id = resolveEntId(req, req.query.entId);
  const r = await I.listDeclarations({
    entId: id, period: req.query.period, cnCode: req.query.cnCode,
    page: req.query.page, size: req.query.size,
  });
  ok(res, r);
}));

router.get('/cbam/declaration/:id', wrap(async (req, res) => {
  const r = await I.getDeclaration(req.params.id);
  if (!r) return fail(res, `申报包 ${req.params.id} 不存在`, 404);
  /* 企业只能看自己的 */
  if (req.user.role === 'ENTERPRISE' && Number(r.declaration.ent_id) !== Number(req.user.orgId)) {
    return fail(res, '无权查看其他企业的申报包', 403);
  }
  ok(res, r);
}));

/* ==================================================================
 * 三、小时级绿电溯源
 * ================================================================== */

router.post('/greenpower/match', wrap(async (req, res) => {
  const b = req.body || {};
  const id = writableEntId(req, b.entId);
  if (!id) return fail(res, '缺少 entId，或当前角色无权限为其他主体执行匹配', 403);
  try {
    const r = await I.matchGreenPower(id, {
      year: b.year, month: b.month, days: b.days, from: b.from,
    });
    await writeLog(req, '国际互认', '小时级绿电匹配', `ent:${id}`,
      `${r.summary.hours} 小时 · 覆盖率 ${(r.summary.coverageRatio * 100).toFixed(2)}% · 减碳 ${r.summary.savedTco2} tCO2e`);
    ok(res, r, `已完成 ${r.summary.hours} 小时的绿电匹配，覆盖率 ${(r.summary.coverageRatio * 100).toFixed(2)}%`);
  } catch (e) {
    /* 无本期能耗数据 ≠ 错误：是"没有可匹配的输入"。返回 200 空结果 + 边界说明，
     * 前端按空态呈现 —— 400 会让自动化回归把正常业务空态判为点击异常（2026-10-31 巡检）。 */
    if (/无能耗数据|无法推导用电曲线/.test(e.message || '')) {
      return ok(res, {
        noData: true,
        summary: { hours: 0, coverageRatio: 0, savedTco2: 0 },
        boundary: { note: `${e.message}（本期无匹配输入，非系统故障）` },
      }, '本企业本期无能耗数据，无可匹配输入');
    }
    fail(res, e.message, 400);
  }
}));

router.get('/greenpower/summary', wrap(async (req, res) => {
  const id = resolveEntId(req, req.query.entId);
  ok(res, await I.greenPowerSummary({ entId: id, from: req.query.from, to: req.query.to }));
}));

/* ==================================================================
 * 四、双轨报告导出
 * ================================================================== */

/** 设计文档端点名：POST /api/report/export?std=14064|14067 */
router.post('/report/export', wrap(async (req, res) => {
  const b = req.body || {};
  const std = b.std || req.query.std;
  const id = writableEntId(req, b.entId);
  if (!id) return fail(res, '缺少 entId，或当前角色无权限为其他主体导出报告', 403);
  if (!std) return fail(res, '缺少 std 参数（14064 组织碳 / 14067 产品碳）', 400);
  try {
    const r = await I.exportReport(id, std, { period: b.period, cnCode: b.cnCode, operator: req.user.username });
    await writeLog(req, '国际互认', `导出双轨报告 ${r.std}`, r.title,
      `总量 ${r.payload.totals.total !== undefined ? r.payload.totals.total : r.payload.totals.totalEmission} · 指纹 ${r.digest.algorithm}:${r.digest.digest.slice(0, 16)}…`);
    ok(res, r, `${r.std} 报告已生成并上链存证`);
  } catch (e) { fail(res, e.message, 400); }
}));

router.get('/report/list', wrap(async (req, res) => {
  const id = resolveEntId(req, req.query.entId);
  ok(res, await I.listReports({ entId: id, std: req.query.std }));
}));

router.get('/report/:id', wrap(async (req, res) => {
  const r = await I.getReport(req.params.id);
  if (!r) return fail(res, `报告 ${req.params.id} 不存在`, 404);
  if (req.user.role === 'ENTERPRISE' && Number(r.ent_id) !== Number(req.user.orgId)) {
    return fail(res, '无权查看其他企业的报告', 403);
  }
  ok(res, r);
}));

/* ==================================================================
 * 五、成本量化对照
 * ================================================================== */

router.get('/cost/comparison', wrap(async (req, res) => {
  const id = resolveEntId(req, req.query.entId);
  ok(res, await I.costComparison(id));
}));

/* ==================================================================
 * 六、绿色金融 Carbon-Credit-Oracle 置信评级接口（HP-V3-02）
 * ================================================================== */

router.get('/intl/green-finance/oracle/:entId', wrap(async (req, res) => {
  const requestedId = Number(req.params.entId);
  if (!Number.isInteger(requestedId) || requestedId <= 0) {
    return fail(res, 'entId 必须为正整数', 400);
  }
  /* 企业角色严格防 IDOR：只允许查询自身主体 */
  if (req.user.role === 'ENTERPRISE' && requestedId !== Number(req.user.orgId)) {
    return fail(res, '无权查询其他企业的绿色金融置信评级', 403);
  }
  try {
    const r = await GF.evaluateEnterpriseOracle(requestedId);
    ok(res, r);
  } catch (e) {
    fail(res, e.message, e.status || 400);
  }
}));

/** 企业签发 7 天只读银行风控尽调码（BNK-...） */
router.post('/intl/green-finance/bank-tokens', requireRole('ENTERPRISE', 'ADMIN', 'REGULATOR'), wrap(async (req, res) => {
  const b = req.body || {};
  const entId = req.user.role === 'ENTERPRISE' ? Number(req.user.orgId) : Number(b.entId);
  if (!entId) return fail(res, '缺少 entId（企业端自动绑定自身主体）', 400);
  try {
    const r = await GF.createBankToken({
      entId,
      bankName: b.bankName,
      expiresInDays: b.expiresInDays,
      createdBy: req.user.username,
      note: b.note,
    });
    await writeLog(req, 'GREEN_FINANCE_BANK_TOKEN', '签发银行只读尽调码', r.code,
      `ent=${entId} bank=${r.bankName} expiresAt=${r.expiresAt}`);
    ok(res, r, `已生成 7 天银行风控只读尽调码 ${r.code}`);
  } catch (e) {
    fail(res, e.message, e.status || 400);
  }
}));

/** V3.5.1：列出本企业（或管理员查全平台）已签发的银行只读尽调码、访问次数与最近 IP */
router.get('/intl/green-finance/bank-tokens', requireRole('ENTERPRISE', 'ADMIN', 'REGULATOR'), wrap(async (req, res) => {
  const entId = req.user.role === 'ENTERPRISE' ? Number(req.user.orgId) : (req.query.entId ? Number(req.query.entId) : null);
  const items = await GF.listBankTokens({ entId });
  ok(res, { count: items.length, items });
}));

/** V3.5.1：一键吊销银行只读尽调码（吊销后 bank-view 返回 403） */
router.post('/intl/green-finance/bank-tokens/:code/revoke', requireRole('ENTERPRISE', 'ADMIN', 'REGULATOR'), wrap(async (req, res) => {
  const isAdmin = req.user.role === 'ADMIN' || req.user.role === 'REGULATOR';
  const entId = req.user.role === 'ENTERPRISE' ? Number(req.user.orgId) : null;
  try {
    const r = await GF.revokeBankToken(req.params.code, { entId, isAdmin });
    await writeLog(req, 'GREEN_FINANCE_BANK_REVOKE', '吊销银行只读尽调码', r.code, 'status=REVOKED');
    ok(res, r, `银行尽调码 ${r.code} 已吊销`);
  } catch (e) {
    fail(res, e.message, e.status || 400);
  }
}));

module.exports = router;
