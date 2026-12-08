/*
 * test_engine.js — ID3 引擎单元测试（完全自包含，无外部依赖）
 * 自己构造测试素材，不读取用户任何音乐文件。
 * 运行：node test/test_engine.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const ID3 = require('../src/id3engine.js');
const Naming = require('../src/naming.js');

let pass = true;
const check = (name, ok, extra) => {
  console.log(`${ok ? '✅' : '❌'} ${name}${extra ? ' — ' + extra : ''}`);
  if (!ok) pass = false;
};

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'id3-test-'));

// ---- 构造测试素材 ----
// 一段任意字节充当“音频主体”（引擎只按偏移量搬运，不解析音频内容）
const AUDIO = new Uint8Array(8192);
for (let i = 0; i < AUDIO.length; i++) AUDIO[i] = (i * 7) & 0xff;

// 一个小“封面图”
const IMG = new Uint8Array(512);
for (let i = 0; i < IMG.length; i++) IMG[i] = (i * 31 + 11) & 0xff;

const LRC = '[00:01.00]测试歌词第一句\n[00:03.50]测试歌词第二句\n';
const SRT = '1\n00:00:01,000 --> 00:00:03,500\n测试字幕第一句\n\n2\n00:00:03,500 --> 00:00:06,000\n测试字幕第二句\n';

const mp3Path = path.join(TMP, 'demo.mp3');
fs.writeFileSync(mp3Path, Buffer.from(AUDIO));

const jpgPath = path.join(TMP, 'demo.jpg');
fs.writeFileSync(jpgPath, Buffer.from(IMG));

const lrcPath = path.join(TMP, 'demo.lrc');
fs.writeFileSync(lrcPath, LRC, 'utf8');

const srtPath = path.join(TMP, 'demo.srt');
fs.writeFileSync(srtPath, SRT, 'utf8');

const mp3 = new Uint8Array(fs.readFileSync(mp3Path));
const jpg = new Uint8Array(fs.readFileSync(jpgPath));

console.log('临时素材目录:', TMP, '\n');

// ---- 1. 首次合成 ----
const existing = ID3.parseID3(mp3);
check('无标签文件解析为 null', existing === null);

const out = ID3.synthesize(mp3, existing, {
  cover: { mime: 'image/jpeg', data: jpg, desc: '' },
  lyrics: LRC,
  textFrames: { TIT2: 'demo', TPE1: 'tester' },
  subtitles: [{ name: 'sub', format: 'srt', text: SRT }],
  v24: true
});

const outPath = path.join(TMP, 'out.mp3');
fs.writeFileSync(outPath, Buffer.from(out));

const rt = ID3.parseID3(new Uint8Array(fs.readFileSync(outPath)));
console.log('帧列表:', Object.keys(rt.frames).join(','));

// ---- 2. 逐项校验 ----
const apic = rt.frames.APIC && rt.frames.APIC[0].pic;
const uslt = rt.frames.USLT && rt.frames.USLT[0].lyrics;
const txs = (rt.frames.TXXX || []).map(f => f.userText).filter(Boolean);

check('帧结构完整', ['APIC', 'USLT', 'TIT2', 'TPE1', 'TXXX'].every(k => rt.frames[k]));
check('APIC 编码为 0x00', rt.frames.APIC[0].data[0] === 0x00);
check('封面字节一致', apic && Buffer.compare(Buffer.from(apic.data), Buffer.from(jpg)) === 0);
check('USLT 歌词一致', uslt && uslt.text === LRC);
check('TIT2 标题', rt.frames.TIT2 && rt.frames.TIT2[0].text === 'demo');
check('TPE1 艺术家', rt.frames.TPE1 && rt.frames.TPE1[0].text === 'tester');
check('TXXX 字幕写入', txs.length === 1 && txs[0].value === SRT, txs.length ? `${txs[0].value.length}字` : '无');
check('字幕描述含格式', txs.length && txs[0].desc.endsWith(':srt'));
check('字幕换行保留', txs.length && txs[0].value.split('\n').length === SRT.split('\n').length);

const audioOk = Buffer.compare(
  Buffer.from(out.subarray(rt.audioOffset)),
  Buffer.from(AUDIO)
) === 0;
check('音频主体逐字节一致', audioOk, `${out.length - rt.audioOffset} 字节`);

// ---- 3. 二次合成幂等（保留原有帧、音频不重复）----
const out2 = ID3.synthesize(new Uint8Array(fs.readFileSync(outPath)), rt, {
  cover: { mime: 'image/jpeg', data: jpg, desc: '' },
  lyrics: LRC,
  textFrames: { TIT2: 'demo', TPE1: 'tester' },
  subtitles: [{ name: 'sub', format: 'srt', text: SRT }],
  v24: true
});
const rt2 = ID3.parseID3(out2);
check('二次合成音频不重复', Buffer.compare(
  Buffer.from(out2.subarray(rt2.audioOffset)),
  Buffer.from(AUDIO)
) === 0);
check('二次合成封面仍一致', Buffer.compare(
  Buffer.from(rt2.frames.APIC[0].pic.data),
  Buffer.from(jpg)
) === 0);

// ---- 4. 拆分模拟：还原三种资源 ----
if (apic) {
  const coverOut = path.join(TMP, 'out_cover.jpg');
  fs.writeFileSync(coverOut, Buffer.from(apic.data));
  check('拆分封面还原', Buffer.compare(Buffer.from(fs.readFileSync(coverOut)), Buffer.from(jpg)) === 0);
}
if (uslt) {
  const lrcOut = path.join(TMP, 'out.lrc');
  fs.writeFileSync(lrcOut, uslt.text, 'utf8');
  check('拆分歌词还原', fs.readFileSync(lrcOut, 'utf8') === LRC);
}
if (txs.length) {
  const srtOut = path.join(TMP, 'out.srt');
  fs.writeFileSync(srtOut, txs[0].value, 'utf8');
  check('拆分字幕还原', fs.readFileSync(srtOut, 'utf8') === SRT);
}

// ---- 5. v2.3 兼容输出 ----
const outV23 = ID3.synthesize(mp3, null, {
  cover: { mime: 'image/jpeg', data: jpg, desc: '' },
  lyrics: LRC,
  v24: false
});
const rt23 = ID3.parseID3(outV23);
check('v2.3 输出可被解析', rt23 && rt23.version === 3);
check('v2.3 封面一致', rt23 && Buffer.compare(Buffer.from(rt23.frames.APIC[0].pic.data), Buffer.from(jpg)) === 0);
check('v2.3 音频一致', rt23 && Buffer.compare(
  Buffer.from(outV23.subarray(rt23.audioOffset)),
  Buffer.from(AUDIO)
) === 0);

// ---- 6. 命名规则 ----
console.log('\n--- 命名规则 ---');
const h1 = Naming.hash6(new Uint8Array([1, 2, 3, 4, 5]));
const h2 = Naming.hash6(new Uint8Array([1, 2, 3, 4, 5]));
const h3 = Naming.hash6(new Uint8Array([1, 2, 3, 4, 6]));
check('同内容哈希一致', h1 === h2, h1);
check('异内容哈希不同', h1 !== h3);
check('哈希长度为6', h1.length === 6);
check('无冲突保持原名', Naming.uniqueName('a.mp3', () => false) === 'a.mp3');
check('冲突加_hash', Naming.uniqueName('a.mp3', n => n === 'a.mp3', 'abc123') === 'a_abc123.mp3');
check('再冲突递增序号', Naming.uniqueName('a.mp3', n => n === 'a.mp3' || n === 'a_abc123.mp3', 'abc123') === 'a_abc123_2.mp3');
check('不使用中文括号', !/[（）]/.test(Naming.uniqueName('demo_已封装.mp3', () => false)));
check('非法字符替换', Naming.sanitize('a/b:c*d?.mp3') === 'a_b_c_d_.mp3');
check('去除生成后缀', Naming.stripGeneratedSuffix('demo（含封面歌词）') === 'demo');

const names = Naming.uniqueNames([
  { desired: 'x.mp3', hash: 'a1b2c3' },
  { desired: 'x.mp3', hash: 'd4e5f6' },
  { desired: 'x.mp3', hash: 'a1b2c3' }
], () => false);
check('批量互相避让', new Set(names).size === 3, names.join(', '));

// ---- 清理 ----
fs.rmSync(TMP, { recursive: true, force: true });

console.log(pass ? '\n>>> 引擎测试全部通过' : '\n>>> 存在失败项');
process.exit(pass ? 0 : 1);
