import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { PinoLogger } from "nestjs-pino";
import type { EnvConfig } from "../../config/env.config";
import { maskPhone } from "../../shared/helper";
import { MetaWhatsAppClient } from "../whatsapp/meta-whatsapp.client";
import { DEFAULT_META_TEMPLATE_LANGUAGE } from "../whatsapp/whatsapp.const";
import type { MetaWhatsAppSendResult } from "../whatsapp/whatsapp.interface";
import { META_WHATSAPP_TEMPLATE_NAMES } from "./whatsapp.const";
import type { SendWhatsAppMessageInput } from "./whatsapp.interface";

export { META_WHATSAPP_TEMPLATE_NAMES } from "./whatsapp.const";
export { Template } from "./whatsapp.interface";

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
      DEFAULT_META_TEMPLATE_LANGUAGE;
  }

  isConfigured(): boolean {
    return this.metaClient.isConfigured();
  }

  async sendMessage({
    to,
    variables,
    templateKey,
  }: SendWhatsAppMessageInput): Promise<MetaWhatsAppSendResult | undefined> {
    const templateName = META_WHATSAPP_TEMPLATE_NAMES[templateKey];
    const maskedRecipient = maskPhone(to);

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
}
