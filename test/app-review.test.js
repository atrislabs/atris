'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { reviewProduct } = require('../lib/app-review');

function fixture(t, metrics = ['events', 'ratings']) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'product-review-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const product = { name: 'Club', slug: 'club', mission: 'Remember a show', metrics };
  fs.writeFileSync(path.join(root, 'atris.product.json'), JSON.stringify(product));
  return { root, file: path.join(root, 'metrics.json') };
}

test('missing optional file yields a measurement plan with no synthetic results', t => {
  const { root, file } = fixture(t);
  const report = reviewProduct(root);
  assert.equal(report.status, 'no_readings');
  assert.deepEqual(report.metrics, {});
  assert.deepEqual(report.missingMetrics, ['events', 'ratings']);
  assert.match(report.recommendations[0], /Create metrics.json/);
  assert.match(report.operatingPlan.join(' '), /measurement plan/);
  assert.match(report.approvalGates.join(' '), /consent/);
  assert.equal(fs.existsSync(file), false);
});

test('zero is measured, duplicates collapse and undeclared fields stay private', t => {
  const { root, file } = fixture(t, ['events', 'ratings', 'events']);
  const raw = '{"events":0,"ratings":4.25,"private":"unrelated-record","accounts":15125}';
  fs.writeFileSync(file, raw);
  const report = reviewProduct(root);
  assert.equal(report.status, 'complete');
  assert.deepEqual(report.metrics, { events: 0, ratings: 4.25 });
  assert.deepEqual(report.missingMetrics, []);
  assert.match(report.recommendations.join(' '), /zero for events/);
  assert.doesNotMatch(JSON.stringify(report), /unrelated-record|15125/);
  assert.deepEqual(JSON.parse(JSON.stringify(report)), report);
  assert.deepEqual(reviewProduct(root), report);
  assert.equal(fs.readFileSync(file, 'utf8'), raw);
});

test('malformed readings stay distinct from omissions and are never coerced', t => {
  const { root, file } = fixture(t, ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']);
  fs.writeFileSync(file, '{"a":null,"b":"private-label","c":1e400,"d":-2,"e":true,"f":[],"g":{}}');
  const report = reviewProduct(root);
  assert.equal(report.status, 'partial');
  assert.deepEqual(report.metrics, { d: -2 });
  assert.deepEqual(report.invalidMetrics, ['a','b','c','e','f','g']);
  assert.deepEqual(report.missingMetrics, ['h']);
  assert.doesNotMatch(JSON.stringify(report), /private-label/);
});

test('only own properties count even with special metric names', t => {
  const { root, file } = fixture(t, ['constructor', '__proto__']);
  fs.writeFileSync(file, '{"__proto__":2}');
  const report = reviewProduct(root);
  assert.deepEqual(report.missingMetrics, ['constructor']);
  assert.equal(report.metrics['__proto__'], 2);
});

test('empty declarations prompt an outcome decision', t => {
  const { root } = fixture(t, []);
  const report = reviewProduct(root);
  assert.equal(report.status, 'needs_metrics');
  assert.match(report.recommendations[0], /outcome/);
});

test('rejects malformed or indirect inputs with no raw file contents in parse errors', t => {
  const { root, file } = fixture(t);
  fs.writeFileSync(file, 'bad-secret');
  assert.throws(() => reviewProduct(root), { message: 'Invalid JSON in metrics.json' });
  fs.writeFileSync(file, '[]');
  assert.throws(() => reviewProduct(root), /JSON object/);
  fs.unlinkSync(file);
  fs.symlinkSync('atris.product.json', file);
  assert.throws(() => reviewProduct(root), /regular file/);
  const manifest = path.join(root, 'atris.product.json');
  fs.writeFileSync(manifest, '{}');
  assert.throws(() => reviewProduct(root), /name/);
  fs.unlinkSync(manifest);
  assert.throws(() => reviewProduct(root), /Missing atris.product.json/);
});
