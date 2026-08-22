const {
  aiOutputSchema,
  validateAiOutputSchema,
} = require('./schema-validation');
const { inspectPlainObject, parseJsonCandidate } = require('./structured-input');

const AI_CONFIDENCE_THRESHOLD = 0.6;
const AI_RATIONALE_MAX_LENGTH = aiOutputSchema.properties.rationale.maxLength;
const COMPONENT_FIELDS = Object.freeze(
  Object.keys(aiOutputSchema.properties).filter(
    (field) => !['confidence', 'rationale'].includes(field),
  ),
);
const AI_COMPONENT_LIMITS = Object.freeze(
  Object.fromEntries(
    COMPONENT_FIELDS.map((field) => [
      field,
      aiOutputSchema.properties[field].maximum,
    ]),
  ),
);

function invalidResult(validationErrors) {
  return {
    components: null,
    ai_score: 0,
    effective_ai_score: 0,
    confidence: null,
    rationale: null,
    validation_status: 'invalid',
    validation_errors: validationErrors,
  };
}

function fieldFromSchemaError(error) {
  if (error.keyword === 'required') return error.params.missingProperty;
  if (error.keyword === 'additionalProperties') {
    return error.params.additionalProperty;
  }
  return error.instancePath.split('/').filter(Boolean).at(-1) ?? '$';
}

function mapSchemaErrors(errors) {
  const mapped = errors.map((error) => {
    const field = fieldFromSchemaError(error);
    if (error.keyword === 'required') return `missing_field:${field}`;
    if (error.keyword === 'additionalProperties') return `unknown_field:${field}`;
    if (COMPONENT_FIELDS.includes(field)) return `invalid_component:${field}`;
    if (field === 'confidence') return 'invalid_confidence';
    if (field === 'rationale') return 'invalid_rationale';
    return `invalid_field:${field}`;
  });
  return [...new Set(mapped)];
}

function validateAiOutput(rawOutput) {
  const parsed = parseJsonCandidate(rawOutput);
  if (parsed.parse_error) return invalidResult([parsed.parse_error]);

  const structureError = inspectPlainObject(parsed.candidate);
  if (structureError) return invalidResult([structureError]);

  const schemaResult = validateAiOutputSchema(parsed.candidate);
  if (!schemaResult.valid) return invalidResult(mapSchemaErrors(schemaResult.errors));

  const components = Object.fromEntries(
    COMPONENT_FIELDS.map((field) => [field, parsed.candidate[field]]),
  );
  const aiScore = Object.values(components).reduce(
    (total, componentScore) => total + componentScore,
    0,
  );

  return {
    components,
    ai_score: aiScore,
    effective_ai_score:
      parsed.candidate.confidence < AI_CONFIDENCE_THRESHOLD ? 0 : aiScore,
    confidence: parsed.candidate.confidence,
    rationale: parsed.candidate.rationale.trim(),
    validation_status: 'valid',
    validation_errors: [],
  };
}

module.exports = {
  AI_COMPONENT_LIMITS,
  AI_CONFIDENCE_THRESHOLD,
  AI_RATIONALE_MAX_LENGTH,
  validateAiOutput,
};
