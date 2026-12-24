import { logger } from "../../../shared/logger.js";
import { withRetry } from "../../../shared/retry.js";
import type { IEventPublisher } from "../../../domain/ports/outbound/event-publisher.port.js";
import { createAmqpPublisher, type AmqpConnection, type AmqpPublisher } from "./publisher.js";

export const RECONNECT_DELAY_MS = 1_000;

const STARTUP_LABEL = "rabbitmq";
const RECONNECT_LABEL = "rabbitmq-reconnect";

export interface ConnectionRetryPolicy {
  maxAttempts: number;
  initialDelayMs: number;
  factor: number;
}

export interface RabbitMQConnectionManagerOptions {
  url: string;
  retryPolicy: ConnectionRetryPolicy;
}

export type ConnectionListener = (connection: AmqpConnection) => Promise<void>;

class NotConnectedPublisher implements IEventPublisher {
  async publish(): Promise<void> {
    throw new Error("RabbitMQ publisher is not connected");
  }
}

class MutablePublisher implements IEventPublisher {
  #delegate: IEventPublisher = new NotConnectedPublisher();

  replace(publisher: IEventPublisher): void {
    this.#delegate = publisher;
  }

  async publish(routingKey: string, payload: object): Promise<void> {
    return this.#delegate.publish(routingKey, payload);
  }
}

export class RabbitMQConnectionManager {
  readonly #options: RabbitMQConnectionManagerOptions;
  readonly #publisher = new MutablePublisher();
  #current: AmqpPublisher | undefined;
  #connectionListener: ConnectionListener | undefined;
  #connected = false;
  #isReconnecting = false;
  #isShuttingDown = false;

  constructor(options: RabbitMQConnectionManagerOptions) {
    this.#options = options;
  }

  get publisher(): IEventPublisher {
    return this.#publisher;
  }

  isConnected(): boolean {
    return this.#connected;
  }

  async connect(): Promise<void> {
    await this.#establishConnection(STARTUP_LABEL);
    logger.info("RabbitMQ connected");
  }

  async onConnected(listener: ConnectionListener): Promise<void> {
    this.#connectionListener = listener;
    if (this.#current) await listener(this.#current.connection);
  }

  async close(): Promise<void> {
    this.#isShuttingDown = true;
    this.#connected = false;
    await this.#current?.close();
  }

  async #establishConnection(label: string): Promise<void> {
    const amqpPublisher = await withRetry(
      () => createAmqpPublisher({ url: this.#options.url, onClose: () => this.#handleConnectionClosed() }),
      { ...this.#options.retryPolicy, label },
    );
    this.#current = amqpPublisher;
    this.#publisher.replace(amqpPublisher.publisher);
    this.#connected = true;
  }

  #handleConnectionClosed(): void {
    this.#connected = false;
    this.#scheduleReconnect();
  }

  #scheduleReconnect(): void {
    if (this.#isShuttingDown || this.#isReconnecting) return;
    this.#isReconnecting = true;
    setTimeout(() => void this.#reconnect(), RECONNECT_DELAY_MS);
  }

  async #reconnect(): Promise<void> {
    logger.warn("RabbitMQ disconnected, starting reconnection...");
    try {
      await this.#establishConnection(RECONNECT_LABEL);
      if (this.#connectionListener && this.#current) await this.#connectionListener(this.#current.connection);
      this.#isReconnecting = false;
      logger.info("RabbitMQ reconnected successfully");
    } catch (error) {
      logger.error({ err: error }, "RabbitMQ reconnection failed, will retry");
      await this.#current?.close();
      this.#isReconnecting = false;
      this.#scheduleReconnect();
    }
  }
}
