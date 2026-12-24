# discovery-engine

Microsserviço do ecossistema **FindMyParty** que decide quais perfis cada usuário vê para dar swipe.

## Responsabilidades

- Mantém no próprio Postgres uma cópia dos dados necessários ao discovery: perfis (`profiles`), matches (`matches`) e swipes (`swipes`), alimentada por eventos do ProfileService e do MatchService
- Executa o **discovery** de um perfil: escolhe os candidatos a sugestão e publica `discovery.suggestion.created`, consumido pelo MatchService (que guarda as sugestões no Redis e as entrega em `GET /suggestions`)
- Pede um novo discovery (`discovery.discovery.triggered`) quando um perfil ativo é gravado e após cada match
- Reabastece a lista de um usuário quando ela esvazia no Match (`match.suggestion.depleted`)

Não tem rotas de negócio nem prefixo no Gateway: as rotas HTTP (`/health`, `/metrics`, `/docs`) são só para operação, acessadas direto na porta 3004.

## Stack

- **Runtime:** Node.js 22+ com TypeScript (ESM, imports com extensão `.js`)
- **HTTP:** Fastify 5 (Swagger, CORS, Helmet)
- **Banco de dados:** PostgreSQL 16 via Kysely (migrations rodadas no boot)
- **Mensageria:** RabbitMQ 3.13 via amqplib (confirm channel, mensagens persistentes)
- **Validação:** Zod
- **Observabilidade:** OpenTelemetry (OTLP + exporter Prometheus) + Sentry opcional + Pino
- **Testes:** Vitest

## Iniciando

```bash
./start.sh   # Postgres + RabbitMQ (reutilizado se já estiver no ar) + OTel Collector, Prometheus, Loki, Tempo e Grafana, e inicia o serviço
```

O `start.sh` verifica Node 22+ e Docker, cria o `.env` a partir do `.env.example` se não existir, roda `npm install` se não houver `node_modules`, sobe o Postgres e a stack de observabilidade (sempre: o `/health` verifica o OTel Collector), espera Postgres e RabbitMQ ficarem saudáveis e termina com `npm run dev`.

**RabbitMQ compartilhado:** todos os serviços do FindMyParty usam **um único broker** (`guest`/`guest`). Se já houver um RabbitMQ no ar (subido pelo `start.sh` de qualquer outro serviço, ou respondendo em `:15672`), ele é reutilizado e o container `rabbitmq` deste compose não sobe. Se este for o primeiro serviço a subir, o broker é o deste compose; derrubá-lo com `docker compose down` desconecta os outros serviços.

O serviço fica disponível em `http://localhost:3004` e o Swagger em `http://localhost:3004/docs`.

### Portas

| Componente | Porta |
|---|---|
| HTTP | **3004** |
| PostgreSQL (`discovery_engine`, usuário `user`/`password`) | **5436** |
| RabbitMQ (compartilhado) | AMQP **5672** · UI **15672** |
| Grafana | **3031** |
| OTel Collector · Prometheus · Loki · Tempo | 4327/4328 · 9091 · 3101 · 3201 |

A stack de observabilidade tem portas de host próprias (as do ProfileService são 4317/4318, 9090, 3100, 3200 e 3030), então as duas podem rodar juntas. Mapa completo do workspace em [`../CONTRACTS.md`](../CONTRACTS.md#mapa-de-portas-desenvolvimento-local).

## Configuração

Variáveis validadas com Zod em `src/config/env.ts` (variável obrigatória ausente → o processo encerra com mensagem clara). Copie `.env.example` para `.env` (o `start.sh` faz isso).

| Variável | Padrão | Descrição |
|---|---|---|
| `PORT` | `3004` | Porta HTTP |
| `DATABASE_URL` | — | URL PostgreSQL (`postgresql://user:password@localhost:5436/discovery_engine`) |
| `RABBITMQ_URL` | — | URL AMQP (`amqp://guest:guest@localhost:5672`) |
| `NODE_ENV` | `development` | `development` / `production` / `test` |
| `LOG_LEVEL` | `info` | `fatal` / `error` / `warn` / `info` / `debug` / `trace` |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | — | URL do OTel Collector (`http://localhost:4328`, a stack de observabilidade deste serviço). Verificado pelo `/health` |
| `SENTRY_DSN` | vazio | (opcional) DSN do Sentry; o serviço sobe normalmente sem ele |
| `DISCOVERY_BATCH_SIZE` | `50` | Máximo de perfis por lote de sugestões (inteiro positivo) |
| `DISLIKE_RESUGGEST_AFTER_DAYS` | `30` | Dias que um perfil rejeitado fica fora da lista de quem o rejeitou (inteiro ≥ 1) |
| `MATCH_RETRY_DELAY_MS` | `30000` | Espera entre tentativas de um match cujo perfil ainda não chegou (TTL da fila de retry) |
| `MATCH_RETRY_MAX_ATTEMPTS` | `5` | Tentativas antes de mandar o match para a DLQ |

Não há `JWT_SECRET`: o serviço não tem rotas autenticadas.

## Endpoints

| Método | Path | Descrição |
|---|---|---|
| `GET` | `/health` | `200 { status: "ok", dependencies: { postgres, rabbitmq, otel } }` ou `503 { status: "degraded", ... }` |
| `GET` | `/metrics` | Métricas Prometheus |
| `GET` | `/docs` | Swagger UI |

O `/health` verifica cada dependência de verdade, com limite de 3 s por verificação (estourou → `error`):

- `postgres`: `SELECT 1`;
- `rabbitmq`: conexão ativa no connection manager (vira `error` assim que a conexão cai e volta a `ok` após a reconexão);
- `otel`: SDK iniciado **e** o OTel Collector aceitando um export OTLP/HTTP vazio em `OTEL_EXPORTER_OTLP_ENDPOINT/v1/traces`. Se a stack de observabilidade não estiver no ar (o `start.sh` sempre a sobe), `otel` fica `error` e o `/health` responde `503`.

Métricas próprias:

| Métrica | Incrementada quando |
|---|---|
| `discovery_engine_discoveries_triggered_total` | Um discovery é executado |
| `discovery_engine_suggestions_published_total` | Um `discovery.suggestion.created` é publicado |
| `discovery_engine_replenishments_total` | Um `match.suggestion.depleted` é recebido |
| `discovery_engine_match_retries_total` | Um match é reenviado para a fila de retry |

## Eventos RabbitMQ

Contrato completo em [`../CONTRACTS.md`](../CONTRACTS.md#discoveryengine-3004). Routing keys seguem `[serviço].[entidade].[ação]`; filas seguem `<consumidor>.<publisher>.<entidade>`. Todos os nomes ficam em `src/adapters/messaging-topology.ts` (as chaves publicadas vêm de `src/domain/events.ts`).

### Fluxo de eventos

```
Profile  --profile.profile.updated-->  Discovery  (upsert last-write-wins; perfil ativo gravado → discovery.discovery.triggered)
Match    --match.swipe.created-------> Discovery  (grava o último swipe do par; não dispara discovery)
Match    --match.match.created-------> Discovery  (grava o match → discovery.discovery.triggered para os dois perfis)
Match    --match.suggestion.depleted-> Discovery  (contrato proposto: roda o discovery do perfil)
Discovery --discovery.discovery.triggered--> Discovery  (roda o discovery do perfil)
Discovery --discovery.suggestion.created---> Match      ({ profileId, suggestions } → Redis do Match)
```

Não há laço: o handler de `discovery.discovery.triggered` só publica `discovery.suggestion.created`, e o Match só publica `match.suggestion.depleted` quando a lista esvazia.

### Consumidos

| Exchange (dono) | Routing key | Fila | Retry | DLQ | Payload |
|---|---|---|---|---|---|
| `profile.events` (Profile) | `profile.profile.updated` | `discovery-engine.profile.profile` | — | `discovery-engine.profile.profile.dlq` | `Profile` completo; lê `id`, `isActive`, `isDM`, `isPlayer`, `isRemote`, `experience`, `latitude`, `longitude`, `createdAt`, `updatedAt` |
| `match` (Match) | `match.match.created` | `discovery-engine.match.match` | `discovery-engine.match.match.retry` | `discovery-engine.match.match.dlq` | `{ id_profile1, id_profile2, data }` |
| `match` (Match) | `match.swipe.created` | `discovery-engine.match.swipe` | — | `discovery-engine.match.swipe.dlq` | `{ requesterId, targetId, liked }` |
| `match` (Match) | `match.suggestion.depleted` *(proposto, o Match ainda não publica)* | `discovery-engine.match.suggestion` | — | `discovery-engine.match.suggestion.dlq` | `{ profileId }` |
| `discovery.events` (Discovery) | `discovery.discovery.triggered` | `discovery-engine.discovery.discovery` | — | `discovery-engine.discovery.discovery.dlq` | `{ profileId }` |

### Publicados

| Exchange | Routing key | Payload | Consumidor |
|---|---|---|---|
| `discovery.events` | `discovery.discovery.triggered` | `{ "profileId": "<uuid>" }` | o próprio Discovery |
| `suggestion` | `discovery.suggestion.created` | `{ "profileId": "<uuid>", "suggestions": ["<uuid>", ...] }` | MatchService |

### Retry e DLQ

- **DLQ:** cada fila principal é declarada com `x-dead-letter-exchange: <fila>.dlq`. O serviço cria a exchange `<fila>.dlq` (topic, durable), a fila `<fila>.dlq` (durable) e o binding `#` entre elas. JSON inválido, payload fora do schema ou erro inesperado → `nack` sem requeue → a mensagem fica parada na `.dlq`, visível na UI do RabbitMQ. Não há reprocessamento automático: a reinjeção, se necessária, é manual pela UI.
- **Retry (só matches):** um `match.match.created` que chega antes da cópia de um dos perfis gera `ProfileNotYetAvailableError`. O consumidor lê o header `x-retry-count` (0 se ausente); abaixo de `MATCH_RETRY_MAX_ATTEMPTS`, reenvia a mensagem original para `discovery-engine.match.match.retry` com o contador + 1 e dá `ack`. A fila de retry tem TTL `MATCH_RETRY_DELAY_MS` e devolve a mensagem para `discovery-engine.match.match` quando ele expira. No limite, a mensagem vai para `discovery-engine.match.match.dlq`. Nenhum outro erro é retentado.
- **Mudar `MATCH_RETRY_DELAY_MS`:** o TTL é argumento da fila `discovery-engine.match.match.retry`, e o broker recusa redeclarar uma fila com argumento diferente (`PRECONDITION_FAILED - inequivalent arg 'x-message-ttl'`); o serviço não sobe. Antes de reiniciar com o novo valor, apague a fila de retry (vazia) na UI ou com `curl -u guest:guest -X DELETE "http://localhost:15672/api/queues/%2F/discovery-engine.match.match.retry?if-empty=true"`.

## Regras do discovery

Para um perfil `P`, os candidatos são perfis que:

- estão ativos (`is_active = true`);
- não são o próprio `P`;
- não têm match com `P` (em qualquer das duas colunas de `matches`);
- não foram curtidos por `P` (um like exclui para sempre, aguardando a reciprocidade);
- não foram rejeitados por `P` nos últimos `DISLIKE_RESUGGEST_AFTER_DAYS` dias (contados do último dislike; depois do prazo podem voltar).

São ordenados por `updated_at DESC` (mais recentes primeiro) e limitados a `DISCOVERY_BATCH_SIZE`. **Quem rejeitou `P` continua aparecendo para `P`**: só os swipes do próprio `P` filtram a lista dele. Perfil inexistente, inativo ou sem candidatos → nada é publicado.

Perfis atualizados usam **last-write-wins** por `updatedAt`: um evento com `updatedAt` igual ou menor que o gravado é descartado. Perfil desativado (`isActive: false`) sai dos próximos lotes, mas pode continuar nas sugestões já entregues ao Match até o TTL do Redis expirar.

## Banco de dados

| Tabela | Conteúdo |
|---|---|
| `profiles` | Cópia dos perfis (`is_active`, `is_dm`, `is_player`, `is_remote`, `experience`, localização, `created_at`/`updated_at` vindos do Profile). Índice `(is_active, updated_at DESC)` |
| `matches` | Pares de perfis com match (FK para `profiles`) |
| `swipes` | Último swipe de cada par `(requester_id, target_id)`: `liked`, `swiped_at`. Sem FK para `profiles` |

**Dados locais antigos:** perfis gravados antes da versão com last-write-wins têm `updated_at` local. Em desenvolvimento, rode `POST /profiles/resync` diretamente no ProfileService (`http://localhost:3001/profiles/resync`, só fora de produção; a rota é bloqueada no Gateway) ou recrie o volume do Postgres: `docker compose rm -sf postgres`, `docker volume rm <projeto>_postgres_data` (nome exato em `docker volume ls`) e `./start.sh`. Evite `docker compose down -v`: se o RabbitMQ compartilhado for o deste compose, ele também cai e perde os dados.

## Migração de filas

As filas deste serviço mudaram de nome para seguir `<consumidor>.<publisher>.<entidade>` e ganharam DLQ própria. Declarar uma fila existente com argumentos diferentes falha no broker, por isso as antigas não são reaproveitadas; e, como continuam ligadas às exchanges, **acumulam mensagens** que ninguém consome.

Num broker que já rodou a versão anterior, apague na UI do RabbitMQ (`http://localhost:15672` → **Queues** → fila → **Delete queue**):

- `discovery-engine.profile.updated`
- `discovery-engine.match.created`
- `discovery-engine.discovery.triggered`

Em **Exchanges**, apague também `match.events` e `discovery.dlx` se nenhum outro serviço as usar (o MatchService publica na exchange `match`, e as DLQs agora usam `<fila>.dlq`).

Pela linha de comando, o equivalente é:

```bash
for queue in discovery-engine.profile.updated discovery-engine.match.created discovery-engine.discovery.triggered; do
  curl -u guest:guest -X DELETE "http://localhost:15672/api/queues/%2F/$queue"
done
```

## Desenvolvimento

```bash
npm run dev        # inicia com tsx (lê .env)
npm run dev:watch  # idem, reiniciando ao salvar
npm test           # vitest
npm run typecheck  # tsc --noEmit, incluindo os testes
npm run test:e2e   # ponta a ponta com Gateway, Profile, Match e Discovery no ar (docs/e2e-check.md)
npm run build      # compila para dist/ (npm start roda o build)
```

Roteiro de verificação de ponta a ponta com os outros serviços: [`docs/e2e-check.md`](docs/e2e-check.md).

## Arquitetura

Hexagonal (Ports and Adapters); o domínio não importa adapters, config, logger nem módulos built-in do Node.

```
src/
  config/                 env (Zod) e observabilidade (OpenTelemetry, Sentry)
  shared/                 logger, errors, retry
  domain/
    entities/             Profile, Match, Swipe
    ports/inbound|outbound  interfaces (use case, repositórios, publisher, métricas, logger)
    use-cases/            regras de negócio do discovery
    events.ts             routing keys publicadas
    errors.ts             erros de domínio (ProfileNotYetAvailableError)
  application/            DiscoveryService
  adapters/
    messaging-topology.ts exchanges, filas, routing keys, DLQs e retry
    inbound/http/         /health, /metrics, Swagger
    inbound/messaging/    subscriber (consumeQueue, handlers, schemas Zod)
    outbound/db/          repositórios Postgres e em memória, migrations
    outbound/messaging/   publisher e gerenciador de conexão/reconexão do RabbitMQ
    outbound/metrics/     métricas OpenTelemetry
  main.ts                 boot: OTel → env → Postgres + migrations → RabbitMQ → subscribers → HTTP → sinais
```
