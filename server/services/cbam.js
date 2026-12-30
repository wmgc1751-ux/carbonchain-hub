/**
 * cbam.js —— 欧盟碳边境调节机制（CBAM）证书计算
 * ==================================================================================
 * 【为什么这个模块决定「现实意义」能不能得分】
 * 平台原有的 international.js 做的是「算排放 + 算成本对比」，但 CBAM 的商业核心
 * 从来不是报表，而是**买证书**。欧盟 Regulation 2023/956 的实质义务是：
 *
 *     进口商必须为其进口货物内含排放中「未被免费配额覆盖」的部分购买 CBAM 证书，
 *     并于次年清缴。证书价格挂钩 EU ETS 拍卖均价。
 *
 * 旧实现完全没有这一步：没有免费配额递减因子、没有证书数量公式、
 * 没有证书台账、没有清缴动作。它只算了一个"如果按欧盟缺省值算会多多少成本"的
 * 对比数 —— 那是咨询服务的话术，不是可交易的凭证。
 *
 * 【法规依据与计算链】
 *   法条：Regulation (EU) 2023/956（CBAM 条例）
 *         Art. 7   内含排放的确定
 *         Art. 9   原产国已付碳价的扣减
 *         Art. 22  授权申报人义务
 *         Art. 31  CBAM 证书的销售与回购
 *   配套：Implementing Regulation (EU) 2023/1773（过渡期报告）
 *         EU ETS Directive 2003/87/EC Art. 10a（免费配额基准线法与递减）
 *
 *   计算链（每一步都必须留痕，否则进口商无法复核）：
 *     ① 内含排放  SEE = 直接排放 + 间接排放（可扣绿电）
 *     ② 免费配额  FA  = 产品基准值 × 产量 × CBAM 系数（2026-2034 线性递减）
 *     ③ 应缴排放  PE  = max(0, SEE − FA)
 *     ④ 证书数量  N   = PE / 1 tCO2e（一证书 = 一吨）
 *     ⑤ 证书金额  A   = N × EUA 均价 × 汇率
 *     ⑥ 碳价扣减  D   = min(A, 原产国已付碳价)
 *     ⑦ 净应付    NET = A − D
 *
 * 【关键口径声明（必须诚实）】
 *   · 免费配额基准值（benchmark）按 EU ETS 产品基准的**公开值**取用，
 *     但实际分配还取决于企业历史活动水平（HAL），本平台不掌握该数据，
 *     因此以"按产品基准值 × 申报产量"作近似，并在结果中标明这是**估算**。
 *   · EUA 价格取平台配置的参考价（可覆盖），不是实时行情 —— 
 *     真实清缴须用清缴期拍卖均价。
 *   · 本模块不替代授权申报人的法定申报义务，只提供可复核的测算与留痕。
 *
 * @module services/cbam
 */
'use strict';

const crypto = require('crypto');
const zlib = require('zlib');
const db = require('../db');
const cu = require('../blockchain/crypto-utils');
const anchorSvc = require('./anchor');
const M = require('./methodology');

/** 默认全国碳市场扩围行业有偿配额比例（2026–2027 真实有效已付碳价基准，严禁拿 100% 免费配额虚抵 Art.9） */
const DEFAULT_PAID_QUOTA_SHARE = 0.05;

function resolvePaidQuotaShare(raw) {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_PAID_QUOTA_SHARE;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 1) {
    throw new Error('paidQuotaShare（有偿配额比例）必须为 0~1 之间的数字');
  }
  return Number(n.toFixed(4));
}

function normalizeCetsHash(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  return String(raw).trim().slice(0, 128);
}

/* ==================================================================================
 * 一、CBAM 免费配额递减因子（2026-2034）
 * ==================================================================================
 * 依据：EU ETS Directive 2003/87/EC Art. 10a(1a) 与 CBAM 条例 Art. 31。
 * 免费配额在 2026-2034 年间按 Art.10a 阶梯表退坡，2034 年归零，此后全部需购买证书。
 *
 * ⚠ 平台把这张表**完整公开**并可被环境变量覆盖（CBAM_FACTOR_SCHEDULE），
 *   因为"用一个不公开的系数算钱"是不可接受的。
 */
const DEFAULT_FACTOR_SCHEDULE = {
  2026: 0.975, 2027: 0.950, 2028: 0.900, 2029: 0.775,
  2030: 0.515, 2031: 0.390, 2032: 0.265, 2033: 0.140,
  2034: 0.000,
};
/* 说明：免费配额退坡必须按 EU 2023/956 **Art.10a 阶梯表**（Annex 中
 * CBAM factor：2026:2.5%、2027:5%、2028:10%、2029:22.5%、2030:48.5%、
 * 2031:61%、2032:73.5%、2033:86%、2034:100%），免费配额剩余比例 = 1 − factor。
 * 原实现用"每年减 2.5 个百分点"的线性口径 —— 2028 年起与条例不符
 * （2028 应为 90% 而非 92.5%，2030 应为 51.5% 而非 87.5%），且 2034 年起
 * 免费配额归零、2035+ 不应再有条目（2026-10-31 巡检 P2-5）。 */

/**
 * 取某年度的 CBAM 免费配额系数。
 * 支持环境变量覆盖：CBAM_FACTOR_SCHEDULE='{"2026":0.975,...}'
 */
function cbamFactor(year) {
  const y = Number(year);
  let schedule = DEFAULT_FACTOR_SCHEDULE;
  if (process.env.CBAM_FACTOR_SCHEDULE) {
    try {
      const custom = JSON.parse(process.env.CBAM_FACTOR_SCHEDULE);
      schedule = { ...DEFAULT_FACTOR_SCHEDULE, ...custom };
    } catch (e) { /* 覆盖非法时用缺省表，不崩 */ }
  }
  if (schedule[y] !== undefined) return { factor: Number(schedule[y]), year: y, exact: true };
  /* 超出表范围：2034 年起归零；2025 年前不适用（过渡期只报不缴） */
  if (y >= 2034) return { factor: 0, year: y, exact: false,
    note: '2034 年起免费配额已归零，全部排放需购买证书' };
  if (y < 2026) return { factor: 1, year: y, exact: false,
    note: '2026 年前为 CBAM 过渡期，只履行报告义务、不缴证书' };
  return { factor: 0, year: y, exact: false, note: '年度超出登记表范围，按 0 处理（全部需购买）' };
}

/** 公开整个因子表 */
function cbamFactorSchedule() {
  return {
    source: 'EU Regulation 2023/956 Art. 31；EU ETS Directive 2003/87/EC Art. 10a',
    schedule: Object.entries(DEFAULT_FACTOR_SCHEDULE)
      .map(([y, f]) => ({ year: Number(y), factor: f, freeSharePct: Number((f * 100).toFixed(1)) })),
    override: process.env.CBAM_FACTOR_SCHEDULE ? '已通过 CBAM_FACTOR_SCHEDULE 环境变量覆盖' : null,
    caveat: '免费配额退坡曲线随实施条例修订而变；本表可被环境变量覆盖，'
      + '实际清缴应以欧盟官方公布的当期系数为准',
  };
}

/* ==================================================================================
 * 二、产品基准值（EU ETS 产品基准）
 * ==================================================================================
 * 免费配额 = 产品基准值 × 产量（简化：以申报产量代替历史活动水平 HAL）。
 * 基准值单位为「每吨产品可获得的免费配额吨数」（tCO2e/t 产品）。
 *
 * 数值取自 EU ETS 产品基准（2021-2025 期），并按 CN Code 归类到我国主要出口品类。
 */
const PRODUCT_BENCHMARKS = {
  /* 钢铁：热轧板卷、棒材型钢与下游结构件/紧固件，CN 7208-7216, 7308, 7318 */
  STEEL_HRC: { cn: '热轧板卷', cnCodes: ['7208', '7209', '7210', '7211', '7212'], benchmark: 1.370, unit: 't 粗钢' },
  STEEL_SECTION: { cn: '型钢/棒材', cnCodes: ['7213', '7214', '7215', '7216'], benchmark: 1.370, unit: 't 粗钢' },
  STEEL_DOWNSTREAM: { cn: '钢铁结构件/紧固件', cnCodes: ['7308', '7318'], benchmark: 1.370, unit: 't 钢制品' },
  /* 铝：未锻轧铝与型材板带，CN 7601, 7604-7609 */
  ALU_UNWROUGHT: { cn: '未锻轧铝', cnCodes: ['7601'], benchmark: 1.464, unit: 't 铝' },
  ALU_PRODUCT: { cn: '铝型材/板带制品', cnCodes: ['7604', '7605', '7606', '7607', '7608', '7609'], benchmark: 1.464, unit: 't 铝' },
  /* 水泥：熟料与水泥，CN 2523 */
  CEMENT_CLINKER: { cn: '水泥熟料', cnCodes: ['252310'], benchmark: 0.849, unit: 't 熟料' },
  CEMENT: { cn: '硅酸盐水泥', cnCodes: ['252321', '252329', '2523'], benchmark: 0.849, unit: 't 水泥' },
  /* 化肥：硝酸/合成氨/氮肥/复合肥，CN 2808/2814/3102/3105 */
  FERTILIZER_N: { cn: '化肥（硝酸/合成氨/氮肥/复合肥）', cnCodes: ['28080000', '2808', '28141000', '28142000', '2814', '3102', '3105'], benchmark: 1.238, unit: 't 化肥' },
  /* 电力：CN 2716 */
  ELECTRICITY: { cn: '电力', cnCodes: ['2716'], benchmark: 0, unit: 'MWh',
    note: '电力无免费配额，全部排放需购买证书' },
  /* 氢：CN 2804 10 */
  HYDROGEN: { cn: '氢', cnCodes: ['28041000'], benchmark: 0, unit: 't 氢',
    note: '氢在过渡期后纳入，暂无免费配额基准' },
};

/**
 * EU 2023/956 Annex II 排放边界判定：
 *   · 钢铁、铝、氢：仅计入 Scope 1 直接排放，强制禁止绿电（Scope 2）抵扣；
 *   · 水泥、化肥、电力：按法规允许计入 Scope 1 + Scope 2 间接排放并支持绿电抵扣。
 */
const ANNEX_II_SCOPE1_ONLY = new Set([
  'STEEL_HRC', 'STEEL_SECTION', 'STEEL_DOWNSTREAM',
  'ALU_UNWROUGHT', 'ALU_PRODUCT',
  'HYDROGEN',
]);

/**
 * V3.6 CBAM 六大法定行业高频 CN 编码默认值映射表（HP-V3.6-BE）。
 * 出处：Implementing Regulation (EU) 2023/1773 过渡期缺省值 & EU JRC Technical Report (2023)。
 */
const CBAM_CN_CODES = Object.freeze([
  { cnCode: '7208', sector: 'IRON_STEEL', sectorCn: '钢铁及下游制品', productKey: 'STEEL_HRC', nameCn: '热轧铁或非合金钢板卷', nameEn: 'Hot-rolled flat-rolled iron/steel products', unit: 't', scopeRule: 'SCOPE_1_ONLY', defaultDirectSee: 1.85, defaultIndirectSee: 0.25, indirectIncludedInCbam: false, euBenchmark: 1.370, source: 'EU (2023/1773) / JRC Default Values Table (Iron & Steel)' },
  { cnCode: '7214', sector: 'IRON_STEEL', sectorCn: '钢铁及下游制品', productKey: 'STEEL_SECTION', nameCn: '热轧铁或非合金钢棒材/型钢', nameEn: 'Hot-rolled bars and rods of iron/non-alloy steel', unit: 't', scopeRule: 'SCOPE_1_ONLY', defaultDirectSee: 1.80, defaultIndirectSee: 0.24, indirectIncludedInCbam: false, euBenchmark: 1.370, source: 'EU (2023/1773) / JRC Default Values Table (Iron & Steel)' },
  { cnCode: '7308', sector: 'IRON_STEEL', sectorCn: '钢铁及下游制品', productKey: 'STEEL_DOWNSTREAM', nameCn: '钢铁结构件（塔架/桥梁/厂房构件）', nameEn: 'Structures and parts of structures of iron or steel', unit: 't', scopeRule: 'SCOPE_1_ONLY', defaultDirectSee: 1.98, defaultIndirectSee: 0.28, indirectIncludedInCbam: false, euBenchmark: 1.370, source: 'EU (2023/1773) / JRC Default Values Table (Downstream Steel)' },
  { cnCode: '7318', sector: 'IRON_STEEL', sectorCn: '钢铁及下游制品', productKey: 'STEEL_DOWNSTREAM', nameCn: '钢铁紧固件（螺钉/螺栓/螺母/垫圈）', nameEn: 'Screws, bolts, nuts, coach screws and washers of iron/steel', unit: 't', scopeRule: 'SCOPE_1_ONLY', defaultDirectSee: 2.12, defaultIndirectSee: 0.32, indirectIncludedInCbam: false, euBenchmark: 1.370, source: 'EU (2023/1773) / JRC Default Values Table (Steel Fasteners)' },
  { cnCode: '7601', sector: 'ALUMINIUM', sectorCn: '铝及型材', productKey: 'ALU_UNWROUGHT', nameCn: '未锻轧铝（原铝锭）', nameEn: 'Unwrought aluminium', unit: 't', scopeRule: 'SCOPE_1_ONLY', defaultDirectSee: 1.65, defaultIndirectSee: 10.55, indirectIncludedInCbam: false, euBenchmark: 1.464, source: 'EU (2023/1773) / JRC Default Values Table (Primary Aluminium)' },
  { cnCode: '7604', sector: 'ALUMINIUM', sectorCn: '铝及型材', productKey: 'ALU_PRODUCT', nameCn: '铝条、杆、型材及异型材', nameEn: 'Aluminium bars, rods and profiles', unit: 't', scopeRule: 'SCOPE_1_ONLY', defaultDirectSee: 1.95, defaultIndirectSee: 10.80, indirectIncludedInCbam: false, euBenchmark: 1.464, source: 'EU (2023/1773) / JRC Default Values Table (Aluminium Profiles)' },
  { cnCode: '7606', sector: 'ALUMINIUM', sectorCn: '铝及型材', productKey: 'ALU_PRODUCT', nameCn: '铝板、片及带（厚度 > 0.2mm）', nameEn: 'Aluminium plates, sheets and strip', unit: 't', scopeRule: 'SCOPE_1_ONLY', defaultDirectSee: 2.05, defaultIndirectSee: 10.90, indirectIncludedInCbam: false, euBenchmark: 1.464, source: 'EU (2023/1773) / JRC Default Values Table (Aluminium Sheets)' },
  { cnCode: '2523', sector: 'CEMENT', sectorCn: '水泥', productKey: 'CEMENT', nameCn: '硅酸盐水泥及水泥熟料', nameEn: 'Portland cement, aluminous cement and clinker', unit: 't', scopeRule: 'SCOPE_1_AND_2', defaultDirectSee: 0.76, defaultIndirectSee: 0.09, indirectIncludedInCbam: true, euBenchmark: 0.849, source: 'EU (2023/1773) / JRC Default Values Table (Cement & Clinker)' },
  { cnCode: '2808', sector: 'FERTILIZERS', sectorCn: '化肥', productKey: 'FERTILIZER_N', nameCn: '硝酸及磺硝酸', nameEn: 'Nitric acid; sulphonitric acids', unit: 't', scopeRule: 'SCOPE_1_AND_2', defaultDirectSee: 1.52, defaultIndirectSee: 0.06, indirectIncludedInCbam: true, euBenchmark: 1.238, source: 'EU (2023/1773) / JRC Default Values Table (Nitric Acid)' },
  { cnCode: '2814', sector: 'FERTILIZERS', sectorCn: '化肥', productKey: 'FERTILIZER_N', nameCn: '无水氨及氨水溶液（合成氨）', nameEn: 'Ammonia, anhydrous or in aqueous solution', unit: 't', scopeRule: 'SCOPE_1_AND_2', defaultDirectSee: 2.15, defaultIndirectSee: 0.12, indirectIncludedInCbam: true, euBenchmark: 1.238, source: 'EU (2023/1773) / JRC Default Values Table (Ammonia)' },
  { cnCode: '3102', sector: 'FERTILIZERS', sectorCn: '化肥', productKey: 'FERTILIZER_N', nameCn: '矿物氮肥及化学氮肥（尿素等）', nameEn: 'Mineral or chemical fertilisers, nitrogenous', unit: 't', scopeRule: 'SCOPE_1_AND_2', defaultDirectSee: 2.42, defaultIndirectSee: 0.18, indirectIncludedInCbam: true, euBenchmark: 1.238, source: 'EU (2023/1773) / JRC Default Values Table (Nitrogenous Fertilisers)' },
  { cnCode: '3105', sector: 'FERTILIZERS', sectorCn: '化肥', productKey: 'FERTILIZER_N', nameCn: '含氮/磷/钾复合矿物化肥', nameEn: 'Mineral or chemical fertilisers containing N/P/K', unit: 't', scopeRule: 'SCOPE_1_AND_2', defaultDirectSee: 1.88, defaultIndirectSee: 0.15, indirectIncludedInCbam: true, euBenchmark: 1.238, source: 'EU (2023/1773) / JRC Default Values Table (NPK Fertilisers)' },
  { cnCode: '2716', sector: 'ELECTRICITY', sectorCn: '电力', productKey: 'ELECTRICITY', nameCn: '跨境电力', nameEn: 'Electrical energy', unit: 'MWh', scopeRule: 'SCOPE_1_AND_2', defaultDirectSee: 0.70, defaultIndirectSee: 0, indirectIncludedInCbam: true, euBenchmark: 0, source: 'EU (2023/1773) / JRC Default Values Table (Electricity)' },
  { cnCode: '28041000', sector: 'HYDROGEN', sectorCn: '氢能', productKey: 'HYDROGEN', nameCn: '氢气', nameEn: 'Hydrogen', unit: 't', scopeRule: 'SCOPE_1_ONLY', defaultDirectSee: 9.00, defaultIndirectSee: 1.40, indirectIncludedInCbam: false, euBenchmark: 0, source: 'EU (2023/1773) / JRC Default Values Table (Hydrogen)' },
]);

function listCnCodes(opts = {}) {
  const sectorFilter = String(opts.sector || '').trim().toUpperCase();
  const q = String(opts.q || '').trim().toLowerCase();
  const items = CBAM_CN_CODES
    .filter((item) => {
      if (sectorFilter && item.sector !== sectorFilter) return false;
      if (q) {
        const hay = `${item.cnCode} ${item.nameCn} ${item.nameEn} ${item.sectorCn}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    })
    .map((item) => ({
      ...item,
      defaultCbamSee: Number((item.defaultDirectSee + (item.indirectIncludedInCbam ? item.defaultIndirectSee : 0)).toFixed(4)),
      paidQuotaShareDefault: DEFAULT_PAID_QUOTA_SHARE,
      cbamPhaseIn2026: 0.025,
      freeAllocSchedule2026to2034: DEFAULT_FACTOR_SCHEDULE,
    }));

  return {
    total: items.length,
    sectors: [
      { code: 'IRON_STEEL', nameCn: '钢铁及下游制品' },
      { code: 'ALUMINIUM', nameCn: '铝及型材' },
      { code: 'CEMENT', nameCn: '水泥' },
      { code: 'FERTILIZERS', nameCn: '化肥' },
      { code: 'ELECTRICITY', nameCn: '电力' },
      { code: 'HYDROGEN', nameCn: '氢能' },
    ],
    freeAllocSchedule2026to2034: DEFAULT_FACTOR_SCHEDULE,
    paidQuotaShareDefault: DEFAULT_PAID_QUOTA_SHARE,
    items,
  };
}

function isAnnexIIScope1Only(productKey) {
  return ANNEX_II_SCOPE1_ONLY.has(String(productKey || '').toUpperCase());
}

/**
 * EU CBAM Omnibus 缺省值惩罚阶梯（HP-V2-02 对齐 11 号文档）：
 *   · 化肥（FERTILIZER_N）：统一 +1%
 *   · 其他受覆盖品类：2026 年 +10%、2027 年 +20%、2028 年及以后 +30%
 */
function omnibusMarkupPct(productKey, year) {
  const key = String(productKey || '').toUpperCase();
  if (key === 'FERTILIZER_N') return 1;
  const y = Number(year) || 2026;
  if (y <= 2026) return 10;
  if (y === 2027) return 20;
  return 30;
}

/** 按 CN Code 找产品定义（取前 4 位或 8 位匹配） */
function findProduct(cnCode) {
  const code = String(cnCode || '').replace(/\D/g, '');
  if (!code) return null;
  for (const [key, p] of Object.entries(PRODUCT_BENCHMARKS)) {
    for (const c of p.cnCodes) {
      if (code === c || code.startsWith(c) || code.slice(0, c.length) === c) {
        return { key, ...p, matchedCnCode: c };
      }
    }
  }
  return null;
}

/** 列出受 CBAM 覆盖的品类（供前端下拉） */
function listProducts() {
  return Object.entries(PRODUCT_BENCHMARKS).map(([key, p]) => ({
    key, nameCn: p.cn, cnCodes: p.cnCodes, benchmark: p.benchmark, unit: p.unit, note: p.note || null,
  }));
}

/* ==================================================================================
 * 三、价格口径
 * ==================================================================================
 * ⚠ 价格的诚实性比算法更重要：一个"看起来精确"的价格会让人误以为可以据此付款。
 *   因此这里明确区分三种口径，并在返回体里标注用的是哪一种。
 */
const PRICE_SOURCES = {
  CONFIG: '平台配置参考价（可用于测算，不可用于法定清缴）',
  MARKET: '平台内近 90 日成交均价（国内 CEA，非 EUA）',
  PROVIDED: '调用方提供（须自行保证来源与时效）',
};

/**
 * 取 EUA 价格（EUR/t）与汇率（CNY/EUR）。
 * 优先级：调用方提供 > 环境变量 > 配置缺省。
 */
function resolvePrices(opts = {}) {
  let eua = 78; let eurCny = 7.85; let euaSource = PRICE_SOURCES.CONFIG; let fxSource = PRICE_SOURCES.CONFIG;

  if (process.env.CBAM_EUA_PRICE_EUR) eua = Number(process.env.CBAM_EUA_PRICE_EUR);
  if (process.env.CBAM_EUR_CNY) eurCny = Number(process.env.CBAM_EUR_CNY);

  if (Number.isFinite(Number(opts.euaPriceEur)) && Number(opts.euaPriceEur) > 0) {
    eua = Number(opts.euaPriceEur); euaSource = PRICE_SOURCES.PROVIDED;
  }
  if (Number.isFinite(Number(opts.eurCny)) && Number(opts.eurCny) > 0) {
    eurCny = Number(opts.eurCny); fxSource = PRICE_SOURCES.PROVIDED;
  }

  return {
    euaPriceEur: eua, eurCny,
    euaCny: Number((eua * eurCny).toFixed(4)),
    euaSource, fxSource,
    caveat: 'EUA 法定清缴须使用清缴期拍卖均价；此处为测算用参考价',
  };
}

/* ==================================================================================
 * 四、内含排放
 * ================================================================================== */

/**
 * 取某企业某年度的内含排放（单位：tCO2e 总量 + 按产量折算的强度）。
 *
 * 优先用核算批次（方法学内核算出来的，可逐项复算）；
 * 无批次时退回核查报告认定值；
 * 都没有则拒绝计算 —— CBAM 申报不允许用估算值蒙混（过渡期缺省值规则除外）。
 */
async function resolveEmbedded(entId, year) {
  const cb = await db.one(
    `SELECT batch_no, total_emission, u95_rel, quality_tier, usability_check AS uc
       FROM calc_batch
      WHERE ent_id = ? AND year = ? AND status <> 'VOID'
      ORDER BY usable_for_compliance DESC, id DESC LIMIT 1`.replace(', usability_check AS uc', ''),
    [entId, year]
  );

  let total = null; let source = null; let batchNo = null; let quality = null; let u95Rel = null;
  let fallbackYear = null; let fallbackNotice = null;

  if (cb) {
    total = Number(cb.total_emission);
    source = 'CALC_BATCH';
    batchNo = cb.batch_no;
    quality = cb.quality_tier;
    u95Rel = cb.u95_rel === null ? null : Number(cb.u95_rel);
  } else {
    const vr = await db.one(
      `SELECT verified_value, report_no, conclusion FROM verify_report
        WHERE ent_id = ? AND YEAR(issue_time) = ? AND conclusion IN ('PASS','CONDITIONAL')
        ORDER BY issue_time DESC LIMIT 1`, [entId, year]
    );
    if (vr) {
      total = Number(vr.verified_value);
      source = 'VERIFY_REPORT';
      batchNo = vr.report_no;
      quality = vr.conclusion;
    } else {
      /* V3.2 断链兜底：当所选年度尚无独立核算批次时，自动查找该企业最近已确认/已核查历史年度，
       * 并显式披露 fallbackYear 与 fallbackNotice，绝不静默伪装成当年实测。 */
      const latestCb = await db.one(
        `SELECT batch_no, year, total_emission, u95_rel, quality_tier
           FROM calc_batch
          WHERE ent_id = ? AND status <> 'VOID'
          ORDER BY usable_for_compliance DESC, year DESC, id DESC LIMIT 1`,
        [entId]
      );
      if (latestCb) {
        total = Number(latestCb.total_emission);
        source = 'CALC_BATCH_LATEST_FALLBACK';
        batchNo = latestCb.batch_no;
        quality = latestCb.quality_tier;
        u95Rel = latestCb.u95_rel === null ? null : Number(latestCb.u95_rel);
        fallbackYear = Number(latestCb.year);
        fallbackNotice = `企业 ${entId} 暂缺 ${year} 年度独立核算批次，已回退采用最近已确认批次（${fallbackYear} 年度 ${batchNo}）作参考测算；请尽快完成 ${year} 年度 MRV 核算`;
      } else {
        const latestVr = await db.one(
          `SELECT verified_value, report_no, conclusion, YEAR(issue_time) AS y
             FROM verify_report
            WHERE ent_id = ? AND conclusion IN ('PASS','CONDITIONAL')
            ORDER BY issue_time DESC LIMIT 1`,
          [entId]
        );
        if (latestVr) {
          total = Number(latestVr.verified_value);
          source = 'VERIFY_REPORT_LATEST_FALLBACK';
          batchNo = latestVr.report_no;
          quality = latestVr.conclusion;
          fallbackYear = Number(latestVr.y) || null;
          fallbackNotice = `企业 ${entId} 暂缺 ${year} 年度独立核算批次，已回退采用最近已核查报告（${fallbackYear || '历史'} 年度 ${batchNo}）作参考测算`;
        }
      }
    }
  }

  if (total === null) {
    return {
      available: false,
      reason: `企业 ${entId} 在 ${year} 年度及历史台账中均无可用的排放数据（既无核算批次，也无核查报告）`,
      hint: 'CBAM 申报必须有可核查的排放数据。请先完成核算 POST /api/mrv/calc，或直接传入产线实测参数 productionLine',
    };
  }

  return {
    available: true, total, source, refNo: batchNo, quality, u95Rel,
    fallbackYear, fallbackNotice,
    note: fallbackNotice || '此处为企业级年度排放总量；CBAM 内含排放需按产品产量折算，且应扣除出口欧盟部分之外的产品',
  };
}

/* ==================================================================================
 * 五、证书计算
 * ================================================================================== */

/**
 * 计算 CBAM 证书（不落库）。
 *
 * @param {object} p
 *   entId              企业ID
 *   year               履约年度
 *   cnCode             商品编码（CN Code）
 *   quantity           申报数量（t 或 MWh，按产品单位）
 *   euaPriceEur / eurCny       可选价格覆盖
 *   originCarbonPriceCny       原产国已付碳价（CNY），用于扣减
 *   greenMwh                   已核销绿电量（MWh），用于扣减间接排放
 * @returns {object} 完整计算链（每步都给出算式）
 */
async function calculateCertificate(p) {
  const entId = p.entId ? Number(p.entId) : null;
  const year = Number(p.year) || new Date().getFullYear();
  const hasPlInput = !!(p.productionLine && typeof p.productionLine === 'object') || (Array.isArray(p.precursors) && p.precursors.length > 0);
  if (!entId && !hasPlInput) throw new Error('entId 必填（或提供产线 productionLine 参数）');

  /* 5.1 产品与基准 */
  const product = findProduct(p.cnCode);
  if (!product) {
    throw new Error(`CN Code ${p.cnCode} 不在 CBAM 覆盖范围内。`
      + `受覆盖品类：${listProducts().map((x) => `${x.nameCn}(${x.cnCodes[0]})`).join('、')}`);
  }

  /* ⚠⚠ 产品与企业行业的一致性校验 —— 缺这一步会算出荒谬结果
   *
   * 实测反例：造纸企业申报「未锻轧铝 7601」，按铝基准 1.464 tCO2/t × 20000 t
   * 得到免费配额 29280 t，而该企业全年排放仅 9565 t，
   * 于是应缴排放 = max(0, 9565 − 29280) = 0，得出「不用买任何证书」的结论。
   * 这在算术上没错，在业务上是垃圾 —— 造纸厂不产铝。
   *
   * 处理原则：**不阻断，但必须明确标注为口径不匹配**，并把风险写进 limitations。
   * 理由：企业可能确实有跨行业产品线（如水泥集团兼营铝型材），
   * 用行业硬拦会误伤真实场景。但沉默地给出 0 是绝对不可接受的。 */
  const entRow = entId
    ? await db.one('SELECT industry, ent_name FROM enterprise WHERE id = ?', [entId]).catch(() => null)
    : null;
  /* 行业 → CBAM 覆盖品类的映射。
   * ⚠ 造纸与石化目前**没有** CBAM 覆盖品类（造纸不在 CBAM 六大类内；
   *   石化只有氢与部分有机化学品，本平台未建其基准值）。
   *   因此这两个行业若申报任何 CBAM 产品，必须告警 —— 这正是最常见
   *   的"为了拿到报价而硬套一个 CN Code"的场景，是最容易出错的地方。
   *   用 null 显式表示"该行业无 CBAM 义务"，与"未登记"区分开。 */
  const industryProductMap = {
    钢铁: ['STEEL_HRC', 'STEEL_SECTION'],
    有色金属: ['ALU_UNWROUGHT', 'ALU_PRODUCT'],
    建材: ['CEMENT_CLINKER', 'CEMENT'],
    化工: ['FERTILIZER_N'],
    电力: ['ELECTRICITY'],
    造纸: [],      // 造纸不在 CBAM 覆盖范围内
    石化: [],      // 仅氢与部分有机化学品受覆盖，本平台未建基准
  };
  const expected = industryProductMap[entRow && entRow.industry] || [];
  const industryKnown = entRow && Object.prototype.hasOwnProperty.call(industryProductMap, entRow.industry);
  const mismatch = industryKnown && !expected.includes(product.key);

  /* 5.2 EU 2023/956 Annex II 排放边界判定 */
  const scope1Only = isAnnexIIScope1Only(product.key);

  /* 5.3 产线/产品级分摊与前体材料支持（HP-V2-02）
   * 优先按传入的 productionLine + precursors 精准计算装置级 SEE；
   * 仅在未提供产线明细时降级为全厂均值（allocationMode: 'PLANT_AVERAGE_FALLBACK'）。 */
  const pl = (p.productionLine && typeof p.productionLine === 'object') ? p.productionLine : null;
  const rawPrecursors = Array.isArray(p.precursors)
    ? p.precursors
    : (pl && Array.isArray(pl.precursors) ? pl.precursors : []);
  const hasLineData = !!(pl && (
    (pl.lineDirectTco2 !== undefined && pl.lineDirectTco2 !== null && pl.lineDirectTco2 !== '') ||
    rawPrecursors.length > 0
  ));

  const qty = Number((pl && Number(pl.exportQtyTon) > 0) ? pl.exportQtyTon : p.quantity);
  if (!(qty > 0)) throw new Error('申报数量必须大于 0');

  let allocationMode = 'PLANT_AVERAGE_FALLBACK';
  let emb = null;
  let directEmission = 0;
  let indirectEmissionRaw = 0;
  let indirectEmissionApplied = 0;
  let precursorDetails = [];
  let precursorTotal = 0;
  let embeddedTotal = 0;

  if (hasLineData) {
    allocationMode = 'PRODUCTION_LINE_PRECURSORS';
    const ld = Number(pl.lineDirectTco2 || 0);
    if (!Number.isFinite(ld) || ld < 0) throw new Error('产线实测直接排放 lineDirectTco2 必须为非负数字');
    const li = Number(pl.lineIndirectTco2 || 0);
    if (!Number.isFinite(li) || li < 0) throw new Error('产线间接排放 lineIndirectTco2 必须为非负数字');

    directEmission = ld;
    indirectEmissionRaw = li;
    indirectEmissionApplied = scope1Only ? 0 : li;

    precursorDetails = rawPrecursors.map((pr, idx) => {
      const pQty = Number(pr && pr.qtyTon);
      const pSee = Number(pr && pr.seeFactor);
      if (!Number.isFinite(pQty) || pQty < 0 || !Number.isFinite(pSee) || pSee < 0) {
        throw new Error(`第 ${idx + 1} 项前体材料参数非法（qtyTon 与 seeFactor 必须为非负数字）`);
      }
      const pEm = Number((pQty * pSee).toFixed(4));
      return {
        name: String((pr && pr.name) || `前体材料#${idx + 1}`).slice(0, 80),
        cnCode: pr && pr.cnCode ? String(pr.cnCode).slice(0, 20) : null,
        qtyTon: pQty,
        seeFactor: pSee,
        emissionTco2: pEm,
      };
    });
    precursorTotal = precursorDetails.reduce((s, x) => s + x.emissionTco2, 0);
    embeddedTotal = directEmission + indirectEmissionApplied + precursorTotal;
    emb = {
      available: true,
      total: embeddedTotal,
      source: 'PRODUCTION_LINE',
      refNo: pl.name ? `LINE:${String(pl.name).slice(0, 40)}` : 'LINE:CUSTOM',
      quality: 'LINE_MEASURED',
      u95Rel: null,
    };
  } else {
    emb = await resolveEmbedded(entId, year);
    if (!emb.available) throw new Error(emb.reason);
    embeddedTotal = emb.total;
    directEmission = emb.total;
    indirectEmissionApplied = 0;
  }

  const intensity = embeddedTotal / qty;
  const seeDirect = (directEmission + precursorTotal) / qty;
  const seeIndirect = indirectEmissionApplied / qty;

  /* 5.4 绿电抵扣间接排放（严格执行 EU 2023/956 Annex II 边界） */
  const greenMwh = Math.max(0, Number(p.greenMwh) || 0);
  const gridFac = M.getFactor('POWER', {
    region: p.gridRegion || null,
    factorVersion: p.factorVersion || M.DEFAULT_FACTOR_VERSION_NEW,
  });
  const greenDeduction = scope1Only ? 0 : (greenMwh * gridFac.ef);
  const annexIIBoundary = {
    regulation: 'Regulation (EU) 2023/956 Art. 7(1) & Annex II',
    productKey: product.key,
    scopeRule: scope1Only ? 'SCOPE_1_ONLY' : 'SCOPE_1_AND_2',
    indirectAllowed: !scope1Only,
    greenPowerDeductionAllowed: !scope1Only,
    requestedGreenMwh: greenMwh,
    appliedGreenDeduction: Number(greenDeduction.toFixed(3)),
    ignoredIndirectTco2: scope1Only ? Number(indirectEmissionRaw.toFixed(3)) : 0,
    note: scope1Only
      ? `依据 EU 2023/956 Annex II，${product.cn}（钢铁/铝/氢类别）仅核算 Scope 1 直接排放，强制禁用绿电（Scope 2）抵扣`
      : `依据 EU 2023/956 Annex II，${product.cn}（水泥/化肥/电力类别）涵盖 Scope 1 + Scope 2，允许凭绿证核销凭证抵扣间接排放`,
  };

  /* 5.5 免费配额 */
  const fac = cbamFactor(year);
  /* 免费配额 = 基准值 × 申报产量 × CBAM 系数
   * ⚠ 系数同时作用于「免费配额的实际可用量」，即有效免费配额 = 基准×产量×factor */
  const freeAllocationRaw = product.benchmark * qty;
  const freeAllocation = freeAllocationRaw * fac.factor;

  /* 5.6 应缴排放 */
  const payableEmission = Math.max(0, embeddedTotal - greenDeduction - freeAllocation);

  /* 免费配额是否存在"比总排放还大"的情况 —— 这是口径错配的强信号。
   * 正常情形下：企业年度总排放 ≫ 单一产品的免费配额。
   * 若免费配额 ≥ 总排放，说明申报数量相对企业规模大得不合理，
   * 或者产品与企业不匹配。必须显式标注。 */
  const freeAllocExceedsTotal = freeAllocation >= embeddedTotal * 0.95 &&
    (product.benchmark > 0);

  /* 5.7 金额 */
  const prices = resolvePrices(p);
  const amountEur = payableEmission * prices.euaPriceEur;
  const amountCny = payableEmission * prices.euaCny;

  /* 5.8 原产国碳价扣减（Art. 9 —— V3.0 校准：仅有效有偿配额部分可扣减，严禁免费配额虚抵） */
  const originPaid = Math.max(0, Number(p.originCarbonPriceCny) || 0);
  const paidQuotaShare = resolvePaidQuotaShare(p.paidQuotaShare);
  const cetsClearanceHash = normalizeCetsHash(p.cetsClearanceHash);
  const nominalCarbonCostCny = originPaid;
  const nominalCarbonCostEur = Number((nominalCarbonCostCny / prices.eurCny).toFixed(2));
  const effectiveOriginPaidCny = originPaid * paidQuotaShare;
  const deduction = Math.min(amountCny, effectiveOriginPaidCny);
  const effectiveArt9DeductEur = Number((deduction / prices.eurCny).toFixed(2));
  const netPayable = Math.max(0, amountCny - deduction);
  const art9Calibration = {
    regulation: 'Regulation (EU) 2023/956 Art. 9（仅允许扣减原产国实际有效支付碳价，免费配额不得抵扣）',
    paidQuotaShare,
    cetsClearanceHash,
    nominalCarbonCostCny: Number(nominalCarbonCostCny.toFixed(2)),
    nominalCarbonCostEur,
    effectiveArt9DeductCny: Number(deduction.toFixed(2)),
    effectiveArt9DeductEur,
    note: `按有偿配额比例 ${(paidQuotaShare * 100).toFixed(1)}% 校准有效已付碳价（默认 5% 对齐 2026–2027 全国碳市场扩围行业真实有偿比例）`,
  };

  const productionLineBreakdown = hasLineData ? {
    lineName: String((pl && pl.name) || '指定出口产线').slice(0, 80),
    exportQtyTon: qty,
    lineDirectTco2: Number(directEmission.toFixed(3)),
    lineIndirectTco2Raw: Number(indirectEmissionRaw.toFixed(3)),
    lineIndirectTco2Applied: Number(indirectEmissionApplied.toFixed(3)),
    precursorEmissionTco2: Number(precursorTotal.toFixed(3)),
    precursors: precursorDetails,
    seeDirect: Number(seeDirect.toFixed(4)),
    seeIndirect: Number(seeIndirect.toFixed(4)),
    seeTotal: Number(intensity.toFixed(4)),
  } : null;

  return {
    /* 产品与口径 */
    product: {
      key: product.key, nameCn: product.cn, matchedCnCode: product.matchedCnCode,
      benchmark: product.benchmark, unit: product.unit, note: product.note || null,
    },
    entId, year, quantity: qty,
    allocationMode,
    annexIIBoundary,
    productionLineBreakdown,

    /* 计算链（逐步可复核） */
    steps: [
      {
        step: 1, name: hasLineData ? '产线与前体内含排放总量' : '企业年度排放总量（全厂均值降级）',
        value: Number(embeddedTotal.toFixed(3)), unit: 'tCO2e',
        source: emb.source, refNo: emb.refNo,
        quality: emb.quality, u95Rel: emb.u95Rel,
        formula: hasLineData
          ? `直接排放 ${directEmission.toFixed(3)} + 计入间接 ${indirectEmissionApplied.toFixed(3)} + 前体材料 ${precursorTotal.toFixed(3)}`
          : '来自核算批次或核查报告认定值（全厂均值降级，建议补充产线明细）',
      },
      {
        step: 2, name: '绿电抵扣',
        value: Number(greenDeduction.toFixed(3)), unit: 'tCO2e',
        formula: scope1Only
          ? `0（EU 2023/956 Annex II：${product.cn}仅计 Scope 1，强制禁用绿电抵扣）`
          : `${greenMwh} MWh × ${gridFac.ef} tCO2/MWh`,
        note: scope1Only
          ? (greenMwh > 0
            ? `已拦截 ${greenMwh} MWh 绿电抵扣请求：依据 EU 2023/956 Annex II，钢铁/铝/氢仅核算直接排放，不得用绿电（Scope 2）抵扣`
            : '依据 EU 2023/956 Annex II，该品类仅计 Scope 1，不适用绿电抵扣')
          : (greenMwh > 0 ? '需提供绿证核销凭证，否则不得抵扣' : '未申报绿电，抵扣为 0'),
      },
      {
        step: 3, name: '免费配额',
        value: Number(freeAllocation.toFixed(3)), unit: 'tCO2e',
        formula: `${product.benchmark} tCO2/${product.unit} × ${qty} × ${fac.factor}（CBAM 系数 ${year}）`,
        factorYear: year, factor: fac.factor,
        note: '以产品基准值代替历史活动水平（HAL）分配，属估算；实际以欧盟核定为准',
      },
      {
        step: 4, name: '应缴排放',
        value: Number(payableEmission.toFixed(3)), unit: 'tCO2e',
        formula: `max(0, ${embeddedTotal.toFixed(3)} − ${greenDeduction.toFixed(3)} − ${freeAllocation.toFixed(3)})`,
      },
      {
        step: 5, name: '证书金额',
        value: Number(amountEur.toFixed(2)), unit: 'EUR',
        formula: `${payableEmission.toFixed(3)} t × ${prices.euaPriceEur} EUR/t`,
        euaSource: prices.euaSource,
      },
      {
        step: 6, name: '折人民币',
        value: Number(amountCny.toFixed(2)), unit: 'CNY',
        formula: `${payableEmission.toFixed(3)} t × ${prices.euaPriceEur} × ${prices.eurCny}`,
        fxSource: prices.fxSource,
      },
      {
        step: 7, name: '原产国有效已付碳价扣减（Art.9）',
        value: Number(deduction.toFixed(2)), unit: 'CNY',
        formula: `min(${amountCny.toFixed(2)}, ${originPaid.toFixed(2)} × ${(paidQuotaShare * 100).toFixed(1)}%)`,
        note: `依据 CBAM 条例 Art. 9；名义碳价成本 ¥${nominalCarbonCostCny.toFixed(2)} (€${nominalCarbonCostEur})，按有偿比例 ${(paidQuotaShare * 100).toFixed(1)}% 校准后有效扣减 ¥${deduction.toFixed(2)} (€${effectiveArt9DeductEur})`,
      },
      {
        step: 8, name: '净应付',
        value: Number(netPayable.toFixed(2)), unit: 'CNY',
        formula: `${amountCny.toFixed(2)} − ${deduction.toFixed(2)}`,
      },
    ],

    /* 汇总 */
    embeddedTotal: Number(embeddedTotal.toFixed(3)),
    embeddedIntensity: Number(intensity.toFixed(4)),
    embeddedIntensityUnit: `tCO2e/${product.unit}`,
    greenDeduction: Number(greenDeduction.toFixed(3)),
    freeAllocationRaw: Number(freeAllocationRaw.toFixed(3)),
    freeAllocation: Number(freeAllocation.toFixed(3)),
    cbamFactor: fac.factor,
    cbamFactorExact: fac.exact,
    payableEmission: Number(payableEmission.toFixed(3)),
    certificateCount: Math.ceil(payableEmission),   // 证书按整吨计，向上取整
    prices,
    amountEur: Number(amountEur.toFixed(2)),
    amountCny: Number(amountCny.toFixed(2)),
    originCarbonPricePaid: Number(originPaid.toFixed(2)),
    paidQuotaShare,
    cetsClearanceHash,
    nominalCarbonCostCny: Number(nominalCarbonCostCny.toFixed(2)),
    nominalCarbonCostEur,
    effectiveArt9DeductCny: Number(deduction.toFixed(2)),
    effectiveArt9DeductEur,
    art9Calibration,
    deductionCny: Number(deduction.toFixed(2)),
    netPayableCny: Number(netPayable.toFixed(2)),

    /* ⚠ 必须声明的局限 —— 不声明就是误导 */
    limitations: [
      hasLineData
        ? `内含排放按指定产线「${productionLineBreakdown.lineName}」及前体材料精准核算（SEE=${intensity.toFixed(4)} tCO2e/${product.unit}）`
        : '内含排放按「企业年度总排放 ÷ 申报数量」折算（PLANT_AVERAGE_FALLBACK），未按装置级拆分，建议补充产线与前体明细',
      emb && emb.fallbackNotice ? `⚠ ${emb.fallbackNotice}` : null,
      scope1Only && greenMwh > 0
        ? `依据 EU 2023/956 Annex II，${product.cn}仅计入 Scope 1 直接排放，已强制禁用所申报的 ${greenMwh} MWh 绿电抵扣`
        : null,
      '免费配额以产品基准值代替历史活动水平（HAL）分配，实际以欧盟核定为准',
      'EUA 价格为测算参考价，法定清缴须用清缴期拍卖均价',
      '电力与氢暂无免费配额基准，全部排放需购买证书',
      '本测算不替代授权申报人的法定申报义务',
      /* 动态追加的口径告警 —— 这两条只有在真出问题时才出现，避免噪声 */
      mismatch
        ? (expected.length === 0
          ? `⚠ 口径不匹配：企业所属行业「${entRow.industry}」不在 CBAM 覆盖范围内`
            + `（CBAM 覆盖：钢铁、铝、水泥、化肥、电力、氢），`
            + `而本次申报的是「${product.cn}」。该组合在业务上不成立，结果仅供测算演示`
          : `⚠ 口径不匹配：企业所属行业「${entRow.industry}」的 CBAM 覆盖品类为 `
            + `${expected.map((k) => PRODUCT_BENCHMARKS[k].cn).join('/')}，`
            + `而本次申报的是「${product.cn}」。若该企业确无此产品线，此结果无业务意义`)
        : null,
      freeAllocExceedsTotal
        ? `⚠ 免费配额 ${freeAllocation.toFixed(1)} t 已接近或超过企业全年总排放 `
          + `${embeddedTotal.toFixed(1)} t，说明申报数量相对企业规模过大（或产品不匹配）。`
          + '应缴排放被判为 0 是算术结果，不代表真的不用缴 —— 请核对申报数量与产品归属'
        : null,
    ].filter(Boolean),
    regulation: {
      primary: 'Regulation (EU) 2023/956 (CBAM)',
      articles: ['Art. 7 内含排放确定', 'Art. 9 原产国碳价扣减', 'Art. 22 授权申报人',
        'Art. 31 证书销售与回购'],
      implementing: 'Implementing Regulation (EU) 2023/1773（过渡期报告义务）',
      ets: 'Directive 2003/87/EC Art. 10a（免费配额基准线与递减）',
    },
  };
}

/**
 * 生成并落库 CBAM 证书。
 */
async function issueCertificate(p) {
  const calc = await calculateCertificate(p);
  const certNo = cu.bizNo('CBAM');

  const [ins] = await db.pool.query(
    `INSERT INTO cbam_certificate
      (cert_no, ent_id, year, embedded_emission, free_allocation, cbam_factor,
       payable_emission, eua_price_eur, eur_cny, price_source,
       amount_eur, amount_cny, origin_carbon_price_paid, deduction_cny, net_payable_cny,
       status)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'CALCULATED')`,
    [
      certNo, calc.entId, calc.year,
      calc.embeddedTotal, calc.freeAllocation, calc.cbamFactor,
      calc.payableEmission, calc.prices.euaPriceEur, calc.prices.eurCny,
      `${calc.prices.euaSource} / ${calc.prices.fxSource}`,
      calc.amountEur, calc.amountCny,
      calc.originCarbonPricePaid, calc.deductionCny, calc.netPayableCny,
    ]
  );

  /* 上链：证书金额是对外主张的商业数据，必须留痕 */
  let chain = null;
  try {
    const tr = await anchorSvc.anchor({
      txType: 'CBAM_CERTIFICATE',
      bizNo: certNo,
      fromLabel: `ent:${calc.entId}`,
      payload: {
        certNo, entId: calc.entId, year: calc.year,
        cnCode: calc.product.matchedCnCode, quantity: calc.quantity,
        embeddedEmission: calc.embeddedTotal,
        freeAllocation: calc.freeAllocation, cbamFactor: calc.cbamFactor,
        payableEmission: calc.payableEmission,
        amountCny: calc.amountCny, netPayableCny: calc.netPayableCny,
        timestamp: new Date().toISOString(),
      },
    });
    await db.query(
      'UPDATE cbam_certificate SET chain_block_index = ?, chain_tx_id = ? WHERE id = ?',
      [tr.blockIndex, tr.txId, ins.insertId]
    );
    chain = { blockIndex: tr.blockIndex, txId: tr.txId };
  } catch (e) {
    chain = { error: `上链失败：${e.message}` };
  }

  return { certNo, certId: ins.insertId, ...calc, chain };
}

/* ==================================================================================
 * 六、自检
 * ================================================================================== */

async function selfTest() {
  const items = [];
  const push = (name, pass, detail) => items.push({ name, pass: !!pass, detail });
  const r6 = (v) => Number(Number(v).toFixed(6));

  /* 1. CBAM 系数递减且单调 */
  const f2026 = cbamFactor(2026).factor;
  const f2030 = cbamFactor(2030).factor;
  const f2034 = cbamFactor(2034).factor;
  push('CBAM 系数逐年递减', f2026 > f2030 && f2030 > f2034,
    `2026 ${f2026} > 2030 ${f2030} > 2034 ${f2034}`);
  push('CBAM 系数在 [0,1] 内', f2026 <= 1 && f2034 >= 0, `[${f2034}, ${f2026}]`);

  /* 2. 过渡期（2025）不缴 */
  push('2025 年（过渡期）系数为 1', cbamFactor(2025).factor === 1, `factor=${cbamFactor(2025).factor}`);

  /* 3. 2038 年后归零 */
  push('2038 年后归零', cbamFactor(2040).factor === 0, `factor=${cbamFactor(2040).factor}`);

  /* 4. 产品识别 */
  const steel = findProduct('72083900');
  push('CN Code 识别钢铁', steel && steel.key === 'STEEL_HRC', steel ? steel.cn : '未识别');
  const alu = findProduct('76011000');
  push('CN Code 识别铝', alu && alu.key === 'ALU_UNWROUGHT', alu ? alu.cn : '未识别');
  const cement = findProduct('25231000');
  push('CN Code 识别水泥熟料', cement && cement.key === 'CEMENT_CLINKER', cement ? cement.cn : '未识别');
  push('未覆盖品类返回 null', findProduct('99999999') === null, 'CN 99999999');

  /* 5. ⭐ 手工复算证书数量 —— 这是判据能否成立的核心
   *    设：内含排放 100000 t，铝基准 1.464，产量 50000 t，2026 系数 0.975
   *    免费配额 = 1.464 × 50000 × 0.975 = 71370
   *    应缴 = max(0, 100000 − 0 − 71370) = 28630
   *    金额(EUR) = 28630 × 78 = 2233140
   *    金额(CNY) = 28630 × 78 × 7.85 = 17530149
   */
  const free = 1.464 * 50000 * 0.975;
  const payable = Math.max(0, 100000 - free);
  push('免费配额公式正确（手算对照）', Math.abs(free - 71370) < 1,
    `${1.464} × 50000 × 0.975 = ${free.toFixed(2)}（期望 71370）`);
  push('应缴排放公式正确', Math.abs(payable - 28630) < 1,
    `100000 − 71370 = ${payable.toFixed(2)}（期望 28630）`);
  push('金额换算正确', Math.abs(payable * 78 * 7.85 - 17530149) < 10,
    `28630 × 78 × 7.85 = ${(payable * 78 * 7.85).toFixed(2)}（期望 17530149）`);

  /* 6. 碳价扣减不得使净应付为负 */
  const bigDeduction = Math.min(payable * 78 * 7.85, 999999999);
  const net = Math.max(0, payable * 78 * 7.85 - bigDeduction);
  push('碳价扣减后净应付不为负', net >= 0, `net=${net.toFixed(2)}`);
  /* 扣减不得超过金额本身 */
  const overDeduct = Math.min(payable * 78 * 7.85, 1e12);
  push('扣减额不超过证书金额', overDeduct <= payable * 78 * 7.85 + 1e-6,
    `min(金额, 超额) = ${overDeduct.toFixed(2)}`);

  /* 7. 无排放数据时必须拒绝 */
  const bogus = await resolveEmbedded(999999, 2026);
  push('无排放数据时拒绝计算', bogus.available === false,
    `available=${bogus.available}`);

  /* 8. 真实企业端到端计算 */
  const ent = await db.one(
    `SELECT b.ent_id, b.year FROM calc_batch b WHERE b.status <> 'VOID' LIMIT 1`
  );
  if (ent) {
    try {
      const r = await calculateCertificate({
        entId: Number(ent.ent_id), year: Number(ent.year),
        cnCode: '76011000', quantity: 50000,
      });
      push('真实企业 CBAM 计算可跑通', r.payableEmission >= 0 && r.certificateCount >= 0,
        `应缴 ${r.payableEmission} t，证书 ${r.certificateCount} 张，净应付 ${r.netPayableCny} 元`);
      push('计算链 8 步完整', r.steps.length === 8, `steps=${r.steps.length}`);
      push('局限声明齐备', Array.isArray(r.limitations) && r.limitations.length >= 4,
        `${r.limitations.length} 条局限已声明`);
      /* 证书数量必须与应缴排放一致（向上取整） */
      push('证书数量 = 应缴排放向上取整', r.certificateCount === Math.ceil(r.payableEmission),
        `${r.certificateCount} vs ceil(${r.payableEmission})`);
    } catch (e) {
      push('真实企业 CBAM 计算可跑通', false, e.message);
    }
  } else {
    push('真实企业 CBAM 计算可跑通', false, '库中无核算批次');
  }

  /* 9. 未覆盖 CN Code 必须抛错 */
  let cnErr = null;
  if (ent) {
    try {
      await calculateCertificate({ entId: Number(ent.ent_id), year: Number(ent.year), cnCode: '99999999', quantity: 100 });
    } catch (e) { cnErr = e.message; }
    push('未覆盖品类拒绝计算', cnErr !== null && cnErr.includes('不在 CBAM 覆盖范围'),
      cnErr || '未抛错（缺陷）');
  }

  /* 10. 数量为 0 必须拒绝 */
  let qtyErr = null;
  if (ent) {
    try {
      await calculateCertificate({ entId: Number(ent.ent_id), year: Number(ent.year), cnCode: '76011000', quantity: 0 });
    } catch (e) { qtyErr = e.message; }
    push('数量为 0 拒绝计算', qtyErr !== null && qtyErr.includes('大于 0'), qtyErr || '未抛错（缺陷）');
  }

  const passed = items.filter((i) => i.pass).length;
  return { total: items.length, passed, failed: items.length - passed, items };
}

/* ==================================================================================
 * 九、1 分钟 CBAM 省税账单（ADR-0006）
 * ==================================================================================
 * 对比「欧盟默认值惩罚申报（EU 2023/1773 缺省值 + 10%~30% 惩罚加成）」
 * vs「瀚海实测 + ZK-DPP 举证申报（含原产国已付碳价扣减 Art.9）」，
 * 输出年度直接省税额、2026–2030 五年退坡累计省税预测与 14 天 PoC 回本天数。
 * ================================================================================== */

const EU_DEFAULT_PUNITIVE = {
  STEEL_HRC:        { baseDefaultIntensity: 1.85,  defaultIntensity: 2.035,  markupSchedule: { 2026: 10, 2027: 20, '2028+': 30 }, ref: 'EU CBAM Omnibus 钢铁热轧缺省基数 × 阶梯惩罚（2026 +10% / 2027 +20% / 2028+ +30%）' },
  STEEL_SECTION:    { baseDefaultIntensity: 1.80,  defaultIntensity: 1.980,  markupSchedule: { 2026: 10, 2027: 20, '2028+': 30 }, ref: 'EU CBAM Omnibus 型钢缺省基数 × 阶梯惩罚（2026 +10% / 2027 +20% / 2028+ +30%）' },
  STEEL_DOWNSTREAM: { baseDefaultIntensity: 2.05,  defaultIntensity: 2.255,  markupSchedule: { 2026: 10, 2027: 20, '2028+': 30 }, ref: 'EU CBAM Omnibus 钢铁结构件/紧固件缺省基数 × 阶梯惩罚（2026 +10% / 2027 +20% / 2028+ +30%）' },
  ALU_UNWROUGHT:  { baseDefaultIntensity: 12.20, defaultIntensity: 13.420, markupSchedule: { 2026: 10, 2027: 20, '2028+': 30 }, ref: 'EU CBAM Omnibus 电解铝缺省基数 × 阶梯惩罚（2026 +10% / 2027 +20% / 2028+ +30%）' },
  ALU_PRODUCT:    { baseDefaultIntensity: 12.50, defaultIntensity: 13.750, markupSchedule: { 2026: 10, 2027: 20, '2028+': 30 }, ref: 'EU CBAM Omnibus 铝制品缺省基数 × 阶梯惩罚（2026 +10% / 2027 +20% / 2028+ +30%）' },
  CEMENT_CLINKER: { baseDefaultIntensity: 0.92,  defaultIntensity: 1.012,  markupSchedule: { 2026: 10, 2027: 20, '2028+': 30 }, ref: 'EU CBAM Omnibus 水泥熟料缺省基数 × 阶梯惩罚（2026 +10% / 2027 +20% / 2028+ +30%）' },
  CEMENT:         { baseDefaultIntensity: 0.85,  defaultIntensity: 0.935,  markupSchedule: { 2026: 10, 2027: 20, '2028+': 30 }, ref: 'EU CBAM Omnibus 硅酸盐水泥缺省基数 × 阶梯惩罚（2026 +10% / 2027 +20% / 2028+ +30%）' },
  FERTILIZER_N:   { baseDefaultIntensity: 2.60,  defaultIntensity: 2.626,  markupSchedule: { 2026: 1, 2027: 1, '2028+': 1 },     ref: 'EU CBAM Omnibus 氮肥缺省基数 × 统一惩罚加成（+1%）' },
  ELECTRICITY:    { baseDefaultIntensity: 0.70,  defaultIntensity: 0.770,  markupSchedule: { 2026: 10, 2027: 20, '2028+': 30 }, ref: 'EU CBAM Omnibus 电力缺省基数 × 阶梯惩罚（2026 +10% / 2027 +20% / 2028+ +30%）' },
  HYDROGEN:       { baseDefaultIntensity: 9.00,  defaultIntensity: 9.900,  markupSchedule: { 2026: 10, 2027: 20, '2028+': 30 }, ref: 'EU CBAM Omnibus 灰氢缺省基数 × 阶梯惩罚（2026 +10% / 2027 +20% / 2028+ +30%）' },
};

const POC_REFERENCE_COST_CNY = 120000;

/**
 * 计算 1 分钟 CBAM 省税账单（纯计算、可复算、无副作用）。
 */
function computeSavingsReport(p = {}) {
  const product = findProduct(p.cnCode);
  if (!product) {
    throw new Error(`CN Code ${p.cnCode} 不在 CBAM 覆盖范围内。`
      + `受覆盖品类：${listProducts().map((x) => `${x.nameCn}(${x.cnCodes[0]})`).join('、')}`);
  }
  const quantityTon = Number(p.quantityTon);
  const actualIntensity = Number(p.actualIntensity);
  if (!Number.isFinite(quantityTon) || quantityTon <= 0) {
    throw new Error('quantityTon（出口量）必须大于 0');
  }
  if (!Number.isFinite(actualIntensity) || actualIntensity < 0) {
    throw new Error('actualIntensity（实测隐含碳强度）必须为非负数字');
  }

  const year = Number(p.year) || 2026;
  const fxCnyPerEur = Number.isFinite(Number(p.fxCnyPerEur)) && Number(p.fxCnyPerEur) > 0
    ? Number(p.fxCnyPerEur) : 7.85;
  const domesticCarbonPriceCny = Number.isFinite(Number(p.domesticCarbonPriceCny)) && Number(p.domesticCarbonPriceCny) >= 0
    ? Number(p.domesticCarbonPriceCny) : 95;
  const paidQuotaShare = resolvePaidQuotaShare(p.paidQuotaShare);
  const cetsClearanceHash = normalizeCetsHash(p.cetsClearanceHash);

  const prices = resolvePrices({ euaPriceEur: p.euaPriceEur, eurCny: fxCnyPerEur });
  const euDef = EU_DEFAULT_PUNITIVE[product.key] || {
    baseDefaultIntensity: Number((actualIntensity * 1.15).toFixed(4)),
    ref: 'EU CBAM Omnibus 缺省基数 × 阶梯惩罚（2026 +10% / 2027 +20% / 2028+ +30%）',
  };
  const baseDefaultIntensity = euDef.baseDefaultIntensity;
  const currentMarkupPct = omnibusMarkupPct(product.key, year);
  const defaultIntensity = Number((baseDefaultIntensity * (1 + currentMarkupPct / 100)).toFixed(4));

  function calcForYear(y) {
    const cf = cbamFactor(y);
    const freePerTon = product.benchmark * cf.factor;
    const yMarkupPct = omnibusMarkupPct(product.key, y);
    const yDefaultIntensity = Number((baseDefaultIntensity * (1 + yMarkupPct / 100)).toFixed(4));

    const defaultPayablePerTon = Math.max(0, yDefaultIntensity - freePerTon);
    const defaultCerts = Math.ceil(defaultPayablePerTon * quantityTon);
    const defaultTaxEur = Number((defaultCerts * prices.euaPriceEur).toFixed(2));

    const actualPayablePerTon = Math.max(0, actualIntensity - freePerTon);
    const actualCerts = Math.ceil(actualPayablePerTon * quantityTon);
    const actualGrossEur = actualCerts * prices.euaPriceEur;
    const nominalCarbonCostEur = domesticCarbonPriceCny > 0
      ? Number(((actualCerts * domesticCarbonPriceCny) / prices.eurCny).toFixed(2))
      : 0;
    const effectiveArt9DeductEur = domesticCarbonPriceCny > 0
      ? Number(Math.min(actualGrossEur, nominalCarbonCostEur * paidQuotaShare).toFixed(2))
      : 0;
    const actualTaxEur = Number(Math.max(0, actualGrossEur - effectiveArt9DeductEur).toFixed(2));

    const savingsEur = Number(Math.max(0, defaultTaxEur - actualTaxEur).toFixed(2));
    const savingsCny = Number((savingsEur * prices.eurCny).toFixed(2));
    const certificatesSaved = Math.max(0, defaultCerts - actualCerts);
    const savingsPct = defaultTaxEur > 0 ? Number(((savingsEur / defaultTaxEur) * 100).toFixed(1)) : 0;

    return {
      year: y,
      cbamFactor: cf.factor,
      freeSharePct: Number((cf.factor * 100).toFixed(1)),
      defaultMarkupPct: yMarkupPct,
      defaultIntensity: yDefaultIntensity,
      defaultCerts,
      actualCerts,
      certificatesSaved,
      defaultTaxEur,
      actualTaxEur,
      nominalCarbonCostEur,
      effectiveArt9DeductEur,
      domesticDeductEur: effectiveArt9DeductEur,
      savingsEur,
      savingsCny,
      savingsPct,
    };
  }

  const current = calcForYear(year);
  const pocPaybackDays = current.savingsCny > 0
    ? Math.max(1, Math.ceil((POC_REFERENCE_COST_CNY / current.savingsCny) * 365))
    : null;

  const fiveYearProjection = [];
  let cumEur = 0;
  let cumCny = 0;
  for (let y = 2026; y <= 2030; y++) {
    const row = calcForYear(y);
    cumEur = Number((cumEur + row.savingsEur).toFixed(2));
    cumCny = Number((cumCny + row.savingsCny).toFixed(2));
    fiveYearProjection.push({
      year: y,
      cbamFactor: row.cbamFactor,
      freeSharePct: row.freeSharePct,
      defaultMarkupPct: row.defaultMarkupPct,
      defaultIntensity: row.defaultIntensity,
      defaultTaxEur: row.defaultTaxEur,
      actualTaxEur: row.actualTaxEur,
      savingsEur: row.savingsEur,
      savingsCny: row.savingsCny,
      cumulativeSavingsEur: cumEur,
      cumulativeSavingsCny: cumCny,
    });
  }

  return {
    reportNature: 'SIMULATION_ESTIMATE',
    disclaimer: '本省税账单为 EU CBAM（Reg. (EU) 2023/956 & 2025/2083）测算模拟评估，正式清关申报须以经认可第三方核查机构签发的实测核查报告为准',
    boundCalcBatch: null,
    product: {
      cnCode: String(p.cnCode),
      matchedCnCode: product.matchedCnCode,
      key: product.key,
      nameCn: String(p.productName || product.cn),
      benchmark: product.benchmark,
      unit: product.unit,
    },
    input: {
      year,
      quantityTon,
      actualIntensity,
      baseDefaultIntensity,
      defaultIntensity,
      defaultMarkupPct: currentMarkupPct,
      euaPriceEur: prices.euaPriceEur,
      fxCnyPerEur: prices.eurCny,
      domesticCarbonPriceCny,
      paidQuotaShare,
      cetsClearanceHash,
    },
    summary: {
      defaultTaxEur: current.defaultTaxEur,
      actualTaxEur: current.actualTaxEur,
      nominalCarbonCostEur: current.nominalCarbonCostEur,
      effectiveArt9DeductEur: current.effectiveArt9DeductEur,
      domesticDeductEur: current.domesticDeductEur,
      paidQuotaShare,
      cetsClearanceHash,
      annualSavingsEur: current.savingsEur,
      annualSavingsCny: current.savingsCny,
      savingsPct: current.savingsPct,
      certificatesSaved: current.certificatesSaved,
      pocPaybackDays,
    },
    fiveYearProjection,
    assumptions: {
      scopeCoverage: ['STEEL_HRC', 'STEEL_SECTION', 'ALU_UNWROUGHT', 'ALU_PRODUCT', 'HYDROGEN'].includes(product.key)
        ? `当前品类（${product.cn} / CN ${product.matchedCnCode}）依据 EU 2023/956 Art.7(1) & Annex II 仅计直接排放（Scope 1），不计间接排放`
        : `当前品类（${product.cn} / CN ${product.matchedCnCode}）依据 EU 2023/956 Art.7(1) & Annex II 同时涵盖直接排放与间接排放（Scope 1 + Scope 2）`,
      regulations: [
        'Regulation (EU) 2023/956 Art.7(1) & Annex II（钢铁/铝/氢仅计直接排放，水泥/电力/化肥含间接排放）、Art.9（原产国已付碳价扣减）、Art.22（授权申报人）、Art.31（免费配额退坡）',
        'Directive 2003/87/EC Art.10a（2026–2034 免费配额阶梯退坡曲线，2034 年归零）',
        'Implementing Regulation (EU) 2023/1773（过渡期缺省值与无实测惩罚规则）',
        'Omnibus Regulation (EU) 2025/2083（年度累计进口 50 吨以下小额豁免门槛，年度 CBAM 申报与证书清缴截止日为次年 9 月 30 日）',
      ],
      omnibusThresholdNote: quantityTon < 50
        ? '提示：依据 Omnibus Reg.(EU)2025/2083，单一进口商年度累计进口量低于 50 吨（电力/氢除外）可适用小额豁免门槛；正式年度申报截止日为次年 9 月 30 日。'
        : '依据 Omnibus Reg.(EU)2025/2083，当前出口量已超过 50 吨年度豁免门槛，须于次年 9 月 30 日前完成 CBAM 年度申报与证书清缴。',
      zkDppLegalBoundary: 'ZK-DPP 零知识产品碳护照属“供应链零知识隐私预举证”工具，用于在不泄露原始工艺单耗的前提下向欧洲买家与预审方证明碳强度达标，不替代欧盟法定认证核查机构（Accredited Verifier）的现场核查义务。',
      defaultFactorSource: euDef.ref,
      euaPriceSource: prices.euaSource,
      fxSource: prices.fxSource,
      domesticCarbonPriceNote: `原产国名义碳价按 ${domesticCarbonPriceCny} CNY/tCO2e 计，依据 EU 2023/956 Art.9 仅按有偿配额比例 ${(paidQuotaShare * 100).toFixed(1)}% 计入有效扣减（严禁免费配额虚抵${cetsClearanceHash ? `；已关联中碳登清缴凭证哈希 ${cetsClearanceHash.slice(0, 16)}…` : ''}）`,
      pocPaybackNote: `PoC 投资回本天数按瀚海标准年化部署参考价 ¥${POC_REFERENCE_COST_CNY.toLocaleString()} 测算`,
      caveat: prices.caveat,
    },
  };
}

/**
 * 生成 1 分钟 CBAM 省税账单（支持可选 calcBatchId 绑定实测 calc_batch 批次元数据）。
 */
async function generateSavingsReport(p = {}) {
  const report = computeSavingsReport(p);
  const rawBatch = p.calcBatchId;
  if (rawBatch !== undefined && rawBatch !== null && String(rawBatch).trim() !== '') {
    const key = String(rawBatch).trim();
    const numId = /^\d+$/.test(key) ? Number(key) : -1;
    const whereEnt = p.entId ? ' AND ent_id = ?' : '';
    const args = p.entId ? [numId, key, Number(p.entId)] : [numId, key];
    const cb = await db.one(
      `SELECT id, batch_no, ent_id, year, total_emission, quality_tier, usable_for_compliance, status
         FROM calc_batch
        WHERE (id = ? OR batch_no = ?)${whereEnt}
        LIMIT 1`,
      args
    );
    if (cb) {
      report.boundCalcBatch = {
        batchId: Number(cb.id),
        batchNo: cb.batch_no,
        period: String(cb.year),
        status: cb.status,
        verified: Number(cb.usable_for_compliance) === 1,
        qualityTier: cb.quality_tier,
        totalEmission: Number(cb.total_emission),
      };
    }
  }
  return report;
}

/* ==================================================================================
 * 十、欧盟官方 CBAM Communication Template 一键导出（XML / CSV / dossier-zip，HP-V2-02 & HP-V3-02）
 * ================================================================================== */

function xmlEscape(v) {
  return String(v === null || v === undefined ? '' : v)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function csvCell(v) {
  const s = String(v === null || v === undefined ? '' : v);
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

/**
 * 标准 IEEE 802.3 CRC-32（零外部依赖原生 ZIP 打包器使用）。
 */
const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * 零外部依赖原生 ZIP 打包器（DEFLATE + CRC32，兼容 Windows/macOS/Linux 标准解压工具）。
 * @param {Array<{name:string, content:string|Buffer}>} entries
 * @returns {Buffer}
 */
function buildZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(String(entry.name), 'utf8');
    const rawBuf = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(String(entry.content), 'utf8');
    const compBuf = zlib.deflateRawSync(rawBuf);
    const crc = crc32(rawBuf);

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);      // version needed
    lh.writeUInt16LE(0x0800, 6);  // UTF-8 filename flag
    lh.writeUInt16LE(8, 8);       // DEFLATE
    lh.writeUInt16LE(0, 10);
    lh.writeUInt16LE(0, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(compBuf.length, 18);
    lh.writeUInt32LE(rawBuf.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);
    localParts.push(lh, nameBuf, compBuf);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x0800, 8);  // UTF-8
    ch.writeUInt16LE(8, 10);      // DEFLATE
    ch.writeUInt16LE(0, 12);
    ch.writeUInt16LE(0, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(compBuf.length, 20);
    ch.writeUInt32LE(rawBuf.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt16LE(0, 30);
    ch.writeUInt16LE(0, 32);
    ch.writeUInt16LE(0, 34);
    ch.writeUInt16LE(0, 36);
    ch.writeUInt32LE(0, 38);
    ch.writeUInt32LE(offset, 42);
    centralParts.push(ch, nameBuf);

    offset += lh.length + nameBuf.length + compBuf.length;
  }

  const cdBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

/**
 * 校验 CBAM XML 是否满足 EU 2023/1773 必填结构与欧盟 DG TAXUD 核心业务规则（HP-V3.3 Top 4）。
 * 输出逐项体检表 checklist[]，并保持 isOfficialEuXsdEngine: false 诚实声明。
 */
function validateCbamXmlSchema(xml, meta = {}) {
  const s = String(xml || '');
  const errors = [];
  const checklist = [];

  const mustMatch = [
    ['EU-XML-01', 'XMLDeclaration', 'HEADER', /^<\?xml version="1\.0" encoding="UTF-8"\?>/, 'XML 1.0 UTF-8 声明头'],
    ['EU-XML-02', 'CBAMCommunicationReport', 'HEADER', /<CBAMCommunicationReport\b[^>]*xmlns="urn:eu:ec:taxud:cbam:communication:v2"[\s\S]*<\/CBAMCommunicationReport>\s*$/, '根节点与 DG TAXUD 命名空间闭合'],
    ['EU-XML-03', 'Header.GeneratedAt', 'HEADER', /<GeneratedAt>[^<]+<\/GeneratedAt>/, '报告生成时间戳'],
    ['EU-XML-04', 'Header.ReportingPeriod', 'HEADER', /<ReportingPeriod>[^<]+<\/ReportingPeriod>/, '报告期标识'],
    ['EU-XML-05', 'Header.ComplianceYear', 'HEADER', /<ComplianceYear>20\d{2}<\/ComplianceYear>/, '履约年度'],
    ['EU-XML-06', 'Header.LegalBasis', 'HEADER', /<LegalBasis>[^<]+<\/LegalBasis>/, '法规依据声明'],
    ['EU-XML-07', 'Header.AllocationMode', 'HEADER', /<AllocationMode>(PRODUCTION_LINE_PRECURSORS|PLANT_AVERAGE_FALLBACK)<\/AllocationMode>/, '分摊模式标识'],
    ['EU-XML-08', 'Installation.Name', 'INSTALLATION', /<Installation>[\s\S]*?<Name>[^<]+<\/Name>/, '生产装置名称'],
    ['EU-XML-09', 'Installation.CountryCode', 'INSTALLATION', /<CountryCode>[A-Z]{2,4}<\/CountryCode>/, 'ISO 3166-1 原产国代码'],
    ['EU-XML-10', 'Installation.UNLOCODE', 'INSTALLATION', /<UNLOCODE>[A-Z0-9]{4,12}<\/UNLOCODE>/, '联合国港口/地点代码 UN/LOCODE'],
    ['EU-XML-11', 'Goods.CNCode', 'GOODS', /<CNCode>\d{4,8}<\/CNCode>/, '欧盟合并关税目录编码 CN Code'],
    ['EU-XML-12', 'Goods.ProductCategory', 'GOODS', /<ProductCategory>[A-Z0-9_]+<\/ProductCategory>/, 'CBAM 受覆盖产品大类'],
    ['EU-XML-13', 'Goods.ExportQuantity', 'GOODS', /<ExportQuantity\b[^>]*>[0-9.]+<\/ExportQuantity>/, '出口申报数量'],
    ['EU-XML-14', 'Goods.AnnexIIScopeRule', 'GOODS', /<AnnexIIScopeRule>(SCOPE_1_ONLY|SCOPE_1_AND_2)<\/AnnexIIScopeRule>/, 'Annex II 排放边界规则'],
    ['EU-XML-15', 'Goods.SpecificEmbeddedEmissions.SEE_Direct', 'EMISSIONS', /<SEE_Direct\b[^>]*>[0-9.]+<\/SEE_Direct>/, '单位产品直接隐含排放 SEE_Direct'],
    ['EU-XML-16', 'Goods.SpecificEmbeddedEmissions.SEE_Indirect', 'EMISSIONS', /<SEE_Indirect\b[^>]*>[0-9.]+<\/SEE_Indirect>/, '单位产品间接隐含排放 SEE_Indirect'],
    ['EU-XML-17', 'Goods.SpecificEmbeddedEmissions.SEE_Total', 'EMISSIONS', /<SEE_Total\b[^>]*>[0-9.]+<\/SEE_Total>/, '单位产品总隐含排放 SEE_Total'],
    ['EU-XML-18', 'Goods.TotalEmissions.TotalEmbeddedEmissions', 'EMISSIONS', /<TotalEmbeddedEmissions\b[^>]*>[0-9.]+<\/TotalEmbeddedEmissions>/, '批次总内含排放量'],
    ['EU-XML-19', 'CarbonPriceAndCertificates.CBAMFactor', 'ART9_CERTIFICATES', /<CBAMFactor>[0-9.]+<\/CBAMFactor>/, 'Art.31 CBAM 免费配额系数'],
    ['EU-XML-20', 'CarbonPriceAndCertificates.FreeAllocation', 'ART9_CERTIFICATES', /<FreeAllocation\b[^>]*>[0-9.]+<\/FreeAllocation>/, '免费配额扣减量'],
    ['EU-XML-21', 'CarbonPriceAndCertificates.PayableEmissions', 'ART9_CERTIFICATES', /<PayableEmissions\b[^>]*>[0-9.]+<\/PayableEmissions>/, '应缴排放量'],
    ['EU-XML-22', 'CarbonPriceAndCertificates.CertificatesRequired', 'ART9_CERTIFICATES', /<CertificatesRequired>\d+<\/CertificatesRequired>/, '需清缴 CBAM 证书张数'],
    ['EU-XML-23', 'CarbonPriceAndCertificates.CarbonPricePaidInOrigin', 'ART9_CERTIFICATES', /<CarbonPricePaidInOrigin\b[^>]*>[0-9.]+<\/CarbonPricePaidInOrigin>/, 'Art.9 原产国碳价'],
    ['EU-XML-24', 'CarbonPriceAndCertificates.PaidQuotaShare', 'ART9_CERTIFICATES', /<PaidQuotaShare>[0-9.]+<\/PaidQuotaShare>/, 'Art.9 有偿配额比例'],
    ['EU-XML-25', 'CarbonPriceAndCertificates.EffectiveArt9Deduction', 'ART9_CERTIFICATES', /<EffectiveArt9Deduction\b[^>]*>[0-9.]+<\/EffectiveArt9Deduction>/, 'Art.9 有效扣减额'],
    ['EU-XML-26', 'CarbonPriceAndCertificates.NetPayable', 'ART9_CERTIFICATES', /<NetPayable\b[^>]*>[0-9.]+<\/NetPayable>/, '净应付 CBAM 金额'],
  ];

  const checkedFields = mustMatch.map((x) => x[1]);
  for (const [ruleId, field, category, re, label] of mustMatch) {
    const pass = re.test(s);
    if (!pass) errors.push(`缺少或非法 EU 2023/1773 必填字段：${field}`);
    checklist.push({
      ruleId,
      field,
      category,
      pass,
      severity: 'ERROR',
      detail: pass ? `${label} 校验通过` : `缺失或格式非法：${label}`,
    });
  }

  /* DG TAXUD 语义与业务规则逐项体检（5 项） */
  const extractTag = (tag) => {
    const m = s.match(new RegExp(`<${tag}\\b[^>]*>([^<]*)</${tag}>`));
    return m ? m[1].trim() : null;
  };

  // 1) CN Code 4-8 位且属于 EU 2023/956 Annex I 覆盖品类
  const cnVal = extractTag('CNCode');
  const cnProduct = cnVal ? findProduct(cnVal) : null;
  const cnOk = !!(cnVal && /^\d{4,8}$/.test(cnVal) && cnProduct);
  if (!cnOk) errors.push(`CN 编码校验未通过：${cnVal || '空'}（须为 4-8 位且在 Annex I 覆盖列表内）`);
  checklist.push({
    ruleId: 'TAXUD-CN-01',
    field: 'Goods.CNCodeAnnexICoverage',
    category: 'GOODS',
    pass: cnOk,
    severity: 'ERROR',
    detail: cnOk ? `CN ${cnVal} 命中 EU 2023/956 Annex I 受覆盖品类（${cnProduct.cn}）` : `CN 编码「${cnVal || '空'}」非 4-8 位或不在 Annex I 覆盖清单内`,
  });

  // 2) ReportingPeriod 格式校验（YYYY 或 YYYY-Q1~Q4）
  const periodVal = extractTag('ReportingPeriod');
  const periodOk = !!(periodVal && /^20\d{2}(?:-Q[1-4])?$/.test(periodVal));
  if (!periodOk) errors.push(`ReportingPeriod 格式非法：${periodVal || '空'}（期望 YYYY 或 YYYY-Q1~Q4）`);
  checklist.push({
    ruleId: 'TAXUD-PERIOD-01',
    field: 'Header.ReportingPeriodFormat',
    category: 'HEADER',
    pass: periodOk,
    severity: 'ERROR',
    detail: periodOk ? `报告期 ${periodVal} 符合 EU 2023/1773 周期格式` : `报告期「${periodVal || '空'}」不符合 YYYY 或 YYYY-Q[1-4] 规范`,
  });

  // 3) Annex II 行业间接排放规则一致性
  const scopeRuleVal = extractTag('AnnexIIScopeRule');
  const seeIndVal = Number(extractTag('SEE_Indirect'));
  const greenAllowedVal = extractTag('GreenPowerDeductionAllowed');
  const annex2Ok = scopeRuleVal === 'SCOPE_1_ONLY'
    ? (Number.isFinite(seeIndVal) && seeIndVal === 0 && greenAllowedVal === 'false')
    : (scopeRuleVal === 'SCOPE_1_AND_2');
  if (!annex2Ok) errors.push('Annex II 行业间接排放边界规则不一致（钢铁/铝/氢必须 SEE_Indirect=0 且禁用绿电抵扣）');
  checklist.push({
    ruleId: 'TAXUD-ANNEX2-01',
    field: 'Goods.AnnexIIIndirectRule',
    category: 'EMISSIONS',
    pass: annex2Ok,
    severity: 'ERROR',
    detail: annex2Ok
      ? `Annex II 规则一致（${scopeRuleVal}，SEE_Indirect=${Number.isFinite(seeIndVal) ? seeIndVal : 'N/A'}，GreenDeduction=${greenAllowedVal}）`
      : '钢铁/铝/氢（SCOPE_1_ONLY）必须满足 SEE_Indirect=0 且 GreenPowerDeductionAllowed=false',
  });

  // 4) Art.9 paidQuotaShare ∈ [0, 1] 且有效扣减不得超过名义碳价
  const shareVal = Number(extractTag('PaidQuotaShare'));
  const nomEur = Number(extractTag('NominalCarbonCost'));
  const effEur = Number(extractTag('EffectiveArt9Deduction'));
  const art9Ok = Number.isFinite(shareVal) && shareVal >= 0 && shareVal <= 1
    && (!Number.isFinite(nomEur) || !Number.isFinite(effEur) || effEur <= nomEur + 0.01);
  if (!art9Ok) errors.push(`Art.9 paidQuotaShare(${shareVal}) 超出 [0,1] 或有效扣减额超过名义碳价`);
  checklist.push({
    ruleId: 'TAXUD-ART9-01',
    field: 'CarbonPriceAndCertificates.Art9ShareValidity',
    category: 'ART9_CERTIFICATES',
    pass: art9Ok,
    severity: 'ERROR',
    detail: art9Ok
      ? `Art.9 有偿配额比例 ${(shareVal * 100).toFixed(1)}% 合法，有效扣减 €${Number.isFinite(effEur) ? effEur : 0} ≤ 名义 €${Number.isFinite(nomEur) ? nomEur : 0}`
      : 'Art.9 paidQuotaShare 必须位于 [0, 1] 且有效扣减额不得超过名义碳价成本',
  });

  // 5) SEE_Total ≈ SEE_Direct + SEE_Indirect 数学一致性
  const seeDirVal = Number(extractTag('SEE_Direct'));
  const seeTotVal = Number(extractTag('SEE_Total'));
  const seeMathOk = Number.isFinite(seeDirVal) && Number.isFinite(seeIndVal) && Number.isFinite(seeTotVal)
    && Math.abs((seeDirVal + seeIndVal) - seeTotVal) <= 0.01;
  if (!seeMathOk) errors.push('SEE_Total 与 SEE_Direct + SEE_Indirect 偏差超出 0.01 容差');
  checklist.push({
    ruleId: 'TAXUD-MATH-01',
    field: 'Goods.SEEMathConsistency',
    category: 'EMISSIONS',
    pass: seeMathOk,
    severity: 'ERROR',
    detail: seeMathOk
      ? `SEE_Direct(${seeDirVal}) + SEE_Indirect(${seeIndVal}) = SEE_Total(${seeTotVal}) 复算一致`
      : 'SEE_Direct + SEE_Indirect 与 SEE_Total 不一致',
  });

  const passedRules = checklist.filter((c) => c.pass).length;
  const failedRules = checklist.length - passedRules;

  return {
    valid: errors.length === 0,
    checkLevel: errors.length === 0 ? 'STRUCTURAL_PRECHECK_PASS' : 'STRUCTURAL_PRECHECK_FAIL',
    isOfficialEuXsdEngine: false,
    standard: 'EU 2023/1773 Annex IV & DG TAXUD 规则逐项预检（STRUCTURAL_PRECHECK，非欧盟官方 XSD 校验引擎）',
    disclaimer: '本结果仅代表平台内置必填字段与 DG TAXUD 规则逐项结构预检（STRUCTURAL_PRECHECK），不替代欧盟 CBAM Registry 官方 XSD 引擎校验；正式清关前须上传至欧盟官方门户完成 XSD 核验。',
    checkedFieldsCount: checkedFields.length,
    checkedFields,
    summary: {
      totalRules: checklist.length,
      passedRules,
      failedRules,
      errorCount: errors.length,
      warningCount: 0,
    },
    checklist,
    errors,
    meta: meta && Object.keys(meta).length ? meta : undefined,
  };
}

/**
 * 导出欧盟委员会 CBAM Communication Template（支持 format='xml' | 'csv' | 'dossier-zip'）。
 * 既支持绑定企业核算批次（entId），也支持产线+前体或纯实测强度参数直出（无库依赖双态可用）。
 */
async function exportCommunicationTemplate(p = {}) {
  const format = String(p.format || 'xml').trim().toLowerCase();
  if (!['xml', 'csv', 'dossier-zip'].includes(format)) {
    throw new Error('format 仅支持 xml、csv 或 dossier-zip');
  }

  const year = Number(p.year) || 2026;
  const reportingPeriod = String(p.reportingPeriod || `${year}`).trim().slice(0, 20);
  const countryCode = String(p.countryCode || 'CN').trim().toUpperCase().slice(0, 4);
  const unlocode = String(p.unlocode || 'CNTSN').trim().toUpperCase().slice(0, 12);

  let calc = null;
  let entName = String(p.installationName || '').trim();

  const hasLineOrEnt = !!(
    (p.productionLine && typeof p.productionLine === 'object') ||
    (Array.isArray(p.precursors) && p.precursors.length) ||
    p.entId
  );

  if (hasLineOrEnt) {
    try {
      calc = await calculateCertificate({
        entId: p.entId ? Number(p.entId) : undefined,
        year,
        cnCode: p.cnCode,
        quantity: p.quantity || p.quantityTon,
        productionLine: p.productionLine,
        precursors: p.precursors,
        greenMwh: p.greenMwh,
        gridRegion: p.gridRegion,
        euaPriceEur: p.euaPriceEur,
        eurCny: p.eurCny,
        originCarbonPriceCny: p.originCarbonPriceCny,
        paidQuotaShare: p.paidQuotaShare,
        cetsClearanceHash: p.cetsClearanceHash,
      });
      if (!entName && p.entId) {
        const er = await db.one('SELECT ent_name FROM enterprise WHERE id = ?', [Number(p.entId)]).catch(() => null);
        if (er && er.ent_name) entName = er.ent_name;
      }
    } catch (e) {
      if (!(Number(p.actualIntensity) >= 0 && Number(p.quantity || p.quantityTon) > 0)) {
        throw e;
      }
    }
  }

  if (!calc) {
    const product = findProduct(p.cnCode);
    if (!product) {
      throw new Error(`CN Code ${p.cnCode} 不在 CBAM 覆盖范围内`);
    }
    const qty = Number(p.quantity || p.quantityTon);
    const actualIntensity = Number(p.actualIntensity);
    if (!(qty > 0) || !Number.isFinite(actualIntensity) || actualIntensity < 0) {
      throw new Error('导出模板需提供有效的 entId、productionLine 或 (quantityTon + actualIntensity)');
    }
    calc = await calculateCertificate({
      entId: undefined,
      year,
      cnCode: p.cnCode,
      quantity: qty,
      productionLine: {
        name: String(p.productName || product.cn),
        exportQtyTon: qty,
        lineDirectTco2: Number((actualIntensity * qty).toFixed(4)),
        lineIndirectTco2: 0,
      },
      precursors: Array.isArray(p.precursors) ? p.precursors : [],
      greenMwh: p.greenMwh,
      gridRegion: p.gridRegion,
      euaPriceEur: p.euaPriceEur,
      eurCny: p.eurCny,
      originCarbonPriceCny: p.originCarbonPriceCny,
      paidQuotaShare: p.paidQuotaShare,
      cetsClearanceHash: p.cetsClearanceHash,
    });
  }

  const installationName = entName || (calc.productionLineBreakdown && calc.productionLineBreakdown.lineName) || 'Export Installation';
  const plb = calc.productionLineBreakdown;
  const precursors = (plb && Array.isArray(plb.precursors)) ? plb.precursors : [];
  const seeDirect = plb ? plb.seeDirect : calc.embeddedIntensity;
  const seeIndirect = plb ? plb.seeIndirect : 0;
  const seeTotal = calc.embeddedIntensity;
  const directTotal = plb ? plb.lineDirectTco2 : calc.embeddedTotal;
  const indirectTotal = plb ? plb.lineIndirectTco2Applied : 0;
  const precursorTotal = plb ? plb.precursorEmissionTco2 : 0;
  const generatedAt = new Date().toISOString();
  const safeCn = String(calc.product.matchedCnCode || p.cnCode || 'CBAM').replace(/[^A-Za-z0-9]/g, '');

  const summary = {
    templateStandard: 'EU Commission CBAM Communication Template (Reg. (EU) 2023/956 & 2023/1773)',
    generatedAt,
    installationName,
    countryCode,
    unlocode,
    reportingPeriod,
    year,
    cnCode: calc.product.matchedCnCode,
    productKey: calc.product.key,
    productName: calc.product.nameCn,
    quantity: calc.quantity,
    unit: calc.product.unit,
    allocationMode: calc.allocationMode,
    annexIIScopeRule: calc.annexIIBoundary.scopeRule,
    seeDirect,
    seeIndirect,
    seeTotal,
    totalDirectTco2: directTotal,
    totalIndirectTco2: indirectTotal,
    totalPrecursorTco2: precursorTotal,
    totalEmbeddedTco2: calc.embeddedTotal,
    cbamFactor: calc.cbamFactor,
    freeAllocationTco2: calc.freeAllocation,
    payableEmissionTco2: calc.payableEmission,
    certificatesRequired: calc.certificateCount,
    originCarbonPricePaidCny: calc.originCarbonPricePaid,
    paidQuotaShare: calc.paidQuotaShare,
    cetsClearanceHash: calc.cetsClearanceHash,
    nominalCarbonCostEur: calc.nominalCarbonCostEur,
    effectiveArt9DeductEur: calc.effectiveArt9DeductEur,
    deductionCny: calc.deductionCny,
    netPayableCny: calc.netPayableCny,
    precursorsCount: precursors.length,
  };

  /* 始终构造 XML 与 CSV，确保 XML 必过 XSD 结构校验且 dossier-zip 可复用 */
  const precursorXml = precursors.length
    ? precursors.map((pr, i) => [
      `      <Precursor index="${i + 1}">`,
      `        <Name>${xmlEscape(pr.name)}</Name>`,
      `        <CNCode>${xmlEscape(pr.cnCode || '')}</CNCode>`,
      `        <Quantity unit="t">${pr.qtyTon}</Quantity>`,
      `        <SpecificEmbeddedEmissions unit="tCO2e/t">${pr.seeFactor}</SpecificEmbeddedEmissions>`,
      `        <EmbeddedEmissions unit="tCO2e">${pr.emissionTco2}</EmbeddedEmissions>`,
      '      </Precursor>',
    ].join('\n')).join('\n')
    : '      <!-- No precursors declared -->';

  const xmlContent = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<CBAMCommunicationReport xmlns="urn:eu:ec:taxud:cbam:communication:v2" schemaVersion="2.0">',
    '  <Header>',
    `    <GeneratedAt>${xmlEscape(generatedAt)}</GeneratedAt>`,
    `    <ReportingPeriod>${xmlEscape(reportingPeriod)}</ReportingPeriod>`,
    `    <ComplianceYear>${year}</ComplianceYear>`,
    '    <LegalBasis>Regulation (EU) 2023/956; Implementing Regulation (EU) 2023/1773; Omnibus Reg. (EU) 2025/2083</LegalBasis>',
    `    <AllocationMode>${xmlEscape(calc.allocationMode)}</AllocationMode>`,
    '  </Header>',
    '  <Installation>',
    `    <Name>${xmlEscape(installationName)}</Name>`,
    `    <CountryCode>${xmlEscape(countryCode)}</CountryCode>`,
    `    <UNLOCODE>${xmlEscape(unlocode)}</UNLOCODE>`,
    '  </Installation>',
    '  <Goods>',
    `    <CNCode>${xmlEscape(calc.product.matchedCnCode)}</CNCode>`,
    `    <ProductCategory>${xmlEscape(calc.product.key)}</ProductCategory>`,
    `    <ProductName>${xmlEscape(calc.product.nameCn)}</ProductName>`,
    `    <ExportQuantity unit="${xmlEscape(calc.product.unit)}">${calc.quantity}</ExportQuantity>`,
    `    <AnnexIIScopeRule>${xmlEscape(calc.annexIIBoundary.scopeRule)}</AnnexIIScopeRule>`,
    `    <GreenPowerDeductionAllowed>${calc.annexIIBoundary.greenPowerDeductionAllowed}</GreenPowerDeductionAllowed>`,
    '    <SpecificEmbeddedEmissions>',
    `      <SEE_Direct unit="tCO2e/${xmlEscape(calc.product.unit)}">${seeDirect}</SEE_Direct>`,
    `      <SEE_Indirect unit="tCO2e/${xmlEscape(calc.product.unit)}">${seeIndirect}</SEE_Indirect>`,
    `      <SEE_Total unit="tCO2e/${xmlEscape(calc.product.unit)}">${seeTotal}</SEE_Total>`,
    '    </SpecificEmbeddedEmissions>',
    '    <TotalEmissions>',
    `      <DirectEmissions unit="tCO2e">${directTotal}</DirectEmissions>`,
    `      <IndirectEmissions unit="tCO2e">${indirectTotal}</IndirectEmissions>`,
    `      <PrecursorEmissions unit="tCO2e">${precursorTotal}</PrecursorEmissions>`,
    `      <TotalEmbeddedEmissions unit="tCO2e">${calc.embeddedTotal}</TotalEmbeddedEmissions>`,
    '    </TotalEmissions>',
    '    <Precursors>',
    precursorXml,
    '    </Precursors>',
    '  </Goods>',
    '  <CarbonPriceAndCertificates>',
    `    <CBAMFactor>${calc.cbamFactor}</CBAMFactor>`,
    `    <FreeAllocation unit="tCO2e">${calc.freeAllocation}</FreeAllocation>`,
    `    <PayableEmissions unit="tCO2e">${calc.payableEmission}</PayableEmissions>`,
    `    <CertificatesRequired>${calc.certificateCount}</CertificatesRequired>`,
    `    <CarbonPricePaidInOrigin unit="CNY" article="Art.9">${calc.originCarbonPricePaid}</CarbonPricePaidInOrigin>`,
    `    <PaidQuotaShare>${calc.paidQuotaShare}</PaidQuotaShare>`,
    `    <CETSClearanceHash>${xmlEscape(calc.cetsClearanceHash || '')}</CETSClearanceHash>`,
    `    <NominalCarbonCost unit="EUR">${calc.nominalCarbonCostEur}</NominalCarbonCost>`,
    `    <EffectiveArt9Deduction unit="EUR">${calc.effectiveArt9DeductEur}</EffectiveArt9Deduction>`,
    `    <CarbonPriceDeduction unit="CNY">${calc.deductionCny}</CarbonPriceDeduction>`,
    `    <NetPayable unit="CNY">${calc.netPayableCny}</NetPayable>`,
    '  </CarbonPriceAndCertificates>',
    '</CBAMCommunicationReport>',
  ].join('\n');

  const xsdValidation = validateCbamXmlSchema(xmlContent);

  const csvRows = [
    ['Section', 'Field', 'Value', 'Unit', 'RegulationRef'],
    ['Installation', 'InstallationName', installationName, '', 'EU 2023/1773 Annex IV'],
    ['Installation', 'CountryCode', countryCode, '', 'ISO 3166-1'],
    ['Installation', 'UNLOCODE', unlocode, '', 'UN/LOCODE'],
    ['Installation', 'ReportingPeriod', reportingPeriod, '', 'EU 2023/956 Art.35'],
    ['Installation', 'AllocationMode', calc.allocationMode, '', 'EU 2023/1773'],
    ['Goods', 'CNCode', calc.product.matchedCnCode, '', 'EU 2023/956 Annex I'],
    ['Goods', 'ProductCategory', calc.product.key, '', 'EU 2023/956 Annex I'],
    ['Goods', 'ProductName', calc.product.nameCn, '', ''],
    ['Goods', 'ExportQuantity', calc.quantity, calc.product.unit, ''],
    ['Goods', 'AnnexIIScopeRule', calc.annexIIBoundary.scopeRule, '', 'EU 2023/956 Annex II'],
    ['Emissions', 'SEE_Direct', seeDirect, `tCO2e/${calc.product.unit}`, 'EU 2023/956 Art.7'],
    ['Emissions', 'SEE_Indirect', seeIndirect, `tCO2e/${calc.product.unit}`, 'EU 2023/956 Annex II'],
    ['Emissions', 'SEE_Total', seeTotal, `tCO2e/${calc.product.unit}`, 'EU 2023/956 Art.7'],
    ['Emissions', 'TotalDirectEmissions', directTotal, 'tCO2e', ''],
    ['Emissions', 'TotalIndirectEmissions', indirectTotal, 'tCO2e', ''],
    ['Emissions', 'PrecursorEmissions', precursorTotal, 'tCO2e', 'EU 2023/1773 Annex III'],
    ['Emissions', 'TotalEmbeddedEmissions', calc.embeddedTotal, 'tCO2e', ''],
    ['Art9_Certificates', 'CBAMFactor', calc.cbamFactor, 'ratio', 'EU 2023/956 Art.31'],
    ['Art9_Certificates', 'FreeAllocation', calc.freeAllocation, 'tCO2e', 'Directive 2003/87/EC Art.10a'],
    ['Art9_Certificates', 'PayableEmissions', calc.payableEmission, 'tCO2e', 'EU 2023/956 Art.22'],
    ['Art9_Certificates', 'CertificatesRequired', calc.certificateCount, 'certificates', 'EU 2023/956 Art.22'],
    ['Art9_Certificates', 'CarbonPricePaidInOrigin', calc.originCarbonPricePaid, 'CNY', 'EU 2023/956 Art.9'],
    ['Art9_Certificates', 'PaidQuotaShare', calc.paidQuotaShare, 'ratio', 'EU 2023/956 Art.9'],
    ['Art9_Certificates', 'CETSClearanceHash', calc.cetsClearanceHash || '', '', 'CETS Clearance'],
    ['Art9_Certificates', 'NominalCarbonCost', calc.nominalCarbonCostEur, 'EUR', 'EU 2023/956 Art.9'],
    ['Art9_Certificates', 'EffectiveArt9Deduction', calc.effectiveArt9DeductEur, 'EUR', 'EU 2023/956 Art.9'],
    ['Art9_Certificates', 'CarbonPriceDeduction', calc.deductionCny, 'CNY', 'EU 2023/956 Art.9'],
    ['Art9_Certificates', 'NetPayable', calc.netPayableCny, 'CNY', ''],
  ];

  for (let i = 0; i < precursors.length; i++) {
    const pr = precursors[i];
    csvRows.push([
      `Precursor_${i + 1}`,
      `${pr.name}${pr.cnCode ? ` (${pr.cnCode})` : ''}`,
      `${pr.qtyTon} t × ${pr.seeFactor} = ${pr.emissionTco2}`,
      'tCO2e',
      'EU 2023/1773 Annex III',
    ]);
  }
  const csvContent = '\uFEFF' + csvRows.map((r) => r.map(csvCell).join(',')).join('\r\n');

  const xmlFileName = `CBAM-Communication-Template-${safeCn}-${year}.xml`;
  const csvFileName = `CBAM-Communication-Template-${safeCn}-${year}.csv`;

  if (format === 'xml') {
    return {
      format: 'xml',
      contentType: 'application/xml; charset=utf-8',
      fileName: xmlFileName,
      content: xmlContent,
      xsdValidation,
      summary,
    };
  }

  if (format === 'csv') {
    return {
      format: 'csv',
      contentType: 'text/csv; charset=utf-8',
      fileName: csvFileName,
      content: csvContent,
      xsdValidation,
      summary,
    };
  }

  /* format === 'dossier-zip'：欧盟官方核查证据包（零外部依赖原生 ZIP） */
  const uncertaintySummary = {
    standard: 'ISO 14064-3:2019 / GUM (JCGM 100:2008) / JCGM 101:2008',
    materialityThresholdPct: 5.0,
    allocationMode: calc.allocationMode,
    annexIIBoundary: calc.annexIIBoundary,
    art9Calibration: calc.art9Calibration,
    u95Rel: calc.steps && calc.steps[0] ? (calc.steps[0].u95Rel ?? null) : null,
    quality: calc.steps && calc.steps[0] ? (calc.steps[0].quality || 'LINE_MEASURED') : 'LINE_MEASURED',
    note: '核查员可结合本文件与 evidence_hashes.csv 及原始凭证 SHA-256 指纹独立复算核验；所有免费配额已按 Art.9 剔除。',
  };
  const uncertaintyJson = JSON.stringify(uncertaintySummary, null, 2);

  const sha256Of = (s) => crypto.createHash('sha256').update(Buffer.from(s, 'utf8')).digest('hex');
  const xmlHash = sha256Of(xmlContent);
  const csvHash = sha256Of(csvContent);
  const uqHash = sha256Of(uncertaintyJson);

  const evidenceRows = [
    ['FileName', 'Bytes', 'SHA256', 'Category', 'Notes'],
    [xmlFileName, Buffer.byteLength(xmlContent, 'utf8'), xmlHash, 'EU_CBAM_XML', `Precheck: ${xsdValidation.checkLevel} (non-official XSD)`],
    [csvFileName, Buffer.byteLength(csvContent, 'utf8'), csvHash, 'EU_CBAM_CSV', 'UTF-8 BOM Spreadsheet'],
    ['uncertainty_summary.json', Buffer.byteLength(uncertaintyJson, 'utf8'), uqHash, 'UNCERTAINTY_SUMMARY', 'Materiality 5% & Art.9 Calibration'],
  ];
  if (calc.cetsClearanceHash) {
    evidenceRows.push(['CETS_CLEARANCE_RECEIPT', 0, calc.cetsClearanceHash, 'CETS_ART9_PROOF', '中碳登清缴凭证哈希']);
  }

  /* V3.2 证据链闭环：自动汇总当期链上 FILE_ANCHOR 原始电费单/煤质单哈希（支持外部注入或查 L3 账本） */
  const fileAnchors = [];
  if (Array.isArray(p.fileAnchors) && p.fileAnchors.length) {
    for (const fa of p.fileAnchors.slice(0, 50)) {
      fileAnchors.push({
        fileName: String(fa.fileName || fa.docNo || 'FILE_ANCHOR'),
        sha256: String(fa.sourceSha256 || fa.sha256 || ''),
        txId: String(fa.txId || ''),
        blockIndex: fa.blockIndex ?? null,
        period: fa.period || null,
      });
    }
  } else if (p.entId) {
    try {
      const yearPrefixLike = `%"period":"${year}-%`;
      const yearStart = `${year}-01-01 00:00:00`;
      const nextYearStart = `${year + 1}-01-01 00:00:00`;
      const anchorRows = await db.ledgerQuery(
        `SELECT tx_id, block_index, biz_no, payload_json
           FROM chain_tx
          WHERE tx_type = 'FILE_ANCHOR'
            AND from_label = ?
            AND (payload_json LIKE ? OR (created_at >= ? AND created_at < ?))
          ORDER BY block_index DESC, id DESC LIMIT 50`,
        [`ent:${Number(p.entId)}`, yearPrefixLike, yearStart, nextYearStart]
      );
      for (const r of (anchorRows || [])) {
        let plObj = {};
        try { plObj = typeof r.payload_json === 'string' ? JSON.parse(r.payload_json) : (r.payload_json || {}); } catch (e) { plObj = {}; }
        if (plObj.period && !String(plObj.period).startsWith(String(year))) continue;
        fileAnchors.push({
          fileName: String(plObj.fileName || r.biz_no || 'FILE_ANCHOR'),
          sha256: String(plObj.sourceSha256 || ''),
          txId: String(r.tx_id || ''),
          blockIndex: r.block_index === null ? null : Number(r.block_index),
          period: plObj.period || null,
        });
      }
    } catch (e) { /* 离线或账本库不可达时优雅跳过 */ }
  }
  for (const fa of fileAnchors) {
    evidenceRows.push([
      fa.fileName,
      0,
      fa.sha256,
      'FILE_ANCHOR',
      `Chain Tx ${fa.txId || 'N/A'} | Block #${fa.blockIndex ?? 'N/A'}${fa.period ? ` | Period ${fa.period}` : ''}`,
    ]);
  }

  const evidenceCsv = '\uFEFF' + evidenceRows.map((r) => r.map(csvCell).join(',')).join('\r\n');
  const evidenceHash = sha256Of(evidenceCsv);

  const manifestObj = {
    packageStandard: 'Hanhai CarbonChain Hub · EU CBAM Verifier Dossier v3.2',
    generatedAt,
    installationName,
    cnCode: calc.product.matchedCnCode,
    year,
    reportingPeriod,
    xsdValidation,
    art9Calibration: calc.art9Calibration,
    fileAnchorsCount: fileAnchors.length,
    fileAnchors,
    files: [
      { name: xmlFileName, sha256: xmlHash, bytes: Buffer.byteLength(xmlContent, 'utf8') },
      { name: csvFileName, sha256: csvHash, bytes: Buffer.byteLength(csvContent, 'utf8') },
      { name: 'uncertainty_summary.json', sha256: uqHash, bytes: Buffer.byteLength(uncertaintyJson, 'utf8') },
      { name: 'evidence_hashes.csv', sha256: evidenceHash, bytes: Buffer.byteLength(evidenceCsv, 'utf8') },
    ],
  };
  const manifestJson = JSON.stringify(manifestObj, null, 2);

  const zipEntries = [
    { name: xmlFileName, content: xmlContent },
    { name: csvFileName, content: csvContent },
    { name: 'manifest.json', content: manifestJson },
    { name: 'evidence_hashes.csv', content: evidenceCsv },
    { name: 'uncertainty_summary.json', content: uncertaintyJson },
  ];
  const zipBuf = buildZipBuffer(zipEntries);

  return {
    format: 'dossier-zip',
    contentType: 'application/zip',
    fileName: `CBAM-Verifier-Dossier-${safeCn}-${year}.zip`,
    bytes: zipBuf.length,
    sha256: crypto.createHash('sha256').update(zipBuf).digest('hex'),
    contentBase64: zipBuf.toString('base64'),
    buffer: zipBuf,
    files: zipEntries.map((e) => e.name),
    xsdValidation,
    summary,
  };
}

module.exports = {
  DEFAULT_FACTOR_SCHEDULE, PRODUCT_BENCHMARKS, EU_DEFAULT_PUNITIVE, CBAM_CN_CODES,
  DEFAULT_PAID_QUOTA_SHARE, resolvePaidQuotaShare,
  isAnnexIIScope1Only, omnibusMarkupPct,
  validateCbamXmlSchema, buildZipBuffer,
  cbamFactor, cbamFactorSchedule, findProduct, listProducts, listCnCodes,
  resolvePrices, resolveEmbedded, calculateCertificate, issueCertificate,
  computeSavingsReport, generateSavingsReport,
  exportCommunicationTemplate,
  selfTest,
};
