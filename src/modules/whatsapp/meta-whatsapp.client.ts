import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { PinoLogger } from "nestjs-pino";
import type { EnvConfig } from "../../config/env.config";

const META_GRAPH_API_BASE_URL = "https://graph.facebook.com";
const DEFAULT_META_API_VERSION = "v22.0";
const REQUEST_TIMEOUT_MS = 15_000;
const META_API_VERSION_REGEX = /^v\d+\.\d+$/;
const META_PHONE_NUMBER_ID_REGEX = /^\d{5,32}$/;

// Transient Meta Graph / WhatsApp Cloud API error codes that are safe to retry.
const RETRYABLE_META_ERROR_CODES = new Set<number>([
  1, // API Unknown temporary error
  2, // API Service temporary error
  4, // Application request limit reached
  17, // User request limit reached
  130429, // Throughput limit reached
  131016, // Service temporarily unavailable
  131048, // Spam rate limit hit
  131056, // Pair rate limit hit
]);

export interface MetaWhatsAppSendResult {
  messageId: string;
}

export interface SendMetaTemplateInput {
  to: string;
  templateName: string;
  languageCode: string;
  bodyParameters?: ReadonlyArray<string | number>;
}

interface MetaGraphErrorPayload {
  error?: {
    message?: string;
    type?: string;
    code?: number;
    error_subcode?: number;
    fbtrace_id?: string;
    error_data?: {
      details?: string;
    };
  };
}

interface MetaMessagesResponsePayload {
  messages?: Array<{
    id?: string;
  }>;
}

export class MetaWhatsAppNotConfiguredError extends Error {
  readonly retryable = false;

  constructor(message = "Meta WhatsApp Cloud API is not configured") {
    super(message);
    this.name = "MetaWhatsAppNotConfiguredError";
  }
}

export class MetaWhatsAppApiError extends Error {
  readonly status?: number;
  readonly code?: number;
  readonly subcode?: number;
  readonly fbtraceId?: string;
  readonly retryable: boolean;

  constructor(
    message: string,
    options: {
      status?: number;
      code?: number;
      subcode?: number;
      fbtraceId?: string;
      retryable: boolean;
      cause?: unknown;
    },
  ) {
    super(message, options.cause ? { cause: options.cause } : undefined);
    this.name = "MetaWhatsAppApiError";
    this.status = options.status;
    this.code = options.code;
    this.subcode = options.subcode;
    this.fbtraceId = options.fbtraceId;
    this.retryable = options.retryable;
  }
}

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
 * or include more than four consecutive spaces (errors #131009 / #132018).
 */
export function sanitizeMetaTemplateParameter(value: string | number | null | undefined): string {
  const cleaned = String(value ?? "")
    .replaceAll(/[\r\n\t]+/g, " ")
    .replaceAll(/ {5,}/g, "    ")
    .trim();
  return cleaned.length > 0 ? cleaned : "N/A";
}

function isRetryableMetaError(status: number, code?: number): boolean {
  if (status === 408 || status === 429 || status >= 500) {
    return true;
  }
  return code !== undefined && RETRYABLE_META_ERROR_CODES.has(code);
}

function maskPhone(digits: string): string {
  if (digits.length <= 4) {
    return "****";
  }
  return `${"*".repeat(digits.length - 4)}${digits.slice(-4)}`;
}

@Injectable()
export class MetaWhatsAppClient {
  private readonly accessToken?: string;
  private readonly phoneNumberId?: string;
  private readonly apiVersion: string;

  constructor(
    configService: ConfigService<EnvConfig>,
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

    this.accessToken = token || undefined;
    this.phoneNumberId = phoneNumberId || undefined;
    this.apiVersion = apiVersion;
  }

  isConfigured(): boolean {
    return Boolean(this.accessToken && this.phoneNumberId);
  }

  async sendTemplate(input: SendMetaTemplateInput): Promise<MetaWhatsAppSendResult> {
    const recipient = normalizeMetaRecipientPhone(input.to);
    const parameters = (input.bodyParameters ?? []).map((value) => ({
      type: "text" as const,
      text: sanitizeMetaTemplateParameter(value),
    }));

    const payload: Record<string, unknown> = {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: recipient,
      type: "template",
      template: {
        name: input.templateName,
        language: { code: input.languageCode },
        ...(parameters.length > 0
          ? {
              components: [
                {
                  type: "body",
                  parameters,
                },
              ],
            }
          : {}),
      },
    };

    const result = await this.postMessage(payload, {
      recipient: maskPhone(recipient),
      templateName: input.templateName,
    });

    return result;
  }

  private async postMessage(
    payload: Record<string, unknown>,
    logContext: Record<string, unknown>,
  ): Promise<MetaWhatsAppSendResult> {
    if (!this.accessToken || !this.phoneNumberId) {
      throw new MetaWhatsAppNotConfiguredError();
    }

    const url = `${META_GRAPH_API_BASE_URL}/${this.apiVersion}/${this.phoneNumberId}/messages`;

    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.logger.warn(
        { ...logContext, reason },
        "Meta WhatsApp Cloud API request failed before receiving a response",
      );
      throw new MetaWhatsAppApiError(`Meta WhatsApp request failed: ${reason}`, {
        retryable: true,
        cause: error,
      });
    }

    const rawText = await response.text();
    let parsed: unknown = null;
    if (rawText.length > 0) {
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = null;
      }
    }

    if (!response.ok) {
      const metaError = (parsed as MetaGraphErrorPayload | null)?.error;
      const code = metaError?.code;
      const subcode = metaError?.error_subcode;
      const fbtraceId = metaError?.fbtrace_id;
      const details = metaError?.error_data?.details;
      const baseMessage = metaError?.message ?? `HTTP ${response.status}`;
      const message = details
        ? `Meta WhatsApp API error (${response.status}): ${baseMessage} — ${details}`
        : `Meta WhatsApp API error (${response.status}): ${baseMessage}`;
      const retryable = isRetryableMetaError(response.status, code);

      this.logger.error(
        {
          ...logContext,
          status: response.status,
          metaCode: code,
          metaSubcode: subcode,
          fbtraceId,
          retryable,
        },
        message,
      );

      throw new MetaWhatsAppApiError(message, {
        status: response.status,
        code,
        subcode,
        fbtraceId,
        retryable,
      });
    }

    const messageId = (parsed as MetaMessagesResponsePayload | null)?.messages?.[0]?.id;
    if (!messageId) {
      throw new MetaWhatsAppApiError(
        "Meta WhatsApp Cloud API returned success without a message ID",
        {
          status: response.status,
          retryable: true,
        },
      );
    }

    return { messageId };
  }
}
