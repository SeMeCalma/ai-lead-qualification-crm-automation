const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { planCommercialActions } = require('../src/action-planner');
const {
  createDesiredStateHash,
  executeActionPlan,
} = require('../src/effect-executor');
const {
  createFakeCrmAdapter,
  createFakeSalesAlertAdapter,
} = require('../src/fake-effect-adapters');
const { InMemoryEffectStore } = require('../src/in-memory-effect-store');
const { normalizeLead } = require('../src/lead-input');
const { qualifyLead } = require('../src/pipeline');

const readJson = (relativePath) =>
  JSON.parse(fs.readFileSync(path.join(__dirname, '..', relativePath), 'utf8'));

const aiOutput = ({
  purchase_intent = 0,
  problem_fit = 0,
  clarity = 0,
  urgency_evidence = 0,
  confidence = 0.9,
} = {}) => ({
  purchase_intent,
  problem_fit,
  clarity,
  urgency_evidence,
  confidence,
  rationale: 'Evaluación simulada, factual y sintética.',
});

function planFixture(filename, output = aiOutput()) {
  const rawLead = readJson(`examples/${filename}`);
  return planCommercialActions(
    normalizeLead(rawLead),
    qualifyLead(rawLead, output),
  );
}

function fakeAdapters(options = {}) {
  return {
    crm: createFakeCrmAdapter(options.crm),
    sales: createFakeSalesAlertAdapter(options.sales),
  };
}

function invocationCount(adapters, effectType) {
  return [...adapters.crm.invocations, ...adapters.sales.invocations].filter(
    (invocation) => invocation.effect_type === effectType,
  ).length;
}

test('store exposes durable-replaceable lifecycle methods and transitions', async () => {
  const store = new InMemoryEffectStore();
  const effect = planFixture('lead-cold.json').effects[0];
  const desiredStateHash = createDesiredStateHash(effect);

  assert.deepEqual(
    Object.getOwnPropertyNames(Object.getPrototypeOf(store)).sort(),
    [
      'claim',
      'constructor',
      'get',
      'markBlocked',
      'markFailed',
      'markSucceeded',
      'prepare',
      'snapshot',
    ],
  );

  const planned = await store.prepare(effect, desiredStateHash);
  assert.equal(planned.status, 'planned');
  assert.equal(planned.attempt_count, 0);

  const firstClaim = await store.claim(effect.effect_key);
  assert.equal(firstClaim.decision, 'execute');
  assert.equal((await store.get(effect.effect_key)).status, 'executing');

  await store.markFailed(effect.effect_key, firstClaim.execution_token, {
    retryable: true,
    internal_error_code: 'simulated_retryable_failure',
  });
  assert.equal((await store.get(effect.effect_key)).status, 'failed_retryable');

  const retryClaim = await store.claim(effect.effect_key);
  assert.equal(retryClaim.decision, 'execute');
  assert.equal((await store.get(effect.effect_key)).attempt_count, 2);

  await store.markSucceeded(
    effect.effect_key,
    retryClaim.execution_token,
    'fake:crm:lead',
  );
  const succeeded = await store.get(effect.effect_key);
  assert.equal(succeeded.status, 'succeeded');
  assert.equal(succeeded.applied_state_hash, desiredStateHash);
  assert.equal(succeeded.last_error_code, null);
});

test('duplicate sequential execution suppresses every unchanged effect', async () => {
  const plan = planFixture('lead-hot.json');
  const store = new InMemoryEffectStore();
  const adapters = fakeAdapters();

  const first = await executeActionPlan(plan, { store, adapters });
  const second = await executeActionPlan(plan, { store, adapters });

  assert.equal(first.execution_status, 'succeeded');
  assert.equal(second.execution_status, 'succeeded');
  assert.equal(adapters.crm.invocations.length, 3);
  assert.equal(adapters.sales.invocations.length, 1);
  assert.deepEqual(
    second.effects.map((effect) => effect.execution_action),
    [
      'suppressed_unchanged',
      'suppressed_unchanged',
      'suppressed_unchanged',
      'suppressed_create_once',
    ],
  );
});

test('duplicate concurrent execution claims each effect only once in-process', async () => {
  const plan = planFixture('lead-hot.json');
  const store = new InMemoryEffectStore();
  const adapters = fakeAdapters();

  await Promise.all([
    executeActionPlan(plan, { store, adapters }),
    executeActionPlan(plan, { store, adapters }),
  ]);

  assert.equal(invocationCount(adapters, 'crm.lead.upsert'), 1);
  assert.equal(invocationCount(adapters, 'crm.opportunity.upsert'), 1);
  assert.equal(invocationCount(adapters, 'crm.follow_up.upsert'), 1);
  assert.equal(invocationCount(adapters, 'sales.hot_alert.create_once'), 1);
  assert.equal(
    (await store.snapshot()).every((record) => record.status === 'succeeded'),
    true,
  );
});

test('succeeded create-once records but never applies a later changed state', async () => {
  const initialPlan = planFixture('lead-hot.json');
  const changedPlan = planFixture(
    'lead-hot.json',
    aiOutput({ purchase_intent: 1 }),
  );
  const store = new InMemoryEffectStore();
  const adapters = fakeAdapters();

  await executeActionPlan(initialPlan, { store, adapters });
  const changedResult = await executeActionPlan(changedPlan, { store, adapters });

  assert.equal(invocationCount(adapters, 'sales.hot_alert.create_once'), 1);
  const initialAlert = initialPlan.effects.find(
    (effect) => effect.effect_type === 'sales.hot_alert.create_once',
  );
  const changedAlert = changedPlan.effects.find(
    (effect) => effect.effect_type === 'sales.hot_alert.create_once',
  );
  const record = await store.get(initialAlert.effect_key);
  assert.equal(record.status, 'succeeded');
  assert.equal(record.applied_state_hash, createDesiredStateHash(initialAlert));
  assert.equal(record.desired_state_hash, createDesiredStateHash(changedAlert));
  assert.notEqual(record.applied_state_hash, record.desired_state_hash);
  assert.equal(
    changedResult.effects.find(
      (effect) => effect.effect_type === 'sales.hot_alert.create_once',
    ).execution_action,
    'suppressed_create_once',
  );
});

test('create-once stays succeeded when a changed desired state arrives during execution', async () => {
  const rawLead = readJson('examples/lead-hot.json');
  const normalizedLead = normalizeLead(rawLead);
  const initialPlan = planCommercialActions(
    normalizedLead,
    qualifyLead(rawLead, aiOutput()),
  );
  const changedPlan = planCommercialActions(
    normalizedLead,
    qualifyLead(rawLead, aiOutput({ purchase_intent: 1 })),
  );
  let releaseAlert;
  let announceAlertStarted;
  const alertStarted = new Promise((resolve) => {
    announceAlertStarted = resolve;
  });
  const alertGate = new Promise((resolve) => {
    releaseAlert = resolve;
  });
  const salesInvocations = [];
  const adapters = {
    crm: createFakeCrmAdapter(),
    sales: {
      async execute(effect) {
        salesInvocations.push(structuredClone(effect));
        announceAlertStarted();
        await alertGate;
        return {
          status: 'succeeded',
          external_reference: `fake:sales:${effect.effect_key}`,
        };
      },
    },
  };
  const store = new InMemoryEffectStore();
  const initialAlert = initialPlan.effects.find(
    (effect) => effect.effect_type === 'sales.hot_alert.create_once',
  );
  const changedAlert = changedPlan.effects.find(
    (effect) => effect.effect_type === 'sales.hot_alert.create_once',
  );

  const initialExecution = executeActionPlan(initialPlan, { store, adapters });
  await alertStarted;
  const concurrentChanged = await executeActionPlan(changedPlan, {
    store,
    adapters,
  });
  releaseAlert();
  await initialExecution;
  const resumedChanged = await executeActionPlan(changedPlan, { store, adapters });

  const alertRecord = await store.get(initialAlert.effect_key);
  assert.equal(concurrentChanged.execution_status, 'in_progress');
  assert.equal(resumedChanged.execution_status, 'succeeded');
  assert.equal(salesInvocations.length, 1);
  assert.equal(alertRecord.status, 'succeeded');
  assert.equal(
    alertRecord.applied_state_hash,
    createDesiredStateHash(initialAlert),
  );
  assert.equal(
    alertRecord.desired_state_hash,
    createDesiredStateHash(changedAlert),
  );
  assert.notEqual(
    alertRecord.applied_state_hash,
    alertRecord.desired_state_hash,
  );
  assert.equal(
    resumedChanged.effects.find(
      (effect) => effect.effect_type === 'sales.hot_alert.create_once',
    ).execution_action,
    'suppressed_create_once',
  );
});

test('unchanged upsert is suppressed but changed desired state re-executes', async () => {
  const rawLead = readJson('examples/lead-warm.json');
  const normalizedLead = normalizeLead(rawLead);
  const warmPlan = planCommercialActions(
    normalizedLead,
    qualifyLead(rawLead, aiOutput()),
  );
  const hotPlan = planCommercialActions(
    normalizedLead,
    qualifyLead(
      rawLead,
      aiOutput({
        purchase_intent: 8,
        problem_fit: 6,
        clarity: 3,
        urgency_evidence: 2,
      }),
    ),
  );
  const store = new InMemoryEffectStore();
  const adapters = fakeAdapters();

  await executeActionPlan(warmPlan, { store, adapters });
  await executeActionPlan(warmPlan, { store, adapters });
  await executeActionPlan(hotPlan, { store, adapters });

  const followUpInvocations = adapters.crm.invocations.filter(
    (invocation) => invocation.effect_type === 'crm.follow_up.upsert',
  );
  assert.equal(followUpInvocations.length, 2);
  assert.equal(followUpInvocations[0].payload.priority, 'normal');
  assert.equal(followUpInvocations[1].payload.priority, 'urgent');
  assert.equal(followUpInvocations[0].effect_key, followUpInvocations[1].effect_key);
  const record = await store.get(followUpInvocations[0].effect_key);
  assert.equal(record.attempt_count, 2);
  assert.equal(record.applied_state_hash, followUpInvocations[1].desired_state_hash);
});

test('retryable failure recovers on an explicit later execution', async () => {
  const plan = planFixture('lead-hot.json');
  const store = new InMemoryEffectStore();
  const adapters = fakeAdapters({
    crm: {
      faults: [
        {
          effect_type: 'crm.opportunity.upsert',
          attempt: 1,
          retryable: true,
          internal_error_code: 'simulated_crm_unavailable',
        },
      ],
    },
  });

  const first = await executeActionPlan(plan, { store, adapters });
  const second = await executeActionPlan(plan, { store, adapters });

  assert.equal(first.execution_status, 'failed_retryable');
  assert.equal(second.execution_status, 'succeeded');
  assert.equal(invocationCount(adapters, 'crm.lead.upsert'), 1);
  assert.equal(invocationCount(adapters, 'crm.opportunity.upsert'), 2);
  assert.equal(invocationCount(adapters, 'crm.follow_up.upsert'), 1);
  assert.equal(invocationCount(adapters, 'sales.hot_alert.create_once'), 1);
});

test('terminal failure is not retried automatically', async () => {
  const plan = planFixture('lead-hot.json');
  const store = new InMemoryEffectStore();
  const adapters = fakeAdapters({
    crm: {
      faults: [
        {
          effect_type: 'crm.lead.upsert',
          attempt: 1,
          retryable: false,
          internal_error_code: 'simulated_invalid_request',
        },
      ],
    },
  });

  const first = await executeActionPlan(plan, { store, adapters });
  const second = await executeActionPlan(plan, { store, adapters });

  assert.equal(first.execution_status, 'failed_terminal');
  assert.equal(second.execution_status, 'failed_terminal');
  assert.equal(invocationCount(adapters, 'crm.lead.upsert'), 1);
  assert.equal(adapters.sales.invocations.length, 0);
  assert.equal((await store.get(plan.effects[0].effect_key)).attempt_count, 1);
});

test('partial success is preserved and failed dependencies block downstream effects', async () => {
  const plan = planFixture('lead-hot.json');
  const store = new InMemoryEffectStore();
  const adapters = fakeAdapters({
    crm: {
      faults: [
        {
          effect_type: 'crm.opportunity.upsert',
          attempt: 1,
          retryable: true,
          internal_error_code: 'simulated_crm_unavailable',
        },
      ],
    },
  });

  const result = await executeActionPlan(plan, { store, adapters });
  const records = Object.fromEntries(
    (await store.snapshot()).map((record) => [record.effect_type, record]),
  );

  assert.equal(result.execution_status, 'failed_retryable');
  assert.equal(records['crm.lead.upsert'].status, 'succeeded');
  assert.equal(records['crm.opportunity.upsert'].status, 'failed_retryable');
  assert.equal(records['crm.follow_up.upsert'].status, 'blocked');
  assert.equal(records['sales.hot_alert.create_once'].status, 'blocked');
  assert.deepEqual(records['crm.follow_up.upsert'].blocked_by, [
    plan.effects[1].effect_key,
  ]);
  assert.equal(adapters.sales.invocations.length, 0);
});

test('HOT alert executes only after all required CRM effects succeed', async () => {
  const plan = planFixture('lead-hot.json');
  const store = new InMemoryEffectStore();
  const adapters = fakeAdapters({
    crm: {
      faults: [
        {
          effect_type: 'crm.follow_up.upsert',
          attempt: 1,
          retryable: true,
          internal_error_code: 'simulated_task_unavailable',
        },
      ],
    },
  });

  await executeActionPlan(plan, { store, adapters });
  assert.equal(adapters.sales.invocations.length, 0);

  await executeActionPlan(plan, { store, adapters });
  assert.equal(adapters.sales.invocations.length, 1);
  assert.equal(
    (await store.get(plan.effects[3].effect_key)).status,
    'succeeded',
  );
});

test('a new store deliberately loses prior process history', async () => {
  const plan = planFixture('lead-hot.json');
  const adapters = fakeAdapters();

  await executeActionPlan(plan, {
    store: new InMemoryEffectStore(),
    adapters,
  });
  await executeActionPlan(plan, {
    store: new InMemoryEffectStore(),
    adapters,
  });

  assert.equal(invocationCount(adapters, 'crm.lead.upsert'), 2);
  assert.equal(invocationCount(adapters, 'sales.hot_alert.create_once'), 2);
});

test('fake adapter fault injection is deterministic and observable', async () => {
  const plan = planFixture('lead-cold.json');
  const store = new InMemoryEffectStore();
  const adapters = fakeAdapters({
    crm: {
      faults: [
        {
          effect_type: 'crm.lead.upsert',
          attempt: 1,
          retryable: true,
          internal_error_code: 'simulated_first_attempt',
        },
      ],
    },
  });

  const first = await executeActionPlan(plan, { store, adapters });
  const second = await executeActionPlan(plan, { store, adapters });

  assert.equal(first.effects[0].internal_error_code, 'simulated_first_attempt');
  assert.equal(second.effects[0].status, 'succeeded');
  assert.equal(adapters.crm.invocations.length, 2);
  assert.deepEqual(
    adapters.crm.invocations.map((invocation) => invocation.attempt),
    [1, 2],
  );
});

test('thrown adapter details are sanitized in results and store records', async () => {
  const plan = planFixture('lead-cold.json');
  const store = new InMemoryEffectStore();
  const adapters = {
    crm: {
      async execute() {
        const error = new Error('SENSITIVE_SENTINEL_VALUE');
        error.headers = { Authorization: 'SENSITIVE_SENTINEL_VALUE' };
        throw error;
      },
    },
    sales: createFakeSalesAlertAdapter(),
  };

  const result = await executeActionPlan(plan, { store, adapters });
  const serialized = JSON.stringify({ result, records: await store.snapshot() });

  assert.equal(result.execution_status, 'failed_terminal');
  assert.equal(result.effects[0].internal_error_code, 'adapter_exception');
  assert.doesNotMatch(
    serialized,
    /SENSITIVE_SENTINEL_VALUE|Authorization|headers|stack|message/,
  );
});

test('fake adapters perform no network calls', async () => {
  const originalFetch = globalThis.fetch;
  let networkCalled = false;
  globalThis.fetch = async () => {
    networkCalled = true;
    throw new Error('network_not_allowed');
  };

  try {
    await executeActionPlan(planFixture('lead-hot.json'), {
      store: new InMemoryEffectStore(),
      adapters: fakeAdapters(),
    });
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(networkCalled, false);
});

test('invalid or incompatible ActionPlan is rejected before store or adapters', async () => {
  const plan = planFixture('lead-cold.json');
  plan.effects[0].payload.message = 'must not cross the boundary';
  const store = new InMemoryEffectStore();
  const adapters = fakeAdapters();

  await assert.rejects(
    executeActionPlan(plan, { store, adapters }),
    /valid ActionPlan/,
  );
  assert.deepEqual(await store.snapshot(), []);
  assert.equal(adapters.crm.invocations.length, 0);
});

test('skipped ActionPlan completes with zero effects and requires no store', async () => {
  const qualification = qualifyLead(
    readJson('examples/lead-invalid.json'),
    aiOutput(),
  );
  const skippedPlan = planCommercialActions(null, qualification);

  assert.deepEqual(await executeActionPlan(skippedPlan), {
    external_lead_id: null,
    execution_status: 'skipped',
    effects: [],
  });
});

test('schema-valid but forged effect identity is rejected before store mutation', async () => {
  const plan = planFixture('lead-cold.json');
  plan.effects[0].effect_key = `effect:v1:${'0'.repeat(64)}`;
  const store = new InMemoryEffectStore();
  const adapters = fakeAdapters();

  await assert.rejects(
    executeActionPlan(plan, { store, adapters }),
    /valid ActionPlan identity/,
  );
  assert.deepEqual(await store.snapshot(), []);
  assert.equal(adapters.crm.invocations.length, 0);
});

test('concurrent changed desired state never marks stale payload as newly applied', async () => {
  const rawLead = readJson('examples/lead-warm.json');
  const normalizedLead = normalizeLead(rawLead);
  const warmPlan = planCommercialActions(
    normalizedLead,
    qualifyLead(rawLead, aiOutput()),
  );
  const hotPlan = planCommercialActions(
    normalizedLead,
    qualifyLead(
      rawLead,
      aiOutput({
        purchase_intent: 8,
        problem_fit: 6,
        clarity: 3,
        urgency_evidence: 2,
      }),
    ),
  );
  let releaseLead;
  let announceLeadStarted;
  const leadStarted = new Promise((resolve) => {
    announceLeadStarted = resolve;
  });
  const leadGate = new Promise((resolve) => {
    releaseLead = resolve;
  });
  const crmInvocations = [];
  const crm = {
    async execute(effect, context) {
      crmInvocations.push({
        effect_type: effect.effect_type,
        payload: structuredClone(effect.payload),
        desired_state_hash: context.desired_state_hash,
      });
      if (effect.effect_type === 'crm.lead.upsert' && crmInvocations.length === 1) {
        announceLeadStarted();
        await leadGate;
      }
      return {
        status: 'succeeded',
        external_reference: `fake:crm:${effect.effect_key}`,
      };
    },
  };
  const adapters = { crm, sales: createFakeSalesAlertAdapter() };
  const store = new InMemoryEffectStore();

  const warmExecution = executeActionPlan(warmPlan, { store, adapters });
  await leadStarted;
  const concurrentHot = await executeActionPlan(hotPlan, { store, adapters });
  releaseLead();
  await warmExecution;

  const leadRecord = await store.get(warmPlan.effects[0].effect_key);
  assert.equal(concurrentHot.execution_status, 'in_progress');
  assert.equal(
    leadRecord.applied_state_hash,
    createDesiredStateHash(warmPlan.effects[0]),
  );
  assert.equal(
    leadRecord.desired_state_hash,
    createDesiredStateHash(hotPlan.effects[0]),
  );
  assert.equal(leadRecord.status, 'planned');
  assert.equal(
    crmInvocations.some(
      (invocation) =>
        invocation.effect_type === 'crm.follow_up.upsert' &&
        invocation.payload.priority === 'normal',
    ),
    false,
  );

  const resumedHot = await executeActionPlan(hotPlan, { store, adapters });
  assert.equal(resumedHot.execution_status, 'succeeded');
  assert.equal((await store.get(hotPlan.effects[0].effect_key)).status, 'succeeded');
});

test('executor rejects a cross-lead payload before any adapter invocation', async () => {
  const plan = planFixture('lead-hot.json');
  plan.effects[0].payload.external_lead_id = 'lead_other_example_001';
  const store = new InMemoryEffectStore();
  const adapters = fakeAdapters();

  await assert.rejects(
    executeActionPlan(plan, { store, adapters }),
    /semantically valid ActionPlan/,
  );
  assert.deepEqual(await store.snapshot(), []);
  assert.equal(adapters.crm.invocations.length, 0);
  assert.equal(adapters.sales.invocations.length, 0);
});

test('executor rejects a weakened HOT dependency graph before execution', async () => {
  const plan = planFixture('lead-hot.json');
  plan.effects[2].depends_on = [plan.effects[0].effect_key];
  const store = new InMemoryEffectStore();
  const adapters = fakeAdapters({
    crm: {
      faults: [
        {
          effect_type: 'crm.opportunity.upsert',
          attempt: 1,
          retryable: true,
          internal_error_code: 'review_failure',
        },
      ],
    },
  });

  await assert.rejects(
    executeActionPlan(plan, { store, adapters }),
    /semantically valid ActionPlan/,
  );
  assert.deepEqual(await store.snapshot(), []);
  assert.equal(adapters.crm.invocations.length, 0);
  assert.equal(adapters.sales.invocations.length, 0);
});

test('executor rejects every schema-valid cross-effect semantic mismatch', async () => {
  const semanticMutations = [
    {
      name: 'lead category',
      mutate(plan) {
        plan.effects[0].payload.lead_category = 'cold';
      },
    },
    {
      name: 'lead score arithmetic',
      mutate(plan) {
        plan.effects[0].payload.deterministic_score -= 1;
      },
    },
    {
      name: 'opportunity total score',
      mutate(plan) {
        plan.effects[1].payload.total_score += 1;
      },
    },
    {
      name: 'opportunity company',
      mutate(plan) {
        plan.effects[1].payload.company_name = 'Other Synthetic Company';
      },
    },
    {
      name: 'alert service interest',
      mutate(plan) {
        plan.effects[3].payload.service_interest = 'other';
      },
    },
  ];

  for (const candidate of semanticMutations) {
    const plan = planFixture('lead-hot.json');
    candidate.mutate(plan);
    const store = new InMemoryEffectStore();
    const adapters = fakeAdapters();

    await assert.rejects(
      executeActionPlan(plan, { store, adapters }),
      /semantically valid ActionPlan/,
      candidate.name,
    );
    assert.deepEqual(await store.snapshot(), [], candidate.name);
    assert.equal(adapters.crm.invocations.length, 0, candidate.name);
    assert.equal(adapters.sales.invocations.length, 0, candidate.name);
  }
});

test('executor snapshots the caller plan before its first asynchronous yield', async () => {
  const plan = planFixture('lead-cold.json');
  const snapshotPayload = structuredClone(plan.effects[0].payload);
  const snapshotHash = createDesiredStateHash({ payload: snapshotPayload });
  const store = new InMemoryEffectStore();
  const adapters = fakeAdapters();

  const execution = executeActionPlan(plan, { store, adapters });
  plan.effects[0].payload.email = 'mutated@example.example';
  await execution;

  const invocation = adapters.crm.invocations[0];
  const record = await store.get(plan.effects[0].effect_key);
  assert.deepEqual(invocation.payload, snapshotPayload);
  assert.equal(invocation.desired_state_hash, snapshotHash);
  assert.equal(record.applied_state_hash, snapshotHash);
  assert.notDeepEqual(plan.effects[0].payload, invocation.payload);
});

test('caller mutations while an adapter waits cannot alter later effects', async () => {
  const plan = planFixture('lead-hot.json');
  const snapshotFollowUp = structuredClone(plan.effects[2]);
  const snapshotHash = createDesiredStateHash(snapshotFollowUp);
  let releaseLead;
  let announceLeadStarted;
  const leadStarted = new Promise((resolve) => {
    announceLeadStarted = resolve;
  });
  const leadGate = new Promise((resolve) => {
    releaseLead = resolve;
  });
  const invocations = [];
  const crm = {
    async execute(effect, context) {
      invocations.push({
        effect_type: effect.effect_type,
        payload: structuredClone(effect.payload),
        desired_state_hash: context.desired_state_hash,
      });
      if (effect.effect_type === 'crm.lead.upsert') {
        announceLeadStarted();
        await leadGate;
      }
      return {
        status: 'succeeded',
        external_reference: `fake:crm:${effect.effect_key}`,
      };
    },
  };
  const store = new InMemoryEffectStore();

  const execution = executeActionPlan(plan, {
    store,
    adapters: { crm, sales: createFakeSalesAlertAdapter() },
  });
  await leadStarted;
  plan.effects[2].payload.priority = 'normal';
  plan.effects[2].payload.external_lead_id = 'lead_other_example_002';
  releaseLead();
  await execution;

  const followUpInvocation = invocations.find(
    (invocation) => invocation.effect_type === 'crm.follow_up.upsert',
  );
  const record = await store.get(snapshotFollowUp.effect_key);
  assert.deepEqual(followUpInvocation.payload, snapshotFollowUp.payload);
  assert.equal(followUpInvocation.desired_state_hash, snapshotHash);
  assert.equal(record.applied_state_hash, snapshotHash);
});

test('snapshot returns independent records and nested arrays', async () => {
  const store = new InMemoryEffectStore();
  const effect = planFixture('lead-cold.json').effects[0];
  const desiredStateHash = createDesiredStateHash(effect);
  await store.prepare(effect, desiredStateHash);
  await store.markBlocked(effect.effect_key, ['dependency:example']);

  const snapshot = await store.snapshot();
  snapshot[0].status = 'succeeded';
  snapshot[0].blocked_by.push('mutated');

  const record = await store.get(effect.effect_key);
  assert.equal(record.status, 'blocked');
  assert.deepEqual(record.blocked_by, ['dependency:example']);
});

test('a stale execution token cannot complete or fail a later state', async () => {
  const store = new InMemoryEffectStore();
  const effect = planFixture('lead-cold.json').effects[0];
  const desiredStateHash = createDesiredStateHash(effect);
  await store.prepare(effect, desiredStateHash);
  const claim = await store.claim(effect.effect_key);
  await store.markSucceeded(effect.effect_key, claim.execution_token);

  await assert.rejects(
    store.markFailed(effect.effect_key, claim.execution_token, {
      retryable: true,
      internal_error_code: 'stale_failure',
    }),
    /missing or stale/,
  );
  assert.equal((await store.get(effect.effect_key)).status, 'succeeded');
});

test('changed desired state after blocked remains blocked until a new claim', async () => {
  const store = new InMemoryEffectStore();
  const effect = planFixture('lead-cold.json').effects[0];
  const changed = structuredClone(effect);
  changed.payload.phone = '+1-202-555-0198';
  const initialHash = createDesiredStateHash(effect);
  const changedHash = createDesiredStateHash(changed);
  await store.prepare(effect, initialHash);
  await store.markBlocked(effect.effect_key, ['dependency:example']);

  const prepared = await store.prepare(changed, changedHash);
  assert.equal(prepared.status, 'blocked');
  assert.equal(prepared.desired_state_hash, changedHash);
  const claim = await store.claim(effect.effect_key, [], changedHash);
  assert.equal(claim.decision, 'execute');
});

test('changed desired state after retryable failure is used by the retry claim', async () => {
  const store = new InMemoryEffectStore();
  const effect = planFixture('lead-cold.json').effects[0];
  const changed = structuredClone(effect);
  changed.payload.phone = '+1-202-555-0198';
  const initialHash = createDesiredStateHash(effect);
  const changedHash = createDesiredStateHash(changed);
  await store.prepare(effect, initialHash);
  const firstClaim = await store.claim(effect.effect_key);
  await store.markFailed(effect.effect_key, firstClaim.execution_token, {
    retryable: true,
    internal_error_code: 'retryable_failure',
  });

  const prepared = await store.prepare(changed, changedHash);
  assert.equal(prepared.status, 'failed_retryable');
  assert.equal(prepared.desired_state_hash, changedHash);
  const retryClaim = await store.claim(effect.effect_key, [], changedHash);
  assert.equal(retryClaim.decision, 'execute');
  assert.equal((await store.get(effect.effect_key)).attempt_count, 2);
});

test('changed desired state after terminal failure is recorded but not claimed', async () => {
  const store = new InMemoryEffectStore();
  const effect = planFixture('lead-cold.json').effects[0];
  const changed = structuredClone(effect);
  changed.payload.phone = '+1-202-555-0198';
  const initialHash = createDesiredStateHash(effect);
  const changedHash = createDesiredStateHash(changed);
  await store.prepare(effect, initialHash);
  const firstClaim = await store.claim(effect.effect_key);
  await store.markFailed(effect.effect_key, firstClaim.execution_token, {
    retryable: false,
    internal_error_code: 'terminal_failure',
  });

  const prepared = await store.prepare(changed, changedHash);
  assert.equal(prepared.status, 'failed_terminal');
  assert.equal(prepared.desired_state_hash, changedHash);
  const terminalClaim = await store.claim(effect.effect_key, [], changedHash);
  assert.equal(terminalClaim.decision, 'terminal');
  assert.equal((await store.get(effect.effect_key)).attempt_count, 1);
});

test('adapter receives only sanitized successful dependency results', async () => {
  const plan = planFixture('lead-hot.json');
  const store = new InMemoryEffectStore();
  const observed = [];
  const adapters = {
    crm: {
      async execute(effect) {
        const object = {
          'crm.lead.upsert': 'contacts',
          'crm.opportunity.upsert': 'deals',
          'crm.follow_up.upsert': 'tasks',
        }[effect.effect_type];
        return {
          status: 'succeeded',
          external_reference: `hubspot:${object}:12345`,
        };
      },
    },
    sales: {
      async execute(_effect, context) {
        observed.push(structuredClone(context));
        return {
          status: 'succeeded',
          external_reference: 'slack:messages:C12345678:1234567890.123456',
        };
      },
    },
  };

  await executeActionPlan(plan, { store, adapters });

  assert.deepEqual(observed[0].dependency_results, [
    {
      effect_type: 'crm.lead.upsert',
      external_reference: 'hubspot:contacts:12345',
    },
    {
      effect_type: 'crm.opportunity.upsert',
      external_reference: 'hubspot:deals:12345',
    },
    {
      effect_type: 'crm.follow_up.upsert',
      external_reference: 'hubspot:tasks:12345',
    },
  ]);
  for (const result of observed[0].dependency_results) {
    assert.deepEqual(Object.keys(result).sort(), [
      'effect_type',
      'external_reference',
    ]);
  }
});

test('unsafe dependency references are omitted from adapter context', async () => {
  const plan = planFixture('lead-hot.json');
  const store = new InMemoryEffectStore();
  let alertContext;
  const adapters = {
    crm: {
      async execute(effect) {
        return {
          status: 'succeeded',
          external_reference:
            effect.effect_type === 'crm.lead.upsert'
              ? 'unsafe reference with spaces and secret'
              : `hubspot:${effect.effect_type}:123`,
        };
      },
    },
    sales: {
      async execute(_effect, context) {
        alertContext = context;
        return { status: 'succeeded', external_reference: null };
      },
    },
  };

  await executeActionPlan(plan, { store, adapters });

  assert.equal(alertContext.dependency_results.length, 2);
  assert.equal(JSON.stringify(alertContext).includes('secret'), false);
});

test('dependency context uses the atomic claim snapshot after dependency state changes', async () => {
  const plan = planFixture('lead-hot.json');
  const backingStore = new InMemoryEffectStore();
  const leadEffect = plan.effects[0];
  const changedLeadEffect = structuredClone(leadEffect);
  changedLeadEffect.payload.phone = '+1-202-555-0198';
  let alertContext;

  const store = {
    prepare: (...args) => backingStore.prepare(...args),
    get: (...args) => backingStore.get(...args),
    markSucceeded: (...args) => backingStore.markSucceeded(...args),
    markFailed: (...args) => backingStore.markFailed(...args),
    markBlocked: (...args) => backingStore.markBlocked(...args),
    async claim(...args) {
      const claim = await backingStore.claim(...args);
      if (
        args[0] === plan.effects[3].effect_key &&
        claim.decision === 'execute'
      ) {
        assert.deepEqual(Object.keys(claim).sort(), [
          'decision',
          'dependency_results',
          'execution_token',
        ]);
        for (const dependency of claim.dependency_results) {
          assert.deepEqual(Object.keys(dependency).sort(), [
            'effect_type',
            'external_reference',
          ]);
        }
        await backingStore.prepare(
          changedLeadEffect,
          createDesiredStateHash(changedLeadEffect),
        );
        assert.equal(
          (await backingStore.get(leadEffect.effect_key)).status,
          'planned',
        );
      }
      return claim;
    },
  };
  const adapters = {
    crm: {
      async execute(effect) {
        const object = {
          'crm.lead.upsert': 'contacts',
          'crm.opportunity.upsert': 'deals',
          'crm.follow_up.upsert': 'tasks',
        }[effect.effect_type];
        return {
          status: 'succeeded',
          external_reference: `hubspot:${object}:12345`,
        };
      },
    },
    sales: {
      async execute(_effect, context) {
        alertContext = structuredClone(context);
        return {
          status: 'succeeded',
          external_reference: 'slack:messages:C12345678:1234567890.123456',
        };
      },
    },
  };

  await executeActionPlan(plan, { store, adapters });

  assert.deepEqual(alertContext.dependency_results, [
    {
      effect_type: 'crm.lead.upsert',
      external_reference: 'hubspot:contacts:12345',
    },
    {
      effect_type: 'crm.opportunity.upsert',
      external_reference: 'hubspot:deals:12345',
    },
    {
      effect_type: 'crm.follow_up.upsert',
      external_reference: 'hubspot:tasks:12345',
    },
  ]);
});

test('hostile claim snapshots fail closed without leaking or invoking accessors', async () => {
  const plan = planFixture('lead-hot.json');
  const backingStore = new InMemoryEffectStore();
  let accessorInvoked = false;
  let alertContext;
  const hostileResult = { effect_type: 'crm.lead.upsert' };
  Object.defineProperty(hostileResult, 'external_reference', {
    enumerable: true,
    get() {
      accessorInvoked = true;
      throw new Error('simulated-secret-provider-body');
    },
  });
  const store = {
    prepare: (...args) => backingStore.prepare(...args),
    get: (...args) => backingStore.get(...args),
    markSucceeded: (...args) => backingStore.markSucceeded(...args),
    markFailed: (...args) => backingStore.markFailed(...args),
    markBlocked: (...args) => backingStore.markBlocked(...args),
    async claim(...args) {
      const claim = await backingStore.claim(...args);
      if (
        args[0] === plan.effects[3].effect_key &&
        claim.decision === 'execute'
      ) {
        claim.dependency_results = [hostileResult];
      }
      return claim;
    },
  };
  const adapters = {
    crm: {
      async execute(effect) {
        return {
          status: 'succeeded',
          external_reference: `hubspot:${effect.effect_type}:123`,
        };
      },
    },
    sales: {
      async execute(_effect, context) {
        alertContext = context;
        return { status: 'succeeded', external_reference: null };
      },
    },
  };

  await executeActionPlan(plan, { store, adapters });

  assert.equal(accessorInvoked, false);
  assert.deepEqual(alertContext.dependency_results, []);
  assert.equal(JSON.stringify(alertContext).includes('secret'), false);
});
