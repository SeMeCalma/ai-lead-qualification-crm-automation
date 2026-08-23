const { createHash } = require('node:crypto');

const { validateActionPlanSemantics } = require('./action-plan-validation');
const { validateActionPlanSchema } = require('./schema-validation');

const SAFE_ERROR_CODE_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
const SAFE_EXTERNAL_REFERENCE_PATTERN = /^[A-Za-z0-9._:/-]{1,200}$/;

function canonicalJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

function createDesiredStateHash(effect) {
  const digest = createHash('sha256')
    .update(canonicalJson(effect.payload), 'utf8')
    .digest('hex');
  return `state:v1:${digest}`;
}

function assertStoreInterface(store) {
  for (const method of [
    'prepare',
    'get',
    'claim',
    'markSucceeded',
    'markFailed',
    'markBlocked',
  ]) {
    if (typeof store?.[method] !== 'function') {
      throw new TypeError('effect store does not implement the required interface');
    }
  }
}

function adapterFor(effect, adapters) {
  if (effect.effect_type.startsWith('crm.')) return adapters?.crm;
  if (effect.effect_type === 'sales.hot_alert.create_once') return adapters?.sales;
  return null;
}

function sanitizedFailure(code, retryable) {
  return {
    status: 'failed',
    retryable,
    internal_error_code: SAFE_ERROR_CODE_PATTERN.test(code)
      ? code
      : 'adapter_failure',
  };
}

function sanitizeAdapterResult(result) {
  if (result?.status === 'succeeded') {
    const externalReference =
      typeof result.external_reference === 'string' &&
      SAFE_EXTERNAL_REFERENCE_PATTERN.test(result.external_reference)
        ? result.external_reference
        : null;
    return { status: 'succeeded', external_reference: externalReference };
  }
  if (result?.status === 'failed' && typeof result.retryable === 'boolean') {
    return sanitizedFailure(result.internal_error_code, result.retryable);
  }
  return sanitizedFailure('invalid_adapter_result', false);
}

async function invokeAdapter(effect, context, adapters) {
  const adapter = adapterFor(effect, adapters);
  if (typeof adapter?.execute !== 'function') {
    return sanitizedFailure('adapter_not_configured', false);
  }
  try {
    return sanitizeAdapterResult(
      await adapter.execute(structuredClone(effect), { ...context }),
    );
  } catch {
    return sanitizedFailure('adapter_exception', false);
  }
}

function dependencyRequirements(effect, effectsByKey, hashesByKey) {
  return effect.depends_on.map((effectKey) => {
    const dependency = effectsByKey.get(effectKey);
    return {
      effect_key: effectKey,
      operation: dependency.operation,
      desired_state_hash: hashesByKey.get(effectKey),
    };
  });
}

function sanitizedDependencyResults(effect, effectsByKey, claim) {
  try {
    const resultDescriptor = Object.getOwnPropertyDescriptor(
      claim,
      'dependency_results',
    );
    const supplied = resultDescriptor?.value;
    if (
      !Array.isArray(supplied) ||
      Object.getOwnPropertySymbols(supplied).length > 0 ||
      supplied.length > effect.depends_on.length
    ) {
      return [];
    }

    const expectedTypes = effect.depends_on.map(
      (effectKey) => effectsByKey.get(effectKey).effect_type,
    );
    const sanitized = [];
    let previousExpectedIndex = -1;
    for (let index = 0; index < supplied.length; index += 1) {
      const item = Object.getOwnPropertyDescriptor(supplied, String(index))?.value;
      if (
        item === null ||
        typeof item !== 'object' ||
        Array.isArray(item) ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(item)) ||
        Object.getOwnPropertySymbols(item).length > 0
      ) {
        return [];
      }
      const descriptors = Object.getOwnPropertyDescriptors(item);
      if (
        Object.keys(descriptors).sort().join('\0') !==
          ['effect_type', 'external_reference'].sort().join('\0') ||
        Object.values(descriptors).some(
          (descriptor) =>
            !Object.hasOwn(descriptor, 'value') ||
            descriptor.get !== undefined ||
            descriptor.set !== undefined,
        )
      ) {
        return [];
      }
      const effectType = descriptors.effect_type.value;
      const externalReference = descriptors.external_reference.value;
      const expectedIndex = expectedTypes.indexOf(effectType);
      if (
        expectedIndex <= previousExpectedIndex ||
        typeof externalReference !== 'string' ||
        !SAFE_EXTERNAL_REFERENCE_PATTERN.test(externalReference)
      ) {
        return [];
      }
      sanitized.push({
        effect_type: effectType,
        external_reference: externalReference,
      });
      previousExpectedIndex = expectedIndex;
    }
    return sanitized;
  } catch {
    return [];
  }
}

function effectResult(effect, record, executionAction) {
  return {
    effect_key: effect.effect_key,
    effect_type: effect.effect_type,
    status: record.status,
    execution_action: executionAction,
    attempt_count: record.attempt_count,
    desired_state_hash: record.desired_state_hash,
    applied_state_hash: record.applied_state_hash,
    external_reference: record.external_reference,
    internal_error_code: record.last_error_code,
    retryable: record.retryable,
    blocked_by: record.blocked_by,
  };
}

function summarizeExecution(records) {
  if (records.every((record) => record.status === 'succeeded')) return 'succeeded';
  if (records.some((record) => record.status === 'failed_terminal')) {
    return 'failed_terminal';
  }
  if (records.some((record) => record.status === 'failed_retryable')) {
    return 'failed_retryable';
  }
  if (records.some((record) => record.status === 'executing')) return 'in_progress';
  return 'blocked';
}

async function executeActionPlan(plan, { store, adapters } = {}) {
  let executionPlan;
  try {
    executionPlan = structuredClone(plan);
  } catch {
    throw new TypeError('effect executor requires a cloneable ActionPlan');
  }

  if (!validateActionPlanSchema(executionPlan).valid) {
    throw new TypeError('effect executor requires a valid ActionPlan');
  }
  if (!validateActionPlanSemantics(executionPlan).valid) {
    throw new TypeError(
      'effect executor requires a semantically valid ActionPlan identity and policy',
    );
  }

  if (executionPlan.planning_status === 'skipped') {
    return {
      external_lead_id: null,
      execution_status: 'skipped',
      effects: [],
    };
  }

  assertStoreInterface(store);

  const effectsByKey = new Map(
    executionPlan.effects.map((effect) => [effect.effect_key, effect]),
  );
  const hashesByKey = new Map(
    executionPlan.effects.map((effect) => [
      effect.effect_key,
      createDesiredStateHash(effect),
    ]),
  );
  for (const effect of executionPlan.effects) {
    await store.prepare(effect, hashesByKey.get(effect.effect_key));
  }

  const results = [];
  for (const effect of executionPlan.effects) {
    const claim = await store.claim(
      effect.effect_key,
      dependencyRequirements(effect, effectsByKey, hashesByKey),
      hashesByKey.get(effect.effect_key),
    );
    if (claim.decision !== 'execute') {
      results.push(
        effectResult(effect, await store.get(effect.effect_key), claim.decision),
      );
      continue;
    }

    const record = await store.get(effect.effect_key);
    const dependencyResults = sanitizedDependencyResults(
      effect,
      effectsByKey,
      claim,
    );
    const adapterResult = await invokeAdapter(
      effect,
      {
        desired_state_hash: hashesByKey.get(effect.effect_key),
        attempt: record.attempt_count,
        dependency_results: dependencyResults,
      },
      adapters,
    );
    if (adapterResult.status === 'succeeded') {
      await store.markSucceeded(
        effect.effect_key,
        claim.execution_token,
        adapterResult.external_reference,
      );
      results.push(
        effectResult(effect, await store.get(effect.effect_key), 'executed'),
      );
    } else {
      await store.markFailed(effect.effect_key, claim.execution_token, adapterResult);
      results.push(
        effectResult(effect, await store.get(effect.effect_key), 'failed'),
      );
    }
  }

  const finalRecords = await Promise.all(
    executionPlan.effects.map((effect) => store.get(effect.effect_key)),
  );
  return {
    external_lead_id: executionPlan.external_lead_id,
    execution_status: summarizeExecution(finalRecords),
    effects: results,
  };
}

module.exports = { createDesiredStateHash, executeActionPlan };
