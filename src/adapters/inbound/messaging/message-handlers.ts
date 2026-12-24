import type { DiscoveryService } from "../../../application/services/discovery.service.js";
import type {
  DiscoveryTriggeredMessage,
  ProfileSwipedMessage,
  ProfileUpdatedMessage,
  ProfilesMatchedMessage,
  SuggestionsDepletedMessage,
} from "./event-schemas.js";

type MessageHandler<Message> = (message: Message) => Promise<void>;

export function createProfileUpdatedHandler(
  discoveryService: DiscoveryService,
): MessageHandler<ProfileUpdatedMessage> {
  return (message) => discoveryService.handleProfileUpdated(message);
}

export function createProfilesMatchedHandler(
  discoveryService: DiscoveryService,
): MessageHandler<ProfilesMatchedMessage> {
  return (message) =>
    discoveryService.handleProfilesMatched({
      profileId1: message.id_profile1,
      profileId2: message.id_profile2,
      matchedAt: message.data,
    });
}

export function createProfileSwipedHandler(
  discoveryService: DiscoveryService,
): MessageHandler<ProfileSwipedMessage> {
  return (message) =>
    discoveryService.handleProfileSwiped({
      requesterId: message.requesterId,
      targetId: message.targetId,
      liked: message.liked,
    });
}

export function createSuggestionsDepletedHandler(
  discoveryService: DiscoveryService,
): MessageHandler<SuggestionsDepletedMessage> {
  return (message) => discoveryService.handleSuggestionsDepleted(message.profileId);
}

export function createDiscoveryTriggeredHandler(
  discoveryService: DiscoveryService,
): MessageHandler<DiscoveryTriggeredMessage> {
  return (message) => discoveryService.triggerDiscovery(message.profileId);
}
