#!/usr/bin/env node
/**
 * wz-api-probe.js —— 温州市数据开放平台接入自检
 * ==================================================================================
 * 用途：在写业务代码之前，先把"这个接口到底能不能用"问清楚。
 * 一次运行回答五个问题：
 *   ① appsecret 认不认（分页接口 status=1 即鉴权通过）
 *   ② 数据新不新（数据更新查询接口，不碰数据表，最轻）
 *   ③ 里面到底有没有数据（status=1 但 data=[] 是独立的一种状态）
 *   ④ 数据长什么样（原始 + 归一化样本）
 *   ⑤ 文档里那三组「X 编号 / X 名称」到底谁是谁（字段角色判定）
 *
 * 用法：
 *   node server/scripts/wz-api-probe.js
 *   node server/scripts/wz-api-probe.js --secret=xxxxxx      临时指定，不写 .env
 *   node server/scripts/wz-api-probe.js --pages=3 --size=200 多取几页
 *   node server/scripts/wz-api-probe.js --with-total         额外试总条数（平台侧大概率 504）
 *   node server/scripts/wz-api-probe.js --json               机器可读输出
 *
 * 退出码：0 通过 / 1 未配置 appsecret / 2 鉴权或网络失败 / 3 鉴权通过但无数据
 *
 * 【为什么要单独一个脚本，而不是直接在服务里试】
 * 首次接入时失败原因有六种，症状完全不同，但业务接口一律表现为"没有数据"：
 *   缺 secret / secret 无效 / 接口未授权 / 授权了但无数据 / 网络被代理拦 / 字段与文档不符
 * 用一个脚本把它们逐个钉死，比在业务里加十个 try/catch 有用。
 *
 * @module scripts/wz-api-probe
 */
'use strict';

require('../config');                 // 加载 .env（零依赖加载器在 config 内）
const wz = require('../services/wzOpenData');

/* ---- 参数 ---- */
const argv = process.argv.slice(2);
const flag = (name, def) => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.split('=').slice(1).join('=') : def;
};
const has = (name) => argv.includes(`--${name}`);

if (flag('secret')) process.env.WZ_APPSECRET = flag('secret');
const pages = Number(flag('pages', 1));
const size = Number(flag('size', 20));
const withTotal = has('with-total');
const asJson = has('json');

/* ---- 颜色（无 TTY 时自动退化，避免日志里出现转义符） ---- */
const useColor = process.stdout.isTTY && !asJson;
const c = (code, s) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s);
const ok = (s) => c('32', s);
const bad = (s) => c('31', s);
const warn = (s) => c('33', s);
const dim = (s) => c('2', s);
const bold = (s) => c('1', s);

function line() { return '-'.repeat(66); }

/* ==================================================================================
 * 主流程
 * ================================================================================== */

(async () => {
  const r = await wz.probe({ samplePages: pages, pageSize: size, withTotal });

  if (asJson) {
    console.log(JSON.stringify(r, null, 2));
    const code = r.ok ? 0 : ({ NO_SECRET: 1, EMPTY: 3 }[r.dataState] || 2);
    process.exit(code);
  }

  console.log('');
  console.log(bold('温州市数据开放平台 · 接入自检'));
  console.log(dim(`接口 cata_${r.cataId}  污染源在线监测_废气_小时数据_重点企业信息`));
  console.log(line());

  for (const s of r.steps) {
    console.log(`${s.pass ? ok('✓') : bad('✗')} ${s.name}${s.note ? dim(`  ${s.note}`) : ''}`);
  }
  console.log(line());

  /* ---------- 未配置密钥 ---------- */
  if (r.dataState === 'NO_SECRET') {
    console.log(bad('结论：还没有 appsecret，无法调用。'));
    console.log('');
    console.log('取值路径：温州市数据开放平台 → 登录 → 个人中心 → 我的应用');
    console.log('          → 应用列表里"碳链通"那一行的 appSecret 列 → 复制 32 位');
    console.log('');
    console.log('拿到后二选一：');
    console.log(dim('  · 写进 .env：  WZ_APPSECRET=你的appsecret'));
    console.log(dim('  · 临时试跑：   node server/scripts/wz-api-probe.js --secret=你的appsecret'));
    process.exit(1);
  }

  /* ---------- 鉴权通过但数据为空（当前实际遇到的情况） ---------- */
  if (r.dataState === 'EMPTY') {
    console.log(warn('结论：接口是通的、授权是有效的，但平台返回 0 行数据。'));
    console.log('');
    console.log(bold('先排掉"表里本来就没有数据"这个可能：'));
    console.log('  · 平台「接口预览」能返回真实行（实测首行为 2018-01-01 的压测记录），');
    console.log('    说明底层表非空 —— 所以空数组只可能是**授权/下发范围**问题，');
    console.log('    而不是数据不存在。这个区别决定了应该去找谁：找平台，不是找数源单位。');
    console.log('');
    console.log(bold('支撑"授权有问题"的对比证据：'));
    console.log('  · 未申请的接口（cata_648912）返回 status=0「此接口申请没有通过审核」——');
    console.log('    平台确实在逐接口校验，而 cata_13511 通过了这道校验；');
    console.log(`  · 数据源自报最新更新日期 ${r.updateDate}（距今已久，源头也确已停更）；`);
    console.log('  · pageNum/pageSize 取 1/2/0/100、GET 与 POST 全部试过，结果一致为空。');
    console.log('');
    console.log(bold('按性价比排序，建议依次做：'));
    console.log('  1. 应用列表那一行点「编辑发布」，把应用提交审核。');
    console.log(dim('     动机：接口鉴权只看 appsecret（所以能通），但受限数据"实际下发"常挂在'));
    console.log(dim('     应用审核之后 —— 这正好能解释"鉴权通过、数据为空"这个组合。'));
    console.log('  2. 点「查看」进应用详情，确认"已授权接口"里 cata_13511 在列、且无"待授权/受限"标记。');
    console.log('  3. 若 1、2 都正常仍为空 → 找平台技术支持，把下面这段直接发过去：');
    console.log(dim('     「cata_13511 get_data.do 返回 status=1 但 data 为空数组；接口预览页面能正常'));
    console.log(dim(`       显示数据；get_total.do 返回 504；get_dataupdate_date.do 返回 ${r.updateDate || '—'}。`));
    console.log(dim('       应用：碳链通（应用审核状态：未审核）。请确认该应用的数据下发范围。」'));
    console.log('');
    console.log(dim('旁证：数据集页显示"调用次数 117947"而"访问次数 768"，历史上确有正常调用。'));
    process.exit(3);
  }

  /* ---------- 鉴权失败 / 网络失败 ---------- */
  if (!r.ok) {
    console.log(bad(`结论：调用失败 —— ${r.error ? r.error.msg : '未知原因'}`));
    const m = (r.error && r.error.platformMsg) || '';
    if (m) {
      console.log('');
      if (/appsecret为空/.test(m)) {
        console.log('→ appsecret 没传进去，检查 .env 是否被正确读取、参数是否拼在 URL 上。');
      } else if (/没有申请|未申请|没有通过审核/.test(m)) {
        /* 实测：错误/伪造的 appsecret 报的是「此接口没有申请」，
         * 未申请过的接口报「此接口申请没有通过审核」—— 都不是"密钥无效"。 */
        console.log('→ 平台按 appsecret 反查应用后，认为该应用没有此接口的授权。两种可能：');
        console.log('  ① appsecret 复制错了（串了别家应用、多带了空格/引号）；');
        console.log('  ② 审批通过的是另一个应用，当前 appsecret 属于没申请过的那个。');
        console.log('  核对：我的应用 → 应用详情里的 AppKey/AppSecret，与"我的申请"那条记录是否同一个应用。');
      } else if (/无效|错误/.test(m)) {
        console.log('→ appsecret 无效：确认复制完整、无前后空格。');
      } else {
        console.log(`→ 平台原文：${m}`);
      }
    } else {
      console.log('');
      console.log('→ 网络侧失败（不是鉴权问题）：本机/沙箱代理常拦 Node 直连，');
      console.log('  脚本已自动退回 curl 仍失败，请检查出口网络或稍后重试。');
    }
    process.exit(2);
  }

  /* ---------- 成功 ---------- */
  if (r.total !== null) console.log(`${bold('总条数')}      ${r.total}`);
  else console.log(`${bold('总条数')}      ${dim('未取（平台侧 COUNT 会 504，加 --with-total 可试）')}`);
  console.log(`${bold('最新更新')}    ${r.updateDate}`);
  console.log(`${bold('字段角色')}    文档标签${r.roles.swapped ? warn('错位（已按实际数据修正）') : ok('可用')}`
    + dim(`  置信度 ${r.roles.confidence}`));
  console.log(dim(`    错位假设命中 ${r.roles.evidence.h1_hits} / 文档假设命中 ${r.roles.evidence.h2_hits}`));
  console.log(dim(`    → 排口编号 ${r.roles.roles.outletCode} / 排口名称 ${r.roles.roles.outletName}`));
  console.log(dim(`    → 因子编号 ${r.roles.roles.factorCode} / 因子名称 ${r.roles.roles.factorName}`));
  console.log(dim(`    → 企业编号 ${r.roles.roles.entCode} / 企业名称 ${r.roles.roles.entName}`));

  console.log(line());
  console.log(bold('归一化样本（前 5 条）'));
  for (const s of r.sample) {
    console.log(`  ${dim('·')} ${s.entName || '—'} | ${s.outletName || '—'} | ${s.factorName || '—'}`
      + ` = ${s.value === null ? '—' : s.value}${s.emission === null ? '' : dim(`  (排放量 ${s.emission})`)}`
      + `  ${dim(s.monitoredAt || '')}${s.exceed && s.exceed !== '正常' ? bad(`  [${s.exceed}]`) : ''}`);
  }

  console.log(line());
  console.log(bold('按排口×小时透视（前 3 组）'));
  for (const p of r.pivoted) {
    const f = Object.entries(p.factors).map(([k, v]) => `${k}=${v}`).join(' ');
    console.log(`  ${dim('·')} ${p.outletName} @ ${p.monitoredAt.slice(0, 13)}  ${f || '—'}`);
  }

  console.log(line());
  console.log(dim(`出网 ${r.stats.requests} 次 / 缓存命中 ${r.stats.cacheHits} 次 / 耗时 ${r.latencyMs} ms`));
  console.log(dim(`单页上限 ${wz.PAGE_SIZE_MAX} 条；因该数据集规模极大，只做按需增量，不做全量翻页`));
  console.log('');
  console.log(ok('结论：接口可用，可以开始接入。'));
  console.log('');
})().catch((e) => {
  console.error(bad(`自检脚本异常：${e && e.stack || e}`));
  process.exit(2);
});
