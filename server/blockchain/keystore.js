/**
 * keystore.js —— 链上钱包私钥托管（节点本地文件）
 * ------------------------------------------------------------------
 * 设计说明（这是本平台安全模型的一部分）：
 *   · 业务库中只保存企业的【公钥】与【钱包地址】，任何人都无法凭库里的数据伪造签名；
 *   · 私钥离线托管在节点本地的 keystore.json，不进入业务数据库、不随 SQL 备份外流；
 *   · 上链时由节点代持私钥完成 ECDSA 签名，验签只需要公钥。
 * 生产环境应替换为硬件加密机(HSM)或 KMS，本作业中用本地密钥库等价实现。
 *
 * 【历史 v1 确定性私钥迁移与轮换策略声明（HO-20261226-16）】
 *   · 早期落盘且不含 `keyGenMode` 字段的密钥属于历史 v1 记录，仅保留作既有区块
 *     #0~#2477 历史签名验签兼容；
 *   · 任何新建主体一律默认采用 CSPRNG 真随机生成（或 ≥16B 且 ≥8 种不同字节的
 *     `KEYSTORE_MASTER_SEED` HMAC-SHA256 v2 派生）；
 *   · 生产环境正式上线前，必须按密钥治理流程将历史 v1 密钥迁移至 HSM/KMS 并完成轮换。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cu = require('./crypto-utils');
const config = require('../config');

const FILE = config.paths.keystore;
const KDF_NAME = 'scrypt-v2';
const KDF_SALT = 'carbonchain-hub/keystore-kdf/v2';
const KDF_OPTS = { N: 16384, r: 8, p: 1 };
const ROTATION_POLICY = '历史 v1 密钥（无 keyGenMode）仅保留作既有区块验签兼容；生产上线前必须迁移至 HSM/KMS 并执行轮换。';

let store = {};
let _cachedSecret = null;
let _cachedScryptKey = null;

/** 私钥库加密密钥（32 字节，scrypt-v2）：来自 KEYSTORE_SECRET；未配置则明文落盘（仅限开发） */
function encKey() {
  const s = process.env.KEYSTORE_SECRET;
  if (!s) return null;
  const str = String(s);
  if (_cachedSecret === str && _cachedScryptKey) return _cachedScryptKey;
  const key = crypto.scryptSync(str, KDF_SALT, 32, KDF_OPTS);
  _cachedSecret = str;
  _cachedScryptKey = key;
  return key;
}

/** 兼容旧版 SHA-256 KDF 密文解密（不用于新写入） */
function encKeyLegacySha256() {
  const s = process.env.KEYSTORE_SECRET;
  if (!s) return null;
  return crypto.createHash('sha256').update(String(s)).digest();
}

/** AES-256-GCM 加密整个私钥库（scrypt-v2） */
function encryptStore(obj) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encKey(), iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(obj), 'utf8'), cipher.final()]);
  return {
    __enc: 'aes-256-gcm',
    __kdf: KDF_NAME,
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64'),
  };
}

function decryptStore(payload) {
  if (!payload || payload.__enc !== 'aes-256-gcm' || !payload.iv || !payload.tag || !payload.data) {
    throw new Error('私钥库加密格式不合法，拒绝启动并保留原文件不变');
  }
  if (!process.env.KEYSTORE_SECRET) {
    throw new Error('私钥库为加密格式（aes-256-gcm），但未配置 KEYSTORE_SECRET，拒绝启动以防止静默置空');
  }
  let key;
  if (payload.__kdf === KDF_NAME) {
    key = encKey();
  } else if (!payload.__kdf) {
    key = encKeyLegacySha256();
  } else {
    throw new Error(`不支持的私钥库 KDF 版本（${payload.__kdf}），拒绝启动并保留原文件不变`);
  }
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
  const dir = path.dirname(FILE);
  fs.mkdirSync(dir, { recursive: true });
  const body = encKey() ? encryptStore(store) : store;
  const serialized = JSON.stringify(body, null, 2);
  const tmpFile = `${FILE}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  let fd;
  try {
    fd = fs.openSync(tmpFile, 'w', 0o600);
    fs.writeFileSync(fd, serialized, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmpFile, FILE);
  } catch (e) {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
    try { if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile); } catch {}
    throw e;
  }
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

function migrationStatus() {
  const vals = Object.values(store || {});
  let legacyV1KeysCount = 0;
  let csprngKeysCount = 0;
  let seededKeysCount = 0;
  for (const w of vals) {
    if (!w || !w.keyGenMode) legacyV1KeysCount++;
    else if (w.keyGenMode === 'CSPRNG') csprngKeysCount++;
    else seededKeysCount++;
  }
  return {
    totalKeys: vals.length,
    legacyV1KeysCount,
    csprngKeysCount,
    seededKeysCount,
    kdf: KDF_NAME,
    storeEncrypted: !!encKey(),
    rotationPolicy: ROTATION_POLICY,
  };
}

function all() {
  return store;
}

load();
reindex();

module.exports = { load, save, walletFor, byAddress, systemWallet, migrationStatus, all, FILE };
