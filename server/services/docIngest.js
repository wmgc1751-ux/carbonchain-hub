/**
 * docIngest.js —— ADR-0007 / HP-V2-02 电子单据与多 Sheet 台账智能取证抽取 + 原件哈希上链入账 MRV
 * ==================================================================================
 * 核心设计（诚实口径 V2.0）：
 *   1. 原件 SHA-256 指纹锚定：对原始字节立即算 64 位 SHA-256，入账时以 FILE_ANCHOR 永久上链；
 *   2. 零重依赖多 Sheet `.xlsx` 原生解析：基于 Node 原生 `zlib` 解析 OOXML ZIP（上限 5 MB），
 *      读取 `xl/sharedStrings.xml` 与 `xl/worksheets/sheet*.xml`，支持多 Sheet 批量识别与碳排预演；
 *   3. 标准化合规 `ocrAdapter` 钩子：配置 `OCR_API_ENDPOINT` + `OCR_API_KEY`（或自定义适配器）即调用外部合规 OCR
 *      并返回左右对照确认结构；未配置时诚实返回 `ocrAvailable: false` 与人工确认引导，绝不编造数字；
 *   4. 双版本电网因子对齐：默认采用 `v2026.2-MEE47`（0.5306 tCO2/MWh），支持显式切换 `v2026.1`（0.5703）；
 *   5. 强制双人复核门控：入账仅写入 activity_data.status = 'SUBMITTED'（data_origin = 'L2'），
 *      绝不绕过核查复核直接置 REVIEWED，且保护已复核记录不被覆盖。
 *
 * @module services/docIngest
 */
'use strict';

const crypto = require('crypto');
const zlib = require('zlib');
const db = require('../db');
const cu = require('../blockchain/crypto-utils');
const M = require('./methodology');

const MAX_FILE_BYTES = 5 * 1024 * 1024; // 5 MB 上限（HP-V2-02 支持多 Sheet .xlsx 批量导入）
const MAX_ZIP_ENTRY_BYTES = 10 * 1024 * 1024;
const MAX_ZIP_TOTAL_BYTES = 20 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 64;

/** 可注入的外部合规 OCR 适配器（便于测试或企业私有化接入自定义 OCR 网关） */
let customOcrAdapter = null;

function setOcrAdapter(fn) {
  customOcrAdapter = typeof fn === 'function' ? fn : null;
}

function getOcrStatus() {
  const endpoint = String(process.env.OCR_API_ENDPOINT || '').trim();
  const apiKey = String(process.env.OCR_API_KEY || '').trim();
  const configured = !!(customOcrAdapter || (endpoint && apiKey));
  return {
    ocrAvailable: configured,
    mode: customOcrAdapter ? 'custom-adapter' : (endpoint && apiKey ? 'http-env-adapter' : 'unconfigured'),
    endpointConfigured: !!endpoint,
  };
}

/**
 * 标准化合规 OCR 适配器调用入口：
 *   - 优先调用 setOcrAdapter 注入的适配器；
 *   - 其次检查环境变量 OCR_API_ENDPOINT + OCR_API_KEY 发起标准 HTTP POST JSON 调用；
 *   - 未配置时诚实返回 { ocrAvailable: false }，绝不伪造文本或数字。
 */
async function invokeOcrAdapter({ rawBuf, fileName, mimeType, sourceSha256 }) {
  if (customOcrAdapter) {
    const out = await customOcrAdapter({ rawBuf, fileName, mimeType, sourceSha256 });
    return { ocrAvailable: true, provider: (out && out.provider) || 'custom-ocr-adapter', ...(out || {}) };
  }
  const endpoint = String(process.env.OCR_API_ENDPOINT || '').trim();
  const apiKey = String(process.env.OCR_API_KEY || '').trim();
  if (!endpoint || !apiKey) {
    return {
      ocrAvailable: false,
      provider: null,
      text: '',
      fields: null,
      guide: '当前环境未配置外部合规 OCR 引擎（未设置 OCR_API_ENDPOINT / OCR_API_KEY），系统绝不编造未识别数字；原件 SHA-256 指纹已生成，请对照原件人工确认后入账锚定。',
    };
  }
  const resp = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
      'X-API-Key': apiKey,
    },
    body: JSON.stringify({
      fileName,
      mimeType,
      sourceSha256,
      contentBase64: rawBuf.toString('base64'),
    }),
    signal: AbortSignal.timeout(15000),
  });
  if (!resp.ok) {
    throw makeErr(`外部 OCR 服务返回 HTTP ${resp.status}`, 502);
  }
  const json = await resp.json();
  return {
    ocrAvailable: true,
    provider: json.provider || endpoint,
    text: String(json.text || json.contentText || ''),
    blocks: Array.isArray(json.blocks) ? json.blocks : [],
    fields: json.fields && typeof json.fields === 'object' ? json.fields : null,
  };
}

/* ==================================================================================
 * 原生零依赖 OOXML (.xlsx) ZIP 解压与多 Sheet XML 解析器（基于 Node 内置 zlib）
 * ================================================================================== */

function isXlsxFile(mimeType, fileName, rawBuf) {
  const m = String(mimeType || '').toLowerCase();
  const f = String(fileName || '').toLowerCase();
  if (f.endsWith('.xlsx') || m.includes('spreadsheetml')) return true;
  // ZIP 魔数 PK\x03\x04 且文件名不含其他明确非 xlsx 后缀
  if (rawBuf && rawBuf.length >= 4 && rawBuf[0] === 0x50 && rawBuf[1] === 0x4b && rawBuf[2] === 0x03 && rawBuf[3] === 0x04) {
    if (f.endsWith('.xlsx') || !/\.(zip|docx|pptx|jar|apk)$/i.test(f)) return true;
  }
  return false;
}

function xmlUnescape(s) {
  return String(s || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&amp;/g, '&');
}

function extractZipEntries(buf) {
  // 从尾部向前寻找 EOCD 签名 0x06054b50（最多回溯 65557 字节）
  const minPos = Math.max(0, buf.length - 65557);
  let eocdPos = -1;
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdPos = i;
      break;
    }
  }
  if (eocdPos < 0) throw makeErr('非法 .xlsx 文件：未找到 ZIP 结束目录签名', 400);

  const entryCount = buf.readUInt16LE(eocdPos + 10);
  const cdOffset = buf.readUInt32LE(eocdPos + 16);
  if (entryCount > MAX_ZIP_ENTRIES) {
    throw makeErr(`.xlsx 内部条目数 ${entryCount} 超出安全上限 ${MAX_ZIP_ENTRIES}`, 400);
  }

  const entries = new Map();
  let pos = cdOffset;
  let totalUncompressed = 0;

  for (let idx = 0; idx < entryCount && pos + 46 <= buf.length; idx++) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) break;
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);
    const name = buf.slice(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;

    // 仅解压解析所需的 XML/rels 条目，节省内存与 CPU
    if (!/^(xl\/.*|\[Content_Types\]\.xml|_rels\/.*)$/i.test(name)) continue;
    if (uncompSize > MAX_ZIP_ENTRY_BYTES) {
      throw makeErr(`.xlsx 条目 ${name} 解压体积超出安全上限`, 413);
    }
    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      continue;
    }
    const lhNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lhExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lhNameLen + lhExtraLen;
    const compSlice = buf.slice(dataStart, dataStart + compSize);

    let dataBuf;
    if (method === 0) {
      dataBuf = compSlice;
    } else if (method === 8) {
      dataBuf = zlib.inflateRawSync(compSlice, { maxOutputLength: MAX_ZIP_ENTRY_BYTES });
    } else {
      continue;
    }
    totalUncompressed += dataBuf.length;
    if (totalUncompressed > MAX_ZIP_TOTAL_BYTES) {
      throw makeErr('.xlsx 解压总体积超出安全上限（20 MB）', 413);
    }
    entries.set(name, dataBuf.toString('utf8'));
  }
  return entries;
}

function parseSharedStringsXml(xml) {
  if (!xml) return [];
  const out = [];
  const siRe = /<(?:[a-zA-Z0-9_]+:)?si\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_]+:)?si>/g;
  let m;
  while ((m = siRe.exec(xml)) !== null) {
    const inner = m[1];
    const parts = [];
    const tRe = /<(?:[a-zA-Z0-9_]+:)?t\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_]+:)?t>/g;
    let tm;
    while ((tm = tRe.exec(inner)) !== null) {
      parts.push(xmlUnescape(tm[1]));
    }
    out.push(parts.join(''));
  }
  return out;
}

function colRefToIndex(ref) {
  const letters = String(ref || '').replace(/\d+/g, '').toUpperCase();
  let col = 0;
  for (let i = 0; i < letters.length; i++) {
    col = col * 26 + (letters.charCodeAt(i) - 64);
  }
  return Math.max(0, col - 1);
}

function parseWorksheetXml(xml, sharedStrings) {
  const rows = [];
  if (!xml) return rows;
  const rowRe = /<(?:[a-zA-Z0-9_]+:)?row\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_]+:)?row>/g;
  let rm;
  while ((rm = rowRe.exec(xml)) !== null) {
    const rowArr = [];
    const cellRe = /<(?:[a-zA-Z0-9_]+:)?c\b([^>]*)>([\s\S]*?)<\/(?:[a-zA-Z0-9_]+:)?c>/g;
    let cm;
    let autoCol = 0;
    while ((cm = cellRe.exec(rm[1])) !== null) {
      const attrs = cm[1];
      const body = cm[2];
      const rMatch = attrs.match(/\br="([^"]+)"/);
      const tMatch = attrs.match(/\bt="([^"]+)"/);
      const colIdx = rMatch ? colRefToIndex(rMatch[1]) : autoCol;
      autoCol = colIdx + 1;
      const cellType = tMatch ? tMatch[1] : '';

      let val = '';
      if (cellType === 'inlineStr') {
        const parts = [];
        const tRe = /<(?:[a-zA-Z0-9_]+:)?t\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_]+:)?t>/g;
        let tm;
        while ((tm = tRe.exec(body)) !== null) parts.push(xmlUnescape(tm[1]));
        val = parts.join('');
      } else {
        const vMatch = body.match(/<(?:[a-zA-Z0-9_]+:)?v\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_]+:)?v>/);
        const raw = vMatch ? xmlUnescape(vMatch[1]) : '';
        if (cellType === 's') {
          const idx = Number(raw);
          val = Number.isInteger(idx) && sharedStrings[idx] !== undefined ? sharedStrings[idx] : '';
        } else {
          val = raw;
        }
      }
      while (rowArr.length < colIdx) rowArr.push('');
      rowArr[colIdx] = String(val).trim();
    }
    if (rowArr.some((c) => c !== '')) rows.push(rowArr);
  }
  return rows;
}

function parseXlsxWorkbook(rawBuf) {
  const entries = extractZipEntries(rawBuf);
  const sharedStrings = parseSharedStringsXml(entries.get('xl/sharedStrings.xml'));
  const wbXml = entries.get('xl/workbook.xml') || '';
  const relsXml = entries.get('xl/_rels/workbook.xml.rels') || '';

  const relMap = new Map();
  const relRe = /<(?:[a-zA-Z0-9_]+:)?Relationship\b([^>]*)\/?>/g;
  let relM;
  while ((relM = relRe.exec(relsXml)) !== null) {
    const a = relM[1];
    const idM = a.match(/\bId="([^"]+)"/);
    const tgtM = a.match(/\bTarget="([^"]+)"/);
    if (idM && tgtM) {
      const target = tgtM[1].replace(/^\/+/, '');
      relMap.set(idM[1], target.startsWith('xl/') ? target : `xl/${target}`);
    }
  }

  const sheetSpecs = [];
  const shRe = /<(?:[a-zA-Z0-9_]+:)?sheet\b([^>]*)\/?>/g;
  let shM;
  let seq = 1;
  while ((shM = shRe.exec(wbXml)) !== null) {
    const a = shM[1];
    const nameM = a.match(/\bname="([^"]+)"/);
    const ridM = a.match(/\br:id="([^"]+)"/);
    const path = (ridM && relMap.get(ridM[1])) || `xl/worksheets/sheet${seq}.xml`;
    sheetSpecs.push({ index: seq, name: nameM ? xmlUnescape(nameM[1]) : `Sheet${seq}`, path });
    seq++;
  }

  if (!sheetSpecs.length) {
    for (const key of [...entries.keys()].sort()) {
      if (/^xl\/worksheets\/sheet\d+\.xml$/i.test(key)) {
        sheetSpecs.push({ index: sheetSpecs.length + 1, name: `Sheet${sheetSpecs.length + 1}`, path: key });
      }
    }
  }

  return sheetSpecs.map((spec) => {
    const rows = parseWorksheetXml(entries.get(spec.path), sharedStrings);
    return { ...spec, rows };
  });
}

/**
 * V3.6 用友 / 金蝶 / SAP 标准 ERP 导出表头映射模板（HP-V3.6-BE）。
 */
const ERP_TEMPLATES = {
  standard: {
    key: 'standard',
    label: '标准能源台账模板',
    period: /核算期间|期间|账期|月份|会计期间|记账期间|凭证日期|单据日期|过账日期|业务日期|posting\s*date|document\s*date|fiscal\s*period|budat|period/i,
    source: /排放源|燃料|能源|品种|类型|项目|物料名称|存货名称|物料描述|material\s*description|material|maktx|source|fuel/i,
    qty: /消耗量|用电量|消耗数量|出库数量|实发数量|领料数量|数量|用量|活动数据|quantity|qty|menge|erfmg|amount|数值/i,
    unit: /计量单位|基本单位|主计量单位|单位|base\s*unit|unit\s*of\s*entry|meins|erfme|unit/i,
    voucher: /凭证号|单据号|单据编号|凭证字号|出库单号|领料单号|发票号|material\s*document|accounting\s*document|mblnr|belnr|voucher/i,
  },
  yonyou: {
    key: 'yonyou',
    label: '用友（YonSuite / U8）导出模板',
    period: /会计期间|记账期间|凭证日期|单据日期|业务日期|核算期间|期间|period/i,
    source: /存货名称|物料名称|能源品种|燃料名称|摘要|排放源|品种/i,
    qty: /出库数量|消耗数量|主数量|数量|用电量|消耗量/i,
    unit: /主计量单位|计量单位|单位|unit/i,
    voucher: /凭证号|单据号|出库单号|发票号|单据编号/i,
  },
  kingdee: {
    key: 'kingdee',
    label: '金蝶（云星空 / K3）导出模板',
    period: /会计年度期间|业务日期|过账日期|日期|核算期间|期间|period/i,
    source: /物料名称|物料编码名称|能源名称|费用项目|排放源|品种/i,
    qty: /实发数量|领料数量|消耗数量|基本单位数量|数量|消耗量/i,
    unit: /基本单位|计量单位|单位|unit/i,
    voucher: /单据编号|凭证字号|领料单号|单据号|凭证号/i,
  },
  sap: {
    key: 'sap',
    label: 'SAP（MM / FI）导出模板',
    period: /posting\s*date|document\s*date|fiscal\s*period|budat|bldat|过账日期|凭证日期|核算期间|期间/i,
    source: /material\s*description|material|maktx|matnr|energy\s*type|物料描述|物料名称|排放源/i,
    qty: /quantity|qty\s*in\s*un\.?\s*of\s*entry|menge|erfmg|consumption|数量|消耗数量/i,
    unit: /base\s*unit\s*of\s*measure|unit\s*of\s*entry|meins|erfme|unit|计量单位|单位/i,
    voucher: /material\s*document|accounting\s*document|mblnr|belnr|document\s*no|物料凭证|凭证号/i,
  },
};

function resolveErpTemplate(raw) {
  const k = String(raw || 'standard').trim().toLowerCase();
  return ERP_TEMPLATES[k] || ERP_TEMPLATES.standard;
}

/**
 * V3.6 异常离群值检测：
 *   1) 负值消耗量（疑似红字冲销或录入错误）；
 *   2) 同类排放源单条消耗量较同组均值偏离超过 ±30%；
 *   3) 极端量级异常（单条 > 1e7）。
 */
function detectOutlierWarnings(items) {
  const warnings = [];
  const groups = new Map();

  for (const it of (items || [])) {
    if (it.activityValue !== null && Number.isFinite(Number(it.activityValue)) && Number(it.activityValue) < 0) {
      warnings.push({
        row: it.rowIndex,
        sheetName: it.sheetName || null,
        field: 'quantity',
        value: Number(it.activityValue),
        baseline: 0,
        deviationPct: -100,
        reason: `第 ${it.rowIndex} 行消耗量为负值（${it.activityValue}），疑似 ERP 红字冲销单或录入错误`,
      });
      continue;
    }
    if (it.valid && it.code && Number.isFinite(Number(it.normalizedValue)) && Number(it.normalizedValue) > 0) {
      const val = Number(it.normalizedValue);
      if (val > 1e7) {
        warnings.push({
          row: it.rowIndex,
          sheetName: it.sheetName || null,
          field: 'quantity',
          value: val,
          baseline: 1e7,
          deviationPct: Number((((val - 1e7) / 1e7) * 100).toFixed(2)),
          reason: `第 ${it.rowIndex} 行消耗量（${val} ${it.normalizedUnit || ''}）超出常规单月极端量级上限，请核对是否误录单位`,
        });
      }
      if (!groups.has(it.code)) groups.set(it.code, []);
      groups.get(it.code).push(it);
    }
  }

  for (const [code, list] of groups.entries()) {
    if (list.length < 2) continue;
    const mean = list.reduce((s, x) => s + Number(x.normalizedValue), 0) / list.length;
    if (!(mean > 0)) continue;
    for (const it of list) {
      const val = Number(it.normalizedValue);
      const devPct = Number((((val - mean) / mean) * 100).toFixed(2));
      if (Math.abs(devPct) > 30) {
        warnings.push({
          row: it.rowIndex,
          sheetName: it.sheetName || null,
          field: 'quantity',
          value: val,
          baseline: Number(mean.toFixed(4)),
          deviationPct: devPct,
          reason: `第 ${it.rowIndex} 行 ${code} 消耗量（${val} ${it.normalizedUnit || ''}）较同类均值（${mean.toFixed(2)} ${it.normalizedUnit || ''}）偏离 ${devPct > 0 ? '+' : ''}${devPct}%，超过 ±30% 异常离群阈值`,
        });
      }
    }
  }

  return warnings;
}

function parseSheetRowsToItems(sheet, opts = {}) {
  const rows = sheet.rows || [];
  const cleanedWarnings = [];
  if (!rows.length) return { headers: [], items: [], cleanedWarnings, rowErrors: [], outlierWarnings: [] };

  const tpl = resolveErpTemplate(opts.erpTemplate);

  // 1. 工业脏表容错（HP-V3-02 & HP-V3.6）：最多向下扫描前 15 行，自动跳过前置标题/合并单元格说明行
  let headerIdx = 0;
  let bestScore = -1;
  for (let i = 0; i < Math.min(15, rows.length); i++) {
    const nonEmpty = rows[i].filter((c) => String(c || '').trim() !== '');
    if (nonEmpty.length < 2) continue; // 单列大标题或合并说明行，直接跳过
    const joined = nonEmpty.join(' ');
    let score = 0;
    if (tpl.period.test(joined) || ERP_TEMPLATES.standard.period.test(joined)) score += 2;
    if (tpl.source.test(joined) || ERP_TEMPLATES.standard.source.test(joined)) score += 2;
    if (tpl.qty.test(joined) || ERP_TEMPLATES.standard.qty.test(joined)) score += 2;
    if (tpl.unit.test(joined) || ERP_TEMPLATES.standard.unit.test(joined)) score += 1;
    if (tpl.voucher.test(joined) || /化验|区域|电网/i.test(joined)) score += 1;
    if (score > bestScore && score >= 3) {
      bestScore = score;
      headerIdx = i;
    }
  }
  if (headerIdx > 0) {
    cleanedWarnings.push(`[Sheet:${sheet.name}] 自动跳过前 ${headerIdx} 行前置标题/合并说明行，定位第 ${headerIdx + 1} 行为表头`);
  }

  let headers = rows[headerIdx].map((h) => String(h || '').trim());
  let dataStartIdx = headerIdx + 1;
  let dualHeaderMerged = false;

  /* V3.2 工业脏表增强：检测双行合并表头并自动拼接（支持向下合并子表头，或向上合并父分组表头） */
  if (headerIdx > 0) {
    const prevRow = rows[headerIdx - 1].map((c) => String(c || '').trim());
    const prevNonEmpty = prevRow.filter(Boolean);
    const prevJoined = prevNonEmpty.join(' ');
    const looksLikeParentGroupHeader = prevNonEmpty.length >= 2
      && prevNonEmpty.length < headers.filter(Boolean).length
      && !/20\d{2}[-/.年]|制表|日期|说明|备注/i.test(prevJoined);
    if (looksLikeParentGroupHeader) {
      const maxCols = Math.max(prevRow.length, headers.length);
      const merged = [];
      let lastTop = '';
      for (let c = 0; c < maxCols; c++) {
        const top = prevRow[c] || '';
        if (top) lastTop = top;
        const sub = headers[c] || '';
        if (top && sub && top !== sub) merged.push(`${top} ${sub}`);
        else if (sub) merged.push(lastTop ? `${lastTop} ${sub}` : sub);
        else merged.push(top);
      }
      headers = merged;
      dualHeaderMerged = true;
      cleanedWarnings.push(`[Sheet:${sheet.name}] 检测到第 ${headerIdx}~${headerIdx + 1} 行为双行合并表头，已自动拼接识别`);
    }
  }
  if (!dualHeaderMerged && headerIdx + 1 < rows.length) {
    const nextRow = rows[headerIdx + 1].map((c) => String(c || '').trim());
    const nextJoined = nextRow.filter(Boolean).join(' ');
    const looksLikeSubHeader = nextRow.filter(Boolean).length >= 2
      && !/20\d{2}[-/.年](0?[1-9]|1[0-2])/.test(nextJoined)
      && !/\b\d+(?:\.\d+)?\b/.test(nextJoined)
      && /期间|月份|年度|排放源|燃料|能源|品种|消耗|用电|数量|单位|凭证|化验|热值|区域|period|source|quantity|unit/i.test(nextJoined);
    if (looksLikeSubHeader) {
      const maxCols = Math.max(headers.length, nextRow.length);
      const merged = [];
      let lastTop = '';
      for (let c = 0; c < maxCols; c++) {
        const top = headers[c] || '';
        if (top) lastTop = top;
        const sub = nextRow[c] || '';
        if (top && sub && top !== sub) merged.push(`${top} ${sub}`);
        else if (sub) merged.push(lastTop && !headers[c] ? `${lastTop} ${sub}` : sub);
        else merged.push(top);
      }
      headers = merged;
      dataStartIdx = headerIdx + 2;
      cleanedWarnings.push(`[Sheet:${sheet.name}] 检测到第 ${headerIdx + 1}~${headerIdx + 2} 行为双行合并表头，已自动拼接识别`);
    }
  }

  const findCol = (re, fallbackRe) => {
    const idx = headers.findIndex((h) => re.test(h));
    if (idx >= 0) return idx;
    return fallbackRe ? headers.findIndex((h) => fallbackRe.test(h)) : -1;
  };

  const colPeriod = findCol(tpl.period, ERP_TEMPLATES.standard.period);
  const colYear = findCol(/^年|年度|year/i);
  const colMonth = findCol(/^月|月份|month/i);
  const colSource = findCol(tpl.source, ERP_TEMPLATES.standard.source);
  const colQty = findCol(tpl.qty, ERP_TEMPLATES.standard.qty);
  const colUnit = findCol(tpl.unit, ERP_TEMPLATES.standard.unit);
  const colRegion = findCol(/区域|电网|region/i);
  const colVoucher = findCol(tpl.voucher, ERP_TEMPLATES.standard.voucher);
  const colLab = findCol(/化验|质检|lab/i);
  const colNcv = findCol(/热值|发热量|ncv/i);

  const items = [];
  const rowErrors = [];
  const hasStructuredCols = colSource >= 0 && colQty >= 0;
  const SUMMARY_ROW_RE = /(?:小计|合计|总计|累计|汇总|\bsubtotal\b|\bgrand\s*total\b|\btotal\b)/i;

  if (hasStructuredCols) {
    for (let r = dataStartIdx; r < rows.length; r++) {
      const row = rows[r];
      if (!row || !row.some((c) => c !== '')) continue;

      // 2. 自动过滤“小计/合计/总计/Subtotal/Total”汇总行，防止重复计入
      const nonEmptyCells = row.map((c) => String(c || '').trim()).filter(Boolean);
      const firstCell = nonEmptyCells[0] || '';
      const srcCellRaw = String(row[colSource] || '').trim();
      if (SUMMARY_ROW_RE.test(firstCell) || SUMMARY_ROW_RE.test(srcCellRaw) || nonEmptyCells.some((c) => /^(?:小计|合计|总计|subtotal|total)[:：]?$/i.test(c))) {
        cleanedWarnings.push(`[Sheet:${sheet.name}] 第 ${r + 1} 行检测到汇总行（“${firstCell || srcCellRaw}”），已自动过滤防重复计入`);
        continue;
      }

      // 跳过纯备注/合并说明尾行（非空单元格仅 1 个且非数字）
      if (nonEmptyCells.length === 1 && !/\d/.test(nonEmptyCells[0])) {
        cleanedWarnings.push(`[Sheet:${sheet.name}] 第 ${r + 1} 行为单列说明/备注行，已自动跳过`);
        continue;
      }

      const srcCell = srcCellRaw;
      let qtyRawStr = String(row[colQty] || '').replace(/,/g, '').trim();
      let unitCell = colUnit >= 0 ? String(row[colUnit] || '').trim() : '';

      // 支持数值单元格自带单位（如 "5000 kg" / "1200kWh"）
      const inlineUnitMatch = qtyRawStr.match(/^(\d+(?:\.\d+)?)\s*(kg|千克|公斤|t|吨|万吨|kwh|mwh|千瓦时|兆瓦时|万m³|万m3|m³|m3|gj)$/i);
      if (inlineUnitMatch) {
        qtyRawStr = inlineUnitMatch[1];
        if (!unitCell) unitCell = inlineUnitMatch[2];
      }

      const rawVal = Number(qtyRawStr);
      const regionCell = colRegion >= 0 ? String(row[colRegion] || '').trim() : '';

      let periodStr = null;
      if (colPeriod >= 0 && row[colPeriod]) {
        const pi = parsePeriod(String(row[colPeriod]));
        periodStr = pi ? pi.period : null;
      } else if (colYear >= 0 && colMonth >= 0 && row[colYear] && row[colMonth]) {
        const yy = Number(row[colYear]);
        const mm = Number(row[colMonth]);
        if (yy >= 2000 && yy <= 2099 && mm >= 1 && mm <= 12) {
          periodStr = `${yy}-${String(mm).padStart(2, '0')}`;
        }
      }

      const srcInfo = detectSourceAndFactor(`${srcCell} ${regionCell} ${unitCell}`, opts);
      const gaps = [];
      const rawPreview = nonEmptyCells.join(' | ').slice(0, 120);
      if (!periodStr) {
        gaps.push('缺少合法核算期间(YYYY-MM)');
        rowErrors.push({ sheetName: sheet.name, rowNumber: r + 1, field: 'period', reason: '缺少合法核算期间（期望 YYYY-MM 或 YYYY/MM）', rawPreview });
      }
      if (!srcInfo) {
        gaps.push(`未识别排放源「${srcCell}」`);
        rowErrors.push({ sheetName: sheet.name, rowNumber: r + 1, field: 'source', reason: `未识别排放源「${srcCell || '空'}」`, rawPreview });
      }
      if (!Number.isFinite(rawVal) || rawVal <= 0) {
        gaps.push(`活动数据量非法「${qtyRawStr}」`);
        rowErrors.push({ sheetName: sheet.name, rowNumber: r + 1, field: 'quantity', reason: `活动数据量非法或缺失「${qtyRawStr || '空'}」`, rawPreview });
      }

      let norm = { value: null, unit: unitCell || (srcInfo ? srcInfo.targetUnit : '') };
      let estimatedEmissionTco2 = null;
      let formula = null;
      if (srcInfo && Number.isFinite(rawVal) && rawVal > 0) {
        const usedRawUnit = unitCell || srcInfo.targetUnit;
        norm = normalizeQuantity(rawVal, usedRawUnit, srcInfo.targetUnit);
        // 3. 记录自动单位换算明细（如 kg/千克 → t，kWh → MWh）
        if (/^(?:kg|千克|公斤)$/i.test(usedRawUnit) && norm.unit === 't') {
          cleanedWarnings.push(`[Sheet:${sheet.name}] 第 ${r + 1} 行单位已自动换算：${rawVal} ${usedRawUnit} → ${norm.value} t`);
        } else if (/^(?:kwh|千瓦时|度)$/i.test(usedRawUnit) && norm.unit === 'MWh') {
          cleanedWarnings.push(`[Sheet:${sheet.name}] 第 ${r + 1} 行单位已自动换算：${rawVal} ${usedRawUnit} → ${norm.value} MWh`);
        }
        estimatedEmissionTco2 = Number((norm.value * srcInfo.ef).toFixed(4));
        formula = `${norm.value} ${norm.unit} × ${srcInfo.ef} tCO2/${srcInfo.targetUnit} = ${estimatedEmissionTco2} tCO2e`;
      }

      items.push({
        sheetName: sheet.name,
        rowIndex: r + 1,
        period: periodStr,
        sourceType: srcInfo ? srcInfo.sourceType : null,
        code: srcInfo ? srcInfo.code : null,
        factorName: srcInfo ? srcInfo.factorName : srcCell,
        factorVersion: srcInfo ? srcInfo.factorVersion : null,
        activityValue: Number.isFinite(rawVal) ? rawVal : null,
        unit: unitCell || (srcInfo ? srcInfo.targetUnit : null),
        normalizedValue: norm.value,
        normalizedUnit: norm.unit || null,
        ef: srcInfo ? srcInfo.ef : null,
        factorSource: srcInfo ? srcInfo.factorSource : null,
        estimatedEmissionTco2,
        formula,
        voucherNo: colVoucher >= 0 && row[colVoucher] ? String(row[colVoucher]).slice(0, 60) : null,
        labReportNo: colLab >= 0 && row[colLab] ? String(row[colLab]).slice(0, 60) : null,
        measuredNcv: colNcv >= 0 && Number(row[colNcv]) > 0 ? Number(row[colNcv]) : null,
        qualityTier: gaps.length === 0 ? 'Q2' : 'Q3',
        valid: gaps.length === 0,
        gaps,
      });
    }
  } else {
    // 非标准列结构（例如键值对表单 Sheet）：拼接为文本走确定性单据抽取
    const flatText = rows.map((r) => r.join(' ')).join('\n');
    const periodInfo = parsePeriod(flatText);
    const srcInfo = detectSourceAndFactor(flatText, opts);
    const qtyInfo = parseQuantity(flatText, srcInfo ? srcInfo.targetUnit : null);
    const meta = extractMetadata(flatText);
    const gaps = [];
    if (!periodInfo) gaps.push('未识别核算期间');
    if (!srcInfo) gaps.push('未识别排放源');
    if (!qtyInfo) gaps.push('未识别活动数据量');
    const estimatedEmissionTco2 = (srcInfo && qtyInfo && qtyInfo.normalizedValue > 0)
      ? Number((qtyInfo.normalizedValue * srcInfo.ef).toFixed(4))
      : null;
    items.push({
      sheetName: sheet.name,
      rowIndex: 1,
      period: periodInfo ? periodInfo.period : null,
      sourceType: srcInfo ? srcInfo.sourceType : null,
      code: srcInfo ? srcInfo.code : null,
      factorName: srcInfo ? srcInfo.factorName : null,
      factorVersion: srcInfo ? srcInfo.factorVersion : null,
      activityValue: qtyInfo ? qtyInfo.rawVal : null,
      unit: qtyInfo ? qtyInfo.rawUnit : null,
      normalizedValue: qtyInfo ? qtyInfo.normalizedValue : null,
      normalizedUnit: qtyInfo ? qtyInfo.normalizedUnit : null,
      ef: srcInfo ? srcInfo.ef : null,
      factorSource: srcInfo ? srcInfo.factorSource : null,
      estimatedEmissionTco2,
      formula: estimatedEmissionTco2 !== null
        ? `${qtyInfo.normalizedValue} ${qtyInfo.normalizedUnit} × ${srcInfo.ef} tCO2/${srcInfo.targetUnit} = ${estimatedEmissionTco2} tCO2e`
        : null,
      voucherNo: meta.voucherNo,
      labReportNo: meta.labReportNo,
      measuredNcv: meta.measuredNcv,
      qualityTier: gaps.length === 0 ? 'Q2' : 'Q3',
      valid: gaps.length === 0,
      gaps,
    });
  }

  const outlierWarnings = detectOutlierWarnings(items);
  return { headers, items, cleanedWarnings, rowErrors, outlierWarnings };
}

/**
 * 轻量 CSV 行切分器（兼容双引号包裹与逗号转义），用于检测多行表格型 CSV 批量导入与行级报错定位。
 */
function parseCsvToRows(text) {
  const lines = String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/).filter((l) => l.trim() !== '');
  return lines.map((line) => {
    const cols = [];
    let cur = '';
    let inQ = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        if (inQ && line[i + 1] === '"') { cur += '"'; i++; }
        else inQ = !inQ;
      } else if (ch === ',' && !inQ) {
        cols.push(cur.trim());
        cur = '';
      } else {
        cur += ch;
      }
    }
    cols.push(cur.trim());
    return cols;
  });
}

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

function detectSourceAndFactor(text, opts = {}) {
  const t = text;
  const factorVersion = opts.factorVersion || M.DEFAULT_FACTOR_VERSION_NEW;
  if (/电费|用电量|购入电力|有功电量|电网|外购电|电力|power|kwh|mwh/i.test(t)) {
    const regionMatch = t.match(/(华北|东北|华东|华中|西北|南方|西南)/);
    const region = regionMatch ? regionMatch[1] : null;
    const fac = M.getFactor('POWER', { region, factorVersion });
    return {
      sourceType: 'ELECTRICITY',
      dbSourceType: 'INDIRECT',
      code: 'POWER',
      factorName: region ? `外购电力（${region}电网）` : `外购电力（全国均值·${fac.factorVersion}）`,
      factorVersion: fac.factorVersion,
      ef: fac.ef,
      targetUnit: 'MWh',
      factorSource: fac.source,
      region,
    };
  }
  if (/天然气|燃气|气量|\bgas\b/i.test(t)) {
    const f = M.FUEL_FACTORS.GAS;
    const ef = Number((f.ncv / 1000 * f.cc * f.of * M.C_TO_CO2).toFixed(6));
    return { sourceType: 'FUEL', dbSourceType: 'FUEL', code: 'GAS', factorName: '天然气', factorVersion, ef, targetUnit: '万m³', factorSource: f.src, region: null };
  }
  if (/柴油|\bdiesel\b/i.test(t)) {
    const f = M.FUEL_FACTORS.DIESEL;
    const ef = Number((f.ncv / 1000 * f.cc * f.of * M.C_TO_CO2).toFixed(6));
    return { sourceType: 'FUEL', dbSourceType: 'FUEL', code: 'DIESEL', factorName: '柴油', factorVersion, ef, targetUnit: 't', factorSource: f.src, region: null };
  }
  if (/焦炭|\bcoke\b/i.test(t)) {
    const f = M.FUEL_FACTORS.COKE;
    const ef = Number((f.ncv / 1000 * f.cc * f.of * M.C_TO_CO2).toFixed(6));
    return { sourceType: 'FUEL', dbSourceType: 'FUEL', code: 'COKE', factorName: '焦炭', factorVersion, ef, targetUnit: 't', factorSource: f.src, region: null };
  }
  if (/原煤|烟煤|燃煤|褐煤|无烟煤|煤耗|\bcoal\b/i.test(t)) {
    const f = M.FUEL_FACTORS.COAL;
    const ef = Number((f.ncv / 1000 * f.cc * f.of * M.C_TO_CO2).toFixed(6));
    return { sourceType: 'FUEL', dbSourceType: 'FUEL', code: 'COAL', factorName: '原煤/烟煤', factorVersion, ef, targetUnit: 't', factorSource: f.src, region: null };
  }
  if (/热力|蒸汽|\bheat\b/i.test(t)) {
    const f = M.FUEL_FACTORS.HEAT;
    return { sourceType: 'HEAT', dbSourceType: 'INDIRECT', code: 'HEAT', factorName: '外购热力', factorVersion, ef: f.directEf, targetUnit: 'GJ', factorSource: f.src, region: null };
  }
  if (/熟料|水泥|cement_clinker/i.test(t)) {
    const f = M.PROCESS_FACTORS.CEMENT_CLINKER;
    return { sourceType: 'PROCESS', dbSourceType: 'PROCESS', code: 'CEMENT_CLINKER', factorName: f.cn, factorVersion, ef: f.ef, targetUnit: 't 熟料', factorSource: f.src, region: null };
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
 * 解析单据 / 多 Sheet `.xlsx` 台账并计算原件 SHA-256 指纹 + 正向预演碳排（纯计算，不落库）。
 */
async function parseDocument(p = {}) {
  const fileName = String(p.fileName || 'uploaded-document.txt').trim().slice(0, 120);
  const mimeType = String(p.mimeType || 'text/plain').trim().slice(0, 80);
  const factorVersion = p.factorVersion || M.DEFAULT_FACTOR_VERSION_NEW;
  const erpTpl = resolveErpTemplate(p.erpTemplate);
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
    throw makeErr(`单据体积 ${(rawBuf.length / 1024 / 1024).toFixed(2)} MB 超出 5 MB 上限`, 413);
  }

  const sourceSha256 = crypto.createHash('sha256').update(rawBuf).digest('hex');
  const fileBytes = rawBuf.length;

  /* 分支 A：原生零重依赖多 Sheet `.xlsx` 解析（HP-V2-02） */
  if (hasBase64 && isXlsxFile(mimeType, fileName, rawBuf)) {
    const rawSheets = parseXlsxWorkbook(rawBuf);
    const targetSheetName = p.sheetName ? String(p.sheetName).trim() : null;
    const targetSheetIndex = p.sheetIndex ? Number(p.sheetIndex) : null;

    const sheetsSummary = [];
    const batchItems = [];
    const cleanedWarnings = [];
    const rowErrors = [];
    for (const sh of rawSheets) {
      const parsed = parseSheetRowsToItems(sh, { factorVersion, erpTemplate: erpTpl.key });
      const selected = (!targetSheetName && !targetSheetIndex)
        || (targetSheetName && sh.name === targetSheetName)
        || (targetSheetIndex && sh.index === targetSheetIndex);
      sheetsSummary.push({
        index: sh.index,
        name: sh.name,
        rowCount: sh.rows.length,
        headers: parsed.headers,
        itemCount: parsed.items.length,
        validCount: parsed.items.filter((x) => x.valid).length,
        invalidCount: parsed.items.filter((x) => !x.valid).length,
        cleanedCount: parsed.cleanedWarnings.length,
        selected,
        previewRows: sh.rows.slice(0, 6),
      });
      if (selected) {
        for (const it of parsed.items) batchItems.push(it);
        for (const cw of parsed.cleanedWarnings) cleanedWarnings.push(cw);
        for (const re of (parsed.rowErrors || [])) rowErrors.push(re);
      }
    }

    const validItems = batchItems.filter((x) => x.valid);
    const primary = validItems[0] || batchItems[0] || null;
    const totalEstimatedTco2 = Number(
      validItems.reduce((s, x) => s + (Number(x.estimatedEmissionTco2) || 0), 0).toFixed(4)
    );
    const gaps = [];
    if (!rawSheets.length) gaps.push('未在 .xlsx 工作簿中找到任何工作表');
    if (!batchItems.length) gaps.push('选中工作表未解析到可入账活动数据行');
    const invalidCount = batchItems.length - validItems.length;
    const warnings = invalidCount > 0
      ? [`共解析 ${batchItems.length} 条记录，其中 ${invalidCount} 条存在字段缺口（已逐行标出，入账时可跳过或人工修正）`]
      : [];

    const outlierWarnings = detectOutlierWarnings(batchItems);

    return {
      fileName,
      fileBytes,
      sourceSha256,
      extractorMode: 'xlsx-ooxml-native',
      erpTemplate: erpTpl.key,
      erpTemplateLabel: erpTpl.label,
      factorVersion,
      ocrAvailable: getOcrStatus().ocrAvailable,
      confidence: validItems.length > 0 ? 0.95 : 0.3,
      isWorkbook: true,
      sheetCount: rawSheets.length,
      sheets: sheetsSummary,
      batchSummary: {
        totalRows: batchItems.length,
        validRows: validItems.length,
        invalidRows: invalidCount,
        outlierCount: outlierWarnings.length,
        totalEstimatedEmissionTco2: totalEstimatedTco2,
      },
      batchItems,
      cleanedWarnings,
      rowErrors,
      invalidRowCount: invalidCount,
      outlierWarnings,
      /* 向下兼容单条字段：取首条有效记录填充 */
      period: primary ? primary.period : null,
      sourceType: primary ? primary.sourceType : null,
      code: primary ? primary.code : null,
      factorName: primary ? primary.factorName : null,
      activityValue: primary ? primary.activityValue : null,
      unit: primary ? primary.unit : null,
      normalizedValue: primary ? primary.normalizedValue : null,
      normalizedUnit: primary ? primary.normalizedUnit : null,
      qualityTier: validItems.length > 0 ? 'Q2' : 'Q3',
      estimatedEmissionTco2: totalEstimatedTco2 || (primary ? primary.estimatedEmissionTco2 : null),
      formula: primary ? primary.formula : null,
      factorSource: primary ? primary.factorSource : null,
      voucherNo: primary ? primary.voucherNo : null,
      labReportNo: primary ? primary.labReportNo : null,
      measuredNcv: primary ? primary.measuredNcv : null,
      evidenceSnippets: sheetsSummary.map((s) => `[Sheet:${s.name}] 表头: ${s.headers.join(' / ')} (${s.validCount}/${s.itemCount} 有效)`),
      gaps,
      warnings,
    };
  }

  let text = hasText ? p.contentText : '';
  if (!text && isLikelyTextMime(mimeType, fileName)) {
    text = rawBuf.toString('utf8');
  }

  const gaps = [];
  const warnings = [];
  let extractorMode = 'deterministic-rule';
  let ocrResult = null;

  /* 分支 B：纯二进制（图像/扫描 PDF）无可读文本层 → 调用合规 ocrAdapter 钩子 */
  if (!text.trim()) {
    const ocrOut = await invokeOcrAdapter({ rawBuf, fileName, mimeType, sourceSha256 });
    if (!ocrOut.ocrAvailable) {
      gaps.push('当前文件为二进制图片/扫描件，且环境未配置合规 OCR 服务（OCR_API_ENDPOINT / OCR_API_KEY）');
      warnings.push(ocrOut.guide);
      return {
        fileName,
        fileBytes,
        sourceSha256,
        extractorMode,
        factorVersion,
        ocrAvailable: false,
        ocrGuide: ocrOut.guide,
        sideBySideConfirm: {
          requiresManualEntry: true,
          fileName,
          mimeType,
          sourceSha256,
          extractedFields: {},
        },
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
    extractorMode = 'ocr-adapter';
    text = String(ocrOut.text || '');
    ocrResult = {
      provider: ocrOut.provider,
      blocksCount: Array.isArray(ocrOut.blocks) ? ocrOut.blocks.length : 0,
      rawFields: ocrOut.fields || null,
      reviewRequired: true,
    };
    warnings.push('已通过合规 OCR 适配器提取单据文本，请务必进行左右对照人工核对后再确认入账');
  }

  /* 分支 A2：表格型多行 .csv 批量解析与行级报错定位（V3.3 Top 2；键值对样单走下方单据抽取零回归） */
  const isCsvFile = /\.csv$/i.test(fileName) || String(mimeType).toLowerCase().includes('csv');
  if (isCsvFile && text.trim()) {
    const csvRows = parseCsvToRows(text);
    const firstHeaderJoined = (csvRows[0] || []).join(' ');
    const isTabularCsv = csvRows.length >= 2
      && !/^字段\s+数值/.test(firstHeaderJoined)
      && (erpTpl.source.test(firstHeaderJoined) || ERP_TEMPLATES.standard.source.test(firstHeaderJoined))
      && (erpTpl.qty.test(firstHeaderJoined) || ERP_TEMPLATES.standard.qty.test(firstHeaderJoined));
    if (isTabularCsv) {
      const parsedCsv = parseSheetRowsToItems({ name: 'CSV', rows: csvRows }, { factorVersion, erpTemplate: erpTpl.key });
      const validItems = parsedCsv.items.filter((x) => x.valid);
      const invalidCount = parsedCsv.items.length - validItems.length;
      const primary = validItems[0] || parsedCsv.items[0] || null;
      const totalEstimatedTco2 = Number(
        validItems.reduce((s, x) => s + (Number(x.estimatedEmissionTco2) || 0), 0).toFixed(4)
      );
      return {
        fileName,
        fileBytes,
        sourceSha256,
        extractorMode: 'csv-tabular-rule',
        erpTemplate: erpTpl.key,
        erpTemplateLabel: erpTpl.label,
        factorVersion,
        ocrAvailable: getOcrStatus().ocrAvailable,
        confidence: validItems.length > 0 ? 0.94 : 0.3,
        isWorkbook: true,
        sheetCount: 1,
        sheets: [{
          index: 1,
          name: 'CSV',
          rowCount: csvRows.length,
          headers: parsedCsv.headers,
          itemCount: parsedCsv.items.length,
          validCount: validItems.length,
          invalidCount,
          cleanedCount: parsedCsv.cleanedWarnings.length,
          selected: true,
          previewRows: csvRows.slice(0, 6),
        }],
        batchSummary: {
          totalRows: parsedCsv.items.length,
          validRows: validItems.length,
          invalidRows: invalidCount,
          outlierCount: (parsedCsv.outlierWarnings || []).length,
          totalEstimatedEmissionTco2: totalEstimatedTco2,
        },
        batchItems: parsedCsv.items,
        cleanedWarnings: parsedCsv.cleanedWarnings,
        rowErrors: parsedCsv.rowErrors,
        invalidRowCount: invalidCount,
        outlierWarnings: parsedCsv.outlierWarnings || [],
        period: primary ? primary.period : null,
        sourceType: primary ? primary.sourceType : null,
        code: primary ? primary.code : null,
        factorName: primary ? primary.factorName : null,
        activityValue: primary ? primary.activityValue : null,
        unit: primary ? primary.unit : null,
        normalizedValue: primary ? primary.normalizedValue : null,
        normalizedUnit: primary ? primary.normalizedUnit : null,
        qualityTier: validItems.length > 0 ? 'Q2' : 'Q3',
        estimatedEmissionTco2: totalEstimatedTco2 || (primary ? primary.estimatedEmissionTco2 : null),
        formula: primary ? primary.formula : null,
        factorSource: primary ? primary.factorSource : null,
        voucherNo: primary ? primary.voucherNo : null,
        labReportNo: primary ? primary.labReportNo : null,
        measuredNcv: primary ? primary.measuredNcv : null,
        evidenceSnippets: [`[CSV] 表头: ${parsedCsv.headers.join(' / ')} (${validItems.length}/${parsedCsv.items.length} 有效)`],
        gaps: invalidCount > 0 ? [`共 ${invalidCount} 行存在缺失或非法字段，请查看 rowErrors 行级定位`] : [],
        warnings: parsedCsv.cleanedWarnings,
      };
    }
  }

  const periodInfo = parsePeriod(text);
  const srcInfo = detectSourceAndFactor(text, { factorVersion });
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
    factorVersion: (srcInfo && srcInfo.factorVersion) || factorVersion,
    ocrAvailable: getOcrStatus().ocrAvailable,
    ocrResult,
    sideBySideConfirm: ocrResult ? {
      requiresManualEntry: false,
      reviewRequired: true,
      fileName,
      mimeType,
      sourceSha256,
      ocrTextPreview: text.slice(0, 1200),
      extractedFields: {
        period: periodInfo ? periodInfo.period : null,
        code: srcInfo ? srcInfo.code : null,
        activityValue: qtyInfo ? qtyInfo.rawVal : null,
        unit: qtyInfo ? qtyInfo.rawUnit : null,
        normalizedValue: qtyInfo ? qtyInfo.normalizedValue : null,
        normalizedUnit: qtyInfo ? qtyInfo.normalizedUnit : null,
        voucherNo: meta.voucherNo,
        labReportNo: meta.labReportNo,
      },
    } : null,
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
    erpTemplate: erpTpl.key,
    rowErrors: [],
    invalidRowCount: 0,
    outlierWarnings: [],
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
  const rawMode = String(p.extractorMode || 'deterministic-rule').trim().slice(0, 40);
  const extractorMode = rawMode === 'llm-multimodal' ? 'llm-text' : rawMode;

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

/**
 * V3.2 多条 `.xlsx` 台账一键批量入账至 activity_data（待双人复核，状态 SUBMITTED / L2）并锚定原件哈希。
 */
async function commitBatchToMrv(p = {}) {
  const entId = Number(p.entId);
  if (!Number.isInteger(entId) || entId <= 0) throw makeErr('entId 必须为正整数', 400);
  const items = Array.isArray(p.items) ? p.items : [];
  if (!items.length) throw makeErr('items 不能为空数组', 400);
  if (items.length > 500) throw makeErr('单次批量入账最多 500 条', 400);

  const fileName = String(p.fileName || 'batch-ledger.xlsx').trim().slice(0, 120);
  const rawSha = String(p.fileSha256 || p.sourceSha256 || '').trim().toLowerCase();
  const fileSha256 = /^[0-9a-f]{64}$/.test(rawSha)
    ? rawSha
    : crypto.createHash('sha256').update(JSON.stringify(items)).digest('hex');
  const factorVersion = String(p.factorVersion || M.DEFAULT_FACTOR_VERSION_NEW).trim().slice(0, 40);
  const submittedBy = String((p.user && p.user.username) || p.operator || 'enterprise').slice(0, 40);

  const ids = [];
  const errors = [];
  let committedCount = 0;
  let failedCount = 0;

  for (let i = 0; i < items.length; i++) {
    const it = items[i] || {};
    const period = String(it.period || '').trim();
    const pm = period.match(/^(20\d{2})-(0[1-9]|1[0-2])$/);
    const quantity = Number(it.normalizedValue !== undefined && it.normalizedValue !== null ? it.normalizedValue : it.quantity);
    const unit = String(it.normalizedUnit || it.unit || '').trim().slice(0, 20);
    const sourceCode = normalizeSourceCode(it.code || it.sourceCode, it.sourceType);
    const dbSourceType = normalizeDbSourceType(it.sourceType, sourceCode);

    if (!pm || !Number.isFinite(quantity) || quantity <= 0 || !unit) {
      failedCount++;
      errors.push({ index: i, rowIndex: it.rowIndex || i + 1, reason: '缺少合法 period(YYYY-MM)、quantity(>0) 或 unit' });
      continue;
    }

    const year = Number(pm[1]);
    const month = Number(pm[2]);
    const voucherNo = it.voucherNo ? String(it.voucherNo).trim().slice(0, 60) : null;
    const labReportNo = it.labReportNo ? String(it.labReportNo).trim().slice(0, 60) : null;
    const measuredNcv = Number.isFinite(Number(it.measuredNcv)) && Number(it.measuredNcv) > 0 ? Number(it.measuredNcv) : null;
    const remark = `[批量台账] file=${fileName} sha256=${fileSha256.slice(0, 16)} fv=${factorVersion}`.slice(0, 300);

    try {
      const existing = await db.one(
        'SELECT id, status FROM activity_data WHERE ent_id = ? AND year = ? AND month = ? AND source_code = ?',
        [entId, year, month, sourceCode]
      );
      if (existing && existing.status === 'REVIEWED') {
        failedCount++;
        errors.push({ index: i, rowIndex: it.rowIndex || i + 1, reason: `${period} ${sourceCode} 已完成双人复核，不可覆盖` });
        continue;
      }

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
      ids.push(activityId);
      committedCount++;
    } catch (e) {
      failedCount++;
      errors.push({ index: i, rowIndex: it.rowIndex || i + 1, reason: e.message });
    }
  }

  let chain = null;
  const docNo = cu.bizNo('DOCB');
  if (committedCount > 0) {
    try {
      const anchorSvc = require('./anchor');
      const tr = await anchorSvc.anchor({
        txType: 'FILE_ANCHOR',
        bizNo: docNo,
        fromLabel: `ent:${entId}`,
        payload: {
          docNo,
          entId,
          fileName,
          sourceSha256: fileSha256,
          factorVersion,
          committedCount,
          activityIds: ids,
          status: 'SUBMITTED',
          submittedBy,
        },
      });
      chain = { txId: tr.txId, blockIndex: tr.blockIndex, blockHash: tr.blockHash, payloadHash: tr.payloadHash };
    } catch (e) {
      chain = { error: e.message };
    }
  }

  return {
    docNo,
    entId,
    fileName,
    fileSha256,
    factorVersion,
    committedCount,
    failedCount,
    ids,
    errors: errors.slice(0, 50),
    chain,
    nextStep: '批量台账已入库待双人复核队列并锚定原件指纹',
  };
}

module.exports = {
  MAX_FILE_BYTES,
  ERP_TEMPLATES,
  resolveErpTemplate,
  detectOutlierWarnings,
  getOcrStatus,
  setOcrAdapter,
  getSampleDocuments,
  parseXlsxWorkbook,
  parseDocument,
  commitDocumentToMrv,
  commitBatchToMrv,
};
