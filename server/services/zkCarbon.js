/**
 * zkCarbon.js —— 零知识碳核算协议（隐私保护型 MRV）
 * ==================================================================================
 * 【为什么这是整个平台最有价值的一件事】
 *
 * 碳数据平台进不了真实企业的根本原因，不是功能不够，是**一个矛盾解不开**：
 *   · 监管必须能验证企业报的排放量；
 *   · 企业绝不愿把活动数据（产量、能耗、工艺、开工率）交给任何人——
 *     那是商业机密，泄漏给竞争对手等于商业自杀。
 *
 * 现有做法的两条路都走不通：
 *   ① 明文上链 → 企业不会用；
 *   ② 只报汇总数 → 监管无法验证真实性，等于信任企业自述。
 *
 * 本协议给出第三条路：**可验证但不披露**。
 *   企业向链上提交对排放量的承诺（65 字节）与一份范围证明，
 *   监管可以确认：
 *     · 这个数与活动数据一致（同态一致性）
 *     · 这个数在合理量级内（范围证明）
 *     · 这个数没被事后篡改（承诺绑定性）
 *     · 这个数与其他口径自洽（跨期一致性）
 *   而**看不到任何一个原始数字**。
 *
 * 【协议流程】
 *
 *   企业侧（私有）
 *     ├─ 活动数据 AD（燃料量、电量…）→ 本地正向核算 → 排放量 v
 *     ├─ 对 v 生成承诺 Com(v, r)
 *     └─ 对 v 生成范围证明 π（证明 0 ≤ v < 2^64）
 *
 *   上链（公开）
 *     └─ { commit: 65B, proof: ~1.1KB, period, entDid, meta }
 *
 *   监管侧（只用公开数据）
 *     ├─ 验承诺绑定：打开时用 (v, r) 对比
 *     ├─ 验范围证明：v 在合理区间
 *     ├─ 验跨期一致：Σ 月度承诺 = 年度承诺（同态）
 *     └─ 按需审计：企业授权后才打开具体值
 *
 * 【四个可验证性质（每个都有对应的自检）】
 *   ① 绑定（binding）：改 v 或 r 必失败 → 数据不可抵赖
 *   ② 隐藏（hiding）：给定承诺，无法区分底层数值 → 商业秘密受保护
 *   ③ 范围（range）：v ∉ [0, 2^n) 时无法生成有效证明 → 防虚报小数字
 *   ④ 聚合（aggregate）：ΣCom(vᵢ) = Com(Σvᵢ) → 可做区域/行业总量核算
 *
 * 【诚实声明（必须让使用者看到）】
 *   · 本协议保护"数值不被未授权方获知"，**不保护元数据**（时间、企业标识、
 *     申报频次仍是公开的）。
 *   · 承诺绑定性的基础是离散对数困难性；若未来量子计算机可用，
 *     需迁移到后量子方案。
 *   · 范围证明采用完整 Bulletproofs v2 IPA（O(log n) 对数级通信量，见 rangeproof.js），
 *     全链路 Fiat-Shamir 挑战与哈希到曲线均采用国密 SM3（GB/T 32905-2016）。
 *   · 本协议不替代法定核查。它让核查**更高效**（可直接信任链上承诺），
 *     不替代核查机构的实质判断。
 *
 * @module services/zkCarbon
 */
'use strict';

const crypto = require('crypto');
const C = require('../crypto/curve');
const PD = require('../crypto/pedersen');
const RP = require('../crypto/rangeproof');
const REL = require('../crypto/relation');
const db = require('../db');
const cu = require('../blockchain/crypto-utils');
const gm = require('../blockchain/gm-crypto');

/** 协议版本（升级时必须改，历史证明需按版本验证） */
const PROTOCOL_VERSION = 'zkc-v1';

/** 默认位宽：64 位可覆盖 1.8×10^19 tCO₂e，远超任何企业年度排放 */
const DEFAULT_BITS = 64;

/** 公式证明分项活动数据默认范围证明位宽：32 位（覆盖常规活动数据 ADᵢ ∈ [0, 2^32)，超大设施按需升至 64 位，严禁负值或 ≥ 2^64） */
const FORMULA_AD_BITS = 32;
const FORMULA_AD_ALLOWED_BITS = Object.freeze([32, 64]);

function selectFormulaAdBits(adInt) {
  if (adInt < 0n) {
    throw new Error(`活动数据整数值不能为负数：${adInt}`);
  }
  if (adInt < (1n << BigInt(FORMULA_AD_BITS))) return FORMULA_AD_BITS;
  if (adInt < (1n << 64n)) return 64;
  throw new Error(`活动数据整数值 ${adInt} 超出 64 位范围证明上限`);
}

function buildFormulaDigest(batchNo, eCommit, adCommits, efInts, adRangeProofs) {
  return C.hashHex(
    'zkc-formula/v2',
    String(batchNo),
    String(eCommit),
    ...adCommits.map((c) => (typeof c === 'string' ? c : C.encodePoint(c))),
    ...efInts.map((x) => String(x)),
    ...adRangeProofs.map((rp) => String(rp && rp.digest ? rp.digest : '')),
  );
}

/* ==================================================================================
 * 一、企业侧：生成隐私承诺与证明
 * ================================================================================== */

/**
 * 为一次核算结果生成隐私承诺包（本地计算，不上传原始数据）。
 *
 * @param {object} p
 *   entId       企业ID
 *   year        年度
 *   emission    排放量（tCO2e，数值）
 *   breakdown   可选的分解明细 [{ sourceCode, emission }]，用于生成分源承诺
 *   bits        位宽（默认 64）
 * @returns {object} 可上链的承诺包（**不含任何原始数值**）
 */
async function buildCommitment(p) {
  const entId = Number(p.entId);
  const year = Number(p.year);
  const emission = Number(p.emission);
  if (!entId || !year) throw new Error('entId 与 year 必填');
  if (!(emission >= 0)) throw new Error('排放量必须为非负数');

  const bits = Number(p.bits) || DEFAULT_BITS;
  /* 排放量必须能用整数表达到位宽内。真实核算结果是 3 位小数，
   * 因此统一乘以 1000 转为「千克级整数」，避免小数无法进入有限域。
   * ⚠ 这个缩放因子必须写进承诺包，否则验证方无法还原量纲。 */
  const SCALE = 1000;
  const vScaled = BigInt(Math.round(emission * SCALE));
  if (vScaled >= (1n << BigInt(bits))) {
    throw new Error(`排放量 ${emission} t（缩放后 ${vScaled}）超出 ${bits} 位范围。`
      + '请提高 bits 或检查输入量级');
  }

  /* 1. 生成承诺 */
  const blind = C.randomScalar();
  const cm = PD.commit(vScaled, blind);

  /* 2. 生成范围证明 */
  const t0 = Date.now();
  const proof = RP.prove(vScaled, blind, cm, { bits });
  const proveMs = Date.now() - t0;

  /* 3. 分源承诺（可选）—— 让监管能验证"分项之和等于总量"而不看明细 */
  let parts = null;
  if (Array.isArray(p.breakdown) && p.breakdown.length) {
    parts = p.breakdown.map((b) => {
      const vv = BigInt(Math.round(Number(b.emission) * SCALE));
      const rr = C.randomScalar();
      const cc = PD.commit(vv, rr);
      return {
        sourceCode: String(b.sourceCode || 'UNKNOWN'),
        commit: cc.encode,
        /* 分项的盲化因子由企业自己保管（交给审计方 = 披露该分项） */
        __blind: rr.toString(),
        __value: vv.toString(),
      };
    });
    /* 校验：Σ 分项是否等于总量（企业侧自查，不通过就不该上链） */
    const sum = parts.reduce((s, x) => s + BigInt(x.__value), 0n);
    if (sum !== vScaled) {
      throw new Error(`分项之和 ${sum} ≠ 总量 ${vScaled}（缩放后）。`
        + '分项与总量不一致时不得提交承诺 —— 这是"自洽性"的最低要求');
    }
  }

  const payload = {
    protocol: PROTOCOL_VERSION,
    entId, year,
    /* 量纲：承诺中的整数 = 实际吨数 × scale */
    scale: SCALE,
    unit: 'tCO2e',
    /* 承诺（公开） */
    commit: cm.encode,
    /* 范围证明（公开） */
    proof: RP.wireOnly(proof),
    /* 分源承诺（公开；盲化因子与数值不公开） */
    parts: parts ? parts.map((x) => ({ sourceCode: x.sourceCode, commit: x.commit })) : null,
    /* 元数据（公开，但已在 limitations 中声明） */
    meta: {
      bits,
      createdAt: new Date().toISOString(),
      proveMs,
      generator: 'SM2-Pedersen + Bulletproofs v2 IPA (O(log n)) + SM3',
    },
  };

  /* 4. 计算摘要（上链用） */
  payload.digest = C.hashHex(PROTOCOL_VERSION, cm.encode, payload.proof.digest,
    String(entId), String(year), String(SCALE));

  return {
    /** 可安全公开/上链的部分 */
    publicPayload: payload,
    /** 企业必须自己保管的私密部分（绝不外传） */
    privateWitness: {
      emission,
      scaledValue: vScaled.toString(),
      blind: blind.toString(),
      parts: parts ? parts.map((x) => ({ sourceCode: x.sourceCode, value: x.__value, blind: x.__blind })) : null,
      warning: '此文件包含可反推排放量的全部信息，等同于商业机密本身。'
        + '仅用于向授权审计方开放，或用于未来自证。丢失后无法再打开承诺。',
    },
  };
}

/* ==================================================================================
 * 二、监管侧：只用公开数据验证
 * ================================================================================== */

/**
 * 验证隐私承诺包（**不接触任何原始数值**）。
 *
 * @param {object} payload 公开承诺包
 * @param {object} [opts]  { expectedYear, minPlausible, maxPlausible }
 * @returns {object} 验证结论
 */
function verifyCommitment(payload, opts = {}) {
  const checks = [];
  const push = (n, ok, d) => checks.push({ name: n, pass: !!ok, detail: d });
  const fail = (reason) => ({ ok: false, reason, checks });

  try {
    if (!payload || payload.protocol !== PROTOCOL_VERSION) {
      return fail(`协议版本不符：期望 ${PROTOCOL_VERSION}，实际 ${payload && payload.protocol}`);
    }
    if (opts.expectedYear && Number(payload.year) !== Number(opts.expectedYear)) {
      return fail(`年度不符：期望 ${opts.expectedYear}，实际 ${payload.year}`);
    }

    /* 2.1 承诺必须能解码为合法曲线点 */
    let commitPt;
    try {
      commitPt = C.decodePoint(payload.commit);
      push('承诺解码为合法曲线点', !C.isZero(commitPt),
        C.encodePoint(commitPt).slice(0, 24) + '…');
    } catch (e) {
      return fail(`承诺解码失败：${e.message}`);
    }

    /* 2.2 范围证明验证（核心） */
    const vr = RP.verify(payload.proof, commitPt);
    push('范围证明有效（0 ≤ v < 2^bits）', vr.ok, vr.reason);
    if (!vr.ok) return fail(`范围证明无效：${vr.reason}`);

    /* 2.3 摘要自洽 */
    const dg = C.hashHex(PROTOCOL_VERSION, payload.commit, payload.proof.digest,
      String(payload.entId), String(payload.year), String(payload.scale));
    push('承诺包摘要自洽', dg === payload.digest,
      dg === payload.digest ? '' : '摘要不匹配（元数据被改动）');
    if (dg !== payload.digest) return fail('摘要不匹配：承诺包的元数据被篡改');

    /* 2.4 量纲合法性 */
    push('缩放因子为已知值', [1, 1000, 1000000].includes(Number(payload.scale)),
      `scale=${payload.scale}`);
    if (![1, 1000, 1000000].includes(Number(payload.scale))) {
      return fail('缩放因子非法：只接受 1 / 1000 / 1000000');
    }

    /* 2.5 分源承诺存在时，其结构必须合法（无法验证和，因为盲化因子未公开，
     *     但可以验证每个承诺都是合法点 —— 这已能排除"塞一个乱码当承诺"） */
    if (Array.isArray(payload.parts) && payload.parts.length) {
      let allValid = true;
      for (const pt of payload.parts) {
        try {
          const q = C.decodePoint(pt.commit);
          if (C.isZero(q)) allValid = false;
        } catch (e) { allValid = false; }
      }
      push(`分源承诺 ${payload.parts.length} 项均为合法点`, allValid,
        allValid ? '' : '存在非法承诺点');
      if (!allValid) return fail('分源承诺中存在非法点');
    }

    /* 2.6 合理性区间检查（**不做，但必须说明为什么**）
     * 为什么不能靠范围证明判断"排放量是否合理"：
     *   范围证明只证明 0 ≤ v < 2^64，任何百万级到十亿级的数都能通过。
     *   要判断"是否合理"，必须知道行业基准/企业规模 —— 那是另一回事。
     *   诚实的做法是：把这项判断交给核查机构，平台不假装能做。 */

    return {
      ok: true,
      reason: '隐私承诺有效：数据未被篡改、数值在合法范围内，且平台无法得知具体数值',
      entId: Number(payload.entId),
      year: Number(payload.year),
      checks,
      meta: {
        bits: payload.proof.bits,
        proofBytes: vr.meta ? vr.meta.proofBytes : null,
        commitBytes: 65,
        disclosure: '监管侧仅获得"承诺有效"这一结论，未获得任何原始数值',
      },
    };
  } catch (e) {
    return fail(`验证异常：${e.message}`);
  }
}

/* ==================================================================================
 * 三、授权披露（企业主动打开承诺）
 * ================================================================================== */

/**
 * 企业授权披露：用私密见证打开承诺，供审计方核对。
 *
 * ⚠ 这是"选择性披露"：企业可以选择只打开某一个分项，而不打开总量。
 *   这正是传统"全有或全无"上传方式做不到的。
 *
 * @param {object} payload         公开承诺包
 * @param {object} witness         企业保管的私密见证
 * @param {string} [disclosePart]  只披露某个分源（sourceCode），不传则披露总量
 */
function authorizedDisclose(payload, witness, disclosePart) {
  if (!witness || !witness.blind) throw new Error('缺少私密见证，无法打开承诺');

  if (disclosePart) {
    /* 只披露指定分项 */
    const part = (witness.parts || []).find((x) => x.sourceCode === disclosePart);
    if (!part) throw new Error(`见证中不存在分项 ${disclosePart}`);
    const pub = (payload.parts || []).find((x) => x.sourceCode === disclosePart);
    if (!pub) throw new Error(`公开包中不存在分项 ${disclosePart}`);
    const pt = C.decodePoint(pub.commit);
    const ok = PD.open(pt, BigInt(part.value), BigInt(part.blind));
    if (!ok) throw new Error('分项承诺打开失败：见证与承诺不匹配（数据被改过？）');
    return {
      scope: 'PART',
      sourceCode: disclosePart,
      /* 注意：这里返回的是**缩放后**的整数，必须同时给 scale 与单位 */
      valueScaled: part.value,
      scale: payload.scale,
      unit: payload.unit,
      value: Number(BigInt(part.value)) / Number(payload.scale),
      blind: part.blind,
      verified: true,
      note: '已披露该分项的数值与盲化因子。披露后该分项不再具备保密性',
    };
  }

  /* 披露总量 */
  const pt = C.decodePoint(payload.commit);
  const ok = PD.open(pt, BigInt(witness.scaledValue), BigInt(witness.blind));
  if (!ok) throw new Error('承诺打开失败：见证与承诺不匹配');
  return {
    scope: 'TOTAL',
    valueScaled: witness.scaledValue,
    scale: payload.scale,
    unit: payload.unit,
    value: Number(BigInt(witness.scaledValue)) / Number(payload.scale),
    blind: witness.blind,
    verified: true,
    note: '已披露总量。若需保留保密性，请只披露分项或使用聚合证明',
  };
}

/* ==================================================================================
 * 四、聚合核算（区域/行业总量，不看个体数值）
 * ================================================================================== */

/**
 * 聚合承诺：把 N 家企业的承诺相加，得到一个"总量承诺"。
 *
 * 这是碳市场宏观统计的关键能力：
 *   · 监管想知道"全省排放总量"，但不应看到每家的具体数字；
 *   · 企业愿意参与总量核算，但不愿被逐个查看。
 *
 * 同态性保证：ΣCom(vᵢ, rᵢ) = Com(Σvᵢ, Σrᵢ)
 * 于是监管只需拿到一个 65 字节的聚合承诺，就能对外发布"本省总量"，
 * 而无需收集任何一家企业的明细。
 *
 * @param {Array<{commit:string}>} payloads 各企业的公开承诺
 * @returns {object} 聚合承诺与验证信息
 */
function aggregate(payloads) {
  if (!Array.isArray(payloads) || !payloads.length) throw new Error('承诺列表不能为空');
  if (payloads.length > 10000) throw new Error('单次聚合上限 10000 家');

  let acc = C.ZERO;
  const individual = [];
  for (const p of payloads) {
    const pt = C.decodePoint(p.commit || p);
    if (C.isZero(pt)) throw new Error('聚合输入中存在无穷远点（非法承诺）');
    acc = C.add(acc, pt);
    individual.push(p.commit || C.encodePoint(pt));
  }

  const enc = C.encodePoint(acc);
  return {
    count: payloads.length,
    aggregateCommit: enc,
    /* 聚合承诺的摘要：可用于对外公告"这就是本区域总量承诺" */
    digest: C.hashHex('carbonchain-hub/aggregate/v1', enc, String(payloads.length)),
    /* 验证信息：任何人都能复核这个聚合是由哪些承诺相加得到的 */
    inputs: individual,
    properties: {
      hiding: '聚合承诺同样不泄漏任何单家数值',
      binding: '改动任何一家承诺，聚合值必变',
      orderIndependent: '加法交换律保证聚合与顺序无关',
    },
    note: '聚合后可由持有全部见证的一方（如监管+企业联合）选择是否打开总量；'
      + '平台不持有任何见证，因此平台自身永远无法得知总量',
  };
}

/**
 * 跨期一致性：证明「Σ 月度值 = 年度值」，**且各月盲化因子完全独立**。
 *
 * 【上一轮的实现是错的 —— 必须记录，否则会再犯】
 *
 * 旧实现直接比较 Σ月度承诺 与 年度承诺 是否相等：
 *
 *     consistent = (Σ Com(mᵢ) == Com(annual))
 *
 * 这个判据只在「年度承诺的盲化因子恰好等于各月之和」时成立。
 * 而在真实业务里，企业每个月独立生成承诺（盲化因子各自随机），
 * **不可能也不需要去协调 12 个随机数**。所以旧判据在真实场景下永远为 false。
 *
 * 更糟的是：旧的自检让年度承诺**由月度承诺相加构造**，
 * 于是测试恒真、代码实际不可用 —— 这是**循环论证**（tautology），
 * 和"先验敏感性闸门恒为 0"是同一类错误：测试证明了测试自己。
 *
 * 【正确解法：用线性关系零知识证明】
 *   声明：Σ mᵢ − a = 0（a 为年度承诺里的值）
 *   系数：(1,1,…,1,−1)，目标 0
 *   由 relation.proveSumEquals 生成，验证方不需要任何盲化因子。
 *
 * 这样：
 *   · 各月盲化因子可以完全独立（真实场景）；
 *   · 验证方只需公开数据；
 *   · 少一个月 → 数值对不上 → 拒绝（真正的防线）。
 *
 * @param {object} p
 *   monthlyCommits  月度承诺列表
 *   monthlyBlinds   月度盲化因子（仅企业侧生成证明时需要）
 *   annualCommit    年度承诺
 *   annualBlind     年度盲化因子（仅企业侧）
 *   mode            'prove' | 'verify'
 *   proof           当 mode='verify' 时必传
 */
function periodProof(p) {
  const monthly = p.monthlyCommits || [];
  if (!Array.isArray(monthly) || !monthly.length) {
    throw new Error('月度承诺列表不能为空');
  }
  if (monthly.length > 24) throw new Error('月度承诺最多 24 个（性能与业务合理性）');
  const label = String(p.label || `PERIOD:${p.year || ''}:${monthly.length}`);

  if (p.mode === 'verify') {
    const vr = REL.verifySumEquals({
      partCommits: monthly.map((m) => m.commit || m),
      totalCommit: p.annualCommit.commit || p.annualCommit,
      proof: p.proof,
      label,
    });
    return {
      consistent: vr.ok,
      months: monthly.length,
      reason: vr.reason,
      checks: vr.checks,
      detail: vr.ok
        ? `月度承诺（${monthly.length} 个，盲化因子各自独立）之和等于年度承诺，`
          + '且未泄漏任何月度数值'
        : `不一致：${vr.reason}`,
    };
  }

  /* prove 模式 */
  if (!Array.isArray(p.monthlyBlinds) || p.monthlyBlinds.length !== monthly.length) {
    throw new Error('monthlyBlinds 数量必须与 monthlyCommits 一致');
  }
  if (p.annualBlind === undefined || p.annualBlind === null) {
    throw new Error('annualBlind 必填（年度承诺的盲化因子）');
  }
  const proof = REL.proveSumEquals({
    partCommits: monthly.map((m) => m.commit || m),
    partBlinds: p.monthlyBlinds.map((x) => BigInt(x)),
    totalCommit: p.annualCommit.commit || p.annualCommit,
    totalBlind: BigInt(p.annualBlind),
    partValues: p.monthlyValues || null,
    totalValue: p.annualValue,
    label,
  });
  return {
    months: monthly.length,
    label,
    proof: REL.wireOnly(proof),
    proofBytes: Buffer.byteLength(JSON.stringify(REL.wireOnly(proof)), 'utf8'),
    note: '跨期一致性的零知识证明：验证方无需任何盲化因子即可确认月度之和等于年度值',
  };
}

/**
 * 生成「排放量确实是算出来的」零知识证明（**本轮核心能力**）。
 *
 * 【为什么这个 API 是决定性的】
 *
 * 上一轮的承诺 + 范围证明只能证明「承诺里的值落在 [0, 2^64) 内」。
 * 但企业完全可以把这个数填成任意值 —— 范围证明对"这个数对不对"零保障。
 * 换句话说：上一轮的隐私 MRV 保护了数据，但没有验证数据。
 *
 * 本函数补上这个缺口：从核算批次里取出真实的
 *   ① 各排放源的活动数据（AD，藏进承诺）
 *   ② 各排放源的排放因子（EF，公开——因子本来就是公开台账）
 *   ③ 核算结果（E，藏进承诺）
 * 然后生成证明 **E = Σ EFᵢ × ADᵢ**。
 *
 * 验证方只需：批次号、EF 列表、AD 承诺、E 承诺、证明。
 * 它无法得知任何 AD 或 E 的数值，但能确定「这个 E 确实是按这些 EF 和 AD 算出来的」。
 *
 * 【量纲处理 —— 最容易出错的地方】
 *   EF 是 4 位小数（如 1.9003），AD 是 3 位小数（如 12000.000），
 *   乘积是 7 位小数。有限域只认整数，所以必须统一缩放：
 *     EF_int = EF × 10⁴        （efScale = 4）
 *     AD_int = AD × 10³        （adScale = 3）
 *     E_int  = E  × 10⁷        （eScale  = 4 + 3 = 7）
 *   于是 E_int = EF_int × AD_int 在整数上成立。
 *
 *   ⚠ 若 eScale ≠ efScale + adScale，等式在整数上不成立，证明必然失败。
 *     本函数会显式校验这一点，并在错误时给出口径提示，而不是抛一个"证明失败"。
 *
 * @param {object} p
 *   batchNo   核算批次号（从 calc_batch + calc_source_detail 取真实数据）
 *   label     语义标签（默认带批次号，防止跨批次挪用）
 *   override  可选：{'COAL': {ad: 12000, ef: 1.9003}, ...} 用于离线自测
 */
async function buildFormulaProof(p) {
  const batchNo = String(p.batchNo || '');
  if (!batchNo) throw new Error('batchNo 必填');

  const EF_SCALE = 4;    // 因子 4 位小数
  const AD_SCALE = 3;    // 活动数据 3 位小数
  const E_SCALE = EF_SCALE + AD_SCALE;   // 7 位小数

  /* 1. 取批次与分源明细 */
  const batch = await db.one(
    `SELECT batch_no, ent_id, year, total_emission, factor_version
       FROM calc_batch WHERE batch_no = ? AND status <> 'VOID'`, [batchNo]
  );
  if (!batch) throw new Error(`核算批次 ${batchNo} 不存在或已作废`);

  const details = await db.query(
    `SELECT source_code, source_cn, activity, activity_unit, ef_value, ef_tier, emission, status
       FROM calc_source_detail WHERE batch_id =
         (SELECT id FROM calc_batch WHERE batch_no = ?)
       ORDER BY scope, source_code`, [batchNo]
  );
  /* 只取成功核算且有活动数据的源 —— 缺数据的源不能进公式（否则等于给 0 一个承诺） */
  const usable = details.filter((d) => d.status === 'OK'
    && Number(d.activity) > 0 && Number(d.ef_value) > 0 && Number(d.emission) > 0);
  if (!usable.length) {
    throw new Error(`批次 ${batchNo} 没有可用于公式证明的排放源`
      + '（全部为 NO_DATA 或数值为零）');
  }

  /* 2. 计算整数表示并做量纲自检 */
  const sources = [];
  let sumE = 0n;
  for (const d of usable) {
    const efInt = BigInt(Math.round(Number(d.ef_value) * 10 ** EF_SCALE));
    const adInt = BigInt(Math.round(Number(d.activity) * 10 ** AD_SCALE));
    const eInt = efInt * adInt;                    // 单个源的整数排放量（×10⁷）
    /* ⚠ 逐源核对：整数乘法的结果必须与数据库里登记的排放量一致。
     *
     * 但要区分两种"不一致"：
     *   ① 量纲错误（例如 eScale 少算 1 位）→ 相对差 10 倍、100 倍级别 ⇒ 必须报错
     *   ② DECIMAL 列的四舍五入 → 相对差 1e-5 级别 ⇒ 正常，必须容忍
     *
     * 为什么不能一刀切用 1e-6：`calc_source_detail.emission` 是 DECIMAL(18,3)，
     * 本身只有 3 位小数。而 EF(4 位) × AD(3 位) 精确到 7 位小数，
     * 写库时被截到 3 位 ⇒ 相对差最大可达 5e-4 / 1e3 = 5e-4，即 0.05%。
     * 实测该批次 COAL 源的相对差为 0.001025%（1.03e-5），属正常舍入。
     *
     * 因此阈值定为 0.1%（1e-3）：足以捕捉任何量纲级错误（差 10 倍即 900%），
     * 又能容忍全部正常舍入。这类"阈值定错导致假红"的教训见 relation.js 的性能断言。 */
    const dbEInt = BigInt(Math.round(Number(d.emission) * 10 ** E_SCALE));
    const diff = eInt > dbEInt ? eInt - dbEInt : dbEInt - eInt;
    const relDiff = Number(dbEInt) > 0 ? Number(diff) / Number(dbEInt) : 1;
    if (relDiff > 1e-3) {
      throw new Error(`排放源 ${d.source_code} 的量纲核对失败：`
        + `EF_int×AD_int = ${eInt}，数据库登记 ${dbEInt}，相对差 ${(relDiff * 100).toFixed(4)}%。`
        + `这超过 0.1% 的舍入容差，说明 EF_SCALE(${EF_SCALE}) 或 AD_SCALE(${AD_SCALE}) `
        + '与实际小数位不匹配（差 10 倍即 900%，量纲错误的典型特征）');
    }
    sources.push({
      code: d.source_code, cn: d.source_cn,
      efInt, adInt, eInt,
      activityUnit: d.activity_unit,
      /* 仅用于企业侧内部自检，不进证明 */
      __ad: Number(d.activity), __ef: Number(d.ef_value),
    });
    sumE += eInt;
  }

  /* 3. 逐源生成承诺 + 独立 Bulletproofs v2 范围证明（堵死 mod N 负活动数据抵消漏洞） */
  const adCommits = [];
  const adBlinds = [];
  const adRangeProofs = [];
  for (const s of sources) {
    const c = PD.commit(s.adInt);
    const adBits = selectFormulaAdBits(s.adInt);
    const rpRaw = RP.prove(s.adInt, c.r, c, { bits: adBits });
    adCommits.push(c.commit);
    adBlinds.push(c.r);
    adRangeProofs.push(RP.wireOnly(rpRaw));
    s.blind = c.r;
    s.__commit = c.encode;
  }
  const eC = PD.commit(sumE);

  /* 4. 生成公式证明 E = Σ EFᵢ·ADᵢ */
  const label = String(p.label || `FORMULA:${batchNo}`);
  const pf = REL.proveFormula({
    adCommits, adBlinds, adValues: sources.map((s) => s.adInt),
    efInts: sources.map((s) => s.efInt),
    eCommit: eC.commit, eBlind: eC.r, eValue: sumE,
    label,
  });
  const wire = REL.wireOnly(pf);
  const adCommitsEnc = adCommits.map((c) => C.encodePoint(c));
  const efIntsStr = sources.map((s) => s.efInt.toString());

  return {
    batchNo,
    entId: Number(batch.ent_id),
    year: Number(batch.year),
    factorVersion: batch.factor_version,
    label,
    scales: { ef: EF_SCALE, ad: AD_SCALE, e: E_SCALE },
    /* 公开部分（可上链、可给监管） */
    publicPayload: {
      protocol: `${PROTOCOL_VERSION}+formula-v2`,
      batchNo,
      entId: Number(batch.ent_id),
      year: Number(batch.year),
      factorVersion: batch.factor_version,
      label,
      scales: { ef: EF_SCALE, ad: AD_SCALE, e: E_SCALE },
      /* 因子整数（公开——因子本来就是公开台账，保密的是活动数据） */
      efInts: efIntsStr,
      sourceCodes: sources.map((s) => s.code),
      adCommits: adCommitsEnc,
      adRangeProofs,
      eCommit: eC.encode,
      proof: wire,
      proofBytes: Buffer.byteLength(JSON.stringify({ proof: wire, adRangeProofs }), 'utf8'),
      digest: buildFormulaDigest(batchNo, eC.encode, adCommitsEnc, efIntsStr, adRangeProofs),
    },
    /* 私密见证（企业保管） */
    privateWitness: {
      batchNo,
      /* 各源的真实活动数据与盲化因子 —— 泄漏它们等于泄漏产量/能耗 */
      sources: sources.map((s) => ({
        code: s.code, activity: String(s.adInt), blind: s.blind ? s.blind.toString() : null,
        commit: s.__commit,
      })),
      eValue: sumE.toString(),
      eBlind: eC.r.toString(),
      note: '此文件包含各排放源的活动数据（等价于产量/能耗机密）。仅用于向授权方开放。',
    },
    /* 便于企业核对：不泄漏给外部，仅在返回体里给一次 */
    __internal: {
      sourceCount: sources.length,
      totalE: Number(sumE) / 10 ** E_SCALE,
      detail: sources.map((s) => ({
        code: s.code, ad: s.__ad, ef: s.__ef,
        e: Number(s.eInt) / 10 ** E_SCALE,
      })),
    },
  };
}

/* ==================================================================================
 * 四之二、不依赖数据库的底层构造器（用于验证协议本身，不用于业务写入）
 * ================================================================================== */

/**
 * 用**任意给定的整数三元组**构造公式证明（不读数据库）。
 *
 * 【为什么需要这个入口】
 *
 * `buildFormulaProof` 只能证明"数据库里某个核算批次"的公式关系。这在业务上
 * 是对的，但在**验证协议本身**时不够用：要证明"协议能作用于真实世界的数"，
 * 就必须能把真实设施的 (EF, AD, E) 直接喂进来，而不必先把它塞进一张业务表。
 *
 * 更重要的是阴性对照：要构造"谎报 30%"的*错误*证明，就必须能控制公开包里的
 * eCommit。如果只能从库里读，"错误证明"根本构造不出来 ——
 * 而构造不出来，就无法证明验证器真的会拒绝它。
 *
 * ⚠ 本入口不做业务校验（是否存在、是否有权、量纲是否与库一致）。
 *   它面向**验证与测试**，不是业务写入路径；业务路径请用 buildFormulaProof。
 *
 * @param {object} p
 *   sources  [{ code, label, efInt, adInt }]  efInt/adInt 为整数（已乘 10^scale）
 *   eInt     可选；给出时必须等于 Σ efInt×adInt（否则说明输入自相矛盾）
 *   efScale / adScale / eScale
 *   label    证明语句标签（防跨场景挪用）
 */
function buildFormulaProofFromValues(p) {
  const EF_SCALE = Number(p.efScale);
  const AD_SCALE = Number(p.adScale);
  const E_SCALE = Number(p.eScale);
  if (!Number.isFinite(EF_SCALE) || !Number.isFinite(AD_SCALE) || !Number.isFinite(E_SCALE)) {
    throw new Error('efScale / adScale / eScale 必须是数字');
  }
  if (E_SCALE !== EF_SCALE + AD_SCALE) {
    throw new Error(`量纲不自洽：eScale(${E_SCALE}) ≠ efScale(${EF_SCALE}) + adScale(${AD_SCALE})`);
  }
  const src = Array.isArray(p.sources) ? p.sources : [];
  if (!src.length) throw new Error('sources 不能为空');

  const label = String(p.label || 'FORMULA:adhoc');
  const sources = [];
  let sumE = 0n;

  for (const s of src) {
    const efInt = BigInt(s.efInt);
    const adInt = BigInt(s.adInt);
    if (efInt <= 0n || adInt <= 0n) throw new Error('efInt 与 adInt 必须为正整数');
    /* 单源整数排放量：efInt × adInt 天然带 10^(ef+ad) 的标度，
     * 与 E_SCALE = ef + ad 一致 —— 这就是量纲铁律的算术来源。 */
    const eInt = efInt * adInt;
    sources.push({
      code: String(s.code || 'SRC'),
      cn: String(s.label || s.code || ''),
      efInt, adInt, eInt,
      activityUnit: s.activityUnit || null,
    });
    sumE += eInt;
  }

  /* 若调用方给了 eInt，必须与逐源求和一致；否则说明输入自相矛盾，直接拒绝。
   * ⚠ 阴性对照需要的"谎报"应当改**公开包的 eCommit**，而不是让 eInt 与求和不一致 ——
   * 后者会被本函数拦住，反而构不出"看起来有效但实际错误"的证明，
   * 也就测不出验证器是否真的在验证。 */
  if (p.eInt != null) {
    const want = BigInt(p.eInt);
    if (want !== sumE) {
      throw new Error(`eInt(${want}) 与 Σ efInt×adInt(${sumE}) 不一致：`
        + '这会让证明从一开始就不成立。若要做阴性对照，请篡改公开包而非改这里');
    }
  }

  const adCommits = [];
  const adBlinds = [];
  const adRangeProofs = [];
  for (const s of sources) {
    const c = PD.commit(s.adInt);
    const adBits = selectFormulaAdBits(s.adInt);
    const rpRaw = RP.prove(s.adInt, c.r, c, { bits: adBits });
    adCommits.push(c.commit);
    adBlinds.push(c.r);
    adRangeProofs.push(RP.wireOnly(rpRaw));
  }
  const eC = PD.commit(sumE);

  const pf = REL.proveFormula({
    adCommits, adBlinds, adValues: sources.map((s) => s.adInt),
    efInts: sources.map((s) => s.efInt),
    eCommit: eC.commit, eBlind: eC.r, eValue: sumE,
    label,
  });
  const wire = REL.wireOnly(pf);
  const adCommitsEnc = adCommits.map((c) => C.encodePoint(c));
  const efIntsStr = sources.map((s) => s.efInt.toString());

  const batchNo = String(p.batchNo || 'ADHOC');
  return {
    batchNo,
    entId: p.entId != null ? Number(p.entId) : null,
    year: p.year != null ? Number(p.year) : null,
    factorVersion: p.factorVersion || 'adhoc',
    label,
    scales: { ef: EF_SCALE, ad: AD_SCALE, e: E_SCALE },
    publicPayload: {
      protocol: `${PROTOCOL_VERSION}+formula-v2`,
      batchNo,
      entId: p.entId != null ? Number(p.entId) : null,
      year: p.year != null ? Number(p.year) : null,
      factorVersion: p.factorVersion || 'adhoc',
      label,
      scales: { ef: EF_SCALE, ad: AD_SCALE, e: E_SCALE },
      efInts: efIntsStr,
      sourceCodes: sources.map((s) => s.code),
      adCommits: adCommitsEnc,
      adRangeProofs,
      eCommit: eC.encode,
      proof: wire,
      proofBytes: Buffer.byteLength(JSON.stringify({ proof: wire, adRangeProofs }), 'utf8'),
      digest: buildFormulaDigest(batchNo, eC.encode, adCommitsEnc, efIntsStr, adRangeProofs),
    },
    privateWitness: {
      batchNo,
      sources: sources.map((s, i) => ({
        code: s.code,
        activity: s.adInt.toString(),
        blind: adBlinds[i].toString(),
      })),
      eValue: sumE.toString(),
      eBlind: eC.r.toString(),
      note: '此文件含活动数据与盲化因子，等价于产量/能耗机密。仅用于向授权方开放。',
    },
    __internal: {
      sourceCount: sources.length,
      totalE: Number(sumE) / 10 ** E_SCALE,
      detail: sources.map((s) => ({
        code: s.code,
        ad: Number(s.adInt) / 10 ** AD_SCALE,
        ef: Number(s.efInt) / 10 ** EF_SCALE,
        e: Number(s.eInt) / 10 ** E_SCALE,
      })),
    },
  };
}

/**
 * 验证「排放量确实是算出来的」。
 * @param {object} p
 *   publicPayload  上面 buildFormulaProof 返回的 publicPayload
 */
function verifyFormulaProof(p) {
  const pl = p.publicPayload || p;
  const checks = [];
  const push = (n, ok, d) => checks.push({ name: n, pass: !!ok, detail: d });

  if (!pl || !pl.proof) return { ok: false, reason: '缺少证明体', checks };

  /* 量纲自检：e = ef + ad */
  const sc = pl.scales || {};
  if (Number(sc.e) !== Number(sc.ef) + Number(sc.ad)) {
    return {
      ok: false,
      reason: `量纲不自洽：eScale(${sc.e}) ≠ efScale(${sc.ef}) + adScale(${sc.ad})。`
        + '公式在整数上不成立，证明必然无效',
      checks,
    };
  }
  push('量纲自洽（e = ef + ad）', true, `${sc.ef} + ${sc.ad} = ${sc.e}`);

  /* 分项活动数据承诺与范围证明数量校验（强制防 mod N 负活动数据抵消攻击） */
  if (!Array.isArray(pl.adCommits) || !pl.adCommits.length || !Array.isArray(pl.efInts) || pl.efInts.length !== pl.adCommits.length) {
    return { ok: false, reason: '缺少有效的分项活动数据承诺或排放因子列表', checks };
  }
  if (!Array.isArray(pl.adRangeProofs) || pl.adRangeProofs.length !== pl.adCommits.length) {
    push('分项活动数据范围证明齐备（防 mod N 负数抵消）', false,
      `期望 ${pl.adCommits.length} 份独立 Bulletproofs v2 范围证明，实际 ${Array.isArray(pl.adRangeProofs) ? pl.adRangeProofs.length : 0} 份`);
    return {
      ok: false,
      reason: '缺少分项活动数据范围证明 adRangeProofs（拒绝未证非负的公式证明，防止有限域 mod N 负活动数据抵消攻击）',
      checks,
    };
  }
  push('分项活动数据范围证明齐备（防 mod N 负数抵消）', true, `${pl.adRangeProofs.length} 份独立范围证明`);

  /* 摘要核对：防止公开包的其他字段（含分项范围证明）被改动 */
  const dg = buildFormulaDigest(pl.batchNo, pl.eCommit, pl.adCommits, pl.efInts, pl.adRangeProofs);
  push('公开包摘要自洽', dg === pl.digest,
    dg === pl.digest ? '' : '摘要不匹配：批次号/承诺/因子/分项范围证明被改动');
  if (dg !== pl.digest) {
    return { ok: false, reason: '公开包摘要不匹配：元数据或分项范围证明被篡改', checks };
  }

  /* 逐项校验每个 adCommits[i] 的 Bulletproofs v2 IPA 范围证明（证明 ADᵢ ∈ [0, 2^bits)） */
  for (let i = 0; i < pl.adCommits.length; i++) {
    const rp = pl.adRangeProofs[i];
    if (!rp || !FORMULA_AD_ALLOWED_BITS.includes(Number(rp.bits))) {
      push(`分项活动数据 #${i} 范围证明位宽合法`, false, `仅允许 32/64 位，实际 ${rp && rp.bits}`);
      return {
        ok: false,
        reason: `第 ${i} 项活动数据范围证明位宽非法（仅允许 32/64 位，拒绝越界/负数抵消）`,
        checks,
      };
    }
    let adPt;
    try {
      adPt = C.decodePoint(pl.adCommits[i]);
    } catch (e) {
      push(`分项活动数据 #${i} 承诺点合法`, false, e.message);
      return { ok: false, reason: `第 ${i} 项活动数据承诺解码失败：${e.message}`, checks };
    }
    const rvr = RP.verify(rp, adPt);
    push(`分项活动数据 #${i} 范围证明有效（0 ≤ ADᵢ < 2^${rp.bits}）`, rvr.ok, rvr.reason);
    if (!rvr.ok) {
      return {
        ok: false,
        reason: `第 ${i} 项活动数据范围证明无效（疑似有限域负活动数据 mod N 抵消攻击）：${rvr.reason}`,
        checks,
      };
    }
  }

  /* 核心：验证公式关系 */
  const vr = REL.verifyFormula({
    adCommits: pl.adCommits,
    efInts: pl.efInts.map((x) => BigInt(x)),
    eCommit: pl.eCommit,
    proof: pl.proof,
    label: pl.label,
  });
  push('公式关系 E = Σ EF·AD 成立', vr.ok, vr.reason);
  return {
    ok: vr.ok,
    reason: vr.ok
      ? `证明有效：该批次 ${pl.sourceCodes ? pl.sourceCodes.length : pl.adCommits.length} 个排放源的 `
        + '活动数据均经 Bulletproofs v2 非负范围证明且满足 E = Σ EF × AD，未泄漏任何活动数据'
      : `证明无效：${vr.reason}`,
    checks: checks.concat(vr.checks),
    meta: {
      batchNo: pl.batchNo,
      sourceCount: pl.sourceCodes ? pl.sourceCodes.length : pl.adCommits.length,
      adRangeProofCount: pl.adRangeProofs.length,
      factorVersion: pl.factorVersion,
      proofBytes: pl.proofBytes,
      disclosure: '验证方确认了"每个分项非负且总量确实是算出来的"，未获得任何活动数据或排放量数值',
    },
  };
}

/**
 * 保存公式证明（只存公开部分）并上链存证。
 *
 * ⚠ 与承诺表一样：活动数据与盲化因子**绝不入库**。
 *   平台自己也无法从本表反推任何活动数据 —— 这是设计目标。
 */
async function saveFormulaProof(result, opts = {}) {
  if (!result || !result.publicPayload) throw new Error('公式证明结果无效');

  const pl = result.publicPayload;
  const exist = await db.one('SELECT id FROM zk_formula_proof WHERE digest = ?', [pl.digest]);
  if (exist) return { id: Number(exist.id), dedup: true };

  const [ins] = await db.pool.query(
    `INSERT INTO zk_formula_proof
      (ent_id, year, batch_no, factor_version, source_count,
       ef_scale, ad_scale, e_scale, e_commit, payload_json, digest,
       proof_bytes, status, created_by)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [
      result.entId, result.year, result.batchNo, result.factorVersion,
      pl.sourceCodes.length, result.scales.ef, result.scales.ad, result.scales.e,
      pl.eCommit, JSON.stringify(pl), pl.digest,
      pl.proofBytes, 'ACTIVE', opts.operator || null,
    ]
  );

  let chain = null;
  try {
    const anchorSvc = require('./anchor');
    const tr = await anchorSvc.anchor({
      txType: 'ZK_FORMULA_PROOF',
      bizNo: 'ZKF-' + result.batchNo + '-' + pl.digest.slice(0, 8),
      fromLabel: 'ent:' + result.entId,
      payload: {
        batchNo: result.batchNo,
        entId: result.entId,
        year: result.year,
        sourceCount: pl.sourceCodes.length,
        factorVersion: result.factorVersion,
        eCommit: pl.eCommit,
        digest: pl.digest,
        scales: result.scales,
        /* ⚠ 上链内容不含任何活动数据或排放量数值 */
        disclosure: 'ZERO_KNOWLEDGE_FORMULA',
      },
    });
    await db.query(
      'UPDATE zk_formula_proof SET chain_block_index = ?, chain_tx_id = ? WHERE id = ?',
      [tr.blockIndex, tr.txId, ins.insertId]
    );
    chain = { blockIndex: tr.blockIndex, txId: tr.txId };
  } catch (e) {
    chain = { error: '上链失败：' + e.message };
  }

  return { id: ins.insertId, dedup: false, chain };
}

/* ==================================================================================
 * 五、落库与链上存证
 * ================================================================================== */

/** 保存隐私承诺包（只存公开部分；企业侧见证不落平台库） */
async function saveCommitment(payload, opts = {}) {
  const exist = await db.one(
    'SELECT id FROM zk_commitment WHERE ent_id = ? AND year = ? AND commit_value = ?',
    [payload.entId, payload.year, payload.commit]
  );
  if (exist) return { id: Number(exist.id), dedup: true };

  const [ins] = await db.pool.query(
    `INSERT INTO zk_commitment
      (ent_id, year, protocol, commit_value, proof_json, parts_json, digest,
       bits, scale_factor, unit, prove_ms, status, created_by)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [
      payload.entId, payload.year, payload.protocol, payload.commit,
      JSON.stringify(payload.proof),
      payload.parts ? JSON.stringify(payload.parts) : null,
      payload.digest, payload.meta.bits, payload.scale, payload.unit,
      payload.meta.proveMs || null, 'ACTIVE', opts.operator || null,
    ]
  );

  /* 上链：承诺摘要（不是承诺本身，承诺本身可离线分发） */
  let chain = null;
  try {
    const anchorSvc = require('./anchor');
    const tr = await anchorSvc.anchor({
      txType: 'ZK_COMMITMENT',
      bizNo: `ZK-${payload.entId}-${payload.year}-${String(payload.digest).slice(0, 8)}`,
      fromLabel: `ent:${payload.entId}`,
      payload: {
        protocol: payload.protocol,
        entId: payload.entId,
        year: payload.year,
        commit: payload.commit,
        digest: payload.digest,
        bits: payload.meta.bits,
        scale: payload.scale,
        /* ⚠ 上链内容必须**不含任何原始数值**，否则隐私承诺失去意义 */
        disclosure: 'ZERO_KNOWLEDGE',
      },
    });
    await db.query(
      'UPDATE zk_commitment SET chain_block_index = ?, chain_tx_id = ? WHERE id = ?',
      [tr.blockIndex, tr.txId, ins.insertId]
    );
    chain = { blockIndex: tr.blockIndex, txId: tr.txId };
  } catch (e) {
    chain = { error: `上链失败：${e.message}` };
  }

  return { id: ins.insertId, dedup: false, chain };
}

/** 查询企业某年度的承诺包 */
async function listCommitments(entId, year) {
  const where = [];
  const params = [];
  if (entId) { where.push('ent_id = ?'); params.push(Number(entId)); }
  if (year) { where.push('year = ?'); params.push(Number(year)); }
  const rows = await db.query(
    `SELECT c.*, e.ent_name FROM zk_commitment c JOIN enterprise e ON e.id = c.ent_id
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY c.id DESC LIMIT 500`, params
  );
  return rows.map((r) => ({
    id: Number(r.id),
    entId: Number(r.ent_id),
    entName: r.ent_name,
    year: Number(r.year),
    protocol: r.protocol,
    commit: r.commit_value,
    digest: r.digest,
    bits: Number(r.bits),
    scale: Number(r.scale_factor),
    unit: r.unit,
    parts: safeJson(r.parts_json),
    proof: safeJson(r.proof_json),
    status: r.status,
    chain: { blockIndex: r.chain_block_index, txId: r.chain_tx_id },
    createdAt: r.created_at,
  }));
}

/**
 * 安全解析 JSON 列。
 *
 * ⚠ MySQL 的 JSON 类型列经 mysql2 驱动返回时**已经是对象**，不是字符串。
 *   直接 `JSON.parse(row.proof_json)` 会抛 `"[object Object]" is not valid JSON`。
 *   而这一点在不同驱动/版本/连接选项下行为不一致（有的返回字符串），
 *   因此必须写成"是字符串才 parse"的双兼容形式 —— 而不是假定某一种。
 *
 *   这类"数据库驱动返回值形状"的差异最容易在换环境时炸，
 *   且报错信息（"[object Object]" is not valid JSON）与真正原因（列类型 + 驱动行为）
 *   几乎无法从字面推断出来。
 */
function safeJson(v, fallback = null) {
  if (v === null || v === undefined) return fallback;
  if (typeof v === 'object') return v;          // 驱动已解析
  if (typeof v === 'string') {
    try { return JSON.parse(v); } catch { return fallback; }
  }
  return fallback;
}

/* ==================================================================================
 * 六、自检
 * ================================================================================== */

async function selfTest() {
  const items = [];
  const push = (name, pass, detail) => items.push({ name, pass: !!pass, detail });

  /* 1. 端到端：生成 → 验证 */
  try {
    const { publicPayload, privateWitness } = await buildCommitment({
      entId: 1, year: 2026, emission: 8695375.682,
    });
    const vr = verifyCommitment(publicPayload, { expectedYear: 2026 });
    push('端到端：生成承诺 → 监管验证通过', vr.ok, vr.reason);
    push('承诺包不含原始排放量', !JSON.stringify(publicPayload).includes('8695375'),
      '序列化后的公开包中无原始数值');

    /* 2. 授权披露能还原出正确数值 */
    const disc = authorizedDisclose(publicPayload, privateWitness);
    push('授权披露可还原正确数值',
      Math.abs(disc.value - 8695375.682) < 0.001 && disc.verified,
      `披露值 ${disc.value} tCO₂e（原值 8695375.682）`);
  } catch (e) { push('端到端', false, e.message); }

  /* 3. 阴性对照：篡改承诺 */
  try {
    const { publicPayload } = await buildCommitment({ entId: 1, year: 2026, emission: 1000 });
    const bad = { ...publicPayload, commit: C.encodePoint(C.mul(C.randomScalar(), C.G)) };
    const vr = verifyCommitment(bad);
    push('⭐ 篡改承诺必须失败', vr.ok === false, vr.ok ? '未检出（缺陷）' : '范围证明与承诺不匹配');
  } catch (e) { push('⭐ 篡改承诺必须失败', false, e.message); }

  /* 4. 阴性对照：篡改年度（元数据） */
  try {
    const { publicPayload } = await buildCommitment({ entId: 1, year: 2026, emission: 1000 });
    const bad = { ...publicPayload, year: 2025 };
    const vr = verifyCommitment(bad);
    push('⭐ 篡改年度必须失败（摘要保护元数据）', vr.ok === false,
      vr.ok ? '未检出（缺陷）' : '摘要不匹配');
  } catch (e) { push('⭐ 篡改年度必须失败', false, e.message); }

  /* 5. 阴性对照：用错见证打开 */
  try {
    const { publicPayload, privateWitness } = await buildCommitment({ entId: 1, year: 2026, emission: 1000 });
    let err = null;
    try { authorizedDisclose(publicPayload, { ...privateWitness, blind: '1' }); } catch (e) { err = e.message; }
    push('⭐ 错误见证无法打开承诺', err !== null && err.includes('不匹配'),
      err || '未抛错（缺陷）');
  } catch (e) { push('⭐ 错误见证无法打开承诺', false, e.message); }

  /* 6. 同态聚合：3 家承诺聚合后仍可验证结构合法 */
  try {
    const ps = [];
    for (let i = 1; i <= 3; i++) {
      const { publicPayload } = await buildCommitment({ entId: i, year: 2026, emission: 1000 * i });
      ps.push(publicPayload);
    }
    const agg = aggregate(ps);
    push('同态聚合 3 家承诺', agg.count === 3 && agg.aggregateCommit.length === 130,
      `聚合承诺 ${agg.aggregateCommit.slice(0, 24)}…`);
    /* 聚合的确定性：同样输入两次聚合结果相同 */
    const agg2 = aggregate(ps);
    push('聚合结果确定性', agg.aggregateCommit === agg2.aggregateCommit, '');
    /* 顺序无关 */
    const agg3 = aggregate([...ps].reverse());
    push('⭐ 聚合与顺序无关（交换律）', agg.aggregateCommit === agg3.aggregateCommit, '');
    /* 改一家，聚合必变 */
    const ps2 = [...ps];
    ps2[1] = { ...ps2[1], commit: C.encodePoint(C.mul(C.randomScalar(), C.G)) };
    const agg4 = aggregate(ps2);
    push('⭐ 改动任一家承诺，聚合值必变', agg4.aggregateCommit !== agg.aggregateCommit, '');
  } catch (e) { push('同态聚合', false, e.message); }

  /* 7. 分源承诺与总量自洽 */
  try {
    const { publicPayload, privateWitness } = await buildCommitment({
      entId: 1, year: 2026, emission: 5000,
      breakdown: [
        { sourceCode: 'COAL', emission: 3000 },
        { sourceCode: 'POWER', emission: 2000 },
      ],
    });
    push('分源承诺与总量自洽（生成时校验）',
      publicPayload.parts && publicPayload.parts.length === 2,
      `2 个分源承诺`);
    /* 只披露一个分项 */
    const d = authorizedDisclose(publicPayload, privateWitness, 'COAL');
    push('⭐ 可选择只披露单个分项', d.scope === 'PART' && Math.abs(d.value - 3000) < 0.001,
      `仅披露 COAL = ${d.value} t，POWER 仍保密`);
  } catch (e) { push('分源承诺', false, e.message); }

  /* 8. 分项之和不等于总量时必须拒绝生成 */
  try {
    let err = null;
    try {
      await buildCommitment({
        entId: 1, year: 2026, emission: 5000,
        breakdown: [{ sourceCode: 'COAL', emission: 3000 }, { sourceCode: 'POWER', emission: 1000 }],
      });
    } catch (e) { err = e.message; }
    push('⭐ 分项之和不等于总量时拒绝生成', err !== null && err.includes('不一致'),
      err || '未拒绝（缺陷）');
  } catch (e) { push('⭐ 分项之和不等于总量时拒绝生成', false, e.message); }

  /* 9. 跨期一致性（**真实场景**：各月盲化因子完全独立）
   *
   * ⚠ 上一轮这里写的是循环论证：先让「年度承诺 = Σ月度承诺」构造出来，
   *   再断言「Σ月度承诺 == 年度承诺」。恒真，但代码在真实场景下不可用。
   *   现在改为：年度承诺**独立生成**（盲化因子随机且与月度无关），
   *   再用线性关系零知识证明来验证数值相等。这才是真实业务形态。 */
  try {
    const monthlyVals = [100, 120, 95, 110, 130, 105, 115, 125, 100, 108, 112, 118];
    const ms = [];
    const mBlinds = [];
    for (const v of monthlyVals) {
      const r = await buildCommitment({ entId: 1, year: 2026, emission: v });
      ms.push(r.publicPayload);
      mBlinds.push(r.privateWitness.blind);
    }
    /* 年度承诺：独立生成，盲化因子与月度毫无关系 */
    const totalVal = monthlyVals.reduce((a, b) => a + b, 0);
    const annual = await buildCommitment({ entId: 1, year: 2026, emission: totalVal });

    const pr = periodProof({
      mode: 'prove',
      monthlyCommits: ms,
      monthlyBlinds: mBlinds,
      annualCommit: annual.publicPayload,
      annualBlind: annual.privateWitness.blind,
      monthlyValues: monthlyVals.map((v) => BigInt(Math.round(v * 1000))),
      annualValue: BigInt(Math.round(totalVal * 1000)),
      year: 2026,
      label: 'PERIOD:2026:REAL',
    });
    const vr = periodProof({
      mode: 'verify',
      monthlyCommits: ms,
      annualCommit: annual.publicPayload,
      proof: pr.proof,
      year: 2026,
      label: 'PERIOD:2026:REAL',
    });
    push('⭐ 跨期一致：12 个月盲化因子独立仍可证（真实场景）',
      vr.consistent === true, `${pr.proofBytes} 字节的零知识证明`);

    /* 阴性：少一个月 */
    try {
      periodProof({
        mode: 'prove',
        monthlyCommits: ms.slice(0, 11),
        monthlyBlinds: mBlinds.slice(0, 11),
        annualCommit: annual.publicPayload,
        annualBlind: annual.privateWitness.blind,
        monthlyValues: monthlyVals.slice(0, 11).map((v) => BigInt(Math.round(v * 1000))),
        annualValue: BigInt(Math.round(totalVal * 1000)),
        year: 2026, label: 'PERIOD:2026:REAL',
      });
      push('⭐ 跨期：漏一个月即无法生成证明（防逐月缩水）', false, '未拒绝（缺陷）');
    } catch (e) {
      push('⭐ 跨期：漏一个月即无法生成证明（防逐月缩水）',
        e.message.includes('线性关系不成立'), '数值对不上，生成阶段拒绝');
    }

    /* 阴性：把证明挪用到另一个年度标签 */
    const vr2 = periodProof({
      mode: 'verify',
      monthlyCommits: ms,
      annualCommit: annual.publicPayload,
      proof: pr.proof,
      year: 2027, label: 'PERIOD:2027:REAL',
    });
    push('⭐ 跨期：证明不能挪用到别的年度（标签绑定）',
      vr2.consistent === false, vr2.consistent ? '未检出（缺陷）' : '上下文不符 ⇒ 拒绝');
  } catch (e) { push('跨期一致性', false, e.message); }

  /* 10. 性能 */
  try {
    const t0 = Date.now();
    const { publicPayload } = await buildCommitment({ entId: 1, year: 2026, emission: 8695375 });
    const tBuild = Date.now() - t0;
    const t1 = Date.now();
    verifyCommitment(publicPayload);
    const tVerify = Date.now() - t1;
    const bytes = Buffer.byteLength(JSON.stringify(publicPayload), 'utf8');
    push('生成 < 5 秒', tBuild < 5000, `${tBuild} ms`);
    push('验证 < 1 秒', tVerify < 1000, `${tVerify} ms`);
    push('公开包大小 < 4 KB', bytes < 4096, `${bytes} 字节（承诺 65B + 证明 ~1.1KB）`);
    push('压缩比：原始数据明细 vs 公开包',
      bytes < 4096, `一家企业一年的承诺仅 ${(bytes / 1024).toFixed(1)} KB，可批量上链`);
  } catch (e) { push('性能', false, e.message); }

  const passed = items.filter((i) => i.pass).length;
  return { total: items.length, passed, failed: items.length - passed, items };
}

/* ==================================================================================
 * 九、ZK-DPP 零知识数字产品碳护照（ADR-0006）
 * ==================================================================================
 * 业务痛点：出口欧盟（CBAM / 电池法案 DPP）企业既要向欧洲海关/买家证明产品隐含碳
 * 不超过法规/客户阈值，又绝不能泄露工艺配方、燃料单耗与盲化因子。
 *
 * 密码学构造（HO-20261226-16 完整闭环）：
 *   1. 对缩放后的实际隐含碳强度 v = round(embeddedIntensity × 10000)（与 DECIMAL(12,4) 精确对齐）
 *      生成 Pedersen 承诺 C_actual = v·G + r1·H 与独立的 32 位 Bulletproofs v2 IPA 范围证明
 *      π_actual（彻底堵死 cmActual 负值模回绕盲区）；
 *   2. 对达标裕度 m = max(0, round((thresholdIntensity - embeddedIntensity) × 10000))
 *      生成承诺 C_margin = m·G + r2·H 与 32 位 Bulletproofs v2 IPA 范围证明 π_margin；
 *   3. 当合规时生成 Fiat-Shamir Schnorr 链接证明（证明 thresholdScaled·G - C_actual - C_margin = k·H）；
 *   4. 原始强度值与盲化因子 (r1, r2) 绝不落库、绝不上链、绝不进公开验真响应，
 *      仅在签发响应的 privateWitness 中一次性返还给签发企业。
 * ================================================================================== */

const DPP_SCALE = 10000;
const DPP_BITS = 32;
let _dppTableReady = false;

async function ensureDppTable() {
  if (_dppTableReady) return;
  await db.query(`
    CREATE TABLE IF NOT EXISTS zk_dpp_passport (
      id                    BIGINT       NOT NULL AUTO_INCREMENT,
      dpp_id                VARCHAR(48)  NOT NULL,
      ent_id                BIGINT       NOT NULL,
      ent_name              VARCHAR(120) NOT NULL,
      cn_code               VARCHAR(20)  NOT NULL,
      product_name          VARCHAR(120) NOT NULL,
      batch_no              VARCHAR(64)  NOT NULL,
      period                VARCHAR(20)  NOT NULL,
      quantity_ton          DECIMAL(14,3) NOT NULL DEFAULT 0,
      threshold_intensity   DECIMAL(12,4) NOT NULL DEFAULT 0,
      commitment_hex        VARCHAR(160) NOT NULL,
      margin_commitment_hex VARCHAR(160) NOT NULL,
      range_proof_json      MEDIUMTEXT   NOT NULL,
      threshold_ok          TINYINT(1)   NOT NULL DEFAULT 1,
      chain_tx_id           VARCHAR(80)           DEFAULT NULL,
      block_index           INT                   DEFAULT NULL,
      block_hash            VARCHAR(120)          DEFAULT NULL,
      created_by            VARCHAR(60)           DEFAULT NULL,
      created_at            DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      UNIQUE KEY uk_zk_dpp_id (dpp_id),
      KEY idx_zk_dpp_ent (ent_id),
      KEY idx_zk_dpp_cn (cn_code)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='ZK-DPP 零知识产品碳护照（绝不存原始工艺单耗与盲化因子）'
  `);
  _dppTableReady = true;
}

/**
 * 签发 ZK-DPP 零知识产品碳护照（写表 + 锚定权威链）。
 */
async function issueDppPassport(p) {
  const entId = Number(p.entId);
  if (!Number.isInteger(entId) || entId <= 0) throw new Error('entId 必须为正整数');
  const cnCode = String(p.cnCode || '').trim().slice(0, 20);
  const productName = String(p.productName || '').trim().slice(0, 120);
  const batchNo = String(p.batchNo || '').trim().slice(0, 64);
  const period = String(p.period || '').trim().slice(0, 20);
  const quantityTon = Number(p.quantityTon);
  const embeddedIntensity = Number(p.embeddedIntensity);
  const thresholdIntensity = Number(p.thresholdIntensity);

  if (!cnCode) throw new Error('cnCode 必填');
  if (!productName) throw new Error('productName 必填');
  if (!batchNo) throw new Error('batchNo 必填');
  if (!period) throw new Error('period 必填');
  if (!Number.isFinite(quantityTon) || quantityTon <= 0) throw new Error('quantityTon 必须大于 0');
  if (!Number.isFinite(embeddedIntensity) || embeddedIntensity < 0) throw new Error('embeddedIntensity 必须为非负数字');
  if (!Number.isFinite(thresholdIntensity) || thresholdIntensity <= 0) throw new Error('thresholdIntensity 必须大于 0');

  const ent = await db.one('SELECT id, ent_name FROM enterprise WHERE id = ?', [entId]);
  if (!ent) throw new Error(`企业 ${entId} 不存在`);

  const actualScaled = BigInt(Math.round(embeddedIntensity * DPP_SCALE));
  const thresholdScaled = BigInt(Math.round(thresholdIntensity * DPP_SCALE));
  const maxVal = (1n << BigInt(DPP_BITS)) - 1n;
  if (actualScaled > maxVal || thresholdScaled > maxVal) {
    throw new Error('强度数值超出 32 位零知识证明范围');
  }

  const thresholdOk = actualScaled <= thresholdScaled;
  const marginScaled = thresholdOk ? (thresholdScaled - actualScaled) : 0n;

  const blind = C.randomScalar();
  const cmActual = PD.commit(actualScaled, blind);

  const marginBlind = C.randomScalar();
  const cmMargin = PD.commit(marginScaled, marginBlind);

  // 独立证明 cmActual ∈ [0, 2^32)，彻底堵死负值模回绕攻击（HO-20261226-16）
  const actualProofRaw = RP.prove(actualScaled, blind, cmActual, { bits: DPP_BITS });
  const actualRangeProof = RP.wireOnly(actualProofRaw);

  const proofRaw = RP.prove(marginScaled, marginBlind, cmMargin, { bits: DPP_BITS });
  const rangeProof = RP.wireOnly(proofRaw);

  const dppId = cu.bizNo('DPP');

  /* Schnorr 链接证明（HO-20261226-14）：
   * 仅当 thresholdOk === true 时，证明 D = thresholdScaled·G - cmActual - cmMargin = k·H
   * 其中 k = -(blind + marginBlind) mod N，防止将超标 cmActual 与合规 cmMargin 混拼伪造。 */
  let linkProof = null;
  if (thresholdOk) {
    const D = C.sub(C.sub(C.mul(thresholdScaled, C.G), cmActual.commit), cmMargin.commit);
    const k = C.mod(-(blind + marginBlind), C.N);
    if (C.isZero(D) || !C.equals(D, C.mul(k, PD.H_EMISSION))) {
      throw new Error('ZK-DPP 差值链接证明自检失败：D ≠ k·H');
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
    if (c === 0n) throw new Error('ZK-DPP 链接证明挑战退化为零，请重试');
    const s = C.mod(nonce + C.mod(c * k, C.N), C.N);
    linkProof = {
      version: 1,
      R: C.encodePoint(R),
      s: C.HEX(s),
    };
  }

  const storedProofEnvelope = {
    version: 2,
    actualRangeProof,
    rangeProof,
    linkProof,
    ...(p.sourceAttestation ? { sourceAttestation: normalizeSourceAttestation(p.sourceAttestation) } : {}),
    ...(p.auditorPubKey ? {
      auditTrapdoor: encryptAuditTrapdoor({
        auditorPubKey: p.auditorPubKey,
        dppId,
        commitmentHex: cmActual.encode,
        actualIntensity: embeddedIntensity,
        actualScaled,
        blindActual: blind,
      }),
    } : {}),
  };

  const anchorSvc = require('./anchor');
  const chain = await anchorSvc.anchor({
    txType: 'ZK_COMMITMENT',
    bizNo: dppId,
    fromLabel: `ent:${ent.id}`,
    payload: {
      dppId,
      entId: Number(ent.id),
      cnCode,
      productName,
      batchNo,
      period,
      quantityTon: Number(quantityTon.toFixed(3)),
      commitment: cmActual.encode,
      marginCommitment: cmMargin.encode,
      thresholdIntensity: Number(thresholdIntensity.toFixed(4)),
      thresholdOk,
      protocol: `${PROTOCOL_VERSION}:dpp-v2`,
    },
  });

  await ensureDppTable();
  await db.query(
    `INSERT INTO zk_dpp_passport
      (dpp_id, ent_id, ent_name, cn_code, product_name, batch_no, period, quantity_ton,
       threshold_intensity, commitment_hex, margin_commitment_hex, range_proof_json,
       threshold_ok, chain_tx_id, block_index, block_hash, created_by)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [dppId, ent.id, ent.ent_name, cnCode, productName, batchNo, period,
      Number(quantityTon.toFixed(3)), Number(thresholdIntensity.toFixed(4)),
      cmActual.encode, cmMargin.encode, JSON.stringify(storedProofEnvelope),
      thresholdOk ? 1 : 0, chain.txId, chain.blockIndex, chain.blockHash,
      String(p.operator || 'system').slice(0, 60)]
  );

  return {
    dppId,
    entId: Number(ent.id),
    entName: ent.ent_name,
    cnCode,
    productName,
    batchNo,
    period,
    quantityTon: Number(quantityTon.toFixed(3)),
    thresholdIntensity: Number(thresholdIntensity.toFixed(4)),
    thresholdOk,
    commitment: cmActual.encode,
    marginCommitment: cmMargin.encode,
    actualRangeProof,
    rangeProof,
    linkProof,
    sourceAttestation: storedProofEnvelope.sourceAttestation || null,
    auditTrapdoor: storedProofEnvelope.auditTrapdoor || null,
    chain: {
      txId: chain.txId,
      blockIndex: chain.blockIndex,
      blockHash: chain.blockHash,
    },
    verifyCode: `CCH:DPP:${dppId}`,
    privateWitness: {
      embeddedIntensity,
      blindHex: blind.toString(16),
      marginBlindHex: marginBlind.toString(16),
      warning: '此私密见证仅一次性返还，平台绝不留存原始工艺单耗与盲化因子。',
    },
  };
}

/**
 * 查询 ZK-DPP 护照列表（不含任何私密见证）。
 */
async function listDppPassports({ entId = null, cnCode = null, page = 1, size = 20 } = {}) {
  await ensureDppTable();
  const p = Math.max(1, Number(page) || 1);
  const s = Math.min(100, Math.max(1, Number(size) || 20));
  const offset = (p - 1) * s;
  const where = [];
  const params = [];
  if (entId) { where.push('ent_id = ?'); params.push(Number(entId)); }
  if (cnCode) { where.push('cn_code LIKE ?'); params.push(`${String(cnCode).trim()}%`); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = Number(await db.value(`SELECT COUNT(*) FROM zk_dpp_passport ${w}`, params) || 0);
  const rows = await db.query(
    `SELECT dpp_id, ent_id, ent_name, cn_code, product_name, batch_no, period, quantity_ton,
            threshold_intensity, commitment_hex, threshold_ok, chain_tx_id, block_index, block_hash, created_at
       FROM zk_dpp_passport ${w}
      ORDER BY id DESC LIMIT ? OFFSET ?`,
    [...params, s, offset]
  );
  return {
    total,
    page: p,
    size: s,
    items: rows.map((r) => ({
      dppId: r.dpp_id,
      entId: Number(r.ent_id),
      entName: r.ent_name,
      cnCode: r.cn_code,
      productName: r.product_name,
      batchNo: r.batch_no,
      period: r.period,
      quantityTon: Number(r.quantity_ton),
      thresholdIntensity: Number(r.threshold_intensity),
      thresholdOk: Number(r.threshold_ok) === 1,
      commitment: r.commitment_hex,
      verifyCode: `CCH:DPP:${r.dpp_id}`,
      chain: {
        txId: r.chain_tx_id,
        blockIndex: r.block_index,
        blockHash: r.block_hash,
      },
      createdAt: r.created_at,
    })),
  };
}

/**
 * 公开核验 ZK-DPP 产品碳护照（实时重验范围证明 + 核实权威链锚定）。
 */
async function verifyDppPassport(dppId) {
  await ensureDppTable();
  const cleanId = String(dppId || '').replace(/^CCH:DPP:/i, '').trim();
  if (!cleanId) return null;

  const row = await db.one('SELECT * FROM zk_dpp_passport WHERE dpp_id = ?', [cleanId]);
  if (!row) return null;

  const thresholdOk = Number(row.threshold_ok) === 1;
  let actualRangeProofValid = false;
  let rangeProofValid = false;
  let linkProofValid = false;
  let proofValid = false;
  let verifyReason = '';
  try {
    const commitPt = C.decodePoint(row.commitment_hex);
    const marginPt = C.decodePoint(row.margin_commitment_hex);
    const stored = safeJson(row.range_proof_json);
    const actualRangeProof = stored && stored.actualRangeProof ? stored.actualRangeProof : null;
    const rangeProof = stored && stored.rangeProof ? stored.rangeProof : stored;
    const linkProof = stored && stored.linkProof ? stored.linkProof : null;

    const va = actualRangeProof
      ? RP.verify(actualRangeProof, commitPt)
      : { ok: false, reason: '缺少 actualRangeProof（无法排除 cmActual 负值模回绕攻击）' };
    const vr = RP.verify(rangeProof, marginPt);
    actualRangeProofValid = !C.isZero(commitPt) && !!(va && va.ok);
    rangeProofValid = !C.isZero(marginPt) && !!(vr && vr.ok);

    if (!thresholdOk) {
      linkProofValid = false;
      proofValid = false;
      verifyReason = '该批次未达到目标阈值（无有效合规 Schnorr 链接证明），严格判定不合规';
    } else if (!actualRangeProofValid) {
      proofValid = false;
      verifyReason = va && va.reason ? `实际强度范围证明无效：${va.reason}` : '缺少或无效的 actualRangeProof';
    } else if (!rangeProofValid) {
      proofValid = false;
      verifyReason = vr && vr.reason ? vr.reason : '裕度范围证明无效';
    } else if (!linkProof || linkProof.version !== 1 || !/^[0-9a-fA-F]{64}$/.test(String(linkProof.s || ''))) {
      proofValid = false;
      verifyReason = '缺少有效的 Schnorr 链接证明（无法证实 cmActual 与 cmMargin 绑定于同一 threshold）';
    } else {
      const thresholdScaled = BigInt(Math.round(Number(row.threshold_intensity) * DPP_SCALE));
      const D = C.sub(C.sub(C.mul(thresholdScaled, C.G), commitPt), marginPt);
      const R = C.decodePoint(linkProof.R);
      const s = BigInt('0x' + linkProof.s);
      if (C.isZero(D) || C.isZero(R) || s < 0n || s >= C.N) {
        proofValid = false;
        verifyReason = 'Schnorr 链接证明点或标量非法';
      } else {
        const c = C.hashToScalar(
          'carbonchain-hub/zk-dpp-link/v1',
          row.dpp_id,
          row.commitment_hex,
          row.margin_commitment_hex,
          thresholdScaled,
          C.encodePoint(D),
          C.encodePoint(R),
        );
        linkProofValid = c !== 0n && C.equals(C.mul(s, PD.H_EMISSION), C.add(R, C.mul(c, D)));
        proofValid = actualRangeProofValid && rangeProofValid && linkProofValid;
        verifyReason = proofValid
          ? '双 Bulletproofs v2 IPA 范围证明（cmActual + cmMargin）与 Schnorr 链接证明均验签通过'
          : 'Schnorr 链接证明校验失败：cmActual、cmMargin 与 thresholdIntensity 不一致（疑似混拼或篡改）';
      }
    }
  } catch (e) {
    proofValid = false;
    verifyReason = `证明解析或验签失败：${e.message}`;
  }

  let chainAnchored = false;
  let chainSigValid = false;
  let chainBlockIndex = row.block_index;
  let chainReason = '';
  if (row.chain_tx_id) {
    try {
      const txRow = await db.ledgerOne(
        `SELECT tx_id, block_index, tx_type, biz_no, from_address, to_address,
                payload_json, payload_hash, signature, pub_key, nonce
           FROM chain_tx WHERE tx_id = ?`,
        [row.chain_tx_id]
      );
      if (!txRow) {
        chainAnchored = false;
        chainReason = 'L3 权威链上不存在该交易号';
      } else if (txRow.block_index === null || txRow.block_index === undefined) {
        chainAnchored = false;
        chainReason = '该交易尚未确认入块';
      } else if (String(txRow.tx_type) !== 'ZK_COMMITMENT') {
        chainAnchored = false;
        chainReason = 'L3 链上交易类型不符（非 ZK_COMMITMENT）';
      } else {
        const txPayload = safeJson(txRow.payload_json);
        const recomputedHash = txPayload ? cu.hashObject(txPayload) : null;
        if (!txPayload || recomputedHash !== txRow.payload_hash) {
          chainAnchored = false;
          chainReason = '业务库与 L3 权威链上存证内容不一致（疑似篡改）：payload_hash 重算失配';
        } else {
          const mismatches = [];
          if (String(txPayload.dppId) !== String(row.dpp_id)) mismatches.push('dppId');
          if (Number(txPayload.entId) !== Number(row.ent_id)) mismatches.push('entId');
          if (String(txPayload.cnCode) !== String(row.cn_code)) mismatches.push('cnCode');
          if (String(txPayload.productName) !== String(row.product_name)) mismatches.push('productName');
          if (String(txPayload.batchNo) !== String(row.batch_no)) mismatches.push('batchNo');
          if (String(txPayload.period) !== String(row.period)) mismatches.push('period');
          if (Number(txPayload.quantityTon) !== Number(Number(row.quantity_ton).toFixed(3))) mismatches.push('quantityTon');
          if (String(txPayload.commitment || '').toUpperCase() !== String(row.commitment_hex || '').toUpperCase()) mismatches.push('commitment');
          if (String(txPayload.marginCommitment || '').toUpperCase() !== String(row.margin_commitment_hex || '').toUpperCase()) mismatches.push('marginCommitment');
          if (Number(txPayload.thresholdIntensity) !== Number(Number(row.threshold_intensity).toFixed(4))) mismatches.push('thresholdIntensity');
          if (Boolean(txPayload.thresholdOk) !== thresholdOk) mismatches.push('thresholdOk');
          if (mismatches.length) {
            chainAnchored = false;
            chainReason = `业务库与 L3 权威链上存证内容不一致（疑似篡改）：字段失配 [${mismatches.join(', ')}]`;
          } else {
            const { Blockchain } = require('../blockchain/chain');
            const hasSigMaterial = !!(txRow.signature && txRow.pub_key && txRow.from_address);
            const addrMatches = hasSigMaterial
              ? (() => { try { return cu.deriveAddress(txRow.pub_key) === String(txRow.from_address); } catch { return false; } })()
              : false;
            const sigOk = addrMatches && Blockchain.isTxSignatureValid({
              txId: txRow.tx_id,
              txType: txRow.tx_type,
              bizNo: txRow.biz_no,
              fromAddress: txRow.from_address,
              toAddress: txRow.to_address,
              payloadHash: txRow.payload_hash,
              nonce: Number(txRow.nonce),
              signature: txRow.signature,
              pubKey: txRow.pub_key,
            });
            chainSigValid = sigOk;
            if (!sigOk) {
              chainAnchored = false;
              chainReason = 'L3 链上交易签名或发起方公钥绑定校验失败（疑似篡改）';
            } else {
              const blockRow = await db.ledgerOne(
                'SELECT block_index, block_hash, merkle_root FROM chain_block WHERE block_index = ?',
                [txRow.block_index]
              );
              const merkleOk = !!(blockRow
                && /^[0-9a-fA-F]{64}$/.test(String(blockRow.merkle_root || ''))
                && !/^0+$/.test(String(blockRow.merkle_root || '')));
              const hashOk = !row.block_hash || (blockRow && String(blockRow.block_hash) === String(row.block_hash));
              if (!merkleOk || !hashOk) {
                chainAnchored = false;
                chainReason = 'L3 区块头 Merkle 根缺失/无效或区块哈希失配（疑似篡改）';
              } else {
                chainAnchored = true;
                chainBlockIndex = Number(txRow.block_index);
              }
            }
          }
        }
      }
    } catch (e) {
      chainAnchored = false;
      chainReason = `L3 权威链核验失败：${e.message}`;
    }
  } else {
    chainReason = '缺少链上交易锚点 txId';
  }

  if (!chainAnchored && chainReason) {
    verifyReason = verifyReason ? `${verifyReason}；${chainReason}` : chainReason;
  }

  return {
    dppId: row.dpp_id,
    entName: row.ent_name,
    cnCode: row.cn_code,
    productName: row.product_name,
    batchNo: row.batch_no,
    period: row.period,
    quantityTon: Number(row.quantity_ton),
    thresholdIntensity: Number(row.threshold_intensity),
    thresholdOk,
    commitment: row.commitment_hex,
    proofValid,
    actualRangeProofValid,
    rangeProofValid,
    linkProofValid,
    verifyReason,
    chainAnchored,
    chainSigValid,
    chain: {
      txId: row.chain_tx_id,
      blockIndex: chainBlockIndex,
    },
    verifyCode: `CCH:DPP:${row.dpp_id}`,
    verifiedAt: new Date().toISOString(),
    privacyNotice: thresholdOk
      ? '零知识证明已验证隐含碳合规达标，全程未披露企业原始工艺单耗与盲化因子。'
      : '零知识证明已如实核验（该批次未达到目标阈值），全程未披露企业原始工艺单耗与盲化因子。',
  };
}

/* ==================================================================================
 * 十、V3.0 源头签名锚定、可审计零知识（核查员解盲陷门）与多级前体同态聚合（HP-V3-03）
 * ================================================================================== */

const SM3_HEX_RE = /^[0-9a-fA-F]{64}$/;
const PRECURSOR_WEIGHT_SCALE = 10000;
const ALLOWED_ATTESTATION_TYPES = Object.freeze(['HJ212', 'TAX_INVOICE', 'CNAS_REPORT', 'CEMS_TELEMETRY', 'ERP_LEDGER', 'CUSTOM']);

/** 解析 SM2 公钥（支持 SPKI PEM 或未压缩点 04||X||Y 130-hex）→ { point, hex } */
function parseSm2PublicKeyPoint(pubKey) {
  if (!pubKey) throw new Error('auditorPubKey 不能为空');
  let hex;
  if (typeof pubKey === 'string' && pubKey.includes('BEGIN PUBLIC KEY')) {
    const spki = crypto.createPublicKey(pubKey).export({ type: 'spki', format: 'der' });
    hex = spki.subarray(spki.length - 65).toString('hex').toUpperCase();
  } else if (typeof pubKey === 'string') {
    hex = pubKey.replace(/^0x/i, '').toUpperCase();
  } else if (pubKey && pubKey.X !== undefined) {
    hex = C.encodePoint(pubKey);
  } else {
    throw new Error('不支持的 SM2 公钥格式（需 SPKI PEM 或 130 位未压缩点 hex）');
  }
  const point = C.decodePoint(hex);
  if (C.isZero(point)) throw new Error('SM2 公钥不能为无穷远点');
  return { point, hex: C.encodePoint(point) };
}

/** 解析 SM2 私钥（支持 PKCS#8 PEM / 64-hex / bigint）→ 标量 d ∈ (0, N) */
function parseSm2PrivateScalar(privKey) {
  if (privKey === null || privKey === undefined) throw new Error('auditorPrivKey 不能为空');
  let d;
  if (typeof privKey === 'bigint') {
    d = privKey;
  } else if (typeof privKey === 'string' && privKey.includes('BEGIN')) {
    const pk = crypto.createPrivateKey(privKey);
    const der = pk.export({ type: 'pkcs8', format: 'der' });
    const spki = crypto.createPublicKey(pk).export({ type: 'spki', format: 'der' });
    const expectPubHex = spki.subarray(spki.length - 65).toString('hex').toUpperCase();
    let found = null;
    for (let pos = 0; pos <= der.length - 34; pos++) {
      if (der[pos] === 0x04 && der[pos + 1] === 0x20) {
        const cand = BigInt('0x' + der.subarray(pos + 2, pos + 34).toString('hex'));
        if (cand > 0n && cand < C.N && C.encodePoint(C.mul(cand, C.G)) === expectPubHex) {
          found = cand;
          break;
        }
      }
    }
    if (!found) throw new Error('无法从 SM2 PEM 私钥解析有效标量 d');
    d = found;
  } else if (typeof privKey === 'string' && SM3_HEX_RE.test(privKey.replace(/^0x/i, ''))) {
    d = BigInt('0x' + privKey.replace(/^0x/i, ''));
  } else {
    throw new Error('不支持的 SM2 私钥格式（需 PKCS#8 PEM、64 位 hex 或 bigint）');
  }
  if (d <= 0n || d >= C.N) throw new Error('SM2 私钥标量越界');
  return d;
}

/** 规范化并校验源头签名锚定（Source-Attested Commitment，堵死 Garbage-In） */
function normalizeSourceAttestation(att) {
  if (!att || typeof att !== 'object') throw new Error('sourceAttestation 必须为对象');
  const sourceType = String(att.sourceType || '').trim().toUpperCase();
  const docId = String(att.docId || '').trim();
  const docSm3Hash = String(att.docSm3Hash || '').trim().toLowerCase();
  const issuerSig = String(att.issuerSig || '').trim();
  const issuerPubKey = att.issuerPubKey ? String(att.issuerPubKey).trim() : null;
  if (!sourceType || !ALLOWED_ATTESTATION_TYPES.includes(sourceType)) {
    throw new Error(`sourceType 非法：仅支持 ${ALLOWED_ATTESTATION_TYPES.join('/')}`);
  }
  if (!docId || docId.length > 128) throw new Error('sourceAttestation.docId 必填且不超过 128 字符');
  if (!SM3_HEX_RE.test(docSm3Hash)) throw new Error('sourceAttestation.docSm3Hash 必须为 64 位 SM3 十六进制摘要');
  if (!issuerSig || issuerSig.length < 16) throw new Error('sourceAttestation.issuerSig 签章不能为空');
  if (issuerPubKey && gm.available) {
    const sigOk = gm.sm2Verify(issuerPubKey, docSm3Hash, issuerSig);
    if (!sigOk) throw new Error('sourceAttestation 源头签章 SM2 验签失败（疑似伪造原始凭证）');
  }
  const attestationDigest = C.hashHex(
    'carbonchain-hub/source-attestation/v1',
    sourceType,
    docId,
    docSm3Hash,
    issuerSig,
  );
  return {
    sourceType,
    docId,
    docSm3Hash,
    issuerSig,
    ...(issuerPubKey ? { issuerPubKey } : {}),
    attestationDigest,
  };
}

/** 校验公开包内的源头签名锚定 */
function verifySourceAttestation(att) {
  if (!att) return { ok: true, present: false, reason: '未附带源头锚定（可选字段）' };
  try {
    const norm = normalizeSourceAttestation(att);
    if (att.attestationDigest && String(att.attestationDigest).toLowerCase() !== norm.attestationDigest) {
      return { ok: false, present: true, reason: 'sourceAttestation 摘要不匹配（源头凭证字段被篡改）' };
    }
    return {
      ok: true,
      present: true,
      sigVerified: !!(norm.issuerPubKey && gm.available),
      attestationDigest: norm.attestationDigest,
      reason: norm.issuerPubKey ? '源头凭证 SM3 摘要与 SM2 签章验证通过' : '源头凭证 SM3 摘要与结构绑定验证通过',
    };
  } catch (e) {
    return { ok: false, present: true, reason: e.message };
  }
}

/** SM2-ECDH + SM3 KDF + AES-256-GCM 封装核查员授权解盲陷门（欧盟买家仍 100% 零知识不可见） */
function encryptAuditTrapdoor({ auditorPubKey, dppId, commitmentHex, actualIntensity, actualScaled, blindActual }) {
  const { point: auditorPt, hex: auditorPubKeyHex } = parseSm2PublicKeyPoint(auditorPubKey);
  const ephemPriv = C.randomScalar();
  const ephemPub = C.mul(ephemPriv, C.G);
  const ephemPubHex = C.encodePoint(ephemPub);
  const sharedPt = C.mul(ephemPriv, auditorPt);
  if (C.isZero(sharedPt)) throw new Error('ECDH 共享密钥点退化为无穷远点');
  const sharedAffine = C.toAffine(sharedPt);
  const aesKeyHex = C.sm3Hex(Buffer.concat([
    Buffer.from('carbonchain-hub/audit-trapdoor/v1|', 'utf8'),
    Buffer.from(C.HEX(sharedAffine.x), 'hex'),
    Buffer.from(C.HEX(sharedAffine.y), 'hex'),
    Buffer.from(ephemPubHex, 'hex'),
  ]));
  const aesKey = Buffer.from(aesKeyHex, 'hex');
  const iv = crypto.randomBytes(12);
  const aad = Buffer.from(`carbonchain-hub/audit-trapdoor-aad/v1|${dppId}|${String(commitmentHex).toUpperCase()}`, 'utf8');
  const plaintext = JSON.stringify({
    dppId: String(dppId),
    commitment: String(commitmentHex).toUpperCase(),
    actualIntensity: Number(actualIntensity),
    actualScaled: String(actualScaled),
    blindActual: String(blindActual),
  });
  const cipher = crypto.createCipheriv('aes-256-gcm', aesKey, iv);
  cipher.setAAD(aad);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return {
    version: 1,
    scheme: 'SM2-ECDH+SM3+AES-256-GCM',
    auditorPubKeyHex,
    ephemeralPubKey: ephemPubHex,
    iv: iv.toString('hex'),
    authTag: authTag.toString('hex'),
    ciphertext: ct.toString('hex'),
    aadDigest: C.sm3Hex(aad),
  };
}

/** 核查员凭私钥一键解盲 auditTrapdoor，并强制复核与公开承诺 cmActual 逐字节一致 */
function decryptAuditTrapdoor(dppProof, auditorPrivKey) {
  const pl = dppProof && dppProof.publicPayload ? dppProof.publicPayload : dppProof;
  const trap = pl && pl.auditTrapdoor;
  if (!trap || trap.version !== 1 || trap.scheme !== 'SM2-ECDH+SM3+AES-256-GCM') {
    throw new Error('证明包缺少合法的 auditTrapdoor（可审计零知识陷门）');
  }
  const d = parseSm2PrivateScalar(auditorPrivKey);
  const ephemPubPt = C.decodePoint(trap.ephemeralPubKey);
  const sharedPt = C.mul(d, ephemPubPt);
  if (C.isZero(sharedPt)) throw new Error('ECDH 共享点非法');
  const sharedAffine = C.toAffine(sharedPt);
  const aesKeyHex = C.sm3Hex(Buffer.concat([
    Buffer.from('carbonchain-hub/audit-trapdoor/v1|', 'utf8'),
    Buffer.from(C.HEX(sharedAffine.x), 'hex'),
    Buffer.from(C.HEX(sharedAffine.y), 'hex'),
    Buffer.from(String(trap.ephemeralPubKey).toUpperCase(), 'hex'),
  ]));
  const aesKey = Buffer.from(aesKeyHex, 'hex');
  const dppId = String(pl.dppId || '');
  const commitmentHex = String(pl.commitment || '').toUpperCase();
  const aad = Buffer.from(`carbonchain-hub/audit-trapdoor-aad/v1|${dppId}|${commitmentHex}`, 'utf8');
  if (trap.aadDigest && C.sm3Hex(aad) !== trap.aadDigest) {
    throw new Error('auditTrapdoor AAD 绑定校验失败（陷门可能被移花接木到其他护照）');
  }
  const decipher = crypto.createDecipheriv('aes-256-gcm', aesKey, Buffer.from(trap.iv, 'hex'));
  decipher.setAAD(aad);
  decipher.setAuthTag(Buffer.from(trap.authTag, 'hex'));
  let plain;
  try {
    plain = Buffer.concat([
      decipher.update(Buffer.from(trap.ciphertext, 'hex')),
      decipher.final(),
    ]).toString('utf8');
  } catch (e) {
    throw new Error('auditTrapdoor 解密失败：核查员私钥不匹配或密文/AAD 已被篡改');
  }
  const data = JSON.parse(plain);
  const commitPt = C.decodePoint(commitmentHex);
  const openOk = PD.open(commitPt, BigInt(data.actualScaled), BigInt(data.blindActual));
  if (!openOk) {
    throw new Error('解盲结果与公开承诺 cmActual 不一致（企业疑似提交虚假陷门明文）');
  }
  return {
    ok: true,
    dppId,
    actualIntensity: Number(data.actualIntensity),
    actualScaled: String(data.actualScaled),
    blindActual: String(data.blindActual),
    commitmentVerified: true,
    note: '核查员已通过授权解盲陷门复核明文强度，且与链上公开 Pedersen 承诺逐字节一致。',
  };
}

/**
 * 无状态构造 ZK-DPP 零知识证明包（HP-V3-03，支持可选 sourceAttestation 与 auditorPubKey）。
 */
function buildDppProof(p) {
  const dppId = String(p.dppId || cu.bizNo('DPP'));
  const embeddedIntensity = Number(p.embeddedIntensity);
  const thresholdIntensity = Number(p.thresholdIntensity);
  if (!Number.isFinite(embeddedIntensity) || embeddedIntensity < 0) {
    throw new Error('embeddedIntensity 必须为非负数字');
  }
  if (!Number.isFinite(thresholdIntensity) || thresholdIntensity <= 0) {
    throw new Error('thresholdIntensity 必须大于 0');
  }
  const actualScaled = BigInt(Math.round(embeddedIntensity * DPP_SCALE));
  const thresholdScaled = BigInt(Math.round(thresholdIntensity * DPP_SCALE));
  const maxVal = (1n << BigInt(DPP_BITS)) - 1n;
  if (actualScaled > maxVal || thresholdScaled > maxVal) {
    throw new Error('强度数值超出 32 位零知识证明范围');
  }
  const thresholdOk = actualScaled <= thresholdScaled;
  const marginScaled = thresholdOk ? (thresholdScaled - actualScaled) : 0n;

  const blindActual = p.blindActual !== undefined ? BigInt(p.blindActual) : C.randomScalar();
  const blindMargin = p.blindMargin !== undefined ? BigInt(p.blindMargin) : C.randomScalar();
  const cmActual = PD.commit(actualScaled, blindActual);
  const cmMargin = PD.commit(marginScaled, blindMargin);

  const actualRangeProof = RP.wireOnly(RP.prove(actualScaled, blindActual, cmActual, { bits: DPP_BITS }));
  const rangeProof = RP.wireOnly(RP.prove(marginScaled, blindMargin, cmMargin, { bits: DPP_BITS }));

  let linkProof = null;
  if (thresholdOk) {
    const D = C.sub(C.sub(C.mul(thresholdScaled, C.G), cmActual.commit), cmMargin.commit);
    const k = C.mod(-(blindActual + blindMargin), C.N);
    if (C.isZero(D) || !C.equals(D, C.mul(k, PD.H_EMISSION))) {
      throw new Error('ZK-DPP 差值链接证明自检失败：D ≠ k·H');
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

  const sourceAttestation = p.sourceAttestation ? normalizeSourceAttestation(p.sourceAttestation) : null;
  const auditTrapdoor = p.auditorPubKey
    ? encryptAuditTrapdoor({
      auditorPubKey: p.auditorPubKey,
      dppId,
      commitmentHex: cmActual.encode,
      actualIntensity: embeddedIntensity,
      actualScaled,
      blindActual,
    })
    : null;

  const publicPayload = {
    protocol: `${PROTOCOL_VERSION}:dpp-v3`,
    hashAlgorithm: 'SM3',
    dppId,
    cnCode: p.cnCode ? String(p.cnCode) : null,
    productName: p.productName ? String(p.productName) : null,
    batchNo: p.batchNo ? String(p.batchNo) : null,
    period: p.period ? String(p.period) : null,
    thresholdIntensity: Number(thresholdIntensity.toFixed(4)),
    thresholdOk,
    commitment: cmActual.encode,
    marginCommitment: cmMargin.encode,
    actualRangeProof,
    rangeProof,
    linkProof,
    sourceAttestation,
    auditTrapdoor,
  };
  publicPayload.publicDigest = C.hashHex(
    'carbonchain-hub/zk-dpp-public/v3',
    dppId,
    cmActual.encode,
    cmMargin.encode,
    String(publicPayload.thresholdIntensity),
    String(thresholdOk),
    actualRangeProof.digest,
    rangeProof.digest,
    linkProof ? `${linkProof.R}|${linkProof.s}` : 'NO_LINK',
    sourceAttestation ? sourceAttestation.attestationDigest : 'NO_ATTESTATION',
    auditTrapdoor ? `${auditTrapdoor.ephemeralPubKey}|${auditTrapdoor.authTag}|${auditTrapdoor.ciphertext}` : 'NO_TRAPDOOR',
  );

  return {
    publicPayload,
    privateWitness: {
      dppId,
      embeddedIntensity,
      actualScaled: actualScaled.toString(),
      blindActual: blindActual.toString(),
      blindMargin: blindMargin.toString(),
    },
  };
}

/**
 * 无状态验真 ZK-DPP 零知识证明包（支持验证双 IPA + Schnorr + sourceAttestation + publicDigest）。
 */
function verifyDppProof(dppProof) {
  const pl = dppProof && dppProof.publicPayload ? dppProof.publicPayload : dppProof;
  const checks = [];
  const push = (name, ok, detail) => checks.push({ name, pass: !!ok, detail });
  if (!pl || !pl.commitment || !pl.marginCommitment) {
    return { ok: false, reason: '缺少 ZK-DPP 承诺字段', checks };
  }
  try {
    const commitPt = C.decodePoint(pl.commitment);
    const marginPt = C.decodePoint(pl.marginCommitment);
    const va = pl.actualRangeProof ? RP.verify(pl.actualRangeProof, commitPt) : { ok: false, reason: '缺少 actualRangeProof' };
    const vm = pl.rangeProof ? RP.verify(pl.rangeProof, marginPt) : { ok: false, reason: '缺少 rangeProof' };
    push('实际强度 32 位 Bulletproofs v2 IPA 范围证明', va.ok, va.reason);
    push('合规裕度 32 位 Bulletproofs v2 IPA 范围证明', vm.ok, vm.reason);

    let linkOk = false;
    if (pl.thresholdOk) {
      if (pl.linkProof && pl.linkProof.version === 1 && SM3_HEX_RE.test(String(pl.linkProof.s || ''))) {
        const thresholdScaled = BigInt(Math.round(Number(pl.thresholdIntensity) * DPP_SCALE));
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
        linkOk = c !== 0n && !C.isZero(D) && !C.isZero(R) && s >= 0n && s < C.N
          && C.equals(C.mul(s, PD.H_EMISSION), C.add(R, C.mul(c, D)));
      }
      push('Fiat-Shamir SM3 Schnorr 阈值链接证明', linkOk, linkOk ? '绑定一致' : '链接证明无效或缺失');
    } else {
      push('超标批次不具备合规链接证明', !pl.linkProof, 'thresholdOk=false');
    }

    const attRes = verifySourceAttestation(pl.sourceAttestation);
    push('源头签名锚定（sourceAttestation）', attRes.ok, attRes.reason);

    let digestOk = true;
    if (pl.publicDigest) {
      const expectDigest = C.hashHex(
        'carbonchain-hub/zk-dpp-public/v3',
        pl.dppId,
        pl.commitment,
        pl.marginCommitment,
        String(pl.thresholdIntensity),
        String(Boolean(pl.thresholdOk)),
        pl.actualRangeProof ? pl.actualRangeProof.digest : '',
        pl.rangeProof ? pl.rangeProof.digest : '',
        pl.linkProof ? `${pl.linkProof.R}|${pl.linkProof.s}` : 'NO_LINK',
        pl.sourceAttestation ? pl.sourceAttestation.attestationDigest : 'NO_ATTESTATION',
        pl.auditTrapdoor ? `${pl.auditTrapdoor.ephemeralPubKey}|${pl.auditTrapdoor.authTag}|${pl.auditTrapdoor.ciphertext}` : 'NO_TRAPDOOR',
      );
      digestOk = expectDigest === pl.publicDigest;
      push('公开载荷 SM3 绑定摘要自洽', digestOk, digestOk ? `${expectDigest.slice(0, 16)}…` : '摘要失配（载荷被篡改）');
    }

    const ok = Boolean(pl.thresholdOk) && va.ok && vm.ok && linkOk && attRes.ok && digestOk;
    return {
      ok,
      thresholdOk: Boolean(pl.thresholdOk),
      actualRangeProofValid: va.ok,
      rangeProofValid: vm.ok,
      linkProofValid: linkOk,
      sourceAttestationValid: attRes.ok,
      hasAuditTrapdoor: Boolean(pl.auditTrapdoor),
      reason: ok
        ? 'ZK-DPP V3 验真通过（双 IPA + Schnorr + 源头锚定与公开摘要全绿）'
        : (checks.find((x) => !x.pass)?.detail || 'ZK-DPP 验真未通过'),
      checks,
    };
  } catch (e) {
    return { ok: false, reason: `ZK-DPP 验真异常：${e.message}`, checks };
  }
}

/**
 * 链主 Pedersen 多级前体同态聚合（Tier-N Roll-up，HP-V3-03）。
 * 数学原理：C_total = Σ (wᵢ · C_precursor,i) + w_self · C_self
 * 全程上下游仅交换公开承诺点与公开用量权重，互不暴露各自隐含碳单耗与盲化因子。
 *
 * @param {Array<{supplierId?:string, materialCode?:string, commitment:string, weight:number, actualRangeProof?:object}>} precursors
 * @param {{processName?:string, commitment:string, weight?:number, actualRangeProof?:object}} selfItem
 */
function aggregatePrecursorCommitments(precursors, selfItem) {
  if (!Array.isArray(precursors) || !precursors.length) {
    throw new Error('precursors 前体列表不能为空');
  }
  if (!selfItem || !selfItem.commitment) {
    throw new Error('selfItem.commitment（链主自身工艺承诺）必填');
  }
  const items = [];
  const pts = [];
  const weights = [];

  for (let i = 0; i < precursors.length; i++) {
    const p = precursors[i];
    const w = Number(p.weight);
    if (!Number.isFinite(w) || w <= 0) throw new Error(`第 ${i} 个前体权重 weight 必须为正数`);
    const pt = C.decodePoint(p.commitment);
    if (C.isZero(pt)) throw new Error(`第 ${i} 个前体承诺为无穷远点`);
    if (p.actualRangeProof) {
      const vr = RP.verify(p.actualRangeProof, pt);
      if (!vr.ok) throw new Error(`第 ${i} 个前体范围证明无效：${vr.reason}`);
    }
    const wScaled = BigInt(Math.round(w * PRECURSOR_WEIGHT_SCALE));
    if (wScaled <= 0n) throw new Error(`第 ${i} 个前体缩放后权重为 0`);
    pts.push(pt);
    weights.push(wScaled);
    items.push({
      role: 'PRECURSOR',
      supplierId: String(p.supplierId || `SUP-${i + 1}`),
      materialCode: String(p.materialCode || `MAT-${i + 1}`),
      commitment: C.encodePoint(pt),
      weight: Number(w.toFixed(4)),
      weightScaled: wScaled.toString(),
      actualRangeProof: p.actualRangeProof ? RP.wireOnly(p.actualRangeProof) : null,
    });
  }

  const selfW = selfItem.weight !== undefined ? Number(selfItem.weight) : 1;
  if (!Number.isFinite(selfW) || selfW <= 0) throw new Error('selfItem.weight 必须为正数');
  const selfPt = C.decodePoint(selfItem.commitment);
  if (C.isZero(selfPt)) throw new Error('selfItem.commitment 不能为无穷远点');
  if (selfItem.actualRangeProof) {
    const vr = RP.verify(selfItem.actualRangeProof, selfPt);
    if (!vr.ok) throw new Error(`链主自身工艺范围证明无效：${vr.reason}`);
  }
  const selfWScaled = BigInt(Math.round(selfW * PRECURSOR_WEIGHT_SCALE));
  pts.push(selfPt);
  weights.push(selfWScaled);

  const aggPt = PD.linearCombine(pts, weights);
  const aggregatedCommitment = C.encodePoint(aggPt);
  const selfNorm = {
    role: 'SELF_PROCESS',
    processName: String(selfItem.processName || 'FINAL_ASSEMBLY'),
    commitment: C.encodePoint(selfPt),
    weight: Number(selfW.toFixed(4)),
    weightScaled: selfWScaled.toString(),
    actualRangeProof: selfItem.actualRangeProof ? RP.wireOnly(selfItem.actualRangeProof) : null,
  };

  const digest = C.hashHex(
    'carbonchain-hub/precursor-rollup/v1',
    aggregatedCommitment,
    String(PRECURSOR_WEIGHT_SCALE),
    ...items.flatMap((x) => [x.supplierId, x.materialCode, x.commitment, x.weightScaled]),
    selfNorm.processName,
    selfNorm.commitment,
    selfNorm.weightScaled,
  );

  return {
    protocol: 'zkc-v3:precursor-rollup',
    hashAlgorithm: 'SM3',
    weightScale: PRECURSOR_WEIGHT_SCALE,
    intensityScale: DPP_SCALE,
    totalScale: PRECURSOR_WEIGHT_SCALE * DPP_SCALE,
    precursorCount: items.length,
    precursors: items,
    selfItem: selfNorm,
    aggregatedCommitment,
    digest,
    createdAt: new Date().toISOString(),
    privacyNotice: 'Pedersen 同态聚合已合成成品总承诺，上下游互不暴露隐含碳单耗与盲化因子。',
  };
}

/**
 * 无状态验真 Pedersen 多级前体同态聚合（任意第三方均可独立重算 MSM 验证）。
 */
function verifyPrecursorAggregation(agg) {
  const checks = [];
  const push = (name, ok, detail) => checks.push({ name, pass: !!ok, detail });
  if (!agg || !Array.isArray(agg.precursors) || !agg.precursors.length || !agg.selfItem || !agg.aggregatedCommitment) {
    return { ok: false, reason: '缺少前体同态聚合必要字段', checks };
  }
  try {
    const pts = [];
    const weights = [];
    for (let i = 0; i < agg.precursors.length; i++) {
      const p = agg.precursors[i];
      const pt = C.decodePoint(p.commitment);
      const wScaled = BigInt(p.weightScaled);
      if (C.isZero(pt) || wScaled <= 0n) {
        return { ok: false, reason: `第 ${i} 个前体承诺或权重非法`, checks };
      }
      if (p.actualRangeProof) {
        const vr = RP.verify(p.actualRangeProof, pt);
        push(`前体 #${i} (${p.supplierId}) 范围证明`, vr.ok, vr.reason);
        if (!vr.ok) return { ok: false, reason: `第 ${i} 个前体范围证明无效：${vr.reason}`, checks };
      }
      pts.push(pt);
      weights.push(wScaled);
    }

    const selfPt = C.decodePoint(agg.selfItem.commitment);
    const selfWScaled = BigInt(agg.selfItem.weightScaled);
    if (C.isZero(selfPt) || selfWScaled <= 0n) {
      return { ok: false, reason: '链主自身工艺承诺或权重非法', checks };
    }
    if (agg.selfItem.actualRangeProof) {
      const vr = RP.verify(agg.selfItem.actualRangeProof, selfPt);
      push('链主自身工艺范围证明', vr.ok, vr.reason);
      if (!vr.ok) return { ok: false, reason: `链主自身工艺范围证明无效：${vr.reason}`, checks };
    }
    pts.push(selfPt);
    weights.push(selfWScaled);

    const expectPt = PD.linearCombine(pts, weights);
    const actualPt = C.decodePoint(agg.aggregatedCommitment);
    const homomorphicOk = C.equals(expectPt, actualPt);
    push('Pedersen 同态线性组合 Σ(wᵢ·Cᵢ) + w_self·C_self == C_total', homomorphicOk,
      homomorphicOk ? `${agg.precursors.length} 个前体 + 自身工艺同态合成一致` : '同态合成点不匹配（前体承诺/权重/总承诺被篡改）');

    const expectDigest = C.hashHex(
      'carbonchain-hub/precursor-rollup/v1',
      agg.aggregatedCommitment,
      String(agg.weightScale || PRECURSOR_WEIGHT_SCALE),
      ...agg.precursors.flatMap((x) => [x.supplierId, x.materialCode, x.commitment, String(x.weightScaled)]),
      agg.selfItem.processName,
      agg.selfItem.commitment,
      String(agg.selfItem.weightScaled),
    );
    const digestOk = expectDigest === agg.digest;
    push('同态聚合包 SM3 摘要自洽', digestOk, digestOk ? `${expectDigest.slice(0, 16)}…` : '摘要失配');

    const ok = homomorphicOk && digestOk;
    return {
      ok,
      homomorphicValid: homomorphicOk,
      digestValid: digestOk,
      precursorCount: agg.precursors.length,
      reason: ok ? '多级前体 Pedersen 同态聚合验真通过' : (checks.find((x) => !x.pass)?.detail || '同态聚合验真失败'),
      checks,
    };
  } catch (e) {
    return { ok: false, reason: `同态聚合验真异常：${e.message}`, checks };
  }
}

/**
 * 将 ZK-DPP 核验视图轻量封装为 W3C Verifiable Credentials 2.0 JSON-LD（HP-V3.3-W2-CHAIN）。
 * ⚠ 严格白名单字段映射：绝不包含明文单耗、盲化因子或任何私密见证。
 */
function toW3cVerifiableCredential(dppView) {
  if (!dppView || typeof dppView !== 'object') {
    throw new Error('dppView 不能为空');
  }
  const dppId = String(dppView.dppId || dppView.id || 'DPP-UNKNOWN');
  const commitmentHex = String(dppView.commitment || dppView.commitmentHex || '');
  const marginCommitmentHex = dppView.marginCommitment ? String(dppView.marginCommitment) : null;
  const issuerId = dppView.entId
    ? `did:hanhai:enterprise:${Number(dppView.entId)}`
    : `did:hanhai:issuer:${C.sm3Hex(String(dppView.entName || dppId)).slice(0, 16)}`;
  const validFrom = dppView.createdAt
    ? new Date(dppView.createdAt).toISOString()
    : (dppView.verifiedAt ? new Date(dppView.verifiedAt).toISOString() : new Date().toISOString());
  const proofCreated = dppView.verifiedAt ? new Date(dppView.verifiedAt).toISOString() : new Date().toISOString();

  return {
    '@context': ['https://www.w3.org/ns/credentials/v2'],
    id: `urn:hanhai:vc:dpp:${dppId}`,
    type: ['VerifiableCredential', 'CarbonFootprintPassportCredential'],
    issuer: {
      id: issuerId,
      name: dppView.entName ? String(dppView.entName) : 'HANHAI Verified Issuer',
    },
    validFrom,
    credentialSubject: {
      id: `urn:hanhai:product:${dppView.cnCode || 'UNKNOWN'}:${dppView.batchNo || dppId}`,
      dppId,
      cnCode: dppView.cnCode ? String(dppView.cnCode) : null,
      productName: dppView.productName ? String(dppView.productName) : null,
      batchNo: dppView.batchNo ? String(dppView.batchNo) : null,
      period: dppView.period ? String(dppView.period) : null,
      quantityTon: dppView.quantityTon !== undefined && dppView.quantityTon !== null ? Number(dppView.quantityTon) : null,
      thresholdIntensityTco2ePerTon: dppView.thresholdIntensity !== undefined && dppView.thresholdIntensity !== null
        ? Number(dppView.thresholdIntensity)
        : null,
      thresholdCompliant: Boolean(dppView.thresholdOk),
      zeroKnowledgeCommitment: {
        curve: 'SM2',
        hashAlgorithm: 'SM3',
        commitmentHex,
        marginCommitmentHex,
      },
      sourceAttestation: dppView.sourceAttestation
        ? {
          sourceType: String(dppView.sourceAttestation.sourceType || ''),
          docId: String(dppView.sourceAttestation.docId || ''),
          docSm3Hash: String(dppView.sourceAttestation.docSm3Hash || ''),
          attestationDigest: dppView.sourceAttestation.attestationDigest || null,
        }
        : null,
      privacyNotice: 'Actual embedded carbon intensity and blinding factors are hidden via Zero-Knowledge Cryptography.',
    },
    proof: {
      type: 'Sm2BulletproofsV2Sm3Proof2026',
      created: proofCreated,
      proofPurpose: 'assertionMethod',
      verificationMethod: `${issuerId}#sm2-key-1`,
      cryptosuite: 'sm2-pedersen-bulletproofs-v2-ipa-sm3',
      proofValid: dppView.proofValid !== undefined ? Boolean(dppView.proofValid) : Boolean(dppView.ok),
      actualRangeProofValid: dppView.actualRangeProofValid !== undefined ? Boolean(dppView.actualRangeProofValid) : null,
      rangeProofValid: dppView.rangeProofValid !== undefined ? Boolean(dppView.rangeProofValid) : null,
      linkProofValid: dppView.linkProofValid !== undefined ? Boolean(dppView.linkProofValid) : null,
      chainAnchor: dppView.chain
        ? {
          anchored: Boolean(dppView.chainAnchored),
          txId: dppView.chain.txId || null,
          blockIndex: dppView.chain.blockIndex ?? null,
        }
        : null,
      proofDigest: C.hashHex(
        'carbonchain-hub/w3c-vc-v2/2026',
        dppId,
        commitmentHex,
        String(dppView.cnCode || ''),
        String(dppView.thresholdIntensity ?? ''),
        String(Boolean(dppView.thresholdOk)),
      ),
    },
  };
}

module.exports = {
  PROTOCOL_VERSION, DEFAULT_BITS,
  buildCommitment, verifyCommitment, authorizedDisclose,
  aggregate, periodProof,
  buildFormulaProof, buildFormulaProofFromValues, verifyFormulaProof, saveFormulaProof,
  saveCommitment, listCommitments, safeJson,
  issueDppPassport, listDppPassports, verifyDppPassport,
  /* HP-V3-03 新增：源头签名锚定、可审计零知识陷门与多级前体同态聚合 */
  normalizeSourceAttestation, verifySourceAttestation,
  encryptAuditTrapdoor, decryptAuditTrapdoor,
  buildDppProof, verifyDppProof,
  aggregatePrecursorCommitments, verifyPrecursorAggregation,
  /* HP-V3.3-W2-CHAIN 新增：W3C VC 2.0 JSON-LD 壳 */
  toW3cVerifiableCredential,
  selfTest,
};
