import { check, sleep } from "k6";
import http from "k6/http";
import { Counter } from "k6/metrics";

const fixtureSkips = new Counter("fixture_skips");

const DEFAULT_API_BASE_URL = "https://hyre-worker-nestjs.fly.dev";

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

export const options = PROFILES[PROFILE];

export function setup() {
  const headers = baseHeaders("k6-api-setup");

  const identity = safeRequest("GET", "/", null, headers, "deployment_identity");
  if (identity.status !== 200) {
    throw new Error(`API identity failed with status ${identity.status}`);
  }
  if (EXPECTED_API_ENV && readJson(identity, "environment") !== EXPECTED_API_ENV) {
    throw new Error(
      `Expected API environment ${EXPECTED_API_ENV}, received ${readJson(identity, "environment")}`,
    );
  }
  if (EXPECTED_API_COMMIT && readJson(identity, "deployment.commit") !== EXPECTED_API_COMMIT) {
    throw new Error(
      `Expected API commit ${EXPECTED_API_COMMIT}, received ${readJson(identity, "deployment.commit")}`,
    );
  }
  if (EXPECTED_API_VERSION && readJson(identity, "deployment.version") !== EXPECTED_API_VERSION) {
    throw new Error(
      `Expected API version ${EXPECTED_API_VERSION}, received ${readJson(identity, "deployment.version")}`,
    );
  }

  const health = safeRequest("GET", "/health", null, headers, "health");
  if (health.status !== 200 || readJson(health, "status") !== "ok") {
    throw new Error(`API health check failed with status ${health.status}`);
  }

  const categories = safeRequest(
    "GET",
    "/api/cars/categories?limit=20",
    null,
    headers,
    "categories_setup",
  );
  const cars = extractCars(categories);
  if (cars.length === 0) {
    console.warn("SKIP car detail and pricing preview: categories returned no fixture cars");
  }

  return { cars };
}

export default function (data) {
  const headers = baseHeaders(`k6-api-${PROFILE}-${Date.now()}-${__VU}-${__ITER}`);
  const cars = data?.cars ?? [];

  if (PROFILE === "smoke") {
    runSmokeIteration(headers, cars);
    return;
  }

  runLoadIteration(headers, cars);
}

function runSmokeIteration(headers, cars) {
  const categories = safeRequest(
    "GET",
    "/api/cars/categories?limit=20",
    null,
    headers,
    "categories",
  );
  check(categories, {
    "categories are readable": (response) =>
      response.status === 200 && Array.isArray(readJson(response, "allCars")),
  });

  const search = safeRequest("GET", SEARCH_QUERIES[0], null, headers, "cars_search");
  check(search, {
    "car search succeeds": (response) => response.status === 200,
  });

  const rates = safeRequest("GET", "/api/rates", null, headers, "rates");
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

  const carById = safeRequest("GET", `/api/cars/${car.id}`, null, headers, "car_detail");
  check(carById, {
    "car detail succeeds": (response) =>
      response.status === 200 && readJson(response, "id") === car.id,
  });

  if (car.publicRef) {
    const carByRef = safeRequest(
      "GET",
      `/api/cars/by-ref/${car.publicRef}`,
      null,
      headers,
      "car_detail_by_ref",
    );
    check(carByRef, {
      "car detail by ref succeeds": (response) =>
        response.status === 200 && readJson(response, "id") === car.id,
    });
  }

  const pricingPreview = safeRequest(
    "POST",
    "/api/bookings/pricing-preview",
    JSON.stringify(pricingPreviewBody(car.id)),
    { ...headers, "Content-Type": "application/json" },
    "pricing_preview",
  );
  check(pricingPreview, {
    "pricing preview is read-only and succeeds": (response) =>
      response.status === 200 && Number.isFinite(readJson(response, "totalAmount")),
  });
}

function runLoadIteration(headers, cars) {
  const categories = safeRequest(
    "GET",
    "/api/cars/categories?limit=20",
    null,
    headers,
    "categories",
  );
  check(categories, {
    "categories are readable": (response) =>
      response.status === 200 && Array.isArray(readJson(response, "allCars")),
  });
  thinkTime();

  const searchPath = pickRandom(SEARCH_QUERIES);
  const search = safeRequest("GET", searchPath, null, headers, "cars_search");
  check(search, {
    "car search succeeds": (response) => response.status === 200,
  });
  thinkTime();

  if (Math.random() < 0.25) {
    const rates = safeRequest("GET", "/api/rates", null, headers, "rates");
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
  const carDetail = safeRequest("GET", detailPath, null, headers, "car_detail");
  check(carDetail, {
    "car detail succeeds": (response) =>
      response.status === 200 && readJson(response, "id") === car.id,
  });
  thinkTime();

  if (Math.random() < 0.5) {
    const pricingPreview = safeRequest(
      "POST",
      "/api/bookings/pricing-preview",
      JSON.stringify(pricingPreviewBody(car.id)),
      { ...headers, "Content-Type": "application/json" },
      "pricing_preview",
    );
    check(pricingPreview, {
      "pricing preview succeeds": (response) =>
        response.status === 200 && Number.isFinite(readJson(response, "totalAmount")),
    });
    thinkTime();
  }
}

function baseHeaders(requestId) {
  return {
    Accept: "application/json",
    Origin: API_ORIGIN,
    "X-Client-Type": "mobile",
    "x-request-id": requestId,
  };
}

function safeRequest(method, path, body, headers, name) {
  assertAllowed(method, path);
  const params = {
    headers,
    redirects: 0,
    tags: { endpoint: name, surface: "api" },
    timeout: "15s",
  };

  return method === "POST"
    ? http.post(`${API_ORIGIN}${path}`, body, params)
    : http.get(`${API_ORIGIN}${path}`, params);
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
  return value;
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
