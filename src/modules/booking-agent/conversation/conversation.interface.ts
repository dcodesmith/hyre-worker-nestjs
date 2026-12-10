import type { BookingType } from "@prisma/client";
import type { PublicAddon } from "../../addons/addons.interface";
import type { ExtractedAiSearchParams } from "../../ai-search/ai-search.interface";
import type { BookingPricingPreviewResponseDto } from "../../booking/dto/pricing-preview.dto";
import type {
  CreateOutboxInput,
  InteractiveReply,
  VehicleSearchOption,
} from "../booking-agent.interface";
import { BOOKING_AGENT_ANY_VEHICLE_PREFERENCE } from "./conversation.const";

export type {
  FreeFormOutboxInput,
  InteractiveReply,
  VehicleSearchOption,
} from "../booking-agent.interface";

export interface BookingDraft {
  bookingType?: BookingType;
  pickupDate?: string;
  pickupDateTime?: string;
  pickupTime?: string;
  dropoffDate?: string;
  dropoffDateTime?: string;
  durationDays?: number;
  pickupLocation?: string;
  dropoffLocation?: string;
  airportDistanceMeters?: number;
  airportDriveIsEstimate?: boolean;
  vehicleType?: "SEDAN" | "SUV" | "VAN" | "CROSSOVER" | "ANY";
  serviceTier?: "STANDARD" | "EXECUTIVE" | "LUXURY" | "ULTRA_LUXURY";
  color?: string;
  make?: string;
  model?: string;
  flightNumber?: string;
  notes?: string;
}

export interface UserPreferences {
  pricePreference?: "budget" | "mid" | "premium";
  rejectedVehicleIds?: string[];
  notes?: string[];
}

export interface ConversationMessage {
  role: "user" | "assistant";
  content: string;
  timestamp: string;
  interactive?: InteractiveReply;
}

export type BookingStage =
  | "greeting"
  | "collecting"
  | "searching"
  | "presenting_options"
  | "selecting_addons"
  | "selecting_fuel"
  | "selecting_credits"
  | "confirming"
  | "awaiting_payment"
  | "completed"
  | "cancelled";

export type UserIntent =
  | "greeting"
  | "provide_info"
  | "update_info"
  | "select_option"
  | "confirm"
  | "reject"
  | "cancel"
  | "reset"
  | "new_booking"
  | "ask_question"
  | "request_agent"
  | "unknown";

export interface ExtractionResult {
  intent: UserIntent;
  draftPatch: Partial<BookingDraft>;
  selectionHint?: string;
  preferenceHint?: string;
  question?: string;
  clarificationPrompt?: string;
  confidence: number;
}

export interface QuickReplyButton {
  id: string;
  title: string;
}

export interface InteractiveListRow {
  id: string;
  title: string;
  description?: string;
}

export interface InteractiveListSection {
  title?: string;
  rows: InteractiveListRow[];
}

export type InteractivePayload =
  | {
      type: "buttons";
      buttons: QuickReplyButton[];
    }
  | {
      type: "list";
      buttonText: string;
      sections: InteractiveListSection[];
      footerText?: string;
    };

export interface VehicleCard {
  vehicleId: string;
  imageUrl: string | null;
  imageUrls?: string[];
  caption: string;
  priceLabel?: string;
  priceValue?: number;
  buttonId: string;
  buttonTitle: string;
}

export interface VehiclePhotoGallery {
  vehicleId: string;
  vehicleName: string;
  priceLabel: string;
  imageUrls: string[];
}

export interface AgentResponse {
  text: string;
  interactive?: InteractivePayload;
  vehicleCards?: VehicleCard[];
  photoGallery?: VehiclePhotoGallery;
}

export type LocationValidationStatus = "unvalidated" | "valid" | "invalid";

export interface LocationValidationState {
  status: LocationValidationStatus;
  lastValidatedInput: string | null;
  normalizedAddress: string | null;
}

export interface BookingAgentLocationValidationState {
  pickup: LocationValidationState;
  dropoff: LocationValidationState;
}

export function createUnvalidatedLocationState(): LocationValidationState {
  return {
    status: "unvalidated",
    lastValidatedInput: null,
    normalizedAddress: null,
  };
}

export function createDefaultLocationValidationState(): BookingAgentLocationValidationState {
  return {
    pickup: createUnvalidatedLocationState(),
    dropoff: createUnvalidatedLocationState(),
  };
}

export type BookingAgentOutboxItem = CreateOutboxInput;

export interface BookingAgentState {
  messages: ConversationMessage[];
  conversationId: string;
  customerId: string | null;
  inboundMessage: string;
  inboundMessageId: string;
  inboundInteractive?: InteractiveReply;
  draft: BookingDraft;
  stage: BookingStage;
  turnCount: number;
  extraction: ExtractionResult | null;
  availableOptions: VehicleSearchOption[];
  lastShownOptions: VehicleSearchOption[];
  selectedOption: VehicleSearchOption | null;
  availableAddons?: PublicAddon[];
  selectedAddonIds?: string[];
  addonSelectionIndex?: number;
  requiresFullTank?: boolean;
  useCredits?: number;
  pricingPreview?: BookingPricingPreviewResponseDto | null;
  holdId: string | null;
  holdExpiresAt: string | null;
  bookingId: string | null;
  paymentLink: string | null;
  preferences: UserPreferences;
  response: AgentResponse | null;
  outboxItems: BookingAgentOutboxItem[];
  nextAction: string | null;
  /** Service/system errors only (e.g., API failures, timeouts). Not for business messages. */
  error: string | null;
  /** Business status messages (e.g., "vehicle unavailable", "no results found"). Not errors. */
  statusMessage: string | null;
  awaitingAlternativesConfirmation?: boolean;
  locationValidation?: BookingAgentLocationValidationState;
}

export interface OutboxStateContext {
  conversationId: string;
  inboundMessageId: string;
  stage: BookingStage;
  paymentLink: string | null;
  holdExpiresAt: string | null;
  selectedOption: VehicleSearchOption | null;
  availableOptions: VehicleSearchOption[];
}

export interface PayNowCheckoutConfig {
  checkoutHost: string;
}

export interface BookingAgentTurnInput {
  conversationId: string;
  messageId: string;
  message: string;
  interactive?: InteractiveReply;
  customerId?: string | null;
}

export interface BookingAgentTurnResult {
  response: AgentResponse | null;
  outboxItems: BookingAgentOutboxItem[];
  stage: BookingStage;
  draft: BookingDraft;
  error: string | null;
}

export type BookingAgentRouteDecision = Partial<BookingAgentState> & {
  draft?: BookingDraft & { __clear?: boolean };
  preferences?: UserPreferences & { __clear?: boolean };
  nextAction?: string | null;
};

export interface WhatsAppGuestIdentity {
  guestEmail: string;
  guestName: string;
  guestPhone: string;
}

export interface BookingInputSelections {
  addonIds: string[];
  requiresFullTank: boolean;
  useCredits: number;
  expectedTotalAmount: string;
}

export interface BuildBookingInputFromDraftParams {
  draft: BookingDraft;
  selectedOption: VehicleSearchOption;
  guestIdentity: WhatsAppGuestIdentity;
  selections?: BookingInputSelections;
}

export interface BuildExtractorPromptInput {
  currentDraft: BookingDraft;
  lastShownOptions: BookingAgentState["lastShownOptions"];
  stage: BookingAgentState["stage"];
  messages: BookingAgentState["messages"];
}

export interface BuildResponderUserContextOptions {
  maxContextFieldChars: number;
  maxDraftContextChars: number;
  maxOptionContextItems: number;
}

export interface NormalizedActionError {
  errorName: string;
  errorMessage: string;
  errorCode?: string;
  stackSnippet?: string;
}

export interface PersistedState {
  messages: ConversationMessage[];
  draft: BookingDraft;
  stage: BookingStage;
  turnCount: number;
  availableOptions: VehicleSearchOption[];
  lastShownOptions: VehicleSearchOption[];
  selectedOption: VehicleSearchOption | null;
  availableAddons: PublicAddon[];
  selectedAddonIds: string[];
  addonSelectionIndex: number;
  requiresFullTank: boolean;
  useCredits: number;
  pricingPreview: BookingPricingPreviewResponseDto | null;
  preferences: UserPreferences;
  holdId: string | null;
  holdExpiresAt: string | null;
  bookingId: string | null;
  paymentLink: string | null;
  awaitingAlternativesConfirmation?: boolean;
  locationValidation?: BookingAgentLocationValidationState;
  updatedAt: string;
}

export function convertToExtractedParams(draft: BookingDraft): ExtractedAiSearchParams {
  const useDerivedAirportWindow = draft.bookingType === "AIRPORT_PICKUP";
  return {
    color: draft.color,
    make: toOptionalVehicleFilter(draft.make),
    model: toOptionalVehicleFilter(draft.model),
    vehicleType: toOptionalVehicleType(draft.vehicleType),
    serviceTier: draft.serviceTier,
    from: useDerivedAirportWindow && draft.pickupDateTime ? draft.pickupDateTime : draft.pickupDate,
    to:
      useDerivedAirportWindow && draft.dropoffDateTime ? draft.dropoffDateTime : draft.dropoffDate,
    bookingType: draft.bookingType,
    pickupTime: draft.pickupTime,
    pickupLocation: draft.pickupLocation,
    dropoffLocation: draft.dropoffLocation,
    flightNumber: draft.flightNumber,
  };
}

export function isAnyVehiclePreference(value: string | undefined): boolean {
  return value?.trim().toUpperCase() === BOOKING_AGENT_ANY_VEHICLE_PREFERENCE;
}

function toOptionalVehicleFilter(value: string | undefined): string | undefined {
  return isAnyVehiclePreference(value) ? undefined : value;
}

function toOptionalVehicleType(
  value: BookingDraft["vehicleType"],
): ExtractedAiSearchParams["vehicleType"] {
  return value === BOOKING_AGENT_ANY_VEHICLE_PREFERENCE ? undefined : value;
}
