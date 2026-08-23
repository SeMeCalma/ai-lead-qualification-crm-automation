const { createEffectKey, EFFECT_IDENTITY_VERSION } = require('./action-policy');
const { inspectPlainObject } = require('./structured-input');

const EFFECT_FIELDS = ['effect_key', 'effect_type', 'effect_identity_version', 'operation', 'depends_on', 'payload'];
const PAYLOAD_FIELDS = ['external_lead_id', 'company_name', 'service_interest', 'lead_category', 'total_score'];
const DEPENDENCY_TYPES = Object.freeze([
  'crm.lead.upsert',
  'crm.opportunity.upsert',
  'crm.follow_up.upsert',
]);
const REFERENCE_PATTERNS = Object.freeze({
  'crm.lead.upsert': /^hubspot:contacts:([0-9]{1,32})$/,
  'crm.opportunity.upsert': /^hubspot:deals:([0-9]{1,32})$/,
  'crm.follow_up.upsert': /^hubspot:tasks:([0-9]{1,32})$/,
});
const SERVICE_LABELS = Object.freeze({
  workflow_automation: 'Workflow Automation',
  crm_integration: 'CRM Integration',
  ai_automation: 'AI Automation',
  other: 'Other',
});

function exactObject(value, fields) {
  return inspectPlainObject(value) === null &&
    Object.getOwnPropertySymbols(value).length === 0 &&
    Object.keys(value).sort().join('\0') === [...fields].sort().join('\0');
}

function safeText(value, maxLength) {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength &&
    !/[\u0000-\u001f\u007f]/.test(value);
}

function escapeSlack(value) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function invalid() {
  throw new TypeError('invalid Slack HOT alert input');
}

function validateEffect(effect) {
  if (!exactObject(effect, EFFECT_FIELDS) || !exactObject(effect.payload, PAYLOAD_FIELDS)) invalid();
  const payload = effect.payload;
  if (
    effect.effect_type !== 'sales.hot_alert.create_once' ||
    effect.operation !== 'create_once' ||
    effect.effect_identity_version !== EFFECT_IDENTITY_VERSION ||
    effect.effect_key !== createEffectKey(payload.external_lead_id, effect.effect_type) ||
    !Array.isArray(effect.depends_on) ||
    effect.depends_on.length !== 3 ||
    effect.depends_on.some(
      (effectKey, index) =>
        effectKey !== createEffectKey(payload.external_lead_id, DEPENDENCY_TYPES[index]),
    ) ||
    !safeText(payload.external_lead_id, 200) ||
    !safeText(payload.company_name, 200) ||
    !Object.hasOwn(SERVICE_LABELS, payload.service_interest) ||
    payload.lead_category !== 'hot' ||
    !Number.isInteger(payload.total_score) || payload.total_score < 75 || payload.total_score > 100
  ) invalid();
}

function dependencyIds(context) {
  if (!exactObject(context, ['dependency_results']) || !Array.isArray(context.dependency_results) || context.dependency_results.length !== 3) invalid();
  const ids = Object.create(null);
  for (const result of context.dependency_results) {
    if (!exactObject(result, ['effect_type', 'external_reference']) || !DEPENDENCY_TYPES.includes(result.effect_type) || Object.hasOwn(ids, result.effect_type)) invalid();
    const match = REFERENCE_PATTERNS[result.effect_type].exec(result.external_reference);
    if (!match) invalid();
    ids[result.effect_type] = match[1];
  }
  if (!DEPENDENCY_TYPES.every((type) => Object.hasOwn(ids, type))) invalid();
  return ids;
}

function buildSlackHotAlertMessage(effect, context) {
  validateEffect(effect);
  const ids = dependencyIds(context);
  const company = escapeSlack(effect.payload.company_name);
  const service = SERVICE_LABELS[effect.payload.service_interest];
  const score = String(effect.payload.total_score);
  const text = [
    '🔥 Nuevo lead HOT', '',
    `Empresa: ${company}`,
    `Interés: ${service}`,
    `Score: ${score}/100`,
    'Categoría: HOT', '',
    `HubSpot Contact: ${ids['crm.lead.upsert']}`,
    `HubSpot Deal: ${ids['crm.opportunity.upsert']}`,
  ].join('\n');
  return {
    text,
    blocks: [
      { type: 'header', text: { type: 'plain_text', text: '🔥 Nuevo lead HOT', emoji: true } },
      { type: 'section', fields: [
        { type: 'plain_text', text: `Empresa: ${company}`, emoji: true },
        { type: 'plain_text', text: `Interés: ${service}`, emoji: true },
        { type: 'plain_text', text: `Score: ${score}/100`, emoji: true },
        { type: 'plain_text', text: 'Categoría: HOT', emoji: true },
      ] },
      { type: 'context', elements: [
        { type: 'plain_text', text: `HubSpot Contact: ${ids['crm.lead.upsert']}`, emoji: false },
        { type: 'plain_text', text: `HubSpot Deal: ${ids['crm.opportunity.upsert']}`, emoji: false },
      ] },
    ],
    unfurl_links: false,
    metadata: {
      event_type: 'nexoflow_hot_lead_qualified',
      event_payload: {
        effect_key: effect.effect_key,
        external_lead_id: effect.payload.external_lead_id,
      },
    },
  };
}

module.exports = { buildSlackHotAlertMessage };
