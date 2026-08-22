# Internal normalized lead contract

## Purpose

After a raw lead passes `lead-input.schema.json`, `normalizeLead` converts it to
one complete canonical object described by
[`../schemas/normalized-lead.schema.json`](../schemas/normalized-lead.schema.json).
Only validated data reaches this step.
Passing the source schema is not sufficient when `external_lead_id` was omitted:
the ingestion boundary must also supply a stable identity before normalization.

## Canonical representation

The normalized object contains each accepted lead field exactly once:

```text
external_lead_id          required stable string; assigned by ingestion
source                    canonical ingress enum
submitted_at              canonical UTC ISO-8601 timestamp; generated if absent
first_name                trimmed string
last_name                 trimmed string or null
email                     trimmed lowercase email
phone                     trimmed string or null
company_name              trimmed string
company_size              input enum or unknown
website                   trimmed URI or null
country                   trimmed string or null
service_interest          canonical service enum
budget_usd                non-negative number or null
monthly_leads             non-negative integer or null
timeframe                 canonical timeframe enum
decision_role             input enum or unknown
current_crm               trimmed string or null
current_automation_tool   trimmed string or null
message                   trimmed string
preferred_language        es, en, or null
consent_to_contact        boolean
utm_source                trimmed string or null
utm_campaign              trimmed string or null
```

Missing optional strings and numeric values become `null`. Missing
`company_size` and `decision_role` become `unknown` because those enumerations
define that value explicitly.

Enums and numeric types must already satisfy the ingress schema; normalization
does not silently repair an invalid payload.

## Generated fields and determinism

- Existing `external_lead_id` is trimmed and preserved.
- `normalizeLead` never generates identity. If source data lacks an ID, the
  ingestion boundary must assign one exactly once and pass it explicitly as
  `externalLeadId`; retries must reuse that same value.
- Existing `submitted_at` is canonicalized to UTC.
- If absent, the current time is used.

The clock is injectable for deterministic tests. Published fixtures already
contain stable identities and timestamps.

## Idempotency contract

`external_lead_id` is the sole future idempotency key. The pipeline exposes the
same value as `idempotency_key` so the intended identity is explicit.

Generating a new ID independently for each retry is prohibited. Persistence and
duplicate suppression remain future concerns, but identity stability is an
ingestion responsibility before any side effect occurs.

Block 5 does not store keys, detect prior executions, lock concurrent requests,
or suppress side effects. Those behaviors require a later persistence design.

## Final qualification result

A completed qualification has this exact top-level shape:

```json
{
  "external_lead_id": "lead_demo_warm_001",
  "idempotency_key": "lead_demo_warm_001",
  "validation_status": "valid",
  "validation_errors": [],
  "deterministic_score": 56,
  "ai_components": {
    "purchase_intent": 7,
    "problem_fit": 6,
    "clarity": 3,
    "urgency_evidence": 2
  },
  "ai_score": 18,
  "effective_ai_score": 18,
  "total_score": 74,
  "lead_category": "warm",
  "confidence": 0.9,
  "rationale": "Brief factual justification.",
  "ai_validation_status": "valid",
  "ai_validation_errors": [],
  "ai_policy_status": "valid",
  "ai_diagnostic": {
    "status": "success",
    "stage": "qualification",
    "internal_error_code": "success",
    "provider_http_status": null,
    "provider_error_type": null,
    "provider_error_code": null,
    "provider_response_status": "completed",
    "retryable": false,
    "token_usage": null
  },
  "processing_status": "completed"
}
```

`ai_policy_status` is one of:

- `valid`: valid AI output at or above the confidence threshold;
- `low_confidence`: valid AI output whose derived score is not applied;
- `invalid_ai_output`: invalid AI output; deterministic scoring continues;
- `provider_error`: the provider/simulator failed before returning output;
- `not_run`: input rejection prevented AI processing.

Provider errors never expose exception messages or stack traces in the commercial
result. They contribute zero AI points while deterministic qualification completes.
`ai_diagnostic` contains only allowlisted status metadata; its exact taxonomy is
documented in `openai-integration.md`.

## Rejected result

Invalid raw input stops the pipeline immediately:

```json
{
  "external_lead_id": null,
  "idempotency_key": null,
  "validation_status": "invalid",
  "validation_errors": [{ "field": "email", "code": "INVALID_FORMAT" }],
  "deterministic_score": null,
  "ai_components": null,
  "ai_score": null,
  "effective_ai_score": null,
  "total_score": null,
  "lead_category": null,
  "confidence": null,
  "rationale": null,
  "ai_validation_status": "not_run",
  "ai_validation_errors": [],
  "ai_policy_status": "not_run",
  "ai_diagnostic": {
    "status": "not_run",
    "stage": "input_validation",
    "internal_error_code": "not_run",
    "provider_http_status": null,
    "provider_error_type": null,
    "provider_error_code": null,
    "provider_response_status": null,
    "retryable": false,
    "token_usage": null
  },
  "processing_status": "rejected"
}
```

No commercial score or category is invented for rejected input.
