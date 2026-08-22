const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');

const { qualifyLeadWithProvider } = require('../src/pipeline');
const { createOllamaProvider } = require('../src/providers/ollama-provider');

const EXPECTED_MODEL = 'qwen3.5:9b';
const RUNS_PER_FIXTURE = 5;
const FIXTURES = Object.freeze([
  Object.freeze({ fixture: 'HOT', filename: 'lead-hot.json' }),
  Object.freeze({ fixture: 'WARM', filename: 'lead-warm.json' }),
  Object.freeze({ fixture: 'COLD', filename: 'lead-cold.json' }),
]);
const COMPONENTS = Object.freeze([
  'purchase_intent',
  'problem_fit',
  'clarity',
  'urgency_evidence',
]);
const OUTPUT_PATH = path.join(
  __dirname,
  '..',
  'tests',
  'evaluation',
  'results',
  'ollama-qwen3.5-9b.json',
);

function createEvaluationPlan() {
  return FIXTURES.flatMap(({ fixture, filename }) =>
    Array.from({ length: RUNS_PER_FIXTURE }, (_, index) => ({
      fixture,
      filename,
      run: index + 1,
    })),
  );
}

function safeInteger(value) {
  return Number.isSafeInteger(value) ? value : null;
}

function safeFiniteNumber(value) {
  return Number.isFinite(value) ? value : null;
}

function toEvaluationRecord(fixture, run, result, latencyMs) {
  const record = {
    fixture,
    run,
    purchase_intent: safeInteger(result.ai_components?.purchase_intent),
    problem_fit: safeInteger(result.ai_components?.problem_fit),
    clarity: safeInteger(result.ai_components?.clarity),
    urgency_evidence: safeInteger(result.ai_components?.urgency_evidence),
    confidence: safeFiniteNumber(result.confidence),
    ai_score: safeInteger(result.ai_score),
    effective_ai_score: safeInteger(result.effective_ai_score),
    deterministic_score: safeInteger(result.deterministic_score),
    total_score: safeInteger(result.total_score),
    lead_category:
      ['hot', 'warm', 'cold'].includes(result.lead_category) ? result.lead_category : null,
    latency_ms: safeInteger(Math.round(latencyMs)),
    ai_validation_status: result.ai_validation_status ?? null,
    ai_policy_status: result.ai_policy_status ?? null,
  };
  const internalErrorCode = result.ai_diagnostic?.internal_error_code;
  if (typeof internalErrorCode === 'string' && internalErrorCode !== 'success') {
    record.internal_error_code = internalErrorCode;
  }
  return record;
}

function round(value) {
  return Number(value.toFixed(4));
}

function populationStatistics(values) {
  const numeric = values.filter(Number.isFinite);
  if (numeric.length === 0) {
    return { mean: null, min: null, max: null, standard_deviation: null };
  }
  const mean = numeric.reduce((sum, value) => sum + value, 0) / numeric.length;
  const variance =
    numeric.reduce((sum, value) => sum + (value - mean) ** 2, 0) / numeric.length;
  return {
    mean: round(mean),
    min: Math.min(...numeric),
    max: Math.max(...numeric),
    standard_deviation: round(Math.sqrt(variance)),
  };
}

function summarizeFixtureRuns(runs) {
  const aiScoreStats = populationStatistics(runs.map((run) => run.ai_score));
  const confidenceStats = populationStatistics(runs.map((run) => run.confidence));
  const latencyStats = populationStatistics(runs.map((run) => run.latency_ms));
  const categoryDistribution = {};
  for (const run of runs) {
    if (run.lead_category !== null) {
      categoryDistribution[run.lead_category] =
        (categoryDistribution[run.lead_category] ?? 0) + 1;
    }
  }
  const componentStability = {};
  for (const component of COMPONENTS) {
    componentStability[component] = populationStatistics(
      runs.map((run) => run[component]),
    );
  }
  return {
    runs: runs.length,
    mean_ai_score: aiScoreStats.mean,
    min_ai_score: aiScoreStats.min,
    max_ai_score: aiScoreStats.max,
    standard_deviation_ai_score: aiScoreStats.standard_deviation,
    mean_confidence: confidenceStats.mean,
    category_distribution: categoryDistribution,
    validation_success_rate:
      runs.length === 0
        ? null
        : round(
            runs.filter((run) => run.ai_validation_status === 'valid').length /
              runs.length,
          ),
    average_latency_ms: latencyStats.mean,
    component_stability: componentStability,
  };
}

function shouldStopAfterProviderFailures(records) {
  return (
    records.length >= 3 &&
    records.slice(-3).every((record) => record.ai_policy_status === 'provider_error')
  );
}

function aggregateByFixture(records) {
  return Object.fromEntries(
    FIXTURES.map(({ fixture }) => [
      fixture,
      summarizeFixtureRuns(records.filter((record) => record.fixture === fixture)),
    ]),
  );
}

function writeArtifact(artifact) {
  fs.mkdirSync(path.dirname(OUTPUT_PATH), { recursive: true });
  const temporaryPath = `${OUTPUT_PATH}.tmp`;
  fs.writeFileSync(temporaryPath, `${JSON.stringify(artifact, null, 2)}\n`, 'utf8');
  fs.renameSync(temporaryPath, OUTPUT_PATH);
}

async function main() {
  if (process.env.OLLAMA_MODEL !== EXPECTED_MODEL) {
    throw new Error('evaluation_configuration_error');
  }
  const provider = createOllamaProvider();
  const plan = createEvaluationPlan();
  const records = [];
  let stoppedAfterConsecutiveProviderFailures = false;

  for (const item of plan) {
    const lead = JSON.parse(
      fs.readFileSync(path.join(__dirname, '..', 'examples', item.filename), 'utf8'),
    );
    const startedAt = performance.now();
    const result = await qualifyLeadWithProvider(lead, provider);
    records.push(
      toEvaluationRecord(item.fixture, item.run, result, performance.now() - startedAt),
    );
    if (shouldStopAfterProviderFailures(records)) {
      stoppedAfterConsecutiveProviderFailures = true;
      break;
    }
  }

  const artifact = {
    provider: 'ollama',
    model: EXPECTED_MODEL,
    requested_runs: plan.length,
    completed_runs: records.length,
    stopped_after_consecutive_provider_failures: stoppedAfterConsecutiveProviderFailures,
    standard_deviation: 'population',
    runs: records,
    aggregates: aggregateByFixture(records),
  };
  writeArtifact(artifact);
  process.stdout.write(`${JSON.stringify(artifact, null, 2)}\n`);
  if (stoppedAfterConsecutiveProviderFailures) process.exitCode = 1;
}

if (require.main === module) {
  main().catch(() => {
    process.stderr.write('{"internal_error_code":"evaluation_configuration_error"}\n');
    process.exitCode = 1;
  });
}

module.exports = {
  createEvaluationPlan,
  shouldStopAfterProviderFailures,
  summarizeFixtureRuns,
  toEvaluationRecord,
};
