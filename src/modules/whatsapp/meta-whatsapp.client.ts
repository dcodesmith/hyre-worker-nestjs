import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import axios, { type AxiosInstance } from "axios";
import { PinoLogger } from "nestjs-pino";
import type { EnvConfig } from "../../config/env.config";
import { maskPhone } from "../../shared/helper";
import { HttpClientService } from "../http-client/http-client.service";
import {
  DEFAULT_META_API_VERSION,
  META_API_VERSION_REGEX,
  META_GRAPH_API_BASE_URL,
  META_PHONE_NUMBER_ID_REGEX,
  META_REQUEST_TIMEOUT_MS,
  META_TEMPLATE_PARAMETER_MAX_CHARS,
  RETRYABLE_META_ERROR_CODES,
} from "./whatsapp.const";
import { MetaWhatsAppApiError, MetaWhatsAppNotConfiguredError } from "./whatsapp.error";
import type {
  MetaGraphErrorPayload,
  MetaMessagesResponsePayload,
  MetaWhatsAppSendResult,
  SendMetaTemplateInput,
} from "./whatsapp.interface";

export function normalizeMetaRecipientPhone(rawPhone: string): string {
  const digits = rawPhone.replaceAll(/\D/g, "");
  if (digits.length < 7 || digits.length > 15) {
    throw new MetaWhatsAppApiError("Invalid WhatsApp recipient phone number", {
      status: 400,
      retryable: false,
    });
  }
  return digits;
}

/**
 * Meta rejects template text parameters that are empty, contain newlines/tabs,
 * include more than four consecutive spaces (errors #131009 / #132018), or push
 * the rendered template body over 1,024 characters (error #132005).
 */
export function sanitizeMetaTemplateParameter(value: string | number | null | undefined): string {
  const cleaned = String(value ?? "")
    .replaceAll(/[\r\n\t]+/g, " ")
    .replaceAll(/ {5,}/g, "    ")
    .trim();
  if (cleaned.length === 0) {
    return "N/A";
  }
  if (cleaned.length <= META_TEMPLATE_PARAMETER_MAX_CHARS) {
    return cleaned;
  }
  const truncated = cleaned.slice(0, META_TEMPLATE_PARAMETER_MAX_CHARS - 3).trimEnd();
  return truncated.length > 0 ? `${truncated}...` : "N/A";
}

function isRetryableMetaError(status: number, code?: number): boolean {
  if (status === 408 || status === 429 || status >= 500) {
    return true;
  }
  return code !== undefined && RETRYABLE_META_ERROR_CODES.has(code);
}

@Injectable()
export class MetaWhatsAppClient {
  private readonly phoneNumberId?: string;
  private readonly httpClient?: AxiosInstance;

  constructor(
    configService: ConfigService<EnvConfig>,
    httpClientService: HttpClientService,
    private readonly logger: PinoLogger,
  ) {
    this.logger.setContext(MetaWhatsAppClient.name);

    const token = configService.get("META_WHATSAPP_ACCESS_TOKEN", { infer: true })?.trim();
    const phoneNumberId = configService
      .get("META_WHATSAPP_PHONE_NUMBER_ID", { infer: true })
      ?.trim();
    const apiVersion =
      configService.get("META_WHATSAPP_API_VERSION", { infer: true })?.trim() ||
      DEFAULT_META_API_VERSION;

    if (apiVersion && !META_API_VERSION_REGEX.test(apiVersion)) {
      throw new MetaWhatsAppNotConfiguredError(`Invalid META_WHATSAPP_API_VERSION: ${apiVersion}`);
    }
    if (phoneNumberId && !META_PHONE_NUMBER_ID_REGEX.test(phoneNumberId)) {
      throw new MetaWhatsAppNotConfiguredError("Invalid META_WHATSAPP_PHONE_NUMBER_ID format");
    }

    if (token && phoneNumberId) {
      this.phoneNumberId = phoneNumberId;
      this.httpClient = httpClientService.createClient({
        baseURL: `${META_GRAPH_API_BASE_URL}/${apiVersion}`,
        timeout: META_REQUEST_TIMEOUT_MS,
        headers: {
          Authorization: `Bearer ${token}`,
        },
        serviceName: "MetaWhatsApp",
      });
    }
  }

  isConfigured(): boolean {
    return Boolean(this.httpClient && this.phoneNumberId);
  }

  async sendTemplate(input: SendMetaTemplateInput): Promise<MetaWhatsAppSendResult> {
    const recipient = normalizeMetaRecipientPhone(input.to);
    const parameters = (input.bodyParameters ?? []).map((value) => ({
      type: "text" as const,
      text: sanitizeMetaTemplateParameter(value),
    }));

    return this.postMessage(
      {
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: recipient,
        type: "template",
        template: {
          name: input.templateName,
          language: { code: input.languageCode },
          ...(parameters.length > 0 ? { components: [{ type: "body", parameters }] } : {}),
        },
      },
      { recipient: maskPhone(recipient), templateName: input.templateName },
    );
  }

  private async postMessage(
    payload: Record<string, unknown>,
    logContext: Record<string, unknown>,
  ): Promise<MetaWhatsAppSendResult> {
    if (!this.httpClient || !this.phoneNumberId) {
      throw new MetaWhatsAppNotConfiguredError();
    }

    try {
      const response = await this.httpClient.post<MetaMessagesResponsePayload>(
        `/${this.phoneNumberId}/messages`,
        payload,
      );

      const messageId = response.data?.messages?.[0]?.id;
      if (!messageId) {
        throw new MetaWhatsAppApiError(
          "Meta WhatsApp Cloud API returned success without a message ID",
          { status: response.status, retryable: true },
        );
      }

      return { messageId };
    } catch (error) {
      if (error instanceof MetaWhatsAppApiError) {
        throw error;
      }
      throw this.toMetaApiError(error, logContext);
    }
  }

  private toMetaApiError(
    error: unknown,
    logContext: Record<string, unknown>,
  ): MetaWhatsAppApiError {
    if (axios.isAxiosError<MetaGraphErrorPayload>(error) && error.response) {
      const { status, data } = error.response;
      const metaError = data?.error;
      const code = metaError?.code;
      const subcode = metaError?.error_subcode;
      const fbtraceId = metaError?.fbtrace_id;
      const details = metaError?.error_data?.details;
      const baseMessage = metaError?.message ?? `HTTP ${status}`;
      const message = details
        ? `Meta WhatsApp API error (${status}): ${baseMessage} — ${details}`
        : `Meta WhatsApp API error (${status}): ${baseMessage}`;
      const retryable = isRetryableMetaError(status, code);

      this.logger.error(
        { ...logContext, status, metaCode: code, metaSubcode: subcode, fbtraceId, retryable },
        message,
      );

      return new MetaWhatsAppApiError(message, {
        status,
        code,
        subcode,
        fbtraceId,
        retryable,
        cause: error,
      });
    }

    const reason = error instanceof Error ? error.message : String(error);
    this.logger.warn(
      { ...logContext, reason },
      "Meta WhatsApp Cloud API request failed before receiving a response",
    );
    return new MetaWhatsAppApiError(`Meta WhatsApp request failed: ${reason}`, {
      retryable: true,
      cause: error,
    });
  }
}
