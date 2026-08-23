const assert = require('node:assert/strict');
const test = require('node:test');

const { readSlackConfiguration } = require('../src/slack-config');

const validEnv = () => ({
  SLACK_BOT_TOKEN: 'xoxb-test',
  SLACK_HOT_ALERT_CHANNEL_ID: 'C12345678',
  SLACK_EXPECTED_TEAM_ID: 'T12345678',
  SLACK_TIMEOUT_MS: '30000',
  SLACK_ALLOW_REAL_WRITES: 'false',
});

test('reads safe Slack configuration without enumerating the token', () => {
  const config = readSlackConfiguration(validEnv());
  assert.equal(config.channelId, 'C12345678');
  assert.equal(config.expectedTeamId, 'T12345678');
  assert.equal(config.timeoutMs, 30000);
  assert.equal(config.writesAuthorized, false);
  assert.equal(config.token, 'xoxb-test');
  assert.equal(Object.keys(config).includes('token'), false);
  assert.equal(JSON.stringify(config).includes('xoxb-'), false);
});

test('Slack configuration fails closed for every missing or unsafe field', () => {
  const mutations = [
    (env) => { delete env.SLACK_BOT_TOKEN; },
    (env) => { env.SLACK_BOT_TOKEN = 'token with spaces'; },
    (env) => { env.SLACK_HOT_ALERT_CHANNEL_ID = 'invalid'; },
    (env) => { env.SLACK_EXPECTED_TEAM_ID = 'invalid'; },
    (env) => { env.SLACK_TIMEOUT_MS = '0'; },
    (env) => { env.SLACK_ALLOW_REAL_WRITES = 'TRUE'; },
    (env) => { delete env.SLACK_ALLOW_REAL_WRITES; },
  ];
  for (const mutate of mutations) {
    const env = validEnv();
    mutate(env);
    assert.throws(() => readSlackConfiguration(env), /configuration/i);
  }
});
