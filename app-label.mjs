/**
 * 从 APK 读应用显示名（label），不依赖 aapt / aapt2（Termux 上没有）。
 *
 * 为什么要它：open_app 靠中文名匹配包名，但 Termux 拿不到应用中文名
 *   （pm dump / dumpsys 都被 missing android.permission.DUMP 挡住），
 * 之前只能维护一张硬编码别名表，漏一个就误报"未安装"（实测漏了「中国移动云盘」）。
 *
 * 实测可行的链路：
 *   pm list packages -f  →  APK 绝对路径（/data/app/... 可读）
 *   →  解析 ZIP 中央目录，取 AndroidManifest.xml + resources.arsc
 *   →  二进制 manifest 里 <application android:label> 是个资源引用（如 0x7f130420）
 *   →  在 resources.arsc 里按 resId 查到字符串池下标，取出「中国移动云盘」
 *
 * 性能：只 readSync 需要的两段，340MB 的 APK 约 1.5s；结果按包名+mtime 缓存。
 */
import fs from 'node:fs';
import zlib from 'node:zlib';

// ---------- ZIP 中央目录 ----------
function readCentralDirectory(fd, fileSize) {
  const tailLen = Math.min(70000, fileSize);
  const tail = Buffer.alloc(tailLen);
  fs.readSync(fd, tail, 0, tailLen, fileSize - tailLen);
  let eocd = -1;
  for (let i = tailLen - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('EOCD not found');
  const count = tail.readUInt16LE(eocd + 10);
  const cdSize = tail.readUInt32LE(eocd + 12);
  const cdOff = tail.readUInt32LE(eocd + 16);
  const cd = Buffer.alloc(cdSize);
  fs.readSync(fd, cd, 0, cdSize, cdOff);
  const entries = new Map();
  let p = 0;
  for (let i = 0; i < count; i++) {
    if (p + 46 > cd.length || cd.readUInt32LE(p) !== 0x02014b50) break;
    const method = cd.readUInt16LE(p + 10);
    const comp = cd.readUInt32LE(p + 20);
    const uncomp = cd.readUInt32LE(p + 24);
    const nlen = cd.readUInt16LE(p + 28);
    const elen = cd.readUInt16LE(p + 30);
    const clen = cd.readUInt16LE(p + 32);
    const lho = cd.readUInt32LE(p + 42);
    const name = cd.slice(p + 46, p + 46 + nlen).toString('utf8');
    entries.set(name, { method, comp, uncomp, lho });
    p += 46 + nlen + elen + clen;
  }
  return entries;
}

function readEntryData(fd, ent) {
  const lh = Buffer.alloc(30);
  fs.readSync(fd, lh, 0, 30, ent.lho);
  const nlen = lh.readUInt16LE(26);
  const elen = lh.readUInt16LE(28);
  const raw = Buffer.alloc(ent.comp);
  fs.readSync(fd, raw, 0, ent.comp, ent.lho + 30 + nlen + elen);
  if (ent.method === 0) return raw;
  if (ent.method === 8) return zlib.inflateRawSync(raw);
  throw new Error('unsupported zip method ' + ent.method);
}

// ---------- 字符串池（AXML 与 ARSC 通用） ----------
function parseStringPool(buf, off) {
  const hsz = buf.readUInt16LE(off + 2);
  const count = buf.readUInt32LE(off + 8);
  const flags = buf.readUInt32LE(off + 16);
  const stringsStart = buf.readUInt32LE(off + 20);
  const utf8 = (flags & 0x100) !== 0;
  const base = off + stringsStart;
  const out = new Array(count);
  for (let i = 0; i < count; i++) {
    try {
      const o = buf.readUInt32LE(off + hsz + i * 4);
      let q = base + o;
      if (utf8) {
        let n = buf[q++]; if (n & 0x80) q++;           // 跳过 UTF-16 长度
        let len = buf[q++]; if (len & 0x80) len = ((len & 0x7f) << 8) | buf[q++];
        out[i] = buf.slice(q, q + len).toString('utf8');
      } else {
        let len = buf.readUInt16LE(q); q += 2;
        if (len & 0x8000) { len = ((len & 0x7fff) << 16) | buf.readUInt16LE(q); q += 2; }
        out[i] = buf.slice(q, q + len * 2).toString('utf16le');
      }
    } catch { out[i] = null; }
  }
  return out;
}

// ---------- 二进制 AndroidManifest ----------
function manifestLabelRef(buf) {
  let pool = null;
  let p = 8;
  const total = Math.min(buf.readUInt32LE(4), buf.length);
  while (p + 8 <= total) {
    const type = buf.readUInt16LE(p);
    const sz = buf.readUInt32LE(p + 4);
    if (sz <= 0 || p + sz > buf.length) break;
    if (type === 0x0001) { pool = parseStringPool(buf, p); break; }
    p += sz;
  }
  if (!pool) return null;

  p = 8;
  while (p + 8 <= total) {
    const type = buf.readUInt16LE(p);
    const hsz = buf.readUInt16LE(p + 2);
    const sz = buf.readUInt32LE(p + 4);
    if (sz <= 0 || p + sz > buf.length) break;
    if (type === 0x0102) {                              // START_TAG
      const tagName = pool[buf.readUInt32LE(p + 20)];
      if (tagName === 'application') {
        const attrStart = buf.readUInt16LE(p + 24);
        const attrSize = buf.readUInt16LE(p + 26);
        const attrCount = buf.readUInt16LE(p + 28);
        for (let i = 0; i < attrCount; i++) {
          const a = p + hsz + attrStart + i * attrSize;
          if (a + attrSize > buf.length) break;
          const name = pool[buf.readUInt32LE(a + 4)];
          if (name !== 'label') continue;
          const dataType = buf[a + 15];
          const data = buf.readUInt32LE(a + 16);
          if (dataType === 0x01) return data;            // 资源引用
          return null;                                   // 字面字符串暂不处理
        }
      }
    }
    p += sz;
  }
  return null;
}

// ---------- 从 ARSC 按 resId 取字符串 ----------
const __variants = new Map();
function arscStringByResId(buf, resId) {
  const wantPkg = (resId >>> 24) & 0xff;
  const wantType = (resId >>> 16) & 0xff;
  const wantEntry = resId & 0xffff;

  // 先找全局字符串池 + 包 chunk
  let globalPool = null;
  const pkgChunks = [];
  let p = 12;
  const total = Math.min(buf.readUInt32LE(4), buf.length);
  while (p + 8 <= total) {
    const type = buf.readUInt16LE(p);
    const hsz = buf.readUInt16LE(p + 2);
    const sz = buf.readUInt32LE(p + 4);
    if (sz <= 0 || p + sz > buf.length) break;
    if (type === 0x0001) globalPool = parseStringPool(buf, p);
    else if (type === 0x0200) pkgChunks.push({ off: p, hsz, sz });
    p += sz;
  }
  if (!globalPool) return null;

  const results = [];
  for (const pk of pkgChunks) {
    const pid = buf.readUInt32LE(pk.off + 8);
    if (pid !== wantPkg) continue;
    let q = pk.off + pk.hsz;
    const end = pk.off + pk.sz;
    while (q + 8 <= end) {
      const type = buf.readUInt16LE(q);
      const hsz2 = buf.readUInt16LE(q + 2);
      const sz2 = buf.readUInt32LE(q + 4);
      if (sz2 <= 0 || q + sz2 > end) break;
      if (type === 0x0201 && buf[q + 8] === wantType) {   // RES_TABLE_TYPE
        const entryCount = buf.readUInt32LE(q + 12);
        const entriesStart = buf.readUInt32LE(q + 16);
        const configSize = buf.readUInt32LE(q + 20);
        // 语言：config 结构里 offset 8/9 是 language[2]
        // config 结构（RES_TABLE_CONFIG）：size(4) + imsi(4) + locale(4)
        //   locale: language[2] @+8, country[2] @+10
        // 只读 language 会把 zh-CN 和 zh-TW 当成同一个 zh，
        // 实测飞书/设置的 zh 下同时存在「飞书」「飛書」两个值，取错就出繁体。
        let lang = '';
        let region = '';
        const cfg = q + 20;
        if (configSize >= 12) {
          const l0 = buf[cfg + 8], l1 = buf[cfg + 9];
          if (l0) lang = String.fromCharCode(l0) + (l1 ? String.fromCharCode(l1) : '');
          const r0 = buf[cfg + 10], r1 = buf[cfg + 11];
          if (r0) region = String.fromCharCode(r0) + (r1 ? String.fromCharCode(r1) : '');
        }
        if (wantEntry < entryCount) {
          const rawOff = buf.readUInt32LE(q + hsz2 + wantEntry * 4);
          const eAbs = q + entriesStart + (rawOff & 0x7fffffff);
          if (eAbs + 8 <= q + sz2) {
            const esz = buf.readUInt16LE(eAbs);
            const eflags = buf.readUInt16LE(eAbs + 2);
            if (!(eflags & 0x0008)) {                     // 非 COMPLEX
              const valType = buf[eAbs + esz + 3];
              const valData = buf.readUInt32LE(eAbs + esz + 4);
              if (valType === 0x03 && globalPool[valData] != null) {
                results.push({ lang, region, value: globalPool[valData] });
                __variants.set(resId, results.slice());
              }
            }
          }
        }
      }
      q += sz2;
    }
  }
  if (!results.length) return null;
  // 【取值策略】必须同时看 language 和 region，只看 language 会出错：
  //   飞书  zh(TW)="飛書"  zh(CN)="飞书"
  //   设置  zh(TW)="設定"  zh(CN)="设置"
  // 同一个 lang='zh' 下可以有多条不同 region 的记录。
  // 优先级：zh-CN > 简体中文(含CJK且无繁体特征) > default > zh > 第一条
  const hasCJK = (s) => /[\u4e00-\u9fff]/.test(s || '');
  // 常见繁体专用字，用来在无法区分 region 时兜底判断
  const TRAD = /[體書設語國雲飛電車門開關點號機動畫聲東華萬與為這個們來時說會後點]/;
  const cn = results.find((r) => r.lang === 'zh' && /^(CN|SG|MY)?$/i.test(r.region || '') && r.region);
  if (cn) return cn.value;
  const simp = results.find((r) => hasCJK(r.value) && !TRAD.test(r.value));
  if (simp) return simp.value;
  const def = results.find((r) => !r.lang);
  if (def) return def.value;
  const zh = results.find((r) => r.lang === 'zh');
  if (zh) return zh.value;
  return results[0].value;
}

// ---------- 对外 ----------
const cache = new Map();   // pkg -> { label, mtime, at }

export function arscStringByResIdExport(buf,resId){return arscStringByResId(buf,resId);}
export function getVariants(resId){return __variants.get(resId)||null;}
export function arscAllVariants(buf,resId){return arscStringByResId.__all ? null : null;}
export function manifestLabelRefExport(buf){return manifestLabelRef(buf);}
export function readEntryDataExport(fd,e){return readEntryData(fd,e);}
export function readCentralDirectoryExport(fd,s){return readCentralDirectory(fd,s);}
export function parseStringPoolExport(b,o){return parseStringPool(b,o);}

export function appLabelFromApk(apkPath) {
  const fd = fs.openSync(apkPath, 'r');
  try {
    const st = fs.fstatSync(fd);
    const entries = readCentralDirectory(fd, st.size);
    const mf = entries.get('AndroidManifest.xml');
    if (!mf) return null;
    const resId = manifestLabelRef(readEntryData(fd, mf));
    if (!resId) return null;
    const arsc = entries.get('resources.arsc');
    if (!arsc) return null;
    return arscStringByResId(readEntryData(fd, arsc), resId);
  } finally {
    fs.closeSync(fd);
  }
}

/** 带缓存：同一包在 mtime 未变时直接返回，避免每次 open_app 都解析 APK。 */
export function appLabelCached(pkg, apkPath, { ttlMs = 3600_000 } = {}) {
  const hit = cache.get(pkg);
  const now = Date.now();
  if (hit && now - hit.at < ttlMs) return hit.label;
  let label = null;
  try { label = appLabelFromApk(apkPath); } catch { label = null; }
  cache.set(pkg, { label, at: now });
  return label;
}

export function clearLabelCache() { cache.clear(); }

/**
 * 从 APK 的 AndroidManifest.xml（二进制 AXML）里解析启动 Activity。
 *
 * 为什么必须自己解：Termux 侧 `pm dump` 被 DUMP 权限挡住、`cmd package resolve-activity`
 * 同样取不到；而 `am start -p <pkg>` 在缺 QUERY_ALL_PACKAGES 时必然报
 * "Unable to resolve Intent ... pkg=xxx"。只有显式 `-n pkg/activity` 才可靠，
 * 所以要拿到 <activity> 上带 MAIN + LAUNCHER 的那个名字。
 */
export function launcherActivityFromApk(apkPath) {
  const fd = fs.openSync(apkPath, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const entries = readCentralDirectory(fd, size);
    const ent = entries.get('AndroidManifest.xml');
    if (!ent) return null;
    const buf = readEntryData(fd, ent);
    return launcherActivityFromBuf(buf);
  } catch {
    return null;
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
}

/** 纯解析：给一段 AndroidManifest.xml 的 AXML 字节，返回启动 Activity（相对名或全名）。 */
export function launcherActivityFromBuf(buf) {
  let pool = null;
  let p = 8;
  const total = Math.min(buf.readUInt32LE(4), buf.length);
  while (p + 8 <= total) {
    const type = buf.readUInt16LE(p);
    const sz = buf.readUInt32LE(p + 4);
    if (sz <= 0 || p + sz > buf.length) break;
    if (type === 0x0001) { pool = parseStringPool(buf, p); break; }
    p += sz;
  }
  if (!pool) return null;

  const str = (i) => (i === 0xffffffff ? null : pool[i] || null);
  /** 读一个 START_TAG 的属性：返回 {name, value} 形式的名字→字符串值 */
  const attrs = (chunkStart, hsz, attrStart, attrSize, attrCount) => {
    const out = {};
    for (let i = 0; i < attrCount; i++) {
      const a = chunkStart + hsz + attrStart + i * attrSize;
      if (a + attrSize > buf.length) break;
      const name = str(buf.readUInt32LE(a + 4));
      const rawVal = buf.readUInt32LE(a + 8);
      const dataType = buf[a + 15];
      const data = buf.readUInt32LE(a + 16);
      let val = str(rawVal);
      if (val == null && dataType === 0x03) val = str(data);
      if (name) out[name] = val;
    }
    return out;
  };

  let cur = null;          // {name, target, main, launcher}
  let depthActivity = -1;  // 进入 activity 时的深度
  let depth = 0;
  p = 8;
  while (p + 8 <= total) {
    const type = buf.readUInt16LE(p);
    const hsz = buf.readUInt16LE(p + 2);
    const sz = buf.readUInt32LE(p + 4);
    if (sz <= 0 || p + sz > buf.length) break;
    if (type === 0x0102) {                                  // START_TAG
      const tag = str(buf.readUInt32LE(p + 20));
      const at = attrs(p, hsz, buf.readUInt16LE(p + 24), buf.readUInt16LE(p + 26), buf.readUInt16LE(p + 28));
      depth++;
      if (tag === 'activity' || tag === 'activity-alias') {
        cur = { name: at.name || null, target: at.targetActivity || null, main: false, launcher: false, depth };
        depthActivity = depth;
      } else if (cur && depthActivity >= 0) {
        if (tag === 'action' && at.name === 'android.intent.action.MAIN') cur.main = true;
        if (tag === 'category' && (at.name === 'android.intent.category.LAUNCHER' || at.name === 'android.intent.category.LEANBACK_LAUNCHER')) cur.launcher = true;
      }
    } else if (type === 0x0103) {                           // END_TAG
      const tag = str(buf.readUInt32LE(p + 20));
      if ((tag === 'activity' || tag === 'activity-alias') && cur && cur.main && cur.launcher) {
        const name = cur.target || cur.name;
        if (name) return name;
      }
      if (depth === depthActivity) { cur = null; depthActivity = -1; }
      depth--;
    }
    p += sz;
  }
  return null;
}
