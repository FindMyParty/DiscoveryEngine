import { NodeSDK } from "@opentelemetry/sdk-node";
import { getNodeAutoInstrumentations } from "@opentelemetry/auto-instrumentations-node";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { PrometheusExporter } from "@opentelemetry/exporter-prometheus";

const TRACES_PATH = "/v1/traces";
const COLLECTOR_PROBE_TIMEOUT_MS = 2_000;
const EMPTY_TRACE_EXPORT = "{}";
const HEALTHY = "ok";

let sdk: NodeSDK | null = null;
let prometheusExporter: PrometheusExporter | null = null;
let collectorEndpoint: string | null = null;

interface TelemetryConfig {
  otlpEndpoint: string;
  serviceName?: string;
}

export function initTelemetry({ otlpEndpoint, serviceName = "discovery-engine" }: TelemetryConfig): void {
  collectorEndpoint = otlpEndpoint;
  const traceExporter = new OTLPTraceExporter({
    url: `${otlpEndpoint}${TRACES_PATH}`,
  });

  prometheusExporter = new PrometheusExporter({
    preventServerStart: true,
  });

  sdk = new NodeSDK({
    serviceName,
    traceExporter,
    metricReader: prometheusExporter,
    instrumentations: [
      getNodeAutoInstrumentations({
        "@opentelemetry/instrumentation-fs": { enabled: false },
        "@opentelemetry/instrumentation-runtime-node": { enabled: false },
      }),
    ],
  });

  sdk.start();
}

export async function shutdownTelemetry(): Promise<void> {
  if (sdk) {
    await sdk.shutdown();
  }
  sdk = null;
  prometheusExporter = null;
  collectorEndpoint = null;
}

/**
 * Health check: the SDK must be running and the OTel Collector must accept an
 * (empty) OTLP/HTTP trace export, which is the same request the exporter makes.
 */
export async function checkTelemetry(): Promise<typeof HEALTHY> {
  if (!sdk || !collectorEndpoint) {
    throw new Error("OpenTelemetry SDK not initialized");
  }
  const response = await fetch(`${collectorEndpoint}${TRACES_PATH}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: EMPTY_TRACE_EXPORT,
    signal: AbortSignal.timeout(COLLECTOR_PROBE_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`OTel Collector rejected the probe with status ${response.status}`);
  }
  return HEALTHY;
}

export function getPrometheusExporter(): PrometheusExporter | null {
  return prometheusExporter;
}

export function isTelemetryInitialized(): boolean {
  return sdk !== null;
}
