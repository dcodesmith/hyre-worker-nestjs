/**
 * OpenTelemetry trace field mappings for Pino logs.
 * These field names are used by both:
 * - @opentelemetry/instrumentation-pino (injects trace context into logs)
 * - nestjs-pino LoggerModule (configures log output format)
 */
export const TRACE_LOG_KEYS = {
  traceId: "trace_id",
  spanId: "span_id",
  traceFlags: "trace_flags",
} as const;

export const REQUEST_ID_HEADER = "x-request-id";
export const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const K6_REQUEST_ID_PATTERN =
  /^k6-(api|web)-([A-Za-z0-9._:]{1,64})-(?:setup(?:-\d+)?|\d+-\d+(?:-\d+)?)$/;

export function normalizeRequestId(rawHeader: string | string[] | undefined): string | undefined {
  const value = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  if (!value) {
    return undefined;
  }

  const trimmed = value.trim();
  return REQUEST_ID_PATTERN.test(trimmed) ? trimmed : undefined;
}

export function extractRequestTraceAttributes(
  rawHeader: string | string[] | undefined,
  includeLoadtestAttributes = true,
): Record<string, string> {
  const requestId = normalizeRequestId(rawHeader);
  if (!requestId) {
    return {};
  }

  const attributes: Record<string, string> = {
    "http.request.id": requestId,
  };

  if (includeLoadtestAttributes) {
    const k6Match = K6_REQUEST_ID_PATTERN.exec(requestId);
    if (k6Match) {
      attributes["loadtest.tool"] = "k6";
      attributes["loadtest.surface"] = k6Match[1];
      attributes["loadtest.run_id"] = k6Match[2];
    }
  }

  return attributes;
}

export type OtlpSignal = "logs" | "metrics" | "traces";

export function resolveOtlpHttpEndpoint(
  signal: OtlpSignal,
  signalEndpoint: string | undefined,
  baseEndpoint: string | undefined,
): string | undefined {
  return (
    signalEndpoint ||
    (baseEndpoint ? `${baseEndpoint.replace(/\/+$/, "")}/v1/${signal}` : undefined)
  );
}

/**
 * Parses OTEL_EXPORTER_OTLP_HEADERS environment variable.
 * Format: "key1=value1,key2=value2"
 * Values are percent-decoded per OTLP specification.
 *
 * @param otlpHeadersRaw - Raw header string from environment variable
 * @returns Parsed headers object or undefined if empty
 *
 * @example
 * parseOtlpHeaders("Authorization=Bearer%20token,X-Custom=value")
 * // Returns: { "Authorization": "Bearer token", "X-Custom": "value" }
 */
export function parseOtlpHeaders(
  otlpHeadersRaw: string | undefined,
): Record<string, string> | undefined {
  if (!otlpHeadersRaw) {
    return undefined;
  }

  return Object.fromEntries(
    otlpHeadersRaw
      .split(",")
      .map((pair) => pair.trim())
      .filter(Boolean)
      .map((pair) => {
        const [key, ...rest] = pair.split("=");
        const rawKey = key.trim();
        const rawValue = rest.join("=").trim();
        try {
          return [decodeURIComponent(rawKey), decodeURIComponent(rawValue)];
        } catch {
          return [rawKey, rawValue];
        }
      })
      .filter(([key, value]) => key && value),
  );
}
