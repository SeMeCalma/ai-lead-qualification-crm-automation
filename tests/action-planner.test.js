const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const {
  EFFECT_CATALOG,
  EFFECT_IDENTITY_VERSION,
  PLAN_VERSION,
  buildCrmLeadPayload,
  createEffectKey,
  planCommercialActions,
} = require('../src/action-planner');
const { normalizeLead } = require('../src/lead-input');
const { qualifyLead } = require('../src/pipeline');
const { validateActionPlanSchema } = require('../src/schema-validation');

const readJson = (relativePath) =>
  JSON.parse(fs.readFileSync(path.join(__dirname, '..', relativePath), 'utf8'));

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
  rationale: 'Evaluación simulada, factual y sintética.',
});

function qualifiedFixture(filename, output = aiOutput()) {
  const rawLead = readJson(`examples/${filename}`);
  return {
    normalizedLead: normalizeLead(rawLead),
    qualification: qualifyLead(rawLead, output),
  };
}

function effectByType(plan, effectType) {
  return plan.effects.find((effect) => effect.effect_type === effectType);
}

const CRM_LEAD_PAYLOAD_FIELDS = [
  'ai_policy_status',
  'budget_usd',
  'company_name',
  'company_size',
  'consent_to_contact',
  'country',
  'current_automation_tool',
  'current_crm',
  'decision_role',
  'deterministic_score',
  'effective_ai_score',
  'email',
  'external_lead_id',
  'first_name',
  'last_name',
  'lead_category',
  'monthly_leads',
  'phone',
  'preferred_language',
  'service_interest',
  'source',
  'submitted_at',
  'timeframe',
  'total_score',
  'utm_campaign',
  'utm_source',
  'website',
];

test('effect catalog is closed and maps each approved type to its operation', () => {
  assert.deepEqual(EFFECT_CATALOG, {
    'crm.lead.upsert': { operation: 'upsert' },
    'crm.opportunity.upsert': { operation: 'upsert' },
    'crm.follow_up.upsert': { operation: 'upsert' },
    'sales.hot_alert.create_once': { operation: 'create_once' },
  });
  assert.equal(PLAN_VERSION, '1');
  assert.equal(EFFECT_IDENTITY_VERSION, '1');
  assert.equal(Object.isFrozen(EFFECT_CATALOG), true);
});

test('HOT plans the exact v1 matrix with explicit dependencies', () => {
  const { normalizedLead, qualification } = qualifiedFixture('lead-hot.json');
  const plan = planCommercialActions(normalizedLead, qualification);

  assert.equal(validateActionPlanSchema(plan).valid, true);
  assert.deepEqual(
    plan.effects.map((effect) => effect.effect_type),
    [
      'crm.lead.upsert',
      'crm.opportunity.upsert',
      'crm.follow_up.upsert',
      'sales.hot_alert.create_once',
    ],
  );
  const lead = effectByType(plan, 'crm.lead.upsert');
  const opportunity = effectByType(plan, 'crm.opportunity.upsert');
  const followUp = effectByType(plan, 'crm.follow_up.upsert');
  const alert = effectByType(plan, 'sales.hot_alert.create_once');
  assert.deepEqual(lead.depends_on, []);
  assert.deepEqual(opportunity.depends_on, [lead.effect_key]);
  assert.deepEqual(followUp.depends_on, [lead.effect_key, opportunity.effect_key]);
  assert.deepEqual(alert.depends_on, [
    lead.effect_key,
    opportunity.effect_key,
    followUp.effect_key,
  ]);
  assert.equal(followUp.payload.priority, 'urgent');
  assert.equal(alert.operation, 'create_once');
});

test('WARM plans only lead upsert and normal follow-up', () => {
  const { normalizedLead, qualification } = qualifiedFixture('lead-warm.json');
  const plan = planCommercialActions(normalizedLead, qualification);

  assert.equal(validateActionPlanSchema(plan).valid, true);
  assert.deepEqual(
    plan.effects.map((effect) => effect.effect_type),
    ['crm.lead.upsert', 'crm.follow_up.upsert'],
  );
  const lead = plan.effects[0];
  const followUp = plan.effects[1];
  assert.equal(followUp.payload.priority, 'normal');
  assert.deepEqual(followUp.depends_on, [lead.effect_key]);
});

test('COLD plans only CRM lead upsert', () => {
  const { normalizedLead, qualification } = qualifiedFixture('lead-cold.json');
  const plan = planCommercialActions(normalizedLead, qualification);

  assert.equal(validateActionPlanSchema(plan).valid, true);
  assert.deepEqual(
    plan.effects.map((effect) => effect.effect_type),
    ['crm.lead.upsert'],
  );
});

test('invalid input produces a valid skipped plan with zero effects', () => {
  const qualification = qualifyLead(
    readJson('examples/lead-invalid.json'),
    aiOutput(),
  );
  const plan = planCommercialActions(null, qualification);

  assert.deepEqual(plan, {
    plan_version: '1',
    effect_identity_version: '1',
    external_lead_id: null,
    planning_status: 'skipped',
    skip_reason: 'invalid_input',
    lead_category: null,
    effects: [],
  });
  assert.equal(validateActionPlanSchema(plan).valid, true);
});

test('provider failure follows deterministic fallback and still plans its category', () => {
  const rawLead = readJson('examples/lead-warm.json');
  const qualification = qualifyLead(rawLead, () => {
    throw new Error('simulated provider detail');
  });
  const plan = planCommercialActions(normalizeLead(rawLead), qualification);

  assert.equal(qualification.ai_policy_status, 'provider_error');
  assert.equal(qualification.lead_category, 'warm');
  assert.deepEqual(
    plan.effects.map((effect) => effect.effect_type),
    ['crm.lead.upsert', 'crm.follow_up.upsert'],
  );
  assert.equal(plan.effects[0].payload.ai_policy_status, 'provider_error');
  assert.equal(plan.effects[0].payload.effective_ai_score, 0);
});

test('the same accepted input produces the exact same plan and effect keys', () => {
  const { normalizedLead, qualification } = qualifiedFixture('lead-hot.json');
  const leadBefore = structuredClone(normalizedLead);
  const qualificationBefore = structuredClone(qualification);

  const first = planCommercialActions(normalizedLead, qualification);
  const second = planCommercialActions(normalizedLead, qualification);

  assert.deepEqual(first, second);
  assert.deepEqual(normalizedLead, leadBefore);
  assert.deepEqual(qualification, qualificationBefore);
  for (const effect of first.effects) {
    assert.match(effect.effect_key, /^effect:v1:[a-f0-9]{64}$/);
  }
});

test('changing external_lead_id changes every effect identity', () => {
  const original = qualifiedFixture('lead-hot.json');
  const changedRaw = {
    ...readJson('examples/lead-hot.json'),
    external_lead_id: 'lead_demo_hot_002',
  };
  const changed = {
    normalizedLead: normalizeLead(changedRaw),
    qualification: qualifyLead(changedRaw, aiOutput()),
  };

  const originalPlan = planCommercialActions(
    original.normalizedLead,
    original.qualification,
  );
  const changedPlan = planCommercialActions(
    changed.normalizedLead,
    changed.qualification,
  );

  assert.deepEqual(
    originalPlan.effects.map((effect) => effect.effect_type),
    changedPlan.effects.map((effect) => effect.effect_type),
  );
  assert.equal(
    originalPlan.effects.every(
      (effect, index) => effect.effect_key !== changedPlan.effects[index].effect_key,
    ),
    true,
  );
});

test('follow-up identity is stable across WARM to HOT priority changes', () => {
  const { normalizedLead, qualification } = qualifiedFixture('lead-warm.json');
  const warm = planCommercialActions(normalizedLead, qualification);
  const hotQualification = {
    ...qualification,
    effective_ai_score: 19,
    total_score: 75,
    lead_category: 'hot',
  };
  const hot = planCommercialActions(normalizedLead, hotQualification);

  assert.equal(
    effectByType(warm, 'crm.follow_up.upsert').effect_key,
    effectByType(hot, 'crm.follow_up.upsert').effect_key,
  );
  assert.equal(effectByType(warm, 'crm.follow_up.upsert').payload.priority, 'normal');
  assert.equal(effectByType(hot, 'crm.follow_up.upsert').payload.priority, 'urgent');
  assert.equal(
    effectByType(hot, 'sales.hot_alert.create_once').effect_key,
    createEffectKey(normalizedLead.external_lead_id, 'sales.hot_alert.create_once'),
  );
});

test('CRM lead payload is an explicit allowlist and excludes message and AI detail', () => {
  const { normalizedLead, qualification } = qualifiedFixture('lead-hot.json');
  const payload = buildCrmLeadPayload(normalizedLead, qualification);

  assert.deepEqual(Object.keys(payload).sort(), CRM_LEAD_PAYLOAD_FIELDS);
  for (const forbidden of [
    'message',
    'rationale',
    'ai_components',
    'confidence',
    'ai_score',
    'raw_output',
    'provider',
    'model',
    'prompts',
    'token_usage',
    'ai_diagnostic',
  ]) {
    assert.equal(Object.hasOwn(payload, forbidden), false, forbidden);
  }
});

test('consent_to_contact is CRM data but never changes the action matrix', () => {
  const original = qualifiedFixture('lead-warm.json');
  const withoutConsentLead = {
    ...original.normalizedLead,
    consent_to_contact: false,
  };
  const withConsent = planCommercialActions(
    original.normalizedLead,
    original.qualification,
  );
  const withoutConsent = planCommercialActions(
    withoutConsentLead,
    original.qualification,
  );

  assert.deepEqual(
    withConsent.effects.map((effect) => effect.effect_type),
    withoutConsent.effects.map((effect) => effect.effect_type),
  );
  assert.equal(withoutConsent.effects[0].payload.consent_to_contact, false);
  assert.equal(
    withoutConsent.effects.some((effect) => effect.effect_type.includes('email')),
    false,
  );
});

test('planner rejects inconsistent or direct business decisions fail closed', () => {
  const { normalizedLead, qualification } = qualifiedFixture('lead-warm.json');
  const invalidCandidates = [
    { ...qualification, lead_category: 'hot' },
    { ...qualification, deterministic_score: 75, total_score: 75, lead_category: 'hot' },
    { ...qualification, total_score: 75, lead_category: 'hot' },
    { ...qualification, external_lead_id: 'different-logical-lead' },
    { ...qualification, recommended_action: 'create_hot_alert' },
  ];

  for (const candidate of invalidCandidates) {
    assert.throws(
      () => planCommercialActions(normalizedLead, candidate),
      /valid completed qualification/,
    );
  }
});

test('ActionPlan schema rejects unknown effects and unknown plan properties', () => {
  const { normalizedLead, qualification } = qualifiedFixture('lead-cold.json');
  const plan = planCommercialActions(normalizedLead, qualification);

  assert.equal(
    validateActionPlanSchema({ ...plan, unexpected: true }).valid,
    false,
  );
  assert.equal(
    validateActionPlanSchema({
      ...plan,
      effects: [
        {
          ...plan.effects[0],
          effect_type: 'email.acknowledgement.create_once',
        },
      ],
    }).valid,
    false,
  );
});

test('ActionPlan schema binds follow-up priority to the application category', () => {
  const warmFixture = qualifiedFixture('lead-warm.json');
  const warmPlan = planCommercialActions(
    warmFixture.normalizedLead,
    warmFixture.qualification,
  );
  const invalidWarm = structuredClone(warmPlan);
  invalidWarm.effects[1].payload.priority = 'urgent';

  const hotFixture = qualifiedFixture('lead-hot.json');
  const hotPlan = planCommercialActions(
    hotFixture.normalizedLead,
    hotFixture.qualification,
  );
  const invalidHot = structuredClone(hotPlan);
  invalidHot.effects[2].payload.priority = 'normal';

  assert.equal(validateActionPlanSchema(invalidWarm).valid, false);
  assert.equal(validateActionPlanSchema(invalidHot).valid, false);
});

test('ActionPlan schema binds each category to the exact ordered effect matrix', () => {
  const hotFixture = qualifiedFixture('lead-hot.json');
  const hotPlan = planCommercialActions(
    hotFixture.normalizedLead,
    hotFixture.qualification,
  );
  const incompleteHot = structuredClone(hotPlan);
  incompleteHot.effects.pop();
  const relabeledHot = structuredClone(hotPlan);
  relabeledHot.lead_category = 'cold';

  const coldFixture = qualifiedFixture('lead-cold.json');
  const coldPlan = planCommercialActions(
    coldFixture.normalizedLead,
    coldFixture.qualification,
  );
  const duplicatedCold = structuredClone(coldPlan);
  duplicatedCold.effects.push(structuredClone(duplicatedCold.effects[0]));

  assert.equal(validateActionPlanSchema(incompleteHot).valid, false);
  assert.equal(validateActionPlanSchema(relabeledHot).valid, false);
  assert.equal(validateActionPlanSchema(duplicatedCold).valid, false);
});

test('raw model-shaped output cannot be passed directly to action planning', () => {
  const { normalizedLead } = qualifiedFixture('lead-hot.json');
  assert.throws(
    () => planCommercialActions(normalizedLead, aiOutput()),
    /valid completed qualification/,
  );
});

test('every effect payload excludes free text and model/provider detail', () => {
  const { normalizedLead, qualification } = qualifiedFixture('lead-hot.json');
  const plan = planCommercialActions(normalizedLead, qualification);
  const forbiddenFields = [
    'message',
    'rationale',
    'ai_components',
    'confidence',
    'ai_score',
    'raw_output',
    'provider',
    'model',
    'prompts',
    'token_usage',
    'ai_diagnostic',
  ];

  for (const effect of plan.effects) {
    for (const forbidden of forbiddenFields) {
      assert.equal(Object.hasOwn(effect.payload, forbidden), false, forbidden);
    }
  }
});
