# Inbound lead data contract

## Purpose

Every future input source must map its data to one stable JSON payload before
business rules or integrations run. The canonical machine-readable ingress
contract is [`../schemas/lead-input.schema.json`](../schemas/lead-input.schema.json).

This document describes input only. Scores, AI output, classifications, CRM IDs,
Gmail IDs, review flags, and processing timestamps are derived fields and must
not be accepted from the caller.

## Required input fields

| Field | Type | Allowed values or purpose |
| --- | --- | --- |
| `source` | string | `website`, `api`, `manual`, `demo` |
| `first_name` | string | Lead's first name |
| `email` | email string | Contact identity; normalized to lowercase later |
| `company_name` | string | B2B company context |
| `service_interest` | string | `workflow_automation`, `crm_integration`, `ai_automation`, `other` |
| `timeframe` | string | `immediate`, `30_days`, `90_days`, `exploring` |
| `message` | string | Qualitative context for later analysis |
| `consent_to_contact` | boolean | Controls whether automated email is permitted |

## Optional input fields

| Field | Type | Notes |
| --- | --- | --- |
| `external_lead_id` | string | Optional in source data, but ingestion must assign it once before normalization |
| `submitted_at` | ISO 8601 date-time string | Generated during normalization if absent |
| `last_name` | string | CRM and email context |
| `phone` | string | CRM data; no phone format was specified for Sprint 0 |
| `company_size` | enum | `1-10`, `11-50`, `51-200`, `201+`, `unknown` |
| `website` | URI string | Company website |
| `country` | string | Country context |
| `budget_usd` | number >= 0 | Deterministic scoring input |
| `monthly_leads` | integer >= 0 | Deterministic scoring input |
| `decision_role` | enum | `decision_maker`, `influencer`, `researcher`, `unknown` |
| `current_crm` | string | Qualitative context |
| `current_automation_tool` | string | Qualitative context |
| `preferred_language` | enum | `es`, `en` |
| `utm_source` | string | Attribution |
| `utm_campaign` | string | Attribution |

Optional fields are omitted at ingress when unknown. The executable
normalization stage converts missing optional values to `null`, canonicalizes
accepted values, and generates `submitted_at` when necessary. It never generates
`external_lead_id`: ingestion must supply one stable value and reuse it for every
retry. The resulting internal contract is documented in
[`normalized-lead-contract.md`](normalized-lead-contract.md).

## Validation boundary

- Unknown top-level fields are rejected.
- Invalid email, URI, date-time, enum, numeric range, or required-field values
  must be rejected before any external call.
- Normalization and scoring do not belong to this schema.
- Draft 2020-12 structure and RFC formats are compiled with Ajv and
  `ajv-formats`; the JSON Schema is authoritative for types, required fields,
  enums, ranges, formats, and additional properties.
- Required descriptive strings must contain non-whitespace text. Email and URI
  values must satisfy their schema formats before normalization; accepted email
  values are then lowercased and canonical fields are trimmed.
- An invalid payload must not call OpenAI, HubSpot, Slack, Gmail, or n8n-backed
  integrations.

## Synthetic data policy

Fixtures contain fictional people and companies only. Every valid email address
and website uses the reserved `.example` top-level domain. No fixture represents
a real customer or a real commercial result.

## Scenario notes

- `lead-duplicate.json` intentionally repeats the same `external_lead_id` and
  payload as `lead-hot.json`; duplicate side-effect behavior is implemented later.
- `lead-invalid.json` intentionally violates email and timeframe validation and
  must be rejected without side effects.
