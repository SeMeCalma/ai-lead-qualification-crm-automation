const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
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
const {
  PostgresEffectRecovery,
  RECOVERY_REASON_CODES,
} = require('../../src/postgres-effect-recovery');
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

const recoveryKey = (seed) =>
  `recovery:v1:${createHash('sha256').update(seed, 'utf8').digest('hex')}`;

async function createTerminalEffect({
  externalLeadId,
  internalErrorCode = 'hubspot_bad_request',
} = {}) {
  const rawLead = readJson('examples/lead-cold.json');
  rawLead.external_lead_id = externalLeadId;
  const plan = planCommercialActions(
    normalizeLead(rawLead),
    qualifyLead(rawLead, aiOutput()),
  );
  const effect = plan.effects[0];
  const desiredStateHash = createDesiredStateHash(effect);
  const store = new PostgresEffectStore({ pool });
  await store.prepare(effect, desiredStateHash);
  const claim = await store.claim(effect.effect_key, [], desiredStateHash);
  await store.markFailed(effect.effect_key, claim.execution_token, {
    retryable: false,
    internal_error_code: internalErrorCode,
  });
  return { desiredStateHash, effect, plan, store };
}

async function resetDatabase() {
  await pool.query('DROP TABLE IF EXISTS effect_recovery_events');
  await pool.query('DROP TABLE IF EXISTS effect_ledger');
  await pool.query('DROP TABLE IF EXISTS schema_migrations');
}

before(async () => {
  await resetDatabase();
  await runPostgresMigrations(pool);
});

beforeEach(async () => {
  await pool.query('TRUNCATE effect_recovery_events, effect_ledger');
});

after(async () => {
  await pool.end();
});

test('migration initializes an empty database reproducibly', async () => {
  const appliedAgain = await runPostgresMigrations(pool);
  const tables = await pool.query(
    `SELECT tablename FROM pg_tables
      WHERE schemaname = 'public' AND tablename IN (
        'effect_ledger', 'effect_recovery_events', 'schema_migrations'
      )
      ORDER BY tablename`,
  );

  assert.deepEqual(appliedAgain, []);
  assert.deepEqual(
    tables.rows.map((row) => row.tablename),
    ['effect_ledger', 'effect_recovery_events', 'schema_migrations'],
  );
});

test('migration upgrades an intact 001-only database to 002 exactly once', async () => {
  const databaseName = `sprint2_upgrade_${process.pid}_test`;
  assert.match(databaseName, /^[a-z0-9_]+_test$/);
  const adminUrl = new URL(connectionString);
  adminUrl.pathname = '/postgres';
  const upgradeUrl = new URL(connectionString);
  upgradeUrl.pathname = `/${databaseName}`;
  assertLocalTestDatabaseUrl(upgradeUrl.toString());

  const adminPool = new Pool({
    connectionString: adminUrl.toString(),
    max: 1,
    connectionTimeoutMillis: 5000,
  });
  let upgradePool;
  try {
    await adminPool.query(`CREATE DATABASE "${databaseName}"`);
    upgradePool = new Pool({
      connectionString: upgradeUrl.toString(),
      max: 2,
      connectionTimeoutMillis: 5000,
    });

    const migration001 = '001_create_effect_ledger.sql';
    const migration002 = '002_create_effect_recovery_events.sql';
    const sql001 = fs.readFileSync(
      path.join(root, 'migrations', migration001),
      'utf8',
    );
    const checksum001 = createHash('sha256').update(sql001, 'utf8').digest('hex');
    const sql002 = fs.readFileSync(
      path.join(root, 'migrations', migration002),
      'utf8',
    );
    const checksum002 = createHash('sha256').update(sql002, 'utf8').digest('hex');

    const client = await upgradePool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`
        CREATE TABLE schema_migrations (
          version text PRIMARY KEY,
          checksum text NOT NULL CHECK (checksum ~ '^[a-f0-9]{64}$'),
          applied_at timestamptz NOT NULL DEFAULT clock_timestamp()
        )
      `);
      await client.query(sql001);
      await client.query(
        'INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2)',
        [migration001, checksum001],
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }

    const plan = planFixture('lead-cold.json');
    const effect = plan.effects[0];
    const desiredStateHash = createDesiredStateHash(effect);
    const upgradeStore = new PostgresEffectStore({ pool: upgradePool });
    const before = await upgradeStore.prepare(effect, desiredStateHash);
    assert.equal(before.status, 'planned');
    assert.deepEqual(
      (
        await upgradePool.query(
          'SELECT version, checksum FROM schema_migrations ORDER BY version',
        )
      ).rows,
      [{ version: migration001, checksum: checksum001 }],
    );

    assert.deepEqual(await runPostgresMigrations(upgradePool), [migration002]);
    const migrationRows = await upgradePool.query(
      'SELECT version, checksum FROM schema_migrations ORDER BY version',
    );
    assert.deepEqual(migrationRows.rows, [
      { version: migration001, checksum: checksum001 },
      { version: migration002, checksum: checksum002 },
    ]);
    assert.deepEqual(await upgradeStore.get(effect.effect_key), before);

    const recoveryTable = await upgradePool.query(
      `SELECT to_regclass('public.effect_recovery_events')::text AS table_name,
              to_regclass('public.effect_recovery_events_effect_key_idx')::text AS index_name`,
    );
    assert.deepEqual(recoveryTable.rows[0], {
      table_name: 'effect_recovery_events',
      index_name: 'effect_recovery_events_effect_key_idx',
    });
    const constraints = await upgradePool.query(
      `SELECT contype FROM pg_constraint
        WHERE conrelid = 'effect_recovery_events'::regclass
        ORDER BY contype`,
    );
    assert.deepEqual(
      [...new Set(constraints.rows.map((row) => row.contype))],
      ['c', 'f', 'p'],
    );

    assert.deepEqual(await runPostgresMigrations(upgradePool), []);
    const metadataCount = await upgradePool.query(
      'SELECT count(*)::integer AS count, count(DISTINCT version)::integer AS distinct_count FROM schema_migrations',
    );
    assert.deepEqual(metadataCount.rows[0], { count: 2, distinct_count: 2 });

    await upgradePool.query(
      'UPDATE schema_migrations SET checksum = $2 WHERE version = $1',
      [migration001, '0'.repeat(64)],
    );
    await assert.rejects(
      runPostgresMigrations(upgradePool),
      (error) =>
        error instanceof TypeError &&
        error.message === 'an applied PostgreSQL migration has changed',
    );
  } finally {
    if (upgradePool) await upgradePool.end();
    await adminPool.query(`DROP DATABASE IF EXISTS "${databaseName}"`);
    await adminPool.end();
  }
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

test('HOT CRM-only execution preserves the unconfigured create-once alert for recovery', async () => {
  const plan = planFixture('lead-hot-hubspot.json');
  const store = new PostgresEffectStore({ pool });
  const adapters = { crm: createFakeCrmAdapter() };

  const first = await executeActionPlan(plan, { store, adapters });
  const second = await executeActionPlan(plan, { store, adapters });
  const alert = await store.get(plan.effects[3].effect_key);

  assert.deepEqual(
    first.effects.slice(0, 3).map((effect) => effect.status),
    ['succeeded', 'succeeded', 'succeeded'],
  );
  assert.equal(first.effects[3].status, 'failed_terminal');
  assert.equal(first.effects[3].internal_error_code, 'adapter_not_configured');
  assert.equal(alert.attempt_count, 1);
  assert.equal(alert.applied_state_hash, null);
  assert.equal(alert.external_reference, null);
  assert.deepEqual(
    second.effects.slice(0, 3).map((effect) => effect.execution_action),
    ['suppressed_unchanged', 'suppressed_unchanged', 'suppressed_unchanged'],
  );
  assert.equal(second.effects[3].execution_action, 'terminal');
  assert.equal(adapters.crm.invocations.length, 3);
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

test('executor provides the same sanitized dependency context with PostgreSQL', async () => {
  const store = new PostgresEffectStore({ pool });
  const plan = planFixture('lead-hot.json');
  let observed;
  const objectByType = {
    'crm.lead.upsert': 'contacts',
    'crm.opportunity.upsert': 'deals',
    'crm.follow_up.upsert': 'tasks',
  };
  const adapters = {
    crm: {
      async execute(effect) {
        return {
          status: 'succeeded',
          external_reference: `hubspot:${objectByType[effect.effect_type]}:98765`,
        };
      },
    },
    sales: {
      async execute(_effect, context) {
        observed = structuredClone(context.dependency_results);
        return {
          status: 'succeeded',
          external_reference: 'slack:messages:C12345678:1234567890.123456',
        };
      },
    },
  };

  await executeActionPlan(plan, { store, adapters });

  assert.deepEqual(observed, [
    { effect_type: 'crm.lead.upsert', external_reference: 'hubspot:contacts:98765' },
    { effect_type: 'crm.opportunity.upsert', external_reference: 'hubspot:deals:98765' },
    { effect_type: 'crm.follow_up.upsert', external_reference: 'hubspot:tasks:98765' },
  ]);
});

test('PostgreSQL claim snapshot survives a concurrent dependency state change', async () => {
  const plan = planFixture('lead-hot.json');
  const backingStore = new PostgresEffectStore({ pool });
  const concurrentStore = new PostgresEffectStore({ pool });
  const leadEffect = plan.effects[0];
  const changedLeadEffect = structuredClone(leadEffect);
  changedLeadEffect.payload.phone = '+1-202-555-0198';
  let observed;

  const store = {
    prepare: (...args) => backingStore.prepare(...args),
    get: (...args) => backingStore.get(...args),
    markSucceeded: (...args) => backingStore.markSucceeded(...args),
    markFailed: (...args) => backingStore.markFailed(...args),
    markBlocked: (...args) => backingStore.markBlocked(...args),
    async claim(...args) {
      const claim = await backingStore.claim(...args);
      if (
        args[0] === plan.effects[3].effect_key &&
        claim.decision === 'execute'
      ) {
        assert.deepEqual(Object.keys(claim).sort(), [
          'decision',
          'dependency_results',
          'execution_token',
        ]);
        for (const dependency of claim.dependency_results) {
          assert.deepEqual(Object.keys(dependency).sort(), [
            'effect_type',
            'external_reference',
          ]);
        }
        await concurrentStore.prepare(
          changedLeadEffect,
          createDesiredStateHash(changedLeadEffect),
        );
        assert.equal(
          (await concurrentStore.get(leadEffect.effect_key)).status,
          'planned',
        );
      }
      return claim;
    },
  };
  const objectByType = {
    'crm.lead.upsert': 'contacts',
    'crm.opportunity.upsert': 'deals',
    'crm.follow_up.upsert': 'tasks',
  };
  const adapters = {
    crm: {
      async execute(effect) {
        return {
          status: 'succeeded',
          external_reference: `hubspot:${objectByType[effect.effect_type]}:24680`,
        };
      },
    },
    sales: {
      async execute(_effect, context) {
        observed = structuredClone(context.dependency_results);
        return {
          status: 'succeeded',
          external_reference: 'slack:messages:C12345678:1234567890.123456',
        };
      },
    },
  };

  await executeActionPlan(plan, { store, adapters });

  assert.deepEqual(observed, [
    { effect_type: 'crm.lead.upsert', external_reference: 'hubspot:contacts:24680' },
    { effect_type: 'crm.opportunity.upsert', external_reference: 'hubspot:deals:24680' },
    { effect_type: 'crm.follow_up.upsert', external_reference: 'hubspot:tasks:24680' },
  ]);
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

test('administrative recovery durably audits one terminal effect and preserves identity history', async () => {
  const { desiredStateHash, effect, store } = await createTerminalEffect({
    externalLeadId: 'lead_recovery_success_001',
  });
  const before = await pool.query(
    'SELECT * FROM effect_ledger WHERE effect_key = $1',
    [effect.effect_key],
  );
  const authorization = {
    recoveryKey: recoveryKey('successful administrative recovery'),
    expectedAttemptCount: 1,
    expectedDesiredStateHash: desiredStateHash,
    expectedErrorCode: 'hubspot_bad_request',
    reasonCode: 'implementation_fix',
  };

  const result = await new PostgresEffectRecovery({ pool })
    .recoverFailedTerminal(effect.effect_key, authorization);
  const after = await pool.query(
    'SELECT * FROM effect_ledger WHERE effect_key = $1',
    [effect.effect_key],
  );
  const events = await pool.query(
    'SELECT * FROM effect_recovery_events WHERE recovery_key = $1',
    [authorization.recoveryKey],
  );

  assert.equal(result.status, 'recovered');
  assert.equal(after.rows[0].status, 'planned');
  assert.equal(after.rows[0].attempt_count, 1);
  assert.equal(after.rows[0].last_error_code, null);
  assert.equal(after.rows[0].retryable, null);
  for (const field of [
    'effect_key',
    'effect_identity_version',
    'effect_type',
    'operation',
    'external_lead_id',
    'desired_state_hash',
    'applied_state_hash',
    'attempt_count',
    'created_at',
  ]) {
    assert.deepEqual(after.rows[0][field], before.rows[0][field], field);
  }
  assert.equal(events.rowCount, 1);
  assert.equal(events.rows[0].effect_key, effect.effect_key);
  assert.equal(events.rows[0].previous_status, 'failed_terminal');
  assert.equal(events.rows[0].observed_attempt_count, 1);
  assert.equal(events.rows[0].observed_desired_state_hash, desiredStateHash);
  assert.equal(events.rows[0].observed_error_code, 'hubspot_bad_request');
  assert.deepEqual(events.rows[0].observed_failed_at, before.rows[0].completed_at);
  assert.equal(events.rows[0].reason_code, 'implementation_fix');
  assert.ok(events.rows[0].recovered_at instanceof Date);

  const nextClaim = await store.claim(effect.effect_key, [], desiredStateHash);
  assert.equal(nextClaim.decision, 'execute');
  assert.equal((await store.get(effect.effect_key)).attempt_count, 2);
});

test('replaying the exact recovery key is idempotent but reuse for another effect is rejected', async () => {
  const first = await createTerminalEffect({
    externalLeadId: 'lead_recovery_key_first_001',
  });
  const second = await createTerminalEffect({
    externalLeadId: 'lead_recovery_key_second_001',
  });
  const admin = new PostgresEffectRecovery({ pool });
  const sharedKey = recoveryKey('globally unique administrative authorization');
  const firstAuthorization = {
    recoveryKey: sharedKey,
    expectedAttemptCount: 1,
    expectedDesiredStateHash: first.desiredStateHash,
    expectedErrorCode: 'hubspot_bad_request',
    reasonCode: 'implementation_fix',
  };

  assert.equal(
    (await admin.recoverFailedTerminal(first.effect.effect_key, firstAuthorization)).status,
    'recovered',
  );
  assert.equal(
    (await admin.recoverFailedTerminal(first.effect.effect_key, firstAuthorization)).status,
    'already_applied',
  );
  await assert.rejects(
    admin.recoverFailedTerminal(second.effect.effect_key, {
      ...firstAuthorization,
      expectedDesiredStateHash: second.desiredStateHash,
    }),
    (error) => error.internal_error_code === 'postgres_recovery_key_conflict',
  );

  assert.equal(
    (await pool.query('SELECT count(*)::integer AS count FROM effect_recovery_events')).rows[0].count,
    1,
  );
  assert.equal((await second.store.get(second.effect.effect_key)).status, 'failed_terminal');
});

test('administrative recovery rejects every stale or invalid authorization without partial mutation', async () => {
  const admin = new PostgresEffectRecovery({ pool });
  assert.deepEqual([...RECOVERY_REASON_CODES], ['configuration_fix', 'implementation_fix']);

  const staleCases = [
    {
      name: 'attempt',
      authorization: { expectedAttemptCount: 2 },
    },
    {
      name: 'desired hash',
      authorization: {
        expectedDesiredStateHash: `state:v1:${'0'.repeat(64)}`,
      },
    },
    {
      name: 'error code',
      authorization: { expectedErrorCode: 'different_safe_error' },
    },
  ];
  for (const [index, staleCase] of staleCases.entries()) {
    const terminal = await createTerminalEffect({
      externalLeadId: `lead_recovery_stale_${index}_001`,
    });
    const authorization = {
      recoveryKey: recoveryKey(`stale authorization ${staleCase.name}`),
      expectedAttemptCount: 1,
      expectedDesiredStateHash: terminal.desiredStateHash,
      expectedErrorCode: 'hubspot_bad_request',
      reasonCode: 'implementation_fix',
      ...staleCase.authorization,
    };
    await assert.rejects(
      admin.recoverFailedTerminal(terminal.effect.effect_key, authorization),
      (error) => error.internal_error_code === 'postgres_recovery_stale_precondition',
    );
    assert.equal(
      (await terminal.store.get(terminal.effect.effect_key)).status,
      'failed_terminal',
    );
  }

  await assert.rejects(
    admin.recoverFailedTerminal(`effect:v1:${'f'.repeat(64)}`, {
      recoveryKey: recoveryKey('missing effect'),
      expectedAttemptCount: 1,
      expectedDesiredStateHash: `state:v1:${'0'.repeat(64)}`,
      expectedErrorCode: 'hubspot_bad_request',
      reasonCode: 'implementation_fix',
    }),
    (error) => error.internal_error_code === 'postgres_recovery_not_found',
  );

  const nonTerminalRawLead = readJson('examples/lead-cold.json');
  nonTerminalRawLead.external_lead_id = 'lead_recovery_non_terminal_001';
  const nonTerminalPlan = planCommercialActions(
    normalizeLead(nonTerminalRawLead),
    qualifyLead(nonTerminalRawLead, aiOutput()),
  );
  const nonTerminalEffect = nonTerminalPlan.effects[0];
  const nonTerminalHash = createDesiredStateHash(nonTerminalEffect);
  const store = new PostgresEffectStore({ pool });
  await store.prepare(nonTerminalEffect, nonTerminalHash);
  await assert.rejects(
    admin.recoverFailedTerminal(nonTerminalEffect.effect_key, {
      recoveryKey: recoveryKey('non terminal effect'),
      expectedAttemptCount: 1,
      expectedDesiredStateHash: nonTerminalHash,
      expectedErrorCode: 'hubspot_bad_request',
      reasonCode: 'implementation_fix',
    }),
    (error) => error.internal_error_code === 'postgres_recovery_not_terminal',
  );

  await assert.rejects(
    admin.recoverFailedTerminal(nonTerminalEffect.effect_key, {
      recoveryKey: recoveryKey('invalid reason'),
      expectedAttemptCount: 1,
      expectedDesiredStateHash: nonTerminalHash,
      expectedErrorCode: 'hubspot_bad_request',
      reasonCode: 'operator_free_text',
    }),
    (error) => error.internal_error_code === 'postgres_recovery_invalid_request',
  );
  assert.equal(
    (await pool.query('SELECT count(*)::integer AS count FROM effect_recovery_events')).rows[0].count,
    0,
  );
});

test('concurrent administrative workers permit one authorization and one transition', async () => {
  const terminal = await createTerminalEffect({
    externalLeadId: 'lead_recovery_concurrent_001',
  });
  const firstPool = new Pool({ connectionString, max: 1 });
  const secondPool = new Pool({ connectionString, max: 1 });
  const baseAuthorization = {
    expectedAttemptCount: 1,
    expectedDesiredStateHash: terminal.desiredStateHash,
    expectedErrorCode: 'hubspot_bad_request',
    reasonCode: 'implementation_fix',
  };
  let outcomes;
  try {
    outcomes = await Promise.allSettled([
      new PostgresEffectRecovery({ pool: firstPool }).recoverFailedTerminal(
        terminal.effect.effect_key,
        { ...baseAuthorization, recoveryKey: recoveryKey('concurrent worker one') },
      ),
      new PostgresEffectRecovery({ pool: secondPool }).recoverFailedTerminal(
        terminal.effect.effect_key,
        { ...baseAuthorization, recoveryKey: recoveryKey('concurrent worker two') },
      ),
    ]);
  } finally {
    await Promise.all([firstPool.end(), secondPool.end()]);
  }

  assert.equal(outcomes.filter((outcome) => outcome.status === 'fulfilled').length, 1);
  assert.equal(outcomes.filter((outcome) => outcome.status === 'rejected').length, 1);
  assert.equal(
    outcomes.find((outcome) => outcome.status === 'rejected').reason.internal_error_code,
    'postgres_recovery_not_terminal',
  );
  assert.equal(
    (await pool.query('SELECT count(*)::integer AS count FROM effect_recovery_events')).rows[0].count,
    1,
  );
  const record = await terminal.store.get(terminal.effect.effect_key);
  assert.equal(record.status, 'planned');
  assert.equal(record.attempt_count, 1);
});

test('administrative recovery snapshots authorization before its first asynchronous boundary', async () => {
  const terminal = await createTerminalEffect({
    externalLeadId: 'lead_recovery_snapshot_001',
  });
  let announceConnect;
  let releaseConnect;
  const connectStarted = new Promise((resolve) => {
    announceConnect = resolve;
  });
  const connectGate = new Promise((resolve) => {
    releaseConnect = resolve;
  });
  const gatedPool = {
    async connect() {
      announceConnect();
      await connectGate;
      return pool.connect();
    },
  };
  const authorization = {
    recoveryKey: recoveryKey('authorization snapshot'),
    expectedAttemptCount: 1,
    expectedDesiredStateHash: terminal.desiredStateHash,
    expectedErrorCode: 'hubspot_bad_request',
    reasonCode: 'implementation_fix',
  };

  const pending = new PostgresEffectRecovery({ pool: gatedPool })
    .recoverFailedTerminal(terminal.effect.effect_key, authorization);
  await connectStarted;
  authorization.expectedAttemptCount = 999;
  authorization.expectedDesiredStateHash = `state:v1:${'0'.repeat(64)}`;
  authorization.expectedErrorCode = 'mutated_error';
  authorization.reasonCode = 'configuration_fix';
  releaseConnect();

  const result = await pending;
  assert.equal(result.status, 'recovered');
  assert.equal(result.observed_attempt_count, 1);
  assert.equal(result.observed_desired_state_hash, terminal.desiredStateHash);
  assert.equal(result.observed_error_code, 'hubspot_bad_request');
  assert.equal(result.reason_code, 'implementation_fix');
});

test('recovering a terminal Contact leaves Task blocked until normal execution satisfies it', async () => {
  const rawLead = readJson('examples/lead-warm.json');
  rawLead.external_lead_id = 'lead_recovery_dependency_001';
  const plan = planCommercialActions(
    normalizeLead(rawLead),
    qualifyLead(rawLead, aiOutput()),
  );
  const lead = plan.effects.find((effect) => effect.effect_type === 'crm.lead.upsert');
  const task = plan.effects.find((effect) => effect.effect_type === 'crm.follow_up.upsert');
  const adapters = fakeAdapters({
    crm: {
      faults: [{
        effect_type: 'crm.lead.upsert',
        attempt: 1,
        retryable: false,
        internal_error_code: 'hubspot_bad_request',
      }],
    },
  });
  const store = new PostgresEffectStore({ pool });

  assert.equal(
    (await executeActionPlan(plan, { store, adapters })).execution_status,
    'failed_terminal',
  );
  const failedLead = await store.get(lead.effect_key);
  assert.equal(failedLead.status, 'failed_terminal');
  assert.equal(failedLead.attempt_count, 1);
  assert.equal((await store.get(task.effect_key)).status, 'blocked');

  await new PostgresEffectRecovery({ pool }).recoverFailedTerminal(
    lead.effect_key,
    {
      recoveryKey: recoveryKey('blocked dependency recovery'),
      expectedAttemptCount: 1,
      expectedDesiredStateHash: failedLead.desired_state_hash,
      expectedErrorCode: 'hubspot_bad_request',
      reasonCode: 'implementation_fix',
    },
  );
  assert.equal((await store.get(lead.effect_key)).status, 'planned');
  assert.equal((await store.get(task.effect_key)).status, 'blocked');

  assert.equal(
    (await executeActionPlan(plan, { store, adapters })).execution_status,
    'succeeded',
  );
  assert.equal((await store.get(lead.effect_key)).attempt_count, 2);
  assert.equal((await store.get(lead.effect_key)).status, 'succeeded');
  assert.equal((await store.get(task.effect_key)).attempt_count, 1);
  assert.equal((await store.get(task.effect_key)).status, 'succeeded');
  assert.equal(invocationCount(adapters, 'crm.lead.upsert'), 2);
  assert.equal(invocationCount(adapters, 'crm.follow_up.upsert'), 1);
  assert.equal(
    (await pool.query('SELECT count(*)::integer AS count FROM effect_recovery_events')).rows[0].count,
    1,
  );
});
