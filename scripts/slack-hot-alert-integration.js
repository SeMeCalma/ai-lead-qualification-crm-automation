const fs = require('node:fs');
const path = require('node:path');

const { Pool } = require('pg');

const { planCommercialActions } = require('../src/action-planner');
const { createDesiredStateHash, executeActionPlan } = require('../src/effect-executor');
const { normalizeLead } = require('../src/lead-input');
const { qualifyLead } = require('../src/pipeline');
const { assertLocalTestDatabaseUrl, readPostgresLeaseDurationMs } = require('../src/postgres-config');
const { PostgresEffectStore } = require('../src/postgres-effect-store');
const { runPostgresMigrations } = require('../src/postgres-migrations');
const { createSlackHotAlertAdapter } = require('../src/slack-alert-adapter');
const { createSlackClient, SlackClientError } = require('../src/slack-client');
const { readSlackConfiguration } = require('../src/slack-config');
const { buildSlackHotAlertMessage } = require('../src/slack-message');

const FIXTURE_PATH = path.join(__dirname, '..', 'examples', 'lead-hot-hubspot.json');
const FIXTURE_LABEL = 'examples/lead-hot-hubspot.json';
const EXPECTED_EXTERNAL_LEAD_ID = 'lead_demo_hot_hubspot_001';
const EXPECTED_ALERT_EFFECT_KEY = 'effect:v1:a06609e395710fae55f527cbe550b8aafcd616d13873c2e115164f1454adef03';
const EXPECTED_ALERT_STATE_HASH = 'state:v1:08d6d91c42bb11ee3bc76ed822dd9f165eb9a0eba56c54bf4db714ab5c8074ea';
const HUBSPOT_REFERENCES = Object.freeze({
  'crm.lead.upsert': /^hubspot:contacts:[0-9]{1,32}$/,
  'crm.opportunity.upsert': /^hubspot:deals:[0-9]{1,32}$/,
  'crm.follow_up.upsert': /^hubspot:tasks:[0-9]{1,32}$/,
});
const SAFE_RUNNER_CODES = new Set([
  'slack_configuration_error',
  'slack_workspace_mismatch',
  'slack_request_construction_error',
  'slack_authentication_error',
  'slack_permission_error',
  'slack_channel_error',
  'slack_invalid_payload',
  'slack_rate_limit_error',
  'slack_delivery_unknown',
  'slack_invalid_response',
  'slack_provider_error',
  'slack_runner_identity_mismatch',
  'slack_runner_ledger_not_ready',
  'slack_runner_failed',
]);
const RUNNER_STAGES = Object.freeze([
  'configuration',
  'slack_authentication',
  'postgres_guard',
  'postgres_connection',
  'migration_verification',
  'fixture_loading',
  'plan_reconstruction',
  'store_construction',
  'ledger_validation',
  'executor_entry',
  'unknown',
]);
const RUNNER_STAGE_SET = new Set(RUNNER_STAGES);
const RUNNER_STAGE_CODES = Object.freeze({
  configuration: 'slack_runner_configuration_failed',
  slack_authentication: 'slack_runner_authentication_failed',
  postgres_guard: 'slack_runner_postgres_guard_failed',
  postgres_connection: 'slack_runner_postgres_connection_failed',
  migration_verification: 'slack_runner_migration_verification_failed',
  fixture_loading: 'slack_runner_fixture_loading_failed',
  plan_reconstruction: 'slack_runner_plan_reconstruction_failed',
  store_construction: 'slack_runner_store_construction_failed',
  ledger_validation: 'slack_runner_ledger_validation_failed',
  executor_entry: 'slack_runner_executor_entry_failed',
  unknown: 'slack_runner_failed',
});
const SAFE_AUTHENTICATION_CODES = new Set([
  'slack_authentication_error',
  'slack_workspace_mismatch',
  'slack_permission_error',
  'slack_rate_limit_error',
  'slack_invalid_response',
  'slack_provider_error',
]);
const TRUSTED_RUNNER_DIAGNOSTICS = new WeakMap();
const ZERO_AI_OUTPUT = Object.freeze({
  purchase_intent: 0,
  problem_fit: 0,
  clarity: 0,
  urgency_evidence: 0,
  confidence: 0.9,
  rationale: 'Synthetic deterministic Slack HOT baseline.',
});

class SlackRunnerError extends Error {
  constructor(code, message = 'Slack HOT runner failed') {
    super(message);
    this.name = 'SlackRunnerError';
    this.internal_error_code = SAFE_RUNNER_CODES.has(code) ? code : 'slack_runner_failed';
  }
}

function runnerError(code, message) {
  return new SlackRunnerError(code, message);
}

class SlackRunnerDiagnosticError extends Error {
  constructor(stage, code) {
    super('Slack HOT runner failed');
    this.name = 'SlackRunnerDiagnosticError';
    TRUSTED_RUNNER_DIAGNOSTICS.set(this, Object.freeze({ stage, code }));
  }
}

function trustedSlackAuthenticationCode(error) {
  try {
    if (!(error instanceof SlackClientError)) return null;
    const descriptor = Object.getOwnPropertyDescriptor(error, 'internal_error_code');
    const code = descriptor?.value;
    return SAFE_AUTHENTICATION_CODES.has(code) ? code : null;
  } catch {
    return null;
  }
}

async function runStage(stage, operation, { preserveSlackAuthentication = false } = {}) {
  try {
    return await operation();
  } catch (error) {
    const preserved = preserveSlackAuthentication
      ? trustedSlackAuthenticationCode(error)
      : null;
    throw new SlackRunnerDiagnosticError(
      stage,
      preserved ?? RUNNER_STAGE_CODES[stage],
    );
  }
}

function writesAuthorizedFrom(env) {
  try {
    return Object.getOwnPropertyDescriptor(env, 'SLACK_ALLOW_REAL_WRITES')?.value === 'true';
  } catch {
    return false;
  }
}

function buildSafeRunnerFailure(error, env = process.env) {
  let trusted;
  try {
    trusted = TRUSTED_RUNNER_DIAGNOSTICS.get(error);
  } catch {
    trusted = null;
  }
  const stage = RUNNER_STAGE_SET.has(trusted?.stage) ? trusted.stage : 'unknown';
  const code = trusted?.code;
  const allowedCode =
    code === RUNNER_STAGE_CODES[stage] ||
    (stage === 'slack_authentication' && SAFE_AUTHENTICATION_CODES.has(code));
  return Object.freeze({
    status: 'failed',
    real_writes_authorized: writesAuthorizedFrom(env),
    runner_stage: stage,
    internal_error_code: allowedCode ? code : 'slack_runner_failed',
  });
}

function readCanonicalFixture() {
  return JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8'));
}

function buildCanonicalPlan(lead) {
  let website;
  try { website = new URL(lead?.website); } catch { throw runnerError('slack_runner_identity_mismatch', 'Slack fixture identity is invalid'); }
  if (
    lead?.external_lead_id !== EXPECTED_EXTERNAL_LEAD_ID ||
    typeof lead.email !== 'string' || !lead.email.toLowerCase().endsWith('.example') ||
    !website.hostname.toLowerCase().endsWith('.example')
  ) throw runnerError('slack_runner_identity_mismatch', 'Slack fixture identity is invalid');
  const qualification = qualifyLead(lead, ZERO_AI_OUTPUT);
  const plan = planCommercialActions(normalizeLead(lead), qualification);
  const alert = plan.effects.at(-1);
  if (
    qualification.lead_category !== 'hot' ||
    plan.effect_identity_version !== '1' ||
    alert?.effect_type !== 'sales.hot_alert.create_once' ||
    alert.effect_identity_version !== '1' ||
    alert.effect_key !== EXPECTED_ALERT_EFFECT_KEY
  ) throw runnerError('slack_runner_identity_mismatch', 'Slack fixture identity is invalid');
  if (createDesiredStateHash(alert) !== EXPECTED_ALERT_STATE_HASH) {
    throw runnerError('slack_runner_identity_mismatch', 'Slack fixture desired state hash is invalid');
  }
  return { qualification, plan, alert };
}

async function dependencyResultsFromLedger(plan, store) {
  const results = [];
  for (const effect of plan.effects.slice(0, 3)) {
    const record = await store.get(effect.effect_key);
    const expectedHash = createDesiredStateHash(effect);
    const referencePattern = HUBSPOT_REFERENCES[effect.effect_type];
    if (
      record?.status !== 'succeeded' ||
      record.effect_type !== effect.effect_type ||
      record.operation !== 'upsert' ||
      record.desired_state_hash !== expectedHash ||
      record.applied_state_hash !== expectedHash ||
      !referencePattern?.test(record.external_reference ?? '')
    ) throw runnerError('slack_runner_ledger_not_ready', 'Slack CRM dependencies are not ready');
    results.push({ effect_type: effect.effect_type, external_reference: record.external_reference });
  }
  return results;
}

async function assertAlertLedgerReady(alert, store) {
  const record = await store.get(alert.effect_key);
  if (
    record === null ||
    record.effect_type !== alert.effect_type ||
    record.operation !== 'create_once' ||
    record.desired_state_hash !== EXPECTED_ALERT_STATE_HASH ||
    !['planned', 'failed_retryable', 'succeeded'].includes(record.status) ||
    (record.status === 'succeeded' && record.applied_state_hash !== EXPECTED_ALERT_STATE_HASH) ||
    (record.status !== 'succeeded' && record.applied_state_hash !== null)
  ) throw runnerError('slack_runner_ledger_not_ready', 'Slack alert ledger state requires separate recovery or repair');
  return record;
}

async function buildSlackMessagePreview({ plan, store, channelId }) {
  if (!/^[CG][A-Z0-9]{8,31}$/.test(channelId ?? '')) throw runnerError('slack_configuration_error', 'Slack preview channel is invalid');
  const alert = plan?.effects?.find((effect) => effect.effect_type === 'sales.hot_alert.create_once');
  if (alert?.effect_key !== EXPECTED_ALERT_EFFECT_KEY || createDesiredStateHash(alert) !== EXPECTED_ALERT_STATE_HASH) {
    throw runnerError('slack_runner_identity_mismatch', 'Slack preview plan identity is invalid');
  }
  const dependencyResults = await dependencyResultsFromLedger(plan, store);
  return Object.freeze({
    channel_id: channelId,
    message: buildSlackHotAlertMessage(alert, { dependency_results: dependencyResults }),
  });
}

function safeEffect(effect) {
  return Object.freeze({
    effect_type: effect.effect_type,
    status: effect.status,
    execution_action: effect.execution_action,
    attempt_count: effect.attempt_count,
    external_reference: effect.external_reference,
    internal_error_code: effect.internal_error_code,
    retryable: effect.retryable,
  });
}

function buildSafeRunReport(execution) {
  return Object.freeze({
    provider: 'slack',
    fixture: FIXTURE_LABEL,
    external_lead_id: EXPECTED_EXTERNAL_LEAD_ID,
    real_writes_authorized: true,
    processing_status: 'completed',
    execution_status: execution.execution_status,
    effects: Object.freeze(execution.effects.map(safeEffect)),
  });
}

async function runSlackHotAlertIntegration({ env = process.env, dependencies = {} } = {}) {
  const { slack, client } = await runStage('configuration', async () => {
    const loadConfiguration = dependencies.readSlackConfiguration ?? readSlackConfiguration;
    const configuration = loadConfiguration(env);
    if (configuration.writesAuthorized !== true) {
      throw runnerError('slack_configuration_error', 'Slack real writes are disabled');
    }
    const createClient = dependencies.createSlackClient ?? createSlackClient;
    return {
      slack: configuration,
      client: createClient({
        token: configuration.token,
        channelId: configuration.channelId,
        expectedTeamId: configuration.expectedTeamId,
        timeoutMs: configuration.timeoutMs,
        writesAuthorized: true,
      }),
    };
  });
  await runStage(
    'slack_authentication',
    () => client.verifyWorkspace(),
    { preserveSlackAuthentication: true },
  );

  const connectionString = await runStage('postgres_guard', () => {
    const value = env.POSTGRES_TEST_URL;
    const guard = dependencies.assertLocalTestDatabaseUrl ?? assertLocalTestDatabaseUrl;
    guard(value);
    return value;
  });
  const pool = await runStage('postgres_connection', async () => {
    const createPool = dependencies.createPool ?? ((options) => new Pool(options));
    const created = createPool({ connectionString, max: 4, connectionTimeoutMillis: 5000 });
    if (typeof created?.query !== 'function' || typeof created?.end !== 'function') {
      throw new TypeError('Slack runner requires a PostgreSQL pool');
    }
    try {
      await created.query('SELECT 1');
    } catch (error) {
      await created.end().catch(() => {});
      throw error;
    }
    return created;
  });
  try {
    const migrate = dependencies.runPostgresMigrations ?? runPostgresMigrations;
    await runStage('migration_verification', () => migrate(pool));
    const readFixture = dependencies.readFixture ?? readCanonicalFixture;
    const lead = await runStage('fixture_loading', () => readFixture());
    const constructPlan = dependencies.buildCanonicalPlan ?? buildCanonicalPlan;
    const { plan, alert } = await runStage(
      'plan_reconstruction',
      () => constructPlan(structuredClone(lead)),
    );
    const createStore = dependencies.createStore ?? ((options) => new PostgresEffectStore(options));
    const store = await runStage('store_construction', () => createStore({
      pool,
      leaseDurationMs: readPostgresLeaseDurationMs(env.POSTGRES_LEASE_MS),
    }));
    await runStage('ledger_validation', async () => {
      await dependencyResultsFromLedger(plan, store);
      await assertAlertLedgerReady(alert, store);
    });
    const execution = await runStage('executor_entry', async () => {
      const createAdapter = dependencies.createSlackHotAlertAdapter ?? createSlackHotAlertAdapter;
      const executePlan = dependencies.executeActionPlan ?? executeActionPlan;
      const adapter = createAdapter({ client });
      return executePlan(plan, { store, adapters: { sales: adapter } });
    });
    return buildSafeRunReport(execution);
  } finally {
    await pool.end();
  }
}

function safeRunnerErrorCode(error) {
  return buildSafeRunnerFailure(error).internal_error_code;
}

async function main() {
  const report = await runSlackHotAlertIntegration();
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`${JSON.stringify(buildSafeRunnerFailure(error))}\n`);
    process.exitCode = 1;
  });
}

module.exports = {
  EXPECTED_ALERT_EFFECT_KEY,
  EXPECTED_ALERT_STATE_HASH,
  RUNNER_STAGES,
  RUNNER_STAGE_CODES,
  buildSlackMessagePreview,
  buildSafeRunnerFailure,
  runSlackHotAlertIntegration,
  safeRunnerErrorCode,
};
