import { db } from "./client.js";
import { Swipe } from "../../../domain/entities/swipe.js";
import type { ISwipeRepository } from "../../../domain/ports/outbound/swipe-repository.port.js";
import { logger } from "../../../shared/logger.js";

export class PostgresSwipeRepository implements ISwipeRepository {
  async save(swipe: Swipe): Promise<Swipe> {
    const row = await db
      .insertInto("swipes")
      .values({
        requester_id: swipe.requesterId,
        target_id: swipe.targetId,
        liked: swipe.liked,
        swiped_at: swipe.swipedAt,
      })
      .onConflict((conflict) =>
        conflict.columns(["requester_id", "target_id"]).doUpdateSet((eb) => ({
          liked: eb.ref("excluded.liked"),
          swiped_at: eb.ref("excluded.swiped_at"),
        })),
      )
      .returningAll()
      .executeTakeFirstOrThrow();

    logger.debug({ requesterId: swipe.requesterId, targetId: swipe.targetId }, "Swipe saved");
    return Swipe.fromPersistence(row);
  }
}
