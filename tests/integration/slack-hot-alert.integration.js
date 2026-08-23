const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { before, beforeEach, after, test } = require('node:test');
const { Pool } = require('pg');

const { planCommercialActions } = require('../../src/action-planner');
const { createDesiredStateHash, executeActionPlan } = require('../../src/effect-executor');
const { normalizeLead } = require('../../src/lead-input');
const { qualifyLead } = require('../../src/pipeline');
const { assertLocalTestDatabaseUrl } = require('../../src/postgres-config');
const { PostgresEffectRecovery } = require('../../src/postgres-effect-recovery');
const { PostgresEffectStore } = require('../../src/postgres-effect-store');
const { runPostgresMigrations } = require('../../src/postgres-migrations');
const { createSlackHotAlertAdapter } = require('../../src/slack-alert-adapter');
const { createSlackClient } = require('../../src/slack-client');

const root = path.join(__dirname, '..', '..');
const connectionString = process.env.POSTGRES_TEST_URL ?? 'postgresql://test:test@127.0.0.1:55433/slack_integration_test';
assertLocalTestDatabaseUrl(connectionString);
const pool = new Pool({ connectionString, max: 12, connectionTimeoutMillis: 5000 });
const zeroAi = { purchase_intent: 0, problem_fit: 0, clarity: 0, urgency_evidence: 0, confidence: 0.9, rationale: 'Synthetic durable Slack evaluation.' };

function planFixture() {
  const lead = JSON.parse(fs.readFileSync(path.join(root, 'examples', 'lead-hot-hubspot.json'), 'utf8'));
  return planCommercialActions(normalizeLead(lead), qualifyLead(lead, zeroAi));
}

const response = (status, body) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

async function seedDependencies(store, plan) {
  const refs = ['hubspot:contacts:101', 'hubspot:deals:202', 'hubspot:tasks:303'];
  for (let index = 0; index < plan.effects.length; index += 1) {
    const effect = plan.effects[index]; const hash = createDesiredStateHash(effect);
    await store.prepare(effect, hash);
    if (index < 3) { const claim = await store.claim(effect.effect_key, [], hash); await store.markSucceeded(effect.effect_key, claim.execution_token, refs[index]); }
  }
}

function adapterWithFetch(fetchImpl) {
  return createSlackHotAlertAdapter({ client: createSlackClient({ token: 'xoxb-test', channelId: 'C12345678', expectedTeamId: 'T12345678', writesAuthorized: true, timeoutMs: 50, fetchImpl }) });
}

before(async () => runPostgresMigrations(pool));
beforeEach(async () => { await pool.query('TRUNCATE effect_recovery_events, effect_ledger'); });
after(async () => pool.end());

test('durable success stores Slack reference and suppresses identical execution', async () => {
  const plan = planFixture(); const store = new PostgresEffectStore({ pool }); await seedDependencies(store, plan);
  let writes = 0;
  const fetchImpl = async (url) => url.endsWith('/auth.test') ? response(200, { ok: true, team_id: 'T12345678' }) : (writes += 1, response(200, { ok: true, channel: 'C12345678', ts: '1234567890.123456' }));
  const adapters = { sales: adapterWithFetch(fetchImpl) };
  const first = await executeActionPlan(plan, { store, adapters });
  const alertAfterFirst = await store.get(plan.effects[3].effect_key);
  const second = await executeActionPlan(plan, { store, adapters });
  assert.equal(first.execution_status, 'succeeded');
  assert.equal(alertAfterFirst.external_reference, 'slack:messages:C12345678:1234567890.123456');
  assert.equal(alertAfterFirst.desired_state_hash, alertAfterFirst.applied_state_hash);
  assert.equal(second.effects[3].execution_action, 'suppressed_create_once');
  assert.equal((await store.get(plan.effects[3].effect_key)).attempt_count, 1);
  assert.equal(writes, 1);
});

test('two durable executors produce only one Slack write', async () => {
  const plan = planFixture(); const store = new PostgresEffectStore({ pool }); await seedDependencies(store, plan);
  let writes = 0;
  const fetchImpl = async (url) => { if (url.endsWith('/auth.test')) return response(200, { ok: true, team_id: 'T12345678' }); writes += 1; await new Promise((resolve) => setTimeout(resolve, 20)); return response(200, { ok: true, channel: 'C12345678', ts: '1234567890.123456' }); };
  const adapters = { sales: adapterWithFetch(fetchImpl) };
  await Promise.all([executeActionPlan(plan, { store, adapters }), executeActionPlan(plan, { store: new PostgresEffectStore({ pool }), adapters })]);
  assert.equal(writes, 1);
  assert.equal((await store.get(plan.effects[3].effect_key)).attempt_count, 1);
});

test('known Slack failures preserve current retry and terminal policies', async (t) => {
  const cases = [
    ['429', async (url) => url.endsWith('/auth.test') ? response(200, { ok: true, team_id: 'T12345678' }) : response(429, { ok: false }), 'failed_retryable', 'slack_rate_limit_error', true],
    ['authentication', async () => response(200, { ok: false, error: 'invalid_auth' }), 'failed_terminal', 'slack_authentication_error', false],
    ['workspace', async () => response(200, { ok: true, team_id: 'T87654321' }), 'failed_terminal', 'slack_workspace_mismatch', false],
    ['channel', async (url) => url.endsWith('/auth.test') ? response(200, { ok: true, team_id: 'T12345678' }) : response(200, { ok: false, error: 'channel_not_found' }), 'failed_terminal', 'slack_channel_error', false],
  ];
  for (const [name, fetchImpl, status, code, retryable] of cases) await t.test(name, async () => {
    await pool.query('TRUNCATE effect_recovery_events, effect_ledger');
    const plan = planFixture(); const store = new PostgresEffectStore({ pool }); await seedDependencies(store, plan);
    const result = await executeActionPlan(plan, { store, adapters: { sales: adapterWithFetch(fetchImpl) } });
    const alert = result.effects[3];
    assert.equal(alert.status, status); assert.equal(alert.internal_error_code, code); assert.equal(alert.retryable, retryable);
  });
});

test('ambiguous timeout, transport, 5xx, and malformed output are terminal without retry', async (t) => {
  const failures = [
    ['timeout', async (url, options) => {
      if (url.endsWith('/auth.test')) return response(200, { ok: true, team_id: 'T12345678' });
      return new Promise((resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(new Error('timeout')), { once: true });
      });
    }],
    ['transport', async (url) => { if (url.endsWith('/auth.test')) return response(200, { ok: true, team_id: 'T12345678' }); throw new Error('transport'); }],
    ['5xx', async (url) => url.endsWith('/auth.test') ? response(200, { ok: true, team_id: 'T12345678' }) : response(500, {})],
    ['malformed', async (url) => url.endsWith('/auth.test') ? response(200, { ok: true, team_id: 'T12345678' }) : response(200, 'not-json')],
  ];
  for (const [name, fetchImpl] of failures) await t.test(name, async () => {
    await pool.query('TRUNCATE effect_recovery_events, effect_ledger');
    const plan = planFixture(); const store = new PostgresEffectStore({ pool }); await seedDependencies(store, plan);
    const adapters = { sales: adapterWithFetch(fetchImpl) };
    await executeActionPlan(plan, { store, adapters });
    const second = await executeActionPlan(plan, { store, adapters });
    assert.equal(second.effects[3].status, 'failed_terminal');
    assert.equal(second.effects[3].internal_error_code, 'slack_delivery_unknown');
    assert.equal(second.effects[3].attempt_count, 1);
  });
});

test('non-ambiguous terminal failure can be recovered through the durable API', async () => {
  const plan = planFixture(); const store = new PostgresEffectStore({ pool }); await seedDependencies(store, plan);
  const mismatch = adapterWithFetch(async () => response(200, { ok: true, team_id: 'T87654321' }));
  await executeActionPlan(plan, { store, adapters: { sales: mismatch } });
  const alertEffect = plan.effects[3]; const failed = await store.get(alertEffect.effect_key);
  const recoveryKey = `recovery:v1:${createHash('sha256').update('slack-workspace-fix', 'utf8').digest('hex')}`;
  const recovery = await new PostgresEffectRecovery({ pool }).recoverFailedTerminal(alertEffect.effect_key, { recoveryKey, expectedAttemptCount: 1, expectedDesiredStateHash: failed.desired_state_hash, expectedErrorCode: 'slack_workspace_mismatch', reasonCode: 'configuration_fix' });
  assert.equal(recovery.status, 'recovered');
  assert.equal((await store.get(alertEffect.effect_key)).status, 'planned');
});
