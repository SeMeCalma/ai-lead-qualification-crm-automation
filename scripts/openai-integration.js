const path = require('node:path');

const { qualifyLeadWithProvider } = require('../src/pipeline');
const {
  buildFailureReport,
  buildQualificationReport,
} = require('../src/llm-integration-report');
const { createOpenAiProvider } = require('../src/providers/openai-provider');

const syntheticLead = require(path.join('..', 'examples', 'lead-warm.json'));

async function main() {
  let provider;
  try {
    provider = createOpenAiProvider();
  } catch (configurationError) {
    provider = {
      async evaluateLead() {
        throw configurationError;
      },
    };
  }
  const result = await qualifyLeadWithProvider(syntheticLead, provider);
  const summary = buildQualificationReport(result, process.env.OPENAI_MODEL);

  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  if (summary.diagnostic.status !== 'success') process.exitCode = 1;
}

if (require.main === module) {
  main().catch((error) => {
    const summary = buildFailureReport(error, process.env.OPENAI_MODEL);
    process.stderr.write(`${JSON.stringify(summary, null, 2)}\n`);
    process.exitCode = 1;
  });
}

module.exports = { main };
