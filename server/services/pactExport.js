/**
 * pactExport.js —— WBCSD PACT Pathfinder v2.1.0 国际标准 ProductFootprint 导出（HP-V3.6-BE）
 * ==================================================================================
 * 安全红线（绝对零明文泄露）：
 *   · 严格白名单字段映射，严禁读取或透出任何原始活动数据、工艺配方单耗明文或盲化因子；
 *   · pCfExcludingBiogenic 仅填公开合规上限阈值（thresholdIntensity），并在边界说明与
 *     extensions.hanhaiZkDpp 中显式声明零知识证明状态（witnessMode: 'ZERO_KNOWLEDGE_PROOF_ONLY'）。
 *
 * @module services/pactExport
 */
'use strict';

const crypto = require('crypto');

function deterministicUuid(seed) {
  const hex = crypto.createHash('sha256').update(`hanhai-pact-v2.1:${seed}`).digest('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    '4' + hex.slice(13, 16),
    '8' + hex.slice(17, 20),
    hex.slice(20, 32),
  ].join('-');
}

function mapCnToCpc(cnCode) {
  const c = String(cnCode || '').replace(/\D/g, '');
  if (c.startsWith('72') || c.startsWith('73')) return '412';     // Iron and steel products
  if (c.startsWith('76')) return '4153';                          // Aluminium and aluminium alloys
  if (c.startsWith('2523')) return '3744';                        // Portland cement, aluminous cement
  if (c.startsWith('2808') || c.startsWith('2814') || c.startsWith('3102') || c.startsWith('3105')) return '346'; // Fertilizers
  if (c.startsWith('2716')) return '17100';                       // Electrical energy
  if (c.startsWith('2804')) return '34210';                       // Hydrogen
  return '499';                                                   // General industrial goods
}

function parseReferencePeriod(periodStr) {
  const s = String(periodStr || '').trim();
  const ym = s.match(/^(20\d{2})[-/](0?[1-9]|1[0-2])$/);
  if (ym) {
    const y = Number(ym[1]);
    const m = Number(ym[2]);
    const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const mm = String(m).padStart(2, '0');
    return {
      start: `${y}-${mm}-01T00:00:00Z`,
      end: `${y}-${mm}-${String(lastDay).padStart(2, '0')}T23:59:59Z`,
    };
  }
  const yq = s.match(/^(20\d{2})\s*-?\s*Q([1-4])$/i);
  if (yq) {
    const y = Number(yq[1]);
    const q = Number(yq[2]);
    const sm = String((q - 1) * 3 + 1).padStart(2, '0');
    const em = q * 3;
    const lastDay = new Date(Date.UTC(y, em, 0)).getUTCDate();
    return {
      start: `${y}-${sm}-01T00:00:00Z`,
      end: `${y}-${String(em).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}T23:59:59Z`,
    };
  }
  const yr = s.match(/(20\d{2})/);
  const y = yr ? Number(yr[1]) : new Date().getUTCFullYear();
  return {
    start: `${y}-01-01T00:00:00Z`,
    end: `${y}-12-31T23:59:59Z`,
  };
}

/**
 * 将 ZK-DPP 公开核验视图转换为 WBCSD PACT Pathfinder v2.1.0 标准 ProductFootprint JSON。
 *
 * @param {object} dppView ZK.verifyDppPassport() 返回的公开核验对象
 * @param {object} [opts] { baseUrl }
 * @returns {object} WBCSD PACT v2.1.0 ProductFootprint
 */
function toPactPathfinderV2(dppView, opts = {}) {
  if (!dppView || typeof dppView !== 'object') {
    throw new Error('dppView 不能为空');
  }

  const dppId = String(dppView.dppId || dppView.id || 'DPP-UNKNOWN').trim();
  const cnCode = String(dppView.cnCode || '').replace(/\D/g, '') || '0000';
  const productName = String(dppView.productName || 'Industrial Product').trim();
  const batchNo = String(dppView.batchNo || dppId).trim();
  const companyName = String(dppView.entName || 'HANHAI Verified Manufacturer').trim();
  const entId = dppView.entId ? Number(dppView.entId) : null;
  const created = dppView.createdAt
    ? new Date(dppView.createdAt).toISOString()
    : (dppView.verifiedAt ? new Date(dppView.verifiedAt).toISOString() : new Date().toISOString());

  const isElectricity = cnCode.startsWith('2716');
  const declaredUnit = isElectricity ? 'kilowatt hour' : 'kilogram';
  /* 单位换算：1 tCO2e/t === 1.0000 kgCO2e/kg；1 tCO2e/MWh === 1.0000 kgCO2e/kWh。
   * ⚠ 安全红线：仅使用公开合规上限阈值 thresholdIntensity，绝不读取或暴露明文单耗或盲化因子！ */
  const thresholdVal = Number(dppView.thresholdIntensity);
  const pcfBoundStr = Number.isFinite(thresholdVal) && thresholdVal >= 0
    ? thresholdVal.toFixed(4)
    : '0.0000';

  const { start, end } = parseReferencePeriod(dppView.period);
  const baseUrl = String(opts.baseUrl || '').replace(/\/+$/, '');
  const verificationPath = `/#/zk/dpp/en/${encodeURIComponent(dppId)}`;
  const verificationUrl = baseUrl ? `${baseUrl}${verificationPath}` : verificationPath;

  const txHash = (dppView.chain && (dppView.chain.txId || dppView.chain.txHash))
    ? String(dppView.chain.txId || dppView.chain.txHash)
    : null;
  const blockIndex = (dppView.chain && dppView.chain.blockIndex !== undefined && dppView.chain.blockIndex !== null)
    ? Number(dppView.chain.blockIndex)
    : null;

  return {
    id: deterministicUuid(dppId),
    specVersion: '2.1.0',
    version: 1,
    created,
    status: 'Active',
    companyName,
    companyIds: [
      entId ? `urn:hanhai:enterprise:${entId}` : `urn:hanhai:issuer:${deterministicUuid(companyName)}`,
    ],
    productDescription: `${productName} (CN ${cnCode}, Batch ${batchNo}) — Zero-Knowledge Verified Carbon Footprint Passport`,
    productIds: [
      `urn:eu:cn:${cnCode}`,
      `urn:hanhai:dpp:${dppId}`,
    ],
    productCategoryCpc: mapCnToCpc(cnCode),
    productNameCompany: productName,
    comment: 'Generated by HANHAI CarbonChain Hub. Raw activity data, process recipe, and blinding factors are cryptographically hidden via SM2 Pedersen + Bulletproofs v2 IPA (SM3).',
    pcf: {
      declaredUnit,
      unitaryProductAmount: '1',
      pCfExcludingBiogenic: pcfBoundStr,
      geographyCountry: 'CN',
      referencePeriodStart: start,
      referencePeriodEnd: end,
      crossSectoralStandardsUsed: [
        'ISO Standard 14067',
        'GHG Protocol Product standard',
      ],
      boundaryProcessesDescription: 'Cradle-to-gate embedded emissions verified via Zero-Knowledge Range Proof (SM2/SM3/Bulletproofs v2). pCfExcludingBiogenic reports the cryptographically verified upper-bound compliance threshold; actual unit consumption and blinding factors are never disclosed.',
    },
    extensions: [
      {
        specVersion: '2.0.0',
        dataSchema: 'https://hanhai.carbonchain.hub/schemas/pact-extension-zkdpp-v1.json',
        documentation: 'https://hanhai.carbonchain.hub/docs/zk-dpp-pact-extension',
        data: {
          hanhaiZkDpp: {
            dppId,
            cnCode,
            batchNo,
            period: dppView.period ? String(dppView.period) : null,
            thresholdCompliant: Boolean(dppView.thresholdOk),
            proofValid: dppView.proofValid !== undefined ? Boolean(dppView.proofValid) : Boolean(dppView.ok),
            commitmentHex: String(dppView.commitment || dppView.commitmentHex || ''),
            txHash,
            blockIndex,
            chainAnchored: Boolean(dppView.chainAnchored),
            witnessMode: 'ZERO_KNOWLEDGE_PROOF_ONLY',
            verificationUrl,
          },
        },
      },
    ],
  };
}

module.exports = {
  toPactPathfinderV2,
  mapCnToCpc,
  parseReferencePeriod,
};
