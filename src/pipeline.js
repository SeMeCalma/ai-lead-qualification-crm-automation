const { buildAiEvaluationInput } = require('./ai-input');
const {
  createAiDiagnostic,
  safeDiagnosticFromError,
} = require('./ai-diagnostics');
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
    ai_diagnostic: createAiDiagnostic('not_run'),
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

function prepareLead(rawLead, normalizationOptions) {
  const inputValidation = validateLeadInput(rawLead);
  if (inputValidation.validation_status === 'invalid') {
    return { result: rejectedResult(inputValidation.validation_errors) };
  }

  if (!hasStableIdentity(inputValidation.value, normalizationOptions)) {
    return {
      result: rejectedResult([
        { field: 'external_lead_id', code: 'IDENTITY_REQUIRED' },
      ]),
    };
  }

  const normalizedLead = normalizeLead(
    inputValidation.value,
    normalizationOptions,
  );
  return {
    normalizedLead,
    safeAiInput: buildAiEvaluationInput(normalizedLead),
  };
}

function qualificationDiagnostic(qualification, providerError, providerDiagnostic) {
  if (providerError) return providerDiagnostic;
  if (qualification.ai_validation_status === 'invalid') {
    const invalidStructure = qualification.ai_validation_errors.some((error) =>
      ['invalid_json', 'expected_object', 'accessor_property_not_allowed'].includes(
        error,
      ),
    );
    return createAiDiagnostic(
      invalidStructure ? 'invalid_ai_output' : 'schema_validation_error',
    );
  }
  return createAiDiagnostic('success', providerDiagnostic);
}

function completedResult(
  normalizedLead,
  rawAiOutput,
  providerError,
  providerDiagnostic,
) {
  const qualification = scoreLeadWithAiOutput(normalizedLead, rawAiOutput, {
    providerError,
  });

  return {
    external_lead_id: normalizedLead.external_lead_id,
    idempotency_key: normalizedLead.external_lead_id,
    validation_status: 'valid',
    validation_errors: [],
    ...qualification,
    ai_diagnostic: qualificationDiagnostic(
      qualification,
      providerError,
      providerDiagnostic,
    ),
    processing_status: 'completed',
  };
}

function qualifyLead(rawLead, simulatedAiOutput, normalizationOptions = {}) {
  const prepared = prepareLead(rawLead, normalizationOptions);
  if (prepared.result) return prepared.result;

  let rawAiOutput;
  let providerError = false;
  let providerDiagnostic = createAiDiagnostic('success');
  try {
    rawAiOutput =
      typeof simulatedAiOutput === 'function'
        ? simulatedAiOutput(prepared.safeAiInput)
        : simulatedAiOutput;
  } catch (error) {
    providerError = true;
    providerDiagnostic = safeDiagnosticFromError(error);
  }

  return completedResult(
    prepared.normalizedLead,
    rawAiOutput,
    providerError,
    providerDiagnostic,
  );
}

async function qualifyLeadWithProvider(rawLead, provider, normalizationOptions = {}) {
  const prepared = prepareLead(rawLead, normalizationOptions);
  if (prepared.result) return prepared.result;

  let rawAiOutput;
  let providerError = false;
  let providerDiagnostic = createAiDiagnostic('success');
  try {
    const providerResult = await provider.evaluateLead(prepared.safeAiInput);
    if (
      providerResult !== null &&
      typeof providerResult === 'object' &&
      Object.hasOwn(providerResult, 'raw_output')
    ) {
      rawAiOutput = providerResult.raw_output;
      providerDiagnostic = createAiDiagnostic(
        providerResult.provider_diagnostic?.internal_error_code,
        providerResult.provider_diagnostic,
      );
    } else {
      rawAiOutput = providerResult;
    }
  } catch (error) {
    providerError = true;
    providerDiagnostic = safeDiagnosticFromError(error);
  }

  return completedResult(
    prepared.normalizedLead,
    rawAiOutput,
    providerError,
    providerDiagnostic,
  );
}

module.exports = { qualifyLead, qualifyLeadWithProvider };
