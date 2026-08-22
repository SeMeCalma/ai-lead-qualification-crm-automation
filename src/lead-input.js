const {
  validateLeadInputSchema,
  validateNormalizedLeadSchema,
} = require('./schema-validation');
const { inspectPlainObject, parseJsonCandidate } = require('./structured-input');

function invalidResult(validationErrors) {
  return {
    validation_status: 'invalid',
    value: null,
    validation_errors: validationErrors,
  };
}

function fieldFromSchemaError(error) {
  if (error.keyword === 'required') return error.params.missingProperty;
  if (error.keyword === 'additionalProperties') {
    return error.params.additionalProperty;
  }

  const segment = error.instancePath.split('/').filter(Boolean).at(-1);
  return segment?.replaceAll('~1', '/').replaceAll('~0', '~') ?? '$';
}

function codeFromSchemaError(error) {
  const codes = {
    additionalProperties: 'UNKNOWN_FIELD',
    enum: 'INVALID_ENUM',
    format: 'INVALID_FORMAT',
    minimum: 'BELOW_MINIMUM',
    minLength: 'TOO_SHORT',
    pattern: 'TOO_SHORT',
    required: 'MISSING_REQUIRED',
    type: 'INVALID_TYPE',
  };
  return codes[error.keyword] ?? `INVALID_${error.keyword.toUpperCase()}`;
}

function mapSchemaErrors(errors) {
  return errors.map((error) => ({
    field: fieldFromSchemaError(error),
    code: codeFromSchemaError(error),
  }));
}

function validatePlainCandidate(rawValue) {
  const parsed = parseJsonCandidate(rawValue);
  if (parsed.parse_error) {
    return { candidate: null, errors: [{ field: '$', code: 'INVALID_JSON' }] };
  }

  const structureError = inspectPlainObject(parsed.candidate);
  if (structureError) {
    const code =
      structureError === 'expected_object'
        ? 'EXPECTED_OBJECT'
        : 'ACCESSOR_NOT_ALLOWED';
    return { candidate: null, errors: [{ field: '$', code }] };
  }

  return { candidate: parsed.candidate, errors: [] };
}

function validateLeadInput(rawLead) {
  const inspected = validatePlainCandidate(rawLead);
  if (inspected.errors.length > 0) return invalidResult(inspected.errors);

  const schemaResult = validateLeadInputSchema(inspected.candidate);
  if (!schemaResult.valid) return invalidResult(mapSchemaErrors(schemaResult.errors));

  return {
    validation_status: 'valid',
    value: { ...inspected.candidate },
    validation_errors: [],
  };
}

function validateNormalizedLead(normalizedLead) {
  const inspected = validatePlainCandidate(normalizedLead);
  if (inspected.errors.length > 0) return invalidResult(inspected.errors);

  const schemaResult = validateNormalizedLeadSchema(inspected.candidate);
  if (!schemaResult.valid) return invalidResult(mapSchemaErrors(schemaResult.errors));

  return {
    validation_status: 'valid',
    value: { ...inspected.candidate },
    validation_errors: [],
  };
}

function optionalString(lead, field) {
  if (!Object.hasOwn(lead, field)) return null;
  const value = lead[field].trim();
  return value.length === 0 ? null : value;
}

function resolveExternalLeadId(lead, externalLeadId) {
  const candidate = Object.hasOwn(lead, 'external_lead_id')
    ? lead.external_lead_id
    : externalLeadId;

  if (typeof candidate !== 'string' || candidate.trim().length === 0) {
    throw new TypeError(
      'external_lead_id must be assigned by ingestion before normalization',
    );
  }

  return candidate.trim();
}

function normalizeLead(
  lead,
  { externalLeadId, now = () => new Date() } = {},
) {
  const inputValidation = validateLeadInput(lead);
  if (inputValidation.validation_status === 'invalid') {
    throw new TypeError('normalizeLead requires validated lead input');
  }

  const validatedLead = inputValidation.value;
  const submittedAt = Object.hasOwn(validatedLead, 'submitted_at')
    ? new Date(validatedLead.submitted_at)
    : now();

  const normalizedLead = {
    external_lead_id: resolveExternalLeadId(validatedLead, externalLeadId),
    source: validatedLead.source,
    submitted_at: submittedAt.toISOString(),
    first_name: validatedLead.first_name.trim(),
    last_name: optionalString(validatedLead, 'last_name'),
    email: validatedLead.email.trim().toLowerCase(),
    phone: optionalString(validatedLead, 'phone'),
    company_name: validatedLead.company_name.trim(),
    company_size: validatedLead.company_size ?? 'unknown',
    website: optionalString(validatedLead, 'website'),
    country: optionalString(validatedLead, 'country'),
    service_interest: validatedLead.service_interest,
    budget_usd: validatedLead.budget_usd ?? null,
    monthly_leads: validatedLead.monthly_leads ?? null,
    timeframe: validatedLead.timeframe,
    decision_role: validatedLead.decision_role ?? 'unknown',
    current_crm: optionalString(validatedLead, 'current_crm'),
    current_automation_tool: optionalString(validatedLead, 'current_automation_tool'),
    message: validatedLead.message.trim(),
    preferred_language: validatedLead.preferred_language ?? null,
    consent_to_contact: validatedLead.consent_to_contact,
    utm_source: optionalString(validatedLead, 'utm_source'),
    utm_campaign: optionalString(validatedLead, 'utm_campaign'),
  };

  const validation = validateNormalizedLead(normalizedLead);
  if (validation.validation_status === 'invalid') {
    throw new TypeError('normalized lead violates normalized-lead.schema.json');
  }

  return normalizedLead;
}

module.exports = { normalizeLead, validateLeadInput, validateNormalizedLead };
