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
const ZK = require('../server/services/zkCarbon');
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
    sourceType: 'CNAS_REPORT',
    docId: 'CNAS-2026-STEEL-0881',
    docSm3: null,
    auditorPubKey: null,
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
    else if (a === '--source-type') args.sourceType = next();
    else if (a === '--doc-id') args.docId = next();
    else if (a === '--doc-sm3') args.docSm3 = next();
    else if (a === '--auditor-pubkey') args.auditorPubKey = next();
    else if (a === '--help' || a === '-h') {
      console.log('Usage: node tools/client-zk-cli.mjs [--demo] [--product <name>] [--cn-code <code>] [--batch <no>] [--period <p>] [--qty <ton>] [--intensity <tCO2e/t>] [--threshold <tCO2e/t>] [--source-type <type>] [--doc-id <id>] [--doc-sm3 <hex>] [--auditor-pubkey <hex|pem>] [--out <file>] [--json]');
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

  /* 1. 企业本地生成独立 SM2 密钥对（绝不上传私钥）；Demo 模式额外生成模拟源头签发机构与 ISO 14065 核查员密钥对 */
  const wallet = gm.generateSm2Wallet();
  const demoAuditorWallet = (!opts.auditorPubKey && opts.demo) ? gm.generateSm2Wallet() : null;
  const auditorPubKey = opts.auditorPubKey || (demoAuditorWallet ? demoAuditorWallet.publicKey : null);

  let sourceAttestation = null;
  if (opts.docSm3 || opts.demo) {
    const issuerWallet = gm.generateSm2Wallet();
    const docSm3Hash = opts.docSm3 || gm.sm3(`RAW_SOURCE_DOC|${opts.sourceType}|${opts.docId}|${opts.batch}`);
    const issuerSig = gm.sm2Sign(issuerWallet.privateKey, docSm3Hash);
    sourceAttestation = ZK.normalizeSourceAttestation({
      sourceType: opts.sourceType,
      docId: opts.docId,
      docSm3Hash,
      issuerSig,
      issuerPubKey: issuerWallet.publicKey,
    });
  }

  /* 2. 使用 V3 无状态 ZK-DPP 引擎生成双 32 位 Bulletproofs v2 IPA + Schnorr + 可选源头锚定 + 可选核查员解盲陷门 */
  const dppId = `DPP-CLI-${Date.now().toString(36).toUpperCase()}`;
  const built = ZK.buildDppProof({
    dppId,
    cnCode: opts.cnCode,
    productName: opts.product,
    batchNo: opts.batch,
    period: opts.period,
    embeddedIntensity: opts.intensity,
    thresholdIntensity: opts.threshold,
    sourceAttestation,
    auditorPubKey,
  });

  /* 3. 组装公开提交载荷（绝不含私钥、原始碳强度与盲化因子） */
  const publicPayload = {
    ...built.publicPayload,
    protocol: 'zkc-v3:client-dpp-v3',
    signatureSuite: 'SM2-with-SM3',
    enterprise: opts.entName,
    quantityTon: Number(opts.qty.toFixed(3)),
    createdAt: new Date().toISOString(),
  };

  /* 4. 企业本地计算 SM3 业务哈希并离线 SM2 签名 */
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
    actualScaled: built.privateWitness.actualScaled,
    blindActual: built.privateWitness.blindActual,
    blindMargin: built.privateWitness.blindMargin,
  };

  return {
    publicSubmission,
    localPrivateVault,
    demoAuditorWallet,
    elapsedMs: Date.now() - tStart,
  };
}

/** 模拟外部买方/海关/平台服务端：仅凭公开提交包执行无状态独立验真 */
function verifyClientDppSubmission(submission, demoAuditorWallet = null) {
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

  /* 3. 调用 V3 ZK-DPP 验真（双 32 位 IPA + Schnorr + 源头签名锚定 + 公开摘要） */
  const dppVr = ZK.verifyDppProof(pl);
  add('Bulletproofs v2 IPA (SM3) 双 32-bit 范围证明', dppVr.actualRangeProofValid && dppVr.rangeProofValid, 'actual + margin 均通过');
  add('Fiat-Shamir SM3 Schnorr 阈值链接证明', pl.thresholdOk ? dppVr.linkProofValid : !pl.linkProof,
    pl.thresholdOk ? '证明 actual ≤ threshold 且未泄露真实单耗' : '超标批次无合规链接证明');
  if (pl.sourceAttestation) {
    add('源头签名锚定（Source-Attested Commitment）', dppVr.sourceAttestationValid,
      `${pl.sourceAttestation.sourceType} / ${pl.sourceAttestation.docId} SM2 签章验证通过`);
  }

  /* 4. 若为 Demo 核查员模式，额外演示 ISO 14065 核查员私钥一键解盲 auditTrapdoor */
  let auditorUnblind = null;
  if (pl.auditTrapdoor && demoAuditorWallet) {
    auditorUnblind = ZK.decryptAuditTrapdoor(pl, demoAuditorWallet.privateKey);
    add('可审计零知识（ISO 14065 核查员授权解盲陷门）',
      auditorUnblind.ok && auditorUnblind.commitmentVerified,
      `核查员解盲得 ${auditorUnblind.actualIntensity} tCO₂e/t 且与 cmActual 逐字节一致（欧盟买家侧不可见）`);
  }

  const ok = checks.every((x) => x.pass) && dppVr.ok;
  return { ok, checks, auditorUnblind, verifyMs: Date.now() - t0 };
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
  const { publicSubmission, localPrivateVault, demoAuditorWallet, elapsedMs } = generateClientDppBundle(opts);
  const leakAudit = auditZeroLeakage(publicSubmission, localPrivateVault);
  const verifyRes = verifyClientDppSubmission(publicSubmission, demoAuditorWallet);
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
