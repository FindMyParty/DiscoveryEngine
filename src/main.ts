// 1. Initialize OpenTelemetry SDK (must be first — patches modules at startup)
import { checkTelemetry, initTelemetry, shutdownTelemetry } from "./config/observability/telemetry.js";
import { initSentry } from "./config/observability/sentry.js";

// 2. Validate env vars (env is validated on import)
import { env } from "./config/env.js";

const SERVICE_NAME = "discovery-engine";

initTelemetry({
  otlpEndpoint: env.OTEL_EXPORTER_OTLP_ENDPOINT,
  serviceName: SERVICE_NAME,
});

initSentry({
  dsn: env.SENTRY_DSN,
  environment: env.NODE_ENV,
});

import type { FastifyInstance } from "fastify";
import { logger } from "./shared/logger.js";
import { withRetry } from "./shared/retry.js";
import { buildServer } from "./adapters/inbound/http/server.js";
import { registerSubscribers } from "./adapters/inbound/messaging/subscriber.js";
import { checkPostgres, closeDatabase } from "./adapters/outbound/db/client.js";
import { runMigrations } from "./adapters/outbound/db/migrator.js";
import { PostgresProfileRepository } from "./adapters/outbound/db/postgres-profile.repository.js";
import { PostgresMatchRepository } from "./adapters/outbound/db/postgres-match.repository.js";
import { PostgresSwipeRepository } from "./adapters/outbound/db/postgres-swipe.repository.js";
import { RabbitMQConnectionManager } from "./adapters/outbound/messaging/rabbitmq-connection-manager.js";
import { OtelDiscoveryMetrics } from "./adapters/outbound/metrics/otel-discovery-metrics.js";
import { DiscoveryUseCase } from "./domain/use-cases/discovery.use-case.js";
import { DiscoveryService } from "./application/services/discovery.service.js";
import type { IEventPublisher } from "./domain/ports/outbound/event-publisher.port.js";
import type { IDiscoveryMetrics } from "./domain/ports/outbound/discovery-metrics.port.js";

const STARTUP_RETRY = {
  maxAttempts: 10,
  initialDelayMs: 1_000,
  factor: 2,
} as const;

const HTTP_HOST = "0.0.0.0";
const HEALTHY = "ok";
const SUCCESS_EXIT_CODE = 0;
const FAILURE_EXIT_CODE = 1;
const SHUTDOWN_SIGNALS = ["SIGTERM", "SIGINT"] as const;

interface RunningResources {
  server: FastifyInstance;
  rabbitMQ: RabbitMQConnectionManager;
}

async function connectDatabase(): Promise<void> {
  await withRetry(checkPostgres, { ...STARTUP_RETRY, label: "postgres" });
  await runMigrations();
  logger.info("Database connected (PostgreSQL)");
}

function buildDiscoveryService(eventPublisher: IEventPublisher, metrics: IDiscoveryMetrics): DiscoveryService {
  const discoveryUseCase = new DiscoveryUseCase({
    profileRepository: new PostgresProfileRepository(),
    matchRepository: new PostgresMatchRepository(),
    swipeRepository: new PostgresSwipeRepository(),
    eventPublisher,
    metrics,
    logger,
    discoveryBatchSize: env.DISCOVERY_BATCH_SIZE,
    dislikeResuggestAfterDays: env.DISLIKE_RESUGGEST_AFTER_DAYS,
  });
  return new DiscoveryService(discoveryUseCase);
}

async function checkRabbitMQ(rabbitMQ: RabbitMQConnectionManager): Promise<string> {
  if (!rabbitMQ.isConnected()) throw new Error("RabbitMQ disconnected");
  return HEALTHY;
}

async function startHttpServer(rabbitMQ: RabbitMQConnectionManager): Promise<FastifyInstance> {
  const server = await buildServer({
    dependencyCheckers: {
      postgres: checkPostgres,
      rabbitmq: () => checkRabbitMQ(rabbitMQ),
      otel: checkTelemetry,
    },
  });
  await server.listen({ port: env.PORT, host: HTTP_HOST });
  logger.info(`Server listening on port ${env.PORT}`);
  return server;
}

async function closeResource(name: string, close: () => Promise<unknown>): Promise<void> {
  try {
    await close();
    logger.info(`${name} closed`);
  } catch (error) {
    logger.error({ err: error }, `Error closing ${name}`);
  }
}

async function shutdown(signal: string, { server, rabbitMQ }: RunningResources): Promise<void> {
  logger.info({ signal }, "Received shutdown signal, starting graceful shutdown");
  await closeResource("HTTP server", () => server.close());
  await closeResource("RabbitMQ", () => rabbitMQ.close());
  await closeResource("Database", closeDatabase);
  await closeResource("Telemetry", shutdownTelemetry);
  process.exit(SUCCESS_EXIT_CODE);
}

function handleShutdownSignals(resources: RunningResources): void {
  for (const signal of SHUTDOWN_SIGNALS) {
    process.on(signal, () => void shutdown(signal, resources));
  }
}

async function main(): Promise<void> {
  // 3. Connect database and run pending migrations
  await connectDatabase();

  // 4. Connect RabbitMQ
  const rabbitMQ = new RabbitMQConnectionManager({ url: env.RABBITMQ_URL, retryPolicy: STARTUP_RETRY });
  await rabbitMQ.connect();

  // 5. Register queue subscribers (re-registered after every reconnection)
  const metrics = new OtelDiscoveryMetrics();
  const discoveryService = buildDiscoveryService(rabbitMQ.publisher, metrics);
  const matchRetry = { delayMs: env.MATCH_RETRY_DELAY_MS, maxAttempts: env.MATCH_RETRY_MAX_ATTEMPTS };
  await rabbitMQ.onConnected((connection) => registerSubscribers(connection, { discoveryService, metrics, matchRetry }));

  // 6. Start HTTP server
  const server = await startHttpServer(rabbitMQ);

  // 7. Handle SIGTERM and SIGINT — graceful shutdown
  handleShutdownSignals({ server, rabbitMQ });
}

main().catch((error) => {
  logger.error({ err: error }, "Failed to start service");
  process.exit(FAILURE_EXIT_CODE);
});
