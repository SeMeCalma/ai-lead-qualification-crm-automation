const {
  AI_CONFIDENCE_THRESHOLD,
  validateAiOutput,
} = require('./ai-output');
const {
  calculateDeterministicScore,
  classifyTotalScore,
} = require('./scoring');

function providerErrorResult() {
  return {
    components: null,
    ai_score: 0,
    effective_ai_score: 0,
    confidence: null,
    rationale: null,
    validation_status: 'not_run',
    validation_errors: [],
  };
}

function determineAiPolicyStatus(validatedAiOutput, providerError) {
  if (providerError) return 'provider_error';
  if (validatedAiOutput.validation_status === 'invalid') {
    return 'invalid_ai_output';
  }
  if (validatedAiOutput.confidence < AI_CONFIDENCE_THRESHOLD) {
    return 'low_confidence';
  }
  return 'valid';
}

function scoreLeadWithAiOutput(
  lead,
  rawAiOutput,
  { providerError = false } = {},
) {
  const deterministicScore = calculateDeterministicScore(lead);
  const validatedAiOutput = providerError
    ? providerErrorResult()
    : validateAiOutput(rawAiOutput);
  const totalScore = Math.min(
    100,
    deterministicScore + validatedAiOutput.effective_ai_score,
  );

  return {
    deterministic_score: deterministicScore,
    ai_components: validatedAiOutput.components,
    ai_score: validatedAiOutput.ai_score,
    effective_ai_score: validatedAiOutput.effective_ai_score,
    confidence: validatedAiOutput.confidence,
    rationale: validatedAiOutput.rationale,
    ai_validation_status: validatedAiOutput.validation_status,
    ai_validation_errors: validatedAiOutput.validation_errors,
    ai_policy_status: determineAiPolicyStatus(validatedAiOutput, providerError),
    total_score: totalScore,
    lead_category: classifyTotalScore(totalScore),
  };
}

module.exports = { scoreLeadWithAiOutput };
