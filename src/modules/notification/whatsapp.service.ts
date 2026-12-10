import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { PinoLogger } from "nestjs-pino";
import type { EnvConfig } from "../../config/env.config";
import { MetaWhatsAppClient } from "../whatsapp/meta-whatsapp.client";
import type { MetaWhatsAppSendResult } from "../whatsapp/whatsapp.interface";
import { Template } from "./whatsapp.interface";

export { Template } from "./whatsapp.interface";

export const META_WHATSAPP_TEMPLATE_NAMES: Record<Template, string> = {
  [Template.BookingStatusUpdate]: "booking_status_update",
  [Template.ClientBookingLegStartReminder]: "client_booking_leg_start_reminder",
  [Template.ChauffeurBookingLegStartReminder]: "chauffeur_booking_leg_start_reminder",
  [Template.ClientBookingLegEndReminder]: "client_booking_leg_end_reminder",
  [Template.ChauffeurBookingLegEndReminder]: "chauffeur_booking_leg_end_reminder",
  [Template.BookingConfirmation]: "booking_confirmation",
  [Template.BookingCancellationClient]: "booking_cancellation_client",
  [Template.BookingCancellationFleetOwner]: "booking_cancellation_fleet_owner",
  [Template.FleetOwnerBookingNotification]: "fleet_owner_booking_notification",
  [Template.BookingExtensionConfirmation]: "booking_extension_confirmation",
  [Template.FlightOperationalUpdate]: "flight_operational_update",
  [Template.PayoutSucceeded]: "payout_succeeded",
  [Template.RefundSucceeded]: "refund_succeeded",
};

const DEFAULT_TEMPLATE_LANGUAGE = "en";

function toOrderedBodyParameters(
  variables: Record<string, string | number>,
): Array<string | number> {
  return Object.entries(variables)
    .map(([key, value]) => ({ index: Number(key), value }))
    .filter((entry) => Number.isInteger(entry.index) && entry.index > 0)
    .sort((a, b) => a.index - b.index)
    .map((entry) => entry.value);
}

@Injectable()
export class WhatsAppService {
  private readonly templateLanguage: string;

  constructor(
    private readonly metaClient: MetaWhatsAppClient,
    configService: ConfigService<EnvConfig>,
    private readonly logger: PinoLogger,
  ) {
    this.logger.setContext(WhatsAppService.name);
    this.templateLanguage =
      configService.get("META_WHATSAPP_TEMPLATE_LANGUAGE", { infer: true }) ||
      DEFAULT_TEMPLATE_LANGUAGE;
  }

  isConfigured(): boolean {
    return this.metaClient.isConfigured();
  }

  async sendMessage({
    to,
    variables,
    templateKey,
  }: {
    to: string;
    variables: Record<string, string | number>;
    templateKey: Template;
  }): Promise<MetaWhatsAppSendResult | undefined> {
    const templateName = META_WHATSAPP_TEMPLATE_NAMES[templateKey];
    const maskedRecipient = this.maskPhone(to);

    if (!templateName) {
      this.logger.error({ templateKey }, "Could not find Meta template name for template key");
      throw new Error(`WhatsApp template is not configured: ${templateKey}`);
    }

    this.logger.info(
      {
        recipient: maskedRecipient,
        templateKey,
        templateName,
        languageCode: this.templateLanguage,
      },
      "Attempting to send Meta WhatsApp template",
    );

    const result = await this.metaClient.sendTemplate({
      to,
      templateName,
      languageCode: this.templateLanguage,
      bodyParameters: toOrderedBodyParameters(variables),
    });

    this.logger.info(
      {
        messageId: result.messageId,
        recipient: maskedRecipient,
        templateKey,
        templateName,
      },
      "Meta WhatsApp template sent successfully",
    );

    return result;
  }

  private maskPhone(value: string): string {
    const digits = value.replaceAll(/\D/g, "");
    if (digits.length <= 4) {
      return "****";
    }

    const suffix = digits.slice(-4);
    return `${"*".repeat(digits.length - 4)}${suffix}`;
  }
}
