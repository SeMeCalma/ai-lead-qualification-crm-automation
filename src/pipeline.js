const { buildAiEvaluationInput } = require('./ai-input');
const { normalizeLead, validateLeadInput } = require('./lead-input');
const { scoreLeadWithAiOutput } = require('./qualification');

function rejectedResult(validationErrors) {
  return {
    external_lead_id: null,
    idempotency_key: null,
    validation_status: 'invalid',
    validation_errors: validationErrors,
    deterministic_score: null,
    ai_components: null,
    ai_score: null,
    effective_ai_score: null,
    total_score: null,
    lead_category: null,
    confidence: null,
    rationale: null,
    ai_validation_status: 'not_run',
    ai_validation_errors: [],
    ai_policy_status: 'not_run',
    processing_status: 'rejected',
  };
}

function hasStableIdentity(lead, normalizationOptions) {
  if (Object.hasOwn(lead, 'external_lead_id')) return true;
  return (
    typeof normalizationOptions.externalLeadId === 'string' &&
    normalizationOptions.externalLeadId.trim().length > 0
  );
}

function qualifyLead(rawLead, simulatedAiOutput, normalizationOptions = {}) {
  const inputValidation = validateLeadInput(rawLead);
  if (inputValidation.validation_status === 'invalid') {
    return rejectedResult(inputValidation.validation_errors);
  }

  if (!hasStableIdentity(inputValidation.value, normalizationOptions)) {
    return rejectedResult([
      { field: 'external_lead_id', code: 'IDENTITY_REQUIRED' },
    ]);
  }

  const normalizedLead = normalizeLead(
    inputValidation.value,
    normalizationOptions,
  );
  const safeAiInput = buildAiEvaluationInput(normalizedLead);

  let rawAiOutput;
  let providerError = false;
  try {
    rawAiOutput =
      typeof simulatedAiOutput === 'function'
        ? simulatedAiOutput(safeAiInput)
        : simulatedAiOutput;
  } catch {
    providerError = true;
  }

  const qualification = scoreLeadWithAiOutput(normalizedLead, rawAiOutput, {
    providerError,
  });

  return {
    external_lead_id: normalizedLead.external_lead_id,
    idempotency_key: normalizedLead.external_lead_id,
    validation_status: 'valid',
    validation_errors: [],
    ...qualification,
    processing_status: 'completed',
  };
}

module.exports = { qualifyLead };
