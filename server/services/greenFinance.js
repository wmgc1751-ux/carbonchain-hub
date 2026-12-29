/**
 * greenFinance.js —— V3.0 绿色金融 Carbon-Credit-Oracle 置信评级预言机（HP-V3-02）
 * ==================================================================================
 * 业务定位：
 *   · 结合 uncertainty.js 五级数据门控（L1~L5）与 L3 物理隔离账本完整性，
 *     为商业银行转型金融可持续发展挂钩贷款（SLL）提供客观、可复算的碳数据风控评级：
 *       - SLL 利率优惠建议：20~50 bps
 *       - 碳配额质押率建议：55%~80%
 *   · 纯技术数据预言机服务（TECHNICAL_DATA_ORACLE_ONLY），绝不涉及资金清算或金融牌照业务。
 *
 * @module services/greenFinance
 */
'use strict';

const crypto = require('crypto');
const db = require('../db');

const memBankTokens = new Map();
let bankSchemaReady = false;

function makeErr(message, status = 400) {
  const e = new Error(message);
  e.status = status;
  return e;
}

async function ensureBankSchema() {
  if (bankSchemaReady) return true;
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS green_finance_bank_token (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        access_code VARCHAR(40) NOT NULL UNIQUE,
        ent_id BIGINT NOT NULL,
        bank_name VARCHAR(120) NULL,
        created_by VARCHAR(64) NULL,
        note VARCHAR(300) NULL,
        status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
        expires_at DATETIME NOT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_gfbt_ent (ent_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);
    await db.query('ALTER TABLE green_finance_bank_token ADD COLUMN access_count INT NOT NULL DEFAULT 0').catch(() => {});
    await db.query('ALTER TABLE green_finance_bank_token ADD COLUMN last_access_ip VARCHAR(64) NULL').catch(() => {});
    await db.query('ALTER TABLE green_finance_bank_token ADD COLUMN last_access_at DATETIME NULL').catch(() => {});
    bankSchemaReady = true;
    return true;
  } catch (e) {
    return false;
  }
}

/**
 * 纯函数：根据企业核算不确定度、五级门控、覆盖率与 L3 账本状态映射绿色金融风控评级。
 */
function computeOracleRating(m = {}) {
  const u95Rel = (m.u95Rel !== null && m.u95Rel !== undefined && m.u95Rel !== '' && Number.isFinite(Number(m.u95Rel)))
    ? Number(m.u95Rel) : null;
  const coverage = (m.coverage !== null && m.coverage !== undefined && m.coverage !== '' && Number.isFinite(Number(m.coverage)))
    ? Number(m.coverage) : 0;
  const qualityTier = String(m.qualityTier || 'Q4').toUpperCase();
  const usableForCompliance = !!m.usableForCompliance;
  const ledgerAnchored = !!m.ledgerAnchored;
  const verifiedPass = !!m.verifiedPass;

  /* 综合置信分（0~100）：门控质量 35 + 不确定度 25 + 覆盖率 15 + L3 账本锚定 15 + 核查通过 10 */
  let score = 0;
  if (qualityTier === 'Q1') score += 35;
  else if (qualityTier === 'Q2') score += 27;
  else if (qualityTier === 'Q3') score += 16;
  else score += 6;

  if (u95Rel !== null) {
    if (u95Rel <= 0.05) score += 25;
    else if (u95Rel <= 0.10) score += 20;
    else if (u95Rel <= 0.15) score += 14;
    else if (u95Rel <= 0.25) score += 8;
    else score += 3;
  } else {
    score += 5;
  }

  score += Math.round(Math.max(0, Math.min(1, coverage)) * 15);
  if (ledgerAnchored) score += 15;
  if (verifiedPass || usableForCompliance) score += 10;

  let gateLevel = 'L5';
  let creditRating = 'BB';
  let sllDiscountBpsRange = [20, 20];
  let recommendedSllDiscountBps = 0;
  let pledgeRatioPctRange = [55, 55];
  let recommendedPledgeRatioPct = 55;
  let riskSummary = '数据覆盖不足或尚未完成 L3 账本锚定，建议补齐实测凭证后再触发 SLL 利率优惠';

  /* V3.2 风控红线：u95Rel === null（缺少不确定度实测量化）时，严禁放行 L1/L2，最高仅可评为 L3 */
  const hasU95 = u95Rel !== null && Number.isFinite(u95Rel);
  let u95CapApplied = false;

  if (hasU95 && score >= 88 && ledgerAnchored && u95Rel <= 0.06) {
    gateLevel = 'L1';
    creditRating = 'AAA';
    sllDiscountBpsRange = [45, 50];
    recommendedSllDiscountBps = 50;
    pledgeRatioPctRange = [75, 80];
    recommendedPledgeRatioPct = 80;
    riskSummary = '满足五级门控最高标准（L1）：连续实测 + 不确定度 ≤5% + L3 物理隔离账本不可篡改锚定，支持银行最高档 SLL 降息与配额质押率';
  } else if (hasU95 && score >= 74 && usableForCompliance) {
    gateLevel = 'L2';
    creditRating = 'AA';
    sllDiscountBpsRange = [35, 45];
    recommendedSllDiscountBps = 40;
    pledgeRatioPctRange = [70, 75];
    recommendedPledgeRatioPct = 72;
    riskSummary = '满足履约级实测与双人复核要求（L2），不确定度受控且具备可追溯链上存证，建议给予中高档 SLL 降息优惠';
  } else if (score >= 58 || (!hasU95 && score >= 58)) {
    gateLevel = 'L3';
    creditRating = 'A';
    sllDiscountBpsRange = [25, 35];
    recommendedSllDiscountBps = 30;
    pledgeRatioPctRange = [62, 70];
    recommendedPledgeRatioPct = 65;
    if (!hasU95) {
      u95CapApplied = true;
      riskSummary = '缺失 95% 置信区间不确定度量化（u95Rel 为空），依据风控门控红线已封顶为 L3（禁止放行 L1/L2）；补齐 GUM/MC 核验后可晋级更高档位';
    } else {
      riskSummary = '台账完整且具备核算复算摘要（L3），建议给予标准档 SLL 利率优惠与常规配额质押率';
    }
  } else if (score >= 30) {
    gateLevel = 'L4';
    creditRating = 'BBB';
    sllDiscountBpsRange = [20, 25];
    recommendedSllDiscountBps = 20;
    pledgeRatioPctRange = [55, 62];
    recommendedPledgeRatioPct = 58;
    riskSummary = '存在部分时间覆盖或凭证缺口（L4），仅建议给予基础档 SLL 利率优惠与保守质押率，建议叠加季度核查约束';
  }

  return {
    confidenceScore: score,
    gateLevel,
    creditRating,
    sllInterestDiscount: {
      unit: 'bps',
      rangeBps: sllDiscountBpsRange,
      recommendedBps: recommendedSllDiscountBps,
      benchmarkRangeText: '20~50 bps',
    },
    quotaPledgeRatio: {
      unit: '%',
      rangePct: pledgeRatioPctRange,
      recommendedPct: recommendedPledgeRatioPct,
      benchmarkRangeText: '55%~80%',
    },
    inputs: {
      qualityTier,
      u95RelPct: u95Rel === null ? null : Number((u95Rel * 100).toFixed(2)),
      coveragePct: Number((Math.max(0, Math.min(1, coverage)) * 100).toFixed(2)),
      usableForCompliance,
      ledgerAnchored,
      verifiedPass,
      u95CapApplied,
    },
    riskSummary,
    serviceBoundary: 'TECHNICAL_DATA_ORACLE_ONLY',
    complianceDisclaimer: '本接口仅作为碳数据可信度与不确定度风控技术预言机（Carbon-Credit-Oracle）向银行与金融机构提供参考评级，不构成信贷审批承诺，亦不涉及任何资金清算、支付托管或金融牌照业务。',
  };
}

/**
 * 综合查询某企业最新核算批次、CEMS 覆盖率、第三方核查与 L3 账本状态，输出绿色金融预言机评级。
 */
async function evaluateEnterpriseOracle(entId, opts = {}) {
  const id = Number(entId);
  if (!Number.isInteger(id) || id <= 0) {
    const e = new Error('entId 必须为正整数');
    e.status = 400;
    throw e;
  }

  let ent = { id, ent_name: `Enterprise #${id}`, industry: null, region: null };
  let batch = null;
  let verifyReport = null;
  let ledgerBlockHeight = 0;
  let ledgerAnchored = false;
  let coverage = 0;
  let dataSource = 'database';

  try {
    const entRow = await db.one('SELECT id, ent_name, industry, region FROM enterprise WHERE id = ?', [id]);
    if (!entRow) {
      const e = new Error(`企业 ${id} 不存在`);
      e.status = 404;
      throw e;
    }
    ent = entRow;

    batch = await db.one(
      `SELECT batch_no, year, total_emission, quality_tier, usable_for_compliance,
              u_rel, u95_rel, coverage_ratio, chain_block_index, chain_tx_id
         FROM calc_batch
        WHERE ent_id = ? AND status <> 'VOID'
        ORDER BY usable_for_compliance DESC, year DESC, id DESC LIMIT 1`,
      [id]
    );

    verifyReport = await db.one(
      `SELECT report_no, verified_value, conclusion, issue_time
         FROM verify_report
        WHERE ent_id = ?
        ORDER BY issue_time DESC LIMIT 1`,
      [id]
    );

    const covRow = await db.one(
      `SELECT SUM(valid_hours) AS vh, SUM(expected_hours) AS eh
         FROM cems_coverage WHERE ent_id = ?`,
      [id]
    ).catch(() => null);
    if (covRow && Number(covRow.eh) > 0) {
      coverage = Math.min(1, Number(covRow.vh) / Number(covRow.eh));
    } else if (batch && Number(batch.coverage_ratio) > 0) {
      coverage = Number(batch.coverage_ratio);
    }

    const ledgerRow = await db.ledgerOne('SELECT MAX(block_index) AS h FROM chain_block').catch(() => null);
    ledgerBlockHeight = ledgerRow && ledgerRow.h ? Number(ledgerRow.h) : 0;
    ledgerAnchored = !!(batch && batch.chain_tx_id && Number(batch.chain_block_index) > 0);
  } catch (e) {
    if (e.status === 404) throw e;
    /* V3.4 诚实红线：银行尽调或数据库查询异常时，直接返回 503 服务不可用，
     * 严禁静默降级返回伪 L5 / BB 评级误导金融机构风控决策。 */
    const err503 = new Error('碳数据风控数据库暂时不可用，无法生成有效置信评级，请稍后重试');
    err503.status = 503;
    throw err503;
  }

  const rating = computeOracleRating({
    qualityTier: (opts.qualityTier) || (batch ? batch.quality_tier : 'Q4'),
    u95Rel: opts.u95Rel !== undefined ? Number(opts.u95Rel) : (batch && batch.u95_rel !== null ? Number(batch.u95_rel) : null),
    coverage: opts.coverage !== undefined ? Number(opts.coverage) : coverage,
    usableForCompliance: opts.usableForCompliance !== undefined ? !!opts.usableForCompliance : !!(batch && batch.usable_for_compliance),
    ledgerAnchored: opts.ledgerAnchored !== undefined ? !!opts.ledgerAnchored : ledgerAnchored,
    verifiedPass: !!(verifyReport && verifyReport.conclusion === 'PASS'),
  });

  return {
    oracleVersion: 'Carbon-Credit-Oracle/3.0',
    generatedAt: new Date().toISOString(),
    dataSource,
    enterprise: {
      entId: Number(ent.id),
      entName: ent.ent_name,
      industry: ent.industry,
      region: ent.region,
    },
    evidenceBasis: {
      batchNo: batch ? batch.batch_no : null,
      year: batch ? Number(batch.year) : null,
      totalEmissionTco2: batch ? Number(batch.total_emission) : null,
      verifyReportNo: verifyReport ? verifyReport.report_no : null,
      verifyConclusion: verifyReport ? verifyReport.conclusion : null,
      l3LedgerBlockHeight: ledgerBlockHeight,
      batchChainBlockIndex: batch ? batch.chain_block_index : null,
      batchChainTxId: batch ? batch.chain_tx_id : null,
    },
    ...rating,
  };
}

/**
 * 企业签发 7 天只读银行风控尽调码（BNK-...），供银行免注册只读查看脱敏评级。
 */
async function createBankToken(p = {}) {
  const entId = Number(p.entId);
  if (!Number.isInteger(entId) || entId <= 0) throw makeErr('entId 必须为正整数', 400);
  const days = p.expiresInDays === undefined ? 7 : Number(p.expiresInDays);
  if (!Number.isFinite(days) || days < 1 || days > 30) throw makeErr('expiresInDays 必须为 1~30 天', 400);

  const code = `BNK-${crypto.randomBytes(8).toString('hex').toUpperCase()}`;
  const now = new Date();
  const expiresAt = new Date(now.getTime() + days * 86400 * 1000);
  const bankName = String(p.bankName || '合作绿色金融银行风控部').trim().slice(0, 120);
  const createdBy = String(p.createdBy || 'enterprise').slice(0, 64);
  const note = p.note ? String(p.note).trim().slice(0, 300) : null;

  const rec = {
    code,
    entId,
    bankName,
    createdBy,
    note,
    status: 'ACTIVE',
    accessCount: 0,
    lastAccessIp: null,
    lastAccessAt: null,
    expiresAt: expiresAt.toISOString(),
    createdAt: now.toISOString(),
    storageMode: 'memory',
  };

  if (await ensureBankSchema()) {
    try {
      await db.query(
        `INSERT INTO green_finance_bank_token
          (access_code, ent_id, bank_name, created_by, note, status, expires_at)
         VALUES (?,?,?,?,?,'ACTIVE',?)`,
        [code, entId, bankName, createdBy, note, expiresAt]
      );
      rec.storageMode = 'database';
    } catch (e) {
      memBankTokens.set(code, rec);
    }
  } else {
    memBankTokens.set(code, rec);
  }

  return {
    ...rec,
    bankViewEndpoint: `/api/intl/green-finance/bank-view/${code}`,
    bankViewUrl: `/#/bank-oracle/${code}`,
  };
}

/**
 * 银行风控免登录只读尽调视图（脱敏输出，仅暴露风控评级与链上证据摘要）。
 * V3.5.1：每次访问递增 accessCount 并记录 lastAccessIp、lastAccessAt。
 */
async function getBankViewByCode(rawCode, opts = {}) {
  const code = String(rawCode || '').trim();
  if (!code) throw makeErr('银行尽调访问码不能为空', 400);

  let tok = memBankTokens.get(code) || null;
  let fromDb = false;
  if (!tok && await ensureBankSchema()) {
    try {
      const row = await db.one('SELECT * FROM green_finance_bank_token WHERE access_code = ?', [code]);
      if (row) {
        fromDb = true;
        tok = {
          code: row.access_code,
          entId: Number(row.ent_id),
          bankName: row.bank_name,
          status: row.status,
          accessCount: Number(row.access_count || 0),
          lastAccessIp: row.last_access_ip || null,
          lastAccessAt: row.last_access_at ? new Date(row.last_access_at).toISOString() : null,
          expiresAt: new Date(row.expires_at).toISOString(),
          createdAt: new Date(row.created_at).toISOString(),
        };
      }
    } catch (e) { /* fallback */ }
  }
  if (!tok) throw makeErr(`银行尽调码 ${code} 不存在`, 404);
  if (tok.status !== 'ACTIVE') throw makeErr('该银行尽调码已被吊销', 403);
  if (Date.now() > Date.parse(tok.expiresAt)) throw makeErr('该银行尽调码已过期，请联系企业重新签发', 410);

  const ip = String(opts.ip || '').trim().slice(0, 64) || null;
  const nowIso = new Date().toISOString();
  tok.accessCount = Number(tok.accessCount || 0) + 1;
  tok.lastAccessIp = ip;
  tok.lastAccessAt = nowIso;
  if (memBankTokens.has(code)) memBankTokens.set(code, tok);
  if (fromDb && await ensureBankSchema()) {
    db.query(
      'UPDATE green_finance_bank_token SET access_count = COALESCE(access_count, 0) + 1, last_access_ip = ?, last_access_at = NOW() WHERE access_code = ?',
      [ip, code]
    ).catch(() => {});
  }

  const oracle = await evaluateEnterpriseOracle(tok.entId);
  return {
    accessMode: 'BANK_READ_ONLY_DUE_DILIGENCE',
    token: {
      code: tok.code,
      bankName: tok.bankName,
      expiresAt: tok.expiresAt,
      accessCount: tok.accessCount,
      lastAccessAt: tok.lastAccessAt,
    },
    ...oracle,
  };
}

/**
 * V3.5.1：列出本企业（或管理员查全平台）已签发的银行只读尽调码、访问次数与最近 IP。
 */
async function listBankTokens(opts = {}) {
  const entId = opts.entId ? Number(opts.entId) : null;
  if (await ensureBankSchema()) {
    try {
      const where = entId ? 'WHERE ent_id = ?' : '';
      const rows = await db.query(
        `SELECT access_code, ent_id, bank_name, created_by, note, status,
                access_count, last_access_ip, last_access_at, expires_at, created_at
           FROM green_finance_bank_token ${where}
          ORDER BY id DESC LIMIT 100`,
        entId ? [entId] : []
      );
      if (rows && rows.length) {
        return rows.map((r) => ({
          code: r.access_code,
          entId: Number(r.ent_id),
          bankName: r.bank_name,
          createdBy: r.created_by,
          note: r.note,
          status: r.status,
          accessCount: Number(r.access_count || 0),
          lastAccessIp: r.last_access_ip || null,
          lastAccessAt: r.last_access_at ? new Date(r.last_access_at).toISOString() : null,
          expiresAt: new Date(r.expires_at).toISOString(),
          createdAt: new Date(r.created_at).toISOString(),
        }));
      }
    } catch (e) { /* fallback */ }
  }
  return [...memBankTokens.values()]
    .filter((t) => !entId || Number(t.entId) === entId)
    .reverse()
    .map((t) => ({
      code: t.code,
      entId: t.entId,
      bankName: t.bankName,
      createdBy: t.createdBy,
      note: t.note,
      status: t.status,
      accessCount: Number(t.accessCount || 0),
      lastAccessIp: t.lastAccessIp || null,
      lastAccessAt: t.lastAccessAt || null,
      expiresAt: t.expiresAt,
      createdAt: t.createdAt,
    }));
}

/**
 * V3.5.1：一键吊销银行尽调码（置 status='REVOKED'，吊销后 bank-view 返回 403）。
 */
async function revokeBankToken(rawCode, opts = {}) {
  const code = String(rawCode || '').trim();
  if (!code) throw makeErr('银行尽调访问码不能为空', 400);
  const entId = opts.entId ? Number(opts.entId) : null;
  const isAdmin = !!opts.isAdmin;

  const mem = memBankTokens.get(code);
  if (mem) {
    if (!isAdmin && entId && Number(mem.entId) !== entId) {
      throw makeErr('无权吊销其他企业的银行尽调码（403）', 403);
    }
    mem.status = 'REVOKED';
    memBankTokens.set(code, mem);
    return { code, status: 'REVOKED', revokedAt: new Date().toISOString() };
  }

  if (await ensureBankSchema()) {
    const row = await db.one('SELECT id, ent_id FROM green_finance_bank_token WHERE access_code = ?', [code]);
    if (!row) throw makeErr(`银行尽调码 ${code} 不存在`, 404);
    if (!isAdmin && entId && Number(row.ent_id) !== entId) {
      throw makeErr('无权吊销其他企业的银行尽调码（403）', 403);
    }
    await db.query("UPDATE green_finance_bank_token SET status = 'REVOKED' WHERE id = ?", [row.id]);
    return { code, status: 'REVOKED', revokedAt: new Date().toISOString() };
  }
  throw makeErr(`银行尽调码 ${code} 不存在`, 404);
}

module.exports = {
  computeOracleRating,
  evaluateEnterpriseOracle,
  createBankToken,
  listBankTokens,
  revokeBankToken,
  getBankViewByCode,
};
