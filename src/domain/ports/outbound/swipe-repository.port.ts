import type { Swipe } from "../../entities/swipe.js";

export interface ISwipeRepository {
  save(swipe: Swipe): Promise<Swipe>;
}
