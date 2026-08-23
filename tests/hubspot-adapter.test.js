const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { planCommercialActions } = require('../src/action-planner');
const { executeActionPlan } = require('../src/effect-executor');
const { createFakeSalesAlertAdapter } = require('../src/fake-effect-adapters');
const { createHubSpotCrmAdapter } = require('../src/hubspot-adapter');
const { HubSpotClientError } = require('../src/hubspot-client');
const {
  HUBSPOT_PROPERTY_REQUIREMENTS,
  mapEffectToHubSpot,
} = require('../src/hubspot-mapping');
const { InMemoryEffectStore } = require('../src/in-memory-effect-store');
const { normalizeLead } = require('../src/lead-input');
const { qualifyLead } = require('../src/pipeline');

const zeroAiOutput = {
  purchase_intent: 0,
  problem_fit: 0,
  clarity: 0,
  urgency_evidence: 0,
  confidence: 0.9,
  rationale: 'Synthetic factual evaluation.',
};

function planFixture(filename) {
  const lead = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'examples', filename), 'utf8'),
  );
  return planCommercialActions(
    normalizeLead(lead),
    qualifyLead(lead, zeroAiOutput),
  );
}

function propertyDefinitions(objectType) {
  return HUBSPOT_PROPERTY_REQUIREMENTS[objectType].map((property) => ({
    name: property.name,
    type: property.type,
    hasUniqueValue: property.hasUniqueValue ?? false,
  }));
}

function createFakeHubSpotClient({ initial = {}, faults = [] } = {}) {
  const records = new Map();
  for (const [key, value] of Object.entries(initial)) {
    records.set(key, structuredClone(value));
  }
  const calls = [];
  let nextId = 100;
  const faultQueue = [...faults];

  function recordKey(objectType, identityProperty, identityValue) {
    return `${objectType}:${identityProperty}:${identityValue}`;
  }

  function faultFor(method) {
    const index = faultQueue.findIndex((fault) => fault.method === method);
    if (index < 0) return null;
    return faultQueue.splice(index, 1)[0].error;
  }

  return {
    calls,
    records,
    async listProperties(objectType) {
      calls.push({ method: 'listProperties', objectType });
      const fault = faultFor('listProperties');
      if (fault) throw fault;
      return propertyDefinitions(objectType);
    },
    async readByUniqueProperty(objectType, identityProperty, identityValue) {
      calls.push({ method: 'read', objectType, identityProperty, identityValue });
      const fault = faultFor('read');
      if (fault) throw fault;
      return structuredClone(
        records.get(recordKey(objectType, identityProperty, identityValue)) ?? null,
      );
    },
    async batchUpsert(objectType, identityProperty, identityValue, properties) {
      calls.push({
        method: 'upsert',
        objectType,
        identityProperty,
        identityValue,
        properties: structuredClone(properties),
      });
      const key = recordKey(objectType, identityProperty, identityValue);
      const current = records.get(key);
      const externalRecord = {
        id: current?.id ?? String(nextId++),
        properties: structuredClone(properties),
      };
      const fault = faultFor('upsert_after_apply');
      if (fault) {
        records.set(key, externalRecord);
        throw fault;
      }
      const beforeFault = faultFor('upsert');
      if (beforeFault) throw beforeFault;
      records.set(key, externalRecord);
      return structuredClone(externalRecord);
    },
    async associateDefault(fromObjectType, fromId, toObjectType, toId) {
      calls.push({ method: 'associate', fromObjectType, fromId, toObjectType, toId });
      const fault = faultFor('associate');
      if (fault) throw fault;
    },
  };
}

function adapter(client) {
  return createHubSpotCrmAdapter({
    client,
    dealPipelineId: 'default',
    dealStageId: 'appointmentscheduled',
  });
}

function adapterWithEmailPolicy(client, contactEmailPolicy) {
  return createHubSpotCrmAdapter({
    client,
    contactEmailPolicy,
    dealPipelineId: 'default',
    dealStageId: 'appointmentscheduled',
  });
}

test('HubSpot adapter creates and updates only through stable upsert identity', async () => {
  const plan = planFixture('lead-warm.json');
  const leadEffect = plan.effects[0];
  const client = createFakeHubSpotClient();
  const crm = adapter(client);

  const created = await crm.execute(leadEffect);
  const changed = structuredClone(leadEffect);
  changed.payload.phone = '+1-202-555-0101';
  const updated = await crm.execute(changed);

  assert.deepEqual(created, {
    status: 'succeeded',
    external_reference: 'hubspot:contacts:100',
  });
  assert.equal(updated.status, 'succeeded');
  assert.equal(client.calls.filter((call) => call.method === 'upsert').length, 2);
  assert.equal(
    client.calls.filter((call) => call.method === 'upsert')[1].identityValue,
    leadEffect.payload.external_lead_id,
  );
});

test('already-applied state is reconciled without a duplicate external write', async () => {
  const effect = planFixture('lead-warm.json').effects[0];
  const mapping = mapEffectToHubSpot(effect);
  const key = `${mapping.object_type}:${mapping.identity.property}:${mapping.identity.value}`;
  const client = createFakeHubSpotClient({
    initial: { [key]: { id: '321', properties: mapping.properties } },
  });

  const result = await adapter(client).execute(effect);

  assert.deepEqual(result, {
    status: 'succeeded',
    external_reference: 'hubspot:contacts:321',
  });
  assert.equal(client.calls.filter((call) => call.method === 'upsert').length, 0);
});

test('omit excludes email from both Contact upsert and reconciliation state', async () => {
  const effect = planFixture('lead-warm.json').effects[0];
  const original = structuredClone(effect);
  const omittedMapping = mapEffectToHubSpot(effect, {
    contactEmailPolicy: 'omit',
  });
  const key = `${omittedMapping.object_type}:${omittedMapping.identity.property}:${omittedMapping.identity.value}`;
  const existingClient = createFakeHubSpotClient({
    initial: { [key]: { id: '321', properties: omittedMapping.properties } },
  });

  const reconciled = await adapterWithEmailPolicy(
    existingClient,
    'omit',
  ).execute(effect);

  assert.equal(reconciled.status, 'succeeded');
  assert.equal(
    existingClient.calls.filter((call) => call.method === 'upsert').length,
    0,
  );

  const createClient = createFakeHubSpotClient();
  const created = await adapterWithEmailPolicy(createClient, 'omit').execute(effect);
  const request = createClient.calls.find((call) => call.method === 'upsert');

  assert.equal(created.status, 'succeeded');
  assert.equal(request.identityProperty, 'nexoflow_external_lead_id');
  assert.equal(request.identityValue, 'lead_demo_warm_001');
  assert.equal(Object.hasOwn(request.properties, 'email'), false);
  assert.deepEqual(request.properties, omittedMapping.properties);
  assert.deepEqual(effect, original);
});

test('include reconciliation still requires email and remains the adapter default', async () => {
  const effect = planFixture('lead-warm.json').effects[0];
  const omittedMapping = mapEffectToHubSpot(effect, {
    contactEmailPolicy: 'omit',
  });
  const key = `${omittedMapping.object_type}:${omittedMapping.identity.property}:${omittedMapping.identity.value}`;

  for (const createAdapter of [adapter, (client) => adapterWithEmailPolicy(client, 'include')]) {
    const client = createFakeHubSpotClient({
      initial: { [key]: { id: '321', properties: omittedMapping.properties } },
    });
    const result = await createAdapter(client).execute(effect);
    const request = client.calls.find((call) => call.method === 'upsert');

    assert.equal(result.status, 'succeeded');
    assert.equal(request.properties.email, effect.payload.email);
  }
});

test('invalid contact email policies fail closed before any client operation', () => {
  const client = createFakeHubSpotClient();
  for (const contactEmailPolicy of [null, true, '', 'drop', {}, []]) {
    assert.throws(
      () => createHubSpotCrmAdapter({ client, contactEmailPolicy }),
      /contact email policy/,
    );
  }
  assert.deepEqual(client.calls, []);
});

test('opportunity and task reconcile their contact association', async () => {
  const plan = planFixture('lead-hot.json');
  const client = createFakeHubSpotClient();
  const crm = adapter(client);

  assert.equal((await crm.execute(plan.effects[0])).status, 'succeeded');
  assert.equal((await crm.execute(plan.effects[1])).status, 'succeeded');
  assert.equal((await crm.execute(plan.effects[2])).status, 'succeeded');

  const upserts = client.calls.filter((call) => call.method === 'upsert');
  assert.deepEqual(
    upserts.map((call) => call.objectType),
    ['contacts', 'deals', 'tasks'],
  );
  assert.equal(upserts[2].properties.hs_timestamp, '2026-08-22T19:30:00.000Z');
  assert.deepEqual(
    client.calls
      .filter((call) => call.method === 'associate')
      .map((call) => [call.fromObjectType, call.toObjectType]),
    [
      ['deals', 'contacts'],
      ['tasks', 'contacts'],
    ],
  );
});

test('crash-window retry reads applied HubSpot state and does not duplicate the record', async () => {
  const effect = planFixture('lead-warm.json').effects[0];
  const client = createFakeHubSpotClient({
    faults: [
      {
        method: 'upsert_after_apply',
        error: new HubSpotClientError('hubspot_transport_error', {
          retryable: true,
        }),
      },
    ],
  });
  const crm = adapter(client);

  const lostAcknowledgement = await crm.execute(effect);
  const reconciled = await crm.execute(effect);

  assert.deepEqual(lostAcknowledgement, {
    status: 'failed',
    retryable: true,
    internal_error_code: 'hubspot_transport_error',
  });
  assert.equal(reconciled.status, 'succeeded');
  assert.equal(client.calls.filter((call) => call.method === 'upsert').length, 1);
});

test('409 is reconciled only when the stable identity now has desired state', async () => {
  const effect = planFixture('lead-warm.json').effects[0];
  const desired = mapEffectToHubSpot(effect);
  let reads = 0;
  const client = createFakeHubSpotClient({
    faults: [
      {
        method: 'upsert',
        error: new HubSpotClientError('hubspot_conflict', {
          provider_http_status: 409,
          retryable: true,
        }),
      },
    ],
  });
  const originalRead = client.readByUniqueProperty;
  client.readByUniqueProperty = async (...args) => {
    reads += 1;
    if (reads === 2) {
      return { id: '777', properties: desired.properties };
    }
    return originalRead.apply(client, args);
  };

  const result = await adapter(client).execute(effect);

  assert.deepEqual(result, {
    status: 'succeeded',
    external_reference: 'hubspot:contacts:777',
  });
  assert.equal(client.calls.filter((call) => call.method === 'upsert').length, 1);
});

test('missing or invalid property configuration fails closed before writes', async () => {
  const effect = planFixture('lead-warm.json').effects[0];
  const missingClient = createFakeHubSpotClient();
  missingClient.listProperties = async () => [];
  const invalidUniqueClient = createFakeHubSpotClient();
  invalidUniqueClient.listProperties = async (objectType) =>
    propertyDefinitions(objectType).map((property) => ({
      ...property,
      hasUniqueValue: false,
    }));

  for (const client of [missingClient, invalidUniqueClient]) {
    const result = await adapter(client).execute(effect);
    assert.deepEqual(result, {
      status: 'failed',
      retryable: false,
      internal_error_code: 'hubspot_property_configuration_error',
    });
    assert.equal(client.calls.filter((call) => call.method === 'upsert').length, 0);
  }
});

test('adapter maps safe client failures and never returns arbitrary details', async () => {
  const effect = planFixture('lead-warm.json').effects[0];
  const codes = [
    ['hubspot_bad_request', false],
    ['hubspot_authentication_error', false],
    ['hubspot_permission_error', false],
    ['hubspot_not_found', false],
    ['hubspot_rate_limit_error', true],
    ['hubspot_server_error', true],
    ['hubspot_timeout', true],
    ['hubspot_transport_error', true],
    ['hubspot_empty_response', true],
    ['hubspot_invalid_json', true],
  ];

  for (const [code, retryable] of codes) {
    const client = createFakeHubSpotClient({
      faults: [
        {
          method: 'listProperties',
          error: new HubSpotClientError(code, {
            retryable,
            unsafe: 'SENSITIVE_SENTINEL',
          }),
        },
      ],
    });
    const result = await adapter(client).execute(effect);
    assert.deepEqual(result, {
      status: 'failed',
      retryable,
      internal_error_code: code,
    });
    assert.doesNotMatch(JSON.stringify(result), /SENSITIVE|stack|message|token|header/i);
  }
});

test('adapter emits safe diagnostics through an optional observer without persisting them in its result', async () => {
  const effect = planFixture('lead-warm.json').effects[0];
  const diagnostics = [];
  const client = createFakeHubSpotClient({
    faults: [
      {
        method: 'listProperties',
        error: new HubSpotClientError('hubspot_bad_request', {
          provider_http_status: 400,
          provider_category: 'VALIDATION_ERROR',
          provider_error_code: 'INVALID_INTEGER',
          provider_property_name: 'nexoflow_total_score',
          provider_error_shape: 'standard_error',
          provider_error_code_status: 'allowlisted',
          provider_property_name_status: 'allowlisted',
          retryable: false,
          unsafe: 'SENSITIVE_TEST_TOKEN',
        }),
      },
    ],
  });
  const crmAdapter = createHubSpotCrmAdapter({
    client,
    onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
  });

  const result = await crmAdapter.execute(effect);

  assert.deepEqual(result, {
    status: 'failed',
    retryable: false,
    internal_error_code: 'hubspot_bad_request',
  });
  assert.deepEqual(diagnostics, [
    {
      provider_http_status: 400,
      provider_category: 'VALIDATION_ERROR',
      provider_error_code: 'INVALID_INTEGER',
      provider_property_name: 'nexoflow_total_score',
      provider_error_shape: 'standard_error',
      provider_error_code_status: 'allowlisted',
      provider_property_name_status: 'allowlisted',
      internal_error_code: 'hubspot_bad_request',
      retryable: false,
    },
  ]);
  assert.doesNotMatch(JSON.stringify({ result, diagnostics }), /SENSITIVE|message|stack|header/i);
});

test('diagnostic observer failures cannot change adapter failure semantics', async () => {
  const effect = planFixture('lead-warm.json').effects[0];
  const client = createFakeHubSpotClient({
    faults: [
      {
        method: 'listProperties',
        error: new HubSpotClientError('hubspot_bad_request', {
          provider_http_status: 400,
          provider_category: 'VALIDATION_ERROR',
          provider_error_code: 'INVALID_INTEGER',
          retryable: false,
        }),
      },
    ],
  });
  const crmAdapter = createHubSpotCrmAdapter({
    client,
    onDiagnostic: () => {
      throw new Error('SENSITIVE_TEST_TOKEN');
    },
  });

  assert.deepEqual(await crmAdapter.execute(effect), {
    status: 'failed',
    retryable: false,
    internal_error_code: 'hubspot_bad_request',
  });
});

test('repeated executor execution with lost ledger history does not duplicate HubSpot objects', async () => {
  const plan = planFixture('lead-warm.json');
  const client = createFakeHubSpotClient();
  const adapters = { crm: adapter(client), sales: createFakeSalesAlertAdapter() };

  await executeActionPlan(plan, { store: new InMemoryEffectStore(), adapters });
  await executeActionPlan(plan, { store: new InMemoryEffectStore(), adapters });

  const upserts = client.calls.filter((call) => call.method === 'upsert');
  assert.equal(upserts.filter((call) => call.objectType === 'contacts').length, 1);
  assert.equal(upserts.filter((call) => call.objectType === 'tasks').length, 1);
});

test('adapter supports exactly the executor CRM effects and performs no hidden policy', async () => {
  const client = createFakeHubSpotClient();
  const crm = adapter(client);
  const unsupported = {
    ...planFixture('lead-hot.json').effects[3],
    payload: {},
  };

  assert.deepEqual(await crm.execute(unsupported), {
    status: 'failed',
    retryable: false,
    internal_error_code: 'unsupported_effect_type',
  });
  assert.equal(client.calls.length, 0);

  const forged = structuredClone(planFixture('lead-hot.json').effects[1]);
  forged.effect_key = `effect:v1:${'0'.repeat(64)}`;
  assert.deepEqual(await crm.execute(forged), {
    status: 'failed',
    retryable: false,
    internal_error_code: 'hubspot_mapping_error',
  });
  assert.equal(client.calls.length, 0);
});
