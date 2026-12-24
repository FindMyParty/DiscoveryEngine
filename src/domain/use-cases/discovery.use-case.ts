import { Match } from "../entities/match.js";
import { Profile } from "../entities/profile.js";
import { Swipe } from "../entities/swipe.js";
import { EVENTS } from "../events.js";
import { ProfileNotYetAvailableError } from "../errors.js";
import type {
  IDiscoveryUseCase,
  ProfileSwipedPayload,
  ProfileUpdatedPayload,
  ProfilesMatchedPayload,
} from "../ports/inbound/discovery-use-case.port.js";
import type { IProfileRepository } from "../ports/outbound/profile-repository.port.js";
import type { IMatchRepository } from "../ports/outbound/match-repository.port.js";
import type { ISwipeRepository } from "../ports/outbound/swipe-repository.port.js";
import type { IEventPublisher } from "../ports/outbound/event-publisher.port.js";
import type { IDiscoveryMetrics } from "../ports/outbound/discovery-metrics.port.js";
import type { ILogger } from "../ports/outbound/logger.port.js";

const MILLISECONDS_PER_DAY = 24 * 60 * 60 * 1000;

export interface DiscoveryUseCaseDependencies {
  profileRepository: IProfileRepository;
  matchRepository: IMatchRepository;
  swipeRepository: ISwipeRepository;
  eventPublisher: IEventPublisher;
  metrics: IDiscoveryMetrics;
  logger: ILogger;
  discoveryBatchSize: number;
  dislikeResuggestAfterDays: number;
  now?: () => Date;
}

export class DiscoveryUseCase implements IDiscoveryUseCase {
  readonly #profileRepository: IProfileRepository;
  readonly #matchRepository: IMatchRepository;
  readonly #swipeRepository: ISwipeRepository;
  readonly #eventPublisher: IEventPublisher;
  readonly #metrics: IDiscoveryMetrics;
  readonly #logger: ILogger;
  readonly #discoveryBatchSize: number;
  readonly #dislikeResuggestAfterDays: number;
  readonly #now: () => Date;

  constructor(dependencies: DiscoveryUseCaseDependencies) {
    this.#profileRepository = dependencies.profileRepository;
    this.#matchRepository = dependencies.matchRepository;
    this.#swipeRepository = dependencies.swipeRepository;
    this.#eventPublisher = dependencies.eventPublisher;
    this.#metrics = dependencies.metrics;
    this.#logger = dependencies.logger;
    this.#discoveryBatchSize = dependencies.discoveryBatchSize;
    this.#dislikeResuggestAfterDays = dependencies.dislikeResuggestAfterDays;
    this.#now = dependencies.now ?? (() => new Date());
  }

  async handleProfileUpdated(payload: ProfileUpdatedPayload): Promise<void> {
    const profile = Profile.fromEvent(payload);
    const saved = await this.#profileRepository.saveIfNewer(profile);

    if (!saved) {
      this.#logger.debug(
        { profileId: profile.id },
        "Profile event discarded: stored version is newer or equal",
      );
      return;
    }

    this.#logger.info({ profileId: profile.id }, "Profile saved from profile updated event");
    if (profile.isActive) {
      await this.#publishDiscoveryTriggered(profile.id);
    }
  }

  async handleProfilesMatched(payload: ProfilesMatchedPayload): Promise<void> {
    const match = Match.create({ ...payload, matchedAt: payload.matchedAt ?? this.#now() });
    await this.#ensureProfilesExist([match.profileId1, match.profileId2]);
    await this.#matchRepository.save(match);
    this.#logger.info(
      { profileId1: match.profileId1, profileId2: match.profileId2 },
      "Match saved from profiles matched event",
    );

    await this.#publishDiscoveryTriggered(match.profileId1);
    await this.#publishDiscoveryTriggered(match.profileId2);
  }

  async handleProfileSwiped({ requesterId, targetId, liked }: ProfileSwipedPayload): Promise<void> {
    const swipe = Swipe.create({ requesterId, targetId, liked, swipedAt: this.#now() });
    await this.#swipeRepository.save(swipe);
    this.#logger.info({ requesterId, targetId, liked }, "Swipe saved from profile swiped event");
  }

  async handleSuggestionsDepleted(profileId: string): Promise<void> {
    this.#metrics.recordReplenishment();
    this.#logger.info({ profileId }, "Suggestions depleted; replenishing suggestions");
    await this.triggerDiscovery(profileId);
  }

  async triggerDiscovery(profileId: string): Promise<void> {
    this.#metrics.recordDiscoveryTriggered();
    const profile = await this.#profileRepository.findById(profileId);

    if (!profile?.isActive) {
      this.#logger.info({ profileId }, "Discovery skipped: profile missing or inactive");
      return;
    }

    const suggestions = await this.#findSuggestions(profileId);
    if (suggestions.length === 0) {
      this.#logger.info({ profileId }, "Discovery found no candidates; nothing published");
      return;
    }

    await this.#publishSuggestions(profileId, suggestions);
  }

  async #ensureProfilesExist(profileIds: string[]): Promise<void> {
    const missingProfileIds = await this.#profileRepository.findMissingIds(profileIds);
    if (missingProfileIds.length > 0) {
      throw new ProfileNotYetAvailableError(missingProfileIds);
    }
  }

  async #publishDiscoveryTriggered(profileId: string): Promise<void> {
    await this.#eventPublisher.publish(EVENTS.DISCOVERY_TRIGGERED, { profileId });
    this.#logger.debug({ profileId }, "Discovery triggered event published");
  }

  #findSuggestions(profileId: string): Promise<string[]> {
    return this.#profileRepository.findCandidates({
      profileId,
      limit: this.#discoveryBatchSize,
      dislikedBefore: this.#dislikedBefore(),
    });
  }

  #dislikedBefore(): Date {
    const dislikeWindowMilliseconds = this.#dislikeResuggestAfterDays * MILLISECONDS_PER_DAY;
    return new Date(this.#now().getTime() - dislikeWindowMilliseconds);
  }

  async #publishSuggestions(profileId: string, suggestions: string[]): Promise<void> {
    await this.#eventPublisher.publish(EVENTS.SUGGESTION_CREATED, { profileId, suggestions });
    this.#metrics.recordSuggestionsPublished();
    this.#logger.info(
      { profileId, suggestionCount: suggestions.length },
      "Suggestions published",
    );
  }
}
