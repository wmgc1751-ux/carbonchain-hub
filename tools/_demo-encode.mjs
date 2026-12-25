/**
 * tools/_demo-encode.mjs —— 把录制的帧序列 + 字幕时间轴合成 MP4
 *
 *   node tools/_demo-encode.mjs            （读取 D:/workspace/碳链通/out/demo-video-20261130）
 *
 * 依赖：系统 ffmpeg（已在 PATH）
 * 做法：帧的时间戳来自 CDP screencast 的真实采集时刻，按 duration 写成 concat 清单，
 *      再用 fps=30 归一化成恒定帧率；字幕由 timeline.json 生成 ASS，按真实时间轴烧进画面。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const OUT = process.env.DEMO_OUT || 'D:/workspace/碳链通/out/demo-video-20261130';
const FPS = 30;

const frames = fs.readFileSync(path.join(OUT, 'frames.jsonl'), 'utf8')
  .split('\n').filter(Boolean).map((l) => JSON.parse(l));
const timeline = JSON.parse(fs.readFileSync(path.join(OUT, 'timeline.json'), 'utf8'));

if (frames.length < 10) throw new Error('帧数过少，录制可能失败');

/* screencast 的 metadata.timestamp 是采集时刻（秒，浮点），这里统一成相对首帧的毫秒 */
const t0 = frames[0].t;
const fr = frames.map((f) => ({ i: f.i, t: Math.max(0, Math.round(f.t - t0)) })).sort((a, b) => a.t - b.t);
const totalMs = fr[fr.length - 1].t + 700;

/* ---------- concat 清单 ---------- */
const lines = [];
for (let k = 0; k < fr.length; k++) {
  const next = k + 1 < fr.length ? fr[k + 1].t : totalMs;
  const dur = Math.max(0.012, (next - fr[k].t) / 1000);
  lines.push(`file 'frames/${String(fr[k].i).padStart(5, '0')}.jpg'`);
  lines.push(`duration ${dur.toFixed(3)}`);
}
lines.push(`file 'frames/${String(fr[fr.length - 1].i).padStart(5, '0')}.jpg'`);
fs.writeFileSync(path.join(OUT, 'frames.txt'), lines.join('\n') + '\n');

/* ---------- 字幕 ---------- */
const ts = (ms) => {
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  const cs = Math.floor((ms % 1000) / 10);
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
};

/* 中文按行宽断行，避免烧出来的字幕顶到画面两边 */
function wrap(text, per = 40) {
  const lines = [];
  let line = '';
  for (const ch of text) {
    line += ch;
    if (line.length >= per) { lines.push(line); line = ''; }
  }
  if (line) lines.push(line);
  /* 断行不能落在标点前：把行首标点挪回上一行末（略超宽也比如「，」开头好看） */
  const PUNC = '，。、；：！？）》」』%';
  for (let k = 1; k < lines.length; k++) {
    while (lines[k] && PUNC.includes(lines[k][0])) {
      lines[k - 1] += lines[k][0];
      lines[k] = lines[k].slice(1);
    }
  }
  return lines.filter(Boolean).join('\\N');
}

const caps = timeline.filter((x) => x && x.text);
const ass = [
  '[Script Info]',
  'ScriptType: v4.00+',
  'PlayResX: 1600',
  'PlayResY: 1000',
  'WrapStyle: 2',
  'ScaledBorderAndShadow: yes',
  'YCbCr Matrix: TV.709',
  '',
  '[V4+ Styles]',
  'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
  'Style: Cap,Microsoft YaHei,27,&H00F2F7F5,&H00FFFFFF,&H00201A16,&HB4000000,0,0,0,0,100,100,0.4,0,3,1.6,0,2,80,80,66,1',
  'Style: Tag,Microsoft YaHei,21,&H00C8D8E4,&H00FFFFFF,&H00201A16,&H8C000000,0,0,0,0,100,100,0.2,0,3,1.2,0,2,80,80,66,1',
  '',
  '[Events]',
  'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
];

for (let k = 0; k < caps.length; k++) {
  const start = Math.max(0, caps[k].t);
  const end = k + 1 < caps.length ? caps[k + 1].t : totalMs;
  if (end - start < 400) continue;
  /* 第一句当标题卡，位置抬高一点 */
  const style = k === 0 ? 'Tag' : 'Cap';
  ass.push(`Dialogue: 0,${ts(start)},${ts(end)},${style},,0,0,0,,${wrap(caps[k].text, k === 0 ? 30 : 42)}`);
}
fs.writeFileSync(path.join(OUT, 'sub.ass'), ass.join('\n'), 'utf8');

/* ---------- 编码 ---------- */
const durSec = (totalMs / 1000).toFixed(1);
const ff = spawnSync('ffmpeg', [
  '-y', '-hide_banner', '-loglevel', 'warning',
  '-f', 'concat', '-safe', '0', '-i', 'frames.txt',
  '-vf', `fps=${FPS},ass=sub.ass,fade=t=in:st=0:d=0.6`,
  '-c:v', 'libx264', '-preset', 'medium', '-crf', '21',
  '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
  'demo.mp4',
], { cwd: OUT, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });

if (ff.status !== 0) {
  console.error(ff.stderr?.slice(-2000));
  throw new Error('ffmpeg 编码失败');
}
const size = fs.statSync(path.join(OUT, 'demo.mp4')).size;
console.log(`完成：${path.join(OUT, 'demo.mp4')}  时长≈${durSec}s  大小=${(size / 1048576).toFixed(1)}MB  帧=${fr.length}  字幕=${caps.length}`);
