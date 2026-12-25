/**
 * tools/activate-demo-ent65.js
 * ==============================================================================
 * 为核心演示企业 ent_zjbd（ent_id = 65，陈立恒）补齐剩余 3 项链上业务记录，
 * 使其成为覆盖平台全部功能模块的完整演示企业（幂等，重复执行不产生重复数据）：
 *   1. 碳信用抵销记录（credit_offset + CREDIT_OFFSET 上链）
 *   2. 零知识核算公式证明（zk_formula_proof + ZK_FORMULA_PROOF 上链）
 *   3. 欧盟 CBAM 证书（cbam_certificate + CBAM_CERTIFICATE 上链）
 *
 * 运行前提：业务库（DB_PORT，默认 3306）与链账本库（LEDGER_DB_PORT，默认 3307）均已启动。
 * 用法：node tools/activate-demo-ent65.js
 */
'use strict';

const path = require('path');
process.chdir(path.resolve(__dirname, '..'));

const db = require('../server/db');
const credit = require('../server/services/credit');
const calcEngine = require('../server/services/calcEngine');
const zk = require('../server/services/zkCarbon');
const cbam = require('../server/services/cbam');

const ENT_ID = 65;

(async () => {
  // 0. 前置连通性检查：确认业务库与链账本库均可达，避免产生未上链半成品
  await db.query('SELECT 1');
  if (db.chainPool && typeof db.chainPool.query === 'function') {
    await db.chainPool.query('SELECT 1');
  }

  const results = {};

  // 1. 碳信用抵销（使用已有 CCER 资产 CA2626003711，抵销 500 tCO2e，远低于 5% 上限）
  const existingOffset = await db.one(
    'SELECT offset_no, amount, chain_block_index, chain_tx_id FROM credit_offset WHERE ent_id = ? LIMIT 1',
    [ENT_ID]
  );
  if (existingOffset) {
    results.creditOffset = { reused: true, ...existingOffset };
  } else {
    const asset = await db.one(
      "SELECT id, asset_no FROM credit_asset WHERE ent_id = ? AND status = 'ACTIVE' AND (amount - used_amount) >= 500 ORDER BY id DESC LIMIT 1",
      [ENT_ID]
    );
    if (!asset) throw new Error('未找到可用余额 >= 500 的碳信用资产');
    results.creditOffset = await credit.applyOffset({
      entId: ENT_ID,
      assetId: asset.id,
      amount: 500,
      year: 2026,
      operator: '陈立恒',
    });
  }

  // 2. 零知识核算公式证明（若现有批次缺少分源明细，则先基于真实活动数据跑一次原生核算引擎）
  const existingZkf = await db.one(
    'SELECT id, batch_no, chain_block_index, chain_tx_id FROM zk_formula_proof WHERE ent_id = ? LIMIT 1',
    [ENT_ID]
  );
  if (existingZkf) {
    results.zkFormula = { reused: true, ...existingZkf };
  } else {
    let batch = await db.one(
      `SELECT b.batch_no FROM calc_batch b
         JOIN calc_source_detail d ON d.batch_id = b.id
        WHERE b.ent_id = ? AND b.status <> 'VOID' AND d.status = 'OK' AND d.activity > 0 AND d.ef_value > 0 AND d.emission > 0
        GROUP BY b.id, b.batch_no
        ORDER BY b.year DESC, b.id DESC LIMIT 1`,
      [ENT_ID]
    );
    if (!batch) {
      const calc = await calcEngine.compute({ entId: ENT_ID, year: 2025 });
      const persisted = await calcEngine.persist(calc, { operator: 'ent_zjbd', confirm: true });
      const bRow = await db.one('SELECT id, batch_no FROM calc_batch WHERE batch_no = ?', [persisted.batchNo]);
      const dCnt = await db.value('SELECT COUNT(*) FROM calc_source_detail WHERE batch_id = ?', [bRow.id]);
      if (Number(dCnt) === 0 && (calc.rows || []).length > 0) {
        const cols = ['batch_id', 'source_code', 'source_cn', 'source_type', 'scope',
          'activity', 'activity_unit', 'months_count', 'ef_value', 'ef_source', 'ef_tier',
          'derivation', 'emission', 'status', 'gap_reason', 'data_origin'];
        const vals = calc.rows.map((r) => [
          bRow.id, r.code, r.cn || r.code,
          r.code && r.code.includes('CEMENT') ? 'PROCESS'
            : (Number(r.scope) === 2 ? 'INDIRECT' : (r.activity !== undefined ? 'PROCESS' : 'FUEL')),
          Number(r.scope) || 1,
          r.amount !== undefined ? r.amount : (r.activity !== undefined ? r.activity : null),
          r.amountUnit || r.activityUnit || r.unit || null,
          r.monthsCount || 0,
          r.ef === undefined ? null : r.ef,
          r.source || null,
          r.tier || null,
          (r.formula || '').slice(0, 400) || null,
          r.emission === null || r.emission === undefined ? null : r.emission,
          r.status || 'OK',
          r.gap || null,
          r.dataOrigin || null,
        ]);
        const ph = vals.map(() => '(' + cols.map(() => '?').join(',') + ')').join(',');
        await db.pool.query(`INSERT INTO calc_source_detail (${cols.join(',')}) VALUES ${ph}`, vals.flat());
        results.calcDetailBackfilled = { batchNo: bRow.batch_no, rows: vals.length };
      }
      batch = { batch_no: bRow.batch_no };
    }
    const pf = await zk.buildFormulaProof({ batchNo: batch.batch_no });
    const vr = zk.verifyFormulaProof(pf.publicPayload);
    if (!vr.ok) throw new Error('零知识公式证明自检未通过: ' + vr.reason);
    const saved = await zk.saveFormulaProof(pf, { operator: 'ent_zjbd' });
    results.zkFormula = {
      batchNo: pf.batchNo,
      sourceCount: pf.publicPayload.sourceCodes.length,
      verified: vr.ok,
      ...saved,
    };
  }

  // 3. 欧盟 CBAM 证书（垃圾焚烧发电对应电力 CN 2716 00 00）
  const existingCbam = await db.one(
    'SELECT cert_no, year, chain_block_index, chain_tx_id FROM cbam_certificate WHERE ent_id = ? LIMIT 1',
    [ENT_ID]
  );
  if (existingCbam) {
    results.cbamCert = { reused: true, ...existingCbam };
  } else {
    const cert = await cbam.issueCertificate({
      entId: ENT_ID,
      year: 2025,
      cnCode: '2716 00 00',
      quantity: 50000,
    });
    results.cbamCert = {
      certNo: cert.certNo,
      year: cert.year,
      product: cert.product.nameCn,
      embeddedTotal: cert.embeddedTotal,
      payableEmission: cert.payableEmission,
      netPayableCny: cert.netPayableCny,
      chain: cert.chain,
    };
  }

  console.log('=== ent_zjbd (id=65) 全功能模块激活完成 ===');
  console.log(JSON.stringify(results, null, 2));
  process.exit(0);
})().catch((e) => {
  console.error('[activate-demo-ent65] 执行失败:', e.code || '', e.message);
  console.error('提示：请确认业务库 (3306) 与链账本库 (3307) 均已启动后重试。');
  process.exit(1);
});
