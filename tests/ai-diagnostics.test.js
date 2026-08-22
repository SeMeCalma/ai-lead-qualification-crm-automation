const assert = require('node:assert/strict');
const test = require('node:test');

const {
  createAiDiagnostic,
  safeDiagnosticFromError,
} = require('../src/ai-diagnostics');

const DIAGNOSTIC_FIELDS = [
  'internal_error_code',
  'provider_error_code',
  'provider_error_type',
  'provider_http_status',
  'provider_response_status',
  'retryable',
  'stage',
  'status',
  'token_usage',
];

test('diagnostic taxonomy fixes stage and retry policy for every public code', () => {
  const expected = {
    configuration_error: ['configuration', false],
    request_construction_error: ['request_construction', false],
    transport_error: ['transport_api', true],
    timeout: ['transport_api', true],
    authentication_error: ['transport_api', false],
    permission_error: ['transport_api', false],
    rate_limit_error: ['transport_api', true],
    bad_request: ['transport_api', false],
    server_error: ['transport_api', true],
    provider_refusal: ['provider_response', false],
    incomplete_response: ['provider_response', true],
    empty_response: ['structured_output_extraction', true],
    invalid_ai_output: ['local_schema_validation', false],
    schema_validation_error: ['local_schema_validation', false],
    success: ['qualification', false],
  };

  for (const [code, [stage, retryable]] of Object.entries(expected)) {
    const diagnostic = createAiDiagnostic(code);
    assert.equal(diagnostic.internal_error_code, code);
    assert.equal(diagnostic.stage, stage);
    assert.equal(diagnostic.retryable, retryable);
    assert.equal(diagnostic.status, code === 'success' ? 'success' : 'failure');
    assert.deepEqual(Object.keys(diagnostic).sort(), DIAGNOSTIC_FIELDS);
  }
});

test('diagnostics retain only allowlisted provider metadata and numeric usage', () => {
  const diagnostic = createAiDiagnostic('bad_request', {
    provider_http_status: 400,
    provider_error_type: 'BadRequestError',
    provider_error_code: 'invalid_request_error',
    provider_response_status: 'failed',
    token_usage: {
      input_tokens: 12,
      output_tokens: 7,
      total_tokens: 19,
      sensitive_detail: 'SENSITIVE_SENTINEL_VALUE',
    },
    message: 'SENSITIVE_SENTINEL_VALUE',
    headers: { Authorization: 'SENSITIVE_SENTINEL_VALUE' },
  });

  assert.deepEqual(diagnostic, {
    status: 'failure',
    stage: 'transport_api',
    internal_error_code: 'bad_request',
    provider_http_status: 400,
    provider_error_type: 'BadRequestError',
    provider_error_code: 'invalid_request_error',
    provider_response_status: 'failed',
    retryable: false,
    token_usage: { input_tokens: 12, output_tokens: 7, total_tokens: 19 },
  });
  assert.doesNotMatch(JSON.stringify(diagnostic), /SENSITIVE_SENTINEL_VALUE|Authorization/);
});

test('diagnostics retain only known local Ollama development categories', () => {
  for (const providerErrorCode of [
    'invalid_json_schema',
    'invalid_structured_output_format',
    'unsupported_think',
    'invalid_model_option',
    'invalid_messages',
  ]) {
    const diagnostic = createAiDiagnostic('bad_request', {
      provider_error_code: providerErrorCode,
    });
    assert.equal(diagnostic.provider_error_code, providerErrorCode);
  }

  const rejected = createAiDiagnostic('bad_request', {
    provider_error_code: 'SENSITIVE_SENTINEL_VALUE',
  });
  assert.equal(rejected.provider_error_code, null);
});

test('sanitizing an arbitrary error never exposes message, stack, headers, or request', () => {
  const error = new Error('SENSITIVE_SENTINEL_VALUE');
  error.stack = 'SENSITIVE_SENTINEL_VALUE';
  error.headers = { Authorization: 'SENSITIVE_SENTINEL_VALUE' };
  error.request = { apiKey: 'SENSITIVE_SENTINEL_VALUE' };
  error.diagnostic = {
    internal_error_code: 'authentication_error',
    provider_http_status: 401,
    provider_error_type: 'AuthenticationError',
    provider_error_code: 'invalid_api_key',
    message: 'SENSITIVE_SENTINEL_VALUE',
  };

  const diagnostic = safeDiagnosticFromError(error);

  assert.equal(diagnostic.internal_error_code, 'authentication_error');
  assert.equal(diagnostic.provider_http_status, 401);
  assert.doesNotMatch(
    JSON.stringify(diagnostic),
    /SENSITIVE_SENTINEL_VALUE|Authorization|apiKey|stack|request/,
  );
});
