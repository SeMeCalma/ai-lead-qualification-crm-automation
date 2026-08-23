# AI Lead Qualification & CRM Automation

An AI-assisted lead qualification system that scores B2B leads, turns
qualification decisions into durable CRM actions, and routes high-value leads
to HubSpot and Slack.

Built with deterministic scoring, optional AI evaluation, durable effect
execution, idempotent suppression, and fail-closed provider integrations.

> The model evaluates. The application scores. The application decides.

## At a glance

- Validates and normalizes inbound leads against closed JSON Schema contracts.
- Combines explainable deterministic scoring (0–75) with an optional,
  code-derived AI contribution (0–25).
- Keeps final `hot`, `warm`, or `cold` classification in application code.
- Converts qualification into a versioned `ActionPlan` with deterministic
  effect identities and an allowlisted CRM payload.
- Executes effects through provider-neutral adapters and either a process-local
  in-memory store or a durable PostgreSQL ledger.
- Supports explicitly authorized HubSpot CRM writes and create-once Slack HOT
  alerts while keeping real writes disabled by default.

The normal test suite and local demos use synthetic `.example` data and do not
call model or commercial providers.

## How it works

1. Validate the raw lead and normalize it into the internal contract.
2. Apply deterministic business rules for up to 75 points.
3. Optionally send a PII-minimized payload to an LLM for bounded qualitative
   components; validate the response and derive up to 25 points in code.
4. Apply the confidence gate, calculate the total score, and classify the lead
   in application code.
5. Produce a closed, versioned commercial action plan for the final category.
6. Validate the plan structurally and semantically, then execute it through a
   replaceable effect store and provider adapters.
7. Persist claims, partial progress, safe external references, and suppression
   state when PostgreSQL is enabled.

Invalid input produces no effects. An unavailable or invalid AI provider falls
back to deterministic qualification with zero effective AI points.

## Architecture

```mermaid
flowchart TB
    Lead[Inbound lead] --> Input[Validate and normalize]
    Input --> Deterministic[Deterministic scoring<br/>0–75]
    Input --> SafeAI[PII-minimized AI input]
    SafeAI --> Provider[Optional OpenAI or Ollama provider]
    Provider --> ValidateAI[Validate structured components]
    ValidateAI --> AIScore[Application derives AI score<br/>and applies confidence gate]
    Deterministic --> Qualification[Application calculates total<br/>and decides HOT / WARM / COLD]
    AIScore --> Qualification

    Input --> Planner[Pure action planner]
    Qualification --> Planner
    Planner --> Plan[Versioned ActionPlan]
    Plan --> PlanValidation[Structural and semantic validation]
    PlanValidation --> Executor[Effect Executor<br/>coordinates execution]

    Executor --> Store[EffectStore<br/>claim · state · dependencies · suppression]
    Store -. implementation .-> Memory[InMemoryEffectStore<br/>process-scoped]
    Store -. implementation .-> Postgres[PostgresEffectStore<br/>durable ledger]
    Store -->|claim plus atomic dependency_results| Executor

    Executor --> HubSpotAdapter[HubSpot adapter]
    Executor --> SlackAdapter[Slack adapter]
    HubSpotAdapter --> HubSpot[HubSpot CRM]
    SlackAdapter --> Slack[Slack]
```

The store never calls HubSpot or Slack. It controls effect state and returns a
claim decision to the executor. For the HOT Slack alert, the claim includes the
CRM `dependency_results` captured atomically by the store; the Slack path uses
that snapshot and does not reread dependencies after the claim. See the
[architecture notes](docs/architecture.md) and
[effect execution contract](docs/effect-execution.md).

## Verified Results

These results are evidence from automated checks and controlled test accounts,
not claims about production operation.

### Automated verification

- Offline unit and mock-based tests cover validation, scoring boundaries,
  qualification fallback, action-plan trust boundaries, provider adapters,
  executor concurrency, safe diagnostics, and idempotent suppression.
- Isolated PostgreSQL integration tests cover migrations, atomic claims,
  leases, retries, recovery, dependency snapshots, process restarts, and
  create-once behavior.
- A local Ollama observation used `qwen3.5:9b` for 15 sequential runs—five each
  for synthetic HOT, WARM, and COLD fixtures. All outputs passed the full local
  AI schema and showed zero within-fixture variance. This small synthetic run is
  not a benchmark or evidence of model generalization.

### Controlled HubSpot Developer Test Account validation

- WARM: Contact plus normal follow-up Task.
- HOT: Contact plus Deal plus urgent Task.
- Required Task-to-Contact and Deal-to-Contact associations were verified.
- Identical reruns were suppressed through the durable ledger.
- Only synthetic fixtures and an isolated Developer Test Account were used.

![Controlled HOT CRM result in HubSpot](assets/screenshots/hubspot-hot-lead.png)

*Controlled HOT CRM evidence: the Contact, high-priority follow-up Task, and
associated NovaTech `ai_automation` Deal. Other HubSpot-generated interface
content is not attributed to NexoFlow.*

### Controlled Slack validation

- One HOT `sales.hot_alert.create_once` effect was delivered to an isolated
  Slack workspace after its three CRM dependencies succeeded.
- The sanitized Slack external reference was persisted durably.
- A subsequent identical execution was suppressed as create-once.

![Controlled HOT alert delivered to Slack](assets/screenshots/slack-hot-alert.png)

*A single controlled HOT alert delivered by the NexoFlow HOT Lead Alerts app to
an isolated Slack workspace and channel. Its durable `create_once` state supports
later suppression; it is not an exactly-once external-delivery guarantee.*

### Deliberate limitations

- The OpenAI adapter reached the Responses API, but the authorized real test
  was blocked by HTTP 429 `insufficient_quota`. It is implemented and covered
  by mocks, but has not completed a successful end-to-end OpenAI evaluation.
- The system does not claim exactly-once external delivery. PostgreSQL cannot
  close the crash window between provider success and durable completion.
- Real integrations were validated in controlled, synthetic environments; they
  are not presented as production deployments.

## Engineering Highlights

- **Explainable hybrid qualification.** Deterministic rules remain visible and
  testable; optional AI supplies only bounded qualitative components.
- **Application-owned decisions.** Models cannot return aggregate scores,
  categories, or commercial actions. The application derives all three.
- **Closed action contract.** A versioned `ActionPlan` and executable policy
  define exact effect types, order, dependencies, operations, and priorities.
- **Provider-neutral boundaries.** LLM, CRM, and alert providers sit behind
  small interfaces; business rules are not duplicated inside adapters.
- **Durable execution ledger.** PostgreSQL persists effect identity, desired and
  applied state, claims, leases, attempts, partial success, and safe references.
- **Idempotent suppression.** Stable identities suppress unchanged upserts and
  successful create-once effects across process restarts.
- **Atomic dependency snapshot.** Dependency state and safe references are
  captured in the same claim transaction, avoiding a post-claim TOCTOU read.
- **Explicit failure lifecycle.** Retryable failures, terminal failures, lease
  expiry, stale tokens, and audited administrative recovery are distinct states.
- **Fail-closed real-write controls.** Fixed runners, account/workspace guards,
  loopback `_test` database guards, closed destinations, and safe defaults limit
  accidental external effects.
- **Data minimization.** Synthetic fixtures use reserved domains; AI input,
  effect payloads, Slack messages, and diagnostics each have explicit allowlists.

Deep dives: [qualification architecture](docs/architecture.md),
[action planning](docs/action-planning.md),
[PostgreSQL guarantees](docs/postgres-effect-store.md), and
[provider-safe AI output](docs/ai-output-contract.md).

## Explore the project

### Commercial action policy

| Final result | Planned effects |
| --- | --- |
| `hot` | Contact + Deal + urgent follow-up Task + create-once Slack alert |
| `warm` | Contact + normal follow-up Task |
| `cold` | Contact |
| Invalid input | No effects |

In code, these map to `crm.lead.upsert`, `crm.opportunity.upsert`,
`crm.follow_up.upsert`, and `sales.hot_alert.create_once`. The
[policy v1 documentation](docs/action-planning.md) defines the exact dependency
graph.

### Tech stack

- Node.js and the built-in `node:test` runner
- JSON Schema Draft 2020-12 with Ajv
- PostgreSQL with `pg` and versioned SQL migrations
- OpenAI Responses API and local Ollama Chat API
- HubSpot REST APIs and Slack Web API through native `fetch`
- Docker Compose for the isolated PostgreSQL test service

### Quick start

```powershell
npm ci
npm test
npm run demo
npm run demo:effects
```

The demos are local and synthetic. They print identifiers, scores, categories,
statuses, and invocation counts without unnecessary PII.

For the optional durable path:

```powershell
npm run db:postgres:up
npm run test:postgres
npm run demo:postgres
```

The PostgreSQL integration suite is destructive only inside a guarded,
loopback database whose name ends in `_test` and whose URL contains no query
parameters. See [the durable-store guide](docs/postgres-effect-store.md).

### Safe execution

- `.env` is ignored; [`.env.example`](.env.example) contains safe names and
  placeholders only.
- `HUBSPOT_ALLOW_REAL_WRITES=false` and `SLACK_ALLOW_REAL_WRITES=false` are the
  defaults.
- `npm test` does not require PostgreSQL, an LLM, HubSpot, or Slack.
- Real-provider commands are opt-in, fixed to synthetic fixtures, and require
  explicit configuration and authorization.
- Provider errors are reduced to bounded, allowlisted diagnostics; secrets,
  headers, raw requests, raw provider bodies, and stack traces do not cross the
  integration boundary.

### Real integrations

| Integration | Status | Explicit command | Details |
| --- | --- | --- | --- |
| OpenAI | Implemented; real request quota-blocked | `npm run test:openai` | [Guide](docs/openai-integration.md) |
| Ollama | Local end-to-end path validated | `npm run test:ollama` | [Guide](docs/ollama-integration.md) |
| HubSpot WARM | Controlled Developer Test Account validation completed | `npm run test:hubspot` | [Guide](docs/hubspot-integration.md) |
| HubSpot HOT | Controlled Developer Test Account validation completed | `npm run test:hubspot:hot` | [Guide](docs/hubspot-integration.md) |
| Slack HOT alert | Controlled isolated-workspace validation completed | `npm run test:slack:hot` | [Guide](docs/slack-integration.md) |

These commands can consume credits or create external effects. Do not run them
without the corresponding isolated environment and explicit authorization.

### Testing

```powershell
npm test               # offline unit and mock-based suite
npm run test:postgres  # isolated PostgreSQL integration suite
```

Real model and commercial integration runners are deliberately excluded from
both normal test commands. The test design emphasizes thresholds, invalid
inputs, schema parity, prompt injection, PII exclusion, concurrency, stale
claims, partial failures, recovery, reconciliation, and sanitized errors.

### Project structure

```text
src/         Qualification, planning, execution, stores, and provider adapters
scripts/     Synthetic demos and explicit integration runners
tests/       Unit, adversarial, mock, and isolated integration coverage
docs/        Contracts, architecture, provider guides, and safety boundaries
examples/    Synthetic lead fixtures using reserved .example domains
schemas/     Authoritative JSON Schema contracts
migrations/  Versioned PostgreSQL effect-ledger migrations
prompts/     Versioned qualitative-evaluation prompt templates
```

### Documentation

| Topic | Document |
| --- | --- |
| System boundaries and data flow | [Architecture](docs/architecture.md) |
| Inbound and normalized data | [Lead input](docs/data-contract.md) · [Normalized lead](docs/normalized-lead-contract.md) |
| Deterministic and AI scoring | [Scoring](docs/scoring.md) · [AI output](docs/ai-output-contract.md) |
| Commercial policy | [Action planning](docs/action-planning.md) |
| Executor and local idempotency | [Effect execution](docs/effect-execution.md) |
| Durable ledger and recovery | [PostgreSQL effect store](docs/postgres-effect-store.md) |
| Provider integrations | [OpenAI](docs/openai-integration.md) · [Ollama](docs/ollama-integration.md) · [HubSpot](docs/hubspot-integration.md) · [Slack](docs/slack-integration.md) |

### Guarantees and limitations

The project guarantees fail-closed contract validation, application-owned
classification, deterministic effect identity, process-scoped duplicate
suppression in memory, and durable claim/suppression state with PostgreSQL.
Invalid leads have zero effects; AI failure preserves deterministic fallback.

It does not provide a public ingestion API, background workers, automatic lease
renewal, an outbox, multi-tenancy, provider-wide exactly-once delivery, email,
Gmail, or n8n. External systems can still fail or be modified independently, so
provider reconciliation and audited recovery remain part of the operational
model.

### Project status

The qualification core, pluggable LLM boundary, commercial action planner,
in-memory and PostgreSQL execution stores, controlled HubSpot flows, and the
create-once Slack HOT alert are implemented. Normal development remains fully
synthetic and safe by default. Production operations, deployment automation,
and additional communication channels remain outside the current scope.
