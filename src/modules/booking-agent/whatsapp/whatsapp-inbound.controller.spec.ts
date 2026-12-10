import { ForbiddenException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Test } from "@nestjs/testing";
import { describe, expect, it, vi } from "vitest";
import { mockPinoLoggerToken } from "@/testing/nest-pino-logger.mock";
import { ClientIpThrottlerGuard } from "../../../common/throttling/client-ip-throttler.guard";
import { MetaWebhookGuard } from "../../whatsapp/meta-webhook.guard";
import type { MetaWebhookPayload } from "../booking-agent.interface";
import { WhatsAppInboundController } from "./whatsapp-inbound.controller";
import { WhatsAppIngressService } from "./whatsapp-ingress.service";

describe("WhatsAppInboundController", () => {
  async function createController(enabled: boolean, verifyToken = "verify-secret") {
    const handleMetaWebhook = vi.fn().mockResolvedValue(undefined);
    const module = await Test.createTestingModule({
      controllers: [WhatsAppInboundController],
      providers: [
        {
          provide: WhatsAppIngressService,
          useValue: { handleMetaWebhook },
        },
        {
          provide: ConfigService,
          useValue: {
            get: vi.fn((key: string) => {
              if (key === "WHATSAPP_BOOKING_AGENT_ENABLED") return enabled;
              if (key === "META_WHATSAPP_VERIFY_TOKEN") return verifyToken;
              return undefined;
            }),
          },
        },
      ],
    })
      .overrideGuard(ClientIpThrottlerGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(MetaWebhookGuard)
      .useValue({ canActivate: () => true })
      .useMocker(mockPinoLoggerToken)
      .compile();

    return {
      controller: module.get(WhatsAppInboundController),
      handleMetaWebhook,
    };
  }

  it("verifies Meta webhook challenge only for matching subscribe token", async () => {
    const { controller } = await createController(true, "verify-secret");

    expect(controller.verifyWebhook("subscribe", "verify-secret", "challenge-123")).toBe(
      "challenge-123",
    );
    expect(() => controller.verifyWebhook("subscribe", "wrong", "challenge-123")).toThrow(
      ForbiddenException,
    );
    expect(() => controller.verifyWebhook("unsubscribe", "verify-secret", "challenge-123")).toThrow(
      ForbiddenException,
    );
  });

  it("passes processInboundMessages=false when WHATSAPP_BOOKING_AGENT_ENABLED is false", async () => {
    const { controller, handleMetaWebhook } = await createController(false);
    const payload: MetaWebhookPayload = { object: "whatsapp_business_account", entry: [] };

    await expect(controller.handleWebhook(payload)).resolves.toEqual({ received: true });
    expect(handleMetaWebhook).toHaveBeenCalledExactlyOnceWith(payload, {
      processInboundMessages: false,
    });
  });

  it("passes processInboundMessages=true when WHATSAPP_BOOKING_AGENT_ENABLED is true", async () => {
    const { controller, handleMetaWebhook } = await createController(true);
    const payload: MetaWebhookPayload = { object: "whatsapp_business_account", entry: [] };

    await expect(controller.handleWebhook(payload)).resolves.toEqual({ received: true });
    expect(handleMetaWebhook).toHaveBeenCalledExactlyOnceWith(payload, {
      processInboundMessages: true,
    });
  });
});
