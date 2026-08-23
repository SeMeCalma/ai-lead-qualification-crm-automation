# Durable PostgreSQL effect ledger

## Scope

Sprint 2 Part 1 adds `PostgresEffectStore` as an optional durable implementation
of the same conceptual interface used by `InMemoryEffectStore`:

```text
prepare -> get -> claim -> adapter -> markSucceeded / markFailed
```

The executor, ActionPlan, effect identities, policy v1, fake adapters, scoring,
and qualification remain unchanged. Unit tests continue to use the in-memory
store. PostgreSQL integration tests are explicit and never run in `npm test`.

Administrative terminal-effect recovery is a separate capability. It is not
part of the executor's store interface and cannot be invoked automatically.

## Local configuration

The only supported automatic test target is a database whose URL uses loopback,
whose database name ends in `_test`, and which contains no query parameters.
Rejecting every query parameter fail-closed prevents `pg` options from changing
the effective host, port, database session, or schema after the URL authority
has been validated.

Start the fixed local PostgreSQL image and inspect its health:

```powershell
npm run db:postgres:up
npm run db:postgres:status
```

The Compose service uses `postgres:16.15-alpine3.24`, a named volume, safe local
development credentials, and `127.0.0.1:55432` by default. Configuration names
and safe defaults are documented in `.env.example`; `.env` remains ignored.

Apply migrations, run the isolated suite, and run the durable demo:

```powershell
npm run db:migrate:postgres
npm run test:postgres
npm run demo:postgres
```

The integration suite deliberately drops only `effect_ledger` and
`schema_migrations` inside the validated dedicated `_test` database to prove a
clean migration. Do not point it at a database containing useful data.

## Ledger contract

`effect_ledger.effect_key` is the primary key. The row also stores:

- effect identity version, type, operation, and `external_lead_id`;
- desired, applied, executing, and pending desired-state hashes;
- the closed execution status and attempt count;
- an opaque UUID execution token and lease expiration;
- sanitized external reference, failure code, retryability, and blocking keys;
- created, updated, last-attempt, and completion timestamps.

Database checks enforce approved formats, the type/operation mapping, claim
fields for `executing`, and failure metadata for terminal/retryable states.
Indexes support expired-lease discovery and lead-scoped reconciliation. The SQL
is visible in `migrations/001_create_effect_ledger.sql`.

Migrations are numbered, checksummed, tracked in `schema_migrations`, and run in
a transaction under a PostgreSQL advisory lock. An already-applied migration
whose contents changed is rejected.

Migration `002_create_effect_recovery_events.sql` adds the append-only
application audit ledger for explicit recovery authorizations. It stores only a
globally unique `recovery_key`, `effect_key`, prior terminal status, observed
attempt count, observed desired-state hash, observed safe error code, a closed
reason code, the observed failure timestamp, and the PostgreSQL recovery
timestamp. It stores no effect payload, raw error, provider body, credential,
token, or operator free text. A restrictive foreign key prevents deletion of an
effect while recovery evidence refers to it. The application exposes no update
or delete operation for recovery events.

## Explicit administrative recovery

`PostgresEffectRecovery.recoverFailedTerminal(effectKey, authorization)` is the
only recovery primitive:

```text
failed_terminal
      |
      v
explicit administrative authorization
      |
      v
durable recovery event
      |
      v
planned
      |
      v
normal claim and execution
```

The authorization contains exactly:

```text
recoveryKey
expectedAttemptCount
expectedDesiredStateHash
expectedErrorCode
reasonCode
```

Allowed reasons are `implementation_fix` and `configuration_fix`. The input is
copied and validated before the first asynchronous boundary. In one transaction
the primitive serializes the globally unique recovery key, locks the effect,
verifies that it is the exact expected `failed_terminal`, inserts the audit
event, and changes only that row to `planned`. Stale attempts, hashes, error
codes, missing/non-terminal effects, widened input, and unknown reasons fail
closed without a partial event or transition.

The transition preserves effect identity, version, type, operation,
`external_lead_id`, desired/applied hashes, attempt count, external reference,
dependencies, and creation time. It clears only terminal/runtime claim metadata
needed for a later normal claim. The next claim increments the existing attempt
count; it never resets history.

An exact replay of the same recovery key and authorization returns
`already_applied` without another event or transition. Reusing that key with a
different effect or authorization is rejected. There is no `recover all`, HTTP
endpoint, public CLI, scheduler, background retry, or executor hook.

Dependent blocked effects are not reset manually. A later execution of the same
ActionPlan first completes the recovered dependency and then the normal claim
logic reevaluates blocked dependents. Recovery does not replace provider
reconciliation and does not guarantee external exactly-once behavior.

## Atomic claims and leases

`prepare`, `claim`, and explicit state transitions use short transactions on one
checked-out `pg` client. A claim locks the target effect and its dependencies in
sorted key order with `SELECT ... FOR UPDATE`, verifies dependency state, then
persists token, execution hash, attempt, and lease before committing. The
adapter runs only after the transaction has ended.

Those same locked dependency rows produce the successful claim's sanitized
`dependency_results` snapshot. It contains only `effect_type` and
`external_reference`; the executor consumes it without post-claim dependency
reads, so later desired-state changes cannot alter the context that authorized
execution.

```text
executing + lease vigente  -> in_progress; no reclaim
executing + lease expirada -> atomic reclaim with a new token
```

Production behavior uses `clock_timestamp()` from PostgreSQL, avoiding worker
clock skew. Tests can inject a controlled clock, so lease tests require no long
sleeps. Completion updates require the current execution token; a stale token
cannot mark a newer claim succeeded or failed. If a newer desired state arrives
during an upsert execution, the old claim can apply only its claim-bound hash and
the row returns to `planned` for the newer state. A successful `create_once` is
irreversible: its applied hash remains the claim-bound delivered state, its
desired hash may retain a newer observed state for audit, and the row remains
`succeeded` so another worker or recreated pool cannot execute it again.

## Guarantees and remaining gap

The durable ledger provides cross-process claim exclusion and persists partial
successes, retryable/terminal failures, unchanged-upsert suppression, changed
upsert re-execution, and successful create-once suppression across process
restarts.

It does **not** provide exactly-once execution or delivery to an external
provider. This failure window remains:

```text
provider effect succeeds
      |
      v
process crashes
      |
      v
markSucceeded never happens
```

After the lease expires, another worker may repeat the external effect. The
opt-in HubSpot adapter uses stable unique properties, provider upsert semantics,
and read-before-write reconciliation to make those repetitions safe without
claiming exactly-once. A separately opt-in Slack create-once adapter exists, but
there is no background worker, automatic lease renewal, outbox, or email.

The PostgreSQL driver is the pinned `pg@8.23.0`; no ORM is used.
