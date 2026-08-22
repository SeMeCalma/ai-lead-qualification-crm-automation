const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { validateAiOutput } = require('../src/ai-output');
const {
  normalizeLead,
  validateLeadInput,
  validateNormalizedLead,
} = require('../src/lead-input');
const {
  validateAiOutputSchema,
  validateLeadInputSchema,
  validateNormalizedLeadSchema,
} = require('../src/schema-validation');

const readJson = (relativePath) =>
  JSON.parse(fs.readFileSync(path.join(__dirname, '..', relativePath), 'utf8'));

test('lead schema and runtime agree on structural contract cases', () => {
  const valid = readJson('examples/lead-hot.json');
  const cases = [
    valid,
    { ...valid, budget_usd: -1 },
    { ...valid, monthly_leads: 2.5 },
    { ...valid, submitted_at: '2026-02-30T12:00:00Z' },
    { ...valid, website: 'not a uri' },
    { ...valid, first_name: '   ' },
    { ...valid, email: ' laura@novatech.example ' },
    { ...valid, extra: true },
  ];
  const missingRequired = { ...valid };
  delete missingRequired.email;
  cases.push(missingRequired);

  for (const candidate of cases) {
    assert.equal(
      validateLeadInput(candidate).validation_status === 'valid',
      validateLeadInputSchema(candidate).valid,
      JSON.stringify(candidate),
    );
  }
});

test('AI schema and runtime agree on structural contract cases', () => {
  const valid = {
    purchase_intent: 8,
    problem_fit: 6,
    clarity: 3,
    urgency_evidence: 2,
    confidence: 0.9,
    rationale: 'Brief factual explanation.',
  };
  const cases = [
    valid,
    { ...valid, purchase_intent: 11 },
    { ...valid, confidence: 1.1 },
    { ...valid, rationale: '' },
    { ...valid, rationale: '😀'.repeat(501) },
    { ...valid, total_score: 100 },
  ];

  for (const candidate of cases) {
    assert.equal(
      validateAiOutput(candidate).validation_status === 'valid',
      validateAiOutputSchema(candidate).valid,
      JSON.stringify(candidate),
    );
  }
});

test('normalized schema and runtime agree on types and nullability', () => {
  const input = validateLeadInput(readJson('examples/lead-cold.json'));
  const normalized = normalizeLead(input.value);
  const cases = [
    normalized,
    { ...normalized, last_name: null },
    { ...normalized, preferred_language: null },
    { ...normalized, preferred_language: 'fr' },
    { ...normalized, monthly_leads: 1.5 },
    { ...normalized, website: 'not a uri' },
    { ...normalized, extra: true },
  ];
  const missingRequired = { ...normalized };
  delete missingRequired.email;
  cases.push(missingRequired);

  for (const candidate of cases) {
    assert.equal(
      validateNormalizedLead(candidate).validation_status === 'valid',
      validateNormalizedLeadSchema(candidate).valid,
      JSON.stringify(candidate),
    );
  }
});
