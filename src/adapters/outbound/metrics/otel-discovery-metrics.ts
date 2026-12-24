import { metrics, type Counter } from "@opentelemetry/api";
import type { IDiscoveryMetrics } from "../../../domain/ports/outbound/discovery-metrics.port.js";

const METER_NAME = "discovery-engine";
const SINGLE_OCCURRENCE = 1;

export class OtelDiscoveryMetrics implements IDiscoveryMetrics {
  readonly #discoveriesTriggeredCounter: Counter;
  readonly #suggestionsPublishedCounter: Counter;
  readonly #replenishmentsCounter: Counter;
  readonly #matchRetriesCounter: Counter;

  constructor() {
    const meter = metrics.getMeter(METER_NAME);

    this.#discoveriesTriggeredCounter = meter.createCounter(
      "discovery_engine_discoveries_triggered_total",
      { description: "Total number of discovery processes triggered" },
    );
    this.#suggestionsPublishedCounter = meter.createCounter(
      "discovery_engine_suggestions_published_total",
      { description: "Total number of suggestion lists published" },
    );
    this.#replenishmentsCounter = meter.createCounter(
      "discovery_engine_replenishments_total",
      { description: "Total number of suggestion depleted events received" },
    );
    this.#matchRetriesCounter = meter.createCounter(
      "discovery_engine_match_retries_total",
      { description: "Total number of match events sent to the retry queue" },
    );
  }

  recordDiscoveryTriggered(): void {
    this.#discoveriesTriggeredCounter.add(SINGLE_OCCURRENCE);
  }

  recordSuggestionsPublished(): void {
    this.#suggestionsPublishedCounter.add(SINGLE_OCCURRENCE);
  }

  recordReplenishment(): void {
    this.#replenishmentsCounter.add(SINGLE_OCCURRENCE);
  }

  recordMatchRetry(): void {
    this.#matchRetriesCounter.add(SINGLE_OCCURRENCE);
  }
}
