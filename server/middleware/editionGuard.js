/**
 * middleware/editionGuard.js —— V3.3.1「一核三发行版」物理模块门禁（HP-V3.3.1-BE）
 * ==================================================================================
 * 发行版枚举（EDITION 环境变量，非法值自动回退 'sandbox'）：
 *   · sandbox    — 全功能竞赛与演示沙箱版（100% 放行，确保 48 项门禁零回归）
 *   · enterprise — 企业商用发行版（物理关闭 /api/trade、/api/credit、/api/regulator、/api/verifier；
 *                  严格放行 /api/verifier-sandbox、/api/intl/green-finance/bank-view、/api/zk/dpp、/api/public）
 *   · gov-park   — 政府/园区监管发行版（物理关闭 /api/trade、/api/credit、/api/enterprise）
 *
 * @module middleware/editionGuard
 */
'use strict';

const VALID_EDITIONS = new Set(['sandbox', 'enterprise', 'gov-park']);

function getEdition() {
  const raw = String(process.env.EDITION || 'sandbox').trim().toLowerCase();
  return VALID_EDITIONS.has(raw) ? raw : 'sandbox';
}

function matchesPrefix(pathStr, prefix) {
  return pathStr === prefix || pathStr.startsWith(`${prefix}/`);
}

function isRoleAllowedInEdition(role, edition = getEdition()) {
  const r = String(role || '').trim().toUpperCase();
  /* V3.4.1：全发行版彻底下线独立 TRADER（交易端）角色 */
  if (r === 'TRADER') return false;
  if (edition === 'sandbox') return true;
  if (edition === 'enterprise') return r === 'ENTERPRISE' || r === 'ADMIN';
  if (edition === 'gov-park') return r === 'REGULATOR' || r === 'ADMIN';
  return true;
}

const ALWAYS_BLOCKED_PREFIXES = [
  '/api/trade',
  '/api/credit',
];

const ALWAYS_ALLOW_PREFIXES = [
  '/api/verifier-sandbox',
  '/api/intl/green-finance/bank-view',
  '/api/zk/dpp',
  '/api/public',
  '/api/health',
  '/api/metrics',
  '/api/auth',
];

const ENTERPRISE_BLOCKED_PREFIXES = [
  '/api/trade',
  '/api/credit',
  '/api/regulator',
  '/api/verifier',
];

const GOV_PARK_BLOCKED_PREFIXES = [
  '/api/trade',
  '/api/credit',
  '/api/enterprise',
];

function editionGuard(req, res, next) {
  const p = String(req.originalUrl || req.path || '').split('?')[0];
  if (!p.startsWith('/api/')) return next();

  /* V3.4.1：全发行版（含 sandbox）默认关闭独立交易端口 /api/trade 与 /api/credit */
  for (const blk of ALWAYS_BLOCKED_PREFIXES) {
    if (matchesPrefix(p, blk)) {
      return res.status(403).json({
        code: 403,
        message: '独立交易端口已下线，履约测算已整合至企业端国内履约核算',
      });
    }
  }

  const edition = getEdition();
  if (edition === 'sandbox') return next();

  for (const allow of ALWAYS_ALLOW_PREFIXES) {
    if (matchesPrefix(p, allow)) return next();
  }

  if (edition === 'enterprise') {
    for (const blk of ENTERPRISE_BLOCKED_PREFIXES) {
      if (matchesPrefix(p, blk)) {
        return res.status(403).json({
          code: 403,
          message: '当前为企业商用发行版（EDITION=enterprise），已物理关闭交易撮合/政府监管/重型核查后台模块',
        });
      }
    }
  } else if (edition === 'gov-park') {
    for (const blk of GOV_PARK_BLOCKED_PREFIXES) {
      if (matchesPrefix(p, blk)) {
        return res.status(403).json({
          code: 403,
          message: '当前为政府/园区监管发行版（EDITION=gov-park），已物理关闭交易撮合与企业填报工作台模块',
        });
      }
    }
  }

  return next();
}

module.exports = {
  VALID_EDITIONS,
  getEdition,
  isRoleAllowedInEdition,
  editionGuard,
};
