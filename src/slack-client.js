const SLACK_ORIGIN = 'https://slack.com/api';
const SAFE_CHANNEL_ID = /^[CG][A-Z0-9]{8,31}$/;
const SAFE_TEAM_ID = /^T[A-Z0-9]{8,31}$/;
const SAFE_TS = /^[0-9]{10,16}\.[0-9]{6}$/;
const SAFE_INTERNAL_CODE = /^slack_[a-z0-9_]{1,56}$/;
const MAX_REQUEST_BYTES = 32768;
const MAX_RESPONSE_BYTES = 65536;
const MESSAGE_FIELDS = ['blocks', 'metadata', 'text', 'unfurl_links'];

const PROVIDER_ERRORS = Object.freeze({
  invalid_auth: ['slack_authentication_error', false], not_authed: ['slack_authentication_error', false],
  token_revoked: ['slack_authentication_error', false], token_expired: ['slack_authentication_error', false], account_inactive: ['slack_authentication_error', false],
  missing_scope: ['slack_permission_error', false], no_permission: ['slack_permission_error', false], not_in_channel: ['slack_permission_error', false], restricted_action: ['slack_permission_error', false],
  channel_not_found: ['slack_channel_error', false], is_archived: ['slack_channel_error', false],
  invalid_blocks: ['slack_invalid_payload', false], invalid_blocks_format: ['slack_invalid_payload', false], invalid_arguments: ['slack_invalid_payload', false], invalid_arg_name: ['slack_invalid_payload', false], no_text: ['slack_invalid_payload', false], msg_too_long: ['slack_invalid_payload', false],
  ratelimited: ['slack_rate_limit_error', true], rate_limited: ['slack_rate_limit_error', true],
});

class SlackClientError extends Error {
  constructor(internalErrorCode, { retryable = false } = {}) {
    super('Slack request failed');
    this.name = 'SlackClientError';
    this.internal_error_code = SAFE_INTERNAL_CODE.test(internalErrorCode) ? internalErrorCode : 'slack_provider_error';
    this.retryable = retryable === true;
  }
}

const failure = (code, retryable = false) => new SlackClientError(code, { retryable });

function isSafeDataTree(value, depth = 0) {
  if (depth > 10) return false;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.length <= 100 && value.every((item) => isSafeDataTree(item, depth + 1));
  if (typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype || Object.getOwnPropertySymbols(value).length !== 0) return false;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  return Object.keys(descriptors).length <= 100 && Object.values(descriptors).every(
    (descriptor) => descriptor.get === undefined && descriptor.set === undefined && isSafeDataTree(descriptor.value, depth + 1),
  );
}

async function boundedJson(response, ambiguousDelivery) {
  const declared = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) throw failure(ambiguousDelivery ? 'slack_delivery_unknown' : 'slack_invalid_response');
  const text = await response.text();
  if (Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BYTES || text === '') throw failure(ambiguousDelivery ? 'slack_delivery_unknown' : 'slack_invalid_response');
  try { return JSON.parse(text); } catch { throw failure(ambiguousDelivery ? 'slack_delivery_unknown' : 'slack_invalid_response'); }
}

function createSlackClient({ token, channelId, expectedTeamId, timeoutMs = 30000, writesAuthorized = false, fetchImpl = globalThis.fetch } = {}) {
  if (typeof token !== 'string' || !token.startsWith('xoxb-') || token.length > 4096 || /\s/.test(token) || !SAFE_CHANNEL_ID.test(channelId ?? '') || !SAFE_TEAM_ID.test(expectedTeamId ?? '') || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000 || typeof writesAuthorized !== 'boolean' || typeof fetchImpl !== 'function') {
    throw new TypeError('Slack client configuration is invalid');
  }

  async function call(method, body, { ambiguousDelivery = false } = {}) {
    const serialized = JSON.stringify(body ?? {});
    if (Buffer.byteLength(serialized, 'utf8') > MAX_REQUEST_BYTES) throw failure('slack_request_construction_error');
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs); timeout.unref?.();
    try {
      const response = await fetchImpl(`${SLACK_ORIGIN}/${method}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', 'Content-Type': 'application/json; charset=utf-8' }, body: serialized, redirect: 'error', signal: controller.signal });
      if (!response?.ok) {
        if (ambiguousDelivery && response.status >= 500) throw failure('slack_delivery_unknown');
        if (response.status === 401) throw failure('slack_authentication_error');
        if (response.status === 403) throw failure('slack_permission_error');
        if (response.status === 429) throw failure('slack_rate_limit_error', true);
        throw failure('slack_provider_error');
      }
      const payload = await boundedJson(response, ambiguousDelivery);
      if (payload?.ok !== true) {
        const mapped = PROVIDER_ERRORS[payload?.error];
        if (mapped) throw failure(mapped[0], mapped[1]);
        throw failure('slack_provider_error');
      }
      return payload;
    } catch (error) {
      if (error instanceof SlackClientError) throw error;
      throw failure(ambiguousDelivery ? 'slack_delivery_unknown' : 'slack_provider_error', false);
    } finally { clearTimeout(timeout); }
  }

  let verifiedTeamId = null;

  async function verifyWorkspace() {
    if (verifiedTeamId !== null) return { team_id: verifiedTeamId };
    const payload = await call('auth.test');
    if (!SAFE_TEAM_ID.test(payload.team_id ?? '')) throw failure('slack_invalid_response');
    if (payload.team_id !== expectedTeamId) throw failure('slack_workspace_mismatch');
    verifiedTeamId = payload.team_id;
    return { team_id: verifiedTeamId };
  }

  async function chatPostMessage(message) {
    if (writesAuthorized !== true) throw failure('slack_configuration_error');
    if (
      message === null || typeof message !== 'object' || Array.isArray(message) ||
      Object.getPrototypeOf(message) !== Object.prototype ||
      Object.getOwnPropertySymbols(message).length !== 0 ||
      Object.values(Object.getOwnPropertyDescriptors(message)).some((item) => item.get || item.set) ||
      Object.keys(message).sort().join('\0') !== [...MESSAGE_FIELDS].sort().join('\0') ||
      !isSafeDataTree(message)
    ) throw failure('slack_request_construction_error');
    let safeMessage;
    try { safeMessage = structuredClone(message); } catch { throw failure('slack_request_construction_error'); }
    const payload = await call('chat.postMessage', { ...safeMessage, channel: channelId }, { ambiguousDelivery: true });
    if (payload.channel !== channelId || !SAFE_TS.test(payload.ts ?? '')) throw failure('slack_delivery_unknown');
    return { external_reference: `slack:messages:${channelId}:${payload.ts}` };
  }

  return Object.freeze({ verifyWorkspace, chatPostMessage });
}

module.exports = { SlackClientError, createSlackClient };
