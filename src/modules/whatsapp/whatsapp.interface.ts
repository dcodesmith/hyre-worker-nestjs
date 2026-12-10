import type { Request } from "express";

export interface MetaWhatsAppSendResult {
  messageId: string;
}

export interface SendMetaTemplateInput {
  to: string;
  templateName: string;
  languageCode: string;
  bodyParameters?: ReadonlyArray<string | number>;
}

export interface SendMetaTextInput {
  to: string;
  body: string;
}

export type MetaInteractiveButtonPayload = {
  type: "button";
  header?: {
    type: "image";
    image: { link: string };
  };
  body: { text: string };
  footer?: { text: string };
  action: {
    buttons: Array<{
      type: "reply";
      reply: {
        id: string;
        title: string;
      };
    }>;
  };
};

export type MetaInteractiveCtaUrlPayload = {
  type: "cta_url";
  body: { text: string };
  footer?: { text: string };
  action: {
    name: "cta_url";
    parameters: {
      display_text: string;
      url: string;
    };
  };
};

export type MetaInteractiveMessagePayload =
  | MetaInteractiveButtonPayload
  | MetaInteractiveCtaUrlPayload;

export interface SendMetaInteractiveInput {
  to: string;
  interactive: MetaInteractiveMessagePayload;
}

export interface DownloadMetaMediaInput {
  mediaId: string;
  maxBytes: number;
}

export interface DownloadMetaMediaResult {
  bytes: Uint8Array;
  mimeType: string | null;
}

export interface MetaWhatsAppApiErrorOptions {
  status?: number;
  code?: number;
  subcode?: number;
  fbtraceId?: string;
  retryable: boolean;
  cause?: unknown;
}

export interface MetaGraphErrorPayload {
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

export interface MetaMessagesResponsePayload {
  messages?: Array<{
    id?: string;
  }>;
}

export interface MetaMediaLookupPayload {
  url?: string;
  mime_type?: string;
  file_size?: number;
}

export type MetaWebhookRawBodyRequest = Request & { rawBody?: Buffer };
