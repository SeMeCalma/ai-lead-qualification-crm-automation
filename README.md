# AI Lead Qualification & CRM Automation

An end-to-end sales automation case study for receiving inbound B2B leads,
validating their data, applying explainable qualification rules, and preparing
them for later CRM and communication workflows.

## Status

Sprint 0 provides the complete local fixture-based qualification pipeline.
Sprint 1 adds isolated, opt-in OpenAI and local Ollama providers using Structured
Outputs. Sprint 2 adds an optional durable PostgreSQL effect ledger plus
isolated, explicitly opt-in HubSpot CRM and Slack HOT-alert adapters. Controlled
Developer Test Account validation succeeded for WARM Contact/Task and HOT
Contact/Deal/Task flows with their required Contact associations. Controlled
delivery to the isolated Slack workspace also succeeded and persisted its
create-once reference. Identical reruns were suppressed by the ledger. Normal
tests and default demos still make no model or commercial calls.
Gmail, email, and n8n remain out of scope.

The Ollama path has completed a real local end-to-end test. The OpenAI path is
implemented and reached the Responses API, but its authorized real test was
blocked by HTTP 429 `insufficient_quota`; it has not yet completed a successful
end-to-end provider evaluation.

Current deliverables:

- JSON Schema for the inbound lead payload;
- concise contract documentation;
- synthetic fixtures for the initial scenarios;
- standalone deterministic scoring with a 75-point maximum;
- code-derived qualitative AI scoring, fail-closed validation, and confidence handling;
- versioned prompt templates with an explicit prompt-injection boundary;
- executable input validation and a canonical normalized lead contract;
- Draft 2020-12 runtime validation with schemas as the structural source of truth;
- local end-to-end qualification with auditable fallback states;
- pure commercial action planning with a closed HOT/WARM/COLD policy;
- deterministic effect identities and an explicit CRM-safe payload boundary;
- local dependency-aware effect execution with fake adapters;
- process-scoped in-memory duplicate suppression and retry state;
- optional durable PostgreSQL claims, leases, retries, and duplicate suppression;
- explicit, audited administrative recovery for one terminal PostgreSQL effect;
- versioned HubSpot Contact/Deal/Task mapping and an opt-in CRM runner;
- automated tests for every scoring threshold and category boundary;
- safe environment-variable templates with local secrets excluded from Git;
- isolated provider adapters and opt-in integration/evaluation commands.

## Repository structure

```text
.
|-- README.md
|-- .env.example
|-- .gitignore
|-- package.json
|-- package-lock.json
|-- compose.postgres.yml
|-- migrations/
|   |-- 001_create_effect_ledger.sql
|   `-- 002_create_effect_recovery_events.sql
|-- assets/
|   |-- demo/
|   `-- screenshots/
|-- docs/
|   |-- ai-output-contract.md
|   |-- action-planning.md
|   |-- architecture.md
|   |-- data-contract.md
|   |-- effect-execution.md
|   |-- hubspot-integration.md
|   |-- normalized-lead-contract.md
|   |-- ollama-integration.md
|   |-- openai-integration.md
|   |-- postgres-effect-store.md
|   `-- scoring.md
|-- examples/
|   |-- lead-cold.json
|   |-- lead-duplicate.json
|   |-- lead-hot.json
|   |-- lead-invalid.json
|   `-- lead-warm.json
|-- schemas/
|   |-- ai-output.schema.json
|   |-- action-plan.schema.json
|   |-- lead-input.schema.json
|   `-- normalized-lead.schema.json
|-- prompts/
|   |-- lead-qualification.system.md
|   `-- lead-qualification.user.md
|-- src/
|   |-- ai-input.js
|   |-- action-plan-validation.js
|   |-- action-planner.js
|   |-- action-policy.js
|   |-- ai-diagnostics.js
|   |-- ai-output.js
|   |-- ai-prompt.js
|   |-- lead-input.js
|   |-- llm-integration-report.js
|   |-- effect-executor.js
|   |-- fake-effect-adapters.js
|   |-- hubspot-adapter.js
|   |-- hubspot-client.js
|   |-- hubspot-config.js
|   |-- hubspot-mapping.js
|   |-- in-memory-effect-store.js
|   |-- pipeline.js
|   |-- postgres-config.js
|   |-- postgres-effect-recovery.js
|   |-- postgres-effect-store.js
|   |-- postgres-migrations.js
|   |-- providers/
|   |   |-- ollama-provider.js
|   |   |-- ollama-schema.js
|   |   `-- openai-provider.js
|   |-- qualification.js
|   |-- schema-validation.js
|   |-- structured-input.js
|   `-- scoring.js
|-- scripts/
|   |-- demo.js
|   |-- effect-executor-demo.js
|   |-- hubspot-integration.js
|   |-- ollama-evaluation.js
|   |-- ollama-integration.js
|   |-- openai-integration.js
|   |-- postgres-effect-demo.js
|   `-- postgres-migrate.js
|-- tests/
|   |-- fixtures/ai/
|   |-- fixtures/leads/
|   |-- ai-input.test.js
|   |-- action-planner.test.js
|   |-- ai-diagnostics.test.js
|   |-- ai-output.test.js
|   |-- ai-scoring-integration.test.js
|   |-- demo.test.js
|   |-- effect-executor-demo.test.js
|   |-- effect-executor.test.js
|   |-- lead-input.test.js
|   |-- openai-provider.test.js
|   |-- openai-integration-report.test.js
|   |-- ollama-provider.test.js
|   |-- ollama-schema.test.js
|   |-- ollama-evaluation.test.js
|   |-- pipeline.test.js
|   |-- postgres-config.test.js
|   |-- prompts.test.js
|   |-- schema-parity.test.js
|   |-- scoring-cases.json
|   |-- scoring.test.js
|   `-- integration/
|       `-- postgres-effect-store.integration.js
`-- workflows/
```

## Local verification

Run the complete local test suite with:

```powershell
npm test
```

Run the synthetic local pipeline demo with:

```powershell
npm run demo
```

The demo prints only the lead ID, deterministic score, derived AI scores, total,
category, and processing status. It does not print names, email addresses, phone
numbers, company names, or messages.

Run the synthetic local effect-execution demo with:

```powershell
npm run demo:effects
```

It uses only the pure planner, an in-memory store, and fake adapters. It makes no
network or model calls and prints no PII or effect payloads.

The durable PostgreSQL path is opt-in and requires only the local Compose
service:

```powershell
npm run db:postgres:up
npm run test:postgres
npm run demo:postgres
```

`npm test` never connects to PostgreSQL. The durable demo executes with fake
adapters, recreates the Node pool/store, and demonstrates that the second
process observes and suppresses the first process's successes. PostgreSQL does
not provide exactly-once delivery across the external-provider crash window.
See `docs/postgres-effect-store.md`.

The real provider test is intentionally separate and must never be included in
`npm test`:

```powershell
npm run test:openai
```

This command loads the ignored local `.env`, may consume OpenAI credits, and must
only be run explicitly after authorization. See `docs/openai-integration.md`.

The Ollama inference test is also explicit and is never part of `npm test`:

```powershell
npm run test:ollama
```

It uses the installed local model configured by `OLLAMA_MODEL`. See
`docs/ollama-integration.md`.

The HubSpot write runner is also opt-in and must not be executed without
separate authorization and a manually prepared synthetic-only account setup:

```powershell
npm run test:hubspot
npm run test:hubspot:hot
```

`HUBSPOT_ALLOW_REAL_WRITES=false` and `SLACK_ALLOW_REAL_WRITES=false` are the
safe defaults. Each switch may become `true` only for its separately authorized
single-provider run and must be returned to `false` afterward.

`test:hubspot` is fixed to `examples/lead-warm.json`.
`test:hubspot:hot` is separately fixed to `examples/lead-hot-hubspot.json` and
requires explicit Deal pipeline and stage IDs. Neither command accepts a path,
lead identity, or category from the CLI. Both require the durable PostgreSQL
store and print only sanitized results. Before creating the pool, plan, adapter,
or executor, they verify through HubSpot account-info that the authenticated
Service Key belongs to the explicitly configured `HUBSPOT_EXPECTED_PORTAL_ID`.
The HOT runner additionally verifies by GET that the configured stage belongs
to the configured active Deal pipeline. Required custom properties are never
created automatically. See `docs/hubspot-integration.md`.

The Slack HOT-alert runner is separately opt-in and requires explicit
authorization:

```powershell
npm run test:slack:hot
```

It is fixed to `examples/lead-hot-hubspot.json` and the canonical HOT alert
identity. Channel and Team ID come only from validated configuration. Before
opening PostgreSQL, `auth.test` must confirm the expected workspace. The runner
then requires the three CRM effects to be durably succeeded and configures only
the sales adapter. It never performs administrative recovery. See
`docs/slack-integration.md`.

The local calibration/evaluation runner is separately opt-in:

```powershell
npm run eval:ollama
```

It performs five sequential observations for each synthetic HOT, WARM, and COLD
fixture. Sanitized concrete results are written to a Git-ignored local artifact;
only the runner, methodology, and unit-tested aggregation logic are versioned.

The initial observation used local `qwen3.5:9b`: 15 runs total (5 HOT, 5 WARM,
5 COLD), 100% authoritative-schema validation success, and zero observed
variance in AI scores and qualitative components within each fixture. This is a
small evaluation over three synthetic fixtures. It is not evidence of
generalization and must not be interpreted as a general benchmark of Qwen.

## Safety and scope

All examples are synthetic and use the reserved `.example` top-level domain.
Never commit API keys, OAuth credentials, access or refresh tokens, Slack
webhook URLs, or real customer data.

The provider can evaluate components but cannot provide an aggregate score or
select a lead category. Provider failures add zero AI points and preserve the
deterministic qualification path.

The local action planner can only consume the final application qualification.
Its plan may be executed through fake adapters or the separately authorized
HubSpot adapter. HubSpot cannot add policy and cannot receive the lead message,
AI rationale/components/confidence, diagnostics, prompts, or token usage. A
Slack sales-alert adapter exists behind its separate opt-in runner. The HOT
HubSpot runner still does not configure it and leaves the alert fail-closed as
`adapter_not_configured`; the Slack runner never configures a CRM adapter and
can proceed only after the CRM effects are durably succeeded.

A successful dependent claim returns the sanitized dependency references
captured by the store during the same atomic observation. The executor passes
that snapshot to the adapter without rereading dependencies after claim.

The in-memory store provides process-scoped duplicate suppression only. The
optional PostgreSQL store provides a durable ledger and cross-process atomic
claims, but the project still does not claim exactly-once external delivery.
See `docs/effect-execution.md` and `docs/postgres-effect-store.md`.

`ajv` and `ajv-formats` validate the versioned Draft 2020-12 schemas locally.
The official `openai` SDK is used only behind its isolated opt-in provider. The
Ollama adapter uses Node's native `fetch` and adds no dependency. Durable effect
storage uses pinned `pg` with explicit SQL and no ORM.
