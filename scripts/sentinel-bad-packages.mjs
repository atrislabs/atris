#!/usr/bin/env node
// Makes lib/sentinel-bad-packages.bin: the packages that were reported as
// malware, for the guard to look at without going online.
//
//   node scripts/sentinel-bad-packages.mjs <folder>
//
// It takes the public export of osv.dev and keeps what it fetched in the
// folder, so a second run is quick. Some reports name only some versions. Then
// the package site is asked what is still there: when nothing else is left, the
// whole package counts as bad, and when other versions are, only those named do.
//
// The file starts with one line of JSON that says what it is. Behind it come
// 36 bits of a hash for each entry, "npm name" or "npm name@1.2.3", sorted: how
// many there are in each of 4,096 groups, two bytes each, then three bytes each.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { builtinModules, createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const { plainName } = require('../lib/sentinel-packages.js');
const { compareVersions } = require('../lib/sentinel-watch.js');

const OSV = 'https://osv-vulnerabilities.storage.googleapis.com';
const KINDS = ['npm', 'PyPI', 'RubyGems', 'crates.io', 'NuGet', 'Go', 'Packagist', 'Maven', 'VSCode'];

async function kept(dir, name, url) {
  const file = path.join(dir, name);
  if (!fs.existsSync(file)) {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`${url} answered ${r.status}`);
    fs.writeFileSync(file, Buffer.from(await r.arrayBuffer()));
  }
  return fs.readFileSync(file);
}

// The reports of malware in an export: those of OpenSSF, and those of GitHub
// about code that was planted in a healthy package. A zip of more than 65,535
// files says how many there are in a second place.
function* reports(zip) {
  let end = zip.lastIndexOf('PK\x05\x06', undefined, 'latin1');
  let [count, at] = [zip.readUInt16LE(end + 10), zip.readUInt32LE(end + 16)];
  if (count === 0xffff || at === 0xffffffff) { end = Number(zip.readBigUInt64LE(end - 12)); [count, at] = [Number(zip.readBigUInt64LE(end + 32)), Number(zip.readBigUInt64LE(end + 48))]; }
  for (; count; count -= 1) {
    const [size, name, more, note, from] = [zip.readUInt32LE(at + 20), zip.readUInt16LE(at + 28), zip.readUInt16LE(at + 30), zip.readUInt16LE(at + 32), zip.readUInt32LE(at + 42)];
    const id = zip.toString('latin1', at + 46, at + 50);
    if (id === 'MAL-' || id === 'GHSA') {
      const start = from + 30 + zip.readUInt16LE(from + 26) + zip.readUInt16LE(from + 28);
      const packed = zip.subarray(start, start + size);
      const text = (zip.readUInt16LE(at + 10) ? zlib.inflateRawSync(packed) : packed).toString('utf8');
      if (id === 'MAL-' || text.includes('"CWE-506"')) yield JSON.parse(text);
    }
    at += 46 + name + more + note;
  }
}

// The versions of a package that can be had today, null when nobody can say.
const sites = {
  npm: async (name) => Object.keys((await json(`https://registry.npmjs.org/${name.replace('/', '%2f')}`, 'application/vnd.npm.install-v1+json')).versions || {}).filter((v) => !v.includes('-security')),
  PyPI: async (name) => (await json(`https://pypi.org/simple/${name}/`, 'application/vnd.pypi.simple.v1+json')).versions || [],
  NuGet: async (name) => (await json(`https://api.nuget.org/v3-flatcontainer/${name.toLowerCase()}/index.json`)).versions || [],
  'crates.io': async (name) => ((await json(`https://crates.io/api/v1/crates/${name}/versions`)).versions || []).filter((v) => !v.yanked).map((v) => v.num),
};
async function json(url, accept = 'application/json') {
  for (let turn = 1; ; turn += 1) {
    const r = await fetch(url, { headers: { accept, 'user-agent': 'atris-sentinel-list' } }).catch(() => null);
    if (r && r.ok) return r.json();
    if (r) await r.arrayBuffer().catch(() => {});
    if (r && (r.status === 404 || r.status === 410)) return {};
    if (turn === 5) throw new Error(`${url} gives no answer`);
    await new Promise((done) => setTimeout(done, 1000 * turn ** 2));
  }
}
function gems(text) {
  const all = new Map();
  for (const line of text.split('\n')) {
    const [name, versions = ''] = line.split(' ');
    const has = all.get(name) || all.set(name, new Set()).get(name);
    for (const v of versions.split(',')) { const plain = v.replace(/^-/, '').split('-')[0]; if (v.startsWith('-')) has.delete(plain); else if (plain) has.add(plain); }
  }
  return all;
}

async function main(dir) {
  if (!dir) throw new Error('name a folder for what is fetched');
  fs.mkdirSync(dir, { recursive: true });
  const whole = new Set();
  const some = new Map();
  for (const kind of KINDS) {
    for (const report of reports(await kept(dir, `${kind}.zip`, `${OSV}/${kind}/all.zip`))) {
      if (report.withdrawn) continue;
      for (const { package: p, ranges = [], versions = [] } of report.affected || []) {
        // npm holds the names of what node has built in, fs and http.
        if (!p || !p.name || (kind === 'npm' && builtinModules.includes(p.name))) continue;
        const key = `${kind} ${plainName(kind, p.name)}`;
        const events = ranges.map((r) => r.events || []);
        const ends = events.flat().some((e) => e.fixed || e.last_affected);
        if (events.some((e) => e.length === 1 && e[0].introduced === '0') && !(ends && versions.length)) whole.add(key);
        else { const s = some.get(key) || some.set(key, { versions: new Set(), ranges: [] }).get(key); versions.forEach((v) => s.versions.add(v)); s.ranges.push(...events); }
      }
    }
  }
  const store = path.join(dir, 'live.json');
  const live = fs.existsSync(store) ? JSON.parse(fs.readFileSync(store, 'utf8')) : {};
  const gem = gems((await kept(dir, 'gems.txt', 'https://rubygems.org/versions')).toString('utf8'));
  const queue = [...some.keys()].filter((key) => !whole.has(key) && !(key in live) && sites[key.split(' ')[0]]);
  console.log(`${whole.size} whole packages, ${some.size} with some bad versions, ${queue.length} to ask about`);
  await Promise.all(Array.from({ length: 24 }, async () => {
    while (queue.length) { const key = queue.pop(); const [kind, name] = key.split(' '); live[key] = await sites[kind](name); if (queue.length % 2000 === 0) console.log(`${queue.length} left`); }
  })).finally(() => fs.writeFileSync(store, JSON.stringify(live)));

  const known = require('../lib/sentinel-known-names.json').names;
  const popular = new Set(Object.entries(known).flatMap(([kind, names]) => names.split(' ').map((n) => `${kind} ${plainName(kind, n)}`)));
  const list = new Set([...whole].filter((key) => !popular.has(key)));
  console.log(`left out, everybody uses them: ${[...whole].filter((key) => popular.has(key)).join(', ') || 'none'}`);
  for (const [key, { versions, ranges }] of some) {
    if (whole.has(key)) continue;
    const [kind, name] = key.split(' ');
    const there = kind === 'RubyGems' ? [...(gem.get(name) || [])] : live[key] || null;
    const within = (v) => ranges.some((r) => { const from = r.find((e) => e.introduced); const to = r.find((e) => e.fixed || e.last_affected); return from && compareVersions(v, from.introduced) >= 0 && (!to || (to.fixed ? compareVersions(v, to.fixed) < 0 : compareVersions(v, to.last_affected) <= 0)); });
    const bad = new Set([...versions, ...(there || []).filter(within), ...ranges.flat().map((e) => e.introduced || e.last_affected).filter((v) => v && v !== '0')]);
    if (there && !popular.has(key) && !there.some((v) => !bad.has(v))) list.add(key);
    else for (const v of bad) list.add(`${key}@${v}`);
  }

  const groups = Array.from({ length: 4096 }, () => new Set());
  for (const key of list) { const n = crypto.createHash('sha256').update(key).digest().readUIntBE(0, 5); groups[Math.floor(n / 2 ** 28)].add(Math.floor(n / 16) % 2 ** 24); }
  const falsely = [...popular].filter((key) => { const n = crypto.createHash('sha256').update(key).digest().readUIntBE(0, 5); return groups[Math.floor(n / 2 ** 28)].has(Math.floor(n / 16) % 2 ** 24); });
  if (falsely.length) throw new Error(`these have the fingerprint of a bad one: ${falsely.join(', ')}`);
  const counts = Buffer.alloc(4096 * 2);
  groups.forEach((g, k) => counts.writeUInt16LE(g.size, k * 2));
  const body = Buffer.concat(groups.flatMap((g) => [...g].sort((a, b) => a - b).map((n) => { const b = Buffer.alloc(3); b.writeUIntBE(n, 0, 3); return b; })));
  const total = body.length / 3;
  const about = { about: 'Fingerprints of packages that were reported as malware, for the guard of Atris Sentinel. scripts/sentinel-bad-packages.mjs makes this file.', date: new Date().toISOString().slice(0, 10), entries: total, from: 'OpenSSF Malicious Packages, https://github.com/ossf/malicious-packages, Apache License 2.0, and the GitHub Advisory Database, https://github.com/github/advisory-database, CC BY 4.0, both by way of the public export of https://osv.dev' };
  fs.writeFileSync(path.join(root, 'lib', 'sentinel-bad-packages.bin'), Buffer.concat([Buffer.from(`${JSON.stringify(about)}\n`), counts, body]));
  console.log(`${total} entries, ${Math.round((body.length + counts.length) / 1000)} KB`);
}

main(process.argv[2]).catch((e) => { console.error(e.message); process.exit(1); });
