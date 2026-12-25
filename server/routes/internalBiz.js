/**
 * routes/internalBiz.js —— ADR-0002 双端核心三闭环受控内部业务桥接 API
 * ==================================================================================
 * 挂载点：`/api/internal/biz`（位于 app.js 中 routes/international.js 之前）
 *
 * 解决的问题：
 *   小程序与 Web 平台此前共享权威链，但业务库各自独立（SQLite vs MySQL）。
 *   本路由在严格复用 `x-internal-token`（`MINI_ANCHOR_TOKEN` 定长比对）的前提下，
 *   将决赛核心三闭环（企业月报上报 / 核查接单与结论 / 监管预警处置）统一主写至
 *   Web 平台 MySQL 权威业务库 + 权威 PoA 联盟链，消除双端业务演示割裂。
 *
 * 端点清单：
 *   POST /api/internal/biz/report                   闭环 ①：企业月报同源上报 + 派单 + 上链
 *   GET  /api/internal/biz/verify-tasks             闭环 ②：核查任务池分页直读
 *   GET  /api/internal/biz/verify-tasks/:id         闭环 ②：单条核查任务详情直读
 *   POST /api/internal/biz/verify-tasks/:id/accept  闭环 ②：核查员接单
 *   POST /api/internal/biz/verify-tasks/:id/submit  闭环 ②：核查员提交结论 + 上链
 *   GET  /api/internal/biz/alerts                   闭环 ③：监管预警分页直读
 *   POST /api/internal/biz/alerts/:id/handle        闭环 ③：监管预警处置 + 上链
 *
 * @module routes/internalBiz
 */
'use strict';

const crypto = require('crypto');
const express = require('express');
const db = require('../db');
const cu = require('../blockchain/crypto-utils');
const anchorSvc = require('../services/anchor');
const { writeLog, ok, fail, wrap } = require('../middleware/auth');

const router = express.Router();

/* ==================================================================
 * 统一内部互信鉴权（x-internal-token 定长比对）
 * ================================================================== */
function requireInternalToken(req, res, next) {
  const expected = String(process.env.MINI_ANCHOR_TOKEN || '');
  if (!expected) {
    return fail(res, '内部业务桥接未启用（未配置 MINI_ANCHOR_TOKEN）', 403);
  }
  const provided = String(req.headers['x-internal-token'] || '');
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  const same = a.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
  if (!same) {
    return fail(res, '内部业务桥接凭据无效', 403);
  }
  return next();
}

router.use(requireInternalToken);

/* ==================================================================
 * 公共辅助函数
 * ================================================================== */
const CONCLUSION_TO_PLATFORM = {
  符合: 'PASS',
  基本符合: 'CONDITIONAL',
  不符合: 'FAIL',
};

const CONCLUSION_TO_MINI = {
  PASS: '符合',
  CONDITIONAL: '基本符合',
  FAIL: '不符合',
};

function mapAlertStatusToMini(status) {
  if (status === 'CLOSED') return 'HANDLED';
  if (status === 'HANDLING') return 'PROCESSING';
  return 'OPEN';
}

function mapAlertStatusFilterToPlatform(status) {
  const s = String(status || '').toUpperCase();
  if (s === 'HANDLED' || s === 'CLOSED') return 'CLOSED';
  if (s === 'PROCESSING' || s === 'HANDLING') return 'HANDLING';
  if (s === 'OPEN') return 'OPEN';
  return null;
}

function fmtTime(v) {
  if (!v) return null;
  if (v instanceof Date) return v.toISOString().replace('T', ' ').slice(0, 19);
  return String(v).replace('T', ' ').slice(0, 19);
}

function makeActorReq(req, { actorUser, actorName, actorRole, orgId, orgName }) {
  return {
    headers: req.headers,
    ip: req.ip,
    user: {
      id: null,
      username: actorUser || 'mini-bridge',
      realName: actorName || actorUser || 'mini-bridge',
      role: actorRole || 'SYSTEM',
      orgId: orgId || null,
      orgName: orgName || null,
    },
  };
}

async function resolveEnterprise(entId, entName) {
  const id = Number(entId);
  if (Number.isInteger(id) && id > 0) {
    const byId = await db.one('SELECT * FROM enterprise WHERE id = ?', [id]);
    if (byId) return byId;
  }
  const name = String(entName || '').trim();
  if (name) {
    const exact = await db.one('SELECT * FROM enterprise WHERE ent_name = ? LIMIT 1', [name]);
    if (exact) return exact;
  }
  return null;
}

async function assignVerifierForReport(reportId, entId, quarter) {
  const existing = await db.one(
    `SELECT t.id, t.task_no, t.verifier_user, t.deadline, v.org_name
       FROM verify_task t
       LEFT JOIN verifier_org v ON v.id = t.verifier_id
      WHERE t.report_id = ? AND t.status IN ('PENDING', 'PROCESSING')
      ORDER BY t.id DESC LIMIT 1`,
    [reportId]
  );
  if (existing) {
    return {
      id: Number(existing.id),
      taskNo: existing.task_no,
      org: existing.org_name || '第三方核查机构',
      assignee: existing.verifier_user || null,
      deadline: fmtTime(existing.deadline),
      reused: true,
    };
  }

  const SEALED_ORG_IDS = [1, 8];
  const isRealFour = [65, 66, 67, 68].includes(Number(entId));
  const exclude = isRealFour ? [] : SEALED_ORG_IDS;
  let v = null;
  try {
    v = await require('../services/derive').pickVerifier(/河北|保定/, { exclude });
  } catch (e) { /* 降级查首个有效机构 */ }
  if (!v) {
    v = await db.one("SELECT id, org_name FROM verifier_org WHERE status = 'ACTIVE' ORDER BY id ASC LIMIT 1");
  }
  if (!v) return null;

  const acc = await db.one(
    `SELECT username FROM sys_user
      WHERE role = 'VERIFIER' AND org_id = ? AND status = 1
      ORDER BY FIELD(post, 'VER_CLERK', 'VER_REVIEWER', 'ORG_ADMIN'), id LIMIT 1`,
    [v.id]
  );
  const verifierUser = acc ? acc.username : ('ver' + String(v.id).padStart(3, '0'));
  const taskNo = cu.bizNo('VT');
  const [ins] = await db.pool.query(
    `INSERT INTO verify_task (task_no, report_id, ent_id, verifier_id, verifier_user, task_type,
       priority, status, assign_time, deadline, created_at)
     VALUES (?,?,?,?,?,?,?,'PENDING',NOW(),DATE_ADD(NOW(), INTERVAL 30 DAY),NOW())`,
    [taskNo, reportId, entId, v.id, verifierUser, 'ROUTINE', Number(quarter) <= 1 ? 'HIGH' : 'NORMAL']
  );
  await db.query('UPDATE emission_report SET verifier_id = ? WHERE id = ?', [v.id, reportId]);
  const deadline = new Date(Date.now() + 30 * 86400 * 1000).toISOString().replace('T', ' ').slice(0, 19);
  return {
    id: Number(ins.insertId),
    taskNo,
    org: v.org_name,
    assignee: verifierUser,
    deadline,
  };
}

function checkVerifierOwnership(taskRow, actorUser, actorOrg) {
  const user = String(actorUser || '').trim();
  const org = String(actorOrg || '').trim();
  if (taskRow.verifier_user && user && taskRow.verifier_user === user) return true;
  if (taskRow.org_name && org && taskRow.org_name === org) return true;
  if (!taskRow.verifier_user && !taskRow.org_name) return true;
  return false;
}

/* ==================================================================
 * 闭环 ①：企业月报同源上报（POST /api/internal/biz/report）
 * ================================================================== */
router.post('/report', wrap(async (req, res) => {
  const b = req.body || {};
  if (b.actorRole !== 'ENTERPRISE') {
    return fail(res, '仅 ENTERPRISE 角色可执行企业排放上报', 403);
  }
  const actorUser = String(b.actorUser || '').trim();
  if (!actorUser) return fail(res, 'actorUser 必填', 400);

  const entIdNum = Number(b.entId);
  if (!Number.isInteger(entIdNum) || entIdNum <= 0) {
    return fail(res, 'entId 必须为正整数', 400);
  }
  const period = String(b.period || '').trim();
  if (!/^\d{4}-\d{2}$/.test(period)) {
    return fail(res, 'period 格式必须为 YYYY-MM', 400);
  }
  const year = Number(period.slice(0, 4));
  const month = Number(period.slice(5, 7));
  if (month < 1 || month > 12) return fail(res, 'period 月份必须在 01-12 之间', 400);
  const quarter = Math.ceil(month / 3);

  const scope1 = Number(b.scope1);
  const scope2 = Number(b.scope2);
  const total = Number(b.total);
  if (!Number.isFinite(scope1) || scope1 < 0 || !Number.isFinite(scope2) || scope2 < 0 || !Number.isFinite(total) || total <= 0) {
    return fail(res, 'scope1、scope2 须为非负数字且 total 须大于 0', 400);
  }
  const energy = (b.energy !== undefined && b.energy !== null && b.energy !== '')
    ? Number(b.energy) : 0;
  if (!Number.isFinite(energy) || energy < 0) {
    return fail(res, 'energy 须为非负数字或 null', 400);
  }

  const ent = await resolveEnterprise(entIdNum, b.entName);
  if (!ent) return fail(res, `企业 ${entIdNum} 不存在`, 404);

  const existing = await db.one(
    'SELECT * FROM emission_report WHERE ent_id = ? AND period = ? ORDER BY id DESC LIMIT 1',
    [ent.id, period]
  );
  if (existing && existing.status === 'VERIFIED') {
    return fail(res, `该期间（${period}）已核查通过，不可覆盖`, 409);
  }
  if (existing && (existing.status === 'SUBMITTED' || existing.status === 'VERIFYING')) {
    return fail(res, `该期间（${period}）已提交或在核查中，不能重复上报`, 409);
  }

  const outputVal = Number(ent.annual_output) > 0 ? Number((Number(ent.annual_output) / 12).toFixed(2)) : 0;
  const intensity = outputVal > 0 ? Number((total / outputVal).toFixed(4)) : 0;
  const userRemark = String(b.remark || '').trim();
  const remark = (`[小程序月报 ${period}]` + (userRemark ? ' ' + userRemark : '')).slice(0, 500);
  const dataSource = String(b.dataSource || '小程序实测上报').trim().slice(0, 40) || '小程序实测上报';

  let reportId;
  let reportNo;
  if (existing && (existing.status === 'REJECTED' || existing.status === 'DRAFT')) {
    reportId = Number(existing.id);
    reportNo = existing.report_no;
    const [upd] = await db.pool.query(
      `UPDATE emission_report
          SET scope1_emission = ?, scope2_emission = ?, total_emission = ?,
              energy_consumption = ?, output_value = ?, intensity = ?,
              data_source = ?, status = 'SUBMITTED', submit_time = NOW(), remark = ?
        WHERE id = ? AND status IN ('REJECTED', 'DRAFT')`,
      [Number(scope1.toFixed(2)), Number(scope2.toFixed(2)), Number(total.toFixed(2)),
        Number(energy.toFixed(2)), outputVal, intensity,
        dataSource, remark, reportId]
    );
    if (!upd || !upd.affectedRows) {
      return fail(res, `该期间（${period}）状态已变化，请刷新后确认（防并发重复提交）`, 409);
    }
  } else {
    reportNo = cu.bizNo('ER');
    const [ins] = await db.pool.query(
      `INSERT INTO emission_report
        (report_no, ent_id, year, quarter, period, scope1_emission, scope2_emission, total_emission,
         energy_consumption, output_value, intensity, yoy_rate, data_source, status, submit_time, remark, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'SUBMITTED',NOW(),?,NOW())`,
      [reportNo, ent.id, year, quarter, period,
        Number(scope1.toFixed(2)), Number(scope2.toFixed(2)), Number(total.toFixed(2)),
        Number(energy.toFixed(2)), outputVal, intensity, 0,
        dataSource, remark]
    );
    reportId = Number(ins.insertId);
  }

  const chain = await anchorSvc.anchor({
    txType: 'EMISSION_REPORT',
    bizNo: reportNo,
    fromLabel: `ent:${ent.id}`,
    payload: {
      reportNo,
      entId: ent.id,
      entName: ent.ent_name,
      period,
      year,
      quarter,
      scope1: Number(scope1.toFixed(2)),
      scope2: Number(scope2.toFixed(2)),
      totalEmission: Number(total.toFixed(2)),
      energyProvided: b.energy !== undefined && b.energy !== null && b.energy !== '',
      intensity,
      dataSource,
      submitter: actorUser,
      channel: 'miniprogram',
    },
  });

  await db.query(
    'UPDATE emission_report SET chain_block_index = ?, chain_tx_id = ? WHERE id = ?',
    [chain.blockIndex, chain.txId, reportId]
  );

  let task = null;
  try {
    task = await assignVerifierForReport(reportId, ent.id, quarter);
  } catch (e) {
    console.error('[internalBiz/report] 派单失败（上报与上链已成功）：', e && e.message);
  }

  await writeLog(
    makeActorReq(req, { actorUser, actorRole: 'ENTERPRISE', orgId: ent.id, orgName: ent.ent_name }),
    '碳排上报', '小程序同源上报', reportNo,
    `报告期 ${period}，排放总量 ${total.toFixed(2)} tCO2e，已上链 #${chain.blockIndex}`
  );

  ok(res, {
    reportId,
    reportNo,
    entId: Number(ent.id),
    period,
    year,
    quarter,
    status: 'SUBMITTED',
    chain: {
      txId: chain.txId,
      blockIndex: chain.blockIndex,
      blockHash: chain.blockHash,
      payloadHash: chain.payloadHash,
    },
    task,
  }, `上报成功，已同步写入平台业务库与权威链区块 #${chain.blockIndex}`);
}));

/* ==================================================================
 * 闭环 ②：核查任务池、详情、接单、提交结论
 * ================================================================== */
router.get('/verify-tasks', wrap(async (req, res) => {
  const page = Math.max(1, Number(req.query.page) || 1);
  const size = Math.min(50, Math.max(1, Number(req.query.size) || 12));
  const offset = (page - 1) * size;

  const where = [];
  const params = [];
  if (req.query.status) { where.push('t.status = ?'); params.push(String(req.query.status).trim()); }
  const qOrg = req.query.org ? String(req.query.org).trim() : '';
  const qAssignee = req.query.assignee ? String(req.query.assignee).trim() : '';
  if (qOrg && qAssignee) {
    where.push('(v.org_name = ? OR t.verifier_user = ?)');
    params.push(qOrg, qAssignee);
  } else if (qOrg) {
    where.push('v.org_name = ?');
    params.push(qOrg);
  } else if (qAssignee) {
    where.push('t.verifier_user = ?');
    params.push(qAssignee);
  }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';

  const total = Number(await db.value(
    `SELECT COUNT(*) FROM verify_task t LEFT JOIN verifier_org v ON v.id = t.verifier_id ${w}`,
    params
  ) || 0);

  const rawRows = await db.query(
    `SELECT t.id, t.task_no, t.report_id, t.ent_id, t.verifier_id, t.verifier_user,
            t.task_type, t.priority, t.status, t.assign_time, t.deadline, t.finish_time, t.reject_reason,
            e.ent_name, e.industry, e.region,
            r.period, r.report_no, r.total_emission, r.chain_tx_id AS report_chain_tx,
            v.org_name,
            vr.conclusion AS vr_conclusion, vr.deviation_rate AS vr_deviation, vr.chain_tx_id AS vr_chain_tx, vr.opinion AS vr_opinion
       FROM verify_task t
       JOIN enterprise e ON e.id = t.ent_id
       LEFT JOIN emission_report r ON r.id = t.report_id
       LEFT JOIN verifier_org v ON v.id = t.verifier_id
       LEFT JOIN verify_report vr ON vr.id = (
         SELECT MAX(id) FROM verify_report WHERE task_id = t.id
       )
       ${w}
      ORDER BY FIELD(t.status, 'PENDING', 'PROCESSING', 'VERIFYING', 'DONE', 'REJECTED'),
               FIELD(t.priority, 'HIGH', 'NORMAL', 'LOW'),
               t.assign_time DESC
      LIMIT ? OFFSET ?`,
    [...params, size, offset]
  );

  const rows = rawRows.map((r) => ({
    id: Number(r.id),
    task_no: r.task_no,
    ent_id: Number(r.ent_id),
    ent_name: r.ent_name,
    short_name: r.ent_name,
    period: r.period || '',
    org: r.org_name || '第三方核查机构',
    assignee: r.verifier_user || null,
    task_type: r.task_type || 'ROUTINE',
    priority: r.priority || 'NORMAL',
    status: r.status === 'VERIFYING' ? 'PROCESSING' : r.status,
    platformStatus: r.status,
    risk_level: r.priority === 'HIGH' ? 'HIGH' : 'LOW',
    assign_at: fmtTime(r.assign_time),
    deadline: fmtTime(r.deadline),
    finish_at: fmtTime(r.finish_time),
    progress: r.status === 'DONE' ? 100 : (r.status === 'PROCESSING' || r.status === 'VERIFYING' ? 50 : 0),
    conclusion: r.vr_conclusion ? (CONCLUSION_TO_MINI[r.vr_conclusion] || r.vr_conclusion) : null,
    deviation_pct: r.vr_deviation !== null && r.vr_deviation !== undefined ? Number(r.vr_deviation) : null,
    site_count: 4,
    verified_count: r.status === 'DONE' ? 4 : 0,
    note: r.vr_opinion || r.reject_reason || null,
    chain_tx: r.vr_chain_tx || r.report_chain_tx || null,
  }));

  const aggRows = await db.query(
    `SELECT t.status, COUNT(*) AS cnt FROM verify_task t LEFT JOIN verifier_org v ON v.id = t.verifier_id ${w} GROUP BY t.status`,
    params
  );
  const stat = { total: 0, pending: 0, processing: 0, done: 0, rejected: 0 };
  for (const a of aggRows) {
    const c = Number(a.cnt || 0);
    stat.total += c;
    if (a.status === 'PENDING') stat.pending += c;
    else if (a.status === 'PROCESSING' || a.status === 'VERIFYING') stat.processing += c;
    else if (a.status === 'DONE') stat.done += c;
    else if (a.status === 'REJECTED') stat.rejected += c;
  }

  ok(res, {
    rows,
    total,
    page,
    size,
    pages: Math.max(1, Math.ceil(total / size)),
    stat,
  });
}));

router.get('/verify-tasks/:id', wrap(async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return fail(res, '任务 ID 非法', 400);

  const t = await db.one(
    `SELECT t.*, e.ent_name, e.industry, e.region, e.credit_score, e.status AS ent_status,
            r.report_no, r.period, r.scope1_emission, r.scope2_emission, r.total_emission,
            r.intensity, r.energy_consumption, r.data_source, r.status AS report_status, r.chain_tx_id AS report_chain_tx,
            v.org_name
       FROM verify_task t
       JOIN enterprise e ON e.id = t.ent_id
       LEFT JOIN emission_report r ON r.id = t.report_id
       LEFT JOIN verifier_org v ON v.id = t.verifier_id
      WHERE t.id = ?`,
    [id]
  );
  if (!t) return fail(res, '核查任务不存在', 404);

  const vr = await db.one('SELECT * FROM verify_report WHERE task_id = ? ORDER BY id DESC LIMIT 1', [id]);
  const auditLogs = await db.query(
    `SELECT username AS operator, role, action, detail, created_at
       FROM audit_log
      WHERE target = ? OR target = ?
      ORDER BY id ASC LIMIT 20`,
    [t.task_no, vr ? vr.report_no : t.task_no]
  );

  ok(res, {
    task: {
      id: Number(t.id),
      task_no: t.task_no,
      ent_id: Number(t.ent_id),
      ent_name: t.ent_name,
      short_name: t.ent_name,
      period: t.period || '',
      org: t.org_name || '第三方核查机构',
      assignee: t.verifier_user || null,
      task_type: t.task_type || 'ROUTINE',
      priority: t.priority || 'NORMAL',
      status: t.status === 'VERIFYING' ? 'PROCESSING' : t.status,
      platformStatus: t.status,
      assign_at: fmtTime(t.assign_time),
      deadline: fmtTime(t.deadline),
      finish_at: fmtTime(t.finish_time),
      progress: t.status === 'DONE' ? 100 : (t.status === 'PROCESSING' || t.status === 'VERIFYING' ? 50 : 0),
      conclusion: vr ? (CONCLUSION_TO_MINI[vr.conclusion] || vr.conclusion) : null,
      deviation_pct: vr ? Number(vr.deviation_rate) : null,
      note: (vr && vr.opinion) || t.reject_reason || null,
    },
    ent: {
      id: Number(t.ent_id),
      name: t.ent_name,
      short: t.ent_name,
      industry: t.industry,
      region: t.region,
      city: t.region,
      score: Number(t.credit_score || 0),
      status: t.ent_status,
    },
    report: t.report_no ? {
      reportNo: t.report_no,
      period: t.period,
      scope1: Number(t.scope1_emission || 0),
      scope2: Number(t.scope2_emission || 0),
      total: Number(t.total_emission || 0),
      intensity: Number(t.intensity || 0),
      energy: Number(t.energy_consumption || 0),
      source: t.data_source,
      status: t.report_status,
      chainTx: t.report_chain_tx,
    } : null,
    logs: auditLogs.map((l) => ({
      task_no: t.task_no,
      ent_name: t.ent_name,
      action: l.action,
      detail: l.detail,
      operator: l.operator,
      org: t.org_name || '第三方核查机构',
      ts: fmtTime(l.created_at),
    })),
  });
}));

router.post('/verify-tasks/:id/accept', wrap(async (req, res) => {
  const b = req.body || {};
  if (b.actorRole !== 'VERIFIER') {
    return fail(res, '仅 VERIFIER 角色可受理核查任务', 403);
  }
  const actorUser = String(b.actorUser || '').trim();
  if (!actorUser) return fail(res, 'actorUser 必填', 400);

  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return fail(res, '任务 ID 非法', 400);

  const t = await db.one(
    `SELECT t.*, v.org_name
       FROM verify_task t
       LEFT JOIN verifier_org v ON v.id = t.verifier_id
      WHERE t.id = ?`,
    [id]
  );
  if (!t) return fail(res, '核查任务不存在', 404);
  if (!checkVerifierOwnership(t, actorUser, b.actorOrg)) {
    return fail(res, '无权操作其他核查机构或他人的核查任务', 403);
  }
  if (t.status !== 'PENDING') {
    return fail(res, '该任务已受理或已结束，无需重复接单', 409);
  }

  const [upd] = await db.pool.query(
    "UPDATE verify_task SET status = 'PROCESSING' WHERE id = ? AND status = 'PENDING'",
    [id]
  );
  if (!upd || !upd.affectedRows) {
    return fail(res, '该任务已被并发受理或状态已变更，请刷新后确认', 409);
  }
  await db.query("UPDATE emission_report SET status = 'VERIFYING' WHERE id = ?", [t.report_id]);

  await writeLog(
    makeActorReq(req, { actorUser, actorName: b.actorName, actorRole: 'VERIFIER', orgId: t.verifier_id, orgName: t.org_name }),
    '核查作业', '小程序受理核查任务', t.task_no,
    `核查员 ${actorUser} 确认接单并进入现场/材料核查`
  );

  ok(res, { id, taskNo: t.task_no, status: 'PROCESSING' }, '接单成功，平台业务库已同步更新');
}));

router.post('/verify-tasks/:id/submit', wrap(async (req, res) => {
  const b = req.body || {};
  if (b.actorRole !== 'VERIFIER') {
    return fail(res, '仅 VERIFIER 角色可提交核查结论', 403);
  }
  const actorUser = String(b.actorUser || '').trim();
  if (!actorUser) return fail(res, 'actorUser 必填', 400);

  const conclusionMini = String(b.conclusion || '').trim();
  const platformConclusion = CONCLUSION_TO_PLATFORM[conclusionMini];
  if (!platformConclusion) {
    return fail(res, '结论只能是 符合 / 基本符合 / 不符合', 400);
  }

  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return fail(res, '任务 ID 非法', 400);

  const t = await db.one(
    `SELECT t.*, r.report_no, r.period, r.total_emission, e.ent_name, v.org_name
       FROM verify_task t
       JOIN emission_report r ON r.id = t.report_id
       JOIN enterprise e ON e.id = t.ent_id
       LEFT JOIN verifier_org v ON v.id = t.verifier_id
      WHERE t.id = ?`,
    [id]
  );
  if (!t) return fail(res, '核查任务不存在', 404);
  if (!checkVerifierOwnership(t, actorUser, b.actorOrg)) {
    return fail(res, '无权为其他核查机构或他人的任务出具结论', 403);
  }
  if (t.status === 'DONE' || t.status === 'REJECTED') {
    return fail(res, '该任务已出具结论，无法重复提交', 409);
  }

  const declared = Number(t.total_emission || 0);
  const deviationPct = Number.isFinite(Number(b.deviationPct)) ? Number(b.deviationPct) : 0;
  const verified = Number((declared * (1 + deviationPct / 100)).toFixed(2));
  const note = String(b.note || '').slice(0, 500);
  const checklist = Array.isArray(b.checklist)
    ? b.checklist.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 10)
    : [];
  const auditor = String(b.actorName || actorUser);
  const vReportNo = cu.bizNo('VR');
  const sealHash = cu.sha256(`${vReportNo}|${verified}|${auditor}|${platformConclusion}|${t.verifier_id}`);

  const nextTaskStatus = platformConclusion === 'FAIL' ? 'REJECTED' : 'DONE';
  const nextReportStatus = platformConclusion === 'FAIL' ? 'REJECTED' : 'VERIFIED';

  /* 先以状态前置条件原子抢占任务终态，防并发重复出块上链 */
  const [updTask] = await db.pool.query(
    "UPDATE verify_task SET status = ?, finish_time = NOW(), reject_reason = ? WHERE id = ? AND status NOT IN ('DONE', 'REJECTED')",
    [nextTaskStatus, platformConclusion === 'FAIL' ? (note || '核查不通过') : null, t.id]
  );
  if (!updTask || !updTask.affectedRows) {
    return fail(res, '该任务已被并发出具结论，请勿重复提交', 409);
  }

  const [ins] = await db.pool.query(
    `INSERT INTO verify_report (report_no, task_id, emission_report_id, ent_id, verifier_id,
       declared_value, verified_value, deviation_rate, conclusion, opinion, auditor, seal_hash,
       issue_time, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,NOW(),NOW())`,
    [vReportNo, t.id, t.report_id, t.ent_id, t.verifier_id,
      declared, verified, deviationPct, platformConclusion,
      note || '经小程序移动端现场核查并上链存证。', auditor, sealHash]
  );
  const vrId = Number(ins.insertId);

  const chain = await anchorSvc.anchor({
    txType: 'VERIFY_REPORT',
    bizNo: vReportNo,
    fromLabel: `verifier:${t.verifier_id}`,
    payload: {
      verifyReportNo: vReportNo,
      taskNo: t.task_no,
      emissionReportNo: t.report_no,
      entId: t.ent_id,
      entName: t.ent_name,
      verifierId: t.verifier_id,
      verifierOrg: t.org_name,
      declared,
      verified,
      deviationRate: deviationPct,
      conclusion: platformConclusion,
      conclusionMini,
      checklist,
      sealHash,
      auditor,
      reviewStage: 'MOBILE_VERIFIED_ANCHORED',
      channel: 'miniprogram',
    },
  });

  await db.query(
    'UPDATE verify_report SET chain_block_index = ?, chain_tx_id = ? WHERE id = ?',
    [chain.blockIndex, chain.txId, vrId]
  );
  await db.query(
    'UPDATE emission_report SET status = ?, verify_time = NOW() WHERE id = ?',
    [nextReportStatus, t.report_id]
  );

  if (platformConclusion === 'FAIL') {
    await db.query(
      `INSERT INTO alert_record (alert_no, ent_id, alert_type, level, title, content, metric, status, created_at)
       VALUES (?,?, 'DATA_ABNORMAL', 'HIGH', ?, ?, '核查结论', 'OPEN', NOW())`,
      [cu.bizNo('AL'), t.ent_id, `${t.ent_name}${t.period}核查未通过`,
        `核查机构认定排放量 ${verified} tCO2e，与企业申报值 ${declared} tCO2e 偏差 ${deviationPct}%，已触发预警。`]
    );
  }

  await writeLog(
    makeActorReq(req, { actorUser, actorName: b.actorName, actorRole: 'VERIFIER', orgId: t.verifier_id, orgName: t.org_name }),
    '核查作业', '小程序出具核查结论', vReportNo,
    `任务 ${t.task_no} 结论 ${conclusionMini}（${platformConclusion}），偏差 ${deviationPct}%，已上链 #${chain.blockIndex}`
  );

  ok(res, {
    id: Number(t.id),
    taskNo: t.task_no,
    verifyReportNo: vReportNo,
    status: nextTaskStatus,
    emissionStatus: nextReportStatus,
    conclusion: conclusionMini,
    platformConclusion,
    reviewStage: 'MOBILE_VERIFIED_ANCHORED',
    chain: {
      txId: chain.txId,
      blockIndex: chain.blockIndex,
      blockHash: chain.blockHash,
      payloadHash: chain.payloadHash,
    },
  }, `核查结论已同步写入平台并上链 #${chain.blockIndex}`);
}));

/* ==================================================================
 * 闭环 ③：监管预警直读与处置
 * ================================================================== */
router.get('/alerts', wrap(async (req, res) => {
  const page = Math.max(1, Number(req.query.page) || 1);
  const size = Math.min(50, Math.max(1, Number(req.query.size) || 12));
  const offset = (page - 1) * size;

  const where = [];
  const params = [];
  if (req.query.level) { where.push('a.level = ?'); params.push(String(req.query.level).trim()); }
  if (req.query.status) {
    const mapped = mapAlertStatusFilterToPlatform(req.query.status);
    if (mapped) { where.push('a.status = ?'); params.push(mapped); }
  }
  if (req.query.entId && Number(req.query.entId) > 0) {
    where.push('a.ent_id = ?'); params.push(Number(req.query.entId));
  }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';

  const total = Number(await db.value(`SELECT COUNT(*) FROM alert_record a ${w}`, params) || 0);
  const rawRows = await db.query(
    `SELECT a.*, e.ent_name
       FROM alert_record a
       LEFT JOIN enterprise e ON e.id = a.ent_id
       ${w}
      ORDER BY FIELD(a.status, 'OPEN', 'HANDLING', 'CLOSED'),
               FIELD(a.level, 'HIGH', 'MEDIUM', 'LOW'),
               a.created_at DESC
      LIMIT ? OFFSET ?`,
    [...params, size, offset]
  );

  const rows = rawRows.map((a) => ({
    id: Number(a.id),
    alert_no: a.alert_no,
    ent_id: a.ent_id ? Number(a.ent_id) : null,
    ent_name: a.ent_name || '全网监测',
    short_name: a.ent_name || '全网监测',
    level: a.level,
    type: a.alert_type,
    title: a.title,
    detail: a.content || '',
    metric: a.metric || '',
    metric_unit: '',
    deviation: null,
    status: mapAlertStatusToMini(a.status),
    platformStatus: a.status,
    created_at: fmtTime(a.created_at),
    handled_at: fmtTime(a.closed_at),
    handler: a.handler || null,
    action: a.handle_note || null,
    chain_tx: null,
    source: 'platform',
  }));

  ok(res, {
    rows,
    total,
    page,
    size,
    pages: Math.max(1, Math.ceil(total / size)),
  });
}));

router.post('/alerts/:id/handle', wrap(async (req, res) => {
  const b = req.body || {};
  if (b.actorRole !== 'REGULATOR') {
    return fail(res, '仅 REGULATOR 角色可执行监管预警处置', 403);
  }
  const actorUser = String(b.actorUser || '').trim();
  if (!actorUser) return fail(res, 'actorUser 必填', 400);

  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return fail(res, '预警 ID 非法', 400);

  const a = await db.one(
    `SELECT a.*, e.ent_name
       FROM alert_record a
       LEFT JOIN enterprise e ON e.id = a.ent_id
      WHERE a.id = ?`,
    [id]
  );
  if (!a) return fail(res, '预警记录不存在', 404);
  if (a.status === 'CLOSED') return fail(res, '该预警已销警关闭', 409);

  const rawAct = String(b.action || 'HANDLED').toUpperCase();
  const targetPlatformStatus = rawAct === 'HANDLING' ? 'HANDLING' : 'CLOSED';
  const note = (String(b.note || '').trim() || '已通过小程序监管端下发整改通知单，要求企业限期反馈。').slice(0, 500);
  const handler = String(b.actorName || actorUser || '监管员').slice(0, 50);

  const [updAlert] = await db.pool.query(
    "UPDATE alert_record SET status = ?, handler = ?, handle_note = ?, closed_at = ? WHERE id = ? AND status <> 'CLOSED'",
    [targetPlatformStatus, handler, note, targetPlatformStatus === 'CLOSED' ? new Date() : null, id]
  );
  if (!updAlert || !updAlert.affectedRows) {
    return fail(res, '该预警已被并发销警关闭，请刷新后确认', 409);
  }

  const chain = await anchorSvc.anchor({
    txType: 'ALERT_HANDLE',
    bizNo: a.alert_no,
    fromLabel: `regulator:${actorUser}`,
    payload: {
      alertNo: a.alert_no,
      entId: a.ent_id,
      entName: a.ent_name,
      level: a.level,
      type: a.alert_type,
      title: a.title,
      action: note,
      status: targetPlatformStatus,
      handler,
      handledAt: fmtTime(new Date()),
      channel: 'miniprogram',
    },
  });

  await writeLog(
    makeActorReq(req, { actorUser, actorName: b.actorName, actorRole: 'REGULATOR' }),
    '预警处置', targetPlatformStatus === 'CLOSED' ? '小程序关闭预警' : '小程序受理预警',
    a.alert_no, `${note}（已上链 #${chain.blockIndex}）`
  );

  ok(res, {
    id: Number(a.id),
    alertNo: a.alert_no,
    status: mapAlertStatusToMini(targetPlatformStatus),
    platformStatus: targetPlatformStatus,
    handler,
    note,
    chain: {
      txId: chain.txId,
      blockIndex: chain.blockIndex,
      blockHash: chain.blockHash,
      payloadHash: chain.payloadHash,
    },
  }, `预警处置已同步至平台业务库并上链 #${chain.blockIndex}`);
}));

module.exports = router;
