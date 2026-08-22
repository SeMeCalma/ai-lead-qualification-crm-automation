const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const {
  AI_COMPONENT_LIMITS,
  AI_CONFIDENCE_THRESHOLD,
  AI_RATIONALE_MAX_LENGTH,
  validateAiOutput,
} = require('../src/ai-output');

const fixturePath = (name) => path.join(__dirname, 'fixtures', 'ai', name);
const readFixture = (name) => fs.readFileSync(fixturePath(name), 'utf8');

const validCandidate = (overrides = {}) => ({
  purchase_intent: 8,
  problem_fit: 6,
  clarity: 3,
  urgency_evidence: 2,
  confidence: 0.9,
  rationale: 'Justificación factual breve.',
  ...overrides,
});

test('AI schema exposes only qualitative components, confidence, and rationale', () => {
  const schema = JSON.parse(
    fs.readFileSync(
      path.join(__dirname, '..', 'schemas', 'ai-output.schema.json'),
      'utf8',
    ),
  );
  const expectedFields = [
    'clarity',
    'confidence',
    'problem_fit',
    'purchase_intent',
    'rationale',
    'urgency_evidence',
  ];

  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(Object.keys(schema.properties).sort(), expectedFields);
  assert.deepEqual([...schema.required].sort(), expectedFields);
  assert.equal(schema.properties.purchase_intent.maximum, 10);
  assert.equal(schema.properties.problem_fit.maximum, 8);
  assert.equal(schema.properties.clarity.maximum, 4);
  assert.equal(schema.properties.urgency_evidence.maximum, 3);
  assert.equal(schema.properties.rationale.maxLength, AI_RATIONALE_MAX_LENGTH);
  assert.equal(Object.hasOwn(schema.properties, 'ai_score'), false);
});

test('maximum components derive the 25-point AI maximum in code', () => {
  const result = validateAiOutput(readFixture('valid-high-confidence.json'));

  assert.deepEqual(result.components, {
    purchase_intent: 10,
    problem_fit: 8,
    clarity: 4,
    urgency_evidence: 3,
  });
  assert.equal(result.ai_score, 25);
  assert.equal(result.effective_ai_score, 25);
  assert.equal(result.validation_status, 'valid');
});

test('minimum components derive zero while remaining valid', () => {
  const result = validateAiOutput(readFixture('valid-zero-score.json'));

  assert.deepEqual(result.components, {
    purchase_intent: 0,
    problem_fit: 0,
    clarity: 0,
    urgency_evidence: 0,
  });
  assert.equal(result.ai_score, 0);
  assert.equal(result.effective_ai_score, 0);
  assert.equal(result.validation_status, 'valid');
});

test('8 + 6 + 3 + 2 derives ai_score 19', () => {
  const result = validateAiOutput(validCandidate());

  assert.equal(result.ai_score, 19);
  assert.deepEqual(result.components, {
    purchase_intent: 8,
    problem_fit: 6,
    clarity: 3,
    urgency_evidence: 2,
  });
});

test('confidence 0.60 preserves derived score 19', () => {
  const result = validateAiOutput(readFixture('confidence-threshold.json'));

  assert.equal(AI_CONFIDENCE_THRESHOLD, 0.6);
  assert.equal(result.ai_score, 19);
  assert.equal(result.effective_ai_score, 19);
  assert.equal(result.confidence, 0.6);
});

test('confidence 0.59 preserves derived score but contributes zero', () => {
  const result = validateAiOutput(
    readFixture('confidence-below-threshold.json'),
  );

  assert.equal(result.ai_score, 19);
  assert.equal(result.effective_ai_score, 0);
  assert.equal(result.confidence, 0.59);
  assert.equal(result.validation_status, 'valid');
});

for (const [fixture, expectedError] of [
  ['invalid-purchase-intent-over-maximum.json', 'invalid_component:purchase_intent'],
  ['invalid-problem-fit-over-maximum.json', 'invalid_component:problem_fit'],
  ['invalid-clarity-over-maximum.json', 'invalid_component:clarity'],
  ['invalid-urgency-over-maximum.json', 'invalid_component:urgency_evidence'],
  ['invalid-component-negative.json', 'invalid_component:purchase_intent'],
  ['invalid-component-float.json', 'invalid_component:purchase_intent'],
  ['invalid-confidence-negative.json', 'invalid_confidence'],
  ['invalid-confidence-over-maximum.json', 'invalid_confidence'],
  ['missing-required-field.json', 'missing_field:rationale'],
  ['unknown-property.json', 'unknown_field:extra'],
  ['forbidden-ai-score.json', 'unknown_field:ai_score'],
  ['forbidden-deterministic-score.json', 'unknown_field:deterministic_score'],
  ['forbidden-total-score.json', 'unknown_field:total_score'],
  ['forbidden-lead-category.json', 'unknown_field:lead_category'],
  ['empty-rationale.json', 'invalid_rationale'],
]) {
  test(`${fixture} fails closed without partial scoring`, () => {
    const result = validateAiOutput(readFixture(fixture));

    assert.equal(result.validation_status, 'invalid');
    assert.equal(result.components, null);
    assert.equal(result.ai_score, 0);
    assert.equal(result.effective_ai_score, 0);
    assert.equal(result.confidence, null);
    assert.equal(result.rationale, null);
    assert.ok(result.validation_errors.includes(expectedError));
  });
}

test('every qualitative component rejects negative and fractional values', () => {
  for (const component of Object.keys(AI_COMPONENT_LIMITS)) {
    for (const invalidValue of [-1, 1.5]) {
      const result = validateAiOutput(validCandidate({ [component]: invalidValue }));
      assert.equal(result.validation_status, 'invalid', component);
      assert.equal(result.components, null, component);
      assert.ok(
        result.validation_errors.includes(`invalid_component:${component}`),
        component,
      );
    }
  }
});

test('NaN and Infinity equivalents fail closed for numeric fields', () => {
  for (const component of Object.keys(AI_COMPONENT_LIMITS)) {
    for (const invalidValue of [Number.NaN, Number.POSITIVE_INFINITY]) {
      const result = validateAiOutput(validCandidate({ [component]: invalidValue }));
      assert.equal(result.validation_status, 'invalid', component);
      assert.equal(result.components, null, component);
    }
  }

  for (const confidence of [Number.NaN, Number.POSITIVE_INFINITY]) {
    const result = validateAiOutput(validCandidate({ confidence }));
    assert.equal(result.validation_status, 'invalid');
    assert.ok(result.validation_errors.includes('invalid_confidence'));
  }
});

test('all direct scoring, decision, and action fields are forbidden', () => {
  const forbiddenFields = [
    'ai_score',
    'effective_ai_score',
    'deterministic_score',
    'total_score',
    'final_score',
    'lead_category',
    'classification',
    'recommended_action',
    'hot',
    'warm',
    'cold',
  ];

  for (const field of forbiddenFields) {
    const result = validateAiOutput(validCandidate({ [field]: 'forbidden' }));
    assert.equal(result.validation_status, 'invalid', field);
    assert.ok(result.validation_errors.includes(`unknown_field:${field}`), field);
    assert.equal(result.ai_score, 0, field);
  }
});

test('malformed JSON fails closed without throwing', () => {
  const result = validateAiOutput(readFixture('malformed.txt'));

  assert.deepEqual(result, {
    components: null,
    ai_score: 0,
    effective_ai_score: 0,
    confidence: null,
    rationale: null,
    validation_status: 'invalid',
    validation_errors: ['invalid_json'],
  });
});

test('rationale accepts 500 characters and rejects longer or blank text', () => {
  const maximum = validateAiOutput(
    validCandidate({ rationale: 'a'.repeat(AI_RATIONALE_MAX_LENGTH) }),
  );
  const overMaximum = validateAiOutput(
    validCandidate({ rationale: 'a'.repeat(AI_RATIONALE_MAX_LENGTH + 1) }),
  );
  const whitespace = validateAiOutput(validCandidate({ rationale: '   ' }));

  assert.equal(maximum.validation_status, 'valid');
  assert.equal(overMaximum.validation_status, 'invalid');
  assert.ok(overMaximum.validation_errors.includes('invalid_rationale'));
  assert.equal(whitespace.validation_status, 'invalid');
  assert.ok(whitespace.validation_errors.includes('invalid_rationale'));
});

test('rationale length follows JSON Schema Unicode code-point semantics', () => {
  const maximum = validateAiOutput(
    validCandidate({ rationale: '😀'.repeat(AI_RATIONALE_MAX_LENGTH) }),
  );
  const overMaximum = validateAiOutput(
    validCandidate({ rationale: '😀'.repeat(AI_RATIONALE_MAX_LENGTH + 1) }),
  );

  assert.equal(maximum.validation_status, 'valid');
  assert.equal(overMaximum.validation_status, 'invalid');
  assert.ok(overMaximum.validation_errors.includes('invalid_rationale'));
});
