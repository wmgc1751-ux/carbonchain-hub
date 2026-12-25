/**
 * tools/_demo-probe.mjs —— 录制前的定点探针：登录某角色 → 打开某页 → 依次点标签页并截图
 *   node tools/_demo-probe.mjs --user ent_zjbd --page /ent/mrv/calc --tabs "核算结果,可复算校验,批次列表"
 */
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';

const BASE = 'http://127.0.0.1:8300';
const PORT = Number(process.env.CDP_PORT || 9477);
const EDGE = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe'].find((p) => fs.existsSync(p));
const OUT = path.resolve('_ui-check/demo-probe');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
const USER = arg('user', 'ent_zjbd');
const PASS = arg('pass', '123456');
const PAGE = arg('page', '/ent/mrv/calc');
const TABS = (arg('tabs', '') || '').split(',').filter(Boolean);
const CLICKS = (arg('clicks', '') || '').split(',').filter(Boolean);

function httpJson(p, method = 'GET', body) {
  return new Promise((res, rej) => {
    const data = body ? Buffer.from(JSON.stringify(body)) : null;
    const req = http.request(`${BASE}${p}`, {
      method, headers: data ? { 'content-type': 'application/json', 'content-length': data.length } : {},
    }, (r) => { let d = ''; r.on('data', (c) => (d += c)); r.on('end', () => { try { res(JSON.parse(d)); } catch (e) { rej(new Error('非 JSON')); } }); });
    req.on('error', rej); if (data) req.write(data); req.end();
  });
}

async function main() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), '_cch_probe_'));
  fs.mkdirSync(OUT, { recursive: true });
  const child = spawn(EDGE, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, '--window-size=1600,1000', 'about:blank'], { stdio: 'ignore' });
  let target = null;
  for (let i = 0; i < 60; i++) {
    await sleep(300);
    try {
      const list = await new Promise((res, rej) => {
        http.get(`http://127.0.0.1:${PORT}/json/list`, (r) => { let d = ''; r.on('data', (c) => (d += c)); r.on('end', () => { try { res(JSON.parse(d)); } catch (e) { rej(e); } }); }).on('error', rej);
      });
      target = list.find((t) => t.type === 'page');
      if (target) break;
    } catch { /* 等待 */ }
  }
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => { if (ws.readyState === 1) return r(); ws.addEventListener('open', () => r()); });
  const waiters = new Map(); let id = 0;
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    if (m.id && waiters.has(m.id)) { const w = waiters.get(m.id); waiters.delete(m.id); m.error ? w.rej(new Error(m.error.message)) : w.res(m.result); }
  });
  const send = (method, params = {}) => new Promise((res, rej) => { const i = ++id; waiters.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method, params })); });
  const ev = async (x) => { const r = await send('Runtime.evaluate', { expression: x, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.text); return r.result?.value; };
  const shot = async (n) => { const r = await send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(OUT, n + '.png'), Buffer.from(r.data, 'base64')); };

  await send('Page.enable'); await send('Runtime.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url: `${BASE}/?_=${Date.now()}#/login` });
  await sleep(2600);
  /* 走真实 UI 登录：与录制脚本同一条路径，避免"直接塞 token"带来路由守卫差异 */
  const clickSel = async (sel, text) => ev(`(function(){
    const list = [...document.querySelectorAll(${JSON.stringify(sel)})].filter(e => { const r = e.getBoundingClientRect(); return r.width > 2 && r.height > 2; });
    const el = list.find(e => !${JSON.stringify(text || '')} || ((e.innerText || '').replace(/\s+/g,' ').includes(${JSON.stringify(text || '')})));
    if (!el) return 'MISS';
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect();
    const o = { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    el.click();
    return 'HIT:' + (el.innerText || '').replace(/\s+/g,' ').slice(0, 30);
  })()`);
  console.log('打开演示身份:', await clickSel('.au-dd-btn', ''));
  await sleep(900);
  console.log('选账号:', await clickSel('.au-dd-item', USER));
  await sleep(600);
  console.log('点登录:', await clickSel('.au-cta', ''));
  await sleep(3600);
  console.log('登录后路由:', await ev('location.hash'));
  /* 站内跳转用 hash：整页 reload 抢在 /auth/me 之前会触发路由守卫误判，深链偶发被弹回首页 */
  await ev(`location.hash = ${JSON.stringify('#' + PAGE)}`);
  await sleep(4200);
  if ((await ev('location.hash')) !== '#' + PAGE) {
    console.log('深链被改写为', await ev('location.hash'), '→ 重试一次');
    await ev(`location.hash = ${JSON.stringify('#' + PAGE)}`);
    await sleep(3000);
  }
  await shot('00-page');
  console.log('路由:', await ev('location.hash'));
  console.log('首屏文本:', (await ev('document.body.innerText.replace(/\\s+/g," ").slice(0,300)')));

  const EVALX = arg('eval', '');
  if (EVALX) { try { console.log('EVAL:', JSON.stringify(await ev(EVALX))); } catch (e) { console.log('EVAL ERR:', e.message); } }
  if (argv.includes('--dump')) {
    console.log('SELECTS:', await ev(`JSON.stringify([...document.querySelectorAll('select')].map(e => ({ cls: e.className, val: e.value, opts: [...e.options].map(o => o.text) })))`));
    console.log('BUTTONS:', await ev(`JSON.stringify([...document.querySelectorAll('button')].map(e => ((e.innerText||'').replace(/\\s+/g,' ').trim() || e.getAttribute('aria-label') || e.title || '')).filter(Boolean))`));
    console.log('TABS:', await ev(`JSON.stringify([...document.querySelectorAll('.mrv-tab,.tab,.tabs button,[role=tab]')].map(e => (e.innerText||'').replace(/\\s+/g,' ').trim()).filter(Boolean))`));
  }

  const clickByText = async (raw) => {
    const parts = raw.split('::');
    const sel = parts.length > 1 ? parts[0] : 'button,[role=tab],a,div';
    const text = parts.length > 1 ? parts[1] : parts[0];
    if (sel === 'text') {
      return ev(`(function(){
        const t = ${JSON.stringify(text)};
        const all = [...document.querySelectorAll('*')].filter(e => (e.innerText || '').replace(/\\s+/g,' ').trim() === t)
          .filter(e => { const r = e.getBoundingClientRect(); return r.width > 2 && r.height > 2; })
          .sort((a,b) => a.querySelectorAll('*').length - b.querySelectorAll('*').length);
        const el = all[0];
        if (!el) return 'MISS';
        el.scrollIntoView({ block: 'center' }); el.click();
        return 'HIT<' + el.tagName + '.' + (el.className || '') + '>';
      })()`);
    }
    return ev(`(function(){
    const t = ${JSON.stringify(text)};
    const list = [...document.querySelectorAll(${JSON.stringify(sel)})].filter(e => { const r = e.getBoundingClientRect(); return r.width > 2 && r.height > 2; });
    const el = list.find(e => ((e.innerText || '').replace(/\\s+/g,' ').trim().slice(0, 40) === t) || (e.getAttribute('aria-label')||'') === t || ((e.innerText||'').replace(/\\s+/g,' ').includes(t)));
    if (!el) return 'MISS';
    el.scrollIntoView({ block: 'center' }); el.click(); return 'HIT:' + (el.innerText||'').replace(/\\s+/g,' ').slice(0,30);
  })()`); };

  if (arg('logout', '')) {
    console.log('退出前:', await ev('location.hash'), 'token?', await ev('!!localStorage.getItem("cch_token")'));
    console.log('点退出:', await clickByText('button[title="退出登录"]::'));
    await sleep(2500);
    console.log('退出后:', await ev('location.hash'), 'token?', await ev('JSON.stringify(localStorage.getItem("cch_token"))'));
    await shot('99-after-logout');
  }

  let n = 1;
  for (const t of TABS) {
    console.log('点标签:', t, await clickByText(t));
    await sleep(2600);
    await shot(String(n++).padStart(2, '0') + '-tab-' + t.replace(/[^\w\u4e00-\u9fa5]+/g, '_'));
    console.log('  文本:', await ev('document.body.innerText.replace(/\\s+/g," ").slice(0,240)'));
  }
  for (const c of CLICKS) {
    console.log('点按钮:', c, await clickByText(c));
    await sleep(2800);
    await shot(String(n++).padStart(2, '0') + '-click-' + c.replace(/[^\w\u4e00-\u9fa5]+/g, '_'));
    console.log('  文本:', await ev('document.body.innerText.replace(/\\s+/g," ").slice(0,240)'));
  }
  child.kill('SIGKILL');
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* 忽略 */ }
  console.log('截图目录:', OUT);
}
main().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
