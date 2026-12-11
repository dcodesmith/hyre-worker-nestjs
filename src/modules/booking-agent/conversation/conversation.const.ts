import { getEmailPublicEnv } from "../../../email-public-env";
import type { BookingDraft } from "./conversation.interface";

export const BOOKING_AGENT_DEFAULT_HISTORY_LIMIT = 10;
export const BOOKING_AGENT_STATE_TTL_SECONDS = 24 * 60 * 60;

export const BOOKING_AGENT_EXTRACTION_MODEL = "gpt-4o-mini";
export const BOOKING_AGENT_RESPONSE_MODEL = "gpt-4o-mini";
export const BOOKING_AGENT_RESPONSE_MAX_TOKENS = 600;
export const BOOKING_AGENT_MODEL_TIMEOUT_MS = 10_000;
export const BOOKING_AGENT_MODEL_MAX_RETRIES = 1;
export const BOOKING_AGENT_ANY_VEHICLE_PREFERENCE = "ANY";
const WHATSAPP_HANDOFF_MESSAGE =
  "A Tripdly agent has been notified and will reach out to you shortly. Please share your booking reference if available, or email support@tripdly.com for urgent help. Reply RESET anytime to restart the automated assistant.";

export function getWhatsAppHandoffMessage(supportNumber?: string): string {
  const supportDigits = supportNumber?.replaceAll(/\D/g, "") ?? "";
  if (!supportDigits) {
    return WHATSAPP_HANDOFF_MESSAGE;
  }

  return `A Tripdly agent has been notified. Chat directly with Tripdly Support on WhatsApp here: https://wa.me/${supportDigits} or email support@tripdly.com for urgent help. Reply RESET here anytime to restart the automated assistant.`;
}
const BOOKING_AGENT_SERVICE_UNAVAILABLE_PREFIX = "This service is temporarily unavailable.";

/**
 * User-friendly message shown when an external service (OpenAI, Flutterwave, etc.) is unavailable.
 * Replaces raw technical errors like "429 quota exceeded" or "500 internal server error".
 */
export function getBookingAgentServiceUnavailableMessage(): string {
  return `${BOOKING_AGENT_SERVICE_UNAVAILABLE_PREFIX} Please try again in a moment or try booking online at ${getEmailPublicEnv().websiteUrl}.`;
}

export function isBookingAgentServiceUnavailableMessage(value: string | null): boolean {
  return value?.startsWith(BOOKING_AGENT_SERVICE_UNAVAILABLE_PREFIX) ?? false;
}

const PAY_NOW_CHECKOUT_HOST = {
  production: "checkout.flutterwave.com",
  development: "checkout-v2.dev-flutterwave.com",
} as const;

export function payNowCheckoutHost(appEnv: "preview" | "development" | "production"): string {
  return appEnv === "production"
    ? PAY_NOW_CHECKOUT_HOST.production
    : PAY_NOW_CHECKOUT_HOST.development;
}

export const REQUIRED_SEARCH_FIELDS = {
  DEFAULT: [
    "pickupDate",
    "bookingType",
    "vehicleType",
    "pickupLocation",
    "pickupTime",
    "dropoffDate",
    "dropoffLocation",
  ],
  AIRPORT_PICKUP: ["pickupDate", "bookingType", "flightNumber", "vehicleType", "dropoffLocation"],
} as const satisfies Record<"DEFAULT" | "AIRPORT_PICKUP", readonly (keyof BookingDraft)[]>;

export const BOOKING_AGENT_ACTIONS = {
  SEARCH: "search",
  PREPARE_QUOTE: "prepare_quote",
  CREATE_BOOKING: "create_booking",
  RESPOND: "respond",
  HANDOFF: "handoff",
} as const;

export const BOOKING_AGENT_OUTBOUND_MODE = {
  FREE_FORM: "FREE_FORM",
  TEMPLATE: "TEMPLATE",
} as const;

export const BOOKING_AGENT_BUTTON_ID = {
  CONFIRM: "confirm",
  YES: "yes",
  NO: "no",
  REJECT: "reject",
  SHOW_OTHERS: "show_others",
  SHOW_ALTERNATIVES: "show_alternatives",
  CHANGE_SEARCH: "change_search",
  CHANGE_DETAILS: "change_details",
  MORE_OPTIONS: "more_options",
  CANCEL: "cancel",
  AGENT: "agent",
  DAY: "day",
  NIGHT: "night",
  FULL_DAY: "fullday",
  AIRPORT_PICKUP: "airport_pickup",
  VEHICLE_SUV: "vehicle_suv",
  VEHICLE_SEDAN: "vehicle_sedan",
  VEHICLE_CROSSOVER: "vehicle_crossover",
  VEHICLE_VAN: "vehicle_van",
  VEHICLE_ANY: "vehicle_any",
  RETRY_BOOKING: "retry_booking",
  ADDON_SKIP_ALL: "addon_skip_all",
  FUEL_APPLY: "fuel_apply",
  FUEL_SKIP: "fuel_skip",
  CREDITS_APPLY: "credits_apply",
  CREDITS_SKIP: "credits_skip",
} as const;

export const VEHICLE_SELECT_BUTTON_PREFIX = "select_vehicle:";
export const VEHICLE_PHOTOS_BUTTON_PREFIX = "photos:";

export const DAYTIME_PICKUP_START_HOUR = 6;
export const DAYTIME_PICKUP_END_HOUR = 20;
export const AIRPORT_PICKUP_LOCATION_PATTERN = /\b(airport|mmia|mma|murtala)\b/i;
export const PICKUP_TIME_HOUR_PATTERN = /^(\d{1,2})(?::([0-5]\d))?\s*(am|pm)?$/i;

export const BOOKING_SERVICE_OPTIONS = [
  {
    bookingType: "DAY",
    id: BOOKING_AGENT_BUTTON_ID.DAY,
    title: "Day (12hrs)",
    label: "Day",
    description: "12 hours chauffeur service from pickup time",
  },
  {
    bookingType: "NIGHT",
    id: BOOKING_AGENT_BUTTON_ID.NIGHT,
    title: "Night (6hrs)",
    label: "Night",
    description: "Evening chauffeur service, 11:00 PM – 5:00 AM",
  },
  {
    bookingType: "FULL_DAY",
    id: BOOKING_AGENT_BUTTON_ID.FULL_DAY,
    title: "Full Day (24hrs)",
    label: "Full Day",
    description: "Round-the-clock 24 hours chauffeur service",
  },
  {
    bookingType: "AIRPORT_PICKUP",
    id: BOOKING_AGENT_BUTTON_ID.AIRPORT_PICKUP,
    title: "Airport Pickup",
    label: "Airport Pickup",
    description: "Flight-tracked airport transfer in Lagos",
  },
] as const;

export const BOOKING_AGENT_REDIS_KEY_PREFIX = "booking-agent";

export const META_BUTTON_TITLE_MAX_CHARS = 20;
export const META_BODY_TEXT_MAX_CHARS = 1024;
export const META_FOOTER_TEXT_MAX_CHARS = 60;
export const META_LIST_BUTTON_MAX_CHARS = 20;
export const META_LIST_SECTION_TITLE_MAX_CHARS = 24;
export const META_LIST_ROW_TITLE_MAX_CHARS = 24;
export const META_LIST_ROW_DESCRIPTION_MAX_CHARS = 72;
export const META_LIST_MAX_ROWS = 10;
export const META_CAROUSEL_MIN_CARDS = 2;
export const META_CAROUSEL_MAX_CARDS = 10;
export const META_CAROUSEL_CARD_BODY_MAX_CHARS = 160;
export const MAX_VEHICLE_CARDS = 5;
export const MAX_VEHICLE_GALLERY_PHOTOS = 5;

export function buildBookingAgentStateKey(conversationId: string): string {
  return `${BOOKING_AGENT_REDIS_KEY_PREFIX}:state:${conversationId}`;
}
