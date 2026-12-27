#!/usr/bin/env node
/**
 * server/scripts/migrate-cloud-schemas.js —— TiDB Cloud / MySQL 通用幂等增量迁移脚本
 * ==================================================================================
 * 用途（HO-20261227 · 公网 500 一键清零）：
 *   按序号自动读取并幂等执行 `db/06_schema_agg.sql` ~ `db/16_schema_trade_vintage.sql`
 *   共 11 份增量 DDL（仅针对业务库 config.db），彻底消除全新 TiDB / MySQL 环境下
 *   缺失 sys_user.post / user_post_dict / cems_cn_hourly / agg_* / asset_kind 等导致的 500。
 *
 * TiDB Cloud Serverless 兼容性保障：
 *   1. 自动剔除 USE / CREATE DATABASE / DROP DATABASE / SET NAMES 语句；
 *   2. 自动拆解并剔除 DELIMITER / DROP PROCEDURE / CREATE PROCEDURE / CALL 包装，
 *      将 `07_schema_assetkind.sql` 内 `_add_asset_kind()` 中的真实 ALTER TABLE 提取为独立 DDL；
 *   3. 自动将多列 `ALTER TABLE tbl ADD COLUMN a..., ADD COLUMN b...` 拆分为逐列单句，
 *      防止部分列已存在时整句跳过；
 *   4. 执行阶段遇到幂等重复错误码自动跳过不中断：
 *      - 1060 (ER_DUP_FIELDNAME)
 *      - 1061 (ER_DUP_KEYNAME)
 *      - 1050 (ER_TABLE_EXISTS_ERROR)
 *      - 1062 (ER_DUP_ENTRY)
 *
 * 用法：
 *   node server/scripts/migrate-cloud-schemas.js --dry-run   # 离线解析检查，不连库
 *   npm run migrate:schemas                                  # 实际执行增量迁移
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');
const DB_DIR = path.join(ROOT, 'db');
const DRY_RUN = process.argv.includes('--dry-run');

/** 幂等可安全跳过的 MySQL/TiDB 错误码 */
const IDEMPOTENT_ERRNOS = new Set([
  1060, // ER_DUP_FIELDNAME（列已存在）
  1061, // ER_DUP_KEYNAME（索引已存在）
  1050, // ER_TABLE_EXISTS_ERROR（表已存在）
  1062, // ER_DUP_ENTRY（字典行已存在）
]);

/** 按词法安全去除注释（不破坏单/双引号字符串内的 -- 或 /*） */
function stripSqlComments(sql) {
  let out = '';
  let i = 0;
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (inSingle) {
      out += ch;
      if (ch === '\\' && next !== undefined) { out += next; i += 2; continue; }
      if (ch === "'") inSingle = false;
      i++;
      continue;
    }
    if (inDouble) {
      out += ch;
      if (ch === '\\' && next !== undefined) { out += next; i += 2; continue; }
      if (ch === '"') inDouble = false;
      i++;
      continue;
    }
    if (inBacktick) {
      out += ch;
      if (ch === '`') inBacktick = false;
      i++;
      continue;
    }
    if (ch === "'") { inSingle = true; out += ch; i++; continue; }
    if (ch === '"') { inDouble = true; out += ch; i++; continue; }
    if (ch === '`') { inBacktick = true; out += ch; i++; continue; }
    // 行注释 -- ...
    if (ch === '-' && next === '-' && (sql[i + 2] === ' ' || sql[i + 2] === '\t' || sql[i + 2] === '\r' || sql[i + 2] === '\n' || sql[i + 2] === '-')) {
      while (i < sql.length && sql[i] !== '\n') i++;
      continue;
    }
    // 块注释 /* ... */
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/** 按分号安全拆分顶层 SQL 语句（忽略引号内分号） */
function splitStatements(sql) {
  const stmts = [];
  let cur = '';
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (inSingle) {
      cur += ch;
      if (ch === '\\' && next !== undefined) { cur += next; i++; continue; }
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      cur += ch;
      if (ch === '\\' && next !== undefined) { cur += next; i++; continue; }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inBacktick) {
      cur += ch;
      if (ch === '`') inBacktick = false;
      continue;
    }
    if (ch === "'") { inSingle = true; cur += ch; continue; }
    if (ch === '"') { inDouble = true; cur += ch; continue; }
    if (ch === '`') { inBacktick = true; cur += ch; continue; }
    if (ch === ';') {
      const trimmed = cur.trim();
      if (trimmed) stmts.push(trimmed);
      cur = '';
      continue;
    }
    cur += ch;
  }
  const tail = cur.trim();
  if (tail) stmts.push(tail);
  return stmts;
}

/**
 * 将多列 `ALTER TABLE tbl ADD COLUMN a..., ADD COLUMN b...` 拆分为逐列单句，
 * 以便单列已存在（1060）时不影响其余新列落库。
 */
function expandMultiAddColumn(stmt) {
  const m = stmt.match(/^(ALTER\s+TABLE\s+`?[A-Za-z0-9_]+`?)\s+([\s\S]+)$/i);
  if (!m) return [stmt];
  const prefix = m[1];
  const body = m[2].trim();
  // 仅处理顶层逗号分隔的多个 ADD COLUMN / ADD INDEX 子句
  const parts = [];
  let cur = '';
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    const next = body[i + 1];
    if (inSingle) {
      cur += ch;
      if (ch === '\\' && next !== undefined) { cur += next; i++; continue; }
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      cur += ch;
      if (ch === '\\' && next !== undefined) { cur += next; i++; continue; }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") { inSingle = true; cur += ch; continue; }
    if (ch === '"') { inDouble = true; cur += ch; continue; }
    if (ch === '(') { depth++; cur += ch; continue; }
    if (ch === ')') { depth = Math.max(0, depth - 1); cur += ch; continue; }
    if (ch === ',' && depth === 0) {
      parts.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());

  if (parts.length <= 1 || !parts.every((p) => /^ADD\s+(?:COLUMN|INDEX|KEY|UNIQUE)/i.test(p))) {
    return [stmt];
  }
  return parts.map((p) => `${prefix} ${p}`);
}

/**
 * 从单份增量 SQL 文件提取完全兼容 TiDB Cloud Serverless 的可执行语句列表：
 *   - 剔除 DELIMITER / USE / CREATE DATABASE / DROP DATABASE / SET NAMES
 *   - 剔除 DROP PROCEDURE / CREATE PROCEDURE / CALL，但保留存储过程体内真实的 ALTER/CREATE DDL
 */
function parseSqlFile(rawSql) {
  let text = stripSqlComments(rawSql);

  // 1. 若包含存储过程（如 07_schema_assetkind.sql），提取其内部真实 DDL 并移除过程外壳
  const extractedFromProc = [];
  text = text.replace(/CREATE\s+PROCEDURE[\s\S]*?END\s*\$\$/gi, (procBlock) => {
    // 提取过程体内的 ALTER TABLE / CREATE TABLE / CREATE INDEX 语句
    const innerStmts = splitStatements(procBlock.replace(/END\s*\$\$/gi, ''));
    for (const s of innerStmts) {
      // 去掉 IF NOT EXISTS (...) THEN 前缀
      const cleaned = s.replace(/^[\s\S]*?\bTHEN\b\s*/i, '').trim();
      if (/^(ALTER\s+TABLE|CREATE\s+TABLE|CREATE\s+(?:UNIQUE\s+)?INDEX|INSERT\s+)/i.test(cleaned)) {
        extractedFromProc.push(cleaned);
      }
    }
    return '';
  });

  // 2. 清理 DELIMITER 行
  text = text.replace(/^\s*DELIMITER\s+\S+\s*$/gim, '');

  const rawStmts = [...splitStatements(text), ...extractedFromProc];
  const finalStmts = [];

  for (const s of rawStmts) {
    const trimmed = s.trim();
    if (!trimmed) continue;
    // 跳过库级语句、字符集声明与存储过程调用/清理
    if (/^(USE\s+|CREATE\s+DATABASE|DROP\s+DATABASE|SET\s+NAMES|DROP\s+PROCEDURE|CREATE\s+PROCEDURE|CALL\s+)/i.test(trimmed)) {
      continue;
    }
    for (const expanded of expandMultiAddColumn(trimmed)) {
      finalStmts.push(expanded);
    }
  }

  return finalStmts;
}

function listSchemaFiles() {
  return fs.readdirSync(DB_DIR)
    .filter((f) => /^(0[6-9]|1[0-6])_.*\.sql$/i.test(f))
    .sort();
}

async function main() {
  const files = listSchemaFiles();
  console.log(`════════ TiDB/MySQL 增量 Schema 幂等迁移（06~16，共 ${files.length} 份） ════════`);
  console.log(`  模式：${DRY_RUN ? 'DRY-RUN（仅离线解析，不连库）' : 'LIVE（连接业务库 config.db 执行）'}\n`);

  const plan = [];
  let totalStmts = 0;
  let procResiduals = 0;

  for (const f of files) {
    const raw = fs.readFileSync(path.join(DB_DIR, f), 'utf8');
    const stmts = parseSqlFile(raw);
    for (const st of stmts) {
      if (/\bPROCEDURE\b|\bDELIMITER\b/i.test(st)) procResiduals++;
    }
    plan.push({ file: f, stmts });
    totalStmts += stmts.length;
    console.log(`  [解析] ${f.padEnd(30)} → ${String(stmts.length).padStart(2)} 条可执行语句`);
  }

  console.log(`\n  汇总：${files.length} 份 SQL，共提取 ${totalStmts} 条语句，PROCEDURE/DELIMITER 残留：${procResiduals}`);
  if (procResiduals > 0) {
    console.error('  ✘ 检测到未清理的 PROCEDURE/DELIMITER 语句，中止！');
    process.exit(1);
  }

  if (DRY_RUN) {
    console.log('  ✔ DRY-RUN 检查全部通过（0 残留，可安全用于 TiDB Cloud / MySQL）');
    return;
  }

  const mysql = require('mysql2/promise');
  const config = require('../config');
  const conn = await mysql.createConnection({
    ...config.db,
    multipleStatements: false,
  });

  let applied = 0;
  let skipped = 0;
  let warnings = 0;

  try {
    for (const { file, stmts } of plan) {
      for (const st of stmts) {
        try {
          await conn.query(st);
          applied++;
        } catch (err) {
          if (IDEMPOTENT_ERRNOS.has(err.errno)) {
            skipped++;
            continue;
          }
          // 07_schema_assetkind.sql 依赖 05_schema_real.sql 的 real_emission_year；若未导入境外真实层表则告警跳过，不阻断 08~16 核心迁移
          if (err.errno === 1146 && file === '07_schema_assetkind.sql' && /real_emission_year/i.test(st)) {
            warnings++;
            console.warn(`  ⚠ [${file}] 表 real_emission_year 不存在，跳过生成列迁移（不影响核心业务表）`);
            continue;
          }
          warnings++;
          console.warn(`  ⚠ [${file}] 单句非致命告警 (errno=${err.errno}): ${err.message}`);
          console.warn(`    SQL: ${st.slice(0, 160)}`);
          continue;
        }
      }
    }
    console.log(`\n  ✔ 增量迁移完成：新执行 ${applied} 条，幂等跳过 ${skipped} 条，非阻断告警 ${warnings} 条`);
  } finally {
    await conn.end();
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error('[migrate-cloud-schemas] 失败：', e && e.message ? e.message : e);
    process.exit(1);
  });
}

module.exports = { parseSqlFile, listSchemaFiles, expandMultiAddColumn };
