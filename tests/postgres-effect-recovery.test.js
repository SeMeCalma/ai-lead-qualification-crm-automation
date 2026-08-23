const assert = require('node:assert/strict');
const test = require('node:test');

const {
  PostgresEffectRecovery,
  PostgresEffectRecoveryError,
  RECOVERY_REASON_CODES,
} = require('../src/postgres-effect-recovery');

const validEffectKey = `effect:v1:${'a'.repeat(64)}`;
const validAuthorization = () => ({
  recoveryKey: `recovery:v1:${'b'.repeat(64)}`,
  expectedAttemptCount: 1,
  expectedDesiredStateHash: `state:v1:${'c'.repeat(64)}`,
  expectedErrorCode: 'hubspot_bad_request',
  reasonCode: 'implementation_fix',
});

test('recovery reason codes are a frozen closed catalog', () => {
  assert.deepEqual([...RECOVERY_REASON_CODES], [
    'configuration_fix',
    'implementation_fix',
  ]);
  assert.equal(Object.isFrozen(RECOVERY_REASON_CODES), true);
});

test('administrative recovery rejects malformed or widened authorization before PostgreSQL', async () => {
  let connections = 0;
  const recovery = new PostgresEffectRecovery({
    pool: {
      async connect() {
        connections += 1;
        throw new Error('SENSITIVE_DATABASE_DETAIL');
      },
    },
  });
  const cases = [
    null,
    { ...validAuthorization(), unexpected: 'SENSITIVE_OPERATOR_DATA' },
    { ...validAuthorization(), recoveryKey: 'invalid' },
    { ...validAuthorization(), expectedAttemptCount: 0 },
    { ...validAuthorization(), expectedDesiredStateHash: 'invalid' },
    { ...validAuthorization(), expectedErrorCode: 'INVALID ERROR' },
    { ...validAuthorization(), reasonCode: 'operator_free_text' },
    Object.defineProperty(validAuthorization(), 'reasonCode', {
      enumerable: true,
      get() {
        throw new Error('SENSITIVE_ACCESSOR_DETAIL');
      },
    }),
  ];

  for (const authorization of cases) {
    await assert.rejects(
      recovery.recoverFailedTerminal(validEffectKey, authorization),
      (error) => {
        assert.ok(error instanceof PostgresEffectRecoveryError);
        assert.equal(error.internal_error_code, 'postgres_recovery_invalid_request');
        assert.doesNotMatch(
          JSON.stringify(error),
          /SENSITIVE|operator_free_text|Authorization|payload/i,
        );
        return true;
      },
    );
  }
  assert.equal(connections, 0);
});

test('administrative recovery constructor and connection failures expose only safe errors', async () => {
  assert.throws(() => new PostgresEffectRecovery(), /requires a PostgreSQL pool/);
  const recovery = new PostgresEffectRecovery({
    pool: {
      async connect() {
        throw new Error('SENSITIVE_CONNECTION_STRING');
      },
    },
  });

  await assert.rejects(
    recovery.recoverFailedTerminal(validEffectKey, validAuthorization()),
    (error) => {
      assert.equal(error.internal_error_code, 'postgres_recovery_failed');
      assert.doesNotMatch(JSON.stringify(error), /SENSITIVE|CONNECTION_STRING/);
      return true;
    },
  );
});
