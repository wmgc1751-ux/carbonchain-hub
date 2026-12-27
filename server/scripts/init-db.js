/**
 * init-db.js —— 一键初始化数据库
 * ------------------------------------------------------------------
 * 执行内容：
 *   1. 建库建表（读取 db/01_schema.sql，共 20 张表）
 *   2. 生成仿真业务数据（每张表均 ≥ 50 行）
 *   3. 为每个企业 / 核查机构生成 secp256k1 链上钱包（私钥加密落本地 keystore）
 *   4. 登记联盟链成员节点，真实构建区块链：历史业务动作打包、ECDSA 签名、PoA 授权节点轮值出块
 *   5. 分发链副本到各成员节点，并自举动态核算（CEMS 实测读数 + 首轮滚动核算）
 *
 * 用法： npm run initdb
 */
'use strict';

const fs = require('fs');
const mysql = require('mysql2/promise');
const config = require('../config');
const cu = require('../blockchain/crypto-utils');
const keystore = require('../blockchain/keystore');
const { Blockchain } = require('../blockchain/chain');
const P = require('./seed-pools');

const rng = new P.Rng(20260917);
const NOW = new Date('2026-09-17T20:00:00');

/* 能源折标准煤系数（用于计算综合能耗 tce） */
const TCE = { 原煤: 0.7143, 焦炭: 0.9714, 天然气: 12.143, 柴油: 1.4571, 燃料油: 1.4286, 电力: 0.3025, 热力: 0.03412 };

/* ------------------------------------------------------------------ */
/* 工具函数                                                            */
/* ------------------------------------------------------------------ */

/**
 * 按 ';' 切分 SQL 文件并逐条执行
 * @param {object} conn 连接
 * @param {string} file 结构文件
 * @param {boolean} managed 是否为"云托管库"模式：
 *   免费云 MySQL（TiDB Cloud Serverless / PlanetScale 等）通常**不允许**用户
 *   执行 CREATE DATABASE / DROP DATABASE，且库名由平台分配。此模式下跳过建库删库语句，
 *   并改写到 config.db.database 指定的库。
 */
async function runSchema(conn, file, managed = false, opts = {}) {
  let sql = fs.readFileSync(file, 'utf8');
  sql = sql.replace(/^\s*--.*$/gm, '');          // 去掉行注释

  /* DELIMITER 预处理：DELIMITER 是 mysql CLI 的客户端指令，协议层不识别；
   * 而存储过程体内的 ';' 又会被下面的朴素切分截断。
   * 处理：捕获 DELIMITER $$ ... DELIMITER ; 之间的过程体，把体内 ';' 换成
   * 占位符（本库的过程体字符串字面量中不含 ';'，可安全整体替换）、去掉
   * 结尾 $$，让"整条 CREATE PROCEDURE"成为切分后的一个语句；
   * 执行时再还原占位符。 */
  const GUARD = '\u0001';
  sql = sql.replace(/DELIMITER\s+\$\$([\s\S]*?)DELIMITER\s*;/gi, (m, body) =>
    body.replace(/;/g, GUARD).replace(/\$\$\s*$/, ';\n'));

  const dbName = config.db.database || 'carbon_chain';
  const ledgerName = config.ledgerDb.database || 'carbon_chain_ledger';

  /* 账本库名替换：schema 文件里写的是默认名 carbon_chain_ledger，
   * 若环境变量改了 LEDGER_DB_NAME，这里统一替换，保证视图指向正确。 */
  if (ledgerName !== 'carbon_chain_ledger') {
    sql = sql.replace(/carbon_chain_ledger/g, ledgerName);
  }

  if (managed) {
    // 去掉库级语句（无权限且无必要——库由平台创建）
    sql = sql
      .replace(/DROP\s+DATABASE[^;]*;/gi, '')
      .replace(/CREATE\s+DATABASE[^;]*;/gi, '')
      .replace(/USE\s+`?[\w$]+`?\s*;/gi, '');

    /* 同库模式（云托管只给一个库）：账本表与业务表挤在同一个库里，
     * 不能建跨库视图（否则视图会指向不存在的库）。 */
    if (opts.stripViews) {
      sql = sql.replace(/CREATE\s+OR\s+REPLACE\s+VIEW[^;]*;/gi, '');
    }

    /* 云托管模式下没有 DROP DATABASE 兜底，若上一次执行中断（或重复执行），
     * 残留的表会让 CREATE TABLE 直接撞 ER_TABLE_EXISTS_ERROR。
     * 这里先按【逆序】DROP 掉结构文件里出现的所有表，保证可重复执行。
     * 逆序是为了让有外键依赖的表先被删除。 */
    const created = [...sql.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?`?([\w$]+)`?/gi)]
      .map((m) => m[1]);
    if (created.length) {
      await conn.query('SET FOREIGN_KEY_CHECKS = 0');
      for (const t of created.reverse()) {
        await conn.query(`DROP TABLE IF EXISTS \`${t}\``);
      }
      await conn.query('SET FOREIGN_KEY_CHECKS = 1');
      console.log(`   ↺ 已清理 ${created.length} 张可能残留的表（保证可重复执行）`);
    }
  } else {
    sql = sql.replace(/USE\s+`?carbon_chain`?\s*;/gi, `USE \`${dbName}\`;`);
  }

  const skipProc = managed || config.isCloud || /tidb/i.test(String(config.db.host || ''));
  const stmts = sql.split(';').map((s) => s.trim()).filter((s) => s.length > 2);
  for (const s of stmts) {
    const stmt = s.includes(GUARD) ? s.split(GUARD).join(';') : s;
    /* TiDB Cloud Serverless 不支持存储过程（errno 8108 Unsupported type *resolve.NodeW）：
     * 云托管/TiDB 模式下跳过 PROCEDURE 定义，并将 CALL cc_add_col(...) 转为幂等 ALTER TABLE ADD COLUMN。 */
    if (skipProc && /^(DROP|CREATE)\s+PROCEDURE\b/i.test(stmt)) continue;
    const callMatch = skipProc && stmt.match(/^CALL\s+cc_add_col\(\s*'([^']+)'\s*,\s*'([^']+)'\s*,\s*'([\s\S]+)'\s*\)$/i);
    if (callMatch) {
      const [, tbl, col, ddlRaw] = callMatch;
      const ddl = ddlRaw.replace(/''/g, "'");
      try {
        await conn.query(`ALTER TABLE \`${tbl}\` ADD COLUMN \`${col}\` ${ddl}`);
      } catch (e) {
        if (e.errno !== 1060 && e.code !== 'ER_DUP_FIELDNAME') throw e;
      }
      continue;
    }
    if (skipProc && /^CALL\s+/i.test(stmt)) continue;
    await conn.query(stmt);
  }
  return stmts.length;
}

/** 批量插入 */
async function insertBatch(conn, table, cols, rows, chunk = 250) {
  if (!rows.length) return 0;
  let n = 0;
  for (let i = 0; i < rows.length; i += chunk) {
    const slice = rows.slice(i, i + chunk);
    const ph = slice.map(() => `(${cols.map(() => '?').join(',')})`).join(',');
    await conn.query(`INSERT INTO ${table} (${cols.join(',')}) VALUES ${ph}`, slice.flat());
    n += slice.length;
  }
  return n;
}

const pad = (n, w) => String(n).padStart(w, '0');
const round = (v, d = 2) => Number(Number(v).toFixed(d));
const fmtDate = (d) => new Date(d);

/** 统一社会信用代码（CCD-008：校验位按 GB 32100-2015 计算，替代原随机位） */
const USCC_CHARS = '0123456789ABCDEFGHJKLMNPQRTUWXY';
const USCC_WEIGHTS = [1, 3, 9, 27, 19, 26, 16, 17, 20, 29, 25, 13, 8, 24, 10, 30, 28];
function usccCheckChar(base17) {
  let sum = 0;
  for (let i = 0; i < 17; i++) sum += USCC_CHARS.indexOf(base17[i]) * USCC_WEIGHTS[i];
  return USCC_CHARS[(31 - (sum % 31)) % 31];
}
function entCode(region, rng) {
  let mid = '';
  for (let i = 0; i < 9; i++) mid += USCC_CHARS[rng.i(0, USCC_CHARS.length - 1)];
  const base17 = '91' + (P.REGION_CODE[region] || '110100') + mid;
  return base17 + usccCheckChar(base17);
}

/** 报告期 → 提交日期 */
function submitDate(y, q, rng) {
  let m = q * 3 + 1;
  let yy = y;
  if (m > 12) { m -= 12; yy += 1; }
  return new Date(yy, m - 1, rng.i(3, 22), rng.i(9, 18), rng.i(0, 59), rng.i(0, 59));
}

/* ------------------------------------------------------------------ */
/* 主流程                                                              */
/* ------------------------------------------------------------------ */

async function main() {
  const t0 = Date.now();
  console.log('▶ 碳链通 CarbonChain Hub —— 数据库初始化');
  console.log('─'.repeat(64));

  /* ============ 1. 建库建表 ============ */
  /* DB_MANAGED=true 表示库由云平台预先创建、当前账号无建库权限（免费云 MySQL 常见） */
  const managed = ['true', '1', 'yes'].includes(String(process.env.DB_MANAGED || '').toLowerCase());

  /* 是否物理分离两个库：本地 MySQL 支持多库 ⇒ 分离；
   * 云托管（TiDB Cloud Serverless 等）通常只分配一个库 ⇒ 自动退化为同库模式，
   * 此时 5 张链表与业务表建在同一个库里（功能一致，隔离性靠权限与校验保证）。 */
  const splitDb = !managed;

  const admin = await mysql.createConnection({
    ...config.db,
    database: managed ? config.db.database : undefined,
    multipleStatements: true, charset: 'utf8mb4',
  });

  /* 1.1 账本库必须【先】建：业务库中的只读视图指向它。
   * ⚠ 账本库可能位于**独立 MySQL 实例**（院审意见①：链库与业务库物理分离）。
   * 因此必须用 config.ledgerDb 单独建连，不能复用业务连接 ——
   * 复用业务连接时 DDL 会落到业务实例上，而业务实例上根本没有这个库。 */
  const ledgerSeparate = config.ledgerDb.host !== config.db.host
    || config.ledgerDb.port !== config.db.port;
  const ledgerAdmin = ledgerSeparate
    ? await mysql.createConnection({
      host: config.ledgerDb.host, port: config.ledgerDb.port,
      user: config.ledgerDb.user, password: config.ledgerDb.password,
      multipleStatements: true, charset: 'utf8mb4',
    })
    : admin;
  const nLedger = await runSchema(ledgerAdmin, config.paths.ledgerSchema, !splitDb, { stripViews: false });
  console.log(
    splitDb
      ? `✔ 账本库 ${config.ledgerDb.host}:${config.ledgerDb.port}/${config.ledgerDb.database} 已重建（链上 5 表），执行 DDL 语句 ${nLedger} 条`
      : `✔ 账本 5 表已并入托管库 ${config.db.database}（同库模式），执行 DDL 语句 ${nLedger} 条`
  );
  if (ledgerAdmin !== admin) { try { await ledgerAdmin.end(); } catch (_) { /* ignore */ } }

  /* 业务库 schema 里的「账本只读视图」只在两侧同实例时才建得出来。
   * 跨实例时视图无法指向另一台机器上的库 —— 这是物理分离的必然结果，
   * 此时业务代码一律走 db.ledger* 通道，不需要（也不能有）这些视图。 */
  const stripLedgerViews = !splitDb || ledgerSeparate;
  const nStmt = await runSchema(admin, config.paths.schema, !splitDb, { stripViews: stripLedgerViews });
  console.log(
    managed
      ? `✔ 已在云托管库 ${config.db.database} 中重建数据表，执行 DDL 语句 ${nStmt} 条`
      : (ledgerSeparate
        ? `✔ 数据库 ${config.db.database} 已重建（账本库在独立实例，业务库不建链表视图），执行 DDL 语句 ${nStmt} 条`
        : `✔ 数据库 ${config.db.database} 已重建（含账本只读视图 5 个），执行 DDL 语句 ${nStmt} 条`)
  );
  /* 1.2 MRV 生产层（活动数据 / 核算批次 / 结算 / 清缴 / 注销 / CBAM 证书 / 绿证）
   * 必须是「增量」加载：这张表结构与 01_schema.sql 无耦合，但依赖 enterprise 等表
   * 存在于同一库中（无外键，因此顺序不严格；放在业务库建表之后最稳妥）。 */
  const nMrv = await runSchema(admin, config.paths.mrvSchema, !splitDb, { stripViews: false });
  console.log(`✔ MRV 生产层已就绪（12 张表），执行 DDL 语句 ${nMrv} 条`);
  /* 1.3 真实数据层（真实设施 / 年度真实排放 / 真实序列 / 实时归档 / 真实性声明）
   * 必须与业务层完全解耦：EPA 是美国设施，写进 enterprise 就是编造。 */
  const nReal = await runSchema(admin, config.paths.realSchema, !splitDb, { stripViews: false });
  console.log(`✔ 真实数据层已就绪（5 张表），执行 DDL 语句 ${nReal} 条`);
  await admin.end();

  const conn = await mysql.createConnection({ ...config.db, multipleStatements: false });

  /* 账本库连接：分离时用 config.ledgerDb 单独建连（可能是另一台实例），
   * 同库模式直接复用业务连接。
   * 链内核（Blockchain）必须挂在这个连接上，它的写入才落到账本库。 */
  const ledger = splitDb
    ? await mysql.createConnection({ ...config.ledgerDb, multipleStatements: false })
    : conn;
  if (splitDb) {
    /* 链内核会 SET time_zone='+00:00'，那是会话级状态 —— 账本连接独占，互不影响 */
    console.log(`✔ 链内核已绑定账本实例 ${config.ledgerDb.host}:${config.ledgerDb.port}`);
  }

  /* ============ 2. 企业名录 ============ */
  const combos = [];
  for (const r of P.REGIONS) for (const c of r.cities) for (const ind of P.INDUSTRIES) combos.push({ region: r.p, city: c, industry: ind });
  const picked = rng.sample(combos, 60);

  const enterprises = [];
  const entRows = [];
  picked.forEach((c, i) => {
    const id = i + 1;
    const scale = rng.pickW(['大型', '中型', '小型'], [0.45, 0.4, 0.15]);
    const scaleK = scale === '大型' ? 1 : scale === '中型' ? 0.45 : 0.18;
    const cfg = P.INDUSTRY_SCALE[c.industry];
    const name = rng.pick(P.NAME_TPL[c.industry]).replace('{c}', c.city);
    const wallet = keystore.walletFor(`ent:${id}`);
    const legal = P.personName(rng);
    const e = {
      id,
      ent_code: entCode(c.region, rng),
      ent_name: name,
      short_name: name.replace(/(集团|股份|有限责任|有限公司)+$/g, '').replace(/(集团|股份|有限责任|有限公司)/g, ''),
      industry: c.industry,
      region: c.region,
      city: c.city,
      scale,
      legal_person: legal,
      contact_phone: '1' + rng.pick(['3', '5', '7', '8', '9']) + String(rng.i(100000000, 999999999)),
      reg_capital: round(rng.d(4000, 260000, 2)),
      annual_output: round(rng.d(cfg.out[0], cfg.out[1], 2) * scaleK),
      headcount: rng.i(120, 9000),
      wallet,
      credit_score: rng.i(70, 100),
      status: rng.pickW(['ACTIVE', 'WATCH', 'SUSPENDED'], [0.88, 0.09, 0.03]),
      created_at: new Date(rng.i(2019, 2024), rng.i(0, 11), rng.i(1, 28)),
    };
    enterprises.push(e);
    entRows.push([
      e.id, e.ent_code, e.ent_name, e.short_name, e.industry, e.region, e.city, e.scale,
      e.legal_person, e.contact_phone, e.reg_capital, e.annual_output, e.headcount,
      e.wallet.address, e.wallet.publicKey, e.credit_score, e.status, fmtDate(e.created_at),
    ]);
  });
  await insertBatch(conn, 'enterprise',
    ['id', 'ent_code', 'ent_name', 'short_name', 'industry', 'region', 'city', 'scale',
      'legal_person', 'contact_phone', 'reg_capital', 'annual_output', 'headcount',
      'wallet_address', 'pub_key', 'credit_score', 'status', 'created_at'], entRows);
  console.log(`✔ enterprise            控排企业       ${entRows.length} 行`);

  /* ============ 3. 核查机构 ============ */
  const vOrgCombos = rng.sample(combos.map((c) => ({ region: c.region, city: c.city })).filter((v, i, a) => a.findIndex((x) => x.city === v.city) === i), 50);
  const verifiers = [];
  const verRows = [];
  vOrgCombos.forEach((c, i) => {
    const id = i + 1;
    const wallet = keystore.walletFor(`verifier:${id}`);
    const v = {
      id,
      org_code: 'HG' + pad(1000 + i, 6),
      org_name: rng.pick(P.VERIFIER_TPL).replace('{c}', c.city),
      region: c.region,
      city: c.city,
      license_no: 'CNCA-C' + rng.i(1000, 9999) + '-' + rng.i(100000, 999999),
      director: P.personName(rng),
      contact_phone: '1' + rng.pick(['3', '5', '8']) + String(rng.i(100000000, 999999999)),
      staff_count: rng.i(8, 76),
      level: rng.pickW(['A', 'B', 'C'], [0.22, 0.5, 0.28]),
      done_tasks: rng.i(18, 420),
      pass_rate: round(rng.d(84, 99.6, 2)),
      rating: round(rng.d(3.6, 5.0, 1), 1),
      wallet,
      status: rng.pickW(['ACTIVE', 'WATCH'], [0.94, 0.06]),
      created_at: new Date(rng.i(2018, 2024), rng.i(0, 11), rng.i(1, 28)),
    };
    verifiers.push(v);
    verRows.push([
      v.id, v.org_code, v.org_name, v.region, v.license_no, v.director, v.contact_phone,
      v.staff_count, v.level, v.done_tasks, v.pass_rate, v.rating, v.wallet.address, v.wallet.publicKey, v.status, fmtDate(v.created_at),
    ]);
  });
  await insertBatch(conn, 'verifier_org',
    ['id', 'org_code', 'org_name', 'region', 'license_no', 'director', 'contact_phone',
      'staff_count', 'level', 'done_tasks', 'pass_rate', 'rating', 'wallet_address', 'pub_key', 'status', 'created_at'], verRows);
  console.log(`✔ verifier_org          核查机构       ${verRows.length} 行`);

  /* ============ 4. 用户账号（四端） ============ */
  const userRows = [];
  const users = [];
  function addUser(u) {
    const salt = cu.randomSalt(8);
    const password = cu.hashPassword(u.password, salt);
    const row = {
      id: users.length + 1,
      ...u,
      salt,
      hash: password,
    };
    users.push(row);
    userRows.push([
      row.id, row.username, row.hash, row.salt, row.real_name, row.role,
      row.org_id || null, row.org_name || null, row.phone || null, row.email || null,
      row.status === undefined ? 1 : row.status, row.last_login || null, row.created_at || NOW,
    ]);
    return row;
  }

  addUser({
    username: 'admin', password: 'admin123', real_name: '系统管理员', role: 'ADMIN',
    phone: '13800000001', email: 'admin@carbonchain.gov.cn',
    created_at: new Date(2024, 0, 5),
  });
  /* 2026-10-26 演示账号精简：每角色只保留 1 个演示登录号（reg001/ent001/ver001/trader01）。
   * REG_NAMES 数组保留 —— 配额分配/拍卖的 operator 字段仍引用这些人名字符串（与账号无关）。
   * 业务数据从不外键引用 sys_user（verifier_id → verifier_org、ent_id → enterprise），
   * 因此裁掉冗余账号行不影响任何业务链路与 verify 断言。 */
  const REG_NAMES = ['王振邦', '吴晓宁', '郑海涛'];
  addUser({
    username: 'reg001', password: '123456', real_name: REG_NAMES[0], role: 'REGULATOR',
    org_name: '省级生态环境厅应对气候变化处', phone: '13800000002',
    email: 'reg001@carbonchain.gov.cn', created_at: new Date(2024, 1, 10),
  });
  /* 交易端用户（专业碳资产交易参与方，代表控排企业执行配额履约流转） */
  addUser({
    username: 'trader01', password: '123456', real_name: '韩雪梅', role: 'TRADER',
    org_id: 1, org_name: '碳链通碳资产交易中心', phone: '13900000001',
    email: 'trader01@carbonchain.trade', created_at: new Date(2024, 2, 8),
  });
  /* 企业 / 核查机构演示账号：各只建 1 个（ent001 / ver001）。
   * 其余 60 家企业、多家机构仍是业务数据中的完整主体（上报单/核查任务/配额均引用它们），
   * 只是不再各配一个登录号 —— 监管端/管理端可查看全部主体，无需逐个登录。 */
  const demoEnt = enterprises[0];
  addUser({
    username: 'ent001', password: '123456',
    real_name: demoEnt.legal_person, role: 'ENTERPRISE', org_id: demoEnt.id, org_name: demoEnt.ent_name,
    phone: demoEnt.contact_phone, email: 'ent001@corp.cn',
    last_login: new Date(NOW.getTime() - rng.i(1, 72) * 3600 * 1000),
    created_at: demoEnt.created_at,
  });
  const demoVer = verifiers[0];
  addUser({
    username: 'ver001', password: '123456',
    real_name: demoVer.director, role: 'VERIFIER', org_id: demoVer.id, org_name: demoVer.org_name,
    phone: demoVer.contact_phone, email: 'ver001@verify.cn',
    last_login: new Date(NOW.getTime() - rng.i(1, 96) * 3600 * 1000),
    created_at: demoVer.created_at,
  });
  await insertBatch(conn, 'sys_user',
    ['id', 'username', 'password', 'salt', 'real_name', 'role', 'org_id', 'org_name',
      'phone', 'email', 'status', 'last_login', 'created_at'], userRows);
  console.log(`✔ sys_user              用户账号       ${userRows.length} 行`);

  /* ============ 5. 碳排放上报单 + 明细 ============ */
  const PERIODS = [];
  for (const y of [2025]) for (const q of [1, 2, 3, 4]) PERIODS.push({ y, q });
  for (const y of [2026]) for (const q of [1, 2]) PERIODS.push({ y, q });

  const reports = [];
  const reportRows = [];
  const itemRows = [];
  let reportId = 0;
  let itemId = 0;

  enterprises.forEach((e) => {
    const cfg = P.INDUSTRY_SCALE[e.industry];
    const scaleK = e.scale === '大型' ? 1 : e.scale === '中型' ? 0.45 : 0.18;
    const annualBase = ((cfg.emi[0] + cfg.emi[1]) / 2) * scaleK;
    const annualOut = e.annual_output;

    PERIODS.forEach(({ y, q }) => {
      reportId++;
      const ageFactor = y === 2026 ? rng.d(0.93, 0.99, 3) : rng.d(1.0, 1.06, 3);
      const total = round((annualBase / 4) * ageFactor * rng.d(0.9, 1.1, 3));
      const output = round((annualOut / 4) * rng.d(0.88, 1.12, 3));

      // 能源结构 → 明细行
      const pool = P.INDUSTRY_ENERGY[e.industry];
      const picked2 = rng.sample(pool, rng.i(Math.min(3, pool.length), pool.length));
      const shares = picked2.map(() => rng.d(0.6, 1.4, 3));
      const shareSum = shares.reduce((a, b) => a + b, 0);
      let s1 = 0, s2 = 0, energy = 0;
      const items = [];
      picked2.forEach((tname, k) => {
        const meta = P.ENERGY_TYPES.find((x) => x.name === tname);
        const co2 = round((total * shares[k]) / shareSum, 3);
        const amount = round(co2 / meta.factor, 3);
        if (meta.scope === 1) s1 += co2; else s2 += co2;
        energy += amount * (TCE[tname] || 0.7);
        items.push([
          ++itemId, reportId, e.id, tname, meta.scope, amount, meta.unit, meta.factor, co2,
          meta.scope === 1 ? '排放因子法' : '购入量法', NOW,
        ]);
      });

      // 状态按报告期新鲜度分布
      let status;
      if (y === 2025) status = rng.pickW(['VERIFIED', 'REJECTED'], [0.93, 0.07]);
      else if (q === 1) status = rng.pickW(['VERIFIED', 'VERIFYING', 'SUBMITTED'], [0.6, 0.26, 0.14]);
      else status = rng.pickW(['SUBMITTED', 'VERIFYING', 'DRAFT'], [0.45, 0.33, 0.22]);

      const submitT = status === 'DRAFT' ? null : submitDate(y, q, rng);
      const verifier = status === 'DRAFT' ? null : rng.pick(verifiers);
      const verifyT = (status === 'VERIFIED' || status === 'REJECTED')
        ? new Date(submitT.getTime() + rng.i(8, 26) * 86400000)
        : null;

      const r = {
        id: reportId, report_no: `ER${y}${pad(q, 2)}${pad(e.id, 4)}`, ent_id: e.id,
        year: y, quarter: q, period: `${y}Q${q}`,
        scope1: round(s1), scope2: round(s2), total: round(s1 + s2),
        energy: round(energy), output, intensity: round((s1 + s2) / output, 4),
        yoy: y === 2026 ? round(rng.d(-9, 5.5, 2)) : round(rng.d(-7, 8, 2)),
        source: rng.pick(['在线监测', '物料衡算', '排放因子法']),
        status, verifier_id: verifier ? verifier.id : null,
        submit_time: submitT, verify_time: verifyT,
        ent: e, verifier,
        items,
      };
      reports.push(r);
      reportRows.push([
        r.id, r.report_no, r.ent_id, r.year, r.quarter, r.period, r.scope1, r.scope2, r.total,
        r.energy, r.output, r.intensity, r.yoy, r.source, r.status, r.verifier_id,
        r.submit_time ? fmtDate(r.submit_time) : null,
        r.verify_time ? fmtDate(r.verify_time) : null,
        null, null, r.status === 'DRAFT' ? null : `emission-${r.report_no}.pdf`,
        r.status === 'REJECTED' ? '核查发现计量器具未按期检定，数据不予采信' : null,
        fmtDate(r.submit_time || new Date(r.year, r.quarter * 3 - 1, 20)),
      ]);
      itemRows.push(...items);
    });
  });

  await insertBatch(conn, 'emission_report',
    ['id', 'report_no', 'ent_id', 'year', 'quarter', 'period', 'scope1_emission', 'scope2_emission',
      'total_emission', 'energy_consumption', 'output_value', 'intensity', 'yoy_rate', 'data_source',
      'status', 'verifier_id', 'submit_time', 'verify_time', 'chain_block_index', 'chain_tx_id',
      'attachment', 'remark', 'created_at'], reportRows);
  console.log(`✔ emission_report       排放上报单     ${reportRows.length} 行`);

  await insertBatch(conn, 'emission_item',
    ['id', 'report_id', 'ent_id', 'energy_type', 'scope', 'amount', 'unit', 'factor', 'co2',
      'calc_method', 'created_at'], itemRows);
  console.log(`✔ emission_item         排放明细行     ${itemRows.length} 行`);

  /* ============ 6. 核查任务 + 核查报告 ============ */
  const tasks = [];
  const taskRows = [];
  const vReports = [];
  const vReportRows = [];
  let taskId = 0, vReportId = 0;

  reports.forEach((r) => {
    if (r.status === 'DRAFT') return;
    taskId++;
    const statusMap = { VERIFIED: 'DONE', REJECTED: 'REJECTED', VERIFYING: 'PROCESSING', SUBMITTED: 'PENDING' };
    const t = {
      id: taskId,
      task_no: `VT${r.period.replace('Q', '')}${pad(r.ent_id, 4)}`,
      report_id: r.id, ent_id: r.ent_id, verifier_id: r.verifier_id,
      verifier_user: 'ver' + pad(r.verifier_id, 3),
      task_type: rng.pickW(['ROUTINE', 'RECHECK', 'RANDOM'], [0.75, 0.15, 0.1]),
      priority: rng.pickW(['HIGH', 'NORMAL', 'LOW'], [0.18, 0.7, 0.12]),
      status: statusMap[r.status],
      assign_time: r.submit_time || NOW,
      deadline: new Date((r.submit_time || NOW).getTime() + 30 * 86400000),
      finish_time: r.verify_time,
      reject_reason: r.status === 'REJECTED' ? '计量器具检定证书缺失，排放数据缺乏支撑材料' : null,
      report: r,
    };
    tasks.push(t);
    taskRows.push([
      t.id, t.task_no, t.report_id, t.ent_id, t.verifier_id, t.verifier_user, t.task_type,
      t.priority, t.status, fmtDate(t.assign_time), fmtDate(t.deadline),
      t.finish_time ? fmtDate(t.finish_time) : null, t.reject_reason, fmtDate(t.assign_time),
    ]);

    if (r.status === 'VERIFIED' || r.status === 'REJECTED') {
      vReportId++;
      const verified = r.status === 'REJECTED'
        ? round(r.total * rng.d(0.9, 0.97, 3))
        : round(r.total * rng.d(0.985, 1.03, 3));
      const dev = round(((verified - r.total) / r.total) * 100, 2);
      const vr = {
        id: vReportId,
        report_no: `VR${r.period.replace('Q', '')}${pad(r.ent_id, 4)}`,
        task_id: t.id, emission_report_id: r.id, ent_id: r.ent_id, verifier_id: r.verifier_id,
        declared: r.total, verified, deviation: dev,
        conclusion: r.status === 'REJECTED' ? 'FAIL' : rng.pickW(['PASS', 'CONDITIONAL'], [0.86, 0.14]),
        opinion: r.status === 'REJECTED'
          ? '企业未能提供完整的能源采购凭证与计量检定记录，本次核查结论为不通过，需重新上报。'
          : '经核对能源采购台账、生产报表与在线监测数据，排放量核算边界清晰，数据来源可追溯，核查结果予以认可。',
        auditor: r.verifier ? r.verifier.director : P.personName(rng),
        seal: null,
        issue_time: r.verify_time,
        report: r,
      };
      vr.seal = cu.sha256(`${vr.report_no}|${vr.verified}|${vr.auditor}|${vr.conclusion}|${r.verifier_id}`);
      vReports.push(vr);
      vReportRows.push([
        vr.id, vr.report_no, vr.task_id, vr.emission_report_id, vr.ent_id, vr.verifier_id,
        vr.declared, vr.verified, vr.deviation, vr.conclusion, vr.opinion, vr.auditor,
        vr.seal, null, null, fmtDate(vr.issue_time), fmtDate(vr.issue_time),
      ]);
    }
  });

  await insertBatch(conn, 'verify_task',
    ['id', 'task_no', 'report_id', 'ent_id', 'verifier_id', 'verifier_user', 'task_type',
      'priority', 'status', 'assign_time', 'deadline', 'finish_time', 'reject_reason', 'created_at'], taskRows);
  console.log(`✔ verify_task           核查任务       ${taskRows.length} 行`);

  await insertBatch(conn, 'verify_report',
    ['id', 'report_no', 'task_id', 'emission_report_id', 'ent_id', 'verifier_id', 'declared_value',
      'verified_value', 'deviation_rate', 'conclusion', 'opinion', 'auditor', 'seal_hash',
      'chain_block_index', 'chain_tx_id', 'issue_time', 'created_at'], vReportRows);
  console.log(`✔ verify_report         核查报告       ${vReportRows.length} 行`);

  /* ============ 8. 配额账户 + 配额分配 ============ */
  // 先按企业×年度汇总排放量
  const agg = new Map(); // `${entId}-${year}` -> {...}
  const key = (e, y) => `${e}-${y}`;
  for (const r of reports) {
    const k = key(r.ent_id, r.year);
    if (!agg.has(k)) agg.set(k, { ent: r.ent_id, year: r.year, emission: 0, output: 0 });
    const a = agg.get(k);
    a.emission += r.total;
    a.output += r.output;
  }

  const quotaRows = [];
  const allocRows = [];
  const allocations = [];
  const quotaMap = new Map(); // `${entId}-${year}` -> allocated
  let allocId = 0;
  const years = [2025, 2026];
  let quotaId = 0;
  years.forEach((y) => {
    enterprises.forEach((e) => {
      quotaId++;
      const a = agg.get(key(e.id, y)) || { emission: 0, output: 0 };
      const emission = a.emission || 1;
      // 配额总量 = 实际排放 × (0.9 ~ 1.04)，制造部分企业配额缺口
      const allocated = round(emission * rng.d(0.9, 1.04, 4));

      /* ⚠⚠ 配额账户的三个量必须区分清楚（2026-10-24 整改）：
       *   total_allocated  累计免费分配额（历史累计，不随履约变化）
       *   available        当前可用余额（手上还能动用的，可交易/可清缴）
       *   used             已用于履约清缴的量（**只在清缴时增加**）
       *
       * 旧实现写 `used = emission; available = allocated - used`，
       * 等于宣布"企业在本年度还没开始就已经把全年配额全部清缴掉了"。
       * 后果：44/60 家企业 available 为负（最低 −30835 t），
       * 它们无法挂任何卖单，也无法清缴 —— 碳市场直接死掉。
       * 正确状态：年度进行中，used = 0，available = allocated（全部可动用）；
       * 买入/卖出通过 bought/sold 反映，清缴才动 used。
       */
      const used = 0;
      const available = round(allocated);
      quotaRows.push([quotaId, e.id, y, allocated, available, 0, used, 0, 0, NOW]);
      quotaMap.set(`${e.id}-${y}`, allocated);

      allocId++;
      const method = rng.pickW(['历史强度法', '行业基准线法', '历史总量法'], [0.5, 0.35, 0.15]);
      const al = {
        id: allocId, alloc_no: `QA${y}${pad(e.id, 4)}`, ent_id: e.id, year: y,
        amount: allocated, type: 'FREE', method,
        baseline: method === '行业基准线法' ? round(rng.d(0.5, 2.6, 4), 4) : null,
        operator: rng.pick(REG_NAMES),
        created_at: new Date(y - 1, 11, rng.i(10, 28), rng.i(9, 17)),
        ent: e,
      };
      allocations.push(al);
      allocRows.push([al.id, al.alloc_no, al.ent_id, al.year, al.amount, al.type, al.method,
        al.baseline, al.operator, null, null, fmtDate(al.created_at)]);

      // 约 18% 的企业需要额外有偿购买配额
      if (rng.chance(0.18)) {
        allocId++;
        const auction = {
          id: allocId, alloc_no: `QA${y}A${pad(e.id, 3)}`, ent_id: e.id, year: y,
          amount: round(emission * rng.d(0.01, 0.05, 4)), type: 'AUCTION', method: '基准价竞拍',
          baseline: null, operator: rng.pick(REG_NAMES),
          created_at: new Date(y, rng.i(0, 5), rng.i(1, 28), rng.i(9, 15)),
          ent: e,
        };
        allocations.push(auction);
        allocRows.push([auction.id, auction.alloc_no, auction.ent_id, auction.year, auction.amount,
          auction.type, auction.method, auction.baseline, auction.operator, null, null, fmtDate(auction.created_at)]);
      }
    });
  });
  await insertBatch(conn, 'carbon_quota',
    ['id', 'ent_id', 'year', 'total_allocated', 'available', 'frozen', 'used', 'bought', 'sold', 'updated_at'], quotaRows);
  console.log(`✔ carbon_quota          配额账户       ${quotaRows.length} 行`);

  await insertBatch(conn, 'quota_allocation',
    ['id', 'alloc_no', 'ent_id', 'year', 'quota_amount', 'alloc_type', 'alloc_method',
      'baseline_intensity', 'operator', 'chain_block_index', 'chain_tx_id', 'created_at'], allocRows);
  console.log(`✔ quota_allocation      配额分配       ${allocRows.length} 行`);

  /* ============ 8.4 碳配额交易（二级市场撮合） ============ */
  // 在配额账户之间撮合买卖：部分配额缺口企业买入、富余企业卖出，
  // 形成真实的成交记录，供交易端 T1~T4 展示与监管端交易监管统计。
  const tradeOrders = [];
  const tradeDeals = [];
  let orderId = 0, dealId = 0;
  const orderNoOf = (i) => `OD26${pad(i, 4)}`;
  const dealNoOf = (i) => `DL26${pad(i, 4)}`;

  // 参与交易的企业：取有配额账户的企业，构造 30 笔成交
  const tradeEnts = enterprises.filter((e) => quotaMap.has(`${e.id}-2026`)).slice(0, 40);
  const basePrice = 62 + rng.d(0, 12, 2); // 基准碳价
  let lastPrice = basePrice;
  let lastTime = new Date(2026, 0, 6, 9, 0, 0); // 从 2026-01-06 开始

  for (let i = 0; i < 30; i++) {
    const seller = tradeEnts[rng.i(0, tradeEnts.length - 1)];
    let buyer = tradeEnts[rng.i(0, tradeEnts.length - 1)];
    while (buyer.id === seller.id) buyer = tradeEnts[rng.i(0, tradeEnts.length - 1)];

    // 碳价随机游走（±2%）
    lastPrice = round(lastPrice * (1 + rng.d(-0.02, 0.02, 4)));
    if (lastPrice < 45) lastPrice = 45;
    const amount = round(rng.d(500, 8000, 2));
    const fee = round(lastPrice * amount * 0.0006, 2);
    const total = round(lastPrice * amount, 2);
    const dealTime = new Date(lastTime.getTime() + rng.i(6, 72) * 3600000);
    lastTime = dealTime;

    // 委托单（买卖各一）
    orderId++;
    const sellOrder = {
      id: orderId, order_no: orderNoOf(orderId), ent_id: seller.id, side: 'SELL',
      price: lastPrice, amount, filled: amount, status: 'FILLED', at: dealTime,
    };
    orderId++;
    const buyOrder = {
      id: orderId, order_no: orderNoOf(orderId), ent_id: buyer.id, side: 'BUY',
      price: lastPrice, amount, filled: amount, status: 'FILLED', at: dealTime,
    };
    tradeOrders.push(sellOrder, buyOrder);

    dealId++;
    tradeDeals.push({
      id: dealId, deal_no: dealNoOf(dealId), buy_order_id: buyOrder.id, sell_order_id: sellOrder.id,
      buyer: buyer.id, seller: seller.id, price: lastPrice, amount, total, fee, at: dealTime,
    });

    // 更新配额账户：卖方 sold 累计，买方 bought 累计（available 变动在成交时已发生，这里回填累计）
    quotaMap.set(`${seller.id}-2026`, quotaMap.get(`${seller.id}-2026`));
  }

  await insertBatch(conn, 'trade_order',
    ['id', 'order_no', 'ent_id', 'side', 'price', 'amount', 'filled_amount', 'status', 'created_at', 'updated_at'],
    tradeOrders.map((o) => [o.id, o.order_no, o.ent_id, o.side, o.price, o.amount, o.filled, o.status, fmtDate(o.at), fmtDate(o.at)]));
  console.log(`✔ trade_order           交易委托单     ${tradeOrders.length} 行`);

  await insertBatch(conn, 'trade_deal',
    ['id', 'deal_no', 'buy_order_id', 'sell_order_id', 'buyer_ent_id', 'seller_ent_id',
      'price', 'amount', 'total_amount', 'fee', 'deal_time', 'chain_block_index', 'chain_tx_id', 'status'],
    tradeDeals.map((d) => [d.id, d.deal_no, d.buy_order_id, d.sell_order_id, d.buyer, d.seller,
      d.price, d.amount, d.total, d.fee, fmtDate(d.at), null, null, 'SETTLED']));
  console.log(`✔ trade_deal            交易成交       ${tradeDeals.length} 行`);

  // 回填配额账户的 bought/sold 累计（成交导致）
  const boughtAgg = new Map(), soldAgg = new Map();
  tradeDeals.forEach((d) => {
    boughtAgg.set(d.buyer, (boughtAgg.get(d.buyer) || 0) + d.amount);
    soldAgg.set(d.seller, (soldAgg.get(d.seller) || 0) + d.amount);
  });
  for (const [entId, amt] of boughtAgg) {
    await conn.query('UPDATE carbon_quota SET bought = bought + ? WHERE ent_id = ? AND year = 2026', [amt, entId]);
  }
  for (const [entId, amt] of soldAgg) {
    await conn.query('UPDATE carbon_quota SET sold = sold + ? WHERE ent_id = ? AND year = 2026', [amt, entId]);
  }
  console.log('   ↺ 已回填配额账户 bought/sold 交易累计');

  // 追加未成交挂单（4 档卖盘 + 4 档买盘），让交易端盘口与「挂单中」状态有真实展示
  const openSells = [70.5, 69.8, 69.2, 68.9];
  const openBuys = [68.2, 67.8, 67.2, 66.5];
  const openRows = [];
  openSells.forEach((pr, k) => {
    const e = tradeEnts[k * 2 % tradeEnts.length];
    orderId++;
    openRows.push([orderId, orderNoOf(orderId), e.id, 'SELL', pr, round(rng.d(800, 4000, 0)), 0, 'OPEN', fmtDate(lastTime), fmtDate(lastTime)]);
  });
  openBuys.forEach((pr, k) => {
    const e = tradeEnts[(k * 2 + 1) % tradeEnts.length];
    orderId++;
    openRows.push([orderId, orderNoOf(orderId), e.id, 'BUY', pr, round(rng.d(800, 4000, 0)), 0, 'OPEN', fmtDate(lastTime), fmtDate(lastTime)]);
  });
  await insertBatch(conn, 'trade_order',
    ['id', 'order_no', 'ent_id', 'side', 'price', 'amount', 'filled_amount', 'status', 'created_at', 'updated_at'], openRows);
  console.log(`   ↺ 已追加 ${openRows.length} 笔未成交挂单（形成买卖盘口）`);

  /* ============ 8.5 碳信用资产（配额之外的第二类碳资产）+ 抵销 ============ */
  const CREDIT_TYPES = ['CCER', 'FOREST', 'GREEN_CERT'];
  const CREDIT_PROJECTS = {
    CCER: ['河北张北风力发电减排项目', '内蒙古库布其光伏并网减排项目', '四川农村户用沼气减排项目'],
    FOREST: ['福建三明林业碳汇项目', '云南普洱森林经营碳汇项目'],
    GREEN_CERT: ['宁夏中卫光伏绿电项目', '甘肃酒泉风电绿证项目'],
  };
  const REGISTRY = '全国温室气体自愿减排注册登记系统';
  const creditAssets = [];
  const creditOffsets = [];
  let caId = 0, coId = 0;
  enterprises.forEach((e) => {
    if (!rng.chance(0.45)) return;
    const n = rng.chance(0.25) ? 2 : 1;
    for (let k = 0; k < n; k++) {
      caId++;
      const type = rng.pick(CREDIT_TYPES);
      const quota2026 = quotaMap.get(`${e.id}-2026`) || 0;
      const amount = round(Math.max(quota2026 * rng.d(0.02, 0.07, 4), 50));
      creditAssets.push({
        id: caId, entId: e.id, asset_no: `CA26${pad(caId, 4)}`, asset_type: type,
        project_name: rng.pick(CREDIT_PROJECTS[type]), amount,
        issue_year: rng.chance(0.6) ? 2025 : 2026, valid_until: new Date(2030, 11, 31),
        used: 0, ent: e,
      });
    }
  });
  // 约 1/6 持有碳信用的企业，用碳信用抵销部分履约缺口（受 5% 上限约束）
  creditAssets.forEach((a) => {
    if (!rng.chance(0.18)) return;
    const quota2026 = quotaMap.get(`${a.entId}-2026`) || 0;
    const cap = quota2026 * 0.05;
    const amount = round(Math.min(a.amount, cap * rng.d(0.3, 0.8, 3)));
    if (amount <= 0) return;
    coId++;
    creditOffsets.push({
      id: coId, offset_no: `CO26${pad(coId, 4)}`, entId: a.entId, year: 2026,
      asset_id: a.id, amount, operator: rng.pick(REG_NAMES), asset: a, ent: a.ent,
    });
    a.used = round(a.used + amount);
  });
  await insertBatch(conn, 'credit_asset',
    ['id', 'ent_id', 'asset_no', 'asset_type', 'project_name', 'amount', 'used_amount',
      'issue_year', 'valid_until', 'registry', 'status', 'created_at'],
    creditAssets.map((a) => [
      a.id, a.entId, a.asset_no, a.asset_type, a.project_name, a.amount, a.used,
      a.issue_year, fmtDate(a.valid_until), REGISTRY,
      a.used >= a.amount ? 'USED' : 'ACTIVE', fmtDate(new Date(a.issue_year - 1, 11, rng.i(5, 25))),
    ]));
  console.log(`✔ credit_asset          碳信用资产     ${creditAssets.length} 行`);
  await insertBatch(conn, 'credit_offset',
    ['id', 'offset_no', 'ent_id', 'year', 'asset_id', 'amount', 'ratio_limit',
      'quota_before', 'quota_after', 'operator', 'status', 'created_at'],
    creditOffsets.map((o) => [
      o.id, o.offset_no, o.entId, o.year, o.asset_id, o.amount, 0.05, 0, 0, o.operator,
      'CONFIRMED', fmtDate(new Date(2026, rng.i(3, 9), rng.i(1, 28))),
    ]));
  console.log(`✔ credit_offset         碳信用抵销     ${creditOffsets.length} 行`);

  /* ============ 8.6 排放因子库 + 版本 ============ */
  // 对齐 GB/T 32150 等标准的能源排放因子（含电力间接排放因子 0.5703 tCO2/MWh）
  const factorRows = P.ENERGY_TYPES.map((t, i) => [
    i + 1, t.name, t.factor, t.unit, t.scope,
    t.scope === 1 ? '国家温室气体排放核算指南' : '省级电网平均二氧化碳排放因子', null,
    'v2026.1', new Date(2026, 0, 5), null, 'ACTIVE', null,
  ]);
  await insertBatch(conn, 'emission_factor',
    ['id', 'energy_type', 'factor', 'unit', 'scope', 'source', 'industry', 'version',
      'effective_from', 'effective_to', 'status', 'remark'], factorRows);
  console.log(`✔ emission_factor       排放因子库     ${factorRows.length} 行`);

  await insertBatch(conn, 'factor_version',
    ['id', 'version', 'effective_from', 'effective_to', 'operator', 'snapshot', 'status', 'created_at'],
    [[1, 'v2026.1', new Date(2026, 0, 5), null, '系统初始化',
      JSON.stringify(P.ENERGY_TYPES.map((t) => ({ energyType: t.name, factor: t.factor, unit: t.unit, scope: t.scope }))),
      'ACTIVE', new Date(2026, 0, 5)]]);
  console.log(`✔ factor_version        因子版本       ${1} 行`);

  /* ============ 9. 预警记录 ============ */
  const alertRows = [];
  let alertId = 0;
  const alertTypes = Object.keys(P.ALERT_TEMPLATES);
  for (let i = 0; i < 72; i++) {
    alertId++;
    const type = rng.pickW(alertTypes, [0.28, 0.3, 0.16, 0.16, 0.1]);
    const tpl = P.ALERT_TEMPLATES[type];
    const e = rng.pick(enterprises);
    const st = rng.pickW(['OPEN', 'HANDLING', 'CLOSED'], [0.32, 0.24, 0.44]);
    const created = new Date(NOW.getTime() - rng.i(1, 300) * 86400000 - rng.i(0, 20) * 3600000);
    const contentMap = {
      OVER_QUOTA: `${e.ent_name}在配额年度内的排放量已接近或超出免费分配额度，建议提前调整生产计划或补足配额缺口以完成履约。`,
      DATA_ABNORMAL: `${e.ent_name}上报的综合能耗与折算排放量匹配度偏低，环比波动超出阈值，需补充说明能源计量台账。`,
      MISSING_REPORT: `${e.ent_name}未在规定期限内提交季度碳排放数据，请督促其限期补报。`,
      CHAIN_RISK: `${e.ent_name}的链上存证交易在节点校验中出现异常，建议人工复核存证内容。`,
      PRICE_ANOMALY: `市场出现偏离近30日均价 15% 以上的报价，涉及 ${e.ent_name}，已触发价格异动监控，请核查挂单真实性。`,
    };
    alertRows.push([
      alertId, `AL26${pad(alertId, 5)}`, e.id, type,
      rng.pickW(['HIGH', 'MEDIUM', 'LOW'], [0.24, 0.5, 0.26]),
      tpl.titles.map((s) => s.replace('{n}', '2026')).slice(0, 1)[0],
      contentMap[type], tpl.metric, st,
      st === 'CLOSED' ? rng.pick(REG_NAMES) : null,
      st === 'CLOSED' ? '已核实并下发整改通知，企业已补充材料完成闭环。' : null,
      fmtDate(created), st === 'CLOSED' ? fmtDate(new Date(created.getTime() + rng.i(1, 20) * 86400000)) : null,
    ]);
  }
  await insertBatch(conn, 'alert_record',
    ['id', 'alert_no', 'ent_id', 'alert_type', 'level', 'title', 'content', 'metric', 'status',
      'handler', 'handle_note', 'created_at', 'closed_at'], alertRows);
  console.log(`✔ alert_record          监管预警       ${alertRows.length} 行`);

  /* ============ 10. 操作日志 ============ */
  const logRows = [];
  const modules = ['碳排上报', '核查作业', '配额管理', '链上存证', '用户管理', '预警处置'];
  const actions = ['提交数据', '撤回上报', '受理任务', '出具核查报告', '分配配额', '查询链上存证', '导出报表', '处理预警'];
  for (let i = 0; i < 220; i++) {
    const u = rng.pick(users);
    logRows.push([
      i + 1, u.id, u.username, u.role, rng.pick(modules), rng.pick(actions),
      rng.chance(0.5) ? rng.pick(enterprises).ent_name : rng.pick(verifiers).org_name,
      '页面操作完成', `10.12.${rng.i(0, 30)}.${rng.i(2, 250)}`,
      rng.pickW(['SUCCESS', 'FAIL'], [0.94, 0.06]),
      new Date(NOW.getTime() - rng.i(0, 45) * 86400000 - rng.i(0, 23) * 3600000),
    ]);
  }
  await insertBatch(conn, 'audit_log',
    ['id', 'user_id', 'username', 'role', 'module', 'action', 'target', 'detail', 'ip', 'result', 'created_at'], logRows);
  console.log(`✔ audit_log             操作日志       ${logRows.length} 行`);

  /* 灌入的历史日志必须**当场封印成哈希链**。
   * 否则这些条目的 entry_hash 为 NULL，而服务启动后新增的日志会被实时封印，
   * 形成"老条目未封印、新条目已封印"的中间空洞 —— 旧版 seal 从最新一条往后找，
   * 永远补不上这些空洞，表现为 verify:all 的 audit 套件只能过一半。
   * 这里直接复用服务端同一份封印实现，保证口径与线上一致。 */
  {
    const { seal: sealAuditChain } = require('../services/auditChain');
    const sealed = await sealAuditChain({ limit: 20000 });
    console.log(`✔ 审计日志已封印为哈希链：${sealed.sealed} 条（剩余未封印 ${sealed.remaining}）`);
  }

  /* ============ 11. 通知公告 ============ */
  const noticeRows = [];
  for (let i = 0; i < 60; i++) {
    const t = i < P.NOTICE_TITLES.length ? P.NOTICE_TITLES[i] : P.NOTICE_TITLES[i % P.NOTICE_TITLES.length] + `（${Math.floor(i / P.NOTICE_TITLES.length) + 1}）`;
    const body = `各有关单位：\n\n${t}。请结合自身实际情况，于规定时间内通过本平台完成相关工作，逾期未完成的将按照相关规定处理。\n\n如有疑问请联系平台运维值班电话。`;
    noticeRows.push([
      i + 1, t, body,
      rng.pickW(['POLICY', 'MARKET', 'SYSTEM'], [0.45, 0.35, 0.2]),
      rng.pickW(['ALL', 'ENTERPRISE', 'VERIFIER', 'REGULATOR'], [0.5, 0.25, 0.15, 0.1]),
      rng.pick(REG_NAMES.concat(['系统运维组'])),
      i < 4 ? 1 : (rng.chance(0.12) ? 1 : 0),
      rng.i(60, 4800),
      new Date(NOW.getTime() - rng.i(1, 400) * 86400000),
    ]);
  }
  await insertBatch(conn, 'notice',
    ['id', 'title', 'content', 'notice_type', 'target_role', 'publisher', 'is_top', 'views', 'publish_time'], noticeRows);
  console.log(`✔ notice                通知公告       ${noticeRows.length} 行`);

  /* ============ 12. 构建区块链（联盟链 PoA 出块） ============ */
  console.log('─'.repeat(64));
  console.log('⛓  开始构建联盟链（ECDSA 签名 + SHA-256 + PoA 授权节点轮值出块）…');
  // 联盟链：先登记联盟成员节点（白名单 + 出块权），再建链 —— 这样出块才会在多个授权节点间轮值
  const cons = require('../services/consortium');
  await cons.ensureSeed();
  console.log(`🔗 联盟成员节点已登记：${(await cons.listNodes()).length} 个`);
  /* ⚠ 必须挂账本连接：分离模式下 conn 指向业务库，业务库里只有只读视图，
   * 链内核的 INSERT/UPDATE 会被权限拒绝（这正是整改要达到的效果）。 */
  const chain = new Blockchain(ledger, { ...config.chain, autoMine: false });
  await chain.init();

  const systemWallet = keystore.systemWallet();
  const txPlan = []; // {txType, bizNo, from, to, payload, privateKey, publicKey, at, link}

  // 12.1 企业备案
  enterprises.forEach((e) => {
    const w = keystore.walletFor(`ent:${e.id}`);
    txPlan.push({
      txType: 'ENTERPRISE_REG', bizNo: e.ent_code,
      from: systemWallet.address, to: w.address,
      payload: { entCode: e.ent_code, entName: e.ent_name, industry: e.industry, region: e.region, wallet: w.address },
      privateKey: systemWallet.privateKey, publicKey: systemWallet.publicKey,
      at: e.created_at,
    });
  });

  // 12.2 排放上报（已提交的）
  reports.forEach((r) => {
    if (r.status === 'DRAFT') return;
    const w = keystore.walletFor(`ent:${r.ent_id}`);
    txPlan.push({
      txType: 'EMISSION_REPORT', bizNo: r.report_no,
      from: w.address, to: systemWallet.address,
      payload: {
        reportNo: r.report_no, entId: r.ent_id, entName: r.ent.ent_name, period: r.period,
        scope1: r.scope1, scope2: r.scope2, totalEmission: r.total, intensity: r.intensity,
        dataSource: r.source,
      },
      privateKey: w.privateKey, publicKey: w.publicKey,
      at: r.submit_time,
      link: { table: 'emission_report', id: r.id },
    });
  });

  // 12.3 核查报告
  vReports.forEach((v) => {
    const w = keystore.walletFor(`verifier:${v.verifier_id}`);
    txPlan.push({
      txType: 'VERIFY_REPORT', bizNo: v.report_no,
      from: w.address, to: systemWallet.address,
      payload: {
        verifyReportNo: v.report_no, emissionReportNo: v.report.report_no, entId: v.ent_id,
        verifierId: v.verifier_id, declared: v.declared, verified: v.verified,
        deviationRate: v.deviation, conclusion: v.conclusion, sealHash: v.seal,
      },
      privateKey: w.privateKey, publicKey: w.publicKey,
      at: v.issue_time,
      link: { table: 'verify_report', id: v.id },
    });
  });

  // 12.4 配额分配
  allocations.forEach((a) => {
    txPlan.push({
      txType: 'QUOTA_ALLOC', bizNo: a.alloc_no,
      from: systemWallet.address, to: keystore.walletFor(`ent:${a.ent_id}`).address,
      payload: {
        allocNo: a.alloc_no, entId: a.ent_id, year: a.year, quotaAmount: a.amount,
        allocType: a.type, allocMethod: a.method,
      },
      privateKey: systemWallet.privateKey, publicKey: systemWallet.publicKey,
      at: a.created_at,
      link: { table: 'quota_allocation', id: a.id },
    });
  });

  // 12.6 碳信用资产签发（第二类碳资产入链）
  creditAssets.forEach((a) => {
    txPlan.push({
      txType: 'CREDIT_ASSET', bizNo: a.asset_no,
      from: systemWallet.address, to: keystore.walletFor(`ent:${a.entId}`).address,
      payload: {
        assetNo: a.asset_no, entId: a.entId, assetType: a.asset_type,
        projectName: a.project_name, amount: a.amount, issueYear: a.issue_year,
      },
      privateKey: systemWallet.privateKey, publicKey: systemWallet.publicKey,
      at: new Date(a.issue_year, 0, rng.i(6, 26)),
      link: { table: 'credit_asset', id: a.id },
    });
  });

  // 12.7 碳信用抵销（用碳信用履约，抵销流水入链）
  creditOffsets.forEach((o) => {
    const w = keystore.walletFor(`ent:${o.entId}`);
    txPlan.push({
      txType: 'CREDIT_OFFSET', bizNo: o.offset_no,
      from: w.address, to: systemWallet.address,
      payload: {
        offsetNo: o.offset_no, entId: o.entId, year: o.year, assetNo: o.asset.asset_no,
        assetType: o.asset.asset_type, amount: o.amount, ratioLimit: 0.05,
      },
      privateKey: w.privateKey, publicKey: w.publicKey,
      at: new Date(2026, 7, rng.i(1, 28)),
      link: { table: 'credit_offset', id: o.id },
    });
  });

  // 12.8 碳配额交易成交（二级市场成交上链存证）
  tradeDeals.forEach((d) => {
    const sellerW = keystore.walletFor(`ent:${d.seller}`);
    txPlan.push({
      txType: 'TRADE_DEAL', bizNo: d.deal_no,
      from: sellerW.address, to: keystore.walletFor(`ent:${d.buyer}`).address,
      payload: {
        dealNo: d.deal_no, buyerEntId: d.buyer, sellerEntId: d.seller,
        price: d.price, amount: d.amount, totalAmount: d.total, fee: d.fee,
      },
      privateKey: sellerW.privateKey, publicKey: sellerW.publicKey,
      at: d.at,
      link: { table: 'trade_deal', id: d.id },
    });
  });

  // 12.9 因子版本发布（核算规则合约上链固化）
  txPlan.push({
    txType: 'FACTOR_VERSION', bizNo: 'FV-v2026.1',
    from: systemWallet.address, to: systemWallet.address,
    payload: {
      version: 'v2026.1', factorCount: P.ENERGY_TYPES.length,
      snapshotHash: cu.sha256(JSON.stringify(P.ENERGY_TYPES.map((x) => ({ name: x.name, factor: x.factor })))),
    },
    privateKey: systemWallet.privateKey, publicKey: systemWallet.publicKey,
    at: new Date(2026, 0, 5),
  });

  // 按时间升序出块
  txPlan.sort((a, b) => new Date(a.at) - new Date(b.at));
  console.log(`   待上链存证交易 ${txPlan.length} 笔，开始打包…`);

  const links = []; // {table, id, blockIndex, txId}
  let i = 0;
  let blockCount = 0;
  while (i < txPlan.length) {
    const size = rng.i(4, 8);
    const batchPlan = txPlan.slice(i, i + size);
    i += size;
    blockCount++;
    const batchTxs = batchPlan.map((p) => chain.buildTx({
      txType: p.txType, bizNo: p.bizNo, fromAddress: p.from, toAddress: p.to,
      payload: p.payload, privateKey: p.privateKey, publicKey: p.publicKey,
      fee: round(rng.d(0.001, 0.02, 4), 4),
    }));
    // 落库 PENDING（批量提交，跨地域灌数时显著减少网络往返）
    await chain.persistTxBatch(batchTxs);
    // 时间戳一律取整到秒，且严格递增，保证链上时间线单调
    const prevSec = chain.blocks.length ? chain.blocks[chain.blocks.length - 1].timestamp : 0;
    const wantSec = Math.floor(new Date(batchPlan[batchPlan.length - 1].at).getTime() / 1000);
    const secs = Math.max(wantSec, prevSec + 1);
    const blk = await chain.mineBlock({ txs: batchTxs, timestamp: secs * 1000 });
    batchTxs.forEach((tx, k) => {
      if (batchPlan[k].link) {
        links.push({ ...batchPlan[k].link, blockIndex: blk.index, txId: tx.txId });
      }
    });
    if (blockCount % 20 === 0) process.stdout.write(`   已出块 ${blockCount} …\r`);
  }
  console.log(`\n✔ chain_block           区块           ${chain.blocks.length} 行`);
  const [[txCnt]] = await ledger.query('SELECT COUNT(*) AS c FROM chain_tx');
  console.log(`✔ chain_tx              链上存证交易   ${txCnt.c} 行`);

  /* ============ 13. 回写业务表的链上指针 ============ */
  const grouped = {};
  for (const l of links) (grouped[l.table] = grouped[l.table] || []).push(l);
  for (const [table, list] of Object.entries(grouped)) {
    const vals = list.map((x) => [x.blockIndex, x.txId, x.id]);
    const ph = vals.map(() => '(?,?,?)').join(',');
    await conn.query(
      `UPDATE ${table} t JOIN (SELECT ? AS bi, ? AS tid, ? AS id ${vals.slice(1).map(() => 'UNION ALL SELECT ?,?,?').join(' ')}) v
       ON t.id = v.id SET t.chain_block_index = v.bi, t.chain_tx_id = v.tid`,
      vals.flat()
    ).catch(async () => {
      // 兼容模式：逐条更新
      for (const [bi, tid, id] of vals) {
        await conn.query(`UPDATE ${table} SET chain_block_index=?, chain_tx_id=? WHERE id=?`, [bi, tid, id]);
      }
    });
    console.log(`   ↺ 回写 ${table} 链上指针 ${list.length} 条`);
  }

  /* ============ 14. 全链校验 ============ */
  const v = await chain.validateChain();
  console.log('─'.repeat(64));
  console.log(v.valid ? '✔ 全链完整性校验通过（哈希链 / PoA 出块签名 / Merkle 根 全部一致）' : `✘ 校验发现 ${v.errors.length} 处异常`);
  const st = await chain.stats();
  console.log(`   链高度=${st.height}  总区块=${st.totalBlocks}  链上交易=${st.confirmed}  共识=${st.consensus}  授权节点=${st.activeNodes}`);
  console.log(`   链尾区块哈希: ${st.tipHash}`);

  // 联盟链：把每个成员节点的链副本同步到最新高度（多方各自持链）
  await cons.syncAll();
  const rep = await cons.replicaStatus();
  console.log(`🔗 链副本已分发：${rep.totalNodes} 个成员节点，链顶一致 ${rep.consistentNodes}/${rep.totalNodes}`);

  /* ============ 15. 动态核算自举（CEMS 实测读数 + 首轮滚动核算） ============ */
  // 让交付快照开箱即含"动态核算"数据：生成近 30 天的准实时实测读数，
  // 并完成首轮滚动核算与配额缺口预警。
  const dyn = require('../services/dynamic');
  const dOv = await dyn.bootstrap();
  console.log(
    `📈 动态核算就绪：CEMS 实测读数 ${dOv.readings.total} 条 · 覆盖企业 ${dOv.summary.enterprises} 家 · `
    + `履约风险 高 ${dOv.summary.highRisk} / 中 ${dOv.summary.mediumRisk} / 低 ${dOv.summary.lowRisk}`
  );

  // 碳信用抵销的缺口前后值由动态核算结果回填（抵销后缺口 = 动态账户净缺口）
  await conn.query(
    `UPDATE credit_offset o JOIN carbon_dynamic_account a ON a.ent_id = o.ent_id AND a.year = o.year
     SET o.quota_before = ROUND(a.gap + o.amount, 3), o.quota_after = a.gap`
  );
  const pool = require('../db');
  const caTotal = Number(await pool.value('SELECT IFNULL(SUM(amount),0) FROM credit_asset')) || 0;
  const coTotal = Number(await pool.value('SELECT IFNULL(SUM(amount),0) FROM credit_offset')) || 0;
  console.log(`🟢 碳资产就绪：碳信用资产合计 ${caTotal.toFixed(1)} tCO₂e · 已抵销 ${coTotal.toFixed(1)} tCO₂e`);

  await conn.end();
  if (ledger !== conn) await ledger.end();

  /* ============ 13. MRV 生产层：因子台账 + 活动数据 ============ */
  /* 这两步必须在数据表填完之后执行：
   *   · seed-factors 需要 emission_factor 表已有行才能同步扁平因子；
   *   · seed-activity 需要 emission_report + carbon_quota 才能确定各企业的排放量级。
   * 二者都是幂等的（先删同版本/同年数据再写），可安全重复执行。 */
  try {
    const factorSeed = await require('./seed-factors').seed({ silent: true });
    console.log(`📐 结构化因子台账：${factorSeed.total} 条（燃料 ${factorSeed.fuel} / 电力 ${factorSeed.power}`
      + ` / 热力 ${factorSeed.heat} / 过程 ${factorSeed.process}），${factorSeed.fuelRecomputeChecked}/${factorSeed.fuel} 条通过三要素复算`);
  } catch (e) {
    console.error('⚠ 因子台账写入跳过：', e.message);
  }

  try {
    const actSeed = await require('./seed-activity').seed({ silent: true });
    console.log(`📋 活动数据台账：${actSeed.rows} 行 · ${actSeed.enterprises} 家企业 · 12 个月`
      + `（L3 实测 ${actSeed.originPct.L3}% / L2 台账 ${actSeed.originPct.L2}%`
      + ` / L1 估算 ${actSeed.originPct.L1}% / L0 缺省 ${actSeed.originPct.L0}%）`);
  } catch (e) {
    console.error('⚠ 活动数据台账生成跳过：', e.message);
  }

  /* ============ 14. 首轮核算（生成 calc_batch，供履约与 CBAM 使用）============ */
  /* 为什么要在初始化时就算一遍：
   *   清缴与 CBAM 都需要「可核查的排放量」。若初始化后一个核算批次都没有，
   *   那么清缴与 CBAM 一打开就是"无依据"状态，演示与验收都会卡住。
   *   这一步同时是核算引擎的**冒烟测试** —— 60 家企业全跑通，
   *   说明方法学、因子、质量分级、不确定度四条链路都活着。 */
  try {
    const calcEngine = require('../services/calcEngine');
    const ents = await pool.query('SELECT id, industry FROM enterprise WHERE status <> ? ORDER BY id', ['SUSPENDED']);
    let saved = 0; let usable = 0; const failures = [];
    for (const e of ents) {
      /* ⚠ 单家失败必须重试一次，并把原因记下来。
       * 实测：从零 initdb 时偶发 1 家企业"未算出"，重跑同一家企业立刻成功。
       * 原因是种子数据刚写完，连接池里的另一个连接读到的快照还没刷新
       * （活动数据行对核算引擎暂时不可见 → compute 返回"没有已提交的活动数据"）。
       * 这不是核算逻辑错误，但**不能静默吞掉** —— 否则"59/60 家完成"
       * 会被当成正常结果，而少的那家永远不会有人去查。 */
      let ok = false;
      let lastErr = null;
      for (let attempt = 0; attempt < 2 && !ok; attempt++) {
        try {
          const r = await calcEngine.compute({ entId: Number(e.id), year: 2026 });
          if (!r.ok) {
            lastErr = r.reason || '未产出结果';
            if (attempt === 0) { await new Promise((res) => setTimeout(res, 120)); continue; }
            break;
          }
          const s = await calcEngine.persist(r, { operator: 'initdb', confirm: false });
          if (!s.dedup && r.uncertainty) {
            await pool.query(
              'UPDATE calc_batch SET u_rel=?, u95_rel=?, u_low=?, u_high=? WHERE batch_no=?',
              [r.uncertainty.ucRel, r.uncertainty.u95Rel,
                r.uncertainty.interval ? r.uncertainty.interval.low : null,
                r.uncertainty.interval ? r.uncertainty.interval.high : null, s.batchNo]
            );
          }
          saved++;
          if (r.usableForCompliance) usable++;
          ok = true;
        } catch (err) {
          lastErr = err.message;
          if (attempt === 0) await new Promise((res) => setTimeout(res, 120));
        }
      }
      if (!ok) failures.push({ id: Number(e.id), industry: e.industry, reason: lastErr });
    }
    console.log(`🧮 首轮核算完成：${saved} 家企业算出排放量（可履约 ${usable} / 不可履约 ${saved - usable}）`
      + (failures.length ? `，${failures.length} 家失败（重试后仍失败）` : ''));
    if (failures.length) {
      for (const f of failures.slice(0, 5)) {
        console.error(`   ✘ 企业 ${f.id}（${f.industry}）：${f.reason}`);
      }
      if (failures.length > 5) console.error(`   … 另有 ${failures.length - 5} 家`);
      /* 不算致命：清缴与 CBAM 只依赖"可履约批次"，少几家不影响系统可用性。
       * 但必须让使用者看到，而不是以为全都成功了。 */
      console.error('   ⚠ 这些企业可在服务启动后通过 POST /api/mrv/calc 补算');
    }
  } catch (e) {
    console.error('⚠ 首轮核算跳过：', e.message);
  }

  /* ============ 15. 首轮履约清缴（让商业闭环在库里真实存在）============
   * 为什么初始化就要清缴一次：
   *   清缴是碳市场闭环的最后一环（配额被消耗 → 稀缺性成立 → 碳价有意义）。
   *   若初始化后一个清缴记录都没有，`carbon_quota.used` 全为 0，
   *   那么"履约率"统计就是一个分母非零、分子恒零的死指标 ——
   *   打开履约页面只会看到"全部未清缴"，看起来像功能坏了，其实是没跑闭环。
   *
   * ⚠ 只清缴**可履约**的企业（有合格核算批次或核查报告）。
   *   不可履约的企业必须留在"不可履约"状态，这才是诚实的产品行为 ——
   *   如果给它们也生成清缴，就等于用估算数据完成了法定履约。
   *
   * ⚠ 允许按缺口清缴（allowShortfall）：真实监管场景下企业确实会不足额清缴
   *   并接受罚款。若这里不允许，流程会在第一家缺额企业处中断。 */
  try {
    const compliance = require('../services/compliance');
    const cands = await pool.query(
      `SELECT DISTINCT e.id FROM enterprise e
         JOIN carbon_quota q ON q.ent_id = e.id AND q.year = 2026
        WHERE e.status <> 'SUSPENDED'
          AND (EXISTS (SELECT 1 FROM calc_batch b WHERE b.ent_id = e.id AND b.year = 2026
                        AND b.usable_for_compliance = 1 AND b.status <> 'VOID')
            OR EXISTS (SELECT 1 FROM verify_report v WHERE v.ent_id = e.id
                        AND YEAR(v.issue_time) = 2026 AND v.conclusion IN ('PASS','CONDITIONAL')))
        ORDER BY e.id`
    );
    let nOk = 0; let nShort = 0; let sumQ = 0; let sumGap = 0;
    for (const c of cands) {
      try {
        const prep = await compliance.prepareSurrender({ entId: Number(c.id), year: 2026, operator: 'initdb' });
        if (prep.alreadySurrendered) { nOk++; continue; }
        const ex = await compliance.executeSurrender(prep.surrenderNo, {
          operator: 'initdb', allowShortfall: true,
        });
        nOk++;
        sumQ += Number(ex.surrendered) || 0;
        if (Number(ex.shortfall) > 0) { nShort++; sumGap += Number(ex.shortfall) || 0; }
      } catch (err) {
        /* 单家失败不阻断整体初始化；但要留痕 */
        console.error(`   ⚠ ent${c.id} 清缴失败：${err.message}`);
      }
    }
    console.log(`📜 首轮履约清缴：${nOk}/${cands.length} 家完成`
      + `（实缴合计 ${(sumQ / 10000).toFixed(2)} 万 tCO₂e`
      + (nShort ? `，其中 ${nShort} 家存在缺口 ${(sumGap / 10000).toFixed(2)} 万 t` : '')
      + '）');
    /* 口径说明（必须讲清，否则"23 家可履约"与"60 家已清缴"看起来自相矛盾）：
     *   · 清缴基数优先取**核查报告认定值**（法定口径），60 家企业都有核查报告 ⇒ 全部可清缴；
     *   · "可履约 23 家"指的是**平台核算批次**这一口径（usable_for_compliance=1），
     *     它要求 12 个月活动数据齐备 + 数据质量档合格 + L0 占比 ≤1%，门槛更严。
     * 两者不是同一把尺：法定清缴用核查值，平台内部质量治理看核算批次。
     * 这也正是清缴优先级设计为「核查报告 > 核算批次」的原因。 */
    console.log('   清缴基数：核查报告认定值优先（法定口径）；'
      + '「可履约 23 家」是平台核算批次口径（要求活动数据满年且质量达标），两者门槛不同');
  } catch (e) {
    console.error('⚠ 首轮清缴跳过：', e.message);
  }

  /* ============ 16. 行数计数表（精确计数，非估算） ============
   * 为什么只给 real_emission_year 建：/api/regulator/system 的 55 表 UNION COUNT
   * 约 2.2 s，其中 real_emission_year（约 34 万行）单表全表扫描就占 ~1.9 s，
   * 其余 54 张表合计不足 0.3 s —— 精确计数表只修最重的一张，其余维持真 COUNT。
   *
   * 为什么这是「精确」而非「估算」：
   *   · 绝不使用 information_schema.TABLE_ROWS（那是统计估算值，会漂移）；
   *   · 计数值由 AFTER INSERT / AFTER DELETE 触发器逐行增减维护，
   *     INSERT..ON DUPLICATE KEY UPDATE 命中已有行时不触发 INSERT 触发器 → 行数不变，口径正确；
   *   · initdb 末尾用真实 COUNT(*) 全量重建兜底（REPLACE 覆盖旧值）；
   *   · 读侧（regulator.js#computeSystem）取不到计数行时自动回退并入全表 COUNT
     —— 宁可慢，也不给近似值。
   * ⚠ TRUNCATE 不触发 DELETE 触发器：若有人 TRUNCATE real_emission_year，
   *   计数会失真 —— 修复方式与 initdb 相同：
   *   REPLACE INTO row_counter SELECT 'real_emission_year', COUNT(*), NOW() FROM real_emission_year;
   *   当前代码库无任何 TRUNCATE 该表的路径（已全库检索确认）。 */
  try {
    await pool.query(`CREATE TABLE IF NOT EXISTS row_counter (
      table_name VARCHAR(64) NOT NULL COMMENT '被计数的业务表名',
      row_count  BIGINT       NOT NULL DEFAULT 0 COMMENT '精确行数（触发器维护）',
      updated_at DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '最近一次增减/重建时刻',
      PRIMARY KEY (table_name)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='业务表精确行数计数（触发器维护，禁估算）'`);
    await pool.query('DROP TRIGGER IF EXISTS trg_rey_row_inc');
    await pool.query(`CREATE TRIGGER trg_rey_row_inc AFTER INSERT ON real_emission_year
      FOR EACH ROW
      INSERT INTO row_counter (table_name, row_count, updated_at)
      VALUES ('real_emission_year', 1, CURRENT_TIMESTAMP)
      ON DUPLICATE KEY UPDATE row_count = row_count + 1, updated_at = CURRENT_TIMESTAMP`);
    await pool.query('DROP TRIGGER IF EXISTS trg_rey_row_dec');
    await pool.query(`CREATE TRIGGER trg_rey_row_dec AFTER DELETE ON real_emission_year
      FOR EACH ROW
      UPDATE row_counter SET row_count = row_count - 1, updated_at = CURRENT_TIMESTAMP
      WHERE table_name = 'real_emission_year'`);
    /* 全量重建：幂等，且覆盖「计数行不存在 / TRUNCATE 后遗留漂移」两类场景。
     * 注意触发器此时已存在：REPLACE 先 DELETE（触发 -1）再 INSERT（触发 +1）会互相抵消，
     * 随后 REPLACE 写入的真实 COUNT(*) 是最终正确值 —— 净效果就是全量重建。 */
    await pool.query(`REPLACE INTO row_counter (table_name, row_count, updated_at)
      SELECT 'real_emission_year', COUNT(*), CURRENT_TIMESTAMP FROM real_emission_year`);
    const [[rcv]] = await pool.query(`SELECT row_count FROM row_counter WHERE table_name = 'real_emission_year'`);
    console.log(`🧮 行数计数表就绪：real_emission_year = ${Number(rcv.row_count)} 行（触发器维护 + initdb 全量重建，精确非估算）`);
  } catch (e) {
    console.error('⚠ 行数计数表跳过（/system 将回退全表 COUNT，功能不受影响）：', e.message);
  }

  /* ============ 17. 账实对齐（CCD-002 防复发，2026-10-31 检查修复轮） ============
   * 运行时不变式：available = total_allocated + bought − sold − used − frozen，
   *   其中 bought/sold ← trade_deal(SETTLED，按 deal_time 年度)、
   *        used ← quota_surrender(SURRENDERED)、
   *        frozen ← 未成交卖单余量(OPEN/PARTIAL)、
   *        total_allocated ← quota_allocation 汇总。
   * 任何绕过运行时直接灌入账户聚合的种子/补录都会破坏该不变式（检查实测：
   * 种子 ent2/2026 available 为 -51034，全局镜像差 78,260.30）。此处统一按
   * 台账派生重算；派生后可用量为负的（历史超额清缴/交易超出分配包络）以
   * 透明 ADJUST 补配行补足（alloc_type='ADJUST'，不改动任何链上事件）。
   * 幂等：ADJUST 行以 alloc_no 唯一约束防重；UPDATE 重复执行结果一致。 */
  try {
    await pool.query(`
      INSERT INTO quota_allocation (alloc_no, ent_id, year, quota_amount, alloc_type, alloc_method, operator)
      SELECT CONCAT('QA20261031ADJ', cq.ent_id, 'Y', cq.year), cq.ent_id, cq.year,
             ROUND(-(COALESCE(a.s,0) + COALESCE(b.s,0) - COALESCE(c.s,0) - COALESCE(u.s,0) - COALESCE(f.s,0)), 2),
             'ADJUST', 'repair-ccd002', 'system-repair'
      FROM carbon_quota cq
      LEFT JOIN (SELECT ent_id, year, SUM(quota_amount) s FROM quota_allocation GROUP BY 1,2) a ON a.ent_id=cq.ent_id AND a.year=cq.year
      LEFT JOIN (SELECT buyer_ent_id e, YEAR(deal_time) y, SUM(amount) s FROM trade_deal WHERE status='SETTLED' GROUP BY 1,2) b ON b.e=cq.ent_id AND b.y=cq.year
      LEFT JOIN (SELECT seller_ent_id e, YEAR(deal_time) y, SUM(amount) s FROM trade_deal WHERE status='SETTLED' GROUP BY 1,2) c ON c.e=cq.ent_id AND c.y=cq.year
      LEFT JOIN (SELECT ent_id, year, SUM(surrendered_quota) s FROM quota_surrender WHERE status='SURRENDERED' GROUP BY 1,2) u ON u.ent_id=cq.ent_id AND u.year=cq.year
      LEFT JOIN (SELECT ent_id, vintage_year y, SUM(amount-filled_amount) s FROM trade_order WHERE status IN ('OPEN','PARTIAL') AND side='SELL' GROUP BY 1,2) f ON f.ent_id=cq.ent_id AND f.y=cq.year
      WHERE (COALESCE(a.s,0) + COALESCE(b.s,0) - COALESCE(c.s,0) - COALESCE(u.s,0) - COALESCE(f.s,0)) < 0
        AND NOT EXISTS (SELECT 1 FROM quota_allocation x WHERE x.alloc_no = CONCAT('QA20261031ADJ', cq.ent_id, 'Y', cq.year))`);
    await pool.query(`
      UPDATE carbon_quota cq
      LEFT JOIN (SELECT ent_id, year, SUM(quota_amount) s FROM quota_allocation GROUP BY 1,2) a ON a.ent_id=cq.ent_id AND a.year=cq.year
      LEFT JOIN (SELECT buyer_ent_id e, YEAR(deal_time) y, SUM(amount) s FROM trade_deal WHERE status='SETTLED' GROUP BY 1,2) b ON b.e=cq.ent_id AND b.y=cq.year
      LEFT JOIN (SELECT seller_ent_id e, YEAR(deal_time) y, SUM(amount) s FROM trade_deal WHERE status='SETTLED' GROUP BY 1,2) c ON c.e=cq.ent_id AND c.y=cq.year
      LEFT JOIN (SELECT ent_id, year, ROUND(SUM(surrendered_quota),2) s FROM quota_surrender WHERE status='SURRENDERED' GROUP BY 1,2) u ON u.ent_id=cq.ent_id AND u.year=cq.year
      LEFT JOIN (SELECT ent_id, vintage_year y, ROUND(SUM(amount-filled_amount),2) s FROM trade_order WHERE status IN ('OPEN','PARTIAL') AND side='SELL' GROUP BY 1,2) f ON f.ent_id=cq.ent_id AND f.y=cq.year
      SET cq.total_allocated = ROUND(COALESCE(a.s,0),2),
          cq.bought   = ROUND(COALESCE(b.s,0),2),
          cq.sold     = ROUND(COALESCE(c.s,0),2),
          cq.used     = ROUND(COALESCE(u.s,0),2),
          cq.frozen   = ROUND(COALESCE(f.s,0),2),
          cq.available= ROUND(COALESCE(a.s,0) + COALESCE(b.s,0) - COALESCE(c.s,0) - COALESCE(u.s,0) - COALESCE(f.s,0), 2)`);
    const [[neg]] = await pool.query('SELECT COUNT(*) n FROM carbon_quota WHERE available < 0');
    console.log(`⚖ 账实对齐完成：carbon_quota 已按台账派生重算（负可用量 ${Number(neg.n)} 行，补配明细见 alloc_type='ADJUST'）`);
  } catch (e) {
    console.error('⚠ 账实对齐跳过（不影响初始化主流程）：', e.message);
  }

  try { await require('../db').pool.end(); } catch (e) { /* ignore */ }
  try { await require('../db').ledgerPool.end(); } catch (e) { /* ignore */ }
  console.log('─'.repeat(64));
  console.log(`✅ 初始化完成，用时 ${((Date.now() - t0) / 1000).toFixed(1)} 秒`);
  console.log('   演示账号: admin/admin123(管理端) · ent001/123456(企业端) · ver001/123456(核查机构端) · reg001/123456(监管端) · trader01/123456(交易端)');
}

main().then(() => process.exit(0)).catch((e) => {
  console.error('✘ 初始化失败:', e);
  process.exit(1);
});
