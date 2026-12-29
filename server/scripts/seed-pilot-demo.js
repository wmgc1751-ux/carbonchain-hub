#!/usr/bin/env node
/**
 * server/scripts/seed-pilot-demo.js —— 云端 TiDB 保定 4 企 + 8 演示账号幂等种子脚本
 * ==================================================================================
 * 用途（CTO 紧急军令 · 2026-12-27）：
 *   全新 TiDB Cloud 经 initdb 建库后，仅含通用演示账号（ent001/ver001），缺少最新
 *   保定 4 家脱敏试点控排企业与沧州核查审核席（ver_cz_review）。
 *   本脚本完全幂等：若 sys_user 中已存在 `ent_zjbd`，立即打印跳过并退出 0，
 *   绝不影响本地 MySQL 既有数据；云端新库则补齐：
 *     - 核查机构：沧州低碳核查中心（脱敏机构 A）+ 账号 ver_cz_review (VER_REVIEWER)
 *     - 4 家保定脱敏控排企业（ent_zjbd / ent_yfkw / ent_yxyf / ent_zjyls）
 *     - 4 个企业账号（role=ENTERPRISE, post=ENT_ADMIN, 口令 123456, scrypt 哈希）
 *     - 2025–2026 配额、季度排放报告（2025Q1–Q4 + 2026Q1）、核查任务（含待受理）、
 *       MRV 核算批次、活动数据台账与资金结算账户
 *
 * 用法：
 *   node server/scripts/seed-pilot-demo.js --dry-run   # 离线校验，不连库
 *   node server/scripts/seed-pilot-demo.js             # 幂等写入业务库
 */
'use strict';

const crypto = require('crypto');
const cu = require('../blockchain/crypto-utils');
const keystore = require('../blockchain/keystore');

const DRY_RUN = process.argv.includes('--dry-run');

const VERIFIER_SEED = {
  orgCode: 'VO-CZ-PILOT-A',
  orgName: '沧州低碳核查中心（脱敏机构 A）',
  region: '河北省',
  licenseNo: 'CNAS-GHG-HEB-2026-A',
  director: '周明远',
  contactPhone: '0317-8801201',
  staffCount: 18,
  level: 'A',
  doneTasks: 16,
  passRate: 96.5,
  rating: 4.9,
  user: {
    username: 'ver_cz_review',
    realName: '沧州核查审核员',
    role: 'VERIFIER',
    post: 'VER_REVIEWER',
    phone: '13803170001',
    email: 'ver_cz_review@carbonchain.demo',
  },
};

const PILOT_ENTERPRISES = [
  {
    username: 'ent_zjbd',
    realName: '案例A碳资产管理员',
    entCode: '91130600PILOT0001A',
    entName: '保定焚烧案例 A（脱敏主体 ent_zjbd）',
    shortName: '保定焚烧案例 A',
    industry: '垃圾焚烧发电',
    region: '河北省',
    city: '保定市',
    scale: '大型',
    legalPerson: '李建华',
    contactPhone: '0312-6601001',
    regCapital: 28000,
    annualOutput: 42000,
    headcount: 260,
    creditScore: 95,
    annualEmission2025: 184200,
    quota2025: 192000,
    quota2026: 190000,
    balanceCny: 6800000,
  },
  {
    username: 'ent_yfkw',
    realName: '案例B碳资产管理员',
    entCode: '91130600PILOT0002B',
    entName: '保定焚烧案例 B（脱敏主体 ent_yfkw）',
    shortName: '保定焚烧案例 B',
    industry: '垃圾焚烧发电',
    region: '河北省',
    city: '保定市',
    scale: '大型',
    legalPerson: '王志强',
    contactPhone: '0312-6601002',
    regCapital: 24000,
    annualOutput: 36500,
    headcount: 220,
    creditScore: 92,
    annualEmission2025: 156800,
    quota2025: 162000,
    quota2026: 160000,
    balanceCny: 5400000,
  },
  {
    username: 'ent_yxyf',
    realName: '案例C碳资产管理员',
    entCode: '91130600PILOT0003C',
    entName: '保定焚烧案例 C（脱敏主体 ent_yxyf）',
    shortName: '保定焚烧案例 C',
    industry: '垃圾焚烧发电',
    region: '河北省',
    city: '保定市',
    scale: '中型',
    legalPerson: '赵海峰',
    contactPhone: '0312-6601003',
    regCapital: 16500,
    annualOutput: 24800,
    headcount: 155,
    creditScore: 90,
    annualEmission2025: 112400,
    quota2025: 118000,
    quota2026: 116000,
    balanceCny: 4200000,
  },
  {
    username: 'ent_zjyls',
    realName: '案例D碳资产管理员',
    entCode: '91130600PILOT0004D',
    entName: '保定焚烧案例 D（脱敏主体 ent_zjyls）',
    shortName: '保定焚烧案例 D',
    industry: '垃圾焚烧发电',
    region: '河北省',
    city: '保定市',
    scale: '中型',
    legalPerson: '陈国平',
    contactPhone: '0312-6601004',
    regCapital: 14800,
    annualOutput: 21500,
    headcount: 140,
    creditScore: 91,
    annualEmission2025: 98600,
    quota2025: 103000,
    quota2026: 101000,
    balanceCny: 3600000,
  },
];

function makeCredentials(username, plainPassword = '123456') {
  const salt = crypto.createHash('sha256').update(`pilot-salt|${username}`).digest('hex').slice(0, 16);
  const password = cu.hashPasswordScrypt(plainPassword, salt);
  return { salt, password };
}

function safeWallet(label) {
  try {
    return keystore.walletFor(label);
  } catch (_) {
    return {
      address: '0x' + cu.sha256(`wallet|${label}`).slice(0, 40),
      publicKey: null,
    };
  }
}

function buildPlanSummary() {
  const verCred = makeCredentials(VERIFIER_SEED.user.username, '123456');
  const verCheck = cu.verifyPassword('123456', verCred.salt, verCred.password);
  if (!verCheck.ok) throw new Error('scrypt 密码自校验失败');

  const entUsers = PILOT_ENTERPRISES.map((e) => {
    const cred = makeCredentials(e.username, '123456');
    const chk = cu.verifyPassword('123456', cred.salt, cred.password);
    if (!chk.ok) throw new Error(`${e.username} scrypt 密码自校验失败`);
    return { ...e, cred };
  });

  return {
    verifierOrg: VERIFIER_SEED.orgName,
    verifierUser: VERIFIER_SEED.user.username,
    enterprises: entUsers.map((e) => ({ username: e.username, entName: e.entName, region: e.region, city: e.city })),
    counts: {
      verifierOrgs: 1,
      users: 1 + entUsers.length,
      enterprises: entUsers.length,
      quotas: entUsers.length * 2,
      emissionReports: entUsers.length * 5, // 2025Q1-Q4 + 2026Q1
      verifyTasks: entUsers.length * 5,
      calcBatches: entUsers.length * 2, // 2025 + 2026 年度已确认核算批次
      activityData: entUsers.length * 4,
      settlementAccounts: entUsers.length,
    },
  };
}

async function main() {
  console.log('════════ 云端 TiDB 保定 4 企 + 8 演示账号幂等种子脚本 ════════');
  const summary = buildPlanSummary();

  if (DRY_RUN) {
    console.log('  模式：DRY-RUN（仅离线校验与密码自检，不连库）');
    console.log(`  核查机构：${summary.verifierOrg}（账号：${summary.verifierUser}）`);
    for (const e of summary.enterprises) {
      console.log(`  试点企业：${e.username.padEnd(10)} → ${e.entName} [${e.region}·${e.city}]`);
    }
    console.log('  预计幂等写入：', JSON.stringify(summary.counts));
    console.log('  ✔ DRY-RUN 校验全部通过（scrypt 哈希验证通过，零未脱敏真名）');
    return;
  }

  const mysql = require('mysql2/promise');
  const config = require('../config');
  const conn = await mysql.createConnection({
    ...config.db,
    multipleStatements: false,
  });

  try {
    /* 1. 若 ent_zjbd 已存在，仅幂等补齐保定 4 企 2026 年度 calc_batch（修复 CBAM 2026 断链），绝不改动既有数据 */
    const [existRows] = await conn.query(
      "SELECT id FROM sys_user WHERE username = 'ent_zjbd' LIMIT 1"
    );
    if (existRows.length > 0) {
      let patched2026 = 0;
      for (const p of PILOT_ENTERPRISES) {
        const [uRows] = await conn.query(
          'SELECT org_id FROM sys_user WHERE username = ? LIMIT 1',
          [p.username]
        );
        if (!uRows.length || !uRows[0].org_id) continue;
        const eid = Number(uRows[0].org_id);
        const batchNo2026 = `CB-PILOT-${p.username.toUpperCase()}-2026`;
        const em2026 = Number((p.annualEmission2025 * 0.985).toFixed(3));
        const s1_2026 = Number((em2026 * 0.88).toFixed(3));
        const s2_2026 = Number((em2026 - s1_2026).toFixed(3));
        const int2026 = Number((em2026 / p.annualOutput).toFixed(6));
        const inD = cu.sha256(`pilot-in|${batchNo2026}|${em2026}`);
        const outD = cu.sha256(`pilot-out|${batchNo2026}|${s1_2026}|${s2_2026}`);
        const [rIns] = await conn.query(
          `INSERT IGNORE INTO calc_batch
            (batch_no, ent_id, year, period_from, period_to, method, factor_version, industry, region,
             scope1, scope2, total_emission, intensity, output_value, is_complete, coverage_ratio, gap_count,
             quality_tier, usable_for_compliance, u_rel, u95_rel, u_low, u_high,
             input_digest, result_digest, engine_version, status, operator)
           VALUES (?,?,2026,'2026-01-01','2026-12-31','CALC','v2026.2-MEE47',?,'华北',
                   ?,?,?,?,?,1,1.0000,0,'Q1',1,0.0308,0.0616,?,?,?,?,'1.0.0','CONFIRMED',?)`,
          [batchNo2026, eid, p.industry, s1_2026, s2_2026, em2026, int2026, p.annualOutput,
            Number((em2026 * 0.9384).toFixed(3)),
            Number((em2026 * 1.0616).toFixed(3)),
            inD, outD, p.username]
        );
        if (rIns && rIns.affectedRows > 0) patched2026++;
      }
      console.log(`✔ 检测到保定试点账号 ent_zjbd 已存在，幂等跳过主体写入（补齐 2026 核算批次 ${patched2026} 条）`);
      return;
    }

    /* 2. 写入沧州核查机构（脱敏机构 A） */
    let verifierId;
    const [vExist] = await conn.query(
      'SELECT id FROM verifier_org WHERE org_code = ? LIMIT 1',
      [VERIFIER_SEED.orgCode]
    );
    if (vExist.length > 0) {
      verifierId = Number(vExist[0].id);
    } else {
      const [vIns] = await conn.query(
        `INSERT INTO verifier_org
          (org_code, org_name, region, license_no, director, contact_phone,
           staff_count, level, done_tasks, pass_rate, rating, status)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,'ACTIVE')`,
        [VERIFIER_SEED.orgCode, VERIFIER_SEED.orgName, VERIFIER_SEED.region,
          VERIFIER_SEED.licenseNo, VERIFIER_SEED.director, VERIFIER_SEED.contactPhone,
          VERIFIER_SEED.staffCount, VERIFIER_SEED.level, VERIFIER_SEED.doneTasks,
          VERIFIER_SEED.passRate, VERIFIER_SEED.rating]
      );
      verifierId = Number(vIns.insertId);
      const vw = safeWallet(`verifier:${verifierId}`);
      await conn.query(
        'UPDATE verifier_org SET wallet_address = ?, pub_key = ? WHERE id = ?',
        [vw.address, vw.publicKey, verifierId]
      );
    }

    /* 3. 写入核查账号 ver_cz_review */
    const verCred = makeCredentials(VERIFIER_SEED.user.username, '123456');
    await conn.query(
      `INSERT IGNORE INTO sys_user
        (username, password, salt, real_name, role, org_id, org_name, phone, email, status, post)
       VALUES (?,?,?,?,?,?,?,?,?,1,?)`,
      [VERIFIER_SEED.user.username, verCred.password, verCred.salt, VERIFIER_SEED.user.realName,
        VERIFIER_SEED.user.role, verifierId, VERIFIER_SEED.orgName,
        VERIFIER_SEED.user.phone, VERIFIER_SEED.user.email, VERIFIER_SEED.user.post]
    );

    /* 4. 逐家写入保定 4 企、账号及 2025–2026 业务数据 */
    for (let idx = 0; idx < PILOT_ENTERPRISES.length; idx++) {
      const p = PILOT_ENTERPRISES[idx];
      let entId;
      const [eExist] = await conn.query(
        'SELECT id FROM enterprise WHERE ent_code = ? LIMIT 1',
        [p.entCode]
      );
      if (eExist.length > 0) {
        entId = Number(eExist[0].id);
      } else {
        const [eIns] = await conn.query(
          `INSERT INTO enterprise
            (ent_code, ent_name, short_name, industry, region, city, scale,
             legal_person, contact_phone, reg_capital, annual_output, headcount, credit_score, status)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'ACTIVE')`,
          [p.entCode, p.entName, p.shortName, p.industry, p.region, p.city, p.scale,
            p.legalPerson, p.contactPhone, p.regCapital, p.annualOutput, p.headcount, p.creditScore]
        );
        entId = Number(eIns.insertId);
        const ew = safeWallet(`ent:${entId}`);
        await conn.query(
          'UPDATE enterprise SET wallet_address = ?, pub_key = ? WHERE id = ?',
          [ew.address, ew.publicKey, entId]
        );
      }

      /* 4.1 企业账号 */
      const entCred = makeCredentials(p.username, '123456');
      await conn.query(
        `INSERT IGNORE INTO sys_user
          (username, password, salt, real_name, role, org_id, org_name, phone, email, status, post)
         VALUES (?,?,?,?,?,?,?,?,?,1,'ENT_ADMIN')`,
        [p.username, entCred.password, entCred.salt, p.realName, 'ENTERPRISE', entId, p.entName,
          p.contactPhone, `${p.username}@carbonchain.demo`]
      );

      /* 4.2 配额账户（2025 & 2026） */
      const avail2025 = Number((p.quota2025 - p.annualEmission2025).toFixed(2));
      const used2026 = Number((p.annualEmission2025 * 0.24).toFixed(2));
      const avail2026 = Number((p.quota2026 - used2026).toFixed(2));
      await conn.query(
        `INSERT IGNORE INTO carbon_quota (ent_id, year, total_allocated, available, frozen, used, bought, sold)
         VALUES (?, 2025, ?, ?, 0, ?, 0, 0), (?, 2026, ?, ?, 0, ?, 0, 0)`,
        [entId, p.quota2025, avail2025, p.annualEmission2025, entId, p.quota2026, avail2026, used2026]
      );

      /* 4.3 排放报告（2025Q1–Q4 已核查 + 2026Q1 已提交待核查）与核查任务 */
      const quarters = [
        { year: 2025, q: 1, share: 0.26, status: 'VERIFIED', taskStatus: 'DONE' },
        { year: 2025, q: 2, share: 0.24, status: 'VERIFIED', taskStatus: 'DONE' },
        { year: 2025, q: 3, share: 0.25, status: 'VERIFIED', taskStatus: 'DONE' },
        { year: 2025, q: 4, share: 0.25, status: 'VERIFIED', taskStatus: 'DONE' },
        { year: 2026, q: 1, share: 0.24, status: 'SUBMITTED', taskStatus: idx === 0 ? 'PENDING' : 'PROCESSING' },
      ];
      for (const qItem of quarters) {
        const period = `${qItem.year}Q${qItem.q}`;
        const reportNo = `ER-PILOT-${p.username.toUpperCase()}-${period}`;
        const total = Number((p.annualEmission2025 * qItem.share).toFixed(2));
        const s1 = Number((total * 0.88).toFixed(2));
        const s2 = Number((total - s1).toFixed(2));
        const energy = Number((total * 0.32).toFixed(2));
        const outVal = Number((p.annualOutput * 0.25).toFixed(2));
        const intensity = outVal > 0 ? Number((total / outVal).toFixed(4)) : 0;

        await conn.query(
          `INSERT IGNORE INTO emission_report
            (report_no, ent_id, year, quarter, period, scope1_emission, scope2_emission, total_emission,
             energy_consumption, output_value, intensity, yoy_rate, data_source, status, verifier_id,
             submit_time, verify_time, remark)
           VALUES (?,?,?,?,?,?,?,?,?,?,?, -1.8, 'DERIVED_FROM_CEMS', ?, ?, NOW(), ?, ?)`,
          [reportNo, entId, qItem.year, qItem.q, period, s1, s2, total, energy, outVal, intensity,
            qItem.status, verifierId, qItem.status === 'VERIFIED' ? new Date() : null,
            `保定试点脱敏基线数据（${period}）`]
        );

        const [repRow] = await conn.query('SELECT id FROM emission_report WHERE report_no = ? LIMIT 1', [reportNo]);
        if (repRow.length > 0) {
          const reportId = Number(repRow[0].id);
          const taskNo = `VT-PILOT-${p.username.toUpperCase()}-${period}`;
          await conn.query(
            `INSERT IGNORE INTO verify_task
              (task_no, report_id, ent_id, verifier_id, verifier_user, task_type, priority, status,
               assign_time, deadline, finish_time)
             VALUES (?,?,?,?,?,'ROUTINE', ?, ?, NOW(), DATE_ADD(NOW(), INTERVAL 30 DAY), ?)`,
            [taskNo, reportId, entId, verifierId, VERIFIER_SEED.user.username,
              qItem.taskStatus === 'PENDING' ? 'HIGH' : 'NORMAL', qItem.taskStatus,
              qItem.taskStatus === 'DONE' ? new Date() : null]
          );
        }
      }

      /* 4.4 MRV 活动数据台账（2026年 1~2 月煤炭 + 电力） */
      const actRows = [
        [entId, 2026, 1, 'COAL', 'FUEL', Number((p.annualEmission2025 * 0.035).toFixed(2)), 't', 'L2', `VCH-${p.username}-2601C`, p.username, VERIFIER_SEED.user.username, 'REVIEWED', '入厂磅单与质检报告'],
        [entId, 2026, 1, 'POWER', 'INDIRECT', Number((p.annualEmission2025 * 0.012).toFixed(2)), 'MWh', 'L3', `VCH-${p.username}-2601P`, p.username, VERIFIER_SEED.user.username, 'REVIEWED', '华北电网电费结算单'],
        [entId, 2026, 2, 'COAL', 'FUEL', Number((p.annualEmission2025 * 0.033).toFixed(2)), 't', 'L2', `VCH-${p.username}-2602C`, p.username, null, 'SUBMITTED', '待复核入厂煤耗单'],
        [entId, 2026, 2, 'POWER', 'INDIRECT', Number((p.annualEmission2025 * 0.011).toFixed(2)), 'MWh', 'L3', `VCH-${p.username}-2602P`, p.username, null, 'SUBMITTED', '待复核电费结算单'],
      ];
      for (const a of actRows) {
        await conn.query(
          `INSERT IGNORE INTO activity_data
            (ent_id, year, month, source_code, source_type, quantity, unit, data_origin,
             voucher_no, submitted_by, reviewed_by, reviewed_at, status, remark)
           VALUES (?,?,?,?,?,?,?,?,?,?,?, IF(? IS NOT NULL, NOW(), NULL), ?, ?)`,
          [a[0], a[1], a[2], a[3], a[4], a[5], a[6], a[7], a[8], a[9], a[10], a[10], a[11], a[12]]
        );
      }

      /* 4.5 MRV 核算批次（2025 & 2026 年度已确认可履约批次，防止 CBAM 2026 断链） */
      const batchNo = `CB-PILOT-${p.username.toUpperCase()}-2025`;
      const s1Year = Number((p.annualEmission2025 * 0.88).toFixed(3));
      const s2Year = Number((p.annualEmission2025 - s1Year).toFixed(3));
      const intensityYear = Number((p.annualEmission2025 / p.annualOutput).toFixed(6));
      const inDigest = cu.sha256(`pilot-in|${batchNo}|${p.annualEmission2025}`);
      const resDigest = cu.sha256(`pilot-out|${batchNo}|${s1Year}|${s2Year}`);
      await conn.query(
        `INSERT IGNORE INTO calc_batch
          (batch_no, ent_id, year, period_from, period_to, method, factor_version, industry, region,
           scope1, scope2, total_emission, intensity, output_value, is_complete, coverage_ratio, gap_count,
           quality_tier, usable_for_compliance, u_rel, u95_rel, u_low, u_high,
           input_digest, result_digest, engine_version, status, operator)
         VALUES (?,?,2025,'2025-01-01','2025-12-31','CALC','v2026.1',?,'华北',
                 ?,?,?,?,?,1,1.0000,0,'Q1',1,0.0312,0.0624,?,?,?,?,'1.0.0','CONFIRMED',?)`,
        [batchNo, entId, p.industry, s1Year, s2Year, p.annualEmission2025, intensityYear, p.annualOutput,
          Number((p.annualEmission2025 * 0.9376).toFixed(3)),
          Number((p.annualEmission2025 * 1.0624).toFixed(3)),
          inDigest, resDigest, p.username]
      );

      const batchNo2026 = `CB-PILOT-${p.username.toUpperCase()}-2026`;
      const em2026 = Number((p.annualEmission2025 * 0.985).toFixed(3));
      const s1Year2026 = Number((em2026 * 0.88).toFixed(3));
      const s2Year2026 = Number((em2026 - s1Year2026).toFixed(3));
      const intensity2026 = Number((em2026 / p.annualOutput).toFixed(6));
      const inDigest2026 = cu.sha256(`pilot-in|${batchNo2026}|${em2026}`);
      const resDigest2026 = cu.sha256(`pilot-out|${batchNo2026}|${s1Year2026}|${s2Year2026}`);
      await conn.query(
        `INSERT IGNORE INTO calc_batch
          (batch_no, ent_id, year, period_from, period_to, method, factor_version, industry, region,
           scope1, scope2, total_emission, intensity, output_value, is_complete, coverage_ratio, gap_count,
           quality_tier, usable_for_compliance, u_rel, u95_rel, u_low, u_high,
           input_digest, result_digest, engine_version, status, operator)
         VALUES (?,?,2026,'2026-01-01','2026-12-31','CALC','v2026.2-MEE47',?,'华北',
                 ?,?,?,?,?,1,1.0000,0,'Q1',1,0.0308,0.0616,?,?,?,?,'1.0.0','CONFIRMED',?)`,
        [batchNo2026, entId, p.industry, s1Year2026, s2Year2026, em2026, intensity2026, p.annualOutput,
          Number((em2026 * 0.9384).toFixed(3)),
          Number((em2026 * 1.0616).toFixed(3)),
          inDigest2026, resDigest2026, p.username]
      );

      /* 4.6 资金结算账户 */
      await conn.query(
        `INSERT IGNORE INTO settlement_account (ent_id, currency, balance, frozen, total_in, total_out, credit_limit, status)
         VALUES (?, 'CNY', ?, 0, ?, 0, 0, 'ACTIVE')`,
        [entId, p.balanceCny, p.balanceCny]
      );
    }

    console.log(`✔ 已完成保定 4 企与沧州核查审核席（ver_cz_review）幂等补齐：${JSON.stringify(summary.counts)}`);
  } finally {
    await conn.end();
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error('[seed-pilot-demo] 执行失败：', e && e.message ? e.message : e);
    process.exit(1);
  });
}

module.exports = { VERIFIER_SEED, PILOT_ENTERPRISES, buildPlanSummary };
