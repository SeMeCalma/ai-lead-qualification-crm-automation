# OpenAI provider boundary

Sprint 1 adds an opt-in OpenAI provider without moving scoring or commercial
decisions into the provider.

## Configuration

The local integration reads these variables from the process environment:

- `OPENAI_API_KEY`: required secret, used only to construct the SDK client;
- `OPENAI_MODEL`: required model identifier (`gpt-5.6-luna` initially);
- `OPENAI_TIMEOUT_MS`: positive integer in milliseconds (default `30000`).

The integration command uses Node's native `--env-file=.env` support. No dotenv
dependency is used. `.env` is ignored by Git and must never be logged or
versioned. The normal test suite neither loads `.env` nor creates a real client.

## Adapter contract

`createOpenAiProvider()` returns an object with one method:

```text
evaluateLead(safeAiInput) -> Promise<{ raw_output, provider_diagnostic }>
```

The adapter renders the versioned system and user prompts, calls the Responses
API, and requests strict Structured Outputs through `text.format`. It passes
`schemas/ai-output.schema.json` directly as the schema, so there is no second
provider-specific contract to keep synchronized.

The adapter returns the raw output text. Existing application validation parses
and validates that text again before deriving any score. The model supplies only
qualitative components, confidence, and a factual rationale.

On success the adapter also returns sanitized response metadata: the provider
response status and, when present, numeric input/output/total token counters.

## Failure policy

The adapter maps timeout, connection, authentication, permission, rate-limit,
client-request, server, incomplete-response, refusal, and malformed-response
conditions to safe internal error codes. Provider details, request bodies,
headers, API keys, and stack traces do not enter qualification results.

Both provider adapters share this exact diagnostic shape:

```json
{
  "status": "success | failure | not_run",
  "stage": "configuration | request_construction | transport_api | provider_response | structured_output_extraction | local_schema_validation | qualification | input_validation",
  "internal_error_code": "success",
  "provider_http_status": null,
  "provider_error_type": null,
  "provider_error_code": null,
  "provider_response_status": "completed",
  "retryable": false,
  "token_usage": {
    "input_tokens": 0,
    "output_tokens": 0,
    "total_tokens": 0
  }
}
```

Optional metadata is represented by `null` when unavailable. Token usage is
limited to non-negative integer counters. Provider error types, error codes, and
response statuses are allowlisted; arbitrary SDK strings are discarded.

The internal error taxonomy is:

| Code | Stage | Retryable by nature |
| --- | --- | --- |
| `configuration_error` | configuration | no |
| `request_construction_error` | request construction | no |
| `transport_error` | transport/API | yes |
| `timeout` | transport/API | yes |
| `authentication_error` | transport/API | no |
| `permission_error` | transport/API | no |
| `rate_limit_error` | transport/API | yes, except quota/spend exhaustion |
| `bad_request` | transport/API | no |
| `server_error` | transport/API | yes |
| `provider_refusal` | provider response | no |
| `incomplete_response` | provider response | yes |
| `empty_response` | structured output extraction | yes |
| `invalid_ai_output` | local schema validation | no |
| `schema_validation_error` | local schema validation | no |
| `success` | qualification | no |

`invalid_ai_output` identifies non-JSON or non-object structured output.
`schema_validation_error` identifies a parsed object that violates the local
authoritative schema. Neither case contributes AI points.

The SDK client has a 30-second default timeout. Automatic SDK retries are
disabled (`maxRetries: 0`) for this first integration so one pipeline execution
cannot silently issue multiple billable evaluations. A provider failure follows
the existing deterministic fallback:

```text
provider_error -> effective_ai_score = 0 -> deterministic qualification
```

## Commands

Offline unit suite (no network and no credits):

```powershell
npm test
```

Explicit real integration test (network and credits; run only with approval):

```powershell
npm run test:openai
```

The real test uses only `examples/lead-warm.json` and prints no lead PII.
Its report includes the safe diagnostic, structured components, confidence,
rationale, derived scores, deterministic score, final category, schema status,
and AI policy status. It never prints the request or raw SDK errors.

## Current verification status

The authorized real request reached the OpenAI Responses API using
`gpt-5.6-luna`, but the API returned HTTP 429 with the safe documented code
`insufficient_quota`. The application correctly completed through deterministic
fallback (`effective_ai_score = 0`). This verifies transport reachability and
fallback behavior, but it is not a successful end-to-end OpenAI evaluation.
Unit and mocked adapter coverage remains fully offline under `npm test`.

The model evaluates. The application scores. The application decides.
