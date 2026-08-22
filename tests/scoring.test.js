const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const {
  calculateDeterministicScore,
  classifyTotalScore,
  scoreBudget,
  scoreCompanySize,
  scoreDecisionRole,
  scoreLead,
  scoreLeadDeterministically,
  scoreMonthlyLeads,
  scoreTimeframe,
} = require('../src/scoring');

const readJson = (relativePath) =>
  JSON.parse(fs.readFileSync(path.join(__dirname, '..', relativePath), 'utf8'));

test('budget scoring implements every specified threshold', () => {
  assert.equal(scoreBudget(undefined), 0);
  assert.equal(scoreBudget(0), 0);
  assert.equal(scoreBudget(499.99), 0);
  assert.equal(scoreBudget(500), 8);
  assert.equal(scoreBudget(1499), 8);
  assert.equal(scoreBudget(1500), 16);
  assert.equal(scoreBudget(2999), 16);
  assert.equal(scoreBudget(3000), 22);
  assert.equal(scoreBudget(4999), 22);
  assert.equal(scoreBudget(5000), 25);
  assert.equal(scoreBudget(1000000), 25);
});

test('timeframe scoring implements all specified values', () => {
  assert.equal(scoreTimeframe('immediate'), 20);
  assert.equal(scoreTimeframe('30_days'), 15);
  assert.equal(scoreTimeframe('90_days'), 8);
  assert.equal(scoreTimeframe('exploring'), 2);
});

test('monthly lead scoring implements every specified threshold', () => {
  assert.equal(scoreMonthlyLeads(undefined), 0);
  assert.equal(scoreMonthlyLeads(0), 2);
  assert.equal(scoreMonthlyLeads(19), 2);
  assert.equal(scoreMonthlyLeads(20), 6);
  assert.equal(scoreMonthlyLeads(99), 6);
  assert.equal(scoreMonthlyLeads(100), 10);
  assert.equal(scoreMonthlyLeads(299), 10);
  assert.equal(scoreMonthlyLeads(300), 15);
  assert.equal(scoreMonthlyLeads(1000000), 15);
});

test('decision role scoring implements all specified values', () => {
  assert.equal(scoreDecisionRole('decision_maker'), 10);
  assert.equal(scoreDecisionRole('influencer'), 6);
  assert.equal(scoreDecisionRole('researcher'), 2);
  assert.equal(scoreDecisionRole('unknown'), 0);
  assert.equal(scoreDecisionRole(undefined), 0);
});

test('company size scoring implements all specified values', () => {
  assert.equal(scoreCompanySize('1-10'), 1);
  assert.equal(scoreCompanySize('11-50'), 3);
  assert.equal(scoreCompanySize('51-200'), 5);
  assert.equal(scoreCompanySize('201+'), 5);
  assert.equal(scoreCompanySize('unknown'), 0);
  assert.equal(scoreCompanySize(undefined), 0);
});

test('deterministic scoring is capped by its specified 75-point maximum', () => {
  const lead = {
    budget_usd: 5000,
    timeframe: 'immediate',
    monthly_leads: 300,
    decision_role: 'decision_maker',
    company_size: '201+',
  };

  assert.equal(calculateDeterministicScore(lead), 75);
});

test('classification implements the documented boundaries', () => {
  const cases = readJson('tests/scoring-cases.json');

  for (const scoringCase of cases) {
    assert.equal(
      classifyTotalScore(scoringCase.total_score),
      scoringCase.expected_category,
      scoringCase.name,
    );
  }
});

test('classification supports the valid total-score extremes', () => {
  assert.equal(classifyTotalScore(0), 'cold');
  assert.equal(classifyTotalScore(100), 'hot');
});

test('scoreLeadDeterministically exposes no AI result fields', () => {
  const result = scoreLeadDeterministically(readJson('examples/lead-hot.json'));

  assert.deepEqual(result, {
    deterministic_score: 75,
    total_score: 75,
    lead_category: 'hot',
  });
  assert.equal(Object.hasOwn(result, 'ai_score'), false);
});

test('scoreLead remains a compatibility alias for deterministic-only scoring', () => {
  assert.deepEqual(
    scoreLead(readJson('examples/lead-hot.json')),
    scoreLeadDeterministically(readJson('examples/lead-hot.json')),
  );
});

test('the initial fixtures demonstrate hot, warm, and cold routing', () => {
  const expected = [
    ['examples/lead-hot.json', 75, 'hot'],
    ['examples/lead-warm.json', 56, 'warm'],
    ['examples/lead-cold.json', 7, 'cold'],
  ];

  for (const [fixture, score, category] of expected) {
    const result = scoreLeadDeterministically(readJson(fixture));
    assert.equal(result.deterministic_score, score, fixture);
    assert.equal(result.total_score, score, fixture);
    assert.equal(result.lead_category, category, fixture);
  }
});
