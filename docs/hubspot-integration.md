# HubSpot CRM adapter

## Scope and status

Sprint 2 Part 2 adds a real CRM adapter behind the existing neutral
`execute(effect)` interface:

```text
crm.lead.upsert        -> HubSpot Contact
crm.opportunity.upsert -> HubSpot Deal
crm.follow_up.upsert   -> HubSpot Task
```

`sales.hot_alert.create_once` has a separate Slack adapter and runner. The WARM
runner wires a fake sales adapter, but its ActionPlan contains no sales effect.
The HOT HubSpot runner deliberately wires no sales capability, keeping CRM and
alert delivery separately authorized. The executor, PostgreSQL
ledger, ActionPlan v1, commercial policy, scoring, qualification, and LLM
providers do not depend on HubSpot. HubSpot receives an already-authorized
effect and cannot select a category, alter scores, add effects, change identity,
or change dependencies. `npm test` never writes to HubSpot. Controlled Developer
Test Account runs validated WARM Contact/Task and HOT Contact/Deal/Task flows,
Task→Contact and Deal→Contact associations, and unchanged rerun suppression.
WARM retains its controlled administrative recovery history from debugging.

## Official documentation used

The implementation follows the current date-versioned `2026-03` APIs:

- [Service Keys](https://developers.hubspot.com/docs/apps/developer-platform/build-apps/authentication/account-service-keys)
- [Account information](https://developers.hubspot.com/docs/api-reference/latest/account/account-information/guide)
- [Contacts](https://developers.hubspot.com/docs/api-reference/latest/crm/objects/contacts/guide)
- [Deals](https://developers.hubspot.com/docs/api-reference/latest/crm/objects/deals/guide)
- [Tasks](https://developers.hubspot.com/docs/api-reference/latest/crm/activities/tasks/guide)
- [Object read/create/update/upsert APIs](https://developers.hubspot.com/docs/api-reference/latest/crm/using-object-apis)
- [CRM search](https://developers.hubspot.com/docs/api-reference/latest/crm/search-the-crm)
- [Custom and unique properties](https://developers.hubspot.com/docs/api-reference/latest/crm/properties/guide)
- [Associations](https://developers.hubspot.com/docs/api-reference/latest/crm/associations/associate-records/guide)
- [Usage and rate limits](https://developers.hubspot.com/docs/developer-tooling/platform/usage-guidelines)
- [Error handling](https://developers.hubspot.com/docs/api-reference/error-handling)
- [Authentication scopes](https://developers.hubspot.com/docs/apps/legacy-apps/authentication/scopes)

A Company object is deliberately not used. Policy v1 has no company effect, so
creating one inside the adapter would invent an unauthorized commercial effect.
The approved company name is stored on the Contact and used in the Deal name.

## Authentication and configuration

For this single-account development integration, the runner takes a HubSpot
Service Key exclusively from `HUBSPOT_PRIVATE_APP_TOKEN` and sends it as a
Bearer token. The legacy variable name is retained in this iteration to avoid a
credential-migration change; it contains a Service Key, not a private app token.
The credential is never returned, logged, or included in errors. The ignored
local `.env` is the intended local source.

```text
HUBSPOT_PRIVATE_APP_TOKEN
HUBSPOT_ALLOW_REAL_WRITES=false
HUBSPOT_EXPECTED_PORTAL_ID
HUBSPOT_TIMEOUT_MS
HUBSPOT_DEAL_PIPELINE
HUBSPOT_DEAL_STAGE
```

`false` is the default. A separately authorized real run must explicitly set
`HUBSPOT_ALLOW_REAL_WRITES=true`; it must return to `false` afterward.
`HUBSPOT_EXPECTED_PORTAL_ID` is also mandatory and must be a canonical positive
decimal integer. Before creating the pool, ActionPlan, adapter, or executor, the
runner calls `GET /account-info/2026-03/details`, validates its numeric
`portalId`, and compares it strictly with the configured value. Missing or
invalid configuration, authentication/permission/transport failure, malformed
output, or a mismatch aborts with zero CRM effects. Pipeline and stage are
account-specific internal IDs. The WARM runner does not require them because its
plan creates no Deal. The HOT runner requires both with no defaults, then calls
`GET /crm/v3/pipelines/deals` and verifies that both are active and that the
stage belongs to the configured pipeline. Missing, unsafe, archived, unknown,
or mismatched values abort before pool creation or effect execution.

Before a HOT run in the validated Developer Test Account, the operator must
configure the
ignored local `.env` explicitly with:

```text
HUBSPOT_DEAL_PIPELINE=default
HUBSPOT_DEAL_STAGE=qualifiedtobuy
```

These account-specific IDs are documented operational inputs, not defaults in
application code.

The Service Key needs least-privilege read/write access for Contacts, Deals, and
Tasks, read access to the property definitions used by preflight, and read
access to account information for the portal identity guard. Exact selectable
scope names must be confirmed in the target account because scopes depend on
account products. The runner never widens scopes.

## Versioned allowlist mapping

`src/hubspot-mapping.js` is mapping version `1`. It builds new objects from
closed ActionPlan payloads and never spreads an incoming payload.

### `crm.lead.upsert` -> Contact

| Internal field | HubSpot property |
| --- | --- |
| `external_lead_id` | `nexoflow_external_lead_id` |
| `submitted_at` | `nexoflow_submitted_at` |
| `first_name` | `firstname` |
| `last_name` | `lastname` when present |
| `email` | `email` |
| `phone` | `phone` when present |
| `company_name` | `company` |
| `website` | `website` when present |
| `country` | `country` when present |
| `service_interest` | `nexoflow_service_interest` |
| `lead_category` | `nexoflow_lead_category` |
| `deterministic_score` | `nexoflow_deterministic_score` |
| `effective_ai_score` | `nexoflow_effective_ai_score` |
| `total_score` | `nexoflow_total_score` |
| `ai_policy_status` | `nexoflow_ai_policy_status` |

Contact email transport is an explicit adapter policy. `include` is the general
default and preserves the complete mapping above. `omit` removes only the
HubSpot `email` property from both the outbound properties and the state used
for reconciliation; it does not mutate the lead, qualification, ActionPlan, or
effect identity. Unknown policy values fail before any client operation.

The opt-in `scripts/hubspot-integration.js` runner selects `omit` explicitly for
its fixed `.example` WARM fixture. This is a narrow Developer Test Account
compatibility measure following an observed `VALIDATION_ERROR` attributed to
`email`; the exact provider code and the `.example` rule remain undocumented,
so the root cause is probable rather than confirmed. The fixture and the
project's reserved-domain safety policy remain unchanged.

### `crm.opportunity.upsert` -> Deal

| Internal/configured value | HubSpot property |
| --- | --- |
| `effect_key` | `nexoflow_effect_key` |
| `external_lead_id` | `nexoflow_external_lead_id` |
| application-derived safe name | `dealname` |
| `HUBSPOT_DEAL_PIPELINE` | `pipeline` |
| `HUBSPOT_DEAL_STAGE` | `dealstage` |
| `service_interest` | `nexoflow_service_interest` |
| `lead_category` | `nexoflow_lead_category` |
| `total_score` | `nexoflow_total_score` |

The Deal is associated to the Contact through HubSpot's default association.

### `crm.follow_up.upsert` -> Task

| Internal/derived value | HubSpot property |
| --- | --- |
| `effect_key` | `nexoflow_effect_key` |
| `external_lead_id` | `nexoflow_external_lead_id` |
| `lead_category` | `nexoflow_lead_category` |
| Contact `nexoflow_submitted_at` | `hs_timestamp` |
| constant safe title | `hs_task_subject` |
| `NOT_STARTED` | `hs_task_status` |
| `normal` / `urgent` | `MEDIUM` / `HIGH` in `hs_task_priority` |
| `TODO` | `hs_task_type` |

HubSpot requires `hs_timestamp`. Policy v1 intentionally defines no SLA, so the
adapter does not invent a delay or deadline. It reuses the normalized submission
timestamp stored on the prerequisite Contact. The Task is associated to that
Contact through the default association.

The mapping excludes `message`, rationale, AI components, confidence, raw model
output, prompts, provider/model data, diagnostics, token usage, request metadata,
and secrets. Other available CRM-safe fields are not forwarded automatically.

## Required custom properties

These properties must be provisioned manually before the first authorized
write. This repository does not create them and exposes no automatic
property-creation command.

| Object | Property | Type | Unique |
| --- | --- | --- | --- |
| Contact | `nexoflow_external_lead_id` | string | yes |
| Contact | `nexoflow_submitted_at` | datetime | no |
| Contact | `nexoflow_service_interest` | string | no |
| Contact | `nexoflow_lead_category` | string | no |
| Contact | `nexoflow_deterministic_score` | number | no |
| Contact | `nexoflow_effective_ai_score` | number | no |
| Contact | `nexoflow_total_score` | number | no |
| Contact | `nexoflow_ai_policy_status` | string | no |
| Deal | `nexoflow_effect_key` | string | yes |
| Deal | `nexoflow_external_lead_id` | string | no |
| Deal | `nexoflow_service_interest` | string | no |
| Deal | `nexoflow_lead_category` | string | no |
| Deal | `nexoflow_total_score` | number | no |
| Task | `nexoflow_effect_key` | string | yes |
| Task | `nexoflow_external_lead_id` | string | no |
| Task | `nexoflow_lead_category` | string | no |

Before an object's first operation, the adapter lists its properties and fails
closed if a requirement is missing, has a different type, or if the identity
property is not unique. It never changes the HubSpot account schema.

## Idempotency and reconciliation

External identity is stable and independent of desired state:

```text
Contact -> external_lead_id
Deal    -> effect_key for crm.opportunity.upsert
Task    -> effect_key for crm.follow_up.upsert
```

Each effect follows:

```text
read by custom unique identity
  -> desired properties match: reconcile as succeeded
  -> otherwise: normalize the complete internal mapping for transport
       identity -> batch input id + idProperty
       remaining CRM state -> batch input properties
  -> HubSpot batch upsert by the same unique property
  -> apply the default association where required
```

The mapping remains complete so local property validation, desired-state
comparison, and reconciliation all observe the identity property. Immediately
before the request, the client creates a private copy of `properties`. If the
identity property is present, it must exactly equal `identity.value`; otherwise
the request fails closed with `hubspot_identity_mismatch` before any network
call. A matching identity is removed only from the transport copy because the
batch upsert already carries it in `id` and `idProperty`.

This transport normalization does not change the effect identity,
`desired_state_hash`, CRM mapping, reconciliation behavior, or `ActionPlan`.
The same rule applies to Contact, Deal, and Task.

This addresses the crash window in which HubSpot accepted a write but PostgreSQL
did not record `markSucceeded`. After lease expiry, a retry reads the same unique
object and does not create another Contact, Deal, or Task. A lost response or
`409` triggers one reconciliation read; if desired state cannot be proven, the
effect remains retryable and no hidden retry occurs. A crash between upsert and
association is recovered by repeating the idempotent default association.

This is not exactly-once. HubSpot exposes no generic idempotency-key header for
these writes. Account users or other integrations can concurrently modify the
same properties, resulting in last-writer-wins updates. Unique properties prevent
duplicate identity records, but external availability, permissions, deletion,
merges, and provider behavior remain external concerns.

## HTTP and error boundary

The adapter uses Node's native `fetch`; no HubSpot SDK or dependency was added.
The client permits only `https://api.hubapi.com` and the closed `contacts`,
`deals`, and `tasks` set. It uses an explicit timeout, `redirect: error`, 32 KiB
request and 1 MiB response limits, and zero automatic retries.

HTTP error observability is a separate, fail-closed path:

```text
HubSpot error response
  -> bounded read (16 KiB maximum)
  -> defensive JSON parse
  -> closed allowlist sanitizer
  -> ephemeral safe diagnostic metadata
  -> raw response discarded
```

The sanitizer currently accepts only the officially documented
`VALIDATION_ERROR` category and the structured `INVALID_INTEGER` and
`PROPERTY_DOESNT_EXIST` codes. It considers at most eight `errors` entries and
selects the first allowlisted code deterministically. It supports both the
standard CRM shape (`errors[].code`) and the batch endpoint's documented nested
shape (`errors[].errors[].code`). An allowlisted category may come from the root
error or the batch error envelope.

A property name is read only from the matching structured error context, must
match HubSpot's internal-name syntax, and for batch upsert must also belong to
that operation's identity or property-name set. It can be retained even when the
provider code is unknown because the operation allowlist prevents arbitrary
strings from crossing the boundary. Unknown provider code values are never
retained.

Three additional closed classifications explain why a specific field is null
without exposing provider text:

```text
provider_error_shape:
  category_only | standard_error | nested_batch_error | null
provider_error_code_status:
  absent | allowlisted | unrecognized
provider_property_name_status:
  absent | allowlisted | rejected
```

Unknown categories, fields, malformed shapes, invalid JSON, empty bodies, and
oversized bodies still reduce to fail-closed diagnostic values.

Provider messages, property values, complete context objects, response/request
bodies, headers, tokens, URLs, correlation/request IDs, links, and stack traces
are never retained. Diagnostic read/parse failure cannot replace the original
HTTP classification or change retry semantics.

The `HubSpotClientError` may carry only:

```text
provider_http_status
provider_category
provider_error_code
provider_property_name
provider_error_shape
provider_error_code_status
provider_property_name_status
internal_error_code
retryable
```

The adapter returns only `internal_error_code` and `retryable` to the Effect
Executor. Consequently, provider diagnostics do not reach `markFailed`, the
effect ledger, recovery events, or `external_reference`. The opt-in runner can
observe a bounded copy through an in-process callback and prints only the same
allowlisted fields. These metadata aid manual diagnosis; they are not commercial
evidence, do not replace `internal_error_code`, and never decide automatic retry.

Sanitized codes are:

```text
hubspot_request_construction_error
hubspot_identity_mismatch
hubspot_request_too_large
hubspot_property_configuration_error
hubspot_mapping_error
hubspot_dependency_missing
hubspot_timeout
hubspot_transport_error
hubspot_bad_request
hubspot_authentication_error
hubspot_permission_error
hubspot_not_found
hubspot_conflict
hubspot_rate_limit_error
hubspot_server_error
hubspot_http_error
hubspot_empty_response
hubspot_invalid_json
hubspot_invalid_response
hubspot_invalid_account_details
hubspot_portal_preflight_error
hubspot_portal_mismatch
hubspot_response_too_large
hubspot_adapter_error
```

`429`, `5xx`, timeouts, transport failures, unresolved conflicts, and incomplete
responses are retryable. Configuration, authentication, permission, bad request,
and mapping failures are terminal until corrected. Raw response bodies, provider
messages, headers, tokens, request bodies, stack traces, and arbitrary provider
objects never cross the adapter boundary.

## Opt-in WARM and HOT runners

Prepared first-write command (do not run without separate authorization):

```powershell
npm run test:hubspot
npm run test:hubspot:hot
```

`test:hubspot` is fixed to `examples/lead-warm.json`; it upserts/reconciles a
Contact and associated Task. `test:hubspot:hot` is fixed to
`examples/lead-hot-hubspot.json`; it upserts/reconciles Contact, Deal, and urgent
Task, applies Deal→Contact and Task→Contact default associations, and requires
`HUBSPOT_DEAL_PIPELINE` plus `HUBSPOT_DEAL_STAGE`. Neither accepts CLI-selected
fixtures, IDs, or categories. Both validate `.example` email and website, use
deterministic zero-point simulated AI output, select `contactEmailPolicy=omit`,
and require the guarded durable local PostgreSQL store.

The HOT preflight order is HubSpot configuration with required Deal IDs,
guarded `POSTGRES_TEST_URL`, account-info portal verification, read-only Deal
pipeline/stage verification, fixed fixture validation and qualification,
ActionPlan, pool/migrations, adapter construction, then execution. Output is
limited to scores/category/status, effect status, safe error codes, allowlisted
ephemeral HubSpot diagnostics, and sanitized HubSpot record references.

The HubSpot HOT runner intentionally omits the separately implemented `sales`
adapter.
After the three CRM effects succeed, `sales.hot_alert.create_once` is claimed and
fails closed as `failed_terminal` with `adapter_not_configured`. It has no
`applied_state_hash`, no external reference, and no alert side effect. A later
real alert integration must use the administrative recovery flow with the exact
ledger preconditions (normally reason `configuration_fix`) before normal
execution can claim it. This preserves the original effect identity and avoids
fake success. The isolated Slack runner later used one audited
`configuration_fix` recovery after adapter configuration, delivered the alert,
persisted its external reference, and suppressed the identical create-once
execution thereafter.

The no-commercial-service baseline remains:

```powershell
npm run demo:postgres
```

That existing demo runs a synthetic lead through qualification, ActionPlan,
`PostgresEffectStore`, and fake CRM/sales adapters, recreates pool/store, and
proves durable suppression on the second execution without HubSpot, LLM, email,
Slack, or another commercial call.
