const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { aiOutputSchema } = require('../src/schema-validation');
const {
  OpenAiProviderError,
  createOpenAiProvider,
} = require('../src/providers/openai-provider');

const SYSTEM_PROMPT = fs.readFileSync(
  path.join(__dirname, '..', 'prompts', 'lead-qualification.system.md'),
  'utf8',
);

const validProviderOutput = {
  purchase_intent: 8,
  problem_fit: 6,
  clarity: 3,
  urgency_evidence: 2,
  confidence: 0.9,
  rationale: 'Necesidad concreta de automatización descrita con claridad.',
};

function capturingClient(responseOrError) {
  const calls = [];
  return {
    calls,
    client: {
      responses: {
        async create(body, options) {
          calls.push({ body, options });
          if (responseOrError instanceof Error) throw responseOrError;
          return responseOrError;
        },
      },
    },
  };
}

test('adapter calls Responses API with the authoritative schema and safe prompt', async () => {
  const responseText = JSON.stringify(validProviderOutput);
  const capture = capturingClient({
    status: 'completed',
    output_text: responseText,
    usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 },
    output: [
      {
        type: 'message',
        content: [{ type: 'output_text', text: responseText }],
      },
    ],
  });
  const provider = createOpenAiProvider({
    client: capture.client,
    model: 'model-for-unit-tests',
    timeoutMs: 12_345,
  });

  const output = await provider.evaluateLead({
    service_interest: 'ai_automation',
    message: 'Necesitamos automatizar la calificación de leads.',
  });

  assert.equal(output.raw_output, responseText);
  assert.deepEqual(output.provider_diagnostic, {
    status: 'success',
    stage: 'qualification',
    internal_error_code: 'success',
    provider_http_status: null,
    provider_error_type: null,
    provider_error_code: null,
    provider_response_status: 'completed',
    retryable: false,
    token_usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 },
  });
  assert.equal(capture.calls.length, 1);
  const [{ body, options }] = capture.calls;
  assert.equal(body.model, 'model-for-unit-tests');
  assert.equal(body.store, false);
  assert.deepEqual(body.text, {
    format: {
      type: 'json_schema',
      name: 'lead_qualification_evaluation',
      strict: true,
      schema: aiOutputSchema,
    },
  });
  assert.equal(body.input[0].role, 'system');
  assert.equal(body.input[0].content, SYSTEM_PROMPT);
  assert.equal(body.input[1].role, 'user');
  const envelope = JSON.parse(body.input[1].content);
  assert.equal(
    envelope.untrusted_lead_data.message,
    'Necesitamos automatizar la calificación de leads.',
  );
  assert.equal(Object.hasOwn(envelope.untrusted_lead_data, 'email'), false);
  assert.deepEqual(options, { timeout: 12_345 });
});

test('adapter rejects incomplete, refusal, and empty provider responses safely', async (t) => {
  const cases = [
    {
      name: 'incomplete',
      response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [] },
      code: 'incomplete_response',
    },
    {
      name: 'refusal',
      response: {
        status: 'completed',
        output_text: '',
        output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'private detail' }] }],
      },
      code: 'provider_refusal',
    },
    {
      name: 'empty',
      response: { status: 'completed', output_text: '', output: [] },
      code: 'empty_response',
    },
  ];

  for (const scenario of cases) {
    await t.test(scenario.name, async () => {
      const capture = capturingClient(scenario.response);
      const provider = createOpenAiProvider({
        client: capture.client,
        model: 'model-for-unit-tests',
      });

      await assert.rejects(provider.evaluateLead({ message: 'synthetic' }), (error) => {
        assert.equal(error instanceof OpenAiProviderError, true);
        assert.equal(error.code, scenario.code);
        assert.equal(error.diagnostic.internal_error_code, scenario.code);
        assert.doesNotMatch(error.message, /private detail|max_output_tokens/i);
        return true;
      });
    });
  }
});

test('adapter maps SDK timeout and API statuses without exposing provider details', async (t) => {
  class APIConnectionTimeoutError extends Error {}
  class APIConnectionError extends Error {}
  class APIError extends Error {}
  const sdk = { APIConnectionTimeoutError, APIConnectionError, APIError };
  const cases = [
    { error: new APIConnectionTimeoutError('secret timeout detail'), code: 'timeout', status: null },
    { error: new APIConnectionError('secret network detail'), code: 'transport_error', status: null },
    { error: Object.assign(new APIError('secret auth detail'), { status: 401, code: 'invalid_api_key' }), code: 'authentication_error', status: 401 },
    { error: Object.assign(new APIError('secret permission detail'), { status: 403 }), code: 'permission_error', status: 403 },
    { error: Object.assign(new APIError('secret rate detail'), { status: 429, code: 'rate_limit_exceeded' }), code: 'rate_limit_error', status: 429 },
    { error: Object.assign(new APIError('secret server detail'), { status: 503 }), code: 'server_error', status: 503 },
    { error: Object.assign(new APIError('secret request detail'), { status: 400, code: 'invalid_request_error' }), code: 'bad_request', status: 400 },
  ];

  for (const scenario of cases) {
    await t.test(scenario.code, async () => {
      const capture = capturingClient(scenario.error);
      const provider = createOpenAiProvider({
        client: capture.client,
        model: 'model-for-unit-tests',
        sdk,
      });

      await assert.rejects(provider.evaluateLead({ message: 'synthetic' }), (error) => {
        assert.equal(error.code, scenario.code);
        assert.equal(error.diagnostic.provider_http_status, scenario.status);
        assert.equal(
          error.diagnostic.retryable,
          ['timeout', 'transport_error', 'rate_limit_error', 'server_error'].includes(
            scenario.code,
          ),
        );
        assert.doesNotMatch(error.message, /secret|stack|header/i);
        assert.doesNotMatch(JSON.stringify(error.diagnostic), /secret|stack|header/i);
        return true;
      });
    });
  }
});

test('adapter requires explicit model configuration', () => {
  const capture = capturingClient({ status: 'completed', output_text: '{}' });
  assert.throws(
    () => createOpenAiProvider({ client: capture.client, model: '' }),
    (error) =>
      error.code === 'configuration_error' &&
      error.diagnostic.stage === 'configuration',
  );
});

test('request construction failure is distinct and performs no API call', async () => {
  const capture = capturingClient({ status: 'completed', output_text: '{}' });
  const provider = createOpenAiProvider({
    client: capture.client,
    model: 'model-for-unit-tests',
  });

  await assert.rejects(provider.evaluateLead({ message: 123 }), (error) => {
    assert.equal(error.code, 'request_construction_error');
    assert.equal(error.diagnostic.stage, 'request_construction');
    return true;
  });
  assert.equal(capture.calls.length, 0);
});

test('adapter constructs the official client from explicit safe configuration', () => {
  let clientOptions;
  class FakeSdk {
    constructor(options) {
      clientOptions = options;
      this.responses = { create: async () => ({ status: 'completed', output_text: '{}' }) };
    }
  }
  FakeSdk.APIConnectionTimeoutError = class extends Error {};
  FakeSdk.APIConnectionError = class extends Error {};
  FakeSdk.APIError = class extends Error {};

  createOpenAiProvider({
    apiKey: 'unit-test-placeholder',
    model: 'model-for-unit-tests',
    timeoutMs: 9_000,
    sdk: FakeSdk,
  });

  assert.deepEqual(clientOptions, {
    apiKey: 'unit-test-placeholder',
    timeout: 9_000,
    maxRetries: 0,
  });
});

test('adapter rejects missing API key and invalid timeout before any request', () => {
  assert.throws(
    () =>
      createOpenAiProvider({
        apiKey: '',
        model: 'model-for-unit-tests',
        timeoutMs: 30_000,
      }),
    (error) => error.code === 'configuration_error',
  );
  assert.throws(
    () =>
      createOpenAiProvider({
        apiKey: 'unit-test-placeholder',
        model: 'model-for-unit-tests',
        timeoutMs: 'not-a-duration',
      }),
    (error) => error.code === 'configuration_error',
  );
});
