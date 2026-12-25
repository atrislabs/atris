'use strict';

// Reads the words and links out of a PDF for Sentinel's folder check. Node
// built-ins only. It follows the parts of the PDF format that place text on
// a page: objects, packed objects, fonts with a letter table, text position,
// color and size, and link boxes. It draws nothing and runs nothing.
//
// readPdf(buf, ctx) returns
//   { pages, runs: [{ page, x, to, y, text, size, unseen }], links, notes,
//     files, launches, scripts, starts, unreadable, locked }
// unseen is true for text a person would not see: invisible mode, white, or
// under two points tall. unreadable counts what it could not follow: words in
// fonts with no letter table, broken parts, more work than the file may cause.

const zlib = require('zlib');

// A small stream can unpack to gigabytes on purpose. Stop there instead.
const UNPACK_MAX = 256 * 1024 * 1024;

// How much work one file may cause, with everything packed inside it. A few
// kilobytes can be built to unpack for ever, so the work is counted: a byte
// of text read is 1, and 100 bytes unpacked are 1, which is about what they
// cost. Text a person made packs at most about 30 to 1, so only a file built
// to be endless runs out, and then the rest of it counts as not read.
const roomFor = (size) => ({ left: 4e6 + 50 * size });
function take(ctx, n) {
  if (n > ctx.room.left || (ctx.until && Date.now() > ctx.until)) throw new Error('more inside than can be read');
  ctx.room.left -= n;
}
// how is the name of a zlib call, length what the file says comes out of it.
function unpack(how, raw, ctx, length = 0, more = {}) {
  if (length) take(ctx, length / 100);
  const most = Math.max(1, Math.floor(Math.min(UNPACK_MAX, length || ctx.room.left * 100)));
  try {
    const out = zlib[how](raw, { ...more, maxOutputLength: most });
    if (!length) take(ctx, out.length / 100);
    return out;
  } catch (e) {
    if (!length) ctx.room.left -= e.code === 'ERR_BUFFER_TOO_LARGE' ? most / 100 : raw.length * 10; // 1 byte unpacks to 1000 at most
    throw e;
  }
}

const SPACE = /[\0\t\n\f\r ]/;
const DELIM = /[()<>[\]{}/%]/;

class Name { constructor(n) { this.name = n; } }
class Ref { constructor(n) { this.n = n; } }
class Op { constructor(op) { this.op = op; } }
class Text { constructor(s) { this.s = s; } } // one character per byte

// Reads PDF values from a string that holds one character per byte.
class Reader {
  constructor(s, at = 0) { this.s = s; this.at = at; this.cut = false; } // cut: a value had no end

  skip() {
    for (;;) {
      while (this.at < this.s.length && SPACE.test(this.s[this.at])) this.at += 1;
      if (this.s[this.at] !== '%') return;
      while (this.at < this.s.length && !/[\r\n]/.test(this.s[this.at])) this.at += 1;
    }
  }

  next() {
    this.skip();
    const { s } = this;
    const c = s[this.at];
    if (c === undefined) return undefined;
    if (c === '/') {
      let i = this.at + 1;
      while (i < s.length && !SPACE.test(s[i]) && !DELIM.test(s[i])) i += 1;
      const n = s.slice(this.at + 1, i).replace(/#([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
      this.at = i;
      return new Name(n);
    }
    if (c === '(') return this.literal();
    if (c === '<' && s[this.at + 1] === '<') {
      this.at += 2;
      const out = new Map();
      for (;;) {
        const k = this.next();
        if (k === undefined) this.cut = true;
        if (k === undefined || (k instanceof Op && k.op === '>>')) return out;
        const v = this.value();
        if (v instanceof Op && v.op === '>>') return out;
        if (k instanceof Name) out.set(k.name, v);
      }
    }
    if (c === '<') {
      const end = s.indexOf('>', this.at);
      if (end === -1) this.cut = true;
      let hex = s.slice(this.at + 1, end === -1 ? s.length : end).replace(/[^0-9a-f]/gi, '');
      if (hex.length % 2) hex += '0';
      this.at = end === -1 ? s.length : end + 1;
      return new Text(Buffer.from(hex, 'hex').toString('latin1'));
    }
    if (c === '[') {
      this.at += 1;
      const out = [];
      for (;;) {
        const v = this.value();
        if (v === undefined) this.cut = true;
        if (v === undefined || (v instanceof Op && v.op === ']')) return out;
        out.push(v);
      }
    }
    if (c === '>' && s[this.at + 1] === '>') { this.at += 2; return new Op('>>'); }
    if (DELIM.test(c)) { this.at += 1; return new Op(c); }
    let i = this.at;
    while (i < s.length && !SPACE.test(s[i]) && !DELIM.test(s[i])) i += 1;
    const word = s.slice(this.at, i);
    this.at = i;
    return /^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(word) ? Number(word) : new Op(word);
  }

  // A value, where "12 0 R" is one: a pointer to object 12.
  value() {
    const v = this.next();
    if (!Number.isInteger(v) || v < 0) return v;
    const m = /^[\0\t\n\f\r ]+\d+[\0\t\n\f\r ]+R(?![A-Za-z])/.exec(this.s.slice(this.at, this.at + 24));
    if (!m) return v;
    this.at += m[0].length;
    return new Ref(v);
  }

  literal() {
    const { s } = this;
    let i = this.at + 1;
    let depth = 1;
    let out = '';
    for (; i < s.length; i += 1) {
      const c = s[i];
      if (c === '\\') {
        i += 1;
        const oct = /^[0-7]{1,3}/.exec(s.slice(i, i + 3));
        if (oct) { out += String.fromCharCode(parseInt(oct[0], 8) & 255); i += oct[0].length - 1; } else if (s[i] === '\r') { if (s[i + 1] === '\n') i += 1; } else if (s[i] !== '\n') out += { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' }[s[i]] || s[i];
      } else if (c === '(') { depth += 1; out += c; } else if (c === ')') { depth -= 1; if (!depth) break; out += c; } else out += c;
    }
    if (i >= s.length) this.cut = true;
    this.at = i + 1;
    return new Text(out);
  }
}

function ascii85(s) {
  const out = [];
  let group = [];
  for (const c of s.replace(/\s+/g, '').replace(/^<~/, '').split('~')[0]) { // the last letter can be a < too
    if (c === 'z' && !group.length) { out.push(0, 0, 0, 0); continue; }
    group.push(c.charCodeAt(0) - 33);
    if (group.length === 5) { const n = group.reduce((a, d) => a * 85 + d, 0); out.push((n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255); group = []; }
  }
  if (group.length > 1) {
    const keep = group.length - 1;
    while (group.length < 5) group.push(84);
    const n = group.reduce((a, d) => a * 85 + d, 0);
    out.push(...[(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].slice(0, keep));
  }
  return Buffer.from(out);
}

class Pdf {
  constructor(buf, ctx) {
    this.buf = buf;
    this.ctx = ctx;
    this.raw = buf.toString('latin1');
    this.objects = new Map();
    this.fonts = new Map();
    this.forms = new Map();
    this.broken = 0;
    this.opened = 0;
    // Where each packed part can end, so that nobody has to look for it again.
    this.ends = [];
    for (let i = this.raw.indexOf('endstream'); i !== -1; i = this.raw.indexOf('endstream', i + 9)) this.ends.push(i);
    // Later copies of an object replace earlier ones, as in the format.
    let last = null;
    for (const m of this.raw.matchAll(/(?:^|[\s>])(\d{1,9})\s+\d{1,5}\s+obj\b/g)) {
      if (last) last.end = m.index;
      last = { text: this.raw, at: m.index + m[0].length, end: this.raw.length };
      this.objects.set(Number(m[1]), last);
    }
    for (const n of [...this.objects.keys()]) {
      const o = this.object(n);
      if (o && o.dict && this.nameOf(o.dict.get('Type')) === 'ObjStm') this.unpack(o);
    }
  }

  nameOf(v) { const x = this.get(v); return x instanceof Name ? x.name : ''; }

  // { value, dict, from } for object n, read once.
  object(n) {
    const slot = this.objects.get(n);
    if (!slot) return null;
    if (slot.read) return slot;
    slot.read = true;
    // An object ends before the next one starts. A text that holds "5 0 obj"
    // only looks like the next one, and then the value has no end there. Such
    // a second look costs more: a file can be all beginnings and no end.
    for (const [end, price] of [[slot.end, 0.2], [slot.text.length, 5]]) {
      const r = new Reader(slot.text.slice(slot.at, end));
      try { slot.value = r.value(); } catch { slot.value = undefined; this.broken += 1; }
      this.ctx.room.left -= r.at * price;
      if (slot.value === undefined || this.ctx.room.left < 0) { slot.value = undefined; break; }
      slot.dict = slot.value instanceof Map ? slot.value : null;
      if (slot.dict && slot.text === this.raw) {
        r.skip();
        const at = slot.at + r.at;
        if (this.raw.startsWith('stream', at)) slot.from = at + 6 + (this.raw[at + 6] === '\r' ? 1 : 0) + (this.raw.startsWith('\n', at + 6 + (this.raw[at + 6] === '\r' ? 1 : 0)) ? 1 : 0);
      }
      if (!r.cut || end === slot.text.length) break;
    }
    return slot;
  }

  get(v) {
    for (let i = 0; v instanceof Ref && i < 32; i += 1) { const o = this.object(v.n); v = o ? o.value : undefined; }
    return v;
  }

  list(v) { const x = this.get(v); return Array.isArray(x) ? x.map((y) => this.get(y)) : []; }

  // Every dictionary in a value, however deep it stands.
  * dicts(v) {
    const todo = [v];
    while (todo.length) {
      const x = todo.pop();
      if (x instanceof Map) { yield x; todo.push(...x.values()); } else if (Array.isArray(x)) for (const y of x) todo.push(y);
    }
  }

  // A value as words, with what it points at.
  say(v, deep = 0) {
    const o = v instanceof Ref ? this.object(v.n) : null;
    const x = this.get(v);
    if (o && o.from) { try { return this.stream(o).toString('latin1'); } catch { return ''; } }
    if (x instanceof Text) return decodeInfo(x);
    if (x instanceof Name) return x.name;
    if (deep > 8) return '';
    if (Array.isArray(x)) return x.map((y) => this.say(y, deep + 1)).join(' ');
    return x instanceof Map ? [...x].map(([k, y]) => (k === 'Next' || k === 'Parent' ? '' : `${k} ${this.say(y, deep + 1)}`)).join(' ') : String(x ?? '');
  }

  // The unpacked bytes of a stream, or null for a packing it does not know.
  stream(slot) {
    if (!slot || !slot.from) return null;
    const len = this.get(slot.dict.get('Length'));
    let end = Number.isInteger(len) ? slot.from + len : -1;
    if (end === -1 || !/^\s*endstream/.test(this.raw.slice(end, end + 16))) {
      let [low, high] = [0, this.ends.length];
      while (low < high) { const mid = (low + high) >> 1; if (this.ends[mid] < slot.from) low = mid + 1; else high = mid; }
      end = Math.min(low < this.ends.length ? this.ends[low] : this.buf.length, slot.end);
    }
    let data = this.buf.subarray(slot.from, end);
    take(this.ctx, data.length / 100);
    const list = [].concat(this.get(slot.dict.get('Filter')) || []).map((f) => this.nameOf(f));
    const how = [].concat(this.get(slot.dict.get('DecodeParms')) || []).map((p) => this.get(p));
    for (let i = 0; i < list.length; i += 1) {
      if (/^(?:FlateDecode|Fl)$/.test(list[i])) {
        // Sync flush keeps what a cut-short stream still holds.
        data = unpack('inflateSync', data, this.ctx, 0, { finishFlush: zlib.constants.Z_SYNC_FLUSH });
        this.opened += 1;
        if (how[i] instanceof Map) data = this.unpredict(data, how[i]);
      } else if (/^(?:ASCII85Decode|A85)$/.test(list[i])) { take(this.ctx, data.length); data = ascii85(data.toString('latin1')); }
      else if (/^(?:ASCIIHexDecode|AHx)$/.test(list[i])) data = Buffer.from(data.toString('latin1').replace(/[^0-9a-f]/gi, ''), 'hex');
      else return null;
    }
    return data;
  }

  // PNG row prediction, used on packed objects.
  unpredict(data, parms) {
    if (!(this.get(parms.get('Predictor')) >= 10)) return data;
    const bits = (this.get(parms.get('Colors')) || 1) * (this.get(parms.get('BitsPerComponent')) || 8);
    const bpp = Math.max(1, Math.ceil(bits / 8));
    const row = Math.ceil(((this.get(parms.get('Columns')) || 1) * bits) / 8);
    if (!(row > 0 && row <= data.length)) throw new Error('rows of no length');
    const out = Buffer.alloc(Math.floor(data.length / (row + 1)) * row);
    for (let y = 0; y * (row + 1) + row < data.length; y += 1) {
      const kind = data[y * (row + 1)];
      for (let x = 0; x < row; x += 1) {
        const a = x >= bpp ? out[y * row + x - bpp] : 0;
        const b = y ? out[(y - 1) * row + x] : 0;
        const c = x >= bpp && y ? out[(y - 1) * row + x - bpp] : 0;
        const p = a + b - c;
        const near = Math.abs(p - a) <= Math.abs(p - b) && Math.abs(p - a) <= Math.abs(p - c) ? a : Math.abs(p - b) <= Math.abs(p - c) ? b : c;
        out[y * row + x] = data[y * (row + 1) + 1 + x] + [0, a, b, (a + b) >> 1, near][kind];
      }
    }
    return out;
  }

  unpack(slot) {
    let text;
    try { text = this.stream(slot).toString('latin1'); } catch { this.broken += 1; return; }
    const r = new Reader(text);
    const first = this.get(slot.dict.get('First')) || 0;
    const inside = [];
    for (let i = this.get(slot.dict.get('N')) || 0; i > 0; i -= 1) {
      const n = r.next();
      const at = r.next();
      if (!Number.isInteger(n) || !Number.isInteger(at) || at < 0) break;
      inside.push({ n, text, at: first + at, end: text.length });
    }
    // They stand one after the other, so each ends where the next one starts.
    const order = [...inside].sort((a, b) => a.at - b.at);
    order.forEach((o, i) => { if (order[i + 1] && order[i + 1].at > o.at) o.end = order[i + 1].at; });
    for (const o of inside) if (!this.objects.has(o.n)) this.objects.set(o.n, o);
  }
}

// A font's own table from character codes to letters.
function letterTable(text, ctx) {
  const map = new Map();
  const code = (t) => [...t.s].reduce((a, c) => a * 256 + c.charCodeAt(0), 0);
  const letters = (t) => Buffer.from(t.s.slice(0, t.s.length - (t.s.length % 2)), 'latin1').swap16().toString('utf16le');
  const r = new Reader(text);
  let held = [];
  for (let v = r.next(); v !== undefined; v = r.next()) {
    if (!(v instanceof Op)) { held.push(v); continue; }
    const step = { endbfchar: 2, endbfrange: 3 }[v.op];
    for (let i = 0; step && i + step <= held.length; i += step) {
      const [from, b, c] = held.slice(i, i + step);
      if (!(from instanceof Text && b instanceof Text)) continue;
      if (step === 2) { map.set(code(from), letters(b)); continue; }
      const start = code(from);
      const to = Math.min(code(b), start + 65535);
      take(ctx, Math.max(0, to - start) * 2);
      const base = c instanceof Text ? letters(c) : '';
      for (let k = start; k <= to; k += 1) map.set(k, Array.isArray(c) ? (c[k - start] instanceof Text ? letters(c[k - start]) : '') : base.slice(0, -1) + String.fromCharCode(base.charCodeAt(base.length - 1) + k - start));
    }
    held = [];
  }
  return map;
}

const WIN = '\u20ac\u0081\u201a\u0192\u201e\u2026\u2020\u2021\u02c6\u2030\u0160\u2039\u0152\u008d\u017d\u008f\u0090\u2018\u2019\u201c\u201d\u2022\u2013\u2014\u02dc\u2122\u0161\u203a\u0153\u009d\u017e\u0178';
const winLetters = (s) => s.replace(/[\x80-\x9f]/g, (c) => WIN[c.charCodeAt(0) - 128]);

// How wide each character code of a font is, in thousandths of its size.
function widthTable(pdf, font, two) {
  const out = new Map();
  let rest = 500; // the built-in fonts carry no table; half their size is close
  if (two) {
    const inner = pdf.list(font.get('DescendantFonts'))[0];
    if (!(inner instanceof Map)) return { out, rest };
    rest = inner.has('DW') ? pdf.get(inner.get('DW')) : 1000;
    const w = pdf.list(inner.get('W'));
    for (let i = 0; i < w.length;) {
      if (Array.isArray(w[i + 1])) { w[i + 1].forEach((x, k) => out.set(w[i] + k, pdf.get(x))); i += 2; continue; }
      const to = Math.min(w[i + 1], w[i] + 65535);
      take(pdf.ctx, Math.max(0, to - w[i]) * 2);
      for (let c = w[i]; c <= to; c += 1) out.set(c, w[i + 2]);
      i += 3;
    }
  } else pdf.list(font.get('Widths')).forEach((x, i) => out.set((pdf.get(font.get('FirstChar')) || 0) + i, x));
  return { out, rest };
}

// Turns shown bytes into letters and their width. null: no letter table.
function fontReader(pdf, font) {
  if (!(font instanceof Map)) return (s) => ({ text: winLetters(s), wide: s.length * 500, count: s.length });
  if (pdf.fonts.has(font)) return pdf.fonts.get(font);
  pdf.fonts.set(font, null);
  const ref = font.get('ToUnicode');
  let table = null;
  if (ref instanceof Ref) { try { table = letterTable(pdf.stream(pdf.object(ref.n)).toString('latin1'), pdf.ctx); } catch {} }
  const two = pdf.nameOf(font.get('Subtype')) === 'Type0';
  const known = table && table.size;
  if (two && !known) return null;
  const step = two ? 2 : 1;
  const widths = widthTable(pdf, font, two);
  const read = (s) => {
    let text = '';
    let wide = 0;
    let count = 0;
    for (let i = 0; i + step <= s.length; i += step) {
      const c = two ? s.charCodeAt(i) * 256 + s.charCodeAt(i + 1) : s.charCodeAt(i);
      text += known && table.has(c) ? table.get(c) : two ? '' : winLetters(s[i]);
      const w = widths.out.get(c);
      wide += typeof w === 'number' ? w : widths.rest;
      count += 1;
    }
    return { text, wide, count };
  };
  pdf.fonts.set(font, read);
  return read;
}

const times = (a, b) => [a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3], a[2] * b[0] + a[3] * b[2], a[2] * b[1] + a[3] * b[3], a[4] * b[0] + a[5] * b[2] + b[4], a[4] * b[1] + a[5] * b[3] + b[5]];

// The drawing steps of a page that place text, set how it looks or cover it.
const STEPS = new Set(['q', 'Q', 'cm', 'BT', 'Tf', 'Tr', 'TL', 'Tc', 'Tw', 'Tz', 'Td', 'TD', 'Tm', 'T*', 'Tj', 'TJ', "'", '"', 're', 'f', 'F', 'f*', 'B', 'B*', 'b', 'b*', 'n', 'S', 's', 'g', 'rg', 'k', 'sc', 'scn', 'Do']);
function* steps(content) {
  const r = new Reader(content);
  let args = [];
  for (let v = r.next(); v !== undefined; v = r.next()) {
    if (!(v instanceof Op)) { args.push(v); continue; }
    if (STEPS.has(v.op)) yield [v.op, args];
    // A picture written into the page: skip its bytes.
    if (v.op === 'ID') { const end = /[\s]EI(?=[\s]|$)/g; end.lastIndex = r.at; const m = end.exec(content); r.at = m ? m.index + 3 : content.length; }
    args = [];
  }
}

const bandOf = (y) => Math.floor(y / 16);

// Walk one page's steps and collect the text they place. start is how things
// look and where they stand when a form begins, the way the page left them.
function pageText(pdf, list, resources, page, out, depth = 0, start = { ctm: [1, 0, 0, 1, 0, 0], font: fontReader(pdf, null), size: 0, mode: 0, white: false, gap: 0, word: 0, wide: 1, lead: 0 }) {
  const { ctx } = pdf;
  const fonts = pdf.get(resources instanceof Map ? resources.get('Font') : null);
  const forms = pdf.get(resources instanceof Map ? resources.get('XObject') : null);
  let g = { ...start };
  const saved = [];
  let tm = [1, 0, 0, 1, 0, 0];
  let line = tm;
  const near = (v, n) => typeof v === 'number' && v >= n;
  let boxes = [];
  // A filled box hides whatever was drawn under it before. A table can have
  // thousands of both, so a box looks only at the words near its height.
  const cover = () => {
    for (const [x0, y0, x1, y1] of boxes) {
      const low = bandOf(y0 - 1);
      const bands = bandOf(y1) - low + 1;
      for (const words of bands * 10 < out.here.length ? Array.from({ length: bands }, (_, i) => out.bands.get(low + i) || []) : [out.here]) {
        take(ctx, 1 + words.length);
        for (const t of words) if (t.x >= x0 - 1 && t.to <= x1 + 1 && t.y >= y0 - 1 && t.y <= y1) t.unseen = true;
      }
    }
    if (boxes.length) out.drawn.clear();
    boxes = [];
  };
  const show = (parts) => {
    if (!g.font) { out.unreadable += 1; return; }
    const m = times(tm, g.ctm);
    const size = Math.abs(g.size * Math.hypot(m[2], m[3]));
    let text = '';
    const move = (x) => { tm = times([1, 0, 0, 1, x * g.wide, 0], tm); };
    for (const p of parts) {
      if (p instanceof Text) { const t = g.font(p.s); text += t.text; move((t.wide / 1000) * g.size + t.count * g.gap + (g.word ? p.s.split(' ').length - 1 : 0) * g.word); } else if (typeof p === 'number') { if (p < -200) text += ' '; move((-p / 1000) * g.size); }
    }
    take(ctx, 100 + text.length);
    if (!text.trim()) return;
    const run = { page, x: m[4], y: m[5], to: times(tm, g.ctm)[4], size, text, unseen: g.mode === 3 || g.mode === 7 || g.white || size < 2 };
    out.here.push(run);
    if (!out.bands.has(bandOf(run.y))) out.bands.set(bandOf(run.y), []);
    out.bands.get(bandOf(run.y)).push(run);
  };
  const newLine = (x, y) => { line = times([1, 0, 0, 1, x, y], line); tm = line; };
  for (const [op, a] of list) {
    switch (op) {
      case 'q': saved.push({ ...g }); break;
      case 'Q': if (saved.length) g = saved.pop(); break;
      case 'cm': if (a.length === 6) g.ctm = times(a, g.ctm); break;
      case 'BT': tm = [1, 0, 0, 1, 0, 0]; line = tm; break;
      case 'Tf': g.font = fontReader(pdf, pdf.get(fonts instanceof Map && a[0] instanceof Name ? fonts.get(a[0].name) : null)); g.size = Number(a[1]) || 0; break;
      case 'Tr': g.mode = a[0]; break;
      case 'TL': g.lead = a[0] || 0; break;
      case 'Tc': g.gap = a[0] || 0; break;
      case 'Tw': g.word = a[0] || 0; break;
      case 'Tz': g.wide = (a[0] || 100) / 100; break;
      case 'Td': newLine(a[0] || 0, a[1] || 0); break;
      case 'TD': g.lead = -a[1] || 0; newLine(a[0] || 0, a[1] || 0); break;
      case 'Tm': if (a.length === 6) { line = a; tm = a; } break;
      case 'T*': newLine(0, -g.lead); break;
      case 'Tj': show(a); break;
      case 'TJ': show(Array.isArray(a[0]) ? a[0] : []); break;
      case "'": newLine(0, -g.lead); show(a); break;
      case '"': newLine(0, -g.lead); show(a.slice(2)); break;
      case 're': {
        if (a.length !== 4) break;
        const p = times([1, 0, 0, 1, a[0], a[1]], g.ctm);
        const q = times([1, 0, 0, 1, a[0] + a[2], a[1] + a[3]], g.ctm);
        boxes.push([Math.min(p[4], q[4]), Math.min(p[5], q[5]), Math.max(p[4], q[4]), Math.max(p[5], q[5])]);
        break;
      }
      case 'f': case 'F': case 'f*': case 'B': case 'B*': case 'b': case 'b*': cover(); break;
      case 'n': case 'S': case 's': boxes = []; break;
      case 'g': g.white = near(a[0], 0.98); break;
      case 'rg': g.white = a.length === 3 && a.every((n) => near(n, 0.98)); break;
      case 'k': g.white = a.length === 4 && a.every((n) => n === 0); break;
      case 'sc': case 'scn': g.white = a.length > 0 && a.length < 4 && a.every((n) => near(n, 0.98)); break;
      case 'Do': {
        const ref = forms instanceof Map && a[0] instanceof Name ? forms.get(a[0].name) : null;
        const form = ref instanceof Ref ? pdf.object(ref.n) : null;
        if (!form || !form.dict || pdf.nameOf(form.dict.get('Subtype')) !== 'Form') break;
        const matrix = pdf.list(form.dict.get('Matrix'));
        const ctm = times(matrix.length === 6 ? matrix : [1, 0, 0, 1, 0, 0], g.ctm);
        // The same form in the same place and the same colour adds nothing.
        const same = [ref.n, ...ctm.map((n) => Math.round(n * 100)), g.mode, g.white].join(' ');
        if (out.drawn.has(same)) break;
        out.drawn.add(same);
        if (depth > 40) { out.unreadable += 1; break; }
        // A form is taken apart once, however often the pages draw it.
        if (!pdf.forms.has(ref.n)) {
          pdf.forms.set(ref.n, []);
          try { const inner = pdf.stream(form); if (!inner) throw new Error('packed some other way'); take(ctx, inner.length); pdf.forms.set(ref.n, [...steps(inner.toString('latin1'))]); } catch { out.unreadable += 1; }
        }
        const inner = pdf.forms.get(ref.n);
        take(ctx, 64 + inner.length * 4);
        pageText(pdf, inner, pdf.get(form.dict.get('Resources')) || resources, page, out, depth + 1, { ...g, ctm });
        break;
      }
      default:
    }
  }
}

const decodeInfo = (t) => (t instanceof Text ? (t.s.startsWith('\xfe\xff') ? Buffer.from(t.s.slice(2, t.s.length - (t.s.length % 2)), 'latin1').swap16().toString('utf16le') : winLetters(t.s)) : '');

function readPdf(buf, ctx = { room: roomFor(buf.length) }) {
  const pdf = new Pdf(buf, ctx);
  const out = { runs: [], links: [], unreadable: 0, launches: [], scripts: [], starts: false, notes: [], files: [], pages: 0, locked: false, here: [], drawn: new Set(), bands: new Map() };
  for (let i = pdf.raw.indexOf('trailer'); i !== -1; i = pdf.raw.indexOf('trailer', i + 7)) {
    const r = new Reader(pdf.raw.slice(i + 7, i + 5000));
    const d = r.value();
    if (d instanceof Map && d.has('Encrypt')) out.locked = true;
  }
  for (const n of pdf.objects.keys()) {
    try { readObject(pdf, pdf.object(n), out); } catch { out.unreadable += 1; }
  }
  // Without the password only the names of things can be read. A file that
  // says it is locked and opens all the same is not.
  out.locked = out.locked && !pdf.opened;
  out.unreadable += pdf.broken;
  return out;
}

function readObject(pdf, o, out) {
  if (!o.dict) return;
  const d = o.dict;
  if (pdf.nameOf(d.get('Type')) === 'XRef' && d.has('Encrypt')) out.locked = true;
  // An action can sit inside the object that uses it.
  for (const x of pdf.dicts(d)) {
    const does = pdf.nameOf(x.get('S'));
    if (does === 'Launch') out.launches.push(pdf.say(x));
    if (does === 'JavaScript') out.scripts.push(pdf.say(x.get('JS')));
    if (x.has('OpenAction') || x.has('AA')) out.starts = true;
    if (x.has('XFA')) out.unreadable += 1; // a form in another language, drawn by the viewer
    for (const k of ['Title', 'Subject', 'Keywords', 'Contents']) { const t = decodeInfo(pdf.get(x.get(k))); if (t.length > 3) out.notes.push(t); }
    const kept = pdf.get(x.get('EF'));
    if (kept instanceof Map) {
      const names = [x.get('UF'), x.get('F')].map((v) => decodeInfo(pdf.get(v))).filter(Boolean);
      const ref = kept.get('F') || kept.get('UF');
      out.files.push({ name: names[0] || 'part.bin', also: names.slice(1), bytes: () => { const b = pdf.stream(pdf.object(ref.n)); if (!b) throw new Error('packed some other way'); return b; } });
    }
  }
  // Viewers also show a page that does not say it is one.
  const inside = d.get('Contents');
  const isPage = pdf.nameOf(d.get('Type')) === 'Page' || (!d.has('Kids') && !d.has('Subtype') && !d.has('Type') && inside !== undefined && !(pdf.get(inside) instanceof Text));
  if (!isPage) return;
  out.pages += 1;
  out.here = [];
  out.drawn.clear();
  out.bands.clear();
  const page = out.pages;
  let resources = pdf.get(d.get('Resources'));
  for (let up = pdf.get(d.get('Parent')), i = 0; !resources && up instanceof Map && i < 32; i += 1) { resources = pdf.get(up.get('Resources')); up = pdf.get(up.get('Parent')); }
  const parts = Array.isArray(pdf.get(inside)) ? pdf.get(inside) : inside ? [inside] : [];
  const content = parts.map((p) => { try { return pdf.stream(pdf.object(p.n)).toString('latin1'); } catch { out.unreadable += 1; return ''; } }).join('\n');
  take(pdf.ctx, content.length);
  try { pageText(pdf, steps(content), resources, page, out); } catch { out.unreadable += 1; }
  const runs = out.here;
  for (const run of runs) out.runs.push(run);
  // The words that sit inside each link box are what the person sees.
  for (const note of pdf.list(d.get('Annots'))) {
    const act = note instanceof Map ? pdf.get(note.get('A')) : null;
    const href = act instanceof Map ? decodeInfo(pdf.get(act.get('URI'))) : '';
    const box = note instanceof Map ? pdf.list(note.get('Rect')) : [];
    if (!href || box.length !== 4) continue;
    const [x0, y0, x1, y1] = [Math.min(box[0], box[2]), Math.min(box[1], box[3]), Math.max(box[0], box[2]), Math.max(box[1], box[3])];
    take(pdf.ctx, runs.length / 40);
    out.links.push({ page, href, text: runs.filter((t) => !t.unseen && t.y >= y0 - 2 && t.y <= y1 && t.x >= x0 - 3 && t.x < x1).map((t) => t.text).join('').trim() });
  }
}

// The visible words, top to bottom, one line per height on the page.
function pdfLines(runs) {
  const rows = [];
  for (const t of [...runs].sort((a, b) => a.page - b.page || b.y - a.y)) {
    const row = rows[rows.length - 1];
    if (row && row.page === t.page && row.y - t.y < Math.max(2, t.size * 0.4)) row.runs.push(t); else rows.push({ page: t.page, y: t.y, runs: [t] });
  }
  return rows.map((row) => {
    row.runs.sort((a, b) => a.x - b.x);
    let end = null;
    return row.runs.map((t) => { const gap = end === null ? 0 : t.x - end; end = t.to; return (gap > t.size * 1.5 ? '\t' : gap > t.size * 0.12 ? ' ' : '') + t.text; }).join('');
  }).join('\n');
}

module.exports = { readPdf, pdfLines, roomFor, take, unpack };
