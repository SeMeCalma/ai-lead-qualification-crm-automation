const assert = require('node:assert/strict');
const test = require('node:test');

const packageJson = require('../package.json');

test('opt-in provider runners are not auto-discovered by node --test', () => {
  assert.equal(packageJson.scripts.test, 'node --test');
  for (const scriptName of ['test:openai', 'test:ollama', 'eval:ollama']) {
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
