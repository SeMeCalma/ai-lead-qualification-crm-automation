const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');

test('effect executor demo documents process scope without exposing PII', () => {
  const result = spawnSync(
    process.execPath,
    [path.join(__dirname, '..', 'scripts', 'effect-executor-demo.js')],
    { encoding: 'utf8' },
  );

  assert.equal(result.status, 0, result.stderr);
  assert.match(
    result.stdout,
    /Process-scoped in-memory idempotency; not durable idempotency\./,
  );
  for (const scenario of [
    'normal_and_duplicate',
    'retryable_recovery',
    'warm_to_hot',
    'new_store_history_loss',
  ]) {
    assert.match(result.stdout, new RegExp(scenario));
  }
  assert.doesNotMatch(result.stdout, /@|Laura|Mateo|Sofía|Authorization/);
  assert.doesNotMatch(result.stdout, /"message"|"rationale"|"payload"/);
});
