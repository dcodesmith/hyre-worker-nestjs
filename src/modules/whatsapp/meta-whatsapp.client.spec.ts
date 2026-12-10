import { ConfigService } from "@nestjs/config";
import { Test } from "@nestjs/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockPinoLoggerToken } from "@/testing/nest-pino-logger.mock";
import {
  MetaWhatsAppApiError,
  MetaWhatsAppClient,
  MetaWhatsAppNotConfiguredError,
  normalizeMetaRecipientPhone,
  sanitizeMetaTemplateParameter,
} from "./meta-whatsapp.client";

async function createClient(
  config: Record<string, string | undefined>,
): Promise<MetaWhatsAppClient> {
  const module = await Test.createTestingModule({
    providers: [
      MetaWhatsAppClient,
      {
        provide: ConfigService,
        useValue: {
          get: vi.fn((key: string) => config[key]),
        },
      },
    ],
  })
    .useMocker(mockPinoLoggerToken)
    .compile();

  return module.get(MetaWhatsAppClient);
}

describe("MetaWhatsAppClient", () => {
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockReset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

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

  it("sends a Meta template payload with sanitized body parameters and returns wamid", async () => {
    const client = await createClient({
      META_WHATSAPP_ACCESS_TOKEN: "meta-access-token",
      META_WHATSAPP_PHONE_NUMBER_ID: "109876543210",
      META_WHATSAPP_API_VERSION: "v22.0",
    });

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ messages: [{ id: "wamid.HBgM2348012345678" }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const result = await client.sendTemplate({
      to: "+2348012345678",
      templateName: "booking_confirmation",
      languageCode: "en",
      bodyParameters: ["Ada\nLovelace", "", "₦150,000"],
    });

    expect(result).toEqual({ messageId: "wamid.HBgM2348012345678" });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://graph.facebook.com/v22.0/109876543210/messages");
    expect(init?.method).toBe("POST");
    expect(init?.headers).toEqual({
      Authorization: "Bearer meta-access-token",
      "Content-Type": "application/json",
    });
    expect(JSON.parse(String(init?.body))).toEqual({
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

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ messages: [{ id: "wamid.123" }] }), { status: 200 }),
    );

    await client.sendTemplate({
      to: "+2348012345678",
      templateName: "simple_notice",
      languageCode: "en",
      bodyParameters: [],
    });

    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(body.template).toEqual({
      name: "simple_notice",
      language: { code: "en" },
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
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("marks permanent 4xx Meta errors as non-retryable and transient 429/5xx errors as retryable", async () => {
    const client = await createClient({
      META_WHATSAPP_ACCESS_TOKEN: "meta-access-token",
      META_WHATSAPP_PHONE_NUMBER_ID: "109876543210",
    });

    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: {
            message: "Template name does not exist in the translation",
            code: 132001,
            fbtrace_id: "trace-perm",
          },
        }),
        { status: 404 },
      ),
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

    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: {
            message: "Throughput limit reached",
            code: 130429,
            fbtrace_id: "trace-rate",
          },
        }),
        { status: 429 },
      ),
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

    fetchMock.mockRejectedValueOnce(new Error("socket hang up"));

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
