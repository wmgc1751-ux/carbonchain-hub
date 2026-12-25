/**
 * wzOpenData.js —— 温州市数据开放平台（政府授权接口）接入层
 * ==================================================================================
 * 数据来源：温州市数据开放平台 / 温州市生态环境局
 *   数据集：污染源在线监测_废气_小时数据_重点企业信息
 *   接口目录：cata_13511（页面 iid=13512）
 *     · get_total.do              总条数
 *     · get_data.do?pageNum&pageSize   分页取数（pageSize ≤ 200）
 *     · get_dataupdate_date.do    数据更新日期
 *   鉴权：单一参数 appsecret（无签名、无 appkey），即平台文档所述
 *         「接口申请审核通过后即可进行数据接口对接」。
 *
 * 【为什么这个源对碳链通特别重要】
 * 平台此前的企业级实测数据来自河北省公开系统（见 db/10_schema_cems_cn_hourly.sql），
 * 那是**网页公开抓取**；本接口是**经授权审批后下发的政府数据服务**，
 * 数据提供单位为温州市生态环境局，审批记录可追溯。
 * 在答辩与核查场景里，"有授权文号的接口"和"从网页上扒下来的表格"是两种证据等级，
 * 因此本模块单独标记 provenance = REAL_CEMS_GOV，不与抓取数据混为一谈。
 *
 * 【拿不到的，仍然不提供】
 * 该接口的监测因子是 SO₂ / NOx / 烟尘 / CO / HCl 等**污染物**，
 * 不含 CO₂ —— GB 18485 与排污许可监测体系本就不测 CO₂。
 * 所以本模块只交付"污染物实测 + 排放量"，CO₂ 仍走活动水平法核算，
 * 绝不把污染物排放量当成 CO₂ 排放量（两者量级差 2~3 个数量级）。
 *
 * 【为什么必须做缓存】
 * 该数据集 6486 万条、每页上限 200 条 —— 全量翻页需要 32 万次请求，
 * 既不可能也不必要。开放平台对 appsecret 有调用频次风控，无节制轮询
 * 会直接被限流甚至封禁。因此：
 *   · 总条数 / 更新日期：TTL 30 分钟（这两个值本来就一天一变）
 *   · 分页数据：TTL 10 分钟，按 (pageNum,pageSize) 缓存
 *   · 任何一次真实请求都记入 stats，便于自检"到底调了几次"
 *
 * 【网络环境】
 * 与 services/datasource.js 同一套策略：先试 Node 原生 fetch，
 * 失败（本机代理常导致 socket hang up）再退回 curl 子进程。
 * 两条都失败才报错，**绝不返回编造数据**。
 *
 * @module services/wzOpenData
 */
'use strict';

const { execFileSync } = require('child_process');

/* ==================================================================================
 * 配置
 * ================================================================================== */

const BASE = 'https://data.wenzhou.gov.cn/jdop_front/interfaces';
const CATA = (process.env.WZ_CATA_ID || '13511').trim();
const TIMEOUT_MS = Number(process.env.WZ_TIMEOUT_MS || 20000);
const PAGE_SIZE_MAX = 200;

/** 缓存 TTL（毫秒） */
const TTL = {
  total: 30 * 60 * 1000,
  updateDate: 30 * 60 * 1000,
  page: 10 * 60 * 1000,
};

/** appsecret 每次现读，便于运行期替换（云端面板改环境变量无需重启也能生效） */
function secret() {
  return String(process.env.WZ_APPSECRET || '').trim();
}

/**
 * 错误信息脱敏。
 * 为什么必须有这一步：curl 的报错会把整条命令连 URL 一起吐出来，
 * 而 URL 里带着 appsecret —— 一旦这行日志被贴进工单、提交进 issue、
 * 或写进服务器日志聚合，密钥就等于公开了。密钥泄露最常见的路径
 * 不是被攻破，而是被自己打印出来。
 */
function redact(s) {
  let out = String(s == null ? '' : s);
  const sec = secret();
  if (sec) out = out.split(sec).join('***');
  return out.replace(/appsecret=[^&\s"']*/gi, 'appsecret=***');
}

/* ==================================================================================
 * 缓存与统计
 * ================================================================================== */

const cache = new Map();   // key → { at, val }
const stats = {
  requests: 0,        // 真实出网次数（不含缓存命中）
  cacheHits: 0,
  lastError: null,
  lastOkAt: null,
  lastLatencyMs: null,
};

function cacheGet(key) {
  const hit = cache.get(key);
  if (!hit) return undefined;
  const ttl = hit.ttl;
  if (Date.now() - hit.at > ttl) { cache.delete(key); return undefined; }
  stats.cacheHits++;
  return hit.val;
}

function cacheSet(key, val, ttl) {
  /* 容量保护：分页缓存最多留 50 页，够"最近若干页"用，不会无限增长 */
  if (cache.size > 50) {
    const oldest = [...cache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
    if (oldest) cache.delete(oldest[0]);
  }
  cache.set(key, { at: Date.now(), val, ttl });
  return val;
}

/* ==================================================================================
 * 取数
 * ================================================================================== */

/** 走 curl 兜底（本机/沙箱代理会拦 Node 原生 https） */
function curlJson(url) {
  const out = execFileSync('curl', [
    '-sS', '--max-time', String(Math.round(TIMEOUT_MS / 1000)),
    '-A', 'CarbonChainHub/1.0 (+open-data authorized client)',
    url,
  ], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  return JSON.parse(out);
}

/**
 * 请求一个开放平台接口并解析。
 * 平台返回恒为 200 + {status, msg, data}，业务失败体现在 status 上：
 *   status=1 成功 / status=0 失败，msg 为原因（如「参数错误,appsecret为空」）。
 * 所以"HTTP 通了"不等于"调用成功"，必须看 status —— 这是最容易误判的地方。
 */
async function request(pathAndQuery) {
  const s = secret();
  if (!s) {
    const err = new Error('未配置 WZ_APPSECRET（温州市数据开放平台的 appsecret）');
    err.code = 'NO_SECRET';
    throw err;
  }
  const url = `${BASE}/${pathAndQuery}${pathAndQuery.includes('?') ? '&' : '?'}appsecret=${encodeURIComponent(s)}`;
  const t0 = Date.now();
  stats.requests++;

  let body;
  let via = 'fetch';
  try {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { 'User-Agent': 'CarbonChainHub/1.0 (+open-data authorized client)' },
    });
    const text = await res.text();
    body = JSON.parse(text);
  } catch (e) {
    via = 'curl';
    try {
      body = curlJson(url);
    } catch (e2) {
      stats.lastError = { at: new Date().toISOString(), via, msg: redact(String(e2.message || e2)).slice(0, 200) };
      const err = new Error(`温州市数据开放平台请求失败（fetch: ${redact(e.message)}; curl: ${redact(e2.message)}）`);
      err.code = 'NETWORK';
      throw err;
    }
  }

  stats.lastLatencyMs = Date.now() - t0;

  if (!body || typeof body !== 'object') {
    const err = new Error('返回体不是 JSON 对象');
    err.code = 'BAD_BODY';
    throw err;
  }
  if (Number(body.status) !== 1) {
    /* 把平台的 msg 原样带出：典型有「参数错误,appsecret为空」「appsecret无效」
     * 「该应用未申请此接口」—— 三种原因对应三种完全不同的处理，不能一律报"失败" */
    const err = new Error(`平台返回 status=0：${body.msg || '无 msg'}`);
    err.code = 'BIZ';
    err.platformMsg = body.msg || null;
    stats.lastError = { at: new Date().toISOString(), via, msg: err.message };
    throw err;
  }

  stats.lastOkAt = new Date().toISOString();
  return body.data;
}

/* ==================================================================================
 * 三个官方接口
 * ================================================================================== */

/** 数据总条数 → Number */
async function getTotal() {
  const c = cacheGet('total');
  if (c !== undefined) return c;
  const data = await request(`cata_${CATA}/get_total.do`);
  return cacheSet('total', Number(data || 0), TTL.total);
}

/** 数据更新日期 → 'YYYY-MM-DD' 字符串 */
async function getUpdateDate() {
  const c = cacheGet('updateDate');
  if (c !== undefined) return c;
  const data = await request(`cata_${CATA}/get_dataupdate_date.do`);
  return cacheSet('updateDate', data === null || data === undefined ? null : String(data), TTL.updateDate);
}

/**
 * 取一页数据。
 * @param {number} pageNum 从 1 开始
 * @param {number} pageSize ≤ 200
 * @returns {Promise<Array<object>>} 原始行（字段名见平台文档）
 */
async function getPage(pageNum = 1, pageSize = PAGE_SIZE_MAX) {
  const p = Math.max(1, Math.floor(Number(pageNum) || 1));
  const size = Math.min(PAGE_SIZE_MAX, Math.max(1, Math.floor(Number(pageSize) || PAGE_SIZE_MAX)));
  const key = `page:${p}:${size}`;
  const c = cacheGet(key);
  if (c !== undefined) return c;
  const data = await request(`cata_${CATA}/get_data.do?pageNum=${p}&pageSize=${size}`);
  /* 有的目录返回 data 为对象包装（{list:[]}），这里统一成数组 */
  const rows = Array.isArray(data) ? data : (Array.isArray(data && data.list) ? data.list : []);
  return cacheSet(key, rows, TTL.page);
}

/**
 * 顺序取前 N 页（用于演示取样，不做全量）。
 * 遇到空页即停，避免在数据边界上白跑请求。
 */
async function getFirstPages(pages = 3, pageSize = PAGE_SIZE_MAX) {
  const out = [];
  for (let i = 1; i <= pages; i++) {
    const rows = await getPage(i, pageSize);
    if (!rows.length) break;
    out.push(...rows);
    if (rows.length < pageSize) break;   // 最后一页
  }
  return out;
}

/* ==================================================================================
 * 字段解析 —— 平台文档的标签是错位的，必须以数据实际形态判定
 * ================================================================================== */

/**
 * 平台「返回参数」表原文：
 *   PKBH 排口编号 / PKMC 排口名称 / YZMC 因子编号 / QYBH 因子名称 /
 *   QYMC 企业编号 / YZBH 企业名称
 *
 * 三组「X 编号 / X 名称」的**标签整体错位了一格**。按命名规律，
 * 真实含义几乎必然是：
 *   PKBH=排口编号 PKMC=排口名称 YZBH=因子编号 YZMC=因子名称
 *   QYBH=企业编号 QYMC=企业名称
 * 但这是推断，不是事实 —— 所以本模块不硬编码推断结果，
 * 而是用 guessFieldRoles() 拿真实样本**判定**，判定结果随数据一起返回。
 * 判据：
 *   · 因子编号应为短代码（字母数字，不含汉字）
 *   · 因子名称应为中文（二氧化硫/氮氧化物/烟尘…）
 *   · 企业名称应含公司/厂/集团/热电/水泥等主体后缀
 *   · 企业编号应为统一社会信用代码或纯代码
 */
const ENT_SUFFIX = /(公司|厂|集团|热电|水泥|钢|化工|纸业|能源|环保|污水|焚烧)/;

/**
 * 汉字区间。
 *
 * 【为什么用 RegExp 构造，不写字面量 /[\u4e00-\u9fa5]/】
 * 这个项目里这份源码经多道工具链读写（编辑器、补丁、编码转换），
 * 字面量中的 `[` `]` 与 `\u` 转义组合被吞过一次：`/[\u4e00-\u9fa5]/` 变成了
 * `/\u4e00-\u9fa5/`——方括号消失，正则退化为「匹配"一-龥"这三个字符的字面序列」，
 * 于是所有"含汉字"判断恒为 false。这种错误不抛异常，只让判定逻辑静默反转，
 * 最终表现为"字段角色判错、企业名被当成编号"。
 * 用码点构造 + String.fromCharCode，全程不出现反斜杠转义，任何工具链都无法破坏它。
 */
const CJK_RE = new RegExp('[' + String.fromCharCode(0x4e00) + '-' + String.fromCharCode(0x9fa5) + ']');

/**
 * 大小写无关取字段。
 *
 * 【为什么必须有这一层】
 * 平台文档把字段写成大写 PKBH/YZBH/JCZ；但平台自己的「接口预览」返回的是
 * **全小写** pkbh/yzbh/jcz。文档与实现不一致，而 JS 的 obj.XXX 是大小写敏感的 ——
 * 直接读 r.YZBH 会全部拿到 undefined，然后 normalizeRow 静默返回一屏 null。
 * 这种错误不会抛异常、不会报错，只会让整条链路产出空值 —— 比崩溃危险得多。
 * 所以取值一律走 pick()，原始 key 保留在 raw 里可回查。
 */
function pick(row, key) {
  if (!row || key == null) return undefined;
  if (Object.prototype.hasOwnProperty.call(row, key)) return row[key];
  const lower = String(key).toLowerCase();
  if (Object.prototype.hasOwnProperty.call(row, lower)) return row[lower];
  for (const k of Object.keys(row)) {
    if (k.toLowerCase() === lower) return row[k];
  }
  return undefined;
}

function looksLikeCode(v) {
  const s = String(v == null ? '' : v).trim();
  if (!s) return null;                      // 空值：不构成证据，不计分也不扣分
  /* 排除含汉字的"名称"；纯数字/字母/-/_ 视为代码 */
  return !CJK_RE.test(s);
}

function looksLikeEntityName(v) {
  const s = String(v == null ? '' : v).trim();
  if (!s) return null;
  return CJK_RE.test(s) && ENT_SUFFIX.test(s);
}

/**
 * 判定字段角色。
 *
 * 【为什么改成"两个假设各打分"而不是数票】
 * 初版判据要求「因子名称是中文」才算支持错位假设。但真实数据里 yzmc 是**空串**
 * （因子名称整列为空，只有编号 508），于是错位假设一分不得、文档假设反而得了一分，
 * 判定结果直接反过来 —— 越是残缺的数据，越容易把判据带偏。
 * 现在改成：把两个假设各自展开成四条可验证的断言，逐条打分（空值视为无效证据跳过），
 * 谁的命中率高听谁的。残缺字段只会降低总样本量，不会反向投票。
 *
 * 2026-11-26 真机样本的判定结果（置信度 HIGH）：
 *   qymc=温州凯弘新能源管理有限公司 → 企业名称
 *   qybh=5426 → 企业编号
 *   yzbh=508  → 因子编号
 *   yzmc=""   → 因子名称（整列为空，需靠污染物代码表反查）
 * 即：文档把三组「编号/名称」整体错位一格的判断成立。
 *
 * @returns {{swapped:boolean, confidence:string, evidence:object, roles:object}}
 */
function guessFieldRoles(rows = []) {
  const sample = rows.slice(0, Math.min(rows.length, 20));
  let swappedScore = 0, swappedTotal = 0;
  let asIsScore = 0, asIsTotal = 0;

  /* 一条断言：期望值非空时才计入分母，命中计 1 分 */
  const assert = (v, fn) => {
    const r = fn(v);
    if (r === null) return { hit: 0, counted: 0 };
    return { hit: r ? 1 : 0, counted: 1 };
  };

  for (const row of sample) {
    const yzbh = pick(row, 'YZBH'), yzmc = pick(row, 'YZMC');
    const qybh = pick(row, 'QYBH'), qymc = pick(row, 'QYMC');

    /* 假设 H1（标签错位，我方判断）：YZBH=因子编号 YZMC=因子名称 YQ… */
    for (const a of [
      assert(qymc, looksLikeEntityName),   // 企业名称应是"…有限公司"
      assert(qybh, looksLikeCode),         // 企业编号应是代码
      assert(yzbh, looksLikeCode),         // 因子编号应是代码
      assert(yzmc, (v) => (CJK_RE.test(String(v)) ? true : null)), // 因子名称应是中文，空则跳过
    ]) { swappedScore += a.hit; swappedTotal += a.counted; }

    /* 假设 H2（文档字面）：YZBH=企业名称 YZMC=因子编号 QYBH=因子名称 QYMC=企业编号 */
    for (const a of [
      assert(yzbh, looksLikeEntityName),
      assert(yzmc, looksLikeCode),
      assert(qybh, (v) => (CJK_RE.test(String(v)) ? true : null)),
      assert(qymc, looksLikeCode),
    ]) { asIsScore += a.hit; asIsTotal += a.counted; }
  }

  const rate = (s, t) => (t ? s / t : 0.5);
  const h1 = rate(swappedScore, swappedTotal);
  const h2 = rate(asIsScore, asIsTotal);
  const swapped = h1 >= h2;
  const gap = Math.abs(h1 - h2);

  return {
    swapped,
    confidence: swappedTotal + asIsTotal === 0 ? 'LOW（样本无有效证据，需人工确认）'
      : (gap > 0.5 ? 'HIGH' : 'MEDIUM'),
    evidence: {
      sample: sample.length,
      h1_rate: +h1.toFixed(2), h1_hits: `${swappedScore}/${swappedTotal}`,
      h2_rate: +h2.toFixed(2), h2_hits: `${asIsScore}/${asIsTotal}`,
    },
    roles: swapped
      ? { outletCode: 'PKBH', outletName: 'PKMC', factorCode: 'YZBH', factorName: 'YZMC', entCode: 'QYBH', entName: 'QYMC' }
      : { outletCode: 'PKBH', outletName: 'PKMC', factorCode: 'YZMC', factorName: 'QYBH', entCode: 'QYMC', entName: 'YZBH' },
  };
}

/**
 * 监测时间解析。
 * 真实取值形如 "2018-01-01 23:00:00.0"（Java Timestamp，尾部带 .0）。
 * 直接 new Date('...23:00:00.0') 在部分运行环境下返回 Invalid Date，
 * 所以这里显式拆字段构造，末尾小数秒一律丢弃。
 * 语义：平台给的是**北京时间**（本地时区），构造后统一转 ISO（UTC）输出，
 * 以便与账本表里 UTC 口径的 DATETIME 对齐。
 */
function parseTime(v) {
  if (v === null || v === undefined || v === '') return null;
  const s = String(v).trim();
  if (/^\d{10}$/.test(s)) return new Date(Number(s) * 1000);
  if (/^\d{13}$/.test(s)) return new Date(Number(s));
  const m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?/);
  if (m) {
    const d = new Date(
      Number(m[1]), Number(m[2]) - 1, Number(m[3]),
      Number(m[4] || 0), Number(m[5] || 0), Number(m[6] || 0)
    );
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const t = new Date(s);
  return Number.isNaN(t.getTime()) ? null : t;
}

function numOrNull(v) {
  if (v === null || v === undefined) return null;
  /* 空串必须单独判掉：Number('') === 0，而 JSON 里空排放量是 "" 不是 null。
   * 少了这一行，整列空排放量会静默变成 0 kg —— 一份"零排放"的假数据，
   * 比缺数据危险得多（缺数据至少看得出来）。
   * 序号列实测出现过非数字（"…Stress" 这类压测行），同样必须丢成 null。 */
  const s = String(v).replace(/,/g, '').trim();
  if (s === '') return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

const strOrNull = (v) => {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s === '' ? null : s;
};

/**
 * 归一化一行 → 与字段角色无关的语义结构。
 * 保留 raw，任何时候都能回到原始报文核对。
 */
function normalizeRow(raw, roles) {
  const R = roles || guessFieldRoles([raw]).roles;
  const at = parseTime(pick(raw, 'JCSJ'));
  return {
    seq: numOrNull(pick(raw, 'XH')),
    entCode: strOrNull(pick(raw, R.entCode)),
    entName: strOrNull(pick(raw, R.entName)),
    outletCode: strOrNull(pick(raw, R.outletCode)),
    outletName: strOrNull(pick(raw, R.outletName)),
    factorCode: strOrNull(pick(raw, R.factorCode)),
    factorName: strOrNull(pick(raw, R.factorName)),
    monitoredAt: at ? at.toISOString() : null,
    /* JCZ 监测值：浓度（mg/m³）；WRWPFL 污染物排放量（kg 或 t，平台未注明单位，
     * 需按因子名称与量级实测判定 —— 不做猜测性换算）。
     * 实测：压测行与早期行这两列常为空串，必须允许 null。 */
    value: numOrNull(pick(raw, 'JCZ')),
    emission: numOrNull(pick(raw, 'WRWPFL')),
    exceed: strOrNull(pick(raw, 'CBZT')),
    raw,
  };
}

/* ==================================================================================
 * 污染物识别与透视（供 CEMS 表 / 前端图表使用）
 * ================================================================================== */

/** 因子名称 → 平台内部代号。只做标准化，不做单位换算。 */
const FACTOR_ALIAS = [
  { key: 'so2', re: /(二氧化硫|SO2|SO₂)/i },
  { key: 'nox', re: /(氮氧化物|NOx|NOX)/ },
  { key: 'pm', re: /(烟尘|颗粒物|粉尘|PM)/i },
  { key: 'co', re: /(一氧化碳|CO)/i },
  { key: 'hcl', re: /(氯化氢|HCl)/i },
  { key: 'o2', re: /(氧含量|含氧量|O2)/i },
  { key: 'flow', re: /(烟气量|流量|标干流量)/ },
  { key: 'temp', re: /(温度)/ },
  { key: 'humidity', re: /(湿度|水分)/ },
  { key: 'pressure', re: /(压力)/ },
];

function factorKey(name) {
  const s = String(name || '');
  for (const f of FACTOR_ALIAS) if (f.re.test(s)) return f.key;
  return 'other';
}

/**
 * 长表 → 宽表：同一 (排口, 监测小时) 的多个因子合并成一行。
 * 这是把开放平台数据落进 cems_cn_hourly 之类宽表的必要一步，
 * 也是前端"一个排口一小时一个点"的图表格点。
 */
function pivotByOutletHour(rows, roles) {
  const R = roles || guessFieldRoles(rows).roles;
  const map = new Map();
  for (const raw of rows) {
    const n = normalizeRow(raw, R);
    if (!n.monitoredAt || !n.outletName) continue;
    const hour = n.monitoredAt.slice(0, 13);   // YYYY-MM-DDTHH
    const key = `${n.outletName}|${hour}`;
    let g = map.get(key);
    if (!g) {
      g = {
        entCode: n.entCode, entName: n.entName,
        outletCode: n.outletCode, outletName: n.outletName,
        monitoredAt: `${hour}:00:00.000Z`,
        factors: {}, emissions: {}, codes: {}, exceed: null, rawCount: 0,
      };
      map.set(key, g);
    }
    /* 因子名称整列为空是**常态**（实测 yzmc="" ，只有编号如 508）。
     * 这时不能把它们全塞进 'other' 里互相覆盖，否则同一小时多个因子只剩最后一个。
     * 用编号做兜底键，codes 里保留编号，等污染物代码表接进来再翻译成名称。 */
    let k = factorKey(n.factorName);
    if (k === 'other' && n.factorCode) k = `code${n.factorCode}`;
    if (n.factorCode) g.codes[k] = n.factorCode;
    if (n.value !== null) g.factors[k] = n.value;
    if (n.emission !== null) g.emissions[k] = n.emission;
    if (n.exceed && n.exceed !== '正常') g.exceed = n.exceed;
    g.rawCount++;
  }
  return [...map.values()];
}

/* ==================================================================================
 * 自检 —— 一次调用把"能不能用"说清楚
 * ================================================================================== */

/**
 * 探测：连通性 + 鉴权 + 数据形态，一次给全。
 * 不抛异常，把失败原因结构化返回，便于脚本直接打印。
 *
 * @param {{samplePages?:number, pageSize?:number, withTotal?:boolean}} [opts]
 * @returns {Promise<object>} dataState 取值：
 *   OK           拿到数据，可接入
 *   EMPTY        鉴权通过（status=1）但 data 为空 —— 授权有效、数据侧无数据
 *   NO_AUTH      平台明确拒绝（status=0），如「此接口申请没有通过审核」
 *   NO_SECRET    本地未配置 appsecret
 *   UNREACHABLE  网络不通/超时/网关 5xx
 *
 * 【为什么把 EMPTY 单独列为一态】
 * 平台对"没有授权"和"授权了但查不到数据"给的是两种完全不同的回应：
 *   · 没有授权 → status=0 + msg「此接口申请没有通过审核」（HTTP 很快返回）
 *   · 有授权但无数据 → status=1 + data:[]（HTTP 同样很快返回）
 * 如果两者都归为"失败"，排查方向会南辕北辙：前者要去补审批，
 * 后者要去问数据提供方。业务代码遇到 EMPTY 也不该重试 —— 重试一万次还是空。
 */
async function probe(opts = {}) {
  const startedAt = Date.now();
  const out = {
    ok: false,
    dataState: 'UNKNOWN',
    secretConfigured: !!secret(),
    cataId: CATA,
    steps: [],
    roles: null,
    total: null,
    updateDate: null,
    sample: [],
    pivoted: [],
    stats: null,
    latencyMs: null,
    error: null,
  };

  const step = (name, pass, note) => out.steps.push({ name, pass, note: note ? redact(note) : note });
  const finish = () => {
    out.latencyMs = Date.now() - startedAt;
    out.stats = { ...stats };
    return out;
  };

  if (!secret()) {
    out.dataState = 'NO_SECRET';
    step('appsecret 已配置', false, '未设置 WZ_APPSECRET');
    out.error = { code: 'NO_SECRET', msg: '缺少 WZ_APPSECRET：请到 个人中心→我的应用→应用详情 复制 appsecret，写入 .env' };
    return finish();
  }
  step('appsecret 已配置', true, `长度 ${secret().length}（不打印内容）`);

  /* ① 更新日期 —— 最轻的一次调用：不碰数据表，平台侧约 0.2 s 返回。
   *    用它探连通性，比用 get_total 稳妥得多（后者要对 6486 万条做 COUNT）。 */
  try {
    out.updateDate = await getUpdateDate();
    step('数据更新查询接口', true, `数据源最新日期 ${out.updateDate}`);
  } catch (e) {
    out.dataState = 'UNREACHABLE';
    step('数据更新查询接口', false, e.message);
    out.error = { code: e.code || 'UNKNOWN', msg: e.message, platformMsg: e.platformMsg || null };
    return finish();
  }

  /* ② 分页接口 —— 鉴权 + 有没有数据，一次问清 */
  try {
    const pages = Math.max(1, Math.min(5, Number(opts.samplePages) || 1));
    const pageSize = Math.max(1, Math.min(PAGE_SIZE_MAX, Number(opts.pageSize) || 20));
    const rows = await getFirstPages(pages, pageSize);

    step('分页接口鉴权通过', true, 'status=1，平台已确认本应用拥有该接口授权');

    if (!rows.length) {
      out.dataState = 'EMPTY';
      step('返回数据非空', false, 'status=1 但 data 为空数组');
      out.error = {
        code: 'EMPTY',
        msg: '接口调用成功（鉴权通过），但平台返回 0 行数据',
        platformMsg: null,
      };
      return finish();
    }

    step('返回数据非空', true, `${rows.length} 行`);
    out.roles = guessFieldRoles(rows);
    step('字段角色判定', true,
      `文档标签${out.roles.swapped ? '错位' : '可用'}，置信度 ${out.roles.confidence}`);
    out.sample = rows.slice(0, 5).map((r) => normalizeRow(r, out.roles.roles));
    out.pivoted = pivotByOutletHour(rows, out.roles.roles).slice(0, 3);
    out.ok = true;
    out.dataState = 'OK';
  } catch (e) {
    out.dataState = e.code === 'BIZ' ? 'NO_AUTH' : 'UNREACHABLE';
    step('分页接口鉴权通过', false, e.message);
    out.error = { code: e.code || 'UNKNOWN', msg: e.message, platformMsg: e.platformMsg || null };
  }

  /* ③ 总条数 —— 默认跳过。
   * 实测：该接口要对该数据集 6486 万条做 COUNT，平台侧 60 s 触发 504 Gateway Time-out。
   * 这不是我们的超时设短了 —— nginx 先于我们放弃。所以默认不调，需要时显式打开。 */
  if (opts.withTotal) {
    try {
      out.total = await getTotal();
      step('总条数接口', true, `总条数 ${out.total}`);
    } catch (e) {
      step('总条数接口', false, e.message);
    }
  } else {
    step('总条数接口（默认跳过）', true, '该接口对 6486 万条做 COUNT，实测平台侧 504；需要时加 --with-total');
  }

  return finish();
}

/** 运行期状态（供 /api 健康检查显示"这份数据有多新"） */
function status() {
  return {
    configured: !!secret(),
    cataId: CATA,
    base: BASE,
    cacheSize: cache.size,
    ttl: TTL,
    stats: { ...stats },
  };
}

function clearCache() {
  cache.clear();
}

module.exports = {
  BASE, CATA, PAGE_SIZE_MAX,
  getTotal, getUpdateDate, getPage, getFirstPages,
  guessFieldRoles, normalizeRow, pivotByOutletHour, factorKey,
  probe, status, clearCache,
  _stats: stats,
  /* 供测试断言"汉字判据确实生效"——这类被工具链改坏的正则只能靠显式测试兜住 */
  _re: { CJK: CJK_RE, ENT: ENT_SUFFIX, pick, looksLikeCode, looksLikeEntityName },
};
