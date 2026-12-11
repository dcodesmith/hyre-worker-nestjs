import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { getMissingRequiredFields } from "../booking-agent.helper";
import { resolveRouteDecision, resolveSelection } from "./booking-agent-router.policy";
import { getEligibleBookingTypes } from "./booking-rules";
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
  BOOKING_AGENT_ACTIONS,
  BOOKING_AGENT_BUTTON_ID,
  getBookingAgentServiceUnavailableMessage,
  getWhatsAppHandoffMessage,
  isBookingAgentServiceUnavailableMessage,
  REQUIRED_SEARCH_FIELDS,
} from "./conversation.const";
import { buildState, buildVehicleOption } from "./conversation.factory";
import {
  type BookingDraft,
  type BookingStage,
  convertToExtractedParams,
  type InteractiveReply,
  type UserIntent,
} from "./conversation.interface";

const STAGE_ARB = fc.constantFrom<BookingStage>(
  "greeting",
  "collecting",
  "searching",
  "presenting_options",
  "selecting_addons",
  "selecting_fuel",
  "selecting_credits",
  "confirming",
  "awaiting_payment",
  "completed",
  "cancelled",
);

const INTENT_ARB = fc.constantFrom<UserIntent>(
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
);

const BOOKING_TYPE_ARB = fc.option(
  fc.constantFrom<NonNullable<BookingDraft["bookingType"]>>(
    "DAY",
    "NIGHT",
    "FULL_DAY",
    "AIRPORT_PICKUP",
  ),
  { nil: undefined },
);

const DRAFT_ARB: fc.Arbitrary<BookingDraft> = fc.record(
  {
    bookingType: BOOKING_TYPE_ARB,
    pickupDate: fc.option(fc.constantFrom("2026-12-20", "   ", ""), { nil: undefined }),
    pickupTime: fc.option(fc.constantFrom("9:00 AM", "23:00", ""), { nil: undefined }),
    dropoffDate: fc.option(fc.constantFrom("2026-12-20", "2026-12-22", ""), { nil: undefined }),
    durationDays: fc.option(fc.integer({ min: 1, max: 7 }), { nil: undefined }),
    pickupLocation: fc.option(
      fc.constantFrom("Eko Hotel, Victoria Island", "Murtala Muhammed Airport", "  "),
      {
        nil: undefined,
      },
    ),
    dropoffLocation: fc.option(fc.constantFrom("Lekki Phase 1, Lagos", ""), { nil: undefined }),
    vehicleType: fc.option(fc.constantFrom("SUV", "SEDAN", "ANY"), { nil: undefined }),
    flightNumber: fc.option(fc.constantFrom("BA74", "  "), { nil: undefined }),
  },
  { requiredKeys: [] },
);

describe("Booking-agent pure policy property tests", () => {
  it("resolveRouteDecision enforces reset, handoff, new_booking, and never returns undefined nextAction across arbitrary states", () => {
    const validActions = new Set<string>(Object.values(BOOKING_AGENT_ACTIONS));

    fc.assert(
      fc.property(
        STAGE_ARB,
        INTENT_ARB,
        DRAFT_ARB,
        fc.boolean(),
        fc.boolean(),
        (stage, intent, draft, hasOptions, hasSelection) => {
          const options = hasOptions
            ? [
                buildVehicleOption({ id: "car_1", make: "Toyota", model: "Prado" }),
                buildVehicleOption({ id: "car_2", make: "Mercedes", model: "S-Class" }),
              ]
            : [];
          const selectedOption = hasSelection ? (options[0] ?? buildVehicleOption()) : null;

          const state = buildState({
            stage,
            draft,
            availableOptions: options,
            lastShownOptions: options,
            selectedOption,
            paymentLink:
              stage === "awaiting_payment" ? "https://checkout.flutterwave.com/p/1" : null,
            holdId: stage === "awaiting_payment" ? "hold-1" : null,
            bookingId: stage === "awaiting_payment" ? "booking-1" : null,
            extraction: {
              intent,
              draftPatch: {},
              confidence: 0.9,
            },
          });

          const decision = resolveRouteDecision(state);
          expect(validActions.has(decision.nextAction ?? "")).toBe(true);

          if (intent === "request_agent") {
            expect(decision.nextAction).toBe(BOOKING_AGENT_ACTIONS.HANDOFF);
          }

          if (intent === "reset") {
            expect(decision.stage).toBe("greeting");
            expect(decision.draft).toEqual({ __clear: true });
            expect(decision.availableOptions).toEqual([]);
            expect(decision.selectedOption).toBeNull();
            expect(decision.paymentLink).toBeNull();
            expect(decision.holdId).toBeNull();
            expect(decision.bookingId).toBeNull();
          }

          if (intent === "new_booking") {
            expect(decision.stage).toBe("collecting");
            expect(decision.nextAction).toBe(BOOKING_AGENT_ACTIONS.RESPOND);
            expect(decision.availableOptions).toEqual([]);
            expect(decision.selectedOption).toBeNull();
            expect(decision.paymentLink).toBeNull();
          }
        },
      ),
      { numRuns: 300 },
    );
  });

  it("resolveSelection always returns null or a member of the supplied options array without crashing", () => {
    fc.assert(
      fc.property(
        fc.option(
          fc.oneof(
            fc.string({ maxLength: 60 }),
            fc.constantFrom("1", "first", "2nd", "cheapest", "best", "car_1", "Toyota Prado"),
          ),
          { nil: undefined },
        ),
        fc.array(
          fc.record({
            id: fc.stringMatching(/^car_[a-z0-9]{1,8}$/),
            make: fc.constantFrom("Toyota", "Mercedes", "Lexus", "Range Rover"),
            model: fc.constantFrom("Prado", "S-Class", "LX570", "Autobiography"),
            total: fc.integer({ min: 50_000, max: 900_000 }),
          }),
          { minLength: 0, maxLength: 5 },
        ),
        (hint, rawOptions) => {
          const options = rawOptions.map((item) =>
            buildVehicleOption({
              id: item.id,
              make: item.make,
              model: item.model,
              estimatedTotalInclVat: item.total,
            }),
          );
          const selected = resolveSelection(hint, options);
          if (selected !== null) {
            expect(options).toContain(selected);
          }
        },
      ),
      { numRuns: 250 },
    );
  });

  it("normalizeControlText is idempotent, recognizes canonical control phrases across punctuation/casing, and rejects long messages", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 160 }), (raw) => {
        const normalized = normalizeControlText(raw);
        expect(normalizeControlText(normalized)).toBe(normalized);
        expect(normalized).toBe(normalized.toLowerCase());
        expect(normalized).not.toMatch(/[^\w\s]/);

        const wordCount = normalized.split(" ").filter(Boolean).length;
        if (wordCount > 12) {
          expect(isLikelyAffirmativeControl(normalized)).toBe(false);
          expect(isLikelyNegativeControl(normalized)).toBe(false);
          expect(isNoVehiclePreferenceControl(normalized)).toBe(false);
        }
      }),
      { numRuns: 300 },
    );

    const punctArb = fc.constantFrom("", "!", "!!!", ".", "  ");
    fc.assert(
      fc.property(punctArb, punctArb, fc.boolean(), (prefix, suffix, upper) => {
        const wrap = (phrase: string) => {
          const text = `${prefix}${phrase}${suffix}`;
          return normalizeControlText(upper ? text.toUpperCase() : text);
        };

        expect(isLikelyAffirmativeControl(wrap("yes"))).toBe(true);
        expect(isLikelyAffirmativeControl(wrap("okay confirm"))).toBe(true);
        expect(isLikelyNegativeControl(wrap("no"))).toBe(true);
        expect(isLikelyNegativeControl(wrap("not this one"))).toBe(true);
        expect(isBareCancelControl(wrap("cancel"))).toBe(true);
        expect(isCancelIntentControl(wrap("cancel booking"))).toBe(true);
        expect(isAgentRequestControl(wrap("talk to agent"))).toBe(true);
        expect(isNoVehiclePreferenceControl(wrap("I don't have a preference"))).toBe(true);
        expect(isNoVehiclePreferenceControl(wrap("I want a sedan"))).toBe(false);
      }),
      { numRuns: 100 },
    );
  });

  it("getMissingRequiredFields always matches the exact missing subset of REQUIRED_SEARCH_FIELDS", () => {
    fc.assert(
      fc.property(DRAFT_ARB, (draft) => {
        const expectedFields =
          draft.bookingType === "AIRPORT_PICKUP"
            ? REQUIRED_SEARCH_FIELDS.AIRPORT_PICKUP
            : REQUIRED_SEARCH_FIELDS.DEFAULT;
        const missing = getMissingRequiredFields(draft);

        for (const field of expectedFields) {
          const raw = draft[field];
          if (raw === undefined || raw === "" || raw === "   " || raw === "  ") {
            expect(missing).toContain(field);
          } else {
            expect(missing).not.toContain(field);
          }
        }
        expect(
          missing.every((field) => (expectedFields as readonly string[]).includes(field)),
        ).toBe(true);
      }),
      { numRuns: 250 },
    );
  });

  it("resolveRouteDecision enforces stage guards across arbitrary interactive list_reply and button taps", () => {
    const validActions = new Set<string>(Object.values(BOOKING_AGENT_ACTIONS));
    const interactiveArb: fc.Arbitrary<InteractiveReply> = fc.oneof(
      fc
        .constantFrom(
          BOOKING_AGENT_BUTTON_ID.DAY,
          BOOKING_AGENT_BUTTON_ID.NIGHT,
          BOOKING_AGENT_BUTTON_ID.FULL_DAY,
          BOOKING_AGENT_BUTTON_ID.AIRPORT_PICKUP,
          BOOKING_AGENT_BUTTON_ID.VEHICLE_SUV,
          BOOKING_AGENT_BUTTON_ID.VEHICLE_SEDAN,
          BOOKING_AGENT_BUTTON_ID.VEHICLE_CROSSOVER,
          BOOKING_AGENT_BUTTON_ID.VEHICLE_VAN,
          BOOKING_AGENT_BUTTON_ID.VEHICLE_ANY,
          "unknown_row",
        )
        .map((listRowId) => ({ type: "list_reply" as const, listRowId })),
      fc
        .constantFrom(
          BOOKING_AGENT_BUTTON_ID.SHOW_ALTERNATIVES,
          BOOKING_AGENT_BUTTON_ID.CHANGE_SEARCH,
          BOOKING_AGENT_BUTTON_ID.SHOW_OTHERS,
          BOOKING_AGENT_BUTTON_ID.CONFIRM,
          BOOKING_AGENT_BUTTON_ID.CANCEL,
          BOOKING_AGENT_BUTTON_ID.AGENT,
          "photos:car_1",
          "select_vehicle:car_1#1",
          "stale_btn",
        )
        .map((buttonId) => ({ type: "button" as const, buttonId })),
    );

    const buildExtractionForInteractive = (inboundInteractive: InteractiveReply) => {
      if (inboundInteractive.buttonId === BOOKING_AGENT_BUTTON_ID.CHANGE_SEARCH) {
        return {
          intent: "ask_question" as const,
          draftPatch: {},
          question: "What would you like to change?",
          confidence: 1,
        };
      }
      if (inboundInteractive.buttonId === BOOKING_AGENT_BUTTON_ID.SHOW_ALTERNATIVES) {
        return {
          intent: "reject" as const,
          draftPatch: {},
          preferenceHint: "show_alternatives",
          confidence: 1,
        };
      }
      return { intent: "provide_info" as const, draftPatch: {}, confidence: 1 };
    };

    fc.assert(
      fc.property(
        STAGE_ARB,
        DRAFT_ARB,
        interactiveArb,
        fc.boolean(),
        (stage, draft, inboundInteractive, awaitingAlternativesConfirmation) => {
          const options = [buildVehicleOption({ id: "car_1" })];
          const state = buildState({
            stage,
            draft,
            availableOptions: options,
            lastShownOptions: options,
            selectedOption: stage === "confirming" ? options[0] : null,
            availableAddons:
              stage === "selecting_addons"
                ? [
                    {
                      id: "addon_1",
                      code: "WIFI",
                      name: "Wi-Fi",
                      description: null,
                      pricingUnit: "PER_BOOKING",
                      unitPrice: 5000,
                      currency: "NGN",
                    },
                  ]
                : [],
            addonSelectionIndex: 0,
            awaitingAlternativesConfirmation,
            inboundInteractive,
            extraction: buildExtractionForInteractive(inboundInteractive),
          });

          const decision = resolveRouteDecision(state);
          expect(validActions.has(decision.nextAction ?? "")).toBe(true);

          const interactiveId = inboundInteractive.buttonId ?? inboundInteractive.listRowId ?? "";
          if (stage === "presenting_options" && interactiveId.startsWith("photos:")) {
            expect(decision).toEqual({
              nextAction: BOOKING_AGENT_ACTIONS.RESPOND,
              stage: "presenting_options",
            });
          }

          if (
            stage === "collecting" &&
            !awaitingAlternativesConfirmation &&
            (interactiveId === BOOKING_AGENT_BUTTON_ID.SHOW_ALTERNATIVES ||
              interactiveId === BOOKING_AGENT_BUTTON_ID.CHANGE_SEARCH)
          ) {
            expect(decision).toEqual({ nextAction: BOOKING_AGENT_ACTIONS.RESPOND });
          }

          if (
            stage !== "collecting" &&
            (interactiveId.startsWith("vehicle_") ||
              interactiveId === BOOKING_AGENT_BUTTON_ID.DAY ||
              interactiveId === BOOKING_AGENT_BUTTON_ID.AIRPORT_PICKUP)
          ) {
            expect(decision.nextAction).toBe(BOOKING_AGENT_ACTIONS.RESPOND);
          }
        },
      ),
      { numRuns: 300 },
    );
  });

  it("getEligibleBookingTypes is never empty, hides Airport Pickup on street/multi-day drafts, and hides Night on daytime times", () => {
    const timeArb = fc.option(
      fc.constantFrom(
        "06:00",
        "09:00",
        "9:00 AM",
        "9am",
        "12:00 PM",
        "14:30",
        "19:59",
        "20:00",
        "23:00",
        "11:00 PM",
        "12:00 AM",
        "05:00",
        "invalid",
        "",
      ),
      { nil: undefined },
    );
    const daytimeSet = new Set(["06:00", "09:00", "9:00 AM", "9am", "12:00 PM", "14:30", "19:59"]);

    fc.assert(
      fc.property(
        fc.record(
          {
            pickupLocation: fc.option(
              fc.constantFrom(
                "6 Gerrard Road, Ikoyi",
                "Eko Hotel, Victoria Island",
                "Murtala Muhammed Airport",
                "MMIA Terminal 2",
                "   ",
              ),
              { nil: undefined },
            ),
            pickupDate: fc.option(fc.constantFrom("2026-12-20", ""), { nil: undefined }),
            dropoffDate: fc.option(fc.constantFrom("2026-12-20", "2026-12-22", ""), {
              nil: undefined,
            }),
            durationDays: fc.option(fc.integer({ min: 1, max: 5 }), { nil: undefined }),
            pickupTime: timeArb,
            flightNumber: fc.option(fc.constantFrom("BA75", "  "), { nil: undefined }),
          },
          { requiredKeys: [] },
        ),
        (draft) => {
          const eligible = getEligibleBookingTypes(draft);

          // Never empty, no duplicates, always includes DAY and FULL_DAY
          expect(eligible.length).toBeGreaterThanOrEqual(2);
          expect(eligible.length).toBeLessThanOrEqual(4);
          expect(new Set(eligible).size).toBe(eligible.length);
          expect(eligible).toContain("DAY");
          expect(eligible).toContain("FULL_DAY");

          // Daytime pickup times exclude NIGHT
          if (draft.pickupTime && daytimeSet.has(draft.pickupTime)) {
            expect(eligible).not.toContain("NIGHT");
          } else {
            expect(eligible).toContain("NIGHT");
          }

          // Street address or multi-day without a flight number excludes AIRPORT_PICKUP
          const hasFlight = Boolean(draft.flightNumber?.trim());
          const loc = draft.pickupLocation?.trim() ?? "";
          const hasStreetPickup = loc.length > 0 && !/\b(airport|mmia|mma|murtala)\b/i.test(loc);
          const isMultiDay =
            (draft.durationDays ?? 0) > 1 ||
            (draft.pickupDate === "2026-12-20" && draft.dropoffDate === "2026-12-22");

          if (!hasFlight && (hasStreetPickup || isMultiDay)) {
            expect(eligible).not.toContain("AIRPORT_PICKUP");
          } else {
            expect(eligible).toContain("AIRPORT_PICKUP");
          }
        },
      ),
      { numRuns: 300 },
    );
  });

  it("getWhatsAppHandoffMessage formats a clean wa.me link iff support digits exist and always keeps support email + RESET", () => {
    fc.assert(
      fc.property(fc.option(fc.string(), { nil: undefined }), (supportNumber) => {
        const message = getWhatsAppHandoffMessage(supportNumber);
        const expectedDigits = supportNumber?.replaceAll(/\D/g, "") ?? "";

        expect(message).toContain("support@tripdly.com");
        expect(message).toContain("RESET");

        if (expectedDigits.length > 0) {
          expect(message).toContain(`https://wa.me/${expectedDigits} `);
          expect(message).not.toContain("will reach out to you shortly");
        } else {
          expect(message).toContain("will reach out to you shortly");
          expect(message).not.toContain("https://wa.me/");
        }
      }),
      { numRuns: 300 },
    );
  });

  it("convertToExtractedParams strips ANY filters and picks exact datetimes iff bookingType is AIRPORT_PICKUP", () => {
    const anyOrBrandArb = fc.option(
      fc.constantFrom("ANY", "any", "Toyota", "Mercedes-Benz", "Prado", ""),
      { nil: undefined },
    );
    const vehicleOrAnyArb = fc.option(
      fc.constantFrom<BookingDraft["vehicleType"]>("ANY", "SUV", "SEDAN", "VAN"),
      { nil: undefined },
    );

    fc.assert(
      fc.property(
        fc.record(
          {
            bookingType: fc.option(
              fc.constantFrom<BookingDraft["bookingType"]>(
                "DAY",
                "NIGHT",
                "FULL_DAY",
                "AIRPORT_PICKUP",
              ),
              { nil: undefined },
            ),
            vehicleType: vehicleOrAnyArb,
            make: anyOrBrandArb,
            model: anyOrBrandArb,
            pickupDate: fc.option(fc.constant("2026-03-01"), { nil: undefined }),
            dropoffDate: fc.option(fc.constant("2026-03-02"), { nil: undefined }),
            pickupDateTime: fc.option(fc.constant("2026-03-01T14:40:00.000Z"), { nil: undefined }),
            dropoffDateTime: fc.option(fc.constant("2026-03-01T15:54:00.000Z"), { nil: undefined }),
          },
          { requiredKeys: [] },
        ),
        (draft) => {
          const params = convertToExtractedParams(draft);
          expect(params.vehicleType).toBe(
            draft.vehicleType === "ANY" ? undefined : draft.vehicleType,
          );
          expect(params.make).toBe(draft.make?.toUpperCase() === "ANY" ? undefined : draft.make);
          expect(params.model).toBe(draft.model?.toUpperCase() === "ANY" ? undefined : draft.model);

          if (draft.bookingType === "AIRPORT_PICKUP") {
            expect(params.from).toBe(draft.pickupDateTime ?? draft.pickupDate);
            expect(params.to).toBe(draft.dropoffDateTime ?? draft.dropoffDate);
          } else {
            expect(params.from).toBe(draft.pickupDate);
            expect(params.to).toBe(draft.dropoffDate);
          }
        },
      ),
      { numRuns: 250 },
    );
  });

  it("getBookingAgentServiceUnavailableMessage always embeds WEBSITE_URL and round-trips through classifier across URL changes", () => {
    const urlArb = fc.constantFrom(
      "https://tripdly.com",
      "https://hyre-web-development.tripdly.workers.dev",
      "https://staging.tripdly.com",
    );

    try {
      fc.assert(
        fc.property(urlArb, urlArb, (initialUrl, updatedUrl) => {
          vi.stubEnv("WEBSITE_URL", initialUrl);
          const first = getBookingAgentServiceUnavailableMessage();
          expect(first).toContain(initialUrl);
          expect(isBookingAgentServiceUnavailableMessage(first)).toBe(true);

          vi.stubEnv("WEBSITE_URL", updatedUrl);
          expect(isBookingAgentServiceUnavailableMessage(first)).toBe(true);
          expect(getBookingAgentServiceUnavailableMessage()).toContain(updatedUrl);
        }),
        { numRuns: 50 },
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
