/**
 * routes/verifierSandbox.js —— V3.0 免费只读核查员沙箱 API（HP-V3-02）
 * ==================================================================================
 * 挂载点：`/api/verifier-sandbox`（须位于 international.js 之前，允许核查员凭码免登录只读）
 *   POST /api/verifier-sandbox/tokens          企业/管理员生成临时核查访问码（默认 7 天过期）
 *   GET  /api/verifier-sandbox/dossier/:code   核查员凭码免常规账号只读查看 5% 实质性阈值与底稿
 *   POST /api/verifier-sandbox/findings/:code  核查员打标 CAR/CL/VERIFIED 或整改关闭发现项
 *
 * @module routes/verifierSandbox
 */
'use strict';

const express = require('express');
const { authRequired, requireRole, writeLog, ok, fail, wrap } = require('../middleware/auth');
const sandbox = require('../services/verifierSandbox');

const router = express.Router();

/** 企业/管理员生成临时只读核查访问码 */
router.post('/tokens', authRequired, requireRole('ENTERPRISE', 'ADMIN', 'REGULATOR'), wrap(async (req, res) => {
  const b = req.body || {};
  const entId = req.user.role === 'ENTERPRISE' ? Number(req.user.orgId) : Number(b.entId);
  if (!entId) return fail(res, '缺少 entId（企业端自动绑定自身主体）', 400);
  try {
    const r = await sandbox.createToken({
      entId,
      batchNo: b.batchNo,
      year: b.year,
      expiresInDays: b.expiresInDays,
      verifierOrg: b.verifierOrg,
      createdBy: req.user.username,
      note: b.note,
    });
    await writeLog(req, 'VERIFIER_SANDBOX', '签发临时只读核查访问码', r.code,
      `ent=${entId} year=${r.year} verifierOrg=${r.verifierOrg} expiresAt=${r.expiresAt}`);
    ok(res, r, `已生成临时核查访问码 ${r.code}（有效期至 ${r.expiresAt.slice(0, 10)}）`);
  } catch (e) {
    fail(res, e.message, e.status || 400);
  }
}));

/** 核查员凭码免常规账号只读查看 5% 实质性阈值、不确定度与分源底稿 */
router.get('/dossier/:code', wrap(async (req, res) => {
  try {
    const r = await sandbox.getDossier(req.params.code);
    ok(res, r);
  } catch (e) {
    fail(res, e.message, e.status || 400);
  }
}));

/** 核查员提交 CAR/CL/VERIFIED 发现项，或企业/核查员整改关闭 */
router.post('/findings/:code', wrap(async (req, res) => {
  const b = req.body || {};
  try {
    const r = await sandbox.submitOrCloseFinding(req.params.code, {
      action: b.action,
      findingNo: b.findingNo,
      type: b.type,
      title: b.title,
      description: b.description,
      sourceCode: b.sourceCode,
      materialityImpactTco2: b.materialityImpactTco2,
      verifierName: b.verifierName,
      verifierOrg: b.verifierOrg,
      resolutionNote: b.resolutionNote,
      evidenceSha256: b.evidenceSha256,
      actor: b.actor || b.closedBy,
    });
    ok(res, r, r.action === 'CLOSED'
      ? `发现项 ${r.finding.findingNo} 已整改关闭`
      : `已记录核查发现项 ${r.finding.findingNo}（${r.finding.type}）`);
  } catch (e) {
    fail(res, e.message, e.status || 400);
  }
}));

module.exports = router;
