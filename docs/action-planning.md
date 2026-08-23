# Commercial action planning contract

## Scope

Block 1 adds a pure planner after qualification. It produces an auditable
`ActionPlan` but never executes an effect, performs I/O, calls an adapter, or
stores idempotency state. The authoritative structural contract is
[`../schemas/action-plan.schema.json`](../schemas/action-plan.schema.json).

`src/action-policy.js` is the authoritative executable representation of policy
v1 for the closed effect catalog, category order, exact dependency graph, and
follow-up priority. The planner and semantic executor validation both consume
that representation. The JSON Schema remains authoritative for structure and
closed payload shapes; cross-field relationships are deliberately enforced by
`src/action-plan-validation.js` rather than duplicated through non-standard
schema extensions.

```text
validated normalized lead + final application qualification
                              |
                              v
                 planCommercialActions(...)
                              |
                              v
                         ActionPlan
```

LLM adapters do not participate. The planner accepts only the complete
application qualification result, verifies its stable identity, recalculates
the deterministic score from the normalized lead, verifies the total, and
checks the category through `classifyTotalScore` before producing effects.

## Exact ActionPlan shape

A planned result has these exact top-level fields:

```json
{
  "plan_version": "1",
  "effect_identity_version": "1",
  "external_lead_id": "lead_demo_hot_001",
  "planning_status": "planned",
  "skip_reason": null,
  "lead_category": "hot",
  "effects": []
}
```

Every effect has this exact envelope:

```json
{
  "effect_key": "effect:v1:<64 lowercase hexadecimal characters>",
  "effect_type": "crm.lead.upsert",
  "effect_identity_version": "1",
  "operation": "upsert",
  "depends_on": [],
  "payload": {}
}
```

Unknown properties and unknown effect types are rejected. Payload shapes are
closed per effect type. `effects` are ordered so dependencies always appear
before their dependents.

Rejected input produces the only skipped representation:

```json
{
  "plan_version": "1",
  "effect_identity_version": "1",
  "external_lead_id": null,
  "planning_status": "skipped",
  "skip_reason": "invalid_input",
  "lead_category": null,
  "effects": []
}
```

## Policy v1

| Final category | Ordered effects |
| --- | --- |
| `hot` | `crm.lead.upsert`; `crm.opportunity.upsert`; `crm.follow_up.upsert` with `urgent`; `sales.hot_alert.create_once` |
| `warm` | `crm.lead.upsert`; `crm.follow_up.upsert` with `normal` |
| `cold` | `crm.lead.upsert` |
| invalid input | no effects |

Dependencies are:

```text
HOT
crm.lead.upsert
  -> crm.opportunity.upsert
      -> crm.follow_up.upsert
          -> sales.hot_alert.create_once

WARM
crm.lead.upsert
  -> crm.follow_up.upsert

COLD
crm.lead.upsert
```

No email effect exists. `consent_to_contact` may be copied as CRM data but does
not add, remove, or modify any action.

A provider failure remains a completed qualification with deterministic
fallback. The planner applies the normal matrix for the final application
category and records `ai_policy_status: provider_error` in the CRM lead payload.

## Closed effect catalog

| Effect type | Operation |
| --- | --- |
| `crm.lead.upsert` | `upsert` |
| `crm.opportunity.upsert` | `upsert` |
| `crm.follow_up.upsert` | `upsert` |
| `sales.hot_alert.create_once` | `create_once` |

The catalog does not contain provider names. The HubSpot CRM adapter translates
the CRM actions behind the neutral executor interface, but it cannot add actions
or decide priority; another CRM could implement the same interface later.

## Effect identity

Identity is the tuple:

```text
[effect_identity_version, external_lead_id, effect_type]
```

The tuple is serialized in a fixed order and hashed with Node's built-in SHA-256:

```text
effect:v1:<sha256 hex digest>
```

The effect payload, category, priority, and plan version are deliberately not
part of identity. Consequently:

- the same logical lead and effect type always produce the same key;
- changing `external_lead_id` changes every effect key;
- WARM to HOT changes follow-up priority without creating a second follow-up
  identity;
- repeated or later HOT plans retain the same alert identity;
- HOT to WARM/COLD emits no reversal or deletion effect.

This stable identity is a prerequisite for idempotency, not an idempotency
guarantee. There is no ledger, executor, claim, lock, duplicate suppression, or
persistence in Block 1.

## CRM-safe payload

`crm.lead.upsert` may contain only:

```text
external_lead_id, source, submitted_at,
first_name, last_name, email, phone,
company_name, company_size, website, country,
service_interest, budget_usd, monthly_leads, timeframe, decision_role,
current_crm, current_automation_tool, preferred_language,
consent_to_contact, utm_source, utm_campaign,
lead_category, deterministic_score, effective_ai_score, total_score,
ai_policy_status
```

Opportunity and internal alert payloads use only the stable ID, company name,
service interest, final category, and total score. Follow-up payloads use only
the stable ID, final category, and application-selected priority.

No effect payload contains:

- `message`;
- rationale or qualitative AI components;
- confidence or raw/uneffective AI score;
- raw model output;
- provider or model identity;
- prompts or token usage;
- AI/provider diagnostics.

The model evaluates. The application scores. The application decides and plans.
