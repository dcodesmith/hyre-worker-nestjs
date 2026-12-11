import type { MetaWhatsAppApiErrorOptions } from "./whatsapp.interface";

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

  constructor(message: string, options: MetaWhatsAppApiErrorOptions) {
    super(message, options.cause ? { cause: options.cause } : undefined);
    this.name = "MetaWhatsAppApiError";
    this.status = options.status;
    this.code = options.code;
    this.subcode = options.subcode;
    this.fbtraceId = options.fbtraceId;
    this.retryable = options.retryable;
  }
}
