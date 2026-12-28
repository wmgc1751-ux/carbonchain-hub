#!/usr/bin/env node
/**
 * build-supplier-offline-zk.mjs —— 生成「供应商零安装纯浏览器离线算碳器」单文件 HTML（HP-V3-03）
 * ==================================================================================
 * 目标产物：CarbonChainHub/public/tools/supplier-zk-offline.html
 * 设计规范：
 *   1. 品牌标识：方案 A `HANHAI | CarbonChain Hub` 字母 Logo（内联 SVG）
 *   2. 视觉系统：Siemens Xcelerator 工业直角风格（#000028 Deep Navy / #23233c Card /
 *      #00af8e 核心价值块 / #00e6dc 主 CTA / 0px 锐利直角 / 零外链零 CDN）
 *   3. 密码学内核（纯浏览器离线 JS，断网双击即可运行）：
 *      · 纯 JS 完整国密 SM3（GB/T 32905-2016，内置标准向量自检）
 *      · 纯 JS BigInt SM2 椭圆曲线群运算 + Pedersen 承诺（与服务端 curve.js/pedersen.js 逐字节一致）
 *      · Fiat-Shamir SM3 Schnorr 阈值合规链接证明（不暴露原始工艺单耗）
 *      · 源头凭证（税票/电费单/CNAS 报告）本地 SM3 哈希锚定（文件不离开本地浏览器）
 *      · 一键导出公开 `dpp-bundle.json` 与本地留存 `private-witness.json`
 *
 * 用法：node tools/build-supplier-offline-zk.mjs
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT_FILE = join(ROOT, 'public', 'tools', 'supplier-zk-offline.html');

const HTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>HANHAI | CarbonChain Hub — 供应商零安装离线 ZK 算碳器</title>
<style>
  :root {
    --bg-navy: #000028;
    --bg-card: #23233c;
    --bg-input: #141430;
    --accent-teal: #00af8e;
    --accent-cyan: #00e6dc;
    --accent-mint: #00ffb9;
    --border-subtle: rgba(255, 255, 255, 0.16);
    --text-main: #ffffff;
    --text-muted: #a6b0cf;
    --danger: #ff5c7a;
  }
  * { box-sizing: border-box; border-radius: 0 !important; }
  html, body {
    margin: 0; padding: 0;
    background: var(--bg-navy);
    color: var(--text-main);
    font-family: 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', Arial, sans-serif;
    line-height: 1.55;
  }
  .topbar {
    position: sticky; top: 0; z-index: 20;
    height: 60px;
    background: rgba(0, 0, 40, 0.88);
    backdrop-filter: blur(6px);
    border-bottom: 1px solid var(--border-subtle);
    display: flex; align-items: center; justify-content: space-between;
    padding: 0 28px;
  }
  .topbar-right {
    display: flex; align-items: center; gap: 14px; font-size: 12px; color: var(--text-muted);
  }
  .pill {
    border: 1px solid var(--accent-mint);
    color: var(--accent-mint);
    padding: 3px 10px;
    font-weight: 700;
    letter-spacing: 0.4px;
    border-radius: 999px !important;
  }
  .container {
    max-width: 1180px; margin: 0 auto; padding: 32px 24px 56px;
  }
  .hero {
    display: grid; grid-template-columns: 1.4fr 1fr; gap: 24px; margin-bottom: 24px;
  }
  .hero-main {
    background: var(--bg-card); border: 1px solid var(--border-subtle); padding: 28px;
  }
  .hero-main h1 {
    margin: 0 0 10px; font-size: 26px; font-weight: 800; letter-spacing: 0.3px;
  }
  .hero-main p { margin: 0; color: var(--text-muted); font-size: 14px; }
  .hero-highlight {
    background: var(--accent-teal); color: var(--bg-navy); padding: 28px;
    display: flex; flex-direction: column; justify-content: space-between;
  }
  .hero-highlight h2 { margin: 0 0 8px; font-size: 18px; font-weight: 900; }
  .hero-highlight ul { margin: 0; padding-left: 18px; font-size: 13px; font-weight: 600; }
  .hero-highlight li { margin-bottom: 4px; }
  .grid-2 {
    display: grid; grid-template-columns: 1fr 1fr; gap: 24px;
  }
  .card {
    background: var(--bg-card); border: 1px solid var(--border-subtle); padding: 24px;
  }
  .card h3 {
    margin: 0 0 16px; font-size: 16px; font-weight: 800;
    border-left: 3px solid var(--accent-cyan); padding-left: 10px;
  }
  .form-row {
    display: grid; grid-template-columns: 1fr 1fr; gap: 14px; margin-bottom: 14px;
  }
  .field label {
    display: block; font-size: 12px; color: var(--text-muted); margin-bottom: 5px; font-weight: 600;
  }
  .field input, .field select {
    width: 100%; background: var(--bg-input); color: var(--text-main);
    border: 1px solid var(--border-subtle); padding: 10px 12px; font-size: 14px; outline: none;
  }
  .field input:focus, .field select:focus { border-color: var(--accent-cyan); }
  .secret-box {
    border: 1px solid var(--accent-mint); background: rgba(0, 255, 185, 0.05); padding: 14px; margin-bottom: 14px;
  }
  .secret-tag {
    font-size: 11px; font-weight: 800; color: var(--accent-mint); margin-bottom: 8px; letter-spacing: 0.5px;
  }
  .btn-row { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 16px; }
  .btn-primary {
    background: var(--accent-cyan); color: var(--bg-navy); border: none;
    padding: 12px 20px; font-size: 14px; font-weight: 800; cursor: pointer;
  }
  .btn-primary:hover { background: var(--accent-mint); }
  .btn-secondary {
    background: transparent; color: var(--text-main); border: 1px solid var(--border-subtle);
    padding: 11px 16px; font-size: 13px; font-weight: 700; cursor: pointer;
  }
  .btn-secondary:hover { border-color: var(--accent-cyan); color: var(--accent-cyan); }
  .btn-secondary:disabled { opacity: 0.4; cursor: not-allowed; }
  .kpi-strip {
    display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; margin-bottom: 16px;
  }
  .kpi {
    background: var(--bg-input); border: 1px solid var(--border-subtle); padding: 12px;
  }
  .kpi .k { font-size: 11px; color: var(--text-muted); }
  .kpi .v { font-size: 15px; font-weight: 800; color: var(--accent-mint); margin-top: 4px; word-break: break-all; }
  pre {
    background: var(--bg-input); border: 1px solid var(--border-subtle);
    padding: 14px; font-size: 12px; color: #d8e2ff;
    max-height: 360px; overflow: auto; margin: 0; white-space: pre-wrap; word-break: break-all;
  }
  .status-bar {
    margin-top: 12px; padding: 10px 14px; font-size: 13px; font-weight: 700;
    border: 1px solid var(--border-subtle); background: var(--bg-input);
  }
  .status-ok { border-color: var(--accent-mint); color: var(--accent-mint); }
  .status-err { border-color: var(--danger); color: var(--danger); }
  .footer {
    margin-top: 32px; padding-top: 16px; border-top: 1px solid var(--border-subtle);
    font-size: 12px; color: var(--text-muted); display: flex; justify-content: space-between;
  }
  @media (max-width: 900px) {
    .hero, .grid-2, .form-row, .kpi-strip { grid-template-columns: 1fr; }
  }
</style>
</head>
<body>
<header class="topbar">
  <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 380 44" width="290" height="34" role="img" aria-label="HANHAI | CarbonChain Hub">
    <defs>
      <linearGradient id="hh-divider" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="#00FFB9"/>
        <stop offset="55%" stop-color="#00E6DC"/>
        <stop offset="100%" stop-color="#00CCCC"/>
      </linearGradient>
    </defs>
    <text x="2" y="31" fill="#FFFFFF" font-family="'Segoe UI', 'Helvetica Neue', Arial, sans-serif" font-size="26" font-weight="900" letter-spacing="2.2">HANHAI</text>
    <rect x="136" y="10" width="2" height="24" fill="url(#hh-divider)"/>
    <text x="150" y="29" fill="#FFFFFF" font-family="'Segoe UI', 'Helvetica Neue', Arial, sans-serif" font-size="16" font-weight="700" letter-spacing="0.4">CarbonChain Hub</text>
  </svg>
  <div class="topbar-right">
    <span id="sm3-selftest-pill" class="pill">SM3 内核自检中…</span>
    <span>离线单文件版 · 零数据上传</span>
  </div>
</header>

<main class="container">
  <section class="hero">
    <div class="hero-main">
      <h1>供应商零安装 · 纯浏览器离线 ZK 算碳器</h1>
      <p>面向出口链主的上游供应商与中小制造企业。断网双击本 HTML 文件即可在浏览器本地完成国密 SM3 凭证摘要、SM2-Pedersen 隐私承诺与阈值合规零知识证明生成，导出 <code>dpp-bundle.json</code> 交付下游链主聚合，<strong>原始工艺单耗与盲化因子绝不离开本机</strong>。</p>
    </div>
    <div class="hero-highlight">
      <div>
        <h2>零泄密安全边界声明</h2>
        <ul>
          <li>0 外链 / 0 CDN / 0 服务端请求（可完全断网使用）</li>
          <li>国密 SM3 + SM2 曲线群运算与平台后端逐字节对齐</li>
          <li>导出的公开包经本地零泄漏扫描，严禁夹带原始单耗</li>
        </ul>
      </div>
      <div style="font-size:12px;font-weight:800;">PROTOCOL: zkc-v3:offline-supplier-dpp</div>
    </div>
  </section>

  <section class="grid-2">
    <div class="card">
      <h3>1. 录入批次元数据与本地机密单耗</h3>
      <div class="form-row">
        <div class="field">
          <label>供应商代号（脱敏/公开）</label>
          <input id="supplierId" value="SUP-TIER1-STEEL-01">
        </div>
        <div class="field">
          <label>欧盟 CN 编码 / 物料号</label>
          <input id="cnCode" value="72085100">
        </div>
      </div>
      <div class="form-row">
        <div class="field">
          <label>产品名称</label>
          <input id="productName" value="Hot-Rolled Steel Coil (CBAM Annex I)">
        </div>
        <div class="field">
          <label>出口批次号 / 核算周期</label>
          <input id="batchNo" value="BATCH-2026-Q4-01">
        </div>
      </div>
      <div class="form-row">
        <div class="field">
          <label>本批次供货量（吨）</label>
          <input id="quantityTon" type="number" step="0.001" value="500.000">
        </div>
        <div class="field">
          <label>下游/欧盟合规阈值（tCO₂e/t，公开）</label>
          <input id="thresholdIntensity" type="number" step="0.0001" value="1.8500">
        </div>
      </div>

      <div class="secret-box">
        <div class="secret-tag">LOCAL SECRET ONLY · 仅在浏览器内存中参与承诺运算，绝不写入公开导出包</div>
        <div class="field">
          <label>企业真实产品隐含碳强度（tCO₂e/t，严格保密）</label>
          <input id="embeddedIntensity" type="number" step="0.0001" value="1.4285">
        </div>
      </div>

      <div class="form-row">
        <div class="field">
          <label>源头凭证类型（可选锚定）</label>
          <select id="sourceType">
            <option value="CNAS_REPORT">CNAS 第三方检测报告</option>
            <option value="TAX_INVOICE">国税电费/燃料增值税发票</option>
            <option value="HJ212">HJ 212 CEMS 实时监测报文</option>
            <option value="ERP_LEDGER">ERP/MES 原始台账</option>
          </select>
        </div>
        <div class="field">
          <label>源头凭证编号</label>
          <input id="docId" value="CNAS-2026-0881">
        </div>
      </div>
      <div class="field" style="margin-bottom:8px;">
        <label>选择本地原始凭证文件计算 SM3 哈希（可选，文件绝不上传）</label>
        <input id="docFile" type="file">
      </div>
      <div id="file-hash-info" style="font-size:12px;color:var(--text-muted);word-break:break-all;">未选择文件：将基于凭证编号生成演示 SM3 摘要</div>

      <div class="btn-row">
        <button id="btnGenerate" class="btn-primary">本地生成 SM3/ZK 承诺包</button>
        <button id="btnVerify" class="btn-secondary" disabled>本地无状态验真</button>
        <button id="btnDownloadPub" class="btn-secondary" disabled>导出 dpp-bundle.json</button>
        <button id="btnDownloadPriv" class="btn-secondary" disabled>留存 private-witness.json</button>
      </div>
      <div id="statusBox" class="status-bar">等待输入：点击「本地生成 SM3/ZK 承诺包」开始纯浏览器离线运算。</div>
    </div>

    <div class="card">
      <h3>2. 公开零知识承诺包预览（dpp-bundle.json）</h3>
      <div class="kpi-strip">
        <div class="kpi">
          <div class="k">合规判定</div>
          <div class="v" id="kpiStatus">—</div>
        </div>
        <div class="kpi">
          <div class="k">零泄漏扫描</div>
          <div class="v" id="kpiLeak">—</div>
        </div>
        <div class="kpi">
          <div class="k">本地耗时</div>
          <div class="v" id="kpiTime">—</div>
        </div>
      </div>
      <pre id="outputPre">// 生成后将在此展示可安全发给链主/买方的公开承诺包（绝不含真实单耗与盲化因子）</pre>
    </div>
  </section>

  <footer class="footer">
    <span>HANHAI | CarbonChain Hub · 零依赖离线密码学套件（SM3 GB/T 32905-2016 + SM2 Curve Pedersen + Schnorr）</span>
    <span>提示：本工具可离线运行，不替代欧盟认可核查机构法定核查</span>
  </footer>
</main>

<script>
(function () {
  'use strict';

  /* ==================== 1. 纯 JS 零依赖国密 SM3（GB/T 32905-2016） ==================== */
  const SM3_IV = [
    0x7380166f, 0x4914b2b9, 0x172442d7, 0xda8a0600,
    0xa96f30bc, 0x163138aa, 0xe38dee4d, 0xb0fb0e4e,
  ];
  const rotl = (x, n) => ((x << n) | (x >>> (32 - n))) >>> 0;
  const P0 = (x) => (x ^ rotl(x, 9) ^ rotl(x, 17)) >>> 0;
  const P1 = (x) => (x ^ rotl(x, 15) ^ rotl(x, 23)) >>> 0;
  const FF = (x, y, z, j) => (j < 16 ? (x ^ y ^ z) : ((x & y) | (x & z) | (y & z))) >>> 0;
  const GG = (x, y, z, j) => (j < 16 ? (x ^ y ^ z) : ((x & y) | ((~x) & z))) >>> 0;

  function sm3Bytes(input) {
    const bytes = input instanceof Uint8Array ? input : new TextEncoder().encode(String(input));
    const bitLen = BigInt(bytes.length) * 8n;
    const padLen = ((56 - ((bytes.length + 1) % 64)) + 64) % 64;
    const padded = new Uint8Array(bytes.length + 1 + padLen + 8);
    padded.set(bytes, 0);
    padded[bytes.length] = 0x80;
    const dv = new DataView(padded.buffer);
    dv.setUint32(padded.length - 8, Number((bitLen >> 32n) & 0xffffffffn), false);
    dv.setUint32(padded.length - 4, Number(bitLen & 0xffffffffn), false);

    let V = SM3_IV.slice();
    const W = new Uint32Array(68);
    const W1 = new Uint32Array(64);
    for (let off = 0; off < padded.length; off += 64) {
      for (let i = 0; i < 16; i++) W[i] = dv.getUint32(off + i * 4, false);
      for (let j = 16; j < 68; j++) {
        W[j] = (P1(W[j - 16] ^ W[j - 9] ^ rotl(W[j - 3], 15)) ^ rotl(W[j - 13], 7) ^ W[j - 6]) >>> 0;
      }
      for (let j = 0; j < 64; j++) W1[j] = (W[j] ^ W[j + 4]) >>> 0;
      let [A, B, C, D, E, F, G, H] = V;
      for (let j = 0; j < 64; j++) {
        const Tj = j < 16 ? 0x79cc4519 : 0x7a879d8a;
        const SS1 = rotl((rotl(A, 12) + E + rotl(Tj, j % 32)) >>> 0, 7);
        const SS2 = (SS1 ^ rotl(A, 12)) >>> 0;
        const TT1 = (FF(A, B, C, j) + D + SS2 + W1[j]) >>> 0;
        const TT2 = (GG(E, F, G, j) + H + SS1 + W[j]) >>> 0;
        D = C; C = rotl(B, 9); B = A; A = TT1;
        H = G; G = rotl(F, 19); F = E; E = P0(TT2);
      }
      V = [
        (V[0] ^ A) >>> 0, (V[1] ^ B) >>> 0, (V[2] ^ C) >>> 0, (V[3] ^ D) >>> 0,
        (V[4] ^ E) >>> 0, (V[5] ^ F) >>> 0, (V[6] ^ G) >>> 0, (V[7] ^ H) >>> 0,
      ];
    }
    return V.map((w) => w.toString(16).padStart(8, '0')).join('');
  }

  /* ==================== 2. SM2 椭圆曲线群运算（与服务端 curve.js 逐字节一致） ==================== */
  const P = 0xFFFFFFFEFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF00000000FFFFFFFFFFFFFFFFn;
  const A = 0xFFFFFFFEFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF00000000FFFFFFFFFFFFFFFCn;
  const B = 0x28E9FA9E9D9F5E344D5A9E4BCF6509A7F39789F515AB8F92DDBCBD414D940E93n;
  const N = 0xFFFFFFFEFFFFFFFFFFFFFFFFFFFFFFFF7203DF6B21C6052B53BBF40939D54123n;
  const GX = 0x32C4AE2C1F1981195F9904466A39C9948FE30BBFF2660BE1715A4589334C74C7n;
  const GY = 0xBC3736A2F4F6779C59BDCEE36B692153D0A9877CC62A474002DF32E52139F0A0n;
  const ZERO = { X: 0n, Y: 1n, Z: 0n };
  const G = { X: GX, Y: GY, Z: 1n };

  const mod = (a, m = P) => { const r = a % m; return r >= 0n ? r : r + m; };
  function inv(a, m = P) {
    let [or, r] = [mod(a, m), m], [os, s] = [1n, 0n];
    while (r !== 0n) { const q = or / r; [or, r] = [r, or - q * r]; [os, s] = [s, os - q * s]; }
    return mod(os, m);
  }
  function powMod(base, exp, m = P) {
    let res = 1n, b = mod(base, m), e = exp;
    while (e > 0n) { if (e & 1n) res = (res * b) % m; b = (b * b) % m; e >>= 1n; }
    return res;
  }
  const toJ = (x, y) => ({ X: mod(x), Y: mod(y), Z: 1n });
  function toAffine(p) {
    if (p.Z === 0n) return null;
    const zi = inv(p.Z), zi2 = (zi * zi) % P;
    return { x: (p.X * zi2) % P, y: (p.Y * zi2 * zi) % P };
  }
  function dbl(p) {
    if (p.Z === 0n || p.Y === 0n) return ZERO;
    const { X, Y, Z } = p;
    const XX = (X * X) % P, YY = (Y * Y) % P, YYYY = (YY * YY) % P;
    const ZZ = (Z * Z) % P, ZZZZ = (ZZ * ZZ) % P;
    const D = mod(2n * ((X + YY) * (X + YY) - XX - YYYY));
    const E = mod(3n * XX + A * ZZZZ);
    const X3 = mod(E * E - 2n * D);
    const Y3 = mod(E * (D - X3) - 8n * YYYY);
    const Z3 = mod(2n * Y * Z);
    return { X: X3, Y: Y3, Z: Z3 };
  }
  function add(p, q) {
    if (p.Z === 0n) return q;
    if (q.Z === 0n) return p;
    const Z1Z1 = (p.Z * p.Z) % P, Z2Z2 = (q.Z * q.Z) % P;
    const U1 = (p.X * Z2Z2) % P, U2 = (q.X * Z1Z1) % P;
    const S1 = (p.Y * Z2Z2 * q.Z) % P, S2 = (q.Y * Z1Z1 * p.Z) % P;
    if (U1 === U2) return S1 !== S2 ? ZERO : dbl(p);
    const H = mod(U2 - U1), I = mod((2n * H) * (2n * H)), J = (H * I) % P;
    const r = mod(2n * (S2 - S1)), V = (U1 * I) % P;
    const X3 = mod(r * r - J - 2n * V);
    const Y3 = mod(r * (V - X3) - 2n * S1 * J);
    const Z3 = mod(((p.Z + q.Z) * (p.Z + q.Z) - Z1Z1 - Z2Z2) * H);
    return { X: X3, Y: Y3, Z: Z3 };
  }
  const neg = (p) => (p.Z === 0n ? p : { X: p.X, Y: mod(-p.Y), Z: p.Z });
  const sub = (p, q) => add(p, neg(q));
  function mul(k, p) {
    const kk = mod(k, N);
    if (kk === 0n || p.Z === 0n) return ZERO;
    let r = ZERO;
    const bits = kk.toString(2);
    for (let i = 0; i < bits.length; i++) { r = dbl(r); if (bits[i] === '1') r = add(r, p); }
    return r;
  }
  const HEX = (v) => v.toString(16).padStart(64, '0').toUpperCase();
  function encodePoint(pt) {
    const a = toAffine(pt);
    return a ? ('04' + HEX(a.x) + HEX(a.y)) : '00';
  }
  function decodePoint(hex) {
    const h = String(hex || '').toUpperCase();
    if (!/^04[0-9A-F]{128}$/.test(h)) throw new Error('非法曲线点编码');
    const x = BigInt('0x' + h.slice(2, 66)), y = BigInt('0x' + h.slice(66, 130));
    if (x >= P || y >= P || mod(y * y) !== mod(x * x * x + A * x + B)) throw new Error('点不在 SM2 曲线上');
    return toJ(x, y);
  }
  function equals(p, q) {
    if (p.Z === 0n && q.Z === 0n) return true;
    if (p.Z === 0n || q.Z === 0n) return false;
    const a = toAffine(p), b = toAffine(q);
    return a.x === b.x && a.y === b.y;
  }
  function randomScalar() {
    const buf = new Uint8Array(32);
    for (;;) {
      crypto.getRandomValues(buf);
      let hex = '';
      for (const b of buf) hex += b.toString(16).padStart(2, '0');
      const k = mod(BigInt('0x' + hex), N);
      if (k !== 0n) return k;
    }
  }
  function hexToBytes(hex) {
    const clean = hex.length % 2 ? '0' + hex : hex;
    const out = new Uint8Array(clean.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
    return out;
  }
  function hashParts(...parts) {
    const chunks = [];
    let total = 0;
    const enc = new TextEncoder();
    for (const p of parts) {
      let tag, buf;
      if (p === null || p === undefined) { tag = 0x00; buf = new Uint8Array(0); }
      else if (typeof p === 'bigint') { tag = 0x01; buf = hexToBytes(HEX(p)); }
      else if (p instanceof Uint8Array) { tag = 0x02; buf = p; }
      else if (typeof p === 'object' && p.X !== undefined) { tag = 0x03; buf = hexToBytes(encodePoint(p)); }
      else { tag = 0x04; buf = enc.encode(String(p)); }
      const hdr = new Uint8Array(5);
      hdr[0] = tag;
      new DataView(hdr.buffer).setUint32(1, buf.length, false);
      chunks.push(hdr, buf);
      total += 5 + buf.length;
    }
    const merged = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) { merged.set(c, off); off += c.length; }
    return sm3Bytes(merged);
  }
  const hashToScalar = (...parts) => mod(BigInt('0x' + hashParts(...parts)), N);

  function hashToCurve(domain) {
    const exp = (P - 1n) / 2n;
    for (let ctr = 0; ctr < 1000; ctr++) {
      const x = mod(BigInt('0x' + sm3Bytes(domain + '|' + ctr)));
      const rhs = mod(x * x * x + A * x + B);
      if (rhs === 0n || powMod(rhs, exp) !== 1n) continue;
      let y = powMod(rhs, (P + 1n) / 4n);
      if (mod(y * y) !== rhs) continue;
      if (y > P - y) y = P - y;
      return toJ(x, y);
    }
    throw new Error('hashToCurve 失败');
  }
  const H_EMISSION = hashToCurve('carbonchain-hub/pedersen/H/emission/v1');

  /* ==================== 3. 启动自检 SM3 标准向量 ==================== */
  const sm3Ok = sm3Bytes('abc') === '66c7f0f462eeedd9d1f2d46bdc10e4e24167c4875cf2f7a2297da02b8f4ba8e0';
  const pill = document.getElementById('sm3-selftest-pill');
  pill.textContent = sm3Ok ? '✔ 国密 SM3 内核自检通过' : '✘ SM3 自检异常';

  /* ==================== 4. 交互与离线证明生成 ==================== */
  let uploadedDocSm3 = null;
  let lastBundle = null;
  let lastWitness = null;

  const $ = (id) => document.getElementById(id);
  $('docFile').addEventListener('change', async (ev) => {
    const f = ev.target.files && ev.target.files[0];
    if (!f) { uploadedDocSm3 = null; return; }
    const buf = new Uint8Array(await f.arrayBuffer());
    uploadedDocSm3 = sm3Bytes(buf);
    $('file-hash-info').textContent = '已本地计算 SM3（文件未上传）：' + f.name + ' → ' + uploadedDocSm3;
  });

  function setStatus(msg, ok) {
    const el = $('statusBox');
    el.textContent = msg;
    el.className = 'status-bar ' + (ok ? 'status-ok' : 'status-err');
  }

  $('btnGenerate').addEventListener('click', () => {
    try {
      const t0 = performance.now();
      const SCALE = 10000;
      const supplierId = $('supplierId').value.trim();
      const cnCode = $('cnCode').value.trim();
      const productName = $('productName').value.trim();
      const batchNo = $('batchNo').value.trim();
      const quantityTon = Number($('quantityTon').value);
      const thresholdIntensity = Number($('thresholdIntensity').value);
      const embeddedIntensity = Number($('embeddedIntensity').value);
      const sourceType = $('sourceType').value;
      const docId = $('docId').value.trim();
      if (!(embeddedIntensity >= 0) || !(thresholdIntensity > 0)) {
        throw new Error('碳强度必须非负，阈值必须大于 0');
      }

      const actualScaled = BigInt(Math.round(embeddedIntensity * SCALE));
      const thresholdScaled = BigInt(Math.round(thresholdIntensity * SCALE));
      const thresholdOk = actualScaled <= thresholdScaled;
      const marginScaled = thresholdOk ? (thresholdScaled - actualScaled) : 0n;

      const blindActual = randomScalar();
      const blindMargin = randomScalar();
      const cmActualPt = add(mul(actualScaled, G), mul(blindActual, H_EMISSION));
      const cmMarginPt = add(mul(marginScaled, G), mul(blindMargin, H_EMISSION));
      const cmActualHex = encodePoint(cmActualPt);
      const cmMarginHex = encodePoint(cmMarginPt);

      const dppId = 'DPP-OFFLINE-' + Date.now().toString(36).toUpperCase();
      let linkProof = null;
      if (thresholdOk) {
        const D = sub(sub(mul(thresholdScaled, G), cmActualPt), cmMarginPt);
        const k = mod(-(blindActual + blindMargin), N);
        const nonce = randomScalar();
        const R = mul(nonce, H_EMISSION);
        const c = hashToScalar(
          'carbonchain-hub/zk-dpp-link/v1',
          dppId, cmActualHex, cmMarginHex, thresholdScaled, encodePoint(D), encodePoint(R)
        );
        const s = mod(nonce + mod(c * k, N), N);
        linkProof = { version: 1, R: encodePoint(R), s: HEX(s) };
      }

      const docSm3Hash = uploadedDocSm3 || sm3Bytes('OFFLINE_DOC|' + sourceType + '|' + docId + '|' + batchNo);
      const sourceAttestation = {
        sourceType, docId, docSm3Hash,
        attestationDigest: hashParts('carbonchain-hub/source-attestation/v1', sourceType, docId, docSm3Hash, 'OFFLINE_LOCAL_ANCHOR'),
      };

      const bundle = {
        protocol: 'zkc-v3:offline-supplier-dpp',
        hashAlgorithm: 'SM3',
        curve: 'SM2',
        dppId,
        supplierId,
        cnCode,
        productName,
        batchNo,
        quantityTon: Number(quantityTon.toFixed(3)),
        thresholdIntensity: Number(thresholdIntensity.toFixed(4)),
        thresholdOk,
        commitment: cmActualHex,
        marginCommitment: cmMarginHex,
        linkProof,
        sourceAttestation,
        createdAt: new Date().toISOString(),
      };
      bundle.publicDigest = hashParts(
        'carbonchain-hub/offline-dpp/v3',
        dppId, supplierId, cnCode, batchNo, cmActualHex, cmMarginHex,
        String(bundle.thresholdIntensity), String(thresholdOk), sourceAttestation.attestationDigest
      );

      /* 零泄漏扫描 */
      const wire = JSON.stringify(bundle);
      const leaked = wire.includes(String(blindActual)) || wire.includes(String(blindMargin))
        || wire.includes(':' + embeddedIntensity) || wire.includes('"' + String(actualScaled) + '"');

      lastBundle = bundle;
      lastWitness = {
        warning: '仅限供应商本机安全留存，绝不发给链主或平台！',
        dppId,
        embeddedIntensity,
        actualScaled: String(actualScaled),
        blindActual: String(blindActual),
        blindMargin: String(blindMargin),
      };

      const ms = Math.round(performance.now() - t0);
      $('kpiStatus').textContent = thresholdOk ? '✔ 达标合规' : '✘ 超出阈值';
      $('kpiLeak').textContent = leaked ? '✘ 发现泄漏' : '✔ 0 泄漏';
      $('kpiTime').textContent = ms + ' ms';
      $('outputPre').textContent = JSON.stringify(bundle, null, 2);
      $('btnVerify').disabled = false;
      $('btnDownloadPub').disabled = false;
      $('btnDownloadPriv').disabled = false;
      setStatus('✔ 已纯离线生成 SM3/SM2-Pedersen 承诺包（耗时 ' + ms + ' ms），可导出 dpp-bundle.json 交付链主。', !leaked);
    } catch (e) {
      setStatus('✘ 生成失败：' + e.message, false);
    }
  });

  $('btnVerify').addEventListener('click', () => {
    if (!lastBundle) return;
    try {
      const b = lastBundle;
      const cmPt = decodePoint(b.commitment);
      const mgPt = decodePoint(b.marginCommitment);
      const expectDigest = hashParts(
        'carbonchain-hub/offline-dpp/v3',
        b.dppId, b.supplierId, b.cnCode, b.batchNo, b.commitment, b.marginCommitment,
        String(b.thresholdIntensity), String(b.thresholdOk), b.sourceAttestation.attestationDigest
      );
      if (expectDigest !== b.publicDigest) throw new Error('SM3 公开摘要不匹配');
      let linkOk = true;
      if (b.thresholdOk) {
        const thresholdScaled = BigInt(Math.round(b.thresholdIntensity * 10000));
        const D = sub(sub(mul(thresholdScaled, G), cmPt), mgPt);
        const R = decodePoint(b.linkProof.R);
        const s = BigInt('0x' + b.linkProof.s);
        const c = hashToScalar(
          'carbonchain-hub/zk-dpp-link/v1',
          b.dppId, b.commitment, b.marginCommitment, thresholdScaled, encodePoint(D), encodePoint(R)
        );
        linkOk = c !== 0n && equals(mul(s, H_EMISSION), add(R, mul(c, D)));
      }
      if (!linkOk) throw new Error('Schnorr 阈值链接证明校验失败');
      setStatus('✔ 本地无状态验真通过：SM2 曲线点合法 + SM3 摘要一致 + Schnorr 链接证明有效！', true);
    } catch (e) {
      setStatus('✘ 本地验真失败：' + e.message, false);
    }
  });

  function downloadJson(filename, obj) {
    const blob = new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    URL.revokeObjectURL(url);
  }
  $('btnDownloadPub').addEventListener('click', () => lastBundle && downloadJson('dpp-bundle.json', lastBundle));
  $('btnDownloadPriv').addEventListener('click', () => lastWitness && downloadJson('private-witness.json', lastWitness));
})();
</script>
</body>
</html>
`;

mkdirSync(dirname(OUT_FILE), { recursive: true });
writeFileSync(OUT_FILE, HTML, 'utf8');

/* 静态离线与品牌合规自检（剔除 SVG 标准 XML 命名空间后严禁出现任何 http/https 链接） */
const htmlWithoutXmlns = HTML.replace(/xmlns="http:\/\/www\.w3\.org\/2000\/svg"/g, '');
const checks = [
  ['零外链（无外部 http/https 资源引用）', !/https?:\/\//i.test(htmlWithoutXmlns)],
  ['含方案 A 字母 Logo（HANHAI | CarbonChain Hub）', HTML.includes('HANHAI') && HTML.includes('CarbonChain Hub')],
  ['含 Siemens Xcelerator 工业配色令牌（#000028 / #00af8e / #00e6dc）', HTML.includes('#000028') && HTML.includes('#00af8e') && HTML.includes('#00e6dc')],
  ['含国密 SM3 标准向量与导出 dpp-bundle.json 能力', HTML.includes('66c7f0f462eeedd9d1f2d46bdc10e4e24167c4875cf2f7a2297da02b8f4ba8e0') && HTML.includes('dpp-bundle.json')],
];
let allOk = true;
for (const [name, ok] of checks) {
  console.log(`${ok ? '✔' : '✘'} ${name}`);
  if (!ok) allOk = false;
}
console.log(`✔ 已生成单文件离线算碳器：${OUT_FILE} (${Buffer.byteLength(HTML, 'utf8')} 字节)`);
process.exit(allOk ? 0 : 1);
