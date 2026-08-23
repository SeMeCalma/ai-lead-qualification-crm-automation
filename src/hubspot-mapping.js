const { inspectPlainObject } = require('./structured-input');
const { createEffectKey } = require('./action-policy');

const HUBSPOT_MAPPING_VERSION = '1';
const CONTACT_EMAIL_POLICIES = Object.freeze(['include', 'omit']);
const CONTACT_EMAIL_POLICY_SET = new Set(CONTACT_EMAIL_POLICIES);

const HUBSPOT_PROPERTY_REQUIREMENTS = Object.freeze({
  contacts: Object.freeze([
    Object.freeze({
      name: 'nexoflow_external_lead_id',
      type: 'string',
      hasUniqueValue: true,
      identity: true,
    }),
    Object.freeze({ name: 'nexoflow_submitted_at', type: 'datetime' }),
    Object.freeze({ name: 'nexoflow_service_interest', type: 'string' }),
    Object.freeze({ name: 'nexoflow_lead_category', type: 'string' }),
    Object.freeze({ name: 'nexoflow_deterministic_score', type: 'number' }),
    Object.freeze({ name: 'nexoflow_effective_ai_score', type: 'number' }),
    Object.freeze({ name: 'nexoflow_total_score', type: 'number' }),
    Object.freeze({ name: 'nexoflow_ai_policy_status', type: 'string' }),
  ]),
  deals: Object.freeze([
    Object.freeze({
      name: 'nexoflow_effect_key',
      type: 'string',
      hasUniqueValue: true,
      identity: true,
    }),
    Object.freeze({ name: 'nexoflow_external_lead_id', type: 'string' }),
    Object.freeze({ name: 'nexoflow_service_interest', type: 'string' }),
    Object.freeze({ name: 'nexoflow_lead_category', type: 'string' }),
    Object.freeze({ name: 'nexoflow_total_score', type: 'number' }),
  ]),
  tasks: Object.freeze([
    Object.freeze({
      name: 'nexoflow_effect_key',
      type: 'string',
      hasUniqueValue: true,
      identity: true,
    }),
    Object.freeze({ name: 'nexoflow_external_lead_id', type: 'string' }),
    Object.freeze({ name: 'nexoflow_lead_category', type: 'string' }),
  ]),
});

const EFFECT_PAYLOAD_FIELDS = Object.freeze({
  'crm.lead.upsert': Object.freeze([
    'external_lead_id',
    'source',
    'submitted_at',
    'first_name',
    'last_name',
    'email',
    'phone',
    'company_name',
    'company_size',
    'website',
    'country',
    'service_interest',
    'budget_usd',
    'monthly_leads',
    'timeframe',
    'decision_role',
    'current_crm',
    'current_automation_tool',
    'preferred_language',
    'consent_to_contact',
    'utm_source',
    'utm_campaign',
    'lead_category',
    'deterministic_score',
    'effective_ai_score',
    'total_score',
    'ai_policy_status',
  ]),
  'crm.opportunity.upsert': Object.freeze([
    'external_lead_id',
    'company_name',
    'service_interest',
    'lead_category',
    'total_score',
  ]),
  'crm.follow_up.upsert': Object.freeze([
    'external_lead_id',
    'lead_category',
    'priority',
  ]),
});

const SAFE_ACCOUNT_ID = /^[A-Za-z0-9._-]{1,100}$/;
const PRIORITY_MAPPING = Object.freeze({ normal: 'MEDIUM', urgent: 'HIGH' });

function assertExactPayload(effect) {
  const expectedFields = EFFECT_PAYLOAD_FIELDS[effect?.effect_type];
  if (
    !expectedFields ||
    inspectPlainObject(effect) !== null ||
    inspectPlainObject(effect.payload) !== null ||
    Object.getOwnPropertySymbols(effect.payload).length > 0 ||
    Object.keys(effect.payload).sort().join('\0') !==
      [...expectedFields].sort().join('\0')
  ) {
    throw new TypeError('HubSpot mapping requires an approved CRM effect payload');
  }
  if (
    effect.operation !== 'upsert' ||
    effect.effect_identity_version !== '1' ||
    effect.effect_key !==
      createEffectKey(
        effect.payload.external_lead_id,
        effect.effect_type,
        effect.effect_identity_version,
      )
  ) {
    throw new TypeError('HubSpot mapping requires an approved CRM effect identity');
  }
}

function setIfPresent(target, name, value) {
  if (value !== null && value !== undefined && value !== '') target[name] = value;
}

function assertContactEmailPolicy(contactEmailPolicy = 'include') {
  if (!CONTACT_EMAIL_POLICY_SET.has(contactEmailPolicy)) {
    throw new TypeError('HubSpot contact email policy must be include or omit');
  }
  return contactEmailPolicy;
}

function contactMapping(effect, contactEmailPolicy) {
  const { payload } = effect;
  const properties = {
    nexoflow_external_lead_id: payload.external_lead_id,
    nexoflow_submitted_at: payload.submitted_at,
    firstname: payload.first_name,
    email: payload.email,
    company: payload.company_name,
    nexoflow_service_interest: payload.service_interest,
    nexoflow_lead_category: payload.lead_category,
    nexoflow_deterministic_score: String(payload.deterministic_score),
    nexoflow_effective_ai_score: String(payload.effective_ai_score),
    nexoflow_total_score: String(payload.total_score),
    nexoflow_ai_policy_status: payload.ai_policy_status,
  };
  setIfPresent(properties, 'lastname', payload.last_name);
  setIfPresent(properties, 'phone', payload.phone);
  setIfPresent(properties, 'website', payload.website);
  setIfPresent(properties, 'country', payload.country);
  if (contactEmailPolicy === 'omit') delete properties.email;
  return {
    mapping_version: HUBSPOT_MAPPING_VERSION,
    object_type: 'contacts',
    identity: {
      property: 'nexoflow_external_lead_id',
      value: payload.external_lead_id,
    },
    properties,
  };
}

function opportunityMapping(effect, options) {
  if (
    !SAFE_ACCOUNT_ID.test(options.dealPipelineId ?? '') ||
    !SAFE_ACCOUNT_ID.test(options.dealStageId ?? '')
  ) {
    throw new TypeError('HubSpot deal pipeline and stage configuration is required');
  }
  const { payload } = effect;
  return {
    mapping_version: HUBSPOT_MAPPING_VERSION,
    object_type: 'deals',
    identity: { property: 'nexoflow_effect_key', value: effect.effect_key },
    properties: {
      nexoflow_effect_key: effect.effect_key,
      nexoflow_external_lead_id: payload.external_lead_id,
      dealname: `NexoFlow - ${payload.company_name} - ${payload.service_interest}`,
      pipeline: options.dealPipelineId,
      dealstage: options.dealStageId,
      nexoflow_service_interest: payload.service_interest,
      nexoflow_lead_category: payload.lead_category,
      nexoflow_total_score: String(payload.total_score),
    },
  };
}

function followUpMapping(effect, options) {
  const timestamp = options.contact?.properties?.nexoflow_submitted_at;
  if (
    typeof timestamp !== 'string' ||
    timestamp.trim() === '' ||
    !Number.isFinite(Date.parse(timestamp))
  ) {
    throw new TypeError('HubSpot task requires the contact submitted timestamp');
  }
  const priority = PRIORITY_MAPPING[effect.payload.priority];
  if (!priority) {
    throw new TypeError('HubSpot mapping requires an approved CRM effect payload');
  }
  return {
    mapping_version: HUBSPOT_MAPPING_VERSION,
    object_type: 'tasks',
    identity: { property: 'nexoflow_effect_key', value: effect.effect_key },
    properties: {
      nexoflow_effect_key: effect.effect_key,
      nexoflow_external_lead_id: effect.payload.external_lead_id,
      nexoflow_lead_category: effect.payload.lead_category,
      hs_timestamp: timestamp,
      hs_task_subject: 'NexoFlow lead follow-up',
      hs_task_status: 'NOT_STARTED',
      hs_task_priority: priority,
      hs_task_type: 'TODO',
    },
  };
}

function mapEffectToHubSpot(effect, options = {}) {
  assertExactPayload(effect);
  const contactEmailPolicy = assertContactEmailPolicy(
    options.contactEmailPolicy,
  );
  if (effect.effect_type === 'crm.lead.upsert') {
    return contactMapping(effect, contactEmailPolicy);
  }
  if (effect.effect_type === 'crm.opportunity.upsert') {
    return opportunityMapping(effect, options);
  }
  return followUpMapping(effect, options);
}

module.exports = {
  CONTACT_EMAIL_POLICIES,
  HUBSPOT_MAPPING_VERSION,
  HUBSPOT_PROPERTY_REQUIREMENTS,
  assertContactEmailPolicy,
  assertApprovedHubSpotEffect: assertExactPayload,
  mapEffectToHubSpot,
};
