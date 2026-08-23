const assert = require('node:assert/strict');
const test = require('node:test');

const { SlackClientError, createSlackClient } = require('../src/slack-client');

const response = (status, body) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const message = () => ({
  text: 'Synthetic HOT alert',
  blocks: [],
  unfurl_links: false,
  metadata: {
    event_type: 'nexoflow_hot_lead_qualified',
    event_payload: { effect_key: `effect:v1:${'a'.repeat(64)}`, external_lead_id: 'lead_1' },
  },
});

function client(fetchImpl, writesAuthorized = true) {
  return createSlackClient({
    token: 'xoxb-sensitive-token',
    channelId: 'C12345678',
    expectedTeamId: 'T12345678',
    timeoutMs: 100,
    writesAuthorized,
    fetchImpl,
  });
}

test('verifies the exact Slack team using fixed auth.test origin', async () => {
  let call;
  let calls = 0;
  const slack = client(async (url, options) => {
    calls += 1;
    call = { url, options };
    return response(200, { ok: true, team_id: 'T12345678' });
  }, false);
  assert.deepEqual(await slack.verifyWorkspace(), { team_id: 'T12345678' });
  assert.equal(call.url, 'https://slack.com/api/auth.test');
  assert.equal(call.options.method, 'POST');
  assert.deepEqual(await slack.verifyWorkspace(), { team_id: 'T12345678' });
  assert.equal(calls, 1);
});

test('workspace mismatch and disabled writes fail before delivery', async () => {
  const mismatch = client(async () => response(200, { ok: true, team_id: 'T87654321' }), false);
  await assert.rejects(mismatch.verifyWorkspace(), (error) => error.internal_error_code === 'slack_workspace_mismatch');
  let calls = 0;
  const disabled = client(async () => { calls += 1; return response(200, {}); }, false);
  await assert.rejects(disabled.chatPostMessage(message()), (error) => error.internal_error_code === 'slack_configuration_error');
  assert.equal(calls, 0);
});

test('malformed auth output and unknown provider errors use closed classifications', async () => {
  const malformed = client(async () => response(200, { ok: true, team_id: 'unsafe' }), false);
  await assert.rejects(
    malformed.verifyWorkspace(),
    (error) => error.internal_error_code === 'slack_invalid_response',
  );
  const unknown = client(async () => response(200, { ok: false, error: 'arbitrary_secret_error' }));
  await assert.rejects(unknown.chatPostMessage(message()), (error) => {
    assert.equal(error.internal_error_code, 'slack_provider_error');
    assert.equal(JSON.stringify(error).includes('arbitrary_secret_error'), false);
    return true;
  });
});

test('posts one sanitized message and returns only a safe reference', async () => {
  let request;
  const slack = client(async (url, options) => {
    request = { url, body: JSON.parse(options.body) };
    return response(200, { ok: true, channel: 'C12345678', ts: '1234567890.123456', extra: 'secret' });
  });
  assert.deepEqual(await slack.chatPostMessage(message()), {
    external_reference: 'slack:messages:C12345678:1234567890.123456',
  });
  assert.equal(request.url, 'https://slack.com/api/chat.postMessage');
  assert.equal(request.body.channel, 'C12345678');
});

test('configured channel cannot be overridden by a hostile message', async () => {
  let calls = 0;
  const slack = client(async () => { calls += 1; return response(200, {}); });
  await assert.rejects(
    slack.chatPostMessage({ ...message(), channel: 'C87654321' }),
    (error) => error.internal_error_code === 'slack_request_construction_error',
  );
  assert.equal(calls, 0);
});

test('accessors and non-data values are rejected before fetch', async () => {
  let calls = 0;
  const slack = client(async () => { calls += 1; return response(200, {}); });
  const hostile = message();
  Object.defineProperty(hostile.metadata.event_payload, 'secret', {
    enumerable: true,
    get() { return 'xoxb-must-not-be-read'; },
  });
  await assert.rejects(
    slack.chatPostMessage(hostile),
    (error) => error.internal_error_code === 'slack_request_construction_error',
  );
  assert.equal(calls, 0);
});

test('maps closed Slack errors without preserving provider bodies or secrets', async () => {
  const cases = [
    [200, { ok: false, error: 'invalid_auth', secret: 'leak' }, 'slack_authentication_error', false],
    [200, { ok: false, error: 'missing_scope' }, 'slack_permission_error', false],
    [200, { ok: false, error: 'channel_not_found' }, 'slack_channel_error', false],
    [200, { ok: false, error: 'invalid_blocks' }, 'slack_invalid_payload', false],
    [429, { ok: false, error: 'ratelimited' }, 'slack_rate_limit_error', true],
    [500, { message: 'provider secret body' }, 'slack_delivery_unknown', false],
  ];
  for (const [status, body, code, retryable] of cases) {
    const slack = client(async () => response(status, body));
    await assert.rejects(slack.chatPostMessage(message()), (error) => {
      assert.equal(error instanceof SlackClientError, true);
      assert.equal(error.internal_error_code, code);
      assert.equal(error.retryable, retryable);
      const serialized = JSON.stringify(error);
      assert.equal(serialized.includes('leak'), false);
      assert.equal(serialized.includes('provider secret'), false);
      assert.equal(serialized.includes('xoxb-sensitive-token'), false);
      return true;
    });
  }
});

test('transport and malformed post-send responses are terminal ambiguous delivery', async () => {
  for (const fetchImpl of [
    async () => { throw new Error('network secret'); },
    async () => response(200, 'not-json'),
    async () => response(200, { ok: true, channel: 'bad', ts: 'bad' }),
  ]) {
    const slack = client(fetchImpl);
    await assert.rejects(slack.chatPostMessage(message()), (error) => {
      assert.equal(error.internal_error_code, 'slack_delivery_unknown');
      assert.equal(error.retryable, false);
      assert.equal(JSON.stringify(error).includes('secret'), false);
      return true;
    });
  }
});
