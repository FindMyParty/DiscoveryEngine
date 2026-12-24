import { describe, it, expect, beforeEach } from "vitest";
import { DiscoveryUseCase } from "../../../src/domain/use-cases/discovery.use-case.js";
import { Experience } from "../../../src/domain/entities/profile.js";
import { Match } from "../../../src/domain/entities/match.js";
import { Swipe } from "../../../src/domain/entities/swipe.js";
import { EVENTS } from "../../../src/domain/events.js";
import { ProfileNotYetAvailableError } from "../../../src/domain/errors.js";
import { InMemoryProfileRepository } from "../../../src/adapters/outbound/db/in-memory-profile.repository.js";
import { InMemoryMatchRepository } from "../../../src/adapters/outbound/db/in-memory-match.repository.js";
import { InMemorySwipeRepository } from "../../../src/adapters/outbound/db/in-memory-swipe.repository.js";
import { InMemoryEventPublisher } from "../../../src/adapters/outbound/messaging/in-memory-event.publisher.js";
import type { ProfileUpdatedPayload } from "../../../src/domain/ports/inbound/discovery-use-case.port.js";
import type { IDiscoveryMetrics } from "../../../src/domain/ports/outbound/discovery-metrics.port.js";

const PROFILE_A = "00000000-0000-0000-0000-00000000000a";
const PROFILE_B = "00000000-0000-0000-0000-00000000000b";
const PROFILE_C = "00000000-0000-0000-0000-00000000000c";
const PROFILE_D = "00000000-0000-0000-0000-00000000000d";
const PROFILE_E = "00000000-0000-0000-0000-00000000000e";

const NOW = new Date("2026-06-01T00:00:00.000Z");
const MILLISECONDS_PER_DAY = 24 * 60 * 60 * 1000;
const DISCOVERY_BATCH_SIZE = 50;
const DISLIKE_RESUGGEST_AFTER_DAYS = 30;

function daysAgo(days: number): Date {
  return new Date(NOW.getTime() - days * MILLISECONDS_PER_DAY);
}

function profilePayload(
  id: string,
  overrides: Partial<ProfileUpdatedPayload> = {},
): ProfileUpdatedPayload {
  return {
    id,
    isActive: true,
    isDM: false,
    isPlayer: true,
    isRemote: false,
    experience: Experience.BEGINNER,
    latitude: null,
    longitude: null,
    createdAt: daysAgo(100),
    updatedAt: daysAgo(10),
    ...overrides,
  };
}

class FakeDiscoveryMetrics implements IDiscoveryMetrics {
  discoveriesTriggered = 0;
  suggestionsPublished = 0;
  replenishments = 0;
  matchRetries = 0;

  recordDiscoveryTriggered(): void {
    this.discoveriesTriggered += 1;
  }

  recordSuggestionsPublished(): void {
    this.suggestionsPublished += 1;
  }

  recordReplenishment(): void {
    this.replenishments += 1;
  }

  recordMatchRetry(): void {
    this.matchRetries += 1;
  }
}

const noopLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

describe("DiscoveryUseCase", () => {
  let profileRepository: InMemoryProfileRepository;
  let matchRepository: InMemoryMatchRepository;
  let swipeRepository: InMemorySwipeRepository;
  let eventPublisher: InMemoryEventPublisher;
  let metrics: FakeDiscoveryMetrics;
  let useCase: DiscoveryUseCase;

  function createUseCase(discoveryBatchSize = DISCOVERY_BATCH_SIZE): DiscoveryUseCase {
    return new DiscoveryUseCase({
      profileRepository,
      matchRepository,
      swipeRepository,
      eventPublisher,
      metrics,
      logger: noopLogger,
      discoveryBatchSize,
      dislikeResuggestAfterDays: DISLIKE_RESUGGEST_AFTER_DAYS,
      now: () => NOW,
    });
  }

  async function seedProfile(id: string, overrides: Partial<ProfileUpdatedPayload> = {}) {
    await useCase.handleProfileUpdated(profilePayload(id, overrides));
  }

  async function seedSwipe(targetId: string, liked: boolean, swipedAt: Date) {
    await swipeRepository.save(
      Swipe.create({ requesterId: PROFILE_A, targetId, liked, swipedAt }),
    );
  }

  function publishedSuggestions(): string[] | undefined {
    const [event] = eventPublisher.getByRoutingKey(EVENTS.SUGGESTION_CREATED);
    return (event?.payload as { suggestions: string[] } | undefined)?.suggestions;
  }

  beforeEach(() => {
    matchRepository = new InMemoryMatchRepository();
    swipeRepository = new InMemorySwipeRepository();
    profileRepository = new InMemoryProfileRepository({ matchRepository, swipeRepository });
    eventPublisher = new InMemoryEventPublisher();
    metrics = new FakeDiscoveryMetrics();
    useCase = createUseCase();
  });

  describe("handleProfileUpdated", () => {
    it("saves a new profile with the dates from the event", async () => {
      const payload = profilePayload(PROFILE_A);
      await useCase.handleProfileUpdated(payload);

      const profile = await profileRepository.findById(PROFILE_A);
      expect(profile).not.toBeNull();
      expect(profile!.createdAt).toEqual(payload.createdAt);
      expect(profile!.updatedAt).toEqual(payload.updatedAt);
    });

    it("updates location and isActive when the event is newer", async () => {
      await seedProfile(PROFILE_A, { updatedAt: daysAgo(10) });
      await seedProfile(PROFILE_A, {
        updatedAt: daysAgo(5),
        isActive: false,
        latitude: -23.55,
        longitude: -46.63,
      });

      const profile = await profileRepository.findById(PROFILE_A);
      expect(profile!.isActive).toBe(false);
      expect(profile!.latitude).toBe(-23.55);
      expect(profile!.longitude).toBe(-46.63);
    });

    it("discards an event with the same updatedAt", async () => {
      await seedProfile(PROFILE_A, { updatedAt: daysAgo(10) });
      await seedProfile(PROFILE_A, { updatedAt: daysAgo(10), isActive: false });

      const profile = await profileRepository.findById(PROFILE_A);
      expect(profile!.isActive).toBe(true);
    });

    it("discards an event with an older updatedAt", async () => {
      await seedProfile(PROFILE_A, { updatedAt: daysAgo(10) });
      await seedProfile(PROFILE_A, { updatedAt: daysAgo(20), latitude: 10 });

      const profile = await profileRepository.findById(PROFILE_A);
      expect(profile!.latitude).toBeNull();
    });

    it("publishes one discovery triggered event for a new active profile", async () => {
      await seedProfile(PROFILE_A);

      expect(eventPublisher.events).toHaveLength(1);
      expect(eventPublisher.events[0].routingKey).toBe(EVENTS.DISCOVERY_TRIGGERED);
      expect(eventPublisher.events[0].payload).toEqual({ profileId: PROFILE_A });
    });

    it("publishes nothing for an inactive profile", async () => {
      await seedProfile(PROFILE_A, { isActive: false });

      expect(eventPublisher.events).toHaveLength(0);
    });

    it("publishes nothing when the event is discarded", async () => {
      await seedProfile(PROFILE_A, { updatedAt: daysAgo(10) });
      eventPublisher.clear();
      await seedProfile(PROFILE_A, { updatedAt: daysAgo(20) });

      expect(eventPublisher.events).toHaveLength(0);
    });

    it("propagates publish errors after saving the profile", async () => {
      eventPublisher.publish = async () => {
        throw new Error("broker unavailable");
      };

      await expect(seedProfile(PROFILE_A)).rejects.toThrow("broker unavailable");
      expect(await profileRepository.findById(PROFILE_A)).not.toBeNull();
    });
  });

  describe("handleProfilesMatched", () => {
    it("saves the match when both profiles exist", async () => {
      await seedProfile(PROFILE_A);
      await seedProfile(PROFILE_B);

      await useCase.handleProfilesMatched({ profileId1: PROFILE_B, profileId2: PROFILE_A });

      const matches = await matchRepository.findByProfileId(PROFILE_A);
      expect(matches).toHaveLength(1);
      expect(matches[0].profileId1).toBe(PROFILE_A);
      expect(matches[0].profileId2).toBe(PROFILE_B);
    });

    it("publishes one discovery triggered event per matched profile", async () => {
      await seedProfile(PROFILE_A);
      await seedProfile(PROFILE_B);
      eventPublisher.clear();

      await useCase.handleProfilesMatched({ profileId1: PROFILE_A, profileId2: PROFILE_B });

      const payloads = eventPublisher
        .getByRoutingKey(EVENTS.DISCOVERY_TRIGGERED)
        .map((event) => event.payload);
      expect(payloads).toEqual([{ profileId: PROFILE_A }, { profileId: PROFILE_B }]);
    });

    it("throws ProfileNotYetAvailableError and saves nothing when one profile is missing", async () => {
      await seedProfile(PROFILE_A);
      eventPublisher.clear();

      const result = useCase.handleProfilesMatched({ profileId1: PROFILE_A, profileId2: PROFILE_B });

      await expect(result).rejects.toBeInstanceOf(ProfileNotYetAvailableError);
      await expect(result).rejects.toMatchObject({ missingProfileIds: [PROFILE_B] });
      expect(await matchRepository.findByProfileId(PROFILE_A)).toHaveLength(0);
      expect(eventPublisher.events).toHaveLength(0);
    });

    it("throws ProfileNotYetAvailableError listing both ids when both profiles are missing", async () => {
      const result = useCase.handleProfilesMatched({ profileId1: PROFILE_A, profileId2: PROFILE_B });

      await expect(result).rejects.toMatchObject({ missingProfileIds: [PROFILE_A, PROFILE_B] });
      expect(await matchRepository.findByProfileId(PROFILE_A)).toHaveLength(0);
    });
  });

  describe("handleProfileSwiped", () => {
    it("saves a like with swipedAt set to now", async () => {
      await useCase.handleProfileSwiped({ requesterId: PROFILE_A, targetId: PROFILE_B, liked: true });

      const [swipe] = await swipeRepository.findByRequesterId(PROFILE_A);
      expect(swipe.targetId).toBe(PROFILE_B);
      expect(swipe.liked).toBe(true);
      expect(swipe.swipedAt).toEqual(NOW);
    });

    it("saves a dislike", async () => {
      await useCase.handleProfileSwiped({ requesterId: PROFILE_A, targetId: PROFILE_B, liked: false });

      const [swipe] = await swipeRepository.findByRequesterId(PROFILE_A);
      expect(swipe.liked).toBe(false);
    });

    it("overwrites the previous swipe of the same pair", async () => {
      await useCase.handleProfileSwiped({ requesterId: PROFILE_A, targetId: PROFILE_B, liked: true });
      await useCase.handleProfileSwiped({ requesterId: PROFILE_A, targetId: PROFILE_B, liked: false });

      const swipes = await swipeRepository.findByRequesterId(PROFILE_A);
      expect(swipes).toHaveLength(1);
      expect(swipes[0].liked).toBe(false);
    });

    it("rejects a swipe where requester and target are the same", async () => {
      await expect(
        useCase.handleProfileSwiped({ requesterId: PROFILE_A, targetId: PROFILE_A, liked: true }),
      ).rejects.toThrow();
      expect(await swipeRepository.findByRequesterId(PROFILE_A)).toHaveLength(0);
    });

    it("publishes no event", async () => {
      await useCase.handleProfileSwiped({ requesterId: PROFILE_A, targetId: PROFILE_B, liked: true });

      expect(eventPublisher.events).toHaveLength(0);
    });
  });

  describe("triggerDiscovery", () => {
    beforeEach(async () => {
      await seedProfile(PROFILE_A, { updatedAt: daysAgo(10) });
      eventPublisher.clear();
    });

    it("records the discovery triggered metric", async () => {
      await useCase.triggerDiscovery(PROFILE_A);

      expect(metrics.discoveriesTriggered).toBe(1);
    });

    it("publishes suggestions excluding the profile itself and inactive profiles", async () => {
      await seedProfile(PROFILE_B);
      await seedProfile(PROFILE_C, { isActive: false });

      await useCase.triggerDiscovery(PROFILE_A);

      const [event] = eventPublisher.getByRoutingKey(EVENTS.SUGGESTION_CREATED);
      expect(event.payload).toEqual({ profileId: PROFILE_A, suggestions: [PROFILE_B] });
      expect(metrics.suggestionsPublished).toBe(1);
    });

    it("excludes matched profiles in both directions", async () => {
      await seedProfile(PROFILE_B);
      await seedProfile(PROFILE_C);
      await seedProfile(PROFILE_D);
      await matchRepository.save(Match.create({ profileId1: PROFILE_A, profileId2: PROFILE_B }));
      await matchRepository.save(Match.create({ profileId1: PROFILE_C, profileId2: PROFILE_A }));

      await useCase.triggerDiscovery(PROFILE_A);

      expect(publishedSuggestions()).toEqual([PROFILE_D]);
    });

    it("excludes liked profiles regardless of how long ago", async () => {
      await seedProfile(PROFILE_B);
      await seedProfile(PROFILE_C);
      await seedSwipe(PROFILE_B, true, daysAgo(365));

      await useCase.triggerDiscovery(PROFILE_A);

      expect(publishedSuggestions()).toEqual([PROFILE_C]);
    });

    it("excludes profiles disliked within the resuggest window", async () => {
      await seedProfile(PROFILE_B);
      await seedProfile(PROFILE_C);
      await seedSwipe(PROFILE_B, false, daysAgo(DISLIKE_RESUGGEST_AFTER_DAYS - 1));

      await useCase.triggerDiscovery(PROFILE_A);

      expect(publishedSuggestions()).toEqual([PROFILE_C]);
    });

    it("includes again profiles disliked longer ago than the resuggest window", async () => {
      await seedProfile(PROFILE_B);
      await seedSwipe(PROFILE_B, false, daysAgo(DISLIKE_RESUGGEST_AFTER_DAYS + 1));

      await useCase.triggerDiscovery(PROFILE_A);

      expect(publishedSuggestions()).toEqual([PROFILE_B]);
    });

    it("does not exclude a profile that swiped on the requester", async () => {
      await seedProfile(PROFILE_B);
      await swipeRepository.save(
        Swipe.create({ requesterId: PROFILE_B, targetId: PROFILE_A, liked: false, swipedAt: NOW }),
      );

      await useCase.triggerDiscovery(PROFILE_A);

      expect(publishedSuggestions()).toEqual([PROFILE_B]);
    });

    it("orders suggestions by updatedAt descending", async () => {
      await seedProfile(PROFILE_B, { updatedAt: daysAgo(3) });
      await seedProfile(PROFILE_C, { updatedAt: daysAgo(1) });
      await seedProfile(PROFILE_D, { updatedAt: daysAgo(2) });

      await useCase.triggerDiscovery(PROFILE_A);

      expect(publishedSuggestions()).toEqual([PROFILE_C, PROFILE_D, PROFILE_B]);
    });

    it("respects the discovery batch size", async () => {
      useCase = createUseCase(2);
      await seedProfile(PROFILE_B, { updatedAt: daysAgo(4) });
      await seedProfile(PROFILE_C, { updatedAt: daysAgo(3) });
      await seedProfile(PROFILE_D, { updatedAt: daysAgo(2) });
      await seedProfile(PROFILE_E, { updatedAt: daysAgo(1) });

      await useCase.triggerDiscovery(PROFILE_A);

      expect(publishedSuggestions()).toEqual([PROFILE_E, PROFILE_D]);
    });

    it("publishes nothing when the profile does not exist", async () => {
      await seedProfile(PROFILE_B);
      eventPublisher.clear();

      await useCase.triggerDiscovery(PROFILE_C);

      expect(eventPublisher.events).toHaveLength(0);
      expect(metrics.suggestionsPublished).toBe(0);
    });

    it("publishes nothing when the profile is inactive", async () => {
      await seedProfile(PROFILE_B);
      await seedProfile(PROFILE_A, { updatedAt: daysAgo(1), isActive: false });
      eventPublisher.clear();

      await useCase.triggerDiscovery(PROFILE_A);

      expect(eventPublisher.events).toHaveLength(0);
    });

    it("publishes nothing when there are no candidates", async () => {
      await useCase.triggerDiscovery(PROFILE_A);

      expect(eventPublisher.events).toHaveLength(0);
      expect(metrics.suggestionsPublished).toBe(0);
    });
  });

  describe("handleSuggestionsDepleted", () => {
    it("records a replenishment and publishes suggestions without a discovery triggered event", async () => {
      await seedProfile(PROFILE_A);
      await seedProfile(PROFILE_B);
      eventPublisher.clear();

      await useCase.handleSuggestionsDepleted(PROFILE_A);

      expect(metrics.replenishments).toBe(1);
      expect(metrics.discoveriesTriggered).toBe(1);
      expect(eventPublisher.getByRoutingKey(EVENTS.DISCOVERY_TRIGGERED)).toHaveLength(0);
      expect(publishedSuggestions()).toEqual([PROFILE_B]);
    });

    it("publishes nothing for an unknown profile but still records the replenishment", async () => {
      await useCase.handleSuggestionsDepleted(PROFILE_A);

      expect(metrics.replenishments).toBe(1);
      expect(eventPublisher.events).toHaveLength(0);
    });
  });
});
