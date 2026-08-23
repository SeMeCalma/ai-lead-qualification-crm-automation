const EFFECT_STATES = Object.freeze([
  'planned',
  'executing',
  'succeeded',
  'failed_retryable',
  'failed_terminal',
  'blocked',
]);

const DESIRED_STATE_HASH_PATTERN = /^state:v1:[a-f0-9]{64}$/;
const SAFE_ERROR_CODE_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
const SAFE_EXTERNAL_REFERENCE_PATTERN = /^[A-Za-z0-9._:/-]{1,200}$/;

function publicRecord(record) {
  if (!record) return null;
  const {
    execution_token: omittedExecutionToken,
    execution_state_hash: omittedExecutionStateHash,
    ...safeRecord
  } = record;
  return structuredClone(safeRecord);
}

function validatePreparedInput(effect, desiredStateHash) {
  if (
    effect === null ||
    typeof effect !== 'object' ||
    Array.isArray(effect) ||
    typeof effect.effect_key !== 'string' ||
    typeof effect.effect_type !== 'string' ||
    !['upsert', 'create_once'].includes(effect.operation) ||
    !DESIRED_STATE_HASH_PATTERN.test(desiredStateHash)
  ) {
    throw new TypeError('store.prepare requires an approved effect and state hash');
  }
}

function dependencySatisfied(record, requirement) {
  if (!record || record.status !== 'succeeded') return false;
  if (requirement.operation === 'create_once') return true;
  return record.applied_state_hash === requirement.desired_state_hash;
}

function dependencyResults(requirements, records) {
  return requirements.flatMap((requirement) => {
    const record = records.get(requirement.effect_key);
    return typeof record?.external_reference === 'string' &&
      SAFE_EXTERNAL_REFERENCE_PATTERN.test(record.external_reference)
      ? [{
          effect_type: record.effect_type,
          external_reference: record.external_reference,
        }]
      : [];
  });
}

class InMemoryEffectStore {
  #records = new Map();
  #executionSequence = 0;

  async prepare(effect, desiredStateHash) {
    validatePreparedInput(effect, desiredStateHash);
    const existing = this.#records.get(effect.effect_key);
    if (!existing) {
      const created = {
        effect_key: effect.effect_key,
        effect_type: effect.effect_type,
        operation: effect.operation,
        desired_state_hash: desiredStateHash,
        applied_state_hash: null,
        status: 'planned',
        attempt_count: 0,
        external_reference: null,
        last_error_code: null,
        retryable: null,
        blocked_by: [],
        execution_token: null,
        execution_state_hash: null,
        pending_desired_state_hash: null,
      };
      this.#records.set(effect.effect_key, created);
      return publicRecord(created);
    }

    if (
      existing.effect_type !== effect.effect_type ||
      existing.operation !== effect.operation
    ) {
      throw new TypeError('effect key collision detected');
    }

    if (existing.status === 'executing') {
      if (desiredStateHash !== existing.desired_state_hash) {
        existing.pending_desired_state_hash = desiredStateHash;
      }
      return publicRecord(existing);
    }
    if (existing.status === 'failed_terminal') {
      existing.desired_state_hash = desiredStateHash;
      return publicRecord(existing);
    }
    if (existing.status === 'succeeded' && existing.operation === 'create_once') {
      existing.desired_state_hash = desiredStateHash;
      return publicRecord(existing);
    }

    existing.desired_state_hash = desiredStateHash;
    if (
      existing.status === 'succeeded' &&
      existing.applied_state_hash !== desiredStateHash
    ) {
      existing.status = 'planned';
      existing.last_error_code = null;
      existing.retryable = null;
      existing.blocked_by = [];
    }
    return publicRecord(existing);
  }

  async get(effectKey) {
    return publicRecord(this.#records.get(effectKey));
  }

  async claim(
    effectKey,
    dependencyRequirements = [],
    expectedDesiredStateHash = null,
  ) {
    const record = this.#records.get(effectKey);
    if (!record) throw new TypeError('effect must be prepared before claim');

    const requestedStateHash = expectedDesiredStateHash ?? record.desired_state_hash;
    if (!DESIRED_STATE_HASH_PATTERN.test(requestedStateHash)) {
      throw new TypeError('store.claim requires a valid expected state hash');
    }

    if (record.status === 'executing') {
      return { decision: 'in_progress', execution_token: null };
    }
    if (record.status === 'failed_terminal') {
      return { decision: 'terminal', execution_token: null };
    }
    if (record.desired_state_hash !== requestedStateHash) {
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
      .filter(
        (requirement) =>
          !dependencySatisfied(this.#records.get(requirement.effect_key), requirement),
      )
      .map((requirement) => requirement.effect_key);
    if (blockedBy.length > 0) {
      await this.markBlocked(effectKey, blockedBy);
      return { decision: 'blocked', execution_token: null, blocked_by: blockedBy };
    }

    const executionToken = `execution:${++this.#executionSequence}`;
    record.status = 'executing';
    record.attempt_count += 1;
    record.last_error_code = null;
    record.retryable = null;
    record.blocked_by = [];
    record.execution_token = executionToken;
    record.execution_state_hash = requestedStateHash;
    return {
      decision: 'execute',
      execution_token: executionToken,
      dependency_results: dependencyResults(
        dependencyRequirements,
        this.#records,
      ),
    };
  }

  async markSucceeded(effectKey, executionToken, externalReference = null) {
    const record = this.#claimedRecord(effectKey, executionToken);
    record.applied_state_hash = record.execution_state_hash;
    record.external_reference = externalReference;
    record.last_error_code = null;
    record.retryable = null;
    record.blocked_by = [];
    record.execution_token = null;
    record.execution_state_hash = null;
    if (record.pending_desired_state_hash !== null) {
      record.desired_state_hash = record.pending_desired_state_hash;
      record.pending_desired_state_hash = null;
    }
    record.status =
      record.operation === 'create_once' ||
      record.applied_state_hash === record.desired_state_hash
        ? 'succeeded'
        : 'planned';
    return publicRecord(record);
  }

  async markFailed(effectKey, executionToken, failure) {
    const record = this.#claimedRecord(effectKey, executionToken);
    if (
      failure === null ||
      typeof failure !== 'object' ||
      typeof failure.retryable !== 'boolean' ||
      !SAFE_ERROR_CODE_PATTERN.test(failure.internal_error_code)
    ) {
      throw new TypeError('store failure must contain sanitized metadata');
    }
    const hasPendingState = record.pending_desired_state_hash !== null;
    if (hasPendingState) {
      record.desired_state_hash = record.pending_desired_state_hash;
      record.pending_desired_state_hash = null;
    }
    record.status =
      failure.retryable && hasPendingState
        ? 'planned'
        : failure.retryable
          ? 'failed_retryable'
          : 'failed_terminal';
    record.last_error_code =
      record.status === 'planned' ? null : failure.internal_error_code;
    record.retryable = record.status === 'planned' ? null : failure.retryable;
    record.blocked_by = [];
    record.execution_token = null;
    record.execution_state_hash = null;
    return publicRecord(record);
  }

  async markBlocked(effectKey, blockedBy) {
    const record = this.#records.get(effectKey);
    if (!record) throw new TypeError('effect must be prepared before blocking');
    if (!Array.isArray(blockedBy) || blockedBy.some((key) => typeof key !== 'string')) {
      throw new TypeError('blocked dependencies must be effect keys');
    }
    if (
      record.status === 'executing' ||
      record.status === 'failed_terminal' ||
      (record.status === 'succeeded' &&
        (record.operation === 'create_once' ||
          record.applied_state_hash === record.desired_state_hash))
    ) {
      return publicRecord(record);
    }
    record.status = 'blocked';
    record.blocked_by = [...new Set(blockedBy)];
    record.last_error_code = null;
    record.retryable = null;
    return publicRecord(record);
  }

  async snapshot() {
    return [...this.#records.values()].map(publicRecord);
  }

  #claimedRecord(effectKey, executionToken) {
    const record = this.#records.get(effectKey);
    if (
      !record ||
      record.status !== 'executing' ||
      record.execution_token !== executionToken
    ) {
      throw new TypeError('effect claim is missing or stale');
    }
    return record;
  }
}

module.exports = { EFFECT_STATES, InMemoryEffectStore };
