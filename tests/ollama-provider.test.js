const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { qualifyLeadWithProvider } = require('../src/pipeline');
const { aiOutputSchema } = require('../src/schema-validation');
const { buildOllamaOutputSchema } = require('../src/providers/ollama-schema');
const {
  OllamaProviderError,
  createOllamaProvider,
} = require('../src/providers/ollama-provider');

const SYSTEM_PROMPT = fs.readFileSync(
  path.join(__dirname, '..', 'prompts', 'lead-qualification.system.md'),
  'utf8',
);

const validOutput = {
  purchase_intent: 8,
  problem_fit: 6,
  clarity: 3,
  urgency_evidence: 2,
  confidence: 0.9,
  rationale: 'Necesidad concreta de automatización descrita con claridad.',
};

function response(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      if (body instanceof Error) throw body;
      return body;
    },
  };
}

function capturingFetch(result) {
  const calls = [];
  return {
    calls,
    async fetch(url, options) {
      calls.push({ url, options });
      if (result instanceof Error) throw result;
      return result;
    },
  };
}

function providerWith(fetchImpl) {
  return createOllamaProvider({
    baseUrl: 'http://127.0.0.1:11434',
    model: 'qwen3.5:9b',
    timeoutMs: 45_000,
    fetchImpl,
  });
}

test('adapter posts chat with the authoritative schema and existing prompts', async () => {
  const rawOutput = JSON.stringify(validOutput);
  const capture = capturingFetch(
    response(200, {
      model: 'qwen3.5:9b',
      message: { role: 'assistant', content: rawOutput },
      done: true,
      done_reason: 'stop',
      prompt_eval_count: 120,
      eval_count: 40,
    }),
  );
  const provider = providerWith(capture.fetch);

  const result = await provider.evaluateLead({
    service_interest: 'ai_automation',
    message: 'Necesitamos automatizar la calificación de leads.',
  });

  assert.equal(result.raw_output, rawOutput);
  assert.equal(result.provider_diagnostic.internal_error_code, 'success');
  assert.deepEqual(result.provider_diagnostic.token_usage, {
    input_tokens: 120,
    output_tokens: 40,
    total_tokens: 160,
  });
  assert.equal(capture.calls.length, 1);
  const [{ url, options }] = capture.calls;
  assert.equal(url, 'http://127.0.0.1:11434/api/chat');
  assert.equal(options.method, 'POST');
  assert.equal(options.redirect, 'error');
  assert.deepEqual(options.headers, { 'content-type': 'application/json' });
  const body = JSON.parse(options.body);
  assert.equal(body.model, 'qwen3.5:9b');
  assert.equal(body.stream, false);
  assert.equal(body.think, false);
  assert.deepEqual(body.options, { temperature: 0 });
  assert.deepEqual(body.format, buildOllamaOutputSchema(aiOutputSchema));
  assert.equal(Object.hasOwn(body.format.properties.rationale, 'pattern'), false);
  assert.equal(Object.hasOwn(aiOutputSchema.properties.rationale, 'pattern'), true);
  assert.equal(body.messages[0].content, SYSTEM_PROMPT);
  const envelope = JSON.parse(body.messages[1].content);
  assert.equal(
    envelope.untrusted_lead_data.message,
    'Necesitamos automatizar la calificación de leads.',
  );
  assert.equal(Object.hasOwn(envelope.untrusted_lead_data, 'email'), false);
  assert.equal(options.signal instanceof AbortSignal, true);
});

test('adapter maps local HTTP errors without exposing error bodies', async (t) => {
  for (const [status, code, retryable] of [
    [400, 'bad_request', false],
    [404, 'bad_request', false],
    [429, 'rate_limit_error', true],
    [500, 'server_error', true],
    [502, 'server_error', true],
  ]) {
    await t.test(String(status), async () => {
      let errorBodyReads = 0;
      const provider = providerWith(async () => ({
        ok: false,
        status,
        async json() {
          errorBodyReads += 1;
          return { error: 'SENSITIVE_SENTINEL_VALUE' };
        },
      }));

      await assert.rejects(provider.evaluateLead({ message: 'synthetic' }), (error) => {
        assert.equal(error instanceof OllamaProviderError, true);
        assert.equal(error.code, code);
        assert.equal(error.diagnostic.provider_http_status, status);
        assert.equal(error.diagnostic.retryable, retryable);
        assert.doesNotMatch(JSON.stringify(error.diagnostic), /SENSITIVE_SENTINEL_VALUE/);
        return true;
      });
      assert.equal(errorBodyReads, status === 400 ? 1 : 0);
    });
  }
});

test('adapter reduces local 400 bodies to safe allowlisted categories', async (t) => {
  for (const [name, providerMessage, providerErrorCode] of [
    ['schema', 'invalid JSON schema: unsupported pattern', 'invalid_json_schema'],
    ['format', 'invalid format supplied', 'invalid_structured_output_format'],
    ['think', 'think is not supported by this model', 'unsupported_think'],
    ['option', 'invalid option temperature', 'invalid_model_option'],
    ['messages', 'messages must be an array', 'invalid_messages'],
  ]) {
    await t.test(name, async () => {
      const provider = providerWith(async () => response(400, { error: providerMessage }));

      await assert.rejects(provider.evaluateLead({ message: 'synthetic' }), (error) => {
        assert.equal(error.code, 'bad_request');
        assert.equal(error.diagnostic.provider_error_code, providerErrorCode);
        assert.doesNotMatch(JSON.stringify(error.diagnostic), new RegExp(providerMessage));
        return true;
      });
    });
  }
});

test('adapter discards arbitrary or malformed local 400 error content', async (t) => {
  for (const [name, body] of [
    [
      'arbitrary text',
      {
        error:
          'SENSITIVE_SENTINEL_VALUE Authorization Bearer sk-proj-not-a-real-key lead@example.com',
      },
    ],
    ['non-string error', { error: { request: 'SENSITIVE_SENTINEL_VALUE' } }],
    ['invalid JSON', new SyntaxError('SENSITIVE_SENTINEL_VALUE')],
  ]) {
    await t.test(name, async () => {
      const provider = providerWith(async () => response(400, body));

      await assert.rejects(provider.evaluateLead({ message: 'synthetic' }), (error) => {
        assert.equal(error.diagnostic.provider_error_code, 'invalid_request_error');
        assert.doesNotMatch(
          JSON.stringify(error.diagnostic),
          /SENSITIVE_SENTINEL_VALUE|Authorization|Bearer|lead@example\.com/,
        );
        return true;
      });
    });
  }
});

test('adapter distinguishes timeout from other connection failures', async (t) => {
  for (const [name, error, code, type] of [
    ['timeout', new DOMException('SENSITIVE_SENTINEL_VALUE', 'TimeoutError'), 'timeout', 'OllamaTimeoutError'],
    ['connection', new TypeError('SENSITIVE_SENTINEL_VALUE'), 'transport_error', 'OllamaTransportError'],
  ]) {
    await t.test(name, async () => {
      const provider = providerWith(async () => {
        throw error;
      });
      await assert.rejects(provider.evaluateLead({ message: 'synthetic' }), (mapped) => {
        assert.equal(mapped.code, code);
        assert.equal(mapped.diagnostic.provider_error_type, type);
        assert.doesNotMatch(JSON.stringify(mapped.diagnostic), /SENSITIVE_SENTINEL_VALUE/);
        return true;
      });
    });
  }
});

test('adapter distinguishes incomplete, empty, and malformed response envelopes', async (t) => {
  const scenarios = [
    ['incomplete', response(200, { done: false, message: { content: '{}' } }), 'incomplete_response'],
    ['empty', response(200, { done: true, message: { content: '   ' } }), 'empty_response'],
    ['malformed envelope', response(200, new SyntaxError('SENSITIVE_SENTINEL_VALUE')), 'empty_response'],
  ];

  for (const [name, mockedResponse, code] of scenarios) {
    await t.test(name, async () => {
      const provider = providerWith(async () => mockedResponse);
      await assert.rejects(provider.evaluateLead({ message: 'synthetic' }), (error) => {
        assert.equal(error.code, code);
        assert.doesNotMatch(JSON.stringify(error.diagnostic), /SENSITIVE_SENTINEL_VALUE/);
        return true;
      });
    });
  }
});

test('configuration accepts only explicit loopback Ollama URLs', () => {
  const safeFetch = async () => response(200, {});
  assert.throws(
    () => createOllamaProvider({ baseUrl: '', model: 'qwen3.5:9b', fetchImpl: safeFetch }),
    (error) => error.code === 'configuration_error',
  );
  assert.throws(
    () =>
      createOllamaProvider({
        baseUrl: 'https://ollama.example',
        model: 'qwen3.5:9b',
        fetchImpl: safeFetch,
      }),
    (error) => error.code === 'configuration_error',
  );
  assert.throws(
    () => createOllamaProvider({ baseUrl: 'http://localhost:11434', model: '', fetchImpl: safeFetch }),
    (error) => error.code === 'configuration_error',
  );
});

test('request construction errors happen before local transport', async () => {
  const capture = capturingFetch(response(200, {}));
  const provider = providerWith(capture.fetch);

  await assert.rejects(provider.evaluateLead({ message: 123 }), (error) => {
    assert.equal(error.code, 'request_construction_error');
    return true;
  });
  assert.equal(capture.calls.length, 0);
});

test('Ollama adapter completes qualification through the provider-neutral pipeline', async () => {
  const lead = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'examples', 'lead-warm.json'), 'utf8'),
  );
  const rawOutput = JSON.stringify(validOutput);
  const provider = providerWith(
    async () =>
      response(200, {
        model: 'qwen3.5:9b',
        message: { role: 'assistant', content: rawOutput },
        done: true,
        prompt_eval_count: 100,
        eval_count: 30,
      }),
  );

  const result = await qualifyLeadWithProvider(lead, provider);

  assert.equal(result.deterministic_score, 56);
  assert.equal(result.ai_score, 19);
  assert.equal(result.effective_ai_score, 19);
  assert.equal(result.total_score, 75);
  assert.equal(result.lead_category, 'hot');
  assert.equal(result.ai_diagnostic.internal_error_code, 'success');
  assert.equal(result.ai_diagnostic.token_usage.total_tokens, 130);
});

test('Ollama output remains subject to the authoritative rationale contract', async (t) => {
  const lead = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'examples', 'lead-warm.json'), 'utf8'),
  );

  await t.test('valid rationale passes authoritative Ajv validation', async () => {
    const provider = providerWith(async () =>
      response(200, {
        model: 'qwen3.5:9b',
        message: { role: 'assistant', content: JSON.stringify(validOutput) },
        done: true,
        prompt_eval_count: 100,
        eval_count: 30,
      }),
    );

    const result = await qualifyLeadWithProvider(lead, provider);

    assert.equal(result.ai_validation_status, 'valid');
    assert.equal(result.ai_score, 19);
    assert.equal(result.effective_ai_score, 19);
  });

  for (const [name, rationale] of [
    ['empty rationale', ''],
    ['whitespace rationale', ' '],
  ]) {
    await t.test(name, async () => {
      const provider = providerWith(async () =>
        response(200, {
          model: 'qwen3.5:9b',
          message: {
            role: 'assistant',
            content: JSON.stringify({ ...validOutput, rationale }),
          },
          done: true,
          prompt_eval_count: 100,
          eval_count: 30,
        }),
      );

      const result = await qualifyLeadWithProvider(lead, provider);

      assert.equal(result.ai_validation_status, 'invalid');
      assert.equal(result.ai_score, 0);
      assert.equal(result.effective_ai_score, 0);
      assert.equal(result.deterministic_score, 56);
      assert.equal(result.total_score, 56);
      assert.equal(result.lead_category, 'warm');
      assert.equal(result.ai_policy_status, 'invalid_ai_output');
    });
  }
});

test('Ollama HTTP failure keeps deterministic qualification fallback', async () => {
  const lead = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'examples', 'lead-warm.json'), 'utf8'),
  );
  const provider = providerWith(async () => response(500, {}));

  const result = await qualifyLeadWithProvider(lead, provider);

  assert.equal(result.ai_diagnostic.internal_error_code, 'server_error');
  assert.equal(result.ai_policy_status, 'provider_error');
  assert.equal(result.effective_ai_score, 0);
  assert.equal(result.deterministic_score, 56);
  assert.equal(result.total_score, 56);
  assert.equal(result.lead_category, 'warm');
});
