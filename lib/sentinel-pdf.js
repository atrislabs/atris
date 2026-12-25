'use strict';

// Reads the words and links out of a PDF for Sentinel's folder check. Node
// built-ins only. It follows the parts of the PDF format that place text on
// a page: objects, packed objects, fonts with a letter table, text position,
// color and size, and link boxes. It draws nothing and runs nothing.
//
// readPdf(buf) returns null when the file is locked, else
//   { pages, runs: [{ page, x, to, y, text, size, unseen }], links, notes,
//     files, launches, scripts, starts, unreadable }
// unseen is true for text a person would not see: invisible mode, white, or
// under two points tall. unreadable counts words in fonts with no letter table.

const zlib = require('zlib');

// A small stream can unpack to gigabytes on purpose. Stop there instead.
const UNPACK_MAX = 256 * 1024 * 1024;

const SPACE = /[\0\t\n\f\r ]/;
const DELIM = /[()<>[\]{}/%]/;

class Name { constructor(n) { this.name = n; } }
class Ref { constructor(n) { this.n = n; } }
class Op { constructor(op) { this.op = op; } }
class Text { constructor(s) { this.s = s; } } // one character per byte

// Reads PDF values from a string that holds one character per byte.
class Reader {
  constructor(s, at = 0) { this.s = s; this.at = at; }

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
        if (k === undefined || (k instanceof Op && k.op === '>>')) return out;
        const v = this.value();
        if (v instanceof Op && v.op === '>>') return out;
        if (k instanceof Name) out.set(k.name, v);
      }
    }
    if (c === '<') {
      const end = s.indexOf('>', this.at);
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
    this.at = i + 1;
    return new Text(out);
  }
}

function ascii85(s) {
  const out = [];
  let group = [];
  for (const c of s.replace(/\s|<~/g, '').split('~')[0]) {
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
  constructor(buf) {
    this.buf = buf;
    this.raw = buf.toString('latin1');
    this.objects = new Map();
    // Later copies of an object replace earlier ones, as in the format.
    for (const m of this.raw.matchAll(/(?:^|[\s>])(\d{1,9})\s+\d{1,5}\s+obj\b/g)) this.objects.set(Number(m[1]), { at: m.index + m[0].length });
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
    const r = new Reader(slot.text || this.raw, slot.at);
    slot.value = r.value();
    slot.dict = slot.value instanceof Map ? slot.value : null;
    if (slot.dict && !slot.text) {
      r.skip();
      if (this.raw.startsWith('stream', r.at)) slot.from = r.at + 6 + (this.raw[r.at + 6] === '\r' ? 1 : 0) + (this.raw.startsWith('\n', r.at + 6 + (this.raw[r.at + 6] === '\r' ? 1 : 0)) ? 1 : 0);
    }
    return slot;
  }

  get(v) {
    for (let i = 0; v instanceof Ref && i < 32; i += 1) { const o = this.object(v.n); v = o ? o.value : undefined; }
    return v;
  }

  // The unpacked bytes of a stream, or null for a packing it does not know.
  stream(slot) {
    if (!slot || !slot.from) return null;
    const len = this.get(slot.dict.get('Length'));
    let end = Number.isInteger(len) ? slot.from + len : -1;
    if (end === -1 || !/^\s*endstream/.test(this.raw.slice(end, end + 16))) end = this.raw.indexOf('endstream', slot.from);
    let data = this.buf.subarray(slot.from, end === -1 ? undefined : end);
    const list = [].concat(this.get(slot.dict.get('Filter')) || []).map((f) => this.nameOf(f));
    const how = [].concat(this.get(slot.dict.get('DecodeParms')) || []).map((p) => this.get(p));
    for (let i = 0; i < list.length; i += 1) {
      if (/^(?:FlateDecode|Fl)$/.test(list[i])) {
        // Sync flush keeps what a cut-short stream still holds.
        data = zlib.inflateSync(data, { maxOutputLength: UNPACK_MAX, finishFlush: zlib.constants.Z_SYNC_FLUSH });
        if (how[i] instanceof Map) data = this.unpredict(data, how[i]);
      } else if (/^(?:ASCII85Decode|A85)$/.test(list[i])) data = ascii85(data.toString('latin1'));
      else if (/^(?:ASCIIHexDecode|AHx)$/.test(list[i])) data = Buffer.from(data.toString('latin1').replace(/[^0-9a-f]/gi, ''), 'hex');
      else return null;
    }
    return data;
  }

  // PNG row prediction, used on packed objects.
  unpredict(data, parms) {
    if (!(this.get(parms.get('Predictor')) >= 10)) return data;
    const bpp = Math.max(1, Math.ceil(((this.get(parms.get('Colors')) || 1) * (this.get(parms.get('BitsPerComponent')) || 8)) / 8));
    const row = Math.ceil(((this.get(parms.get('Columns')) || 1) * (this.get(parms.get('Colors')) || 1) * (this.get(parms.get('BitsPerComponent')) || 8)) / 8);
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
    try { text = this.stream(slot).toString('latin1'); } catch { return; }
    const r = new Reader(text);
    const first = this.get(slot.dict.get('First')) || 0;
    for (let i = this.get(slot.dict.get('N')) || 0; i > 0; i -= 1) {
      const n = r.next();
      const at = r.next();
      if (!Number.isInteger(n) || !Number.isInteger(at)) return;
      if (!this.objects.has(n)) this.objects.set(n, { text, at: first + at });
    }
  }
}

// A font's own table from character codes to letters.
function letterTable(text) {
  const map = new Map();
  let width = 0;
  const words = (h) => { let s = ''; for (let i = 0; i + 4 <= h.length; i += 4) s += String.fromCharCode(parseInt(h.slice(i, i + 4), 16)); return s; };
  for (const [, block] of text.matchAll(/begincodespacerange([\s\S]*?)endcodespacerange/g)) for (const m of block.matchAll(/<([0-9a-f]+)>\s*<[0-9a-f]+>/gi)) width = Math.max(width, m[1].length / 2);
  for (const [, block] of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) for (const m of block.matchAll(/<([0-9a-f]+)>\s*<([0-9a-f]*)>/gi)) map.set(parseInt(m[1], 16), words(m[2]));
  for (const [, block] of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const m of block.matchAll(/<([0-9a-f]+)>\s*<([0-9a-f]+)>\s*(?:<([0-9a-f]+)>|\[([^\]]*)\])/gi)) {
      const from = parseInt(m[1], 16);
      const to = Math.min(parseInt(m[2], 16), from + 65535);
      const list = m[4] ? [...m[4].matchAll(/<([0-9a-f]+)>/gi)].map((x) => words(x[1])) : null;
      const base = m[3] ? words(m[3]) : '';
      for (let c = from; c <= to; c += 1) map.set(c, list ? list[c - from] || '' : base.slice(0, -1) + String.fromCharCode(base.charCodeAt(base.length - 1) + c - from));
    }
  }
  return { map, width: width || 1 };
}

const WIN = '\u20ac\u0081\u201a\u0192\u201e\u2026\u2020\u2021\u02c6\u2030\u0160\u2039\u0152\u008d\u017d\u008f\u0090\u2018\u2019\u201c\u201d\u2022\u2013\u2014\u02dc\u2122\u0161\u203a\u0153\u009d\u017e\u0178';
const winLetters = (s) => s.replace(/[\x80-\x9f]/g, (c) => WIN[c.charCodeAt(0) - 128]);

// How wide each character code of a font is, in thousandths of its size.
function widthTable(pdf, font, two) {
  const out = new Map();
  let rest = 500; // the built-in fonts carry no table; half their size is close
  const nums = (v) => (pdf.get(v) || []).map((x) => pdf.get(x));
  if (two) {
    const inner = pdf.get((pdf.get(font.get('DescendantFonts')) || [])[0]);
    if (!(inner instanceof Map)) return { out, rest };
    rest = inner.has('DW') ? pdf.get(inner.get('DW')) : 1000;
    const w = nums(inner.get('W'));
    for (let i = 0; i < w.length;) {
      if (Array.isArray(w[i + 1])) { w[i + 1].forEach((x, k) => out.set(w[i] + k, pdf.get(x))); i += 2; } else { for (let c = w[i]; c <= Math.min(w[i + 1], w[i] + 65535); c += 1) out.set(c, w[i + 2]); i += 3; }
    }
  } else nums(font.get('Widths')).forEach((x, i) => out.set((pdf.get(font.get('FirstChar')) || 0) + i, x));
  return { out, rest };
}

// Turns shown bytes into letters and their width. null: no letter table.
function fontReader(pdf, font) {
  if (!(font instanceof Map)) return (s) => ({ text: winLetters(s), wide: s.length * 500, count: s.length });
  const ref = font.get('ToUnicode');
  let table = null;
  if (ref instanceof Ref) { try { table = letterTable(pdf.stream(pdf.object(ref.n)).toString('latin1')); } catch {} }
  const two = pdf.nameOf(font.get('Subtype')) === 'Type0';
  const known = table && table.map.size;
  if (two && !known) return null;
  const step = two ? 2 : 1;
  const widths = widthTable(pdf, font, two);
  return (s) => {
    let text = '';
    let wide = 0;
    let count = 0;
    for (let i = 0; i + step <= s.length; i += step) {
      const c = two ? s.charCodeAt(i) * 256 + s.charCodeAt(i + 1) : s.charCodeAt(i);
      text += known && table.map.has(c) ? table.map.get(c) : two ? '' : winLetters(s[i]);
      const w = widths.out.get(c);
      wide += typeof w === 'number' ? w : widths.rest;
      count += 1;
    }
    return { text, wide, count };
  };
}

const times = (a, b) => [a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3], a[2] * b[0] + a[3] * b[2], a[2] * b[1] + a[3] * b[3], a[4] * b[0] + a[5] * b[2] + b[4], a[4] * b[1] + a[5] * b[3] + b[5]];

// Walk one page's drawing commands and collect the text they place.
function pageText(pdf, content, resources, page, out, depth = 0, start = [1, 0, 0, 1, 0, 0]) {
  const fonts = pdf.get(resources instanceof Map ? resources.get('Font') : null);
  const forms = pdf.get(resources instanceof Map ? resources.get('XObject') : null);
  const readers = new Map();
  let g = { ctm: start, font: fontReader(pdf, null), size: 0, mode: 0, white: false, gap: 0 };
  const saved = [];
  let tm = [1, 0, 0, 1, 0, 0];
  let line = tm;
  let lead = 0;
  let args = [];
  const r = new Reader(content);
  const near = (v, n) => typeof v === 'number' && v >= n;
  let boxes = [];
  // A filled box hides whatever was drawn under it before.
  const cover = () => {
    for (const [x0, y0, x1, y1] of boxes) for (const t of out.runs) if (t.page === page && t.x >= x0 - 1 && t.to <= x1 + 1 && t.y >= y0 - 1 && t.y <= y1) t.unseen = true;
    boxes = [];
  };
  const show = (parts) => {
    if (!g.font) { out.unreadable += 1; return; }
    const m = times(tm, g.ctm);
    const size = Math.abs(g.size * Math.hypot(m[2], m[3]));
    let text = '';
    const move = (x) => { tm = times([1, 0, 0, 1, x, 0], tm); };
    for (const p of parts) {
      if (p instanceof Text) { const t = g.font(p.s); text += t.text; move((t.wide / 1000) * g.size + t.count * g.gap); } else if (typeof p === 'number') { if (p < -200) text += ' '; move((-p / 1000) * g.size); }
    }
    if (text.trim()) out.runs.push({ page, x: m[4], y: m[5], to: times(tm, g.ctm)[4], size, text, unseen: g.mode === 3 || g.mode === 7 || g.white || size < 2 });
  };
  const newLine = (x, y) => { line = times([1, 0, 0, 1, x, y], line); tm = line; };
  for (let v = r.next(); v !== undefined; v = r.next()) {
    if (!(v instanceof Op)) { args.push(v); continue; }
    const a = args;
    args = [];
    switch (v.op) {
      case 'q': saved.push({ ...g }); break;
      case 'Q': if (saved.length) g = saved.pop(); break;
      case 'cm': if (a.length === 6) g.ctm = times(a, g.ctm); break;
      case 'BT': tm = [1, 0, 0, 1, 0, 0]; line = tm; break;
      case 'Tf': {
        const n = a[0] instanceof Name ? a[0].name : '';
        if (!readers.has(n)) readers.set(n, fontReader(pdf, pdf.get(fonts instanceof Map ? fonts.get(n) : null)));
        g.font = readers.get(n);
        g.size = Number(a[1]) || 0;
        break;
      }
      case 'Tr': g.mode = a[0]; break;
      case 'TL': lead = a[0] || 0; break;
      case 'Tc': g.gap = a[0] || 0; break;
      case 'Td': newLine(a[0] || 0, a[1] || 0); break;
      case 'TD': lead = -a[1] || 0; newLine(a[0] || 0, a[1] || 0); break;
      case 'Tm': if (a.length === 6) { line = a; tm = a; } break;
      case 'T*': newLine(0, -lead); break;
      case 'Tj': show(a); break;
      case 'TJ': show(a[0] || []); break;
      case "'": newLine(0, -lead); show(a); break;
      case '"': newLine(0, -lead); show(a.slice(2)); break;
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
        if (!form || !form.dict || pdf.nameOf(form.dict.get('Subtype')) !== 'Form' || depth > 8) break;
        const inner = (() => { try { return pdf.stream(form); } catch { return null; } })();
        if (inner) pageText(pdf, inner.toString('latin1'), pdf.get(form.dict.get('Resources')) || resources, page, out, depth + 1, times(pdf.get(form.dict.get('Matrix')) || [1, 0, 0, 1, 0, 0], g.ctm));
        break;
      }
      // A picture written into the page: skip its bytes.
      case 'ID': { const end = /[\s]EI(?=[\s]|$)/g; end.lastIndex = r.at; const m = end.exec(content); r.at = m ? m.index + 3 : content.length; break; }
      default:
    }
  }
}

const decodeInfo = (t) => (t instanceof Text ? (t.s.startsWith('\xfe\xff') ? Buffer.from(t.s.slice(2, t.s.length - (t.s.length % 2)), 'latin1').swap16().toString('utf16le') : winLetters(t.s)) : '');

function readPdf(buf) {
  const pdf = new Pdf(buf);
  if (/\/Encrypt\s+\d+\s+\d+\s+R/.test(pdf.raw) || [...pdf.objects.keys()].some((n) => { const o = pdf.object(n); return o.dict && pdf.nameOf(o.dict.get('Type')) === 'XRef' && o.dict.has('Encrypt'); })) return null;
  const out = { runs: [], links: [], unreadable: 0, launches: false, scripts: false, starts: false, notes: [], files: [], pages: 0 };
  for (const n of pdf.objects.keys()) {
    const o = pdf.object(n);
    if (!o.dict) continue;
    const d = o.dict;
    if (pdf.nameOf(d.get('S')) === 'Launch') out.launches = true;
    if (pdf.nameOf(d.get('S')) === 'JavaScript') out.scripts = true;
    if (d.has('OpenAction') || d.has('AA')) out.starts = true;
    // An action can sit inside the object that uses it.
    for (const v of [d.get('OpenAction'), d.get('A')]) { const x = pdf.get(v); if (x instanceof Map) { if (pdf.nameOf(x.get('S')) === 'Launch') out.launches = true; if (pdf.nameOf(x.get('S')) === 'JavaScript') out.scripts = true; } }
    for (const k of ['Title', 'Subject', 'Keywords', 'Contents']) { const t = decodeInfo(pdf.get(d.get(k))); if (t && t.length > 3) out.notes.push(t); }
    if (d.has('EF')) out.files.push(decodeInfo(pdf.get(d.get('UF') || d.get('F'))));
    if (pdf.nameOf(d.get('Type')) !== 'Page') continue;
    out.pages += 1;
    const page = out.pages;
    const parts = [].concat(pdf.get(d.get('Contents')) || []).length ? [].concat(Array.isArray(pdf.get(d.get('Contents'))) ? pdf.get(d.get('Contents')) : [d.get('Contents')]) : [];
    let resources = pdf.get(d.get('Resources'));
    for (let up = pdf.get(d.get('Parent')), i = 0; !resources && up instanceof Map && i < 32; i += 1) { resources = pdf.get(up.get('Resources')); up = pdf.get(up.get('Parent')); }
    const content = parts.map((p) => { try { return pdf.stream(pdf.object(p.n)).toString('latin1'); } catch { out.unreadable += 1; return ''; } }).join('\n');
    pageText(pdf, content, resources, page, out);
    for (const a of [].concat(pdf.get(d.get('Annots')) || [])) {
      const note = pdf.get(a);
      const act = note instanceof Map ? pdf.get(note.get('A')) : null;
      const href = act instanceof Map ? decodeInfo(pdf.get(act.get('URI'))) : '';
      const box = note instanceof Map ? (pdf.get(note.get('Rect')) || []).map((v) => pdf.get(v)) : [];
      if (href && box.length === 4) out.links.push({ page, href, box: [Math.min(box[0], box[2]), Math.min(box[1], box[3]), Math.max(box[0], box[2]), Math.max(box[1], box[3])] });
    }
  }
  // The words that sit inside each link box are what the person sees.
  for (const l of out.links) l.text = out.runs.filter((t) => t.page === l.page && !t.unseen && t.y >= l.box[1] - 2 && t.y <= l.box[3] && t.x >= l.box[0] - 3 && t.x < l.box[2]).map((t) => t.text).join('').trim();
  return out;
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

module.exports = { readPdf, pdfLines, UNPACK_MAX };
