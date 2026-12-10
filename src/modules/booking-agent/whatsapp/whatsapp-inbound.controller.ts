import { Body, Controller, Header, HttpCode, HttpStatus, Post, UseGuards } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { EnvConfig } from "../../../config/env.config";
import { TwilioWebhookGuard } from "../../messaging/guards/twilio-webhook.guard";
import { WHATSAPP_AGENT_ACK_XML } from "../booking-agent.const";
import type { TwilioInboundWebhookPayload } from "../booking-agent.interface";
import { WhatsAppIngressService } from "./whatsapp-ingress.service";

@Controller("api")
export class WhatsAppInboundController {
  private readonly enabled: boolean;

  constructor(
    private readonly whatsappIngressService: WhatsAppIngressService,
    configService: ConfigService<EnvConfig>,
  ) {
    this.enabled = configService.get("WHATSAPP_BOOKING_AGENT_ENABLED", { infer: true }) ?? false;
  }

  @Post("webhook/twilio")
  @HttpCode(HttpStatus.OK)
  @Header("Content-Type", "application/xml")
  @UseGuards(TwilioWebhookGuard)
  async handleWebhook(@Body() payload: TwilioInboundWebhookPayload): Promise<string> {
    if (!this.enabled) {
      return WHATSAPP_AGENT_ACK_XML;
    }

    await this.whatsappIngressService.handleInbound(payload);
    return WHATSAPP_AGENT_ACK_XML;
  }
}
