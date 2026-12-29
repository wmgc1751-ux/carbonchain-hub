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
const { rateLimit } = require('../middleware/rate-limit');
const sandbox = require('../services/verifierSandbox');

const router = express.Router();

/* V3.4 免登录核查沙箱接口限流：单 IP 60 次/分钟，防暴力枚举核查码 */
const publicSandboxLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  keyFn: (req) => `vsb|${req.ip}`,
  message: '核查沙箱访问过于频繁（单 IP 每分钟最多 60 次），请稍后再试',
});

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

/** V3.5.1：列出本企业（或管理员查全平台）已签发的临时核查访问码、访问次数与最近 IP */
router.get('/tokens', authRequired, requireRole('ENTERPRISE', 'ADMIN', 'REGULATOR'), wrap(async (req, res) => {
  const entId = req.user.role === 'ENTERPRISE' ? Number(req.user.orgId) : (req.query.entId ? Number(req.query.entId) : null);
  const items = await sandbox.listTokens({ entId });
  ok(res, { count: items.length, items });
}));

/** V3.5.1：一键吊销核查访问码（吊销后 dossier/claim/findings 一律 403） */
router.post('/tokens/:code/revoke', authRequired, requireRole('ENTERPRISE', 'ADMIN', 'REGULATOR'), wrap(async (req, res) => {
  const isAdmin = req.user.role === 'ADMIN' || req.user.role === 'REGULATOR';
  const entId = req.user.role === 'ENTERPRISE' ? Number(req.user.orgId) : null;
  try {
    const r = await sandbox.revokeToken(req.params.code, { entId, isAdmin });
    await writeLog(req, 'VERIFIER_SANDBOX_REVOKE', '吊销核查访问码', r.code, `status=REVOKED`);
    ok(res, r, `核查访问码 ${r.code} 已吊销`);
  } catch (e) {
    fail(res, e.message, e.status || 400);
  }
}));

/** 核查员凭码免常规账号只读查看 5% 实质性阈值、不确定度与分源底稿 */
router.get('/dossier/:code', publicSandboxLimiter, wrap(async (req, res) => {
  try {
    const r = await sandbox.getDossier(req.params.code, { ip: req.ip });
    ok(res, r);
  } catch (e) {
    fail(res, e.message, e.status || 400);
  }
}));

/** V3.3 Top 3：核查员免登录自持 SM2 公钥认领邀请码（防覆盖，返回独立 claimReceipt） */
router.post('/claim/:code', publicSandboxLimiter, wrap(async (req, res) => {
  const b = req.body || {};
  try {
    const r = await sandbox.claimToken(req.params.code, {
      verifierName: b.verifierName,
      accreditationNo: b.accreditationNo,
      verifierPubKey: b.verifierPubKey,
      claimProof: b.claimProof,
    });
    ok(res, r, `核查邀请码 ${r.code} 已绑定核查员 ${r.verifierName} 的自持 SM2 公钥`);
  } catch (e) {
    fail(res, e.message, e.status || 400);
  }
}));

/** V3.3 Top 3：一键导出 ISO 14064-3 CAR 核查底稿（免登录只读，支持 ?download=1） */
router.get('/export-dossier/:code', publicSandboxLimiter, wrap(async (req, res) => {
  try {
    const r = await sandbox.exportCarDossier(req.params.code);
    const asDownload = String(req.query.download || '').toLowerCase() === '1' || String(req.query.download || '').toLowerCase() === 'true';
    if (asDownload) {
      res.setHeader('Content-Type', r.contentType);
      res.setHeader('Content-Disposition', `attachment; filename="${r.fileName}"`);
      return res.status(200).send(JSON.stringify(r.dossier, null, 2));
    }
    ok(res, r);
  } catch (e) {
    fail(res, e.message, e.status || 400);
  }
}));

/** 核查员凭 verifierKey / claimReceipt 提交 CAR/CL/VERIFIED 发现项或复核销项关闭（严禁企业自关） */
router.post('/findings/:code', publicSandboxLimiter, wrap(async (req, res) => {
  const b = req.body || {};
  const verifierKey = b.verifierKey || b.claimReceipt || req.headers['x-verifier-key'] || req.headers['x-claim-receipt'] || '';
  try {
    const r = await sandbox.submitOrCloseFinding(req.params.code, {
      verifierKey,
      action: b.action,
      findingNo: b.findingNo,
      findingId: b.findingId,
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
      ? `发现项 ${r.finding.findingNo} 已由核查员复核销项关闭`
      : `已记录核查发现项 ${r.finding.findingNo}（${r.finding.type}）`);
  } catch (e) {
    fail(res, e.message, e.status || 400);
  }
}));

/** 企业登录态提交 CAR/CL 整改证据，置为 REMEDIATED_PENDING_REVIEW 等待核查员销项 */
router.post('/remediate/:code', authRequired, requireRole('ENTERPRISE'), wrap(async (req, res) => {
  const b = req.body || {};
  const entId = Number(req.user.orgId);
  if (!entId) return fail(res, '当前企业账号未绑定主体', 403);
  try {
    const r = await sandbox.remediateFinding(req.params.code, {
      entId,
      findingId: b.findingId || b.findingNo,
      resolutionNote: b.resolutionNote,
      evidenceSha256: b.evidenceSha256,
      actor: req.user.username,
    });
    await writeLog(req, 'VERIFIER_SANDBOX_REMEDIATE', '企业提交核查整改证据', r.finding.findingNo,
      `code=${req.params.code} status=REMEDIATED_PENDING_REVIEW`);
    ok(res, r, `发现项 ${r.finding.findingNo} 已提交整改，等待第三方核查员复核销项`);
  } catch (e) {
    fail(res, e.message, e.status || 400);
  }
}));

module.exports = router;
