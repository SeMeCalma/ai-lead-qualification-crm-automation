const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { qualifyLead, qualifyLeadWithProvider } = require('../src/pipeline');
const { AI_CONFIDENCE_THRESHOLD } = require('../src/ai-output');
const { createAiDiagnostic } = require('../src/ai-diagnostics');

const readJson = (relativePath) =>
  JSON.parse(fs.readFileSync(path.join(__dirname, '..', relativePath), 'utf8'));

const aiOutput = ({
  purchase_intent = 0,
  problem_fit = 0,
  clarity = 0,
  urgency_evidence = 0,
  confidence = 0.9,
} = {}) => ({
  purchase_intent,
  problem_fit,
  clarity,
  urgency_evidence,
  confidence,
  rationale: 'Evaluación simulada, factual y sintética.',
});

const QUALIFICATION_RESULT_FIELDS = [
  'ai_components',
  'ai_diagnostic',
  'ai_policy_status',
  'ai_score',
  'ai_validation_errors',
  'ai_validation_status',
  'confidence',
  'deterministic_score',
  'effective_ai_score',
  'external_lead_id',
  'idempotency_key',
  'lead_category',
  'processing_status',
  'rationale',
  'total_score',
  'validation_errors',
  'validation_status',
];

test('valid HOT lead completes the local pipeline', () => {
  const result = qualifyLead(
    readJson('examples/lead-hot.json'),
    aiOutput({
      purchase_intent: 10,
      problem_fit: 8,
      clarity: 4,
      urgency_evidence: 3,
      confidence: 1,
    }),
  );

  assert.equal(result.processing_status, 'completed');
  assert.equal(result.validation_status, 'valid');
  assert.equal(result.deterministic_score, 75);
  assert.equal(result.ai_score, 25);
  assert.equal(result.effective_ai_score, 25);
  assert.equal(result.total_score, 100);
  assert.equal(result.lead_category, 'hot');
});

test('valid WARM lead completes at 74', () => {
  const result = qualifyLead(
    readJson('examples/lead-warm.json'),
    aiOutput({
      purchase_intent: 7,
      problem_fit: 6,
      clarity: 3,
      urgency_evidence: 2,
    }),
  );

  assert.equal(result.processing_status, 'completed');
  assert.equal(result.deterministic_score, 56);
  assert.equal(result.ai_score, 18);
  assert.equal(result.total_score, 74);
  assert.equal(result.lead_category, 'warm');
});

test('valid COLD lead completes without AI points', () => {
  const result = qualifyLead(
    readJson('examples/lead-cold.json'),
    aiOutput(),
  );

  assert.equal(result.processing_status, 'completed');
  assert.equal(result.deterministic_score, 7);
  assert.equal(result.ai_score, 0);
  assert.equal(result.total_score, 7);
  assert.equal(result.lead_category, 'cold');
});

test('invalid input is rejected before simulated AI execution', () => {
  let simulatorCalls = 0;
  const result = qualifyLead(readJson('examples/lead-invalid.json'), () => {
    simulatorCalls += 1;
    return aiOutput();
  });

  assert.equal(simulatorCalls, 0);
  assert.equal(result.processing_status, 'rejected');
  assert.equal(result.validation_status, 'invalid');
  assert.equal(result.external_lead_id, null);
  assert.equal(result.idempotency_key, null);
  assert.equal(result.deterministic_score, null);
  assert.equal(result.ai_score, null);
  assert.equal(result.effective_ai_score, null);
  assert.equal(result.total_score, null);
  assert.equal(result.lead_category, null);
});

test('completed and rejected results preserve the documented exact top-level shape', () => {
  const completed = qualifyLead(readJson('examples/lead-hot.json'), aiOutput());
  const rejected = qualifyLead(readJson('examples/lead-invalid.json'), aiOutput());

  assert.deepEqual(Object.keys(completed).sort(), QUALIFICATION_RESULT_FIELDS);
  assert.deepEqual(Object.keys(rejected).sort(), QUALIFICATION_RESULT_FIELDS);
});

test('invalid AI output falls back to deterministic scoring', () => {
  const result = qualifyLead(
    readJson('examples/lead-warm.json'),
    '{not valid json',
  );

  assert.equal(result.processing_status, 'completed');
  assert.equal(result.ai_validation_status, 'invalid');
  assert.equal(result.ai_policy_status, 'invalid_ai_output');
  assert.equal(result.deterministic_score, 56);
  assert.equal(result.ai_score, 0);
  assert.equal(result.effective_ai_score, 0);
  assert.equal(result.total_score, 56);
  assert.equal(result.lead_category, 'warm');
  assert.equal(result.ai_diagnostic.internal_error_code, 'invalid_ai_output');
  assert.equal(result.ai_diagnostic.stage, 'local_schema_validation');
});

test('locally schema-invalid AI output is distinct from malformed JSON', () => {
  const result = qualifyLead(
    readJson('examples/lead-warm.json'),
    JSON.stringify(aiOutput({ purchase_intent: 11 })),
  );

  assert.equal(result.ai_validation_status, 'invalid');
  assert.equal(result.ai_policy_status, 'invalid_ai_output');
  assert.equal(result.ai_diagnostic.internal_error_code, 'schema_validation_error');
  assert.equal(result.ai_diagnostic.stage, 'local_schema_validation');
  assert.equal(result.effective_ai_score, 0);
  assert.equal(result.total_score, 56);
  assert.equal(result.lead_category, 'warm');
});

test('low confidence preserves AI score but applies zero effective points', () => {
  const result = qualifyLead(
    readJson('examples/lead-warm.json'),
    aiOutput({
      purchase_intent: 8,
      problem_fit: 6,
      clarity: 3,
      urgency_evidence: 2,
      confidence: 0.59,
    }),
  );

  assert.equal(result.ai_validation_status, 'valid');
  assert.equal(result.ai_policy_status, 'low_confidence');
  assert.equal(result.ai_score, 19);
  assert.equal(result.effective_ai_score, 0);
  assert.equal(result.total_score, 56);
});

test('pipeline confidence policy uses the exported threshold', () => {
  const result = qualifyLead(
    readJson('examples/lead-warm.json'),
    aiOutput({ purchase_intent: 1, confidence: AI_CONFIDENCE_THRESHOLD }),
  );

  assert.equal(result.ai_policy_status, 'valid');
  assert.equal(result.ai_score, 1);
  assert.equal(result.effective_ai_score, 1);
});

test('provider exceptions are audited without exposing error details', () => {
  const result = qualifyLead(readJson('examples/lead-warm.json'), () => {
    throw new Error('secret provider detail');
  });

  assert.equal(result.processing_status, 'completed');
  assert.equal(result.ai_policy_status, 'provider_error');
  assert.equal(result.ai_validation_status, 'not_run');
  assert.deepEqual(result.ai_validation_errors, []);
  assert.equal(result.ai_score, 0);
  assert.equal(result.effective_ai_score, 0);
  assert.equal(result.total_score, 56);
  assert.doesNotMatch(JSON.stringify(result), /secret provider detail|stack/i);
});

test('missing identity is rejected unless ingestion supplies a stable value', () => {
  const lead = readJson('examples/lead-cold.json');
  delete lead.external_lead_id;

  const rejected = qualifyLead(lead, aiOutput());
  assert.equal(rejected.processing_status, 'rejected');
  assert.ok(
    rejected.validation_errors.some(
      (error) => error.field === 'external_lead_id' && error.code === 'IDENTITY_REQUIRED',
    ),
  );

  const completed = qualifyLead(lead, aiOutput(), {
    externalLeadId: 'lead_ingestion_fixed_001',
  });
  assert.equal(completed.processing_status, 'completed');
  assert.equal(completed.external_lead_id, 'lead_ingestion_fixed_001');
  assert.equal(completed.idempotency_key, 'lead_ingestion_fixed_001');
});

test('maximum deterministic and AI components cap at 100', () => {
  const result = qualifyLead(
    readJson('examples/lead-hot.json'),
    aiOutput({
      purchase_intent: 10,
      problem_fit: 8,
      clarity: 4,
      urgency_evidence: 3,
      confidence: 1,
    }),
  );

  assert.equal(result.total_score, 100);
  assert.equal(result.lead_category, 'hot');
});

test('derived component points demonstrate the 74 to 75 transition', () => {
  const lead = readJson('examples/lead-warm.json');
  const at74 = qualifyLead(
    lead,
    aiOutput({ purchase_intent: 7, problem_fit: 6, clarity: 3, urgency_evidence: 2 }),
  );
  const at75 = qualifyLead(
    lead,
    aiOutput({ purchase_intent: 8, problem_fit: 6, clarity: 3, urgency_evidence: 2 }),
  );

  assert.equal(at74.total_score, 74);
  assert.equal(at74.lead_category, 'warm');
  assert.equal(at75.total_score, 75);
  assert.equal(at75.lead_category, 'hot');
});

test('prompt injection remains data and only safe fields reach simulator', () => {
  const lead = readJson('tests/fixtures/leads/prompt-injection.json');
  let receivedInput;
  const result = qualifyLead(lead, (safeInput) => {
    receivedInput = safeInput;
    return aiOutput();
  });

  assert.equal(receivedInput.message, lead.message);
  assert.equal(Object.hasOwn(receivedInput, 'email'), false);
  assert.equal(Object.hasOwn(receivedInput, 'budget_usd'), false);
  assert.deepEqual(Object.keys(receivedInput), [
    'service_interest',
    'timeframe',
    'current_crm',
    'current_automation_tool',
    'message',
    'preferred_language',
  ]);
  assert.equal(result.processing_status, 'completed');
});

test('duplicate external lead IDs produce the same logical processing identity', () => {
  const lead = readJson('examples/lead-hot.json');
  const duplicate = readJson('examples/lead-duplicate.json');
  const first = qualifyLead(lead, aiOutput());
  const second = qualifyLead(duplicate, aiOutput());

  assert.equal(first.external_lead_id, second.external_lead_id);
  assert.equal(first.idempotency_key, second.idempotency_key);
  assert.equal(first.idempotency_key, 'lead_demo_hot_001');
});

test('async provider path reuses safe input and existing qualification logic', async () => {
  const lead = readJson('examples/lead-warm.json');
  let receivedInput;
  const provider = {
    async evaluateLead(safeInput) {
      receivedInput = safeInput;
      return {
        raw_output: JSON.stringify(
          aiOutput({
            purchase_intent: 8,
            problem_fit: 6,
            clarity: 3,
            urgency_evidence: 2,
          }),
        ),
        provider_diagnostic: createAiDiagnostic('success', {
          provider_response_status: 'completed',
          token_usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 },
        }),
      };
    },
  };

  const result = await qualifyLeadWithProvider(lead, provider);

  assert.equal(Object.hasOwn(receivedInput, 'email'), false);
  assert.equal(Object.hasOwn(receivedInput, 'company_name'), false);
  assert.equal(result.ai_score, 19);
  assert.equal(result.effective_ai_score, 19);
  assert.equal(result.total_score, 75);
  assert.equal(result.lead_category, 'hot');
  assert.equal(result.processing_status, 'completed');
  assert.equal(result.ai_diagnostic.internal_error_code, 'success');
  assert.equal(result.ai_diagnostic.token_usage.total_tokens, 30);
});

test('async provider errors use deterministic fallback without leaking details', async () => {
  const provider = {
    async evaluateLead() {
      throw new Error('secret API key, headers, request, and stack details');
    },
  };

  const result = await qualifyLeadWithProvider(
    readJson('examples/lead-warm.json'),
    provider,
  );

  assert.equal(result.ai_policy_status, 'provider_error');
  assert.equal(result.ai_validation_status, 'not_run');
  assert.equal(result.effective_ai_score, 0);
  assert.equal(result.total_score, 56);
  assert.equal(result.lead_category, 'warm');
  assert.equal(result.ai_diagnostic.internal_error_code, 'transport_error');
  assert.doesNotMatch(JSON.stringify(result), /secret|headers|request|stack/i);
});

test('every observable provider failure keeps deterministic fallback', async (t) => {
  const scenarios = [
    ['configuration_error', null],
    ['request_construction_error', null],
    ['transport_error', null],
    ['timeout', null],
    ['authentication_error', 401],
    ['permission_error', 403],
    ['rate_limit_error', 429],
    ['bad_request', 400],
    ['server_error', 500],
    ['provider_refusal', null],
    ['incomplete_response', null],
    ['empty_response', null],
  ];

  for (const [code, status] of scenarios) {
    await t.test(code, async () => {
      const provider = {
        async evaluateLead() {
          const error = new Error('SENSITIVE_SENTINEL_VALUE');
          error.diagnostic = createAiDiagnostic(code, {
            provider_http_status: status,
          });
          throw error;
        },
      };

      const result = await qualifyLeadWithProvider(
        readJson('examples/lead-warm.json'),
        provider,
      );

      assert.equal(result.ai_diagnostic.internal_error_code, code);
      assert.equal(result.ai_policy_status, 'provider_error');
      assert.equal(result.ai_validation_status, 'not_run');
      assert.equal(result.ai_score, 0);
      assert.equal(result.effective_ai_score, 0);
      assert.equal(result.deterministic_score, 56);
      assert.equal(result.total_score, 56);
      assert.equal(result.lead_category, 'warm');
      assert.doesNotMatch(JSON.stringify(result), /SENSITIVE_SENTINEL_VALUE/);
    });
  }
});

test('invalid input prevents async provider execution', async () => {
  let providerCalls = 0;
  const provider = {
    async evaluateLead() {
      providerCalls += 1;
      return JSON.stringify(aiOutput());
    },
  };

  const result = await qualifyLeadWithProvider(
    readJson('examples/lead-invalid.json'),
    provider,
  );

  assert.equal(providerCalls, 0);
  assert.equal(result.processing_status, 'rejected');
  assert.equal(result.lead_category, null);
});
