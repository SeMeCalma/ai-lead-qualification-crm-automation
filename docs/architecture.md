# Architecture

## Sprint 0 block 5 local pipeline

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
[simulated output; future provider not connected]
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
- Only `classifyTotalScore` decides `cold`, `warm`, or `hot`.
- Ingestion must assign `external_lead_id` once before normalization and reuse it
  across retries. It is exposed as the future idempotency key, but no state is
  persisted and duplicates are not yet suppressed.

`qualification.js` is the single authoritative route for AI-output validation,
derived AI scoring, the confidence gate, total scoring, and classification.
`pipeline.js` only validates/normalizes input, prepares safe AI data, captures the
provider outcome, and delegates qualification.

No HTTP, provider SDK, credential, n8n workflow, or external integration is
active in this architecture.
