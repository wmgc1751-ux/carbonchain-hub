/**
 * anchorBatch.js —— 批量锚定服务（WP3 链内核规模化）
 * ==================================================================
 * 解决什么问题
 * ------------------------------------------------------------------
 * 逐笔上链在"每 60 秒一批 CEMS 采数 × 数千家企业"的工业场景下会线性膨胀：
 *   1 笔存证 = 1 笔交易 = 1 个区块 → 链高度与链上索引表同速增长。
 * 批量锚定把**时间窗内的 N 笔业务存证组织成一棵 Merkle 树**，只把「根」
 * 作为 1 笔锚点交易上链。于是：
 *   链上锚点数量 : 业务存证数量 = 1 : N
 * 而**单笔存证的可验证性不下降** —— 任何一笔都能用 O(log N) 的 Merkle
 * 证明路径独立证明"它确实属于这个锚点"，无需信任服务端重新枚举全表。
 *
 * 与「链下重算绑定」的关系（两道机制互补，不可互相替代）
 * ------------------------------------------------------------------
 *   ⑤ 链下重算绑定  ——证明"这笔存证的链下明文与链上锚定摘要一致"（防内容替换）
 *   批量锚定        ——证明"这笔存证确实被某次上链的根覆盖"（防事后补录）
 * 少了批量锚定，链上只有边界但无法低成本枚举归属；少了第五道校验，
 * 统一个根也可能覆盖一份已被篡改的明文。二者共同构成存证可信的完整闭环。
 *
 * ⚠ 中间态语义（必须显式声明，否则会成为新的歧义源）
 * ------------------------------------------------------------------
 *   PENDING  该笔存证已确认入链（block_index 非空），但尚未被批量锚定。
 *            → 已固化，锚定强度 = 「区块级」
 *   BATCHED  已被选入某批次，批次正在构建中（事务内的瞬时态）。
 *   ANCHORED 已被某个批次的 Merkle 根覆盖。→ 已固化，锚定强度 = 「批次级」
 *   SELF     该笔交易自身就是锚点交易，不参与被锚定。
 * 对外查询口径：以上状态的数据**均为已固化**，区别只在锚定强度；
 * 界面与文档必须同时标注该语义，禁止把 PENDING 描述为"未上链"。
 *
 * @module services/anchorBatch
 */
'use strict';

const crypto = require('crypto');
const db = require('../db');
const cu = require('../blockchain/crypto-utils');
const anchorSvc = require('./anchor');

/** 锚定算法标识（写入批次记录，便于未来算法升级时区分历史批次） */
const ANCHOR_ALGO = 'SHA256-MERKLE-1';

/** 单批次默认叶上限（避免单次事务过大） */
const DEFAULT_LIMIT = 500;

/* ==================================================================
 * 零、可插拔外部中立根哈希见证适配器 + RFC 3161 ASN.1 DER 构造（HP-V3.2-01 / V3.3-W2）
 * ------------------------------------------------------------------
 * 仅向外部中立 TSA / 公证网关推送 32 字节 Merkle Root，绝不外发任何企业业务明文；
 * 未配置 EXTERNAL_WITNESS_TSA_URL 时诚实标注 witnessMode: 'local-only'。
 * ================================================================== */

const witnessReceiptCache = new Map();
let witnessColumnChecked = false;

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
 * 纯 JS 零依赖构造标准 RFC 3161 TimeStampReq（ASN.1 DER，SHA-256 MessageImprint，certReq=true）。
 *
 * TimeStampReq ::= SEQUENCE {
 *   version        INTEGER { v1(1) },
 *   messageImprint SEQUENCE {
 *     hashAlgorithm SEQUENCE { OBJECT IDENTIFIER 2.16.840.1.101.3.4.2.1, NULL },
 *     hashedMessage OCTET STRING (32 bytes)
 *   },
 *   nonce          INTEGER OPTIONAL,
 *   certReq        BOOLEAN DEFAULT FALSE (TRUE = 01 01 FF)
 * }
 *
 * @param {string} merkleRootHex 64 位 SHA-256 十六进制摘要
 * @param {{nonce?: Buffer}} [opts]
 * @returns {Buffer} 标准 DER 字节流（Content-Type: application/timestamp-query）
 */
function buildRfc3161TimeStampReq(merkleRootHex, opts = {}) {
  const clean = String(merkleRootHex || '').trim().replace(/^0x/i, '');
  if (!/^[0-9a-fA-F]{64}$/.test(clean)) {
    throw new Error('merkleRootHex 必须为 64 位 SHA-256 十六进制摘要');
  }
  const digestBuf = Buffer.from(clean, 'hex');
  // SHA-256 OID: 2.16.840.1.101.3.4.2.1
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
  const certReqTrue = Buffer.from([0x01, 0x01, 0xff]); // BOOLEAN TRUE

  return derWrap(0x30, [version, msgImprint, nonceField, certReqTrue]);
}

/** 读取 DER TLV 头：{ tag, length, headerLen, valueStart, valueEnd } */
function readDerTlv(buf, offset) {
  if (!Buffer.isBuffer(buf) || offset + 2 > buf.length) return null;
  const tag = buf[offset];
  let lenByte = buf[offset + 1];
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
 * 解析 RFC 3161 TimeStampResp 中的 ASN.1 PKIStatus（HP-V3.4-CHAIN）：
 *   TimeStampResp ::= SEQUENCE { status PKIStatusInfo, timeStampToken ContentInfo OPTIONAL }
 *   PKIStatusInfo ::= SEQUENCE { status INTEGER (0=granted, 1=grantedWithMods, 2=rejection, ...), ... }
 * 严格拒绝把 rejection(2) 或非法 DER 误标为 WITNESSED。
 */
function parseRfc3161PkiStatus(derBuf) {
  const STATUS_NAMES = {
    0: 'granted',
    1: 'grantedWithMods',
    2: 'rejection',
    3: 'waiting',
    4: 'revocationWarning',
    5: 'revocationNotification',
  };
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

function getExternalWitnessConfig() {
  const url = String(process.env.EXTERNAL_WITNESS_TSA_URL || '').trim();
  const token = String(process.env.EXTERNAL_WITNESS_TSA_TOKEN || '').trim();
  const mode = String(process.env.EXTERNAL_WITNESS_MODE || 'rfc3161').trim().toLowerCase();
  const timeoutMs = Math.min(Math.max(Number(process.env.EXTERNAL_WITNESS_TIMEOUT_MS) || 5000, 1000), 30000);
  return {
    configured: Boolean(url),
    url: url || null,
    token: token || null,
    protocolMode: mode === 'json' ? 'json' : 'rfc3161',
    timeoutMs,
    witnessMode: url ? (mode === 'json' ? 'external-json-witness' : 'external-rfc3161-tsa') : 'local-only',
  };
}

/** 优雅持久化 TSA 见证回执（先入内存缓存，再尝试安全落库，绝不崩溃） */
async function persistWitnessReceipt(batchNo, witnessRecord) {
  if (batchNo) {
    witnessReceiptCache.set(String(batchNo), witnessRecord);
  }
  try {
    if (!witnessColumnChecked) {
      witnessColumnChecked = true;
      await db.query('ALTER TABLE anchor_batch ADD COLUMN witness_json TEXT NULL').catch(() => {});
    }
    if (batchNo) {
      await db.query(
        'UPDATE anchor_batch SET witness_json = ? WHERE batch_no = ?',
        [JSON.stringify(witnessRecord), String(batchNo)]
      );
    }
  } catch {
    // 无库或列权限受限时优雅回退内存缓存，绝不阻塞主链
  }
}

function getWitnessReceipt(batchNo) {
  return witnessReceiptCache.get(String(batchNo)) || null;
}

/**
 * 异步向外部中立见证网关推送 32B Merkle Root 获取第三方时间戳回执。
 * 默认按标准 RFC 3161 发送 application/timestamp-query DER 请求并计算 tsaReceiptSha256；
 * 失败时绝不阻塞本地联盟链锚定，如实返回降级状态。
 *
 * @param {{batchNo:string, merkleRoot:string, algo?:string, leafCount?:number, anchorBlockIndex?:number}} payload
 */
async function publishExternalWitness(payload) {
  const cfg = getExternalWitnessConfig();
  if (!cfg.configured) {
    const localRec = {
      witnessMode: 'local-only',
      configured: false,
      status: 'SKIPPED_LOCAL_ONLY',
      merkleRoot: payload.merkleRoot,
      tsaReceiptSha256: null,
      receipt: null,
      note: '未配置 EXTERNAL_WITNESS_TSA_URL，当前仅完成本地联盟链 L3 锚定（配置后可自动发送 RFC 3161 application/timestamp-query 获取第三方中立时间戳回执）',
    };
    await persistWitnessReceipt(payload.batchNo, localRec);
    return localRec;
  }

  let result;
  try {
    if (cfg.protocolMode === 'rfc3161') {
      const derReq = buildRfc3161TimeStampReq(payload.merkleRoot);
      const headers = {
        'Content-Type': 'application/timestamp-query',
        Accept: 'application/timestamp-reply',
      };
      if (cfg.token) headers.Authorization = `Bearer ${cfg.token}`;
      const resp = await fetch(cfg.url, {
        method: 'POST',
        headers,
        body: derReq,
        signal: AbortSignal.timeout(cfg.timeoutMs),
      });
      const respBuf = Buffer.from(await resp.arrayBuffer());
      const tsaReceiptSha256 = crypto.createHash('sha256').update(respBuf).digest('hex');
      const pki = parseRfc3161PkiStatus(respBuf);
      if (!resp.ok || !pki.validDer || !pki.granted) {
        result = {
          witnessMode: 'external-tsa-fallback',
          configured: true,
          protocol: 'RFC3161',
          status: !resp.ok ? 'HTTP_ERROR' : (!pki.validDer ? 'INVALID_DER_REPLY' : 'TSA_REJECTED'),
          httpStatus: resp.status,
          pkiStatus: pki.pkiStatus,
          pkiStatusName: pki.statusName,
          merkleRoot: payload.merkleRoot,
          tsaReceiptSha256,
          receiptBytes: respBuf.length,
          note: `本地联盟链锚定已成功，外部 RFC 3161 TSA 未授予有效时间戳（pkiStatus=${pki.statusName}），拒绝误标为 WITNESSED`,
        };
      } else {
        result = {
          witnessMode: 'external-rfc3161-tsa',
          configured: true,
          protocol: 'RFC3161',
          status: 'WITNESSED',
          pkiStatus: pki.pkiStatus,
          pkiStatusName: pki.statusName,
          merkleRoot: payload.merkleRoot,
          tsaReceiptSha256,
          receiptBytes: respBuf.length,
          receiptBase64: respBuf.toString('base64'),
          witnessedAt: new Date().toISOString(),
        };
      }
    } else {
      const reqBody = {
        protocol: 'carbonchain-hub/external-witness/v1',
        batchNo: payload.batchNo,
        merkleRoot: payload.merkleRoot,
        algo: payload.algo || ANCHOR_ALGO,
        leafCount: Number(payload.leafCount || 0),
        anchorBlockIndex: payload.anchorBlockIndex ?? null,
        submittedAt: new Date().toISOString(),
      };
      const headers = { 'Content-Type': 'application/json' };
      if (cfg.token) headers.Authorization = `Bearer ${cfg.token}`;
      const resp = await fetch(cfg.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(reqBody),
        signal: AbortSignal.timeout(cfg.timeoutMs),
      });
      const text = await resp.text();
      const tsaReceiptSha256 = crypto.createHash('sha256').update(text, 'utf8').digest('hex');
      let parsed = null;
      try { parsed = JSON.parse(text); } catch { parsed = { raw: text.slice(0, 512) }; }
      result = resp.ok
        ? {
          witnessMode: 'external-json-witness',
          configured: true,
          protocol: 'JSON',
          status: 'WITNESSED',
          merkleRoot: payload.merkleRoot,
          tsaReceiptSha256,
          receipt: parsed,
          witnessedAt: new Date().toISOString(),
        }
        : {
          witnessMode: 'external-tsa-fallback',
          configured: true,
          protocol: 'JSON',
          status: 'HTTP_ERROR',
          httpStatus: resp.status,
          merkleRoot: payload.merkleRoot,
          tsaReceiptSha256,
          receipt: parsed,
          note: '本地联盟链锚定已成功，外部中立网关返回非 2xx，待异步重试',
        };
    }
  } catch (e) {
    result = {
      witnessMode: 'external-tsa-fallback',
      configured: true,
      protocol: cfg.protocolMode.toUpperCase(),
      status: 'NETWORK_ERROR',
      merkleRoot: payload.merkleRoot,
      tsaReceiptSha256: null,
      error: e.message,
      receipt: null,
      note: '本地联盟链锚定已成功，外部中立 TSA 推送超时或不可达，待异步重试',
    };
  }
  await persistWitnessReceipt(payload.batchNo, result);
  return result;
}

/* ==================================================================
 * 一、批次构建
 * ================================================================== */

/**
 * 把当前待锚定的存证聚合为一个批次，并只上链 1 笔锚点交易。
 *
 * 并发安全：先用事务把候选存证原子地置为 BATCHED（阻止并发批次重复选取），
 * 再在事务外构建 Merkle 树并上链；上链失败则回滚状态为 PENDING。
 *
 * @param {object} opts { limit?:number, actor?:string }
 * @returns {Promise<object>} 批次摘要；无可锚定存证时 { created:false, reason }
 */
async function createBatch(opts = {}) {
  const limit = Math.min(Math.max(Number(opts.limit) || DEFAULT_LIMIT, 1), 2000);
  const actor = opts.actor || 'regulator:system';

  /* --- ① 事务内：锁定并占位候选存证 --- */
  /* ⚠ 走账本事务：chain_tx 在独立账本库里，业务池只有只读视图。
   * 视图上 FOR UPDATE 会被 MySQL 拒绝，必须用实体表加锁。 */
  const picked = await db.ledgerTx(async (conn) => {
    const [rows] = await conn.query(
      `SELECT tx_id, payload_hash, block_index, created_at
         FROM chain_tx
        WHERE anchor_status = 'PENDING'
          AND block_index IS NOT NULL
          AND tx_type <> 'ANCHOR_BATCH'
        ORDER BY block_index ASC, id ASC
        LIMIT ${limit}
        FOR UPDATE`
    );
    if (!rows.length) return null;
    const ids = rows.map((r) => r.tx_id);
    await conn.query(
      `UPDATE chain_tx SET anchor_status = 'BATCHED' WHERE tx_id IN (${ids.map(() => '?').join(',')})`,
      ids
    );
    return rows;
  });

  if (!picked) {
    return {
      created: false,
      reason: 'NO_PENDING_TX',
      hint: '当前没有待锚定的存证。若刚初始化数据库，请先执行 npm run initdb。',
    };
  }

  const leafTxIds = picked.map((r) => r.tx_id);
  const merkleRoot = cu.merkleRoot(leafTxIds);
  const windowFrom = new Date(picked[0].created_at);
  const windowTo = new Date(picked[picked.length - 1].created_at);
  const batchNo = cu.bizNo('AB');

  try {
    /* --- ② 写入批次记录 --- */
    await db.query(
      `INSERT INTO anchor_batch
         (batch_no, leaf_count, merkle_root, algo, window_from, window_to)
       VALUES (?,?,?,?,?,?)`,
      [batchNo, leafTxIds.length, merkleRoot, ANCHOR_ALGO, windowFrom, windowTo]
    );

    /* --- ③ 写入叶节点（批量插入） --- */
    const cols = 'batch_no, leaf_index, tx_id, payload_hash, block_index';
    const CHUNK = 250;
    for (let i = 0; i < picked.length; i += CHUNK) {
      const slice = picked.slice(i, i + CHUNK);
      const ph = slice.map(() => '(?,?,?,?,?)').join(',');
      const params = slice.flatMap((r, j) => [
        batchNo, i + j, r.tx_id, r.payload_hash, r.block_index,
      ]);
      await db.query(`INSERT INTO batch_leaf (${cols}) VALUES ${ph}`, params);
    }

    /* --- ④ 只上链 1 笔锚点交易 ---
     * 锚点交易的 payload 就是批次的「公共承诺」：批次号 + 叶数 + 根 + 时间窗 + 算法。
     * 它自身也受第五道「链下重算绑定」保护 —— 若有人改根，锚点交易立即失配。 */
    const anchored = await anchorSvc.anchor({
      txType: 'ANCHOR_BATCH',
      bizNo: batchNo,
      fromLabel: actor,
      payload: {
        batchNo,
        leafCount: leafTxIds.length,
        merkleRoot,
        algo: ANCHOR_ALGO,
        windowFrom: windowFrom.toISOString(),
        windowTo: windowTo.toISOString(),
        leafDigest: cu.sha256(leafTxIds.join('|')), // 叶序承诺：叶序本身也被锚定
      },
    });

    /* --- ⑤ 回写批次与存证状态 --- */
    await db.query(
      'UPDATE anchor_batch SET anchor_tx_id = ?, anchor_block_index = ? WHERE batch_no = ?',
      [anchored.txId, anchored.blockIndex, batchNo]
    );
    for (let i = 0; i < leafTxIds.length; i += CHUNK) {
      const slice = leafTxIds.slice(i, i + CHUNK);
      await db.ledgerQuery(
        `UPDATE chain_tx SET anchor_status = 'ANCHORED', anchor_batch_no = ?
          WHERE tx_id IN (${slice.map(() => '?').join(',')})`,
        [batchNo, ...slice]
      );
    }
    /* 锚点交易自身不参与被锚定，标为 SELF，避免被后续批次重复收编 */
    await db.ledgerQuery(
      "UPDATE chain_tx SET anchor_status = 'SELF', anchor_batch_no = ? WHERE tx_id = ?",
      [batchNo, anchored.txId]
    );

    /* --- ⑥ 可插拔外部中立根哈希见证（仅推送 32B Merkle Root，未配置诚实标注 local-only） --- */
    const externalWitness = await publishExternalWitness({
      batchNo,
      merkleRoot,
      algo: ANCHOR_ALGO,
      leafCount: leafTxIds.length,
      anchorBlockIndex: anchored.blockIndex,
    });

    return {
      created: true,
      batchNo,
      leafCount: leafTxIds.length,
      merkleRoot,
      algo: ANCHOR_ALGO,
      windowFrom,
      windowTo,
      anchorTxId: anchored.txId,
      anchorBlockIndex: anchored.blockIndex,
      anchorBlockHash: anchored.blockHash,
      /** 关键指标：本批 N 笔存证只消耗 1 个链上锚点 */
      chainAnchorCost: 1,
      compressionRatio: `${leafTxIds.length}:1`,
      witnessMode: externalWitness.witnessMode,
      externalWitness,
    };
  } catch (e) {
    /* 上链或写库失败 → 把占位状态回滚为 PENDING，保证存证不被"卡死" */
    try {
      await db.ledgerQuery(
        `UPDATE chain_tx SET anchor_status = 'PENDING'
          WHERE anchor_status = 'BATCHED' AND tx_id IN (${leafTxIds.map(() => '?').join(',')})`,
        leafTxIds
      );
      await db.query('DELETE FROM batch_leaf WHERE batch_no = ?', [batchNo]);
      await db.query('DELETE FROM anchor_batch WHERE batch_no = ?', [batchNo]);
    } catch (e2) {
      console.error('[anchorBatch] 回滚失败：', e2.message);
    }
    throw e;
  }
}

/* ==================================================================
 * 二、查询与证明
 * ================================================================== */

function mapBatch(r) {
  return {
    id: Number(r.id),
    batchNo: r.batch_no,
    leafCount: Number(r.leaf_count),
    merkleRoot: r.merkle_root,
    algo: r.algo,
    anchorTxId: r.anchor_tx_id,
    anchorBlockIndex: r.anchor_block_index == null ? null : Number(r.anchor_block_index),
    windowFrom: r.window_from,
    windowTo: r.window_to,
    createdAt: r.created_at,
  };
}

/** 批次列表（倒序） */
async function listBatches(page = {}) {
  const p = await db.paginate(
    `SELECT b.*, (SELECT COUNT(*) FROM batch_leaf l WHERE l.batch_no = b.batch_no) AS leaf_actual
       FROM anchor_batch b
      ORDER BY b.id DESC`,
    [],
    page
  );
  return { ...p, rows: p.rows.map((r) => ({ ...mapBatch(r), leafActual: Number(r.leaf_actual) })) };
}

/** 单批次详情（含全部叶） */
async function getBatch(batchNo) {
  const row = await db.one('SELECT * FROM anchor_batch WHERE batch_no = ?', [batchNo]);
  if (!row) return null;
  const leaves = await db.query(
    'SELECT leaf_index, tx_id, payload_hash, block_index FROM batch_leaf WHERE batch_no = ? ORDER BY leaf_index ASC',
    [batchNo]
  );
  return {
    ...mapBatch(row),
    leaves: leaves.map((l) => ({
      leafIndex: Number(l.leaf_index),
      txId: l.tx_id,
      payloadHash: l.payload_hash,
      blockIndex: l.block_index == null ? null : Number(l.block_index),
    })),
  };
}

/**
 * 生成某笔存证的 Merkle 存在性证明路径。
 * 第三方只需 (txId, leafIndex, path, merkleRoot) 四样东西，
 * 即可用 O(log N) 次哈希独立验证该存证确实属于该批次 —— 无需信任服务端。
 */
async function getProof(batchNo, txId) {
  const row = await db.one(
    'SELECT leaf_index FROM batch_leaf WHERE batch_no = ? AND tx_id = ?', [batchNo, txId]
  );
  if (!row) return { found: false, reason: 'TX_NOT_IN_BATCH' };
  const leaves = await db.query(
    'SELECT tx_id FROM batch_leaf WHERE batch_no = ? ORDER BY leaf_index ASC', [batchNo]
  );
  const hashes = leaves.map((l) => l.tx_id);
  const index = Number(row.leaf_index);
  const { root, path } = cu.merkleProof(hashes, index);
  const stored = await db.one('SELECT merkle_root FROM anchor_batch WHERE batch_no = ?', [batchNo]);
  return {
    found: true,
    batchNo,
    txId,
    leafIndex: index,
    leafCount: hashes.length,
    merkleRoot: root,
    merkleRootStored: stored ? stored.merkle_root : null,
    /** 自证：即时重算的根必须等于批次登记的根 */
    rootConsistent: !stored || stored.merkle_root === root,
    path,
    verifyHint: '把 leafHash=txId 与 path 依次哈希，结果必须等于 merkleRoot',
  };
}

/** 锚定统计（供运维与验收使用） */
async function stats() {
  /* 链表在账本库（可能是独立实例），必须走 ledgerQuery —— 走业务池会 ER_NO_SUCH_TABLE */
  const rows = await db.ledgerQuery(
    'SELECT anchor_status, COUNT(*) AS n FROM chain_tx GROUP BY anchor_status'
  );
  const dist = {};
  rows.forEach((r) => { dist[r.anchor_status] = Number(r.n); });
  const b = await db.one(
    'SELECT COUNT(*) AS batches, COALESCE(SUM(leaf_count),0) AS leaves, COALESCE(AVG(leaf_count),0) AS avgLeaves FROM anchor_batch'
  );
  const pending = dist.PENDING || 0;
  const anchored = dist.ANCHORED || 0;
  const selfTx = dist.SELF || 0;
  const total = pending + anchored + selfTx + (dist.BATCHED || 0);
  return {
    tx: { total, pending, anchored, self: selfTx, batched: dist.BATCHED || 0 },
    batch: {
      count: Number(b.batches),
      leavesTotal: Number(b.leaves),
      avgLeafCount: +Number(b.avgLeaves).toFixed(2),
    },
    /** 锚定压缩比 = 被锚定的存证数 / 消耗的锚点交易数 */
    compressionRatio: selfTx > 0 ? +((anchored + selfTx) / selfTx).toFixed(2) : null,
    anchorAlgo: ANCHOR_ALGO,
    externalWitness: (() => {
      const cfg = getExternalWitnessConfig();
      return { witnessMode: cfg.witnessMode, configured: cfg.configured };
    })(),
    semantics: {
      PENDING: '已确认入链，尚未被批量锚定（锚定强度：区块级）',
      BATCHED: '已选入批次，构建中（瞬时态）',
      ANCHORED: '已被批次 Merkle 根覆盖（锚定强度：批次级）',
      SELF: '该交易自身即锚点交易',
    },
  };
}

module.exports = {
  ANCHOR_ALGO,
  buildRfc3161TimeStampReq,
  parseRfc3161PkiStatus,
  getExternalWitnessConfig,
  publishExternalWitness,
  getWitnessReceipt,
  createBatch,
  listBatches,
  getBatch,
  getProof,
  stats,
};
