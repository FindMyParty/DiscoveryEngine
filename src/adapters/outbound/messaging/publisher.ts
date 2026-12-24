import amqplib, { type ConfirmChannel } from "amqplib";
import { logger } from "../../../shared/logger.js";
import type { IEventPublisher } from "../../../domain/ports/outbound/event-publisher.port.js";
import { assertPublishedExchanges, findPublishedExchange } from "../../messaging-topology.js";

export type AmqpConnection = Awaited<ReturnType<typeof amqplib.connect>>;

export type RoutingPublisherChannel = Pick<ConfirmChannel, "publish">;

export interface AmqpPublisherOptions {
  url: string;
  onClose?: (err?: Error) => void;
}

export interface AmqpPublisher {
  publisher: IEventPublisher;
  connection: AmqpConnection;
  close(): Promise<void>;
}

export function createRoutingPublisher(channel: RoutingPublisherChannel): IEventPublisher {
  return {
    async publish(routingKey: string, payload: object): Promise<void> {
      const exchange = findPublishedExchange(routingKey);
      if (!exchange) {
        throw new Error(`No exchange mapped for routing key "${routingKey}"; event not published`);
      }
      logger.debug({ exchange, routingKey }, "Publishing event");
      await publishWithConfirm(channel, exchange, routingKey, payload);
    },
  };
}

function publishWithConfirm(
  channel: RoutingPublisherChannel,
  exchange: string,
  routingKey: string,
  payload: object,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const content = Buffer.from(JSON.stringify(payload));
    channel.publish(exchange, routingKey, content, { persistent: true }, (err) =>
      err ? reject(err) : resolve(),
    );
  });
}

export async function createAmqpPublisher(options: AmqpPublisherOptions): Promise<AmqpPublisher> {
  const connection = await amqplib.connect(options.url);
  listenToConnectionEvents(connection, options.onClose);
  const channel = await connection.createConfirmChannel();
  await assertPublishedExchanges(channel);
  logger.info("RabbitMQ publisher exchanges asserted");
  const close = () => closeQuietly(channel, connection);
  return { publisher: createRoutingPublisher(channel), connection, close };
}

function listenToConnectionEvents(connection: AmqpConnection, onClose?: (err?: Error) => void): void {
  connection.on("close", (err?: Error) => {
    logger.warn({ err }, "RabbitMQ connection closed");
    onClose?.(err);
  });
  connection.on("error", (err: Error) => {
    logger.error({ err }, "RabbitMQ connection error");
  });
}

async function closeQuietly(channel: ConfirmChannel, connection: AmqpConnection): Promise<void> {
  await channel.close().catch(() => undefined);
  await connection.close().catch(() => undefined);
}
