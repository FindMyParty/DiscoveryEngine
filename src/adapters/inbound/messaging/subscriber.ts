import type { Channel } from "amqplib";
import type { DiscoveryService } from "../../../application/services/discovery.service.js";
import type { IDiscoveryMetrics } from "../../../domain/ports/outbound/discovery-metrics.port.js";
import { ProfileNotYetAvailableError } from "../../../domain/errors.js";
import { QUEUES, assertTopology } from "../../messaging-topology.js";
import { logger } from "../../../shared/logger.js";
import {
  consumeQueue,
  type ConsumeQueueOptions,
  type ConsumerChannel,
  type RetryOptions,
} from "./consume-queue.js";
import {
  discoveryTriggeredSchema,
  profileSwipedSchema,
  profileUpdatedSchema,
  profilesMatchedSchema,
  suggestionsDepletedSchema,
} from "./event-schemas.js";
import {
  createDiscoveryTriggeredHandler,
  createProfileSwipedHandler,
  createProfileUpdatedHandler,
  createProfilesMatchedHandler,
  createSuggestionsDepletedHandler,
} from "./message-handlers.js";

export interface MatchRetrySettings {
  delayMs: number;
  maxAttempts: number;
}

export interface SubscriberDependencies {
  discoveryService: DiscoveryService;
  metrics: IDiscoveryMetrics;
  matchRetry: MatchRetrySettings;
}

export interface ChannelFactory {
  createChannel(): Promise<Channel>;
}

export async function registerSubscribers(
  connection: ChannelFactory,
  dependencies: SubscriberDependencies,
): Promise<void> {
  const channel = await connection.createChannel();
  await assertTopology(channel, { matchRetryDelayMs: dependencies.matchRetry.delayMs });
  for (const registerConsumer of buildConsumers(dependencies)) {
    await registerConsumer(channel);
  }
  logger.info("Queue subscribers registered");
}

type ConsumerRegistration = (channel: ConsumerChannel) => Promise<void>;

function defineConsumer<Payload>(
  queue: string,
  schema: ConsumeQueueOptions<Payload>["schema"],
  handle: ConsumeQueueOptions<Payload>["handle"],
  retry?: RetryOptions,
): ConsumerRegistration {
  return (channel) => consumeQueue({ channel, queue, schema, handle, retry });
}

function buildConsumers(dependencies: SubscriberDependencies): ConsumerRegistration[] {
  const { discoveryService } = dependencies;
  return [
    defineConsumer(QUEUES.PROFILE, profileUpdatedSchema, createProfileUpdatedHandler(discoveryService)),
    defineConsumer(
      QUEUES.MATCH,
      profilesMatchedSchema,
      createProfilesMatchedHandler(discoveryService),
      buildMatchRetryOptions(dependencies),
    ),
    defineConsumer(QUEUES.SWIPE, profileSwipedSchema, createProfileSwipedHandler(discoveryService)),
    defineConsumer(QUEUES.SUGGESTION, suggestionsDepletedSchema, createSuggestionsDepletedHandler(discoveryService)),
    defineConsumer(QUEUES.DISCOVERY, discoveryTriggeredSchema, createDiscoveryTriggeredHandler(discoveryService)),
  ];
}

function buildMatchRetryOptions({ matchRetry, metrics }: SubscriberDependencies): RetryOptions {
  return {
    queue: QUEUES.MATCH_RETRY,
    maxAttempts: matchRetry.maxAttempts,
    isRetryable: (error) => error instanceof ProfileNotYetAvailableError,
    onRetry: () => metrics.recordMatchRetry(),
  };
}
