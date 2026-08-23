const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { planCommercialActions } = require('../src/action-planner');
const { normalizeLead } = require('../src/lead-input');
const { qualifyLead } = require('../src/pipeline');
const { buildSlackHotAlertMessage } = require('../src/slack-message');

function alertEffect() {
  const lead = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'examples', 'lead-hot.json'), 'utf8'),
  );
  const qualification = qualifyLead(lead, {
    purchase_intent: 10,
    problem_fit: 8,
    clarity: 4,
    urgency_evidence: 3,
    confidence: 0.9,
    rationale: 'Synthetic factual evaluation.',
  });
  return planCommercialActions(normalizeLead(lead), qualification).effects.at(-1);
}

function context() {
  return {
    dependency_results: [
      { effect_type: 'crm.lead.upsert', external_reference: 'hubspot:contacts:101' },
      { effect_type: 'crm.opportunity.upsert', external_reference: 'hubspot:deals:202' },
      { effect_type: 'crm.follow_up.upsert', external_reference: 'hubspot:tasks:303' },
    ],
  };
}

test('builds closed accessible Slack message without mutating inputs', () => {
  const effect = alertEffect();
  const dependencies = context();
  const before = structuredClone({ effect, dependencies });

  const message = buildSlackHotAlertMessage(effect, dependencies);

  assert.deepEqual({ effect, dependencies }, before);
  assert.deepEqual(Object.keys(message).sort(), [
    'blocks',
    'metadata',
    'text',
    'unfurl_links',
  ]);
  assert.equal(message.unfurl_links, false);
  assert.equal(message.metadata.event_type, 'nexoflow_hot_lead_qualified');
  assert.deepEqual(Object.keys(message.metadata.event_payload).sort(), [
    'effect_key',
    'external_lead_id',
  ]);
  assert.match(message.text, /HubSpot Contact: 101/);
  assert.match(message.text, /HubSpot Deal: 202/);
  assert.equal(JSON.stringify(message).includes('@'), false);
});

test('escapes display text and rejects extra or malformed data', () => {
  const effect = alertEffect();
  effect.payload.company_name = 'Nexo <ops> & Co';
  const message = buildSlackHotAlertMessage(effect, context());
  assert.equal(JSON.stringify(message).includes('<ops>'), false);
  assert.match(message.text, /&lt;ops&gt; &amp; Co/);

  const extra = alertEffect();
  extra.payload.email = 'secret@example.example';
  assert.throws(() => buildSlackHotAlertMessage(extra, context()), /invalid/i);
  assert.equal(
    (() => {
      try { buildSlackHotAlertMessage(extra, context()); } catch (error) { return JSON.stringify(error); }
      return '';
    })().includes('secret@example.example'),
    false,
  );
});

test('requires all exact unique HubSpot dependency references', () => {
  const effect = alertEffect();
  for (const badContext of [
    { dependency_results: context().dependency_results.slice(0, 2) },
    { dependency_results: [...context().dependency_results, context().dependency_results[0]] },
    { dependency_results: context().dependency_results.map((entry, index) => index === 0 ? { ...entry, external_reference: 'hubspot:contacts:not-an-id' } : entry) },
    { dependency_results: context().dependency_results.map((entry, index) => index === 1 ? { ...entry, external_reference: 'https://secret.example/deal/202' } : entry) },
  ]) {
    assert.throws(() => buildSlackHotAlertMessage(effect, badContext), /invalid/i);
  }
});

test('accepts only the current HOT create-once effect identity', () => {
  for (const mutate of [
    (effect) => { effect.effect_type = 'crm.lead.upsert'; },
    (effect) => { effect.operation = 'upsert'; },
    (effect) => { effect.effect_key = 'effect:v1:' + '0'.repeat(64); },
    (effect) => { effect.payload.lead_category = 'warm'; },
    (effect) => { effect.payload.total_score = 74; },
    (effect) => { effect.depends_on.reverse(); },
  ]) {
    const effect = alertEffect();
    mutate(effect);
    assert.throws(() => buildSlackHotAlertMessage(effect, context()), /invalid/i);
  }
});
