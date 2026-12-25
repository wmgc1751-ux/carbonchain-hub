#!/usr/bin/env node
/**
 * 温州开放数据平台 —— 应用/密钥 × 接口 体检矩阵
 *
 * 用途：当你名下可能有多个「应用」（每个应用一个 AppSecret），
 *      而审批通过的那条申请只绑定了其中某一个时，用本脚本一次扫完，
 *      直接看哪个 AppSecret 对应「已授权且有数据」。
 *
 * 用法：
 *   1) 单个密钥
 *      node server/scripts/wz-secret-matrix.js --secret=xxxx
 *   2) 多个密钥对比（可重复 --secret）
 *      node server/scripts/wz-secret-matrix.js --secret=aaa --secret=bbb --secret=ccc
 *   3) 指定接口集合（默认 13511 + 13509）
 *      node server/scripts/wz-secret-matrix.js --cata=13511,13509
 *   4) 从环境变量批量读（WZ_APPSECRET、WZ_APPSECRET_2、WZ_APPSECRET_3…）
 *      node server/scripts/wz-secret-matrix.js
 *
 * 判读：
 *   status=1 且 rows>0  → 可用的正确组合
 *   status=1 且 rows=0  → 鉴权通过但这个接口对你无数据（当前状态）
 *   status=0「没有通过审核」→ 该密钥所属应用未获此接口授权
 *   status=0「appsecret为空」→ 密钥没传进去
 */

const BASE = 'https://data.wenzhou.gov.cn/jdop_front/interfaces';
const TIMEOUT = 25000;

/* ---------------- 参数解析 ---------------- */
const argv = process.argv.slice(2);
const secrets = [];
let cataList = ['13511', '13509'];
let pageSize = 5;

for (const a of argv) {
  if (a.startsWith('--secret=')) secrets.push(a.slice(9).trim());
  else if (a.startsWith('--cata=')) cataList = a.slice(7).split(',').map((s) => s.trim()).filter(Boolean);
  else if (a.startsWith('--size=')) pageSize = Math.max(1, Math.min(200, Number(a.slice(7)) || 5));
}

if (secrets.length === 0) {
  const env = process.env;
  if (env.WZ_APPSECRET) secrets.push(env.WZ_APPSECRET.trim());
  for (let i = 2; i <= 9; i++) {
    const v = env[`WZ_APPSECRET_${i}`];
    if (v && v.trim()) secrets.push(v.trim());
  }
}

if (secrets.length === 0) {
  console.log('没有可用的 appsecret。请用 --secret=xxx 传入，或在 .env 中配置 WZ_APPSECRET。');
  process.exit(1);
}

/* ---------------- 工具 ---------------- */
const mask = (s) => (s.length <= 8 ? '*'.repeat(s.length) : `${s.slice(0, 4)}…${s.slice(-4)}`);

async function call(path) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT);
  const started = Date.now();
  try {
    const res = await fetch(path, {
      signal: ctl.signal,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; CarbonChainHub-probe)', Accept: 'application/json' },
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* 非 JSON，保留原文 */ }
    return { ok: res.ok, http: res.status, ms: Date.now() - started, json, text };
  } catch (e) {
    return { ok: false, http: 0, ms: Date.now() - started, json: null, text: e.name === 'AbortError' ? `超时(${TIMEOUT}ms)` : String(e.message || e) };
  } finally {
    clearTimeout(timer);
  }
}

function verdict(r) {
  if (!r.json) return { tag: '网络/超时', detail: r.text.slice(0, 60) };
  if (r.json.status === 1) {
    const n = Array.isArray(r.json.data) ? r.json.data.length : 0;
    return n > 0 ? { tag: '可用·有数据', detail: `${n} 行` } : { tag: '鉴权通过·无数据', detail: 'data=[]' };
  }
  return { tag: '未授权', detail: String(r.json.msg || '').slice(0, 30) };
}

/* ---------------- 主流程 ---------------- */
(async () => {
  console.log('');
  console.log(`待测密钥 ${secrets.length} 个 × 接口 ${cataList.length} 个  每页 ${pageSize} 条`);
  console.log('');

  const width = 14;
  const head = ['密钥'.padEnd(width), ...cataList.map((c) => `cata_${c}`.padEnd(24))].join(' ');
  console.log(head);
  console.log('-'.repeat(head.length + 6));

  const summary = [];

  for (const s of secrets) {
    const cells = [];
    for (const cata of cataList) {
      const r = await call(`${BASE}/cata_${cata}/get_data.do?pageNum=1&pageSize=${pageSize}&appsecret=${encodeURIComponent(s)}`);
      const v = verdict(r);
      cells.push(`${v.tag} ${r.ms}ms`.padEnd(24));
      summary.push({ secret: mask(s), cata, tag: v.tag, detail: v.detail, ms: r.ms });

      // 有数据时立刻打印首行字段，便于核对字段顺序
      if (v.tag === '可用·有数据') {
        const row = r.json.data[0];
        console.log(`  ↳ cata_${cata} 首行字段：${Object.keys(row).join(', ')}`);
      }
    }
    console.log([mask(s).padEnd(width), ...cells].join(' '));
  }

  console.log('');
  const good = summary.filter((x) => x.tag === '可用·有数据');
  if (good.length) {
    console.log(`✅ 找到可用组合 ${good.length} 个：`);
    good.forEach((g) => console.log(`   ${g.secret} × cata_${g.cata} → ${g.detail}`));
  } else {
    const passButEmpty = summary.filter((x) => x.tag === '鉴权通过·无数据');
    if (passButEmpty.length) {
      console.log('⚠️ 所有组合都是「鉴权通过但 data 为空」。');
      console.log('   说明密钥找对了、接口授权也过了，是这一层之后没有数据下发：');
      console.log('   · 申请单里“需要获取的字段”是否勾选完整');
      console.log('   · 该应用的数据授权范围是否为空');
      console.log('   · 审批后生效是否有延迟（官方手册：1~2 个工作日）');
    } else {
      console.log('❌ 没有任何组合通过鉴权，检查 AppSecret 是否取错（应在 我的应用 → 应用详情）。');
    }
  }
  console.log('');
})();
