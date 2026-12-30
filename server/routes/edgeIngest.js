/**
 * routes/edgeIngest.js —— V3.7 Webhook / MQTT / OPC-UA 边缘签名数采接入端（HP-V3.7-BE）
 * ==================================================================================
 * 挂载点：`/api/edge`（须位于 routes/international.js 之前）
 *   POST /api/edge/webhook/ingest   接收工厂边缘 Sidecar SM2 签名数采载荷（验签 + 防重放）
 *   GET  /api/edge/ingest-logs      查询边缘数采验签与入账日志（ENTERPRISE / ADMIN）
 *
 * @module routes/edgeIngest
 */
'use strict';

const crypto = require('crypto');
const express = require('express');
const db = require('../db');
const cu = require('../blockchain/crypto-utils');
const gm = require('../blockchain/gm-crypto');
const { authRequired, requireRole, ok, fail, wrap } = require('../middleware/auth');
const { rateLimit } = require('../middleware/rate-limit');

const router = express.Router();

const REPLAY_WINDOW_MS = 5 * 60 * 1000; // ±5 分钟时间戳防重放窗口
const memLogs = [];
const seenReplayKeys = new Map(); // key -> expiresAtMs
let schemaReady = false;

const edgeWebhookLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  keyFn: (req) => `edge|${req.ip}`,
  message: '边缘数采推送频率超限，请稍后再试',
});

function tryLoadEdgeAttestation() {
  try {
    return require('../blockchain/edge-attestation');
  } catch (e) {
    return null;
  }
}

function canonicalEdgePayload(body) {
  return cu.stableStringify({
    deviceId: String(body.deviceId || ''),
    entId: body.entId === undefined || body.entId === null ? null : Number(body.entId),
    period: String(body.period || ''),
    timestamp: body.timestamp,
    protocol: String(body.protocol || 'WEBHOOK').toUpperCase(),
    metrics: Array.isArray(body.metrics)
      ? body.metrics.map((m) => ({
        sourceCode: String((m && m.sourceCode) || '').toUpperCase(),
        sourceName: String((m && m.sourceName) || ''),
        value: Number(m && m.value),
        unit: String((m && m.unit) || ''),
      }))
      : [],
  });
}

function parseTimestampMs(ts) {
  if (typeof ts === 'number' && Number.isFinite(ts)) {
    return ts < 1e12 ? ts * 1000 : ts;
  }
  const s = String(ts || '').trim();
  if (!s) return NaN;
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    return n < 1e12 ? n * 1000 : n;
  }
  return Date.parse(s);
}

function cleanupReplayCache(nowMs) {
  for (const [k, exp] of seenReplayKeys.entries()) {
    if (nowMs > exp) seenReplayKeys.delete(k);
  }
}

/**
 * 校验边缘载荷 SM2 签名与时间防重放窗口。
 * 优先委托给 server/blockchain/edge-attestation.js；若尚未加载则使用内置 gm-crypto.js SM2-with-SM3 校验。
 */
function verifyEdgeSignature(body = {}) {
  const payload = {
    deviceId: body.deviceId,
    entId: body.entId,
    period: body.period,
    timestamp: body.timestamp,
    protocol: body.protocol || 'WEBHOOK',
    metrics: body.metrics,
  };
  const signature = String(body.signature || '').trim();
  const publicKey = String(body.publicKey || '').trim();

  const ea = tryLoadEdgeAttestation();
  if (ea && typeof ea.verifyEdgePayloadSignature === 'function') {
    const res = ea.verifyEdgePayloadSignature({ payload, signature, publicKey });
    if (!res || !res.verified) {
      return { ok: false, reason: (res && res.reason) || 'SM2 边缘签名校验失败' };
    }
    const nowMs = Date.now();
    cleanupReplayCache(nowMs);
    const replayKey = `${String(payload.deviceId || '')}|${String(payload.timestamp || '')}|${signature.slice(0, 64)}`;
    if (seenReplayKeys.has(replayKey)) {
      return { ok: false, reason: '检测到重复签名重放攻击（Replay Detected），已拦截' };
    }
    seenReplayKeys.set(replayKey, nowMs + REPLAY_WINDOW_MS);
    return {
      ok: true,
      attestationHash: res.attestationHash || res.payloadHash,
      payloadHash: res.payloadHash,
      algorithm: 'SM2-with-SM3',
    };
  }

  const deviceId = String(body.deviceId || '').trim();
  const metrics = Array.isArray(body.metrics) ? body.metrics : [];

  if (!deviceId) return { ok: false, reason: '缺少 deviceId' };
  if (!metrics.length) return { ok: false, reason: 'metrics 不能为空数组' };
  if (!publicKey || !signature) return { ok: false, reason: '缺少 SM2 publicKey 或 signature' };

  const tsMs = parseTimestampMs(body.timestamp);
  const nowMs = Date.now();
  if (!Number.isFinite(tsMs) || Math.abs(nowMs - tsMs) > REPLAY_WINDOW_MS) {
    return { ok: false, reason: '时间戳超出 ±5 分钟防重放窗口，拒绝接入' };
  }

  cleanupReplayCache(nowMs);
  const replayKey = `${deviceId}|${tsMs}|${signature.slice(0, 64)}`;
  if (seenReplayKeys.has(replayKey)) {
    return { ok: false, reason: '检测到重复签名重放攻击（Replay Detected），已拦截' };
  }

  const canonical = canonicalEdgePayload(body);
  const attestationHash = gm.available
    ? gm.sm3(canonical)
    : crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');

  let sigValid = false;
  try {
    sigValid = gm.sm2Verify(publicKey, attestationHash, signature);
  } catch (e) {
    return { ok: false, reason: `SM2 验签异常：${e.message}` };
  }
  if (!sigValid) {
    return { ok: false, reason: 'SM2 签名校验失败：载荷可能被篡改或公钥不匹配' };
  }

  seenReplayKeys.set(replayKey, nowMs + REPLAY_WINDOW_MS);
  return {
    ok: true,
    attestationHash,
    canonicalBytes: Buffer.byteLength(canonical, 'utf8'),
    algorithm: 'SM2-with-SM3',
  };
}

/**
 * 供模拟器与单测使用的同构 SM2 签名辅助函数。
 */
function signEdgePayload(payloadWithoutSig, privateKeyPem) {
  const ea = tryLoadEdgeAttestation();
  if (ea && typeof ea.signEdgePayload === 'function') {
    const out = ea.signEdgePayload(payloadWithoutSig, privateKeyPem);
    return {
      signature: out.signature,
      attestationHash: out.payloadHash,
      payloadHash: out.payloadHash,
      canonical: out.canonical,
    };
  }
  const canonical = canonicalEdgePayload(payloadWithoutSig);
  const attestationHash = gm.available
    ? gm.sm3(canonical)
    : crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
  const signature = gm.sm2Sign(privateKeyPem, attestationHash);
  return { signature, attestationHash, payloadHash: attestationHash, canonical };
}

async function ensureSchema() {
  if (schemaReady) return true;
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS edge_ingest_log (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        ingest_id VARCHAR(48) NOT NULL UNIQUE,
        device_id VARCHAR(80) NOT NULL,
        ent_id BIGINT NULL,
        period VARCHAR(20) NULL,
        protocol VARCHAR(32) NOT NULL DEFAULT 'WEBHOOK',
        metric_count INT NOT NULL DEFAULT 0,
        verified TINYINT(1) NOT NULL DEFAULT 0,
        attestation_hash VARCHAR(64) NULL,
        reason VARCHAR(300) NULL,
        payload_json TEXT NULL,
        received_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_edge_ent (ent_id, received_at),
        INDEX idx_edge_dev (device_id, received_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);
    schemaReady = true;
    return true;
  } catch (e) {
    return false;
  }
}

async function recordIngestLog(entry) {
  memLogs.unshift(entry);
  if (memLogs.length > 500) memLogs.length = 500;
  if (await ensureSchema()) {
    try {
      await db.query(
        `INSERT INTO edge_ingest_log
          (ingest_id, device_id, ent_id, period, protocol, metric_count, verified, attestation_hash, reason, payload_json)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
        [
          entry.ingestId, entry.deviceId, entry.entId, entry.period, entry.protocol,
          entry.metricCount, entry.verified ? 1 : 0, entry.attestationHash, entry.reason,
          JSON.stringify(entry.metrics || []),
        ]
      );
    } catch (e) { /* memory fallback */ }
  }
}

/**
 * 核心处理函数（便于单元测试直接调用）。
 */
async function verifyAndIngestPayload(body = {}) {
  const deviceId = String(body.deviceId || 'UNKNOWN').trim().slice(0, 80);
  const entId = body.entId !== undefined && body.entId !== null && body.entId !== '' ? Number(body.entId) : null;
  const period = body.period ? String(body.period).trim().slice(0, 20) : null;
  const protocol = String(body.protocol || 'WEBHOOK').trim().toUpperCase().slice(0, 32);
  const metrics = Array.isArray(body.metrics) ? body.metrics : [];
  const ingestId = `EDGE-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
  const receivedAt = new Date().toISOString();

  const vr = verifyEdgeSignature(body);
  const verified = Boolean(vr && (vr.ok || vr.valid));
  const attestationHash = verified ? (vr.attestationHash || vr.hash || null) : null;
  const reason = verified ? 'SM2 边缘签名与防重放校验通过' : String((vr && vr.reason) || '边缘签名校验失败');

  const logEntry = {
    ingestId,
    deviceId,
    entId,
    period,
    protocol,
    metricCount: metrics.length,
    verified,
    attestationHash,
    reason,
    metrics,
    receivedAt,
  };
  await recordIngestLog(logEntry);

  return {
    status: verified ? 200 : 401,
    verified,
    entry: logEntry,
  };
}

/** 边缘网关 Webhook 签名数采接入端点 */
router.post('/webhook/ingest', edgeWebhookLimiter, wrap(async (req, res) => {
  const result = await verifyAndIngestPayload(req.body || {});
  if (!result.verified) {
    return res.status(401).json({
      code: 401,
      message: result.entry.reason,
      data: {
        ingestId: result.entry.ingestId,
        deviceId: result.entry.deviceId,
        verified: false,
        reason: result.entry.reason,
        receivedAt: result.entry.receivedAt,
      },
    });
  }
  ok(res, {
    ingestId: result.entry.ingestId,
    deviceId: result.entry.deviceId,
    entId: result.entry.entId,
    period: result.entry.period,
    protocol: result.entry.protocol,
    metricCount: result.entry.metricCount,
    verified: true,
    attestationHash: result.entry.attestationHash,
    receivedAt: result.entry.receivedAt,
  }, '边缘签名数采载荷验签通过并已可信入账');
}));

/** 查询最近边缘推送日志（ENTERPRISE 仅看本企，ADMIN 看全域） */
router.get('/ingest-logs', authRequired, requireRole('ENTERPRISE', 'ADMIN'), wrap(async (req, res) => {
  const entId = req.user.role === 'ENTERPRISE' ? Number(req.user.orgId) : (req.query.entId ? Number(req.query.entId) : null);
  const limit = Math.max(1, Math.min(200, Number(req.query.limit) || 50));

  if (await ensureSchema()) {
    try {
      const where = entId ? 'WHERE ent_id = ?' : '';
      const rows = await db.query(
        `SELECT ingest_id, device_id, ent_id, period, protocol, metric_count, verified, attestation_hash, reason, received_at
           FROM edge_ingest_log ${where}
          ORDER BY id DESC LIMIT ?`,
        entId ? [entId, limit] : [limit]
      );
      if (rows && rows.length) {
        return ok(res, {
          count: rows.length,
          items: rows.map((r) => ({
            ingestId: r.ingest_id,
            deviceId: r.device_id,
            entId: r.ent_id === null ? null : Number(r.ent_id),
            period: r.period,
            protocol: r.protocol,
            metricCount: Number(r.metric_count || 0),
            verified: !!r.verified,
            attestationHash: r.attestation_hash,
            reason: r.reason,
            receivedAt: r.received_at ? new Date(r.received_at).toISOString() : null,
          })),
        });
      }
    } catch (e) { /* fallback */ }
  }

  const filtered = memLogs
    .filter((x) => !entId || Number(x.entId) === entId)
    .slice(0, limit)
    .map(({ metrics, ...rest }) => rest);
  ok(res, { count: filtered.length, items: filtered });
}));

router.verifyEdgeSignature = verifyEdgeSignature;
router.signEdgePayload = signEdgePayload;
router.verifyAndIngestPayload = verifyAndIngestPayload;
module.exports = router;
