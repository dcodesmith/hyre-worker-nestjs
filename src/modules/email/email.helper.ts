import { ConfigService } from "@nestjs/config";
import { EnvConfig } from "src/config/env.config";

export function getFromAddress(configService: ConfigService<EnvConfig>): string {
  const brandName = configService.get("EMAIL_BRAND_NAME", { infer: true })?.trim() || "Tripdly";
  const senderName = configService.get("SENDER_NAME", { infer: true }) ?? "No Reply";
  const emailFrom = configService.get("EMAIL_FROM", { infer: true });
  const resendFromEmail = configService.get("RESEND_FROM_EMAIL", { infer: true });
  const fromEmail = emailFrom ?? resendFromEmail ?? "no-reply@tripdly.com";

  return `${senderName} from ${brandName} <${fromEmail}>`;
}
