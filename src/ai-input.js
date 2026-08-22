const AI_INPUT_FIELDS = Object.freeze([
  'service_interest',
  'timeframe',
  'current_crm',
  'current_automation_tool',
  'message',
  'preferred_language',
]);

function buildAiEvaluationInput(lead) {
  if (
    lead === null ||
    typeof lead !== 'object' ||
    Array.isArray(lead) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(lead))
  ) {
    throw new TypeError('lead must be a plain object');
  }

  const input = {};
  for (const field of AI_INPUT_FIELDS) {
    if (Object.hasOwn(lead, field) && lead[field] !== null && lead[field] !== undefined) {
      input[field] = lead[field];
    }
  }

  return input;
}

module.exports = { AI_INPUT_FIELDS, buildAiEvaluationInput };

