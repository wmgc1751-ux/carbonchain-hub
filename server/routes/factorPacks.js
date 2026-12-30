/**
 * routes/factorPacks.js —— V3.7 可插拔 Factor Pack 因子包 API（HP-V3.7-BE）
 * ==================================================================================
 * 挂载点：`/api/factor-packs`
 *   GET  /api/factor-packs                 列出内置 + 已导入自定义因子包（含 SM3 哈希）
 *   POST /api/factor-packs/import          导入自定义 JSON / CSV 因子包（ENTERPRISE / ADMIN）
 *   POST /api/factor-packs/:packId/activate 激活指定因子包为新批次默认包（历史批次永久冻结）
 *
 * @module routes/factorPacks
 */
'use strict';

const express = require('express');
const { authRequired, requireRole, writeLog, ok, fail, wrap } = require('../middleware/auth');
const factorPacks = require('../services/factorPacks');

const router = express.Router();

/** 公开/登录均可读：因子库必须透明可复核 */
router.get('/', wrap(async (req, res) => {
  ok(res, await factorPacks.listFactorPacks());
}));

/** 导入自定义 JSON / CSV 因子包（ENTERPRISE / ADMIN） */
router.post('/import', authRequired, requireRole('ENTERPRISE', 'ADMIN'), wrap(async (req, res) => {
  const b = req.body || {};
  try {
    const r = await factorPacks.importFactorPack(b, { operator: req.user.username });
    await writeLog(req, 'FACTOR_PACK', '导入自定义因子包', r.packId,
      `${r.name} (${r.version}) · ${r.factorCount} 条 · SM3 ${r.factorPackHash.slice(0, 16)}…`);
    ok(res, r, `因子包 ${r.packId} 已通过 SM3 完整性校验并导入`);
  } catch (e) {
    if (e.rowErrors) {
      return res.status(e.status || 400).json({ code: e.status || 400, message: e.message, rowErrors: e.rowErrors });
    }
    fail(res, e.message, e.status || 400);
  }
}));

/** 激活指定因子包作为新建批次默认包（ENTERPRISE / ADMIN） */
router.post('/:packId/activate', authRequired, requireRole('ENTERPRISE', 'ADMIN'), wrap(async (req, res) => {
  try {
    const r = await factorPacks.activateFactorPack(req.params.packId);
    await writeLog(req, 'FACTOR_PACK', '激活因子包', r.activatedPackId,
      `已切换新建批次默认因子包（历史批次永久冻结）`);
    ok(res, r, `因子包 ${r.activatedPackId} 已激活（历史存量批次保持永久冻结零回归）`);
  } catch (e) {
    fail(res, e.message, e.status || 400);
  }
}));

module.exports = router;
