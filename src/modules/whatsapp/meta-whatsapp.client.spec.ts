import { HttpStatus } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Test } from "@nestjs/testing";
import { AxiosError } from "axios";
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
  isAllowedMetaMediaUrl,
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

  it("validates Meta media CDN URLs against SSRF allowlist", () => {
    expect(
      isAllowedMetaMediaUrl("https://lookaside.fbsbx.com/whatsapp_business/attachments/1"),
    ).toBe(true);
    expect(isAllowedMetaMediaUrl("http://lookaside.fbsbx.com/insecure")).toBe(false);
    expect(isAllowedMetaMediaUrl("https://evil.example.com/media")).toBe(false);
    expect(isAllowedMetaMediaUrl("https://lookaside.fbsbx.com:8443/media")).toBe(false);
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

  it("sends a Meta template payload via HttpClientService and returns wamid", async () => {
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

  it("sends text and native interactive button/cta_url payloads", async () => {
    const client = await createClient({
      META_WHATSAPP_ACCESS_TOKEN: "meta-access-token",
      META_WHATSAPP_PHONE_NUMBER_ID: "109876543210",
    });

    mockHttpClient.post
      .mockResolvedValueOnce({ status: 200, data: { messages: [{ id: "wamid.text" }] } })
      .mockResolvedValueOnce({ status: 200, data: { messages: [{ id: "wamid.btn" }] } });

    await expect(client.sendText({ to: "+2348012345678", body: "Hello!" })).resolves.toEqual({
      messageId: "wamid.text",
    });

    await expect(
      client.sendInteractive({
        to: "+2348012345678",
        interactive: {
          type: "cta_url",
          body: { text: "Complete your payment" },
          action: {
            name: "cta_url",
            parameters: {
              display_text: "Pay Now",
              url: "https://checkout.flutterwave.com/v3/hosted/pay/abc123",
            },
          },
        },
      }),
    ).resolves.toEqual({ messageId: "wamid.btn" });

    expect(mockHttpClient.post).toHaveBeenNthCalledWith(1, "/109876543210/messages", {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: "2348012345678",
      type: "text",
      text: { preview_url: false, body: "Hello!" },
    });
  });

  it("sends read receipt + typing indicator and swallows transient failures", async () => {
    const client = await createClient({
      META_WHATSAPP_ACCESS_TOKEN: "meta-access-token",
      META_WHATSAPP_PHONE_NUMBER_ID: "109876543210",
    });

    mockHttpClient.post.mockRejectedValueOnce(createAxiosErrorWithRequest("timeout"));
    await expect(client.markAsReadAndType("wamid.inbound.1")).resolves.toBeUndefined();

    expect(mockHttpClient.post).toHaveBeenCalledWith(
      "/109876543210/messages",
      {
        messaging_product: "whatsapp",
        status: "read",
        message_id: "wamid.inbound.1",
        typing_indicator: { type: "text" },
      },
      { timeout: 2_000 },
    );
  });

  it("downloads Meta voice media via 2-step lookup with SSRF and size protections", async () => {
    const client = await createClient({
      META_WHATSAPP_ACCESS_TOKEN: "meta-access-token",
      META_WHATSAPP_PHONE_NUMBER_ID: "109876543210",
    });

    const audioBytes = new Uint8Array([1, 2, 3, 4]);
    mockHttpClient.get
      .mockResolvedValueOnce({
        status: 200,
        data: {
          url: "https://lookaside.fbsbx.com/whatsapp_business/attachments/media-1",
          mime_type: "audio/ogg",
          file_size: 4,
        },
      })
      .mockResolvedValueOnce({
        status: 200,
        data: audioBytes.buffer,
        headers: { "content-type": "audio/ogg" },
      });

    const downloaded = await client.downloadMedia({ mediaId: "media_12345", maxBytes: 1024 });
    expect(Array.from(downloaded.bytes)).toEqual([1, 2, 3, 4]);
    expect(downloaded.mimeType).toBe("audio/ogg");
    expect(mockHttpClient.get).toHaveBeenNthCalledWith(
      2,
      "https://lookaside.fbsbx.com/whatsapp_business/attachments/media-1",
      expect.objectContaining({
        responseType: "arraybuffer",
        maxRedirects: 0,
        maxContentLength: 1024,
        maxBodyLength: 1024,
      }),
    );

    mockHttpClient.get.mockResolvedValueOnce({
      status: 200,
      data: { url: "https://evil.example.com/ssrf", mime_type: "audio/ogg" },
    });
    await expect(
      client.downloadMedia({ mediaId: "media_12345", maxBytes: 1024 }),
    ).rejects.toMatchObject({
      name: "MetaWhatsAppApiError",
      retryable: false,
      status: 502,
    });

    mockHttpClient.get
      .mockResolvedValueOnce({
        status: 200,
        data: { url: "https://lookaside.fbsbx.com/media-big", mime_type: "audio/ogg" },
      })
      .mockRejectedValueOnce(
        new AxiosError("maxContentLength size of 1024 exceeded", "ERR_BAD_RESPONSE"),
      );
    await expect(
      client.downloadMedia({ mediaId: "media_12345", maxBytes: 1024 }),
    ).rejects.toMatchObject({
      name: "MetaWhatsAppApiError",
      retryable: false,
      status: 413,
    });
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

  it("classifies 4xx permanent vs 429/network retryable Meta errors", async () => {
    const client = await createClient({
      META_WHATSAPP_ACCESS_TOKEN: "meta-access-token",
      META_WHATSAPP_PHONE_NUMBER_ID: "109876543210",
    });

    mockHttpClient.post.mockRejectedValueOnce(
      createAxiosErrorWithResponse(HttpStatus.NOT_FOUND, {
        error: {
          message: "Template name does not exist",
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
