import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { PinoLogger } from "nestjs-pino";
import type { EnvConfig } from "../../config/env.config";
import { maskPhone } from "../../shared/helper";
import { MetaWhatsAppClient } from "../whatsapp/meta-whatsapp.client";
import { DEFAULT_META_TEMPLATE_LANGUAGE } from "../whatsapp/whatsapp.const";
import { MetaWhatsAppApiError } from "../whatsapp/whatsapp.error";
import type { MetaWhatsAppSendResult } from "../whatsapp/whatsapp.interface";
import {
  META_WHATSAPP_TEMPLATE_NAMES,
  META_WHATSAPP_TEMPLATE_PARAM_COUNTS,
} from "./whatsapp.const";
import type { SendWhatsAppMessageInput } from "./whatsapp.interface";

export { META_WHATSAPP_TEMPLATE_NAMES } from "./whatsapp.const";
export { Template } from "./whatsapp.interface";

export function toOrderedBodyParameters(
  variables: Record<string, string | number>,
  expectedCount: number,
  templateName: string,
): Array<string | number> {
  const ordered: Array<string | number> = [];

  for (let index = 1; index <= expectedCount; index += 1) {
    const key = String(index);
    if (!Object.hasOwn(variables, key)) {
      throw new MetaWhatsAppApiError(
        `WhatsApp template "${templateName}" is missing body parameter {{${index}}} (expected ${expectedCount} contiguous parameters)`,
        { status: 400, retryable: false },
      );
    }
    ordered.push(variables[key]);
  }

  const extraKeys = Object.keys(variables).filter((key) => {
    const index = Number(key);
    return !Number.isInteger(index) || index < 1 || index > expectedCount;
  });
  if (extraKeys.length > 0) {
    throw new MetaWhatsAppApiError(
      `WhatsApp template "${templateName}" received unexpected body parameter key(s): ${extraKeys.join(", ")}`,
      { status: 400, retryable: false },
    );
  }

  return ordered;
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
  }: SendWhatsAppMessageInput): Promise<MetaWhatsAppSendResult> {
    const templateName = META_WHATSAPP_TEMPLATE_NAMES[templateKey];
    const maskedRecipient = maskPhone(to);

    if (!templateName) {
      this.logger.error({ templateKey }, "Could not find Meta template name for template key");
      throw new Error(`WhatsApp template is not configured: ${templateKey}`);
    }

    const expectedParamCount = META_WHATSAPP_TEMPLATE_PARAM_COUNTS[templateKey];
    const bodyParameters = toOrderedBodyParameters(variables, expectedParamCount, templateName);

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
      bodyParameters,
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
