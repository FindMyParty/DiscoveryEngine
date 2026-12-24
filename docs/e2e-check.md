# Verificação de ponta a ponta (US-018)

Prova a integração do Discovery Engine com Gateway, Profile e Match usando os serviços reais. O roteiro é automatizado em [`tests/e2e/ecosystem.e2e.mjs`](../tests/e2e/ecosystem.e2e.mjs): Node 22, sem dependências. Todas as chamadas de negócio passam pelo Gateway (`http://localhost:3000`). Os eventos são observados por filas temporárias ligadas às exchanges, e o banco do Discovery é lido com `psql` no container.

## 1. Subir os serviços

Cada serviço pelo próprio `start.sh`, um terminal por serviço. O ProfileService sobe primeiro porque fornece o RabbitMQ; os outros reutilizam o broker que já estiver no ar.

```bash
cd ProfileService  && ./start.sh
cd GatewayService  && ./start.sh
cd MatchService    && ./start.sh
cd DiscoveryEngine && ./start.sh   # sobe também a observabilidade (o /health verifica o OTel Collector)
```

Esperado: `GET /health` responde `200` em `:3000`, `:3001`, `:3003` e `:3004` (no Discovery, com `postgres`, `rabbitmq` e `otel` iguais a `ok`). Deve haver um único container publicando a porta 5672 (`docker ps --filter publish=5672`).

## 2. Rodar

```bash
cd DiscoveryEngine && npm run test:e2e
```

Leva cerca de 1 min 30 s: o passo 7 espera o cooldown de reabastecimento do Match (`REPLENISH_COOLDOWN_SECONDS`, default 60 s). Se o Match usar outro valor, rode com `E2E_REPLENISH_COOLDOWN_SECONDS=<valor>`. O script termina com código `0` só se todas as verificações passarem.

## 3. O que é verificado

| # | Passo | Verificações |
|---|---|---|
| 0 | Health | `/health` do Discovery `200` com `postgres`, `rabbitmq` e `otel` iguais a `ok` |
| 1 | Registro de A, B e C no Gateway e criação dos perfis (`POST /profile/profiles`) | O Discovery copia os 3 perfis ativos; B (criado depois de A) recebe A; C recebe `[B, A]` (`updated_at DESC`) |
| 2 | A lista de A começa vazia no Match | `GET /match/suggestions` vazio → o Match publica `match.suggestion.depleted` → o Discovery publica o lote → a próxima chamada de A devolve B; a de B devolve A |
| 3 | Like mútuo A ↔ B (`POST /match/swipes`) | `202` nos dois swipes; o par fica em `matches` e os dois likes em `swipes`; dois `discovery.discovery.triggered` (A e B); o novo lote de A não traz B e o de B não traz A |
| 4 | Dislike de A em C | `swipes` registra `(A, C, liked = false)` |
| 5 | `PUT /profile/profiles/:id { isActive: false }` em B | A linha de B em `profiles` fica com `is_active = false`; perfil inativo não dispara discovery |
| 6 | A lista de C esvazia | O lote de reabastecimento de C traz A e não traz B |
| 7 | Novo perfil D; depois do cooldown, a lista de A esvazia | O lote de A é exatamente `[D]` (B tem match e está inativo; C foi rejeitado há menos de 30 dias); a próxima chamada de A devolve D; `discovery_engine_replenishments_total` aumenta |
| 8 | DLQs | Todas as `discovery-engine.*` e `match-service.*` terminadas em `.dlq`/`.retry` estão vazias (`rabbitmqctl list_queues`) |

No fim, o script desativa os perfis de teste (assim eles não entram nas próximas execuções) e remove as filas de observação. Os usuários continuam no Gateway, porque não há rota de exclusão; cada execução usa e-mails novos (`<nome>-<timestamp>@e2e.findmyparty.test`).

## 4. Último resultado

**2026-12-24:** **22/22** verificações passaram em duas execuções seguidas. Serviços subidos pelos próprios `start.sh`, com um único RabbitMQ (o container do ProfileService) e o MatchService já com as correções M1–M3. Nenhum log de erro no Discovery nem no Match durante as execuções.

## 5. Inspeção manual (opcional)

```bash
# Filas do Discovery: 5 principais, 5 .dlq e a .retry de match
docker exec $(docker ps -q --filter publish=5672) rabbitmqctl list_queues -q name messages | grep discovery-engine

# Cópia local no Discovery
docker compose exec -T postgres psql -U user -d discovery_engine -c "select id, is_active, updated_at from profiles order by updated_at desc limit 10"
docker compose exec -T postgres psql -U user -d discovery_engine -c "select * from swipes order by swiped_at desc limit 10"

# Métricas
curl -s http://localhost:3004/metrics | grep ^discovery_engine_
```

Traces em Grafana (`http://localhost:3031` → Explore → Tempo) ou na API do Tempo (`http://localhost:3201/api/search?tags=service.name%3Ddiscovery-engine`).
