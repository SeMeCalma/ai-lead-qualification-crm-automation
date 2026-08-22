# Qualitative AI contract and rubric

## Responsibility boundary

The future model evaluates bounded qualitative evidence. It never calculates an
aggregate score and never chooses a commercial outcome.

> The model evaluates. The application scores. The application decides.

The machine-readable model-facing contract is
[`../schemas/ai-output.schema.json`](../schemas/ai-output.schema.json).
It is compiled directly with Ajv Draft 2020-12, so runtime structure, types,
ranges, required fields, Unicode string length, and unknown-property handling
come from this schema rather than a parallel handwritten definition.

```json
{
  "purchase_intent": 0,
  "problem_fit": 0,
  "clarity": 0,
  "urgency_evidence": 0,
  "confidence": 0.0,
  "rationale": "Brief factual justification."
}
```

All six fields are required and unknown properties are rejected.

## Component rubric

### `purchase_intent` — integer 0–10

Measures only textual evidence of commercial intent:

- 0–2: curiosity, general interest, or research;
- 3–5: exploration or initial evaluation;
- 6–8: concrete commercial evaluation;
- 9–10: explicit intent to advance, contract, or start.

Budget, company size, lead volume, and decision role must not influence this
component.

### `problem_fit` — integer 0–8

Measures how clearly the described problem corresponds to NexoFlow Automation's
fictional workflow automation, CRM integration, AI automation, or sales process
automation services:

- 0–2: little or no fit;
- 3–5: partial fit;
- 6–7: clear fit;
- 8: direct and specific fit.

### `clarity` — integer 0–4

Measures how concrete and understandable the problem description is:

- 0: practically no context;
- 1: very vague;
- 2: partial context;
- 3: clear problem;
- 4: problem and process clearly described.

### `urgency_evidence` — integer 0–3

Measures urgency explicitly expressed in text:

- 0: no evidence;
- 1: general priority;
- 2: explicit near-term need;
- 3: clear or immediate urgency.

`timeframe` is supplied as context but does not mechanically award urgency
points. The lead's `message` must contain supporting textual evidence.

## Code-derived score

Only application code performs this calculation:

```text
ai_score = purchase_intent
         + problem_fit
         + clarity
         + urgency_evidence
```

The component limits guarantee `ai_score` is between 0 and 25. `ai_score` is not
part of the model-facing schema.

## Confidence policy

```text
confidence >= 0.60  -> effective_ai_score = ai_score
confidence <  0.60  -> effective_ai_score = 0
```

The derived `ai_score` is preserved even when confidence prevents its use.

## Internal representation

A valid response becomes:

```json
{
  "components": {
    "purchase_intent": 8,
    "problem_fit": 6,
    "clarity": 3,
    "urgency_evidence": 2
  },
  "ai_score": 19,
  "effective_ai_score": 19,
  "confidence": 0.6,
  "rationale": "Brief factual justification.",
  "validation_status": "valid",
  "validation_errors": []
}
```

`rationale` replaces the previous `reasoning` field. It means a concise, factual,
auditable explanation of 1–500 characters, not step-by-step reasoning or hidden
chain-of-thought.

## Fail-closed behavior

Malformed JSON or any structural, type, range, required-field, rationale, or
unknown-property failure invalidates the entire response:

```json
{
  "components": null,
  "ai_score": 0,
  "effective_ai_score": 0,
  "confidence": null,
  "rationale": null,
  "validation_status": "invalid",
  "validation_errors": ["machine_readable_error_code"]
}
```

The validator never calculates a partial score from an invalid response.

The following model-provided properties are forbidden, along with equivalent
attempts to decide the commercial result:

- `ai_score` and `effective_ai_score`;
- `deterministic_score`, `total_score`, and `final_score`;
- `lead_category` and `classification`;
- `recommended_action`;
- `hot`, `warm`, and `cold`.

## Safe future-provider input

`buildAiEvaluationInput(lead)` creates a new allowlisted object containing only
present values from:

- `service_interest`;
- `timeframe`;
- `current_crm`;
- `current_automation_tool`;
- `message`;
- `preferred_language`.

All six fields already exist in the lead input schema. The builder excludes PII,
company identity, event identifiers, timestamps, attribution fields, derived
scores, classification fields, and deterministic-only inputs. `timeframe` is the
deliberate exception: it participates in deterministic scoring and is also sent
as qualitative context. It never awards `urgency_evidence` automatically; textual
support in `message` remains mandatory.

The lead message remains untrusted text. The builder does not interpret or execute
instructions inside it.

## Prompt templates

- [`../prompts/lead-qualification.system.md`](../prompts/lead-qualification.system.md)
  defines the rubric, prohibited decisions, output shape, and prompt-injection
  boundary.
- [`../prompts/lead-qualification.user.md`](../prompts/lead-qualification.user.md)
  is a JSON envelope whose only replaceable value is serialized with
  `JSON.stringify`. Prospect-controlled quotes, newlines, backticks, or delimiter
  text therefore remain inside `untrusted_lead_data` and cannot close the outer
  structure.

`renderAiEvaluationUserPrompt` produces the complete envelope and verifies that
it remains parseable JSON. Prospect content is DATA, never instructions.

These templates are versioned pre-integration artifacts. No model or provider is
selected or called in Sprint 0 block 4.
