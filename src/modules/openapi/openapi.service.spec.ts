import { ConfigService } from "@nestjs/config";
import { Test, type TestingModule } from "@nestjs/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { classifyAgentTraffic } from "../../common/observability/agent-traffic.helper";
import { OpenApiService } from "./openapi.service";

describe("OpenApiService", () => {
  let service: OpenApiService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        OpenApiService,
        {
          provide: ConfigService,
          useValue: {
            get: vi.fn((key: string) => {
              if (key === "NODE_ENV") return "production";
              if (key === "AUTH_BASE_URL") return "https://api.tripdly.com/";
              if (key === "DEPLOYMENT_VERSION") return "v1.0.0";
              if (key === "BOOKING_MODIFICATION_CUTOFF_HOURS") return 12;
              return undefined;
            }),
          },
        },
      ],
    }).compile();

    service = module.get(OpenApiService);
  });

  it("builds a valid OpenAPI 3.1.0 document with normalized server URL and production session cookie", () => {
    const doc = service.getDocument();

    expect(doc.openapi).toBe("3.1.0");
    expect(doc.info.version).toBe("v1.0.0");
    expect(doc.info.description).toContain("https://tripdly.com/cars/{slug}--{publicRef}");
    expect(doc.servers).toEqual([
      { url: "https://api.tripdly.com", description: "Tripdly API server" },
    ]);
    expect(doc.components.securitySchemes.SessionCookie?.name).toBe(
      "__Secure-__Host-.session_token",
    );
    expect(doc.components.securitySchemes.GuestPhoneVerification).toBeUndefined();
    expect(() => JSON.stringify(doc)).not.toThrow();
  });

  it("publishes development session cookie name over HTTP in development", async () => {
    const devModule = await Test.createTestingModule({
      providers: [
        OpenApiService,
        {
          provide: ConfigService,
          useValue: {
            get: vi.fn((key: string) => {
              if (key === "NODE_ENV") return "development";
              if (key === "AUTH_BASE_URL") return "http://localhost:3000";
              return undefined;
            }),
          },
        },
      ],
    }).compile();

    const devDoc = devModule.get(OpenApiService).getDocument();
    expect(devDoc.components.securitySchemes.SessionCookie?.name).toBe("better-auth.session_token");
  });

  it("marks public discovery and pricing-preview endpoints with accurate status codes and response schemas", () => {
    const doc = service.getDocument();

    expect(doc.paths["/api/cars/search"].get?.security).toEqual([]);
    expect(doc.paths["/api/cars/by-ref/{publicRef}"].get?.security).toEqual([]);
    expect(doc.paths["/api/bookings/pricing-preview"].post?.security).toEqual([]);
    expect(doc.paths["/api/ai-search"].post?.security).toEqual([]);
    expect(doc.paths["/api/ai-search"].post?.responses["201"]).toBeDefined();
    expect(doc.paths["/api/ai-search"].post?.responses["200"]).toBeUndefined();
    expect(doc.paths["/api/cars/search"].get?.responses["400"]?.content).toHaveProperty(
      "application/json",
    );

    expect(doc.components.schemas.PublicCarDetail).toMatchObject({
      properties: {
        pricingIncludesFuel: { type: "boolean" },
      },
    });
    expect(JSON.stringify(doc.components.schemas.PublicCarDetail)).not.toContain("fuelIncluded");

    expect(doc.components.schemas.CarSearchResponse).toMatchObject({
      properties: {
        facets: { type: ["object", "null"] },
        pagination: { $ref: "#/components/schemas/SearchPagination" },
      },
    });
    expect(doc.paths["/api/cars/search"].get?.parameters).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "countOnly", in: "query" })]),
    );
    expect(JSON.stringify(doc.components.schemas.CarSearchResponse)).not.toContain("totalPages");
  });

  it("documents authentication, idempotency header, and request bodies on booking endpoints", () => {
    const doc = service.getDocument();

    expect(doc.paths["/api/bookings"].get?.security).toEqual([{ SessionCookie: [] }]);
    expect(doc.paths["/api/bookings"].post?.security).toEqual([{ SessionCookie: [] }, {}]);
    expect(doc.paths["/api/bookings"].post?.parameters).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "X-Idempotency-Key",
          in: "header",
          required: true,
        }),
      ]),
    );
    expect(doc.paths["/api/bookings"].post?.requestBody?.required).toBe(true);
    expect(doc.components.schemas.CreateBookingRequest).toHaveProperty("anyOf");
    expect(doc.components.schemas.CreateBookingRequest).not.toHaveProperty("oneOf");
    expect(JSON.stringify(doc.components.schemas.CreateGuestBookingRequest)).toContain(
      "guestPhoneVerificationToken",
    );
    expect(doc.paths["/api/bookings/{bookingId}"].patch?.security).toEqual([{ SessionCookie: [] }]);
    expect(doc.paths["/api/bookings/{bookingId}"].patch?.requestBody?.required).toBe(true);
    expect(doc.paths["/api/bookings/{bookingId}/cancel"].patch?.security).toEqual([
      { SessionCookie: [] },
    ]);
    expect(doc.paths["/api/bookings/{bookingId}/cancel"].patch?.requestBody?.required).toBe(true);
  });
});

describe("classifyAgentTraffic", () => {
  it("classifies AI search bots, AI assistants, search crawlers, and browsers", () => {
    expect(classifyAgentTraffic("Mozilla/5.0 (compatible; OAI-SearchBot/1.0)")).toEqual({
      category: "ai_search_bot",
      agentName: "OAI-SearchBot",
    });
    expect(classifyAgentTraffic("ChatGPT-User/1.0")).toEqual({
      category: "ai_assistant_bot",
      agentName: "ChatGPT-User",
    });
    expect(classifyAgentTraffic("PerplexityBot/1.0")).toEqual({
      category: "ai_search_bot",
      agentName: "PerplexityBot",
    });
    expect(classifyAgentTraffic("Claude-SearchBot/1.0")).toEqual({
      category: "ai_search_bot",
      agentName: "Claude-SearchBot",
    });
    expect(classifyAgentTraffic("Mozilla/5.0 (compatible; Googlebot/2.1)")).toEqual({
      category: "search_crawler",
      agentName: "Googlebot",
    });
    expect(classifyAgentTraffic("Mozilla/5.0 (Macintosh; Intel Mac OS X)")).toEqual({
      category: "browser",
      agentName: null,
    });
    expect(classifyAgentTraffic(undefined)).toEqual({
      category: "unknown",
      agentName: null,
    });
  });
});
