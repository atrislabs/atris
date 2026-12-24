const fs = require('fs');
const path = require('path');

const WIKI_ROOT = 'atris/wiki';
const CONTEXT_ROOT = 'atris/context';
const PRIVATE_WIKI_ROOT = '.atris/presidio';
const PRIVATE_CONTEXT_ROOT = `${PRIVATE_WIKI_ROOT}/context`;
const LEGACY_WIKI_ROOT = 'wiki';
const WIKI_BRIEFS_SUBDIR = 'briefs';
const LEGACY_WIKI_BRIEFS_SUBDIR = 'syntheses';
const WIKI_SUBDIRS = ['people', 'systems', 'concepts', WIKI_BRIEFS_SUBDIR];
const WIKI_STATUS_FILE = 'STATUS.md';
const WIKI_METABOLISM_MARKER = path.join('.atris', 'state', 'wiki.metabolism.json');
const DEFAULT_WIKI_METABOLISM_BUDGETS = Object.freeze({
  index: 40,
  log: 60,
  folder: 30,
});
const CONSOLIDATION_GROWTH_THRESHOLD = 10;

function getWikiRoot(mode = 'public') {
  return mode === 'private' ? PRIVATE_WIKI_ROOT : WIKI_ROOT;
}

function getContextRoot(mode = 'public') {
  return mode === 'private' ? PRIVATE_CONTEXT_ROOT : CONTEXT_ROOT;
}

function getWikiLinkRoot(mode = 'public') {
  return mode === 'private' ? PRIVATE_WIKI_ROOT : 'atris/wiki';
}

// Local calendar day; toISOString is UTC and files an evening entry under
// tomorrow anywhere west of Greenwich, next to a local clock time.
function today() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

function nowTime() {
  return new Date().toTimeString().slice(0, 5);
}

function protocolMarkdown(mode = 'public') {
  const wikiRoot = getWikiRoot(mode);
  const wikiLinkRoot = getWikiLinkRoot(mode);
  return `# Atris Wiki Protocol

This wiki lives in \`${wikiRoot}/\`.

## Purpose

Turn raw project context into a living memory the next agent can pick up cold.

## Shape

- \`${wikiRoot}/wiki.md\` - this protocol
- \`${wikiRoot}/index.md\` - catalog grouped by page type
- \`${wikiRoot}/log.md\` - append-only ingest and lint history
- \`${wikiRoot}/STATUS.md\` - plain-English health summary
- \`${wikiRoot}/people/\` - humans (employees, contacts, stakeholders)
- \`${wikiRoot}/systems/\` - tools, tables, dashboards, services, products
- \`${wikiRoot}/concepts/\` - patterns, frameworks, recurring ideas
- \`${wikiRoot}/${WIKI_BRIEFS_SUBDIR}/\` - multi-page briefs and cross-cutting analysis

## Rules

- Read the full source before writing.
- Merge new facts into existing pages. Do not overwrite history blindly.
- Add cross-references with \`[[${wikiLinkRoot}/...]]\` links.
- Keep \`index.md\`, \`log.md\`, and \`STATUS.md\` in sync with page changes.
- If something is unclear or contradictory, say so directly.
- One idea per page, under about 80 lines, with real examples right under the rule they prove.
- Each \`index.md\` line gives the rule or answer and says when to open the page. Never a bare topic name.
- Keep \`index.md\` to one screen. Move text instead of rewriting it, and list anything deleted in \`log.md\`.
`;
}

function indexMarkdown() {
  return `# Atris Wiki Index

Each line gives the rule or answer and says when to open the page behind it.

## People

## Systems

## Concepts

## Briefs
`;
}

function logMarkdown() {
  return `# Atris Wiki Log

## ${today()}
`;
}

function statusMarkdown() {
  return `# Atris Wiki Status

- Last ingest: never
- Last lint: never
- Last loop: never
- Health: wiki scaffold created, no pages yet
- Next move: run \`atris ingest <path>\`
`;
}

function contextMarkdown(mode = 'public') {
  const contextRoot = getContextRoot(mode);
  const wikiRoot = getWikiRoot(mode);
  return `# Context

Raw source material lives in \`${contextRoot}/\`.
Compiled memory belongs in \`${wikiRoot}/\`.

## Rules

- Drop source files or source packs here before compiling them into the wiki.
- Treat source files as immutable evidence. If the source changes, add a new dated copy.
- Keep compiled summaries, briefs, and durable facts in the wiki instead of this folder.
- Use \`${contextRoot}/_ingest/\` for staged ingest packs and receipts.
`;
}

function ensureFile(filePath, content) {
  if (!fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, content, 'utf8');
  }
}

function isDirectoryEmpty(dir) {
  try {
    return fs.readdirSync(dir).length === 0;
  } catch {
    return true;
  }
}

function mergeLegacyDirectory(sourceDir, targetDir) {
  if (!fs.existsSync(sourceDir)) return;
  fs.mkdirSync(targetDir, { recursive: true });

  const entries = fs.readdirSync(sourceDir, { withFileTypes: true });
  for (const entry of entries) {
    const sourcePath = path.join(sourceDir, entry.name);
    const targetPath = path.join(targetDir, entry.name);

    if (entry.isDirectory()) {
      mergeLegacyDirectory(sourcePath, targetPath);
      if (isDirectoryEmpty(sourcePath)) {
        fs.rmdirSync(sourcePath);
      }
      continue;
    }

    if (!fs.existsSync(targetPath)) {
      fs.renameSync(sourcePath, targetPath);
      continue;
    }

    const sourceContent = fs.readFileSync(sourcePath, 'utf8');
    const targetContent = fs.readFileSync(targetPath, 'utf8');
    if (sourceContent === targetContent) {
      fs.rmSync(sourcePath, { force: true });
    }
  }
}

function rewriteLegacyWikiReferences(wikiDir) {
  for (const filePath of walkMarkdownFiles(wikiDir)) {
    const current = fs.readFileSync(filePath, 'utf8');
    const updated = current
      .replace(/atris\/wiki\/syntheses\//g, `atris/wiki/${WIKI_BRIEFS_SUBDIR}/`)
      .replace(/\bsyntheses\//g, `${WIKI_BRIEFS_SUBDIR}/`)
      .replace(/^## Syntheses$/gm, '## Briefs')
      .replace(/^type:\s*synthesis$/m, 'type: brief');

    if (updated !== current) {
      fs.writeFileSync(filePath, updated, 'utf8');
    }
  }
}

function migrateLegacyBriefsDir(wikiDir) {
  const legacyDir = path.join(wikiDir, LEGACY_WIKI_BRIEFS_SUBDIR);
  const briefsDir = path.join(wikiDir, WIKI_BRIEFS_SUBDIR);

  if (!fs.existsSync(legacyDir)) return;

  if (!fs.existsSync(briefsDir)) {
    fs.renameSync(legacyDir, briefsDir);
  } else {
    mergeLegacyDirectory(legacyDir, briefsDir);
    if (isDirectoryEmpty(legacyDir)) {
      fs.rmdirSync(legacyDir);
    }
  }

  rewriteLegacyWikiReferences(wikiDir);
}

function ensureWikiScaffold(projectRoot = process.cwd(), mode = 'public') {
  const wikiRoot = getWikiRoot(mode);
  const wikiDir = path.join(projectRoot, wikiRoot);
  fs.mkdirSync(wikiDir, { recursive: true });
  if (mode === 'public') {
    migrateLegacyBriefsDir(wikiDir);
  }
  for (const subdir of WIKI_SUBDIRS) {
    fs.mkdirSync(path.join(wikiDir, subdir), { recursive: true });
  }

  ensureFile(path.join(wikiDir, 'wiki.md'), protocolMarkdown(mode));
  ensureFile(path.join(wikiDir, 'index.md'), indexMarkdown());
  ensureFile(path.join(wikiDir, 'log.md'), logMarkdown());
  ensureFile(path.join(wikiDir, WIKI_STATUS_FILE), statusMarkdown());

  return wikiDir;
}

function ensureContextScaffold(projectRoot = process.cwd(), mode = 'public') {
  const contextRoot = getContextRoot(mode);
  const contextDir = path.join(projectRoot, contextRoot);
  fs.mkdirSync(path.join(contextDir, '_ingest'), { recursive: true });
  ensureFile(path.join(contextDir, 'README.md'), contextMarkdown(mode));
  return contextDir;
}

function slugifyLabel(value) {
  return String(value || 'source')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'source';
}

function isInsideDirectory(candidate, rootDir) {
  const relative = path.relative(rootDir, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function walkFiles(dir, output = []) {
  if (!fs.existsSync(dir)) return output;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(fullPath, output);
    } else if (entry.isFile()) {
      output.push(fullPath);
    }
  }
  return output;
}

function stageWikiIngest(projectRoot = process.cwd(), sourceValue, mode = 'public') {
  const contextDir = ensureContextScaffold(projectRoot, mode);
  const ingestDir = path.join(contextDir, '_ingest');
  const raw = String(sourceValue || '').trim();
  const timestamp = `${today()}-${nowTime().replace(':', '')}`;
  const labelSeed = raw ? path.basename(raw) : 'source-pack';
  // Two sources in one minute can share a name (a/README.md, b/README.md); each keeps its own pack.
  const packBase = path.join(ingestDir, `${timestamp}-${slugifyLabel(labelSeed)}`);
  let packDir = packBase;
  for (let copy = 2; fs.existsSync(packDir); copy += 1) packDir = `${packBase}-${copy}`;
  fs.mkdirSync(packDir, { recursive: true });

  const manifest = {
    ingested_at: `${today()} ${nowTime()}`,
    mode,
    source_input: raw,
    pack_path: path.relative(projectRoot, packDir).replace(/\\/g, '/'),
    entries: [],
  };

  const maybeUrl = /^https?:\/\//i.test(raw);
  const sourcePath = raw ? path.resolve(projectRoot, raw) : null;

  if (raw && sourcePath && fs.existsSync(sourcePath)) {
    const stat = fs.statSync(sourcePath);
    if (isInsideDirectory(sourcePath, contextDir)) {
      const files = stat.isDirectory() ? walkFiles(sourcePath) : [sourcePath];
      manifest.entries.push({
        kind: stat.isDirectory() ? 'directory' : 'file',
        original: path.relative(projectRoot, sourcePath).replace(/\\/g, '/'),
        staged: path.relative(projectRoot, sourcePath).replace(/\\/g, '/'),
        file_count: files.length,
        files: files.map((filePath) => path.relative(projectRoot, filePath).replace(/\\/g, '/')),
      });
    } else {
      const name = path.basename(sourcePath);
      const stagedPath = path.join(packDir, name === 'manifest.json' ? 'source-manifest.json' : name); // the pack writes its own manifest.json
      if (stat.isDirectory()) {
        fs.cpSync(sourcePath, stagedPath, { recursive: true });
      } else {
        fs.copyFileSync(sourcePath, stagedPath);
      }
      const files = stat.isDirectory() ? walkFiles(stagedPath) : [stagedPath];
      manifest.entries.push({
        kind: stat.isDirectory() ? 'directory' : 'file',
        original: path.relative(projectRoot, sourcePath).replace(/\\/g, '/'),
        staged: path.relative(projectRoot, stagedPath).replace(/\\/g, '/'),
        file_count: files.length,
        files: files.map((filePath) => path.relative(projectRoot, filePath).replace(/\\/g, '/')),
      });
    }
  } else if (maybeUrl) {
    const linksPath = path.join(packDir, 'links.txt');
    fs.writeFileSync(linksPath, `${raw}\n`, 'utf8');
    manifest.entries.push({
      kind: 'url',
      original: raw,
      staged: path.relative(projectRoot, linksPath).replace(/\\/g, '/'),
      file_count: 1,
      files: [path.relative(projectRoot, linksPath).replace(/\\/g, '/')],
    });
  } else {
    const requestPath = path.join(packDir, 'request.txt');
    fs.writeFileSync(requestPath, `${raw || '(empty)'}\n`, 'utf8');
    manifest.entries.push({
      kind: 'unresolved',
      original: raw || '(empty)',
      staged: path.relative(projectRoot, requestPath).replace(/\\/g, '/'),
      file_count: 1,
      files: [path.relative(projectRoot, requestPath).replace(/\\/g, '/')],
    });
  }

  const manifestPath = path.join(packDir, 'manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

  return {
    contextDir: path.relative(projectRoot, contextDir).replace(/\\/g, '/'),
    packPath: path.relative(projectRoot, packDir).replace(/\\/g, '/'),
    manifestPath: path.relative(projectRoot, manifestPath).replace(/\\/g, '/'),
    promptSource: manifest.entries[0]?.staged || path.relative(projectRoot, packDir).replace(/\\/g, '/'),
    manifest,
  };
}

function findLocalWikiDir(projectRoot = process.cwd(), slug = null, mode = 'public') {
  if (mode === 'private') {
    const privateDir = path.join(projectRoot, PRIVATE_WIKI_ROOT);
    return fs.existsSync(privateDir) ? privateDir : null;
  }

  const tries = [
    path.join(projectRoot, WIKI_ROOT),
    path.join(projectRoot, LEGACY_WIKI_ROOT),
    slug && path.join(projectRoot, 'atris', slug, 'wiki'),
    slug && path.join(projectRoot, slug, 'wiki'),
  ].filter(Boolean);

  return tries.find((candidate) => fs.existsSync(candidate)) || null;
}

function normalizeWikiOnlyPrefix(prefix) {
  const trimmed = prefix.replace(/^\//, '');
  if (trimmed === 'wiki' || trimmed === 'wiki/' || trimmed === 'atris/wiki' || trimmed === 'atris/wiki/') {
    return 'atris/wiki/';
  }
  return null;
}

function readWikiStatus(projectRoot = process.cwd(), slug = null, mode = 'public') {
  const wikiDir = findLocalWikiDir(projectRoot, slug, mode);
  if (!wikiDir) return null;

  const statusPath = path.join(wikiDir, WIKI_STATUS_FILE);
  if (!fs.existsSync(statusPath)) {
    return {
      wikiDir,
      statusPath,
      bullets: [],
    };
  }

  const bullets = fs.readFileSync(statusPath, 'utf8')
    .split('\n')
    .filter((line) => line.startsWith('- '))
    .slice(0, 4);

  return {
    wikiDir,
    statusPath,
    bullets,
  };
}

function walkMarkdownFiles(dir, output = []) {
  if (!fs.existsSync(dir)) return output;

  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkMarkdownFiles(fullPath, output);
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      output.push(fullPath);
    }
  }

  return output;
}

function parseInlineArray(rawValue) {
  return rawValue.slice(1, -1)
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => item.replace(/^['"]|['"]$/g, ''));
}

function parseFrontmatter(text) {
  const content = text.replace(/\r\n/g, '\n'); // a Windows checkout ends every line this way
  if (!content.startsWith('---\n')) return null;

  const endIndex = content.indexOf('\n---', 4);
  if (endIndex === -1) return null;

  const yaml = content.slice(4, endIndex);
  const frontmatter = {};
  let currentKey = null;

  for (const rawLine of yaml.split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    const listMatch = line.match(/^\s+-\s+(.+)$/);
    if (listMatch && currentKey) {
      if (!Array.isArray(frontmatter[currentKey])) frontmatter[currentKey] = [];
      frontmatter[currentKey].push(listMatch[1].trim().replace(/^['"]|['"]$/g, ''));
      continue;
    }

    const keyValueMatch = line.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
    if (!keyValueMatch) continue;

    currentKey = keyValueMatch[1];
    const value = keyValueMatch[2].trim();
    if (value === '') {
      frontmatter[currentKey] = [];
    } else if (value.startsWith('[') && value.endsWith(']')) {
      frontmatter[currentKey] = parseInlineArray(value);
    } else {
      frontmatter[currentKey] = value.replace(/^['"]|['"]$/g, '');
    }
  }

  return frontmatter;
}

function readWikiPages(projectRoot = process.cwd(), mode = 'public') {
  const wikiRoot = getWikiRoot(mode);
  const wikiDir = path.join(projectRoot, wikiRoot);
  const pages = [];

  for (const subdir of WIKI_SUBDIRS) {
    const fullDir = path.join(wikiDir, subdir);
    for (const filePath of walkMarkdownFiles(fullDir)) {
      const content = fs.readFileSync(filePath, 'utf8');
      const frontmatter = parseFrontmatter(content) || {};
      pages.push({
        filePath,
        relativePath: path.relative(projectRoot, filePath).replace(/\\/g, '/'),
        content,
        frontmatter,
      });
    }
  }

  return pages;
}

function normalizeSourcePath(projectRoot, source) {
  if (!source || /^https?:\/\//i.test(source)) return null;
  // Source receipts may be external system labels such as "hubspot",
  // "chorus", or "greenhouse". They are valid evidence labels but not local
  // files, so stale-file checks should not mark them missing.
  if (!/[/.]/.test(source)) return null;
  if (path.isAbsolute(source)) return path.normalize(source);
  if (source.startsWith('context/')) {
    const atrisContextPath = path.normalize(path.join(projectRoot, 'atris', source));
    if (fs.existsSync(atrisContextPath)) return atrisContextPath;
  }
  if (source.startsWith('team/')) {
    const atrisTeamPath = path.normalize(path.join(projectRoot, 'atris', source));
    if (fs.existsSync(atrisTeamPath)) return atrisTeamPath;
  }
  if (/^(chorus|hubspot|greenhouse)\//.test(source)) return null;
  return path.normalize(path.join(projectRoot, source));
}

function findStaleWikiPages(projectRoot = process.cwd(), mode = 'public') {
  return readWikiPages(projectRoot, mode)
    .map((page) => {
      const sources = Array.isArray(page.frontmatter.sources) ? page.frontmatter.sources : [];
      if (sources.length === 0) return null;

      const lastCompiled = page.frontmatter.last_compiled;
      if (!lastCompiled) {
        return {
          page: page.relativePath,
          staleSource: sources[0],
          reason: 'missing last_compiled',
        };
      }

      const compiledDate = new Date(`${lastCompiled}T23:59:59`);
      for (const source of sources) {
        const normalized = normalizeSourcePath(projectRoot, source);
        if (!normalized) continue;
        if (!fs.existsSync(normalized)) {
          return {
            page: page.relativePath,
            staleSource: source,
            reason: 'missing source',
          };
        }

        const stat = fs.statSync(normalized);
        if (stat.mtime > compiledDate) {
          return {
            page: page.relativePath,
            staleSource: source,
            reason: 'source newer than last_compiled',
          };
        }
      }

      return null;
    })
    .filter(Boolean);
}

function extractWikiLinks(content, wikiRoot = WIKI_ROOT) {
  const matches = content.match(/\[\[((?:atris\/wiki|\.atris\/presidio)\/[^\]]+?)\]\]/g) || [];
  const links = matches.map((match) => match.slice(2, -2));
  const markdownMatches = content.matchAll(/\[[^\]]+\]\(([^)]+\.md)\)/g);
  for (const match of markdownMatches) {
    const raw = String(match[1] || '').trim();
    if (!raw || /^https?:\/\//i.test(raw) || raw.startsWith('#')) continue;
    if (raw.startsWith(`${wikiRoot}/`)) {
      links.push(raw);
    } else if (!raw.startsWith('/') && !raw.startsWith('..')) {
      links.push(`${wikiRoot}/${raw}`.replace(/\/+/g, '/'));
    }
  }
  return links;
}

function findWikiOrphans(projectRoot = process.cwd(), mode = 'public') {
  const wikiRoot = getWikiRoot(mode);
  const pages = readWikiPages(projectRoot, mode);
  const indexPath = path.join(projectRoot, wikiRoot, 'index.md');
  const indexContent = fs.existsSync(indexPath) ? fs.readFileSync(indexPath, 'utf8') : '';

  const inboundLinks = new Map();
  for (const page of pages) {
    inboundLinks.set(page.relativePath, 0);
  }

  const indexLinks = new Set(extractWikiLinks(indexContent, wikiRoot).map((link) => link.replace(/\\/g, '/')));

  for (const page of pages) {
    const links = extractWikiLinks(page.content, wikiRoot);
    for (const link of links) {
      const normalized = link.replace(/\\/g, '/');
      if (normalized !== page.relativePath && inboundLinks.has(normalized)) {
        inboundLinks.set(normalized, inboundLinks.get(normalized) + 1);
      }
    }
  }

  return pages
    .filter((page) => {
      const indexed = indexContent.includes(`[[${page.relativePath}]]`) || indexLinks.has(page.relativePath);
      const inboundCount = inboundLinks.get(page.relativePath) || 0;
      return !indexed && inboundCount === 0;
    })
    .map((page) => page.relativePath);
}

function hasFrontmatterKey(frontmatter, key) {
  return Object.prototype.hasOwnProperty.call(frontmatter || {}, key);
}

function isIsoDate(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

function isConfidence(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && n <= 1;
}

function countBullets(filePath, topLevelOnly = false) {
  if (!fs.existsSync(filePath)) return 0;
  const pattern = topLevelOnly ? /^-\s+\S/ : /^\s*-\s+\S/;
  return fs.readFileSync(filePath, 'utf8')
    .split('\n')
    .filter((line) => pattern.test(line))
    .length;
}

function countWikiMetabolismEntries(projectRoot = process.cwd(), mode = 'public') {
  const wikiDir = path.join(projectRoot, getWikiRoot(mode));
  const counts = {
    'index.md': countBullets(path.join(wikiDir, 'index.md')),
    'log.md': countBullets(path.join(wikiDir, 'log.md'), true),
  };

  for (const subdir of WIKI_SUBDIRS) {
    counts[`${subdir}/`] = walkMarkdownFiles(path.join(wikiDir, subdir)).length;
  }

  return counts;
}

function readWikiMetabolismMarker(projectRoot = process.cwd()) {
  const markerPath = path.join(projectRoot, WIKI_METABOLISM_MARKER);
  if (!fs.existsSync(markerPath)) return null;

  try {
    const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    if (!marker || typeof marker !== 'object' || !marker.entryCountAtConsolidation || typeof marker.entryCountAtConsolidation !== 'object') {
      return null;
    }
    return marker;
  } catch {
    return null;
  }
}

function writeWikiMetabolismMarker(projectRoot = process.cwd(), entryCounts = {}, lastConsolidatedAt = new Date().toISOString()) {
  const markerPath = path.join(projectRoot, WIKI_METABOLISM_MARKER);
  const marker = {
    lastConsolidatedAt,
    entryCountAtConsolidation: { ...entryCounts },
  };
  fs.mkdirSync(path.dirname(markerPath), { recursive: true });
  fs.writeFileSync(markerPath, `${JSON.stringify(marker, null, 2)}\n`, 'utf8');
  return marker;
}

function wikiBudgetForSurface(surface, budgets) {
  if (surface === 'index.md') return Number.isFinite(budgets.index) ? budgets.index : DEFAULT_WIKI_METABOLISM_BUDGETS.index;
  if (surface === 'log.md') return Number.isFinite(budgets.log) ? budgets.log : DEFAULT_WIKI_METABOLISM_BUDGETS.log;
  const folder = surface.replace(/\/$/, '');
  if (budgets.folders && Number.isFinite(budgets.folders[folder])) return budgets.folders[folder];
  if (Number.isFinite(budgets[folder])) return budgets[folder];
  return Number.isFinite(budgets.folder) ? budgets.folder : DEFAULT_WIKI_METABOLISM_BUDGETS.folder;
}

function wikiMetabolismSurfacePath(surface, mode = 'public') {
  return `${getWikiRoot(mode)}/${surface}`;
}

function findWikiMetabolismFindings(projectRoot = process.cwd(), mode = 'public', budgets = DEFAULT_WIKI_METABOLISM_BUDGETS) {
  const counts = countWikiMetabolismEntries(projectRoot, mode);
  const marker = readWikiMetabolismMarker(projectRoot);
  const findings = [];

  for (const [surface, count] of Object.entries(counts)) {
    const budget = wikiBudgetForSurface(surface, budgets || {});
    const page = wikiMetabolismSurfacePath(surface, mode);
    if (count > budget) {
      findings.push({
        page,
        surface,
        code: 'over-budget',
        count,
        budget,
        message: `${surface} has ${count} entries, over budget ${budget}`,
      });
    }

    const baseline = Number(marker?.entryCountAtConsolidation?.[surface]);
    const growth = Number.isFinite(baseline) ? count - baseline : 0;
    if (growth >= CONSOLIDATION_GROWTH_THRESHOLD) {
      findings.push({
        page,
        surface,
        code: 'consolidation-due',
        count,
        baselineCount: baseline,
        growth,
        message: `${surface} grew by ${growth} entries since the last consolidation`,
      });
    }
  }

  return findings;
}

function wikiMetabolismNudge(projectRoot = process.cwd(), mode = 'public') {
  try {
    const findings = findWikiMetabolismFindings(projectRoot, mode);
    return findings.length > 0
      ? 'the wiki has grown a lot since its last pruning; run: atris wiki consolidate'
      : '';
  } catch {
    return '';
  }
}

function recordWikiConsolidation(projectRoot = process.cwd(), mode = 'public') {
  const counts = countWikiMetabolismEntries(projectRoot, mode);
  return writeWikiMetabolismMarker(projectRoot, counts);
}

function validateAgentReadableWikiPages(projectRoot = process.cwd(), mode = 'public', options = {}) {
  const findings = [];
  const pages = readWikiPages(projectRoot, mode);
  const stalePages = new Set(findStaleWikiPages(projectRoot, mode).map((item) => item.page));

  for (const page of pages) {
    const fm = page.frontmatter || {};
    const sources = Array.isArray(fm.sources) ? fm.sources.filter(Boolean) : [];

    if (sources.length === 0) {
      findings.push({ page: page.relativePath, code: 'missing-sources', message: 'missing source receipt in frontmatter sources' });
    }
    if (!isIsoDate(fm.last_compiled)) {
      findings.push({ page: page.relativePath, code: 'missing-last-compiled', message: 'missing YYYY-MM-DD last_compiled' });
    }
    if (!isIsoDate(fm.last_verified)) {
      findings.push({ page: page.relativePath, code: 'missing-last-verified', message: 'missing YYYY-MM-DD last_verified' });
    }
    if (!isConfidence(fm.confidence)) {
      findings.push({ page: page.relativePath, code: 'missing-confidence', message: 'confidence must be a number from 0 to 1' });
    }
    if (!hasFrontmatterKey(fm, 'dependencies') || !Array.isArray(fm.dependencies)) {
      findings.push({ page: page.relativePath, code: 'missing-dependencies', message: 'dependencies must be present as a list, even if empty' });
    }
    if (!String(fm.actionability || '').trim()) {
      findings.push({ page: page.relativePath, code: 'missing-actionability', message: 'missing actionability summary' });
    }
    if (stalePages.has(page.relativePath)) {
      findings.push({ page: page.relativePath, code: 'stale-source', message: 'source changed since last_compiled or source is missing' });
    }
  }

  findings.push(...findWikiMetabolismFindings(projectRoot, mode, options.budgets));

  return {
    ok: findings.length === 0,
    pageCount: pages.length,
    surfaceCounts: countWikiMetabolismEntries(projectRoot, mode),
    findingCount: findings.length,
    findings,
  };
}

function findSuggestedSources(projectRoot = process.cwd(), limit = 3) {
  const candidates = [
    'README.md',
    'atris/CLAUDE.md',
    'atris/atris.md',
    'atris.md',
    'package.json',
    'commands/init.js',
    'commands/activate.js',
    'commands/wiki.js',
    'atris/team/navigator/MEMBER.md',
    'atris/team/executor/MEMBER.md',
    'atris/team/validator/MEMBER.md',
  ];

  const seen = new Set();
  for (const page of readWikiPages(projectRoot)) {
    const sources = Array.isArray(page.frontmatter.sources) ? page.frontmatter.sources : [];
    for (const source of sources) {
      const normalized = normalizeSourcePath(projectRoot, source);
      if (normalized) seen.add(normalized);
    }
  }

  const suggestions = [];
  for (const candidate of candidates) {
    const fullPath = path.join(projectRoot, candidate);
    if (!fs.existsSync(fullPath)) continue;
    if (seen.has(path.normalize(fullPath))) continue;
    suggestions.push(candidate);
    if (suggestions.length >= limit) break;
  }

  return suggestions;
}

function parseStatusBullets(content) {
  const bullets = new Map();
  for (const line of content.split('\n')) {
    const match = line.match(/^- ([^:]+):\s*(.*)$/);
    if (match) bullets.set(match[1], match[2]);
  }
  return bullets;
}

function writeWikiStatus(projectRoot = process.cwd(), report, mode = 'public', overrides = {}) {
  const wikiDir = ensureWikiScaffold(projectRoot, mode);
  const statusPath = path.join(wikiDir, WIKI_STATUS_FILE);
  const existing = fs.existsSync(statusPath) ? fs.readFileSync(statusPath, 'utf8') : '';
  const bullets = parseStatusBullets(existing);
  // An ingest writes this file too, and it is not a loop.
  const loop = overrides.lastLoop || (overrides.lastIngest ? bullets.get('Last loop') || 'never' : `${today()} ${nowTime()}`);

  const lines = [
    '# Atris Wiki Status',
    '',
    `- Last ingest: ${overrides.lastIngest || bullets.get('Last ingest') || 'never'}`,
    `- Last lint: ${overrides.lastLint || bullets.get('Last lint') || 'never'}`,
    `- Last loop: ${loop}`,
    `- Health: ${report.health}`,
    `- Next move: ${report.nextMove}`,
    '',
  ];

  fs.writeFileSync(statusPath, lines.join('\n'), 'utf8');
  return statusPath;
}

function appendWikiLog(projectRoot = process.cwd(), summary, details = [], mode = 'public', kind = 'LOOP') {
  const wikiDir = ensureWikiScaffold(projectRoot, mode);
  const logPath = path.join(wikiDir, 'log.md');
  let content = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : '# Atris Wiki Log\n';
  const dateHeader = `## ${today()}`;
  if (!content.includes(dateHeader)) {
    if (!content.endsWith('\n')) content += '\n';
    content += `\n${dateHeader}\n`;
  }

  if (!content.endsWith('\n')) content += '\n';
  content += `- ${nowTime()} ${kind} ${summary}\n`;
  for (const detail of details) {
    content += `  - ${detail}\n`;
  }

  fs.writeFileSync(logPath, content, 'utf8');
  return logPath;
}

function formatSourceList(sourceValue) {
  return sourceValue
    .split(/\s+/)
    .filter(Boolean)
    .join(', ');
}

function buildWikiSchema(mode = 'public') {
  const wikiRoot = getWikiRoot(mode);
  const wikiLinkRoot = getWikiLinkRoot(mode);
  return `The wiki lives in ${wikiRoot}/.

Structure:
- ${wikiRoot}/wiki.md - protocol for future agents
- ${wikiRoot}/index.md - catalog grouped by type
- ${wikiRoot}/log.md - append-only activity log
- ${wikiRoot}/STATUS.md - plain-English health summary
- ${wikiRoot}/people/ - one page per human
- ${wikiRoot}/systems/ - one page per tool, table, dashboard, service, or product
- ${wikiRoot}/concepts/ - pattern and framework pages
- ${wikiRoot}/${WIKI_BRIEFS_SUBDIR}/ - cross-cutting briefs referencing 3+ pages

Page format:
---
type: person | system | concept | brief
slug: short-id
title: Human Readable
sources: [path/to/source1.md]
last_compiled: YYYY-MM-DD
created: YYYY-MM-DD
updated: YYYY-MM-DD
tags: [tag1, tag2]
---
# Title
Body in markdown.
## Cross-References
- [[${wikiLinkRoot}/people/related.md]] - why related

Rules:
- Read every listed source fully before writing
- Merge new info into existing pages instead of replacing them
- Keep index.md, log.md, and STATUS.md current
- Flag contradictions directly instead of smoothing them over
- Never modify the raw source documents you ingested
- One idea per page, under about 80 lines, with examples under the rule they prove
- An index line gives the rule or answer, then says when to open the page`;
}

function buildIngestPrompt(sourceValue, mode = 'public') {
  const wikiRoot = getWikiRoot(mode);
  const wikiLinkRoot = getWikiLinkRoot(mode);
  return `Atris wiki ingest: ${formatSourceList(sourceValue)}
${buildWikiSchema(mode)}

Workflow:
1. Read every source in: ${sourceValue}
2. Ensure ${wikiRoot}/ exists with wiki.md, index.md, log.md, STATUS.md, and the 3 page subfolders
3. Extract people, systems, and concepts worth preserving
4. Create or update pages under ${wikiRoot}/, merging with existing facts instead of replacing them
5. Add cross-references using [[${wikiLinkRoot}/...]] links
6. Update ${wikiRoot}/index.md with one line per touched page: the rule or answer, then when to open it
7. Append an INGEST entry to ${wikiRoot}/log.md under today's date
8. Refresh ${wikiRoot}/STATUS.md in plain English for a non-technical reader

Quality bar:
- Ask clarifying questions if the source is ambiguous
- Capture the important facts, not filler
- Say what is uncertain
- Leave the wiki sharper than you found it`;
}

function buildQueryPrompt(question, mode = 'public') {
  const wikiRoot = getWikiRoot(mode);
  return `Atris wiki query: ${question}

Read ${wikiRoot}/index.md first, then the most relevant pages.
Answer from the wiki with direct references to page paths under ${wikiRoot}/.
If the answer reveals a reusable insight, offer to save it as a brief page.`;
}

function buildLintPrompt(mode = 'public') {
  const wikiRoot = getWikiRoot(mode);
  return `Atris wiki lint pass

Read ${wikiRoot}/index.md, crawl the referenced pages, and inspect the local wiki.

Checks:
1. Every page referenced by index.md exists
2. Cross-references resolve
3. Orphan pages are listed
4. Contradictions are called out plainly
5. Gaps worth ingesting next are listed concretely
6. ${wikiRoot}/STATUS.md is rewritten in plain English
7. ${wikiRoot}/log.md gets a LINT entry under today's date

Output:
- Clear summary for a non-technical reader
- Specific next ingest suggestions
- No hedging if the wiki is stale or messy`;
}

function buildConsolidatePrompt(mode = 'public') {
  const wikiRoot = getWikiRoot(mode);
  return `Atris wiki consolidation pass

Read ${wikiRoot}/index.md, ${wikiRoot}/log.md, and every page under the wiki subfolders.

Pruning rules:
- UPDATE facts that changed.
- DELETE stale facts, duplicates, and mechanics.
- ADD nothing new.

Keep rules:
- Entries marked as user-stated conventions or explicit remember-this survive.
- Every kept entry keeps its provenance as a source link or date.

Consolidate overlapping entries, preserve the strongest source-backed version, and leave index.md and page links consistent.
Split any page over about 80 lines or holding two ideas. Rewrite bare topic lines in index.md so each says when to open the page.`;
}

module.exports = {
  WIKI_ROOT,
  PRIVATE_WIKI_ROOT,
  WIKI_METABOLISM_MARKER,
  getWikiRoot,
  ensureWikiScaffold,
  ensureContextScaffold,
  findLocalWikiDir,
  normalizeWikiOnlyPrefix,
  readWikiStatus,
  readWikiPages,
  findStaleWikiPages,
  findWikiOrphans,
  countWikiMetabolismEntries,
  readWikiMetabolismMarker,
  writeWikiMetabolismMarker,
  findWikiMetabolismFindings,
  wikiMetabolismNudge,
  recordWikiConsolidation,
  validateAgentReadableWikiPages,
  findSuggestedSources,
  stageWikiIngest,
  writeWikiStatus,
  appendWikiLog,
  buildIngestPrompt,
  buildQueryPrompt,
  buildLintPrompt,
  buildConsolidatePrompt,
};
