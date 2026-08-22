const assert = require('node:assert/strict');
const test = require('node:test');

const { createAiDiagnostic } = require('../src/ai-diagnostics');
const {
  buildFailureReport,
  buildQualificationReport,
} = require('../src/llm-integration-report');

test('success report contains auditable qualification and safe token counters', () => {
  const report = buildQualificationReport(
    {
      ai_diagnostic: createAiDiagnostic('success', {
        provider_response_status: 'completed',
        token_usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 },
      }),
      ai_components: {
        purchase_intent: 8,
        problem_fit: 6,
        clarity: 3,
        urgency_evidence: 2,
      },
      confidence: 0.9,
      rationale: 'Evaluación factual.',
      ai_score: 19,
      effective_ai_score: 19,
      deterministic_score: 56,
      total_score: 75,
      lead_category: 'hot',
      ai_validation_status: 'valid',
      ai_policy_status: 'valid',
    },
    'gpt-5.6-luna',
  );

  assert.equal(report.model, 'gpt-5.6-luna');
  assert.equal(report.diagnostic.internal_error_code, 'success');
  assert.equal(report.diagnostic.token_usage.total_tokens, 30);
  assert.equal(report.ai_score, 19);
  assert.equal(report.deterministic_score, 56);
  assert.equal(report.final_category, 'hot');
});

test('report accepts a tagged local Ollama model name without widening secret output', () => {
  const report = buildQualificationReport(
    {
      ai_diagnostic: createAiDiagnostic('success'),
      ai_components: {},
      confidence: 0.6,
      rationale: 'Evaluación factual.',
      ai_score: 0,
      effective_ai_score: 0,
      deterministic_score: 56,
      total_score: 56,
      lead_category: 'warm',
      ai_validation_status: 'valid',
      ai_policy_status: 'valid',
    },
    'qwen3.5:9b',
  );

  assert.equal(report.model, 'qwen3.5:9b');
});

test('failure report and qualification report never serialize simulated secrets', () => {
  const error = new Error('SENSITIVE_SENTINEL_VALUE');
  error.headers = { Authorization: 'SENSITIVE_SENTINEL_VALUE' };
  error.request = { apiKey: 'SENSITIVE_SENTINEL_VALUE' };
  error.diagnostic = {
    internal_error_code: 'bad_request',
    provider_http_status: 400,
    provider_error_type: 'BadRequestError',
    provider_error_code: 'invalid_request_error',
    message: 'SENSITIVE_SENTINEL_VALUE',
  };

  const failure = buildFailureReport(error, 'SENSITIVE_SENTINEL_VALUE');
  const qualification = buildQualificationReport(
    {
      ai_diagnostic: error.diagnostic,
      ai_components: null,
      confidence: null,
      rationale: null,
      ai_score: 0,
      effective_ai_score: 0,
      deterministic_score: 56,
      total_score: 56,
      lead_category: 'warm',
      ai_validation_status: 'not_run',
      ai_policy_status: 'provider_error',
    },
    'SENSITIVE_SENTINEL_VALUE',
  );

  assert.equal(failure.model, null);
  assert.equal(qualification.model, null);
  assert.doesNotMatch(
    JSON.stringify({ failure, qualification }),
    /SENSITIVE_SENTINEL_VALUE|Authorization|apiKey|"headers"\s*:|"request"\s*:|"stack"\s*:/,
  );
});
