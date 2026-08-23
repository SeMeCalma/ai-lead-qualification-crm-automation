const EFFECT_KEY_PATTERN = /^effect:v1:[a-f0-9]{64}$/;
const RECOVERY_KEY_PATTERN = /^recovery:v1:[a-f0-9]{64}$/;
const DESIRED_STATE_HASH_PATTERN = /^state:v1:[a-f0-9]{64}$/;
const SAFE_ERROR_CODE_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;

const RECOVERY_REASON_CODES = Object.freeze([
  'configuration_fix',
  'implementation_fix',
]);
const RECOVERY_REASON_CODE_SET = new Set(RECOVERY_REASON_CODES);

class PostgresEffectRecoveryError extends Error {
  constructor(internalErrorCode) {
    super('PostgreSQL effect recovery failed');
    this.name = 'PostgresEffectRecoveryError';
    this.internal_error_code = internalErrorCode;
  }
}

function recoveryError(code) {
  return new PostgresEffectRecoveryError(code);
}

function normalizeAuthorization(effectKey, authorization) {
  const expectedKeys = [
    'expectedAttemptCount',
    'expectedDesiredStateHash',
    'expectedErrorCode',
    'reasonCode',
    'recoveryKey',
  ];
  let descriptors;
  try {
    if (
      typeof effectKey !== 'string' ||
      !EFFECT_KEY_PATTERN.test(effectKey) ||
      authorization === null ||
      typeof authorization !== 'object' ||
      Array.isArray(authorization) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(authorization))
    ) {
      throw new TypeError();
    }
    descriptors = Object.getOwnPropertyDescriptors(authorization);
    if (
      JSON.stringify(Object.keys(descriptors).sort()) !== JSON.stringify(expectedKeys) ||
      expectedKeys.some(
        (key) =>
          !Object.hasOwn(descriptors[key], 'value') ||
          descriptors[key].get !== undefined ||
          descriptors[key].set !== undefined,
      )
    ) {
      throw new TypeError();
    }
  } catch {
    throw recoveryError('postgres_recovery_invalid_request');
  }

  const normalized = Object.fromEntries(
    expectedKeys.map((key) => [key, descriptors[key].value]),
  );
  if (
    typeof normalized.recoveryKey !== 'string' ||
    !RECOVERY_KEY_PATTERN.test(normalized.recoveryKey) ||
    !Number.isSafeInteger(normalized.expectedAttemptCount) ||
    normalized.expectedAttemptCount < 1 ||
    normalized.expectedAttemptCount > 2147483647 ||
    typeof normalized.expectedDesiredStateHash !== 'string' ||
    !DESIRED_STATE_HASH_PATTERN.test(normalized.expectedDesiredStateHash) ||
    typeof normalized.expectedErrorCode !== 'string' ||
    !SAFE_ERROR_CODE_PATTERN.test(normalized.expectedErrorCode) ||
    typeof normalized.reasonCode !== 'string' ||
    !RECOVERY_REASON_CODE_SET.has(normalized.reasonCode)
  ) {
    throw recoveryError('postgres_recovery_invalid_request');
  }
  return Object.freeze(normalized);
}

function eventMatchesAuthorization(event, effectKey, authorization) {
  return (
    event.effect_key === effectKey &&
    event.previous_status === 'failed_terminal' &&
    event.observed_attempt_count === authorization.expectedAttemptCount &&
    event.observed_desired_state_hash === authorization.expectedDesiredStateHash &&
    event.observed_error_code === authorization.expectedErrorCode &&
    event.reason_code === authorization.reasonCode
  );
}

function publicRecovery(status, event) {
  return Object.freeze({
    status,
    recovery_key: event.recovery_key,
    effect_key: event.effect_key,
    previous_status: event.previous_status,
    observed_attempt_count: event.observed_attempt_count,
    observed_desired_state_hash: event.observed_desired_state_hash,
    observed_error_code: event.observed_error_code,
    observed_failed_at: new Date(event.observed_failed_at).toISOString(),
    reason_code: event.reason_code,
    recovered_at: new Date(event.recovered_at).toISOString(),
  });
}

class PostgresEffectRecovery {
  #pool;

  constructor({ pool } = {}) {
    if (typeof pool?.connect !== 'function') {
      throw new TypeError('PostgresEffectRecovery requires a PostgreSQL pool');
    }
    this.#pool = pool;
  }

  async recoverFailedTerminal(effectKey, authorization) {
    const approved = normalizeAuthorization(effectKey, authorization);
    const client = await this.#pool.connect().catch(() => {
      throw recoveryError('postgres_recovery_failed');
    });
    try {
      await client.query('BEGIN');
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))',
        [approved.recoveryKey],
      );

      const priorEvent = await client.query(
        'SELECT * FROM effect_recovery_events WHERE recovery_key = $1',
        [approved.recoveryKey],
      );
      if (priorEvent.rowCount === 1) {
        if (!eventMatchesAuthorization(priorEvent.rows[0], effectKey, approved)) {
          throw recoveryError('postgres_recovery_key_conflict');
        }
        await client.query('COMMIT');
        return publicRecovery('already_applied', priorEvent.rows[0]);
      }

      const selected = await client.query(
        'SELECT * FROM effect_ledger WHERE effect_key = $1 FOR UPDATE',
        [effectKey],
      );
      if (selected.rowCount !== 1) {
        throw recoveryError('postgres_recovery_not_found');
      }
      const effect = selected.rows[0];
      if (effect.status !== 'failed_terminal') {
        throw recoveryError('postgres_recovery_not_terminal');
      }
      if (
        effect.attempt_count !== approved.expectedAttemptCount ||
        effect.desired_state_hash !== approved.expectedDesiredStateHash ||
        effect.last_error_code !== approved.expectedErrorCode
      ) {
        throw recoveryError('postgres_recovery_stale_precondition');
      }
      if (
        !(effect.completed_at instanceof Date) ||
        !Number.isFinite(effect.completed_at.getTime())
      ) {
        throw recoveryError('postgres_recovery_invalid_terminal_state');
      }

      const inserted = await client.query(
        `INSERT INTO effect_recovery_events (
          recovery_key, effect_key, previous_status, observed_attempt_count,
          observed_desired_state_hash, observed_error_code, observed_failed_at,
          reason_code
        ) VALUES ($1, $2, 'failed_terminal', $3, $4, $5, $6, $7)
        RETURNING *`,
        [
          approved.recoveryKey,
          effectKey,
          approved.expectedAttemptCount,
          approved.expectedDesiredStateHash,
          approved.expectedErrorCode,
          effect.completed_at,
          approved.reasonCode,
        ],
      );
      const event = inserted.rows[0];
      const updated = await client.query(
        `UPDATE effect_ledger
            SET status = 'planned',
                last_error_code = NULL,
                retryable = NULL,
                blocked_by = '{}',
                execution_token = NULL,
                execution_state_hash = NULL,
                lease_expires_at = NULL,
                pending_desired_state_hash = NULL,
                completed_at = NULL,
                updated_at = $2
          WHERE effect_key = $1 AND status = 'failed_terminal'`,
        [effectKey, event.recovered_at],
      );
      if (updated.rowCount !== 1) {
        throw recoveryError('postgres_recovery_stale_precondition');
      }

      await client.query('COMMIT');
      return publicRecovery('recovered', event);
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      if (error instanceof PostgresEffectRecoveryError) throw error;
      throw recoveryError('postgres_recovery_failed');
    } finally {
      client.release();
    }
  }
}

module.exports = {
  PostgresEffectRecovery,
  PostgresEffectRecoveryError,
  RECOVERY_REASON_CODES,
};
