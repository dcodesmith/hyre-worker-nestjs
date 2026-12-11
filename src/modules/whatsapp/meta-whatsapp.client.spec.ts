import { HttpStatus } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Test } from "@nestjs/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockPinoLoggerToken } from "@/testing/nest-pino-logger.mock";
import {
  createAxiosErrorWithRequest,
  createAxiosErrorWithResponse,
  createMockAxiosInstance,
  createMockHttpClientService,
} from "../http-client/http-client.fixtures";
import { HttpClientService } from "../http-client/http-client.service";
import {
  MetaWhatsAppClient,
  normalizeMetaRecipientPhone,
  sanitizeMetaTemplateParameter,
} from "./meta-whatsapp.client";
import { MetaWhatsAppApiError, MetaWhatsAppNotConfiguredError } from "./whatsapp.error";

describe("MetaWhatsAppClient", () => {
  let mockHttpClient: ReturnType<typeof createMockAxiosInstance>;
  let mockHttpClientService: ReturnType<typeof createMockHttpClientService>;

  beforeEach(() => {
    mockHttpClient = createMockAxiosInstance();
    mockHttpClientService = createMockHttpClientService(mockHttpClient);
  });

  async function createClient(
    config: Record<string, string | undefined>,
  ): Promise<MetaWhatsAppClient> {
    const module = await Test.createTestingModule({
      providers: [
        MetaWhatsAppClient,
        {
          provide: ConfigService,
          useValue: { get: vi.fn((key: string) => config[key]) },
        },
        {
          provide: HttpClientService,
          useValue: mockHttpClientService,
        },
      ],
    })
      .useMocker(mockPinoLoggerToken)
      .compile();

    return module.get(MetaWhatsAppClient);
  }

  it("normalizes recipient phone numbers and rejects invalid ones", () => {
    expect(normalizeMetaRecipientPhone("+234 801-234-5678")).toBe("2348012345678");
    expect(normalizeMetaRecipientPhone("whatsapp:+447700900123")).toBe("447700900123");
    expect(() => normalizeMetaRecipientPhone("123")).toThrow(MetaWhatsAppApiError);
    expect(() => normalizeMetaRecipientPhone("not-a-phone")).toThrow(MetaWhatsAppApiError);
  });

  it("sanitizes Meta template body parameters to avoid Graph API parameter rejections", () => {
    expect(sanitizeMetaTemplateParameter("Line 1\nLine 2\tTab")).toBe("Line 1 Line 2 Tab");
    expect(sanitizeMetaTemplateParameter("Too     many      spaces")).toBe("Too    many    spaces");
    expect(sanitizeMetaTemplateParameter("   \n\t  ")).toBe("N/A");
    expect(sanitizeMetaTemplateParameter(undefined)).toBe("N/A");
    expect(sanitizeMetaTemplateParameter(42)).toBe("42");

    const oversized = sanitizeMetaTemplateParameter("A".repeat(700));
    expect(oversized).toHaveLength(500);
    expect(oversized.endsWith("...")).toBe(true);
  });

  it("rejects malformed phone number IDs or API versions at startup", async () => {
    await expect(
      createClient({
        META_WHATSAPP_ACCESS_TOKEN: "token-123",
        META_WHATSAPP_PHONE_NUMBER_ID: "../evil",
      }),
    ).rejects.toThrow(MetaWhatsAppNotConfiguredError);

    await expect(
      createClient({
        META_WHATSAPP_ACCESS_TOKEN: "token-123",
        META_WHATSAPP_PHONE_NUMBER_ID: "1234567890",
        META_WHATSAPP_API_VERSION: "v22.0/../../foo",
      }),
    ).rejects.toThrow(MetaWhatsAppNotConfiguredError);
  });

  it("creates an HttpClientService instance and sends a Meta template payload", async () => {
    const client = await createClient({
      META_WHATSAPP_ACCESS_TOKEN: "meta-access-token",
      META_WHATSAPP_PHONE_NUMBER_ID: "109876543210",
      META_WHATSAPP_API_VERSION: "v22.0",
    });

    expect(mockHttpClientService.createClient).toHaveBeenCalledWith({
      baseURL: "https://graph.facebook.com/v22.0",
      timeout: 15_000,
      headers: { Authorization: "Bearer meta-access-token" },
      serviceName: "MetaWhatsApp",
    });

    mockHttpClient.post.mockResolvedValueOnce({
      status: 200,
      data: { messages: [{ id: "wamid.HBgM2348012345678" }] },
    });

    const result = await client.sendTemplate({
      to: "+2348012345678",
      templateName: "booking_confirmation",
      languageCode: "en",
      bodyParameters: ["Ada\nLovelace", "", "₦150,000"],
    });

    expect(result).toEqual({ messageId: "wamid.HBgM2348012345678" });
    expect(mockHttpClient.post).toHaveBeenCalledWith("/109876543210/messages", {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: "2348012345678",
      type: "template",
      template: {
        name: "booking_confirmation",
        language: { code: "en" },
        components: [
          {
            type: "body",
            parameters: [
              { type: "text", text: "Ada Lovelace" },
              { type: "text", text: "N/A" },
              { type: "text", text: "₦150,000" },
            ],
          },
        ],
      },
    });
  });

  it("omits components when a template has no body parameters", async () => {
    const client = await createClient({
      META_WHATSAPP_ACCESS_TOKEN: "meta-access-token",
      META_WHATSAPP_PHONE_NUMBER_ID: "109876543210",
    });

    mockHttpClient.post.mockResolvedValueOnce({
      status: 200,
      data: { messages: [{ id: "wamid.123" }] },
    });

    await client.sendTemplate({
      to: "+2348012345678",
      templateName: "simple_notice",
      languageCode: "en",
      bodyParameters: [],
    });

    expect(mockHttpClient.post).toHaveBeenCalledWith(
      "/109876543210/messages",
      expect.objectContaining({
        template: {
          name: "simple_notice",
          language: { code: "en" },
        },
      }),
    );
  });

  it("throws non-retryable MetaWhatsAppNotConfiguredError when credentials are absent", async () => {
    const client = await createClient({});
    expect(client.isConfigured()).toBe(false);

    await expect(
      client.sendTemplate({
        to: "+2348012345678",
        templateName: "booking_confirmation",
        languageCode: "en",
      }),
    ).rejects.toMatchObject({
      name: "MetaWhatsAppNotConfiguredError",
      retryable: false,
    });
    expect(mockHttpClient.post).not.toHaveBeenCalled();
  });

  it("marks permanent 4xx Meta errors as non-retryable and transient 429/5xx errors as retryable", async () => {
    const client = await createClient({
      META_WHATSAPP_ACCESS_TOKEN: "meta-access-token",
      META_WHATSAPP_PHONE_NUMBER_ID: "109876543210",
    });

    mockHttpClient.post.mockRejectedValueOnce(
      createAxiosErrorWithResponse(HttpStatus.NOT_FOUND, {
        error: {
          message: "Template name does not exist in the translation",
          code: 132001,
          fbtrace_id: "trace-perm",
        },
      }),
    );

    await expect(
      client.sendTemplate({
        to: "+2348012345678",
        templateName: "missing_template",
        languageCode: "en",
      }),
    ).rejects.toMatchObject({
      name: "MetaWhatsAppApiError",
      status: 404,
      code: 132001,
      fbtraceId: "trace-perm",
      retryable: false,
    });

    mockHttpClient.post.mockRejectedValueOnce(
      createAxiosErrorWithResponse(HttpStatus.TOO_MANY_REQUESTS, {
        error: {
          message: "Throughput limit reached",
          code: 130429,
          fbtrace_id: "trace-rate",
        },
      }),
    );

    await expect(
      client.sendTemplate({
        to: "+2348012345678",
        templateName: "booking_confirmation",
        languageCode: "en",
      }),
    ).rejects.toMatchObject({
      name: "MetaWhatsAppApiError",
      status: 429,
      code: 130429,
      retryable: true,
    });
  });

  it("marks network failures as retryable MetaWhatsAppApiError", async () => {
    const client = await createClient({
      META_WHATSAPP_ACCESS_TOKEN: "meta-access-token",
      META_WHATSAPP_PHONE_NUMBER_ID: "109876543210",
    });

    mockHttpClient.post.mockRejectedValueOnce(createAxiosErrorWithRequest("socket hang up"));

    await expect(
      client.sendTemplate({
        to: "+2348012345678",
        templateName: "booking_confirmation",
        languageCode: "en",
      }),
    ).rejects.toMatchObject({
      name: "MetaWhatsAppApiError",
      retryable: true,
    });
  });
});
