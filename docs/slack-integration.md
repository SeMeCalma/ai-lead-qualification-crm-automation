# Slack HOT alert integration

Phase 2 provides the provider boundary, durable integration tests, message preview,
and an opt-in runner. Normal `npm test` performs no Slack or PostgreSQL network
request. No Slack credential is committed.

A controlled run in the isolated Slack workspace delivered the approved HOT
create-once alert after its CRM dependencies succeeded. PostgreSQL stores the
sanitized Slack reference. One audited `configuration_fix` recovery was used
after adapter configuration, and the identical later execution was durably
suppressed as `suppressed_create_once`. This is controlled integration
validation, not a default runtime path.

```powershell
npm run test:slack:hot
```

The command is fixed to `examples/lead-hot-hubspot.json`,
`lead_demo_hot_hubspot_001`, and `sales.hot_alert.create_once`. It accepts no CLI
fixture, lead identity, effect key, channel, workspace, or payload.

## Configuration and manual setup

Configuration uses `SLACK_BOT_TOKEN`, `SLACK_HOT_ALERT_CHANNEL_ID`,
`SLACK_EXPECTED_TEAM_ID`, `SLACK_TIMEOUT_MS`, and
`SLACK_ALLOW_REAL_WRITES`. `.env.example` contains only safe placeholders.

1. Create a Slack App for the isolated test workspace.
2. Add only the bot scope `chat:write`.
3. Install the app in that workspace and configure its bot token locally.
4. Invite the bot explicitly to the selected sales-alert channel.
5. Obtain Team ID and Channel ID manually and configure both explicitly.
6. Keep `SLACK_ALLOW_REAL_WRITES=false` until a separately authorized run.

Phase 2 does not require `chat:write.public`, `channels:read`,
`channels:history`, admin scopes, or user scopes.

## Runner preflight

Before a possible message write, the runner:

1. validates Slack configuration and requires effective writes to be `true`;
2. calls `auth.test` and pins the authenticated Team ID;
3. validates a loopback PostgreSQL URL ending in `_test`, without query parameters;
4. applies or verifies versioned migrations;
5. reconstructs the fixed synthetic qualification and ActionPlan;
6. verifies category, alert identity, identity version, and desired-state hash;
7. requires all CRM dependencies to be durably succeeded with their exact applied
   hashes and safe HubSpot references;
8. requires the alert to be planned, retryable, or already succeeded;
9. runs the executor with only the `sales` adapter configured.

The runner never recovers a terminal alert. Recovery remains a separate,
explicitly authorized administrative operation.

### Safe pre-claim diagnostics

Runner failures expose only `status`, the effective write boolean, a closed
`runner_stage`, and a closed `internal_error_code`. The pre-claim stages are:
`configuration`, `slack_authentication`, `postgres_guard`,
`postgres_connection`, `migration_verification`, `fixture_loading`,
`plan_reconstruction`, `store_construction`, `ledger_validation`, and
`executor_entry`. An unclassified failure uses `unknown` and
`slack_runner_failed`; exception messages and other provider data never become a
diagnostic value.

| Runner stage | Sanitized boundary code |
| --- | --- |
| `configuration` | `slack_runner_configuration_failed` |
| `slack_authentication` | `slack_runner_authentication_failed` |
| `postgres_guard` | `slack_runner_postgres_guard_failed` |
| `postgres_connection` | `slack_runner_postgres_connection_failed` |
| `migration_verification` | `slack_runner_migration_verification_failed` |
| `fixture_loading` | `slack_runner_fixture_loading_failed` |
| `plan_reconstruction` | `slack_runner_plan_reconstruction_failed` |
| `store_construction` | `slack_runner_store_construction_failed` |
| `ledger_validation` | `slack_runner_ledger_validation_failed` |
| `executor_entry` | `slack_runner_executor_entry_failed` |
| `unknown` | `slack_runner_failed` |

At `slack_authentication`, the existing closed Slack client classifications are
preserved instead when available, including authentication, permission, rate
limit, invalid-response, provider, and workspace-mismatch codes.

These diagnostics distinguish runner/preflight failures from provider delivery
failures. A durable alert that remains `planned`, has no new attempt, execution
token, lease, applied hash, or external reference was not claimed and does not
require recovery. By contrast, `slack_delivery_unknown` is a terminal result for
an ambiguous provider window and is never made retryable automatically.

## Dependency and message contracts

The executor supplies successful dependencies only as:

```json
{
  "dependency_results": [
    { "effect_type": "crm.lead.upsert", "external_reference": "hubspot:contacts:123" }
  ]
}
```

No payload, desired state, error, token, or store record is included. The Slack
builder requires exact Contact, Deal, and Task references.

These pairs come from the dependency snapshot captured by the store in the same
atomic observation that authorizes the claim. The executor validates this closed
snapshot and does not reread dependencies after claiming the alert.

The message contains only company, service interest, total score, HOT category,
HubSpot Contact and Deal IDs, and closed metadata with the effect key and external
lead ID. It excludes email, phone, lead message, rationale, AI components,
provider/model data, prompts, usage, and diagnostics. It uses an accessible text
fallback, escaped and bounded Block Kit `plain_text`, and `unfurl_links=false`.

`buildSlackMessagePreview` reconstructs this exact message locally from supplied
test/store state, returns the configured channel separately, and performs no Slack
request.

## Client and delivery safety

The client uses native `fetch` and fixed origin `https://slack.com/api`. A verified
Team ID is cached only for that client instance. The configured channel cannot be
overridden by message input. `chat.postMessage` is blocked unless writes are
explicitly authorized.

Errors are reduced to a closed code and retryability boolean. Tokens, headers,
requests, response bodies, arbitrary provider strings, URLs, and stacks are not
returned. Known 429 responses remain retryable. Timeout, transport, malformed
response, or 5xx after possible sending become terminal
`slack_delivery_unknown`; the runner performs no automatic retry.

There is no `channels:history` or `reconcileSucceeded`. The project therefore does
not claim exactly-once Slack delivery across an ambiguous provider window.

## Environment precedence

Node preserves variables already inherited by the process when loading
`--env-file=.env`; an inherited PowerShell value can therefore be effective. The
runner reports only `real_writes_authorized`, never the token.

Before an authorized real test, inspect and clear a stale inherited switch in the
same PowerShell session:

```powershell
Get-Item Env:SLACK_ALLOW_REAL_WRITES -ErrorAction SilentlyContinue
Remove-Item Env:SLACK_ALLOW_REAL_WRITES -ErrorAction SilentlyContinue
```

Then configure the intended value in the ignored local `.env`, verify only the
effective boolean, and run only after explicit authorization.
