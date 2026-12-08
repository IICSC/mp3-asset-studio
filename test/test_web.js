/*
 * test_web.js — Web 工具逻辑测试（完全自包含）
 * 从 web/song-pack-tool.html 抽取引擎与纯逻辑，用自生成素材测试。
 * 运行：node test/test_web.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const HTML = path.join(ROOT, 'web', 'song-pack-tool.html');
const html = fs.readFileSync(HTML, 'utf8');

let pass = true;
const check = (name, ok, extra) => {
  console.log(`${ok ? '✅' : '❌'} ${name}${extra ? ' — ' + extra : ''}`);
  if (!ok) pass = false;
};

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'web-test-'));

/* ---- ① 语法检查 ---- */
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
const tmpJs = path.join(TMP, '_syntax.js');
fs.writeFileSync(tmpJs, script);
try {
  execFileSync(process.execPath, ['--check', tmpJs], { stdio: 'pipe' });
  check('脚本语法检查', true, `${script.length} 字符`);
} catch (e) {
  check('脚本语法检查', false, String(e.stderr || e.message).slice(0, 300));
}

/* ---- ② 抽取引擎与 Naming ---- */
const engSrc = html.match(/const ID3Engine = \(function[\s\S]*?\}\)\(\);/)[0]
  .replace('const ID3Engine = ', '').replace(/;$/, '');
const ID3 = eval('(' + engSrc + ')');

const namSrc = html.match(/const Naming = \(function[\s\S]*?\}\)\(\);/)[0]
  .replace('const Naming = ', '').replace(/;$/, '');
const Naming = eval('(' + namSrc + ')');

/* ---- ③ 抽取纯配对逻辑 ---- */
const pureSrc = html.match(/\/\*<<PURE-BEGIN>>[\s\S]*?\/\*<<PURE-END>>\*\//)[0]
  .replace(/\/\*<<PURE-BEGIN>>[\s\S]*?\*\//, '').replace(/\/\*<<PURE-END>>\*\//, '');
const { autoPair, normKey, baseName } = eval(`(() => { ${pureSrc}; return { autoPair, normKey, baseName }; })()`);

/* ---- 自生成素材 ---- */
const AUDIO = new Uint8Array(4096);
for (let i = 0; i < AUDIO.length; i++) AUDIO[i] = (i * 13) & 0xff;
const IMG = new Uint8Array(256);
for (let i = 0; i < IMG.length; i++) IMG[i] = (i * 5 + 3) & 0xff;
const LRC = '[00:01.00]测试歌词\n';
const SRT = '1\n00:00:01,000 --> 00:00:03,000\n测试字幕\n';

const mp3Path = path.join(TMP, 'song.mp3');
fs.writeFileSync(mp3Path, Buffer.from(AUDIO));
const jpgPath = path.join(TMP, 'song.jpg');
fs.writeFileSync(jpgPath, Buffer.from(IMG));

/* ---- ④ 配对逻辑（纯函数，用假 File 对象）---- */
const F = name => ({ name, size: 100 });
const mkTracks = names => names.map(n => ({ file: F(n), cover: null, lyrics: null, subs: [] }));

check('精确同名配对', (() => {
  const tr = mkTracks(['A.mp3']);
  autoPair(tr, [F('A.jpg')], [F('A.lrc')]);
  return tr[0].cover.name === 'A.jpg' && tr[0].lyrics.name === 'A.lrc';
})());

check('忽略大小写空格标点', (() => {
  const tr = mkTracks(['My Song.mp3']);
  autoPair(tr, [F('my song.JPG')], [F('My_Song.LRC')]);
  return tr[0].cover && tr[0].lyrics;
})());

check('包含关系配对', (() => {
  const tr = mkTracks(['song - title.mp3']);
  autoPair(tr, [F('song - title - cover.jpg')], [F('song - title.lrc')]);
  return tr[0].cover && tr[0].lyrics;
})());

check('多首不串配', (() => {
  const tr = mkTracks(['a.mp3', 'b.mp3', 'c.mp3']);
  autoPair(tr, [F('a.jpg'), F('b.jpg'), F('c.jpg')], [F('a.lrc'), F('b.lrc')]);
  return tr[0].cover.name === 'a.jpg' && tr[1].cover.name === 'b.jpg' && tr[2].cover.name === 'c.jpg'
    && tr[0].lyrics && tr[1].lyrics && !tr[2].lyrics;
})());

check('字幕分配给匹配曲目', (() => {
  const tr = mkTracks(['demo.mp3']);
  autoPair(tr, [], [], [F('demo.srt'), F('demo_字幕2.ass')]);
  return tr[0].subs.length === 2;
})());

check('无关素材不误配', (() => {
  const tr = mkTracks(['a.mp3', 'b.mp3']);
  const r = autoPair(tr, [F('无关.png')], [F('别的.lrc')]);
  return !tr[0].cover && !tr[1].cover && r.images.length === 1 && r.lyrics.length === 1;
})());

check('单例兜底配对', (() => {
  const tr = mkTracks(['独苗.mp3']);
  const r = autoPair(tr, [F('封面.png')], [F('词.lrc')]);
  return tr[0].cover && tr[0].lyrics && !r.images.length && !r.lyrics.length;
})());

check('增量不覆盖已有配对', (() => {
  const tr = mkTracks(['A.mp3', 'B.mp3']);
  autoPair(tr, [F('A.jpg')], [F('A.lrc')]);
  autoPair(tr, [F('B.jpg')], [F('B.lrc')]);
  return tr[0].cover.name === 'A.jpg' && tr[1].cover.name === 'B.jpg';
})());

/* ---- ⑤ HTML 内嵌引擎端到端（自生成素材）---- */
console.log('\n--- 内嵌引擎端到端 ---');
const mp3 = new Uint8Array(fs.readFileSync(mp3Path));
const jpg = new Uint8Array(fs.readFileSync(jpgPath));

const out = ID3.synthesize(mp3, null, {
  cover: { mime: 'image/jpeg', data: jpg, desc: '' },
  lyrics: LRC,
  textFrames: { TIT2: 'song', TPE1: 'tester' },
  subtitles: [{ name: 'sub', format: 'srt', text: SRT }],
  v24: true
});

const outPath = path.join(TMP, 'out.mp3');
fs.writeFileSync(outPath, Buffer.from(out));
const rt = ID3.parseID3(new Uint8Array(fs.readFileSync(outPath)));

check('帧结构完整', ['APIC', 'USLT', 'TXXX', 'TIT2'].every(k => rt.frames[k]));
check('APIC 编码 0x00', rt.frames.APIC[0].data[0] === 0x00);
check('封面一致', Buffer.compare(Buffer.from(rt.frames.APIC[0].pic.data), Buffer.from(jpg)) === 0);
check('歌词一致', rt.frames.USLT[0].lyrics.text === LRC);
const txs = (rt.frames.TXXX || []).map(f => f.userText).filter(Boolean);
check('字幕写入', txs.length === 1 && txs[0].value === SRT);
check('音频一致', Buffer.compare(Buffer.from(out.subarray(rt.audioOffset)), Buffer.from(AUDIO)) === 0);

/* ---- ⑥ 命名 ---- */
check('HTML Naming 哈希', Naming.hash6(new Uint8Array([1, 2, 3])).length === 6);
check('HTML Naming 避让', Naming.uniqueName('a.mp3', n => n === 'a.mp3', 'h1h2h3') === 'a_h1h2h3.mp3');

/* ---- ⑦ 关键界面元素 ---- */
const need = ['bigDrop', 'fileInput', 'dirInput', 'tableBox', 'orphanBox', 'synthAll', 'splitAll', 'stopBtn', 'prog', 'detail'];
const missing = need.filter(id => !html.includes(`id="${id}"`));
check('界面关键元素齐全', missing.length === 0, missing.length ? '缺: ' + missing.join(',') : `${need.length} 项`);
check('支持文件夹递归', html.includes('webkitGetAsEntry') && html.includes('createReader'));
check('含停止逻辑', html.includes('state.abort = true'));

fs.rmSync(TMP, { recursive: true, force: true });

console.log(pass ? '\n>>> Web 测试全部通过' : '\n>>> 存在失败项');
process.exit(pass ? 0 : 1);
