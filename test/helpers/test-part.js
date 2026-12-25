// Splits one big test file across parallel CI shards. node --test shards by
// file, so commands.test.js (400+ tests, one process) used to set the pace
// for every merge. With ATRIS_TEST_SPLIT set (CI), the file keeps part 1 and
// test/commands.part-N.test.js run the rest, round-robin by test order.
// Unset (local runs), the file runs every test and the part files run none.
//
// `first` keeps the tests whose names match it together as part 1, and the
// other parts share the rest. Use it for tests that reuse one slow
// measurement, or for one test that takes as long as a whole part. A name
// that stops matching only changes the balance: every test still runs once.
const nodeTest = require('node:test');

function splitTests(defaultPart, { first } = {}) {
  const part = global.__atrisTestPart || (process.env.ATRIS_TEST_SPLIT ? defaultPart : null);
  if (!part) return nodeTest;
  const [index, total] = part.split('/').map(Number);
  let seen = 0;
  let inside = false;
  const mine = (name) => {
    // A describe block goes to one part whole, with everything in it.
    if (inside) return true;
    if (!first) return seen++ % total === index - 1;
    if (first.test(String(name))) return index === 1;
    return seen++ % (total - 1) === index - 2;
  };
  const test = (...args) => (mine(args[0]) ? nodeTest(...args) : undefined);
  const block = (register) => (...args) => {
    if (!mine(args[0])) return undefined;
    return register(...args.map((arg) => (typeof arg !== 'function' ? arg : (...given) => {
      const outer = inside;
      inside = true;
      try { return arg(...given); } finally { inside = outer; }
    })));
  };
  return Object.assign(test, nodeTest, { describe: block(nodeTest.describe), suite: block(nodeTest.suite) });
}

function runPart(file, part) {
  if (!process.env.ATRIS_TEST_SPLIT) return;
  global.__atrisTestPart = part;
  require(file);
}

module.exports = { runPart, splitTests };
