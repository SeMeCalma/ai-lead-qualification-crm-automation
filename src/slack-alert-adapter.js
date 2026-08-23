const { buildSlackHotAlertMessage } = require('./slack-message');
const { createSlackClient, SlackClientError } = require('./slack-client');

const SAFE_REFERENCE = /^slack:messages:[CG][A-Z0-9]{8,31}:[0-9]{10,16}\.[0-9]{6}$/;

function createSlackHotAlertAdapter(options = {}) {
  const client = options.client ?? createSlackClient(options);
  if (typeof client?.verifyWorkspace !== 'function' || typeof client?.chatPostMessage !== 'function') throw new TypeError('Slack alert adapter requires a valid client');
  return Object.freeze({
    async execute(effect, context) {
      let message;
      try {
        message = buildSlackHotAlertMessage(effect, { dependency_results: context?.dependency_results });
      } catch {
        return { status: 'failed', retryable: false, internal_error_code: 'slack_request_construction_error' };
      }
      try {
        await client.verifyWorkspace();
        const result = await client.chatPostMessage(message);
        if (!SAFE_REFERENCE.test(result?.external_reference ?? '')) return { status: 'failed', retryable: false, internal_error_code: 'slack_invalid_response' };
        return { status: 'succeeded', external_reference: result.external_reference };
      } catch (error) {
        if (error instanceof SlackClientError) return { status: 'failed', retryable: error.retryable, internal_error_code: error.internal_error_code };
        return { status: 'failed', retryable: false, internal_error_code: 'slack_provider_error' };
      }
    },
  });
}

module.exports = { createSlackHotAlertAdapter };
