import type { Channel } from "amqplib";
import { EVENTS, type DiscoveryEventRoutingKey } from "../domain/events.js";

export { EVENTS };

export const EXCHANGE_TYPE = "topic";

export const EXCHANGES = {
  PROFILE: "profile.events",
  MATCH: "match",
  DISCOVERY: "discovery.events",
  SUGGESTION: "suggestion",
} as const;

export const CONSUMED_ROUTING_KEYS = {
  PROFILE_UPDATED: "profile.profile.updated",
  MATCH_CREATED: "match.match.created",
  SWIPE_CREATED: "match.swipe.created",
  SUGGESTION_DEPLETED: "match.suggestion.depleted",
  DISCOVERY_TRIGGERED: EVENTS.DISCOVERY_TRIGGERED,
} as const;

export const QUEUES = {
  PROFILE: "discovery-engine.profile.profile",
  MATCH: "discovery-engine.match.match",
  MATCH_RETRY: "discovery-engine.match.match.retry",
  SWIPE: "discovery-engine.match.swipe",
  SUGGESTION: "discovery-engine.match.suggestion",
  DISCOVERY: "discovery-engine.discovery.discovery",
} as const;

export const RETRY_COUNT_HEADER = "x-retry-count";

const DEAD_LETTER_SUFFIX = ".dlq";
const DEAD_LETTER_BINDING_KEY = "#";
const DEFAULT_EXCHANGE = "";
const DEAD_LETTER_EXCHANGE_ARGUMENT = "x-dead-letter-exchange";
const DEAD_LETTER_ROUTING_KEY_ARGUMENT = "x-dead-letter-routing-key";
const MESSAGE_TTL_ARGUMENT = "x-message-ttl";

interface QueueBinding {
  queue: string;
  exchange: string;
  routingKey: string;
}

export const INBOUND_BINDINGS: readonly QueueBinding[] = [
  { queue: QUEUES.PROFILE, exchange: EXCHANGES.PROFILE, routingKey: CONSUMED_ROUTING_KEYS.PROFILE_UPDATED },
  { queue: QUEUES.MATCH, exchange: EXCHANGES.MATCH, routingKey: CONSUMED_ROUTING_KEYS.MATCH_CREATED },
  { queue: QUEUES.SWIPE, exchange: EXCHANGES.MATCH, routingKey: CONSUMED_ROUTING_KEYS.SWIPE_CREATED },
  { queue: QUEUES.SUGGESTION, exchange: EXCHANGES.MATCH, routingKey: CONSUMED_ROUTING_KEYS.SUGGESTION_DEPLETED },
  { queue: QUEUES.DISCOVERY, exchange: EXCHANGES.DISCOVERY, routingKey: CONSUMED_ROUTING_KEYS.DISCOVERY_TRIGGERED },
];

export const PUBLISHED_EXCHANGES: Readonly<Record<DiscoveryEventRoutingKey, string>> = {
  [EVENTS.DISCOVERY_TRIGGERED]: EXCHANGES.DISCOVERY,
  [EVENTS.SUGGESTION_CREATED]: EXCHANGES.SUGGESTION,
};

export type TopologyChannel = Pick<Channel, "assertExchange" | "assertQueue" | "bindQueue">;

export interface TopologyOptions {
  matchRetryDelayMs: number;
}

export function deadLetterName(queue: string): string {
  return `${queue}${DEAD_LETTER_SUFFIX}`;
}

export function findPublishedExchange(routingKey: string): string | undefined {
  if (!Object.hasOwn(PUBLISHED_EXCHANGES, routingKey)) return undefined;
  return PUBLISHED_EXCHANGES[routingKey as DiscoveryEventRoutingKey];
}

export async function assertTopology(channel: TopologyChannel, options: TopologyOptions): Promise<void> {
  for (const binding of INBOUND_BINDINGS) {
    await assertQueueWithDeadLetter(channel, binding);
  }
  await assertMatchRetryQueue(channel, options.matchRetryDelayMs);
}

export async function assertPublishedExchanges(channel: Pick<Channel, "assertExchange">): Promise<void> {
  for (const exchange of new Set(Object.values(PUBLISHED_EXCHANGES))) {
    await channel.assertExchange(exchange, EXCHANGE_TYPE, { durable: true });
  }
}

async function assertQueueWithDeadLetter(channel: TopologyChannel, binding: QueueBinding): Promise<void> {
  const deadLetter = deadLetterName(binding.queue);
  await channel.assertExchange(binding.exchange, EXCHANGE_TYPE, { durable: true });
  await channel.assertExchange(deadLetter, EXCHANGE_TYPE, { durable: true });
  await channel.assertQueue(deadLetter, { durable: true });
  await channel.bindQueue(deadLetter, deadLetter, DEAD_LETTER_BINDING_KEY);
  await channel.assertQueue(binding.queue, {
    durable: true,
    arguments: { [DEAD_LETTER_EXCHANGE_ARGUMENT]: deadLetter },
  });
  await channel.bindQueue(binding.queue, binding.exchange, binding.routingKey);
}

async function assertMatchRetryQueue(channel: TopologyChannel, retryDelayMs: number): Promise<void> {
  await channel.assertQueue(QUEUES.MATCH_RETRY, {
    durable: true,
    arguments: {
      [MESSAGE_TTL_ARGUMENT]: retryDelayMs,
      [DEAD_LETTER_EXCHANGE_ARGUMENT]: DEFAULT_EXCHANGE,
      [DEAD_LETTER_ROUTING_KEY_ARGUMENT]: QUEUES.MATCH,
    },
  });
}
