'use strict';

// The outside packages that a command or a file brings in, and what is known
// about them without going online:
//
//   fromCommand   what a command names, { eco, name, version } or { url }
//   fromFile      what a list of parts or the settings of an agent name
//   lists         the lists of a project that a command installs from
//   known         everybody uses it, or something else by the same maker
//   reported      it, or this version of it, was reported as malware
//   meant         the name everybody uses that it is one letter away from
//   ownPlace      the settings here take it from a place of your own
//
// The kinds of place are named as osv.dev names them. Accepted limits: the list
// of malware is as old as this copy, and a new one is not on it.
//
// It is copied beside the guard, so it stands alone: Node built-ins only.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// One name for a package, however it is written.
const plainName = (eco, name) => (eco === 'PyPI' ? name.toLowerCase().replace(/[-_.]+/g, '-') : eco === 'crates.io' ? name.replace(/_/g, '-') : /^(?:NuGet|Packagist|VSCode)$/.test(eco) ? name.toLowerCase() : name);
// Only a version that is named to the last digit: ^1.2.0 can become any later one.
const exact = (v) => (/^[=v\s]*(\d[\w.+!-]*)$/.exec(v || '') || [])[1];

// A word that stands for a package: a name, a name with a version, or the
// place where its code lies.
function part(eco, word, version) {
  const x = String(word).trim().replace(/^@?[^@\s]+@npm:/, '');
  if (/^(?:\.{0,2}\/|~|file:|link:|workspace:)/.test(x) || x === '.' || /[$`*]/.test(x)) return [];
  const at = /^(?:git\+)?([a-z][\w+.-]*:\/\/\S+)|^(?:github:)?([\w.-]+\/[\w.-]+)(?:#.*)?$/.exec(x.replace(/^[\w.-]+ ?@ ?(?=git\+|https?:)/, ''));
  if (at && (at[1] || eco === 'npm')) return [{ url: at[1] || `https://github.com/${at[2]}` }];
  const [, name, rest = ''] = /^(@?[^\s@[\]<>=~!:;,"'(){}|&]+)(.*)$/s.exec(x) || [];
  if (!name) return [];
  return [{ eco, name: eco === 'PyPI' ? plainName(eco, name) : name, version: exact(version || rest.replace(/^\[[^\]]*\]/, '').replace(/^\s*(?:===?|[@:=\s])\s*/, '')) }];
}

// ---------------------------------------------------------------- commands

const RUN_ONCE = { __proto__: null, npx: 'npm', bunx: 'npm', uvx: 'PyPI', pipx: 'PyPI' };
// Programs that fetch what an address leads to and run it or keep it, with the
// words that say so. Of the last ones a bare owner/name is a place at GitHub.
const BRINGS = [
  [/^(?:kubectl|oc)$/, /^(?:apply|create|replace|kustomize)$/],
  [/^(?:docker|podman|nerdctl|docker-compose|podman-compose)$/, /^(?:build|buildx|bake|compose|stack|up|import|load)$/],
  [/^helm$/, /^(?:install|upgrade|template|pull|plugin)$/],
  [/^(?:terraform|tofu|terragrunt)$/, /^(?:init|get)$/],
  [/^nix$/, /^(?:run|shell|develop|profile|build)$/],
  [/^(?:asdf|mise)$/, /^plugins?$/],
  [/^(?:rails|dotnet|django-admin)$/, /^(?:new|startproject)$/],
  [/^(?:cookiecutter|copier|ansible-pull|nix-shell|nix-env|pre-commit|flatpak|vagrant)$/, /./],
  [/^gh$/, /^(?:extensions?|skills?)$/, true],
  [/^cargo$/, /^generate$/, true],
  [/^(?:skills|add-skill|openskills|degit|tiged|giget|fisher)$/, /./, true],
];
const TEMPLATE = /^(?:-e|--example|--template|--from)$/;
function placeIn(word, bare) {
  const x = word.replace(/^--?(?:f|file|filename|k|kustomize|from-module|template|example|git|url|repo|source)=/, '').replace(/^git\+/, '').replace(/^git::/, '').replace(/^(?:github|gh):(?=[\w-])/, 'https://github.com/').replace(/^(?=(?:github|gitlab)\.com\/|bitbucket\.org\/)/, 'https://');
  return /^(?:https?|oci|git|ssh):\/\/|^git@/.test(x) ? x : bare && /^[\w-][\w.-]*\/[\w.-]+(?:#[\w./-]+)?$/.test(x) ? `https://github.com/${x}` : '';
}
const placesIn = (words, bare) => words.map((x) => placeIn(x, bare)).filter(Boolean).map((url) => ({ url }));
// Channels of conda that the makers of well known programs keep.
const CHANNELS = new Set('defaults main r msys2 conda-forge bioconda anaconda pytorch pytorch-nightly nvidia intel microsoft huggingface rapidsai dask numba plotly esri gurobi pyg dglteam xformers fastai ibmdecisionoptimization'.split(' '));
const TAKES_VALUE = /^(?:-r|-c|-t|-e|-i|-f|--requirement|--constraint|--target|--editable|--find-links|--prefix|--registry|--cache|--tag|--features|--version|--vers|--rev|--branch|--group|--python|-F|-C|--dir|--cwd|--filter|-w|--workspace|--framework|--source|--platform)$/;
const VERSION = /^(?:-v|--version|--vers|-Version)$/;
// overrides.x=1.0, or with --json dependencies={"x":"1.0"}.
function fromSetting(line) {
  const [, name = '', given = ''] = /^(?:pnpm\.)?(?:\w*[dD]ependencies|overrides|resolutions)(?:[.[]["']?(@?[^\s"'\]=]+)["']?\]?)?=([^]+)$/.exec(line) || [];
  let value = given;
  try { value = JSON.parse(given); } catch {}
  const all = (of, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.entries(v).flatMap(([k, x]) => all(k === '.' ? of : k, x)) : of ? part('npm', /^(?:github:|git|https?:)/.test(v) || /^[\w-][\w.-]*\/[\w.-]+(?:#.*)?$/.test(v) ? String(v) : `${of}@${v}`) : []);
  return all(name, value);
}
const EDITORS = /^(?:code(?:-insiders)?|cursor|codium|vscodium|windsurf|positron)$/;
function fromCommand({ name, args, words = [] }) {
  const all = args.map(String);
  const dashV = /^(?:gem|dotnet|nuget|Install-Package)$/.test(name);
  const list = (from) => from.filter((x, k) => !x.startsWith('-') && !TAKES_VALUE.test(from[k - 1] || '') && !(dashV && VERSION.test(from[k - 1] || '')));
  const version = (all.find((x) => /^--?(?:version|vers)=/i.test(x)) || '').replace(/^[^=]*=/, '') || all[all.findIndex((x) => VERSION.test(x)) + 1 || Infinity];
  const parts = (eco, from, v) => from.flatMap((x) => part(eco, x, v));
  const a = list(all);
  const [sub = ''] = a;
  const once = words.findIndex((w) => RUN_ONCE[path.basename(w)]);
  if (once >= 0) {
    const rest = words.slice(once + 1);
    const given = rest.flatMap((x, k) => (/^(?:-p|--package|--from|--with|--spec)$/.test(x) ? [rest[k + 1] || ''] : /^--(?:package|from|with|spec)=/.test(x) ? [x.replace(/^[^=]*=/, '')] : []));
    const [one = '', two = ''] = list(rest);
    // "shadcn add https://...", "skills add owner/name", "create-x -e https://...".
    const started = one.replace(/(?!^)@.*$/, '');
    const adds = rest.slice(rest.indexOf(one) + 1).filter((x, k, all_) => TEMPLATE.test(all_[k - 1] || '') || (/^(?:add|install|init|clone)$/.test(two) && k > 0) || BRINGS.at(-1)[0].test(started) || /^--(?:template|example)=/.test(x));
    return [...parts(RUN_ONCE[path.basename(words[once])], (given.length ? given : [/^(?:run|install|inject)$/.test(one) && path.basename(words[once]) === 'pipx' ? two : one]).filter(Boolean)), ...placesIn(adds, BRINGS.at(-1)[0].test(started))];
  }
  const dlx = words.findIndex((w, k) => (/^(?:dlx|x|exec)$/.test(w) && /(?:^|\/)(?:pnpm|yarn|bun|npm)$/.test(words[k - 1] || '')) || (w === 'run' && words[k - 1] === 'tool' && words[k - 2] === 'uv'));
  if (dlx >= 0) return parts(words[dlx] === 'run' ? 'PyPI' : 'npm', list(words.slice(dlx + 1)).slice(0, 1));
  const index = all.flatMap((x, k) => (/^(?:-i|--index-url|--extra-index-url|--registry|--find-links|--index|--git|-r|--requirement|-c|--constraint)$/.test(x) ? [all[k + 1] || ''] : /^--(?:index-url|extra-index-url|registry|find-links|index|git|requirement|constraint)=/.test(x) ? [x.replace(/^[^=]*=/, '')] : [])).filter((x) => x.includes('://')).map((url) => ({ list: true, url }));
  if (/^(?:npm|pnpm|yarn|bun)$/.test(name)) {
    if (/^(?:i|in|install|add|isntall)$/.test(sub)) return [...index, ...parts('npm', a.slice(1))];
    // npm pkg set dependencies.x=npm:y@1 writes it into package.json.
    if (sub === 'pkg' && a[1] === 'set') return a.slice(2).flatMap(fromSetting);
    if (/^(?:create|init)$/.test(sub) && a[1]) return part('npm', a[1]).map((x) => (x.name ? { ...x, also: [x.name], name: x.name.startsWith('@') ? x.name.replace('/', '/create-') : `create-${x.name}` } : x));
    return index;
  }
  const py = /^pip[\d.]*$/.test(name) ? a : /^python[\d.]*$/.test(name) && all[0] === '-m' && all[1] === 'pip' ? list(all.slice(2)) : name === 'uv' && /^(?:pip|tool)$/.test(sub) ? a.slice(1) : /^(?:uv|poetry|pdm|pipenv)$/.test(name) && /^(?:add|install)$/.test(sub) ? ['install', ...a.slice(1)] : null;
  if (py) return /^(?:install|download)$/.test(py[0]) ? [...index, ...parts('PyPI', py.slice(1))] : [];
  if (name === 'cargo' && /^(?:add|install)$/.test(sub)) return index.length ? index : parts('crates.io', a.slice(1), version);
  if ((name === 'gem' && sub === 'install') || (name === 'bundle' && sub === 'add')) return parts('RubyGems', a.slice(1), version);
  if (name === 'composer' && /^(?:require|global)$/.test(sub)) return parts('Packagist', a.slice(1).filter((x) => x.includes('/')));
  if (name === 'go' && /^(?:get|install|run)$/.test(sub)) return a.slice(1).filter((x) => /^[\w-]+\.[\w.-]+\//.test(x)).map((x) => ({ eco: 'Go', name: x.replace(/@.*$/, ''), version: exact(x.split('@')[1]), url: `https://${x.replace(/@.*$/, '')}` }));
  if (name === 'dotnet' && a.includes('package')) return parts('NuGet', a.slice(a.indexOf('package') + 1).filter((x) => x !== 'add').slice(0, 1), version);
  if ((name === 'dotnet' && sub === 'tool' && /^(?:install|update)$/.test(a[1] || '')) || (name === 'nuget' && sub === 'install')) return parts('NuGet', a.slice(name === 'nuget' ? 1 : 2), version);
  if (name === 'Install-Package') return parts('NuGet', a, version);
  if (/^mvnw?$/.test(name)) return all.flatMap((x) => { const [, group, id, v] = /^-Dartifact=([^:]+):([^:]+)(?::([^:]+))?/.exec(x) || []; return id ? [{ eco: 'Maven', name: `${group}:${id}`, version: exact(v) }] : []; });
  // Formulas of Homebrew itself are looked at by people. A tap is not.
  if (name === 'brew' && /^(?:tap|install)$/.test(sub)) return (sub === 'tap' && a[2] ? [a[2]] : a.slice(1)).filter((x) => x.includes('/')).map((x) => ({ url: /:\/\//.test(x) ? x : `https://github.com/${x.split('/').slice(0, 2).join('/')}` }));
  if (/^(?:deno|bun)$/.test(name) && /^(?:run|install|serve|x)$/.test(sub)) return placesIn(a.slice(1, 2), false);
  if (/^(?:conda|mamba|micromamba)$/.test(name)) return all.flatMap((x, k) => (/^(?:-c|--channel)$/.test(x) ? [all[k + 1] || ''] : x.startsWith('--channel=') ? [x.slice(10)] : [])).filter((x) => x && !CHANNELS.has(x)).map((x) => (x.includes('://') ? { list: true, url: x } : { eco: 'conda', name: x }));
  const brings = BRINGS.find(([program, word]) => program.test(name) && a.slice(0, 3).some((x) => word.test(x)));
  if (brings && placesIn(all, brings[2]).length) return placesIn(all, brings[2]);
  if (/^(?:docker|podman)$/.test(name) && /^(?:run|pull|create)$/.test(sub)) { const image = a.slice(1).find((x) => /^[\w.-]+(?:\/[\w.-]+)+(?:[:@].*)?$/.test(x)); return image ? [{ eco: 'Docker Hub', name: image.replace(/[:@].*$/, '') }] : []; }
  if (EDITORS.test(name)) return parts('VSCode', all.flatMap((x, k) => (x === '--install-extension' ? [all[k + 1] || ''] : x.startsWith('--install-extension=') ? [x.slice(20)] : [])).filter(Boolean));
  if (/^(?:claude|codex|gemini|qwen|copilot)$/.test(name) && /^(?:mcp|plugin|extensions?)$/.test(sub) && /^(?:add|install|marketplace)$/.test(a[1] || '')) {
    const rest = all.slice(all.indexOf(a[1]) + 1).filter((x) => x !== '--');
    const at = rest.findIndex((x) => RUN_ONCE[x] || /^(?:npm|pnpm|yarn|bun|uv|docker)$/.test(x));
    return [...rest.filter((x) => /^https?:\/\//.test(x)).map((url) => ({ url })), ...(at >= 0 ? fromCommand({ name: rest[at], args: rest.slice(at + 1), words: rest.slice(at) }) : []), ...(sub === 'mcp' ? [] : rest.filter((x) => /^[\w.-]+\/[\w.-]+$/.test(x)).map((x) => ({ url: `https://github.com/${x}` })))];
  }
  return [];
}

// ---------------------------------------------------------------- files

const MANIFEST = /(?:^|\/)(?:package\.json|requirements[\w.-]*\.txt|pyproject\.toml|Pipfile|Cargo\.toml|Gemfile|go\.mod|composer\.json)$/;
const IN_JSON = /"(@?[\w./-]+)"\s*:\s*"((?:[\^~>=<*v\d]|latest|npm:|github:|git|https?:)[^"]*)"/g;
const IN_TOML = [/^\s*([A-Za-z][\w-]*)\s*=\s*(?:\{[^}\n]*?\bversion\s*=\s*)?(?:["']((?:[\^~>=<*\d])[^"']*)|\{)/gm, /["']([A-Za-z][\w.-]*)(?:\[[^\]]*\])?\s*([=<>~!]=?[^"']*)["']/g];
const IN_LOCK = [/^name = "([^"]+)"\nversion = "([^"]+)"/gm];
const NO_PART = /^(?:version|node|npm|yarn|pnpm|php|python|requires-python|rust-version|edition)$/;
const READ = [
  [/^package\.json$/, 'npm', IN_JSON],
  [/^(?:package-lock|npm-shrinkwrap)\.json$/, 'npm', /"(?:[^"\n]*node_modules\/)?(@?[^"\n]+)":\s*\{\s*"version":\s*"([^"\n]+)"/g],
  [/^yarn\.lock$/, 'npm', /^"?(@?[^@\s"]+)@[^\n]*:\n\s+version:?\s+"?([^"\s]+)/gm],
  [/^pnpm-lock\.yaml$/, 'npm', /^ {2}'?\/?(@?[^@\s'()]+)[@/](\d[^:('\s]*)/gm],
  [/^bun\.lock$/, 'npm', /\["(@?[^@"\s]+)@(\d[^"]*)"/g],
  [/^requirements[\w.-]*\.txt$/, 'PyPI', /^[ \t]*([A-Za-z][\w.-]*)[ \t]*(?:\[[^\]\n]*\])?[ \t]*((?:[=<>~!]=?[^\s;#,]*)?)(?=[\s;#,]|$)/gm],
  [/^(?:pyproject\.toml|Pipfile)$/, 'PyPI', ...IN_TOML],
  [/^(?:poetry|uv|pdm)\.lock$/, 'PyPI', ...IN_LOCK],
  [/^Cargo\.toml$/, 'crates.io', ...IN_TOML],
  [/^Cargo\.lock$/, 'crates.io', ...IN_LOCK],
  [/^Gemfile$/, 'RubyGems', /^\s*gem\s+["']([\w.-]+)["'](?:\s*,\s*["']([^"']*)["'])?/gm],
  [/^Gemfile\.lock$/, 'RubyGems', /^ {4}([\w.-]+) \(([^)\n]+)\)$/gm],
  [/^composer\.json$/, 'Packagist', IN_JSON],
  [/^composer\.lock$/, 'Packagist', /"name":\s*"([^"]+\/[^"]+)",\s*"version":\s*"([^"]+)"/g],
  [/^go\.(?:mod|sum)$/, 'Go', /^\s*(?:require\s+)?([\w-]+\.[\w./-]+)\s+(v\d[^\s/]*)/gm],
  [/\.(?:csproj|fsproj|vbproj|props)$/, 'NuGet', /<Package(?:Reference|Version)\s+Include="([^"]+)"[^>]*?(?:\sVersion="([^"]*)")?[^>]*>/g],
  [/^packages\.config$/, 'NuGet', /<package\s+id="([^"]+)"\s+version="([^"]*)"/g],
];
// The parts that a file names. An agent is told in its settings which programs
// to start, "npx", "-y", "some-server": those are fetched too.
function fromFile(file, text) {
  const base = path.basename(file);
  if (/^\.pre-commit-config\.ya?ml$/.test(base)) return placesIn([...text.matchAll(/^\s*(?:-\s+)?repo:\s*["']?([^\s"']+)/gm)].map((m) => m[1]), false);
  if (/^(?:Dockerfile|Containerfile)|\.dockerfile$|(?:^|[.-])compose[\w.-]*\.ya?ml$/i.test(base)) return [...text.matchAll(/^\s*(?:FROM\s+(?:--\S+\s+)*|image:\s*["']?)([\w.-]+(?:\/[\w.-]+)+)/gm)].map((m) => ({ eco: 'Docker Hub', name: m[1] }));
  const hit = READ.find(([name]) => name.test(base));
  if (hit) return hit.slice(2).flatMap((re) => [...text.matchAll(re)]).filter(([, name]) => !NO_PART.test(name)).flatMap(([, name, v = '']) => (v.startsWith('npm:') ? part('npm', v.slice(4)) : [{ eco: hit[1], name: hit[1] === 'PyPI' ? plainName('PyPI', name) : name, version: exact(v) }]));
  if (!/\.(?:jsonc?|toml|ya?ml)$/.test(base) || !/["'](?:npx|bunx|uvx|pipx)["']/.test(text)) return [];
  const words = [...text.matchAll(/"((?:[^"\\\n]|\\.)*)"|'([^'\n]*)'/g)].map((m) => m[1] ?? m[2]);
  return words.flatMap((w, k) => { if (!RUN_ONCE[w]) return []; const rest = words.slice(k + 1).filter((x) => x !== 'args'); const end = rest.findIndex((x) => x === 'command' || x === 'env'); return fromCommand({ name: w, args: [], words: [w, ...(end < 0 ? rest : rest.slice(0, end))] }); });
}

const ALL_OF = [
  [/^(?:npm|pnpm|bun)$/, /^(?:i|install|ci|clean-install)$/, ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'bun.lock', 'package.json']],
  [/^yarn$/, /^(?:install)?$/, ['yarn.lock', 'package.json']],
  [/^(?:uv|poetry|pdm|pipenv)$/, /^(?:sync|install)$/, ['uv.lock', 'poetry.lock', 'pdm.lock', 'pyproject.toml', 'Pipfile']],
  [/^bundle$/, /^(?:install)?$/, ['Gemfile.lock', 'Gemfile']],
  [/^composer$/, /^(?:install|update)$/, ['composer.lock', 'composer.json']],
  [/^cargo$/, /^(?:build|run|test|check|fetch|b|r|t|c)$/, ['Cargo.lock', 'Cargo.toml']],
  [/^go$/, /^(?:mod|build|run|test|generate)$/, ['go.sum', 'go.mod']],
  [/^dotnet$/, /^(?:restore|build|run|test)$/, ['packages.config', 'Directory.Packages.props']],
];
// The lists that a command without names installs from: those of the folder
// it stands in or of the project around it.
function lists({ name, args }, at) {
  const a = args.map(String);
  const given = a.filter((x, k) => /^(?:-r|--requirement)$/.test(a[k - 1] || '')).map((x) => path.resolve(at, x));
  const names = a.filter((x, k) => !x.startsWith('-') && !TAKES_VALUE.test(a[k - 1] || ''));
  const hit = ALL_OF.find(([program, sub]) => program.test(name) && sub.test(names[0] || ''));
  if (!hit || (names.length > 1 && !/^(?:cargo|go|dotnet)$/.test(name))) return given;
  for (let dir = path.resolve(at); ; dir = path.dirname(dir)) {
    const found = hit[2].map((x) => path.join(dir, x)).filter((x) => fs.existsSync(x));
    if (found.length || dir === path.dirname(dir)) return [...given, ...found];
  }
}

// ---------------------------------------------------------------- what is known

let LISTS = null;
function listed(kind, eco) {
  if (!LISTS) { LISTS = new Map(); try { const all = JSON.parse(fs.readFileSync(path.join(__dirname, 'sentinel-known-names.json'), 'utf8')); for (const k of ['names', 'makers']) for (const [e, names] of Object.entries(all[k])) LISTS.set(`${k} ${e}`, names.split(' ')); } catch {} }
  return LISTS.get(`${kind} ${eco}`) || [];
}
const popular = (eco) => listed('names', eco);
// Who may put something under this name: a scope, a publisher and an account
// belong to one maker, so all of theirs is as well known as one of it.
function makerOf(eco, x) {
  if (eco === 'npm') return x.startsWith('@') && popular('npm').some((n) => n.startsWith(`${x.split('/')[0]}/`));
  if (eco === 'Docker Hub') {
    const [host, owner = ''] = x.split('/');
    if (/^(?:mcr\.microsoft\.com|registry\.k8s\.io|docker\.elastic\.co|nvcr\.io|registry\.access\.redhat\.com)$/.test(host)) return true;
    return host === 'ghcr.io' ? listed('makers', 'GitHub').includes(owner) : listed('makers', eco).includes(host === 'docker.io' ? owner : host);
  }
  return listed('makers', eco).includes(eco === 'Packagist' ? x.split('/')[0] : x.split('.')[0]);
}
// GitHub: the owner of a project there.
const known = ({ eco, name }) => { const x = plainName(eco, eco === 'GitHub' || eco === 'Docker Hub' ? name.toLowerCase() : name); return popular(eco).includes(x) || makerOf(eco, x); };

// One letter too many, one too few, another one, or two that changed places.
// Nobody mistypes the first.
function oneOff(a, b) {
  if (a[0] !== b[0]) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i += 1;
  let j = 0;
  while (j < Math.min(a.length, b.length) - i && a.at(-1 - j) === b.at(-1 - j)) j += 1;
  const [x, y] = [a.slice(i, a.length - j), b.slice(i, b.length - j)];
  return (x.length < 2 && y.length < 2) || (x.length === 2 && y.length === 2 && x[0] === y[1] && x[1] === y[0]);
}
// Short names are close to each other by chance, and a scope has an owner.
const TRAPS = 2000;
function meant({ eco, name }) {
  const x = plainName(eco, name);
  if (x.length < 5 || x.startsWith('@') || popular(eco).includes(x)) return '';
  return popular(eco).slice(0, TRAPS).find((n) => n.length > 4 && Math.abs(n.length - x.length) < 2 && oneOff(x, n)) || '';
}

// Whether the settings here take such a package from a place of your own.
// Then a report about the public one of that name may not be about yours.
const PUBLIC = /^(?:[\w-]+\.)*(?:npmjs\.(?:org|com)|yarnpkg\.com|npmmirror\.com|pypi\.org|pythonhosted\.org|rubygems\.org|nuget\.org|packagist\.org|github\.com)$/;
const PLACES = {
  npm: ['.npmrc', '.yarnrc.yml', '.yarnrc', 'bunfig.toml'],
  PyPI: ['.pip/pip.conf', '.config/pip/pip.conf', 'Library/Application Support/pip/pip.conf', 'pip.conf', 'pyproject.toml', 'uv.toml', '.config/uv/uv.toml'],
  RubyGems: ['Gemfile'],
  NuGet: ['nuget.config', 'NuGet.config', 'NuGet.Config'],
  Packagist: ['composer.json'],
};
// A list or a file of settings with more than 32 MB is none. Reading it would take all the
// memory there is.
const textOf = (file) => { try { const s = fs.statSync(file); return s.isFile() && s.size < 1 << 25 ? fs.readFileSync(file, 'utf8') : ''; } catch { return ''; } };
const NAMES_PLACE = /^\s*(?:<add\b[^>]*\bvalue|"?(?:(@[\w.-]+):)?[\w.-]*(?:registry\w*|index-url|url|source))"?\s*[:= ]\s*["']?(https?:\/\/[^\s"']+)/gim;
function ownPlace({ eco, name }, at, home) {
  const dirs = [home];
  for (let dir = path.resolve(at); dir !== path.dirname(dir); dir = path.dirname(dir)) dirs.push(dir);
  return dirs.flatMap((dir) => (PLACES[eco] || []).map((f) => path.join(dir, f))).some((file) => [...textOf(file).matchAll(NAMES_PLACE)].some(([, scope, url]) => { try { return !PUBLIC.test(new URL(url).hostname) && (!scope || name.startsWith(`${scope}/`)); } catch { return false; } }));
}

// A copy that came by git can lack this file or hold half of it. The status
// says so, and every other rule goes on.
let LIST = null;
function readList(dir = __dirname) {
  try {
    const file = fs.readFileSync(path.join(dir, 'sentinel-bad-packages.bin'));
    const from = file.indexOf(10) + 1;
    const starts = [from + 8192];
    for (let g = 0; g < 4096; g += 1) starts.push(starts[g] + file.readUInt16LE(from + g * 2) * 3);
    if (starts[4096] === file.length) return { file, starts };
  } catch {}
  return { starts: [] };
}
const hasList = (dir) => readList(dir).starts.length > 0;
function onList(key) {
  LIST = LIST || readList();
  const n = crypto.createHash('sha256').update(key).digest().readUIntBE(0, 5);
  const [group, rest] = [Math.floor(n / 2 ** 28), Math.floor(n / 16) % 2 ** 24];
  for (let at = LIST.starts[group]; at < LIST.starts[group + 1]; at += 3) if (LIST.file.readUIntBE(at, 3) === rest) return true;
  return false;
}
// 'all' when the whole package was reported, 'version' when this version was.
function reported({ eco, name, version }) {
  const x = plainName(eco, name);
  // A Go address can go on inside a module: github.com/you/tool/cmd/run.
  const names = eco === 'Go' ? x.split('/').map((_, k, all) => all.slice(0, k + 1).join('/')).slice(1) : [x];
  if (names.some((n) => onList(`${eco} ${n}`))) return 'all';
  return version && names.some((n) => onList(`${eco} ${n}@${version}`)) ? 'version' : '';
}

module.exports = { MANIFEST, plainName, fromCommand, fromFile, textOf, lists, known, meant, ownPlace, reported, hasList };
