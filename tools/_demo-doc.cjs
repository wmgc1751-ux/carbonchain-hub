/** 由 timeline.json 生成 SRT 与讲稿（一次性脚本） */
const fs = require('fs');
const OUT = 'D:/workspace/碳链通/out/demo-video-20261130';
const tl = JSON.parse(fs.readFileSync(OUT + '/timeline.json', 'utf8'));
const total = 268400;
const pad = (n, w) => String(n).padStart(w, '0');
const ts = (ms) => {
  const h = Math.floor(ms / 3600000), m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000), x = ms % 1000;
  return pad(h, 2) + ':' + pad(m, 2) + ':' + pad(s, 2) + ',' + pad(x, 3);
};

let srt = '';
let md = '# 碳链通 · 端到端演示视频讲稿\n\n'
  + '> 成片：out/demo-video-20261130/demo.mp4（4 分 28 秒，1600×1000，字幕已烧入画面）\n'
  + '> 企业端使用第一个演示账号 ent_zjbd（河北恒能·保定）；核查 ver_cz_review、监管 reg001、交易 trader01\n\n'
  + '| 时间 | 台词（即画面字幕） |\n|---|---|\n';

tl.forEach((c, i) => {
  const st = c.t;
  const en = i + 1 < tl.length ? tl[i + 1].t : total;
  srt += (i + 1) + '\n' + ts(st) + ' --> ' + ts(en) + '\n' + c.text + '\n\n';
  const mm = pad(Math.floor(st / 60000), 2) + ':' + pad(Math.floor((st % 60000) / 1000), 2);
  md += '| ' + mm + ' | ' + c.text + ' |\n';
});

fs.writeFileSync(OUT + '/demo.srt', srt, 'utf8');
fs.writeFileSync(OUT + '/讲稿-演示视频.md', md, 'utf8');
console.log('生成完毕，字幕条数 ' + tl.length);
