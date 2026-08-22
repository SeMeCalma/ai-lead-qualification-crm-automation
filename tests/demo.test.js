const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');

test('local demo prints auditable scores without unnecessary PII', () => {
  const result = spawnSync(
    process.execPath,
    [path.join(__dirname, '..', 'scripts', 'demo.js')],
    { encoding: 'utf8' },
  );

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Lead ID/);
  assert.match(result.stdout, /Deterministic/);
  assert.match(result.stdout, /Effective AI/);
  assert.match(result.stdout, /Category/);
  assert.match(result.stdout, /Status/);
  assert.match(result.stdout, /lead_demo_hot_001/);
  assert.match(result.stdout, /lead_demo_warm_001/);
  assert.match(result.stdout, /lead_demo_cold_001/);
  assert.doesNotMatch(result.stdout, /@/);
  assert.doesNotMatch(result.stdout, /Laura|Mateo|Sofía|NovaTech|Altura|Lumen/);
});

