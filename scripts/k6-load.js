/**
 * Read-only k6 load suite for the API.
 *
 * Push k6 metrics to Grafana Cloud OTLP alongside API/DB metrics:
 *   K6_OTEL_HTTP_EXPORTER_ENDPOINT=<otlp-gateway-host> \
 *   K6_OTEL_HTTP_EXPORTER_URL_PATH=/otlp/v1/metrics \
 *   K6_OTEL_HEADERS="Authorization=Basic <base64-instance-id:token>" \
 *   pnpm run load:k6:otel
 *
 * Optional correlation controls:
 *   RUN_ID=<id>          Shared run identifier attached to x-request-id and Tempo span tags
 *   SLOW_TRACE_MS=600    Log slow request trace IDs above this latency (ms)
 */

import { check, sleep } from "k6";
import crypto from "k6/crypto";
import http from "k6/http";
import { Counter } from "k6/metrics";

const fixtureSkips = new Counter("fixture_skips");
const slowRequests = new Counter("slow_requests");

const DEFAULT_API_BASE_URL = "https://hyre-worker-nestjs.fly.dev";
const DEFAULT_SLOW_TRACE_MS = 600;
const MAX_TRACE_LOGS_PER_VU = 20;

const BLOCKED_HOSTS = new Set([
  "tripdly.com",
  "www.tripdly.com",
  "api.tripdly.com",
  "hyre-web-production.tripdly.workers.dev",
  "hyre-worker-nestjs-production.fly.dev",
]);

const FORBIDDEN_PATHS = [
  /^\/api\/auth(?:\/|$)/,
  /^\/auth(?:\/|$)/,
  /^\/api\/bookings(?:\/|$)/,
  /^\/api\/payments(?:\/|$)/,
  /verification/i,
  /^\/api\/places(?:\/|$)/,
  /^\/api\/calculate-trip-duration$/,
  /^\/api\/search-flight$/,
  /^\/api\/ai-search$/,
  /webhook/i,
  /notification/i,
];

const SEARCH_QUERIES = [
  "/api/cars/search?bookingType=DAY&page=1&limit=12",
  "/api/cars/search?bookingType=DAY&vehicleType=SUV&page=1&limit=12",
  "/api/cars/search?bookingType=DAY&vehicleType=SEDAN&page=1&limit=12",
  "/api/cars/search?bookingType=DAY&serviceTier=LUXURY&page=1&limit=12",
  "/api/cars/search?bookingType=DAY&serviceTier=EXECUTIVE&page=1&limit=12",
];

const PROFILES = {
  smoke: {
    vus: 1,
    iterations: 1,
    thresholds: {
      checks: ["rate==1"],
      http_req_failed: ["rate==0"],
    },
  },
  load: {
    stages: [
      { duration: "30s", target: 20 },
      { duration: "2m", target: 20 },
      { duration: "1m", target: 50 },
      { duration: "2m", target: 50 },
      { duration: "30s", target: 0 },
    ],
    thresholds: {
      checks: ["rate>0.99"],
      http_req_failed: ["rate<0.01"],
      http_req_duration: ["p(95)<600", "p(99)<1200"],
    },
  },
  stress: {
    stages: [
      { duration: "30s", target: 25 },
      { duration: "1m", target: 75 },
      { duration: "1m", target: 125 },
      { duration: "1m", target: 150 },
      { duration: "30s", target: 0 },
    ],
    thresholds: {
      checks: ["rate>0.95"],
      http_req_failed: ["rate<0.05"],
      http_req_duration: ["p(95)<1500"],
    },
  },
  soak: {
    stages: [
      { duration: "1m", target: 25 },
      { duration: "15m", target: 25 },
      { duration: "1m", target: 0 },
    ],
    thresholds: {
      checks: ["rate>0.99"],
      http_req_failed: ["rate<0.01"],
      http_req_duration: ["p(95)<600"],
    },
  },
};

const PROFILE = resolveProfile(__ENV.PROFILE);
const API_ORIGIN = resolveApiOrigin(__ENV.API_BASE_URL ?? DEFAULT_API_BASE_URL);
const EXPECTED_API_COMMIT = optionalSha("EXPECTED_API_COMMIT");
const EXPECTED_API_VERSION = optionalValue("EXPECTED_API_VERSION");
const EXPECTED_API_ENV = optionalValue("EXPECTED_API_ENV");
const SLOW_TRACE_MS = resolvePositiveNumber(__ENV.SLOW_TRACE_MS, DEFAULT_SLOW_TRACE_MS);

let vuTraceLogsEmitted = 0;

export const options = PROFILES[PROFILE];

export function setup() {
  const runId = resolveRunId(__ENV.RUN_ID);
  const ctx = createRequestContext(runId, "setup");

  console.info(
    JSON.stringify({
      event: "k6.run_start",
      surface: "api",
      profile: PROFILE,
      run_id: runId,
      target: API_ORIGIN,
      slow_trace_ms: SLOW_TRACE_MS,
      tempo_query: `{ span.loadtest.run_id = "${runId}" }`,
    }),
  );

  const identity = safeRequest(ctx, "GET", "/", null, {}, "deployment_identity");
  if (identity.status !== 200) {
    throw new Error(`API identity failed with status ${identity.status}`);
  }
  if (EXPECTED_API_ENV && readJson(identity, "environment") !== EXPECTED_API_ENV) {
    throw new Error(
      `Expected API environment ${EXPECTED_API_ENV}, received ${readJson(identity, "environment")}`,
    );
  }
  const actualCommit = readJson(identity, "deployment.commit");
  if (
    EXPECTED_API_COMMIT &&
    (typeof actualCommit !== "string" || actualCommit.toLowerCase() !== EXPECTED_API_COMMIT)
  ) {
    throw new Error(`Expected API commit ${EXPECTED_API_COMMIT}, received ${actualCommit}`);
  }
  if (EXPECTED_API_VERSION && readJson(identity, "deployment.version") !== EXPECTED_API_VERSION) {
    throw new Error(
      `Expected API version ${EXPECTED_API_VERSION}, received ${readJson(identity, "deployment.version")}`,
    );
  }

  const health = safeRequest(ctx, "GET", "/health", null, {}, "health");
  if (health.status !== 200 || readJson(health, "status") !== "ok") {
    throw new Error(`API health check failed with status ${health.status}`);
  }

  const categories = safeRequest(
    ctx,
    "GET",
    "/api/cars/categories?limit=20",
    null,
    {},
    "categories_setup",
  );
  if (categories.status !== 200 || !Array.isArray(readJson(categories, "allCars"))) {
    throw new Error(
      `API categories setup check failed with status ${categories.status} or malformed payload`,
    );
  }
  const cars = extractCars(categories);
  if (cars.length === 0) {
    console.warn("SKIP car detail and pricing preview: categories returned no fixture cars");
  }

  return { cars, runId };
}

export default function (data) {
  const runId = data?.runId ?? resolveRunId(__ENV.RUN_ID);
  const ctx = createRequestContext(runId, `${__VU}-${__ITER}`);
  const cars = data?.cars ?? [];

  if (PROFILE === "smoke") {
    runSmokeIteration(ctx, cars);
    return;
  }

  runLoadIteration(ctx, cars);
}

function runSmokeIteration(ctx, cars) {
  const categories = safeRequest(
    ctx,
    "GET",
    "/api/cars/categories?limit=20",
    null,
    {},
    "categories",
  );
  check(categories, {
    "categories are readable": (response) =>
      response.status === 200 && Array.isArray(readJson(response, "allCars")),
  });

  const search = safeRequest(ctx, "GET", SEARCH_QUERIES[0], null, {}, "cars_search");
  check(search, {
    "car search succeeds": (response) => response.status === 200,
  });

  const rates = safeRequest(ctx, "GET", "/api/rates", null, {}, "rates");
  check(rates, {
    "rates are readable": (response) =>
      response.status === 200 &&
      Number.isFinite(readJson(response, "platformCustomerServiceFeeRatePercent")) &&
      Number.isFinite(readJson(response, "vatRatePercent")),
  });

  const car = cars[0];
  if (!car) {
    fixtureSkips.add(1, { flow: "car_detail_and_pricing" });
    return;
  }

  const carById = safeRequest(ctx, "GET", `/api/cars/${car.id}`, null, {}, "car_detail");
  check(carById, {
    "car detail succeeds": (response) =>
      response.status === 200 && readJson(response, "id") === car.id,
  });

  if (car.publicRef) {
    const carByRef = safeRequest(
      ctx,
      "GET",
      `/api/cars/by-ref/${car.publicRef}`,
      null,
      {},
      "car_detail_by_ref",
    );
    check(carByRef, {
      "car detail by ref succeeds": (response) =>
        response.status === 200 && readJson(response, "id") === car.id,
    });
  }

  const pricingPreview = safeRequest(
    ctx,
    "POST",
    "/api/bookings/pricing-preview",
    JSON.stringify(pricingPreviewBody(car.id)),
    { "Content-Type": "application/json" },
    "pricing_preview",
  );
  check(pricingPreview, {
    "pricing preview is read-only and succeeds": (response) =>
      response.status === 200 && Number.isFinite(readJson(response, "totalAmount")),
  });
}

function runLoadIteration(ctx, cars) {
  const categories = safeRequest(
    ctx,
    "GET",
    "/api/cars/categories?limit=20",
    null,
    {},
    "categories",
  );
  check(categories, {
    "categories are readable": (response) =>
      response.status === 200 && Array.isArray(readJson(response, "allCars")),
  });
  thinkTime();

  const searchPath = pickRandom(SEARCH_QUERIES);
  const search = safeRequest(ctx, "GET", searchPath, null, {}, "cars_search");
  check(search, {
    "car search succeeds": (response) => response.status === 200,
  });
  thinkTime();

  if (Math.random() < 0.25) {
    const rates = safeRequest(ctx, "GET", "/api/rates", null, {}, "rates");
    check(rates, {
      "rates are readable": (response) =>
        response.status === 200 && Number.isFinite(readJson(response, "vatRatePercent")),
    });
  }

  const car = pickRandom(cars);
  if (!car) {
    fixtureSkips.add(1, { flow: "car_detail_and_pricing" });
    return;
  }

  const detailPath = car.publicRef ? `/api/cars/by-ref/${car.publicRef}` : `/api/cars/${car.id}`;
  const carDetail = safeRequest(ctx, "GET", detailPath, null, {}, "car_detail");
  check(carDetail, {
    "car detail succeeds": (response) =>
      response.status === 200 && readJson(response, "id") === car.id,
  });
  thinkTime();

  if (Math.random() < 0.5) {
    const pricingPreview = safeRequest(
      ctx,
      "POST",
      "/api/bookings/pricing-preview",
      JSON.stringify(pricingPreviewBody(car.id)),
      { "Content-Type": "application/json" },
      "pricing_preview",
    );
    check(pricingPreview, {
      "pricing preview succeeds": (response) =>
        response.status === 200 && Number.isFinite(readJson(response, "totalAmount")),
    });
    thinkTime();
  }
}

function createRequestContext(runId, scope) {
  let seq = 0;
  return {
    runId,
    nextTrace() {
      seq += 1;
      const traceId = randomNonZeroHex(16);
      const spanId = randomNonZeroHex(8);
      return {
        requestId: `k6-api-${runId}-${scope}-${seq}`,
        traceId,
        traceparent: `00-${traceId}-${spanId}-01`,
      };
    },
  };
}

function baseHeaders(trace, extraHeaders) {
  return {
    Accept: "application/json",
    Origin: API_ORIGIN,
    "X-Client-Type": "mobile",
    "x-request-id": trace.requestId,
    traceparent: trace.traceparent,
    ...extraHeaders,
  };
}

function safeRequest(ctx, method, path, body, extraHeaders, name) {
  assertAllowed(method, path);
  const trace = ctx.nextTrace();
  const params = {
    headers: baseHeaders(trace, extraHeaders),
    redirects: 0,
    tags: { endpoint: name, surface: "api" },
    timeout: "15s",
  };

  const response =
    method === "POST"
      ? http.post(`${API_ORIGIN}${path}`, body, params)
      : http.get(`${API_ORIGIN}${path}`, params);

  recordTraceSample(ctx.runId, name, trace, response);
  return response;
}

function recordTraceSample(runId, endpoint, trace, response) {
  const durationMs = response.timings?.duration ?? 0;
  const isError = response.status < 200 || response.status >= 300;
  const isSlow = durationMs >= SLOW_TRACE_MS;

  if (isSlow) {
    slowRequests.add(1, { endpoint, surface: "api" });
  }

  if ((!isError && !isSlow) || vuTraceLogsEmitted >= MAX_TRACE_LOGS_PER_VU) {
    return;
  }

  vuTraceLogsEmitted += 1;
  console.warn(
    JSON.stringify({
      event: "k6.trace_sample",
      surface: "api",
      reason: isError ? "error" : "slow",
      run_id: runId,
      endpoint,
      status: response.status,
      duration_ms: Math.round(durationMs),
      request_id: trace.requestId,
      trace_id: trace.traceId,
    }),
  );
}

function assertAllowed(method, path) {
  const pathname = pathnameOf(path);
  const isPricingPreview = pathname === "/api/bookings/pricing-preview";

  if (!isPricingPreview && FORBIDDEN_PATHS.some((pattern) => pattern.test(pathname))) {
    throw new Error(`Refusing forbidden endpoint: ${method} ${pathname}`);
  }

  const allowed =
    (method === "GET" &&
      (pathname === "/" ||
        pathname === "/health" ||
        pathname === "/api/cars/categories" ||
        pathname === "/api/cars/search" ||
        pathname === "/api/rates" ||
        /^\/api\/cars\/[0-9a-f-]{36}$/.test(pathname) ||
        /^\/api\/cars\/by-ref\/[0-9a-f]{16}$/.test(pathname))) ||
    (method === "POST" && isPricingPreview);

  if (!allowed) {
    throw new Error(`Endpoint is not on the read-only allowlist: ${method} ${pathname}`);
  }
}

function resolveProfile(rawProfile) {
  const name = (rawProfile ?? "smoke").trim().toLowerCase();
  if (!Object.hasOwn(PROFILES, name)) {
    throw new Error(
      `Unsupported PROFILE "${name}". Use one of: ${Object.keys(PROFILES).join(", ")}`,
    );
  }
  return name;
}

function resolveRunId(rawRunId) {
  const trimmed = rawRunId?.trim();
  if (trimmed) {
    const normalized = trimmed.replaceAll("-", "_");
    if (!/^[A-Za-z0-9._:]{1,64}$/.test(normalized)) {
      throw new Error("RUN_ID must use 1-64 alphanumeric, dot, underscore, or colon characters");
    }
    return normalized;
  }

  const compactUtc = new Date()
    .toISOString()
    .replaceAll("-", "")
    .replaceAll(":", "")
    .replace(/\.\d{3}Z$/, "Z");
  return `${PROFILE}_${compactUtc}_${randomNonZeroHex(3)}`;
}

function resolvePositiveNumber(rawValue, fallback) {
  if (!rawValue || !rawValue.trim()) {
    return fallback;
  }
  const parsed = Number(rawValue);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Expected a positive number, received "${rawValue}"`);
  }
  return parsed;
}

function randomNonZeroHex(byteLength) {
  const bytes = new Uint8Array(crypto.randomBytes(byteLength));
  let allZero = true;
  let hex = "";
  for (let i = 0; i < bytes.length; i += 1) {
    if (bytes[i] !== 0) {
      allZero = false;
    }
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return allZero ? `${hex.slice(0, -1)}1` : hex;
}

function resolveApiOrigin(rawValue) {
  const raw = rawValue.trim();
  const match = /^(https?):\/\/([a-z0-9.-]+)(?::(\d+))?\/?$/i.exec(raw);
  if (!match) {
    throw new Error("API_BASE_URL must be a bare HTTP(S) origin");
  }

  const protocol = match[1].toLowerCase();
  const hostname = match[2].toLowerCase();
  const port = match[3] ? `:${match[3]}` : "";

  if (BLOCKED_HOSTS.has(hostname) || hostname.includes("production")) {
    throw new Error(`Refusing production hostname: ${hostname}`);
  }

  const isLocal = protocol === "http" && (hostname === "localhost" || hostname === "127.0.0.1");
  const isDev = protocol === "https" && hostname === "hyre-worker-nestjs.fly.dev" && !port;
  const isPreview =
    protocol === "https" && /^hyre-worker-nestjs-pr-\d+\.fly\.dev$/.test(hostname) && !port;

  if (!isLocal && !isDev && !isPreview) {
    throw new Error(`Refusing unsupported API hostname: ${protocol}://${hostname}${port}`);
  }

  return `${protocol}://${hostname}${port}`;
}

function optionalValue(name) {
  const value = __ENV[name]?.trim();
  return value || null;
}

function optionalSha(name) {
  const value = optionalValue(name);
  if (!value) {
    return null;
  }
  if (!/^[0-9a-f]{40}$/i.test(value)) {
    throw new Error(`${name} must be a full 40-char git SHA`);
  }
  return value.toLowerCase();
}

function readJson(response, selector) {
  try {
    return response.json(selector);
  } catch {
    return undefined;
  }
}

function extractCars(response) {
  if (response.status !== 200) {
    return [];
  }

  const cars = readJson(response, "allCars");
  if (!Array.isArray(cars)) {
    return [];
  }

  return cars
    .filter((car) => car && typeof car.id === "string" && /^[0-9a-f-]{36}$/i.test(car.id))
    .map((car) => ({
      id: car.id,
      publicRef:
        typeof car.publicRef === "string" && /^[0-9a-f]{16}$/.test(car.publicRef)
          ? car.publicRef
          : null,
    }));
}

function pricingPreviewBody(carId) {
  const { startDate, endDate } = futureDayWindow();
  return {
    carId,
    bookingType: "DAY",
    startDate,
    endDate,
    pickupTime: "9 AM",
    addonIds: [],
    requiresFullTank: false,
    useCredits: 0,
  };
}

function futureDayWindow() {
  const start = new Date();
  start.setUTCDate(start.getUTCDate() + 45);
  start.setUTCHours(8, 0, 0, 0);
  const end = new Date(start);
  end.setUTCHours(20, 0, 0, 0);
  return { startDate: start.toISOString(), endDate: end.toISOString() };
}

function pathnameOf(path) {
  if (!path.startsWith("/") || path.startsWith("//") || path.includes("#")) {
    throw new Error(`Path must be a same-origin absolute path: ${path}`);
  }
  return path.split("?", 1)[0];
}

function pickRandom(items) {
  if (items.length === 0) {
    return null;
  }
  return items[Math.floor(Math.random() * items.length)];
}

function thinkTime() {
  sleep(1 + Math.random() * 2);
}
