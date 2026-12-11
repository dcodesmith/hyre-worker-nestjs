export const META_GRAPH_API_BASE_URL = "https://graph.facebook.com";
export const DEFAULT_META_API_VERSION = "v22.0";
export const DEFAULT_META_TEMPLATE_LANGUAGE = "en";
export const META_REQUEST_TIMEOUT_MS = 15_000;
export const META_TEMPLATE_PARAMETER_MAX_CHARS = 500;
export const META_API_VERSION_REGEX = /^v\d+\.\d+$/;
export const META_PHONE_NUMBER_ID_REGEX = /^\d{5,32}$/;
export const META_TEMPLATE_LANGUAGE_REGEX = /^[a-z]{2}(_[A-Z]{2})?$/;

// Transient Meta Graph / WhatsApp Cloud API error codes that are safe to retry.
export const RETRYABLE_META_ERROR_CODES = new Set<number>([
  1, // API Unknown temporary error
  2, // API Service temporary error
  4, // Application request limit reached
  17, // User request limit reached
  130429, // Throughput limit reached
  131016, // Service temporarily unavailable
  131048, // Spam rate limit hit
  131056, // Pair rate limit hit
]);
