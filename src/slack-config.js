const SAFE_CHANNEL_ID = /^[CG][A-Z0-9]{8,31}$/;
const SAFE_TEAM_ID = /^T[A-Z0-9]{8,31}$/;

function specified(value) {
  return typeof value === 'string' && value !== '' && value !== 'NO_ESPECIFICADO';
}

function readSlackConfiguration(env = process.env) {
  const token = env.SLACK_BOT_TOKEN;
  const channelId = env.SLACK_HOT_ALERT_CHANNEL_ID;
  const expectedTeamId = env.SLACK_EXPECTED_TEAM_ID;
  const timeoutMs = Number(env.SLACK_TIMEOUT_MS ?? 30000);
  const rawWrites = env.SLACK_ALLOW_REAL_WRITES;
  if (
    !specified(token) || !token.startsWith('xoxb-') || token.length > 4096 || /\s/.test(token) ||
    !SAFE_CHANNEL_ID.test(channelId ?? '') || !SAFE_TEAM_ID.test(expectedTeamId ?? '') ||
    !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000 ||
    !['true', 'false'].includes(rawWrites)
  ) throw new TypeError('Slack configuration is incomplete or unsafe');

  const configuration = {
    channelId,
    expectedTeamId,
    timeoutMs,
    writesAuthorized: rawWrites === 'true',
    safe_summary: Object.freeze({
      channel_id: channelId,
      expected_team_id: expectedTeamId,
      timeout_ms: timeoutMs,
      real_writes_authorized: rawWrites === 'true',
    }),
  };
  Object.defineProperty(configuration, 'token', { value: token, enumerable: false });
  return Object.freeze(configuration);
}

module.exports = { readSlackConfiguration };
