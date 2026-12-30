/**
 * edge-attestation.js —— 边缘数采节点 SM2 签章校验器 + Factor Pack SM3 完整性签名（HP-V3.7-CHAIN）
 * ==================================================================================
 * 复用项目内置国密 SM2/SM3 原语（gm-crypto.js + crypto/curve.js + crypto-utils.js），零外部依赖：
 *   1. 边缘数采载荷确定性规范化与 SM3 摘要（canonicalizeEdgePayload）
 *   2. 边缘网关 Sidecar / 模拟器国密 SM2 签名（signEdgePayload，兼容 PEM 与 64-hex 私钥）
 *   3. 服务端 Fail-Closed 防重放 + SM2 验签校验（verifyEdgePayloadSignature）
 *   4. Factor Pack 因子包按 code 稳定排序的 SM3 完整性哈希与常时间校验
 *      （computeFactorPackHash / verifyFactorPackIntegrity）
 *
 * @module blockchain/edge-attestation
 */
'use strict';

const crypto = require('crypto');
const gm = require('./gm-crypto');
const cu = require('./crypto-utils');
const C = require('../crypto/curve');

const DEFAULT_REPLAY_WINDOW_SEC = 300;
const HEX64_RE = /^[0-9a-fA-F]{64}$/;
const UNCOMPRESSED_PT_RE = /^04[0-9a-fA-F]{128}$/;

/* OID 1.2.840.10045.2.1 (id-ecPublicKey) & OID 1.2.156.10197.1.301 (SM2) */
const EC_PUBKEY_OID = Buffer.from([0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01]);
const SM2_OID = Buffer.from([0x06, 0x08, 0x2a, 0x81, 0x1c, 0xcf, 0x55, 0x01, 0x82, 0x2d]);

function derLen(n) {
  if (n < 0x80) return Buffer.from([n]);
  if (n < 0x100) return Buffer.from([0x81, n]);
  return Buffer.from([0x82, (n >> 8) & 0xff, n & 0xff]);
}

function derWrap(tag, parts) {
  const body = Buffer.isBuffer(parts) ? parts : Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), derLen(body.length), body]);
}

function derToPem(label, der) {
  const b64 = der.toString('base64').match(/.{1,64}/g).join('\n');
  return `-----BEGIN ${label}-----\n${b64}\n-----END ${label}-----\n`;
}

/** 将 SM2 私钥（支持 PEM 或 64-hex 标量）归一化为 OpenSSL SM2 PEM */
function toSm2PrivatePem(privateKey) {
  if (typeof privateKey !== 'string' || !privateKey.trim()) {
    throw new Error('SM2 私钥不能为空');
  }
  const s = privateKey.trim();
  if (s.includes('BEGIN')) return s;
  const clean = s.replace(/^0x/i, '');
  if (!HEX64_RE.test(clean)) {
    throw new Error('SM2 私钥格式非法：需 PEM 或 64 位十六进制标量');
  }
  const scalar = Buffer.from(clean, 'hex');
  const d = BigInt('0x' + clean);
  if (d <= 0n || d >= C.N) throw new Error('SM2 私钥标量越界');
  const der = derWrap(0x30, [
    derWrap(0x02, Buffer.from([0x01])),
    derWrap(0x04, scalar),
    derWrap(0xa0, SM2_OID),
  ]);
  return derToPem('EC PRIVATE KEY', der);
}

/** 将 SM2 公钥（支持 SPKI PEM 或 130-hex 未压缩点 04||X||Y）归一化为 OpenSSL SPKI PEM */
function toSm2PublicPem(publicKey) {
  if (typeof publicKey !== 'string' || !publicKey.trim()) {
    throw new Error('SM2 公钥不能为空');
  }
  const s = publicKey.trim();
  if (s.includes('BEGIN PUBLIC KEY')) return s;
  const clean = s.replace(/^0x/i, '').toUpperCase();
  if (!UNCOMPRESSED_PT_RE.test(clean)) {
    throw new Error('SM2 公钥格式非法：需 SPKI PEM 或 130 位未压缩点 hex（04||X||Y）');
  }
  // 校验点确实在 SM2 曲线上
  C.decodePoint(clean);
  const algId = derWrap(0x30, [EC_PUBKEY_OID, SM2_OID]);
  const bitStr = derWrap(0x03, Buffer.concat([Buffer.from([0x00]), Buffer.from(clean, 'hex')]));
  const spki = derWrap(0x30, [algId, bitStr]);
  return derToPem('PUBLIC KEY', spki);
}

/** 生成边缘设备 SM2 密钥对（同时提供 PEM 与原始 hex 标量/未压缩点） */
function generateEdgeDeviceKeyPair() {
  const privScalar = C.randomScalar();
  const privateKeyHex = C.HEX(privScalar).toLowerCase();
  const publicKeyHex = C.encodePoint(C.mul(privScalar, C.G));
  const privateKey = toSm2PrivatePem(privateKeyHex);
  const publicKey = toSm2PublicPem(publicKeyHex);
  return {
    suite: 'SM2',
    address: gm.sm2Address(publicKey),
    privateKey,
    publicKey,
    privateKeyHex,
    publicKeyHex,
  };
}

/**
 * 对边缘数采载荷做确定性键排序 JSON 规范化并计算国密 SM3 摘要。
 * @param {{deviceId:string, entId:number|string, period:string, timestamp:string|number, protocol:string, metrics:object}} payload
 * @returns {{canonical:string, payloadHash:string, normalized:object}}
 */
function canonicalizeEdgePayload(payload) {
  if (!payload || typeof payload !== 'object') {
    throw new Error('边缘数采 payload 必须为对象');
  }
  const normalized = {
    deviceId: String(payload.deviceId ?? '').trim(),
    entId: payload.entId === undefined || payload.entId === null ? null : Number(payload.entId),
    period: String(payload.period ?? '').trim(),
    timestamp: payload.timestamp ?? null,
    protocol: String(payload.protocol ?? '').trim().toUpperCase(),
    metrics: payload.metrics && typeof payload.metrics === 'object' ? payload.metrics : {},
  };
  if (!normalized.deviceId) throw new Error('payload.deviceId 必填');
  if (!normalized.protocol) throw new Error('payload.protocol 必填');

  const canonical = cu.stableStringify(normalized);
  const payloadHash = gm.available ? gm.sm3(canonical) : C.sm3Hex(canonical);
  return { canonical, payloadHash, normalized };
}

/**
 * 使用国密 SM2 对边缘数采载荷的 SM3 摘要签名，供边缘网关 Sidecar 与模拟器调用。
 * @param {object} payload
 * @param {string} privateKeyHex 支持 64 位 hex 私钥标量或 SM2 PEM 私钥
 * @returns {{payloadHash:string, signature:string, canonical:string, algorithm:string}}
 */
function signEdgePayload(payload, privateKeyHex) {
  const { canonical, payloadHash } = canonicalizeEdgePayload(payload);
  const privPem = toSm2PrivatePem(privateKeyHex);
  const signature = gm.sm2Sign(privPem, payloadHash);
  return {
    payloadHash,
    signature,
    canonical,
    algorithm: 'SM2-with-SM3',
  };
}

/** 将时间戳解析为毫秒数（兼容 ISO 字符串 / 毫秒时间戳 / 秒时间戳） */
function parseTimestampMs(ts) {
  if (typeof ts === 'number' && Number.isFinite(ts)) {
    return ts < 1e12 ? Math.round(ts * 1000) : Math.round(ts);
  }
  if (typeof ts === 'string' && ts.trim()) {
    const s = ts.trim();
    if (/^\d+(\.\d+)?$/.test(s)) {
      const n = Number(s);
      return n < 1e12 ? Math.round(n * 1000) : Math.round(n);
    }
    const parsed = Date.parse(s);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/**
 * 服务端 Fail-Closed 边缘数采签章校验器：
 *   1. 规范化并计算 SM3 payloadHash；
 *   2. 校验时间戳防重放窗口（默认 EDGE_INGEST_REPLAY_WINDOW_SEC || 300 秒）；
 *   3. 严格校验 SM2 签名与 payloadHash；
 *   4. 任一缺失、篡改、超时重放或伪造签名均 100% Fail-Closed 返回 { verified: false, reason, payloadHash }。
 */
function verifyEdgePayloadSignature({ payload, signature, publicKey, nowMs = Date.now(), maxSkewSec } = {}) {
  let payloadHash = null;
  try {
    const canon = canonicalizeEdgePayload(payload);
    payloadHash = canon.payloadHash;
  } catch (e) {
    return { verified: false, reason: `边缘载荷结构非法：${e.message}`, payloadHash: null };
  }

  if (!signature || typeof signature !== 'string' || signature.trim().length < 16) {
    return { verified: false, reason: '缺少有效的 SM2 签名 signature', payloadHash };
  }
  if (!publicKey || typeof publicKey !== 'string' || !publicKey.trim()) {
    return { verified: false, reason: '缺少边缘设备 SM2 公钥 publicKey', payloadHash };
  }

  const windowSec = maxSkewSec !== undefined && Number.isFinite(Number(maxSkewSec)) && Number(maxSkewSec) > 0
    ? Number(maxSkewSec)
    : (Number(process.env.EDGE_INGEST_REPLAY_WINDOW_SEC) || DEFAULT_REPLAY_WINDOW_SEC);

  const tsMs = parseTimestampMs(payload.timestamp);
  if (tsMs === null) {
    return { verified: false, reason: '缺少或非法的边缘采数 timestamp', payloadHash };
  }
  const skewSec = Math.abs(Number(nowMs) - tsMs) / 1000;
  if (skewSec > windowSec) {
    return {
      verified: false,
      reason: `边缘采数时间戳超出防重放窗口（偏差 ${skewSec.toFixed(1)}s > 上限 ${windowSec}s，疑似重放攻击）`,
      payloadHash,
      skewSec,
    };
  }

  let pubPem;
  try {
    pubPem = toSm2PublicPem(publicKey);
  } catch (e) {
    return { verified: false, reason: `SM2 公钥解析失败：${e.message}`, payloadHash };
  }

  let sigOk = false;
  try {
    sigOk = gm.sm2Verify(pubPem, payloadHash, signature.trim());
  } catch {
    sigOk = false;
  }
  if (!sigOk) {
    return {
      verified: false,
      reason: 'SM2 边缘设备签名校验失败（指标数值疑似被篡改或签名伪造）',
      payloadHash,
    };
  }

  const verifiedAt = new Date(Number(nowMs)).toISOString();
  const attestationHash = C.hashHex(
    'carbonchain-hub/edge-attestation/v1',
    payloadHash,
    signature.trim(),
    pubPem,
  );
  return {
    verified: true,
    payloadHash,
    attestationHash,
    verifiedAt,
    skewSec,
  };
}

/**
 * 计算 Factor Pack 因子包的确定性国密 SM3 完整性哈希（按 factor.code 稳定排序）。
 * @param {{packId:string, version:string, sourceDoc:string, effectiveFrom:string, factors:Array<object>}} pack
 * @returns {string} 64 位小写 SM3 hex
 */
function computeFactorPackHash({ packId, version, sourceDoc, effectiveFrom, factors } = {}) {
  if (!packId || !version) {
    throw new Error('Factor Pack 的 packId 与 version 必填');
  }
  if (!Array.isArray(factors) || !factors.length) {
    throw new Error('Factor Pack 的 factors 必须为非空数组');
  }
  const sortedFactors = [...factors].sort((a, b) => {
    const ca = String((a && a.code) || '');
    const cb = String((b && b.code) || '');
    return ca < cb ? -1 : (ca > cb ? 1 : 0);
  });
  const canonical = cu.stableStringify({
    packId: String(packId),
    version: String(version),
    sourceDoc: String(sourceDoc || ''),
    effectiveFrom: String(effectiveFrom || ''),
    factors: sortedFactors,
  });
  return gm.available ? gm.sm3(canonical) : C.sm3Hex(canonical);
}

/**
 * 常时间校验 Factor Pack 完整性哈希（防止因子被私自篡改）。
 * @param {object} pack
 * @param {string} expectedHash 64 位 SM3 十六进制哈希
 * @returns {{ok:boolean, actualHash:string|null, expectedHash:string, reason:string}}
 */
function verifyFactorPackIntegrity(pack, expectedHash) {
  const exp = String(expectedHash || '').trim().toLowerCase();
  if (!HEX64_RE.test(exp)) {
    return { ok: false, actualHash: null, expectedHash: exp, reason: 'expectedHash 必须为 64 位 SM3 十六进制摘要' };
  }
  let actualHash;
  try {
    actualHash = computeFactorPackHash(pack);
  } catch (e) {
    return { ok: false, actualHash: null, expectedHash: exp, reason: `Factor Pack 结构非法：${e.message}` };
  }
  const bAct = Buffer.from(actualHash, 'utf8');
  const bExp = Buffer.from(exp, 'utf8');
  const ok = bAct.length === bExp.length && crypto.timingSafeEqual(bAct, bExp);
  return {
    ok,
    actualHash,
    expectedHash: exp,
    reason: ok ? 'Factor Pack SM3 完整性校验通过' : 'Factor Pack SM3 完整性哈希失配（排放因子疑似被篡改）',
  };
}

module.exports = {
  DEFAULT_REPLAY_WINDOW_SEC,
  generateEdgeDeviceKeyPair,
  toSm2PrivatePem,
  toSm2PublicPem,
  canonicalizeEdgePayload,
  signEdgePayload,
  verifyEdgePayloadSignature,
  computeFactorPackHash,
  verifyFactorPackIntegrity,
};
