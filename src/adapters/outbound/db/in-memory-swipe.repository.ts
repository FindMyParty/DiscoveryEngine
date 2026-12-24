import { Swipe } from "../../../domain/entities/swipe.js";
import type { ISwipeRepository } from "../../../domain/ports/outbound/swipe-repository.port.js";

export class InMemorySwipeRepository implements ISwipeRepository {
  #swipes: Map<string, Swipe> = new Map();

  #keyFor(requesterId: string, targetId: string): string {
    return `${requesterId}:${targetId}`;
  }

  async save(swipe: Swipe): Promise<Swipe> {
    this.#swipes.set(this.#keyFor(swipe.requesterId, swipe.targetId), swipe);
    return swipe;
  }

  async findByRequesterId(requesterId: string): Promise<Swipe[]> {
    return [...this.#swipes.values()].filter((swipe) => swipe.requesterId === requesterId);
  }

  clear(): void {
    this.#swipes.clear();
  }
}
