const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { planCommercialActions } = require('../src/action-planner');
const { normalizeLead } = require('../src/lead-input');
const { qualifyLead } = require('../src/pipeline');
const { createSlackHotAlertAdapter } = require('../src/slack-alert-adapter');
const { SlackClientError } = require('../src/slack-client');

function fixture() {
  const lead = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'examples', 'lead-hot.json'), 'utf8'));
  const q = qualifyLead(lead, { purchase_intent: 10, problem_fit: 8, clarity: 4, urgency_evidence: 3, confidence: 0.9, rationale: 'Synthetic.' });
  const effect = planCommercialActions(normalizeLead(lead), q).effects.at(-1);
  const context = { dependency_results: [
    { effect_type: 'crm.lead.upsert', external_reference: 'hubspot:contacts:101' },
    { effect_type: 'crm.opportunity.upsert', external_reference: 'hubspot:deals:202' },
    { effect_type: 'crm.follow_up.upsert', external_reference: 'hubspot:tasks:303' },
  ] };
  return { effect, context };
}

test('validates, verifies workspace, posts once, and returns neutral success', async () => {
  const calls = [];
  const adapter = createSlackHotAlertAdapter({ client: {
    async verifyWorkspace() { calls.push('verify'); return { team_id: 'T12345678' }; },
    async chatPostMessage(message) { calls.push(['post', message]); return { external_reference: 'slack:messages:C12345678:1234567890.123456' }; },
  } });
  const { effect, context } = fixture();
  assert.deepEqual(await adapter.execute(effect, context), {
    status: 'succeeded',
    external_reference: 'slack:messages:C12345678:1234567890.123456',
  });
  assert.equal(calls[0], 'verify');
  assert.equal(calls[1][0], 'post');
});

test('invalid effect or dependencies fail before any client call', async () => {
  let calls = 0;
  const adapter = createSlackHotAlertAdapter({ client: {
    async verifyWorkspace() { calls += 1; },
    async chatPostMessage() { calls += 1; },
  } });
  const { effect, context } = fixture();
  effect.operation = 'upsert';
  assert.deepEqual(await adapter.execute(effect, context), {
    status: 'failed', retryable: false, internal_error_code: 'slack_request_construction_error',
  });
  assert.equal(calls, 0);
});

test('maps sanitized client errors and rejects hostile success references', async () => {
  const { effect, context } = fixture();
  const failure = createSlackHotAlertAdapter({ client: {
    async verifyWorkspace() { throw new SlackClientError('slack_permission_error'); },
    async chatPostMessage() { throw new Error('must not call'); },
  } });
  assert.deepEqual(await failure.execute(effect, context), {
    status: 'failed', retryable: false, internal_error_code: 'slack_permission_error',
  });

  const hostile = createSlackHotAlertAdapter({ client: {
    async verifyWorkspace() {},
    async chatPostMessage() { return { external_reference: 'https://secret.example/token' }; },
  } });
  assert.deepEqual(await hostile.execute(effect, context), {
    status: 'failed', retryable: false, internal_error_code: 'slack_invalid_response',
  });
});
