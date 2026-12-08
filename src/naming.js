/*
 * naming.js — 文件名规范与重名避让（浏览器/Node 通用，纯逻辑无依赖）
 *
 * 规则：
 *  1. 输出名使用 _ 后缀，不用中文全角括号
 *  2. 若目标名已存在，追加 _短哈希（内容哈希前 6 位），仍冲突则递增 _2 _3
 *  3. 哈希基于文件内容，同内容得同名（天然幂等），不同内容得不同名
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Naming = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // 文件名里不允许出现的字符（Windows 最严格）
  var ILLEGAL = /[\\/:*?"<>|\x00-\x1f]/g;

  function sanitize(name) {
    return String(name == null ? '' : name)
      .replace(ILLEGAL, '_')
      .replace(/[. ]+$/, '')   // Windows 不允许结尾是点或空格
      .trim();
  }

  // 拆分扩展名
  function splitExt(name) {
    var s = String(name || '');
    var i = s.lastIndexOf('.');
    if (i <= 0) return { base: s, ext: '' };
    return { base: s.slice(0, i), ext: s.slice(i) };
  }

  // 去掉已存在的生成后缀，避免重复叠加：xxx（含封面歌词） -> xxx
  function stripGeneratedSuffix(base) {
    return String(base)
      .replace(/（含封面歌词）$/g, '')
      .replace(/_?已封装$/g, '')
      .replace(/_封面$/g, '')
      .replace(/_歌词$/g, '')
      .replace(/_字幕$/g, '')
      .replace(/_[0-9a-f]{6}$/g, '')
      .replace(/_\d+$/g, '');
  }

  // 32 位 FNV-1a 哈希 -> 6 位十六进制
  function hash6(bytes) {
    var h = 0x811c9dc5;
    for (var i = 0; i < bytes.length; i++) {
      h ^= bytes[i];
      h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
    }
    var s = h.toString(16);
    while (s.length < 8) s = '0' + s;
    return s.slice(0, 6);
  }

  /*
   * 生成不冲突的文件名
   * @param desired   期望的名字（可含扩展名）
   * @param existsFn  函数 (name) => boolean，判断是否已存在
   * @param hash      可选，内容哈希（6位）；提供时冲突用 _hash 区分
   */
  function uniqueName(desired, existsFn, hash) {
    var p = splitExt(sanitize(desired));
    var base = p.base, ext = p.ext;
    if (!existsFn || !existsFn(base + ext)) return base + ext;

    // 第一次冲突：加短哈希
    if (hash) {
      var withHash = base + '_' + hash;
      if (!existsFn(withHash + ext)) return withHash + ext;
    }
    // 仍冲突：递增序号
    for (var n = 2; n < 10000; n++) {
      var cand = base + (hash ? '_' + hash : '') + '_' + n;
      if (!existsFn(cand + ext)) return cand + ext;
    }
    return base + '_' + Date.now() + ext;
  }

  /*
   * 批量生成输出名（一次调用内互相避让 + 与已有文件避让）
   * @param items [{desired, hash}]  返回同长度数组
   */
  function uniqueNames(items, existsFn) {
    var taken = {};
    return items.map(function (it) {
      var name = uniqueName(it.desired, function (n) {
        return taken[n.toLowerCase()] || (existsFn && existsFn(n));
      }, it.hash);
      taken[name.toLowerCase()] = true;
      return name;
    });
  }

  return {
    sanitize: sanitize,
    splitExt: splitExt,
    stripGeneratedSuffix: stripGeneratedSuffix,
    hash6: hash6,
    uniqueName: uniqueName,
    uniqueNames: uniqueNames
  };
});
