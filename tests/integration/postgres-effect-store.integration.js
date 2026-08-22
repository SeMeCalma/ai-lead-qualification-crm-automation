const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { after, before, beforeEach, test } = require('node:test');

const { Pool } = require('pg');

const { planCommercialActions } = require('../../src/action-planner');
const {
  createDesiredStateHash,
  executeActionPlan,
} = require('../../src/effect-executor');
const {
  createFakeCrmAdapter,
  createFakeSalesAlertAdapter,
} = require('../../src/fake-effect-adapters');
const { normalizeLead } = require('../../src/lead-input');
const { qualifyLead } = require('../../src/pipeline');
const { assertLocalTestDatabaseUrl } = require('../../src/postgres-config');
const { runPostgresMigrations } = require('../../src/postgres-migrations');
const { PostgresEffectStore } = require('../../src/postgres-effect-store');

const root = path.join(__dirname, '..', '..');
const connectionString =
  process.env.POSTGRES_TEST_URL ??
  'postgresql://lead_qualification:local_dev_only@127.0.0.1:55432/lead_qualification_test';

assertLocalTestDatabaseUrl(connectionString);

const pool = new Pool({ connectionString, max: 10, connectionTimeoutMillis: 5000 });

const readJson = (relativePath) =>
  JSON.parse(fs.readFileSync(path.join(root, relativePath), 'utf8'));

const aiOutput = ({
  purchase_intent = 0,
  problem_fit = 0,
  clarity = 0,
  urgency_evidence = 0,
  confidence = 0.9,
} = {}) => ({
  purchase_intent,
  problem_fit,
  clarity,
  urgency_evidence,
  confidence,
  rationale: 'Evaluación PostgreSQL sintética y factual.',
});

function planFixture(filename, output = aiOutput()) {
  const rawLead = readJson(`examples/${filename}`);
  return planCommercialActions(
    normalizeLead(rawLead),
    qualifyLead(rawLead, output),
  );
}

function fakeAdapters(options = {}) {
  return {
    crm: createFakeCrmAdapter(options.crm),
    sales: createFakeSalesAlertAdapter(options.sales),
  };
}

function invocationCount(adapters, effectType) {
  return [...adapters.crm.invocations, ...adapters.sales.invocations].filter(
    (invocation) => invocation.effect_type === effectType,
  ).length;
}

async function resetDatabase() {
  await pool.query('DROP TABLE IF EXISTS effect_ledger');
  await pool.query('DROP TABLE IF EXISTS schema_migrations');
}

before(async () => {
  await resetDatabase();
  await runPostgresMigrations(pool);
});

beforeEach(async () => {
  await pool.query('TRUNCATE effect_ledger');
});

after(async () => {
  await pool.end();
});

test('migration initializes an empty database reproducibly', async () => {
  const appliedAgain = await runPostgresMigrations(pool);
  const tables = await pool.query(
    `SELECT tablename FROM pg_tables
      WHERE schemaname = 'public' AND tablename IN ('effect_ledger', 'schema_migrations')
      ORDER BY tablename`,
  );

  assert.deepEqual(appliedAgain, []);
  assert.deepEqual(
    tables.rows.map((row) => row.tablename),
    ['effect_ledger', 'schema_migrations'],
  );
});

test('a partially failed migration rolls back DDL and migration records', async (t) => {
  const schema = 'review_migration_failure';
  await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await pool.query(`CREATE SCHEMA ${schema}`);
  const isolatedPool = new Pool({
    connectionString,
    max: 2,
    options: `-csearch_path=${schema}`,
  });
  const originalReadDirectory = fs.readdirSync.bind(fs);
  const originalReadFile = fs.readFileSync.bind(fs);
  t.mock.method(fs, 'readdirSync', (directory, ...args) => [
    ...originalReadDirectory(directory, ...args),
    '999_forced_failure.sql',
  ]);
  t.mock.method(fs, 'readFileSync', (filename, ...args) =>
    path.basename(filename) === '999_forced_failure.sql'
      ? 'CREATE TABLE partial_marker(id integer); SELECT invalid forced syntax;'
      : originalReadFile(filename, ...args));

  try {
    await assert.rejects(runPostgresMigrations(isolatedPool), (error) => {
      assert.equal(error.internal_error_code, 'postgres_migration_failed');
      return true;
    });
    const remaining = await pool.query(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = $1 ORDER BY table_name`,
      [schema],
    );
    assert.deepEqual(remaining.rows, []);
  } finally {
    t.mock.restoreAll();
    await isolatedPool.end();
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  }
});

test('prepare and get persist the complete ledger identity', async () => {
  const store = new PostgresEffectStore({ pool });
  const effect = planFixture('lead-cold.json').effects[0];
  const desiredStateHash = createDesiredStateHash(effect);

  const prepared = await store.prepare(effect, desiredStateHash);
  const loaded = await store.get(effect.effect_key);
  const ledger = await pool.query(
    'SELECT effect_identity_version, external_lead_id, created_at, updated_at FROM effect_ledger WHERE effect_key = $1',
    [effect.effect_key],
  );

  assert.equal(prepared.status, 'planned');
  assert.deepEqual(loaded, prepared);
  assert.equal(ledger.rows[0].effect_identity_version, '1');
  assert.equal(ledger.rows[0].external_lead_id, effect.payload.external_lead_id);
  assert.ok(ledger.rows[0].created_at instanceof Date);
  assert.ok(ledger.rows[0].updated_at instanceof Date);
});

test('duplicate sequential execution is durably suppressed', async () => {
  const store = new PostgresEffectStore({ pool });
  const adapters = fakeAdapters();
  const plan = planFixture('lead-hot.json');

  const first = await executeActionPlan(plan, { store, adapters });
  const second = await executeActionPlan(plan, { store, adapters });

  assert.equal(first.execution_status, 'succeeded');
  assert.equal(second.execution_status, 'succeeded');
  assert.equal(adapters.crm.invocations.length, 3);
  assert.equal(adapters.sales.invocations.length, 1);
});

test('independent connections cannot claim the same effect concurrently', async () => {
  const firstStore = new PostgresEffectStore({ pool });
  const secondPool = new Pool({ connectionString, max: 2 });
  const secondStore = new PostgresEffectStore({ pool: secondPool });
  const effect = planFixture('lead-cold.json').effects[0];
  const hash = createDesiredStateHash(effect);
  await firstStore.prepare(effect, hash);

  const [first, second] = await Promise.all([
    firstStore.claim(effect.effect_key, [], hash),
    secondStore.claim(effect.effect_key, [], hash),
  ]);
  await secondPool.end();

  assert.deepEqual(
    [first.decision, second.decision].sort(),
    ['execute', 'in_progress'],
  );
});

test('stale success and failure tokens cannot complete a newer claim', async () => {
  let now = new Date('2026-01-01T00:00:00.000Z');
  const store = new PostgresEffectStore({ pool, leaseDurationMs: 1000, clock: () => now });
  const effect = planFixture('lead-cold.json').effects[0];
  const hash = createDesiredStateHash(effect);
  await store.prepare(effect, hash);
  const stale = await store.claim(effect.effect_key, [], hash);
  now = new Date('2026-01-01T00:00:02.000Z');
  const current = await store.claim(effect.effect_key, [], hash);

  await assert.rejects(
    store.markSucceeded(effect.effect_key, stale.execution_token),
    /missing or stale/,
  );
  await assert.rejects(
    store.markFailed(effect.effect_key, stale.execution_token, {
      retryable: true,
      internal_error_code: 'stale_failure',
    }),
    /missing or stale/,
  );
  await store.markSucceeded(effect.effect_key, current.execution_token);
  assert.equal((await store.get(effect.effect_key)).status, 'succeeded');
});

test('an executing effect with a live lease cannot be reclaimed', async () => {
  let now = new Date('2026-01-01T00:00:00.000Z');
  const store = new PostgresEffectStore({ pool, leaseDurationMs: 5000, clock: () => now });
  const effect = planFixture('lead-cold.json').effects[0];
  const hash = createDesiredStateHash(effect);
  await store.prepare(effect, hash);
  const first = await store.claim(effect.effect_key, [], hash);
  now = new Date('2026-01-01T00:00:04.999Z');
  const second = await store.claim(effect.effect_key, [], hash);

  assert.equal(first.decision, 'execute');
  assert.equal(second.decision, 'in_progress');
  assert.equal((await store.get(effect.effect_key)).attempt_count, 1);
});

test('a lease is atomically reclaimable at its exact expiration timestamp', async () => {
  let now = new Date('2026-01-01T00:00:00.000Z');
  const store = new PostgresEffectStore({ pool, leaseDurationMs: 1000, clock: () => now });
  const effect = planFixture('lead-cold.json').effects[0];
  const hash = createDesiredStateHash(effect);
  await store.prepare(effect, hash);
  const first = await store.claim(effect.effect_key, [], hash);
  now = new Date('2026-01-01T00:00:01.000Z');
  const reclaimed = await store.claim(effect.effect_key, [], hash);

  assert.equal(reclaimed.decision, 'execute');
  assert.notEqual(reclaimed.execution_token, first.execution_token);
  assert.equal((await store.get(effect.effect_key)).attempt_count, 2);
});

test('changed create-once state during execution remains suppressed after pool recreation', async () => {
  const rawLead = readJson('examples/lead-hot.json');
  rawLead.external_lead_id = 'lead_postgres_create_once_race_001';
  const normalizedLead = normalizeLead(rawLead);
  const initialPlan = planCommercialActions(
    normalizedLead,
    qualifyLead(rawLead, aiOutput()),
  );
  const changedPlan = planCommercialActions(
    normalizedLead,
    qualifyLead(rawLead, aiOutput({ purchase_intent: 1 })),
  );
  let releaseAlert;
  let announceAlertStarted;
  const alertStarted = new Promise((resolve) => {
    announceAlertStarted = resolve;
  });
  const alertGate = new Promise((resolve) => {
    releaseAlert = resolve;
  });
  const salesInvocations = [];
  const adapters = {
    crm: createFakeCrmAdapter(),
    sales: {
      async execute(effect) {
        salesInvocations.push(structuredClone(effect));
        announceAlertStarted();
        await alertGate;
        return {
          status: 'succeeded',
          external_reference: `fake:sales:${effect.effect_key}`,
        };
      },
    },
  };
  const initialStore = new PostgresEffectStore({ pool });
  const initialAlert = initialPlan.effects.find(
    (effect) => effect.effect_type === 'sales.hot_alert.create_once',
  );
  const changedAlert = changedPlan.effects.find(
    (effect) => effect.effect_type === 'sales.hot_alert.create_once',
  );

  const initialExecution = executeActionPlan(initialPlan, {
    store: initialStore,
    adapters,
  });
  await alertStarted;
  const concurrentChanged = await executeActionPlan(changedPlan, {
    store: initialStore,
    adapters,
  });
  releaseAlert();
  await initialExecution;

  const recreatedPool = new Pool({ connectionString, max: 2 });
  let resumedChanged;
  try {
    resumedChanged = await executeActionPlan(changedPlan, {
      store: new PostgresEffectStore({ pool: recreatedPool }),
      adapters,
    });
  } finally {
    await recreatedPool.end();
  }

  const alertRecord = await initialStore.get(initialAlert.effect_key);
  assert.equal(concurrentChanged.execution_status, 'in_progress');
  assert.equal(resumedChanged.execution_status, 'succeeded');
  assert.equal(salesInvocations.length, 1);
  assert.equal(alertRecord.status, 'succeeded');
  assert.equal(
    alertRecord.applied_state_hash,
    createDesiredStateHash(initialAlert),
  );
  assert.equal(
    alertRecord.desired_state_hash,
    createDesiredStateHash(changedAlert),
  );
  assert.notEqual(
    alertRecord.applied_state_hash,
    alertRecord.desired_state_hash,
  );
  assert.equal(
    resumedChanged.effects.find(
      (effect) => effect.effect_type === 'sales.hot_alert.create_once',
    ).execution_action,
    'suppressed_create_once',
  );
});

test('dependency operation metadata cannot bypass durable dependency checks', async () => {
  const store = new PostgresEffectStore({ pool });
  const plan = planFixture('lead-warm.json');
  const lead = plan.effects[0];
  const followUp = plan.effects[1];
  const leadHash = createDesiredStateHash(lead);
  const followUpHash = createDesiredStateHash(followUp);
  await store.prepare(lead, leadHash);
  await store.prepare(followUp, followUpHash);
  const leadClaim = await store.claim(lead.effect_key, [], leadHash);
  await store.markSucceeded(lead.effect_key, leadClaim.execution_token);

  await assert.rejects(
    store.claim(
      followUp.effect_key,
      [{
        effect_key: lead.effect_key,
        operation: 'create_once',
        desired_state_hash: leadHash,
      }],
      followUpHash,
    ),
    /dependency operation/,
  );
  assert.equal((await store.get(followUp.effect_key)).status, 'planned');
});

test('an old claim cannot apply a newer pending desired state', async () => {
  const store = new PostgresEffectStore({ pool });
  const effect = planFixture('lead-cold.json').effects[0];
  const changed = structuredClone(effect);
  changed.payload.phone = '+1-202-555-0198';
  const oldHash = createDesiredStateHash(effect);
  const newHash = createDesiredStateHash(changed);
  await store.prepare(effect, oldHash);
  const oldClaim = await store.claim(effect.effect_key, [], oldHash);
  await store.prepare(changed, newHash);

  const afterOldCompletion = await store.markSucceeded(
    effect.effect_key,
    oldClaim.execution_token,
  );
  assert.equal(afterOldCompletion.status, 'planned');
  assert.equal(afterOldCompletion.applied_state_hash, oldHash);
  assert.equal(afterOldCompletion.desired_state_hash, newHash);

  const newClaim = await store.claim(effect.effect_key, [], newHash);
  await store.markSucceeded(effect.effect_key, newClaim.execution_token);
  assert.equal((await store.get(effect.effect_key)).applied_state_hash, newHash);
});

test('retryable failures recover on explicit execution', async () => {
  const store = new PostgresEffectStore({ pool });
  const plan = planFixture('lead-hot.json');
  const adapters = fakeAdapters({
    crm: {
      faults: [{
        effect_type: 'crm.opportunity.upsert',
        attempt: 1,
        retryable: true,
        internal_error_code: 'postgres_retryable_failure',
      }],
    },
  });

  assert.equal((await executeActionPlan(plan, { store, adapters })).execution_status, 'failed_retryable');
  assert.equal((await executeActionPlan(plan, { store, adapters })).execution_status, 'succeeded');
  assert.equal(invocationCount(adapters, 'crm.opportunity.upsert'), 2);
});

test('terminal failures remain suppressed', async () => {
  const store = new PostgresEffectStore({ pool });
  const plan = planFixture('lead-cold.json');
  const adapters = fakeAdapters({
    crm: {
      faults: [{
        effect_type: 'crm.lead.upsert',
        attempt: 1,
        retryable: false,
        internal_error_code: 'postgres_terminal_failure',
      }],
    },
  });

  await executeActionPlan(plan, { store, adapters });
  const second = await executeActionPlan(plan, { store, adapters });
  assert.equal(second.execution_status, 'failed_terminal');
  assert.equal(adapters.crm.invocations.length, 1);
});

test('partial successes persist while downstream dependencies stay blocked', async () => {
  const store = new PostgresEffectStore({ pool });
  const plan = planFixture('lead-hot.json');
  const adapters = fakeAdapters({
    crm: {
      faults: [{
        effect_type: 'crm.opportunity.upsert',
        attempt: 1,
        retryable: true,
        internal_error_code: 'postgres_partial_failure',
      }],
    },
  });

  await executeActionPlan(plan, { store, adapters });
  const records = Object.fromEntries(
    (await store.snapshot()).map((record) => [record.effect_type, record]),
  );
  assert.equal(records['crm.lead.upsert'].status, 'succeeded');
  assert.equal(records['crm.opportunity.upsert'].status, 'failed_retryable');
  assert.equal(records['crm.follow_up.upsert'].status, 'blocked');
  assert.equal(records['sales.hot_alert.create_once'].status, 'blocked');
});

test('successful create-once remains suppressed after store recreation', async () => {
  const plan = planFixture('lead-hot.json');
  const adapters = fakeAdapters();
  await executeActionPlan(plan, {
    store: new PostgresEffectStore({ pool }),
    adapters,
  });
  const recreatedPool = new Pool({ connectionString, max: 2 });
  await executeActionPlan(plan, {
    store: new PostgresEffectStore({ pool: recreatedPool }),
    adapters,
  });
  await recreatedPool.end();

  assert.equal(invocationCount(adapters, 'sales.hot_alert.create_once'), 1);
});

test('unchanged upsert remains suppressed durably', async () => {
  const plan = planFixture('lead-cold.json');
  const adapters = fakeAdapters();
  await executeActionPlan(plan, { store: new PostgresEffectStore({ pool }), adapters });
  await executeActionPlan(structuredClone(plan), {
    store: new PostgresEffectStore({ pool }),
    adapters,
  });

  assert.equal(invocationCount(adapters, 'crm.lead.upsert'), 1);
});

test('changed upsert desired state reuses identity and executes again', async () => {
  const plan = planFixture('lead-cold.json');
  const changed = structuredClone(plan);
  changed.effects[0].payload.phone = '+1-202-555-0198';
  const adapters = fakeAdapters();
  const store = new PostgresEffectStore({ pool });
  await executeActionPlan(plan, { store, adapters });
  await executeActionPlan(changed, { store, adapters });

  assert.equal(changed.effects[0].effect_key, plan.effects[0].effect_key);
  assert.equal(invocationCount(adapters, 'crm.lead.upsert'), 2);
});

test('WARM to HOT preserves effect keys and applies urgent desired state', async () => {
  const rawLead = readJson('examples/lead-warm.json');
  const normalizedLead = normalizeLead(rawLead);
  const warmPlan = planCommercialActions(normalizedLead, qualifyLead(rawLead, aiOutput()));
  const hotPlan = planCommercialActions(
    normalizedLead,
    qualifyLead(rawLead, aiOutput({
      purchase_intent: 8,
      problem_fit: 6,
      clarity: 3,
      urgency_evidence: 2,
    })),
  );
  const store = new PostgresEffectStore({ pool });
  const adapters = fakeAdapters();
  await executeActionPlan(warmPlan, { store, adapters });
  await executeActionPlan(hotPlan, { store, adapters });

  const warmFollowUp = warmPlan.effects.find((effect) => effect.effect_type === 'crm.follow_up.upsert');
  const hotFollowUp = hotPlan.effects.find((effect) => effect.effect_type === 'crm.follow_up.upsert');
  const priorities = adapters.crm.invocations
    .filter((invocation) => invocation.effect_type === 'crm.follow_up.upsert')
    .map((invocation) => invocation.payload.priority);
  assert.equal(warmFollowUp.effect_key, hotFollowUp.effect_key);
  assert.deepEqual(priorities, ['normal', 'urgent']);
});

test('closing and recreating the store preserves ledger history', async () => {
  const plan = planFixture('lead-hot.json');
  const adapters = fakeAdapters();
  const firstPool = new Pool({ connectionString, max: 2 });
  await executeActionPlan(plan, {
    store: new PostgresEffectStore({ pool: firstPool }),
    adapters,
  });
  await firstPool.end();

  const secondPool = new Pool({ connectionString, max: 2 });
  const result = await executeActionPlan(plan, {
    store: new PostgresEffectStore({ pool: secondPool }),
    adapters,
  });
  await secondPool.end();

  assert.equal(result.execution_status, 'succeeded');
  assert.equal(adapters.crm.invocations.length, 3);
  assert.equal(adapters.sales.invocations.length, 1);
});
