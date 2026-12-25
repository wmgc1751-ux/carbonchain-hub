/**
 * functions/api/[[path]].js —— Pages Functions 入口（捕获所有 /api/* 请求）
 * ==================================================================================
 * 【2026-11-01 重大口径变更：D1 数据面 → ECS 权威链全量代理】
 *
 * 此前本文件把 /api/* 委托给 worker/index.mjs 读 D1。D1 里是一份**早期演示
 * 快照**（833 块 / 102 家企业 / 21 个演示账号），与权威链（ECS MySQL，
 * 2187 块 / 67 家 / 8 个演示账号 —— 数字为撰写时点快照，链高随运行持续增长，
 * 勿据本注释对数；论文口径以表 6-3 锚点为准）长期漂移 —— 用户实测「线上线下内容完全
 * 不一样、演示账号一键登录直接失败」，根因即此。
 *
 * 修复：本文件改为**纯反向代理**，把 /api/* 原样转发到 ECS 权威链。
 *   · 数据、账号、链高度、JWT 与 ECS / 本地平台完全同源（一 token 三端通用）；
 *   · D1 保留作历史存档，不再参与任何请求路径；
 *   · 权威链地址由环境变量 AUTHORITY_ORIGIN 覆盖，缺省为 ECS 公网入口。
 *
 * @module functions/api/[[path]]
 */

/* ⚠ 不能用裸 IP：Cloudflare 边缘会拦截 Worker 发往 IP 形态 Host 的请求
 *（error 1003 Direct IP access not allowed）。sslip.io 泛域名解析到同一
 * ECS 公网 IP，nginx 以 default server 接住，行为与直连 IP 完全一致。 */
const DEFAULT_ORIGIN = 'http://47.86.28.202.sslip.io';

/* 线上边缘脱敏映射：确保公网展示接口与三份正式材料（论文/申报书/PPT）脱敏口径严格一致；
 * 仅作用于非密码学展示/业务视图接口，绝不触碰 /api/chain/*、/api/evidence/*、/api/zk/*，
 * 以保证链上载荷哈希与零知识证明逐字节可验。 */
const DESENSITIZE_PAIRS = [
  ['\u6cb3\u5317\u6052\u80fd\uff08\u4fdd\u5b9a\uff09\u73af\u4fdd\u80fd\u6e90\u6709\u9650\u516c\u53f8', '保定焚烧案例 A（脱敏主体 ent_zjbd）'],
  ['\u4fdd\u5b9a\u745e\u4e30\u73af\u4fdd\u7535\u529b\u6709\u9650\u516c\u53f8', '保定焚烧案例 B（脱敏主体 ent_yfkw）'],
  ['\u4fdd\u5b9a\u6613\u5dde\u6052\u65b0\u73af\u4fdd\u7535\u529b\u6709\u9650\u516c\u53f8', '保定焚烧案例 C（脱敏主体 ent_yxyf）'],
  ['\u6cb3\u5317\u6052\u80fd\uff08\u6d9e\u6c34\uff09\u73af\u4fdd\u80fd\u6e90\u6709\u9650\u516c\u53f8', '保定焚烧案例 D（脱敏主体 ent_zjyls）'],
  ['\u6052\u80fd\u4fdd\u5b9a', '保定案例 A'],
  ['\u745e\u4e30\u7535\u529b', '保定案例 B'],
  ['\u745e\u4e30\u73af\u4fdd', '保定案例 B'],
  ['\u6613\u5dde\u6052\u65b0', '保定案例 C'],
  ['\u6052\u80fd\u6d9e\u6c34', '保定案例 D'],
  ['\u4fdd\u5b9a\u5e02\u6e05\u82d1\u533a', '河北省保定市（脱敏园区点位 A）'],
  ['\u4fdd\u5b9a\u5e02\u6613\u53bf', '河北省保定市（脱敏园区点位 C）'],
  ['\u4fdd\u5b9a\u5e02\u6d9e\u6c34\u53bf', '河北省保定市（脱敏园区点位 D）'],
];
const CRYPTO_BYPASS = /^(chain|evidence|zk)(\/|$)/i;
const INTERNAL_BLOCK = /^(internal|chain\/internal)(\/|$)/i;

function maskDisplayJson(text) {
  let out = text;
  for (let i = 0; i < DESENSITIZE_PAIRS.length; i++) {
    const [raw, alias] = DESENSITIZE_PAIRS[i];
    if (out.includes(raw)) out = out.split(raw).join(alias);
  }
  return out;
}

export async function onRequest(context) {
  const { request, env, params } = context;

  const origin = String(env && env.AUTHORITY_ORIGIN || DEFAULT_ORIGIN).replace(/\/+$/, '');
  const subpath = Array.isArray(params.path) ? params.path.join('/') : String(params.path || '');
  let normSub = subpath;
  try { normSub = decodeURIComponent(normSub); } catch { /* 保留原串 */ }
  normSub = normSub.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\/+/, '');
  if (INTERNAL_BLOCK.test(subpath) || INTERNAL_BLOCK.test(normSub)) {
    return new Response(JSON.stringify({
      code: 403,
      message: '内部接口禁止公网访问',
      data: null,
    }), {
      status: 403,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    });
  }
  const target = `${origin}/api/${subpath}${new URL(request.url).search}`;

  /* 逐跳头不转发；Host 由 fetch 按目标重写 */
  const HOP = new Set(['host', 'connection', 'cf-connecting-ip', 'cf-ray', 'cf-visitor',
    'cf-ipcountry', 'cf-worker', 'x-forwarded-proto', 'x-forwarded-for', 'x-real-ip',
    'accept-encoding', 'content-length']);
  const headers = new Headers();
  request.headers.forEach((v, k) => { if (!HOP.has(k.toLowerCase())) headers.set(k, v); });

  const init = {
    method: request.method,
    headers,
    redirect: 'manual',
  };
  if (!['GET', 'HEAD'].includes(request.method)) {
    init.body = await request.arrayBuffer();
  }

  try {
    const upstream = await fetch(target, init);
    const resHeaders = new Headers();
    upstream.headers.forEach((v, k) => {
      const lk = k.toLowerCase();
      if (lk === 'transfer-encoding' || lk === 'connection' || lk === 'content-encoding') return;
      resHeaders.set(k, v);
    });
    const ct = (upstream.headers.get('content-type') || '').toLowerCase();
    if (!CRYPTO_BYPASS.test(subpath) && ct.includes('application/json')) {
      const rawText = await upstream.text();
      const masked = maskDisplayJson(rawText);
      resHeaders.delete('content-length');
      return new Response(masked, { status: upstream.status, headers: resHeaders });
    }
    return new Response(upstream.body, { status: upstream.status, headers: resHeaders });
  } catch (e) {
    return new Response(JSON.stringify({
      code: 502, message: '权威链不可达（' + origin + '）：' + (e && e.message || e), data: null,
    }), { status: 502, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
  }
}
