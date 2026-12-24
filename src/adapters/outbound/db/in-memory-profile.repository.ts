import { Profile } from "../../../domain/entities/profile.js";
import type {
  CandidateQuery,
  IProfileRepository,
} from "../../../domain/ports/outbound/profile-repository.port.js";
import type { InMemoryMatchRepository } from "./in-memory-match.repository.js";
import type { InMemorySwipeRepository } from "./in-memory-swipe.repository.js";

interface InMemoryProfileRepositoryDependencies {
  matchRepository: InMemoryMatchRepository;
  swipeRepository: InMemorySwipeRepository;
}

export class InMemoryProfileRepository implements IProfileRepository {
  #profiles: Map<string, Profile> = new Map();
  readonly #matchRepository: InMemoryMatchRepository;
  readonly #swipeRepository: InMemorySwipeRepository;

  constructor({ matchRepository, swipeRepository }: InMemoryProfileRepositoryDependencies) {
    this.#matchRepository = matchRepository;
    this.#swipeRepository = swipeRepository;
  }

  async saveIfNewer(profile: Profile): Promise<boolean> {
    const stored = this.#profiles.get(profile.id);
    if (stored && stored.updatedAt.getTime() >= profile.updatedAt.getTime()) {
      return false;
    }
    this.#profiles.set(profile.id, profile);
    return true;
  }

  async findById(id: string): Promise<Profile | null> {
    return this.#profiles.get(id) ?? null;
  }

  async findMissingIds(ids: string[]): Promise<string[]> {
    return ids.filter((id) => !this.#profiles.has(id));
  }

  async findCandidates({ profileId, limit, dislikedBefore }: CandidateQuery): Promise<string[]> {
    const excludedIds = await this.#excludedIdsFor(profileId, dislikedBefore);
    return [...this.#profiles.values()]
      .filter((profile) => profile.isActive && !excludedIds.has(profile.id))
      .sort((first, second) => second.updatedAt.getTime() - first.updatedAt.getTime())
      .slice(0, limit)
      .map((profile) => profile.id);
  }

  async #excludedIdsFor(profileId: string, dislikedBefore: Date): Promise<Set<string>> {
    const matches = await this.#matchRepository.findByProfileId(profileId);
    const swipes = await this.#swipeRepository.findByRequesterId(profileId);
    const matchedIds = matches.map((match) =>
      match.profileId1 === profileId ? match.profileId2 : match.profileId1,
    );
    const swipedIds = swipes
      .filter((swipe) => swipe.liked || swipe.swipedAt > dislikedBefore)
      .map((swipe) => swipe.targetId);
    return new Set([profileId, ...matchedIds, ...swipedIds]);
  }

  clear(): void {
    this.#profiles.clear();
  }
}
