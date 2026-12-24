import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Channel, ConsumeMessage } from "amqplib";
import type { DiscoveryService } from "../../../../src/application/services/discovery.service.js";
import { ProfileNotYetAvailableError } from "../../../../src/domain/errors.js";

vi.mock("../../../../src/config/env.js", () => ({
  env: { LOG_LEVEL: "silent", NODE_ENV: "test" },
}));

const { registerSubscribers } = await import("../../../../src/adapters/inbound/messaging/subscriber.js");

const PROFILE_ID_1 = "11111111-1111-4111-8111-111111111111";
const PROFILE_ID_2 = "22222222-2222-4222-8222-222222222222";
const MATCH_RETRY = { delayMs: 30_000, maxAttempts: 5 };

type MessageCallback = (message: ConsumeMessage | null) => Promise<void>;

function createChannelMock() {
  const callbacks = new Map<string, MessageCallback>();
  const channel = {
    assertExchange: vi.fn().mockResolvedValue({}),
    assertQueue: vi.fn().mockResolvedValue({}),
    bindQueue: vi.fn().mockResolvedValue({}),
    consume: vi.fn(async (queue: string, callback: MessageCallback) => {
      callbacks.set(queue, callback);
      return { consumerTag: queue };
    }),
    ack: vi.fn(),
    nack: vi.fn(),
    sendToQueue: vi.fn().mockReturnValue(true),
  };
  const deliver = (queue: string, message: ConsumeMessage) => callbacks.get(queue)!(message);
  return { channel, callbacks, deliver };
}

function createDiscoveryServiceMock() {
  return {
    handleProfileUpdated: vi.fn().mockResolvedValue(undefined),
    handleProfilesMatched: vi.fn().mockResolvedValue(undefined),
    handleProfileSwiped: vi.fn().mockResolvedValue(undefined),
    handleSuggestionsDepleted: vi.fn().mockResolvedValue(undefined),
    triggerDiscovery: vi.fn().mockResolvedValue(undefined),
  };
}

function jsonMessage(payload: unknown): ConsumeMessage {
  return {
    content: Buffer.from(JSON.stringify(payload)),
    fields: {},
    properties: { headers: {} },
  } as unknown as ConsumeMessage;
}

describe("registerSubscribers", () => {
  let channelMock: ReturnType<typeof createChannelMock>;
  let discoveryService: ReturnType<typeof createDiscoveryServiceMock>;
  let metrics: { recordMatchRetry: ReturnType<typeof vi.fn> };

  beforeEach(async () => {
    channelMock = createChannelMock();
    discoveryService = createDiscoveryServiceMock();
    metrics = { recordMatchRetry: vi.fn() };
    const connection = { createChannel: vi.fn().mockResolvedValue(channelMock.channel as unknown as Channel) };
    await registerSubscribers(connection, {
      discoveryService: discoveryService as unknown as DiscoveryService,
      metrics: { ...metrics, recordDiscoveryTriggered: vi.fn(), recordSuggestionsPublished: vi.fn(), recordReplenishment: vi.fn() },
      matchRetry: MATCH_RETRY,
    });
  });

  it("consumes every inbound queue", () => {
    expect([...channelMock.callbacks.keys()].sort()).toEqual([
      "discovery-engine.discovery.discovery",
      "discovery-engine.match.match",
      "discovery-engine.match.suggestion",
      "discovery-engine.match.swipe",
      "discovery-engine.profile.profile",
    ]);
  });

  describe("suggestions depleted handler", () => {
    const QUEUE = "discovery-engine.match.suggestion";

    it("replenishes suggestions for the profile and acks", async () => {
      const message = jsonMessage({ profileId: PROFILE_ID_1 });
      await channelMock.deliver(QUEUE, message);

      expect(discoveryService.handleSuggestionsDepleted).toHaveBeenCalledWith(PROFILE_ID_1);
      expect(channelMock.channel.ack).toHaveBeenCalledWith(message);
    });

    it("sends an invalid payload to the dead letter queue", async () => {
      const message = jsonMessage({ profileId: "not-a-uuid" });
      await channelMock.deliver(QUEUE, message);

      expect(discoveryService.handleSuggestionsDepleted).not.toHaveBeenCalled();
      expect(channelMock.channel.nack).toHaveBeenCalledWith(message, false, false);
    });
  });

  it("maps a profile event with extra fields to handleProfileUpdated", async () => {
    const message = jsonMessage({
      id: PROFILE_ID_1,
      name: "Ignored",
      isActive: true,
      isDM: false,
      isPlayer: true,
      isRemote: false,
      experience: "veteran",
      latitude: -23.5,
      longitude: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-02-01T00:00:00.000Z",
    });
    await channelMock.deliver("discovery-engine.profile.profile", message);

    const [payload] = discoveryService.handleProfileUpdated.mock.calls[0];
    expect(payload).not.toHaveProperty("name");
    expect(payload.updatedAt).toEqual(new Date("2026-02-01T00:00:00.000Z"));
    expect(channelMock.channel.ack).toHaveBeenCalledWith(message);
  });

  it("maps a match event with a numeric timestamp to handleProfilesMatched", async () => {
    const matchedAt = Date.UTC(2026, 0, 1);
    await channelMock.deliver(
      "discovery-engine.match.match",
      jsonMessage({ id_profile1: PROFILE_ID_1, id_profile2: PROFILE_ID_2, data: matchedAt }),
    );

    expect(discoveryService.handleProfilesMatched).toHaveBeenCalledWith({
      profileId1: PROFILE_ID_1,
      profileId2: PROFILE_ID_2,
      matchedAt: new Date(matchedAt),
    });
  });

  it("retries a match whose profiles are not yet available and records the metric", async () => {
    discoveryService.handleProfilesMatched.mockRejectedValue(new ProfileNotYetAvailableError([PROFILE_ID_2]));
    const message = jsonMessage({ id_profile1: PROFILE_ID_1, id_profile2: PROFILE_ID_2 });
    await channelMock.deliver("discovery-engine.match.match", message);

    expect(channelMock.channel.sendToQueue).toHaveBeenCalledWith(
      "discovery-engine.match.match.retry",
      message.content,
      { persistent: true, headers: { "x-retry-count": 1 } },
    );
    expect(channelMock.channel.ack).toHaveBeenCalledWith(message);
    expect(metrics.recordMatchRetry).toHaveBeenCalledTimes(1);
  });

  it("maps a swipe event to handleProfileSwiped", async () => {
    await channelMock.deliver(
      "discovery-engine.match.swipe",
      jsonMessage({ requesterId: PROFILE_ID_1, targetId: PROFILE_ID_2, liked: false }),
    );

    expect(discoveryService.handleProfileSwiped).toHaveBeenCalledWith({
      requesterId: PROFILE_ID_1,
      targetId: PROFILE_ID_2,
      liked: false,
    });
  });

  it("maps a discovery triggered event to triggerDiscovery", async () => {
    await channelMock.deliver("discovery-engine.discovery.discovery", jsonMessage({ profileId: PROFILE_ID_1 }));

    expect(discoveryService.triggerDiscovery).toHaveBeenCalledWith(PROFILE_ID_1);
  });
});
