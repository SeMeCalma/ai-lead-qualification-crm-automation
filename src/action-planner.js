const {
  ACTION_POLICY_V1,
  EFFECT_CATALOG,
  EFFECT_IDENTITY_VERSION,
  PLAN_VERSION,
  createEffectKey,
} = require('./action-policy');
const { validateActionPlanSemantics } = require('./action-plan-validation');
const {
  validateActionPlanSchema,
  validateNormalizedLeadSchema,
} = require('./schema-validation');
const { calculateDeterministicScore, classifyTotalScore } = require('./scoring');
const { inspectPlainObject } = require('./structured-input');

const QUALIFICATION_FIELDS = Object.freeze([
  'ai_components',
  'ai_diagnostic',
  'ai_policy_status',
  'ai_score',
  'ai_validation_errors',
  'ai_validation_status',
  'confidence',
  'deterministic_score',
  'effective_ai_score',
  'external_lead_id',
  'idempotency_key',
  'lead_category',
  'processing_status',
  'rationale',
  'total_score',
  'validation_errors',
  'validation_status',
]);

const AI_POLICY_STATUSES = new Set([
  'valid',
  'low_confidence',
  'invalid_ai_output',
  'provider_error',
]);

function hasExactFields(value, expectedFields) {
  return (
    inspectPlainObject(value) === null &&
    Object.getOwnPropertySymbols(value).length === 0 &&
    Object.keys(value).sort().join('\0') === [...expectedFields].sort().join('\0')
  );
}

function validateCompletedQualification(normalizedLead, qualification) {
  if (
    inspectPlainObject(normalizedLead) !== null ||
    !validateNormalizedLeadSchema(normalizedLead).valid ||
    !hasExactFields(qualification, QUALIFICATION_FIELDS) ||
    qualification.processing_status !== 'completed' ||
    qualification.validation_status !== 'valid' ||
    qualification.external_lead_id !== normalizedLead.external_lead_id ||
    qualification.idempotency_key !== normalizedLead.external_lead_id ||
    !Number.isInteger(qualification.deterministic_score) ||
    qualification.deterministic_score !== calculateDeterministicScore(normalizedLead) ||
    !Number.isInteger(qualification.effective_ai_score) ||
    qualification.effective_ai_score < 0 ||
    qualification.effective_ai_score > 25 ||
    !Number.isInteger(qualification.total_score) ||
    qualification.total_score !==
      Math.min(
        100,
        qualification.deterministic_score + qualification.effective_ai_score,
      ) ||
    qualification.lead_category !== classifyTotalScore(qualification.total_score) ||
    !AI_POLICY_STATUSES.has(qualification.ai_policy_status) ||
    (qualification.ai_policy_status !== 'valid' &&
      qualification.effective_ai_score !== 0)
  ) {
    throw new TypeError('action planning requires a valid completed qualification');
  }
}

function buildCrmLeadPayload(normalizedLead, qualification) {
  validateCompletedQualification(normalizedLead, qualification);
  return {
    external_lead_id: normalizedLead.external_lead_id,
    source: normalizedLead.source,
    submitted_at: normalizedLead.submitted_at,
    first_name: normalizedLead.first_name,
    last_name: normalizedLead.last_name,
    email: normalizedLead.email,
    phone: normalizedLead.phone,
    company_name: normalizedLead.company_name,
    company_size: normalizedLead.company_size,
    website: normalizedLead.website,
    country: normalizedLead.country,
    service_interest: normalizedLead.service_interest,
    budget_usd: normalizedLead.budget_usd,
    monthly_leads: normalizedLead.monthly_leads,
    timeframe: normalizedLead.timeframe,
    decision_role: normalizedLead.decision_role,
    current_crm: normalizedLead.current_crm,
    current_automation_tool: normalizedLead.current_automation_tool,
    preferred_language: normalizedLead.preferred_language,
    consent_to_contact: normalizedLead.consent_to_contact,
    utm_source: normalizedLead.utm_source,
    utm_campaign: normalizedLead.utm_campaign,
    lead_category: qualification.lead_category,
    deterministic_score: qualification.deterministic_score,
    effective_ai_score: qualification.effective_ai_score,
    total_score: qualification.total_score,
    ai_policy_status: qualification.ai_policy_status,
  };
}

function createEffect(externalLeadId, effectType, payload, dependencies = []) {
  const catalogEntry = EFFECT_CATALOG[effectType];
  if (!catalogEntry) throw new TypeError('effect type is not approved');
  return {
    effect_key: createEffectKey(externalLeadId, effectType),
    effect_type: effectType,
    effect_identity_version: EFFECT_IDENTITY_VERSION,
    operation: catalogEntry.operation,
    depends_on: dependencies.map((effect) => effect.effect_key),
    payload,
  };
}

function opportunityPayload(crmPayload) {
  return {
    external_lead_id: crmPayload.external_lead_id,
    company_name: crmPayload.company_name,
    service_interest: crmPayload.service_interest,
    lead_category: crmPayload.lead_category,
    total_score: crmPayload.total_score,
  };
}

function followUpPayload(crmPayload, priority) {
  return {
    external_lead_id: crmPayload.external_lead_id,
    lead_category: crmPayload.lead_category,
    priority,
  };
}

function hotAlertPayload(crmPayload) {
  return opportunityPayload(crmPayload);
}

function finalizePlan(plan) {
  if (!validateActionPlanSchema(plan).valid) {
    throw new TypeError('generated action plan violates action-plan.schema.json');
  }
  if (!validateActionPlanSemantics(plan).valid) {
    throw new TypeError('generated action plan violates semantic policy v1');
  }
  return plan;
}

function skippedPlan(qualification) {
  if (
    !hasExactFields(qualification, QUALIFICATION_FIELDS) ||
    qualification.processing_status !== 'rejected' ||
    qualification.validation_status !== 'invalid'
  ) {
    return null;
  }
  return finalizePlan({
    plan_version: PLAN_VERSION,
    effect_identity_version: EFFECT_IDENTITY_VERSION,
    external_lead_id: null,
    planning_status: 'skipped',
    skip_reason: 'invalid_input',
    lead_category: null,
    effects: [],
  });
}

function planCommercialActions(normalizedLead, qualification) {
  const skipped = skippedPlan(qualification);
  if (skipped) return skipped;

  const crmPayload = buildCrmLeadPayload(normalizedLead, qualification);
  const effects = [];
  const effectsByType = new Map();
  for (const policyEffect of ACTION_POLICY_V1[qualification.lead_category]) {
    let payload;
    if (policyEffect.effect_type === 'crm.lead.upsert') payload = crmPayload;
    if (policyEffect.effect_type === 'crm.opportunity.upsert') {
      payload = opportunityPayload(crmPayload);
    }
    if (policyEffect.effect_type === 'crm.follow_up.upsert') {
      payload = followUpPayload(crmPayload, policyEffect.priority);
    }
    if (policyEffect.effect_type === 'sales.hot_alert.create_once') {
      payload = hotAlertPayload(crmPayload);
    }

    const effect = createEffect(
      normalizedLead.external_lead_id,
      policyEffect.effect_type,
      payload,
      policyEffect.depends_on.map((effectType) => effectsByType.get(effectType)),
    );
    effects.push(effect);
    effectsByType.set(effect.effect_type, effect);
  }

  return finalizePlan({
    plan_version: PLAN_VERSION,
    effect_identity_version: EFFECT_IDENTITY_VERSION,
    external_lead_id: normalizedLead.external_lead_id,
    planning_status: 'planned',
    skip_reason: null,
    lead_category: qualification.lead_category,
    effects,
  });
}

module.exports = {
  EFFECT_CATALOG,
  EFFECT_IDENTITY_VERSION,
  PLAN_VERSION,
  buildCrmLeadPayload,
  createEffectKey,
  planCommercialActions,
};
