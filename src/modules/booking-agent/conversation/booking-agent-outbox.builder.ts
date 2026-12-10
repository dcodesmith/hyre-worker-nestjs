import { formatInTimeZone } from "date-fns-tz";
import type { MetaInteractiveMessagePayload } from "../../whatsapp/whatsapp.interface";
import {
  BOOKING_AGENT_BUTTON_ID,
  BOOKING_AGENT_OUTBOUND_MODE,
  MAX_VEHICLE_CARDS,
  META_BODY_TEXT_MAX_CHARS,
  META_BUTTON_TITLE_MAX_CHARS,
  META_FOOTER_TEXT_MAX_CHARS,
} from "./conversation.const";
import type {
  AgentResponse,
  FreeFormOutboxInput,
  InteractivePayload,
  OutboxStateContext,
  PayNowCheckoutConfig,
} from "./conversation.interface";

function truncate(value: string, maxChars: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= maxChars) {
    return trimmed;
  }
  return `${trimmed.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function isValidHttpsImageUrl(url: string | null | undefined): url is string {
  if (!url) {
    return false;
  }
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function isTrustedPayNowUrl(paymentLink: string, checkoutHost: string): boolean {
  if (!checkoutHost) {
    return false;
  }

  try {
    const url = new URL(paymentLink);
    const hasPaymentId = /^\/v3\/hosted\/pay\/([A-Za-z0-9_-]+)$/.test(url.pathname);
    return (
      url.protocol === "https:" &&
      url.hostname === checkoutHost &&
      !url.port &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      hasPaymentId
    );
  } catch {
    return false;
  }
}

function formatReservationExpiry(holdExpiresAt: string): string | null {
  const expiry = new Date(holdExpiresAt);
  return Number.isNaN(expiry.getTime())
    ? null
    : formatInTimeZone(expiry, "Africa/Lagos", "do MMM yyyy 'at' h:mm aaa '(Lagos time)'");
}

function toMetaInteractivePayload(
  bodyText: string,
  interactive: InteractivePayload | undefined,
): MetaInteractiveMessagePayload | undefined {
  if (!interactive) {
    return undefined;
  }

  const safeBody = truncate(bodyText, META_BODY_TEXT_MAX_CHARS);

  if (interactive.type === "buttons" && interactive.buttons && interactive.buttons.length > 0) {
    return {
      type: "button",
      body: { text: safeBody },
      action: {
        buttons: interactive.buttons.slice(0, 3).map((button) => ({
          type: "reply",
          reply: {
            id: button.id,
            title: truncate(button.title.trim() || "Select", META_BUTTON_TITLE_MAX_CHARS),
          },
        })),
      },
    };
  }

  return undefined;
}

/**
 * Emits the intro text followed by one native Meta Interactive Reply Button card
 * per vehicle (image header when available + one-tap Select reply button).
 * Delivered strictly in order via WhatsAppSenderService.enqueueOutboundBatch.
 */
function buildVehicleCardOutboxItems(
  state: OutboxStateContext,
  response: AgentResponse,
): FreeFormOutboxInput[] | null {
  if (!response.vehicleCards || response.vehicleCards.length === 0) {
    return null;
  }

  const resolvedCards = response.vehicleCards
    .map((card) => {
      const vehicle = state.availableOptions.find((option) => option.id === card.vehicleId);
      return vehicle ? { card, vehicle } : null;
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
    .slice(0, MAX_VEHICLE_CARDS);

  if (resolvedCards.length === 0) {
    return null;
  }

  const introItem: FreeFormOutboxInput = {
    conversationId: state.conversationId,
    dedupeKey: `booking-agent:${state.inboundMessageId}:intro`,
    mode: BOOKING_AGENT_OUTBOUND_MODE.FREE_FORM,
    textBody: response.text,
  };

  const singleResult = resolvedCards.length === 1;
  const cardItems: FreeFormOutboxInput[] = resolvedCards.map(({ card, vehicle }, index) => {
    const buttons = [
      {
        type: "reply" as const,
        reply: {
          id: vehicle.id,
          title: truncate(card.buttonTitle?.trim() || "Select", META_BUTTON_TITLE_MAX_CHARS),
        },
      },
      ...(singleResult
        ? [
            {
              type: "reply" as const,
              reply: {
                id: BOOKING_AGENT_BUTTON_ID.SHOW_OTHERS,
                title: "Show Other Cars",
              },
            },
          ]
        : []),
    ];

    const cardInteractive: MetaInteractiveMessagePayload = {
      type: "button",
      ...(isValidHttpsImageUrl(card.imageUrl)
        ? {
            header: {
              type: "image" as const,
              image: { link: card.imageUrl },
            },
          }
        : {}),
      body: { text: truncate(card.caption, META_BODY_TEXT_MAX_CHARS) },
      action: { buttons },
    };

    return {
      conversationId: state.conversationId,
      dedupeKey: `booking-agent:${state.inboundMessageId}:vehicle:${index}`,
      mode: BOOKING_AGENT_OUTBOUND_MODE.FREE_FORM,
      textBody: card.caption,
      metaInteractive: cardInteractive,
    };
  });

  return [introItem, ...cardItems];
}

export function buildOutboxItems(
  state: OutboxStateContext,
  response: AgentResponse,
  payNow: PayNowCheckoutConfig = { checkoutHost: "" },
): FreeFormOutboxInput[] {
  const vehicleItems = buildVehicleCardOutboxItems(state, response);
  if (vehicleItems) {
    return vehicleItems;
  }

  if (state.stage === "awaiting_payment" && state.paymentLink) {
    if (isTrustedPayNowUrl(state.paymentLink, payNow.checkoutHost)) {
      const expiry = state.holdExpiresAt ? formatReservationExpiry(state.holdExpiresAt) : null;
      const footerText = expiry
        ? `Reserved until ${expiry}`
        : "Reply CANCEL to cancel or AGENT for help";
      const ctaPayload: MetaInteractiveMessagePayload = {
        type: "cta_url",
        body: { text: truncate(response.text, META_BODY_TEXT_MAX_CHARS) },
        footer: { text: truncate(footerText, META_FOOTER_TEXT_MAX_CHARS) },
        action: {
          name: "cta_url",
          parameters: {
            display_text: "Pay Now",
            url: state.paymentLink,
          },
        },
      };

      return [
        {
          conversationId: state.conversationId,
          dedupeKey: `booking-agent:${state.inboundMessageId}:payment-link`,
          mode: BOOKING_AGENT_OUTBOUND_MODE.FREE_FORM,
          textBody: response.text,
          metaInteractive: ctaPayload,
        },
      ];
    }

    const textBody = response.text.includes(state.paymentLink)
      ? response.text
      : `${response.text}\n\n${state.paymentLink}`;

    return [
      {
        conversationId: state.conversationId,
        dedupeKey: `booking-agent:${state.inboundMessageId}:payment-link`,
        mode: BOOKING_AGENT_OUTBOUND_MODE.FREE_FORM,
        textBody,
        metaInteractive: toMetaInteractivePayload(textBody, response.interactive),
      },
    ];
  }

  const metaInteractive = toMetaInteractivePayload(response.text, response.interactive);

  return [
    {
      conversationId: state.conversationId,
      dedupeKey: `booking-agent:${state.inboundMessageId}`,
      mode: BOOKING_AGENT_OUTBOUND_MODE.FREE_FORM,
      textBody: response.text,
      ...(metaInteractive ? { metaInteractive } : {}),
    },
  ];
}
