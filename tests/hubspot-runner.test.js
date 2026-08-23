const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const packageJson = require('../package.json');
const { HubSpotClientError } = require('../src/hubspot-client');
const {
  assertAuthenticatedHubSpotPortal,
  buildSafeHubSpotRunReport,
  main,
  safeRunnerErrorCode,
} = require('../scripts/hubspot-integration');

test('HubSpot integration command is opt-in and separate from npm test', () => {
  assert.equal(packageJson.scripts.test, 'node --test');
  assert.equal(
    packageJson.scripts['test:hubspot'],
    'node --env-file=.env scripts/hubspot-integration.js',
  );
  assert.doesNotMatch(packageJson.scripts.test, /hubspot/i);
});

test('HubSpot runner report contains only sanitized execution metadata', () => {
  const report = buildSafeHubSpotRunReport({
    qualification: {
      external_lead_id: 'lead_demo_warm_001',
      deterministic_score: 56,
      effective_ai_score: 0,
      total_score: 56,
      lead_category: 'warm',
      processing_status: 'completed',
      email: 'must-not-appear@example.example',
    },
    execution: {
      execution_status: 'succeeded',
      effects: [
        {
          effect_type: 'crm.lead.upsert',
          status: 'succeeded',
          execution_action: 'executed',
          external_reference: 'hubspot:contacts:123',
          payload: { email: 'must-not-appear@example.example' },
        },
      ],
    },
    diagnostics: [
      {
        provider_http_status: 400,
        provider_category: 'VALIDATION_ERROR',
        provider_error_code: 'INVALID_INTEGER',
        provider_property_name: 'nexoflow_total_score',
        provider_error_shape: 'standard_error',
        provider_error_code_status: 'allowlisted',
        provider_property_name_status: 'allowlisted',
        internal_error_code: 'hubspot_bad_request',
        retryable: false,
        message: 'SENSITIVE_TEST_TOKEN',
      },
    ],
  });

  assert.deepEqual(report, {
    provider: 'hubspot',
    fixture: 'examples/lead-warm.json',
    external_lead_id: 'lead_demo_warm_001',
    deterministic_score: 56,
    effective_ai_score: 0,
    total_score: 56,
    lead_category: 'warm',
    processing_status: 'completed',
    execution_status: 'succeeded',
    effects: [
      {
        effect_type: 'crm.lead.upsert',
        status: 'succeeded',
        execution_action: 'executed',
        external_reference: 'hubspot:contacts:123',
        internal_error_code: null,
        retryable: null,
      },
    ],
    hubspot_diagnostics: [
      {
        provider_http_status: 400,
        provider_category: 'VALIDATION_ERROR',
        provider_error_code: 'INVALID_INTEGER',
        provider_property_name: 'nexoflow_total_score',
        provider_error_shape: 'standard_error',
        provider_error_code_status: 'allowlisted',
        provider_property_name_status: 'allowlisted',
        internal_error_code: 'hubspot_bad_request',
        retryable: false,
      },
    ],
  });
  assert.doesNotMatch(
    JSON.stringify(report),
    /must-not-appear|email|payload|Authorization|PRIVATE_APP_TOKEN/i,
  );
});

test('HubSpot runner re-sanitizes and bounds untrusted diagnostic observations', () => {
  const report = buildSafeHubSpotRunReport({
    qualification: {
      external_lead_id: 'lead_demo_warm_001',
      deterministic_score: 56,
      effective_ai_score: 0,
      total_score: 56,
      lead_category: 'warm',
      processing_status: 'completed',
    },
    execution: { execution_status: 'failed_terminal', effects: [] },
    diagnostics: Array.from({ length: 20 }, () => ({
      provider_http_status: 400,
      provider_category: 'SENSITIVE_CATEGORY',
      provider_error_code: 'SENSITIVE_CODE',
      provider_property_name: 'invalid-property-name',
      internal_error_code: 'SENSITIVE\nBearer SHOULD_NOT_LEAK',
      retryable: 'true',
      message: 'synthetic@example.com https://sensitive.example',
    })),
  });

  assert.equal(report.hubspot_diagnostics.length, 8);
  assert.deepEqual(report.hubspot_diagnostics[0], {
    provider_http_status: 400,
    provider_category: null,
    provider_error_code: null,
    provider_property_name: null,
    provider_error_shape: null,
    provider_error_code_status: 'absent',
    provider_property_name_status: 'absent',
    internal_error_code: 'hubspot_http_error',
    retryable: false,
  });
  assert.doesNotMatch(
    JSON.stringify(report),
    /SENSITIVE|synthetic@example\.com|sensitive\.example|SHOULD_NOT_LEAK|message/i,
  );
});

test('HubSpot runner source is fixed to the warm synthetic fixture', () => {
  const source = fs.readFileSync(
    path.join(__dirname, '..', 'scripts', 'hubspot-integration.js'),
    'utf8',
  );
  assert.match(source, /examples['"], ['"]lead-warm\.json/);
  assert.doesNotMatch(source, /lead-hot\.json|lead-cold\.json/);
  assert.match(source, /contactEmailPolicy:\s*['"]omit['"]/);
});

test('HubSpot runner rejects arbitrary error codes from observable output', () => {
  assert.equal(
    safeRunnerErrorCode({ internal_error_code: 'hubspot_timeout' }),
    'hubspot_timeout',
  );
  assert.equal(
    safeRunnerErrorCode({
      internal_error_code: 'SENSITIVE_TOKEN\nAuthorization: Bearer secret',
    }),
    'hubspot_integration_failed',
  );
});

test('HubSpot portal preflight permits only the strictly matching portal', async () => {
  await assert.doesNotReject(() =>
    assertAuthenticatedHubSpotPortal(
      { getAccountDetails: async () => ({ portalId: 51910896 }) },
      51910896,
    ),
  );
  await assert.rejects(
    assertAuthenticatedHubSpotPortal(
      { getAccountDetails: async () => ({ portalId: 12345678 }) },
      51910896,
    ),
    (error) => error.internal_error_code === 'hubspot_portal_mismatch',
  );
});

test('matching HubSpot portal lets the runner advance beyond identity preflight', async () => {
  const calls = [];
  const afterPreflight = new Error('local_after_preflight_sentinel');
  await assert.rejects(
    main({
      env: {
        HUBSPOT_PRIVATE_APP_TOKEN: 'SENSITIVE_TEST_TOKEN',
        HUBSPOT_ALLOW_REAL_WRITES: 'true',
        HUBSPOT_EXPECTED_PORTAL_ID: '51910896',
        POSTGRES_TEST_URL:
          'postgresql://lead_qualification:local_dev_only@127.0.0.1:55432/lead_qualification_test',
      },
      dependencies: {
        createHubSpotClient: () => ({
          getAccountDetails: async () => {
            calls.push('account-info');
            return { portalId: 51910896 };
          },
        }),
        createPool: () => {
          calls.push('pool');
          throw afterPreflight;
        },
      },
    }),
    (error) => error === afterPreflight,
  );
  assert.deepEqual(calls, ['account-info', 'pool']);
});

test('HubSpot portal mismatch aborts before pool, adapters, executor, or writes', async () => {
  const calls = [];
  const env = {
    HUBSPOT_PRIVATE_APP_TOKEN: 'SENSITIVE_TEST_TOKEN',
    HUBSPOT_ALLOW_REAL_WRITES: 'true',
    HUBSPOT_EXPECTED_PORTAL_ID: '51910896',
    POSTGRES_TEST_URL:
      'postgresql://lead_qualification:local_dev_only@127.0.0.1:55432/lead_qualification_test',
  };

  await assert.rejects(
    main({
      env,
      dependencies: {
        createHubSpotClient: () => ({
          getAccountDetails: async () => {
            calls.push('account-info');
            return { portalId: 12345678 };
          },
        }),
        createPool: () => {
          calls.push('pool');
          throw new Error('pool must not be created');
        },
        createHubSpotCrmAdapter: () => {
          calls.push('adapter');
          throw new Error('adapter must not be created');
        },
        executeActionPlan: async () => {
          calls.push('executor');
          throw new Error('executor must not run');
        },
      },
    }),
    (error) => {
      assert.equal(error.internal_error_code, 'hubspot_portal_mismatch');
      assert.doesNotMatch(JSON.stringify(error), /SENSITIVE_TEST_TOKEN/);
      return true;
    },
  );

  assert.deepEqual(calls, ['account-info']);
});

test('HubSpot account preflight failures abort every downstream execution boundary', async () => {
  const failures = [
    new HubSpotClientError('hubspot_authentication_error', {
      provider_http_status: 401,
    }),
    new HubSpotClientError('hubspot_permission_error', {
      provider_http_status: 403,
    }),
    new HubSpotClientError('hubspot_invalid_json'),
    null,
    { portalId: '51910896' },
  ];
  for (const failure of failures) {
    const calls = [];
    await assert.rejects(
      main({
        env: {
          HUBSPOT_PRIVATE_APP_TOKEN: 'SENSITIVE_TEST_TOKEN',
          HUBSPOT_ALLOW_REAL_WRITES: 'true',
          HUBSPOT_EXPECTED_PORTAL_ID: '51910896',
          POSTGRES_TEST_URL:
            'postgresql://lead_qualification:local_dev_only@127.0.0.1:55432/lead_qualification_test',
        },
        dependencies: {
          createHubSpotClient: () => ({
            getAccountDetails: async () => {
              calls.push('account-info');
              if (failure instanceof Error) throw failure;
              return failure;
            },
          }),
          createPool: () => {
            calls.push('pool');
            throw new Error('pool must not be created');
          },
          createHubSpotCrmAdapter: () => {
            calls.push('adapter');
            throw new Error('adapter must not be created');
          },
          executeActionPlan: async () => {
            calls.push('executor');
            throw new Error('executor must not run');
          },
        },
      }),
      (error) => {
        assert.doesNotMatch(JSON.stringify(error), /SENSITIVE_TEST_TOKEN/);
        return true;
      },
    );
    assert.deepEqual(calls, ['account-info']);
  }
});
