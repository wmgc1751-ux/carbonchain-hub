/**
 * rfc3161-witness.js —— 外部 RFC 3161 TSA 双重见证通道（HP-V3.6-CHAIN）
 * ==================================================================================
 * 解决什么问题：
 *   单机/联盟链在“L3 物理隔离账本”之外，增加独立第三方中立时间戳机构（RFC 3161 TSA）
 *   双重见证：仅将 32 字节区块/批次 Merkle 根哈希以标准 ASN.1 DER TimeStampReq 形式
 *   推送至外部 TSA（绝不外发任何企业业务明文），获取不可抵赖的外部时间锚点回执。
 *
 * 严格诚实降级原则：
 *   · 未配置 TSA_ENDPOINT_URL、网络超时/不可达、HTTP 非 2xx、或 TSA 返回非
 *     granted(0)/grantedWithMods(1) 时，严禁伪造回执，一律诚实返回
 *     `witnessMode: 'local-only'` 与明确 `tsaReason`。
 *   · 仅当真实收到合法 RFC 3161 DER TimeStampResp 且 PKIStatus ∈ {0, 1} 时，
 *     返回 `witnessMode: 'rfc3161-tsa'` 及 `tsaReceiptHash` / `anchoredAt`。
 *
 * 环境变量：
 *   - TSA_ENDPOINT_URL（兼容 EXTERNAL_WITNESS_TSA_URL），如 https://freetsa.org/tsr
 *   - TSA_TIMEOUT_MS（默认 5000，范围 1000~30000）
 *   - TSA_AUTH_TOKEN（可选 Bearer 令牌）
 *
 * @module blockchain/rfc3161-witness
 */
'use strict';

const crypto = require('crypto');
const gm = require('./gm-crypto');

const STATUS_NAMES = Object.freeze({
  0: 'granted',
  1: 'grantedWithMods',
  2: 'rejection',
  3: 'waiting',
  4: 'revocationWarning',
  5: 'revocationNotification',
});

/** 进程内最近一次成功见证状态缓存（按当前配置的 TSA_ENDPOINT_URL 对齐） */
let lastSuccessWitness = null;

function getTsaConfig() {
  const url = String(process.env.TSA_ENDPOINT_URL || process.env.EXTERNAL_WITNESS_TSA_URL || '').trim();
  const token = String(process.env.TSA_AUTH_TOKEN || process.env.EXTERNAL_WITNESS_TSA_TOKEN || '').trim();
  const rawTimeout = Number(process.env.TSA_TIMEOUT_MS || process.env.EXTERNAL_WITNESS_TIMEOUT_MS || 5000);
  const timeoutMs = Number.isFinite(rawTimeout) ? Math.min(Math.max(rawTimeout, 1000), 30000) : 5000;
  return {
    tsaConfigured: Boolean(url),
    tsaUrl: url || null,
    token: token || null,
    timeoutMs,
  };
}

function derLength(len) {
  if (len < 0x80) return Buffer.from([len]);
  if (len < 0x100) return Buffer.from([0x81, len]);
  return Buffer.from([0x82, (len >> 8) & 0xff, len & 0xff]);
}

function derWrap(tag, content) {
  const body = Buffer.isBuffer(content) ? content : Buffer.concat(content);
  return Buffer.concat([Buffer.from([tag]), derLength(body.length), body]);
}

function derPositiveInt(buf) {
  let b = buf;
  while (b.length > 1 && b[0] === 0x00) b = b.subarray(1);
  if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0x00]), b]);
  return derWrap(0x02, b);
}

/**
 * 构造标准 RFC 3161 §2.4.1 ASN.1 DER TimeStampReq（SHA-256 MessageImprint, certReq=true）。
 * @param {string} merkleRootHex 64 位十六进制 SHA-256 摘要
 * @param {{nonce?: Buffer}} [opts]
 * @returns {Buffer}
 */
function buildTimeStampReq(merkleRootHex, opts = {}) {
  const clean = String(merkleRootHex || '').trim().replace(/^0x/i, '');
  if (!/^[0-9a-fA-F]{64}$/.test(clean)) {
    throw new Error('merkleRootHex 必须为 64 位十六进制摘要');
  }
  const digestBuf = Buffer.from(clean, 'hex');
  const sha256Oid = Buffer.from([0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x02, 0x01]);
  const asnNull = Buffer.from([0x05, 0x00]);
  const algId = derWrap(0x30, [sha256Oid, asnNull]);
  const hashedMsg = derWrap(0x04, digestBuf);
  const msgImprint = derWrap(0x30, [algId, hashedMsg]);

  const version = Buffer.from([0x02, 0x01, 0x01]); // v1(1)
  const nonceBytes = Buffer.isBuffer(opts.nonce) && opts.nonce.length > 0
    ? opts.nonce
    : crypto.randomBytes(8);
  const nonceField = derPositiveInt(nonceBytes);
  const certReqTrue = Buffer.from([0x01, 0x01, 0xff]);

  return derWrap(0x30, [version, msgImprint, nonceField, certReqTrue]);
}

function readDerTlv(buf, offset) {
  if (!Buffer.isBuffer(buf) || offset + 2 > buf.length) return null;
  const tag = buf[offset];
  const lenByte = buf[offset + 1];
  let length = 0;
  let headerLen = 2;
  if ((lenByte & 0x80) === 0) {
    length = lenByte;
  } else {
    const numOctets = lenByte & 0x7f;
    if (numOctets === 0 || numOctets > 4 || offset + 2 + numOctets > buf.length) return null;
    for (let i = 0; i < numOctets; i++) {
      length = (length << 8) | buf[offset + 2 + i];
    }
    headerLen = 2 + numOctets;
  }
  const valueStart = offset + headerLen;
  const valueEnd = valueStart + length;
  if (valueEnd > buf.length) return null;
  return { tag, length, headerLen, valueStart, valueEnd };
}

/**
 * 解析 RFC 3161 §2.4.2 TimeStampResp 中的 PKIStatus。
 * 仅 0 (granted) 与 1 (grantedWithMods) 视为有效授信回执。
 */
function parseTimeStampResp(derBuf) {
  const outer = readDerTlv(derBuf, 0);
  if (!outer || outer.tag !== 0x30) {
    return { validDer: false, granted: false, pkiStatus: null, statusName: 'INVALID_OUTER_SEQUENCE' };
  }
  const statusInfo = readDerTlv(derBuf, outer.valueStart);
  if (!statusInfo || statusInfo.tag !== 0x30 || statusInfo.valueEnd > outer.valueEnd) {
    return { validDer: false, granted: false, pkiStatus: null, statusName: 'INVALID_PKI_STATUS_INFO' };
  }
  const statusInt = readDerTlv(derBuf, statusInfo.valueStart);
  if (!statusInt || statusInt.tag !== 0x02 || statusInt.length < 1 || statusInt.length > 4 || statusInt.valueEnd > statusInfo.valueEnd) {
    return { validDer: false, granted: false, pkiStatus: null, statusName: 'INVALID_PKI_STATUS_INT' };
  }
  let val = 0;
  for (let i = statusInt.valueStart; i < statusInt.valueEnd; i++) {
    val = (val << 8) | derBuf[i];
  }
  const granted = val === 0 || val === 1;
  return {
    validDer: true,
    granted,
    pkiStatus: val,
    statusName: STATUS_NAMES[val] || `unknown(${val})`,
  };
}

function hashReceipt(buf) {
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  const sm3 = gm.available ? gm.sm3(buf) : sha256;
  return { tsaReceiptHash: sm3, tsaReceiptSha256: sha256 };
}

/**
 * 发起真实 RFC 3161 HTTP POST 锚定区块/批次 Merkle 根哈希。
 * 任何未配置、断网、非 2xx 或非 granted(0)/grantedWithMods(1) 场景均严格诚实降级为 local-only。
 *
 * @param {string} merkleRootHex 64 位十六进制 Merkle 根哈希
 * @param {{tsaUrl?:string, timeoutMs?:number, token?:string}} [opts]
 */
async function anchorMerkleRootWithTsa(merkleRootHex, opts = {}) {
  const envCfg = getTsaConfig();
  const tsaUrl = opts.tsaUrl !== undefined ? (String(opts.tsaUrl || '').trim() || null) : envCfg.tsaUrl;
  const tsaConfigured = Boolean(tsaUrl);
  const timeoutMs = opts.timeoutMs !== undefined
    ? Math.min(Math.max(Number(opts.timeoutMs) || 5000, 1000), 30000)
    : envCfg.timeoutMs;
  const token = opts.token !== undefined ? (String(opts.token || '').trim() || null) : envCfg.token;

  if (!tsaConfigured) {
    return {
      witnessMode: 'local-only',
      tsaConfigured: false,
      tsaUrl: null,
      tsaStatus: null,
      tsaReceiptHash: null,
      anchoredAt: null,
      tsaReason: '未配置 TSA_ENDPOINT_URL，当前仅启用本地 L3 物理隔离账本见证',
    };
  }

  let derReq;
  try {
    derReq = buildTimeStampReq(merkleRootHex);
  } catch (e) {
    return {
      witnessMode: 'local-only',
      tsaConfigured: true,
      tsaUrl,
      tsaStatus: null,
      tsaReceiptHash: null,
      anchoredAt: null,
      tsaReason: `RFC 3161 请求构造失败：${e.message}`,
    };
  }

  try {
    const headers = {
      'Content-Type': 'application/timestamp-query',
      Accept: 'application/timestamp-reply',
    };
    if (token) headers.Authorization = `Bearer ${token}`;

    const resp = await fetch(tsaUrl, {
      method: 'POST',
      headers,
      body: derReq,
      signal: AbortSignal.timeout(timeoutMs),
    });

    const respBuf = Buffer.from(await resp.arrayBuffer());
    if (!resp.ok) {
      return {
        witnessMode: 'local-only',
        tsaConfigured: true,
        tsaUrl,
        tsaStatus: `HTTP_${resp.status}`,
        tsaReceiptHash: null,
        anchoredAt: null,
        tsaReason: `TSA 端点返回 HTTP ${resp.status}，已诚实降级为 local-only`,
      };
    }

    const pki = parseTimeStampResp(respBuf);
    if (!pki.validDer) {
      return {
        witnessMode: 'local-only',
        tsaConfigured: true,
        tsaUrl,
        tsaStatus: pki.statusName,
        tsaReceiptHash: null,
        anchoredAt: null,
        tsaReason: `TSA 响应非合法 ASN.1 DER TimeStampResp（${pki.statusName}），已诚实降级为 local-only`,
      };
    }
    if (!pki.granted) {
      return {
        witnessMode: 'local-only',
        tsaConfigured: true,
        tsaUrl,
        tsaStatus: pki.statusName,
        pkiStatus: pki.pkiStatus,
        tsaReceiptHash: null,
        anchoredAt: null,
        tsaReason: `TSA 拒绝签发时间戳（PKIStatus=${pki.statusName}(${pki.pkiStatus})），严禁伪造回执`,
      };
    }

    const { tsaReceiptHash, tsaReceiptSha256 } = hashReceipt(respBuf);
    const anchoredAt = new Date().toISOString();
    const record = {
      witnessMode: 'rfc3161-tsa',
      tsaConfigured: true,
      tsaUrl,
      tsaStatus: pki.statusName,
      pkiStatus: pki.pkiStatus,
      tsaReceiptHash,
      tsaReceiptSha256,
      receiptBytes: respBuf.length,
      receiptBase64: respBuf.toString('base64'),
      anchoredAt,
      tsaReason: null,
    };
    lastSuccessWitness = {
      tsaUrl,
      tsaStatus: pki.statusName,
      tsaReceiptHash,
      anchoredAt,
    };
    return record;
  } catch (e) {
    return {
      witnessMode: 'local-only',
      tsaConfigured: true,
      tsaUrl,
      tsaStatus: 'NETWORK_ERROR',
      tsaReceiptHash: null,
      anchoredAt: null,
      tsaReason: `TSA 网络请求失败或超时（${timeoutMs}ms）：${e.message}`,
    };
  }
}

/**
 * 向上暴露标准见证状态字段（供链状态接口与前端徽标直接读取）：
 * { witnessMode, tsaConfigured, tsaUrl, tsaStatus, tsaReceiptHash, anchoredAt, tsaReason }
 */
function getWitnessStatus() {
  const cfg = getTsaConfig();
  if (!cfg.tsaConfigured) {
    return {
      witnessMode: 'local-only',
      tsaConfigured: false,
      tsaUrl: null,
      tsaStatus: null,
      tsaReceiptHash: null,
      anchoredAt: null,
      tsaReason: '未配置 TSA_ENDPOINT_URL，当前仅启用本地 L3 物理隔离账本见证',
    };
  }
  if (lastSuccessWitness && lastSuccessWitness.tsaUrl === cfg.tsaUrl) {
    return {
      witnessMode: 'rfc3161-tsa',
      tsaConfigured: true,
      tsaUrl: cfg.tsaUrl,
      tsaStatus: lastSuccessWitness.tsaStatus,
      tsaReceiptHash: lastSuccessWitness.tsaReceiptHash,
      anchoredAt: lastSuccessWitness.anchoredAt,
      tsaReason: null,
    };
  }
  return {
    witnessMode: 'local-only',
    tsaConfigured: true,
    tsaUrl: cfg.tsaUrl,
    tsaStatus: 'PENDING_FIRST_ANCHOR',
    tsaReceiptHash: null,
    anchoredAt: null,
    tsaReason: '已配置 TSA_ENDPOINT_URL，等待首次外部 RFC 3161 时间戳锚定完成',
  };
}

function resetWitnessStatusForTest() {
  lastSuccessWitness = null;
}

module.exports = {
  getTsaConfig,
  buildTimeStampReq,
  parseTimeStampResp,
  anchorMerkleRootWithTsa,
  getWitnessStatus,
  resetWitnessStatusForTest,
};
