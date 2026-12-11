import { ConfigService } from "@nestjs/config";
import { Test } from "@nestjs/testing";
import { describe, expect, it, vi } from "vitest";
import { mockPinoLoggerToken } from "@/testing/nest-pino-logger.mock";
import { WHATSAPP_AGENT_ACK_XML } from "../booking-agent.const";
import { WhatsAppInboundController } from "./whatsapp-inbound.controller";
import { WhatsAppIngressService } from "./whatsapp-ingress.service";

describe("WhatsAppInboundController", () => {
  async function createController(enabled: boolean) {
    const handleInbound = vi.fn().mockResolvedValue(undefined);
    const module = await Test.createTestingModule({
      controllers: [WhatsAppInboundController],
      providers: [
        {
          provide: WhatsAppIngressService,
          useValue: { handleInbound },
        },
        {
          provide: ConfigService,
          useValue: {
            get: vi.fn((key: string) =>
              key === "WHATSAPP_BOOKING_AGENT_ENABLED" ? enabled : undefined,
            ),
          },
        },
      ],
    })
      .useMocker(mockPinoLoggerToken)
      .compile();

    return {
      controller: module.get(WhatsAppInboundController),
      handleInbound,
    };
  }

  it("ignores inbound messages when WHATSAPP_BOOKING_AGENT_ENABLED is false", async () => {
    const { controller, handleInbound } = await createController(false);

    const response = await controller.handleWebhook({
      MessageSid: "SM123",
      From: "whatsapp:+2348012345678",
      Body: "Book a Prado",
    });

    expect(response).toBe(WHATSAPP_AGENT_ACK_XML);
    expect(handleInbound).not.toHaveBeenCalled();
  });

  it("forwards inbound messages when WHATSAPP_BOOKING_AGENT_ENABLED is true", async () => {
    const { controller, handleInbound } = await createController(true);
    const payload = {
      MessageSid: "SM123",
      From: "whatsapp:+2348012345678",
      Body: "Book a Prado",
    };

    const response = await controller.handleWebhook(payload);

    expect(response).toBe(WHATSAPP_AGENT_ACK_XML);
    expect(handleInbound).toHaveBeenCalledExactlyOnceWith(payload);
  });
});
