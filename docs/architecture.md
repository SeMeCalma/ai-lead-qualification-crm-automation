# Architecture

## Qualification pipeline

```text
Lead
  |
  v
Executable input validation
  |
  v
Internal normalization
  |
  v
Deterministic scoring (application code, 0-75)
  |
  v
Safe AI input builder (qualitative allowlist, no PII)
  |
  v
[local simulator OR OpenAI Responses API OR local Ollama Chat API]
  |
  v
Structured qualitative components (model output, 0-10/8/4/3)
  |
  v
Schema validation (fail closed)
  |
  v
Application derives ai_score (0-25)
  |
  v
Confidence gate (threshold 0.60)
  |
  v
effective_ai_score (0-25)
  |
  v
Application derives total_score (0-100)
  |
  v
Application derives Hot/Warm/Cold
  |
  v
Auditable qualification result
```

The model evaluates. The application scores. The application decides.

## Trust boundaries

- Lead data is validated by the inbound lead contract before scoring.
- Invalid lead input is rejected before normalization, scoring, AI preparation,
  or classification.
- Only allowlisted qualitative lead fields may cross the future AI boundary.
- The lead message is untrusted data and may contain prompt-injection attempts.
- Model output is untrusted until the complete structured response passes local
  validation.
- Invalid AI output adds zero points and cannot prevent deterministic scoring.
- Provider failure, invalid output, low confidence, and valid output remain
  distinct auditable states; provider exception details are not exposed.
- Diagnostics cross boundaries only through an allowlisted structure containing
  stage, internal code, safe numeric/status metadata, retryability, and optional
  numeric token counters. Raw SDK errors never cross into qualification results.
- Only `classifyTotalScore` decides `cold`, `warm`, or `hot`.
- Ingestion must assign `external_lead_id` once before normalization and reuse it
  across retries. It is the logical idempotency key. Duplicate suppression is
  implemented only inside one process through `InMemoryEffectStore`; durable
  duplicate suppression is not implemented.

`qualification.js` is the single authoritative route for AI-output validation,
derived AI scoring, the confidence gate, total scoring, and classification.
`pipeline.js` only validates/normalizes input, prepares safe AI data, captures the
provider outcome, and delegates qualification. Its asynchronous provider path
depends on the small `evaluateLead(safeAiInput)` interface, not on a provider SDK.

`providers/openai-provider.js` is the only module coupled to the OpenAI SDK. It
loads the versioned prompts, reuses the authoritative AI-output schema, and
sanitizes provider failures. `providers/ollama-provider.js` uses the same prompts,
schema, interface, and diagnostics with a loopback-only native HTTP adapter.
`providers/ollama-schema.js` derives its transport schema in memory from the
authoritative contract and removes only the explicitly demonstrated unsupported
`properties.rationale.pattern` keyword. Ollama output is still validated locally
against the complete authoritative schema before scoring or qualification. Both
real inference paths are opt-in and are never used by `npm test` or the local
demo. No CRM, messaging, n8n, database, or persistent integration is active.

## Commercial action planning

The next local boundary consumes only a validated normalized lead and the final
application qualification:

```text
Auditable qualification result
  + validated normalized lead
  |
  v
Pure commercial action planner
  |
  v
Validated ActionPlan with deterministic effect identities
  |
  v
Private execution snapshot
  |
  v
Structural + semantic ActionPlan validation
  |
  v
Local effect executor
  |
  v
Replaceable effect-store interface
  |
  v
EffectStore implementation
  |-- Process-scoped InMemoryEffectStore
  `-- Durable PostgresEffectStore
  |
  v
Fake provider-neutral CRM and sales-alert adapters
```

`action-planner.js` is pure and performs no I/O. It verifies deterministic score,
total score, category, and logical identity before applying the closed policy in
`action-plan.schema.json`. Provider output cannot be passed directly to this
boundary and no LLM adapter participates in planning.

`action-policy.js` is the authoritative executable policy-v1 matrix for effect
types, operations, order, exact dependencies, and follow-up priority.
`action-plan.schema.json` owns structural validation and closed payload shapes;
`action-plan-validation.js` owns cross-field identity, score, category, and
dependency consistency. The executor uses both against a private deep snapshot
and never executes directly from a caller-owned object.

The CRM payload is explicitly allowlisted. Free-form `message`, rationale,
qualitative components, confidence, provider/model data, prompts, tokens, and
diagnostics never enter an effect payload. `consent_to_contact` is data only and
has no action semantics in policy v1.

Effect keys are stable SHA-256 identities derived from the effect identity
version, `external_lead_id`, and effect type. The local executor uses a
replaceable asynchronous store interface to claim effects, enforce dependencies,
retain partial successes, and suppress duplicates within one store instance.
Upsert payloads have a separate canonical `desired_state_hash`, so changed state
reuses the effect identity and is executed again.

The in-memory implementation remains process-scoped. The optional PostgreSQL
implementation persists the ledger and uses short transactions, row locks,
execution tokens, and expiring leases for cross-process claims. It never keeps a
transaction open while an adapter runs. PostgreSQL does not close the crash
window between provider success and `markSucceeded`, so there is no exactly-once
guarantee. There is still no scheduled retry, background worker, outbox,
rollback, application HTTP endpoint, or real external adapter. See
`effect-execution.md` and `postgres-effect-store.md`.
