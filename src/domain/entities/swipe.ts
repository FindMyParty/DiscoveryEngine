import { z } from "zod";

const SELF_SWIPE_MESSAGE = "A profile cannot swipe on itself";

const swipeSchema = z
  .object({
    requesterId: z.string().uuid(),
    targetId: z.string().uuid(),
    liked: z.boolean(),
    swipedAt: z.date(),
  })
  .refine((swipe) => swipe.requesterId !== swipe.targetId, {
    message: SELF_SWIPE_MESSAGE,
    path: ["targetId"],
  });

export type SwipeData = z.infer<typeof swipeSchema>;

export class Swipe {
  readonly requesterId: string;
  readonly targetId: string;
  readonly liked: boolean;
  readonly swipedAt: Date;

  private constructor({ requesterId, targetId, liked, swipedAt }: SwipeData) {
    this.requesterId = requesterId;
    this.targetId = targetId;
    this.liked = liked;
    this.swipedAt = swipedAt;
  }

  static create(data: SwipeData): Swipe {
    return new Swipe(swipeSchema.parse(data));
  }

  static fromPersistence(row: {
    requester_id: string;
    target_id: string;
    liked: boolean;
    swiped_at: Date;
  }): Swipe {
    return Swipe.create({
      requesterId: row.requester_id,
      targetId: row.target_id,
      liked: row.liked,
      swipedAt: row.swiped_at,
    });
  }

  toJSON() {
    return {
      requesterId: this.requesterId,
      targetId: this.targetId,
      liked: this.liked,
      swipedAt: this.swipedAt.toISOString(),
    };
  }
}
