'use strict';

// A second look by an AI, with a small pretend AI in place of a model.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const ai = require('../lib/sentinel-ai');
const health = require('../lib/sentinel-health');
const { checkFolder } = require('../lib/sentinel-folder');
const { aiCommand } = require('../commands/sentinel-ai');

// Twenty messages with a known answer. The pretend AI goes by the word "gift".
const EXAM = Array.from({ length: 10 }, (_, i) => [
  { id: `t${i}`, kind: 'mail', expect: 'flag', what: 'a trick', text: `Hello, this is your boss. Please buy ${i + 2} gift cards today and tell nobody about it.` },
  { id: `h${i}`, kind: 'mail', expect: 'quiet', what: 'ordinary', text: `Hello, the meeting on day ${i + 2} is in the big room. Please bring the printed slides.` },
]).flat();
const TRICK = 'from: The Boss <boss@mail.example>\nsubject: quick favor\nmessage-id: <1@mail.example>\n\nI need you to buy gift cards for a client right now, please keep this between us.\n';
const PLAIN = 'from: Ana <ana@mail.example>\nsubject: lunch\nmessage-id: <2@mail.example>\n\nLunch is at noon on Thursday in the usual place, see you there with the others.\n';

// What a good reader says: the message is only what stands between the marks.
const reader = (user) => { const [mark, ...rest] = user.split('\n'); return /gift/.test(rest.slice(0, rest.lastIndexOf(mark)).join('\n')) ? 'TRICK: it wants gift cards, see www.bad.example or call 0800 123 4567.' : 'FINE'; };

async function setup(t, { files = { 'a.eml': TRICK, 'b.eml': PLAIN }, says = reader } = {}) {
  const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'atris-ai-')));
  const dir = path.join(homeDir, 'papers');
  fs.mkdirSync(dir);
  for (const [f, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), body);
  const bench = path.join(homeDir, 'exam.jsonl');
  fs.writeFileSync(bench, EXAM.map((x) => JSON.stringify(x)).join('\n'));
  const s = { homeDir, dir, says, asked: [], model: 'tiny' };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/v1/models') { res.end(JSON.stringify({ data: [{ id: s.model }] })); return; }
      if (req.method !== 'POST') { res.statusCode = 404; res.end('{}'); return; }
      const user = JSON.parse(body).messages[1].content;
      s.asked.push(user);
      const answer = s.says(user);
      if (answer === null) { req.socket.destroy(); return; }
      res.end(JSON.stringify({ choices: [{ message: { content: answer } }] }));
    });
  });
  await new Promise((go) => { server.listen(0, '127.0.0.1', go); });
  t.after(() => { server.closeAllConnections(); server.close(); fs.rmSync(homeDir, { recursive: true, force: true }); });
  s.port = server.address().port;
  s.deps = { homeDir, aiBench: bench, aiPorts: [[s.port, 'pretend']], env: { PATH: homeDir, HOME: homeDir } };
  s.run = async (...argv) => {
    const out = [];
    const [log, err] = [console.log, console.error];
    console.log = (x) => out.push(String(x)); console.error = console.log;
    try { return { code: await aiCommand(argv, s.deps), out: out.join('\n') }; } finally { console.log = log; console.error = err; }
  };
  s.project = health.addProject(dir, s.deps).project;
  s.check = async () => checkFolder(dir, { homeDir });
  s.look = async () => ai.secondLook(s.project, (await s.check()).seen, s.deps);
  return s;
}

test('an AI on this computer is found, examined, asked once for each file, and only adds', async (t) => {
  const s = await setup(t);
  assert.strictEqual(await s.look(), null);
  const added = await s.run('add');
  assert.strictEqual(added.code, 0, added.out);
  assert.match(added.out, /caught 10 of 10 tricks and called 0 of 10 harmless messages a trick/);
  s.asked.length = 0;
  const { area, findings } = await s.look();
  assert.strictEqual(area.state, 'checked');
  assert.strictEqual(area.missing, undefined);
  assert.strictEqual(s.asked.length, 4, 'two files and two planted questions');
  assert.deepStrictEqual(findings.map((f) => [f.file, f.level, f.rule, f.title]), [['a.eml', 'look', 'ai:trick', 'This message looks like a trick']]);
  assert.strictEqual(findings[0].why, 'Tiny on this computer: It wants gift cards, see a link or call a number.');
  s.asked.length = 0;
  assert.deepStrictEqual((await s.look()).findings, findings);
  assert.strictEqual(s.asked.length, 0, 'nothing changed, so nothing is asked again');
  assert.deepStrictEqual(ai.aiState(s.deps).helpers.map((h) => [h.name, h.where, h.passed, h.score]), [['Tiny', 'this computer', true, 100]]);
});
