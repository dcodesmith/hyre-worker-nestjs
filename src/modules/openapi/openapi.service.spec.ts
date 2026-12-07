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

  it("builds a valid OpenAPI 3.1.0 document with normalized server URL", () => {
    const doc = service.getDocument();

    expect(doc.openapi).toBe("3.1.0");
    expect(doc.info.version).toBe("v1.0.0");
    expect(doc.servers).toEqual([
      { url: "https://api.tripdly.com", description: "Tripdly API server" },
    ]);
    expect(() => JSON.stringify(doc)).not.toThrow();
  });

  it("marks public discovery and pricing-preview endpoints with empty security", () => {
    const doc = service.getDocument();

    expect(doc.paths["/api/cars/search"].get?.security).toEqual([]);
    expect(doc.paths["/api/cars/by-ref/{publicRef}"].get?.security).toEqual([]);
    expect(doc.paths["/api/bookings/pricing-preview"].post?.security).toEqual([]);
    expect(doc.paths["/api/ai-search"].post?.security).toEqual([]);
  });

  it("documents authentication requirements on protected booking endpoints", () => {
    const doc = service.getDocument();

    expect(doc.paths["/api/bookings"].get?.security).toEqual([{ SessionCookie: [] }]);
    expect(doc.paths["/api/bookings"].post?.security).toEqual([
      { SessionCookie: [] },
      { GuestPhoneVerification: [] },
    ]);
    expect(doc.paths["/api/bookings/{bookingId}"].patch?.security).toEqual([{ SessionCookie: [] }]);
    expect(doc.paths["/api/bookings/{bookingId}/cancel"].patch?.security).toEqual([
      { SessionCookie: [] },
    ]);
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
