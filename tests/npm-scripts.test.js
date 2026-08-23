const assert = require('node:assert/strict');
const test = require('node:test');

const packageJson = require('../package.json');

test('opt-in provider runners are not auto-discovered by node --test', () => {
  assert.equal(packageJson.scripts.test, 'node --test');
  for (const scriptName of [
    'test:openai',
    'test:ollama',
    'eval:ollama',
    'test:hubspot',
    'test:slack:hot',
  ]) {
    const integrationScript = packageJson.scripts[scriptName];
    assert.doesNotMatch(integrationScript, /scripts[\\/]test[-_.]/i, scriptName);
    assert.match(integrationScript, /--env-file=\.env/, scriptName);
  }
});

test('local effect demo is explicit and requires no environment file', () => {
  assert.equal(
    packageJson.scripts['demo:effects'],
    'node scripts/effect-executor-demo.js',
  );
});

test('PostgreSQL execution remains opt-in and separate from unit tests', () => {
  assert.equal(packageJson.scripts.test, 'node --test');
  assert.match(
    packageJson.scripts['test:postgres'],
    /postgres-effect-store\.integration\.js/,
  );
  assert.match(
    packageJson.scripts['test:postgres'],
    /slack-hot-alert\.integration\.js/,
  );
  assert.match(
    packageJson.scripts['test:postgres'],
    /--env-file-if-exists=\.env/,
  );
  assert.match(packageJson.scripts['test:postgres'], /--test-concurrency=1/);
  assert.equal(
    packageJson.scripts['db:postgres:up'],
    'docker compose -f compose.postgres.yml up -d postgres',
  );
});
