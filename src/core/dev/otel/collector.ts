// Decodes OTLP/HTTP protobuf payloads (the only protocol Python and Node OTEL
// SDKs export over HTTP). The decoder lives in this tree so the CLI no longer
// pins @opentelemetry/otlp-transformer for generated request types that later
// releases dropped, which also kept the deprecated sdk-trace-base package in
// the published install graph.
import { type HttpRequest, type HttpResponse, startHttpServer } from "../../../io";
import { decodeExportLogsServiceRequest, decodeExportTraceServiceRequest } from "./otlpProtobuf";
import { TraceStore } from "./store";
import type { OtlpPayload } from "./types";

type OtlpDecoder = (data: Uint8Array) => unknown;

export interface OtelCollector {
  /** The port the OTLP/HTTP receiver listens on. */
  port: number;
  /** Reads the traces this collector persists. */
  traces: TraceStore;
  /** Environment variables that point an agent's OTEL SDK at this collector. */
  envVars: Record<string, string>;
  /** Stops the receiver. Also invoked by the start signal, if one was given. */
  close(): Promise<void>;
}

export interface StartOtelCollectorOptions {
  /** Directory to persist OTLP JSON Lines files into. */
  tracesDirectory: string;
  /** Address to bind. Defaults to 127.0.0.1; use 0.0.0.0 to reach it from a container. */
  host?: string;
  /** Closes the collector when aborted. */
  signal?: AbortSignal;
  /** Called when a batch can't be persisted; the export is still acked to stop retries. */
  onError?: (error: unknown) => void;
}

/**
 * Starts an in-process OTLP/HTTP receiver for dev mode on an OS-assigned port.
 * Accepts `POST /v1/traces` and `POST /v1/logs` in protobuf or JSON encoding and
 * appends the raw payloads to a TraceStore.
 */
export async function startOtelCollector(
  options: StartOtelCollectorOptions,
): Promise<OtelCollector> {
  const store = new TraceStore(options.tracesDirectory);
  const server = await startHttpServer((request) => route(request, store, options.onError), {
    host: options.host,
    signal: options.signal,
  });

  return {
    port: server.port,
    traces: store,
    envVars: otelEnvVars(server.port),
    close: server.close,
  };
}

async function route(
  request: HttpRequest,
  store: TraceStore,
  onError?: (error: unknown) => void,
): Promise<HttpResponse> {
  if (request.method === "POST" && request.url === "/v1/traces") {
    return ingest(request, store, decodeExportTraceServiceRequest, "resourceSpans", onError);
  }
  if (request.method === "POST" && request.url === "/v1/logs") {
    return ingest(request, store, decodeExportLogsServiceRequest, "resourceLogs", onError);
  }
  if (request.method === "GET" && request.url === "/") {
    return json(200, { status: "ok" });
  }
  return { status: 404 };
}

async function ingest(
  request: HttpRequest,
  store: TraceStore,
  decoder: OtlpDecoder,
  field: "resourceSpans" | "resourceLogs",
  onError?: (error: unknown) => void,
): Promise<HttpResponse> {
  let decoded: unknown;
  try {
    decoded = decodePayload(request.body, String(request.headers["content-type"] ?? ""), decoder);
  } catch {
    return json(400, { error: "Invalid OTLP payload" });
  }
  if (!isOtlpPayload(decoded, field)) {
    return json(400, { error: "Invalid OTLP payload" });
  }
  try {
    await store.append(decoded);
  } catch (error) {
    // A persistence failure (disk full, permissions) is the collector's problem,
    // not the agent's: ack the export anyway so the SDK exporter stops retrying the
    // batch forever, and hand the error to onError for the caller to surface.
    onError?.(error);
  }
  return json(200, {});
}

/** Decode an OTLP export body by its content type into a plain, unvalidated object. */
function decodePayload(body: Buffer, contentType: string, decoder: OtlpDecoder): unknown {
  if (contentType.includes("application/json")) {
    return JSON.parse(body.toString());
  }
  return decoder(new Uint8Array(body));
}

/**
 * A payload is only valid when it is a plain object whose export field, if
 * present, is an array. This rejects non-objects and shapes like
 * `{ resourceSpans: 5 }` at the 400 boundary instead of letting them fail later
 * inside the store as a mislabeled persistence error.
 */
function isOtlpPayload(
  value: unknown,
  field: "resourceSpans" | "resourceLogs",
): value is OtlpPayload {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const records = (value as Record<string, unknown>)[field];
  return records === undefined || Array.isArray(records);
}

/**
 * Env that points a spawned agent's OTEL SDK at the collector on `port`. While
 * tracing is on the CLI owns these settings, so nothing from the shell or
 * .env.local can turn collection off or break it: compression is off (the
 * collector reads bodies undecompressed) and the SDK and exporters stay on.
 * Signal-specific endpoints are full URLs and win over the generic one.
 */
export function otelEnvVars(port: number): Record<string, string> {
  const endpoint = `http://127.0.0.1:${port}`;
  return {
    OTEL_EXPORTER_OTLP_ENDPOINT: endpoint,
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `${endpoint}/v1/traces`,
    OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: `${endpoint}/v1/logs`,
    OTEL_EXPORTER_OTLP_PROTOCOL: "http/protobuf",
    OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: "http/protobuf",
    OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: "http/protobuf",
    OTEL_EXPORTER_OTLP_COMPRESSION: "none",
    OTEL_EXPORTER_OTLP_TRACES_COMPRESSION: "none",
    OTEL_EXPORTER_OTLP_LOGS_COMPRESSION: "none",
    OTEL_SDK_DISABLED: "false",
    OTEL_TRACES_EXPORTER: "otlp",
    OTEL_LOGS_EXPORTER: "otlp",
    OTEL_METRICS_EXPORTER: "none",
    AGENT_OBSERVABILITY_ENABLED: "true",
    OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT: "true",
    OTEL_PYTHON_LOGGING_AUTO_INSTRUMENTATION_ENABLED: "true",
  };
}

/**
 * Rewrite loopback OTLP endpoints so a containerized agent can reach the
 * collector on the host. host.docker.internal resolves on Docker Desktop,
 * Finch, and Podman; bare-metal Linux Docker would additionally need
 * `--add-host=host.docker.internal:host-gateway`.
 */
export function rewriteOtelEndpointForContainer(
  env: Record<string, string>,
): Record<string, string> {
  const rewritten = { ...env };
  for (const [key, value] of Object.entries(rewritten)) {
    if (key.startsWith("OTEL_EXPORTER_OTLP") && key.endsWith("_ENDPOINT")) {
      rewritten[key] = value.replace(/127\.0\.0\.1|localhost/, "host.docker.internal");
    }
  }
  return rewritten;
}

function json(status: number, body: unknown): HttpResponse {
  return { status, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
}
