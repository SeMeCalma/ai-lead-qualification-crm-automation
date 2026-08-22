const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const {
  normalizeLead,
  validateLeadInput,
  validateNormalizedLead,
} = require('../src/lead-input');

const readJson = (relativePath) =>
  JSON.parse(fs.readFileSync(path.join(__dirname, '..', relativePath), 'utf8'));

test('valid lead fixture passes executable input validation', () => {
  const lead = readJson('examples/lead-hot.json');
  const result = validateLeadInput(lead);

  assert.equal(result.validation_status, 'valid');
  assert.deepEqual(result.validation_errors, []);
  assert.deepEqual(result.value, lead);
});

test('invalid fixture reports email and timeframe without throwing', () => {
  const result = validateLeadInput(readJson('examples/lead-invalid.json'));

  assert.equal(result.validation_status, 'invalid');
  assert.equal(result.value, null);
  assert.ok(
    result.validation_errors.some(
      (error) => error.field === 'email' && error.code === 'INVALID_FORMAT',
    ),
  );
  assert.ok(
    result.validation_errors.some(
      (error) => error.field === 'timeframe' && error.code === 'INVALID_ENUM',
    ),
  );
});

test('malformed JSON and unknown fields are rejected locally', () => {
  const malformed = validateLeadInput('{"email":');
  const unknown = validateLeadInput({
    ...readJson('examples/lead-cold.json'),
    unexpected: true,
  });

  assert.deepEqual(malformed.validation_errors, [
    { field: '$', code: 'INVALID_JSON' },
  ]);
  assert.ok(
    unknown.validation_errors.some(
      (error) => error.field === 'unexpected' && error.code === 'UNKNOWN_FIELD',
    ),
  );
});

test('normalization creates the complete canonical internal contract', () => {
  const lead = {
    ...readJson('examples/lead-warm.json'),
    first_name: '  Mateo  ',
    email: 'MATEO@ALTURACONSULTING.EXAMPLE',
    company_name: '  Altura Consulting  ',
  };
  delete lead.external_lead_id;
  delete lead.submitted_at;
  delete lead.phone;
  delete lead.country;
  delete lead.utm_source;
  delete lead.utm_campaign;

  const validation = validateLeadInput(lead);
  assert.equal(validation.validation_status, 'valid');

  const normalized = normalizeLead(validation.value, {
    externalLeadId: 'lead_ingestion_fixed_001',
    now: () => new Date('2026-08-22T22:00:00.000Z'),
  });

  assert.equal(normalized.external_lead_id, 'lead_ingestion_fixed_001');
  assert.equal(normalized.submitted_at, '2026-08-22T22:00:00.000Z');
  assert.equal(normalized.first_name, 'Mateo');
  assert.equal(normalized.email, 'mateo@alturaconsulting.example');
  assert.equal(normalized.company_name, 'Altura Consulting');
  assert.equal(normalized.phone, null);
  assert.equal(normalized.country, null);
  assert.equal(normalized.utm_source, null);
  assert.equal(normalized.utm_campaign, null);
  assert.deepEqual(
    Object.keys(normalized).sort(),
    Object.keys(
      readJson('schemas/normalized-lead.schema.json').properties,
    ).sort(),
  );
});

test('missing company size and decision role normalize to unknown', () => {
  const lead = readJson('examples/lead-cold.json');
  delete lead.company_size;
  delete lead.decision_role;

  const validation = validateLeadInput(lead);
  const normalized = normalizeLead(validation.value);

  assert.equal(normalized.company_size, 'unknown');
  assert.equal(normalized.decision_role, 'unknown');
});

test('valid RFC 3339 timestamps are accepted and canonicalized', () => {
  for (const [submittedAt, expected] of [
    ['2024-02-29T23:59:59Z', '2024-02-29T23:59:59.000Z'],
    ['2026-08-22T15:30:00-05:00', '2026-08-22T20:30:00.000Z'],
  ]) {
    const validation = validateLeadInput({
      ...readJson('examples/lead-cold.json'),
      submitted_at: submittedAt,
    });

    assert.equal(validation.validation_status, 'valid', submittedAt);
    assert.equal(normalizeLead(validation.value).submitted_at, expected);
  }
});

test('impossible calendar timestamps are rejected instead of silently repaired', () => {
  for (const submittedAt of [
    '2026-02-30T12:00:00Z',
    '2025-02-29T12:00:00Z',
    '2026-13-01T12:00:00Z',
  ]) {
    const validation = validateLeadInput({
      ...readJson('examples/lead-cold.json'),
      submitted_at: submittedAt,
    });

    assert.equal(validation.validation_status, 'invalid', submittedAt);
    assert.ok(
      validation.validation_errors.some(
        (error) => error.field === 'submitted_at' && error.code === 'INVALID_FORMAT',
      ),
      submittedAt,
    );
  }
});

test('normalizeLead rejects an impossible timestamp even when called directly', () => {
  const lead = {
    ...readJson('examples/lead-cold.json'),
    submitted_at: '2026-02-30T12:00:00Z',
  };

  assert.throws(() => normalizeLead(lead), /validated lead input/);
});

test('input schema constraints are enforced by runtime validation', () => {
  const base = readJson('examples/lead-cold.json');
  const cases = [
    ['required', ((lead) => { delete lead.email; }), 'email', 'MISSING_REQUIRED'],
    ['type', (lead) => { lead.consent_to_contact = 'yes'; }, 'consent_to_contact', 'INVALID_TYPE'],
    ['negative budget', (lead) => { lead.budget_usd = -1; }, 'budget_usd', 'BELOW_MINIMUM'],
    ['negative volume', (lead) => { lead.monthly_leads = -1; }, 'monthly_leads', 'BELOW_MINIMUM'],
    ['decimal volume', (lead) => { lead.monthly_leads = 1.5; }, 'monthly_leads', 'INVALID_TYPE'],
    ['URI', (lead) => { lead.website = 'not a uri'; }, 'website', 'INVALID_FORMAT'],
    ['unknown property', (lead) => { lead.unexpected = true; }, 'unexpected', 'UNKNOWN_FIELD'],
  ];

  for (const [name, mutate, field, code] of cases) {
    const candidate = structuredClone(base);
    mutate(candidate);
    const result = validateLeadInput(candidate);

    assert.equal(result.validation_status, 'invalid', name);
    assert.ok(
      result.validation_errors.some((error) => error.field === field && error.code === code),
      name,
    );
  }
});

test('unexpected structures and accessor properties are rejected before schema evaluation', () => {
  for (const candidate of [null, [], new Date(), Object.defineProperty({}, 'email', { get() { return 'x@example.example'; } })]) {
    const result = validateLeadInput(candidate);
    assert.equal(result.validation_status, 'invalid');
  }
});

test('normalization requires a stable identity unless ingestion injects one explicitly', () => {
  const lead = readJson('examples/lead-cold.json');
  delete lead.external_lead_id;
  const validation = validateLeadInput(lead);

  assert.equal(validation.validation_status, 'valid');
  assert.throws(() => normalizeLead(validation.value), /external_lead_id/);

  const normalized = normalizeLead(validation.value, {
    externalLeadId: 'lead_ingestion_fixed_001',
  });
  assert.equal(normalized.external_lead_id, 'lead_ingestion_fixed_001');
});

test('normalization preserves an input identity over a conflicting injected value', () => {
  const lead = readJson('examples/lead-cold.json');
  const normalized = normalizeLead(lead, {
    externalLeadId: 'lead_conflicting_value',
  });

  assert.equal(normalized.external_lead_id, lead.external_lead_id);
});

test('normalized values satisfy the complete normalized schema at runtime', () => {
  const validation = validateLeadInput(readJson('examples/lead-hot.json'));
  const normalized = normalizeLead(validation.value);
  const result = validateNormalizedLead(normalized);

  assert.equal(result.validation_status, 'valid');
  assert.deepEqual(result.validation_errors, []);

  const invalid = validateNormalizedLead({ ...normalized, monthly_leads: 1.5 });
  assert.equal(invalid.validation_status, 'invalid');
  assert.ok(
    invalid.validation_errors.some(
      (error) => error.field === 'monthly_leads' && error.code === 'INVALID_TYPE',
    ),
  );
});
