/**
 * factorPacks.js —— V3.7 可插拔 Factor Pack 因子包导入与版本隔离引擎（HP-V3.7-BE）
 * ==================================================================================
 * 核心原则：
 *   1. 内置 3 个只读官方基准因子包（MEE-2024-GRID-0.5703 永久冻结、MEE-2025-47-GRID-0.5306 默认激活、
 *      EU-CBAM-2023-1773-DEFAULTS 参考基准）；
 *   2. 支持导入自定义 JSON / CSV 因子包（兼容 CLCD / CPCD / Ecoinvent 导出表），强校验必填项并返回 rowErrors；
 *   3. 每个因子包经国密 SM3 计算不可篡改 factorPackHash；
 *   4. 激活新因子包仅对新建核算批次生效，历史存量批次永久冻结（legacyBatchesFrozen: true）。
 *
 * @module services/factorPacks
 */
'use strict';

const crypto = require('crypto');
const db = require('../db');
const cu = require('../blockchain/crypto-utils');
const gm = require('../blockchain/gm-crypto');
const M = require('./methodology');
const CBAM = require('./cbam');

function tryLoadEdgeAttestation() {
  try {
    return require('../blockchain/edge-attestation');
  } catch (e) {
    return null;
  }
}

function computePackHash(packData) {
  const ea = tryLoadEdgeAttestation();
  if (ea && typeof ea.computeFactorPackHash === 'function') {
    const h = ea.computeFactorPackHash(packData);
    if (typeof h === 'string' && h.length >= 64) return h;
    if (h && typeof h.hash === 'string') return h.hash;
  }
  const canonical = cu.stableStringify({
    packId: packData.packId,
    version: packData.version,
    sourceDoc: packData.sourceDoc,
    factors: (packData.factors || []).map((f) => ({
      code: f.code,
      name: f.name,
      unit: f.unit,
      efValue: Number(f.efValue),
      sourceCitation: f.sourceCitation,
    })),
  });
  if (gm.available) return gm.sm3(canonical);
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function makeErr(message, status = 400, extra = {}) {
  const e = new Error(message);
  e.status = status;
  Object.assign(e, extra);
  return e;
}

/* ---------------- 内置 3 个只读官方基准因子包 ---------------- */

function buildBuiltinPacks() {
  const legacyFactors = [
    {
      code: 'POWER_NATIONAL',
      name: '全国电网平均排放因子（2022）',
      unit: 'MWh',
      efValue: 0.5703,
      scope: 2,
      sourceCitation: '环办气候函〔2023〕43号（2022 年度全国电网平均排放因子）',
    },
    ...Object.entries(M.REGION_GRID_FACTOR).map(([reg, info]) => ({
      code: `POWER_${reg}`,
      name: `${reg}区域电网排放因子`,
      unit: 'MWh',
      efValue: info.ef,
      scope: 2,
      sourceCitation: `生态环境部 2024 年第 33 号公告（覆盖 ${info.region}）`,
    })),
  ];

  const mee47Factors = [
    {
      code: 'POWER_NATIONAL',
      name: '全国电力平均二氧化碳排放因子（2023）',
      unit: 'MWh',
      efValue: 0.5306,
      scope: 2,
      sourceCitation: '生态环境部 2025 年第 47 号公告（MEE 2025-47）',
    },
    {
      code: 'COAL',
      name: '原煤（三要素复算）',
      unit: 't',
      efValue: Number(M.computeEf(M.FUEL_FACTORS.COAL.ncv, M.FUEL_FACTORS.COAL.cc, M.FUEL_FACTORS.COAL.of).toFixed(6)),
      scope: 1,
      sourceCitation: M.FUEL_FACTORS.COAL.src,
    },
    {
      code: 'GAS',
      name: '天然气（三要素复算）',
      unit: '万m³',
      efValue: Number(M.computeEf(M.FUEL_FACTORS.GAS.ncv, M.FUEL_FACTORS.GAS.cc, M.FUEL_FACTORS.GAS.of).toFixed(6)),
      scope: 1,
      sourceCitation: M.FUEL_FACTORS.GAS.src,
    },
    {
      code: 'DIESEL',
      name: '柴油（三要素复算）',
      unit: 't',
      efValue: Number(M.computeEf(M.FUEL_FACTORS.DIESEL.ncv, M.FUEL_FACTORS.DIESEL.cc, M.FUEL_FACTORS.DIESEL.of).toFixed(6)),
      scope: 1,
      sourceCitation: M.FUEL_FACTORS.DIESEL.src,
    },
  ];

  const cbamFactors = (CBAM.CBAM_CN_CODES || []).map((c) => ({
    code: `CN_${c.cnCode}`,
    name: `${c.nameCn} (CN ${c.cnCode})`,
    unit: c.unit,
    efValue: Number((c.defaultDirectSee + (c.indirectIncludedInCbam ? c.defaultIndirectSee : 0)).toFixed(4)),
    scope: c.scopeRule === 'SCOPE_1_ONLY' ? 1 : 2,
    sourceCitation: c.source,
  }));

  const rawPacks = [
    {
      packId: 'MEE-2024-GRID-0.5703',
      name: '国家电网历史存量冻结因子包（0.5703）',
      version: 'v2026.1',
      sourceDoc: '环办气候函〔2023〕43号 / 生态环境部 2024 年第 33 号公告',
      effectiveFrom: '2024-04-12',
      status: 'frozen_legacy',
      builtin: true,
      immutable: true,
      factors: legacyFactors,
    },
    {
      packId: 'MEE-2025-47-GRID-0.5306',
      name: '生态环境部 2025-47 官方最新电网因子包（0.5306）',
      version: 'v2026.2-MEE47',
      sourceDoc: '生态环境部 2025 年第 47 号公告（MEE 2025-47）',
      effectiveFrom: '2025-12-01',
      status: 'active',
      builtin: true,
      immutable: false,
      factors: mee47Factors,
    },
    {
      packId: 'EU-CBAM-2023-1773-DEFAULTS',
      name: '欧盟 CBAM 六大行业官方默认值因子包',
      version: 'EU-2023-1773-v3.6',
      sourceDoc: 'Implementing Regulation (EU) 2023/1773 & EU JRC Technical Report',
      effectiveFrom: '2026-01-01',
      status: 'reference',
      builtin: true,
      immutable: false,
      factors: cbamFactors,
    },
  ];

  return rawPacks.map((p) => ({
    ...p,
    factorCount: p.factors.length,
    factorPackHash: computePackHash(p),
  }));
}

const BUILTIN_PACKS = buildBuiltinPacks();
const customPacks = new Map(); // packId -> packObj
let activePackId = 'MEE-2025-47-GRID-0.5306';
let schemaReady = false;

async function ensureSchema() {
  if (schemaReady) return true;
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS custom_factor_pack (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        pack_id VARCHAR(80) NOT NULL UNIQUE,
        name VARCHAR(160) NOT NULL,
        version VARCHAR(64) NOT NULL,
        source_doc VARCHAR(240) NOT NULL,
        effective_from VARCHAR(32) NULL,
        status VARCHAR(24) NOT NULL DEFAULT 'imported',
        factor_count INT NOT NULL DEFAULT 0,
        factor_pack_hash VARCHAR(64) NOT NULL,
        factors_json LONGTEXT NOT NULL,
        created_by VARCHAR(64) NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);
    schemaReady = true;
    return true;
  } catch (e) {
    return false;
  }
}

function parseFactorsFromCsv(csvText) {
  const lines = String(csvText || '').replace(/^\uFEFF/, '').split(/\r?\n/).filter((l) => l.trim() !== '');
  if (lines.length < 2) return [];
  const splitLine = (line) => {
    const out = [];
    let cur = '';
    let inQ = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        if (inQ && line[i + 1] === '"') { cur += '"'; i++; }
        else inQ = !inQ;
      } else if (ch === ',' && !inQ) {
        out.push(cur.trim());
        cur = '';
      } else cur += ch;
    }
    out.push(cur.trim());
    return out;
  };
  const headers = splitLine(lines[0]).map((h) => h.toLowerCase());
  const idxOf = (re) => headers.findIndex((h) => re.test(h));
  const iCode = idxOf(/code|编码|代码/);
  const iName = idxOf(/name|名称|因子名/);
  const iUnit = idxOf(/unit|单位/);
  const iEf = idxOf(/efvalue|ef_value|ef|因子值|排放因子/);
  const iSrc = idxOf(/sourcecitation|source_citation|source|出处|文献|依据/);
  const iScope = idxOf(/scope|范围/);

  const factors = [];
  for (let r = 1; r < lines.length; r++) {
    const cols = splitLine(lines[r]);
    if (!cols.some(Boolean)) continue;
    factors.push({
      _row: r + 1,
      code: iCode >= 0 ? cols[iCode] : cols[0],
      name: iName >= 0 ? cols[iName] : cols[1],
      unit: iUnit >= 0 ? cols[iUnit] : cols[2],
      efValue: iEf >= 0 ? cols[iEf] : cols[3],
      sourceCitation: iSrc >= 0 ? cols[iSrc] : cols[4],
      scope: iScope >= 0 && cols[iScope] ? Number(cols[iScope]) : 1,
    });
  }
  return factors;
}

/**
 * 列出所有内置 + 已导入自定义因子包。
 */
async function listFactorPacks() {
  if (await ensureSchema()) {
    try {
      const rows = await db.query('SELECT * FROM custom_factor_pack ORDER BY id DESC LIMIT 100');
      for (const r of (rows || [])) {
        if (!customPacks.has(r.pack_id)) {
          let factors = [];
          try { factors = JSON.parse(r.factors_json || '[]'); } catch (e) { factors = []; }
          customPacks.set(r.pack_id, {
            packId: r.pack_id,
            name: r.name,
            version: r.version,
            sourceDoc: r.source_doc,
            effectiveFrom: r.effective_from,
            status: r.status,
            builtin: false,
            immutable: false,
            factorCount: Number(r.factor_count || factors.length),
            factorPackHash: r.factor_pack_hash,
            factors,
            createdBy: r.created_by,
            createdAt: r.created_at ? new Date(r.created_at).toISOString() : null,
          });
        }
      }
    } catch (e) { /* offline fallback */ }
  }

  const all = [...BUILTIN_PACKS, ...customPacks.values()].map((p) => {
    let status = p.status;
    if (p.packId === 'MEE-2024-GRID-0.5703') {
      status = 'frozen_legacy';
    } else if (p.packId === activePackId) {
      status = 'active';
    } else if (status === 'active') {
      status = p.builtin ? 'reference' : 'imported';
    }
    return {
      packId: p.packId,
      name: p.name,
      version: p.version,
      sourceDoc: p.sourceDoc,
      effectiveFrom: p.effectiveFrom,
      status,
      builtin: !!p.builtin,
      immutable: !!p.immutable,
      factorCount: p.factorCount,
      factorPackHash: p.factorPackHash,
      factors: p.factors,
    };
  });

  return {
    activePackId,
    frozenLegacyPackId: 'MEE-2024-GRID-0.5703',
    legacyBatchesFrozen: true,
    total: all.length,
    items: all,
  };
}

/**
 * 导入自定义 JSON 或 CSV 因子包（兼容 CLCD / CPCD / Ecoinvent 导出表）。
 */
async function importFactorPack(p = {}, opts = {}) {
  const packId = String(p.packId || '').trim().slice(0, 80);
  const version = String(p.version || '').trim().slice(0, 64);
  const sourceDoc = String(p.sourceDoc || '').trim().slice(0, 240);
  const name = String(p.name || packId || '自定义因子包').trim().slice(0, 160);
  const effectiveFrom = String(p.effectiveFrom || new Date().toISOString().slice(0, 10)).trim().slice(0, 32);

  if (!packId || !/^[A-Za-z0-9._-]{3,80}$/.test(packId)) {
    throw makeErr('packId 必填且须为 3~80 位字母/数字/._- 组合', 400);
  }
  if (BUILTIN_PACKS.some((b) => b.packId === packId)) {
    throw makeErr(`因子包 ${packId} 为系统内置只读基准包（含历史冻结包），禁止覆盖`, 409);
  }
  if (!version) throw makeErr('version（版本号）必填', 400);
  if (!sourceDoc) throw makeErr('sourceDoc（因子出处文献/数据库声明）必填', 400);

  let rawFactors = Array.isArray(p.factors) ? p.factors : null;
  if (!rawFactors && typeof p.csvText === 'string' && p.csvText.trim()) {
    rawFactors = parseFactorsFromCsv(p.csvText);
  }
  if (!Array.isArray(rawFactors) || rawFactors.length === 0) {
    throw makeErr('factors[] 不能为空（支持传入 JSON factors 数组或 csvText）', 400);
  }
  if (rawFactors.length > 500) {
    throw makeErr('单个因子包最多包含 500 条排放因子', 400);
  }

  const rowErrors = [];
  const normalized = [];
  const seenCodes = new Set();

  for (let i = 0; i < rawFactors.length; i++) {
    const f = rawFactors[i] || {};
    const rowNo = f._row || (i + 1);
    const code = String(f.code || '').trim().toUpperCase().slice(0, 60);
    const fName = String(f.name || '').trim().slice(0, 120);
    const unit = String(f.unit || '').trim().slice(0, 32);
    const efValue = Number(f.efValue);
    const sourceCitation = String(f.sourceCitation || '').trim().slice(0, 240);

    let rowOk = true;
    if (!code) { rowErrors.push({ row: rowNo, field: 'code', reason: '因子编码 code 必填' }); rowOk = false; }
    else if (seenCodes.has(code)) { rowErrors.push({ row: rowNo, field: 'code', reason: `因子编码 ${code} 重复` }); rowOk = false; }
    if (!fName) { rowErrors.push({ row: rowNo, field: 'name', reason: '因子名称 name 必填' }); rowOk = false; }
    if (!unit) { rowErrors.push({ row: rowNo, field: 'unit', reason: '计量单位 unit 必填' }); rowOk = false; }
    if (!Number.isFinite(efValue) || efValue <= 0) {
      rowErrors.push({ row: rowNo, field: 'efValue', reason: `排放因子数值 efValue 必须大于 0（当前：${f.efValue}）` });
      rowOk = false;
    }
    if (!sourceCitation) { rowErrors.push({ row: rowNo, field: 'sourceCitation', reason: '因子出处 sourceCitation 必填' }); rowOk = false; }

    if (rowOk) {
      seenCodes.add(code);
      normalized.push({
        code,
        name: fName,
        unit,
        efValue: Number(efValue.toFixed(6)),
        scope: Number(f.scope) === 2 ? 2 : 1,
        sourceCitation,
      });
    }
  }

  if (rowErrors.length > 0) {
    throw makeErr(`因子包校验失败，共发现 ${rowErrors.length} 处字段错误`, 400, { rowErrors });
  }

  const packObj = {
    packId,
    name,
    version,
    sourceDoc,
    effectiveFrom,
    status: 'imported',
    builtin: false,
    immutable: false,
    factorCount: normalized.length,
    factors: normalized,
    createdBy: String(opts.operator || 'enterprise').slice(0, 64),
    createdAt: new Date().toISOString(),
  };
  packObj.factorPackHash = computePackHash(packObj);

  customPacks.set(packId, packObj);
  if (await ensureSchema()) {
    try {
      await db.query(
        `INSERT INTO custom_factor_pack
          (pack_id, name, version, source_doc, effective_from, status, factor_count, factor_pack_hash, factors_json, created_by)
         VALUES (?,?,?,?,?,'imported',?,?,?,?)
         ON DUPLICATE KEY UPDATE
           name=VALUES(name), version=VALUES(version), source_doc=VALUES(source_doc),
           effective_from=VALUES(effective_from), factor_count=VALUES(factor_count),
           factor_pack_hash=VALUES(factor_pack_hash), factors_json=VALUES(factors_json)`,
        [packId, name, version, sourceDoc, effectiveFrom, normalized.length,
          packObj.factorPackHash, JSON.stringify(normalized), packObj.createdBy]
      );
    } catch (e) { /* memory fallback */ }
  }

  return packObj;
}

/**
 * 激活指定因子包作为新建核算批次默认包（历史批次永久冻结零回归）。
 */
async function activateFactorPack(rawPackId) {
  const packId = String(rawPackId || '').trim();
  const listRes = await listFactorPacks();
  const target = listRes.items.find((x) => x.packId === packId);
  if (!target) throw makeErr(`因子包 ${packId} 不存在`, 404);
  if (packId === 'MEE-2024-GRID-0.5703') {
    throw makeErr('MEE-2024-GRID-0.5703 为历史存量冻结包（frozen_legacy），仅用于历史批次复算，不可设为新批次默认激活包', 409);
  }

  activePackId = packId;
  if (await ensureSchema()) {
    try {
      await db.query("UPDATE custom_factor_pack SET status = 'imported' WHERE status = 'active'");
      if (!target.builtin) {
        await db.query("UPDATE custom_factor_pack SET status = 'active' WHERE pack_id = ?", [packId]);
      }
    } catch (e) { /* ignore */ }
  }

  return {
    activatedPackId: packId,
    name: target.name,
    version: target.version,
    factorPackHash: target.factorPackHash,
    status: 'active',
    legacyBatchesFrozen: true,
    frozenLegacyPackId: 'MEE-2024-GRID-0.5703',
    note: '新核算批次将默认引用该激活因子包；所有历史已存证批次永久锁定原因子版本，零回归。',
  };
}

module.exports = {
  BUILTIN_PACKS,
  computePackHash,
  listFactorPacks,
  importFactorPack,
  activateFactorPack,
};
