/**
 * tools/_demo-record.mjs —— 端到端演示视频录制器（零依赖：Edge + CDP screencast）
 *
 *   node tools/_demo-record.mjs --probe         只走流程、逐步截图，用来核对选择器与页面是否白屏
 *   node tools/_demo-record.mjs --record        录制 screencast 帧序列 + 字幕时间轴
 *
 * 产物（默认 D:/workspace/碳链通/out/demo-video-20261130）：
 *   shots/NN-*.png     每步截图（核对用）
 *   frames/*.jpg       录制的帧
 *   frames.jsonl       每帧时间戳（毫秒，相对录制开始）
 *   timeline.json      字幕时间轴
 *   demo.ass           由 timeline 生成的字幕
 *
 * 设计要点：
 *   - 无头 Edge 的截图不含系统鼠标，所以页面内注入一个假光标（含点击水波纹、目标高亮框），
 *     指针移动用 Input.dispatchMouseEvent 真实派发，hover / 焦点状态都跟真人操作一致。
 *   - 字幕不靠"猜时长"：每一步动作开始时打一个时间点，录制结束后按真实耗时生成 ASS，
 *     因此字幕与画面严格对齐。
 */
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';

const BASE = process.env.APP_BASE || 'http://127.0.0.1:8300';
const PORT = Number(process.env.CDP_PORT || 9466);
const EDGE = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
].find((p) => fs.existsSync(p));

const W = 1600, H = 1000;
const OUT = process.env.DEMO_OUT || 'D:/workspace/碳链通/out/demo-video-20261130';
const MODE = process.argv.includes('--record') ? 'record' : 'probe';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------------------------------------------ CDP */
class CDP {
  constructor(ws) {
    this.ws = ws; this.id = 0; this.waiter = new Map(); this.handlers = new Map();
    ws.addEventListener('message', (e) => {
      let m; try { m = JSON.parse(e.data); } catch { return; }
      if (m.id && this.waiter.has(m.id)) {
        const { res, rej, t } = this.waiter.get(m.id); this.waiter.delete(m.id); clearTimeout(t);
        m.error ? rej(new Error(m.error.message)) : res(m.result);
        return;
      }
      if (m.method && this.handlers.has(m.method)) this.handlers.get(m.method).forEach((f) => f(m.params));
    });
  }
  on(method, fn) {
    if (!this.handlers.has(method)) this.handlers.set(method, []);
    this.handlers.get(method).push(fn);
  }
  send(method, params = {}, timeout = 90000) {
    const id = ++this.id;
    return new Promise((res, rej) => {
      const t = setTimeout(() => { this.waiter.delete(id); rej(new Error(`${method} 超时`)); }, timeout);
      this.waiter.set(id, { res, rej, t });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expr, timeout = 45000) {
    const r = await this.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, timeout);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || 'eval 异常');
    return r.result?.value;
  }
}

/* --------------------------------------------------- 页面内光标 / 高亮层 */
const CURSOR_JS = `(function(){
  if (window.__cchCursorReady === 1) return 1;
  try {
  const css = document.createElement('style');
  css.textContent = [
    '#__cch_cur{position:fixed;left:-100px;top:-100px;width:22px;height:22px;z-index:2147483647;',
    'pointer-events:none;will-change:left,top;transition:none;filter:drop-shadow(0 2px 3px rgba(0,0,0,.45));}',
    '#__cch_cur svg{display:block;width:22px;height:22px;}',
    '#__cch_rip{position:fixed;left:-100px;top:-100px;width:16px;height:16px;border-radius:50%;',
    'border:2px solid #19c37d;z-index:2147483646;pointer-events:none;opacity:0;}',
    '#__cch_rip.on{animation:__cch_ripple .55s ease-out forwards;}',
    '@keyframes __cch_ripple{0%{opacity:.95;transform:scale(.4)}100%{opacity:0;transform:scale(2.6)}}',
    '#__cch_hl{position:fixed;border:2px solid #19c37d;border-radius:8px;z-index:2147483645;',
    'pointer-events:none;opacity:0;transition:opacity .25s ease;box-shadow:0 0 0 4px rgba(25,195,125,.18);}',
    '#__cch_hl.on{opacity:1;}',
    '#__cch_title{position:fixed;left:0;right:0;bottom:0;height:0;z-index:2147483644;pointer-events:none;}'
  ].join('');
  (document.head || document.documentElement).appendChild(css);

  const cur = document.createElement('div');
  cur.id = '__cch_cur';
  cur.innerHTML = '<svg viewBox="0 0 24 24"><path d="M4 2 L4 18.5 L8.6 14.2 L11.6 21 L14.4 19.7 L11.4 13 L17.6 12.8 Z" fill="#ffffff" stroke="#101418" stroke-width="1.4" stroke-linejoin="round"/></svg>';
  const rip = document.createElement('div'); rip.id = '__cch_rip';
  const hl = document.createElement('div'); hl.id = '__cch_hl';
  const mount = () => {
    (document.body || document.documentElement).appendChild(cur);
    (document.body || document.documentElement).appendChild(rip);
    (document.body || document.documentElement).appendChild(hl);
  };
  if (document.body) mount(); else document.addEventListener('DOMContentLoaded', mount);

  let cx = -100, cy = -100, raf = 0;
  window.__cchMove = function(x, y, dur){
    cancelAnimationFrame(raf);
    const sx = cx, sy = cy, t0 = performance.now(), d = Math.max(60, dur || 380);
    return new Promise(function(res){
      (function step(){
        const k = Math.min(1, (performance.now() - t0) / d);
        const e = 1 - Math.pow(1 - k, 3);
        cx = sx + (x - sx) * e; cy = sy + (y - sy) * e;
        cur.style.left = (cx - 4) + 'px'; cur.style.top = (cy - 2) + 'px';
        rip.style.left = (cx - 8) + 'px'; rip.style.top = (cy - 8) + 'px';
        if (k < 1) raf = requestAnimationFrame(step); else res(1);
      })();
    });
  };
  window.__cchClickFx = function(){
    rip.classList.remove('on'); void rip.offsetWidth; rip.classList.add('on');
    return 1;
  };
  window.__cchHighlight = function(x, y, w, h, on){
    if (!on) { hl.classList.remove('on'); return 1; }
    hl.style.left = (x - w / 2 - 6) + 'px'; hl.style.top = (y - h / 2 - 6) + 'px';
    hl.style.width = (w + 12) + 'px'; hl.style.height = (h + 12) + 'px';
    hl.classList.add('on'); return 1;
  };
  window.__cchCursorReady = 1;
  } catch (e) { window.__cchCursorError = String(e && e.message || e); }
  return window.__cchCursorReady === 1 ? 1 : (window.__cchCursorError || 0);
})()`;

/* ------------------------------------------------------------- 录制器 */
const frames = [];
let recStart = 0;
let frameNo = 0;

async function setViewport(cdp) {
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: false });
  await cdp.send('Emulation.setVisibleSize', { width: W, height: H }).catch(() => {});
}

async function startScreencast(cdp) {
  fs.mkdirSync(path.join(OUT, 'frames'), { recursive: true });
  recStart = Date.now();
  cdp.on('Page.screencastFrame', async (p) => {
    const i = frameNo++;
    const file = path.join(OUT, 'frames', String(i).padStart(5, '0') + '.jpg');
    try { fs.writeFileSync(file, Buffer.from(p.data, 'base64')); } catch { /* 忽略 */ }
    frames.push({ i, t: p.metadata.timestamp ? Math.round(p.metadata.timestamp * 1000) : Date.now(), file });
    try { await cdp.send('Page.screencastFrameAck', { sessionId: p.sessionId }, 8000); } catch { /* 忽略 */ }
  });
  await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 82, maxWidth: W, maxHeight: H, everyNthFrame: 1 });
}

/* --------------------------------------------------------------- 动作库 */
async function moveMouse(cdp, x, y, dur = 380) {
  await cdp.eval(`window.__cchMove(${x},${y},${dur})`);
  const steps = 6;
  for (let k = 1; k <= steps; k++) {
    const nx = x, ny = y;
    /* 只派发最终位置即可；中间位置由页面内动画负责视觉，事件用于 hover 生效 */
    if (k === steps) await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: nx, y: ny, button: 'none' });
    await sleep(dur / steps);
  }
}

async function click(cdp, x, y) {
  await moveMouse(cdp, x, y, 400);
  await sleep(140);
  await cdp.eval('window.__cchClickFx()');
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
  await sleep(70);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
}

async function locate(cdp, sel, text) {
  const q = `(function(){
    const sel = ${JSON.stringify(sel || '*')};
    const txt = ${JSON.stringify(text || '')};
    let list; try { list = [...document.querySelectorAll(sel)]; } catch(e){ return 'BADSEL'; }
    const vis = list.filter(e => { const r = e.getBoundingClientRect(); return r.width > 2 && r.height > 2; });
    const el = vis.find(e => !txt || ((e.innerText || e.textContent || '').replace(/\\s+/g,' ').includes(txt)));
    if (!el) return '';
    el.scrollIntoView({ block: 'center', inline: 'center' });
    return 'FOUND';
  })()`;
  const ok = await cdp.eval(q);
  if (ok !== 'FOUND') return null;
  await sleep(320);
  const box = await cdp.eval(`(function(){
    const sel = ${JSON.stringify(sel || '*')};
    const txt = ${JSON.stringify(text || '')};
    const list = [...document.querySelectorAll(sel)].filter(e => { const r = e.getBoundingClientRect(); return r.width > 2 && r.height > 2; });
    const el = list.find(e => !txt || ((e.innerText || e.textContent || '').replace(/\\s+/g,' ').includes(txt)));
    if (!el) return '';
    const r = el.getBoundingClientRect();
    return JSON.stringify({ x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2), w: Math.round(r.width), h: Math.round(r.height), label: (el.innerText||'').replace(/\\s+/g,' ').slice(0,48) });
  })()`);
  if (!box) return null;
  const o = JSON.parse(box);
  if (o.x < 4 || o.y < 4 || o.x > W - 4 || o.y > H - 4) return null;
  return o;
}

async function clickEl(cdp, sel, text, opts = {}) {
  await ensureCursor(cdp);
  let hit = await locate(cdp, sel, text);
  if (!hit && opts.retry) { await sleep(opts.retry); hit = await locate(cdp, sel, text); }
  if (!hit) throw new Error(`未找到可点击元素 ${sel} :: ${text || ''}`);
  await cdp.eval(`window.__cchHighlight(${hit.x},${hit.y},${hit.w},${hit.h},true)`);
  await sleep(opts.hold || 420);
  await click(cdp, hit.x, hit.y);
  await cdp.eval('window.__cchHighlight(0,0,0,0,false)');
  return hit;
}

async function scrollBy(cdp, dy, steps = 10) {
  const x = Math.round(W / 2), y = Math.round(H / 2);
  await cdp.eval(`window.__cchMove(${x},${y},300)`);
  for (let k = 0; k < steps; k++) {
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY: dy / steps });
    await sleep(70);
  }
  await parkCursor(cdp);
}

async function ensureCursor(cdp) {
  const ok = await cdp.eval('typeof window.__cchMove === "function" ? 1 : 0');
  if (ok) return;
  const r = await cdp.eval(CURSOR_JS);
  if (!r) throw new Error('光标注入失败: ' + await cdp.eval('window.__cchCursorError || "unknown"'));
}

async function openUrl(cdp, url, wait = 3000, tries = 4) {
  for (let k = 0; k < tries; k++) {
    try { await cdp.send('Page.navigate', { url }, 60000); } catch { /* 忽略单次失败 */ }
    const ok = await waitFor(cdp, `location.href.indexOf(${JSON.stringify(BASE)}) === 0`, 8000);
    if (ok) { await sleep(wait); await ensureCursor(cdp); return true; }
    await sleep(700);
  }
  throw new Error('页面打开失败: ' + url + ' → ' + await cdp.eval('location.href'));
}

async function navigate(cdp, hash, wait = 2600) {
  await cdp.send('Page.navigate', { url: `${BASE}/?_=${Date.now()}#${hash}` }, 60000);
  await sleep(wait);
  await ensureCursor(cdp);
}

async function parkCursor(cdp) {
  await cdp.eval('window.__cchMove(706, 9, 260)');
  try { await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 706, y: 9, button: 'none' }); } catch { /* 忽略 */ }
}

async function shot(cdp, name) {
  fs.mkdirSync(path.join(OUT, 'shots'), { recursive: true });
  const r = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  const f = path.join(OUT, 'shots', name + '.png');
  fs.writeFileSync(f, Buffer.from(r.data, 'base64'));
  return f;
}

async function pageText(cdp) {
  return await cdp.eval('(document.body ? document.body.innerText : "").replace(/\\s+/g," ").slice(0,160)');
}

/* ---------------------------------------------------------------- 步骤 */
const timeline = [];
function mark(caption) { timeline.push({ t: Date.now() - recStart, text: caption }); }

async function waitFor(cdp, expr, timeout = 10000, step = 250) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    try { if (await cdp.eval(expr)) return true; } catch { /* 页面切换中 */ }
    await sleep(step);
  }
  return false;
}

async function loginAs(cdp, username, caption) {
  /* 单窗口顺序切换：令牌同源共用，必须先把上一个身份送走 */
  const hasLogout = await cdp.eval(`!!document.querySelector('button[title="退出登录"]')`);
  if (hasLogout) {
    await clickEl(cdp, 'button[title="退出登录"]', '', { hold: 260 }).catch(() => {});
    await sleep(900);
  }
  await cdp.eval(`localStorage.removeItem('cch_token'); localStorage.removeItem('cch_user'); 1`);
  await cdp.eval(`location.hash = '#/login'; 1`);
  const okDd = await waitFor(cdp, `!!document.querySelector('.au-dd-btn')`, 12000);
  if (!okDd) { await cdp.send('Page.navigate', { url: `${BASE}/?_=${Date.now()}#/login` }, 60000); await sleep(2600); await ensureCursor(cdp); }
  await waitFor(cdp, `document.querySelectorAll('.au-dd-item').length > 0`, 8000);
  if (caption) mark(caption);
  await clickEl(cdp, '.au-dd-btn', '', { hold: 620 });
  await sleep(900);
  await clickEl(cdp, '.au-dd-item', username, { hold: 620 });
  await sleep(800);
  await clickEl(cdp, '.au-cta', '', { hold: 320 });
  const ok = await waitFor(cdp, `location.hash !== '#/login' && !!localStorage.getItem('cch_token')`, 15000);
  if (!ok) throw new Error('登录未完成: ' + username);
  await sleep(1600);
}

/* 走侧边栏点击进入页面：与真人操作一致，也能绕开深链被守卫弹回的问题 */
async function gotoMenu(cdp, label, wait = 3200) {
  const before = await cdp.eval('location.hash');
  await clickEl(cdp, '.nav-item', label, { hold: 420 });
  const changed = await waitFor(cdp, `location.hash !== ${JSON.stringify(before)}`, 6000);
  await sleep(wait);
  if (!changed) {
    const now = await cdp.eval('location.hash');
    console.log(`[warn] 点击「${label}」后路由未变化（${now}）`);
  }
  await ensureCursor(cdp);
  await parkCursor(cdp);
  return await cdp.eval('location.hash');
}

async function main() {
  if (!EDGE) throw new Error('未找到 Edge / Chrome');
  fs.mkdirSync(OUT, { recursive: true });
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), '_cch_demo_'));
  let child = null;
  try {
    child = spawn(EDGE, [
      '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
      '--disable-extensions', '--hide-scrollbars', '--force-device-scale-factor=1',
      '--font-render-hinting=none', '--disable-features=CalculateNativeWinOcclusion',
      `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`,
      `--window-size=${W},${H}`, 'about:blank',
    ], { stdio: 'ignore' });

    let target = null;
    for (let i = 0; i < 80; i++) {
      await sleep(300);
      try {
        const list = await new Promise((res, rej) => {
          http.get(`http://127.0.0.1:${PORT}/json/list`, (r) => { let d = ''; r.on('data', (c) => (d += c)); r.on('end', () => { try { res(JSON.parse(d)); } catch (e) { rej(e); } }); }).on('error', rej);
        });
        target = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
        if (target) break;
      } catch { /* 未就绪 */ }
    }
    if (!target) throw new Error('无法连接 CDP 调试端口');

    const cdp = new CDP(new WebSocket(target.webSocketDebuggerUrl));
    await sleep(250);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await setViewport(cdp);
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: CURSOR_JS });

    /* ---------- 0. 首屏：登录页 ---------- */
    await openUrl(cdp, `${BASE}/?t=${Date.now()}#/login`, 3200);
    await waitFor(cdp, `!!document.querySelector('.au-dd-btn')`, 12000);
    if (MODE === 'record') {
      await cdp.send('Page.bringToFront').catch(() => {});
      await startScreencast(cdp);
      console.log('[rec] screencast 已开始');
    }
    mark('碳链通 CarbonChainHub｜工业碳资产动态核算与可信存证平台 · 端到端演示');
    console.log('[diag]', await cdp.eval(`JSON.stringify({ href: location.href, rs: document.readyState, body: document.body ? document.body.innerHTML.length : -1, app: !!document.querySelector('#app') })`));
    await sleep(5600);
    await shot(cdp, '00-login');
    console.log('[probe] 登录页:', (await pageText(cdp)).slice(0, 60));

    /* ---------- 1. 演示身份 ---------- */
    mark('五类角色统一入口：企业、核查、监管、交易、管理，共 8 个演示身份，点一行即可填入');
    await clickEl(cdp, '.au-dd-btn', '', { hold: 700 });
    await sleep(2600);
    await shot(cdp, '01-accounts');

    /* ---------- 2. 企业端第一个账号 ---------- */
    mark('本次取企业端第一个账号：河北恒能（保定）环保能源——一家真实的垃圾焚烧发电企业');
    await clickEl(cdp, '.au-dd-item', 'ent_zjbd', { hold: 700 });
    await sleep(1600);
    await clickEl(cdp, '.au-cta', '', { hold: 380 });
    await waitFor(cdp, `location.hash.indexOf('/login') < 0 && !!location.hash`, 15000);
    await sleep(2400);
    await ensureCursor(cdp);
    await shot(cdp, '02-ent-overview');
    console.log('[probe] 登录后路由:', await cdp.eval('location.hash'));

    /* ---------- 3. 企业总览 ---------- */
    mark('企业总览：2026 年度累计排放 28,657 tCO₂e（已核证 9 份），免费配额 362,613 t，账面盈余 333,956 t，累计 9 次链上存证');
    await sleep(7000);
    await scrollBy(cdp, 520, 12);
    await sleep(3600);
    mark('排放趋势按范围一/范围二拆分，同时给出强度曲线；右侧是配额使用进度');
    await shot(cdp, '03-ent-overview-2');
    await scrollBy(cdp, 480, 10);
    await sleep(3200);
    mark('企业侧同步收到监管预警与政策通知：超标、缺报都不是事后才知道');
    await shot(cdp, '04-ent-overview-3');
    await scrollBy(cdp, -900, 10);
    await sleep(1200);

    /* ---------- 4. 活动数据台账 ---------- */
    mark('活动数据台账——核算的唯一输入：按月填报、双人复核。2026 年覆盖 10/12 个月，11、12 月缺报，系统不估算补齐，直接列为缺口');
    console.log('[probe] 台账路由:', await gotoMenu(cdp, '活动数据台账', 3000));
    await shot(cdp, '05-activity');
    await scrollBy(cdp, 420, 10);
    await sleep(3000);
    await scrollBy(cdp, -420, 6);

    /* ---------- 5. 动态核算 ---------- */
    mark('动态核算：按在线监测小时级读数滚动推算，87,395 条读数累计 243,930 t，预测配额缺口 −68,925 t 提前预警');
    console.log('[probe] 动态核算路由:', await gotoMenu(cdp, '动态核算（自动滚动）', 3600));
    await shot(cdp, '06-dynamic');
    await sleep(5200);
    await scrollBy(cdp, 460, 10);
    await sleep(2800);
    mark('设备直报与建模补全的比例写在页面上，不把推算值伪装成实测值');
    await scrollBy(cdp, 420, 8);
    await sleep(2600);

    /* ---------- 6. 区块链浏览器 ---------- */
    mark('关键动作全部上链：区块高度 2,462、交易 2,464、4 个联盟节点，2,463 个区块全链校验通过——哈希链、PoA 出块签名、Merkle 根逐块一致');
    console.log('[probe] 浏览器路由:', await gotoMenu(cdp, '区块链浏览器', 3600));
    await shot(cdp, '07-explorer');
    await sleep(4200);
    const blockClicked = await clickEl(cdp, 'tr', '2462', { hold: 500 }).then(() => true).catch(() => false);
    if (!blockClicked) await clickEl(cdp, 'a', '2462', { hold: 500 }).catch(() => {});
    await sleep(3400);
    await shot(cdp, '08-block');
    mark('每一块都带 HASH / PREV / MERL / nonce：任何一块被改动，后面全部失效——这就是“可验”的技术含义');

    /* ---------- 7. 核查端 ---------- */
    mark('切换身份——核查机构「沧州节能技术服务」：同一批数据，换一个视角');
    await loginAs(cdp, 'ver_cz_review', null);
    await sleep(2600);
    await shot(cdp, '09-ver-overview');
    console.log('[probe] 核查端路由:', await cdp.eval('location.hash'));
    mark('机构总览：B 级核查机构、14 名专职核查员，累计完成 15 件，平均偏差率 0.09，15 份核查报告全部上链');
    await sleep(5200);

    mark('核查任务：共 15 条任务，保定这家企业 2026 Q2 的上报单就在第 1 行，受理、核查、出报告全流程留痕');
    await gotoMenu(cdp, '核查任务', 3200);
    await shot(cdp, '10-ver-tasks');
    await sleep(6000);
    await scrollBy(cdp, 380, 10);
    await sleep(2600);

    /* ---------- 8. 监管端 ---------- */
    mark('切换身份——省生态环境厅监管方：不挨家要报表，只看全局与红线');
    await loginAs(cdp, 'reg001', null);
    await sleep(2800);
    await shot(cdp, '11-reg-overview');
    mark('监管驾驶舱：64 家控排企业、年排放 681.79 万 t、配额 877.10 万 t、已用 423.55 万 t、2,464 条链上存证');
    await sleep(6400);
    await scrollBy(cdp, 480, 10);
    await sleep(3000);
    await scrollBy(cdp, -480, 6);

    mark('预警与风险处置：累计 124 条预警、65 条未关闭；配额超额 59 条、数据异常 27 条优先处置，处置单与操作日志可作执法证据链');
    await gotoMenu(cdp, '预警与风险处置', 3200);
    await shot(cdp, '12-reg-alerts');
    await sleep(5600);

    /* ---------- 9. 交易端 ---------- */
    mark('切换身份——交易员：盈余配额进场挂牌');
    await loginAs(cdp, 'trader01', null);
    await sleep(2800);
    await shot(cdp, '13-trade-market');
    mark('市场行情：最新成交价 68.50 元/吨，累计成交 95 笔 / 791,542 t / 5,452.32 万元，盘口买 4 档卖 5 档');
    await sleep(6000);
    await scrollBy(cdp, 420, 10);
    await sleep(3000);

    /* ---------- 10. 收尾 ---------- */
    mark('从监测数据到核算、核查、监管、交易——一条链上的闭环：可算、可核、可验。演示结束。');
    await gotoMenu(cdp, '区块链浏览器', 3200);
    await shot(cdp, '14-ending');
    await sleep(7000);

    console.log('[probe] 步骤完成，字幕时间点数量:', timeline.length);
  } finally {
    try {
      if (MODE === 'record') {
        await sleep(600);
        fs.writeFileSync(path.join(OUT, 'frames.jsonl'),
          frames.map((f) => JSON.stringify({ i: f.i, t: f.t })).join('\n'));
        fs.writeFileSync(path.join(OUT, 'timeline.json'), JSON.stringify(timeline, null, 2));
        console.log(`帧数 ${frames.length}，时长约 ${((frames[frames.length - 1]?.t - frames[0]?.t) / 1000).toFixed(1)}s`);
      }
    } catch (e) { console.log('收尾写入失败:', e.message); }
    try { child && child.kill('SIGKILL'); } catch { /* 忽略 */ }
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
}

main().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
