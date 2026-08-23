const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { planCommercialActions } = require('../src/action-planner');
const {
  HUBSPOT_MAPPING_VERSION,
  HUBSPOT_PROPERTY_REQUIREMENTS,
  mapEffectToHubSpot,
} = require('../src/hubspot-mapping');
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

test('HubSpot mapping v1 allowlists the contact payload exactly', () => {
  const effect = planFixture('lead-warm.json').effects[0];
  const original = structuredClone(effect);
  const mapping = mapEffectToHubSpot(effect);

  assert.equal(mapping.mapping_version, HUBSPOT_MAPPING_VERSION);
  assert.equal(mapping.object_type, 'contacts');
  assert.deepEqual(mapping.identity, {
    property: 'nexoflow_external_lead_id',
    value: 'lead_demo_warm_001',
  });
  assert.deepEqual(mapping.properties, {
    nexoflow_external_lead_id: 'lead_demo_warm_001',
    nexoflow_submitted_at: '2026-08-22T20:00:00.000Z',
    firstname: 'Mateo',
    lastname: 'Rojas',
    email: 'mateo@alturaconsulting.example',
    company: 'Altura Consulting',
    website: 'https://alturaconsulting.example',
    country: 'CO',
    nexoflow_service_interest: 'crm_integration',
    nexoflow_lead_category: 'warm',
    nexoflow_deterministic_score: '56',
    nexoflow_effective_ai_score: '0',
    nexoflow_total_score: '56',
    nexoflow_ai_policy_status: 'valid',
  });
  assert.deepEqual(effect, original);

  const serialized = JSON.stringify(mapping);
  for (const excluded of [
    'message',
    'rationale',
    'ai_components',
    'confidence',
    'provider',
    'model',
    'prompt',
    'token_usage',
    'diagnostic',
  ]) {
    assert.doesNotMatch(serialized, new RegExp(excluded, 'i'));
  }
});

test('contact email transport defaults to include and omit removes only email without mutation', () => {
  const lead = JSON.parse(
    fs.readFileSync(
      path.join(__dirname, '..', 'examples', 'lead-warm.json'),
      'utf8',
    ),
  );
  const effect = planFixture('lead-warm.json').effects[0];
  const original = structuredClone(effect);

  assert.match(lead.email, /@[^@]+\.example$/);

  const defaultMapping = mapEffectToHubSpot(effect);
  const included = mapEffectToHubSpot(effect, {
    contactEmailPolicy: 'include',
  });
  const omitted = mapEffectToHubSpot(effect, {
    contactEmailPolicy: 'omit',
  });

  assert.deepEqual(defaultMapping, included);
  assert.equal(included.properties.email, lead.email);
  assert.equal(Object.hasOwn(omitted.properties, 'email'), false);

  const expectedOmitted = structuredClone(included);
  delete expectedOmitted.properties.email;
  assert.deepEqual(omitted, expectedOmitted);
  assert.deepEqual(effect, original);
  assert.equal(effect.payload.email, lead.email);
  assert.equal(omitted.identity.value, 'lead_demo_warm_001');
});

test('contact email transport policy is closed and does not affect Deal or Task mappings', () => {
  const warmContact = planFixture('lead-warm.json').effects[0];
  for (const invalidPolicy of [null, true, '', 'drop', {}, []]) {
    assert.throws(
      () =>
        mapEffectToHubSpot(warmContact, {
          contactEmailPolicy: invalidPolicy,
        }),
      /contact email policy/,
    );
  }

  const hot = planFixture('lead-hot.json');
  const contact = {
    id: '101',
    properties: {
      nexoflow_submitted_at: '2026-08-22T14:00:00-05:00',
    },
  };
  const dealOptions = {
    dealPipelineId: 'default',
    dealStageId: 'appointmentscheduled',
  };

  assert.deepEqual(
    mapEffectToHubSpot(hot.effects[1], {
      ...dealOptions,
      contactEmailPolicy: 'include',
    }),
    mapEffectToHubSpot(hot.effects[1], {
      ...dealOptions,
      contactEmailPolicy: 'omit',
    }),
  );
  assert.deepEqual(
    mapEffectToHubSpot(hot.effects[2], {
      contact,
      contactEmailPolicy: 'include',
    }),
    mapEffectToHubSpot(hot.effects[2], {
      contact,
      contactEmailPolicy: 'omit',
    }),
  );
});

test('HubSpot opportunity and follow-up identities use stable effect keys', () => {
  const hot = planFixture('lead-hot.json');
  const opportunity = hot.effects[1];
  const followUp = hot.effects[2];
  const contact = {
    id: '101',
    properties: {
      nexoflow_submitted_at: '2026-08-22T14:00:00-05:00',
    },
  };

  const deal = mapEffectToHubSpot(opportunity, {
    dealPipelineId: 'default',
    dealStageId: 'appointmentscheduled',
  });
  const task = mapEffectToHubSpot(followUp, { contact });

  assert.deepEqual(deal.identity, {
    property: 'nexoflow_effect_key',
    value: opportunity.effect_key,
  });
  assert.equal(deal.properties.pipeline, 'default');
  assert.equal(deal.properties.dealstage, 'appointmentscheduled');
  assert.equal(deal.properties.nexoflow_effect_key, opportunity.effect_key);
  assert.deepEqual(task.identity, {
    property: 'nexoflow_effect_key',
    value: followUp.effect_key,
  });
  assert.equal(task.properties.hs_timestamp, contact.properties.nexoflow_submitted_at);
  assert.equal(task.properties.hs_task_priority, 'HIGH');
  assert.equal(task.properties.hs_task_status, 'NOT_STARTED');
  assert.equal(task.properties.hs_task_type, 'TODO');
});

test('normal follow-up maps only the approved priority without category policy', () => {
  const effect = planFixture('lead-warm.json').effects[1];
  const mapping = mapEffectToHubSpot(effect, {
    contact: {
      id: '102',
      properties: { nexoflow_submitted_at: '2026-08-22T15:00:00-05:00' },
    },
  });

  assert.equal(mapping.properties.hs_task_priority, 'MEDIUM');
  assert.equal(mapping.properties.nexoflow_lead_category, 'warm');
});

test('mapping rejects altered payload shapes and missing account configuration', () => {
  const hot = planFixture('lead-hot.json');
  const altered = structuredClone(hot.effects[0]);
  altered.payload.message = 'must not be forwarded';

  assert.throws(() => mapEffectToHubSpot(altered), /approved CRM effect payload/);
  assert.throws(
    () => mapEffectToHubSpot(hot.effects[1]),
    /deal pipeline and stage configuration/,
  );
  assert.throws(
    () => mapEffectToHubSpot(hot.effects[2], { contact: null }),
    /contact submitted timestamp/,
  );

  const forgedIdentity = structuredClone(hot.effects[0]);
  forgedIdentity.effect_key = `effect:v1:${'0'.repeat(64)}`;
  assert.throws(
    () => mapEffectToHubSpot(forgedIdentity),
    /approved CRM effect identity/,
  );
});

test('custom property requirements are closed and identity properties are unique', () => {
  assert.deepEqual(Object.keys(HUBSPOT_PROPERTY_REQUIREMENTS).sort(), [
    'contacts',
    'deals',
    'tasks',
  ]);
  for (const objectType of ['contacts', 'deals', 'tasks']) {
    const identity = HUBSPOT_PROPERTY_REQUIREMENTS[objectType].find(
      (property) => property.identity,
    );
    assert.ok(identity);
    assert.equal(identity.hasUniqueValue, true);
  }
});
