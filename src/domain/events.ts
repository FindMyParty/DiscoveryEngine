export const EVENTS = {
  DISCOVERY_TRIGGERED: "discovery.discovery.triggered",
  SUGGESTION_CREATED: "discovery.suggestion.created",
} as const;

export type DiscoveryEventRoutingKey = (typeof EVENTS)[keyof typeof EVENTS];
