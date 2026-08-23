const fs = require('node:fs');
const path = require('node:path');

const { Pool } = require('pg');

const { planCommercialActions } = require('../src/action-planner');
const { executeActionPlan } = require('../src/effect-executor');
const { createHubSpotCrmAdapter } = require('../src/hubspot-adapter');
const { createHubSpotClient, HubSpotClientError } = require('../src/hubspot-client');
const {
  assertSyntheticHubSpotLead,
  readHubSpotConfiguration,
} = require('../src/hubspot-config');
const { normalizeLead } = require('../src/lead-input');
const { qualifyLead } = require('../src/pipeline');
const {
  assertLocalTestDatabaseUrl,
  readPostgresLeaseDurationMs,
} = require('../src/postgres-config');
const { PostgresEffectStore } = require('../src/postgres-effect-store');
const { runPostgresMigrations } = require('../src/postgres-migrations');
const {
  assertAuthenticatedHubSpotPortal,
  buildSafeHubSpotRunReport,
  safeRunnerErrorCode,
} = require('./hubspot-integration');

const FIXTURE_PATH = path.join(
  __dirname,
  '..',
  'examples',
  'lead-hot-hubspot.json',
);
const ZERO_AI_OUTPUT = Object.freeze({
  purchase_intent: 0,
  problem_fit: 0,
  clarity: 0,
  urgency_evidence: 0,
  confidence: 0.9,
  rationale: 'Synthetic deterministic HubSpot HOT integration baseline.',
});

async function assertConfiguredDealPipeline(client, pipelineId, stageId) {
  if (
    typeof client?.listDealPipelines !== 'function' ||
    typeof pipelineId !== 'string' ||
    typeof stageId !== 'string'
  ) {
    throw new HubSpotClientError('hubspot_deal_pipeline_preflight_error');
  }
  const pipelines = await client.listDealPipelines();
  const pipeline = pipelines.find(
    (candidate) => candidate.id === pipelineId && candidate.archived === false,
  );
  if (!pipeline) {
    throw new HubSpotClientError('hubspot_deal_pipeline_mismatch');
  }
  const stage = pipeline.stages.find(
    (candidate) => candidate.id === stageId && candidate.archived === false,
  );
  if (!stage) {
    throw new HubSpotClientError('hubspot_deal_stage_mismatch');
  }
}

async function main({ env = process.env, dependencies = {} } = {}) {
  const createClient = dependencies.createHubSpotClient ?? createHubSpotClient;
  const createPool = dependencies.createPool ?? ((options) => new Pool(options));
  const createCrmAdapter =
    dependencies.createHubSpotCrmAdapter ?? createHubSpotCrmAdapter;
  const executePlan = dependencies.executeActionPlan ?? executeActionPlan;
  const hubspot = readHubSpotConfiguration(env, {
    requireDealConfiguration: true,
  });
  const connectionString = env.POSTGRES_TEST_URL;
  assertLocalTestDatabaseUrl(connectionString);
  const client = createClient({
    token: hubspot.token,
    timeoutMs: hubspot.timeoutMs,
  });
  await assertAuthenticatedHubSpotPortal(client, hubspot.expectedPortalId);
  await assertConfiguredDealPipeline(
    client,
    hubspot.dealPipelineId,
    hubspot.dealStageId,
  );

  const lead = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8'));
  assertSyntheticHubSpotLead(lead);
  const normalizedLead = normalizeLead(lead);
  const qualification = qualifyLead(lead, ZERO_AI_OUTPUT);
  if (qualification.lead_category !== 'hot') {
    throw new TypeError('HubSpot HOT integration fixture must qualify as hot');
  }
  const plan = planCommercialActions(normalizedLead, qualification);
  const pool = createPool({
    connectionString,
    max: 2,
    connectionTimeoutMillis: 5000,
  });

  try {
    await runPostgresMigrations(pool);
    const diagnostics = [];
    const execution = await executePlan(plan, {
      store: new PostgresEffectStore({
        pool,
        leaseDurationMs: readPostgresLeaseDurationMs(env.POSTGRES_LEASE_MS),
      }),
      adapters: {
        crm: createCrmAdapter({
          client,
          contactEmailPolicy: 'omit',
          dealPipelineId: hubspot.dealPipelineId,
          dealStageId: hubspot.dealStageId,
          onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
        }),
      },
    });
    process.stdout.write(
      `${JSON.stringify(
        buildSafeHubSpotRunReport({
          qualification,
          execution,
          diagnostics,
          fixture: 'examples/lead-hot-hubspot.json',
        }),
        null,
        2,
      )}\n`,
    );
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(
      `${JSON.stringify({
        status: 'failed',
        internal_error_code: safeRunnerErrorCode(error),
      })}\n`,
    );
    process.exitCode = 1;
  });
}

module.exports = { assertConfiguredDealPipeline, main };
