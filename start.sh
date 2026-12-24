#!/usr/bin/env bash
# start.sh — inicializa todas as dependências e sobe o discovery-engine
#
# Uso:
#   ./start.sh   # Postgres + RabbitMQ + observabilidade (OTel Collector, Prometheus, Grafana, Loki, Tempo)
#
# A observabilidade sobe sempre: o GET /health verifica o OTel Collector e responde 503 sem ele.
#
# Portas: HTTP 3004 · PostgreSQL 5436 · RabbitMQ 5672/15672 (compartilhado — mapa em ../CONTRACTS.md).
# O RabbitMQ é único para todos os serviços (guest/guest em localhost:5672): se já estiver no ar
# (subido por qualquer repositório), é reutilizado e o container rabbitmq deste compose não sobe.

set -euo pipefail

# ── Cores ──────────────────────────────────────────────────────────────────────
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
CYAN='\033[0;36m'
NC='\033[0m'

info()    { echo -e "${CYAN}[INFO]${NC}  $*"; }
success() { echo -e "${GREEN}[OK]${NC}    $*"; }
warn()    { echo -e "${YELLOW}[WARN]${NC}  $*"; }
error()   { echo -e "${RED}[ERROR]${NC} $*" >&2; }

# ── Pré-requisitos ─────────────────────────────────────────────────────────────
info "Verificando pré-requisitos..."

if ! command -v node &>/dev/null; then
  error "Node.js não encontrado. Instale em https://nodejs.org (versão 22+)"
  exit 1
fi

NODE_VERSION=$(node --version | sed 's/v//' | cut -d. -f1)
if [[ "$NODE_VERSION" -lt 22 ]]; then
  error "Node.js 22+ é obrigatório. Versão atual: $(node --version)"
  exit 1
fi
success "Node.js $(node --version)"

if ! command -v docker &>/dev/null; then
  error "Docker não encontrado. Instale o Docker Desktop em https://www.docker.com/products/docker-desktop"
  exit 1
fi

if ! docker info &>/dev/null; then
  warn "Docker Desktop não está em execução. Tentando iniciar..."

  DOCKER_DESKTOP_PATHS=(
    "/c/Program Files/Docker/Docker/Docker Desktop.exe"
    "/mnt/c/Program Files/Docker/Docker/Docker Desktop.exe"
  )

  STARTED=false
  for path in "${DOCKER_DESKTOP_PATHS[@]}"; do
    if [[ -f "$path" ]]; then
      "$path" &>/dev/null &
      STARTED=true
      break
    fi
  done

  if [[ "$STARTED" == false ]]; then
    # Fallback via cmd.exe (funciona no Git Bash e WSL)
    if command -v cmd.exe &>/dev/null; then
      cmd.exe /c start "" "C:\\Program Files\\Docker\\Docker\\Docker Desktop.exe" &>/dev/null &
      STARTED=true
    fi
  fi

  if [[ "$STARTED" == false ]]; then
    error "Não foi possível localizar o Docker Desktop. Inicie-o manualmente e rode o script novamente."
    exit 1
  fi

  info "Aguardando Docker Desktop inicializar (pode levar até 60 segundos)..."
  RETRIES=60
  until docker info &>/dev/null; do
    RETRIES=$((RETRIES - 1))
    if [[ "$RETRIES" -le 0 ]]; then
      error "Docker Desktop não ficou pronto a tempo. Verifique se ele iniciou corretamente."
      exit 1
    fi
    sleep 2
  done
fi

success "Docker $(docker --version | awk '{print $3}' | tr -d ',')"

# ── Diretório do script ────────────────────────────────────────────────────────
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

# ── Variáveis de ambiente ──────────────────────────────────────────────────────
if [[ ! -f ".env" ]]; then
  warn ".env não encontrado — copiando de .env.example"
  cp .env.example .env
  success ".env criado. Revise as variáveis se necessário."
else
  success ".env encontrado"
fi

# ── Dependências npm ───────────────────────────────────────────────────────────
if [[ ! -d "node_modules" ]]; then
  info "Instalando dependências npm..."
  npm install
  success "Dependências instaladas"
else
  success "node_modules já existe"
fi

# ── Docker Compose ─────────────────────────────────────────────────────────────
COMPOSE_FILES="-f docker-compose.yml -f docker-compose.observability.yml"
info "Subindo infraestrutura completa (Postgres + RabbitMQ + Observabilidade)..."

# ── RabbitMQ compartilhado ─────────────────────────────────────────────────────
rabbitmq_is_up() {
  curl -sf -u guest:guest http://localhost:15672/api/healthchecks/node &>/dev/null
}
rabbitmq_container() {
  docker ps --filter "publish=5672" --format '{{.Names}}' | head -n1
}

RABBIT_CONTAINER="$(rabbitmq_container)"
if [[ -n "$RABBIT_CONTAINER" ]] || rabbitmq_is_up; then
  success "RabbitMQ já está em execução (${RABBIT_CONTAINER:-fora do Docker}) — reutilizando"
  # shellcheck disable=SC2086
  OTHER_SERVICES=$(docker compose $COMPOSE_FILES config --services | tr -d '\r' | grep -vx rabbitmq | tr '\n' ' ')
  # shellcheck disable=SC2086
  docker compose $COMPOSE_FILES up -d $OTHER_SERVICES
else
  info "RabbitMQ não encontrado — subindo o container deste compose"
  # shellcheck disable=SC2086
  docker compose $COMPOSE_FILES up -d
fi

# ── Aguardar Postgres ──────────────────────────────────────────────────────────
info "Aguardando PostgreSQL ficar saudável..."
RETRIES=30
until docker compose exec -T postgres pg_isready -U user -d discovery_engine &>/dev/null; do
  RETRIES=$((RETRIES - 1))
  if [[ "$RETRIES" -le 0 ]]; then
    error "PostgreSQL não ficou saudável a tempo."
    docker compose logs postgres
    exit 1
  fi
  sleep 1
done
success "PostgreSQL pronto"

# ── Aguardar RabbitMQ ──────────────────────────────────────────────────────────
info "Aguardando RabbitMQ ficar saudável..."
RETRIES=30
until rabbitmq_is_up; do
  RETRIES=$((RETRIES - 1))
  if [[ "$RETRIES" -le 0 ]]; then
    error "RabbitMQ não ficou saudável a tempo (http://localhost:15672)."
    exit 1
  fi
  sleep 2
done
success "RabbitMQ pronto"

# ── Resumo de acesso ───────────────────────────────────────────────────────────
echo ""
echo -e "${GREEN}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
echo -e "${GREEN}  Infraestrutura pronta!${NC}"
echo -e "${GREEN}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
echo -e "  PostgreSQL     →  localhost:5436"
echo -e "  RabbitMQ AMQP  →  localhost:5672"
echo -e "  RabbitMQ UI    →  http://localhost:15672  (guest/guest — compartilhado)"
echo -e "  OTel Collector →  localhost:4327 (gRPC) / 4328 (HTTP)"
echo -e "  Prometheus     →  http://localhost:9091"
echo -e "  Grafana        →  http://localhost:3031"
echo -e "  Loki           →  http://localhost:3101"
echo -e "  Tempo          →  http://localhost:3201"
echo -e "  Swagger UI     →  http://localhost:3004/docs"

# ── Iniciar serviço ────────────────────────────────────────────────────────────
echo ""
info "Iniciando discovery-engine em http://localhost:3004 ..."
echo ""
npm run dev
