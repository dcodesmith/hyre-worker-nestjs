import { CanActivate, ExecutionContext, Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { Request } from "express";
import { PinoLogger } from "nestjs-pino";
import twilio from "twilio";
import type { EnvConfig } from "../../../config/env.config";

@Injectable()
export class TwilioWebhookGuard implements CanActivate {
  private readonly authToken: string | undefined;
  private readonly webhookUrl: string | undefined;
  private readonly authBaseUrl: string | undefined;

  constructor(
    private readonly configService: ConfigService<EnvConfig>,
    private readonly logger: PinoLogger,
  ) {
    this.logger.setContext(TwilioWebhookGuard.name);
    this.authToken = this.configService.get("TWILIO_AUTH_TOKEN", { infer: true });
    this.webhookUrl = this.configService.get("TWILIO_WEBHOOK_URL", { infer: true });
    this.authBaseUrl = this.configService.get("AUTH_BASE_URL", { infer: true });
  }

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<Request>();
    const signature = this.getSignature(request);

    if (!signature) {
      this.logger.warn("Missing Twilio signature header");
      return false;
    }

    const candidateUrls = this.resolveCandidateUrls(request);
    if (!this.authToken || candidateUrls.length === 0) {
      this.logger.error("Twilio webhook configuration is missing");
      return false;
    }

    const params = this.normalizeBodyParams(request.body);
    if (!params) {
      this.logger.warn("Invalid Twilio webhook body");
      return false;
    }

    const authToken = this.authToken;
    const isValid = candidateUrls.some((url) =>
      twilio.validateRequest(authToken, signature, url, params),
    );

    if (!isValid) {
      this.logger.warn(
        {
          signaturePreview: this.getSignaturePreview(signature),
          candidateUrls,
        },
        "Invalid Twilio webhook signature",
      );
    }

    return isValid;
  }

  private resolveCandidateUrls(request: Request): string[] {
    const requestPath = request.originalUrl || request.url;
    if (!requestPath) {
      return this.webhookUrl ? [this.webhookUrl] : [];
    }

    const normalizedPath = `/${requestPath.replace(/^\/+/, "")}`;
    const candidates = new Set<string>();
    for (const baseUrl of [this.webhookUrl, this.authBaseUrl]) {
      if (!baseUrl) {
        continue;
      }
      try {
        candidates.add(new URL(normalizedPath, baseUrl).toString());
      } catch {
        // Ignore malformed configured URLs
      }
    }

    return [...candidates];
  }

  private getSignature(request: Request): string | null {
    const signature = request.headers["x-twilio-signature"];
    return typeof signature === "string" ? signature : null;
  }

  private normalizeBodyParams(body: unknown): Record<string, string | string[]> | null {
    if (!body || typeof body !== "object") {
      return null;
    }

    const params: Record<string, string | string[]> = {};
    for (const [key, value] of Object.entries(body as Record<string, unknown>)) {
      if (value === null || value === undefined) {
        continue;
      }
      if (typeof value === "string") {
        params[key] = value;
        continue;
      }
      if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
        params[key] = value;
        continue;
      }
      return null;
    }
    return params;
  }

  private getSignaturePreview(signature: string): string {
    if (signature.length <= 8) {
      return "***";
    }

    return `${signature.slice(0, 4)}***${signature.slice(-4)}`;
  }
}
