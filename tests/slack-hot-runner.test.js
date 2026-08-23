const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const packageJson = require('../package.json');
const { planCommercialActions } = require('../src/action-planner');
const { createDesiredStateHash } = require('../src/effect-executor');
const { InMemoryEffectStore } = require('../src/in-memory-effect-store');
const { normalizeLead } = require('../src/lead-input');
const { qualifyLead } = require('../src/pipeline');
const { SlackClientError } = require('../src/slack-client');
const {
  EXPECTED_ALERT_EFFECT_KEY,
  EXPECTED_ALERT_STATE_HASH,
  buildSlackMessagePreview,
  buildSafeRunnerFailure,
  runSlackHotAlertIntegration,
} = require('../scripts/slack-hot-alert-integration');

const root = path.join(__dirname, '..');
const readLead = () => JSON.parse(fs.readFileSync(path.join(root, 'examples', 'lead-hot-hubspot.json'), 'utf8'));
const zeroAi = { purchase_intent: 0, problem_fit: 0, clarity: 0, urgency_evidence: 0, confidence: 0.9, rationale: 'Synthetic deterministic Slack HOT baseline.' };
const plan = () => { const lead = readLead(); return planCommercialActions(normalizeLead(lead), qualifyLead(lead, zeroAi)); };
const env = (overrides = {}) => ({
  SLACK_BOT_TOKEN: 'xoxb-test',
  SLACK_HOT_ALERT_CHANNEL_ID: 'C12345678',
  SLACK_EXPECTED_TEAM_ID: 'T12345678',
  SLACK_TIMEOUT_MS: '30000',
  SLACK_ALLOW_REAL_WRITES: 'true',
  POSTGRES_TEST_URL: 'postgresql://test:test@127.0.0.1:55433/slack_runner_test',
  ...overrides,
});

async function preparedStore() {
  const store = new InMemoryEffectStore();
  const currentPlan = plan();
  const references = ['hubspot:contacts:101', 'hubspot:deals:202', 'hubspot:tasks:303'];
  for (let index = 0; index < currentPlan.effects.length; index += 1) {
    const effect = currentPlan.effects[index];
    const hash = createDesiredStateHash(effect);
    await store.prepare(effect, hash);
    if (index < 3) {
      const claim = await store.claim(effect.effect_key, [], hash);
      await store.markSucceeded(effect.effect_key, claim.execution_token, references[index]);
    }
  }
  return store;
}

function dependencies(store, calls, clientOverrides = {}) {
  const client = {
    async verifyWorkspace() { calls.push('auth.test'); return { team_id: 'T12345678' }; },
    async chatPostMessage() { calls.push('chat.postMessage'); return { external_reference: 'slack:messages:C12345678:1234567890.123456' }; },
    ...clientOverrides,
  };
  return {
    createSlackClient() { calls.push('client'); return client; },
    createPool() {
      calls.push('pool');
      return {
        query: async () => { calls.push('pool.query'); return { rows: [{ ok: 1 }] }; },
        end: async () => calls.push('pool.end'),
      };
    },
    runPostgresMigrations: async () => calls.push('migrations'),
    createStore: () => store,
  };
}

async function diagnosticFor(options, failureEnv = env()) {
  try {
    await runSlackHotAlertIntegration(options);
  } catch (error) {
    return buildSafeRunnerFailure(error, failureEnv);
  }
  assert.fail('runner was expected to fail');
}

function assertClosedDiagnostic(diagnostic, stage, code, writes = true) {
  assert.deepEqual(diagnostic, {
    status: 'failed',
    real_writes_authorized: writes,
    runner_stage: stage,
    internal_error_code: code,
  });
}

test('runner command and fixture are fixed with no CLI-controlled identities', () => {
  assert.equal(packageJson.scripts['test:slack:hot'], 'node --env-file=.env scripts/slack-hot-alert-integration.js');
  const source = fs.readFileSync(path.join(root, 'scripts', 'slack-hot-alert-integration.js'), 'utf8');
  assert.match(source, /lead-hot-hubspot\.json/);
  assert.doesNotMatch(source, /process\.argv|createHubSpot|adapters:\s*\{\s*crm/);
  assert.equal(EXPECTED_ALERT_EFFECT_KEY, 'effect:v1:a06609e395710fae55f527cbe550b8aafcd616d13873c2e115164f1454adef03');
  assert.equal(EXPECTED_ALERT_STATE_HASH, 'state:v1:08d6d91c42bb11ee3bc76ed822dd9f165eb9a0eba56c54bf4db714ab5c8074ea');
});

test('runner rejects writes=false and invalid configuration before any fetch', async () => {
  for (const unsafeEnv of [env({ SLACK_ALLOW_REAL_WRITES: 'false' }), env({ SLACK_HOT_ALERT_CHANNEL_ID: 'unsafe' })]) {
    let calls = 0;
    await assert.rejects(runSlackHotAlertIntegration({ env: unsafeEnv, dependencies: { createSlackClient() { calls += 1; } } }), /Slack/i);
    assert.equal(calls, 0);
  }
});

test('workspace mismatch aborts before PostgreSQL or adapters', async () => {
  const calls = [];
  const diagnostic = await diagnosticFor(
    { env: env(), dependencies: dependencies(null, calls, { async verifyWorkspace() { calls.push('auth.test'); throw new SlackClientError('slack_workspace_mismatch'); } }) },
  );
  assertClosedDiagnostic(diagnostic, 'slack_authentication', 'slack_workspace_mismatch');
  assert.deepEqual(calls, ['client', 'auth.test']);
});

test('runner executes only sales after CRM ledger dependencies are suppressed', async () => {
  const calls = [];
  const store = await preparedStore();
  const report = await runSlackHotAlertIntegration({ env: env(), dependencies: dependencies(store, calls) });
  assert.equal(report.provider, 'slack');
  assert.equal(report.real_writes_authorized, true);
  assert.equal(report.external_lead_id, 'lead_demo_hot_hubspot_001');
  assert.equal(report.effects[3].external_reference, 'slack:messages:C12345678:1234567890.123456');
  assert.deepEqual(report.effects.slice(0, 3).map((effect) => effect.execution_action), ['suppressed_unchanged', 'suppressed_unchanged', 'suppressed_unchanged']);
  assert.deepEqual(calls, ['client', 'auth.test', 'pool', 'pool.query', 'migrations', 'auth.test', 'chat.postMessage', 'pool.end']);
  assert.doesNotMatch(JSON.stringify(report), /@|phone|rationale|xoxb|Authorization|postgresql:/i);
});

test('runner rejects unexpected fixture identity or desired hash before execution', async () => {
  const store = await preparedStore();
  for (const mutate of [
    (lead) => { lead.external_lead_id = 'lead_unexpected_001'; },
    (lead) => { lead.company_name = 'Changed synthetic company'; },
  ]) {
    const lead = readLead(); mutate(lead);
    let executed = 0;
    const diagnostic = await diagnosticFor({ env: env(), dependencies: {
      ...dependencies(store, []), readFixture: () => lead,
      executeActionPlan: async () => { executed += 1; },
    } });
    assertClosedDiagnostic(
      diagnostic,
      'plan_reconstruction',
      'slack_runner_plan_reconstruction_failed',
    );
    assert.equal(executed, 0);
  }
});

test('runner never recovers or executes a terminal alert automatically', async () => {
  const store = await preparedStore();
  const currentPlan = plan();
  const alert = currentPlan.effects[3];
  const claim = await store.claim(alert.effect_key, alert.depends_on.map((effectKey, index) => ({
    effect_key: effectKey,
    operation: 'upsert',
    desired_state_hash: createDesiredStateHash(currentPlan.effects[index]),
  })), createDesiredStateHash(alert));
  await store.markFailed(alert.effect_key, claim.execution_token, { retryable: false, internal_error_code: 'adapter_not_configured' });
  let posts = 0;
  const diagnostic = await diagnosticFor({
    env: env(),
    dependencies: dependencies(store, [], { async chatPostMessage() { posts += 1; } }),
  });
  assertClosedDiagnostic(
    diagnostic,
    'ledger_validation',
    'slack_runner_ledger_validation_failed',
  );
  assert.equal(posts, 0);
  assert.equal((await store.get(alert.effect_key)).status, 'failed_terminal');
});

test('runner reports closed pre-claim stages without exposing arbitrary failures', async () => {
  const secret = 'xoxb-super-secret postgres://user:password@127.0.0.1/db';
  const baseStore = await preparedStore();
  const cases = [
    {
      expected: ['configuration', 'slack_runner_configuration_failed', false],
      options: { env: env({ SLACK_ALLOW_REAL_WRITES: 'false' }), dependencies: {} },
    },
    {
      expected: ['slack_authentication', 'slack_runner_authentication_failed', true],
      options: {
        env: env(),
        dependencies: dependencies(baseStore, [], {
          async verifyWorkspace() { throw new Error(secret); },
        }),
      },
    },
    {
      expected: ['postgres_guard', 'slack_runner_postgres_guard_failed', true],
      options: {
        env: env({ POSTGRES_TEST_URL: 'postgresql://user:password@remote.example/unsafe' }),
        dependencies: dependencies(baseStore, []),
      },
    },
    {
      expected: ['postgres_connection', 'slack_runner_postgres_connection_failed', true],
      options: {
        env: env(),
        dependencies: {
          ...dependencies(baseStore, []),
          createPool: () => ({
            query: async () => { throw new Error(secret); },
            end: async () => {},
          }),
        },
      },
    },
    {
      expected: ['migration_verification', 'slack_runner_migration_verification_failed', true],
      options: {
        env: env(),
        dependencies: {
          ...dependencies(baseStore, []),
          runPostgresMigrations: async () => { throw new Error(secret); },
        },
      },
    },
    {
      expected: ['fixture_loading', 'slack_runner_fixture_loading_failed', true],
      options: {
        env: env(),
        dependencies: {
          ...dependencies(baseStore, []),
          readFixture: () => { throw new Error(secret); },
        },
      },
    },
    {
      expected: ['plan_reconstruction', 'slack_runner_plan_reconstruction_failed', true],
      options: {
        env: env(),
        dependencies: {
          ...dependencies(baseStore, []),
          buildCanonicalPlan: () => { throw new Error(secret); },
        },
      },
    },
    {
      expected: ['store_construction', 'slack_runner_store_construction_failed', true],
      options: {
        env: env(),
        dependencies: {
          ...dependencies(baseStore, []),
          createStore: () => { throw new Error(secret); },
        },
      },
    },
    {
      expected: ['ledger_validation', 'slack_runner_ledger_validation_failed', true],
      options: {
        env: env(),
        dependencies: {
          ...dependencies(baseStore, []),
          createStore: () => ({ get: async () => { throw new Error(secret); } }),
        },
      },
    },
    {
      expected: ['executor_entry', 'slack_runner_executor_entry_failed', true],
      options: {
        env: env(),
        dependencies: {
          ...dependencies(baseStore, []),
          executeActionPlan: async () => { throw new Error(secret); },
        },
      },
    },
  ];

  for (const item of cases) {
    const diagnostic = await diagnosticFor(item.options, item.options.env);
    assertClosedDiagnostic(diagnostic, ...item.expected);
    const serialized = JSON.stringify(diagnostic);
    assert.equal(serialized.includes(secret), false);
    assert.equal(serialized.includes('password'), false);
    assert.equal(serialized.includes('stack'), false);
  }
});

test('unknown and getter-hostile failures collapse to the closed fallback', () => {
  const hostile = new Proxy(new Error('xoxb-secret provider body'), {
    get() { throw new Error('must not escape'); },
    getPrototypeOf() { throw new Error('must not escape'); },
    ownKeys() { throw new Error('must not escape'); },
  });
  const diagnostic = buildSafeRunnerFailure(hostile, env());
  assertClosedDiagnostic(diagnostic, 'unknown', 'slack_runner_failed');
  assert.equal(JSON.stringify(diagnostic).includes('secret'), false);
});

test('runner authentication preserves safe Slack classifications only', async () => {
  for (const code of [
    'slack_authentication_error',
    'slack_permission_error',
    'slack_rate_limit_error',
    'slack_invalid_response',
    'slack_provider_error',
  ]) {
    const store = await preparedStore();
    const diagnostic = await diagnosticFor({
      env: env(),
      dependencies: dependencies(store, [], {
        async verifyWorkspace() { throw new SlackClientError(code); },
      }),
    });
    assertClosedDiagnostic(diagnostic, 'slack_authentication', code);
  }
});

test('runner diagnostics are data-independent for equivalent secret failures', async () => {
  const diagnostics = [];
  for (const message of [
    'xoxb-first-secret provider body',
    'postgresql://user:second-password@127.0.0.1/private_test',
  ]) {
    const store = await preparedStore();
    diagnostics.push(await diagnosticFor({
      env: env(),
      dependencies: dependencies(store, [], {
        async verifyWorkspace() { throw new Error(message); },
      }),
    }));
  }
  assert.deepEqual(diagnostics[0], diagnostics[1]);
  assertClosedDiagnostic(
    diagnostics[0],
    'slack_authentication',
    'slack_runner_authentication_failed',
  );
});

test('pre-claim diagnostic wrapping does not mutate the store or invoke recovery', async () => {
  const store = await preparedStore();
  const before = await store.snapshot();
  let recoveryCalls = 0;
  store.recoverFailedTerminal = async () => { recoveryCalls += 1; };
  const diagnostic = await diagnosticFor({
    env: env(),
    dependencies: {
      ...dependencies(store, []),
      executeActionPlan: async () => { throw new Error('sensitive executor detail'); },
    },
  });
  assertClosedDiagnostic(
    diagnostic,
    'executor_entry',
    'slack_runner_executor_entry_failed',
  );
  assert.deepEqual(await store.snapshot(), before);
  assert.equal(recoveryCalls, 0);
});

test('local preview separates channel and contains only approved HOT data', async () => {
  const currentPlan = plan();
  const store = await preparedStore();
  const preview = await buildSlackMessagePreview({ plan: currentPlan, store, channelId: 'C12345678' });
  assert.equal(preview.channel_id, 'C12345678');
  assert.equal(preview.message.metadata.event_payload.effect_key, EXPECTED_ALERT_EFFECT_KEY);
  assert.match(preview.message.text, /Score: 75\/100/);
  assert.match(preview.message.text, /HubSpot Contact: 101/);
  assert.match(preview.message.text, /HubSpot Deal: 202/);
  assert.doesNotMatch(JSON.stringify(preview), /@|phone|rationale|message.*prospect/i);
});
