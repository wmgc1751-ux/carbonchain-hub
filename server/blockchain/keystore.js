/**
 * keystore.js —— 链上钱包私钥托管（节点本地文件）
 * ------------------------------------------------------------------
 * 设计说明（这是本平台安全模型的一部分）：
 *   · 业务库中只保存企业的【公钥】与【钱包地址】，任何人都无法凭库里的数据伪造签名；
 *   · 私钥离线托管在节点本地的 keystore.json，不进入业务数据库、不随 SQL 备份外流；
 *   · 上链时由节点代持私钥完成 ECDSA 签名，验签只需要公钥。
 * 生产环境应替换为硬件加密机(HSM)或 KMS，本作业中用本地密钥库等价实现。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cu = require('./crypto-utils');
const config = require('../config');

const FILE = config.paths.keystore;
let store = {};

/** 私钥库加密密钥（32 字节）：来自 KEYSTORE_SECRET 环境变量；未配置则明文落盘（仅限开发） */
function encKey() {
  const s = process.env.KEYSTORE_SECRET;
  if (!s) return null;
  return crypto.createHash('sha256').update(String(s)).digest();
}

/** AES-256-GCM 加密整个私钥库 */
function encryptStore(obj) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encKey(), iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(obj), 'utf8'), cipher.final()]);
  return {
    __enc: 'aes-256-gcm',
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64'),
  };
}

function decryptStore(payload) {
  if (!payload || payload.__enc !== 'aes-256-gcm' || !payload.iv || !payload.tag || !payload.data) {
    throw new Error('私钥库加密格式不合法，拒绝启动并保留原文件不变');
  }
  const key = encKey();
  if (!key) throw new Error('私钥库为加密格式（aes-256-gcm），但未配置 KEYSTORE_SECRET，拒绝启动以防止静默置空');
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(payload.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(payload.tag, 'base64'));
    const out = Buffer.concat([decipher.update(Buffer.from(payload.data, 'base64')), decipher.final()]);
    return JSON.parse(out.toString('utf8'));
  } catch (e) {
    throw new Error(`私钥库解密失败（KEYSTORE_SECRET 错误或密文损坏），拒绝启动并保留原文件不变：${e && e.message ? e.message : 'decrypt error'}`);
  }
}

function load() {
  if (!fs.existsSync(FILE)) return store;
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  } catch (e) {
    // Fail-Closed：私钥库文件存在但 JSON 损坏时严禁静默置空（防止下次 save 覆盖原库）
    throw new Error(`私钥库 JSON 解析失败（文件损坏），拒绝启动并保留原文件不变：${e && e.message ? e.message : 'parse error'}`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('私钥库根结构非法（应为 JSON 对象），拒绝启动并保留原文件不变');
  }
  if (raw.__enc) {
    // Fail-Closed：加密信封缺失口令或解密失败时必须直接抛错阻断，严禁静默置空并覆盖原文件
    store = decryptStore(raw);
    return store;
  }
  store = raw;
  return store;
}

function save() {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  const body = encKey() ? encryptStore(store) : store;
  fs.writeFileSync(FILE, JSON.stringify(body, null, 2), 'utf8');
}

const byAddr = new Map();

function reindex() {
  byAddr.clear();
  Object.values(store).forEach((w) => byAddr.set(w.address, w));
}

/**
 * 取某个主体的钱包，不存在则新建并落盘（已有历史私钥原样加载，确保既有区块验签 100% 兼容）。
 * ------------------------------------------------------------------
 * 【安全整改 HO-20261226-14】
 *   · 默认使用真随机 CSPRNG（`cu.generateWallet()`）生成新主体私钥；
 *   · 仅当显式配置环境变量 `KEYSTORE_MASTER_SEED`（≥ 16 字节）时，才采用
 *     `HMAC-SHA256(KEYSTORE_MASTER_SEED, 'carbonchain-hub/keystore/v2|' + label)` 确定性派生；
 *   · 若配置了 `KEYSTORE_MASTER_SEED` 但长度不足 16 字节，直接抛错拒绝（Fail-Closed）。
 * @param {string} label 形如 'ent:12' / 'verifier:3' / 'regulator:system'
 */
function walletFor(label) {
  if (!store[label]) {
    const hasSeedEnv = process.env.KEYSTORE_MASTER_SEED !== undefined && process.env.KEYSTORE_MASTER_SEED !== '';
    const wallet = hasSeedEnv
      ? cu.generateWalletDeterministic(label, process.env.KEYSTORE_MASTER_SEED)
      : cu.generateWallet();
    store[label] = {
      label,
      ...wallet,
      keyGenMode: hasSeedEnv ? 'HMAC-SHA256-SEEDED' : 'CSPRNG',
      createdAt: new Date().toISOString(),
    };
    save();
  }
  byAddr.set(store[label].address, store[label]);
  return store[label];
}

/** 按地址反查钱包（用于验签时取公钥） */
function byAddress(addr) {
  if (byAddr.size === 0) reindex();
  return byAddr.get(addr) || null;
}

/** 系统/监管方钱包（代表"上级主管部门"节点） */
function systemWallet() {
  return walletFor('regulator:system');
}

function all() {
  return store;
}

load();
reindex();

module.exports = { load, save, walletFor, byAddress, systemWallet, all, FILE };
