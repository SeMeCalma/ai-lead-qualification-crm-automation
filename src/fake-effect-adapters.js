const CRM_EFFECT_TYPES = new Set([
  'crm.lead.upsert',
  'crm.opportunity.upsert',
  'crm.follow_up.upsert',
]);
const SALES_EFFECT_TYPES = new Set(['sales.hot_alert.create_once']);

function createFakeEffectAdapter({ channel, supportedTypes, faults = [] }) {
  const invocations = [];
  const attemptsByKey = new Map();
  const configuredFaults = structuredClone(faults);

  return Object.freeze({
    invocations,
    async execute(effect, context) {
      if (!supportedTypes.has(effect.effect_type)) {
        return {
          status: 'failed',
          retryable: false,
          internal_error_code: 'unsupported_effect_type',
        };
      }

      const attempt = (attemptsByKey.get(effect.effect_key) ?? 0) + 1;
      attemptsByKey.set(effect.effect_key, attempt);
      invocations.push({
        effect_key: effect.effect_key,
        effect_type: effect.effect_type,
        operation: effect.operation,
        payload: structuredClone(effect.payload),
        desired_state_hash: context.desired_state_hash,
        attempt,
      });

      const fault = configuredFaults.find(
        (candidate) =>
          candidate.effect_type === effect.effect_type &&
          candidate.attempt === attempt &&
          (candidate.effect_key === undefined ||
            candidate.effect_key === effect.effect_key),
      );
      if (fault) {
        return {
          status: 'failed',
          retryable: fault.retryable,
          internal_error_code: fault.internal_error_code,
        };
      }

      return {
        status: 'succeeded',
        external_reference: `fake:${channel}:${effect.effect_key}`,
      };
    },
  });
}

function createFakeCrmAdapter({ faults = [] } = {}) {
  return createFakeEffectAdapter({
    channel: 'crm',
    supportedTypes: CRM_EFFECT_TYPES,
    faults,
  });
}

function createFakeSalesAlertAdapter({ faults = [] } = {}) {
  return createFakeEffectAdapter({
    channel: 'sales',
    supportedTypes: SALES_EFFECT_TYPES,
    faults,
  });
}

module.exports = { createFakeCrmAdapter, createFakeSalesAlertAdapter };
