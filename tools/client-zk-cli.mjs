#!/usr/bin/env node
/**
 * client-zk-cli.mjs —— 碳链通（CarbonChain Hub）独立端侧零知识签名与证明 CLI（零外部依赖）
 * ==================================================================================
 * 定位与价值（HP-V2-01）：
 *   面向商业化大客户与外部监管/评委，现场证明「平台服务端全程不碰企业明文私钥、
 *   不碰企业原始工艺单耗与盲化因子」：
 *     1. 企业本地生成 SM2 密钥对（私钥仅留在企业本机，严禁上传服务端）；
 *     2. 企业本地输入机密产品隐含碳强度（embeddedIntensity）与公开合规阈值（thresholdIntensity），
 *        本地计算 SM2-Pedersen 承诺、双 32 位 Bulletproofs v2 IPA (SM3) 范围证明与
 *        Fiat-Shamir SM3 Schnorr 链接证明；
 *     3. 企业本地对可公开提交的 ZK-DPP 载荷计算国密 SM3 业务哈希，并用本地 SM2 私钥离线签名；
 *     4. 执行脱敏/零泄漏边界审计，证实公开提交包中 0 私钥、0 原始碳强度、0 盲化因子；
 *     5. 模拟外部海关/欧盟买方/平台服务端，仅凭公开提交包完成无状态独立验真（SM2 验签 +
 *        SM3 摘要 + 双 Bulletproofs v2 IPA + Schnorr 链接证明）。
 *
 * 用法：
 *   node tools/client-zk-cli.mjs --demo
 *   node tools/client-zk-cli.mjs --product "Hot-Rolled Steel Coil" --cn-code 72085100 \
 *     --batch EXP-2026-001 --period 2026-Q4 --qty 500.25 --intensity 1.4285 --threshold 1.8500
 *   node tools/client-zk-cli.mjs --demo --out ./dpp-bundle.json
 */
import { createRequire } from 'node:module';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const require = createRequire(import.meta.url);
const C = require('../server/crypto/curve');
const PD = require('../server/crypto/pedersen');
const RP = require('../server/crypto/rangeproof');
const gm = require('../server/blockchain/gm-crypto');
const cu = require('../server/blockchain/crypto-utils');

const DPP_SCALE = 10000;
const DPP_BITS = 32;

function parseArgs(argv) {
  const args = {
    demo: false,
    json: false,
    out: null,
    entName: 'Demo-Steel-Exporter-01',
    cnCode: '72085100',
    product: 'Hot-Rolled Steel Coil (CBAM Annex I)',
    batch: 'BATCH-EU-2026-Q4-01',
    period: '2026-Q4',
    qty: 520.5,
    intensity: 1.4285,
    threshold: 1.8500,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => (i + 1 < argv.length ? argv[++i] : '');
    if (a === '--demo') args.demo = true;
    else if (a === '--json') args.json = true;
    else if (a === '--out') args.out = next();
    else if (a === '--ent') args.entName = next();
    else if (a === '--cn-code') args.cnCode = next();
    else if (a === '--product') args.product = next();
    else if (a === '--batch') args.batch = next();
    else if (a === '--period') args.period = next();
    else if (a === '--qty') args.qty = Number(next());
    else if (a === '--intensity') args.intensity = Number(next());
    else if (a === '--threshold') args.threshold = Number(next());
    else if (a === '--help' || a === '-h') {
      console.log('Usage: node tools/client-zk-cli.mjs [--demo] [--product <name>] [--cn-code <code>] [--batch <no>] [--period <p>] [--qty <ton>] [--intensity <tCO2e/t>] [--threshold <tCO2e/t>] [--out <file>] [--json]');
      process.exit(0);
    }
  }
  return args;
}

/** 企业本地生成 ZK-DPP 证明与 SM2 离线签名（服务端全程零接触明文私钥与工艺单耗） */
function generateClientDppBundle(opts) {
  if (!gm.available) {
    throw new Error('当前 OpenSSL 环境不支持国密 SM2/SM3，无法执行端侧 SM2 签名');
  }
  const tStart = Date.now();

  /* 1. 企业本地生成独立 SM2 密钥对（绝不上传私钥） */
  const wallet = gm.generateSm2Wallet();

  /* 2. 本地定点缩放与 Pedersen 承诺 */
  const actualScaled = BigInt(Math.round(opts.intensity * DPP_SCALE));
  const thresholdScaled = BigInt(Math.round(opts.threshold * DPP_SCALE));
  const maxVal = (1n << BigInt(DPP_BITS)) - 1n;
  if (actualScaled < 0n || actualScaled > maxVal || thresholdScaled <= 0n || thresholdScaled > maxVal) {
    throw new Error('碳强度或阈值超出 32 位零知识证明合法范围');
  }
  const thresholdOk = actualScaled <= thresholdScaled;
  const marginScaled = thresholdOk ? (thresholdScaled - actualScaled) : 0n;

  const blindActual = C.randomScalar();
  const blindMargin = C.randomScalar();
  const cmActual = PD.commit(actualScaled, blindActual);
  const cmMargin = PD.commit(marginScaled, blindMargin);

  /* 3. 本地生成双 32 位 Bulletproofs v2 IPA (SM3) 范围证明 */
  const actualRangeProof = RP.wireOnly(RP.prove(actualScaled, blindActual, cmActual, { bits: DPP_BITS }));
  const rangeProof = RP.wireOnly(RP.prove(marginScaled, blindMargin, cmMargin, { bits: DPP_BITS }));

  /* 4. 合规时本地生成 Fiat-Shamir SM3 Schnorr 链接证明 */
  const dppId = `DPP-CLI-${Date.now().toString(36).toUpperCase()}`;
  let linkProof = null;
  if (thresholdOk) {
    const D = C.sub(C.sub(C.mul(thresholdScaled, C.G), cmActual.commit), cmMargin.commit);
    const k = C.mod(-(blindActual + blindMargin), C.N);
    if (C.isZero(D) || !C.equals(D, C.mul(k, PD.H_EMISSION))) {
      throw new Error('本地 Schnorr 链接证明自检失败：D ≠ k·H');
    }
    const nonce = C.randomScalar();
    const R = C.mul(nonce, PD.H_EMISSION);
    const c = C.hashToScalar(
      'carbonchain-hub/zk-dpp-link/v1',
      dppId,
      cmActual.encode,
      cmMargin.encode,
      thresholdScaled,
      C.encodePoint(D),
      C.encodePoint(R),
    );
    const s = C.mod(nonce + C.mod(c * k, C.N), C.N);
    linkProof = { version: 1, R: C.encodePoint(R), s: C.HEX(s) };
  }

  /* 5. 组装公开提交载荷（绝不含私钥、原始碳强度与盲化因子） */
  const publicPayload = {
    protocol: 'zkc-v1:client-dpp-v2',
    hashAlgorithm: 'SM3',
    signatureSuite: 'SM2-with-SM3',
    dppId,
    enterprise: opts.entName,
    cnCode: opts.cnCode,
    productName: opts.product,
    batchNo: opts.batch,
    period: opts.period,
    quantityTon: Number(opts.qty.toFixed(3)),
    thresholdIntensity: Number(opts.threshold.toFixed(4)),
    thresholdOk,
    commitment: cmActual.encode,
    marginCommitment: cmMargin.encode,
    actualRangeProof,
    rangeProof,
    linkProof,
    createdAt: new Date().toISOString(),
  };

  /* 6. 企业本地计算 SM3 业务哈希并离线 SM2 签名 */
  const canonicalPayload = cu.stableStringify(publicPayload);
  const businessHashSm3 = gm.sm3(canonicalPayload);
  const signatureHex = gm.sm2Sign(wallet.privateKey, businessHashSm3);

  const publicSubmission = {
    publicPayload,
    businessHashSm3,
    signer: {
      suite: 'SM2',
      address: wallet.address,
      publicKey: wallet.publicKey,
    },
    signatureHex,
  };

  /* 私密见证仅保存在企业本机内存/本地安全区 */
  const localPrivateVault = {
    privateKeyPem: wallet.privateKey,
    embeddedIntensity: opts.intensity,
    actualScaled: actualScaled.toString(),
    blindActual: blindActual.toString(),
    blindMargin: blindMargin.toString(),
  };

  return {
    publicSubmission,
    localPrivateVault,
    elapsedMs: Date.now() - tStart,
  };
}

/** 模拟外部买方/海关/平台服务端：仅凭公开提交包执行无状态独立验真 */
function verifyClientDppSubmission(submission) {
  const t0 = Date.now();
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, pass: !!ok, detail });

  const { publicPayload: pl, businessHashSm3, signer, signatureHex } = submission;

  /* 1. 重算 SM3 业务哈希 */
  const recomputedHash = gm.sm3(cu.stableStringify(pl));
  add('SM3 业务载荷哈希一致', recomputedHash === businessHashSm3, `${recomputedHash.slice(0, 16)}…`);

  /* 2. 验证 SM2 公钥派生地址 + SM2-with-SM3 离线签名 */
  const derivedAddr = gm.sm2Address(signer.publicKey);
  const addrOk = derivedAddr === signer.address;
  const sigOk = gm.sm2Verify(signer.publicKey, businessHashSm3, signatureHex);
  add('SM2 端侧地址绑定与离线签名有效', addrOk && sigOk, `addr=${signer.address}`);

  /* 3. 验证双 32 位 Bulletproofs v2 IPA (SM3) 范围证明 */
  const commitPt = C.decodePoint(pl.commitment);
  const marginPt = C.decodePoint(pl.marginCommitment);
  const va = RP.verify(pl.actualRangeProof, commitPt);
  const vm = RP.verify(pl.rangeProof, marginPt);
  add('Bulletproofs v2 IPA (SM3) 实际强度非负证明', va.ok, `${pl.actualRangeProof.bits}-bit`);
  add('Bulletproofs v2 IPA (SM3) 合规裕度非负证明', vm.ok, `${pl.rangeProof.bits}-bit`);

  /* 4. 验证 Fiat-Shamir SM3 Schnorr 链接证明 */
  let linkOk = false;
  if (pl.thresholdOk && pl.linkProof) {
    const thresholdScaled = BigInt(Math.round(pl.thresholdIntensity * DPP_SCALE));
    const D = C.sub(C.sub(C.mul(thresholdScaled, C.G), commitPt), marginPt);
    const R = C.decodePoint(pl.linkProof.R);
    const s = BigInt('0x' + pl.linkProof.s);
    const c = C.hashToScalar(
      'carbonchain-hub/zk-dpp-link/v1',
      pl.dppId,
      pl.commitment,
      pl.marginCommitment,
      thresholdScaled,
      C.encodePoint(D),
      C.encodePoint(R),
    );
    linkOk = c !== 0n && !C.isZero(D) && !C.isZero(R)
      && C.equals(C.mul(s, PD.H_EMISSION), C.add(R, C.mul(c, D)));
  }
  add('Fiat-Shamir SM3 Schnorr 阈值链接证明', pl.thresholdOk ? linkOk : !pl.linkProof,
    pl.thresholdOk ? '证明 actual ≤ threshold 且未泄露真实单耗' : '超标批次无合规链接证明');

  const ok = checks.every((x) => x.pass);
  return { ok, checks, verifyMs: Date.now() - t0 };
}

/** 零泄漏审计：确保公开提交包中绝不出现私钥、原始碳强度或盲化因子 */
function auditZeroLeakage(publicSubmission, localPrivateVault) {
  const wire = JSON.stringify(publicSubmission);
  const leaks = [];
  if (wire.includes('PRIVATE KEY')) leaks.push('privateKeyPem');
  if (wire.includes(localPrivateVault.blindActual)) leaks.push('blindActual');
  if (wire.includes(localPrivateVault.blindMargin)) leaks.push('blindMargin');
  const walk = (node, p) => {
    if (node === null || node === undefined) return;
    if (typeof node === 'object') {
      for (const [k, v] of Object.entries(node)) walk(v, p ? `${p}.${k}` : k);
      return;
    }
    const sv = String(node);
    if (sv === String(localPrivateVault.embeddedIntensity) || sv === localPrivateVault.actualScaled) {
      leaks.push(`${p}=${sv}`);
    }
  };
  walk(publicSubmission, '');
  return { clean: leaks.length === 0, leaks };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const { publicSubmission, localPrivateVault, elapsedMs } = generateClientDppBundle(opts);
  const leakAudit = auditZeroLeakage(publicSubmission, localPrivateVault);
  const verifyRes = verifyClientDppSubmission(publicSubmission);
  const bundleBytes = Buffer.byteLength(JSON.stringify(publicSubmission), 'utf8');

  if (opts.out) {
    const target = resolve(opts.out);
    writeFileSync(target, JSON.stringify(publicSubmission, null, 2), 'utf8');
  }

  const allPass = leakAudit.clean && verifyRes.ok;

  if (opts.json) {
    console.log(JSON.stringify({
      ok: allPass,
      mode: opts.demo ? 'demo' : 'custom',
      dppId: publicSubmission.publicPayload.dppId,
      signerAddress: publicSubmission.signer.address,
      businessHashSm3: publicSubmission.businessHashSm3,
      bundleBytes,
      generateMs: elapsedMs,
      verifyMs: verifyRes.verifyMs,
      zeroLeakage: leakAudit,
      verification: verifyRes,
    }, null, 2));
    process.exit(allPass ? 0 : 1);
  }

  console.log('═'.repeat(76));
  console.log('碳链通（CarbonChain Hub）独立端侧 ZK-DPP 签名与证明 CLI（零依赖 / 纯国密 SM2+SM3）');
  console.log('═'.repeat(76));
  console.log(`运行模式        : ${opts.demo ? 'DEMO 演示模式' : '自定义模式'}（零数据库连接 / 零服务端依赖）`);
  console.log(`产品与批次      : ${opts.product} | CN ${opts.cnCode} | ${opts.batch} (${opts.period})`);
  console.log(`本地端侧身份    : ${publicSubmission.signer.address} (SM2 私钥仅留存本地，绝不上传)`);
  console.log(`SM3 业务哈希    : ${publicSubmission.businessHashSm3}`);
  console.log(`公开包体积      : ${bundleBytes} 字节 | 本地生成耗时 ${elapsedMs} ms | 外部验真耗时 ${verifyRes.verifyMs} ms`);
  console.log(`零泄漏审计      : ${leakAudit.clean ? '✔ PASS（0 私钥 / 0 原始单耗 / 0 盲化因子）' : '✘ FAIL: ' + leakAudit.leaks.join(',')}`);
  console.log('-'.repeat(76));
  console.log('外部/海关无状态独立验真结果：');
  for (const ck of verifyRes.checks) {
    console.log(`  ${ck.pass ? '✔' : '✘'} ${ck.name}${ck.detail ? ' — ' + ck.detail : ''}`);
  }
  console.log('═'.repeat(76));
  console.log(allPass ? '✔ 端侧本地生成 + SM2/SM3 离线签名 + ZK-DPP 无状态验真：全部 PASS' : '✘ 验真或泄漏审计未通过');
  process.exit(allPass ? 0 : 1);
}

main();
