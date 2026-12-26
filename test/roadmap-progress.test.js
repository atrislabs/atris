'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { project } = require('./helpers/feed-project');
const moves = require('../lib/next-moves');
const { loopSnapshot, loopLines } = require('../lib/element-loops');

function setup(t) {
  const {root,env} = project(t);
  const file = path.join(root,'ROADMAP.md');
  const cli = (...args) => {
    const result = spawnSync(process.execPath,[path.resolve(__dirname,'../bin/atris.js'),...args,'--json'],
      {cwd:root,env,encoding:'utf8',timeout:15000});
    assert.equal(result.status,0,result.stderr);
    return JSON.parse(result.stdout);
  };
  return {root,file,cli,view:()=>loopSnapshot(root,env),save:text=>fs.writeFileSync(file,text)};
}

test('missing, unreadable and empty roadmaps never report a finished count', t => {
  const {file,view,save,cli} = setup(t);
  assert.equal(cli('element','loops').remaining,null);
  assert.equal(view().roadmap_source,'missing');
  fs.mkdirSync(file);
  assert.equal(view().roadmap_source,'unreadable');
  fs.rmdirSync(file);
  save('# Notes\n- [x] Example');
  assert.equal(view().roadmap_source,'unrecognized');
  save('## Open loop items\n## Later\n- [ ] Not part of this queue');
  assert.equal(view().roadmap_source,'empty');
  assert.equal(view().remaining,null);
  assert.equal(cli('loop','report').remaining,null);
  save('## Open loop items\n- [x] Reviewed\n');
  assert.equal(view().remaining,0);
  assert.equal(view().roadmap_source,'ready');
  assert.match(loopLines(view()).join(' '), /marked done · proof not checked here/);
});

test('an unrecognized checkbox cannot make the known rows look complete', t => {
  const {view,save,cli} = setup(t);
  save('## Open loop items\n- [x] Reviewed\n- [?] Awaiting review\n');
  assert.equal(view().remaining,null);
  assert.equal(view().roadmap_source,'incomplete');
  assert.doesNotMatch(loopLines(view()).join(' '), /0 left of/);
  assert.equal(cli('loop','report').roadmap_source,'incomplete');
});

test('the picker, claim, add and progress views ignore fenced examples and neighboring sections', t => {
  const {root,file,view,save} = setup(t);
  const source = ['# Project','~~~md','## Open loop items','- [ ] Example','~~~','## Open loop items',
    '```markdown','- [ ] Real job','## Example','```','### Current','- [ ] Real job','- [~] Started',
    '## Later','- [ ] Deferred'].join('\r\n');
  save(source);
  assert.equal(moves.pickRoadmapSeed(root).title,'Real job');
  assert.equal(moves.claimRoadmapItem(root,'Example'),false);
  assert.equal(moves.claimRoadmapItem(root,'Real job'),true);
  assert.equal(fs.readFileSync(file,'utf8'),source.replace('Current\r\n- [ ]','Current\r\n- [~]'));
  assert.equal(moves.addRoadmapItem(root,'Example').added,true);
  assert.deepEqual(view().roadmap,{open:['Example'],claimed:['Real job','Started'],done:[]});
  assert.equal(view().remaining,3);
});

test('duplicate queues and unclosed examples cannot absorb new work', t => {
  const {root,file,view,save} = setup(t);
  for (const source of [
    '## Open loop items\n- [ ] Deploy\n## Open loop items\n- [ ] Check',
    '~~~md\n## Open loop items\n- [ ] Deploy',
  ]) {
    save(source);
    assert.equal(view().remaining,null);
    assert.equal(moves.addRoadmapItem(root,'New work').added,false);
    assert.equal(moves.claimRoadmapItem(root,'Deploy'),false);
    assert.equal(fs.readFileSync(file,'utf8'),source);
  }
  save('# Project\n## Open loop items');
  assert.equal(moves.addRoadmapItem(root,'New work').added,true);
  assert.deepEqual(view().roadmap.open,['New work']);
});

test('comments never supply work and claiming edits only the visible checkbox', t => {
  const { root, file, view, save } = setup(t);
  const source = ['<!--', '## Open loop items', '- [ ] Hidden', '-->', '## Open loop items',
    '~~~', '<!--', '~~~', '<!-- old plan', '- [ ] Real job', '~~~', '-->',
    '- [ ] Real job <!-- private note -->', '- [~] Started'].join('\r\n');
  save(source);
  assert.deepEqual(view().roadmap, { open: ['Real job'], claimed: ['Started'], done: [] });
  assert.equal(moves.claimRoadmapItem(root, 'Real job'), true);
  assert.equal(fs.readFileSync(file, 'utf8'), source.replace('[ ] Real job <!--', '[~] Real job <!--'));
  const literal = 'Document the `<!--` marker';
  assert.equal(moves.addRoadmapItem(root, literal).added, true);
  assert.equal(moves.addRoadmapItem(root, 'Oops <!--').added, false);
  assert.deepEqual(view().roadmap.open, [literal]);
  save('## Open loop items\n- [x] Verified\n<!--\n- [ ] Hidden');
  assert.equal(view().remaining, null);
  assert.equal(moves.claimRoadmapItem(root, 'Hidden'), false);
  assert.equal(moves.addRoadmapItem(root, 'Another task').added, false);
});

test('matching live roadmap entries point to source lines without leaking titles or merging work', t => {
  const {root,file,view,save,cli} = setup(t);
  const source = ['# Plan','','## Open loop items','~~~','- [ ] Check orders','~~~',
    '- [ ] Check   orders','- [x] Check orders','<!-- hidden -->','- [~] CHECK orders',
    '- [ ] password=example_secret_123456789','- [~] password=example_secret_123456789',
    '- [ ] password=example_secret_987654321','## Later','- [ ] Check orders'].join('\r\n');
  save(source);
  const snapshot = cli('element','loops');
  assert.equal(snapshot.remaining,5);
  assert.deepEqual(snapshot.roadmap_matches,[[7,10],[11,12]]);
  assert.doesNotMatch(JSON.stringify(snapshot),/example_secret/);
  assert.match(loopLines(snapshot).join(' '),/ROADMAP.md lines 7, 10/);
  assert.deepEqual(cli('loop','report').roadmap_matches,snapshot.roadmap_matches);
  assert.equal(fs.readFileSync(file,'utf8'),source);
  save('## Open loop items\n- [ ] Check   orders\n- [x] Check orders');
  assert.equal(moves.addRoadmapItem(root,'CHECK orders').added,false);
  assert.deepEqual(view().roadmap_matches,[]);
  assert.equal(moves.claimRoadmapItem(root,'Check orders'),true);
  assert.equal(moves.addRoadmapItem(root,'Check orders').added,true);
  assert.deepEqual(view().roadmap_matches,[[3,4]]);
});

test('a malformed section boundary cannot turn unfinished work into zero remaining', t => {
  const {root,save,view} = setup(t);
  save('## Open loop items\n- [x] Done\n##Next\n- [ ] Unverified');
  assert.equal(view().remaining,null);
  assert.equal(view().roadmap_source,'incomplete');
  assert.equal(moves.pickRoadmapSeed(root),null);
  assert.equal(moves.addRoadmapItem(root,'Another task').added,false);
  save('## Open loop items\n- [x] Done\n### Next\n- [ ] Unverified');
  assert.equal(view().remaining,1);
  assert.equal(moves.pickRoadmapSeed(root).title,'Unverified');
});

test('an incomplete roadmap stays visible but cannot supply or claim work', t => {
  const { root, file, save, view } = setup(t);
  for (const tail of ['- [?] Needs review', '##Later', '<!-- unfinished note', '~~~']) {
    const source = '## Open loop items\n- [ ] Ship orders\n' + tail;
    save(source);
    assert.equal(view().roadmap_source, 'incomplete');
    assert.deepEqual(view().roadmap.open, ['Ship orders']);
    assert.deepEqual(moves.readRoadmapOpenItems(root), []);
    assert.equal(moves.pickRoadmapSeed(root), null);
    assert.equal(moves.claimRoadmapItem(root, 'Ship orders'), false);
    assert.equal(fs.readFileSync(file, 'utf8'), source);
  }
});

test('a linked roadmap cannot supply goals or redirect add and claim into another project', t => {
  const { root, file, view } = setup(t);
  const other = setup(t);
  const source = '## Open loop items\n- [ ] Other project\n';
  other.save(source);
  fs.symlinkSync(other.file, file);
  assert.equal(view().remaining, null);
  assert.deepEqual(view().roadmap.open, []);
  assert.equal(moves.pickRoadmapSeed(root), null);
  assert.equal(moves.claimRoadmapItem(root, 'Other project'), false);
  assert.equal(moves.addRoadmapItem(root, 'New task').added, false);
  assert.equal(fs.readFileSync(other.file, 'utf8'), source);
  fs.unlinkSync(other.file);
  assert.equal(moves.addRoadmapItem(root, 'New task').added, false);
  assert.equal(fs.existsSync(other.file), false);
});

test('roadmap edits leave competing claims, newer content and hard links alone', t => {
  const { root, file, save } = setup(t);
  const source = '## Open loop items\n- [ ] Ship orders\n';
  save(source);
  const lock = require('../lib/file-lock').acquireFileLock(file + '.lock');
  try {
    assert.equal(moves.claimRoadmapItem(root, 'Ship orders'), false);
    assert.equal(moves.addRoadmapItem(root, 'Other work').added, false);
    assert.equal(fs.readFileSync(file, 'utf8'), source);
  } finally { lock.release(); }
  const queue = require('../lib/roadmap-queue');
  const newer = source + '- [ ] Check returns\n';
  save(newer);
  assert.equal(queue.save(file, source, 'obsolete'), false);
  assert.equal(queue.save(file, undefined, 'new file'), false);
  assert.equal(fs.readFileSync(file, 'utf8'), newer);
  fs.linkSync(file, file + '.copy');
  assert.equal(moves.claimRoadmapItem(root, 'Ship orders'), false);
  assert.equal(fs.readFileSync(file + '.copy', 'utf8'), newer);
});
