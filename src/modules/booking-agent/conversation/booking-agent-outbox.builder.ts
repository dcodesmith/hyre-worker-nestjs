import { formatInTimeZone } from "date-fns-tz";
import type {
  MetaInteractiveCarouselButton,
  MetaInteractiveCarouselCard,
  MetaInteractiveCarouselPayload,
  MetaInteractiveListPayload,
  MetaInteractiveListRow,
  MetaInteractiveListSection,
  MetaInteractiveMessagePayload,
} from "../../whatsapp/whatsapp.interface";
import {
  BOOKING_AGENT_BUTTON_ID,
  BOOKING_AGENT_OUTBOUND_MODE,
  MAX_VEHICLE_CARDS,
  MAX_VEHICLE_GALLERY_PHOTOS,
  META_BODY_TEXT_MAX_CHARS,
  META_BUTTON_TITLE_MAX_CHARS,
  META_CAROUSEL_CARD_BODY_MAX_CHARS,
  META_CAROUSEL_MAX_CARDS,
  META_CAROUSEL_MIN_CARDS,
  META_FOOTER_TEXT_MAX_CHARS,
  META_LIST_BUTTON_MAX_CHARS,
  META_LIST_MAX_ROWS,
  META_LIST_ROW_DESCRIPTION_MAX_CHARS,
  META_LIST_ROW_TITLE_MAX_CHARS,
  META_LIST_SECTION_TITLE_MAX_CHARS,
  VEHICLE_PHOTOS_BUTTON_PREFIX,
  VEHICLE_SELECT_BUTTON_PREFIX,
} from "./conversation.const";
import type {
  AgentResponse,
  FreeFormOutboxInput,
  InteractivePayload,
  OutboxStateContext,
  PayNowCheckoutConfig,
  VehicleCard,
  VehicleSearchOption,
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

function toMetaButtonsPayload(
  safeBody: string,
  buttons: Extract<InteractivePayload, { type: "buttons" }>["buttons"],
): MetaInteractiveMessagePayload | undefined {
  const seenIds = new Set<string>();
  const seenTitles = new Set<string>();
  const uniqueButtons = buttons.reduce<
    Array<{ type: "reply"; reply: { id: string; title: string } }>
  >((acc, button) => {
    if (acc.length >= 3) {
      return acc;
    }
    const id = button.id.trim();
    const title = truncate(button.title.trim() || "Select", META_BUTTON_TITLE_MAX_CHARS);
    const normalizedTitle = title.toLowerCase();
    if (!id || seenIds.has(id) || seenTitles.has(normalizedTitle)) {
      return acc;
    }
    seenIds.add(id);
    seenTitles.add(normalizedTitle);
    acc.push({ type: "reply", reply: { id, title } });
    return acc;
  }, []);

  if (uniqueButtons.length === 0) {
    return undefined;
  }

  return {
    type: "button",
    body: { text: safeBody },
    action: { buttons: uniqueButtons },
  };
}

function toMetaListPayload(
  safeBody: string,
  interactive: Extract<InteractivePayload, { type: "list" }>,
): MetaInteractiveListPayload | undefined {
  const seenRowIds = new Set<string>();
  let remainingRows = META_LIST_MAX_ROWS;
  const sections: MetaInteractiveListSection[] = [];

  for (const section of interactive.sections) {
    if (remainingRows <= 0) {
      break;
    }

    const rows: MetaInteractiveListRow[] = [];
    for (const row of section.rows) {
      if (remainingRows <= 0) {
        break;
      }
      const id = row.id.trim();
      if (!id || seenRowIds.has(id)) {
        continue;
      }
      seenRowIds.add(id);
      remainingRows -= 1;

      const description = row.description?.trim();
      rows.push({
        id,
        title: truncate(row.title.trim() || "Option", META_LIST_ROW_TITLE_MAX_CHARS),
        ...(description
          ? { description: truncate(description, META_LIST_ROW_DESCRIPTION_MAX_CHARS) }
          : {}),
      });
    }

    if (rows.length > 0) {
      const sectionTitle = section.title?.trim();
      sections.push({
        ...(sectionTitle
          ? { title: truncate(sectionTitle, META_LIST_SECTION_TITLE_MAX_CHARS) }
          : {}),
        rows,
      });
    }
  }

  if (sections.length === 0) {
    return undefined;
  }

  const footerText = interactive.footerText?.trim();
  return {
    type: "list",
    body: { text: safeBody },
    ...(footerText ? { footer: { text: truncate(footerText, META_FOOTER_TEXT_MAX_CHARS) } } : {}),
    action: {
      button: truncate(interactive.buttonText.trim() || "Choose", META_LIST_BUTTON_MAX_CHARS),
      sections,
    },
  };
}

function toMetaInteractivePayload(
  bodyText: string,
  interactive: InteractivePayload | undefined,
): MetaInteractiveMessagePayload | undefined {
  if (!interactive) {
    return undefined;
  }

  const safeBody = truncate(bodyText, META_BODY_TEXT_MAX_CHARS);
  if (!safeBody) {
    return undefined;
  }

  if (interactive.type === "buttons") {
    return toMetaButtonsPayload(safeBody, interactive.buttons);
  }

  if (interactive.type === "list") {
    return toMetaListPayload(safeBody, interactive);
  }

  return undefined;
}

function getValidVehicleImageUrls(card: VehicleCard, vehicle: VehicleSearchOption): string[] {
  const candidates = [
    ...(card.imageUrls ?? []),
    ...(vehicle.imageUrls ?? []),
    card.imageUrl,
    vehicle.imageUrl,
  ];
  return Array.from(
    new Set(candidates.filter((url): url is string => isValidHttpsImageUrl(url))),
  ).slice(0, MAX_VEHICLE_GALLERY_PHOTOS);
}

function buildPhotoGalleryOutboxItems(
  state: OutboxStateContext,
  response: AgentResponse,
): FreeFormOutboxInput[] | null {
  const gallery = response.photoGallery;
  if (!gallery) {
    return null;
  }

  const validUrls = Array.from(
    new Set(gallery.imageUrls.filter((url): url is string => isValidHttpsImageUrl(url))),
  ).slice(0, Math.min(MAX_VEHICLE_GALLERY_PHOTOS, META_CAROUSEL_MAX_CARDS));

  if (validUrls.length < META_CAROUSEL_MIN_CARDS) {
    return null;
  }

  const cards: MetaInteractiveCarouselCard[] = validUrls.map((url, index) => ({
    card_index: index,
    header: {
      type: "image",
      image: { link: url },
    },
    body: {
      text: truncate(
        `*${gallery.vehicleName}* · Photo ${index + 1} of ${validUrls.length}\n💰 *${gallery.priceLabel}*`,
        META_CAROUSEL_CARD_BODY_MAX_CHARS,
      ),
    },
    action: {
      buttons: [
        {
          type: "quick_reply",
          quick_reply: {
            id: `${VEHICLE_SELECT_BUTTON_PREFIX}${gallery.vehicleId}#${index}`,
            title: "✓ Select",
          },
        },
      ],
    },
  }));

  const carouselPayload: MetaInteractiveCarouselPayload = {
    type: "carousel",
    body: {
      text: truncate(response.text, META_BODY_TEXT_MAX_CHARS) || "Swipe to browse vehicle photos:",
    },
    action: { cards },
  };

  return [
    {
      conversationId: state.conversationId,
      dedupeKey: `booking-agent:${state.inboundMessageId}:gallery`,
      mode: BOOKING_AGENT_OUTBOUND_MODE.FREE_FORM,
      textBody: response.text,
      metaInteractive: carouselPayload,
    },
  ];
}

/**
 * Emits a single swipeable Meta Interactive Media Card Carousel when 2+ matching
 * vehicles all have valid HTTPS images, or falls back to intro + individual
 * interactive reply-button cards (for 1 vehicle or missing images).
 */
function buildVehicleCardOutboxItems(
  state: OutboxStateContext,
  response: AgentResponse,
): FreeFormOutboxInput[] | null {
  if (!response.vehicleCards || response.vehicleCards.length === 0) {
    return null;
  }

  const seenVehicleIds = new Set<string>();
  const resolvedCards = response.vehicleCards
    .map((card) => {
      const vehicle = state.availableOptions.find((option) => option.id === card.vehicleId);
      if (!vehicle || seenVehicleIds.has(vehicle.id)) {
        return null;
      }
      seenVehicleIds.add(vehicle.id);
      const validImageUrls = getValidVehicleImageUrls(card, vehicle);
      const heroImageUrl = isValidHttpsImageUrl(card.imageUrl)
        ? card.imageUrl
        : (validImageUrls[0] ?? null);
      return { card, vehicle, heroImageUrl, validImageUrls };
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
    .slice(0, Math.min(MAX_VEHICLE_CARDS, META_CAROUSEL_MAX_CARDS));

  if (resolvedCards.length === 0) {
    return null;
  }

  const canUseCarousel =
    resolvedCards.length >= META_CAROUSEL_MIN_CARDS &&
    resolvedCards.every((entry) => isValidHttpsImageUrl(entry.heroImageUrl));

  if (canUseCarousel) {
    const includeMorePhotos = resolvedCards.some(
      (entry) => entry.validImageUrls.length >= META_CAROUSEL_MIN_CARDS,
    );

    const cards: MetaInteractiveCarouselCard[] = resolvedCards.map(
      ({ card, vehicle, heroImageUrl }, index) => {
        const rawSelectTitle = truncate(
          card.buttonTitle?.trim() || "✓ Select",
          META_BUTTON_TITLE_MAX_CHARS,
        );
        const selectTitle =
          includeMorePhotos && rawSelectTitle.toLowerCase() === "more photos"
            ? "✓ Select"
            : rawSelectTitle;

        const buttons: MetaInteractiveCarouselButton[] = [
          {
            type: "quick_reply",
            quick_reply: {
              id: `${VEHICLE_SELECT_BUTTON_PREFIX}${vehicle.id}`,
              title: selectTitle,
            },
          },
          ...(includeMorePhotos
            ? [
                {
                  type: "quick_reply" as const,
                  quick_reply: {
                    id: `${VEHICLE_PHOTOS_BUTTON_PREFIX}${vehicle.id}`,
                    title: "More Photos",
                  },
                },
              ]
            : []),
        ];

        return {
          card_index: index,
          header: {
            type: "image",
            image: { link: heroImageUrl as string },
          },
          body: {
            text:
              truncate(card.caption, META_CAROUSEL_CARD_BODY_MAX_CHARS) ||
              truncate(`${vehicle.make} ${vehicle.model}`, META_CAROUSEL_CARD_BODY_MAX_CHARS),
          },
          action: { buttons },
        };
      },
    );

    const carouselPayload: MetaInteractiveCarouselPayload = {
      type: "carousel",
      body: {
        text: truncate(response.text, META_BODY_TEXT_MAX_CHARS) || "Here are your options:",
      },
      action: { cards },
    };

    return [
      {
        conversationId: state.conversationId,
        dedupeKey: `booking-agent:${state.inboundMessageId}:carousel`,
        mode: BOOKING_AGENT_OUTBOUND_MODE.FREE_FORM,
        textBody: response.text,
        metaInteractive: carouselPayload,
      },
    ];
  }

  const introItem: FreeFormOutboxInput = {
    conversationId: state.conversationId,
    dedupeKey: `booking-agent:${state.inboundMessageId}:intro`,
    mode: BOOKING_AGENT_OUTBOUND_MODE.FREE_FORM,
    textBody: response.text,
  };

  const singleResult = resolvedCards.length === 1;
  const cardItems: FreeFormOutboxInput[] = resolvedCards.map(
    ({ card, vehicle, heroImageUrl, validImageUrls }, index) => {
      const hasMorePhotos = validImageUrls.length >= META_CAROUSEL_MIN_CARDS;
      const rawSelectTitle = truncate(
        card.buttonTitle?.trim() || "✓ Select",
        META_BUTTON_TITLE_MAX_CHARS,
      );
      const reservedTitles = new Set<string>([
        ...(hasMorePhotos ? ["more photos"] : []),
        ...(singleResult ? ["show other cars"] : []),
      ]);
      const selectTitle = reservedTitles.has(rawSelectTitle.toLowerCase())
        ? "✓ Select"
        : rawSelectTitle;

      const buttons = [
        {
          type: "reply" as const,
          reply: {
            id: vehicle.id,
            title: selectTitle,
          },
        },
        ...(hasMorePhotos
          ? [
              {
                type: "reply" as const,
                reply: {
                  id: `${VEHICLE_PHOTOS_BUTTON_PREFIX}${vehicle.id}`,
                  title: "More Photos",
                },
              },
            ]
          : []),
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
        ...(isValidHttpsImageUrl(heroImageUrl)
          ? {
              header: {
                type: "image" as const,
                image: { link: heroImageUrl },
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
    },
  );

  return [introItem, ...cardItems];
}

export function buildOutboxItems(
  state: OutboxStateContext,
  response: AgentResponse,
  payNow: PayNowCheckoutConfig = { checkoutHost: "" },
): FreeFormOutboxInput[] {
  const galleryItems = buildPhotoGalleryOutboxItems(state, response);
  if (galleryItems) {
    return galleryItems;
  }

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
