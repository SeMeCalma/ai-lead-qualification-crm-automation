const Ajv2020 = require('ajv/dist/2020');
const addFormats = require('ajv-formats');

const actionPlanSchema = require('../schemas/action-plan.schema.json');
const aiOutputSchema = require('../schemas/ai-output.schema.json');
const leadInputSchema = require('../schemas/lead-input.schema.json');
const normalizedLeadSchema = require('../schemas/normalized-lead.schema.json');

const ajv = new Ajv2020({ allErrors: true, strict: true });
addFormats(ajv, { mode: 'full' });

const validators = Object.freeze({
  actionPlan: ajv.compile(actionPlanSchema),
  aiOutput: ajv.compile(aiOutputSchema),
  leadInput: ajv.compile(leadInputSchema),
  normalizedLead: ajv.compile(normalizedLeadSchema),
});

function runSchemaValidator(validator, value) {
  const valid = validator(value);
  return {
    valid,
    errors: valid ? [] : validator.errors.map((error) => ({ ...error })),
  };
}

module.exports = {
  actionPlanSchema,
  aiOutputSchema,
  validateActionPlanSchema: (value) =>
    runSchemaValidator(validators.actionPlan, value),
  validateAiOutputSchema: (value) => runSchemaValidator(validators.aiOutput, value),
  validateLeadInputSchema: (value) => runSchemaValidator(validators.leadInput, value),
  validateNormalizedLeadSchema: (value) =>
    runSchemaValidator(validators.normalizedLead, value),
};
