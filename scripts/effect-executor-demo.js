const fs = require('node:fs');
const path = require('node:path');

const { planCommercialActions } = require('../src/action-planner');
const { executeActionPlan } = require('../src/effect-executor');
const {
  createFakeCrmAdapter,
  createFakeSalesAlertAdapter,
} = require('../src/fake-effect-adapters');
const { InMemoryEffectStore } = require('../src/in-memory-effect-store');
const { normalizeLead } = require('../src/lead-input');
const { qualifyLead } = require('../src/pipeline');

const root = path.join(__dirname, '..');
const readLead = (name) =>
  JSON.parse(
    fs.readFileSync(path.join(root, 'examples', `lead-${name}.json`), 'utf8'),
  );

const zeroAiOutput = {
  purchase_intent: 0,
  problem_fit: 0,
  clarity: 0,
  urgency_evidence: 0,
  confidence: 0.9,
  rationale: 'Simulación factual sin puntos.',
};

const hotTransitionAiOutput = {
  purchase_intent: 8,
  problem_fit: 6,
  clarity: 3,
  urgency_evidence: 2,
  confidence: 0.9,
  rationale: 'Simulación factual de diecinueve puntos.',
};

function createPlan(lead, output) {
  return planCommercialActions(
    normalizeLead(lead),
    qualifyLead(lead, output),
  );
}

function createAdapters(options = {}) {
  return {
    crm: createFakeCrmAdapter(options.crm),
    sales: createFakeSalesAlertAdapter(options.sales),
  };
}

function invocationCounts(adapters) {
  const counts = {};
  for (const invocation of [
    ...adapters.crm.invocations,
    ...adapters.sales.invocations,
  ]) {
    counts[invocation.effect_type] = (counts[invocation.effect_type] ?? 0) + 1;
  }
  return counts;
}

async function normalAndDuplicate() {
  const store = new InMemoryEffectStore();
  const adapters = createAdapters();
  const plan = createPlan(readLead('hot'), zeroAiOutput);
  const first = await executeActionPlan(plan, { store, adapters });
  const second = await executeActionPlan(plan, { store, adapters });
  return {
    first_status: first.execution_status,
    second_status: second.execution_status,
    second_actions: second.effects.map((effect) => effect.execution_action),
    invocation_counts: invocationCounts(adapters),
  };
}

async function retryableRecovery() {
  const store = new InMemoryEffectStore();
  const adapters = createAdapters({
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
  const plan = createPlan(readLead('hot'), zeroAiOutput);
  const first = await executeActionPlan(plan, { store, adapters });
  const second = await executeActionPlan(plan, { store, adapters });
  return {
    first_status: first.execution_status,
    second_status: second.execution_status,
    first_effect_states: first.effects.map((effect) => ({
      effect_type: effect.effect_type,
      status: effect.status,
    })),
    invocation_counts: invocationCounts(adapters),
  };
}

async function warmToHot() {
  const lead = readLead('warm');
  const warmPlan = createPlan(lead, zeroAiOutput);
  const hotPlan = createPlan(lead, hotTransitionAiOutput);
  const store = new InMemoryEffectStore();
  const adapters = createAdapters();

  await executeActionPlan(warmPlan, { store, adapters });
  const transition = await executeActionPlan(hotPlan, { store, adapters });
  const repeatedHot = await executeActionPlan(hotPlan, { store, adapters });
  return {
    transition_status: transition.execution_status,
    repeated_hot_status: repeatedHot.execution_status,
    follow_up_priorities: adapters.crm.invocations
      .filter((invocation) => invocation.effect_type === 'crm.follow_up.upsert')
      .map((invocation) => invocation.payload.priority),
    hot_alert_invocations:
      invocationCounts(adapters)['sales.hot_alert.create_once'] ?? 0,
  };
}

async function newStoreHistoryLoss() {
  const adapters = createAdapters();
  const plan = createPlan(readLead('hot'), zeroAiOutput);
  await executeActionPlan(plan, {
    store: new InMemoryEffectStore(),
    adapters,
  });
  await executeActionPlan(plan, {
    store: new InMemoryEffectStore(),
    adapters,
  });
  return { invocation_counts: invocationCounts(adapters) };
}

async function main() {
  const report = {
    notice: 'Process-scoped in-memory idempotency; not durable idempotency.',
    scenarios: {
      normal_and_duplicate: await normalAndDuplicate(),
      retryable_recovery: await retryableRecovery(),
      warm_to_hot: await warmToHot(),
      new_store_history_loss: await newStoreHistoryLoss(),
    },
  };
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

if (require.main === module) {
  main().catch(() => {
    process.stderr.write('{"internal_error_code":"effect_demo_failed"}\n');
    process.exitCode = 1;
  });
}

module.exports = { main };
