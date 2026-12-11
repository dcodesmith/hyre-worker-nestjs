import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { getMissingRequiredFields } from "../booking-agent.helper";
import { resolveRouteDecision, resolveSelection } from "./booking-agent-router.policy";
import {
  isLikelyAffirmativeControl,
  isLikelyNegativeControl,
  isNoVehiclePreferenceControl,
  normalizeControlText,
} from "./control-intent.policy";
import { BOOKING_AGENT_ACTIONS, REQUIRED_SEARCH_FIELDS } from "./conversation.const";
import { buildState, buildVehicleOption } from "./conversation.factory";
import type { BookingDraft, BookingStage, UserIntent } from "./conversation.interface";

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
    pickupLocation: fc.option(fc.constantFrom("Eko Hotel, Victoria Island", "  "), {
      nil: undefined,
    }),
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

  it("normalizeControlText is idempotent and long messages never trigger short control matchers", () => {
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
});
