const fs = require('node:fs');
const path = require('node:path');

const { createAiDiagnostic } = require('../ai-diagnostics');
const { renderAiEvaluationUserPrompt } = require('../ai-prompt');
const { aiOutputSchema } = require('../schema-validation');
const { buildOllamaOutputSchema } = require('./ollama-schema');

const DEFAULT_TIMEOUT_MS = 120_000;
const SYSTEM_PROMPT = fs.readFileSync(
  path.join(__dirname, '..', '..', 'prompts', 'lead-qualification.system.md'),
  'utf8',
);

class OllamaProviderError extends Error {
  constructor(code, metadata = {}) {
    super(`Ollama provider error: ${code}`);
    this.name = 'OllamaProviderError';
    this.diagnostic = createAiDiagnostic(code, metadata);
    this.code = this.diagnostic.internal_error_code;
  }
}

function parseTimeoutMs(value) {
  if (value === undefined || value === '') return DEFAULT_TIMEOUT_MS;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new OllamaProviderError('configuration_error');
  }
  return parsed;
}

function parseLocalBaseUrl(value) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new OllamaProviderError('configuration_error');
  }

  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new OllamaProviderError('configuration_error');
  }

  const localHosts = new Set(['localhost', '127.0.0.1', '[::1]']);
  if (
    parsed.protocol !== 'http:' ||
    !localHosts.has(parsed.hostname) ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.search !== '' ||
    parsed.hash !== '' ||
    !['', '/'].includes(parsed.pathname)
  ) {
    throw new OllamaProviderError('configuration_error');
  }
  return parsed.origin;
}

function categorizeLocalBadRequest(message) {
  if (typeof message !== 'string' || message.length === 0 || message.length > 1_000) {
    return 'invalid_request_error';
  }
  const normalized = message.toLowerCase();
  if (normalized.includes('schema') || normalized.includes('grammar')) {
    return 'invalid_json_schema';
  }
  if (normalized.includes('format')) return 'invalid_structured_output_format';
  if (normalized.includes('think')) return 'unsupported_think';
  if (normalized.includes('option') || normalized.includes('temperature')) {
    return 'invalid_model_option';
  }
  if (normalized.includes('message')) return 'invalid_messages';
  return 'invalid_request_error';
}

async function diagnosticForHttpResponse(response) {
  const { status } = response;
  const metadata = {
    provider_http_status: status,
    provider_error_type: 'OllamaHttpError',
  };
  if (status === 401) return new OllamaProviderError('authentication_error', metadata);
  if (status === 403) return new OllamaProviderError('permission_error', metadata);
  if (status === 404) {
    return new OllamaProviderError('bad_request', {
      ...metadata,
      provider_error_code: 'model_not_found',
    });
  }
  if (status === 429) {
    return new OllamaProviderError('rate_limit_error', {
      ...metadata,
      provider_error_code: 'rate_limit_exceeded',
    });
  }
  if (status >= 500) return new OllamaProviderError('server_error', metadata);
  let providerErrorCode = 'invalid_request_error';
  if (status === 400) {
    try {
      const body = await response.json();
      providerErrorCode = categorizeLocalBadRequest(body?.error);
    } catch {
      // The local provider body is untrusted; malformed content remains generic.
    }
  }
  return new OllamaProviderError('bad_request', {
    ...metadata,
    provider_error_code: providerErrorCode,
  });
}

function tokenUsageFromResponse(response) {
  const inputTokens = response.prompt_eval_count;
  const outputTokens = response.eval_count;
  if (
    !Number.isSafeInteger(inputTokens) ||
    inputTokens < 0 ||
    !Number.isSafeInteger(outputTokens) ||
    outputTokens < 0
  ) {
    return null;
  }
  return {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    total_tokens: inputTokens + outputTokens,
  };
}

function createOllamaProvider({
  baseUrl = process.env.OLLAMA_BASE_URL,
  model = process.env.OLLAMA_MODEL,
  timeoutMs = process.env.OLLAMA_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
} = {}) {
  const configuredBaseUrl = parseLocalBaseUrl(baseUrl);
  const configuredModel = typeof model === 'string' ? model.trim() : '';
  if (configuredModel === '' || typeof fetchImpl !== 'function') {
    throw new OllamaProviderError('configuration_error');
  }
  const configuredTimeoutMs = parseTimeoutMs(timeoutMs);
  const endpoint = `${configuredBaseUrl}/api/chat`;
  let ollamaOutputSchema;
  try {
    ollamaOutputSchema = buildOllamaOutputSchema(aiOutputSchema);
  } catch {
    throw new OllamaProviderError('configuration_error');
  }

  return Object.freeze({
    async evaluateLead(safeAiInput) {
      let requestBody;
      try {
        requestBody = JSON.stringify({
          model: configuredModel,
          messages: [
            { role: 'system', content: SYSTEM_PROMPT },
            {
              role: 'user',
              content: renderAiEvaluationUserPrompt(safeAiInput),
            },
          ],
          stream: false,
          think: false,
          format: ollamaOutputSchema,
          options: { temperature: 0 },
        });
      } catch {
        throw new OllamaProviderError('request_construction_error');
      }

      let httpResponse;
      try {
        httpResponse = await fetchImpl(endpoint, {
          method: 'POST',
          redirect: 'error',
          headers: { 'content-type': 'application/json' },
          body: requestBody,
          signal: AbortSignal.timeout(configuredTimeoutMs),
        });
      } catch (error) {
        if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
          throw new OllamaProviderError('timeout', {
            provider_error_type: 'OllamaTimeoutError',
          });
        }
        throw new OllamaProviderError('transport_error', {
          provider_error_type: 'OllamaTransportError',
        });
      }

      if (
        httpResponse === null ||
        typeof httpResponse !== 'object' ||
        typeof httpResponse.ok !== 'boolean' ||
        !Number.isInteger(httpResponse.status)
      ) {
        throw new OllamaProviderError('empty_response');
      }
      if (!httpResponse.ok) throw await diagnosticForHttpResponse(httpResponse);

      let response;
      try {
        response = await httpResponse.json();
      } catch {
        throw new OllamaProviderError('empty_response');
      }
      if (response === null || typeof response !== 'object' || Array.isArray(response)) {
        throw new OllamaProviderError('empty_response');
      }
      if (Object.hasOwn(response, 'error')) {
        throw new OllamaProviderError('server_error', {
          provider_http_status: httpResponse.status,
          provider_error_type: 'OllamaHttpError',
        });
      }
      if (response.done !== true) {
        throw new OllamaProviderError('incomplete_response', {
          provider_response_status: 'incomplete',
        });
      }

      const content = response.message?.content;
      if (typeof content !== 'string' || content.trim() === '') {
        throw new OllamaProviderError('empty_response', {
          provider_response_status: 'completed',
        });
      }

      return {
        raw_output: content,
        provider_diagnostic: createAiDiagnostic('success', {
          provider_response_status: 'completed',
          token_usage: tokenUsageFromResponse(response),
        }),
      };
    },
  });
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  OllamaProviderError,
  createOllamaProvider,
};
