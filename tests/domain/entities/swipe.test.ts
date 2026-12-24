import { describe, it, expect } from "vitest";
import { Swipe } from "../../../src/domain/entities/swipe.js";

const REQUESTER_ID = "00000000-0000-0000-0000-000000000001";
const TARGET_ID = "00000000-0000-0000-0000-000000000002";
const SWIPED_AT = new Date("2026-01-01T00:00:00.000Z");

describe("Swipe entity", () => {
  describe("Swipe.create", () => {
    it("creates a like", () => {
      const swipe = Swipe.create({
        requesterId: REQUESTER_ID,
        targetId: TARGET_ID,
        liked: true,
        swipedAt: SWIPED_AT,
      });

      expect(swipe.requesterId).toBe(REQUESTER_ID);
      expect(swipe.targetId).toBe(TARGET_ID);
      expect(swipe.liked).toBe(true);
      expect(swipe.swipedAt).toEqual(SWIPED_AT);
    });

    it("creates a dislike", () => {
      const swipe = Swipe.create({
        requesterId: REQUESTER_ID,
        targetId: TARGET_ID,
        liked: false,
        swipedAt: SWIPED_AT,
      });

      expect(swipe.liked).toBe(false);
    });

    it("throws when an id is not a valid UUID", () => {
      expect(() =>
        Swipe.create({ requesterId: "not-a-uuid", targetId: TARGET_ID, liked: true, swipedAt: SWIPED_AT }),
      ).toThrow();
    });

    it("throws when a profile swipes on itself", () => {
      expect(() =>
        Swipe.create({ requesterId: REQUESTER_ID, targetId: REQUESTER_ID, liked: true, swipedAt: SWIPED_AT }),
      ).toThrow("A profile cannot swipe on itself");
    });
  });

  describe("Swipe.fromPersistence", () => {
    it("reconstructs a swipe from a database row", () => {
      const swipe = Swipe.fromPersistence({
        requester_id: REQUESTER_ID,
        target_id: TARGET_ID,
        liked: false,
        swiped_at: SWIPED_AT,
      });

      expect(swipe.toJSON()).toEqual({
        requesterId: REQUESTER_ID,
        targetId: TARGET_ID,
        liked: false,
        swipedAt: SWIPED_AT.toISOString(),
      });
    });
  });
});
