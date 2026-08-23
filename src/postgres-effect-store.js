const { randomUUID } = require('node:crypto');

const EFFECT_KEY_PATTERN = /^effect:v1:[a-f0-9]{64}$/;
const DESIRED_STATE_HASH_PATTERN = /^state:v1:[a-f0-9]{64}$/;
const EXECUTION_TOKEN_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SAFE_ERROR_CODE_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
const SAFE_EXTERNAL_REFERENCE_PATTERN = /^[A-Za-z0-9._:/-]{1,200}$/;
const OPERATIONS = new Set(['upsert', 'create_once']);

function publicRecord(row) {
  if (!row) return null;
  return {
    effect_key: row.effect_key,
    effect_type: row.effect_type,
    operation: row.operation,
    desired_state_hash: row.desired_state_hash,
    applied_state_hash: row.applied_state_hash,
    status: row.status,
    attempt_count: row.attempt_count,
    external_reference: row.external_reference,
    last_error_code: row.last_error_code,
    retryable: row.retryable,
    blocked_by: [...row.blocked_by],
    pending_desired_state_hash: row.pending_desired_state_hash,
  };
}

function validatePreparedInput(effect, desiredStateHash) {
  if (
    effect === null ||
    typeof effect !== 'object' ||
    Array.isArray(effect) ||
    !EFFECT_KEY_PATTERN.test(effect.effect_key) ||
    typeof effect.effect_type !== 'string' ||
    effect.effect_identity_version !== '1' ||
    !OPERATIONS.has(effect.operation) ||
    typeof effect.payload?.external_lead_id !== 'string' ||
    effect.payload.external_lead_id.trim() === '' ||
    !DESIRED_STATE_HASH_PATTERN.test(desiredStateHash)
  ) {
    throw new TypeError('store.prepare requires an approved effect and state hash');
  }
}

function validateClaimInput(effectKey, requirements, expectedHash) {
  if (
    !EFFECT_KEY_PATTERN.test(effectKey) ||
    !DESIRED_STATE_HASH_PATTERN.test(expectedHash) ||
    !Array.isArray(requirements) ||
    requirements.some(
      (requirement) =>
        requirement === null ||
        typeof requirement !== 'object' ||
        !EFFECT_KEY_PATTERN.test(requirement.effect_key) ||
        !OPERATIONS.has(requirement.operation) ||
        !DESIRED_STATE_HASH_PATTERN.test(requirement.desired_state_hash),
    )
  ) {
    throw new TypeError('store.claim requires approved identity and dependencies');
  }
}

function safeStoreError() {
  const error = new Error('PostgreSQL effect store operation failed');
  error.internal_error_code = 'postgres_effect_store_failed';
  return error;
}

async function withTransaction(pool, operation) {
  const client = await pool.connect().catch(() => {
    throw safeStoreError();
  });
  try {
    await client.query('BEGIN');
    const result = await operation(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    if (error instanceof TypeError) throw error;
    throw safeStoreError();
  } finally {
    client.release();
  }
}

class PostgresEffectStore {
  #pool;
  #leaseDurationMs;
  #clock;

  constructor({ pool, leaseDurationMs = 30000, clock = null } = {}) {
    if (
      typeof pool?.connect !== 'function' ||
      !Number.isInteger(leaseDurationMs) ||
      leaseDurationMs < 1 ||
      (clock !== null && typeof clock !== 'function')
    ) {
      throw new TypeError('PostgresEffectStore requires a pool and positive lease');
    }
    this.#pool = pool;
    this.#leaseDurationMs = leaseDurationMs;
    this.#clock = clock;
  }

  async #now(client) {
    if (this.#clock !== null) {
      const value = new Date(this.#clock());
      if (!Number.isFinite(value.getTime())) {
        throw new TypeError('PostgresEffectStore clock returned an invalid time');
      }
      return value;
    }
    const result = await client.query('SELECT clock_timestamp() AS now');
    return result.rows[0].now;
  }

  async prepare(effect, desiredStateHash) {
    validatePreparedInput(effect, desiredStateHash);
    return withTransaction(this.#pool, async (client) => {
      const now = await this.#now(client);
      await client.query(
        `INSERT INTO effect_ledger (
          effect_key, effect_identity_version, effect_type, operation,
          external_lead_id, desired_state_hash, status, created_at, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, 'planned', $7, $7)
        ON CONFLICT (effect_key) DO NOTHING`,
        [
          effect.effect_key,
          effect.effect_identity_version,
          effect.effect_type,
          effect.operation,
          effect.payload.external_lead_id,
          desiredStateHash,
          now,
        ],
      );
      const selected = await client.query(
        'SELECT * FROM effect_ledger WHERE effect_key = $1 FOR UPDATE',
        [effect.effect_key],
      );
      const existing = selected.rows[0];
      if (
        existing.effect_identity_version !== effect.effect_identity_version ||
        existing.effect_type !== effect.effect_type ||
        existing.operation !== effect.operation ||
        existing.external_lead_id !== effect.payload.external_lead_id
      ) {
        throw new TypeError('effect key collision detected');
      }

      if (existing.status === 'executing') {
        if (desiredStateHash !== existing.desired_state_hash) {
          const updated = await client.query(
            `UPDATE effect_ledger
                SET pending_desired_state_hash = $2, updated_at = $3
              WHERE effect_key = $1 RETURNING *`,
            [effect.effect_key, desiredStateHash, now],
          );
          return publicRecord(updated.rows[0]);
        }
        return publicRecord(existing);
      }
      if (existing.status === 'failed_terminal') {
        const updated = await client.query(
          `UPDATE effect_ledger SET desired_state_hash = $2, updated_at = $3
            WHERE effect_key = $1 RETURNING *`,
          [effect.effect_key, desiredStateHash, now],
        );
        return publicRecord(updated.rows[0]);
      }
      if (existing.status === 'succeeded' && existing.operation === 'create_once') {
        const updated = await client.query(
          `UPDATE effect_ledger SET desired_state_hash = $2, updated_at = $3
            WHERE effect_key = $1 RETURNING *`,
          [effect.effect_key, desiredStateHash, now],
        );
        return publicRecord(updated.rows[0]);
      }

      const shouldPlan =
        existing.status === 'succeeded' &&
        existing.applied_state_hash !== desiredStateHash;
      const updated = await client.query(
        `UPDATE effect_ledger
            SET desired_state_hash = $2,
                status = CASE WHEN $3 THEN 'planned' ELSE status END,
                last_error_code = CASE WHEN $3 THEN NULL ELSE last_error_code END,
                retryable = CASE WHEN $3 THEN NULL ELSE retryable END,
                blocked_by = CASE WHEN $3 THEN '{}'::text[] ELSE blocked_by END,
                completed_at = CASE WHEN $3 THEN NULL ELSE completed_at END,
                updated_at = $4
          WHERE effect_key = $1 RETURNING *`,
        [effect.effect_key, desiredStateHash, shouldPlan, now],
      );
      return publicRecord(updated.rows[0]);
    });
  }

  async get(effectKey) {
    if (!EFFECT_KEY_PATTERN.test(effectKey)) {
      throw new TypeError('store.get requires an approved effect key');
    }
    try {
      const result = await this.#pool.query(
        'SELECT * FROM effect_ledger WHERE effect_key = $1',
        [effectKey],
      );
      return publicRecord(result.rows[0]);
    } catch {
      throw safeStoreError();
    }
  }

  async claim(effectKey, dependencyRequirements = [], expectedDesiredStateHash = null) {
    validateClaimInput(effectKey, dependencyRequirements, expectedDesiredStateHash);
    return withTransaction(this.#pool, async (client) => {
      const keys = [
        ...new Set([effectKey, ...dependencyRequirements.map((item) => item.effect_key)]),
      ].sort();
      const locked = await client.query(
        `SELECT * FROM effect_ledger
          WHERE effect_key = ANY($1::text[])
          ORDER BY effect_key
          FOR UPDATE`,
        [keys],
      );
      const records = new Map(locked.rows.map((row) => [row.effect_key, row]));
      let record = records.get(effectKey);
      if (!record) throw new TypeError('effect must be prepared before claim');
      for (const requirement of dependencyRequirements) {
        const dependency = records.get(requirement.effect_key);
        if (dependency && dependency.operation !== requirement.operation) {
          throw new TypeError('dependency operation does not match ledger identity');
        }
      }
      const now = await this.#now(client);

      if (
        record.status === 'executing' &&
        record.lease_expires_at.getTime() > now.getTime()
      ) {
        return { decision: 'in_progress', execution_token: null };
      }

      if (record.status === 'executing' && record.pending_desired_state_hash !== null) {
        const promoted = await client.query(
          `UPDATE effect_ledger
              SET desired_state_hash = pending_desired_state_hash,
                  pending_desired_state_hash = NULL,
                  status = 'planned', execution_token = NULL,
                  execution_state_hash = NULL, lease_expires_at = NULL,
                  updated_at = $2
            WHERE effect_key = $1 RETURNING *`,
          [effectKey, now],
        );
        record = promoted.rows[0];
        records.set(effectKey, record);
      }

      if (record.status === 'failed_terminal') {
        return { decision: 'terminal', execution_token: null };
      }
      if (record.desired_state_hash !== expectedDesiredStateHash) {
        return { decision: 'superseded', execution_token: null };
      }
      if (record.status === 'succeeded') {
        if (record.operation === 'create_once') {
          return { decision: 'suppressed_create_once', execution_token: null };
        }
        if (record.applied_state_hash === record.desired_state_hash) {
          return { decision: 'suppressed_unchanged', execution_token: null };
        }
      }

      const blockedBy = dependencyRequirements
        .filter((requirement) => {
          const dependency = records.get(requirement.effect_key);
          if (!dependency || dependency.status !== 'succeeded') return true;
          return (
            requirement.operation !== 'create_once' &&
            dependency.applied_state_hash !== requirement.desired_state_hash
          );
        })
        .map((requirement) => requirement.effect_key);
      if (blockedBy.length > 0) {
        await client.query(
          `UPDATE effect_ledger
              SET status = 'blocked', blocked_by = $2::text[],
                  last_error_code = NULL, retryable = NULL, updated_at = $3,
                  execution_token = NULL, execution_state_hash = NULL,
                  lease_expires_at = NULL, pending_desired_state_hash = NULL
            WHERE effect_key = $1`,
          [effectKey, [...new Set(blockedBy)], now],
        );
        return { decision: 'blocked', execution_token: null, blocked_by: blockedBy };
      }

      const executionToken = randomUUID();
      const leaseExpiresAt = new Date(now.getTime() + this.#leaseDurationMs);
      await client.query(
        `UPDATE effect_ledger
            SET status = 'executing', attempt_count = attempt_count + 1,
                execution_token = $2, execution_state_hash = $3,
                lease_expires_at = $4, pending_desired_state_hash = NULL,
                last_error_code = NULL, retryable = NULL, blocked_by = '{}',
                last_attempt_at = $5, updated_at = $5
          WHERE effect_key = $1`,
        [effectKey, executionToken, expectedDesiredStateHash, leaseExpiresAt, now],
      );
      const dependencyResults = dependencyRequirements.flatMap((requirement) => {
        const dependency = records.get(requirement.effect_key);
        return typeof dependency?.external_reference === 'string' &&
          SAFE_EXTERNAL_REFERENCE_PATTERN.test(dependency.external_reference)
          ? [{
              effect_type: dependency.effect_type,
              external_reference: dependency.external_reference,
            }]
          : [];
      });
      return {
        decision: 'execute',
        execution_token: executionToken,
        dependency_results: dependencyResults,
      };
    });
  }

  async markSucceeded(effectKey, executionToken, externalReference = null) {
    if (
      !EFFECT_KEY_PATTERN.test(effectKey) ||
      !EXECUTION_TOKEN_PATTERN.test(executionToken) ||
      (externalReference !== null &&
        !SAFE_EXTERNAL_REFERENCE_PATTERN.test(externalReference))
    ) {
      throw new TypeError('store success requires sanitized claim metadata');
    }
    return withTransaction(this.#pool, async (client) => {
      const now = await this.#now(client);
      const updated = await client.query(
        `UPDATE effect_ledger
            SET applied_state_hash = execution_state_hash,
                desired_state_hash = COALESCE(pending_desired_state_hash, desired_state_hash),
                status = CASE
                  WHEN operation = 'create_once' OR
                       execution_state_hash = COALESCE(pending_desired_state_hash, desired_state_hash)
                    THEN 'succeeded'
                  ELSE 'planned'
                END,
                external_reference = $3,
                last_error_code = NULL, retryable = NULL, blocked_by = '{}',
                execution_token = NULL, execution_state_hash = NULL,
                lease_expires_at = NULL, pending_desired_state_hash = NULL,
                completed_at = CASE
                  WHEN operation = 'create_once' OR
                       execution_state_hash = COALESCE(pending_desired_state_hash, desired_state_hash)
                    THEN $4::timestamptz
                  ELSE NULL
                END,
                updated_at = $4::timestamptz
          WHERE effect_key = $1 AND execution_token = $2::uuid AND status = 'executing'
          RETURNING *`,
        [effectKey, executionToken, externalReference, now],
      );
      if (updated.rowCount !== 1) {
        throw new TypeError('effect claim is missing or stale');
      }
      return publicRecord(updated.rows[0]);
    });
  }

  async markFailed(effectKey, executionToken, failure) {
    if (
      !EFFECT_KEY_PATTERN.test(effectKey) ||
      !EXECUTION_TOKEN_PATTERN.test(executionToken) ||
      failure === null ||
      typeof failure !== 'object' ||
      typeof failure.retryable !== 'boolean' ||
      !SAFE_ERROR_CODE_PATTERN.test(failure.internal_error_code)
    ) {
      throw new TypeError('store failure must contain sanitized claim metadata');
    }
    return withTransaction(this.#pool, async (client) => {
      const now = await this.#now(client);
      const updated = await client.query(
        `UPDATE effect_ledger
            SET desired_state_hash = COALESCE(pending_desired_state_hash, desired_state_hash),
                status = CASE
                  WHEN $4::boolean AND pending_desired_state_hash IS NOT NULL THEN 'planned'
                  WHEN $4::boolean THEN 'failed_retryable'
                  ELSE 'failed_terminal'
                END,
                last_error_code = CASE
                  WHEN $4::boolean AND pending_desired_state_hash IS NOT NULL THEN NULL
                  ELSE $3
                END,
                retryable = CASE
                  WHEN $4::boolean AND pending_desired_state_hash IS NOT NULL THEN NULL
                  ELSE $4::boolean
                END,
                blocked_by = '{}', execution_token = NULL,
                execution_state_hash = NULL, lease_expires_at = NULL,
                pending_desired_state_hash = NULL,
                completed_at = CASE
                  WHEN $4::boolean THEN NULL
                  ELSE $5::timestamptz
                END,
                updated_at = $5::timestamptz
          WHERE effect_key = $1 AND execution_token = $2::uuid AND status = 'executing'
          RETURNING *`,
        [
          effectKey,
          executionToken,
          failure.internal_error_code,
          failure.retryable,
          now,
        ],
      );
      if (updated.rowCount !== 1) {
        throw new TypeError('effect claim is missing or stale');
      }
      return publicRecord(updated.rows[0]);
    });
  }

  async markBlocked(effectKey, blockedBy) {
    if (
      !EFFECT_KEY_PATTERN.test(effectKey) ||
      !Array.isArray(blockedBy) ||
      blockedBy.some((key) => !EFFECT_KEY_PATTERN.test(key))
    ) {
      throw new TypeError('blocked dependencies must be approved effect keys');
    }
    return withTransaction(this.#pool, async (client) => {
      const selected = await client.query(
        'SELECT * FROM effect_ledger WHERE effect_key = $1 FOR UPDATE',
        [effectKey],
      );
      const record = selected.rows[0];
      if (!record) throw new TypeError('effect must be prepared before blocking');
      if (
        record.status === 'executing' ||
        record.status === 'failed_terminal' ||
        (record.status === 'succeeded' &&
          (record.operation === 'create_once' ||
            record.applied_state_hash === record.desired_state_hash))
      ) {
        return publicRecord(record);
      }
      const now = await this.#now(client);
      const updated = await client.query(
        `UPDATE effect_ledger
            SET status = 'blocked', blocked_by = $2::text[],
                last_error_code = NULL, retryable = NULL, updated_at = $3
          WHERE effect_key = $1 RETURNING *`,
        [effectKey, [...new Set(blockedBy)], now],
      );
      return publicRecord(updated.rows[0]);
    });
  }

  async snapshot() {
    try {
      const result = await this.#pool.query(
        'SELECT * FROM effect_ledger ORDER BY effect_key',
      );
      return result.rows.map(publicRecord);
    } catch {
      throw safeStoreError();
    }
  }
}

module.exports = { PostgresEffectStore };
