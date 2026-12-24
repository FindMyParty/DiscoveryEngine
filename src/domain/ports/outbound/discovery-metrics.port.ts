export interface IDiscoveryMetrics {
  recordDiscoveryTriggered(): void;
  recordSuggestionsPublished(): void;
  recordReplenishment(): void;
  recordMatchRetry(): void;
}
