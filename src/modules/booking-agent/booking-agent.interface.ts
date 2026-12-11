import type { Prisma, WhatsAppMessageKind } from "@prisma/client";
import { ExtractedAiSearchParams } from "../ai-search/ai-search.interface";
import type { MetaInteractiveMessagePayload } from "../whatsapp/whatsapp.interface";
import type { INBOUND_MESSAGE_CONTEXT_SELECT } from "./booking-agent.const";

export interface MetaWebhookContact {
  wa_id?: string;
  profile?: {
    name?: string;
  };
}

export interface MetaWebhookInboundMessage {
  id?: string;
  from?: string;
  timestamp?: string;
  type?: string;
  text?: { body?: string };
  audio?: { id?: string; mime_type?: string; voice?: boolean };
  image?: { id?: string; mime_type?: string; caption?: string };
  document?: { id?: string; mime_type?: string; caption?: string; filename?: string };
  location?: {
    latitude?: number;
    longitude?: number;
    name?: string;
    address?: string;
  };
  button?: { payload?: string; text?: string };
  interactive?: {
    type?: string;
    button_reply?: { id?: string; title?: string };
    list_reply?: { id?: string; title?: string; description?: string };
  };
}

export interface MetaWebhookStatus {
  id?: string;
  status?: "sent" | "delivered" | "read" | "failed" | string;
  timestamp?: string;
  recipient_id?: string;
  errors?: Array<{
    code?: number;
    title?: string;
    message?: string;
    error_data?: { details?: string };
  }>;
}

export interface MetaWebhookPayload {
  object?: string;
  entry?: Array<{
    id?: string;
    changes?: Array<{
      field?: string;
      value?: {
        messaging_product?: string;
        metadata?: {
          display_phone_number?: string;
          phone_number_id?: string;
        };
        contacts?: MetaWebhookContact[];
        messages?: MetaWebhookInboundMessage[];
        statuses?: MetaWebhookStatus[];
      };
    }>;
  }>;
}

export interface NormalizedMetaInboundMessage {
  providerMessageId: string | null;
  dedupeKey: string;
  phoneE164: string;
  waId: string | null;
  profileName: string | null;
  kind: WhatsAppMessageKind;
  body?: string;
  mediaId?: string;
  mediaContentType?: string;
  interactive?: InteractiveReply;
  rawPayload: MetaWebhookInboundMessage;
}

export interface ExtractedMetaWebhookEvents {
  messages: NormalizedMetaInboundMessage[];
  statuses: MetaWebhookStatus[];
}

export interface ProcessWhatsAppInboundJobData {
  conversationId: string;
  messageId: string;
  dedupeKey: string;
}

export interface ProcessWhatsAppOutboxJobData {
  outboxId?: string;
  outboxIds?: string[];
}

export interface ProcessWhatsAppAccountLinkNotificationJobData {
  conversationId: string;
  userId: string;
  linkedAt: string;
}

export interface ProcessWhatsAppInactivityNudgeJobData {
  conversationId: string;
  messageId: string;
  scheduledAtMs: number;
}

export interface ProcessWhatsAppInactivityClearJobData {
  conversationId: string;
  nudgeScheduledAtMs: number;
}

export type WhatsAppAgentJobData =
  | ProcessWhatsAppInboundJobData
  | ProcessWhatsAppOutboxJobData
  | ProcessWhatsAppAccountLinkNotificationJobData
  | ProcessWhatsAppInactivityNudgeJobData
  | ProcessWhatsAppInactivityClearJobData;

export interface FreeFormOutboxInput {
  conversationId: string;
  dedupeKey: string;
  mode: "FREE_FORM";
  textBody: string;
  metaInteractive?: MetaInteractiveMessagePayload;
}

export interface TemplateOutboxInput {
  conversationId: string;
  dedupeKey: string;
  mode: "TEMPLATE";
  templateName: string;
  templateVariables?: Record<string, string | number>;
  textBody?: string;
}

export type CreateOutboxInput = FreeFormOutboxInput | TemplateOutboxInput;

export interface OutboxDispatchPayload {
  id: string;
  mode: string;
  textBody: string | null;
  templateName: string | null;
  templateVariables: unknown;
  payload: unknown;
}

export interface MarkOutboxSentInput {
  outboxId: string;
  conversationId: string;
  textBody: string | null;
  kind: WhatsAppMessageKind;
  providerMessageId: string;
  sentAt: Date;
}

export interface OrchestratorResult {
  enqueueOutbox: CreateOutboxInput[];
  markAsHandoff?: {
    reason: string;
  };
  resultingStage?: string;
}

export interface InteractiveReply {
  type: "button" | "list_reply";
  buttonId?: string;
  listRowId?: string;
  title?: string;
}

export interface InboundMessageContext {
  messageId: string;
  conversationId: string;
  customerId?: string | null;
  body?: string;
  kind: WhatsAppMessageKind;
  interactive?: InteractiveReply;
}

export type InboundMessageContextRecord = Prisma.WhatsAppMessageGetPayload<{
  select: typeof INBOUND_MESSAGE_CONTEXT_SELECT;
}>;

export interface VehicleSearchOption {
  id: string;
  searchId?: string;
  make: string;
  model: string;
  year?: number;
  name: string;
  color: string | null;
  vehicleType: string;
  serviceTier: string;
  imageUrl: string | null;
  imageUrls?: string[];
  rates: {
    day: number;
    night: number | null;
    fullDay: number | null;
    airportPickup: number | null;
  };
  estimatedTotalInclVat: number;
  estimatedSubtotal?: number;
  estimatedVatAmount?: number;
  estimateBasis?: string;
}

export type VehicleSearchAlternativeReason =
  | "SAME_MODEL_DIFFERENT_COLOR"
  | "SAME_COLOR_SIMILAR_CLASS"
  | "SIMILAR_CLASS"
  | "SIMILAR_PRICE_RANGE"
  | "CLOSEST_AVAILABLE";

export interface VehicleSearchAlternative extends VehicleSearchOption {
  reason: VehicleSearchAlternativeReason;
  score: number;
}

export type VehicleSearchPreconditionField =
  | "from"
  | "to"
  | "bookingType"
  | "pickupTime"
  | "pickupLocation"
  | "dropoffLocation"
  | "flightNumber";

export interface VehicleSearchPrecondition {
  missingField: VehicleSearchPreconditionField;
  prompt: string;
}

export interface VehicleSearchToolResult {
  interpretation: string;
  extracted: ExtractedAiSearchParams;
  exactMatches: VehicleSearchOption[];
  alternatives: VehicleSearchAlternative[];
  precondition: VehicleSearchPrecondition | null;
  shouldClarifyBookingType: boolean;
}
