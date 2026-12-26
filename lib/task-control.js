'use strict';

// Optional negative control for one focused Node regression test. The caller
// supplies a trusted, deliberately broken copy. Never mutate either checkout.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');

function controlProbe(command, root, controlRoot, timeout) {
  const match = /^node --test ([a-zA-Z0-9_.][a-zA-Z0-9_./-]*\.(?:c|m)?js)$/.exec(command);
  const invalid = reason => ({ passed: false, reason });
  if (!match) return invalid('Use node --test with one relative test file for a control.');
  try {
    const file = match[1];
    const live = fs.realpathSync(root);
    const other = fs.realpathSync(controlRoot);
    if (live === other) return invalid('Choose a separate copy with the defect present.');
    const fingerprint = dir => {
      const source = fs.realpathSync(path.resolve(dir, file));
      if (!source.startsWith(dir + path.sep) || !fs.statSync(source).isFile()) throw new Error();
      return createHash('sha256').update(fs.readFileSync(source)).digest('hex');
    };
    const digest = fingerprint(live);
    if (digest !== fingerprint(other)) return invalid('Use identical tests in both copies.');
    return { run(result) {
      const good = result.stdout || '';
      const name = good.match(/^ok 1 - (.+)$/m)?.[1];
      if (!name || !/^# tests 1$/m.test(good) || !/^# pass 1$/m.test(good)) {
        return invalid('Run one passing test without skips or subtests.');
      }
      const bad = spawnSync(process.execPath, ['--test', '--test-reporter=tap', file], {
        cwd: other, timeout, encoding: 'utf8', env: require('./auto-accept-certified').verifyCommandEnv(),
      });
      const text = bad.stdout || '';
      const asserted = !bad.error && !bad.signal && bad.status === 1 &&
        text.match(/^not ok 1 - (.+)$/m)?.[1] === name &&
        /^# tests 1$/m.test(text) && /^# fail 1$/m.test(text) &&
        /^  code: 'ERR_ASSERTION'$/m.test(text);
      try {
        if (fingerprint(live) !== digest || fingerprint(other) !== digest) return invalid('Test changed during verification.');
      } catch { return invalid('Test disappeared during verification.'); }
      if (!asserted) return invalid(bad.status === 0
        ? 'The same test passed on the broken copy. Check the behavior that should change.'
        : 'The control must fail the same test with an assertion. Check the setup in both copies.');
      return { passed: true, test: name, test_sha256: digest, exit: bad.status, root: other };
    }};
  } catch { return invalid('The test must exist inside both checkouts.'); }
}
module.exports = { controlProbe };
