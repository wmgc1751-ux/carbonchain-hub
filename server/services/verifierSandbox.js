/**
 * verifierSandbox.js —— V3.0 免费只读核查员沙箱（ISO 14064-3 CAR/CL 整改闭环，HP-V3-02）
 * ==================================================================================
 * 业务价值（合规零冲突）：
 *   · 不向持牌核查机构提供返佣，而是提供免费的只读核查沙箱；
 *   · 企业按批次生成临时核查码（默认 7 天过期），核查员无需常规平台账号即可凭码只读查看
 *     5% 实质性阈值（Materiality Threshold）、不确定度评估与分源底稿；
 *   · 核查员可直接打标 CAR（不符合项）/ CL（澄清项）/ VERIFIED（核查确认），
 *     企业提交整改凭证后闭环关闭，全程留存 ISO 14064-3 时间戳审计轨迹。
 *
 * @module services/verifierSandbox
 */
'use strict';

const crypto = require('crypto');
const db = require('../db');

const DEFAULT_EXPIRES_DAYS = 7;
const MAX_EXPIRES_DAYS = 30;
const MATERIALITY_THRESHOLD_PCT = 5.0;
const VALID_FINDING_TYPES = new Set(['CAR', 'CL', 'VERIFIED']);

/* 内存态回退存储（用于无库单元测试或离线演示态，数据库在线时优先走 MySQL/TiDB） */
const memTokens = new Map();
const memFindings = new Map(); // code -> Array<finding>
let schemaReady = false;

function makeErr(message, status = 400) {
  const e = new Error(message);
  e.status = status;
  return e;
}

async function ensureSchema() {
  if (schemaReady) return true;
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS verifier_sandbox_token (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        access_code VARCHAR(40) NOT NULL UNIQUE,
        verifier_key VARCHAR(64) NOT NULL,
        ent_id BIGINT NOT NULL,
        batch_no VARCHAR(64) NULL,
        year INT NOT NULL,
        verifier_org VARCHAR(120) NULL,
        created_by VARCHAR(64) NULL,
        note VARCHAR(300) NULL,
        status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
        expires_at DATETIME NOT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_vsb_ent (ent_id, year)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);
    /* 兼容旧表：幂等补充 verifier_key 与核查员 SM2 公钥认领列（V3.3 Top 3） */
    await db.query('ALTER TABLE verifier_sandbox_token ADD COLUMN verifier_key VARCHAR(64) NULL AFTER access_code').catch(() => {});
    await db.query('ALTER TABLE verifier_sandbox_token ADD COLUMN claimed_verifier_name VARCHAR(80) NULL').catch(() => {});
    await db.query('ALTER TABLE verifier_sandbox_token ADD COLUMN accreditation_no VARCHAR(80) NULL').catch(() => {});
    await db.query('ALTER TABLE verifier_sandbox_token ADD COLUMN verifier_pub_key VARCHAR(256) NULL').catch(() => {});
    await db.query('ALTER TABLE verifier_sandbox_token ADD COLUMN claim_receipt VARCHAR(64) NULL').catch(() => {});
    await db.query('ALTER TABLE verifier_sandbox_token ADD COLUMN claimed_at DATETIME NULL').catch(() => {});
    await db.query('ALTER TABLE verifier_sandbox_token ADD COLUMN access_count INT NOT NULL DEFAULT 0').catch(() => {});
    await db.query('ALTER TABLE verifier_sandbox_token ADD COLUMN last_access_ip VARCHAR(64) NULL').catch(() => {});
    await db.query('ALTER TABLE verifier_sandbox_token ADD COLUMN last_access_at DATETIME NULL').catch(() => {});
    await db.query(`
      CREATE TABLE IF NOT EXISTS verifier_sandbox_finding (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        finding_no VARCHAR(48) NOT NULL UNIQUE,
        access_code VARCHAR(40) NOT NULL,
        ent_id BIGINT NOT NULL,
        finding_type VARCHAR(16) NOT NULL,
        status VARCHAR(20) NOT NULL DEFAULT 'OPEN',
        title VARCHAR(160) NOT NULL,
        description TEXT NULL,
        source_code VARCHAR(40) NULL,
        materiality_impact_tco2 DECIMAL(16,4) NULL,
        verifier_name VARCHAR(80) NULL,
        verifier_org VARCHAR(120) NULL,
        resolution_note TEXT NULL,
        evidence_sha256 VARCHAR(64) NULL,
        closed_by VARCHAR(80) NULL,
        closed_at DATETIME NULL,
        audit_trail TEXT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_vsbf_code (access_code)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);
    schemaReady = true;
    return true;
  } catch (e) {
    return false;
  }
}

function generateAccessCode() {
  return `VSB-${crypto.randomBytes(8).toString('hex').toUpperCase()}`;
}

function generateVerifierKey() {
  return `VK-${crypto.randomBytes(12).toString('hex').toUpperCase()}`;
}

function generateClaimReceipt() {
  return `CLM-${crypto.randomBytes(12).toString('hex').toUpperCase()}`;
}

function safeTimingEqual(a, b) {
  const s1 = String(a || '').trim();
  const s2 = String(b || '').trim();
  if (!s1 || !s2) return false;
  const b1 = Buffer.from(s1, 'utf8');
  const b2 = Buffer.from(s2, 'utf8');
  return b1.length === b2.length && crypto.timingSafeEqual(b1, b2);
}

function assertVerifierKey(tok, providedKey) {
  const got = String(providedKey || '').trim();
  if (!got) {
    throw makeErr('缺少核查员专属密钥 verifierKey 或认领凭据 claimReceipt，禁止未授权创建或关闭核查发现项（严禁企业自关 CAR）', 403);
  }
  /* V3.4 权责彻底隔离：一旦核查员完成公钥认领（claimedAt 非空），立即废止原企业侧 verifierKey，
   * 仅认可核查员独立持有的 claimReceipt，彻底堵死企业用旧密钥自关 CAR。 */
  if (tok && tok.claimedAt) {
    if (!safeTimingEqual(tok.claimReceipt, got)) {
      throw makeErr('该核查邀请码已由第三方核查员认领绑定，原 verifierKey 已自动废止，仅核查员可凭 claimReceipt 操作（403）', 403);
    }
    return;
  }
  const matchOriginal = safeTimingEqual(tok && tok.verifierKey, got);
  if (!matchOriginal) {
    throw makeErr('核查员专属密钥 verifierKey 不匹配，拒绝操作（403）', 403);
  }
}

function generateFindingNo(type) {
  return `${type}-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
}

/**
 * 企业/管理员生成临时只读核查访问码（默认 7 天过期）。
 */
async function createToken(p = {}) {
  const entId = Number(p.entId);
  if (!Number.isInteger(entId) || entId <= 0) throw makeErr('entId 必须为正整数', 400);
  const year = Number(p.year) || new Date().getFullYear();
  const daysRaw = p.expiresInDays === undefined ? DEFAULT_EXPIRES_DAYS : Number(p.expiresInDays);
  if (!Number.isFinite(daysRaw) || daysRaw < 1 || daysRaw > MAX_EXPIRES_DAYS) {
    throw makeErr(`expiresInDays 必须为 1~${MAX_EXPIRES_DAYS} 天`, 400);
  }

  const code = generateAccessCode();
  const verifierKey = generateVerifierKey();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + daysRaw * 86400 * 1000);
  const batchNo = p.batchNo ? String(p.batchNo).trim().slice(0, 64) : null;
  const verifierOrg = p.verifierOrg ? String(p.verifierOrg).trim().slice(0, 120) : '外部第三方核查机构';
  const createdBy = String(p.createdBy || 'enterprise').slice(0, 64);
  const note = p.note ? String(p.note).trim().slice(0, 300) : null;

  const rec = {
    code,
    verifierKey,
    entId,
    batchNo,
    year,
    verifierOrg,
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

  const hasDb = await ensureSchema();
  if (hasDb) {
    try {
      await db.query(
        `INSERT INTO verifier_sandbox_token
          (access_code, verifier_key, ent_id, batch_no, year, verifier_org, created_by, note, status, expires_at)
         VALUES (?,?,?,?,?,?,?,?,'ACTIVE',?)`,
        [code, verifierKey, entId, batchNo, year, verifierOrg, createdBy, note, expiresAt]
      );
      rec.storageMode = 'database';
    } catch (e) {
      memTokens.set(code, rec);
    }
  } else {
    memTokens.set(code, rec);
  }

  return {
    ...rec,
    sandboxUrl: `/#/verifier-sandbox/${code}`,
    readOnlyEndpoint: `/api/verifier-sandbox/dossier/${code}`,
    findingsEndpoint: `/api/verifier-sandbox/findings/${code}`,
    remediateEndpoint: `/api/verifier-sandbox/remediate/${code}`,
    standard: 'ISO 14064-3:2019 Read-Only Verifier Sandbox (Dual-Key CAR Governance)',
  };
}

async function loadToken(rawCode) {
  const code = String(rawCode || '').trim();
  if (!code) throw makeErr('核查访问码不能为空', 400);

  let tok = memTokens.get(code) || null;
  if (!tok && await ensureSchema()) {
    try {
      const row = await db.one('SELECT * FROM verifier_sandbox_token WHERE access_code = ?', [code]);
      if (row) {
        tok = {
          code: row.access_code,
          verifierKey: row.verifier_key || null,
          claimedVerifierName: row.claimed_verifier_name || null,
          accreditationNo: row.accreditation_no || null,
          verifierPubKey: row.verifier_pub_key || null,
          claimReceipt: row.claim_receipt || null,
          claimedAt: row.claimed_at ? new Date(row.claimed_at).toISOString() : null,
          entId: Number(row.ent_id),
          batchNo: row.batch_no,
          year: Number(row.year),
          verifierOrg: row.verifier_org,
          createdBy: row.created_by,
          note: row.note,
          status: row.status,
          accessCount: Number(row.access_count || 0),
          lastAccessIp: row.last_access_ip || null,
          lastAccessAt: row.last_access_at ? new Date(row.last_access_at).toISOString() : null,
          expiresAt: new Date(row.expires_at).toISOString(),
          createdAt: new Date(row.created_at).toISOString(),
          storageMode: 'database',
        };
      }
    } catch (e) { /* fallback */ }
  }
  if (!tok) throw makeErr(`核查访问码 ${code} 不存在`, 404);
  if (tok.status !== 'ACTIVE') throw makeErr('该核查访问码已被吊销', 403);
  if (Date.now() > Date.parse(tok.expiresAt)) throw makeErr('该核查访问码已过期，请联系企业重新签发', 410);
  return tok;
}

async function listFindings(code) {
  const fromMem = memFindings.get(code) || [];
  if (await ensureSchema()) {
    try {
      const rows = await db.query(
        'SELECT * FROM verifier_sandbox_finding WHERE access_code = ? ORDER BY id ASC',
        [code]
      );
      if (rows && rows.length) {
        return rows.map((r) => ({
          findingNo: r.finding_no,
          type: r.finding_type,
          status: r.status,
          title: r.title,
          description: r.description,
          sourceCode: r.source_code,
          materialityImpactTco2: r.materiality_impact_tco2 === null ? null : Number(r.materiality_impact_tco2),
          verifierName: r.verifier_name,
          verifierOrg: r.verifier_org,
          resolutionNote: r.resolution_note,
          evidenceSha256: r.evidence_sha256,
          closedBy: r.closed_by,
          closedAt: r.closed_at ? new Date(r.closed_at).toISOString() : null,
          auditTrail: safeJson(r.audit_trail, []),
          createdAt: r.created_at ? new Date(r.created_at).toISOString() : null,
        }));
      }
    } catch (e) { /* fallback to mem */ }
  }
  return fromMem;
}

function safeJson(s, fallback) {
  if (!s) return fallback;
  if (typeof s === 'object') return s;
  try { return JSON.parse(s); } catch (e) { return fallback; }
}

/**
 * 核查员凭码只读获取核算底稿、5% 实质性阈值、不确定度摘要及 CAR/CL 列表。
 * V3.5.1：每次访问递增 accessCount 并记录 lastAccessIp、lastAccessAt。
 */
async function getDossier(rawCode, opts = {}) {
  const tok = await loadToken(rawCode);
  const ip = String(opts.ip || '').trim().slice(0, 64) || null;
  const nowIso = new Date().toISOString();
  tok.accessCount = Number(tok.accessCount || 0) + 1;
  tok.lastAccessIp = ip;
  tok.lastAccessAt = nowIso;
  if (memTokens.has(tok.code)) memTokens.set(tok.code, tok);
  if (tok.storageMode === 'database' && await ensureSchema()) {
    db.query(
      'UPDATE verifier_sandbox_token SET access_count = COALESCE(access_count, 0) + 1, last_access_ip = ?, last_access_at = NOW() WHERE access_code = ?',
      [ip, tok.code]
    ).catch(() => {});
  }
  let enterprise = { entId: tok.entId, entName: `Enterprise #${tok.entId}`, industry: null, region: null };
  let batch = null;
  let sources = [];
  let uncertaintySnapshot = null;

  try {
    const entRow = await db.one('SELECT id, ent_name, industry, region FROM enterprise WHERE id = ?', [tok.entId]);
    if (entRow) {
      enterprise = {
        entId: Number(entRow.id),
        entName: entRow.ent_name,
        industry: entRow.industry,
        region: entRow.region,
      };
    }
    const cb = tok.batchNo
      ? await db.one('SELECT * FROM calc_batch WHERE batch_no = ? AND ent_id = ?', [tok.batchNo, tok.entId])
      : await db.one(
        "SELECT * FROM calc_batch WHERE ent_id = ? AND year = ? AND status <> 'VOID' ORDER BY usable_for_compliance DESC, id DESC LIMIT 1",
        [tok.entId, tok.year]
      );
    if (cb) {
      batch = {
        batchNo: cb.batch_no,
        year: Number(cb.year),
        method: cb.method,
        factorVersion: cb.factor_version,
        scope1: Number(cb.scope1),
        scope2: Number(cb.scope2),
        totalEmission: Number(cb.total_emission),
        qualityTier: cb.quality_tier,
        usableForCompliance: !!cb.usable_for_compliance,
        uRel: cb.u_rel === null ? null : Number(cb.u_rel),
        u95Rel: cb.u95_rel === null ? null : Number(cb.u95_rel),
        inputDigest: cb.input_digest,
        resultDigest: cb.result_digest,
        chainBlockIndex: cb.chain_block_index,
        chainTxId: cb.chain_tx_id,
      };
      const detRows = await db.query(
        'SELECT source_code, source_cn, scope, activity, activity_unit, ef_value, ef_source, emission, data_origin, status FROM calc_source_detail WHERE batch_id = ? ORDER BY scope, source_code',
        [cb.id]
      );
      sources = detRows.map((d) => ({
        code: d.source_code,
        name: d.source_cn,
        scope: Number(d.scope),
        activity: d.activity === null ? null : Number(d.activity),
        unit: d.activity_unit,
        ef: d.ef_value === null ? null : Number(d.ef_value),
        efSource: d.ef_source,
        emission: d.emission === null ? null : Number(d.emission),
        dataOrigin: d.data_origin,
        status: d.status,
      }));
    }
    const uqRow = await db.one(
      'SELECT mean, sd, ci_level, ci_low, ci_high, n_obs, method FROM uncertainty_posterior WHERE ent_id = ? ORDER BY year DESC LIMIT 1',
      [tok.entId]
    );
    if (uqRow) {
      uncertaintySnapshot = {
        mean: Number(uqRow.mean),
        sd: Number(uqRow.sd),
        ciLevel: Number(uqRow.ci_level),
        ciLow: Number(uqRow.ci_low),
        ciHigh: Number(uqRow.ci_high),
        nObs: Number(uqRow.n_obs),
        method: uqRow.method,
      };
    }
  } catch (e) {
    /* 无库/离线模式降级为空底稿结构，仍完整支持 CAR/CL 闭环演示 */
  }

  const findings = await listFindings(tok.code);
  const totalEmission = batch ? batch.totalEmission : 0;
  const materialityAllowanceTco2 = Number((totalEmission * (MATERIALITY_THRESHOLD_PCT / 100)).toFixed(3));
  const openImpactTco2 = Number(
    findings
      .filter((f) => f.status === 'OPEN' && Number(f.materialityImpactTco2) > 0)
      .reduce((s, f) => s + Number(f.materialityImpactTco2), 0)
      .toFixed(3)
  );
  const u95RelPct = batch && batch.u95Rel !== null ? Number((batch.u95Rel * 100).toFixed(2)) : null;

  return {
    accessMode: 'READ_ONLY_VERIFIER_SANDBOX',
    standard: 'ISO 14064-3:2019',
    token: {
      code: tok.code,
      verifierOrg: tok.verifierOrg,
      year: tok.year,
      batchNo: tok.batchNo,
      expiresAt: tok.expiresAt,
      note: tok.note,
      claimed: !!tok.claimedAt,
      claimedVerifierName: tok.claimedVerifierName || null,
      accreditationNo: tok.accreditationNo || null,
      verifierPubKey: tok.verifierPubKey || null,
      claimedAt: tok.claimedAt || null,
      accessCount: tok.accessCount || 0,
      lastAccessAt: tok.lastAccessAt || null,
    },
    enterprise,
    materiality: {
      thresholdPct: MATERIALITY_THRESHOLD_PCT,
      totalEmissionTco2: totalEmission,
      allowanceTco2: materialityAllowanceTco2,
      openFindingsImpactTco2: openImpactTco2,
      exceedsMateriality: totalEmission > 0 && openImpactTco2 > materialityAllowanceTco2,
      u95RelPct,
      note: '依据 ISO 14064-3 合理保证级别，单一或累计未整改偏差超过总排放 5% 即构成实质性错报（CAR）',
    },
    batch,
    sources,
    uncertaintySnapshot,
    findings,
    findingsSummary: {
      total: findings.length,
      openCar: findings.filter((f) => f.type === 'CAR' && f.status === 'OPEN').length,
      openCl: findings.filter((f) => f.type === 'CL' && f.status === 'OPEN').length,
      pendingReview: findings.filter((f) => f.status === 'REMEDIATED_PENDING_REVIEW').length,
      verified: findings.filter((f) => f.type === 'VERIFIED').length,
      closed: findings.filter((f) => f.status === 'CLOSED').length,
    },
    complianceNote: '本沙箱向持牌第三方核查机构免费开放，零返佣、零商业绑定，遵循 ISO 14065 独立性与公正性要求。',
  };
}

/**
 * 核查员凭 verifierKey 提交 CAR / CL / VERIFIED 发现项，或复核销项关闭（严禁企业自关）。
 */
async function submitOrCloseFinding(rawCode, p = {}) {
  const tok = await loadToken(rawCode);
  /* V3.2 权限隔离硬红线：CREATE 与 CLOSE 均必须校验核查员专属密钥 verifierKey，错误一律 403 */
  assertVerifierKey(tok, p.verifierKey);

  const action = String(p.action || (p.findingNo || p.findingId ? 'CLOSE' : 'CREATE')).trim().toUpperCase();
  const nowIso = new Date().toISOString();

  if (action === 'CLOSE') {
    const findingNo = String(p.findingNo || p.findingId || '').trim();
    if (!findingNo) throw makeErr('关闭发现项时 findingNo / findingId 必填', 400);
    const resolutionNote = String(p.resolutionNote || '核查员已复核整改证据并确认销项关闭').trim().slice(0, 1000);
    const evidenceSha256 = p.evidenceSha256 ? String(p.evidenceSha256).trim().toLowerCase().slice(0, 64) : null;
    if (evidenceSha256 && !/^[0-9a-f]{64}$/.test(evidenceSha256)) {
      throw makeErr('evidenceSha256 必须为 64 位小写 SHA-256 哈希', 400);
    }
    const closedBy = String(p.actor || p.closedBy || p.verifierName || '第三方核查员').trim().slice(0, 80);

    const trailEntry = {
      action: 'CLOSED_BY_VERIFIER',
      actor: closedBy,
      at: nowIso,
      resolutionNote,
      evidenceSha256,
    };

    const memList = memFindings.get(tok.code) || [];
    const memHit = memList.find((x) => x.findingNo === findingNo);
    if (memHit) {
      if (memHit.status === 'CLOSED') throw makeErr(`发现项 ${findingNo} 已关闭`, 409);
      memHit.status = 'CLOSED';
      memHit.resolutionNote = resolutionNote;
      if (evidenceSha256) memHit.evidenceSha256 = evidenceSha256;
      memHit.closedBy = closedBy;
      memHit.closedAt = nowIso;
      memHit.auditTrail.push(trailEntry);
      return { action: 'CLOSED', finding: memHit };
    }

    if (await ensureSchema()) {
      const row = await db.one(
        'SELECT * FROM verifier_sandbox_finding WHERE access_code = ? AND finding_no = ?',
        [tok.code, findingNo]
      );
      if (!row) throw makeErr(`发现项 ${findingNo} 不存在`, 404);
      if (row.status === 'CLOSED') throw makeErr(`发现项 ${findingNo} 已关闭`, 409);
      const trail = safeJson(row.audit_trail, []);
      trail.push(trailEntry);
      await db.query(
        `UPDATE verifier_sandbox_finding
            SET status = 'CLOSED', resolution_note = ?, evidence_sha256 = COALESCE(?, evidence_sha256),
                closed_by = ?, closed_at = NOW(), audit_trail = ?
          WHERE id = ?`,
        [resolutionNote, evidenceSha256, closedBy, JSON.stringify(trail), row.id]
      );
      return {
        action: 'CLOSED',
        finding: {
          findingNo: row.finding_no,
          type: row.finding_type,
          status: 'CLOSED',
          title: row.title,
          resolutionNote,
          evidenceSha256: evidenceSha256 || row.evidence_sha256,
          closedBy,
          closedAt: nowIso,
          auditTrail: trail,
        },
      };
    }
    throw makeErr(`发现项 ${findingNo} 不存在`, 404);
  }

  /* CREATE 新发现项（CAR / CL / VERIFIED） */
  const type = String(p.type || '').trim().toUpperCase();
  if (!VALID_FINDING_TYPES.has(type)) {
    throw makeErr('type 必须为 CAR（不符合项）、CL（澄清项）或 VERIFIED（核查确认）', 400);
  }
  const title = String(p.title || '').trim().slice(0, 160);
  if (!title) throw makeErr('title（发现项标题）必填', 400);
  const description = String(p.description || '').trim().slice(0, 2000) || null;
  const sourceCode = p.sourceCode ? String(p.sourceCode).trim().toUpperCase().slice(0, 40) : null;
  const impact = (p.materialityImpactTco2 !== undefined && p.materialityImpactTco2 !== null && p.materialityImpactTco2 !== '')
    ? Number(p.materialityImpactTco2) : null;
  if (impact !== null && (!Number.isFinite(impact) || impact < 0)) {
    throw makeErr('materialityImpactTco2 必须为非负数字', 400);
  }
  const verifierName = String(p.verifierName || '第三方核查员').trim().slice(0, 80);
  const verifierOrg = String(p.verifierOrg || tok.verifierOrg || '外部核查机构').trim().slice(0, 120);
  const status = type === 'VERIFIED' ? 'VERIFIED' : 'OPEN';
  const findingNo = generateFindingNo(type);
  const auditTrail = [{
    action: 'CREATED',
    type,
    actor: `${verifierName} (${verifierOrg})`,
    at: nowIso,
    title,
  }];

  const finding = {
    findingNo,
    type,
    status,
    title,
    description,
    sourceCode,
    materialityImpactTco2: impact,
    verifierName,
    verifierOrg,
    resolutionNote: null,
    evidenceSha256: null,
    closedBy: null,
    closedAt: null,
    auditTrail,
    createdAt: nowIso,
  };

  const hasDb = await ensureSchema();
  if (hasDb && tok.storageMode === 'database') {
    try {
      await db.query(
        `INSERT INTO verifier_sandbox_finding
          (finding_no, access_code, ent_id, finding_type, status, title, description,
           source_code, materiality_impact_tco2, verifier_name, verifier_org, audit_trail)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        [findingNo, tok.code, tok.entId, type, status, title, description,
          sourceCode, impact, verifierName, verifierOrg, JSON.stringify(auditTrail)]
      );
      return { action: 'CREATED', finding };
    } catch (e) { /* fallback */ }
  }

  if (!memFindings.has(tok.code)) memFindings.set(tok.code, []);
  memFindings.get(tok.code).push(finding);
  return { action: 'CREATED', finding };
}

/**
 * 企业登录态提交整改证据（V3.2 双步闭环）：
 * 仅将状态置为 REMEDIATED_PENDING_REVIEW，等待核查员凭 verifierKey 复核销项，严禁企业自关 CAR。
 */
async function remediateFinding(rawCode, p = {}) {
  const tok = await loadToken(rawCode);
  const entId = Number(p.entId);
  if (!Number.isInteger(entId) || entId !== Number(tok.entId)) {
    throw makeErr('无权操作其他企业的核查整改单（403）', 403);
  }
  const findingNo = String(p.findingId || p.findingNo || '').trim();
  if (!findingNo) throw makeErr('findingId / findingNo 必填', 400);
  const resolutionNote = String(p.resolutionNote || '').trim().slice(0, 1000);
  if (!resolutionNote) throw makeErr('整改说明 resolutionNote 必填', 400);
  const evidenceSha256 = p.evidenceSha256 ? String(p.evidenceSha256).trim().toLowerCase().slice(0, 64) : null;
  if (evidenceSha256 && !/^[0-9a-f]{64}$/.test(evidenceSha256)) {
    throw makeErr('evidenceSha256 必须为 64 位小写 SHA-256 哈希', 400);
  }
  const actor = String(p.actor || 'enterprise').trim().slice(0, 80);
  const nowIso = new Date().toISOString();
  const trailEntry = {
    action: 'REMEDIATED_BY_ENTERPRISE',
    actor,
    at: nowIso,
    resolutionNote,
    evidenceSha256,
    nextStatus: 'REMEDIATED_PENDING_REVIEW',
  };

  const memList = memFindings.get(tok.code) || [];
  const memHit = memList.find((x) => x.findingNo === findingNo);
  if (memHit) {
    if (memHit.status === 'CLOSED') throw makeErr(`发现项 ${findingNo} 已关闭`, 409);
    memHit.status = 'REMEDIATED_PENDING_REVIEW';
    memHit.resolutionNote = resolutionNote;
    memHit.evidenceSha256 = evidenceSha256;
    memHit.auditTrail.push(trailEntry);
    return { action: 'REMEDIATED_PENDING_REVIEW', finding: memHit };
  }

  if (await ensureSchema()) {
    const row = await db.one(
      'SELECT * FROM verifier_sandbox_finding WHERE access_code = ? AND finding_no = ?',
      [tok.code, findingNo]
    );
    if (!row) throw makeErr(`发现项 ${findingNo} 不存在`, 404);
    if (row.status === 'CLOSED') throw makeErr(`发现项 ${findingNo} 已关闭`, 409);
    const trail = safeJson(row.audit_trail, []);
    trail.push(trailEntry);
    await db.query(
      `UPDATE verifier_sandbox_finding
          SET status = 'REMEDIATED_PENDING_REVIEW', resolution_note = ?, evidence_sha256 = ?, audit_trail = ?
        WHERE id = ?`,
      [resolutionNote, evidenceSha256, JSON.stringify(trail), row.id]
    );
    return {
      action: 'REMEDIATED_PENDING_REVIEW',
      finding: {
        findingNo: row.finding_no,
        type: row.finding_type,
        status: 'REMEDIATED_PENDING_REVIEW',
        title: row.title,
        resolutionNote,
        evidenceSha256,
        auditTrail: trail,
      },
    };
  }
  throw makeErr(`发现项 ${findingNo} 不存在`, 404);
}

/**
 * V3.2.1 复用辅助函数：校验核查员 verifierKey（兼容数据库 access_code 与内存态常时间比对，且校验未过期）。
 * 供 routes/zk.js（如 /api/zk/dpp/decrypt-trapdoor）等跨模块安全复用。
 *
 * @param {string|null} rawCode 核查访问码 VSB-...（可选；未传时按 verifierKey 在库/内存中检索）
 * @param {string} verifierKey 核查员专属密钥 VK-...
 * @returns {Promise<{valid:boolean, status:number, reason?:string, code?:string, entId?:number, verifierOrg?:string, expiresAt?:string}>}
 */
async function verifyVerifierKey(rawCode, verifierKey) {
  const key = String(verifierKey || '').trim();
  if (!key) {
    return { valid: false, status: 403, reason: '缺少核查员专属密钥 verifierKey' };
  }
  const code = String(rawCode || '').trim();
  if (code) {
    try {
      const tok = await loadToken(code);
      assertVerifierKey(tok, key);
      return {
        valid: true,
        status: 200,
        code: tok.code,
        entId: tok.entId,
        verifierOrg: tok.verifierOrg,
        expiresAt: tok.expiresAt,
      };
    } catch (e) {
      return { valid: false, status: e.status || 403, reason: e.message };
    }
  }

  /* 兼容仅传 verifierKey / claimReceipt（未传 code）的调用场景：常时间比对内存态，再查数据库 */
  for (const tok of memTokens.values()) {
    if (tok.status !== 'ACTIVE' || Date.now() > Date.parse(tok.expiresAt)) continue;
    const matched = tok.claimedAt
      ? safeTimingEqual(tok.claimReceipt, key)
      : safeTimingEqual(tok.verifierKey, key);
    if (matched) {
      return {
        valid: true,
        status: 200,
        code: tok.code,
        entId: tok.entId,
        verifierOrg: tok.verifierOrg,
        expiresAt: tok.expiresAt,
      };
    }
  }

  if (await ensureSchema()) {
    try {
      const row = await db.one(
        "SELECT access_code, verifier_key, claim_receipt, claimed_at, ent_id, verifier_org, status, expires_at FROM verifier_sandbox_token WHERE (verifier_key = ? OR claim_receipt = ?) AND status = 'ACTIVE' LIMIT 1",
        [key, key]
      );
      if (row) {
        const expMs = new Date(row.expires_at).getTime();
        if (Date.now() > expMs) {
          return { valid: false, status: 410, reason: '该核查员密钥已过期' };
        }
        const matched = row.claimed_at
          ? safeTimingEqual(row.claim_receipt, key)
          : safeTimingEqual(row.verifier_key, key);
        if (matched) {
          return {
            valid: true,
            status: 200,
            code: row.access_code,
            entId: Number(row.ent_id),
            verifierOrg: row.verifier_org,
            expiresAt: new Date(row.expires_at).toISOString(),
          };
        }
      }
    } catch (e) { /* ignore db error */ }
  }
  return { valid: false, status: 403, reason: '核查员专属密钥 verifierKey 无效或已过期' };
}

/**
 * V3.3 Top 3：核查员自持 SM2 公钥免登录认领核查邀请码（防他人覆盖，返回独立 claimReceipt）。
 */
async function claimToken(rawCode, p = {}) {
  const tok = await loadToken(rawCode);
  const verifierName = String(p.verifierName || '').trim().slice(0, 80);
  if (!verifierName) throw makeErr('verifierName（核查员姓名）必填', 400);
  const verifierPubKey = String(p.verifierPubKey || '').trim().slice(0, 256);
  if (verifierPubKey.length < 32) {
    throw makeErr('verifierPubKey（核查员自持 SM2 公钥）长度不足或格式非法（至少 32 字符）', 400);
  }
  const accreditationNo = p.accreditationNo ? String(p.accreditationNo).trim().slice(0, 80) : null;

  /* 防覆盖红线：已认领的邀请码绝不允许他人用不同公钥覆盖 */
  if (tok.claimedAt && tok.verifierPubKey) {
    if (!safeTimingEqual(tok.verifierPubKey, verifierPubKey)) {
      throw makeErr('该核查邀请码已被其他核查员认领绑定，禁止覆盖（409）', 409);
    }
    return {
      claimed: true,
      alreadyClaimed: true,
      code: tok.code,
      verifierName: tok.claimedVerifierName,
      accreditationNo: tok.accreditationNo,
      verifierPubKey: tok.verifierPubKey,
      claimReceipt: tok.claimReceipt,
      claimedAt: tok.claimedAt,
    };
  }

  const claimReceipt = generateClaimReceipt();
  const claimedAt = new Date().toISOString();

  tok.claimedVerifierName = verifierName;
  tok.accreditationNo = accreditationNo;
  tok.verifierPubKey = verifierPubKey;
  tok.claimReceipt = claimReceipt;
  tok.claimedAt = claimedAt;

  if (memTokens.has(tok.code)) {
    memTokens.set(tok.code, tok);
  }
  if (await ensureSchema()) {
    try {
      await db.query(
        `UPDATE verifier_sandbox_token
            SET claimed_verifier_name = ?, accreditation_no = ?, verifier_pub_key = ?,
                claim_receipt = ?, claimed_at = NOW()
          WHERE access_code = ? AND claimed_at IS NULL`,
        [verifierName, accreditationNo, verifierPubKey, claimReceipt, tok.code]
      );
    } catch (e) { /* ignore fallback */ }
  }

  return {
    claimed: true,
    code: tok.code,
    verifierName,
    accreditationNo,
    verifierPubKey,
    claimReceipt,
    claimedAt,
    note: '核查邀请码已与核查员自持 SM2 公钥绑定，后续可通过 claimReceipt 独立操作 CAR/CL 发现项与销项。',
  };
}

/**
 * V3.3 Top 3：一键导出 ISO 14064-3 CAR 核查底稿（结构化 JSON + SHA-256 完整性指纹）。
 */
async function exportCarDossier(rawCode) {
  const dossier = await getDossier(rawCode);
  const exportedAt = new Date().toISOString();
  const payload = {
    exportStandard: 'ISO 14064-3:2019 Verification CAR/CL Dossier (CarbonChain Hub v3.3)',
    exportedAt,
    accessCode: dossier.token.code,
    claimInfo: {
      claimed: !!dossier.token.claimed,
      verifierName: dossier.token.claimedVerifierName,
      verifierOrg: dossier.token.verifierOrg,
      accreditationNo: dossier.token.accreditationNo,
      verifierPubKey: dossier.token.verifierPubKey,
      claimedAt: dossier.token.claimedAt,
    },
    enterprise: dossier.enterprise,
    materiality: dossier.materiality,
    batch: dossier.batch,
    sources: dossier.sources,
    uncertaintySnapshot: dossier.uncertaintySnapshot,
    findingsSummary: dossier.findingsSummary,
    findings: dossier.findings,
    complianceNote: dossier.complianceNote,
  };
  const jsonText = JSON.stringify(payload, null, 2);
  const dossierSha256 = crypto.createHash('sha256').update(Buffer.from(jsonText, 'utf8')).digest('hex');
  return {
    fileName: `ISO14064-3-CAR-Dossier-${dossier.token.code}.json`,
    contentType: 'application/json; charset=utf-8',
    dossierSha256,
    dossier: { ...payload, dossierSha256 },
  };
}

/**
 * V3.5.1：列出本企业（或管理员查全平台）已签发的临时核查访问码（不含敏感密钥）。
 */
async function listTokens(opts = {}) {
  const entId = opts.entId ? Number(opts.entId) : null;
  if (await ensureSchema()) {
    try {
      const where = entId ? 'WHERE ent_id = ?' : '';
      const rows = await db.query(
        `SELECT access_code, ent_id, batch_no, year, verifier_org, created_by, note, status,
                claimed_verifier_name, claimed_at, access_count, last_access_ip, last_access_at,
                expires_at, created_at
           FROM verifier_sandbox_token ${where}
          ORDER BY id DESC LIMIT 100`,
        entId ? [entId] : []
      );
      if (rows && rows.length) {
        return rows.map((r) => ({
          code: r.access_code,
          entId: Number(r.ent_id),
          batchNo: r.batch_no,
          year: Number(r.year),
          verifierOrg: r.verifier_org,
          createdBy: r.created_by,
          note: r.note,
          status: r.status,
          claimed: !!r.claimed_at,
          claimedVerifierName: r.claimed_verifier_name || null,
          accessCount: Number(r.access_count || 0),
          lastAccessIp: r.last_access_ip || null,
          lastAccessAt: r.last_access_at ? new Date(r.last_access_at).toISOString() : null,
          expiresAt: new Date(r.expires_at).toISOString(),
          createdAt: new Date(r.created_at).toISOString(),
        }));
      }
    } catch (e) { /* fallback to mem */ }
  }
  return [...memTokens.values()]
    .filter((t) => !entId || Number(t.entId) === entId)
    .reverse()
    .map((t) => ({
      code: t.code,
      entId: t.entId,
      batchNo: t.batchNo,
      year: t.year,
      verifierOrg: t.verifierOrg,
      createdBy: t.createdBy,
      note: t.note,
      status: t.status,
      claimed: !!t.claimedAt,
      claimedVerifierName: t.claimedVerifierName || null,
      accessCount: Number(t.accessCount || 0),
      lastAccessIp: t.lastAccessIp || null,
      lastAccessAt: t.lastAccessAt || null,
      expiresAt: t.expiresAt,
      createdAt: t.createdAt,
    }));
}

/**
 * V3.5.1：一键吊销核查访问码（置 status='REVOKED'，吊销后 getDossier/claim/findings 一律 403）。
 */
async function revokeToken(rawCode, opts = {}) {
  const code = String(rawCode || '').trim();
  if (!code) throw makeErr('核查访问码不能为空', 400);
  const entId = opts.entId ? Number(opts.entId) : null;
  const isAdmin = !!opts.isAdmin;

  const mem = memTokens.get(code);
  if (mem) {
    if (!isAdmin && entId && Number(mem.entId) !== entId) {
      throw makeErr('无权吊销其他企业的核查访问码（403）', 403);
    }
    mem.status = 'REVOKED';
    memTokens.set(code, mem);
    return { code, status: 'REVOKED', revokedAt: new Date().toISOString() };
  }

  if (await ensureSchema()) {
    const row = await db.one('SELECT id, ent_id, status FROM verifier_sandbox_token WHERE access_code = ?', [code]);
    if (!row) throw makeErr(`核查访问码 ${code} 不存在`, 404);
    if (!isAdmin && entId && Number(row.ent_id) !== entId) {
      throw makeErr('无权吊销其他企业的核查访问码（403）', 403);
    }
    await db.query("UPDATE verifier_sandbox_token SET status = 'REVOKED' WHERE id = ?", [row.id]);
    return { code, status: 'REVOKED', revokedAt: new Date().toISOString() };
  }
  throw makeErr(`核查访问码 ${code} 不存在`, 404);
}

module.exports = {
  MATERIALITY_THRESHOLD_PCT,
  createToken,
  listTokens,
  revokeToken,
  getDossier,
  submitOrCloseFinding,
  remediateFinding,
  verifyVerifierKey,
  claimToken,
  exportCarDossier,
};
