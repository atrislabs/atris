'use strict';

// Taste is personal, so it lives outside the shipped skill: the project's
// atris/taste/TASTE.md and the person's ~/.atris/taste/TASTE.md. Sync replaces
// atris/skills/ on every update and never touches either file. Init and update
// only create the project starter when it is missing.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const PROJECT_TASTE_FILE = path.join('taste', 'TASTE.md');

const STARTER = `# Taste

How this project should look and read: its brand and its voice. Agents read this before making anything a person will see. The person's own taste in \`~/.atris/taste/TASTE.md\` comes second.

Each line gives the rule in plain words and links to a short note with the reason and real examples. \`atris/skills/taste/notes.md\` shows the shape.

## The list

- (Nothing recorded yet. When someone corrects how something looks or reads, add the rule here.)
`;

// Returns true when the starter was written (or would be, in a dry run).
function ensureProjectTasteFile(atrisDir, { dryRun = false } = {}) {
  const file = path.join(atrisDir, PROJECT_TASTE_FILE);
  if (fs.existsSync(file)) return false;
  if (!dryRun) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, STARTER, { flag: 'wx' });
  }
  return true;
}

// A canvas is a look rebuilt in real code by the extract-taste skill. A project's own look sits
// beside its taste file. Someone else's work stays in the person's home folder, out of every repo.
const EXTRACT_SKILL = path.join(__dirname, '..', 'atris', 'skills', 'extract-taste');
const CANVAS_NAME = /^[a-z0-9][a-z0-9-]*$/;
const PICTURES = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif']);

function canvasHomes(root) {
  return {
    ours: path.join(root, 'atris', 'taste', 'canvases'),
    reference: path.join(os.homedir(), '.atris', 'taste', 'canvases'),
  };
}

function listCanvases(root) {
  return Object.entries(canvasHomes(root)).flatMap(([home, dir]) => {
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).sort()
      .filter((name) => fs.existsSync(path.join(dir, name, 'index.html')))
      .map((name) => ({
        name,
        home,
        dir: path.join(dir, name),
        // the starter's own title, the same mark the gate reads
        starter: fs.readFileSync(path.join(dir, name, 'index.html'), 'utf8').includes('<title>Taste · SOURCE</title>'),
      }));
  });
}

const slug = (text) => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

// What to measure and a default name for it. A web address is a site, a picture file is an image.
function readSource(source, cwd) {
  let url = null;
  try { url = new URL(source); } catch { /* not an address, so a file path */ }
  if (url && (url.protocol === 'http:' || url.protocol === 'https:')) {
    return { kind: 'site', target: url.href, name: slug(url.hostname.replace(/^www\./, '')) };
  }
  const file = path.resolve(cwd, source);
  if (!fs.existsSync(file)) throw new Error(`there is no web address or file at ${source}`);
  const ext = path.extname(file).toLowerCase();
  if (!PICTURES.has(ext)) throw new Error(`${source} is not a png, jpg, webp, gif or avif picture; for a video, app or PDF, save stills first`);
  return { kind: 'image', target: file, name: slug(path.basename(file, ext)) };
}

// Copies the starter files a canvas is missing and never replaces one that is there.
function startCanvas(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return ['index.html', 'canvas.js'].filter((name) => {
    const to = path.join(dir, name);
    if (fs.existsSync(to)) return false;
    fs.copyFileSync(path.join(EXTRACT_SKILL, 'canvas', name), to);
    return true;
  });
}

// Keeps one picture of the source beside the canvas for comparison, with the ignore rule that
// keeps someone else's work out of a repo. A canvas that already has its picture keeps it.
function keepSource(picture, dir) {
  if (fs.readdirSync(dir).some((name) => name.startsWith('source.'))) return null;
  const name = `source${path.extname(picture).toLowerCase()}`;
  fs.copyFileSync(picture, path.join(dir, name));
  const ignore = path.join(dir, '.gitignore');
  if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, 'source.*\n');
  return name;
}

// Runs the skill's own measuring tool and returns its exit code. Its output goes straight to the terminal.
function measure(args) {
  const run = spawnSync(process.execPath, [path.join(EXTRACT_SKILL, 'measure.mjs'), ...args], { stdio: 'inherit' });
  if (run.error) throw run.error;
  return run.status === null ? 1 : run.status;
}

module.exports = {
  ensureProjectTasteFile,
  CANVAS_NAME,
  EXTRACT_SKILL,
  canvasHomes,
  listCanvases,
  readSource,
  startCanvas,
  keepSource,
  measure,
};
