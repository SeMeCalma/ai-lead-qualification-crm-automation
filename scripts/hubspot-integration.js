const fs = require('node:fs');
const path = require('node:path');

const { Pool } = require('pg');

const { planCommercialActions } = require('../src/action-planner');
const { executeActionPlan } = require('../src/effect-executor');
const { createFakeSalesAlertAdapter } = require('../src/fake-effect-adapters');
const { createHubSpotCrmAdapter } = require('../src/hubspot-adapter');
const {
  createHubSpotClient,
  HubSpotClientError,
  safeHubSpotDiagnosticFromError,
} = require('../src/hubspot-client');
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

const FIXTURE_PATH = path.join(__dirname, '..', 'examples', 'lead-warm.json');
const ZERO_AI_OUTPUT = Object.freeze({
  purchase_intent: 0,
  problem_fit: 0,
  clarity: 0,
  urgency_evidence: 0,
  confidence: 0.9,
  rationale: 'Synthetic deterministic HubSpot integration baseline.',
});

function safeHubSpotDiagnostics(diagnostics) {
  if (!Array.isArray(diagnostics)) return [];
  try {
    return diagnostics
      .slice(0, 8)
      .map((diagnostic) => safeHubSpotDiagnosticFromError(diagnostic));
  } catch {
    return [];
  }
}

function buildSafeHubSpotRunReport({
  qualification,
  execution,
  diagnostics = [],
  fixture = 'examples/lead-warm.json',
}) {
  const safeDiagnostics = safeHubSpotDiagnostics(diagnostics);
  return {
    provider: 'hubspot',
    fixture,
    external_lead_id: qualification.external_lead_id,
    deterministic_score: qualification.deterministic_score,
    effective_ai_score: qualification.effective_ai_score,
    total_score: qualification.total_score,
    lead_category: qualification.lead_category,
    processing_status: qualification.processing_status,
    execution_status: execution.execution_status,
    effects: execution.effects.map((effect) => ({
      effect_type: effect.effect_type,
      status: effect.status,
      execution_action: effect.execution_action,
      external_reference: effect.external_reference,
      internal_error_code: effect.internal_error_code ?? null,
      retryable: effect.retryable ?? null,
    })),
    ...(safeDiagnostics.length === 0
      ? {}
      : { hubspot_diagnostics: safeDiagnostics }),
  };
}

function safeRunnerErrorCode(error) {
  return typeof error?.internal_error_code === 'string' &&
    /^[a-z][a-z0-9_]{0,63}$/.test(error.internal_error_code)
    ? error.internal_error_code
    : 'hubspot_integration_failed';
}

async function assertAuthenticatedHubSpotPortal(client, expectedPortalId) {
  if (
    typeof client?.getAccountDetails !== 'function' ||
    !Number.isSafeInteger(expectedPortalId) ||
    expectedPortalId <= 0
  ) {
    throw new HubSpotClientError('hubspot_portal_preflight_error');
  }
  const account = await client.getAccountDetails();
  if (
    !Number.isSafeInteger(account?.portalId) ||
    account.portalId <= 0
  ) {
    throw new HubSpotClientError('hubspot_invalid_account_details');
  }
  if (account.portalId !== expectedPortalId) {
    throw new HubSpotClientError('hubspot_portal_mismatch');
  }
}

async function main({ env = process.env, dependencies = {} } = {}) {
  const createClient =
    dependencies.createHubSpotClient ?? createHubSpotClient;
  const createPool =
    dependencies.createPool ?? ((options) => new Pool(options));
  const createCrmAdapter =
    dependencies.createHubSpotCrmAdapter ?? createHubSpotCrmAdapter;
  const executePlan = dependencies.executeActionPlan ?? executeActionPlan;
  const hubspot = readHubSpotConfiguration(env);
  const connectionString = env.POSTGRES_TEST_URL;
  assertLocalTestDatabaseUrl(connectionString);
  const client = createClient({
    token: hubspot.token,
    timeoutMs: hubspot.timeoutMs,
  });
  await assertAuthenticatedHubSpotPortal(client, hubspot.expectedPortalId);

  const lead = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8'));
  assertSyntheticHubSpotLead(lead);
  const normalizedLead = normalizeLead(lead);
  const qualification = qualifyLead(lead, ZERO_AI_OUTPUT);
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
        sales: createFakeSalesAlertAdapter(),
      },
    });
    process.stdout.write(
      `${JSON.stringify(buildSafeHubSpotRunReport({ qualification, execution, diagnostics }), null, 2)}\n`,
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

module.exports = {
  assertAuthenticatedHubSpotPortal,
  buildSafeHubSpotRunReport,
  main,
  safeRunnerErrorCode,
  safeHubSpotDiagnostics,
};
