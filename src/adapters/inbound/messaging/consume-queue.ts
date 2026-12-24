import type { Channel, ConsumeMessage } from "amqplib";
import type { ZodType, ZodTypeDef } from "zod";
import { RETRY_COUNT_HEADER } from "../../messaging-topology.js";
import { logger } from "../../../shared/logger.js";

export type ConsumerChannel = Pick<Channel, "consume" | "ack" | "nack" | "sendToQueue">;

export interface RetryOptions {
  queue: string;
  maxAttempts: number;
  isRetryable(error: unknown): boolean;
  onRetry?(error: unknown, attempt: number): void;
}

export interface ConsumeQueueOptions<Payload> {
  channel: ConsumerChannel;
  queue: string;
  schema: ZodType<Payload, ZodTypeDef, unknown>;
  handle(payload: Payload): Promise<void>;
  retry?: RetryOptions;
}

const INITIAL_RETRY_COUNT = 0;
const ALL_UP_TO = false;
const REQUEUE = false;

export async function consumeQueue<Payload>(options: ConsumeQueueOptions<Payload>): Promise<void> {
  await options.channel.consume(options.queue, async (message) => {
    if (!message) return;
    await processMessage(options, message);
  });
  logger.info({ queue: options.queue }, "Queue consumer registered");
}

async function processMessage<Payload>(
  options: ConsumeQueueOptions<Payload>,
  message: ConsumeMessage,
): Promise<void> {
  try {
    const payload = options.schema.parse(JSON.parse(message.content.toString()));
    await options.handle(payload);
    options.channel.ack(message);
  } catch (error) {
    handleFailure(options, message, error);
  }
}

function handleFailure<Payload>(
  options: ConsumeQueueOptions<Payload>,
  message: ConsumeMessage,
  error: unknown,
): void {
  const { retry } = options;
  if (retry && retry.isRetryable(error)) {
    retryOrDeadLetter(options.channel, options.queue, retry, message, error);
    return;
  }
  sendToDeadLetter(options.channel, options.queue, message, error);
}

function retryOrDeadLetter(
  channel: ConsumerChannel,
  queue: string,
  retry: RetryOptions,
  message: ConsumeMessage,
  error: unknown,
): void {
  const retryCount = readRetryCount(message);
  if (retryCount >= retry.maxAttempts) {
    sendToDeadLetter(channel, queue, message, error);
    return;
  }
  const attempt = retryCount + 1;
  channel.sendToQueue(retry.queue, message.content, {
    persistent: true,
    headers: { ...message.properties.headers, [RETRY_COUNT_HEADER]: attempt },
  });
  channel.ack(message);
  logger.warn({ queue, attempt, maxAttempts: retry.maxAttempts, err: error }, "Message sent to retry queue");
  retry.onRetry?.(error, attempt);
}

function readRetryCount(message: ConsumeMessage): number {
  const retryCount: unknown = message.properties.headers?.[RETRY_COUNT_HEADER];
  return typeof retryCount === "number" ? retryCount : INITIAL_RETRY_COUNT;
}

function sendToDeadLetter(
  channel: ConsumerChannel,
  queue: string,
  message: ConsumeMessage,
  error: unknown,
): void {
  channel.nack(message, ALL_UP_TO, REQUEUE);
  logger.error({ queue, err: error }, "Failed to process message, sent to dead letter queue");
}
