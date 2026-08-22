const fs = require('node:fs');
const path = require('node:path');

const OpenAI = require('openai');

const { createAiDiagnostic } = require('../ai-diagnostics');
const { renderAiEvaluationUserPrompt } = require('../ai-prompt');
const { aiOutputSchema } = require('../schema-validation');

const DEFAULT_TIMEOUT_MS = 30_000;
const RESPONSE_FORMAT_NAME = 'lead_qualification_evaluation';
const SYSTEM_PROMPT = fs.readFileSync(
  path.join(__dirname, '..', '..', 'prompts', 'lead-qualification.system.md'),
  'utf8',
);

class OpenAiProviderError extends Error {
  constructor(code, metadata = {}) {
    super(`OpenAI provider error: ${code}`);
    this.name = 'OpenAiProviderError';
    this.diagnostic = createAiDiagnostic(code, metadata);
    this.code = this.diagnostic.internal_error_code;
  }
}

function parseTimeoutMs(value) {
  if (value === undefined || value === '') return DEFAULT_TIMEOUT_MS;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new OpenAiProviderError('configuration_error');
  }
  return parsed;
}

function mapProviderError(error, sdk) {
  if (error instanceof OpenAiProviderError) return error;
  if (error instanceof sdk.APIConnectionTimeoutError) {
    return new OpenAiProviderError('timeout', {
      provider_error_type: 'APIConnectionTimeoutError',
    });
  }
  if (error instanceof sdk.APIConnectionError) {
    return new OpenAiProviderError('transport_error', {
      provider_error_type: 'APIConnectionError',
    });
  }

  const status = error instanceof sdk.APIError ? error.status : undefined;
  const providerErrorType = [
    'AuthenticationError',
    'PermissionDeniedError',
    'RateLimitError',
    'BadRequestError',
    'InternalServerError',
    'APIError',
  ].find(
    (name) => typeof sdk[name] === 'function' && error instanceof sdk[name],
  );
  const metadata = {
    provider_http_status: status,
    provider_error_type: providerErrorType ?? null,
    provider_error_code: error instanceof sdk.APIError ? error.code : null,
  };
  if (status === 401) return new OpenAiProviderError('authentication_error', metadata);
  if (status === 403) return new OpenAiProviderError('permission_error', metadata);
  if (status === 429) return new OpenAiProviderError('rate_limit_error', metadata);
  if (typeof status === 'number' && status >= 500) {
    return new OpenAiProviderError('server_error', metadata);
  }
  if (typeof status === 'number' && status >= 400) {
    return new OpenAiProviderError('bad_request', metadata);
  }
  return new OpenAiProviderError('transport_error');
}

function containsRefusal(response) {
  return response.output?.some(
    (item) =>
      item.type === 'message' &&
      item.content?.some((content) => content.type === 'refusal'),
  );
}

function extractOutputText(response) {
  if (response === null || typeof response !== 'object') {
    throw new OpenAiProviderError('empty_response');
  }
  if (response.status !== 'completed') {
    throw new OpenAiProviderError('incomplete_response', {
      provider_response_status: response.status,
    });
  }
  if (containsRefusal(response)) {
    throw new OpenAiProviderError('provider_refusal', {
      provider_response_status: response.status,
    });
  }
  if (typeof response.output_text !== 'string' || response.output_text.trim() === '') {
    throw new OpenAiProviderError('empty_response', {
      provider_response_status: response.status,
    });
  }
  return {
    raw_output: response.output_text,
    provider_diagnostic: createAiDiagnostic('success', {
      provider_response_status: response.status,
      token_usage: response.usage,
    }),
  };
}

function createOpenAiProvider({
  client,
  model = process.env.OPENAI_MODEL,
  apiKey = process.env.OPENAI_API_KEY,
  timeoutMs = process.env.OPENAI_TIMEOUT_MS,
  sdk = OpenAI,
} = {}) {
  const configuredModel = typeof model === 'string' ? model.trim() : '';
  if (configuredModel === '') {
    throw new OpenAiProviderError('configuration_error');
  }

  const configuredTimeoutMs = parseTimeoutMs(timeoutMs);
  let openAiClient = client;
  if (!openAiClient) {
    if (typeof apiKey !== 'string' || apiKey.trim() === '') {
      throw new OpenAiProviderError('configuration_error');
    }
    openAiClient = new sdk({
      apiKey,
      timeout: configuredTimeoutMs,
      maxRetries: 0,
    });
  }

  return Object.freeze({
    async evaluateLead(safeAiInput) {
      let request;
      try {
        request = {
          model: configuredModel,
          input: [
            { role: 'system', content: SYSTEM_PROMPT },
            {
              role: 'user',
              content: renderAiEvaluationUserPrompt(safeAiInput),
            },
          ],
          text: {
            format: {
              type: 'json_schema',
              name: RESPONSE_FORMAT_NAME,
              strict: true,
              schema: aiOutputSchema,
            },
          },
          store: false,
        };
      } catch (error) {
        throw new OpenAiProviderError('request_construction_error');
      }

      let response;
      try {
        response = await openAiClient.responses.create(request, {
          timeout: configuredTimeoutMs,
        });
      } catch (error) {
        throw mapProviderError(error, sdk);
      }

      return extractOutputText(response);
    },
  });
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  OpenAiProviderError,
  createOpenAiProvider,
};
