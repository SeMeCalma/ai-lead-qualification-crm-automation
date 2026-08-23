const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const packageJson = require('../package.json');
const { planCommercialActions } = require('../src/action-planner');
const { createDesiredStateHash, executeActionPlan } = require('../src/effect-executor');
const { createFakeCrmAdapter } = require('../src/fake-effect-adapters');
const { InMemoryEffectStore } = require('../src/in-memory-effect-store');
const { mapEffectToHubSpot } = require('../src/hubspot-mapping');
const { normalizeLead } = require('../src/lead-input');
const { qualifyLead } = require('../src/pipeline');
const {
  assertConfiguredDealPipeline,
  main,
} = require('../scripts/hubspot-hot-integration');

const root = path.join(__dirname, '..');
const readJson = (relativePath) =>
  JSON.parse(fs.readFileSync(path.join(root, relativePath), 'utf8'));
const zeroAi = {
  purchase_intent: 0,
  problem_fit: 0,
  clarity: 0,
  urgency_evidence: 0,
  confidence: 0.9,
  rationale: 'Synthetic deterministic HubSpot HOT integration baseline.',
};

function planFixture(filename) {
  const lead = readJson(`examples/${filename}`);
  return planCommercialActions(normalizeLead(lead), qualifyLead(lead, zeroAi));
}

test('HOT integration fixture is fixed, synthetic, deterministic, and collision-free', () => {
  const lead = readJson('examples/lead-hot-hubspot.json');
  const currentHot = planFixture('lead-hot.json');
  const warm = planFixture('lead-warm.json');
  const first = planFixture('lead-hot-hubspot.json');
  const second = planFixture('lead-hot-hubspot.json');

  assert.equal(lead.external_lead_id, 'lead_demo_hot_hubspot_001');
  assert.equal(lead.email.split('@').at(-1).endsWith('.example'), true);
  assert.equal(new URL(lead.website).hostname.endsWith('.example'), true);
  assert.equal(first.lead_category, 'hot');
  assert.equal(first.effects.length, 4);
  assert.deepEqual(
    first.effects.map((effect) => [effect.effect_key, createDesiredStateHash(effect)]),
    second.effects.map((effect) => [effect.effect_key, createDesiredStateHash(effect)]),
  );
  assert.equal(new Set(first.effects.map((effect) => effect.effect_key)).size, 4);
  const oldKeys = new Set(
    [...currentHot.effects, ...warm.effects].map((effect) => effect.effect_key),
  );
  assert.equal(first.effects.some((effect) => oldKeys.has(effect.effect_key)), false);
});

test('HOT integration command is explicit and cannot select an arbitrary fixture', () => {
  assert.equal(
    packageJson.scripts['test:hubspot:hot'],
    'node --env-file=.env scripts/hubspot-hot-integration.js',
  );
  const source = fs.readFileSync(
    path.join(root, 'scripts', 'hubspot-hot-integration.js'),
    'utf8',
  );
  assert.match(source, /['"]examples['"],\s*['"]lead-hot-hubspot\.json/);
  assert.doesNotMatch(source, /process\.argv|createFakeSalesAlertAdapter/);
  assert.match(source, /contactEmailPolicy:\s*['"]omit['"]/);
});

test('HOT integration mappings use the approved Contact, Deal, and urgent Task state', () => {
  const plan = planFixture('lead-hot-hubspot.json');
  const original = structuredClone(plan);
  const contact = mapEffectToHubSpot(plan.effects[0], {
    contactEmailPolicy: 'omit',
  });
  const deal = mapEffectToHubSpot(plan.effects[1], {
    contactEmailPolicy: 'omit',
    dealPipelineId: 'default',
    dealStageId: 'qualifiedtobuy',
  });
  const task = mapEffectToHubSpot(plan.effects[2], {
    contactEmailPolicy: 'omit',
    contact: {
      id: '123',
      properties: { nexoflow_submitted_at: '2026-08-22T19:30:00.000Z' },
    },
  });

  assert.equal(contact.identity.property, 'nexoflow_external_lead_id');
  assert.equal(Object.hasOwn(contact.properties, 'email'), false);
  assert.deepEqual(Object.keys(deal.properties), [
    'nexoflow_effect_key',
    'nexoflow_external_lead_id',
    'dealname',
    'pipeline',
    'dealstage',
    'nexoflow_service_interest',
    'nexoflow_lead_category',
    'nexoflow_total_score',
  ]);
  assert.equal(deal.identity.property, 'nexoflow_effect_key');
  assert.equal(deal.properties.pipeline, 'default');
  assert.equal(deal.properties.dealstage, 'qualifiedtobuy');
  assert.equal(task.identity.property, 'nexoflow_effect_key');
  assert.equal(task.properties.hs_task_priority, 'HIGH');
  assert.equal(task.properties.hs_task_status, 'NOT_STARTED');
  assert.equal(task.properties.hs_task_type, 'TODO');
  assert.deepEqual(plan, original);
});

test('Deal pipeline preflight accepts only an active configured stage in its pipeline', async () => {
  const client = {
    listDealPipelines: async () => [
      {
        id: 'default',
        archived: false,
        stages: [{ id: 'qualifiedtobuy', archived: false }],
      },
      {
        id: 'archived',
        archived: true,
        stages: [{ id: 'qualifiedtobuy', archived: false }],
      },
    ],
  };

  await assert.doesNotReject(() =>
    assertConfiguredDealPipeline(client, 'default', 'qualifiedtobuy'),
  );
  await assert.rejects(
    assertConfiguredDealPipeline(client, 'missing', 'qualifiedtobuy'),
    (error) => error.internal_error_code === 'hubspot_deal_pipeline_mismatch',
  );
  await assert.rejects(
    assertConfiguredDealPipeline(client, 'default', 'missing'),
    (error) => error.internal_error_code === 'hubspot_deal_stage_mismatch',
  );
  await assert.rejects(
    assertConfiguredDealPipeline(client, 'archived', 'qualifiedtobuy'),
    (error) => error.internal_error_code === 'hubspot_deal_pipeline_mismatch',
  );
});

test('pipeline or portal mismatch aborts HOT before pool, adapters, or executor', async () => {
  for (const scenario of ['portal', 'pipeline']) {
    const calls = [];
    await assert.rejects(
      main({
        env: {
          HUBSPOT_PRIVATE_APP_TOKEN: 'SENSITIVE_TEST_TOKEN',
          HUBSPOT_ALLOW_REAL_WRITES: 'true',
          HUBSPOT_EXPECTED_PORTAL_ID: '51910896',
          HUBSPOT_DEAL_PIPELINE: 'default',
          HUBSPOT_DEAL_STAGE: 'qualifiedtobuy',
          POSTGRES_TEST_URL:
            'postgresql://lead_qualification:local_dev_only@127.0.0.1:55432/lead_qualification_test',
        },
        dependencies: {
          createHubSpotClient: () => ({
            getAccountDetails: async () => {
              calls.push('account-info');
              return { portalId: scenario === 'portal' ? 12345678 : 51910896 };
            },
            listDealPipelines: async () => {
              calls.push('pipelines');
              return [];
            },
          }),
          createPool: () => {
            calls.push('pool');
            throw new Error('pool must not be created');
          },
          createHubSpotCrmAdapter: () => {
            calls.push('adapter');
            throw new Error('adapter must not be created');
          },
          executeActionPlan: async () => {
            calls.push('executor');
            throw new Error('executor must not run');
          },
        },
      }),
      (error) => {
        assert.doesNotMatch(JSON.stringify(error), /SENSITIVE_TEST_TOKEN/);
        return true;
      },
    );
    assert.deepEqual(
      calls,
      scenario === 'portal' ? ['account-info'] : ['account-info', 'pipelines'],
    );
  }
});

test('matching portal, pipeline, and stage let HOT advance only after both GET preflights', async () => {
  const calls = [];
  const afterPreflight = new Error('local_after_hot_preflight_sentinel');
  await assert.rejects(
    main({
      env: {
        HUBSPOT_PRIVATE_APP_TOKEN: 'SENSITIVE_TEST_TOKEN',
        HUBSPOT_ALLOW_REAL_WRITES: 'true',
        HUBSPOT_EXPECTED_PORTAL_ID: '51910896',
        HUBSPOT_DEAL_PIPELINE: 'default',
        HUBSPOT_DEAL_STAGE: 'qualifiedtobuy',
        POSTGRES_TEST_URL:
          'postgresql://lead_qualification:local_dev_only@127.0.0.1:55432/lead_qualification_test',
      },
      dependencies: {
        createHubSpotClient: () => ({
          getAccountDetails: async () => {
            calls.push('account-info');
            return { portalId: 51910896 };
          },
          listDealPipelines: async () => {
            calls.push('pipelines');
            return [
              {
                id: 'default',
                archived: false,
                stages: [{ id: 'qualifiedtobuy', archived: false }],
              },
            ];
          },
        }),
        createPool: () => {
          calls.push('pool');
          throw afterPreflight;
        },
      },
    }),
    (error) => error === afterPreflight,
  );
  assert.deepEqual(calls, ['account-info', 'pipelines', 'pool']);
});

test('HOT runner configures only CRM capability and leaves alert terminal without fake success', async () => {
  const plan = planFixture('lead-hot-hubspot.json');
  const store = new InMemoryEffectStore();
  const crm = createFakeCrmAdapter();
  const adapters = { crm };

  const first = await executeActionPlan(plan, { store, adapters });
  const second = await executeActionPlan(plan, { store, adapters });
  const alert = await store.get(plan.effects[3].effect_key);

  assert.deepEqual(
    first.effects.slice(0, 3).map((effect) => effect.status),
    ['succeeded', 'succeeded', 'succeeded'],
  );
  assert.equal(first.effects[3].status, 'failed_terminal');
  assert.equal(first.effects[3].internal_error_code, 'adapter_not_configured');
  assert.equal(alert.applied_state_hash, null);
  assert.equal(alert.external_reference, null);
  assert.equal(crm.invocations.length, 3);
  assert.deepEqual(
    second.effects.slice(0, 3).map((effect) => effect.execution_action),
    ['suppressed_unchanged', 'suppressed_unchanged', 'suppressed_unchanged'],
  );
  assert.equal(second.effects[3].execution_action, 'terminal');
  assert.equal(crm.invocations.length, 3);
});
