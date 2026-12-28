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

const db = require('../db');

/**
 * 纯函数：根据企业核算不确定度、五级门控、覆盖率与 L3 账本状态映射绿色金融风控评级。
 */
function computeOracleRating(m = {}) {
  const u95Rel = Number.isFinite(Number(m.u95Rel)) ? Number(m.u95Rel) : null;
  const coverage = Number.isFinite(Number(m.coverage)) ? Number(m.coverage) : 0;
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

  if (score >= 88 && ledgerAnchored && (u95Rel === null || u95Rel <= 0.06)) {
    gateLevel = 'L1';
    creditRating = 'AAA';
    sllDiscountBpsRange = [45, 50];
    recommendedSllDiscountBps = 50;
    pledgeRatioPctRange = [75, 80];
    recommendedPledgeRatioPct = 80;
    riskSummary = '满足五级门控最高标准（L1）：连续实测 + 不确定度 ≤5% + L3 物理隔离账本不可篡改锚定，支持银行最高档 SLL 降息与配额质押率';
  } else if (score >= 74 && usableForCompliance) {
    gateLevel = 'L2';
    creditRating = 'AA';
    sllDiscountBpsRange = [35, 45];
    recommendedSllDiscountBps = 40;
    pledgeRatioPctRange = [70, 75];
    recommendedPledgeRatioPct = 72;
    riskSummary = '满足履约级实测与双人复核要求（L2），不确定度受控且具备可追溯链上存证，建议给予中高档 SLL 降息优惠';
  } else if (score >= 58) {
    gateLevel = 'L3';
    creditRating = 'A';
    sllDiscountBpsRange = [25, 35];
    recommendedSllDiscountBps = 30;
    pledgeRatioPctRange = [62, 70];
    recommendedPledgeRatioPct = 65;
    riskSummary = '台账完整且具备核算复算摘要（L3），建议给予标准档 SLL 利率优惠与常规配额质押率';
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
    dataSource = 'offline-fallback';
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

module.exports = {
  computeOracleRating,
  evaluateEnterpriseOracle,
};
