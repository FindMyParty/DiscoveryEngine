import { describe, it, expect, vi } from "vitest";
import type { ConsumeMessage } from "amqplib";
import { z } from "zod";

vi.mock("../../../../src/config/env.js", () => ({
  env: { LOG_LEVEL: "silent", NODE_ENV: "test" },
}));

const { consumeQueue } = await import("../../../../src/adapters/inbound/messaging/consume-queue.js");

const QUEUE = "test.queue";
const RETRY_QUEUE = "test.queue.retry";
const MAX_ATTEMPTS = 5;

const schema = z.object({ profileId: z.string().uuid() });
const VALID_PAYLOAD = { profileId: "11111111-1111-4111-8111-111111111111" };

class RetryableError extends Error {}

type MessageCallback = (message: ConsumeMessage | null) => Promise<void>;

function createChannelMock() {
  const callbacks = new Map<string, MessageCallback>();
  const channel = {
    consume: vi.fn(async (queue: string, callback: MessageCallback) => {
      callbacks.set(queue, callback);
      return { consumerTag: queue };
    }),
    ack: vi.fn(),
    nack: vi.fn(),
    sendToQueue: vi.fn().mockReturnValue(true),
  };
  const deliver = (message: ConsumeMessage | null) => callbacks.get(QUEUE)!(message);
  return { channel, deliver };
}

function createMessage(content: string, headers: Record<string, unknown> = {}): ConsumeMessage {
  return {
    content: Buffer.from(content),
    fields: {},
    properties: { headers },
  } as unknown as ConsumeMessage;
}

function jsonMessage(payload: unknown, headers?: Record<string, unknown>): ConsumeMessage {
  return createMessage(JSON.stringify(payload), headers);
}

describe("consumeQueue", () => {
  it("handles a valid message and acks it", async () => {
    const { channel, deliver } = createChannelMock();
    const handle = vi.fn().mockResolvedValue(undefined);
    await consumeQueue({ channel, queue: QUEUE, schema, handle });

    const message = jsonMessage(VALID_PAYLOAD);
    await deliver(message);

    expect(handle).toHaveBeenCalledWith(VALID_PAYLOAD);
    expect(channel.ack).toHaveBeenCalledWith(message);
    expect(channel.nack).not.toHaveBeenCalled();
  });

  it("ignores a null message (consumer cancelled)", async () => {
    const { channel, deliver } = createChannelMock();
    const handle = vi.fn();
    await consumeQueue({ channel, queue: QUEUE, schema, handle });

    await deliver(null);

    expect(handle).not.toHaveBeenCalled();
    expect(channel.ack).not.toHaveBeenCalled();
    expect(channel.nack).not.toHaveBeenCalled();
  });

  it("nacks without requeue when the content is not valid JSON", async () => {
    const { channel, deliver } = createChannelMock();
    const handle = vi.fn();
    await consumeQueue({ channel, queue: QUEUE, schema, handle });

    const message = createMessage("{not-json");
    await deliver(message);

    expect(handle).not.toHaveBeenCalled();
    expect(channel.nack).toHaveBeenCalledWith(message, false, false);
    expect(channel.ack).not.toHaveBeenCalled();
  });

  it("nacks without requeue when the payload does not match the schema", async () => {
    const { channel, deliver } = createChannelMock();
    const handle = vi.fn();
    await consumeQueue({ channel, queue: QUEUE, schema, handle });

    const message = jsonMessage({ profileId: "not-a-uuid" });
    await deliver(message);

    expect(handle).not.toHaveBeenCalled();
    expect(channel.nack).toHaveBeenCalledWith(message, false, false);
  });

  it("nacks without requeue when the handler throws", async () => {
    const { channel, deliver } = createChannelMock();
    const handle = vi.fn().mockRejectedValue(new Error("boom"));
    await consumeQueue({ channel, queue: QUEUE, schema, handle });

    const message = jsonMessage(VALID_PAYLOAD);
    await deliver(message);

    expect(channel.nack).toHaveBeenCalledWith(message, false, false);
    expect(channel.ack).not.toHaveBeenCalled();
  });
});

describe("consumeQueue with retry", () => {
  async function setUpRetry(error: Error) {
    const { channel, deliver } = createChannelMock();
    const onRetry = vi.fn();
    const handle = vi.fn().mockRejectedValue(error);
    const retry = {
      queue: RETRY_QUEUE,
      maxAttempts: MAX_ATTEMPTS,
      isRetryable: (candidate: unknown) => candidate instanceof RetryableError,
      onRetry,
    };
    await consumeQueue({ channel, queue: QUEUE, schema, handle, retry });
    return { channel, deliver, onRetry };
  }

  it("sends a retryable failure without retry header to the retry queue with count 1 and acks", async () => {
    const error = new RetryableError("not yet");
    const { channel, deliver, onRetry } = await setUpRetry(error);

    const message = jsonMessage(VALID_PAYLOAD);
    await deliver(message);

    expect(channel.sendToQueue).toHaveBeenCalledWith(RETRY_QUEUE, message.content, {
      persistent: true,
      headers: { "x-retry-count": 1 },
    });
    expect(channel.ack).toHaveBeenCalledWith(message);
    expect(channel.nack).not.toHaveBeenCalled();
    expect(onRetry).toHaveBeenCalledWith(error, 1);
  });

  it("increments the retry count and keeps other headers below the limit", async () => {
    const { channel, deliver, onRetry } = await setUpRetry(new RetryableError("not yet"));

    const message = jsonMessage(VALID_PAYLOAD, { "x-retry-count": MAX_ATTEMPTS - 1, "x-trace": "abc" });
    await deliver(message);

    expect(channel.sendToQueue).toHaveBeenCalledWith(RETRY_QUEUE, message.content, {
      persistent: true,
      headers: { "x-retry-count": MAX_ATTEMPTS, "x-trace": "abc" },
    });
    expect(channel.ack).toHaveBeenCalledWith(message);
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("nacks without requeue and without resending once the limit is reached", async () => {
    const { channel, deliver, onRetry } = await setUpRetry(new RetryableError("not yet"));

    const message = jsonMessage(VALID_PAYLOAD, { "x-retry-count": MAX_ATTEMPTS });
    await deliver(message);

    expect(channel.sendToQueue).not.toHaveBeenCalled();
    expect(channel.ack).not.toHaveBeenCalled();
    expect(channel.nack).toHaveBeenCalledWith(message, false, false);
    expect(onRetry).not.toHaveBeenCalled();
  });

  it("nacks a non-retryable failure without resending", async () => {
    const { channel, deliver, onRetry } = await setUpRetry(new Error("unexpected"));

    const message = jsonMessage(VALID_PAYLOAD);
    await deliver(message);

    expect(channel.sendToQueue).not.toHaveBeenCalled();
    expect(channel.nack).toHaveBeenCalledWith(message, false, false);
    expect(onRetry).not.toHaveBeenCalled();
  });

  it("sends an invalid payload straight to the dead letter queue even with retry enabled", async () => {
    const { channel, deliver } = await setUpRetry(new RetryableError("not yet"));

    const message = jsonMessage({ profileId: 42 });
    await deliver(message);

    expect(channel.sendToQueue).not.toHaveBeenCalled();
    expect(channel.nack).toHaveBeenCalledWith(message, false, false);
  });
});
