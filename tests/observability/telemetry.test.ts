import { describe, it, expect, afterAll, afterEach, vi } from "vitest";
import {
  initTelemetry,
  shutdownTelemetry,
  getPrometheusExporter,
  isTelemetryInitialized,
  checkTelemetry,
} from "../../src/config/observability/telemetry.js";

describe("Telemetry", () => {
  afterAll(async () => {
    await shutdownTelemetry();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("health check fails before the SDK is initialized", async () => {
    await expect(checkTelemetry()).rejects.toThrow("not initialized");
  });

  it("reports not initialized before init is called", () => {
    expect(isTelemetryInitialized()).toBe(false);
    expect(getPrometheusExporter()).toBeNull();
  });

  it("initializes OTel SDK with trace and metrics exporters", () => {
    initTelemetry({ otlpEndpoint: "http://localhost:4318" });

    expect(isTelemetryInitialized()).toBe(true);
    expect(getPrometheusExporter()).not.toBeNull();
  });

  it("provides a Prometheus exporter with a metrics request handler", () => {
    const exporter = getPrometheusExporter();

    expect(typeof exporter!.getMetricsRequestHandler).toBe("function");
  });

  it("health check probes the collector OTLP/HTTP traces endpoint", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(checkTelemetry()).resolves.toBe("ok");
    expect(fetchMock).toHaveBeenCalledWith(
      "http://localhost:4318/v1/traces",
      expect.objectContaining({ method: "POST", body: "{}" }),
    );
  });

  it("health check fails when the collector rejects the probe", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("", { status: 503 })));

    await expect(checkTelemetry()).rejects.toThrow("503");
  });

  it("health check fails when the collector is unreachable", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed")));

    await expect(checkTelemetry()).rejects.toThrow("fetch failed");
  });
});
