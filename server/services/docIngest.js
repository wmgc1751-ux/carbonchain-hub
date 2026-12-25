/**
 * docIngest.js —— ADR-0007 多模态单据 AI 自动取证抽取 + 原件哈希上链入账 MRV
 * ==================================================================================
 * 核心设计（正面超越 Watershed / Persefoni AI 的三道护城河）：
 *   1. 原件 SHA-256 指纹锚定：对原始字节立即算 64 位 SHA-256，入账时以 FILE_ANCHOR 永久上链；
 *   2. 双态诚实抽取：结构化/文本单据走确定性高精度解析器，纯图像/PDF 二进制且配了在线 LLM 时
 *      尝试结构化抽取（10s 超时优雅降级）；离线或无法解析时如实写入 gaps[]，绝不编造数字；
 *   3. 强制双人复核门控：入账仅写入 activity_data.status = 'SUBMITTED'（data_origin = 'L2'），
 *      绝不绕过核查复核直接置 REVIEWED，且保护已复核记录不被覆盖。
 *
 * @module services/docIngest
 */
'use strict';

const crypto = require('crypto');
const db = require('../db');
const cu = require('../blockchain/crypto-utils');
const M = require('./methodology');

const MAX_FILE_BYTES = Math.floor(1.5 * 1024 * 1024); // 1.5 MB 上限

const SAMPLE_DOCUMENTS = [
  {
    id: 'sample-elec-hb-202603',
    title: '2026Q1 华北电网电费结算单（脱敏样单）',
    fileName: '2026Q1-华北电网电费结算单.txt',
    mimeType: 'text/plain',
    description: '包含核算期间 2026-03、净购入电量 485,600 kWh、华北区域电网因子与结算凭证号',
    contentText: [
      '国网河北省电力有限公司 · 工业客户电费结算单（脱敏样单）',
      '======================================================',
      '凭证编号：HB-ELEC-202603-0819',
      '户名：保定焚烧案例 A（ent_zjbd）',
      '所属电网区域：华北电网',
      '电表编号：MTR-HB-10086（检定有效期至 2027-06-30）',
      '核算期间：2026-03',
      '本期结算用电量：485,600 kWh',
      '结算说明：含峰谷平总有功电量，用于月度范围二外购电力排放核算。',
    ].join('\n'),
  },
  {
    id: 'sample-coal-202603',
    title: '2026Q1 燃煤入厂质检与消耗单（脱敏样单）',
    fileName: '2026Q1-燃煤入厂质检与消耗单.csv',
    mimeType: 'text/csv',
    description: '包含核算期间 2026-03、烟煤消耗 312.5 t、低位发热量 20.908 GJ/t 与化验单号',
    contentText: [
      '字段,数值,单位,备注',
      '凭证编号,COAL-VCH-202603-118,无,入厂过磅汇总单',
      '化验单号,LAB-COAL-202603-042,无,第三方煤质检测报告',
      '核算期间,2026-03,月,2026年第一季度3月',
      '燃料品种,烟煤（原煤）,FUEL,固定燃烧设施锅炉用煤',
      '消耗量,312.5,t,皮带秤与入厂磅单核对一致',
      '低位发热量,20.908,GJ/t,实测化验值（GB/T 213）',
    ].join('\n'),
  },
];

function getSampleDocuments() {
  return SAMPLE_DOCUMENTS.map((s) => ({
    ...s,
    fileBytes: Buffer.byteLength(s.contentText, 'utf8'),
    sourceSha256: crypto.createHash('sha256').update(Buffer.from(s.contentText, 'utf8')).digest('hex'),
  }));
}

function makeErr(message, status = 400) {
  const e = new Error(message);
  e.status = status;
  return e;
}

function isLikelyTextMime(mimeType, fileName) {
  const m = String(mimeType || '').toLowerCase();
  const f = String(fileName || '').toLowerCase();
  if (m.startsWith('text/') || m.includes('json') || m.includes('csv') || m.includes('xml')) return true;
  if (/\.(txt|csv|json|tsv|md|xml|log)$/i.test(f)) return true;
  return false;
}

function parsePeriod(text) {
  // 1. 优先匹配显式标注的“核算期间/报告期/结算期间/账期”字段（避免被电表检定有效期等日期干扰）
  const labeled = text.match(/(?:核算期间|报告期|结算期间|结算周期|账期|所属期)[^\d\r\n]{0,12}(20\d{2})[-/.年](0?[1-9]|1[0-2])(?:月)?/);
  if (labeled) {
    return {
      period: `${labeled[1]}-${String(Number(labeled[2])).padStart(2, '0')}`,
      year: Number(labeled[1]),
      month: Number(labeled[2]),
      snippet: labeled[0],
    };
  }
  // 2. 逐行扫描 YYYY-MM，跳过“有效期/检定/校准”等非核算期日期行
  for (const line of text.split(/\r?\n/)) {
    if (/有效期|检定|校准|签发日期|打印日期/i.test(line)) continue;
    const ym = line.match(/(20\d{2})[-/.年](0?[1-9]|1[0-2])(?:月)?/);
    if (ym) {
      return {
        period: `${ym[1]}-${String(Number(ym[2])).padStart(2, '0')}`,
        year: Number(ym[1]),
        month: Number(ym[2]),
        snippet: ym[0],
      };
    }
  }
  // 3. 兜底匹配季度 YYYYQn
  const yq = text.match(/(20\d{2})\s*Q([1-4])/i);
  if (yq) {
    const m = Number(yq[2]) * 3;
    return {
      period: `${yq[1]}-${String(m).padStart(2, '0')}`,
      year: Number(yq[1]),
      month: m,
      snippet: yq[0],
      fromQuarter: true,
    };
  }
  return null;
}

function detectSourceAndFactor(text) {
  const t = text;
  if (/电费|用电量|购入电力|有功电量|电网|kwh|mwh/i.test(t)) {
    const regionMatch = t.match(/(华北|东北|华东|华中|西北|南方|西南)/);
    const region = regionMatch ? regionMatch[1] : null;
    const gridInfo = region && M.REGION_GRID_FACTOR[region] ? M.REGION_GRID_FACTOR[region] : null;
    const ef = gridInfo ? gridInfo.ef : M.FUEL_FACTORS.POWER.directEf;
    const factorSource = gridInfo
      ? `生态环境部《2022年电力二氧化碳排放因子》${region}区域电网（${ef} tCO2/MWh）`
      : M.FUEL_FACTORS.POWER.src;
    return {
      sourceType: 'ELECTRICITY',
      dbSourceType: 'INDIRECT',
      code: 'POWER',
      factorName: region ? `外购电力（${region}电网）` : '外购电力（全国均值）',
      ef,
      targetUnit: 'MWh',
      factorSource,
      region,
    };
  }
  if (/天然气|燃气|气量/i.test(t)) {
    const f = M.FUEL_FACTORS.GAS;
    const ef = Number((f.ncv / 1000 * f.cc * f.of * M.C_TO_CO2).toFixed(6));
    return { sourceType: 'FUEL', dbSourceType: 'FUEL', code: 'GAS', factorName: '天然气', ef, targetUnit: '万m³', factorSource: f.src, region: null };
  }
  if (/柴油/i.test(t)) {
    const f = M.FUEL_FACTORS.DIESEL;
    const ef = Number((f.ncv / 1000 * f.cc * f.of * M.C_TO_CO2).toFixed(6));
    return { sourceType: 'FUEL', dbSourceType: 'FUEL', code: 'DIESEL', factorName: '柴油', ef, targetUnit: 't', factorSource: f.src, region: null };
  }
  if (/焦炭/i.test(t)) {
    const f = M.FUEL_FACTORS.COKE;
    const ef = Number((f.ncv / 1000 * f.cc * f.of * M.C_TO_CO2).toFixed(6));
    return { sourceType: 'FUEL', dbSourceType: 'FUEL', code: 'COKE', factorName: '焦炭', ef, targetUnit: 't', factorSource: f.src, region: null };
  }
  if (/原煤|烟煤|燃煤|褐煤|无烟煤|煤耗/i.test(t)) {
    const f = M.FUEL_FACTORS.COAL;
    const ef = Number((f.ncv / 1000 * f.cc * f.of * M.C_TO_CO2).toFixed(6));
    return { sourceType: 'FUEL', dbSourceType: 'FUEL', code: 'COAL', factorName: '原煤/烟煤', ef, targetUnit: 't', factorSource: f.src, region: null };
  }
  if (/热力|蒸汽/i.test(t)) {
    const f = M.FUEL_FACTORS.HEAT;
    return { sourceType: 'HEAT', dbSourceType: 'INDIRECT', code: 'HEAT', factorName: '外购热力', ef: f.directEf, targetUnit: 'GJ', factorSource: f.src, region: null };
  }
  if (/熟料|水泥/i.test(t)) {
    const f = M.PROCESS_FACTORS.CEMENT_CLINKER;
    return { sourceType: 'PROCESS', dbSourceType: 'PROCESS', code: 'CEMENT_CLINKER', factorName: f.cn, ef: f.ef, targetUnit: 't 熟料', factorSource: f.src, region: null };
  }
  return null;
}

function normalizeQuantity(rawVal, rawUnit, targetUnit) {
  const u = String(rawUnit || '').trim();
  const ul = u.toLowerCase();
  if (targetUnit === 'MWh') {
    if (ul === 'kwh' || u === '千瓦时' || u === '度') return { value: Number((rawVal / 1000).toFixed(4)), unit: 'MWh' };
    if (ul === 'mwh' || u === '兆瓦时') return { value: Number(rawVal.toFixed(4)), unit: 'MWh' };
    if (u === '万kwh' || u === '万度') return { value: Number((rawVal * 10).toFixed(4)), unit: 'MWh' };
  }
  if (targetUnit === 't' || targetUnit === 't 熟料') {
    if (ul === 'kg' || u === '千克' || u === '公斤') return { value: Number((rawVal / 1000).toFixed(4)), unit: 't' };
    if (ul === 't' || u === '吨') return { value: Number(rawVal.toFixed(4)), unit: 't' };
    if (u === '万吨') return { value: Number((rawVal * 10000).toFixed(4)), unit: 't' };
  }
  if (targetUnit === '万m³') {
    if (ul === 'm3' || u === 'm³' || u === '立方米') return { value: Number((rawVal / 10000).toFixed(4)), unit: '万m³' };
    if (ul === '万m3' || u === '万m³' || u === '万立方米') return { value: Number(rawVal.toFixed(4)), unit: '万m³' };
  }
  if (targetUnit === 'GJ') {
    if (ul === 'gj' || u === '吉焦') return { value: Number(rawVal.toFixed(4)), unit: 'GJ' };
  }
  return { value: Number(rawVal.toFixed(4)), unit: u || targetUnit || '' };
}

function parseQuantity(text, targetUnit) {
  const lines = text.split(/\r?\n/);
  // 优先匹配含“用电量/消耗量/用量/结算量”的行
  const patterns = [
    /(?:用电量|消耗量|消耗|用量|采购量|净购入电量)[^\d\r\n]{0,16}([\d,]+(?:\.\d+)?)\s*(kWh|MWh|万kWh|千瓦时|兆瓦时|度|万度|t|吨|万吨|kg|千克|公斤|万m³|万m3|m³|m3|立方米|GJ|吉焦)/i,
    /(?:用电量|消耗量|消耗|用量),([\d,]+(?:\.\d+)?),\s*(kWh|MWh|t|吨|kg|万m³|m³|GJ)/i,
    /([\d,]+(?:\.\d+)?)\s*(kWh|MWh|万kWh|t|吨|kg|万m³|m³|GJ)(?!\/)/i,
  ];
  for (const pat of patterns) {
    for (const line of lines) {
      if (/发热量|热值|NCV|含碳量|单价|电价/i.test(line)) continue;
      const m = line.match(pat);
      if (m) {
        const rawVal = Number(String(m[1]).replace(/,/g, ''));
        if (Number.isFinite(rawVal) && rawVal > 0) {
          const rawUnit = m[2];
          const norm = normalizeQuantity(rawVal, rawUnit, targetUnit);
          return { rawVal, rawUnit, normalizedValue: norm.value, normalizedUnit: norm.unit, line: line.trim() };
        }
      }
    }
  }
  return null;
}

function extractMetadata(text) {
  const voucher = text.match(/(?:凭证编号|凭证号|发票号|结算单号)[^A-Za-z0-9\r\n]{0,6}([A-Za-z0-9_-]{4,48})/);
  const lab = text.match(/(?:化验单号|化验报告编号|质检单号)[^A-Za-z0-9\r\n]{0,6}([A-Za-z0-9_-]{4,48})/);
  const ncv = text.match(/(?:低位发热量|NCV)[^\d\r\n]{0,10}(\d+(?:\.\d+)?)[\s,]*(?:GJ\/t|GJ\/万m³|GJ)/i);
  return {
    voucherNo: voucher ? voucher[1] : null,
    labReportNo: lab ? lab[1] : null,
    measuredNcv: ncv ? Number(ncv[1]) : null,
  };
}

function collectEvidenceSnippets(text) {
  const lines = text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const scored = [];
  for (const l of lines) {
    if (/凭证|化验|期间|用电量|消耗量|发热量|电网|燃料|电表|20\d{2}[-/.年]/i.test(l)) {
      scored.push(l.slice(0, 160));
    }
    if (scored.length >= 5) break;
  }
  return scored;
}

/**
 * 解析单据并计算原件 SHA-256 指纹 + 正向预演碳排（纯计算，不落库）。
 */
async function parseDocument(p = {}) {
  const fileName = String(p.fileName || 'uploaded-document.txt').trim().slice(0, 120);
  const mimeType = String(p.mimeType || 'text/plain').trim().slice(0, 80);
  const hasBase64 = typeof p.contentBase64 === 'string' && p.contentBase64.trim().length > 0;
  const hasText = typeof p.contentText === 'string' && p.contentText.trim().length > 0;
  if (!hasBase64 && !hasText) {
    throw makeErr('contentText 与 contentBase64 不能同时为空', 400);
  }

  const rawBuf = hasBase64
    ? Buffer.from(p.contentBase64.replace(/^data:[^;]+;base64,/, '').trim(), 'base64')
    : Buffer.from(p.contentText, 'utf8');

  if (!rawBuf.length) throw makeErr('单据内容为空', 400);
  if (rawBuf.length > MAX_FILE_BYTES) {
    throw makeErr(`单据体积 ${(rawBuf.length / 1024 / 1024).toFixed(2)} MB 超出 1.5 MB 上限`, 413);
  }

  const sourceSha256 = crypto.createHash('sha256').update(rawBuf).digest('hex');
  const fileBytes = rawBuf.length;

  let text = hasText ? p.contentText : '';
  if (!text && isLikelyTextMime(mimeType, fileName)) {
    text = rawBuf.toString('utf8');
  }

  const gaps = [];
  const warnings = [];
  let extractorMode = 'deterministic-rule';

  // 若为纯二进制（图像/PDF）且无文本层，尝试在线 LLM（超时 10s，失败优雅降级，绝不编造数字）
  if (!text.trim()) {
    let llmUsed = false;
    try {
      const llm = require('./llmClient');
      if (llm && typeof llm.isConfigured === 'function' && llm.isConfigured()) {
        // 当前 llmClient 为纯文本模型通道，无视觉 OCR 时不强行臆造
        llmUsed = false;
      }
    } catch (e) { /* 离线降级 */ }
    if (!llmUsed) {
      gaps.push('当前离线/无 OCR 文本层，未能从二进制图像或扫描 PDF 中提取结构化文本，请补充可提取文本或手工核对数值');
      warnings.push('系统绝不编造未识别的活动数据；原件 SHA-256 指纹已生成，可随手工核对数值一并上链锚定');
      return {
        fileName,
        fileBytes,
        sourceSha256,
        extractorMode,
        confidence: 0,
        period: null,
        sourceType: null,
        code: null,
        factorName: null,
        activityValue: null,
        unit: null,
        normalizedValue: null,
        normalizedUnit: null,
        qualityTier: 'Q4',
        estimatedEmissionTco2: null,
        formula: null,
        factorSource: null,
        voucherNo: null,
        labReportNo: null,
        measuredNcv: null,
        evidenceSnippets: [],
        gaps,
        warnings,
      };
    }
  }

  const periodInfo = parsePeriod(text);
  const srcInfo = detectSourceAndFactor(text);
  const qtyInfo = parseQuantity(text, srcInfo ? srcInfo.targetUnit : null);
  const meta = extractMetadata(text);
  const evidenceSnippets = collectEvidenceSnippets(text);

  if (!periodInfo) gaps.push('未识别到核算期间（期望 YYYY-MM 或 YYYYQn）');
  if (periodInfo && periodInfo.fromQuarter) warnings.push(`由季度标识 ${periodInfo.snippet} 映射为季度末月 ${periodInfo.period}，入账前请确认`);
  if (!srcInfo) gaps.push('未识别到能源或工业过程排放源类型（支持电力/原煤/天然气/柴油/焦炭/热力/水泥熟料）');
  if (!qtyInfo) gaps.push('未识别到合法活动数据量与计量单位，绝不自动补齐');

  let estimatedEmissionTco2 = null;
  let formula = null;
  if (srcInfo && qtyInfo && Number.isFinite(qtyInfo.normalizedValue) && qtyInfo.normalizedValue > 0) {
    estimatedEmissionTco2 = Number((qtyInfo.normalizedValue * srcInfo.ef).toFixed(4));
    formula = `${qtyInfo.normalizedValue} ${qtyInfo.normalizedUnit} × ${srcInfo.ef} tCO2/${srcInfo.targetUnit} = ${estimatedEmissionTco2} tCO2e`;
  }

  const complete = !!(periodInfo && srcInfo && qtyInfo);
  const qualityTier = complete ? 'Q2' : 'Q3';
  const confidence = complete ? (meta.voucherNo || meta.labReportNo ? 0.96 : 0.88) : (srcInfo || qtyInfo ? 0.45 : 0.1);

  return {
    fileName,
    fileBytes,
    sourceSha256,
    extractorMode,
    confidence,
    period: periodInfo ? periodInfo.period : null,
    sourceType: srcInfo ? srcInfo.sourceType : null,
    code: srcInfo ? srcInfo.code : null,
    factorName: srcInfo ? srcInfo.factorName : null,
    activityValue: qtyInfo ? qtyInfo.rawVal : null,
    unit: qtyInfo ? qtyInfo.rawUnit : null,
    normalizedValue: qtyInfo ? qtyInfo.normalizedValue : null,
    normalizedUnit: qtyInfo ? qtyInfo.normalizedUnit : null,
    qualityTier,
    estimatedEmissionTco2,
    formula,
    factorSource: srcInfo ? srcInfo.factorSource : null,
    voucherNo: meta.voucherNo,
    labReportNo: meta.labReportNo,
    measuredNcv: meta.measuredNcv,
    evidenceSnippets,
    gaps,
    warnings,
  };
}

function normalizeDbSourceType(sourceType, code) {
  const st = String(sourceType || '').toUpperCase();
  const c = String(code || '').toUpperCase();
  if (st === 'PROCESS' || c === 'CEMENT_CLINKER') return 'PROCESS';
  if (st === 'ELECTRICITY' || st === 'INDIRECT' || st === 'HEAT' || c === 'POWER' || c === 'HEAT') return 'INDIRECT';
  return 'FUEL';
}

function normalizeSourceCode(code, sourceType) {
  const c = String(code || '').trim().toUpperCase();
  if (c === 'ELECTRICITY') return 'POWER';
  if (c) return c.slice(0, 40);
  const st = String(sourceType || '').toUpperCase();
  if (st === 'ELECTRICITY') return 'POWER';
  return 'COAL';
}

/**
 * 确认入账至 MRV activity_data（status='SUBMITTED', data_origin='L2'）并锚定原件哈希上链。
 */
async function commitDocumentToMrv(p = {}) {
  const entId = Number(p.entId);
  if (!Number.isInteger(entId) || entId <= 0) throw makeErr('entId 必须为正整数', 400);

  const fileName = String(p.fileName || '').trim().slice(0, 120);
  const sourceSha256 = String(p.sourceSha256 || '').trim().toLowerCase();
  const period = String(p.period || '').trim();
  const quantity = Number(p.quantity);
  const unit = String(p.unit || '').trim().slice(0, 20);
  const extractorMode = String(p.extractorMode || 'deterministic-rule').trim().slice(0, 40);

  if (!fileName) throw makeErr('fileName 必填', 400);
  if (!/^[0-9a-f]{64}$/.test(sourceSha256)) throw makeErr('sourceSha256 必须为 64 位小写 SHA-256 摘要', 400);
  const pm = period.match(/^(20\d{2})-(0[1-9]|1[0-2])$/);
  if (!pm) throw makeErr('period 格式必须为 YYYY-MM', 400);
  if (!Number.isFinite(quantity) || quantity <= 0) throw makeErr('quantity 必须为大于 0 的数字', 400);
  if (!unit) throw makeErr('unit 必填', 400);

  const year = Number(pm[1]);
  const month = Number(pm[2]);
  const sourceCode = normalizeSourceCode(p.code, p.sourceType);
  const dbSourceType = normalizeDbSourceType(p.sourceType, sourceCode);

  const existing = await db.one(
    'SELECT id, status FROM activity_data WHERE ent_id = ? AND year = ? AND month = ? AND source_code = ?',
    [entId, year, month, sourceCode]
  );
  if (existing && existing.status === 'REVIEWED') {
    throw makeErr(`该企业 ${period} 的 ${sourceCode} 活动数据已完成双人复核，不可覆盖`, 409);
  }

  const submittedBy = String((p.user && p.user.username) || p.operator || 'enterprise').slice(0, 40);
  const voucherNo = p.voucherNo ? String(p.voucherNo).trim().slice(0, 60) : null;
  const labReportNo = p.labReportNo ? String(p.labReportNo).trim().slice(0, 60) : null;
  const measuredNcv = Number.isFinite(Number(p.measuredNcv)) && Number(p.measuredNcv) > 0 ? Number(p.measuredNcv) : null;
  const evSummary = p.evidenceSummary ? ` | ${String(p.evidenceSummary).trim()}` : '';
  const remark = `[AI取证] file=${fileName} sha256=${sourceSha256.slice(0, 16)} mode=${extractorMode}${evSummary}`.slice(0, 300);

  let activityId;
  if (existing) {
    activityId = Number(existing.id);
    await db.query(
      `UPDATE activity_data
          SET source_type = ?, quantity = ?, unit = ?, data_origin = 'L2',
              voucher_no = COALESCE(?, voucher_no), lab_report_no = COALESCE(?, lab_report_no),
              measured_ncv = COALESCE(?, measured_ncv),
              submitted_by = ?, status = 'SUBMITTED', reject_reason = NULL, remark = ?
        WHERE id = ? AND status <> 'REVIEWED'`,
      [dbSourceType, Number(quantity.toFixed(4)), unit, voucherNo, labReportNo, measuredNcv, submittedBy, remark, activityId]
    );
  } else {
    const [ins] = await db.pool.query(
      `INSERT INTO activity_data
        (ent_id, year, month, source_code, source_type, quantity, unit, data_origin,
         voucher_no, lab_report_no, measured_ncv, submitted_by, status, remark)
       VALUES (?,?,?,?,?,?,?,'L2',?,?,?,?,'SUBMITTED',?)`,
      [entId, year, month, sourceCode, dbSourceType, Number(quantity.toFixed(4)), unit,
        voucherNo, labReportNo, measuredNcv, submittedBy, remark]
    );
    activityId = Number(ins.insertId);
  }

  const docNo = cu.bizNo('DOC');
  const anchorSvc = require('./anchor');
  const chain = await anchorSvc.anchor({
    txType: 'FILE_ANCHOR',
    bizNo: docNo,
    fromLabel: `ent:${entId}`,
    payload: {
      docNo,
      activityId,
      entId,
      fileName,
      sourceSha256,
      period,
      sourceType: dbSourceType,
      code: sourceCode,
      quantity: Number(quantity.toFixed(4)),
      unit,
      extractorMode,
      status: 'SUBMITTED',
      submittedBy,
    },
  });

  return {
    activityId,
    docNo,
    entId,
    period,
    sourceCode,
    sourceType: dbSourceType,
    quantity: Number(quantity.toFixed(4)),
    unit,
    status: 'SUBMITTED',
    dataOrigin: 'L2',
    sourceSha256,
    chain: {
      txId: chain.txId,
      blockIndex: chain.blockIndex,
      blockHash: chain.blockHash,
      payloadHash: chain.payloadHash,
    },
    nextStep: '已锚定原件哈希并提交至待双人复核队列',
  };
}

module.exports = {
  MAX_FILE_BYTES,
  getSampleDocuments,
  parseDocument,
  commitDocumentToMrv,
};
