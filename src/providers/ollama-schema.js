const OLLAMA_SCHEMA_OMISSIONS = Object.freeze([
  Object.freeze({
    path: Object.freeze(['properties', 'rationale', 'pattern']),
    expectedValue: '\\S',
  }),
]);

function parentAtPath(root, path) {
  let current = root;
  for (const segment of path.slice(0, -1)) {
    if (
      current === null ||
      typeof current !== 'object' ||
      Array.isArray(current) ||
      !Object.hasOwn(current, segment)
    ) {
      throw new Error('Ollama schema compatibility precondition failed.');
    }
    current = current[segment];
  }
  return current;
}

function buildOllamaOutputSchema(authoritativeSchema) {
  if (
    authoritativeSchema === null ||
    typeof authoritativeSchema !== 'object' ||
    Array.isArray(authoritativeSchema)
  ) {
    throw new Error('Ollama schema compatibility precondition failed.');
  }

  const transportSchema = structuredClone(authoritativeSchema);
  for (const omission of OLLAMA_SCHEMA_OMISSIONS) {
    const parent = parentAtPath(transportSchema, omission.path);
    const keyword = omission.path.at(-1);
    if (!Object.hasOwn(parent, keyword) || parent[keyword] !== omission.expectedValue) {
      throw new Error('Ollama schema compatibility precondition failed.');
    }
    delete parent[keyword];
  }
  return transportSchema;
}

module.exports = {
  OLLAMA_SCHEMA_OMISSIONS,
  buildOllamaOutputSchema,
};
