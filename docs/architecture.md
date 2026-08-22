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
  across retries. It is exposed as the future idempotency key, but no state is
  persisted and duplicates are not yet suppressed.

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
