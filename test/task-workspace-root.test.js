const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { workspaceRoot } = require('../lib/task-db');
const { resolveWorkspaceRoot } = require('../lib/mission-root');
const { isGenericScratchRoot } = require('../lib/scratch-root');

function makeTree() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'atris-ws-root-')));
  const repo = path.join(base, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  spawnSync('git', ['init', '-q', '-b', 'master'], { cwd: repo });
  return { base, repo };
}

// Proven footgun (2026-07-16): task/usage state split into a nested .atris when
// a command ran from a subdirectory that merely contained an atris/ folder (the
// arena's backend/atris/). The bare atris/ marker short-circuited the walk
// before it reached the real git root.
test('a subdirectory with a bare atris/ folder resolves to the git root, not itself', () => {
  const { base, repo } = makeTree();
  try {
    const sub = path.join(repo, 'backend');
    fs.mkdirSync(path.join(sub, 'atris'), { recursive: true });
    fs.writeFileSync(path.join(sub, 'atris', 'TODO.md'), '# TODO\n'); // regenerated render, not a spine
    fs.mkdirSync(path.join(sub, '.atris', 'state'), { recursive: true }); // stray residue
    assert.equal(workspaceRoot(sub), repo);
    // Even a deeper feature dir (the food-ordering incident) anchors to the root.
    const feature = path.join(repo, 'atris', 'features', 'food-ordering');
    fs.mkdirSync(feature, { recursive: true });
    assert.equal(workspaceRoot(feature), repo);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

// A bound customer sub-workspace (marked by .atris/business.json) lives inside
// the repo and MUST keep its own root — task state stays isolated per customer.
test('a .atris/business.json sub-workspace keeps its own root', () => {
  const { base, repo } = makeTree();
  try {
    const customer = path.join(repo, 'atris', 'customer-a');
    fs.mkdirSync(path.join(customer, '.atris'), { recursive: true });
    fs.writeFileSync(path.join(customer, '.atris', 'business.json'), '{"name":"customer-a"}');
    assert.equal(workspaceRoot(customer), customer);
    // A subdir of the customer workspace still resolves to the customer root.
    const inner = path.join(customer, 'notes');
    fs.mkdirSync(inner, { recursive: true });
    assert.equal(workspaceRoot(inner), customer);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

// The framework protocol file atris/atris.md also marks a real workspace root.
test('an atris/atris.md spine marks a workspace root', () => {
  const { base, repo } = makeTree();
  try {
    const nested = path.join(repo, 'packages', 'app');
    fs.mkdirSync(path.join(nested, 'atris'), { recursive: true });
    fs.writeFileSync(path.join(nested, 'atris', 'atris.md'), '# protocol\n');
    assert.equal(workspaceRoot(nested), nested);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

// Outside any git repo, a bare atris/ dir is still a valid legacy marker.
test('non-git tree falls back to the nearest bare atris/ marker', () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'atris-ws-nogit-')));
  try {
    const ws = path.join(base, 'plain-workspace');
    fs.mkdirSync(path.join(ws, 'atris'), { recursive: true });
    const sub = path.join(ws, 'sub');
    fs.mkdirSync(sub, { recursive: true });
    // No .git anywhere under os.tmpdir(), so the legacy marker wins.
    assert.equal(workspaceRoot(sub), ws);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

// A src/ folder inside a real project still walks up. The /tmp stop must not
// break ordinary repo walk-up just because the checkout happens to live under tmp.
test('src inside a real project still walks up to that project', () => {
  const { base, repo } = makeTree();
  try {
    const src = path.join(repo, 'src');
    fs.mkdirSync(src, { recursive: true });
    assert.equal(workspaceRoot(src), repo);
    assert.equal(resolveWorkspaceRoot(src), repo);
    assert.equal(workspaceRoot(src), workspaceRoot(repo));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('generic scratch roots are /tmp, /private/tmp, /var/tmp, and os.tmpdir', () => {
  assert.equal(isGenericScratchRoot('/tmp'), true);
  assert.equal(isGenericScratchRoot('/private/tmp'), true);
  assert.equal(isGenericScratchRoot('/var/tmp'), true);
  assert.equal(isGenericScratchRoot(os.tmpdir()), true);
  assert.equal(isGenericScratchRoot(path.join(os.tmpdir(), 'atris-next-room')), false);
});

for (const checkout of ['clone', 'worktree']) {
  test('an adjacent ' + checkout + ' named atris cannot claim sibling projects', () => {
    const { base, repo } = makeTree();
    try {
      const other = path.join(base, 'atris');
      fs.mkdirSync(other);
      if (checkout === 'clone') fs.mkdirSync(path.join(other, '.git'));
      else fs.writeFileSync(path.join(other, '.git'), 'gitdir: ../admin/worktrees/atris\n');
      fs.writeFileSync(path.join(other, 'atris.md'), '# portable instructions\n');
      const sub = path.join(repo, 'app');
      fs.mkdirSync(sub);
      assert.equal(workspaceRoot(sub), repo);
      assert.equal(resolveWorkspaceRoot(repo), repo);
      assert.equal(workspaceRoot(other), other);
      const blank = path.join(base, 'blank');
      fs.mkdirSync(blank);
      assert.equal(workspaceRoot(blank), blank);
      fs.mkdirSync(path.join(blank, 'atris'));
      assert.equal(workspaceRoot(blank), blank);
      // The parent's own explicit business link still defines a workspace.
      fs.mkdirSync(path.join(base, '.atris'));
      fs.writeFileSync(path.join(base, '.atris', 'business.json'), '{"business_id":"bakery"}');
      assert.equal(workspaceRoot(blank), base);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
}

test('Element never reads the parent queue through an adjacent Atris checkout', () => {
  const { base, repo } = makeTree();
  try {
    fs.mkdirSync(path.join(base, 'atris', '.git'), { recursive: true });
    fs.writeFileSync(path.join(base, 'atris', 'atris.md'), '# portable instructions');
    fs.writeFileSync(path.join(base, 'ROADMAP.md'), '## Open loop items\n- [ ] Unrelated project\n');
    fs.writeFileSync(path.join(repo, 'ROADMAP.md'), '## Open loop items\n- [ ] Count orders\n');
    const loops = () => spawnSync(process.execPath, [path.resolve(__dirname, '../bin/atris.js'), 'element', 'loops', '--json'], {
      cwd: repo, encoding: 'utf8', timeout: 15000,
      env: { ...process.env, HOME: path.join(base, 'home'), ATRIS_TASKS_DB: path.join(base, 'local.db'), ATRIS_SKIP_UPDATE_CHECK: '1' },
    });
    const uninitialized = loops();
    assert.equal(uninitialized.status, 1);
    assert.equal(JSON.parse(uninitialized.stdout).error.status, 404);
    assert.doesNotMatch(uninitialized.stdout, /Unrelated project/);
    fs.mkdirSync(path.join(repo, 'atris'));
    const ready = loops();
    assert.equal(ready.status, 0, ready.stderr);
    assert.deepEqual(JSON.parse(ready.stdout).roadmap.open, ['Count orders']);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
