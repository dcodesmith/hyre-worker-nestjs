import { Inject, Injectable } from "@nestjs/common";
import { PinoLogger } from "nestjs-pino";
import { z } from "zod";
import { OPENAI_SDK_CLIENT, type OpenAiSdkClient } from "../../openai-sdk/openai-sdk.tokens";
import { getMissingRequiredFields } from "../booking-agent.helper";
import { getDurationUnitClarification, shouldApplyDraftPatch } from "./booking-rules";
import { isAwaitingCancelClarification } from "./cancel-clarification.policy";
import {
  isAgentRequestControl,
  isBareCancelControl,
  isCancelIntentControl,
  isLikelyAffirmativeControl,
  isLikelyNegativeControl,
  isNoVehiclePreferenceControl,
  normalizeControlText,
} from "./control-intent.policy";
import {
  BOOKING_AGENT_BUTTON_ID,
  BOOKING_AGENT_EXTRACTION_MODEL,
  BOOKING_AGENT_MODEL_MAX_RETRIES,
  BOOKING_AGENT_MODEL_TIMEOUT_MS,
  VEHICLE_PHOTOS_BUTTON_PREFIX,
  VEHICLE_SELECT_BUTTON_PREFIX,
} from "./conversation.const";
import { BookingAgentExtractionFailedException } from "./conversation.error";
import type {
  BookingAgentState,
  ExtractionResult,
  InteractiveReply,
  UserIntent,
} from "./conversation.interface";
import { buildExtractorSystemPrompt } from "./prompts/extractor.prompt";

const nullToUndefined = <T extends z.ZodTypeAny>(schema: T) =>
  schema.nullish().transform((value) => (value === null ? undefined : value));

const extractionSchema = z.object({
  intent: z.enum([
    "greeting",
    "provide_info",
    "update_info",
    "select_option",
    "confirm",
    "reject",
    "cancel",
    "reset",
    "new_booking",
    "ask_question",
    "request_agent",
    "unknown",
  ]),
  draftPatch: z
    .object({
      bookingType: nullToUndefined(z.enum(["DAY", "NIGHT", "FULL_DAY", "AIRPORT_PICKUP"])),
      pickupDate: nullToUndefined(z.string()),
      pickupTime: nullToUndefined(z.string()),
      dropoffDate: nullToUndefined(z.string()),
      durationDays: nullToUndefined(z.number()),
      pickupLocation: nullToUndefined(z.string()),
      dropoffLocation: nullToUndefined(z.string()),
      vehicleType: nullToUndefined(z.enum(["SEDAN", "SUV", "VAN", "CROSSOVER", "ANY"])),
      serviceTier: nullToUndefined(z.enum(["STANDARD", "EXECUTIVE", "LUXURY", "ULTRA_LUXURY"])),
      color: nullToUndefined(z.string()),
      make: nullToUndefined(z.string()),
      model: nullToUndefined(z.string()),
      flightNumber: nullToUndefined(z.string()),
      notes: nullToUndefined(z.string()),
    })
    .default({})
    .transform((patch) =>
      Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)),
    ),
  selectionHint: z.string().nullish(),
  preferenceHint: z.string().nullish(),
  question: z.string().nullish(),
  confidence: z.number().min(0).max(1),
});

const VEHICLE_TYPE_REPLIES = {
  sedan: "SEDAN",
  suv: "SUV",
  van: "VAN",
  crossover: "CROSSOVER",
} as const;

const AIRPORT_PICKUP_PHRASES = [
  "airport pickup",
  "airport pick-up",
  "airport pick up",
  "airport transfer",
  "flight pickup",
  "from the airport",
];
const NON_AIRPORT_BOOKING_PHRASES = [
  "day booking",
  "day service",
  "night booking",
  "night service",
  "full day",
  "24 hours",
  "round the clock",
];
const AIRPORT_RETRYABLE_INTENTS = new Set<UserIntent>([
  "greeting",
  "unknown",
  "provide_info",
  "update_info",
  "new_booking",
]);
const AIRPORT_EXTRACTION_RETRY_MESSAGE =
  'The message may request an airport pickup, but the extraction was incomplete. Re-extract every explicit booking detail with intent "provide_info", not "greeting". Preserve an explicit DAY, NIGHT, or FULL_DAY booking type, pickup location, and pickup time. Otherwise, for an explicit airport pickup, set bookingType to "AIRPORT_PICKUP", use pickupDate for the flight date, flightNumber for the flight, and dropoffLocation for the destination address; do not set pickupLocation or pickupTime.';

@Injectable()
export class BookingAgentExtractorService {
  constructor(
    @Inject(OPENAI_SDK_CLIENT) private readonly openai: OpenAiSdkClient,
    private readonly logger: PinoLogger,
  ) {
    this.logger.setContext(BookingAgentExtractorService.name);
  }

  async extract(state: BookingAgentState): Promise<ExtractionResult> {
    const {
      conversationId,
      inboundMessage,
      inboundInteractive,
      draft,
      lastShownOptions,
      stage,
      messages,
    } = state;

    if (inboundInteractive) {
      return this.handleInteractiveReply(inboundInteractive, lastShownOptions);
    }

    const deterministicResult = this.getDeterministicTextResult(
      inboundMessage,
      stage,
      draft,
      messages,
    );
    if (deterministicResult) {
      return deterministicResult;
    }

    try {
      this.logger.debug(
        { conversationId, inboundMessageLength: inboundMessage.length, stage },
        "Starting extraction",
      );
      const systemPrompt = buildExtractorSystemPrompt({
        currentDraft: draft,
        lastShownOptions,
        stage,
        messages,
      });
      const normalizedMessage = inboundMessage.toLowerCase();
      const isAirportPickupRequest = AIRPORT_PICKUP_PHRASES.some((phrase) =>
        normalizedMessage.includes(phrase),
      );
      const hasExplicitNonAirportBookingType = NON_AIRPORT_BOOKING_PHRASES.some((phrase) =>
        normalizedMessage.includes(phrase),
      );
      const requestExtraction = (prompt: string) =>
        this.openai.chat.completions.create(
          {
            model: BOOKING_AGENT_EXTRACTION_MODEL,
            messages: [
              { role: "system", content: prompt },
              { role: "user", content: inboundMessage },
            ],
            response_format: { type: "json_object" },
          },
          {
            timeout: BOOKING_AGENT_MODEL_TIMEOUT_MS,
            maxRetries: BOOKING_AGENT_MODEL_MAX_RETRIES,
          },
        );
      const response = await requestExtraction(systemPrompt);
      const content = response.choices[0]?.message.content ?? "";
      let validated = extractionSchema.parse(JSON.parse(content));
      this.logger.debug({ conversationId }, "Extraction response received");

      const hasModelNonAirportBookingType =
        validated.draftPatch.bookingType !== undefined &&
        validated.draftPatch.bookingType !== "AIRPORT_PICKUP";
      const airportDraft = { ...draft, ...validated.draftPatch };
      const missingAirportFields = getMissingRequiredFields(airportDraft);
      const hasMissingAirportSourceField =
        airportDraft.bookingType === "AIRPORT_PICKUP" &&
        missingAirportFields.some((field) =>
          ["pickupDate", "flightNumber", "dropoffLocation"].includes(field),
        );
      if (
        isAirportPickupRequest &&
        !hasExplicitNonAirportBookingType &&
        !hasModelNonAirportBookingType &&
        AIRPORT_RETRYABLE_INTENTS.has(validated.intent) &&
        (!validated.draftPatch.bookingType ||
          (validated.intent !== "greeting" && !shouldApplyDraftPatch(validated.intent)) ||
          hasMissingAirportSourceField)
      ) {
        this.logger.warn({ conversationId }, "Retrying incomplete airport pickup extraction");
        try {
          const retryResponse = await requestExtraction(
            `${systemPrompt}\n\n${AIRPORT_EXTRACTION_RETRY_MESSAGE}`,
          );
          const retryContent = retryResponse.choices[0]?.message.content ?? "";
          validated = extractionSchema.parse(JSON.parse(retryContent));
        } catch (error) {
          this.logger.warn(
            {
              conversationId,
              error: error instanceof Error ? error.message : String(error),
            },
            "Airport pickup extraction retry failed; using initial extraction",
          );
        }
      }

      const draftPatch: ExtractionResult["draftPatch"] = { ...validated.draftPatch };
      const intent =
        Object.keys(draftPatch).length > 0 &&
        (validated.intent === "greeting" ||
          (isAirportPickupRequest &&
            !hasExplicitNonAirportBookingType &&
            AIRPORT_RETRYABLE_INTENTS.has(validated.intent) &&
            !shouldApplyDraftPatch(validated.intent)))
          ? "provide_info"
          : validated.intent;
      const clarificationPrompt = getDurationUnitClarification(
        inboundMessage,
        draftPatch.bookingType ?? draft.bookingType,
      );
      if (clarificationPrompt) {
        delete draftPatch.durationDays;
        delete draftPatch.dropoffDate;
      }

      return {
        intent,
        draftPatch,
        selectionHint: validated.selectionHint,
        preferenceHint: validated.preferenceHint,
        question: validated.question,
        clarificationPrompt: clarificationPrompt ?? undefined,
        confidence: validated.confidence,
      };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      const errorStack = error instanceof Error ? error.stack : undefined;
      this.logger.error(
        {
          conversationId,
          inboundMessageLength: inboundMessage.length,
          stack: errorStack,
          error: errorMessage,
        },
        "Extraction failed",
      );
      throw new BookingAgentExtractionFailedException(conversationId);
    }
  }

  private static readonly BUTTON_RESULT_MAP: Record<string, ExtractionResult> = {
    [BOOKING_AGENT_BUTTON_ID.CONFIRM]: { intent: "confirm", draftPatch: {}, confidence: 1 },
    [BOOKING_AGENT_BUTTON_ID.RETRY_BOOKING]: { intent: "confirm", draftPatch: {}, confidence: 1 },
    [BOOKING_AGENT_BUTTON_ID.YES]: { intent: "confirm", draftPatch: {}, confidence: 1 },
    [BOOKING_AGENT_BUTTON_ID.NO]: { intent: "reject", draftPatch: {}, confidence: 1 },
    [BOOKING_AGENT_BUTTON_ID.REJECT]: { intent: "reject", draftPatch: {}, confidence: 1 },
    [BOOKING_AGENT_BUTTON_ID.DAY]: {
      intent: "provide_info",
      draftPatch: { bookingType: "DAY" },
      confidence: 1,
    },
    [BOOKING_AGENT_BUTTON_ID.NIGHT]: {
      intent: "provide_info",
      draftPatch: { bookingType: "NIGHT" },
      confidence: 1,
    },
    [BOOKING_AGENT_BUTTON_ID.FULL_DAY]: {
      intent: "provide_info",
      draftPatch: { bookingType: "FULL_DAY" },
      confidence: 1,
    },
    [BOOKING_AGENT_BUTTON_ID.AIRPORT_PICKUP]: {
      intent: "provide_info",
      draftPatch: { bookingType: "AIRPORT_PICKUP" },
      confidence: 1,
    },
    [BOOKING_AGENT_BUTTON_ID.VEHICLE_SUV]: {
      intent: "provide_info",
      draftPatch: { vehicleType: "SUV" },
      confidence: 1,
    },
    [BOOKING_AGENT_BUTTON_ID.VEHICLE_SEDAN]: {
      intent: "provide_info",
      draftPatch: { vehicleType: "SEDAN" },
      confidence: 1,
    },
    [BOOKING_AGENT_BUTTON_ID.VEHICLE_CROSSOVER]: {
      intent: "provide_info",
      draftPatch: { vehicleType: "CROSSOVER" },
      confidence: 1,
    },
    [BOOKING_AGENT_BUTTON_ID.VEHICLE_VAN]: {
      intent: "provide_info",
      draftPatch: { vehicleType: "VAN" },
      confidence: 1,
    },
    [BOOKING_AGENT_BUTTON_ID.VEHICLE_ANY]: {
      intent: "provide_info",
      draftPatch: { vehicleType: "ANY" },
      confidence: 1,
    },
    [BOOKING_AGENT_BUTTON_ID.SHOW_OTHERS]: {
      intent: "reject",
      draftPatch: {},
      preferenceHint: "show_alternatives",
      confidence: 1,
    },
    [BOOKING_AGENT_BUTTON_ID.SHOW_ALTERNATIVES]: {
      intent: "reject",
      draftPatch: {},
      preferenceHint: "show_alternatives",
      confidence: 1,
    },
    [BOOKING_AGENT_BUTTON_ID.MORE_OPTIONS]: {
      intent: "reject",
      draftPatch: {},
      preferenceHint: "show_alternatives",
      confidence: 1,
    },
    [BOOKING_AGENT_BUTTON_ID.CHANGE_SEARCH]: {
      intent: "ask_question",
      draftPatch: {},
      question:
        "No problem! What would you like to change — your date, service type, vehicle type, or color?",
      confidence: 1,
    },
    [BOOKING_AGENT_BUTTON_ID.CHANGE_DETAILS]: {
      intent: "ask_question",
      draftPatch: {},
      question: "What booking detail would you like to change?",
      confidence: 1,
    },
    [BOOKING_AGENT_BUTTON_ID.CANCEL]: { intent: "cancel", draftPatch: {}, confidence: 1 },
    [BOOKING_AGENT_BUTTON_ID.AGENT]: { intent: "request_agent", draftPatch: {}, confidence: 1 },
  };

  private static readonly UNKNOWN_RESULT: ExtractionResult = {
    intent: "unknown",
    draftPatch: {},
    confidence: 0.5,
  };

  private handleInteractiveReply(
    interactive: InteractiveReply,
    lastShownOptions: BookingAgentState["lastShownOptions"],
  ): ExtractionResult {
    if (interactive.type === "button") {
      const buttonId = interactive.buttonId ?? "";

      // Check for vehicle photo gallery request (e.g., "photos:veh_123")
      if (buttonId.startsWith(VEHICLE_PHOTOS_BUTTON_PREFIX)) {
        const vehicleId = buttonId.slice(VEHICLE_PHOTOS_BUTTON_PREFIX.length);
        return {
          intent: "unknown",
          draftPatch: {},
          selectionHint: vehicleId || undefined,
          confidence: 1,
        };
      }

      // Check for vehicle selection button (e.g., "select_vehicle:veh_123" or "select_vehicle:veh_123#0")
      if (buttonId.startsWith(VEHICLE_SELECT_BUTTON_PREFIX)) {
        const vehicleId = buttonId.slice(VEHICLE_SELECT_BUTTON_PREFIX.length).split("#")[0] ?? "";
        const selectedVehicle = lastShownOptions.find((v) => v.id === vehicleId);
        if (selectedVehicle) {
          return {
            intent: "select_option",
            draftPatch: {
              make: selectedVehicle.make,
              model: selectedVehicle.model,
              color: selectedVehicle.color ?? undefined,
            },
            selectionHint: vehicleId,
            confidence: 1,
          };
        }
      }

      // Meta interactive vehicle cards send the vehicle ID directly as the reply button ID.
      const selectedByRawId = lastShownOptions.find((v) => v.id === buttonId);
      if (selectedByRawId) {
        this.logger.info(
          {
            vehicleId: buttonId,
            vehicle: `${selectedByRawId.make} ${selectedByRawId.model}`,
          },
          "Vehicle selected via raw ID button",
        );
        return {
          intent: "select_option",
          draftPatch: {
            make: selectedByRawId.make,
            model: selectedByRawId.model,
            color: selectedByRawId.color ?? undefined,
          },
          selectionHint: buttonId,
          confidence: 1,
        };
      }

      // Check standard button mappings
      const result = BookingAgentExtractorService.BUTTON_RESULT_MAP[buttonId];
      if (result) return result;
    }

    if (interactive.type === "list_reply") {
      const result = this.getListReplyResult(interactive, lastShownOptions);
      if (result) return result;

      const rowId = interactive.listRowId ?? "";
      const mapped = BookingAgentExtractorService.BUTTON_RESULT_MAP[rowId];
      if (mapped) return mapped;
    }

    return BookingAgentExtractorService.UNKNOWN_RESULT;
  }

  private getListReplyResult(
    interactive: InteractiveReply,
    lastShownOptions: BookingAgentState["lastShownOptions"],
  ): ExtractionResult | null {
    const rowId = interactive.listRowId ?? "";
    if (!rowId.startsWith("vehicle:")) return null;

    const vehicleId = rowId.replace("vehicle:", "");
    const selectedVehicle = lastShownOptions.find((v) => v.id === vehicleId);
    if (!selectedVehicle) return null;

    return {
      intent: "select_option",
      draftPatch: {
        make: selectedVehicle.make,
        model: selectedVehicle.model,
        color: selectedVehicle.color ?? undefined,
      },
      selectionHint: vehicleId,
      confidence: 1,
    };
  }

  private getDeterministicTextResult(
    inboundMessage: string,
    stage: BookingAgentState["stage"],
    draft: BookingAgentState["draft"],
    messages: BookingAgentState["messages"] = [],
  ): ExtractionResult | null {
    const normalized = normalizeControlText(inboundMessage);
    if (!normalized) {
      return null;
    }

    if (isAgentRequestControl(normalized)) {
      return { intent: "request_agent", draftPatch: {}, confidence: 1 };
    }

    if (stage === "confirming" && isAwaitingCancelClarification(messages)) {
      if (isBareCancelControl(normalized) || isLikelyAffirmativeControl(normalized)) {
        return { intent: "cancel", draftPatch: {}, confidence: 1 };
      }
      if (isLikelyNegativeControl(normalized)) {
        return {
          intent: "reject",
          draftPatch: {},
          preferenceHint: "show_alternatives",
          confidence: 1,
        };
      }
    }

    if (stage === "confirming" && isBareCancelControl(normalized)) {
      return { intent: "cancel", draftPatch: {}, confidence: 0.6 };
    }

    if (isCancelIntentControl(normalized)) {
      return { intent: "cancel", draftPatch: {}, confidence: 1 };
    }

    const vehicleType = Object.hasOwn(VEHICLE_TYPE_REPLIES, normalized)
      ? VEHICLE_TYPE_REPLIES[normalized as keyof typeof VEHICLE_TYPE_REPLIES]
      : undefined;
    const missingFields = getMissingRequiredFields(draft);
    if (
      stage === "collecting" &&
      missingFields.length === 1 &&
      missingFields[0] === "vehicleType" &&
      isNoVehiclePreferenceControl(normalized)
    ) {
      return { intent: "provide_info", draftPatch: { vehicleType: "ANY" }, confidence: 1 };
    }

    if (
      stage === "collecting" &&
      vehicleType &&
      missingFields.length === 1 &&
      missingFields[0] === "vehicleType"
    ) {
      return { intent: "provide_info", draftPatch: { vehicleType }, confidence: 1 };
    }

    if (
      ["selecting_addons", "selecting_fuel", "selecting_credits"].includes(stage) &&
      (["add", "apply", "skip", "skip all", "none", "no addons", "no add ons"].includes(
        normalized,
      ) ||
        isLikelyAffirmativeControl(normalized) ||
        isLikelyNegativeControl(normalized))
    ) {
      return BookingAgentExtractorService.UNKNOWN_RESULT;
    }

    if (stage === "confirming") {
      if (isLikelyAffirmativeControl(normalized)) {
        return { intent: "confirm", draftPatch: {}, confidence: 1 };
      }
      if (isLikelyNegativeControl(normalized)) {
        return { intent: "reject", draftPatch: {}, confidence: 1 };
      }
    }

    return null;
  }
}
