import { ConfigService } from "@nestjs/config";
import { Test, type TestingModule } from "@nestjs/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockPinoLoggerToken } from "@/testing/nest-pino-logger.mock";
import { MetaWhatsAppClient } from "../whatsapp/meta-whatsapp.client";
import { MetaWhatsAppApiError } from "../whatsapp/whatsapp.error";
import { META_WHATSAPP_TEMPLATE_NAMES, Template, WhatsAppService } from "./whatsapp.service";

describe("WhatsAppService", () => {
  let service: WhatsAppService;
  let sendTemplateMock: ReturnType<typeof vi.fn>;
  let isConfiguredMock: ReturnType<typeof vi.fn>;

  async function createService(language?: string): Promise<WhatsAppService> {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        WhatsAppService,
        {
          provide: MetaWhatsAppClient,
          useValue: {
            sendTemplate: sendTemplateMock,
            isConfigured: isConfiguredMock,
          },
        },
        {
          provide: ConfigService,
          useValue: {
            get: vi.fn((key: string) =>
              key === "META_WHATSAPP_TEMPLATE_LANGUAGE" ? language : undefined,
            ),
          },
        },
      ],
    })
      .useMocker(mockPinoLoggerToken)
      .compile();

    return module.get(WhatsAppService);
  }

  beforeEach(async () => {
    sendTemplateMock = vi.fn().mockResolvedValue({ messageId: "wamid.123" });
    isConfiguredMock = vi.fn().mockReturnValue(true);
    service = await createService();
  });

  it("maps every Template enum entry to a canonical Meta snake_case template name", () => {
    for (const templateKey of Object.values(Template)) {
      expect(META_WHATSAPP_TEMPLATE_NAMES[templateKey]).toMatch(/^[a-z0-9_]+$/);
    }
  });

  it("sends numerically ordered body parameters to MetaWhatsAppClient", async () => {
    const result = await service.sendMessage({
      to: "+2348012345678",
      templateKey: Template.FlightOperationalUpdate,
      variables: {
        "10": "tenth",
        "2": "BA74",
        "1": "Ada",
        "3": "TRP-100",
      },
    });

    expect(result).toEqual({ messageId: "wamid.123" });
    expect(sendTemplateMock).toHaveBeenCalledExactlyOnceWith({
      to: "+2348012345678",
      templateName: "flight_operational_update",
      languageCode: "en",
      bodyParameters: ["Ada", "BA74", "TRP-100", "tenth"],
    });
  });

  it("respects META_WHATSAPP_TEMPLATE_LANGUAGE when configured", async () => {
    service = await createService("en_GB");

    await service.sendMessage({
      to: "+2348012345678",
      templateKey: Template.BookingConfirmation,
      variables: { "1": "Ada" },
    });

    expect(sendTemplateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        templateName: "booking_confirmation",
        languageCode: "en_GB",
      }),
    );
  });

  it("rejects unknown template keys before calling Meta", async () => {
    await expect(
      service.sendMessage({
        to: "+2348012345678",
        templateKey: "unknownTemplate" as Template,
        variables: {},
      }),
    ).rejects.toThrow("WhatsApp template is not configured");
    expect(sendTemplateMock).not.toHaveBeenCalled();
  });

  it("propagates Meta API errors so BullMQ can classify retryability", async () => {
    sendTemplateMock.mockRejectedValueOnce(
      new MetaWhatsAppApiError("Meta unavailable", { status: 503, retryable: true }),
    );

    await expect(
      service.sendMessage({
        to: "+2348012345678",
        templateKey: Template.FlightOperationalUpdate,
        variables: {},
      }),
    ).rejects.toThrow("Meta unavailable");
  });
});
