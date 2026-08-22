const fs = require('node:fs');
const path = require('node:path');

const { inspectPlainObject } = require('./structured-input');

const PLACEHOLDER = '{{AI_EVALUATION_INPUT_JSON}}';
const USER_PROMPT_TEMPLATE = fs.readFileSync(
  path.join(__dirname, '..', 'prompts', 'lead-qualification.user.md'),
  'utf8',
);

function renderAiEvaluationUserPrompt(aiEvaluationInput) {
  const structureError = inspectPlainObject(aiEvaluationInput);
  if (structureError) throw new TypeError('AI evaluation input must be a plain object');

  for (const value of Object.values(aiEvaluationInput)) {
    if (typeof value !== 'string') {
      throw new TypeError('AI evaluation input values must be strings');
    }
  }

  if (!USER_PROMPT_TEMPLATE.includes(PLACEHOLDER)) {
    throw new Error('AI prompt template is missing its data placeholder');
  }

  const rendered = USER_PROMPT_TEMPLATE.replace(
    PLACEHOLDER,
    JSON.stringify(aiEvaluationInput),
  );

  JSON.parse(rendered);
  return rendered;
}

module.exports = { renderAiEvaluationUserPrompt };
