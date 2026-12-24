import { describe, it, expect, vi } from "vitest";
import { EVENTS } from "../../../../src/domain/events.js";

vi.mock("../../../../src/config/env.js", () => ({
  env: { LOG_LEVEL: "silent", NODE_ENV: "test" },
}));

const { createRoutingPublisher } = await import("../../../../src/adapters/outbound/messaging/publisher.js");

type ConfirmCallback = (err: unknown, ok: unknown) => void;

function createChannelMock(confirmError: Error | null = null) {
  return {
    publish: vi.fn(
      (_exchange: string, _routingKey: string, _content: Buffer, _options: unknown, callback: ConfirmCallback) => {
        callback(confirmError, {});
        return true;
      },
    ),
  };
}

const PAYLOAD = { profileId: "11111111-1111-4111-8111-111111111111" };

describe("createRoutingPublisher", () => {
  it.each([
    [EVENTS.DISCOVERY_TRIGGERED, "discovery.events"],
    [EVENTS.SUGGESTION_CREATED, "suggestion"],
  ])("publishes %s to the %s exchange as a persistent message", async (routingKey, exchange) => {
    const channel = createChannelMock();
    const publisher = createRoutingPublisher(channel);

    await publisher.publish(routingKey, PAYLOAD);

    expect(channel.publish).toHaveBeenCalledWith(
      exchange,
      routingKey,
      Buffer.from(JSON.stringify(PAYLOAD)),
      { persistent: true },
      expect.any(Function),
    );
  });

  it("rejects an unknown routing key without publishing", async () => {
    const channel = createChannelMock();
    const publisher = createRoutingPublisher(channel);

    await expect(publisher.publish("discovery.unknown.event", PAYLOAD)).rejects.toThrow(
      'No exchange mapped for routing key "discovery.unknown.event"',
    );
    expect(channel.publish).not.toHaveBeenCalled();
  });

  it("rejects when the broker does not confirm the message", async () => {
    const channel = createChannelMock(new Error("nack from broker"));
    const publisher = createRoutingPublisher(channel);

    await expect(publisher.publish(EVENTS.SUGGESTION_CREATED, PAYLOAD)).rejects.toThrow("nack from broker");
  });
});
