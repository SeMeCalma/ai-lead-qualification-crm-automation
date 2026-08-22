const assert = require('node:assert/strict');
const test = require('node:test');

const { aiOutputSchema } = require('../src/schema-validation');
const {
  OLLAMA_SCHEMA_OMISSIONS,
  buildOllamaOutputSchema,
} = require('../src/providers/ollama-schema');

test('Ollama transport schema is derived without mutating the authoritative schema', () => {
  const authoritativeBefore = structuredClone(aiOutputSchema);
  const transportSchema = buildOllamaOutputSchema(aiOutputSchema);

  assert.deepEqual(aiOutputSchema, authoritativeBefore);
  assert.notStrictEqual(transportSchema, aiOutputSchema);
  assert.notStrictEqual(transportSchema.properties, aiOutputSchema.properties);
  assert.notStrictEqual(
    transportSchema.properties.rationale,
    aiOutputSchema.properties.rationale,
  );
});

test('the only allowed Ollama schema difference is rationale.pattern removal', () => {
  assert.deepEqual(OLLAMA_SCHEMA_OMISSIONS, [
    {
      path: ['properties', 'rationale', 'pattern'],
      expectedValue: '\\S',
    },
  ]);

  const expected = structuredClone(aiOutputSchema);
  delete expected.properties.rationale.pattern;
  const transportSchema = buildOllamaOutputSchema(aiOutputSchema);

  assert.deepEqual(transportSchema, expected);
  assert.equal(Object.hasOwn(aiOutputSchema.properties.rationale, 'pattern'), true);
  assert.equal(Object.hasOwn(transportSchema.properties.rationale, 'pattern'), false);
});

test('Ollama compatibility fails closed instead of removing unknown patterns', () => {
  const unexpectedContract = structuredClone(aiOutputSchema);
  unexpectedContract.properties.rationale.pattern = '^unexpected$';

  assert.throws(
    () => buildOllamaOutputSchema(unexpectedContract),
    /Ollama schema compatibility precondition failed/,
  );
});

test('patterns outside the demonstrated rationale location remain intact', () => {
  const extendedContract = structuredClone(aiOutputSchema);
  extendedContract.properties.purchase_intent.pattern = '^not-removed$';

  const transportSchema = buildOllamaOutputSchema(extendedContract);

  assert.equal(transportSchema.properties.purchase_intent.pattern, '^not-removed$');
  assert.equal(Object.hasOwn(transportSchema.properties.rationale, 'pattern'), false);
});
