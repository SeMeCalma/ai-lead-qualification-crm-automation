# Ollama provider boundary

Sprint 1 supports Ollama as a second, local-only provider behind the same
`evaluateLead(safeAiInput)` interface used by OpenAI. The pipeline, validation,
scoring, confidence policy, and classification are provider-neutral.

## Local API and model

The adapter uses the native Ollama API endpoint:

```text
POST {OLLAMA_BASE_URL}/api/chat
```

The development machine was inspected with `ollama list` without running
inference. The exact installed model name selected for the first local test is
`qwen3.5:9b`.

Configuration is read only from the process environment:

- `OLLAMA_BASE_URL`: required loopback origin, initially
  `http://localhost:11434`;
- `OLLAMA_MODEL`: required model name, initially `qwen3.5:9b`;
- `OLLAMA_TIMEOUT_MS`: positive integer in milliseconds, default `120000`.

Only plain HTTP loopback hosts (`localhost`, `127.0.0.1`, or `::1`) are accepted.
Credentials, query strings, fragments, paths, and remote hosts are rejected so
the qualitative lead payload cannot be redirected outside the local machine.
HTTP redirects are disabled at the transport boundary and fail closed.

## Structured Outputs

The non-streaming chat request uses:

```json
{
  "stream": false,
  "think": false,
  "format": "schemas/ai-output.schema.json",
  "options": { "temperature": 0 }
}
```

At runtime the application imports `schemas/ai-output.schema.json` as the only
authoritative contract. `providers/ollama-schema.js` deep-clones that object and
applies one explicit compatibility omission before assigning it to `format`:

```text
properties.rationale.pattern (expected value: "\\S") -> omitted in transport
```

This is not a second schema and does not weaken local validation. The omission
is allowlisted by exact path and value; an unexpected contract fails provider
configuration instead of triggering generic keyword removal. Every other
property, requirement, range, length constraint, and schema annotation remains
unchanged.

The transformation exists because diagnostics against local Ollama 0.32.15
showed that the authoritative schema without `pattern` returned HTTP 200, while
adding only `pattern: "\\S"` to a known-compatible minimal schema returned HTTP
400 `invalid_json_schema`. This establishes a compatibility issue in the local
Structured Outputs path but does not attribute it definitively to Qwen.

The existing system prompt and serialized untrusted-data user prompt are reused
unchanged. Returned `message.content` remains untrusted and must pass Ajv against
the complete authoritative schema, including `pattern`, before the application
derives any score. Empty or whitespace-only rationale therefore still fails
closed.

## Errors and diagnostics

The adapter maps configuration, request construction, timeout, connection, HTTP
400/401/403/404/429/5xx, malformed envelopes, incomplete generation, and empty
content into the shared safe diagnostic taxonomy. For a local HTTP 400 only, a
JSON `{ "error": "..." }` body may be reduced to an allowlisted diagnostic code;
the original text is discarded and never reaches the pipeline or commercial
result. No automatic or manual retry is performed.

On success, Ollama's `prompt_eval_count` and `eval_count` become the safe numeric
`input_tokens` and `output_tokens`; `total_tokens` is derived by addition.

Every provider failure continues through:

```text
provider_error -> effective_ai_score = 0 -> deterministic qualification
```

## Commands

Unit tests use injected `fetch` mocks and require no Ollama service:

```powershell
npm test
```

The explicit local inference test is opt-in:

```powershell
npm run test:ollama
```

It loads the ignored `.env`, uses only `examples/lead-warm.json`, and prints the
same sanitized report as the OpenAI runner. It must not be run automatically.

## Initial local evaluation

The first calibration observation used `qwen3.5:9b` for 15 sequential runs: 5
HOT, 5 WARM, and 5 COLD. All 15 outputs passed the complete authoritative Ajv
schema, and no within-fixture variance was observed in component or AI scores.
Concrete outputs remain in a Git-ignored local artifact.

This is a small observation over three synthetic fixtures. It does not establish
generalization, production quality, or a general benchmark for Qwen. No rubric,
threshold, fixture, or production behavior was changed from these results.

The model evaluates. The application scores. The application decides.
