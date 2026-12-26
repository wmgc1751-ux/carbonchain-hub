/**
 * rangeproof.js —— 完整 Bulletproofs 零知识范围证明（含递归内积论证 IPA）
 * ==================================================================================
 * 依据：Bünz, Bootle, Boneh, Poelstra, Wuille, Maxwell,
 *       "Bulletproofs: Short Proofs for Confidential Transactions and More"
 *       (IEEE S&P 2018, §3 Protocol 2 & §4.2 Single-Value Range Proof).
 *
 * 【升级说明 HO-20261226-14（version: 1 → 2）】
 *   旧版 v1 仅验证多项式评估等式 t̂·G + τ_x·H = z²·V + δ·G + x·T₁ + x²·T₂，
 *   未验证 μ、未验证向量承诺 P、也未验证内积 ⟨l, r⟩ = t̂，存在伪造风险。
 *   新版 v2 完整实现：
 *     1. 多项式等式校验：t̂·G + τ_x·H == z²·V + δ(y,z)·G + x·T₁ + x²·T₂
 *     2. 向量承诺重建：P = A + x·S − z·ΣGᵢ + Σ(z·yⁱ + z²·2ⁱ)·H'ᵢ − μ·H（H'ᵢ = y⁻ⁱ·Hᵢ）
 *     3. 对数级递归内积论证（IPA）：校验 (L[], R[], a, b) 折叠后的终式
 *        a·g_final + b·h_final + (a·b)·U == P + t̂·U + Σ(uⱼ²·Lⱼ + uⱼ⁻²·Rⱼ)
 *     4. 严格拒绝旧版 version: 1、非 2 的幂位宽、越界标量、无穷远点或任何字段篡改。
 *
 * @module crypto/rangeproof
 */
'use strict';

const C = require('./curve');
const P = require('./pedersen');

/** 默认位宽：64 位（2^6），覆盖至 1.84×10^19 */
const DEFAULT_BITS = 64;

/** 协议版本：升级至 2（强制完整 IPA，拒绝旧版无 IPA 的 version: 1） */
const VERSION = 2;

/** 域分隔串（升级版本同步升级域，严防跨版本重放） */
const DOMAIN = 'carbonchain-hub/bulletproof/v2';

/** IPA 独立基准点 U₀（nothing-up-my-sleeve，无人知其离散对数关系） */
const U_BASE = P.hashToCurve('carbonchain-hub/bulletproof/U/v2');

const HEX64_RE = /^[0-9a-fA-F]{64}$/;

/* ==================================================================================
 * 一、向量与标量工具（全部强制 mod N）
 * ================================================================================== */

function pow2(n) {
  const r = new Array(n);
  let v = 1n;
  for (let i = 0; i < n; i++) { r[i] = v; v *= 2n; }
  return r;
}

function inner(a, b) {
  if (a.length !== b.length) throw new Error('内积：长度不一致');
  let s = 0n;
  for (let i = 0; i < a.length; i++) s = C.mod(s + a[i] * b[i], C.N);
  return s;
}

function hadamard(a, b) {
  if (a.length !== b.length) throw new Error('哈达玛积：长度不一致');
  return a.map((x, i) => C.mod(x * b[i], C.N));
}

const vadd = (a, b) => a.map((x, i) => C.mod(x + b[i], C.N));
const vsub = (a, b) => a.map((x, i) => C.mod(x - b[i], C.N));
const vscale = (k, a) => a.map((x) => C.mod(BigInt(k) * x, C.N));

const Gi = (i) => P.generatorAt(i, 'bp-G');
const Hi = (i) => P.generatorAt(i, 'bp-H');

function isPowerOfTwo(n) {
  return Number.isInteger(n) && n >= 1 && n <= 128 && (n & (n - 1)) === 0;
}

function msmPoints(scalars, points) {
  let acc = C.ZERO;
  for (let i = 0; i < scalars.length; i++) {
    const s = C.mod(BigInt(scalars[i]), C.N);
    if (s === 0n) continue;
    acc = C.add(acc, C.mul(s, points[i]));
  }
  return acc;
}

function msmG(scalars, domain = 'bp-G') {
  let acc = C.ZERO;
  for (let i = 0; i < scalars.length; i++) {
    const s = C.mod(BigInt(scalars[i]), C.N);
    if (s === 0n) continue;
    acc = C.add(acc, C.mul(s, P.generatorAt(i, domain)));
  }
  return acc;
}

function msmH(scalars) {
  let acc = C.ZERO;
  for (let i = 0; i < scalars.length; i++) {
    const s = C.mod(BigInt(scalars[i]), C.N);
    if (s === 0n) continue;
    acc = C.add(acc, C.mul(s, Hi(i)));
  }
  return acc;
}

function parseScalarHex(hex, name) {
  if (typeof hex !== 'string' || !HEX64_RE.test(hex)) {
    throw new Error(`${name} 非法：必须为 64 位十六进制标量`);
  }
  const v = BigInt('0x' + hex);
  if (v < 0n || v >= C.N) {
    throw new Error(`${name} 越界：必须满足 0 ≤ s < N`);
  }
  return v;
}

function challenge(label, ...parts) {
  return C.hashToScalar(DOMAIN, label, ...parts);
}

/** 构造完整证明摘要（覆盖全部线上字段，防止任何字段被篡改或替换） */
function proofDigest(V, n, A, S, T1, T2, tHat, tauX, mu, Lpts, Rpts, aFinal, bFinal) {
  return C.hashHex(
    DOMAIN,
    BigInt(VERSION),
    V,
    BigInt(n),
    A, S, T1, T2,
    tHat, tauX, mu,
    BigInt(Lpts.length),
    ...Lpts,
    ...Rpts,
    aFinal,
    bFinal,
  );
}

/* ==================================================================================
 * 二、证明生成（Range Proof + Recursive IPA）
 * ================================================================================== */

/**
 * 生成完整 Bulletproofs v2 范围证明（证明 commitPt 中秘密值 v ∈ [0, 2^bits)）。
 *
 * @param {bigint} v        秘密值（要求 0 ≤ v < 2^bits）
 * @param {bigint} blind    与 commitPt 匹配的盲化因子
 * @param {object} commitPt 外部 Pedersen 承诺 Com(v, blind) = v·G + blind·H
 * @param {object} [opts]   { bits }（必须为 2 的幂：1/2/4/8/16/32/64/128）
 * @returns {object}
 */
function prove(v, blind, commitPt, opts = {}) {
  const n = Number(opts.bits) || DEFAULT_BITS;
  if (!isPowerOfTwo(n)) {
    throw new Error(`bits 必须为 1~128 之间的 2 的幂，收到 ${n}`);
  }
  const rawV = BigInt(v);
  const limit = 1n << BigInt(n);
  if (rawV < 0n || rawV >= limit) {
    throw new Error(`值 ${rawV} 超出 ${n} 位无符号范围 [0, ${limit - 1n}]`);
  }
  const vv = rawV;
  const gamma = C.mod(BigInt(blind), C.N);
  const V = commitPt.commit || commitPt;

  /* 前置一致性断言：防止用不匹配的 (v, blind, V) 生成必然失败的证明 */
  const expectV = C.add(C.mul(vv, C.G), C.mul(gamma, P.H_EMISSION));
  if (!C.equals(V, expectV)) {
    throw new Error('承诺与 (v, blind) 不匹配，拒绝生成无效范围证明');
  }

  /* 1. 二进制分解 aL ∈ {0,1}^n, aR = aL - 1^n */
  const aL = [];
  let rem = vv;
  for (let i = 0; i < n; i++) {
    aL.push(rem & 1n);
    rem >>= 1n;
  }
  const aR = aL.map((b) => C.mod(b - 1n, C.N));
  const twoPows = pow2(n);
  if (inner(aL, twoPows) !== vv) {
    throw new Error('二进制分解自洽性失败（内部缺陷）');
  }

  /* 2. 盲化因子与向量承诺 A, S */
  const alpha = C.randomScalar();
  const rho = C.randomScalar();
  const sL = Array.from({ length: n }, () => C.randomScalar());
  const sR = Array.from({ length: n }, () => C.randomScalar());

  // A 仅含 {0, 1, -1} 系数，无需标量乘，速度极快
  let A = C.mul(alpha, P.H_EMISSION);
  for (let i = 0; i < n; i++) {
    if (aL[i] === 1n) A = C.add(A, Gi(i));
    else A = C.sub(A, Hi(i));
  }
  const S = C.add(C.mul(rho, P.H_EMISSION), C.add(msmG(sL, 'bp-G'), msmH(sR)));

  /* 3. Fiat–Shamir 挑战 y, z */
  const y = challenge('y', V, A, S, BigInt(n));
  const z = challenge('z', y, V, A, S, BigInt(n));
  if (y === 0n || z === 0n) throw new Error('Fiat–Shamir 挑战退化为零，请重试');

  /* 4. 构造 l(X), r(X) 与多项式 t(X) = t0 + t1·X + t2·X² */
  const yPows = new Array(n);
  { let cur = 1n; for (let i = 0; i < n; i++) { yPows[i] = cur; cur = C.mod(cur * y, C.N); } }
  const z2 = C.mod(z * z, C.N);

  const l0 = aL.map((b) => C.mod(b - z, C.N));
  const l1 = sL;
  const r0 = vadd(hadamard(yPows, aR.map((b) => C.mod(b + z, C.N))), vscale(z2, twoPows));
  const r1 = hadamard(yPows, sR);

  const t0 = inner(l0, r0);
  const t1 = C.mod(inner(l0, r1) + inner(l1, r0), C.N);
  const t2 = inner(l1, r1);

  /* 5. 提交 T1, T2，派生挑战 x */
  const tau1 = C.randomScalar();
  const tau2 = C.randomScalar();
  const T1 = C.add(C.mul(t1, C.G), C.mul(tau1, P.H_EMISSION));
  const T2 = C.add(C.mul(t2, C.G), C.mul(tau2, P.H_EMISSION));
  const x = challenge('x', y, z, T1, T2, V, A, S, BigInt(n));
  if (x === 0n) throw new Error('Fiat–Shamir 挑战 x 退化为零，请重试');

  /* 6. 计算 l, r, t̂, τ_x, μ */
  const l = vadd(l0, vscale(x, l1));
  const r = vadd(r0, vscale(x, r1));
  const x2 = C.mod(x * x, C.N);
  const tHat = C.mod(t0 + x * t1 + x2 * t2, C.N);
  const tauX = C.mod(tau1 * x + tau2 * x2 + z2 * gamma, C.N);
  const mu = C.mod(alpha + rho * x, C.N);

  /* 7. 递归内积论证 IPA（Bünz et al. 2018 §3 Protocol 2） */
  const w = challenge('ipa-u', V, A, S, T1, T2, tHat, tauX, mu, BigInt(n));
  if (w === 0n) throw new Error('IPA 绑定挑战退化为零，请重试');
  const U = C.mul(w, U_BASE);

  const yInv = C.inv(y, C.N);
  let gVec = Array.from({ length: n }, (_, i) => Gi(i));
  let hVec = new Array(n);
  {
    let cur = 1n;
    for (let i = 0; i < n; i++) {
      hVec[i] = C.mul(cur, Hi(i));
      cur = C.mod(cur * yInv, C.N);
    }
  }
  let aVec = l.slice();
  let bVec = r.slice();

  const Lpts = [];
  const Rpts = [];
  let tr = C.hashHex(DOMAIN, 'ipa-init', V, A, S, T1, T2, tHat, tauX, mu, U, BigInt(n));

  while (gVec.length > 1) {
    const m = gVec.length >> 1;
    const aLeft = aVec.slice(0, m);
    const aRight = aVec.slice(m);
    const bLeft = bVec.slice(0, m);
    const bRight = bVec.slice(m);
    const gLeft = gVec.slice(0, m);
    const gRight = gVec.slice(m);
    const hLeft = hVec.slice(0, m);
    const hRight = hVec.slice(m);

    const cL = inner(aLeft, bRight);
    const cR = inner(aRight, bLeft);

    const Lj = C.add(C.add(msmPoints(aLeft, gRight), msmPoints(bRight, hLeft)), C.mul(cL, U));
    const Rj = C.add(C.add(msmPoints(aRight, gLeft), msmPoints(bLeft, hRight)), C.mul(cR, U));
    if (C.isZero(Lj) || C.isZero(Rj)) {
      throw new Error('IPA 折叠点退化为无穷远点，请重试');
    }

    Lpts.push(Lj);
    Rpts.push(Rj);

    const uj = C.hashToScalar(DOMAIN, 'ipa-round', tr, Lj, Rj);
    if (uj === 0n) throw new Error('IPA 轮挑战退化为零，请重试');
    tr = C.hashHex(tr, uj);
    const uInv = C.inv(uj, C.N);

    const aNext = new Array(m);
    const bNext = new Array(m);
    const gNext = new Array(m);
    const hNext = new Array(m);
    for (let i = 0; i < m; i++) {
      aNext[i] = C.mod(uj * aLeft[i] + uInv * aRight[i], C.N);
      bNext[i] = C.mod(uInv * bLeft[i] + uj * bRight[i], C.N);
      gNext[i] = C.add(C.mul(uInv, gLeft[i]), C.mul(uj, gRight[i]));
      hNext[i] = C.add(C.mul(uj, hLeft[i]), C.mul(uInv, hRight[i]));
    }
    aVec = aNext;
    bVec = bNext;
    gVec = gNext;
    hVec = hNext;
  }

  const aFinal = aVec[0];
  const bFinal = bVec[0];

  const proof = {
    version: VERSION,
    bits: n,
    A: C.encodePoint(A),
    S: C.encodePoint(S),
    T1: C.encodePoint(T1),
    T2: C.encodePoint(T2),
    tHat: C.HEX(tHat),
    tauX: C.HEX(tauX),
    mu: C.HEX(mu),
    L: Lpts.map((pt) => C.encodePoint(pt)),
    R: Rpts.map((pt) => C.encodePoint(pt)),
    a: C.HEX(aFinal),
    b: C.HEX(bFinal),
    digest: proofDigest(V, n, A, S, T1, T2, tHat, tauX, mu, Lpts, Rpts, aFinal, bFinal),
  };
  return proof;
}

/* ==================================================================================
 * 三、证明验证（多项式等式 + μ/向量承诺 P + 完整 IPA 折叠验签）
 * ================================================================================== */

/**
 * 验证完整 Bulletproofs v2 范围证明（仅用公开输入）。
 *
 * @param {object} proof
 * @param {object} commitPt 外部承诺 V = v·G + blind·H
 * @returns {{ok:boolean, reason:string, checks:Array, meta?:object}}
 */
function verify(proof, commitPt) {
  const checks = [];
  const push = (n, ok, d) => checks.push({ name: n, pass: !!ok, detail: d || '' });
  const fail = (reason) => ({ ok: false, reason, checks });

  try {
    if (!proof || proof.version !== VERSION) {
      return fail(`证明版本不受支持（仅接受完整 IPA 的 version: ${VERSION}，拒绝旧版无内积证明）`);
    }
    const n = Number(proof.bits);
    if (!isPowerOfTwo(n)) {
      return fail(`位宽非法：${proof.bits}（必须为 1~128 之间的 2 的幂）`);
    }
    const rounds = Math.log2(n);
    if (!Array.isArray(proof.L) || !Array.isArray(proof.R)
      || proof.L.length !== rounds || proof.R.length !== rounds) {
      return fail(`IPA 折叠轮数非法：期望 ${rounds} 轮 L/R`);
    }

    const V = commitPt && commitPt.commit ? commitPt.commit : commitPt;
    if (!V || C.isZero(V) || !C.isOnCurve(V)) {
      return fail('外部承诺 V 非法或为无穷远点');
    }

    const A = C.decodePoint(proof.A);
    const S = C.decodePoint(proof.S);
    const T1 = C.decodePoint(proof.T1);
    const T2 = C.decodePoint(proof.T2);
    if (C.isZero(A) || C.isZero(S) || C.isZero(T1) || C.isZero(T2)) {
      return fail('承诺点 A/S/T1/T2 不可为无穷远点');
    }

    const tHat = parseScalarHex(proof.tHat, 'tHat');
    const tauX = parseScalarHex(proof.tauX, 'tauX');
    const mu = parseScalarHex(proof.mu, 'mu');
    const aFinal = parseScalarHex(proof.a, 'a');
    const bFinal = parseScalarHex(proof.b, 'b');

    const Lpts = proof.L.map((h) => C.decodePoint(h));
    const Rpts = proof.R.map((h) => C.decodePoint(h));
    if (Lpts.some((pt) => C.isZero(pt)) || Rpts.some((pt) => C.isZero(pt))) {
      return fail('IPA 折叠点 L/R 不可为无穷远点');
    }

    /* 1. 摘要完整性校验（防任何字段篡改） */
    const expectDigest = proofDigest(V, n, A, S, T1, T2, tHat, tauX, mu, Lpts, Rpts, aFinal, bFinal);
    push('证明全字段摘要自洽', expectDigest === proof.digest,
      expectDigest === proof.digest ? '' : '摘要不匹配（证明体被改动）');
    if (expectDigest !== proof.digest) {
      return fail('证明摘要不匹配：证明体被篡改');
    }

    /* 2. 重算 Fiat–Shamir 挑战 y, z, x */
    const y = challenge('y', V, A, S, BigInt(n));
    const z = challenge('z', y, V, A, S, BigInt(n));
    const x = challenge('x', y, z, T1, T2, V, A, S, BigInt(n));
    if (y === 0n || z === 0n || x === 0n) {
      return fail('Fiat–Shamir 挑战异常为零');
    }

    /* 3. 核心多项式评估等式：t̂·G + τ_x·H == z²·V + δ(y,z)·G + x·T1 + x²·T2 */
    let sumY = 0n;
    { let t = 1n; for (let i = 0; i < n; i++) { sumY = C.mod(sumY + t, C.N); t = C.mod(t * y, C.N); } }
    const twoN = C.mod((1n << BigInt(n)) - 1n, C.N);
    const z2 = C.mod(z * z, C.N);
    const z3 = C.mod(z2 * z, C.N);
    const delta = C.mod(C.mod(z - z2, C.N) * sumY - z3 * twoN, C.N);

    const polyL = C.add(C.mul(tHat, C.G), C.mul(tauX, P.H_EMISSION));
    const polyR = C.add(
      C.add(C.mul(z2, V), C.mul(delta, C.G)),
      C.add(C.mul(x, T1), C.mul(C.mod(x * x, C.N), T2)),
    );
    const polyOk = C.equals(polyL, polyR);
    push('多项式评估等式 t̂·G + τ_x·H = z²V + δG + xT1 + x²T2', polyOk,
      polyOk ? '恒等式成立' : '多项式等式不成立');
    if (!polyOk) return fail('核心多项式等式不成立：证明无效或公共输入被改');

    /* 4. 构造 IPA 基准点 U 与逐轮挑战 uⱼ，O(n) 计算折叠系数 sᵢ */
    const w = challenge('ipa-u', V, A, S, T1, T2, tHat, tauX, mu, BigInt(n));
    if (w === 0n) return fail('IPA 绑定挑战异常为零');
    const U = C.mul(w, U_BASE);

    let tr = C.hashHex(DOMAIN, 'ipa-init', V, A, S, T1, T2, tHat, tauX, mu, U, BigInt(n));
    const us = new Array(rounds);
    const uInvs = new Array(rounds);
    let Pfold = C.ZERO;
    for (let j = 0; j < rounds; j++) {
      const uj = C.hashToScalar(DOMAIN, 'ipa-round', tr, Lpts[j], Rpts[j]);
      if (uj === 0n) return fail('IPA 轮挑战异常为零');
      tr = C.hashHex(tr, uj);
      const uInv = C.inv(uj, C.N);
      us[j] = uj;
      uInvs[j] = uInv;
      const u2 = C.mod(uj * uj, C.N);
      const uInv2 = C.mod(uInv * uInv, C.N);
      Pfold = C.add(Pfold, C.add(C.mul(u2, Lpts[j]), C.mul(uInv2, Rpts[j])));
    }

    /* 5. 重建向量承诺 P（严格绑定 μ）与终式校验（等价验证 ⟨l, r⟩ == t̂）
     *   P = A + x·S − z·ΣGᵢ + Σ(z·yⁱ + z²·2ⁱ)·H'ᵢ − μ·H
     *   其中 H'ᵢ = y⁻ⁱ·Hᵢ ⇒ (z·yⁱ + z²·2ⁱ)·H'ᵢ = (z + z²·2ⁱ·y⁻ⁱ)·Hᵢ
     *   IPA 展开左端：a·Σ(sᵢ·Gᵢ) + b·Σ(sᵢ⁻¹·y⁻ⁱ·Hᵢ) + (a·b)·U
     *   IPA 展开右端：P + t̂·U + Σ(uⱼ²·Lⱼ + uⱼ⁻²·Rⱼ)
     */
    const yInv = C.inv(y, C.N);
    const gScalars = new Array(n);
    const hScalars = new Array(n);
    let curYInv = 1n;
    let curTwo = 1n;
    const negZ = C.mod(-z, C.N);
    for (let i = 0; i < n; i++) {
      let si = 1n;
      let siInv = 1n;
      for (let j = 0; j < rounds; j++) {
        const bit = (i >> (rounds - 1 - j)) & 1;
        if (bit === 1) {
          si = C.mod(si * us[j], C.N);
          siInv = C.mod(siInv * uInvs[j], C.N);
        } else {
          si = C.mod(si * uInvs[j], C.N);
          siInv = C.mod(siInv * us[j], C.N);
        }
      }
      // 合并 P 中的 −z·Gᵢ 到左端 (a·sᵢ + z)·Gᵢ，避免重复标量乘
      gScalars[i] = C.mod(aFinal * si + z, C.N);
      // 合并 P 中的 (z + z²·2ⁱ·y⁻ⁱ)·Hᵢ 到左端 (b·sᵢ⁻¹·y⁻ⁱ − z − z²·2ⁱ·y⁻ⁱ)·Hᵢ
      const pH = C.mod(z + C.mod(z2 * curTwo, C.N) * curYInv, C.N);
      hScalars[i] = C.mod(C.mod(bFinal * siInv, C.N) * curYInv - pH, C.N);

      curYInv = C.mod(curYInv * yInv, C.N);
      curTwo = C.mod(curTwo * 2n, C.N);
    }

    const ipaLHS = C.add(
      C.add(msmG(gScalars, 'bp-G'), msmH(hScalars)),
      C.mul(C.mod(aFinal * bFinal, C.N), U),
    );
    const ipaRHS = C.add(
      C.add(
        C.sub(C.add(A, C.mul(x, S)), C.mul(mu, P.H_EMISSION)),
        C.mul(tHat, U),
      ),
      Pfold,
    );
    const ipaOk = C.equals(ipaLHS, ipaRHS);
    push('向量承诺 P（含 μ）与递归 IPA 内积论证成立', ipaOk,
      ipaOk ? `${rounds} 轮对数折叠验签通过（⟨l, r⟩ = t̂）` : 'IPA 内积等式不成立（伪造或篡改）');
    if (!ipaOk) {
      return fail('IPA 向量承诺与内积论证校验失败：证明可能被伪造或篡改');
    }

    return {
      ok: true,
      reason: `Bulletproofs v2 完整 IPA 范围证明有效：0 ≤ v < 2^${n}，未泄漏 v`,
      checks,
      meta: {
        version: VERSION,
        bits: n,
        ipaRounds: rounds,
        proofBytes: Buffer.byteLength(JSON.stringify(wireOnly(proof)), 'utf8'),
      },
    };
  } catch (e) {
    return fail(`验证异常：${e.message}`);
  }
}

function wireOnly(proof) {
  if (!proof || typeof proof !== 'object') return proof;
  const out = {};
  for (const k of Object.keys(proof)) {
    if (k.startsWith('__')) continue;
    const v = proof[k];
    if (typeof v === 'bigint') out[k] = v.toString();
    else if (Array.isArray(v)) out[k] = v.map((x) => (typeof x === 'bigint' ? x.toString() : x));
    else out[k] = v;
  }
  return out;
}

/** 构造仅供阴性测试使用的伪造证明：满足多项式等式但无合法 (l, r) 与 IPA */
function _forgePolyOnlyProof(V, bits = 16) {
  const n = bits;
  const A = C.mul(C.randomScalar(), C.G);
  const S = C.mul(C.randomScalar(), C.G);
  const y = challenge('y', V, A, S, BigInt(n));
  const z = challenge('z', y, V, A, S, BigInt(n));
  const tau1 = C.randomScalar();
  const tau2 = C.randomScalar();
  const T1 = C.mul(tau1, P.H_EMISSION);
  const T2 = C.mul(tau2, P.H_EMISSION);
  const x = challenge('x', y, z, T1, T2, V, A, S, BigInt(n));
  let sumY = 0n;
  { let t = 1n; for (let i = 0; i < n; i++) { sumY = C.mod(sumY + t, C.N); t = C.mod(t * y, C.N); } }
  const twoN = C.mod((1n << BigInt(n)) - 1n, C.N);
  const z2 = C.mod(z * z, C.N);
  const z3 = C.mod(z2 * z, C.N);
  const delta = C.mod(C.mod(z - z2, C.N) * sumY - z3 * twoN, C.N);
  // 攻击者故意把 tHat = delta，tauX = z²·fakeBlind + ... 令多项式等式恒真
  const fakeBlind = C.randomScalar();
  const tHat = delta;
  const tauX = C.mod(z2 * fakeBlind + tau1 * x + tau2 * C.mod(x * x, C.N), C.N);
  const mu = C.randomScalar();
  const rounds = Math.log2(n);
  const Lpts = Array.from({ length: rounds }, () => C.mul(C.randomScalar(), C.G));
  const Rpts = Array.from({ length: rounds }, () => C.mul(C.randomScalar(), C.G));
  const aFinal = C.randomScalar();
  const bFinal = C.randomScalar();
  return {
    version: VERSION,
    bits: n,
    A: C.encodePoint(A),
    S: C.encodePoint(S),
    T1: C.encodePoint(T1),
    T2: C.encodePoint(T2),
    tHat: C.HEX(tHat),
    tauX: C.HEX(tauX),
    mu: C.HEX(mu),
    L: Lpts.map((pt) => C.encodePoint(pt)),
    R: Rpts.map((pt) => C.encodePoint(pt)),
    a: C.HEX(aFinal),
    b: C.HEX(bFinal),
    digest: proofDigest(V, n, A, S, T1, T2, tHat, tauX, mu, Lpts, Rpts, aFinal, bFinal),
  };
}

/* ==================================================================================
 * 四、自检
 * ================================================================================== */

function selfTest() {
  const items = [];
  const push = (name, pass, detail) => items.push({ name, pass: !!pass, detail });

  /* 1. v=0 */
  try {
    const bl = C.randomScalar();
    const cm = P.commit(0n, bl);
    const pf = prove(0n, bl, cm, { bits: 16 });
    const v = verify(pf, cm);
    push('v=0 的完整 IPA 证明通过', v.ok, v.reason);
  } catch (e) { push('v=0 的完整 IPA 证明通过', false, e.message); }

  /* 2. v=2^n - 1 */
  try {
    const bl = C.randomScalar();
    const vmax = (1n << 16n) - 1n;
    const cm = P.commit(vmax, bl);
    const pf = prove(vmax, bl, cm, { bits: 16 });
    const v = verify(pf, cm);
    push('v = 2^n−1 的完整 IPA 证明通过', v.ok, `v=${vmax}`);
  } catch (e) { push('v = 2^n−1 的完整 IPA 证明通过', false, e.message); }

  /* 3. 中等值 32 位 */
  try {
    const bl = C.randomScalar();
    const val = 8695375n;
    const cm = P.commit(val, bl);
    const pf = prove(val, bl, cm, { bits: 32 });
    const v = verify(pf, cm);
    push('典型排放量（8,695,375 t）32 位 IPA 证明通过', v.ok, `rounds=${v.meta && v.meta.ipaRounds}`);
  } catch (e) { push('典型排放量 32 位 IPA 证明通过', false, e.message); }

  /* 4. 阴性对照：错误承诺 */
  try {
    const bl1 = C.randomScalar();
    const bl2 = C.randomScalar();
    const cm1 = P.commit(1000n, bl1);
    const cm2 = P.commit(2000n, bl2);
    const pf = prove(1000n, bl1, cm1, { bits: 16 });
    const v = verify(pf, cm2);
    push('⭐ 证明挂到错误承诺上必须失败', v.ok === false, v.reason);
  } catch (e) { push('⭐ 证明挂到错误承诺上必须失败', false, e.message); }

  /* 5. 阴性对照：篡改 t̂ */
  try {
    const bl = C.randomScalar();
    const cm = P.commit(5000n, bl);
    const pf = prove(5000n, bl, cm, { bits: 16 });
    const tampered = { ...pf, tHat: C.HEX(C.mod(BigInt('0x' + pf.tHat) + 1n, C.N)) };
    push('⭐ 篡改 t̂ 必须失败', verify(tampered, cm).ok === false, '拒绝篡改');
  } catch (e) { push('⭐ 篡改 t̂ 必须失败', false, e.message); }

  /* 6. 阴性对照：篡改 μ / L[0] / R[0] / a / b 全部拒绝 */
  try {
    const bl = C.randomScalar();
    const cm = P.commit(1234n, bl);
    const pf = prove(1234n, bl, cm, { bits: 16 });
    const cases = [
      { ...pf, mu: C.HEX(C.mod(BigInt('0x' + pf.mu) + 1n, C.N)) },
      { ...pf, L: [C.encodePoint(C.mul(C.randomScalar(), C.G)), ...pf.L.slice(1)] },
      { ...pf, R: [C.encodePoint(C.mul(C.randomScalar(), C.G)), ...pf.R.slice(1)] },
      { ...pf, a: C.HEX(C.mod(BigInt('0x' + pf.a) + 1n, C.N)) },
      { ...pf, b: C.HEX(C.mod(BigInt('0x' + pf.b) + 1n, C.N)) },
    ];
    // 连摘要也同步重算，确保不是只靠 digest 挡住，而是真正由 IPA 数学等式拦下！
    const redigested = cases.map((t) => {
      const V = cm.commit;
      const A = C.decodePoint(t.A);
      const S = C.decodePoint(t.S);
      const T1 = C.decodePoint(t.T1);
      const T2 = C.decodePoint(t.T2);
      const Lpts = t.L.map((h) => C.decodePoint(h));
      const Rpts = t.R.map((h) => C.decodePoint(h));
      return {
        ...t,
        digest: proofDigest(V, t.bits, A, S, T1, T2,
          BigInt('0x' + t.tHat), BigInt('0x' + t.tauX), BigInt('0x' + t.mu),
          Lpts, Rpts, BigInt('0x' + t.a), BigInt('0x' + t.b)),
      };
    });
    const allRejected = redigested.every((c) => verify(c, cm).ok === false);
    push('⭐ 篡改 mu/L[0]/R[0]/a/b（即使重算摘要）100% 被 IPA 拒绝', allRejected,
      allRejected ? '5 类数学级篡改全部被核心方程拒收' : '存在漏检（严重缺陷）');
  } catch (e) { push('⭐ 篡改 mu/L[0]/R[0]/a/b 必须失败', false, e.message); }

  /* 7. 阴性对照：拒绝旧版 version: 1 */
  try {
    const bl = C.randomScalar();
    const cm = P.commit(100n, bl);
    const pf = prove(100n, bl, cm, { bits: 16 });
    const v1 = { ...pf, version: 1 };
    push('⭐ 严格拒绝旧版 version: 1 证明', verify(v1, cm).ok === false, '防止降级绕过 IPA');
  } catch (e) { push('⭐ 严格拒绝旧版 version: 1 证明', false, e.message); }

  /* 8. 超范围与负数在 prove 阶段被拒绝 */
  try {
    const bl = C.randomScalar();
    const cm = P.commit(70000n, bl);
    let negRej = false;
    let overRej = false;
    try { prove(-1n, bl, cm, { bits: 16 }); } catch (e) { negRej = true; }
    try { prove(70000n, bl, cm, { bits: 16 }); } catch (e) { overRej = true; }
    push('负数与超范围值在生成阶段被拒', negRej && overRej, `neg=${negRej}, over=${overRej}`);
  } catch (e) { push('负数与超范围值在生成阶段被拒', false, e.message); }

  /* 9. 阴性对照：负数/超范围伪造证明（满足多项式等式但无合法 IPA）被 100% 拒绝 */
  try {
    const negBlind = C.randomScalar();
    const negCommit = P.commit(C.mod(-1n, C.N), negBlind);
    const forgedNeg = _forgePolyOnlyProof(negCommit.commit, 16);
    const overBlind = C.randomScalar();
    const overCommit = P.commit(1n << 20n, overBlind);
    const forgedOver = _forgePolyOnlyProof(overCommit.commit, 16);
    const rNeg = verify(forgedNeg, negCommit);
    const rOver = verify(forgedOver, overCommit);
    push('⭐ 伪造负数/越界证明（即便强凑多项式等式）被 IPA 拒绝',
      rNeg.ok === false && rOver.ok === false, `neg=${rNeg.ok}, over=${rOver.ok}`);
  } catch (e) { push('⭐ 伪造负数/越界证明被 IPA 拒绝', false, e.message); }

  /* 10. bits=1 边界 */
  try {
    const bl = C.randomScalar();
    const cm1 = P.commit(1n, bl);
    const pf1 = prove(1n, bl, cm1, { bits: 1 });
    const ok1 = verify(pf1, cm1).ok;
    const bl2 = C.randomScalar();
    const cm2 = P.commit(2n, bl2);
    let rejected = false;
    try { prove(2n, bl2, cm2, { bits: 1 }); } catch (e) { rejected = true; }
    push('bits=1 边界：证 1 通过 / 证 2 被拒', ok1 && rejected, `ok1=${ok1}, rejected=${rejected}`);
  } catch (e) { push('bits=1 边界', false, e.message); }

  /* 11. 验证确定性 */
  try {
    const bl = C.randomScalar();
    const cm = P.commit(777n, bl);
    const pf = prove(777n, bl, cm, { bits: 16 });
    const r1 = verify(pf, cm).ok;
    const r2 = verify(pf, cm).ok;
    push('验证确定性', r1 === true && r2 === true, '');
  } catch (e) { push('验证确定性', false, e.message); }

  /* 12. 零知识性（不泄漏明文值与盲化因子） */
  try {
    const bl = C.randomScalar();
    const secret = 4242424n;
    const cm = P.commit(secret, bl);
    const pf = prove(secret, bl, cm, { bits: 32 });
    const wire = JSON.stringify(wireOnly(pf));
    const leaked = wire.includes(secret.toString()) || wire.includes(bl.toString());
    push('⭐ 证明体不泄漏明文值与盲化因子', !leaked, '');
  } catch (e) { push('⭐ 证明体不泄漏明文值与盲化因子', false, e.message); }

  /* 13. 64 位性能与证明大小 */
  try {
    const bl = C.randomScalar();
    const cm = P.commit(8695375n, bl);
    const t0 = Date.now();
    const pf = prove(8695375n, bl, cm, { bits: 64 });
    const tProve = Date.now() - t0;
    const t1 = Date.now();
    const vr = verify(pf, cm);
    const tVerify = Date.now() - t1;
    const bytes = Buffer.byteLength(JSON.stringify(wireOnly(pf)), 'utf8');
    push('64 位 IPA 证明验证通过且 < 3 秒', vr.ok && tVerify < 3000, `${tVerify} ms`);
    push('64 位 IPA 证明生成 < 8 秒', tProve < 8000, `${tProve} ms`);
    push('64 位 IPA 证明大小 < 4 KB（6 轮对数折叠）', bytes < 4096, `${bytes} 字节`);
  } catch (e) { push('64 位性能与大小', false, e.message); }

  const passed = items.filter((i) => i.pass).length;
  return { total: items.length, passed, failed: items.length - passed, items };
}

module.exports = {
  DEFAULT_BITS, VERSION, DOMAIN, U_BASE,
  pow2, inner, hadamard, vadd, vsub, vscale,
  prove, verify, wireOnly,
  _forgePolyOnlyProof,
  selfTest,
};
