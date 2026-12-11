export interface MetaWhatsAppSendResult {
  messageId: string;
}

export interface SendMetaTemplateInput {
  to: string;
  templateName: string;
  languageCode: string;
  bodyParameters?: ReadonlyArray<string | number>;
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
