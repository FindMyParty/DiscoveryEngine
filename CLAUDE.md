# CLAUDE.md

Read this entire file before writing any code.

---

## Stack

| Layer | Technology |
|---|---|
| Backend | Node.js w/ TypeScript |
| Relational DB | PostgreSQL (kysely) |
| Messaging | RabbitMQ (amqplib) |
| Validation | zod |
| Logger | pino |
| Tests | vitest |
| Observability | OpenTelemetry · Prometheus · Loki · Tempo · Grafana |

---

## Structure and Architecture

This application should implement Hexagonal Architectural Pattern, so every domain must have zero knowledge of infrastructure. Also, any unnecessary folder or configuration from the Skeleton to this application in specific should be ignored.
The folder structure and base configuration should use the application Skeleton (which is in the same root folder as this project) as the base example. It should include TypeScript as a tool that needs to be configured.

Where things live:
- Inbound RabbitMQ subscribers (generic `consumeQueue`, one handler per queue, zod event schemas): `src/adapters/inbound/messaging/`
- Messaging topology (every exchange, queue, routing key, DLQ and retry queue name): `src/adapters/messaging-topology.ts` — the only place those names appear as literals. Routing keys **published** by this service are defined in `src/domain/events.ts` and re-exported by the topology
- Publisher and RabbitMQ connection/reconnection manager: `src/adapters/outbound/messaging/`
- Domain errors (e.g. `ProfileNotYetAvailableError`): `src/domain/errors.ts`; ports in `src/domain/ports/inbound` and `src/domain/ports/outbound`

The full contract (queues, payloads, metrics) is in the root `CONTRACTS.md`, section "DiscoveryEngine (:3004)".

### Inbound Communications

All inbound events come from RabbitMQ. Queues follow `<consumer>.<publisher>.<entity>`:

| Exchange (owner) | Routing key | Queue | Purpose |
|---|---|---|---|
| `profile.events` (Profile) | `profile.profile.updated` | `discovery-engine.profile.profile` | Profile created, updated or resynced (same key). Stored with last-write-wins by `updatedAt`; an active saved profile triggers a discovery |
| `match` (Match) | `match.match.created` | `discovery-engine.match.match` | Two profiles matched. Stored in `matches`; triggers a discovery for each profile. Retried while a profile is not copied yet |
| `match` (Match) | `match.swipe.created` | `discovery-engine.match.swipe` | A like or dislike. Last swipe of each `(requester, target)` pair is stored in `swipes` |
| `match` (Match) | `match.suggestion.depleted` (proposed contract, not published by the Match yet) | `discovery-engine.match.suggestion` | The user's suggestion list is empty in the Match: run the discovery for `{ profileId }` |
| `discovery.events` (this service) | `discovery.discovery.triggered` | `discovery-engine.discovery.discovery` | Requests a discovery for `{ profileId }`. Discovery is the process of defining the suggestions of profiles to be matched (or not) by the user |

**Dead letter queues:** every main queue has `x-dead-letter-exchange: <queue>.dlq`; the service declares that exchange (topic, durable), the queue `<queue>.dlq` and the `#` binding between them. Invalid JSON, schema failures and unexpected errors are `nack`ed without requeue and parked in the DLQ for inspection.

**Retry (match queue only):** when a match references a profile not copied yet (`ProfileNotYetAvailableError`), the consumer republishes the message to `discovery-engine.match.match.retry` (queue TTL `MATCH_RETRY_DELAY_MS`, dead-lettered back to the main queue) with the `x-retry-count` header incremented. After `MATCH_RETRY_MAX_ATTEMPTS` attempts it goes to the DLQ. No other error is retried.

---

### Outbound Communications

The outbound communications are:

| Target | Name | Payload | Purpose |
|---|---|---|---|
| PostgreSQL (`discovery_engine`) | tables `profiles`, `matches`, `swipes` | — | Local copy of the data needed by the discovery (formerly "DataProfileDB") |
| Exchange `suggestion` | `discovery.suggestion.created` | `{ profileId, suggestions: string[] }` | New suggestions for a profile, consumed by the MatchService |
| Exchange `discovery.events` | `discovery.discovery.triggered` | `{ profileId }` | Requests a discovery, processed by this own application |

The publisher picks the exchange from a constant map in the topology (unknown routing key → error), uses a confirm channel and `persistent: true`.

Discovery rule: candidates are active profiles other than the user, without a match with the user, not liked by the user and not disliked by the user within `DISLIKE_RESUGGEST_AFTER_DAYS`; ordered by `updated_at DESC`, up to `DISCOVERY_BATCH_SIZE`. Profiles that disliked the user still appear to them. Nothing is published when the profile is missing, inactive or has no candidates.

### SQL Database

The configuration and manipulation of the database should be done through migrations.

### RabbitMQ — asynchronous events

Used for all side effects that do not require an immediate response.
A service publishes an event and moves on — it never waits for downstream reactions.

Routing key pattern: `[service].[entity].[action]`

Examples:
- `profile.user.created`
- `match.match.created`
- `party.member.joined`
- `chat.message.sent`

Always publish through `IEventPublisher` — never import the RabbitMQ client directly in a use case.
Failed messages go to dead letter queue automatically.

### TLS strategy

| Layer | Protocol |
|---|---|
| Client → NGINX | HTTPS (TLS termination) |
| NGINX → services | HTTP (private network) |
| Service → service (events) | RabbitMQ over private network |

mTLS between internal services is deferred — not part of the current scope.

---

## Patterns

### Repository pattern
Every database operation lives in a repository class inside `adapters/outbound/db/`.
Repositories implement an outbound port interface defined in `domain/ports/outbound/`.
No query outside a repository. No business logic inside a repository.

### Event-driven architecture
Services communicate exclusively through RabbitMQ events for async operations.
Each service owns its events and is the only publisher of them.
Other services react by subscribing — they never call the origin service directly.

### Clean Code
- Functions do one thing
- Names are self-explanatory — no abbreviations (`usr`, `cfg`, `msg`)
- No magic numbers or strings — use named constants
- Max function length: ~20 lines. Extract if it grows beyond that
- No nested callbacks — async/await throughout
- No commented-out code in commits

---

## Language

All code in English: variable names, function names, class names, comments, commit messages, branch names, error codes, routing keys, column names.

---

Error classes in `src/shared/errors.ts`:
- `AppError(message, statusCode, code)`
- `NotFoundError(resource)`
- `ValidationError(message)`
- `UnauthorizedError()`
- `ConflictError(message)`

---

## Environment variables (required in every service)

Variables used by this service (it has no authenticated routes, so there is no `JWT_SECRET`):

```
PORT                           # default: 3004
DATABASE_URL                   # postgresql://user:password@localhost:5436/discovery_engine
RABBITMQ_URL                   # amqp://guest:guest@localhost:5672 (shared broker)
NODE_ENV                       # default: development
LOG_LEVEL                      # default: info
OTEL_EXPORTER_OTLP_ENDPOINT    # OTel Collector URL
SENTRY_DSN                     # optional
DISCOVERY_BATCH_SIZE           # default: 50 — max suggestions per discovery
DISLIKE_RESUGGEST_AFTER_DAYS   # default: 30 — days a disliked profile stays out of the list
MATCH_RETRY_DELAY_MS           # default: 30000 — TTL of the match retry queue
MATCH_RETRY_MAX_ATTEMPTS       # default: 5 — retries before a match goes to the DLQ
```

Validated with zod at boot. Missing required var = process exits with a clear message.
Never use `process.env` outside `src/config/env.ts`.

---

## Health check

Every service exposes `GET /health` — no auth required.

```json
{
  "status": "ok",
  "dependencies": {
    "postgres": "ok",
    "rabbitmq": "ok"
  }
}
```

---

## Boot sequence (`main.ts`)

1. Initialize OpenTelemetry SDK (must be first — patches modules at startup)
2. Validate env vars
3. Connect database
4. Connect RabbitMQ
5. Register queue subscribers
6. Handle `SIGTERM` and `SIGINT` — graceful shutdown

---

## Observability

Every service is instrumented with **OpenTelemetry** from day one.
The OTel SDK is the only instrumentation layer — it exports to all backends without code changes.

| Concern | Tool |
|---|---|
| Logs | Loki (collected via pino + pino-loki transport) |
| Metrics | Prometheus (each service exposes `GET /metrics`) |
| Tracing | Tempo (distributed traces via OTel exporter) |
| Dashboards | Grafana (unified view of logs, metrics, traces) |

### Instrumentation rules

- Initialize the OTel SDK in `main.ts` before anything else — it must patch modules at startup
- Every service exports traces to the OTel Collector; never export directly to Tempo or Jaeger
- Span names follow the pattern: `[service].[operation]` (e.g. `profile.createUser`)
- Never log sensitive data — no passwords, tokens, or PII in logs or spans
- Sentry DSN is an env var (`SENTRY_DSN`) — optional, service starts normally if absent

### Required env vars for observability

The list below is just an example and should be adjusted by the context of the application.

```
OTEL_EXPORTER_OTLP_ENDPOINT   # OTel Collector URL
SENTRY_DSN                     # optional
```

### Health check includes observability status

```json
{
  "status": "ok",
  "dependencies": {
    "postgres": "ok",
    "rabbitmq": "ok",
    "otel": "ok"
  }
}
```

---

## GitFlow

| Branch | Purpose |
|---|---|
| `main` | Production — protected, merge via PR only |
| `develop` | Integration — base for all feature branches |
| `feature/[name]` | New feature — branched from `develop` |
| `fix/[name]` | Bug fix — branched from `develop` |
| `hotfix/[name]` | Critical production fix — branched from `main` |
| `release/[version]` | Release prep — branched from `develop` |

Commit message format: `type: short description`
Types: `feat` · `fix` · `refactor` · `test` · `docs` · `chore`

Examples:
- `feat: add character availability field`
- `fix: correct compatibility score calculation`
- `refactor: extract message mapper to separate class`
