import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Channel } from "amqplib";
import {
  EXCHANGES,
  QUEUES,
  assertTopology,
  assertPublishedExchanges,
  deadLetterName,
  findPublishedExchange,
} from "../../../../src/adapters/messaging-topology.js";
import { EVENTS } from "../../../../src/domain/events.js";

const MATCH_RETRY_DELAY_MS = 30_000;

const MAIN_QUEUES = [QUEUES.PROFILE, QUEUES.MATCH, QUEUES.SWIPE, QUEUES.SUGGESTION, QUEUES.DISCOVERY];

function createChannelMock() {
  return {
    assertExchange: vi.fn().mockResolvedValue({}),
    assertQueue: vi.fn().mockResolvedValue({}),
    bindQueue: vi.fn().mockResolvedValue({}),
  };
}

type ChannelMock = ReturnType<typeof createChannelMock>;

function findQueueOptions(channel: ChannelMock, queue: string) {
  const call = channel.assertQueue.mock.calls.find(([name]) => name === queue);
  return call?.[1];
}

describe("assertTopology", () => {
  let channel: ChannelMock;

  beforeEach(async () => {
    channel = createChannelMock();
    await assertTopology(channel as unknown as Channel, { matchRetryDelayMs: MATCH_RETRY_DELAY_MS });
  });

  it.each(MAIN_QUEUES)("declares %s as durable with its own dead letter exchange", (queue) => {
    expect(findQueueOptions(channel, queue)).toEqual({
      durable: true,
      arguments: { "x-dead-letter-exchange": `${queue}.dlq` },
    });
  });

  it.each(MAIN_QUEUES)("declares the dead letter exchange, queue and '#' binding for %s", (queue) => {
    const deadLetter = deadLetterName(queue);
    expect(channel.assertExchange).toHaveBeenCalledWith(deadLetter, "topic", { durable: true });
    expect(findQueueOptions(channel, deadLetter)).toEqual({ durable: true });
    expect(channel.bindQueue).toHaveBeenCalledWith(deadLetter, deadLetter, "#");
  });

  it("binds each main queue to the exchange of its publisher", () => {
    expect(channel.bindQueue).toHaveBeenCalledWith(QUEUES.PROFILE, "profile.events", "profile.profile.updated");
    expect(channel.bindQueue).toHaveBeenCalledWith(QUEUES.MATCH, "match", "match.match.created");
    expect(channel.bindQueue).toHaveBeenCalledWith(QUEUES.SWIPE, "match", "match.swipe.created");
    expect(channel.bindQueue).toHaveBeenCalledWith(QUEUES.SUGGESTION, "match", "match.suggestion.depleted");
    expect(channel.bindQueue).toHaveBeenCalledWith(
      QUEUES.DISCOVERY,
      "discovery.events",
      "discovery.discovery.triggered",
    );
  });

  it("declares every consumed exchange as durable topic", () => {
    for (const exchange of [EXCHANGES.PROFILE, EXCHANGES.MATCH, EXCHANGES.DISCOVERY]) {
      expect(channel.assertExchange).toHaveBeenCalledWith(exchange, "topic", { durable: true });
    }
  });

  it("declares the match retry queue routing expired messages back to the match queue", () => {
    expect(findQueueOptions(channel, "discovery-engine.match.match.retry")).toEqual({
      durable: true,
      arguments: {
        "x-message-ttl": MATCH_RETRY_DELAY_MS,
        "x-dead-letter-exchange": "",
        "x-dead-letter-routing-key": "discovery-engine.match.match",
      },
    });
  });

  it("no longer declares the legacy match.events and discovery.dlx exchanges", () => {
    const exchanges = channel.assertExchange.mock.calls.map(([name]) => name);
    expect(exchanges).not.toContain("match.events");
    expect(exchanges).not.toContain("discovery.dlx");
  });
});

describe("published exchanges", () => {
  it("maps each published routing key to the exchange its consumers listen on", () => {
    expect(findPublishedExchange(EVENTS.DISCOVERY_TRIGGERED)).toBe("discovery.events");
    expect(findPublishedExchange(EVENTS.SUGGESTION_CREATED)).toBe("suggestion");
  });

  it("returns undefined for an unmapped routing key", () => {
    expect(findPublishedExchange("discovery.unknown.event")).toBeUndefined();
    expect(findPublishedExchange("toString")).toBeUndefined();
  });

  it("asserts the publisher exchanges as durable topic", async () => {
    const channel = createChannelMock();
    await assertPublishedExchanges(channel as unknown as Channel);
    expect(channel.assertExchange).toHaveBeenCalledWith("discovery.events", "topic", { durable: true });
    expect(channel.assertExchange).toHaveBeenCalledWith("suggestion", "topic", { durable: true });
  });
});
