const assert = require('node:assert/strict');
const test = require('node:test');

const {
  createEvaluationPlan,
  shouldStopAfterProviderFailures,
  summarizeFixtureRuns,
  toEvaluationRecord,
} = require('../scripts/ollama-evaluation');

const SUCCESS_FIELDS = [
  'ai_policy_status',
  'ai_score',
  'ai_validation_status',
  'clarity',
  'confidence',
  'deterministic_score',
  'effective_ai_score',
  'fixture',
  'lead_category',
  'latency_ms',
  'problem_fit',
  'purchase_intent',
  'run',
  'total_score',
  'urgency_evidence',
];

function result(overrides = {}) {
  return {
    ai_components: {
      purchase_intent: 3,
      problem_fit: 6,
      clarity: 2,
      urgency_evidence: 1,
    },
    confidence: 0.9,
    ai_score: 12,
    effective_ai_score: 12,
    deterministic_score: 56,
    total_score: 68,
    lead_category: 'warm',
    ai_validation_status: 'valid',
    ai_policy_status: 'valid',
    ai_diagnostic: { internal_error_code: 'success' },
    rationale: 'SENSITIVE_RATIONALE',
    email: 'lead@example.com',
    message: 'SENSITIVE_MESSAGE',
    ...overrides,
  };
}

test('evaluation plan is exactly five sequential runs for HOT, WARM, and COLD', () => {
  const plan = createEvaluationPlan();

  assert.equal(plan.length, 15);
  assert.deepEqual(
    plan.map(({ fixture, run }) => `${fixture}:${run}`),
    [
      'HOT:1', 'HOT:2', 'HOT:3', 'HOT:4', 'HOT:5',
      'WARM:1', 'WARM:2', 'WARM:3', 'WARM:4', 'WARM:5',
      'COLD:1', 'COLD:2', 'COLD:3', 'COLD:4', 'COLD:5',
    ],
  );
});

test('evaluation records contain only allowlisted metrics and no PII or rationale', () => {
  const record = toEvaluationRecord('WARM', 1, result(), 123);

  assert.deepEqual(Object.keys(record).sort(), SUCCESS_FIELDS.toSorted());
  assert.equal(record.purchase_intent, 3);
  assert.equal(record.latency_ms, 123);
  assert.doesNotMatch(JSON.stringify(record), /SENSITIVE|lead@example\.com|rationale|message/);
});

test('failed provider records add only the safe internal error code', () => {
  const record = toEvaluationRecord(
    'COLD',
    2,
    result({
      ai_components: null,
      ai_policy_status: 'provider_error',
      ai_diagnostic: { internal_error_code: 'timeout' },
    }),
    300,
  );

  assert.equal(record.internal_error_code, 'timeout');
  assert.deepEqual(
    Object.keys(record).filter((key) => !SUCCESS_FIELDS.includes(key)),
    ['internal_error_code'],
  );
});

test('fixture summary calculates population statistics and component stability', () => {
  const runs = [
    toEvaluationRecord(
      'WARM',
      1,
      result({
        ai_components: {
          purchase_intent: 2,
          problem_fit: 4,
          clarity: 2,
          urgency_evidence: 2,
        },
        ai_score: 10,
        confidence: 0.8,
        lead_category: 'warm',
        ai_validation_status: 'valid',
      }),
      100,
    ),
    toEvaluationRecord(
      'WARM',
      2,
      result({
        ai_components: {
          purchase_intent: 4,
          problem_fit: 6,
          clarity: 4,
          urgency_evidence: 0,
        },
        ai_score: 14,
        confidence: 1,
        lead_category: 'hot',
        ai_validation_status: 'invalid',
      }),
      300,
    ),
  ];

  assert.deepEqual(summarizeFixtureRuns(runs), {
    runs: 2,
    mean_ai_score: 12,
    min_ai_score: 10,
    max_ai_score: 14,
    standard_deviation_ai_score: 2,
    mean_confidence: 0.9,
    category_distribution: { warm: 1, hot: 1 },
    validation_success_rate: 0.5,
    average_latency_ms: 200,
    component_stability: {
      purchase_intent: { mean: 3, min: 2, max: 4, standard_deviation: 1 },
      problem_fit: { mean: 5, min: 4, max: 6, standard_deviation: 1 },
      clarity: { mean: 3, min: 2, max: 4, standard_deviation: 1 },
      urgency_evidence: { mean: 1, min: 0, max: 2, standard_deviation: 1 },
    },
  });
});

test('evaluation stops only after three consecutive provider failures', () => {
  const success = { ai_policy_status: 'valid' };
  const failure = { ai_policy_status: 'provider_error' };

  assert.equal(shouldStopAfterProviderFailures([failure, failure]), false);
  assert.equal(shouldStopAfterProviderFailures([failure, success, failure, failure]), false);
  assert.equal(shouldStopAfterProviderFailures([success, failure, failure, failure]), true);
});
