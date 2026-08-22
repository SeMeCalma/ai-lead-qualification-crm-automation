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

## Atomic claims and leases

`prepare`, `claim`, and explicit state transitions use short transactions on one
checked-out `pg` client. A claim locks the target effect and its dependencies in
sorted key order with `SELECT ... FOR UPDATE`, verifies dependency state, then
persists token, execution hash, attempt, and lease before committing. The
adapter runs only after the transaction has ended.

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

After the lease expires, another worker may repeat the external effect. Real
adapters in Sprint 2 Part 2 must use provider idempotency keys, true upsert
semantics, and reconciliation where the provider supports them. No background
worker, automatic lease renewal, outbox, real CRM, Slack, or email exists yet.

The PostgreSQL driver is the pinned `pg@8.23.0`; no ORM is used.
