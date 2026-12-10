import { createHash } from "node:crypto";
import { WhatsAppMessageKind } from "@prisma/client";
import type {
  ExtractedMetaWebhookEvents,
  InteractiveReply,
  MetaWebhookContact,
  MetaWebhookInboundMessage,
  MetaWebhookPayload,
  MetaWebhookStatus,
  NormalizedMetaInboundMessage,
} from "../booking-agent.interface";

export function normalizeMetaWhatsAppPhone(phone: string | undefined): string | null {
  if (!phone) {
    return null;
  }

  const digits = phone.replaceAll(/\D/g, "");
  // E.164 allows 8–15 digits after leading plus for international mobile numbers.
  if (!/^\d{8,15}$/.test(digits)) {
    return null;
  }

  return `+${digits}`;
}

export function buildMetaInboundDedupeKey(message: MetaWebhookInboundMessage): string {
  if (message.id) {
    return `meta:inbound:id:${message.id}`;
  }

  const digest = createHash("sha256").update(JSON.stringify(message)).digest("hex");
  return `meta:inbound:hash:${digest}`;
}

export function parseInteractiveReply(rawPayload: unknown): InteractiveReply | null {
  if (!rawPayload || typeof rawPayload !== "object") {
    return null;
  }

  const message = rawPayload as MetaWebhookInboundMessage;

  if (message.interactive?.button_reply) {
    const { id, title } = message.interactive.button_reply;
    if (id || title) {
      return {
        type: "button",
        buttonId: typeof id === "string" ? id : "",
        title: typeof title === "string" ? title : undefined,
      };
    }
  }

  if (message.interactive?.list_reply) {
    const { id, title } = message.interactive.list_reply;
    if (id || title) {
      return {
        type: "list_reply",
        listRowId: typeof id === "string" ? id : undefined,
        title: typeof title === "string" ? title : undefined,
      };
    }
  }

  if (message.button && (message.button.payload || message.button.text)) {
    return {
      type: "button",
      buttonId: typeof message.button.payload === "string" ? message.button.payload : "",
      title: typeof message.button.text === "string" ? message.button.text : undefined,
    };
  }

  return null;
}

function formatLocationBody(location: MetaWebhookInboundMessage["location"]): string | undefined {
  if (!location) {
    return undefined;
  }

  const named = [location.name?.trim(), location.address?.trim()].filter(Boolean).join(", ");
  if (named) {
    return named;
  }

  if (typeof location.latitude === "number" && typeof location.longitude === "number") {
    return `${location.latitude}, ${location.longitude}`;
  }

  return undefined;
}

function normalizeInboundMessage(
  message: MetaWebhookInboundMessage,
  contactNamesByWaId: Map<string, string>,
): NormalizedMetaInboundMessage | null {
  const phoneE164 = normalizeMetaWhatsAppPhone(message.from);
  if (!phoneE164) {
    return null;
  }

  const waId = message.from?.replaceAll(/\D/g, "") || null;
  const profileName = (waId ? contactNamesByWaId.get(waId) : undefined) ?? null;
  const interactive = parseInteractiveReply(message) ?? undefined;
  const type = message.type?.toLowerCase();

  let kind: WhatsAppMessageKind = WhatsAppMessageKind.UNKNOWN;
  let body: string | undefined;
  let mediaId: string | undefined;
  let mediaContentType: string | undefined;

  if (type === "text") {
    kind = WhatsAppMessageKind.TEXT;
    body = message.text?.body;
  } else if (type === "interactive" || type === "button") {
    kind = WhatsAppMessageKind.TEXT;
    body = interactive?.title ?? interactive?.buttonId ?? interactive?.listRowId;
  } else if (type === "audio") {
    kind = WhatsAppMessageKind.AUDIO;
    mediaId = message.audio?.id;
    mediaContentType = message.audio?.mime_type ?? "audio/ogg";
  } else if (type === "image") {
    kind = WhatsAppMessageKind.IMAGE;
    body = message.image?.caption;
    mediaId = message.image?.id;
    mediaContentType = message.image?.mime_type;
  } else if (type === "document") {
    kind = WhatsAppMessageKind.DOCUMENT;
    body = message.document?.caption;
    mediaId = message.document?.id;
    mediaContentType = message.document?.mime_type;
  } else if (type === "location") {
    kind = WhatsAppMessageKind.LOCATION;
    body = formatLocationBody(message.location);
  }

  return {
    providerMessageId: message.id ?? null,
    dedupeKey: buildMetaInboundDedupeKey(message),
    phoneE164,
    waId,
    profileName,
    kind,
    body,
    mediaId,
    mediaContentType,
    interactive,
    rawPayload: message,
  };
}

function buildContactNamesMap(contacts: MetaWebhookContact[] | undefined): Map<string, string> {
  const contactNamesByWaId = new Map<string, string>();
  for (const contact of contacts ?? []) {
    const waId = contact.wa_id?.replaceAll(/\D/g, "");
    const name = contact.profile?.name?.trim();
    if (waId && name) {
      contactNamesByWaId.set(waId, name);
    }
  }
  return contactNamesByWaId;
}

function collectChangeEvents(
  change: NonNullable<NonNullable<MetaWebhookPayload["entry"]>[number]["changes"]>[number],
  expectedPhoneNumberId: string | undefined,
  messages: NormalizedMetaInboundMessage[],
  statuses: MetaWebhookStatus[],
): void {
  if (change.field && change.field !== "messages") {
    return;
  }

  const value = change.value;
  if (!value) {
    return;
  }

  const webhookPhoneNumberId = value.metadata?.phone_number_id?.trim();
  if (
    expectedPhoneNumberId &&
    webhookPhoneNumberId &&
    webhookPhoneNumberId !== expectedPhoneNumberId
  ) {
    return;
  }

  const contactNamesByWaId = buildContactNamesMap(value.contacts);
  for (const message of value.messages ?? []) {
    const normalized = normalizeInboundMessage(message, contactNamesByWaId);
    if (normalized) {
      messages.push(normalized);
    }
  }

  for (const status of value.statuses ?? []) {
    if (status.id && status.status) {
      statuses.push(status);
    }
  }
}

export function extractMetaWebhookEvents(
  payload: MetaWebhookPayload,
  expectedPhoneNumberId?: string,
): ExtractedMetaWebhookEvents {
  const messages: NormalizedMetaInboundMessage[] = [];
  const statuses: MetaWebhookStatus[] = [];

  for (const entry of payload.entry ?? []) {
    for (const change of entry.changes ?? []) {
      collectChangeEvents(change, expectedPhoneNumberId, messages, statuses);
    }
  }

  return { messages, statuses };
}
