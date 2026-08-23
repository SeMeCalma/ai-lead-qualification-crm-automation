const assert = require('node:assert/strict');
const test = require('node:test');

const {
  assertSyntheticHubSpotLead,
  readHubSpotConfiguration,
} = require('../src/hubspot-config');

test('HubSpot real-write configuration is explicit and sanitized', () => {
  const config = readHubSpotConfiguration({
    HUBSPOT_PRIVATE_APP_TOKEN: 'SENSITIVE_TEST_TOKEN',
    HUBSPOT_ALLOW_REAL_WRITES: 'true',
    HUBSPOT_EXPECTED_PORTAL_ID: '51910896',
    HUBSPOT_TIMEOUT_MS: '15000',
    HUBSPOT_DEAL_PIPELINE: 'default',
    HUBSPOT_DEAL_STAGE: 'appointmentscheduled',
  });

  assert.equal(config.token, 'SENSITIVE_TEST_TOKEN');
  assert.equal(config.timeoutMs, 15000);
  assert.equal(config.expectedPortalId, 51910896);
  assert.equal(config.dealPipelineId, 'default');
  assert.equal(config.dealStageId, 'appointmentscheduled');
  assert.doesNotMatch(JSON.stringify(config), /SENSITIVE|TOKEN/);
  assert.doesNotMatch(JSON.stringify(config.safe_summary), /SENSITIVE|TOKEN/);
  assert.deepEqual(config.safe_summary, {
    real_writes_authorized: true,
    timeout_ms: 15000,
    deal_configuration_available: true,
    expected_portal_id: 51910896,
  });
});

test('HubSpot runner fails closed without token or explicit write authorization', () => {
  for (const env of [
    {},
    {
      HUBSPOT_PRIVATE_APP_TOKEN: 'NO_ESPECIFICADO',
      HUBSPOT_ALLOW_REAL_WRITES: 'true',
    },
    {
      HUBSPOT_PRIVATE_APP_TOKEN: 'SENSITIVE_TEST_TOKEN',
      HUBSPOT_ALLOW_REAL_WRITES: 'false',
      HUBSPOT_EXPECTED_PORTAL_ID: '51910896',
    },
  ]) {
    assert.throws(() => readHubSpotConfiguration(env), /HubSpot configuration/);
  }
});

test('HubSpot timeout and deal configuration are bounded and paired', () => {
  const base = {
    HUBSPOT_PRIVATE_APP_TOKEN: 'SENSITIVE_TEST_TOKEN',
    HUBSPOT_ALLOW_REAL_WRITES: 'true',
    HUBSPOT_EXPECTED_PORTAL_ID: '51910896',
  };
  for (const timeout of ['0', '1.5', '120001', 'not-a-number']) {
    assert.throws(
      () => readHubSpotConfiguration({ ...base, HUBSPOT_TIMEOUT_MS: timeout }),
      /HubSpot configuration/,
    );
  }
  assert.throws(
    () =>
      readHubSpotConfiguration({
        ...base,
        HUBSPOT_DEAL_PIPELINE: 'default',
        HUBSPOT_DEAL_STAGE: 'NO_ESPECIFICADO',
      }),
    /HubSpot configuration/,
  );

  for (const env of [
    base,
    { ...base, HUBSPOT_DEAL_PIPELINE: 'default' },
    { ...base, HUBSPOT_DEAL_STAGE: 'qualifiedtobuy' },
    {
      ...base,
      HUBSPOT_DEAL_PIPELINE: 'NO_ESPECIFICADO',
      HUBSPOT_DEAL_STAGE: 'NO_ESPECIFICADO',
    },
  ]) {
    assert.throws(
      () => readHubSpotConfiguration(env, { requireDealConfiguration: true }),
      /HubSpot configuration/,
    );
  }

  const hot = readHubSpotConfiguration(
    {
      ...base,
      HUBSPOT_DEAL_PIPELINE: 'default',
      HUBSPOT_DEAL_STAGE: 'qualifiedtobuy',
    },
    { requireDealConfiguration: true },
  );
  assert.equal(hot.dealPipelineId, 'default');
  assert.equal(hot.dealStageId, 'qualifiedtobuy');

  for (const [pipeline, stage] of [
    ['default/unsafe', 'qualifiedtobuy'],
    ['default', 'qualified to buy'],
    ['default', '../qualifiedtobuy'],
  ]) {
    assert.throws(
      () =>
        readHubSpotConfiguration(
          {
            ...base,
            HUBSPOT_DEAL_PIPELINE: pipeline,
            HUBSPOT_DEAL_STAGE: stage,
          },
          { requireDealConfiguration: true },
        ),
      /HubSpot configuration/,
    );
  }
});

test('HubSpot expected portal ID is mandatory and canonical', () => {
  const base = {
    HUBSPOT_PRIVATE_APP_TOKEN: 'SENSITIVE_TEST_TOKEN',
    HUBSPOT_ALLOW_REAL_WRITES: 'true',
  };
  for (const expectedPortalId of [
    undefined,
    '',
    'NO_ESPECIFICADO',
    '0',
    '-1',
    '051910896',
    '51910896.0',
    '51910896 ',
    'not-a-portal',
    '9007199254740992',
  ]) {
    assert.throws(
      () =>
        readHubSpotConfiguration({
          ...base,
          HUBSPOT_EXPECTED_PORTAL_ID: expectedPortalId,
        }),
      /HubSpot configuration/,
    );
  }
});

test('real HubSpot runner accepts only reserved .example lead destinations', () => {
  assert.doesNotThrow(() =>
    assertSyntheticHubSpotLead({
      email: 'lead@synthetic.example',
      website: 'https://synthetic.example/path',
    }),
  );
  for (const lead of [
    { email: 'lead@example.com', website: 'https://synthetic.example' },
    { email: 'lead@synthetic.example', website: 'https://example.com' },
    { email: 'lead@synthetic.example', website: 'not-a-url' },
  ]) {
    assert.throws(() => assertSyntheticHubSpotLead(lead), /synthetic .example/);
  }
});
