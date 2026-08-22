const TIMEFRAME_POINTS = Object.freeze({
  immediate: 20,
  '30_days': 15,
  '90_days': 8,
  exploring: 2,
});

const DECISION_ROLE_POINTS = Object.freeze({
  decision_maker: 10,
  influencer: 6,
  researcher: 2,
  unknown: 0,
});

const COMPANY_SIZE_POINTS = Object.freeze({
  '1-10': 1,
  '11-50': 3,
  '51-200': 5,
  '201+': 5,
  unknown: 0,
});

function assertNonNegativeNumber(value, fieldName, integer = false) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new TypeError(`${fieldName} must be a non-negative number`);
  }

  if (integer && !Number.isInteger(value)) {
    throw new TypeError(`${fieldName} must be an integer`);
  }
}

function scoreBudget(budgetUsd) {
  if (budgetUsd === undefined || budgetUsd === null) return 0;
  assertNonNegativeNumber(budgetUsd, 'budget_usd');

  if (budgetUsd < 500) return 0;
  if (budgetUsd < 1500) return 8;
  if (budgetUsd < 3000) return 16;
  if (budgetUsd < 5000) return 22;
  return 25;
}

function scoreTimeframe(timeframe) {
  if (!Object.hasOwn(TIMEFRAME_POINTS, timeframe)) {
    throw new TypeError('timeframe must be a supported value');
  }

  return TIMEFRAME_POINTS[timeframe];
}

function scoreMonthlyLeads(monthlyLeads) {
  if (monthlyLeads === undefined || monthlyLeads === null) return 0;
  assertNonNegativeNumber(monthlyLeads, 'monthly_leads', true);

  if (monthlyLeads < 20) return 2;
  if (monthlyLeads < 100) return 6;
  if (monthlyLeads < 300) return 10;
  return 15;
}

function scoreDecisionRole(decisionRole) {
  const normalizedRole = decisionRole ?? 'unknown';
  if (!Object.hasOwn(DECISION_ROLE_POINTS, normalizedRole)) {
    throw new TypeError('decision_role must be a supported value');
  }

  return DECISION_ROLE_POINTS[normalizedRole];
}

function scoreCompanySize(companySize) {
  const normalizedSize = companySize ?? 'unknown';
  if (!Object.hasOwn(COMPANY_SIZE_POINTS, normalizedSize)) {
    throw new TypeError('company_size must be a supported value');
  }

  return COMPANY_SIZE_POINTS[normalizedSize];
}

function calculateDeterministicScore(lead) {
  return (
    scoreBudget(lead.budget_usd) +
    scoreTimeframe(lead.timeframe) +
    scoreMonthlyLeads(lead.monthly_leads) +
    scoreDecisionRole(lead.decision_role) +
    scoreCompanySize(lead.company_size)
  );
}

function classifyTotalScore(totalScore) {
  if (!Number.isInteger(totalScore) || totalScore < 0 || totalScore > 100) {
    throw new TypeError('total_score must be an integer from 0 to 100');
  }

  if (totalScore >= 75) return 'hot';
  if (totalScore >= 50) return 'warm';
  return 'cold';
}

function scoreLeadDeterministically(lead) {
  const deterministicScore = calculateDeterministicScore(lead);

  return {
    deterministic_score: deterministicScore,
    total_score: deterministicScore,
    lead_category: classifyTotalScore(deterministicScore),
  };
}

// Backward-compatible deterministic-only alias. New callers should use the
// explicit name so this helper cannot be confused with the complete pipeline.
const scoreLead = scoreLeadDeterministically;

module.exports = {
  calculateDeterministicScore,
  classifyTotalScore,
  scoreBudget,
  scoreCompanySize,
  scoreDecisionRole,
  scoreLead,
  scoreLeadDeterministically,
  scoreMonthlyLeads,
  scoreTimeframe,
};
