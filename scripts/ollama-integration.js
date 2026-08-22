const path = require('node:path');

const {
  buildFailureReport,
  buildQualificationReport,
} = require('../src/llm-integration-report');
const { qualifyLeadWithProvider } = require('../src/pipeline');
const { createOllamaProvider } = require('../src/providers/ollama-provider');

const syntheticLead = require(path.join('..', 'examples', 'lead-warm.json'));

async function main() {
  let provider;
  try {
    provider = createOllamaProvider();
  } catch (configurationError) {
    provider = {
      async evaluateLead() {
        throw configurationError;
      },
    };
  }

  const result = await qualifyLeadWithProvider(syntheticLead, provider);
  const summary = buildQualificationReport(result, process.env.OLLAMA_MODEL);
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  if (summary.diagnostic.status !== 'success') process.exitCode = 1;
}

if (require.main === module) {
  main().catch((error) => {
    const summary = buildFailureReport(error, process.env.OLLAMA_MODEL);
    process.stderr.write(`${JSON.stringify(summary, null, 2)}\n`);
    process.exitCode = 1;
  });
}

module.exports = { main };
