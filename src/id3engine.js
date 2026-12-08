/*
 * id3engine.js — 纯 JS 的 ID3v2 读写引擎（无依赖，浏览器/Node 通用）
 * 能力：
 *   - 解析 ID3v2.2/2.3/2.4 头、扩展头、帧（APIC 封面、USLT 歌词、文本帧）
 *   - 合成：保留原有帧，重写 APIC + USLT，输出新 mp3
 *   - 拆分：从 mp3 中提取封面图片字节、歌词文本
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ID3Engine = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /* ---------- 基础工具 ---------- */

  function syncsafeToInt(buf, off) {
    return (((buf[off] & 0x7f) << 21) | ((buf[off + 1] & 0x7f) << 14) |
      ((buf[off + 2] & 0x7f) << 7) | (buf[off + 3] & 0x7f)) >>> 0;
  }

  function intToSyncsafe(n) {
    return new Uint8Array([
      (n >>> 21) & 0x7f, (n >>> 14) & 0x7f, (n >>> 7) & 0x7f, n & 0x7f
    ]);
  }

  // 拷贝出 [off, off+len) 的 Uint8Array
  function slice(buf, off, len) {
    return new Uint8Array(buf.buffer ? buf.buffer.slice(buf.byteOffset + off, buf.byteOffset + off + len)
      : buf.slice(off, off + len));
  }

  // 在字节数组中找第一个 0x00（用于 APIC/USLT 的 MIME/描述分隔）
  function findNull(buf, from) {
    for (var i = from; i < buf.length; i++) if (buf[i] === 0x00) return i;
    return -1;
  }

  // 构造 UTF-16LE+BOM 编码的文本帧体（不含帧头）
  function encodeUtf16Frame(str) {
    var bytes = [];
    bytes.push(0x01, 0xff, 0xfe); // 编码标记 + BOM
    for (var i = 0; i < str.length; i++) {
      var c = str.charCodeAt(i);
      bytes.push(c & 0xff, (c >> 8) & 0xff);
    }
    return new Uint8Array(bytes);
  }

  // 构造 TXXX 帧体：[编码=0x01][描述(UTF-16+BOM)][0x00 0x00][值(UTF-16+BOM)]
  // 注意：UTF-16 的分隔符是 2 字节的 0x0000
  function buildTXXX(desc, value) {
    var d = encodeUtf16Payload(String(desc == null ? '' : desc));
    var v = encodeUtf16Payload(String(value == null ? '' : value));
    var out = new Uint8Array(1 + d.length + 2 + v.length);
    out[0] = 0x01;
    out.set(d, 1);
    out[1 + d.length] = 0x00;
    out[2 + d.length] = 0x00;
    out.set(v, 3 + d.length);
    return out;
  }

  /* ---------- 文本解码（按编码字节） ---------- */
  function decodeText(buf, enc) {
    if (!buf || buf.length === 0) return '';
    if (enc === 0x00) { // ISO-8859-1
      var s = '';
      for (var i = 0; i < buf.length; i++) s += String.fromCharCode(buf[i]);
      return s;
    }
    if (enc === 0x01) { // UTF-16 with BOM
      return new TextDecoder('utf-16le').decode(buf.subarray(buf.length % 2 ? 1 : 2, buf.length));
    }
    if (enc === 0x02) { // UTF-16BE
      var be = new Uint8Array(buf.length - (buf.length % 2 ? 2 : 0));
      for (var j = 0; j < be.length; j++) be[j] = buf[(buf.length - be.length) + j] ^ 0; // keep
      // 手动交换字节
      var sw = new Uint8Array(be.length);
      for (var k = 0; k + 1 < be.length; k += 2) { sw[k] = be[k + 1]; sw[k + 1] = be[k]; }
      return new TextDecoder('utf-16le').decode(sw);
    }
    return new TextDecoder('utf-8').decode(buf); // 0x03 或未知 → UTF-8
  }

  // 把字符串转成 Latin-1 字节序列（非 ASCII 字符替换为 '?'，用于 MIME/描述等字段）
  function asciiBytes(str) {
    str = String(str == null ? '' : str);
    var a = new Uint8Array(str.length);
    for (var i = 0; i < str.length; i++) {
      var c = str.charCodeAt(i);
      a[i] = c < 256 ? c : 0x3f; // '?'
    }
    return a;
  }

  function encodeText(str, enc) {
    enc = enc || 0x03; // 默认 UTF-8
    if (enc === 0x03) return new TextEncoder().encode(str);
    if (enc === 0x00) {
      var a = new Uint8Array(str.length);
      for (var i = 0; i < str.length; i++) a[i] = str.charCodeAt(i) & 0xff;
      return a;
    }
    if (enc === 0x01) { // UTF-16LE + BOM
      var u = new Uint8Array(2 + str.length * 2);
      u[0] = 0xff; u[1] = 0xfe;
      var d = new TextEncoder();
      var t = d.encode(str);
      for (var j = 0; j < t.length; j++) {
        var cp = t[j];
        if (cp < 0x80) {
          u[2 + j * 2] = cp; u[3 + j * 2] = 0;
        } else {
          u[2 + j * 2] = cp & 0xff; u[3 + j * 2] = (cp >> 8) & 0xff;
        }
      }
      return u.subarray(0, 2 + t.length * 2);
    }
    return new TextEncoder().encode(str);
  }

  /* ---------- 解析 ---------- */

  function parseID3(buf) {
    if (!buf || buf.length < 10 || buf[0] !== 0x49 || buf[1] !== 0x44 || buf[2] !== 0x33) {
      return null; // 无 ID3 标签
    }
    var major = buf[3], revision = buf[4];
    var flags = buf[5];
    var size = syncsafeToInt(buf, 6);
    var tagSize = 10 + size;
    var isV24 = major === 4;
    var off = 10;

    // 扩展头
    if (flags & 0x40) {
      if (off + 4 > tagSize) return { version: major, audioOffset: tagSize, frames: {} };
      var extSize = syncsafeToInt(buf, off);
      off += extSize;
    }

    var frames = {}; // id -> array of raw frame objects
    var raw = []; // 保留的原始帧字节（供重写时原样保留）

    while (off + 10 <= tagSize && off + 10 <= buf.length) {
      var id = String.fromCharCode(buf[off], buf[off + 1], buf[off + 2], buf[off + 3]);
      if (id === '\0\0\0\0') break; // 填充
      var fsize = isV24 ? syncsafeToInt(buf, off + 4) :
        ((buf[off + 4] << 24) | (buf[off + 5] << 16) | (buf[off + 6] << 8) | buf[off + 7]) >>> 0;
      var fflags = (buf[off + 8] << 8) | buf[off + 9];
      off += 10;
      if (fsize === 0 || off + fsize > buf.length) break;
      var fdata = slice(buf, off, fsize);
      off += fsize;

      var obj = { id: id, flags: fflags, data: fdata };
      if (id === 'APIC') obj.pic = parseAPIC(fdata);
      if (id === 'USLT') obj.lyrics = parseUSLT(fdata);
      if (id === 'TXXX') obj.userText = parseTXXX(fdata);
      if ((id[0] === 'T' && id !== 'TXXX') || id === 'WXXX') {
        if (fdata.length) obj.text = decodeText(fdata.subarray(1), fdata[0]);
      }
      (frames[id] = frames[id] || []).push(obj);
      raw.push({ id: id, data: fdata });
    }

    return {
      version: major, isV24: isV24, flags: flags, size: size,
      frames: frames, raw: raw, audioOffset: tagSize
    };
  }

  function parseAPIC(d) {
    if (d.length < 4) return null;
    var enc = d[0];
    var nul = findNull(d, 1);
    if (nul < 1) return null;
    var mime = decodeText(d.subarray(1, nul), enc);
    var picType = d[nul + 1];
    var descStart = nul + 2;
    var nul2 = findNull(d, descStart);
    var desc = (nul2 >= descStart) ? decodeText(d.subarray(descStart, nul2), enc) : '';
    var imgStart = (nul2 >= 0) ? nul2 + 1 : descStart;
    return { mime: mime, picType: picType, desc: desc, data: slice(d, imgStart, d.length - imgStart) };
  }

  // TXXX：用户自定义文本帧 [编码][描述][分隔符][值]
  // 关键：编码为 0x01/0x02(UTF-16) 时分隔符是 2 字节的 0x0000，
  // 按单字节 0x00 查找会命中描述的高位字节，导致描述与值全部错位。
  function parseTXXX(d) {
    if (d.length < 2) return null;
    var enc = d[0];
    var wide = (enc === 0x01 || enc === 0x02);
    var nul;
    if (wide) {
      nul = -1;
      for (var i = 1; i + 1 < d.length; i += 2) {
        if (d[i] === 0x00 && d[i + 1] === 0x00) { nul = i; break; }
      }
    } else {
      nul = findNull(d, 1);
    }
    var desc = (nul >= 1) ? decodeText(d.subarray(1, nul), enc) : '';
    var valStart = (nul >= 0) ? nul + (wide ? 2 : 1) : 1;
    var value = decodeText(d.subarray(valStart), enc);
    return { enc: enc, desc: desc, value: value };
  }

  // UTF-16LE + BOM 文本载荷（不含帧头）
  function encodeUtf16Payload(str) {
    var a = [0xff, 0xfe];
    for (var i = 0; i < str.length; i++) {
      var c = str.charCodeAt(i);
      a.push(c & 0xff, (c >> 8) & 0xff);
    }
    return new Uint8Array(a);
  }

  function parseUSLT(d) {    if (d.length < 4) return null;
    var enc = d[0];
    var lang = String.fromCharCode(d[1], d[2], d[3]);
    var nul = findNull(d, 4);
    var desc = (nul >= 4) ? decodeText(d.subarray(4, nul), enc) : '';
    var textStart = (nul >= 0) ? nul + 1 : 4;
    var text = decodeText(d.subarray(textStart), enc);
    return { lang: lang, desc: desc, text: text };
  }

  /* ---------- 合成（重写标签） ---------- */

  // options: { cover: {mime,data}, lyrics: string, keepOtherFrames: true, v24: true }
  function buildTag(existing, opts) {
    opts = opts || {};
    var frames = [];

    function pushFrame(id, data) {
      frames.push({ id: id, data: data });
    }

    // 保留原有非封面/歌词帧（原样字节，兼容性最好）
    if (opts.keepOtherFrames !== false && existing && existing.raw) {
      for (var i = 0; i < existing.raw.length; i++) {
        var r = existing.raw[i];
        if (r.id === 'APIC' || r.id === 'USLT') continue; // 旧的封面/歌词丢弃，用新的
        pushFrame(r.id, r.data);
      }
    }

    // 新 APIC
    if (opts.cover) {
      var c = opts.cover;
      // 编码字节必须为 0x00(ISO-8859-1)。Windows Shell 的 ID3 解析器遇到 0x03(UTF-8)
      // 会把整个 APIC 帧判为无效，导致资源管理器/播放器里没有封面缩略图（已实测验证）。
      // MIME 与描述实则只用 ASCII，用 ISO-8859-1 不损失任何信息。
      var mimeBytes = asciiBytes(c.mime || 'image/jpeg');
      var descBytes = asciiBytes(c.desc || '');
      var head = new Uint8Array(1 + mimeBytes.length + 1 + 1 + descBytes.length + 1);
      head[0] = 0x00;
      head.set(mimeBytes, 1);
      head[mimeBytes.length + 1] = 0x00;
      head[mimeBytes.length + 2] = c.picType != null ? c.picType : 3; // 3 = 封面
      head.set(descBytes, mimeBytes.length + 3);
      head[mimeBytes.length + 3 + descBytes.length] = 0x00;
      var apic = new Uint8Array(head.length + c.data.length);
      apic.set(head, 0);
      apic.set(c.data, head.length);
      pushFrame('APIC', apic);
    }

    // 新 USLT
    if (opts.lyrics != null) {
      var ly = new TextEncoder().encode(opts.lyrics || '');
      var descBytes2 = new TextEncoder().encode(opts.lyricDesc || '');
      // 标准布局：[编码][语言3B][描述][0x00][歌词]
      var uhead = new Uint8Array(1 + 3 + descBytes2.length + 1);
      uhead[0] = 0x03; // UTF-8
      uhead[1] = 0x6c; uhead[2] = 0x74; uhead[3] = 0x6f; // 'lto'
      uhead.set(descBytes2, 4);
      uhead[4 + descBytes2.length] = 0x00;
      var uslt = new Uint8Array(uhead.length + ly.length);
      uslt.set(uhead, 0);
      uslt.set(ly, uhead.length);
      pushFrame('USLT', uslt);
    }

    // 文本帧（标题/艺术家/专辑等）
    // Windows 资源管理器在没有 TIT2 时只能显示文件名，补上后信息更完整。
    // 使用 UTF-16+BOM(0x01) 编码，中英文都安全。
    if (opts.textFrames) {
      var tf = opts.textFrames;
      var order = ['TIT2', 'TPE1', 'TALB', 'TYER', 'TCON', 'TRCK', 'TPOS', 'TCOM'];
      for (var oi = 0; oi < order.length; oi++) {
        var fid = order[oi];
        var val = tf[fid];
        if (val == null || val === '') continue;
        pushFrame(fid, encodeUtf16Frame(String(val)));
      }
      // 允许传入额外自定义帧
      var extra = tf.__extra || {};
      for (var ek in extra) {
        if (Object.prototype.hasOwnProperty.call(extra, ek) && extra[ek]) {
          pushFrame(ek, encodeUtf16Frame(String(extra[ek])));
        }
      }
    }

    // 字幕：用 TXXX 自定义帧承载（MP3 无标准字幕帧）
    // 每条字幕一个 TXXX，描述为 SUB:序号:格式，值带 utf16 BOM 以便原样还原
    // opts.subtitles = [{ name:'lyrics', format:'lrc', text:'...' }, ...]
    if (opts.subtitles && opts.subtitles.length) {
      for (var si = 0; si < opts.subtitles.length; si++) {
        var sub = opts.subtitles[si];
        if (!sub || sub.text == null) continue;
        var tagDesc = 'SUB:' + si + ':' + (sub.name || 'sub') + ':' + (sub.format || 'txt');
        pushFrame('TXXX', buildTXXX(tagDesc, sub.text));
      }
    }

    // 序列化：ID3v2.4（所有长度 syncsafe，兼容性好）
    var v24 = opts.v24 !== false;
    var body = [];
    var bodyLen = 0;
    for (var j = 0; j < frames.length; j++) {
      var f = frames[j];
      var idB = new TextEncoder().encode(f.id);
      var sizeB = v24 ? intToSyncsafe(f.data.length)
        : new Uint8Array([(f.data.length >>> 24) & 0xff, (f.data.length >>> 16) & 0xff,
        (f.data.length >>> 8) & 0xff, f.data.length & 0xff]);
      var head2 = new Uint8Array(4 + 4 + 2);
      head2.set(idB, 0);
      head2.set(sizeB, 4);
      head2[8] = 0x00; head2[9] = 0x00; // 标志
      body.push(head2, f.data);
      bodyLen += head2.length + f.data.length;
    }

    // 头
    var hdr = new Uint8Array(10);
    hdr[0] = 0x49; hdr[1] = 0x44; hdr[2] = 0x33;
    hdr[3] = v24 ? 0x04 : 0x03;
    hdr[4] = 0x00;
    hdr[5] = 0x00;
    hdr.set(intToSyncsafe(bodyLen), 6);

    var tag = new Uint8Array(hdr.length + bodyLen);
    tag.set(hdr, 0);
    var p = 10;
    for (var k = 0; k < body.length; k++) { tag.set(body[k], p); p += body[k].length; }
    return tag;
  }

  // 把新标签写到 mp3 缓冲区前部，返回新缓冲区
  function synthesize(mp3Buf, existing, opts) {
    var tag = buildTag(existing, opts);
    var audioStart = (existing && existing.audioOffset) ? existing.audioOffset : 0;
    var out = new Uint8Array(tag.length + (mp3Buf.length - audioStart));
    out.set(tag, 0);
    out.set(mp3Buf.subarray(audioStart), tag.length);
    return out;
  }

  /* ---------- 导出 ---------- */
  return {
    parseID3: parseID3,
    parseAPIC: parseAPIC,
    parseUSLT: parseUSLT,
    buildTag: buildTag,
    synthesize: synthesize,
    decodeText: decodeText,
    encodeText: encodeText,
    asciiBytes: asciiBytes,
    encodeUtf16Frame: encodeUtf16Frame,
    buildTXXX: buildTXXX,
    parseTXXX: parseTXXX,
    syncsafeToInt: syncsafeToInt
  };
});
