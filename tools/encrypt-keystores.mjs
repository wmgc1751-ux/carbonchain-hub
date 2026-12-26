#!/usr/bin/env node
/**
 * tools/encrypt-keystores.mjs —— 冷备私钥库 AES-256-GCM 加密与自检工具（ADR-0005）
 * ==================================================================
 * 与 server/blockchain/keystore.js、server/blockchain/sm2-keystore.js
 * 保持逐字节一致的静态加密格式：
 *   { __enc: 'aes-256-gcm', __kdf: 'scrypt-v2', iv: <base64 12B>, tag: <base64 16B>, data: <base64> }
 *   key = scryptSync(String(KEYSTORE_SECRET), 'carbonchain-hub/keystore-kdf/v2', 32, { N: 16384, r: 8, p: 1 })
 *   （--verify 与幂等校验同时兼容旧版无 __kdf 字段的 SHA-256 密文）
 *
 * 用法：
 *   # 加密并即时自检（推荐通过环境变量传口令，避免进入 shell 历史）
 *   $env:KEYSTORE_SECRET='<random-secret>'
 *   node tools/encrypt-keystores.mjs --dir '<targetServerDir>'
 *
 *   # 或显式传参（仅限受控构建脚本）
 *   node tools/encrypt-keystores.mjs --dir '<targetServerDir>' --secret '<random-secret>'
 *
 *   # 仅校验已加密目录（不改写文件）
 *   node tools/encrypt-keystores.mjs --dir '<targetServerDir>' --verify
 *
 * 安全红线：
 *   - 绝不在 stdout/stderr 中打印 KEYSTORE_SECRET、私钥 PEM 或密文完整内容；
 *   - 绝不默认改写工作区原始 server/keystore.json / server/sm2-keystore.json（必须显式 --dir）；
 *   - 加密采用同目录临时文件 + rename 原子落盘，并自动执行加密前后地址/公钥指纹 100% 核对；
 *   - 校验阶段同时执行阴性对照：无口令必拒、错误口令必拒。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_FILES = ['keystore.json', 'sm2-keystore.json'];
const KDF_NAME = 'scrypt-v2';
const KDF_LEGACY_LABEL = 'legacy-sha256';
const KDF_SALT = 'carbonchain-hub/keystore-kdf/v2';
const KDF_OPTS = { N: 16384, r: 8, p: 1 };
const _scryptCache = new Map();
const FORBIDDEN_MARKERS = [
  'PLAINTEXT',
  'BEGIN PRIVATE KEY',
  'BEGIN EC PRIVATE KEY',
  'BEGIN RSA PRIVATE KEY',
  'BEGIN OPENSSH PRIVATE KEY',
];

function parseArgs(argv) {
  const out = { dir: '', secret: '', verifyOnly: false, files: DEFAULT_FILES.slice() };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dir' && i + 1 < argv.length) out.dir = argv[++i];
    else if (a === '--secret' && i + 1 < argv.length) out.secret = argv[++i];
    else if (a === '--verify') out.verifyOnly = true;
    else if (a === '--files' && i + 1 < argv.length) {
      out.files = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    } else if (a === '--help' || a === '-h') {
      out.help = true;
    } else {
      throw new Error(`未知参数：${a}`);
    }
  }
  return out;
}

function assertSecret(secret) {
  if (!secret || !String(secret).trim()) {
    throw new Error('缺少 KEYSTORE_SECRET（请通过环境变量或 --secret 提供）');
  }
  return String(secret);
}

function deriveKeyScrypt(secret) {
  const s = assertSecret(secret);
  if (_scryptCache.has(s)) return _scryptCache.get(s);
  const key = crypto.scryptSync(s, KDF_SALT, 32, KDF_OPTS);
  _scryptCache.set(s, key);
  return key;
}

function deriveKeyLegacySha256(secret) {
  const s = assertSecret(secret);
  return crypto.createHash('sha256').update(s).digest();
}

function detectKdf(payload) {
  if (!payload || typeof payload !== 'object') return null;
  if (payload.__kdf === KDF_NAME) return KDF_NAME;
  if (!payload.__kdf) return KDF_LEGACY_LABEL;
  throw new Error(`不支持的私钥库 KDF 版本（${payload.__kdf}）`);
}

function encryptObject(obj, secret) {
  const key = deriveKeyScrypt(secret);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(obj), 'utf8'), cipher.final()]);
  return {
    __enc: 'aes-256-gcm',
    __kdf: KDF_NAME,
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64'),
  };
}

function decryptObject(payload, secret) {
  assertSecret(secret);
  if (!payload || payload.__enc !== 'aes-256-gcm' || !payload.iv || !payload.tag || !payload.data) {
    throw new Error('私钥库非合法 aes-256-gcm 加密格式');
  }
  const kdf = detectKdf(payload);
  const key = kdf === KDF_NAME ? deriveKeyScrypt(secret) : deriveKeyLegacySha256(secret);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(payload.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(payload.tag, 'base64'));
  const out = Buffer.concat([decipher.update(Buffer.from(payload.data, 'base64')), decipher.final()]);
  return JSON.parse(out.toString('utf8'));
}

function sha256Hex(v) {
  return crypto.createHash('sha256').update(String(v || ''), 'utf8').digest('hex');
}

/** 抽取非敏感公钥/地址集合指纹（绝不包含私钥） */
function buildPublicManifest(fileName, storeObj) {
  const labels = Object.keys(storeObj || {}).sort();
  const entries = labels.map((label) => {
    const rec = storeObj[label] || {};
    if (rec.current && typeof rec.current === 'object') {
      const hist = Array.isArray(rec.history)
        ? rec.history.map((h) => ({
          keyId: h.keyId ?? null,
          address: h.address || null,
          pubHash: sha256Hex(h.publicKey || ''),
        }))
        : [];
      return {
        label,
        kind: 'sm2',
        address: rec.current.address || null,
        pubHash: sha256Hex(rec.current.publicKey || ''),
        historyCount: hist.length,
        historyDigest: sha256Hex(JSON.stringify(hist)),
      };
    }
    return {
      label,
      kind: 'ecdsa',
      address: rec.address || null,
      pubHash: sha256Hex(rec.publicKey || ''),
    };
  });
  return {
    fileName,
    keyCount: labels.length,
    manifestDigest: sha256Hex(JSON.stringify(entries)),
    entries,
  };
}

function assertNoPlaintextMarkers(rawText, filePath) {
  for (const marker of FORBIDDEN_MARKERS) {
    if (rawText.includes(marker)) {
      throw new Error(`加密校验失败：${path.basename(filePath)} 仍包含敏感明文标记 "${marker}"`);
    }
  }
}

function verifyEncryptedFile(filePath, secret, expectedManifest = null) {
  if (!fs.existsSync(filePath)) throw new Error(`找不到目标文件：${filePath}`);
  const rawText = fs.readFileSync(filePath, 'utf8');
  assertNoPlaintextMarkers(rawText, filePath);

  const envelope = JSON.parse(rawText);
  if (!envelope || envelope.__enc !== 'aes-256-gcm' || !envelope.iv || !envelope.tag || !envelope.data) {
    throw new Error(`加密格式不合法：${path.basename(filePath)}`);
  }
  const kdf = detectKdf(envelope);

  // 阴性对照 ①：空口令必须拒绝
  let emptyRejected = false;
  try {
    decryptObject(envelope, '');
  } catch {
    emptyRejected = true;
  }
  if (!emptyRejected) throw new Error(`阴性对照失败：${path.basename(filePath)} 在空口令下未拒绝解密`);

  // 阴性对照 ②：错误口令必须拒绝
  const wrongSecret = `${String(secret)}_WRONG_${crypto.randomBytes(6).toString('hex')}`;
  let wrongRejected = false;
  try {
    decryptObject(envelope, wrongSecret);
  } catch {
    wrongRejected = true;
  }
  if (!wrongRejected) throw new Error(`阴性对照失败：${path.basename(filePath)} 在错误口令下未拒绝解密`);

  // 正向验证：正确口令完整解密
  const decrypted = decryptObject(envelope, secret);
  const actualManifest = buildPublicManifest(path.basename(filePath), decrypted);
  if (expectedManifest) {
    if (actualManifest.keyCount !== expectedManifest.keyCount) {
      throw new Error(`键数不一致：${path.basename(filePath)} 加密前 ${expectedManifest.keyCount}，解密后 ${actualManifest.keyCount}`);
    }
    if (actualManifest.manifestDigest !== expectedManifest.manifestDigest) {
      throw new Error(`公钥/地址集合指纹不一致：${path.basename(filePath)}`);
    }
  }

  return {
    file: path.basename(filePath),
    status: 'VERIFIED',
    enc: envelope.__enc,
    kdf,
    bytes: Buffer.byteLength(rawText, 'utf8'),
    keyCount: actualManifest.keyCount,
    manifestDigestPrefix: actualManifest.manifestDigest.slice(0, 16),
    plaintextClean: true,
    emptySecretRejected: emptyRejected,
    wrongSecretRejected: wrongRejected,
  };
}

function writeAtomic(filePath, content) {
  const tmp = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  let fd;
  try {
    fd = fs.openSync(tmp, 'w', 0o600);
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, filePath);
  } catch (e) {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
    throw e;
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('用法: node tools/encrypt-keystores.mjs --dir <targetServerDir> [--secret <secret>] [--verify] [--files keystore.json,sm2-keystore.json]');
    process.exit(0);
  }
  if (!args.dir) {
    throw new Error('必须指定 --dir <targetServerDir>（严禁省略以免误改默认目录）');
  }
  const secret = args.secret || process.env.KEYSTORE_SECRET || '';
  if (!secret || !String(secret).trim()) {
    throw new Error('缺少 KEYSTORE_SECRET（请通过环境变量 KEYSTORE_SECRET 或 --secret 提供）');
  }
  if (String(secret).length < 16) {
    throw new Error('KEYSTORE_SECRET 长度不足 16 位，请使用高熵随机口令');
  }

  const targetDir = path.resolve(args.dir);
  if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) {
    throw new Error(`目标目录不存在：${targetDir}`);
  }

  const results = [];
  for (const name of args.files) {
    const filePath = path.join(targetDir, name);
    if (!fs.existsSync(filePath)) {
      throw new Error(`目标文件不存在：${filePath}`);
    }

    if (args.verifyOnly) {
      results.push(verifyEncryptedFile(filePath, secret, null));
      continue;
    }

    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    let expectedManifest;
    let action;
    if (raw && raw.__enc) {
      // 幂等保护：已加密则校验是否匹配当前口令，避免重复加密破坏结构
      const existing = decryptObject(raw, secret);
      expectedManifest = buildPublicManifest(name, existing);
      action = 'ALREADY_ENCRYPTED';
    } else {
      expectedManifest = buildPublicManifest(name, raw);
      const envelope = encryptObject(raw, secret);
      writeAtomic(filePath, JSON.stringify(envelope, null, 2));
      action = 'ENCRYPTED';
    }

    const verified = verifyEncryptedFile(filePath, secret, expectedManifest);
    results.push({ ...verified, action });
  }

  console.log(JSON.stringify({
    ok: true,
    mode: args.verifyOnly ? 'verify' : 'encrypt+verify',
    targetDir,
    files: results,
  }, null, 2));
}

try {
  main();
} catch (err) {
  console.error(`✘ [encrypt-keystores] ${err && err.message ? err.message : String(err)}`);
  process.exit(1);
}
