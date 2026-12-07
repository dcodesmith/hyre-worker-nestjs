import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { BookingType, ServiceTier, VehicleType } from "@prisma/client";
import type { EnvConfig } from "../../config/env.config";
import { AI_SEARCH_THROTTLE_CONFIG } from "../ai-search/ai-search-throttling.config";
import {
  AIRPORT_PICKUP_BUFFER_MINUTES,
  DAY_BOOKING_DURATION_HOURS,
  FULL_DAY_DURATION_HOURS,
  SAME_DAY_BOOKING_CUTOFF_HOUR,
} from "../booking/booking.const";
import { CAR_SEARCH_SORT_OPTIONS } from "../car/dto/car-search.dto";
import type { OpenApiDocument, OpenApiJsonSchema } from "./openapi.interface";

const DEFAULT_API_ORIGIN = "https://api.tripdly.com";

@Injectable()
export class OpenApiService {
  private readonly cachedDocument: OpenApiDocument;

  constructor(private readonly configService: ConfigService<EnvConfig>) {
    this.cachedDocument = this.buildDocument();
  }

  getDocument(): OpenApiDocument {
    return this.cachedDocument;
  }

  private resolveServerUrl(): string {
    const baseUrl = this.configService.get("AUTH_BASE_URL", { infer: true });
    if (baseUrl && baseUrl.trim().length > 0) {
      return baseUrl.trim().replace(/\/+$/, "");
    }
    return DEFAULT_API_ORIGIN;
  }

  private resolveVersion(): string {
    return this.configService.get("DEPLOYMENT_VERSION", { infer: true }) || "1.0.0";
  }

  private resolveSessionCookieName(serverUrl: string): string {
    const nodeEnv = this.configService.get("NODE_ENV", { infer: true });
    const secureCookies = nodeEnv !== "development";
    const prefix = secureCookies ? "__Host-" : "better-auth";
    const securePrefix = serverUrl.startsWith("https://") ? "__Secure-" : "";
    return `${securePrefix}${prefix}.session_token`;
  }

  private buildDocument(): OpenApiDocument {
    const serverUrl = this.resolveServerUrl();
    const modificationCutoffHours =
      this.configService.get("BOOKING_MODIFICATION_CUTOFF_HOURS", { infer: true }) ?? 12;

    const bookingTypeEnum = Object.values(BookingType);
    const vehicleTypeEnum = Object.values(VehicleType);
    const serviceTierEnum = Object.values(ServiceTier);
    const problemDetailsRef: OpenApiJsonSchema = { $ref: "#/components/schemas/ProblemDetails" };

    return {
      openapi: "3.1.0",
      info: {
        title: "Tripdly Public Discovery & Booking API",
        version: this.resolveVersion(),
        description: [
          "Public discovery, authoritative pricing preview, and booking API for Tripdly — a chauffeur-driven car hire and Murtala Muhammed International Airport (MMIA) pickup platform in Lagos, Nigeria.",
          "",
          "**Key domain conventions:**",
          "- **Service area:** All of Lagos State, Nigeria (mainland and island — including MMIA Terminal 1 & MMA2, Ikeja, Ikoyi, Victoria Island, Lekki, Ajah, Surulere, Yaba, Festac, Ikorodu, Badagry, and Epe).",
          "- **Timezone:** All booking windows and cutoffs use `Africa/Lagos` (WAT, UTC+1).",
          `- **Booking types:** \`DAY\` (${DAY_BOOKING_DURATION_HOURS}h, starts 7:00 AM–11:00 AM; same-day cutoff ${SAME_DAY_BOOKING_CUTOFF_HOUR}:00 AM Lagos time), \`NIGHT\` (6h, 11:00 PM–5:00 AM), \`FULL_DAY\` (${FULL_DAY_DURATION_HOURS}h, starts 6:00 AM–11:00 PM), \`AIRPORT_PICKUP\` (MMIA pickup with real-time flight tracking, minimum 1h advance notice, ${AIRPORT_PICKUP_BUFFER_MINUTES}-minute post-landing pickup buffer, Lagos drop-off only).`,
          "- **Currency:** All monetary amounts are in Nigerian Naira (`NGN`) major units (not kobo). Catalogue rates on search results are indicative base rates; use `POST /api/bookings/pricing-preview` for the authoritative total including promotions, add-ons, fuel upgrade, platform fee, and VAT.",
          `- **Modifications & cancellations:** Confirmed paid bookings can be modified or cancelled up to ${modificationCutoffHours} hours before pickup.`,
          "- **Checkout handoff:** Anonymous agents should discover vehicles and preview pricing via the public endpoints, then direct customers to `https://tripdly.com/cars/{slug}--{publicRef}` to complete checkout and payment.",
        ].join("\n"),
        contact: {
          name: "Tripdly Support",
          url: "https://tripdly.com",
          email: "support@tripdly.com",
        },
      },
      servers: [
        {
          url: serverUrl,
          description: "Tripdly API server",
        },
      ],
      tags: [
        {
          name: "Public Discovery",
          description:
            "Unauthenticated vehicle search, public vehicle detail, and natural-language search helper endpoints.",
        },
        {
          name: "Pricing Preview",
          description:
            "Authoritative booking price calculation endpoint (works anonymously; optionally applies authenticated referral credits).",
        },
        {
          name: "Bookings (Authenticated)",
          description:
            "Booking creation, management, and cancellation endpoints requiring a verified session or verified guest phone token.",
        },
      ],
      paths: {
        "/api/cars/search": {
          get: {
            operationId: "searchPublicCars",
            summary: "Search available chauffeur-driven vehicles in Lagos",
            description:
              "Returns approved, bookable vehicles filtered by optional dates (`Africa/Lagos`), booking type, vehicle type, service tier, price range, capacity, and search text. Rate-limited to 60 requests/minute per IP. Maximum `limit` is 50; maximum `from`–`to` span is 90 days. Never exposes owner-private details.",
            tags: ["Public Discovery"],
            security: [],
            parameters: [
              {
                name: "q",
                in: "query",
                description: "Free-text search query matching make, model, vehicle type, or tier.",
                schema: { type: "string" },
                example: "Mercedes SUV",
              },
              {
                name: "bookingType",
                in: "query",
                description: "Filter availability and indicative pricing by booking type.",
                schema: { type: "string", enum: bookingTypeEnum },
                example: "AIRPORT_PICKUP",
              },
              {
                name: "from",
                in: "query",
                description:
                  "Start date (ISO 8601 date or timestamp, interpreted in Africa/Lagos).",
                schema: { type: "string", format: "date" },
                example: "2026-12-15",
              },
              {
                name: "to",
                in: "query",
                description: "End date (ISO 8601 date or timestamp; at most 90 days after `from`).",
                schema: { type: "string", format: "date" },
                example: "2026-12-17",
              },
              {
                name: "pickupTime",
                in: "query",
                description: "Pickup clock time in H:MM AM/PM format (e.g. `9:00 AM`).",
                schema: { type: "string", pattern: "^(1[0-2]|[1-9])(:[0-5]\\d)?\\s?(AM|PM)$" },
                example: "9:00 AM",
              },
              {
                name: "vehicleType",
                in: "query",
                description: "Comma-separated vehicle types (`SEDAN`, `SUV`, `VAN`, `CROSSOVER`).",
                schema: { type: "string" },
                example: "SUV,SEDAN",
              },
              {
                name: "serviceTier",
                in: "query",
                description:
                  "Comma-separated service tiers (`STANDARD`, `EXECUTIVE`, `LUXURY`, `ULTRA_LUXURY`).",
                schema: { type: "string" },
                example: "EXECUTIVE,LUXURY",
              },
              {
                name: "minPrice",
                in: "query",
                description: "Minimum base rate in NGN major units.",
                schema: { type: "integer", minimum: 0 },
              },
              {
                name: "maxPrice",
                in: "query",
                description: "Maximum base rate in NGN major units (must be >= `minPrice`).",
                schema: { type: "integer", minimum: 0 },
              },
              {
                name: "minCapacity",
                in: "query",
                description: "Minimum passenger seating capacity.",
                schema: { type: "integer", minimum: 0 },
              },
              {
                name: "fuelIncluded",
                in: "query",
                description: "Filter to vehicles whose rate includes fuel (`true` or `1`).",
                schema: { type: "boolean" },
              },
              {
                name: "dealsOnly",
                in: "query",
                description: "Filter to vehicles with an active promotion (`true` or `1`).",
                schema: { type: "boolean" },
              },
              {
                name: "sort",
                in: "query",
                description: "Sort order (defaults to `RECOMMENDED`).",
                schema: { type: "string", enum: [...CAR_SEARCH_SORT_OPTIONS] },
                example: "PRICE_ASC",
              },
              {
                name: "page",
                in: "query",
                description: "1-indexed page number (default 1).",
                schema: { type: "integer", minimum: 1, default: 1 },
              },
              {
                name: "limit",
                in: "query",
                description: "Results per page (default 12, max 50).",
                schema: { type: "integer", minimum: 1, maximum: 50, default: 12 },
              },
              {
                name: "countOnly",
                in: "query",
                description:
                  "When `true`, returns only total count and pagination metadata (`cars: []`, `facets: null`).",
                schema: { type: "boolean", default: false },
              },
            ],
            responses: {
              "200": {
                description: "Paginated list of bookable vehicles and indicative catalogue rates.",
                headers: {
                  "X-Search-Id": {
                    description: "Analytics search correlation UUID when available.",
                    schema: { type: "string", format: "uuid" },
                  },
                },
                content: {
                  "application/json": {
                    schema: { $ref: "#/components/schemas/CarSearchResponse" },
                  },
                },
              },
              "400": {
                description: "Invalid query parameters or date range.",
                content: { "application/json": { schema: problemDetailsRef } },
              },
              "429": {
                description: "Rate limit exceeded (60 requests/minute per IP).",
                content: { "application/json": { schema: problemDetailsRef } },
              },
            },
          },
        },
        "/api/cars/by-ref/{publicRef}": {
          get: {
            operationId: "getPublicCarByRef",
            summary: "Get public vehicle details by short public reference",
            description:
              "Returns public specifications, photos, ratings, indicative NGN rates, and active promotions for an approved vehicle. Rate-limited to 120 requests/minute per IP.",
            tags: ["Public Discovery"],
            security: [],
            parameters: [
              {
                name: "publicRef",
                in: "path",
                required: true,
                description: "16-character lowercase hexadecimal public vehicle reference.",
                schema: { type: "string", pattern: "^[0-9a-f]{16}$" },
                example: "0123456789abcdef",
              },
              {
                name: "from",
                in: "query",
                description: "Optional ISO start date for evaluating date-scoped promotions.",
                schema: { type: "string", format: "date" },
              },
            ],
            responses: {
              "200": {
                description: "Public vehicle detail.",
                content: {
                  "application/json": {
                    schema: { $ref: "#/components/schemas/PublicCarDetail" },
                  },
                },
              },
              "404": {
                description: "Vehicle not found or not publicly bookable.",
                content: { "application/json": { schema: problemDetailsRef } },
              },
              "429": {
                description: "Rate limit exceeded (120 requests/minute per IP).",
                content: { "application/json": { schema: problemDetailsRef } },
              },
            },
          },
        },
        "/api/bookings/pricing-preview": {
          post: {
            operationId: "previewBookingPrice",
            summary: "Calculate authoritative NGN booking price breakdown",
            description:
              "Computes the exact server-side checkout total in NGN major units including base segments, promotions, add-ons, optional full-tank fuel upgrade, platform fee, and VAT. Callable anonymously without authentication. Rate-limited to 30 requests/minute per IP.",
            tags: ["Pricing Preview"],
            security: [],
            requestBody: {
              required: true,
              description: "Booking parameters for pricing calculation.",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/PricingPreviewRequest" },
                  example: {
                    carId: "01994a1d-4263-7000-8000-000000000001",
                    bookingType: "DAY",
                    startDate: "2026-12-15T09:00:00.000Z",
                    endDate: "2026-12-15T21:00:00.000Z",
                    pickupTime: "9:00 AM",
                    addonIds: [],
                    requiresFullTank: false,
                    useCredits: 0,
                  },
                },
              },
            },
            responses: {
              "200": {
                description: "Authoritative NGN pricing breakdown.",
                content: {
                  "application/json": {
                    schema: { $ref: "#/components/schemas/PricingPreviewResponse" },
                  },
                },
              },
              "400": {
                description: "Validation error.",
                content: { "application/json": { schema: problemDetailsRef } },
              },
              "404": {
                description: "Vehicle not found.",
                content: { "application/json": { schema: problemDetailsRef } },
              },
              "429": {
                description: "Rate limit exceeded (30 requests/minute per IP).",
                content: { "application/json": { schema: problemDetailsRef } },
              },
            },
          },
        },
        "/api/ai-search": {
          post: {
            operationId: "parseNaturalLanguageSearch",
            summary: "Convert a natural-language request into structured vehicle search parameters",
            description: `Optional LLM-backed helper that translates free-form text (e.g. "Executive SUV from Lagos airport to Ikoyi next Friday") into structured query parameters for \`GET /api/cars/search\`. Strictly rate-limited to ${AI_SEARCH_THROTTLE_CONFIG.limit} requests per ${AI_SEARCH_THROTTLE_CONFIG.ttlSeconds} seconds per IP.`,
            tags: ["Public Discovery"],
            security: [],
            requestBody: {
              required: true,
              description: "Natural-language search prompt.",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["query"],
                    properties: {
                      query: {
                        type: "string",
                        minLength: 1,
                        maxLength: 500,
                        example: "Luxury SUV for airport pickup to Victoria Island tomorrow",
                      },
                    },
                  },
                },
              },
            },
            responses: {
              "201": {
                description: "Structured search parameters extracted from the query.",
                content: {
                  "application/json": {
                    schema: { type: "object" },
                  },
                },
              },
              "400": {
                description: "Invalid prompt.",
                content: { "application/json": { schema: problemDetailsRef } },
              },
              "429": {
                description: `Rate limit exceeded (${AI_SEARCH_THROTTLE_CONFIG.limit} requests/${AI_SEARCH_THROTTLE_CONFIG.ttlSeconds}s per IP).`,
                content: { "application/json": { schema: problemDetailsRef } },
              },
            },
          },
        },
        "/api/bookings": {
          get: {
            operationId: "listUserBookings",
            summary: "List bookings for the authenticated user",
            description: "Requires an authenticated Better Auth session cookie.",
            tags: ["Bookings (Authenticated)"],
            security: [{ SessionCookie: [] }],
            responses: {
              "200": { description: "Authenticated user's bookings." },
              "401": {
                description: "Authentication required.",
                content: { "application/json": { schema: problemDetailsRef } },
              },
            },
          },
          post: {
            operationId: "createBooking",
            summary: "Create a booking and initiate payment",
            description:
              "Creates a reservation and Flutterwave checkout URL. Requires `X-Idempotency-Key` plus either an authenticated session with a verified phone number or guest details with `guestPhoneVerificationToken` in the JSON body. Anonymous AI agents cannot complete phone verification directly and should hand customers off to `https://tripdly.com/cars/{slug}--{publicRef}`.",
            tags: ["Bookings (Authenticated)"],
            security: [{ SessionCookie: [] }, {}],
            parameters: [
              {
                name: "X-Idempotency-Key",
                in: "header",
                required: true,
                description: "Unique client-generated idempotency key for safe booking retries.",
                schema: { type: "string", minLength: 1, maxLength: 128 },
              },
            ],
            requestBody: {
              required: true,
              description: "Authenticated or guest booking creation payload.",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/CreateBookingRequest" },
                },
              },
            },
            responses: {
              "201": { description: "Booking reservation created with Flutterwave checkout URL." },
              "400": {
                description: "Validation error (including out-of-Lagos AIRPORT_PICKUP drop-off).",
                content: { "application/json": { schema: problemDetailsRef } },
              },
              "401": {
                description: "Session or phone verification required.",
                content: { "application/json": { schema: problemDetailsRef } },
              },
              "409": {
                description: "Vehicle or chauffeur unavailable for the requested window.",
                content: { "application/json": { schema: problemDetailsRef } },
              },
            },
          },
        },
        "/api/bookings/{bookingId}": {
          patch: {
            operationId: "updateBooking",
            summary: "Modify a confirmed booking",
            description: `Updates pickup time or locations for a confirmed booking up to ${modificationCutoffHours} hours before pickup. Requires an authenticated session owning the booking.`,
            tags: ["Bookings (Authenticated)"],
            security: [{ SessionCookie: [] }],
            parameters: [
              {
                name: "bookingId",
                in: "path",
                required: true,
                description: "Booking UUID.",
                schema: { type: "string", format: "uuid" },
              },
            ],
            requestBody: {
              required: true,
              description:
                "Fields to update. At least one field is required; `dropOffAddress` is required when `sameLocation` is `false`.",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/UpdateBookingRequest" },
                },
              },
            },
            responses: {
              "200": { description: "Booking updated." },
              "400": {
                description: "Validation error.",
                content: { "application/json": { schema: problemDetailsRef } },
              },
              "401": {
                description: "Authentication required.",
                content: { "application/json": { schema: problemDetailsRef } },
              },
            },
          },
        },
        "/api/bookings/{bookingId}/cancel": {
          patch: {
            operationId: "cancelBooking",
            summary: "Cancel a confirmed paid booking",
            description: `Cancels a confirmed paid booking up to ${modificationCutoffHours} hours before pickup. Requires an authenticated session owning the booking.`,
            tags: ["Bookings (Authenticated)"],
            security: [{ SessionCookie: [] }],
            parameters: [
              {
                name: "bookingId",
                in: "path",
                required: true,
                description: "Booking UUID.",
                schema: { type: "string", format: "uuid" },
              },
            ],
            requestBody: {
              required: true,
              description:
                "Optional cancellation reason. Send an empty JSON object (`{}`) to omit it.",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/CancelBookingRequest" },
                },
              },
            },
            responses: {
              "200": { description: "Booking cancelled and refund initiated." },
              "400": {
                description: "Validation error (e.g. missing JSON object body).",
                content: { "application/json": { schema: problemDetailsRef } },
              },
              "401": {
                description: "Authentication required.",
                content: { "application/json": { schema: problemDetailsRef } },
              },
            },
          },
        },
      },
      components: {
        securitySchemes: {
          SessionCookie: {
            type: "apiKey",
            in: "cookie",
            name: this.resolveSessionCookieName(serverUrl),
            description: "Better Auth HTTP-only session cookie.",
          },
        },
        schemas: {
          BookingType: {
            type: "string",
            enum: bookingTypeEnum,
            description: "Tripdly booking product type.",
          },
          VehicleType: {
            type: "string",
            enum: vehicleTypeEnum,
          },
          ServiceTier: {
            type: "string",
            enum: serviceTierEnum,
          },
          PublicCarDetail: {
            type: "object",
            properties: {
              id: { type: "string", format: "uuid" },
              publicRef: { type: "string", description: "Short public URL reference." },
              make: { type: "string" },
              model: { type: "string" },
              year: { type: "integer" },
              color: { type: ["string", "null"] },
              vehicleType: { $ref: "#/components/schemas/VehicleType" },
              serviceTier: { $ref: "#/components/schemas/ServiceTier" },
              passengerCapacity: { type: "integer" },
              dayRate: {
                type: "number",
                description: "Indicative 12-hour DAY base rate in NGN major units.",
              },
              nightRate: {
                type: ["number", "null"],
                description: "Indicative 6-hour NIGHT base rate in NGN major units.",
              },
              fullDayRate: {
                type: ["number", "null"],
                description: "Indicative 24-hour FULL_DAY base rate in NGN major units.",
              },
              airportPickupRate: {
                type: ["number", "null"],
                description: "Indicative flat Lagos AIRPORT_PICKUP base rate in NGN major units.",
              },
              pricingIncludesFuel: { type: "boolean" },
              images: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    url: { type: "string", format: "uri" },
                  },
                },
              },
            },
          },
          SearchPagination: {
            type: "object",
            required: ["page", "limit", "total", "totalPages", "hasNextPage", "hasPreviousPage"],
            properties: {
              page: { type: "integer" },
              limit: { type: "integer" },
              total: { type: "integer" },
              totalPages: { type: "integer" },
              hasNextPage: { type: "boolean" },
              hasPreviousPage: { type: "boolean" },
            },
          },
          CarSearchResponse: {
            type: "object",
            required: ["cars", "filters", "facets", "pagination"],
            properties: {
              cars: {
                type: "array",
                items: { $ref: "#/components/schemas/PublicCarDetail" },
              },
              filters: {
                type: "object",
                properties: {
                  serviceTiers: {
                    type: "array",
                    items: { $ref: "#/components/schemas/ServiceTier" },
                  },
                  vehicleTypes: {
                    type: "array",
                    items: { $ref: "#/components/schemas/VehicleType" },
                  },
                  bookingType: {
                    oneOf: [{ $ref: "#/components/schemas/BookingType" }, { type: "null" }],
                  },
                },
              },
              facets: {
                type: ["object", "null"],
                description: "Filter facets for the active query, or `null` when `countOnly=true`.",
                properties: {
                  makes: {
                    type: "array",
                    items: {
                      type: "object",
                      properties: {
                        name: { type: "string" },
                        count: { type: "integer" },
                      },
                    },
                  },
                  price: {
                    type: "object",
                    properties: {
                      min: { type: "number" },
                      max: { type: "number" },
                    },
                  },
                },
              },
              pagination: { $ref: "#/components/schemas/SearchPagination" },
              searchId: { type: "string", format: "uuid" },
            },
          },
          CreateAuthenticatedBookingRequest: {
            type: "object",
            required: [
              "carId",
              "startDate",
              "endDate",
              "pickupAddress",
              "bookingType",
              "pickupTime",
              "sameLocation",
              "expectedTotalAmount",
            ],
            properties: {
              carId: { type: "string", format: "uuid" },
              searchId: { type: "string", format: "uuid" },
              startDate: { type: "string", format: "date-time" },
              endDate: { type: "string", format: "date-time" },
              pickupAddress: { type: "string", minLength: 1, maxLength: 500 },
              sameLocation: { type: "boolean" },
              dropOffAddress: {
                type: "string",
                minLength: 1,
                maxLength: 500,
                description: "Required when `sameLocation` is `false`.",
              },
              callbackUrl: { type: "string", format: "uri" },
              bookingType: { $ref: "#/components/schemas/BookingType" },
              pickupTime: { type: "string", minLength: 1 },
              flightNumber: { type: "string" },
              flightDate: { type: "string", format: "date" },
              addonIds: {
                type: "array",
                maxItems: 10,
                items: { type: "string", format: "uuid" },
                default: [],
              },
              requiresFullTank: { type: "boolean", default: false },
              specialRequests: { type: "string" },
              useCredits: { type: "number", minimum: 0, default: 0 },
              expectedTotalAmount: {
                type: "string",
                pattern: "^(?:0|[1-9]\\d*)(?:\\.\\d+)?$",
                description: "Expected total amount in NGN major units matching pricing preview.",
              },
            },
          },
          CreateGuestBookingRequest: {
            allOf: [
              { $ref: "#/components/schemas/CreateAuthenticatedBookingRequest" },
              {
                type: "object",
                required: ["guestEmail", "guestName", "guestPhone", "guestPhoneVerificationToken"],
                properties: {
                  guestEmail: { type: "string", format: "email" },
                  guestName: { type: "string", minLength: 2 },
                  guestPhone: {
                    type: "string",
                    description: "Guest phone number in E.164 format (e.g. `+2348098765432`).",
                  },
                  guestPhoneVerificationToken: {
                    type: "string",
                    minLength: 1,
                    maxLength: 128,
                    description:
                      "Signed token returned by `POST /api/bookings/guest-phone-verification-checks`.",
                  },
                },
              },
            ],
          },
          CreateBookingRequest: {
            anyOf: [
              { $ref: "#/components/schemas/CreateAuthenticatedBookingRequest" },
              { $ref: "#/components/schemas/CreateGuestBookingRequest" },
            ],
          },
          UpdateBookingRequest: {
            type: "object",
            minProperties: 1,
            description:
              "At least one field must be provided. `dropOffAddress` is required when `sameLocation` is `false`.",
            properties: {
              pickupTime: {
                type: "string",
                pattern: "^(1[0-2]|[1-9])(:[0-5]\\d)?\\s?(AM|PM)$",
              },
              pickupAddress: { type: "string", minLength: 1, maxLength: 500 },
              sameLocation: { type: "boolean" },
              dropOffAddress: { type: "string", minLength: 1, maxLength: 500 },
            },
          },
          CancelBookingRequest: {
            type: "object",
            properties: {
              reason: { type: "string", minLength: 3, maxLength: 500 },
            },
          },
          PricingPreviewRequest: {
            type: "object",
            required: ["carId", "bookingType", "startDate", "endDate", "pickupTime"],
            properties: {
              carId: { type: "string", format: "uuid" },
              bookingType: { $ref: "#/components/schemas/BookingType" },
              startDate: { type: "string", format: "date-time" },
              endDate: { type: "string", format: "date-time" },
              pickupTime: {
                type: "string",
                pattern: "^(1[0-2]|[1-9])(:[0-5]\\d)?\\s?(AM|PM)$",
                example: "9:00 AM",
              },
              addonIds: {
                type: "array",
                maxItems: 10,
                items: { type: "string", format: "uuid" },
                default: [],
              },
              requiresFullTank: { type: "boolean", default: false },
              useCredits: { type: "number", minimum: 0, default: 0 },
            },
          },
          PricingPreviewResponse: {
            type: "object",
            required: ["currency", "numberOfLegs", "baseTotal", "totalAmount"],
            properties: {
              currency: { type: "string", enum: ["NGN"] },
              numberOfLegs: { type: "integer" },
              baseTotal: { type: "number", description: "Base chauffeur total in NGN." },
              addonTotal: { type: "number" },
              fuelUpgradeCost: { type: "number" },
              platformFeeRatePercent: { type: "number" },
              platformFeeAmount: { type: "number" },
              referralDiscountAmount: { type: "number" },
              creditsUsed: { type: "number" },
              vatRatePercent: { type: "number" },
              vatAmount: { type: "number" },
              totalAmount: {
                type: "number",
                description: "Authoritative final checkout total in NGN major units.",
              },
              savingsAmount: { type: "number" },
            },
          },
          ProblemDetails: {
            type: "object",
            description: "RFC 7807 Problem Details error payload.",
            properties: {
              type: { type: "string" },
              title: { type: "string" },
              status: { type: "integer" },
              detail: { type: "string" },
              errorCode: { type: "string" },
              errors: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    field: { type: "string" },
                    message: { type: "string" },
                  },
                },
              },
            },
          },
        },
      },
    };
  }
}
