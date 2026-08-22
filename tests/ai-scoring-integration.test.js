const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { scoreLeadWithAiOutput } = require('../src/qualification');

const warmLead = JSON.parse(
  fs.readFileSync(
    path.join(__dirname, '..', 'examples', 'lead-warm.json'),
    'utf8',
  ),
);

const outputWithScore = (score) => {
  if (score === 18) {
    return {
      purchase_intent: 7,
      problem_fit: 6,
      clarity: 3,
      urgency_evidence: 2,
      confidence: 0.9,
      rationale: 'Los componentes cualitativos suman dieciocho puntos.',
    };
  }

  return {
    purchase_intent: 8,
    problem_fit: 6,
    clarity: 3,
    urgency_evidence: 2,
    confidence: 0.9,
    rationale: 'Los componentes cualitativos suman diecinueve puntos.',
  };
};

test('56 deterministic plus derived AI 18 remains warm at 74', () => {
  const result = scoreLeadWithAiOutput(warmLead, outputWithScore(18));

  assert.equal(result.deterministic_score, 56);
  assert.equal(result.ai_score, 18);
  assert.equal(result.effective_ai_score, 18);
  assert.equal(result.total_score, 74);
  assert.equal(result.lead_category, 'warm');
});

test('56 deterministic plus derived AI 19 becomes hot at 75', () => {
  const result = scoreLeadWithAiOutput(warmLead, outputWithScore(19));

  assert.equal(result.deterministic_score, 56);
  assert.equal(result.ai_score, 19);
  assert.equal(result.effective_ai_score, 19);
  assert.equal(result.total_score, 75);
  assert.equal(result.lead_category, 'hot');
});

test('injected aggregate score and category fail closed', () => {
  const result = scoreLeadWithAiOutput(warmLead, {
    ...outputWithScore(19),
    ai_score: 25,
    lead_category: 'hot',
  });

  assert.equal(result.ai_validation_status, 'invalid');
  assert.equal(result.ai_components, null);
  assert.equal(result.ai_score, 0);
  assert.equal(result.effective_ai_score, 0);
  assert.equal(result.total_score, 56);
  assert.equal(result.lead_category, 'warm');
});

test('low confidence preserves derived 19 but contributes zero', () => {
  const result = scoreLeadWithAiOutput(warmLead, {
    ...outputWithScore(19),
    confidence: 0.59,
  });

  assert.equal(result.ai_validation_status, 'valid');
  assert.equal(result.ai_score, 19);
  assert.equal(result.effective_ai_score, 0);
  assert.equal(result.total_score, 56);
  assert.equal(result.lead_category, 'warm');
});

test('invalid component prevents partial scoring', () => {
  const result = scoreLeadWithAiOutput(warmLead, {
    ...outputWithScore(19),
    purchase_intent: 11,
  });

  assert.equal(result.ai_validation_status, 'invalid');
  assert.equal(result.ai_components, null);
  assert.equal(result.ai_score, 0);
  assert.equal(result.effective_ai_score, 0);
  assert.equal(result.total_score, 56);
});

test('maximum deterministic and derived AI scores produce total 100', () => {
  const hotLead = JSON.parse(
    fs.readFileSync(
      path.join(__dirname, '..', 'examples', 'lead-hot.json'),
      'utf8',
    ),
  );
  const result = scoreLeadWithAiOutput(hotLead, {
    purchase_intent: 10,
    problem_fit: 8,
    clarity: 4,
    urgency_evidence: 3,
    confidence: 1,
    rationale: 'Los componentes alcanzan sus máximos válidos.',
  });

  assert.equal(result.deterministic_score, 75);
  assert.equal(result.ai_score, 25);
  assert.equal(result.effective_ai_score, 25);
  assert.equal(result.total_score, 100);
  assert.equal(result.lead_category, 'hot');
});

