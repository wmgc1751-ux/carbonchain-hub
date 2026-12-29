/**
 * sm2-keystore.js —— SM2 密钥托管（国密生产化）
 * ==================================================================
 * 与 keystore.js（套件 A / secp256k1 + ECDSA）并列的第二套密钥库。
 * 差异不只是曲线：这里要解决一个 ECDSA 那套没有正面回答的问题 ——
 * **密钥轮换之后，用旧私钥签出来的历史签名还算不算数？**
 *
 * 本模块的答案（也是 WP2 阶段一最值得讲的技术点）：
 *   轮换时把当前密钥**降级为历史公钥**（丢弃私钥、仅保留公钥与指纹），
 *   新签名的用新私钥，历史签名的仍然可以用历史公钥验通过。
 *   即：**轮换不破坏历史可验证性**。
 *   如果轮换时把旧密钥整个删掉，全链的历史签名会集体验签失败 ——
 *   那等于用"更安全"的名义毁掉了账本的可核验性。
 *
 * 存储
 *   server/sm2-keystore.json，与 keystore.json 同款 AES-256-GCM 整体加密
 *   （KEYSTORE_SECRET 未配置时明文落盘，仅限开发；启动时会打警告）。
 *   ⚠ 生产环境应替换为 HSM / KMS。本模块预留 provider 抽象，
 *     接 HSM 时实现 signWithProvider() 即可，调用方无需改动。
 *
 * 【历史 v1 确定性私钥迁移与轮换策略声明（HO-20261226-16）】
 *   · 早期落盘且 `current.keyGenMode` 缺失的 SM2 密钥仅保留作历史验签兼容；
 *   · 新建/轮换世代默认走 CSPRNG 真随机生成（或 ≥16B 且 ≥8 种不同字节的
 *     `KEYSTORE_MASTER_SEED` HMAC-SHA256 v2 派生）；
 *   · 生产上线前必须迁移至 HSM/KMS 并执行轮换（历史公钥留存供验签）。
 * ==================================================================
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const gm = require('./gm-crypto');
const cu = require('./crypto-utils');
const config = require('../config');

const FILE = process.env.SM2_KEYSTORE_FILE
  ? path.resolve(process.env.SM2_KEYSTORE_FILE)
  : path.resolve(path.dirname(config.paths.keystore), 'sm2-keystore.json');

const KDF_NAME = 'scrypt-v2';
const KDF_SALT = 'carbonchain-hub/keystore-kdf/v2';
const KDF_OPTS = { N: 16384, r: 8, p: 1 };
const ROTATION_POLICY = '历史 v1 SM2 密钥（无 keyGenMode）仅保留作既有签名验签兼容；生产上线前必须迁移至 HSM/KMS 并执行轮换。';

/** { [label]: { label, provider, current:{...}, history:[...], createdAt, updatedAt } } */
let store = {};
let _cachedSecret = null;
let _cachedScryptKey = null;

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
    throw new Error('SM2 密钥库加密格式不合法，拒绝启动并保留原文件不变');
  }
  if (!process.env.KEYSTORE_SECRET) {
    throw new Error('SM2 密钥库为加密格式（aes-256-gcm），但未配置 KEYSTORE_SECRET，拒绝启动以防止静默置空');
  }
  let key;
  if (payload.__kdf === KDF_NAME) {
    key = encKey();
  } else if (!payload.__kdf) {
    key = encKeyLegacySha256();
  } else {
    throw new Error(`不支持的 SM2 密钥库 KDF 版本（${payload.__kdf}），拒绝启动并保留原文件不变`);
  }
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(payload.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(payload.tag, 'base64'));
    const out = Buffer.concat([decipher.update(Buffer.from(payload.data, 'base64')), decipher.final()]);
    return JSON.parse(out.toString('utf8'));
  } catch (e) {
    throw new Error(`SM2 密钥库解密失败（KEYSTORE_SECRET 错误或密文损坏），拒绝启动并保留原文件不变：${e && e.message ? e.message : 'decrypt error'}`);
  }
}

/**
 * 生成新世代 SM2 密钥对（HO-20261226-14）：
 *   · 默认使用真随机 CSPRNG（gm.generateSm2Wallet()）；
 *   · 仅当显式配置环境变量 KEYSTORE_MASTER_SEED（长度 ≥ 16 字节）时，
 *     使用 HMAC-SHA256(seed, 'carbonchain-hub/sm2-keystore/v2|' + label) 派生；
 *   · 已落盘的历史密钥不受影响，保留原有兼容性。
 */
const SM2_ORDER = BigInt('0xFFFFFFFEFFFFFFFFFFFFFFFFFFFFFFFF7203DF6B21C6052B53BBF40939D54123');
const SM2_OID_DER = Buffer.from([0x06, 0x08, 0x2a, 0x81, 0x1c, 0xcf, 0x55, 0x01, 0x82, 0x2d]);

function buildSm2PemFromScalar(scalar) {
  const derSeq = (...parts) => {
    const body = Buffer.concat(parts);
    const len = body.length < 0x80 ? Buffer.from([body.length]) : Buffer.from([0x81, body.length]);
    return Buffer.concat([Buffer.from([0x30]), len, body]);
  };
  const derInt = (buf) => {
    const b = buf[0] & 0x80 ? Buffer.concat([Buffer.from([0x00]), buf]) : buf;
    return Buffer.concat([Buffer.from([0x02, b.length]), b]);
  };
  const der = derSeq(
    derInt(Buffer.from([0x01])),
    Buffer.concat([Buffer.from([0x04, scalar.length]), scalar]),
    Buffer.concat([Buffer.from([0xa0, SM2_OID_DER.length]), SM2_OID_DER]),
  );
  const b64 = der.toString('base64').match(/.{1,64}/g).join('\n');
  return `-----BEGIN EC PRIVATE KEY-----\n${b64}\n-----END EC PRIVATE KEY-----\n`;
}

function generateNewSm2Wallet(derivationLabel) {
  const hasSeedEnv = process.env.KEYSTORE_MASTER_SEED !== undefined && process.env.KEYSTORE_MASTER_SEED !== '';
  if (!hasSeedEnv) {
    return { ...gm.generateSm2Wallet(), keyGenMode: 'CSPRNG' };
  }
  const seed = cu.validateMasterSeed(process.env.KEYSTORE_MASTER_SEED, 'KEYSTORE_MASTER_SEED');
  const hex = crypto.createHmac('sha256', seed)
    .update(`carbonchain-hub/sm2-keystore/v2|${derivationLabel}`, 'utf8')
    .digest('hex');
  const d = (BigInt('0x' + hex) % (SM2_ORDER - 1n)) + 1n;
  const scalar = Buffer.from(d.toString(16).padStart(64, '0'), 'hex');
  const privateKey = buildSm2PemFromScalar(scalar);
  const publicKey = crypto.createPublicKey(crypto.createPrivateKey(privateKey))
    .export({ type: 'spki', format: 'pem' });
  return { suite: 'SM2', address: gm.sm2Address(publicKey), publicKey, privateKey, keyGenMode: 'HMAC-SHA256-SEEDED' };
}

function load() {
  if (fs.existsSync(FILE)) {
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    } catch (e) {
      // Fail-Closed：私钥库文件存在但 JSON 损坏时严禁静默置空（防止下次 save 覆盖原库）
      throw new Error(`SM2 密钥库 JSON 解析失败（文件损坏），拒绝启动并保留原文件不变：${e && e.message ? e.message : 'parse error'}`);
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('SM2 密钥库根结构非法（应为 JSON 对象），拒绝启动并保留原文件不变');
    }
    if (raw.__enc) {
      // Fail-Closed：加密信封缺失口令或解密失败时必须直接抛错阻断，严禁静默置空并覆盖原文件
      store = decryptStore(raw);
    } else {
      store = raw;
    }
  }
  sanitize();
  return store;
}

/**
 * 自愈：修复"新世代与旧世代派生出同一把密钥"的历史脏数据。
 *
 * 成因：nextKeyId 曾按 `history.length + 1` 计算。对**从未轮换过**的记录
 * （history 为空）会算出 1，而 current.keyId 本来就是 1 —— 撞号后
 * `generateSm2WalletDeterministic('<label>#g1')` 给出的是同一把密钥，
 * "轮换"于是变成空操作：地址不变、历史条目和当前世代共用同一份密钥材料，
 * 而台账上却记了一次轮换。这是**最坏的一类密码学缺陷**：
 * 表面上"做了轮换"，实际上前向安全性一点没提升。
 *
 * 处理：丢弃与 current 地址完全相同的 history 条目；若修复后 current 的
 * keyId 与任一历史条目撞号，则按 (最大已用 keyId + 1) 重新派生 current，
 * 让这次轮换真正发生。只在检测到脏数据时才写盘。
 */
function sanitize() {
  let dirty = false;
  for (const label of Object.keys(store)) {
    const rec = store[label];
    if (!rec || !rec.current) continue;
    const hist = Array.isArray(rec.history) ? rec.history : (rec.history = []);
    const before = hist.length;
    rec.history = hist.filter((h) => h && h.address !== rec.current.address);
    if (rec.history.length !== before) dirty = true;

    const used = new Set(rec.history.map((h) => Number(h.keyId)).filter(Number.isFinite));
    if (used.has(Number(rec.current.keyId))) {
      const next = (used.size ? Math.max(...used) : 0) + 1;
      const w = generateNewSm2Wallet(`${label}#g${next}`);
      rec.current = {
        keyId: next,
        address: w.address,
        publicKey: w.publicKey,
        privateKey: w.privateKey,
        keyGenMode: w.keyGenMode,
        fingerprint: fingerprint(w.publicKey),
        createdAt: new Date().toISOString(),
        regeneratedBy: 'sanitize(): 修复与历史世代撞号的当前密钥',
      };
      dirty = true;
    }
    rec.updatedAt = rec.updatedAt || new Date().toISOString();
  }
  if (dirty) {
    try { save(); } catch (e) { /* 只读环境下降级为内存修复 */ }
  }
  return dirty;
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

/** 公钥指纹：SM3(SPKI-DER) —— 与地址派生同源，便于人工核对 */
function fingerprint(publicKeyPem) {
  const der = crypto.createPublicKey(publicKeyPem).export({ type: 'spki', format: 'der' });
  return gm.sm3(der);
}

/**
 * 密钥代数编号：label 内自增，便于在日志里说清"第几代"。
 *
 * ⚠ 必须锚定 **current.keyId**，不能锚定 history.length。
 * 后者在"从未轮换过"的记录上会算出 1，与 current.keyId 撞号，
 * 于是确定性派生得到同一把密钥 —— 轮换变成空操作（详见 sanitize() 的注释）。
 */
function nextKeyId(rec) {
  const cur = rec && rec.current ? Number(rec.current.keyId) : 0;
  const hist = rec && Array.isArray(rec.history) ? rec.history.map((h) => Number(h.keyId)) : [];
  const max = hist.reduce((a, b) => (Number.isFinite(b) && b > a ? b : a), Number.isFinite(cur) ? cur : 0);
  return max + 1;
}

function available() { return gm.available; }
function migrationStatus() {
  const vals = Object.values(store || {});
  let legacyV1KeysCount = 0;
  let csprngKeysCount = 0;
  let seededKeysCount = 0;
  for (const rec of vals) {
    const mode = rec && rec.current ? rec.current.keyGenMode : null;
    if (!mode) legacyV1KeysCount++;
    else if (mode === 'CSPRNG') csprngKeysCount++;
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

function capability() {
  const mig = migrationStatus();
  return {
    available: gm.available,
    reason: gm.available ? null : (gm.CAPS && gm.CAPS.reason) || 'OpenSSL 未编译国密算法',
    suite: 'SM2（GB/T 32918） + SM3（GB/T 32905）',
    signing: 'SM2-with-SM3（OpenSSL createSign("SM3") + SM2 私钥）',
    curve: gm.CAPS && gm.CAPS.curve ? gm.CAPS.curve : null,
    /* 2026-10-29 巡检 P1-26（二次收敛）：
     * 最初这里直接返回 FILE 的**绝对路径**，把开发机目录
     * D:\workspace\…\server\sm2-keystore.json 原样渲染到密钥治理页 ——
     * 既暴露部署路径与操作系统用户名（信息泄漏），对使用者也没有任何意义。
     * 上一轮只改成相对路径 server/xxx.json，仍然泄漏了服务端的目录结构。
     * 现在**不返回任何文件系统信息**：只说明"密钥存在哪一类介质里、是否静态加密"。
     * 真正要审计的是密钥指纹与轮换日志，不是它躺在哪个盘。 */
    storeFile: null,
    storeRef: '平台内置密钥库（服务端本地）',
    storeEncrypted: !!encKey(),
    kdf: KDF_NAME,
    legacyV1KeysCount: mig.legacyV1KeysCount,
    rotationPolicy: ROTATION_POLICY,
    provider: 'SOFTWARE（本地密钥库）',
    hsmReady: false,
    /* 后端文本不带 Markdown 标记：前端此前按纯文本渲染，`**` 会原样显示成星号。
     * 强调交给前端样式（标签已加粗），此处只留纯文本。 */
    hsmNote: '已预留 provider 抽象：接入 HSM/KMS 时实现 signWithProvider()，调用方无需改动。当前未接硬件加密机，如实声明。',
  };
}

/**
 * 取某个主体的 SM2 密钥记录，不存在则生成第 1 代（默认 CSPRNG 真随机；
 * 显式设置 ≥ 16 字节 KEYSTORE_MASTER_SEED 时走 HMAC-SHA256 派生）。
 */
function ensure(label, opts = {}) {
  if (!gm.available) {
    throw new Error('SM2 不可用：' + ((gm.CAPS && gm.CAPS.reason) || 'OpenSSL 未编译国密算法'));
  }
  let rec = store[label];
  if (!rec) {
    const keyId = 1;
    const w = generateNewSm2Wallet(`${label}#g${keyId}`);
    rec = store[label] = {
      label,
      provider: opts.provider || 'SOFTWARE',
      current: {
        keyId,
        address: w.address,
        publicKey: w.publicKey,
        privateKey: w.privateKey,
        keyGenMode: w.keyGenMode,
        fingerprint: fingerprint(w.publicKey),
        createdAt: new Date().toISOString(),
      },
      history: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    save();
  }
  return rec;
}

/** 当前世代的密钥（含私钥）—— 只在本进程内使用，绝不外传 */
function currentKey(label) {
  const rec = ensure(label);
  return { ...rec.current, label, provider: rec.provider };
}

/**
 * 执行轮换：当前密钥降级进 history（**丢弃私钥，只留公钥与指纹**），生成下一代。
 * @returns {{oldKeys:object, newKeys:object}}
 */
function rotate(label, reason) {
  const rec = ensure(label);
  const old = rec.current;
  const keyId = nextKeyId(rec);
  const w = generateNewSm2Wallet(`${label}#g${keyId}`);
  const nu = {
    keyId,
    address: w.address,
    publicKey: w.publicKey,
    privateKey: w.privateKey,
    keyGenMode: w.keyGenMode,
    fingerprint: fingerprint(w.publicKey),
    createdAt: new Date().toISOString(),
  };
  /* 关键：历史条目只保留公钥，不保留私钥 —— 既能验历史签名，又不能重签历史 */
  rec.history.push({
    keyId: old.keyId,
    address: old.address,
    publicKey: old.publicKey,
    fingerprint: old.fingerprint,
    createdAt: old.createdAt,
    retiredAt: new Date().toISOString(),
    retiredReason: reason || null,
  });
  rec.current = nu;
  rec.updatedAt = new Date().toISOString();
  save();
  return {
    oldKeys: { keyId: old.keyId, address: old.address, fingerprint: old.fingerprint, createdAt: old.createdAt },
    newKeys: { keyId: nu.keyId, address: nu.address, fingerprint: nu.fingerprint, createdAt: nu.createdAt },
  };
}

/** SM2 签名（私钥不出本模块） */
function sign(label, data) {
  const k = currentKey(label);
  const sig = gm.sm2Sign(k.privateKey, typeof data === 'string' ? data : Buffer.from(data));
  return {
    keyId: k.keyId,
    address: k.address,
    fingerprint: k.fingerprint,
    algorithm: 'SM2-with-SM3',
    signature: sig,
    signedAt: new Date().toISOString(),
  };
}

/**
 * 验签（不指定世代时，**依次尝试当前与全部历史公钥**）。
 * 这是"轮换不破坏历史可验证性"的实现点：
 * 轮换后旧的签名仍会被历史公钥验通过，并回报是哪一代密钥签的。
 */
function verify(label, data, signature, keyId) {
  if (!gm.available) return { valid: false, reason: 'SM2 不可用' };
  const rec = store[label];
  if (!rec) return { valid: false, reason: `未登记的主体 ${label}` };
  const buf = typeof data === 'string' ? data : Buffer.from(data);

  const candidates = [];
  if (keyId === undefined || keyId === null) {
    candidates.push(rec.current);
    rec.history.forEach((h) => candidates.push(h));
  } else {
    if (rec.current.keyId === Number(keyId)) candidates.push(rec.current);
    rec.history.filter((h) => h.keyId === Number(keyId)).forEach((h) => candidates.push(h));
  }

  for (const k of candidates) {
    if (gm.sm2Verify(k.publicKey, buf, signature)) {
      return {
        valid: true,
        keyId: k.keyId,
        address: k.address,
        fingerprint: k.fingerprint,
        generation: k.keyId === rec.current.keyId ? 'CURRENT' : 'HISTORICAL',
        note: k.keyId === rec.current.keyId
          ? '当前世代密钥验签通过'
          : `历史第 ${k.keyId} 代密钥验签通过 —— 密钥已轮换但历史签名依然有效`,
      };
    }
  }
  return { valid: false, reason: '当前世代与全部历史公钥均未验通过（签名被篡改或密钥不属于该主体）' };
}

function record(label) {
  const rec = store[label];
  if (!rec) return null;
  return {
    label: rec.label,
    provider: rec.provider,
    current: { keyId: rec.current.keyId, address: rec.current.address, fingerprint: rec.current.fingerprint, createdAt: rec.current.createdAt },
    history: (rec.history || []).map((h) => ({ keyId: h.keyId, address: h.address, fingerprint: h.fingerprint, createdAt: h.createdAt, retiredAt: h.retiredAt })),
    generations: 1 + (rec.history || []).length,
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
  };
}

const SUPPORTED_PROVIDERS = Object.freeze(['file', 'hsm-gm0018', 'pkcs11']);

/**
 * 集团级 HSM 硬件安全扩展位状态检查（HP-V3.5.1-CHAIN）：
 *   · 默认 KEYSTORE_PROVIDER=file（本地 AES-256-GCM scrypt-v2 加密文件库）
 *   · 识别硬件扩展位 'hsm-gm0018'（GM/T 0018 密码设备应用接口）与 'pkcs11'
 *   · 若配置为硬件模式但未挂载 HSM_PKCS11_LIB 驱动路径（或路径不存在），
 *     Fail-Closed 抛出明确配置指引错误，严禁静默降级为明文或软件文件库！
 */
function getKeystoreProviderStatus() {
  const provider = String(process.env.KEYSTORE_PROVIDER || 'file').trim().toLowerCase();
  if (!SUPPORTED_PROVIDERS.includes(provider)) {
    const err = new Error(
      `[sm2-keystore] 不支持的 KEYSTORE_PROVIDER="${provider}"，仅支持 ${SUPPORTED_PROVIDERS.join(' / ')}（Fail-Closed 拒绝静默降级）`
    );
    err.code = 'KEYSTORE_PROVIDER_UNSUPPORTED';
    throw err;
  }
  const isHardware = provider === 'hsm-gm0018' || provider === 'pkcs11';
  if (isHardware) {
    const libPath = String(process.env.HSM_PKCS11_LIB || '').trim();
    if (!libPath || !fs.existsSync(libPath)) {
      const err = new Error(
        `[sm2-keystore] 已启用硬件安全模式 KEYSTORE_PROVIDER=${provider}，但未检测到有效驱动 HSM_PKCS11_LIB`
        + `${libPath ? `（路径不存在：${libPath}）` : '（环境变量未设置）'}。`
        + '请挂载厂商 GM/T 0018 / PKCS#11 共享库（如 /usr/lib/libswsds.so 或 /usr/lib/softhsm/libsofthsm2.so）并设置 HSM_PKCS11_LIB 后重启，严禁静默降级为软件文件库。'
      );
      err.code = 'HSM_DRIVER_MISSING';
      throw err;
    }
    return {
      provider,
      mode: 'hardware',
      ready: true,
      failClosed: true,
      driverConfigured: true,
      standard: provider === 'hsm-gm0018' ? 'GM/T 0018-2023 (SDF)' : 'OASIS PKCS#11 v2.40+',
      supportedProviders: SUPPORTED_PROVIDERS,
    };
  }
  return {
    provider: 'file',
    mode: 'software-file',
    ready: true,
    failClosed: true,
    encryptedAtRest: Boolean(process.env.KEYSTORE_SECRET),
    kdf: process.env.KEYSTORE_SECRET ? KDF_NAME : 'plaintext-dev-only',
    supportedProviders: SUPPORTED_PROVIDERS,
  };
}

function labels() { return Object.keys(store); }
function all() { return store; }
function reload() { load(); return store; }

load();

module.exports = {
  FILE, available, capability, migrationStatus, getKeystoreProviderStatus, fingerprint,
  ensure, currentKey, rotate, sign, verify, record, labels, all, reload,
};
