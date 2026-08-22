const {
  createAiDiagnostic,
  safeDiagnosticFromError,
  safeModelName,
} = require('./ai-diagnostics');

function buildQualificationReport(result, model) {
  const diagnostic = createAiDiagnostic(
    result.ai_diagnostic?.internal_error_code,
    result.ai_diagnostic,
  );
  return {
    model: safeModelName(model),
    diagnostic,
    provider_response_valid: result.ai_validation_status === 'valid',
    components: result.ai_components,
    confidence: result.confidence,
    rationale: result.rationale,
    ai_score: result.ai_score,
    effective_ai_score: result.effective_ai_score,
    deterministic_score: result.deterministic_score,
    total_score: result.total_score,
    final_category: result.lead_category,
    ai_validation_status: result.ai_validation_status,
    ai_policy_status: result.ai_policy_status,
  };
}

function buildFailureReport(error, model) {
  return {
    model: safeModelName(model),
    diagnostic: safeDiagnosticFromError(error),
    provider_response_valid: false,
    components: null,
    confidence: null,
    rationale: null,
    ai_score: null,
    effective_ai_score: null,
    deterministic_score: null,
    total_score: null,
    final_category: null,
    ai_validation_status: 'not_run',
    ai_policy_status: 'not_run',
  };
}

module.exports = { buildFailureReport, buildQualificationReport };
