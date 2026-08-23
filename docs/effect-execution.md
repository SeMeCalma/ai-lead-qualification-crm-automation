# Local effect execution

## Scope and guarantee

Block 2 executes a validated `ActionPlan` through fake adapters and a replaceable
effect store. `InMemoryEffectStore` remains the fast unit-test implementation;
Sprint 2 Part 1 additionally provides the opt-in durable `PostgresEffectStore`.
Sprint 2 Part 2 adds a separately authorized HubSpot CRM adapter; default demos
and tests continue to use fake adapters. No path implements scheduled retry,
background workers, or distributed rollback.

For `InMemoryEffectStore`: **Process-scoped in-memory idempotency; not durable
idempotency.**

This design suppresses duplicate work only while the same store instance is
alive. A restart or a new `InMemoryEffectStore` deliberately loses all history.
The system does not claim exactly-once delivery.

```text
ActionPlan
    |
    v
Effect executor
    |
    v
Replaceable effect-store interface
    |
    v
InMemoryEffectStore + fake CRM/sales adapters
```

The frozen planner still owns commercial policy. The executor only follows the
ordered effects and dependencies in an already validated plan. Fake adapters
contain no HOT/WARM/COLD rules.

The executor treats every received plan as untrusted even when it normally came
from the planner. It creates one deep private snapshot before validation, never
reads or mutates the caller object again, validates the snapshot structurally
with Ajv, and then validates identity, cross-effect consistency, and the exact
policy-v1 graph semantically. Any failure occurs before store preparation or an
adapter invocation and exposes only a fixed error message.

```text
caller ActionPlan
    |
    v
private deep snapshot
    |
    v
Ajv structural validation
    |
    v
semantic identity + policy-v1 validation
    |
    v
effect execution
```

## Store interface

The executor uses only these asynchronous methods, so a future durable store
can replace the in-memory implementation without changing execution policy:

```text
prepare(effect, desiredStateHash)
get(effectKey)
claim(effectKey, dependencyRequirements, expectedDesiredStateHash)
  -> { decision, execution_token, dependency_results }
markSucceeded(effectKey, executionToken, externalReference)
markFailed(effectKey, executionToken, sanitizedFailure)
markBlocked(effectKey, blockedBy)
```

`snapshot()` exists for local inspection and tests; execution does not depend
on it. Stored public metadata contains effect identity, operation, desired and
applied state hashes, status, attempt count, a sanitized external reference,
safe error code, retryability, and blocked dependencies. It does not store the
effect payload or adapter exception details.

## States and transitions

The closed state set is:

```text
planned
executing
succeeded
failed_retryable
failed_terminal
blocked
```

Typical transitions are:

```text
planned / blocked / failed_retryable -> executing
executing -> succeeded
executing -> failed_retryable
executing -> failed_terminal
planned / blocked / failed_retryable -> blocked (dependency unavailable)
succeeded upsert -> planned (desired state changed)
executing upsert -> planned (a newer desired state arrived before completion)
executing create_once -> succeeded (successful call is irreversible)
```

A succeeded `create_once` is always suppressed in that store. An unchanged
succeeded upsert is suppressed. A changed upsert retains the same `effect_key`
and is eligible for an explicit later execution. A terminal failure is not
retried automatically. A retryable failure is retried only when the caller
explicitly runs the plan again.

Changed desired state is handled explicitly by current state:

| Current state | Changed desired state |
| --- | --- |
| `succeeded` upsert | records the new hash and moves to `planned` |
| `blocked` | records the new hash, remains `blocked`, and may be claimed when dependencies succeed |
| `failed_retryable` | records the new hash and may be claimed by an explicit retry |
| `failed_terminal` | records the new hash and cannot be claimed automatically; only the separate audited PostgreSQL administrative recovery primitive may return one exact effect to `planned` |
| `executing` upsert | records the new hash as pending; completion is credited only to the claim-bound old hash and the new hash returns to `planned` |
| `executing` create-once | records the new hash as pending; a successful old claim remains `succeeded` and no later claim may execute |

A succeeded `create_once` remains suppressed even if a later plan presents a
different payload. The latest observed hash remains in `desired_state_hash` for
audit, while `applied_state_hash` remains the hash actually delivered by the
single successful adapter call. Their intentional difference never reopens the
effect and never represents the later payload as externally applied.

## Desired state and concurrency

The executor hashes each effect payload as canonical, recursively key-sorted
JSON using SHA-256:

```text
state:v1:<64 lowercase hexadecimal characters>
```

The hash is not part of `effect_key`; WARM to HOT therefore updates the same
follow-up identity from `normal` to `urgent`. The store distinguishes:

- `desired_state_hash`: state selected for the next claim;
- `applied_state_hash`: state confirmed by a successful adapter call;
- `pending_desired_state_hash`: newer state observed while a claim is running;
- an internal claim-bound execution hash that is never exposed.

Claims are assigned synchronously before the async method yields, which avoids
two adapter calls for the same key within one Node.js process. Completion is
credited only to the hash bound to that claim. For an upsert, a different desired
state arriving concurrently remains `planned` after the old call completes and
requires an explicit later execution. For `create_once`, the first successful
call is irreversible: the newer desired hash is retained only as observed state,
is not marked applied, and remains permanently suppressed.

This is not a distributed lock. Multiple processes or a process restart can
execute the same effect when using `InMemoryEffectStore`. The PostgreSQL store
uses transactional row locks, durable tokens, and leases for cross-process
claims; see `postgres-effect-store.md` for its guarantees and exactly-once gap.

## Dependencies, failures, and partial progress

An effect can be claimed only when every dependency is `succeeded`. For upsert
dependencies, the applied hash must also equal the state required by the
current plan. Otherwise the effect becomes `blocked`. The HOT alert therefore
runs only after lead, opportunity, and follow-up CRM effects succeed.

On a successful claim, the store captures sanitized dependency references from
that same atomic observation. The claim exposes only `effect_type` and
`external_reference` pairs. The executor validates this `dependency_results`
snapshot and passes it to the adapter without a second dependency read.

Successful effects remain recorded when a later effect fails. There is no
rollback. A later execution resumes pending, blocked, or retryable work and
suppresses already-satisfied work. Terminal failures remain terminal for the
life of the store.

Adapter failures cross the boundary only as:

```json
{
  "status": "failed",
  "retryable": true,
  "internal_error_code": "safe_machine_code"
}
```

Thrown exceptions, stack traces, raw messages, headers, and request objects are
discarded. Fake adapters expose synthetic invocations for tests and deterministic
fault injection, but make zero network calls.

## Local demonstration

Run:

```powershell
npm run demo:effects
```

The demo covers normal execution plus a duplicate, retryable partial failure
and recovery, WARM to HOT follow-up state change with create-once suppression,
and deliberate history loss with a fresh store. Output contains only statuses,
effect types, invocation counts, and priorities; it omits PII and payloads.
