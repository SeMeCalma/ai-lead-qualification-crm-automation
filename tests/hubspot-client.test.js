const assert = require('node:assert/strict');
const test = require('node:test');

const {
  HubSpotClientError,
  createHubSpotClient,
  sanitizeHubSpotErrorPayload,
} = require('../src/hubspot-client');

const jsonResponse = (value, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });

test('HubSpot client uses the fixed official origin and safe fetch settings', async () => {
  const requests = [];
  const client = createHubSpotClient({
    token: 'SENSITIVE_TEST_TOKEN',
    timeoutMs: 1234,
    fetchImpl: async (url, init) => {
      requests.push({ url, init });
      return jsonResponse({ results: [] });
    },
  });

  await client.listProperties('contacts');

  assert.equal(
    requests[0].url,
    'https://api.hubapi.com/crm/properties/2026-03/contacts',
  );
  assert.equal(requests[0].init.redirect, 'error');
  assert.equal(requests[0].init.method, 'GET');
  assert.equal(requests[0].init.headers.Authorization, 'Bearer SENSITIVE_TEST_TOKEN');
  assert.ok(requests[0].init.signal instanceof AbortSignal);
  assert.equal('baseUrl' in client, false);
});

test('HubSpot client reads and minimizes authenticated account details', async () => {
  const requests = [];
  const client = createHubSpotClient({
    token: 'SENSITIVE_TEST_TOKEN',
    fetchImpl: async (url, init) => {
      requests.push({ url, init });
      return jsonResponse({ portalId: 51910896, ignored: 'provider-data' });
    },
  });

  assert.deepEqual(await client.getAccountDetails(), { portalId: 51910896 });
  assert.equal(
    requests[0].url,
    'https://api.hubapi.com/account-info/2026-03/details',
  );
  assert.equal(requests[0].init.method, 'GET');
});

test('HubSpot client reads only safe Deal pipeline and stage identity', async () => {
  const requests = [];
  const client = createHubSpotClient({
    token: 'SENSITIVE_TEST_TOKEN',
    fetchImpl: async (url, init) => {
      requests.push({ url, init });
      return jsonResponse({
        results: [
          {
            id: 'default',
            label: 'Sales Pipeline',
            archived: false,
            stages: [
              {
                id: 'qualifiedtobuy',
                label: 'Qualified To Buy',
                archived: false,
                providerMetadata: 'must-not-escape',
              },
            ],
            providerMetadata: 'must-not-escape',
          },
        ],
      });
    },
  });

  assert.deepEqual(await client.listDealPipelines(), [
    {
      id: 'default',
      archived: false,
      stages: [{ id: 'qualifiedtobuy', archived: false }],
    },
  ]);
  assert.equal(
    requests[0].url,
    'https://api.hubapi.com/crm/v3/pipelines/deals',
  );
  assert.equal(requests[0].init.method, 'GET');
  assert.doesNotMatch(
    JSON.stringify(await client.listDealPipelines()),
    /label|providerMetadata|SENSITIVE_TEST_TOKEN/,
  );
});

test('HubSpot Deal pipeline discovery fails closed on malformed output', async () => {
  for (const body of [
    {},
    { results: null },
    { results: [{ id: '../unsafe', archived: false, stages: [] }] },
    { results: [{ id: 'default', archived: false, stages: null }] },
    {
      results: [
        {
          id: 'default',
          archived: false,
          stages: [{ id: 'qualified/to/buy', archived: false }],
        },
      ],
    },
  ]) {
    const client = createHubSpotClient({
      token: 'SENSITIVE_TEST_TOKEN',
      fetchImpl: async () => jsonResponse(body),
    });
    await assert.rejects(
      client.listDealPipelines(),
      (error) => error.internal_error_code === 'hubspot_invalid_response',
    );
  }
});

test('HubSpot account details fail closed on malformed provider output', async () => {
  const cases = [
    [{}, 'hubspot_invalid_account_details'],
    [{ portalId: null }, 'hubspot_invalid_account_details'],
    [{ portalId: '51910896' }, 'hubspot_invalid_account_details'],
    [{ portalId: 0 }, 'hubspot_invalid_account_details'],
    [{ portalId: -1 }, 'hubspot_invalid_account_details'],
    [{ portalId: 1.5 }, 'hubspot_invalid_account_details'],
    [{ portalId: Number.MAX_SAFE_INTEGER + 1 }, 'hubspot_invalid_account_details'],
  ];
  for (const [body, expectedCode] of cases) {
    const client = createHubSpotClient({
      token: 'SENSITIVE_TEST_TOKEN',
      fetchImpl: async () => jsonResponse(body),
    });
    await assert.rejects(
      client.getAccountDetails(),
      (error) =>
        error.internal_error_code === expectedCode &&
        !JSON.stringify(error).includes('SENSITIVE_TEST_TOKEN'),
    );
  }
});

test('HubSpot account details sanitize 401, 403, and invalid JSON', async () => {
  const cases = [
    [new Response('SENSITIVE_AUTH_BODY', { status: 401 }), 'hubspot_authentication_error'],
    [new Response('SENSITIVE_PERMISSION_BODY', { status: 403 }), 'hubspot_permission_error'],
    [new Response('{', { status: 200 }), 'hubspot_invalid_json'],
  ];
  for (const [response, expectedCode] of cases) {
    const client = createHubSpotClient({
      token: 'SENSITIVE_TEST_TOKEN',
      fetchImpl: async () => response,
    });
    await assert.rejects(client.getAccountDetails(), (error) => {
      assert.equal(error.internal_error_code, expectedCode);
      assert.doesNotMatch(JSON.stringify(error), /SENSITIVE|TOKEN|BODY/);
      return true;
    });
  }
});

test('HubSpot client reads by encoded unique property and treats 404 as absent', async () => {
  const urls = [];
  const responses = [
    new Response('', { status: 404 }),
    jsonResponse({ id: '123', properties: { firstname: 'Synthetic' } }),
  ];
  const client = createHubSpotClient({
    token: 'test-token',
    fetchImpl: async (url) => {
      urls.push(url);
      return responses.shift();
    },
  });

  assert.equal(
    await client.readByUniqueProperty(
      'contacts',
      'nexoflow_external_lead_id',
      'lead/id example',
      ['firstname'],
    ),
    null,
  );
  const record = await client.readByUniqueProperty(
    'contacts',
    'nexoflow_external_lead_id',
    'lead/id example',
    ['firstname'],
  );
  assert.equal(record.id, '123');
  assert.match(urls[0], /lead%2Fid%20example/);
  assert.match(urls[0], /idProperty=nexoflow_external_lead_id/);
});

test('HubSpot client normalizes batch upsert identity for every supported object type', async () => {
  const cases = [
    {
      objectType: 'contacts',
      identityProperty: 'nexoflow_external_lead_id',
      identityValue: 'lead_synthetic_001',
      properties: {
        nexoflow_external_lead_id: 'lead_synthetic_001',
        firstname: 'Synthetic',
      },
    },
    {
      objectType: 'deals',
      identityProperty: 'nexoflow_effect_key',
      identityValue: 'effect:v1:deal:synthetic',
      properties: {
        nexoflow_effect_key: 'effect:v1:deal:synthetic',
        dealname: 'Synthetic deal',
      },
    },
    {
      objectType: 'tasks',
      identityProperty: 'nexoflow_effect_key',
      identityValue: 'effect:v1:task:synthetic',
      properties: {
        nexoflow_effect_key: 'effect:v1:task:synthetic',
        hs_task_subject: 'Synthetic task',
      },
    },
  ];

  for (const item of cases) {
    const calls = [];
    const originalProperties = structuredClone(item.properties);
    const client = createHubSpotClient({
      token: 'test-token',
      fetchImpl: async (url, init) => {
        calls.push({ url, init });
        return jsonResponse({ results: [{ id: '456', properties: {} }], status: 'COMPLETE' });
      },
    });

    const record = await client.batchUpsert(
      item.objectType,
      item.identityProperty,
      item.identityValue,
      item.properties,
    );
    const input = JSON.parse(calls[0].init.body).inputs[0];

    assert.equal(record.id, '456');
    assert.match(calls[0].url, new RegExp(`/${item.objectType}/batch/upsert$`));
    assert.equal(input.id, item.identityValue);
    assert.equal(input.idProperty, item.identityProperty);
    assert.equal(Object.hasOwn(input.properties, item.identityProperty), false);
    assert.deepEqual(
      input.properties,
      Object.fromEntries(
        Object.entries(item.properties).filter(([name]) => name !== item.identityProperty),
      ),
    );
    assert.deepEqual(item.properties, originalProperties);
  }
});

test('HubSpot client accepts batch upsert properties without a duplicate identity field', async () => {
  const calls = [];
  const properties = { firstname: 'Synthetic' };
  const client = createHubSpotClient({
    token: 'test-token',
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return jsonResponse({ results: [{ id: '456', properties: {} }], status: 'COMPLETE' });
    },
  });

  await client.batchUpsert(
    'contacts',
    'nexoflow_external_lead_id',
    'lead_synthetic_001',
    properties,
  );

  const input = JSON.parse(calls[0].init.body).inputs[0];
  assert.deepEqual(input.properties, properties);
  assert.equal(input.id, 'lead_synthetic_001');
  assert.equal(input.idProperty, 'nexoflow_external_lead_id');
});

test('HubSpot client rejects conflicting batch upsert identity before fetch with sanitized diagnostics', async () => {
  let fetchCalls = 0;
  const client = createHubSpotClient({
    token: 'SENSITIVE_TEST_TOKEN',
    fetchImpl: async () => {
      fetchCalls += 1;
      return jsonResponse({ results: [] });
    },
  });

  await assert.rejects(
    client.batchUpsert(
      'contacts',
      'nexoflow_external_lead_id',
      'lead_expected_sensitive',
      {
        nexoflow_external_lead_id: 'lead_conflicting_sensitive',
        firstname: 'SENSITIVE_CRM_VALUE',
      },
    ),
    (error) => {
      assert.ok(error instanceof HubSpotClientError);
      assert.equal(error.internal_error_code, 'hubspot_identity_mismatch');
      assert.equal(error.provider_http_status, null);
      assert.equal(error.retryable, false);
      assert.doesNotMatch(
        JSON.stringify(error),
        /SENSITIVE|lead_expected|lead_conflicting|firstname|Authorization/i,
      );
      return true;
    },
  );
  assert.equal(fetchCalls, 0);
});

test('HubSpot client parses batch upsert and permits empty association success', async () => {
  const calls = [];
  const responses = [
    jsonResponse({ results: [{ id: '456', properties: {} }], status: 'COMPLETE' }),
    new Response('', { status: 200 }),
  ];
  const client = createHubSpotClient({
    token: 'test-token',
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return responses.shift();
    },
  });

  const record = await client.batchUpsert(
    'deals',
    'nexoflow_effect_key',
    'effect:v1:abc',
    { nexoflow_effect_key: 'effect:v1:abc' },
  );
  await client.associateDefault('deals', '456', 'contacts', '123');

  assert.equal(record.id, '456');
  assert.match(calls[0].url, /\/deals\/batch\/upsert$/);
  const upsertInput = JSON.parse(calls[0].init.body).inputs[0];
  assert.equal(upsertInput.id, 'effect:v1:abc');
  assert.equal(upsertInput.idProperty, 'nexoflow_effect_key');
  assert.deepEqual(upsertInput.properties, {});
  assert.match(calls[1].url, /\/deals\/456\/associations\/default\/contacts\/123$/);
  assert.equal(calls[1].init.method, 'PUT');
});

test('HubSpot client maps HTTP failures without exposing response or token', async () => {
  const cases = [
    [400, 'hubspot_bad_request', false],
    [401, 'hubspot_authentication_error', false],
    [403, 'hubspot_permission_error', false],
    [404, 'hubspot_not_found', false],
    [409, 'hubspot_conflict', true],
    [429, 'hubspot_rate_limit_error', true],
    [500, 'hubspot_server_error', true],
  ];

  for (const [status, code, retryable] of cases) {
    const client = createHubSpotClient({
      token: 'SENSITIVE_TEST_TOKEN',
      fetchImpl: async () =>
        new Response('SENSITIVE_RESPONSE_BODY', { status }),
    });
    await assert.rejects(
      client.listProperties('contacts'),
      (error) => {
        assert.ok(error instanceof HubSpotClientError);
        assert.equal(error.internal_error_code, code);
        assert.equal(error.provider_http_status, status);
        assert.equal(error.provider_category, null);
        assert.equal(error.provider_error_code, null);
        assert.equal(error.provider_property_name, null);
        assert.equal(error.retryable, retryable);
        assert.doesNotMatch(JSON.stringify(error), /SENSITIVE|TOKEN|BODY/);
        return true;
      },
    );
  }
});

test('HubSpot client extracts only allowlisted validation diagnostics for known request properties', async () => {
  const responseBody = {
    status: 'error',
    category: 'VALIDATION_ERROR',
    message:
      'synthetic@example.com https://sensitive.example Bearer SHOULD_NOT_LEAK SENSITIVE_TEST_TOKEN',
    correlationId: 'SENSITIVE_TEST_TOKEN',
    errors: [
      {
        code: 'INVALID_INTEGER',
        message: 'SENSITIVE_TEST_TOKEN',
        context: {
          propertyName: ['nexoflow_total_score'],
          propertyValue: ['synthetic@example.com'],
          Authorization: ['Bearer SHOULD_NOT_LEAK'],
        },
      },
    ],
  };
  const client = createHubSpotClient({
    token: 'SENSITIVE_TEST_TOKEN',
    fetchImpl: async () => jsonResponse(responseBody, 400),
  });

  await assert.rejects(
    client.batchUpsert(
      'contacts',
      'nexoflow_external_lead_id',
      'lead_demo_warm_001',
      { nexoflow_total_score: 'not-a-number' },
    ),
    (error) => {
      assert.deepEqual(
        {
          provider_http_status: error.provider_http_status,
          provider_category: error.provider_category,
          provider_error_code: error.provider_error_code,
          provider_property_name: error.provider_property_name,
          provider_error_shape: error.provider_error_shape,
          provider_error_code_status: error.provider_error_code_status,
          provider_property_name_status: error.provider_property_name_status,
          internal_error_code: error.internal_error_code,
          retryable: error.retryable,
        },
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
      );
      assert.doesNotMatch(
        JSON.stringify(error),
        /SENSITIVE_TEST_TOKEN|synthetic@example\.com|sensitive\.example|SHOULD_NOT_LEAK|message|context|correlation/i,
      );
      return true;
    },
  );
});

test('HubSpot error sanitizer rejects unknown metadata and properties outside the operation', () => {
  const payload = {
    category: 'SENSITIVE_UNKNOWN_CATEGORY',
    errors: [
      {
        code: 'SENSITIVE_UNKNOWN_CODE',
        context: { propertyName: ['nexoflow_total_score'] },
      },
      {
        code: 'PROPERTY_DOESNT_EXIST',
        context: { propertyName: ['email'] },
      },
    ],
  };
  const before = structuredClone(payload);

  assert.deepEqual(
    sanitizeHubSpotErrorPayload(payload, new Set(['firstname'])),
    {
      provider_category: null,
      provider_error_code: 'PROPERTY_DOESNT_EXIST',
      provider_property_name: null,
      provider_error_shape: 'standard_error',
      provider_error_code_status: 'allowlisted',
      provider_property_name_status: 'rejected',
    },
  );
  assert.deepEqual(payload, before);
});

test('HubSpot error sanitizer handles malformed shapes, invalid names, depth, and multiple errors deterministically', () => {
  const nested = {};
  let cursor = nested;
  for (let index = 0; index < 1000; index += 1) {
    cursor.next = {};
    cursor = cursor.next;
  }
  const scenarios = [
    null,
    [],
    'SENSITIVE_TEST_TOKEN',
    nested,
    { errors: 'SENSITIVE_TEST_TOKEN' },
    {
      category: 'VALIDATION_ERROR',
      errors: [
        {
          code: 'INVALID_INTEGER',
          context: { propertyName: ['__proto__'] },
        },
        {
          code: 'PROPERTY_DOESNT_EXIST',
          context: { propertyName: ['firstname'] },
        },
      ],
    },
  ];

  for (const payload of scenarios.slice(0, -1)) {
    assert.doesNotThrow(() => sanitizeHubSpotErrorPayload(payload));
  }
  assert.deepEqual(sanitizeHubSpotErrorPayload(scenarios.at(-1)), {
    provider_category: 'VALIDATION_ERROR',
    provider_error_code: 'INVALID_INTEGER',
    provider_property_name: null,
    provider_error_shape: 'standard_error',
    provider_error_code_status: 'allowlisted',
    provider_property_name_status: 'rejected',
  });

  const ninthKnownError = {
    errors: [
      ...Array.from({ length: 8 }, () => ({ code: 'UNKNOWN' })),
      {
        code: 'INVALID_INTEGER',
        context: { propertyName: ['firstname'] },
      },
    ],
  };
  assert.deepEqual(sanitizeHubSpotErrorPayload(ninthKnownError), {
    provider_category: null,
    provider_error_code: null,
    provider_property_name: null,
    provider_error_shape: 'standard_error',
    provider_error_code_status: 'unrecognized',
    provider_property_name_status: 'absent',
  });

  const hostileProxy = new Proxy({}, {
    get() {
      throw new Error('SENSITIVE_TEST_TOKEN');
    },
  });
  assert.deepEqual(sanitizeHubSpotErrorPayload(hostileProxy), {
    provider_category: null,
    provider_error_code: null,
    provider_property_name: null,
    provider_error_shape: null,
    provider_error_code_status: 'absent',
    provider_property_name_status: 'absent',
  });
});

test('HubSpot sanitizer supports the endpoint-documented nested batch error envelope', () => {
  const payload = {
    status: 'CANCELED',
    message: 'SENSITIVE_TEST_TOKEN synthetic@example.com',
    errors: [
      {
        category: 'VALIDATION_ERROR',
        message: 'https://sensitive.example',
        errors: [
          {
            code: 'PROPERTY_DOESNT_EXIST',
            message: 'Bearer SHOULD_NOT_LEAK',
            context: {
              propertyName: ['nexoflow_total_score'],
              propertyValue: ['synthetic@example.com'],
            },
          },
        ],
      },
    ],
  };

  const diagnostic = sanitizeHubSpotErrorPayload(
    payload,
    new Set(['nexoflow_total_score']),
  );

  assert.deepEqual(diagnostic, {
    provider_category: 'VALIDATION_ERROR',
    provider_error_code: 'PROPERTY_DOESNT_EXIST',
    provider_property_name: 'nexoflow_total_score',
    provider_error_shape: 'nested_batch_error',
    provider_error_code_status: 'allowlisted',
    provider_property_name_status: 'allowlisted',
  });
  assert.doesNotMatch(
    JSON.stringify(diagnostic),
    /SENSITIVE|synthetic@example\.com|sensitive\.example|SHOULD_NOT_LEAK|message|propertyValue/i,
  );
});

test('HubSpot sanitizer classifies category-only and unknown-code errors without exposing arbitrary strings', () => {
  assert.deepEqual(
    sanitizeHubSpotErrorPayload({
      category: 'VALIDATION_ERROR',
      message: 'SENSITIVE_TEST_TOKEN synthetic@example.com',
      correlationId: 'SENSITIVE_TEST_TOKEN',
      links: { source: 'https://sensitive.example' },
    }),
    {
      provider_category: 'VALIDATION_ERROR',
      provider_error_code: null,
      provider_property_name: null,
      provider_error_shape: 'category_only',
      provider_error_code_status: 'absent',
      provider_property_name_status: 'absent',
    },
  );

  assert.deepEqual(
    sanitizeHubSpotErrorPayload(
      {
        category: 'VALIDATION_ERROR',
        errors: [
          {
            code: 'SENSITIVE_ARBITRARY_CODE',
            context: {
              propertyName: ['nexoflow_total_score'],
              propertyValue: ['synthetic@example.com'],
            },
          },
        ],
      },
      new Set(['nexoflow_total_score']),
    ),
    {
      provider_category: 'VALIDATION_ERROR',
      provider_error_code: null,
      provider_property_name: 'nexoflow_total_score',
      provider_error_shape: 'standard_error',
      provider_error_code_status: 'unrecognized',
      provider_property_name_status: 'allowlisted',
    },
  );
});

test('HubSpot error diagnostics fail closed for empty, invalid, and oversized bodies without changing HTTP classification', async () => {
  const bodies = [
    '',
    '{',
    'x'.repeat(16385),
    JSON.stringify({
      category: 'VALIDATION_ERROR',
      errors: [{ code: 'INVALID_INTEGER' }],
    }).padEnd(16385, ' '),
  ];

  for (const body of bodies) {
    const client = createHubSpotClient({
      token: 'SENSITIVE_TEST_TOKEN',
      fetchImpl: async () => new Response(body, { status: 400 }),
    });
    await assert.rejects(client.listProperties('contacts'), (error) => {
      assert.equal(error.internal_error_code, 'hubspot_bad_request');
      assert.equal(error.provider_http_status, 400);
      assert.equal(error.provider_category, null);
      assert.equal(error.provider_error_code, null);
      assert.equal(error.provider_property_name, null);
      assert.equal(error.provider_error_shape, null);
      assert.equal(error.provider_error_code_status, 'absent');
      assert.equal(error.provider_property_name_status, 'absent');
      return true;
    });
  }

  const unreadableClient = createHubSpotClient({
    token: 'SENSITIVE_TEST_TOKEN',
    fetchImpl: async () => ({
      ok: false,
      status: 400,
      headers: new Headers(),
      body: {
        getReader() {
          throw new Error('SENSITIVE_TEST_TOKEN');
        },
      },
    }),
  });
  await assert.rejects(unreadableClient.listProperties('contacts'), (error) => {
    assert.equal(error.internal_error_code, 'hubspot_bad_request');
    assert.equal(error.provider_http_status, 400);
    assert.doesNotMatch(JSON.stringify(error), /SENSITIVE_TEST_TOKEN/);
    return true;
  });
});

test('HubSpot client sanitizes timeout, connection, empty, invalid JSON, and oversized output', async () => {
  const timeoutClient = createHubSpotClient({
    token: 'test-token',
    timeoutMs: 5,
    fetchImpl: async (_url, { signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () =>
          reject(Object.assign(new Error('SENSITIVE_TIMEOUT'), { name: 'AbortError' })),
        );
      }),
  });
  await assert.rejects(
    timeoutClient.listProperties('contacts'),
    (error) => error.internal_error_code === 'hubspot_timeout' && error.retryable,
  );

  const slowBodyClient = createHubSpotClient({
    token: 'test-token',
    timeoutMs: 5,
    fetchImpl: async (_url, { signal }) => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      text: async () =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () =>
            reject(new Error('SENSITIVE_SLOW_BODY')),
          );
        }),
    }),
  });
  await assert.rejects(
    slowBodyClient.listProperties('contacts'),
    (error) => error.internal_error_code === 'hubspot_timeout' && error.retryable,
  );

  const scenarios = [
    [async () => { throw new Error('SENSITIVE_CONNECTION'); }, 'hubspot_transport_error'],
    [async () => new Response('', { status: 200 }), 'hubspot_empty_response'],
    [async () => new Response('{', { status: 200 }), 'hubspot_invalid_json'],
    [async () => new Response('x'.repeat(1048577), { status: 200 }), 'hubspot_response_too_large'],
  ];
  for (const [fetchImpl, code] of scenarios) {
    const client = createHubSpotClient({ token: 'test-token', fetchImpl });
    await assert.rejects(
      client.listProperties('contacts'),
      (error) => {
        assert.equal(error.internal_error_code, code);
        assert.doesNotMatch(JSON.stringify(error), /SENSITIVE/);
        return true;
      },
    );
  }
});

test('HubSpot client rejects unsupported objects and oversized requests before fetch', async () => {
  let called = false;
  const client = createHubSpotClient({
    token: 'test-token',
    fetchImpl: async () => {
      called = true;
      return jsonResponse({});
    },
  });

  await assert.rejects(
    client.listProperties('companies'),
    (error) => error.internal_error_code === 'hubspot_request_construction_error',
  );
  await assert.rejects(
    client.batchUpsert('contacts', 'nexoflow_external_lead_id', 'lead', {
      huge: 'x'.repeat(40000),
    }),
    (error) => error.internal_error_code === 'hubspot_request_too_large',
  );
  assert.equal(called, false);
});
