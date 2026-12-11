import { createHmac, timingSafeEqual } from "node:crypto";
import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { PinoLogger } from "nestjs-pino";
import type { EnvConfig } from "../../config/env.config";
import { META_SHA256_HEX_REGEX, META_SIGNATURE_PREFIX } from "./whatsapp.const";
import type { MetaWebhookRawBodyRequest } from "./whatsapp.interface";

@Injectable()
export class MetaWebhookGuard implements CanActivate {
  private readonly appSecret?: string;

  constructor(
    configService: ConfigService<EnvConfig>,
    private readonly logger: PinoLogger,
  ) {
    this.logger.setContext(MetaWebhookGuard.name);
    this.appSecret = configService.get("META_WHATSAPP_APP_SECRET", { infer: true })?.trim();
  }

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<MetaWebhookRawBodyRequest>();

    if (!this.appSecret) {
      this.logger.error("META_WHATSAPP_APP_SECRET is not configured; rejecting webhook");
      throw new ForbiddenException("Webhook signature verification is not configured");
    }

    const header = req.headers["x-hub-signature-256"];
    const signatureHeader = Array.isArray(header) ? header[0] : header;
    if (!signatureHeader?.startsWith(META_SIGNATURE_PREFIX)) {
      this.logger.warn("Missing or malformed x-hub-signature-256 header");
      throw new ForbiddenException("Invalid Meta webhook signature");
    }

    const providedHex = signatureHeader.slice(META_SIGNATURE_PREFIX.length);
    if (!META_SHA256_HEX_REGEX.test(providedHex)) {
      this.logger.warn("Malformed x-hub-signature-256 hex digest");
      throw new ForbiddenException("Invalid Meta webhook signature");
    }

    const rawBody = req.rawBody;
    if (!rawBody || !Buffer.isBuffer(rawBody)) {
      this.logger.error("Raw request body unavailable for Meta webhook verification");
      throw new ForbiddenException("Invalid Meta webhook signature");
    }

    const expectedBuffer = createHmac("sha256", this.appSecret).update(rawBody).digest();
    const providedBuffer = Buffer.from(providedHex, "hex");

    if (
      expectedBuffer.length !== providedBuffer.length ||
      !timingSafeEqual(expectedBuffer, providedBuffer)
    ) {
      this.logger.warn("Meta webhook signature mismatch");
      throw new ForbiddenException("Invalid Meta webhook signature");
    }

    return true;
  }
}
