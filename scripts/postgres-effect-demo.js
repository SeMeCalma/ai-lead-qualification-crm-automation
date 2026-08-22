const fs = require('node:fs');
const path = require('node:path');

const { Pool } = require('pg');

const { planCommercialActions } = require('../src/action-planner');
const { executeActionPlan } = require('../src/effect-executor');
const {
  createFakeCrmAdapter,
  createFakeSalesAlertAdapter,
} = require('../src/fake-effect-adapters');
const { normalizeLead } = require('../src/lead-input');
const { qualifyLead } = require('../src/pipeline');
const {
  assertLocalTestDatabaseUrl,
  readPostgresLeaseDurationMs,
} = require('../src/postgres-config');
const { PostgresEffectStore } = require('../src/postgres-effect-store');
const { runPostgresMigrations } = require('../src/postgres-migrations');

const connectionString =
  process.env.POSTGRES_TEST_URL ??
  'postgresql://lead_qualification:local_dev_only@127.0.0.1:55432/lead_qualification_test';

const zeroAiOutput = {
  purchase_intent: 0,
  problem_fit: 0,
  clarity: 0,
  urgency_evidence: 0,
  confidence: 0.9,
  rationale: 'Demostración PostgreSQL sintética y factual.',
};

function createPlan() {
  const lead = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'examples', 'lead-hot.json'), 'utf8'),
  );
  lead.external_lead_id = 'lead_postgres_durable_demo_001';
  return planCommercialActions(
    normalizeLead(lead),
    qualifyLead(lead, zeroAiOutput),
  );
}

function adapters() {
  return {
    crm: createFakeCrmAdapter(),
    sales: createFakeSalesAlertAdapter(),
  };
}

async function main() {
  assertLocalTestDatabaseUrl(connectionString);
  const leaseDurationMs = readPostgresLeaseDurationMs();
  const plan = createPlan();
  const firstPool = new Pool({ connectionString, max: 2, connectionTimeoutMillis: 5000 });
  const fakeAdapters = adapters();
  let firstPoolClosed = false;
  try {
    await runPostgresMigrations(firstPool);
    await firstPool.query('DELETE FROM effect_ledger WHERE external_lead_id = $1', [
      plan.external_lead_id,
    ]);
    const first = await executeActionPlan(plan, {
      store: new PostgresEffectStore({ pool: firstPool, leaseDurationMs }),
      adapters: fakeAdapters,
    });
    await firstPool.end();
    firstPoolClosed = true;

    const secondPool = new Pool({ connectionString, max: 2, connectionTimeoutMillis: 5000 });
    try {
      const second = await executeActionPlan(plan, {
        store: new PostgresEffectStore({ pool: secondPool, leaseDurationMs }),
        adapters: fakeAdapters,
      });
      process.stdout.write(
        `${JSON.stringify({
          notice: 'Durable duplicate suppression; not exactly-once external delivery.',
          process_a_status: first.execution_status,
          process_b_status: second.execution_status,
          process_b_actions: second.effects.map((effect) => ({
            effect_type: effect.effect_type,
            execution_action: effect.execution_action,
          })),
          total_fake_adapter_invocations:
            fakeAdapters.crm.invocations.length + fakeAdapters.sales.invocations.length,
        }, null, 2)}\n`,
      );
    } finally {
      await secondPool.end();
    }
  } finally {
    if (!firstPoolClosed) await firstPool.end();
  }
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(
      `${JSON.stringify({
        status: 'failed',
        internal_error_code:
          error?.internal_error_code ?? 'postgres_effect_demo_failed',
      })}\n`,
    );
    process.exitCode = 1;
  });
}

module.exports = { main };
