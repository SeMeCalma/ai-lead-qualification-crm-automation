const DIAGNOSTIC_POLICY = Object.freeze({
  not_run: Object.freeze({ status: 'not_run', stage: 'input_validation', retryable: false }),
  configuration_error: Object.freeze({ status: 'failure', stage: 'configuration', retryable: false }),
  request_construction_error: Object.freeze({ status: 'failure', stage: 'request_construction', retryable: false }),
  transport_error: Object.freeze({ status: 'failure', stage: 'transport_api', retryable: true }),
  timeout: Object.freeze({ status: 'failure', stage: 'transport_api', retryable: true }),
  authentication_error: Object.freeze({ status: 'failure', stage: 'transport_api', retryable: false }),
  permission_error: Object.freeze({ status: 'failure', stage: 'transport_api', retryable: false }),
  rate_limit_error: Object.freeze({ status: 'failure', stage: 'transport_api', retryable: true }),
  bad_request: Object.freeze({ status: 'failure', stage: 'transport_api', retryable: false }),
  server_error: Object.freeze({ status: 'failure', stage: 'transport_api', retryable: true }),
  provider_refusal: Object.freeze({ status: 'failure', stage: 'provider_response', retryable: false }),
  incomplete_response: Object.freeze({ status: 'failure', stage: 'provider_response', retryable: true }),
  empty_response: Object.freeze({ status: 'failure', stage: 'structured_output_extraction', retryable: true }),
  invalid_ai_output: Object.freeze({ status: 'failure', stage: 'local_schema_validation', retryable: false }),
  schema_validation_error: Object.freeze({ status: 'failure', stage: 'local_schema_validation', retryable: false }),
  success: Object.freeze({ status: 'success', stage: 'qualification', retryable: false }),
});

const SAFE_PROVIDER_ERROR_TYPES = new Set([
  'APIConnectionError',
  'APIConnectionTimeoutError',
  'APIError',
  'AuthenticationError',
  'BadRequestError',
  'InternalServerError',
  'OllamaHttpError',
  'OllamaTimeoutError',
  'OllamaTransportError',
  'PermissionDeniedError',
  'RateLimitError',
]);

const SAFE_PROVIDER_ERROR_CODES = new Set([
  'credit_balance_exhausted',
  'insufficient_quota',
  'invalid_json_schema',
  'invalid_messages',
  'invalid_model_option',
  'invalid_api_key',
  'invalid_request_error',
  'invalid_structured_output_format',
  'model_not_found',
  'organization_spend_limit_exceeded',
  'organization_usage_limit_exceeded',
  'project_spend_limit_exceeded',
  'rate_limit_exceeded',
  'unsupported_think',
]);

const SAFE_RESPONSE_STATUSES = new Set([
  'cancelled',
  'completed',
  'failed',
  'in_progress',
  'incomplete',
  'queued',
]);

const NON_RETRYABLE_RATE_CODES = new Set([
  'credit_balance_exhausted',
  'insufficient_quota',
  'organization_spend_limit_exceeded',
  'organization_usage_limit_exceeded',
  'project_spend_limit_exceeded',
]);

function safeHttpStatus(value) {
  return Number.isInteger(value) && value >= 100 && value <= 599 ? value : null;
}

function safeTokenUsage(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const usage = {};
  for (const field of ['input_tokens', 'output_tokens', 'total_tokens']) {
    if (Number.isSafeInteger(value[field]) && value[field] >= 0) {
      usage[field] = value[field];
    }
  }
  return Object.keys(usage).length === 0 ? null : usage;
}

function createAiDiagnostic(code, metadata = {}) {
  const policy = DIAGNOSTIC_POLICY[code] ?? DIAGNOSTIC_POLICY.transport_error;
  const safeCode = Object.hasOwn(DIAGNOSTIC_POLICY, code) ? code : 'transport_error';
  const providerErrorCode = SAFE_PROVIDER_ERROR_CODES.has(metadata.provider_error_code)
    ? metadata.provider_error_code
    : null;
  const retryable =
    safeCode === 'rate_limit_error' && NON_RETRYABLE_RATE_CODES.has(providerErrorCode)
      ? false
      : policy.retryable;
  return {
    status: policy.status,
    stage: policy.stage,
    internal_error_code: safeCode,
    provider_http_status: safeHttpStatus(metadata.provider_http_status),
    provider_error_type: SAFE_PROVIDER_ERROR_TYPES.has(metadata.provider_error_type)
      ? metadata.provider_error_type
      : null,
    provider_error_code: providerErrorCode,
    provider_response_status: SAFE_RESPONSE_STATUSES.has(
      metadata.provider_response_status,
    )
      ? metadata.provider_response_status
      : null,
    retryable,
    token_usage: safeTokenUsage(metadata.token_usage),
  };
}

function safeDiagnosticFromError(error) {
  let candidate;
  try {
    candidate = error?.diagnostic;
  } catch {
    candidate = null;
  }
  if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) {
    return createAiDiagnostic('transport_error');
  }
  return createAiDiagnostic(candidate.internal_error_code, candidate);
}

function safeModelName(value) {
  if (typeof value !== 'string') return null;
  const openAiModel = /^gpt-[A-Za-z0-9._-]{1,95}$/.test(value);
  const taggedLocalModel =
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}:[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(
      value,
    );
  return openAiModel || taggedLocalModel ? value : null;
}

module.exports = {
  DIAGNOSTIC_POLICY,
  createAiDiagnostic,
  safeDiagnosticFromError,
  safeModelName,
};
