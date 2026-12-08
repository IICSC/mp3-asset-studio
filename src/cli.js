/*
 * cli.js — 命令行版封装/拆分（与 HTML 工具共用同一引擎）
 *
 * 用法：
 *   合成: node cli.js --mp3 a.mp3 [--cover a.jpg] [--lrc a.lrc] [--sub a.srt] [--out out.mp3]
 *   拆分: node cli.js --mp3 a.mp3 --split [--out-dir DIR]
 *   批量: node cli.js --dir 文件夹 [--split]
 *
 * 输出命名：原名_已封装.mp3；重名时自动追加 _短哈希 或 _2
 */
const fs = require('fs');
const path = require('path');
const ID3 = require('./id3engine.js');
const Naming = require('./naming.js');

function arg(name) {
  const i = process.argv.indexOf('--' + name);
  if (i < 0) return null;
  const v = process.argv[i + 1];
  return (v === undefined || v.startsWith('--')) ? true : v;
}
function argAll(name) {
  const out = [];
  for (let i = 0; i < process.argv.length; i++) {
    if (process.argv[i] === '--' + name) {
      const v = process.argv[i + 1];
      if (v && !v.startsWith('--')) out.push(v);
    }
  }
  return out;
}

const EXT_MIME = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' };
function mimeOf(p) { return EXT_MIME[path.extname(p).toLowerCase()] || 'image/jpeg'; }
function extOfMime(m) {
  const s = (m || '').toLowerCase();
  if (s.includes('png')) return 'png';
  if (s.includes('webp')) return 'webp';
  return 'jpg';
}
function baseName(p) { return path.basename(p, path.extname(p)); }
function existsFn(dir) { return n => fs.existsSync(path.join(dir, n)); }

// 可用字幕扩展名
const SUB_EXTS = ['.lrc', '.srt', '.ass', '.vtt', '.ssa', '.txt'];

function synthOne(mp3Path, opts, outDir, explicitOut) {
  const mp3 = new Uint8Array(fs.readFileSync(mp3Path));
  const existing = ID3.parseID3(mp3);
  const build = { v24: true };

  if (opts.cover) {
    build.cover = {
      mime: mimeOf(opts.cover),
      data: new Uint8Array(fs.readFileSync(opts.cover)),
      desc: ''  // 空描述：Windows 资源管理器解析最稳定
    };
  }
  if (opts.lrc) build.lyrics = fs.readFileSync(opts.lrc, 'utf8');

  const bn = baseName(mp3Path);
  const parts = bn.split(' - ');
  build.textFrames = { TIT2: parts[0] || bn, TPE1: parts[1] || '' };

  // 字幕：全部塞进 TXXX，格式一并记录
  const subtitles = [];
  for (const sub of (opts.subs || [])) {
    const fmt = path.extname(sub).slice(1).toLowerCase() || 'txt';
    subtitles.push({ name: 'sub', format: fmt, text: fs.readFileSync(sub, 'utf8') });
  }
  if (subtitles.length) build.subtitles = subtitles;

  const out = ID3.synthesize(mp3, existing, build);

  // 输出名：原名_已封装.mp3，重名加短哈希
  const dir = outDir || path.dirname(mp3Path);
  let outPath;
  if (explicitOut && !fs.existsSync(explicitOut)) {
    outPath = explicitOut;
  } else {
    const hash = Naming.hash6(out);
    const name = Naming.uniqueName(baseName(mp3Path) + '_已封装.mp3', existsFn(dir), hash);
    outPath = path.join(dir, name);
  }
  fs.writeFileSync(outPath, Buffer.from(out));

  // 读回自检
  const reread = ID3.parseID3(new Uint8Array(fs.readFileSync(outPath)));
  const apic = reread && reread.frames.APIC && reread.frames.APIC[0].pic;
  const uslt = reread && reread.frames.USLT && reread.frames.USLT[0].lyrics;
  const txs = (reread && reread.frames.TXXX || []).map(f => f.userText).filter(Boolean);
  const audioSame = Buffer.compare(
    Buffer.from(new Uint8Array(fs.readFileSync(outPath)).subarray(reread.audioOffset)),
    Buffer.from(mp3.subarray(existing ? existing.audioOffset : 0))
  ) === 0;

  console.log(`[合成] ${path.basename(mp3Path)} -> ${path.basename(outPath)}`);
  console.log(`       大小 ${mp3.length} -> ${out.length} 字节（标签 +${out.length - mp3.length}）`);
  console.log(`       封面: ${apic ? `${apic.mime}, ${apic.data.length} 字节` : '无'}`);
  console.log(`       歌词: ${uslt && uslt.text ? `${uslt.text.length} 字` : '无'}`);
  if (txs.length) {
    console.log(`       字幕: ${txs.map(t => `${t.desc}(${t.value.length}字)`).join(', ')}`);
  }
  console.log(`       音频主体逐字节一致: ${audioSame}`);
  return outPath;
}

function splitOne(mp3Path, outDir) {
  const buf = new Uint8Array(fs.readFileSync(mp3Path));
  const tag = ID3.parseID3(buf);
  if (!tag) { console.log(`[拆分] ${path.basename(mp3Path)}: 无 ID3 标签`); return 0; }

  const dir = outDir || path.dirname(mp3Path);
  const b = baseName(mp3Path);
  let n = 0;

  const apic = tag.frames.APIC && tag.frames.APIC[0].pic;
  const uslt = tag.frames.USLT && tag.frames.USLT[0].lyrics;
  const txs = (tag.frames.TXXX || []).map(f => f.userText).filter(Boolean);

  if (apic) {
    const name = Naming.uniqueName(`${b}_封面.${extOfMime(apic.mime)}`, existsFn(dir));
    fs.writeFileSync(path.join(dir, name), Buffer.from(apic.data));
    console.log(`[拆分] 封面 -> ${name} (${apic.data.length} 字节)`);
    n++;
  }
  if (uslt && uslt.text) {
    const name = Naming.uniqueName(`${b}_歌词.lrc`, existsFn(dir));
    fs.writeFileSync(path.join(dir, name), uslt.text, 'utf8');
    console.log(`[拆分] 歌词 -> ${name} (${uslt.text.length} 字)`);
    n++;
  }
  // 字幕：描述形如 SUB:0:sub:srt
  let subIdx = 0;
  for (const t of txs) {
    if (!/^SUB:/i.test(t.desc)) continue;
    const seg = t.desc.split(':');
    const fmt = (seg[seg.length - 1] || 'txt').toLowerCase();
    subIdx++;
    const name = Naming.uniqueName(`${b}_字幕${subIdx > 1 ? subIdx : ''}.${fmt}`, existsFn(dir));
    fs.writeFileSync(path.join(dir, name), t.value, 'utf8');
    console.log(`[拆分] 字幕 -> ${name} (${t.value.length} 字)`);
    n++;
  }
  if (!n) console.log('[拆分] 无内嵌资源');
  return n;
}

function findByBase(dir, base, exts) {
  for (const e of exts) {
    const p = path.join(dir, base + e);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function main() {
  const dir = arg('dir');
  if (dir && dir !== true) {
    const all = fs.readdirSync(dir);
    const mp3s = all.filter(f => /\.mp3$/i.test(f)).map(f => path.join(dir, f));
    const isSplit = arg('split') === true;
    const outDirArg = arg('out-dir');
    const od = (outDirArg && outDirArg !== true) ? outDirArg : null;
    if (od && !fs.existsSync(od)) fs.mkdirSync(od, { recursive: true });

    for (const m of mp3s) {
      if (isSplit) { splitOne(m, od); continue; }
      const b = path.join(dir, baseName(m));
      const cover = findByBase(dir, baseName(m), ['.jpg', '.jpeg', '.png', '.webp']);
      const lrc = findByBase(dir, baseName(m), ['.lrc']);
      const subs = splitSubsFromBase(dir, baseName(m));
      if (!cover && !lrc && !subs.length) {
        console.log(`[跳过] ${path.basename(m)}: 同名封面/歌词/字幕未找到`);
        continue;
      }
      synthOne(m, { cover, lrc, subs }, od);
    }
    return;
  }

  const mp3 = arg('mp3');
  if (!mp3 || mp3 === true) {
    console.error('需要 --mp3 <文件> 或 --dir <文件夹>');
    process.exit(2);
  }
  if (arg('split') === true) {
    const od = arg('out-dir');
    splitOne(mp3, (od && od !== true) ? od : null);
  } else {
    const cover = arg('cover');
    const lrc = arg('lrc');
    const subs = argAll('sub');
    const out = arg('out');
    synthOne(mp3,
      { cover: cover === true ? null : cover, lrc: lrc === true ? null : lrc, subs },
      null,
      (out && out !== true) ? out : null
    );
  }
}

// 收集同名多份字幕：base.srt / base.ass / base_字幕.srt 等
function splitSubsFromBase(dir, base) {
  const out = [];
  const files = fs.readdirSync(dir);
  for (const f of files) {
    const { base: fb, ext } = Naming.splitExt(f);
    if (!SUB_EXTS.includes(ext.toLowerCase())) continue;
    if (ext.toLowerCase() === '.lrc') continue;  // lrc 走 USLT
    if (fb === base || fb === base + '_字幕' || fb === base + '_sub') {
      out.push(path.join(dir, f));
    }
  }
  out.sort();
  return out;
}

main();
