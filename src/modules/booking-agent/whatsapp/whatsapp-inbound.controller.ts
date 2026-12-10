import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Post,
  Query,
  UseGuards,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Throttle } from "@nestjs/throttler";
import { timingSafeSecretMatch } from "../../../common/security/webhook-signature.helper";
import { ClientIpThrottlerGuard } from "../../../common/throttling/client-ip-throttler.guard";
import type { EnvConfig } from "../../../config/env.config";
import { MetaWebhookGuard } from "../../whatsapp/meta-webhook.guard";
import { META_VERIFY_TOKEN_HMAC_KEY } from "../../whatsapp/whatsapp.const";
import type { MetaWebhookPayload } from "../booking-agent.interface";
import { WhatsAppIngressService } from "./whatsapp-ingress.service";

@Controller("api/webhook/whatsapp")
export class WhatsAppInboundController {
  private readonly enabled: boolean;
  private readonly verifyToken?: string;

  constructor(
    private readonly whatsappIngressService: WhatsAppIngressService,
    configService: ConfigService<EnvConfig>,
  ) {
    this.enabled = configService.get("WHATSAPP_BOOKING_AGENT_ENABLED", { infer: true }) ?? false;
    this.verifyToken = configService.get("META_WHATSAPP_VERIFY_TOKEN", { infer: true })?.trim();
  }

  /**
   * Meta WhatsApp Cloud API webhook verification handshake.
   */
  @Get()
  @HttpCode(HttpStatus.OK)
  @UseGuards(ClientIpThrottlerGuard)
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Header("Content-Type", "text/plain; charset=utf-8")
  verifyWebhook(
    @Query("hub.mode") mode?: string,
    @Query("hub.verify_token") token?: string,
    @Query("hub.challenge") challenge?: string,
  ): string {
    if (
      mode !== "subscribe" ||
      !token ||
      !challenge ||
      !this.verifyToken ||
      !timingSafeSecretMatch(token, this.verifyToken, META_VERIFY_TOKEN_HMAC_KEY)
    ) {
      throw new ForbiddenException("Invalid Meta webhook verification request");
    }

    return challenge;
  }

  /**
   * Receives batched Meta WhatsApp inbound messages and outbound delivery statuses.
   * Delivery statuses are always persisted; inbound booking-agent turns only run
   * when WHATSAPP_BOOKING_AGENT_ENABLED=true.
   */
  @Post()
  @HttpCode(HttpStatus.OK)
  @UseGuards(ClientIpThrottlerGuard, MetaWebhookGuard)
  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  async handleWebhook(@Body() payload: MetaWebhookPayload): Promise<{ received: true }> {
    await this.whatsappIngressService.handleMetaWebhook(payload, {
      processInboundMessages: this.enabled,
    });
    return { received: true };
  }
}
