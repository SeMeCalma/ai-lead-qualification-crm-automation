const {
  ACTION_POLICY_V1,
  EFFECT_CATALOG,
  createEffectKey,
} = require('./action-policy');
const { classifyTotalScore } = require('./scoring');

function validateActionPlanSemantics(plan) {
  if (plan.planning_status === 'skipped') {
    return { valid: true, errors: [] };
  }

  const errors = [];
  const expectedPolicy = ACTION_POLICY_V1[plan.lead_category];
  const effectsByType = new Map(
    plan.effects.map((effect) => [effect.effect_type, effect]),
  );

  if (!expectedPolicy || plan.effects.length !== expectedPolicy.length) {
    errors.push('invalid_effect_matrix');
  } else {
    for (let index = 0; index < expectedPolicy.length; index += 1) {
      const expected = expectedPolicy[index];
      const effect = plan.effects[index];
      const expectedDependencies = expected.depends_on.map(
        (effectType) => effectsByType.get(effectType)?.effect_key,
      );

      if (
        effect.effect_type !== expected.effect_type ||
        effect.operation !== EFFECT_CATALOG[expected.effect_type].operation
      ) {
        errors.push('invalid_effect_matrix');
      }
      if (
        effect.effect_identity_version !== plan.effect_identity_version ||
        effect.effect_key !==
          createEffectKey(
            plan.external_lead_id,
            effect.effect_type,
            effect.effect_identity_version,
          )
      ) {
        errors.push('invalid_effect_identity');
      }
      if (
        effect.depends_on.length !== expectedDependencies.length ||
        effect.depends_on.some(
          (effectKey, dependencyIndex) =>
            effectKey !== expectedDependencies[dependencyIndex],
        )
      ) {
        errors.push('invalid_dependency_graph');
      }
      if (effect.payload.external_lead_id !== plan.external_lead_id) {
        errors.push('invalid_payload_identity');
      }
      if (effect.payload.lead_category !== plan.lead_category) {
        errors.push('invalid_payload_category');
      }
      if (
        expected.effect_type === 'crm.follow_up.upsert' &&
        effect.payload.priority !== expected.priority
      ) {
        errors.push('invalid_follow_up_priority');
      }
    }
  }

  const leadPayload = effectsByType.get('crm.lead.upsert')?.payload;
  if (leadPayload) {
    if (
      leadPayload.total_score !==
        leadPayload.deterministic_score + leadPayload.effective_ai_score ||
      classifyTotalScore(leadPayload.total_score) !== plan.lead_category ||
      (leadPayload.ai_policy_status !== 'valid' &&
        leadPayload.effective_ai_score !== 0)
    ) {
      errors.push('invalid_payload_scores');
    }

    for (const effect of plan.effects) {
      const payload = effect.payload;
      if (
        Object.hasOwn(payload, 'total_score') &&
        payload.total_score !== leadPayload.total_score
      ) {
        errors.push('inconsistent_total_score');
      }
      if (
        Object.hasOwn(payload, 'company_name') &&
        payload.company_name !== leadPayload.company_name
      ) {
        errors.push('inconsistent_company');
      }
      if (
        Object.hasOwn(payload, 'service_interest') &&
        payload.service_interest !== leadPayload.service_interest
      ) {
        errors.push('inconsistent_service_interest');
      }
    }
  }

  return { valid: errors.length === 0, errors: [...new Set(errors)] };
}

module.exports = { validateActionPlanSemantics };
