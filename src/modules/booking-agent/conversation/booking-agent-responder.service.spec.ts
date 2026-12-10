import { Test, TestingModule } from "@nestjs/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockPinoLoggerToken } from "@/testing/nest-pino-logger.mock";
import { OPENAI_SDK_CLIENT } from "../../openai-sdk/openai-sdk.tokens";
import { BookingAgentResponderService } from "./booking-agent-responder.service";
import {
  BOOKING_AGENT_BUTTON_ID,
  BOOKING_AGENT_RESPONSE_MAX_TOKENS,
  BOOKING_AGENT_RESPONSE_MODEL,
  getBookingAgentServiceUnavailableMessage,
} from "./conversation.const";
import { buildPricingPreview, buildState, buildVehicleOption } from "./conversation.factory";

describe("BookingAgentResponderService", () => {
  let moduleRef: TestingModule;
  let service: BookingAgentResponderService;
  let openaiMock: {
    chat: { completions: { create: ReturnType<typeof vi.fn> } };
  };

  beforeEach(async () => {
    vi.stubEnv("WEBSITE_URL", "https://tripdly.com");
    openaiMock = {
      chat: { completions: { create: vi.fn() } },
    };

    moduleRef = await Test.createTestingModule({
      providers: [
        BookingAgentResponderService,
        {
          provide: OPENAI_SDK_CLIENT,
          useValue: openaiMock,
        },
      ],
    })
      .useMocker(mockPinoLoggerToken)
      .compile();

    service = moduleRef.get(BookingAgentResponderService);
  });

  afterEach(async () => {
    await moduleRef?.close();
    vi.resetAllMocks();
    vi.unstubAllEnvs();
  });

  const completeDraft = {
    bookingType: "DAY" as const,
    pickupDate: "2026-03-01",
    dropoffDate: "2026-03-02",
    pickupTime: "09:00",
    pickupLocation: "Victoria Island, Lagos",
    dropoffLocation: "Victoria Island, Lagos",
    vehicleType: "SUV" as const,
  };

  describe("generateResponse", () => {
    it("throws on API error", async () => {
      openaiMock.chat.completions.create.mockRejectedValue(new Error("API timeout"));

      const state = buildState({ draft: completeDraft });

      await expect(service.generateResponse(state)).rejects.toThrow();
    });

    it("throws when the API response contains no text", async () => {
      openaiMock.chat.completions.create.mockResolvedValue({
        choices: [{ message: { content: "   " } }],
      });

      const state = buildState({ draft: completeDraft });

      await expect(service.generateResponse(state)).rejects.toThrow();
    });

    it("returns duration clarification without calling the model", async () => {
      const clarificationPrompt =
        "Do you want a Day booking for 2 days, or a Night booking for 2 nights?";
      const response = await service.generateResponse(
        buildState({
          extraction: {
            intent: "provide_info",
            draftPatch: { bookingType: "DAY" },
            clarificationPrompt,
            confidence: 0.9,
          },
        }),
      );

      expect(response.text).toBe(clarificationPrompt);
      expect(openaiMock.chat.completions.create).not.toHaveBeenCalled();
    });

    it("acknowledges reset before a duration clarification", async () => {
      const response = await service.generateResponse(
        buildState({
          extraction: {
            intent: "reset",
            draftPatch: {},
            clarificationPrompt:
              "Do you want a Day booking for 2 days, or a Night booking for 2 nights?",
            confidence: 1,
          },
        }),
      );

      expect(response.text).toContain("cleared your booking details");
      expect(openaiMock.chat.completions.create).not.toHaveBeenCalled();
    });

    it("includes conversation history in context", async () => {
      openaiMock.chat.completions.create.mockResolvedValue({
        choices: [{ message: { content: "Response" } }],
      });

      const state = buildState({
        draft: completeDraft,
        messages: [
          { role: "user", content: "Hi", timestamp: "2026-02-27T10:00:00Z" },
          { role: "assistant", content: "Hello!", timestamp: "2026-02-27T10:00:01Z" },
          { role: "user", content: "I need a car", timestamp: "2026-02-27T10:00:02Z" },
        ],
      });

      await service.generateResponse(state);

      expect(openaiMock.chat.completions.create).toHaveBeenCalledWith(
        expect.objectContaining({
          model: BOOKING_AGENT_RESPONSE_MODEL,
          max_tokens: BOOKING_AGENT_RESPONSE_MAX_TOKENS,
          messages: expect.arrayContaining([
            expect.objectContaining({ role: "system" }),
            expect.objectContaining({ role: "user", content: "Hi" }),
            expect.objectContaining({ role: "assistant", content: "Hello!" }),
            expect.objectContaining({
              role: "user",
              content: expect.stringContaining("I need a car"),
            }),
          ]),
        }),
        { timeout: 10_000, maxRetries: 1 },
      );
    });

    it("limits conversation history to last 6 messages", async () => {
      openaiMock.chat.completions.create.mockResolvedValue({
        choices: [{ message: { content: "Response" } }],
      });

      const messages = Array.from({ length: 10 }, (_, i) => ({
        role: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
        content: `Message ${i}`,
        timestamp: new Date().toISOString(),
      }));

      const state = buildState({ draft: completeDraft, messages });

      await service.generateResponse(state);

      const callArgs = openaiMock.chat.completions.create.mock.calls[0][0].messages;
      const messageRoles = callArgs.filter(
        (m: { role: string }) => m.role === "user" || m.role === "assistant",
      );
      expect(messageRoles.length).toBeLessThanOrEqual(8);
    });
  });

  describe("interactive payloads", () => {
    it("returns vehicle cards when presenting options", async () => {
      const options = [
        buildVehicleOption({
          id: "1",
          make: "Toyota",
          model: "Prado",
          estimatedTotalInclVat: 100000,
        }),
        buildVehicleOption({
          id: "2",
          make: "Lexus",
          model: "GX460",
          estimatedTotalInclVat: 150000,
        }),
      ];

      const state = buildState({
        stage: "presenting_options",
        availableOptions: options,
      });

      const response = await service.generateResponse(state);

      // presenting_options now returns fixed intro and vehicle cards instead of interactive list
      expect(response.text).toBe(
        "Here are your options! Tap Select on the one you'd like to book.",
      );
      expect(response.vehicleCards).toBeDefined();
      expect(response.vehicleCards).toHaveLength(2);
      expect(response.vehicleCards?.[0].vehicleId).toBe("1");
      expect(response.vehicleCards?.[1].vehicleId).toBe("2");
    });

    it("builds vehicle card captions with make, model, and year without Option n noise", async () => {
      const options = [buildVehicleOption({ make: "Mercedes-Benz", model: "S-Class", year: 2024 })];

      const state = buildState({
        stage: "presenting_options",
        availableOptions: options,
        draft: { bookingType: "DAY" },
      });

      const response = await service.generateResponse(state);

      expect(response.vehicleCards).toHaveLength(1);
      expect(response.vehicleCards?.[0].caption).toContain("*Mercedes-Benz S-Class 2024*");
      expect(response.vehicleCards?.[0].caption).not.toContain("Option 1");
      expect(response.vehicleCards?.[0].caption).toContain("₦150,000");
    });

    it("returns confirm/reject buttons when confirming selection", async () => {
      const state = buildState({
        stage: "confirming",
        selectedOption: buildVehicleOption(),
        draft: {
          bookingType: "DAY",
          pickupDate: "2026-03-01",
          durationDays: 2,
          pickupTime: "09:00",
          pickupLocation: "Victoria Island",
          dropoffLocation: "Lekki",
        },
      });

      const response = await service.generateResponse(state);

      // confirming stage now returns fixed booking summary with interactive buttons
      expect(response.text).toContain("Booking Summary");
      expect(response.text).toContain("Toyota Prado");
      expect(response.text).toContain("*🕐 Start:*");
      expect(response.text).toContain("*🏁 End:*");
      expect(response.text).toContain("1st Mar 2026");
      expect(response.text).toContain("2nd Mar 2026");
      expect(response.text).toContain("9:00 am");
      expect(response.text).toContain("9:00 pm");
      expect(response.text).toContain("Booked for:* 2 days");
      expect(response.interactive?.type).toBe("buttons");
      if (response.interactive?.type === "buttons") {
        expect(response.interactive.buttons).toHaveLength(3);
        expect(response.interactive.buttons[0].id).toBe("confirm");
        expect(response.interactive.buttons[1].id).toBe("change_details");
        expect(response.interactive.buttons[2].id).toBe("show_others");
      }
    });

    it("shows exact airport pickup and dropoff datetimes in the confirmation summary", async () => {
      const response = await service.generateResponse(
        buildState({
          stage: "confirming",
          selectedOption: buildVehicleOption(),
          draft: {
            bookingType: "AIRPORT_PICKUP",
            pickupDate: "2026-03-01",
            pickupDateTime: "2026-03-01T14:40:00.000Z",
            dropoffDateTime: "2026-03-01T15:54:00.000Z",
            pickupTime: "15:40",
            pickupLocation: "Murtala Muhammed International Airport, Lagos",
            dropoffLocation: "Victoria Island, Lagos",
            durationDays: 3,
          },
        }),
      );

      expect(response.text).toContain("*🕐 Pickup:* 1st Mar 2026, 3:40 pm");
      expect(response.text).toContain("*🏁 Estimated drop-off:* 1st Mar 2026, 4:54 pm");
      expect(response.text).not.toContain("Booked for");
    });

    it("prompts for current change details and rejects a stale button", async () => {
      const extraction = {
        intent: "ask_question" as const,
        draftPatch: {},
        question: "What would you like to change?",
        confidence: 1,
      };
      const inboundInteractive = {
        type: "button" as const,
        buttonId: BOOKING_AGENT_BUTTON_ID.CHANGE_DETAILS,
      };
      const currentResponse = await service.generateResponse(
        buildState({ stage: "confirming", extraction, inboundInteractive }),
      );
      const staleResponse = await service.generateResponse(
        buildState({
          stage: "collecting",
          extraction,
          inboundInteractive,
        }),
      );

      expect(currentResponse.text).toBe("What would you like to change?");
      expect(staleResponse.text).toBe(
        "That change option is no longer active. Please continue from here.",
      );
    });

    it("uses the authoritative quote breakdown when a final price is ready", async () => {
      const response = await service.generateResponse(
        buildState({
          stage: "confirming",
          selectedOption: buildVehicleOption(),
          draft: {
            bookingType: "DAY",
            pickupDate: "2026-03-01",
            pickupTime: "09:00",
            dropoffDate: "2026-03-01",
            pickupLocation: "Victoria Island",
          },
          pricingPreview: buildPricingPreview({
            baseTotal: 140000,
            addonTotal: 5000,
            addons: [
              {
                id: "addon-wifi",
                code: "WIFI",
                name: "Wi-Fi",
                pricingUnit: "PER_BOOKING",
                unitPrice: 5000,
                quantity: 1,
                totalPrice: 5000,
              },
            ],
            fuelUpgradeCost: 8000,
            creditsUsed: 4000,
            vatAmount: 11250,
            totalAmount: 160250,
          }),
        }),
      );

      expect(response.text).toContain("Final Booking Quote");
      expect(response.text).toContain("Wi-Fi");
      expect(response.text).toContain("Fuel upgrade");
      expect(response.text).toContain("Credits applied");
      expect(response.text).toContain("160,250");
      expect(response.interactive?.type).toBe("buttons");
      if (response.interactive?.type === "buttons") {
        expect(response.interactive.buttons[0].id).toBe(BOOKING_AGENT_BUTTON_ID.CONFIRM);
      }
    });

    it("offers add, skip, and skip-all buttons for the current add-on", async () => {
      const response = await service.generateResponse(
        buildState({
          stage: "selecting_addons",
          availableAddons: [
            {
              id: "addon-wifi",
              code: "WIFI",
              name: "Wi-Fi",
              description: "Hotspot",
              pricingUnit: "PER_BOOKING",
              unitPrice: 5000,
              currency: "NGN",
            },
          ],
          addonSelectionIndex: 0,
        }),
      );

      expect(response.text).toContain("Wi-Fi");
      expect(response.interactive?.type).toBe("buttons");
      if (response.interactive?.type === "buttons") {
        expect(response.interactive.buttons.map((button) => button.id)).toEqual([
          "addon_add:addon-wifi",
          "addon_skip:addon-wifi",
          BOOKING_AGENT_BUTTON_ID.ADDON_SKIP_ALL,
        ]);
      }
    });

    it("offers fuel and exact credit choices", async () => {
      const fuel = await service.generateResponse(
        buildState({
          stage: "selecting_fuel",
          pricingPreview: buildPricingPreview({ fuelUpgradeCost: 8000 }),
        }),
      );
      const credits = await service.generateResponse(
        buildState({
          stage: "selecting_credits",
          pricingPreview: buildPricingPreview({ creditsApplicable: 4000 }),
        }),
      );

      expect(fuel.interactive?.type).toBe("buttons");
      if (fuel.interactive?.type === "buttons") {
        expect(fuel.interactive.buttons.map((button) => button.id)).toEqual([
          BOOKING_AGENT_BUTTON_ID.FUEL_APPLY,
          BOOKING_AGENT_BUTTON_ID.FUEL_SKIP,
        ]);
      }
      expect(credits.text).toContain("4,000");
      expect(credits.interactive?.type).toBe("buttons");
      if (credits.interactive?.type === "buttons") {
        expect(credits.interactive.buttons.map((button) => button.id)).toEqual([
          BOOKING_AGENT_BUTTON_ID.CREDITS_APPLY,
          BOOKING_AGENT_BUTTON_ID.CREDITS_SKIP,
        ]);
      }
    });

    it("derives duration from dates when durationDays is not present", async () => {
      const state = buildState({
        stage: "confirming",
        selectedOption: buildVehicleOption(),
        draft: {
          bookingType: "FULL_DAY",
          pickupDate: "2026-04-04",
          dropoffDate: "2026-04-10",
          pickupTime: "06:30",
          pickupLocation: "Murtala Muhammad international airport",
          dropoffLocation: "256 Kofo Abayoki Street",
        },
      });

      const response = await service.generateResponse(state);

      expect(response.text).toContain("*🕐 Start:*");
      expect(response.text).toContain("*🏁 End:*");
      expect(response.text).toContain("6:30 am");
      expect(response.text).toContain("10th Apr 2026");
      expect(response.text).toContain("Booked for:* 6 days");
    });

    it("derives DAY duration from canonical leg count when durationDays is not present", async () => {
      const state = buildState({
        stage: "confirming",
        selectedOption: buildVehicleOption(),
        draft: {
          bookingType: "DAY",
          pickupDate: "2026-04-04",
          dropoffDate: "2026-04-10",
          pickupTime: "09:00",
          pickupLocation: "Victoria Island",
          dropoffLocation: "Lekki",
        },
      });

      const response = await service.generateResponse(state);

      expect(response.text).toContain("Booked for:* 7 days");
    });

    it("shows durationDays for DAY bookings when dropoffDate is present", async () => {
      const state = buildState({
        stage: "confirming",
        selectedOption: buildVehicleOption(),
        draft: {
          bookingType: "DAY",
          pickupDate: "2026-03-05",
          dropoffDate: "2026-03-09",
          durationDays: 5,
          pickupTime: "09:00",
          pickupLocation: "Lekki",
          dropoffLocation: "Lekki",
        },
      });

      const response = await service.generateResponse(state);

      expect(response.text).toContain("Booked for:* 5 days");
    });

    it("uses nights wording for NIGHT booking type", async () => {
      const state = buildState({
        stage: "confirming",
        selectedOption: buildVehicleOption(),
        draft: {
          bookingType: "NIGHT",
          pickupDate: "2026-04-05",
          durationDays: 1,
          pickupTime: "23:00",
          pickupLocation: "Victoria Island",
          dropoffLocation: "Lekki",
        },
      });

      const response = await service.generateResponse(state);

      expect(response.text).toContain("Booked for:* 1 night");
    });

    it("returns retry and agent buttons when confirming has booking error", async () => {
      const state = buildState({
        stage: "confirming",
        error:
          "I couldn't create your booking just now. Please try again or type AGENT to speak with someone.",
        selectedOption: buildVehicleOption(),
        draft: {
          bookingType: "DAY",
          pickupDate: "2026-03-01",
          pickupTime: "09:00",
          pickupLocation: "Victoria Island",
          dropoffLocation: "Lekki",
        },
      });

      const response = await service.generateResponse(state);

      expect(response.text).toContain("I couldn't create your booking just now");
      expect(response.text).not.toContain("Reason:");
      expect(response.interactive?.type).toBe("buttons");
      if (response.interactive?.type === "buttons") {
        expect(response.interactive.buttons[0].id).toBe("retry_booking");
        expect(response.interactive.buttons[1].id).toBe("show_others");
        expect(response.interactive.buttons[2].id).toBe("agent");
      }
    });

    it("asks for clarification on low-confidence bare cancel during confirming", async () => {
      const state = buildState({
        stage: "confirming",
        inboundMessage: "cancel",
        selectedOption: buildVehicleOption(),
        extraction: { intent: "cancel", draftPatch: {}, confidence: 0.6 },
        draft: {
          bookingType: "DAY",
          pickupDate: "2026-03-01",
          pickupTime: "09:00",
          pickupLocation: "Victoria Island",
          dropoffLocation: "Lekki",
        },
      });

      const response = await service.generateResponse(state);

      expect(response.text).toContain("cancel this booking request entirely");
      expect(response.interactive?.type).toBe("buttons");
      if (response.interactive?.type === "buttons") {
        expect(response.interactive.buttons).toHaveLength(2);
        expect(response.interactive.buttons[0].id).toBe("cancel");
        expect(response.interactive.buttons[1].id).toBe("show_others");
      }
      expect(openaiMock.chat.completions.create).not.toHaveBeenCalled();
    });

    it("prepends availability fallback message when presenting refreshed options", async () => {
      const options = [buildVehicleOption({ id: "2", make: "Lexus", model: "LX570" })];

      const state = buildState({
        stage: "presenting_options",
        statusMessage:
          "That vehicle is no longer available for your selected date and time. Here are some alternatives.",
        availableOptions: options,
      });

      const response = await service.generateResponse(state);

      expect(response.text).toContain("no longer available");
      expect(response.text).toContain("Here are your options");
      expect(response.vehicleCards).toHaveLength(1);
    });

    it("returns payment stage buttons", async () => {
      openaiMock.chat.completions.create.mockResolvedValue({
        choices: [{ message: { content: "Payment pending" } }],
      });

      const state = buildState({
        stage: "awaiting_payment",
      });

      const response = await service.generateResponse(state);

      expect(response.interactive?.type).toBe("buttons");
      if (response.interactive?.type === "buttons") {
        expect(response.interactive.buttons).toHaveLength(2);
        expect(response.interactive.buttons[0].id).toBe("cancel");
        expect(response.interactive.buttons[1].id).toBe("agent");
      }
    });

    it("returns deterministic awaiting payment response with controls when payment link exists", async () => {
      const state = buildState({
        stage: "awaiting_payment",
        paymentLink: "https://pay.example.com/invoice/123",
      });

      const response = await service.generateResponse(state);

      expect(response.text).toContain("Booking Created");
      expect(response.text).toContain("Complete your payment to confirm booking");
      expect(response.text).not.toMatch(/reserved/i);
      expect(response.text).not.toMatch(/HOLD ACTIVE/i);
      expect(response.interactive?.type).toBe("buttons");
      if (response.interactive?.type === "buttons") {
        expect(response.interactive.buttons).toHaveLength(2);
        expect(response.interactive.buttons[0].id).toBe("cancel");
        expect(response.interactive.buttons[1].id).toBe("agent");
      }
      expect(openaiMock.chat.completions.create).not.toHaveBeenCalled();
    });

    it("includes a reserved-until line when the payment hold has an expiry", async () => {
      const state = buildState({
        stage: "awaiting_payment",
        paymentLink: "https://pay.example.com/invoice/123",
        holdExpiresAt: "2026-03-01T15:30:00.000Z",
      });

      const response = await service.generateResponse(state);

      expect(response.text).toContain(
        "Your vehicle is reserved until *1st Mar 2026 at 4:30 pm (Lagos time)*",
      );
      expect(response.text).toContain("Please pay before then.");
      expect(response.text).not.toMatch(/HOLD ACTIVE/i);
      expect(openaiMock.chat.completions.create).not.toHaveBeenCalled();
    });

    it("returns booking service list when collecting without booking type", async () => {
      const state = buildState({
        stage: "collecting",
        draft: { pickupLocation: "Lagos" },
      });

      const response = await service.generateResponse(state);

      expect(response.interactive?.type).toBe("list");
      if (response.interactive?.type === "list") {
        expect(response.interactive.buttonText).toBe("Choose Service");
        expect(response.interactive.sections[0]?.rows.map((row) => row.id)).toEqual([
          "day",
          "night",
          "fullday",
          "airport_pickup",
        ]);
      }
    });

    it("returns vehicle type list when booking type is set but vehicle type is missing", async () => {
      const state = buildState({
        stage: "collecting",
        draft: { bookingType: "DAY" },
      });

      const response = await service.generateResponse(state);

      expect(response.interactive?.type).toBe("list");
      if (response.interactive?.type === "list") {
        expect(response.interactive.buttonText).toBe("Choose Vehicle");
        expect(response.interactive.sections[0]?.rows.map((row) => row.id)).toEqual([
          "vehicle_suv",
          "vehicle_sedan",
          "vehicle_crossover",
          "vehicle_van",
          "vehicle_any",
        ]);
      }
    });

    it("returns collecting status message deterministically without LLM call", async () => {
      const state = buildState({
        stage: "collecting",
        statusMessage:
          "That vehicle is no longer available for your selected date and time. Please adjust your date, booking type, or vehicle preference.",
        availableOptions: [],
      });

      const response = await service.generateResponse(state);

      expect(response.text).toContain("no longer available");
      expect(openaiMock.chat.completions.create).not.toHaveBeenCalled();
    });

    it("returns collecting location guidance from statusMessage without LLM call", async () => {
      const state = buildState({
        stage: "collecting",
        statusMessage:
          'I couldn\'t find an exact match for "Xyzzyville". Please share a more specific pickup location.',
        availableOptions: [],
      });

      const response = await service.generateResponse(state);

      expect(response.text).toContain("Xyzzyville");
      expect(response.text).toContain("more specific pickup location");
      expect(openaiMock.chat.completions.create).not.toHaveBeenCalled();
    });

    it("returns greeting error deterministically without LLM call", async () => {
      const state = buildState({
        stage: "greeting",
        error: getBookingAgentServiceUnavailableMessage(),
        availableOptions: [],
      });

      const response = await service.generateResponse(state);

      expect(response.text).toBe(getBookingAgentServiceUnavailableMessage());
      expect(openaiMock.chat.completions.create).not.toHaveBeenCalled();
    });

    it("returns greeting outage text even when options are still present", async () => {
      const state = buildState({
        stage: "greeting",
        error: getBookingAgentServiceUnavailableMessage(),
        availableOptions: [buildVehicleOption()],
      });

      const response = await service.generateResponse(state);

      expect(response.text).toBe(getBookingAgentServiceUnavailableMessage());
      expect(response.text).not.toContain("Here are your options");
      expect(openaiMock.chat.completions.create).not.toHaveBeenCalled();
    });

    it("service-unavailable override: prefers system error over statusMessage", async () => {
      // generateResponse should prioritize the state's system error over statusMessage.
      const state = buildState({
        stage: "greeting",
        error: getBookingAgentServiceUnavailableMessage(),
        statusMessage: "What type of vehicle would you prefer?",
        availableOptions: [],
      });

      const response = await service.generateResponse(state);

      expect(response.text).toBe(getBookingAgentServiceUnavailableMessage());
      expect(response.text).not.toBe("What type of vehicle would you prefer?");
      expect(openaiMock.chat.completions.create).not.toHaveBeenCalled();
    });

    it("keeps confirming retry/agent actions for service-unavailable booking error", async () => {
      const state = buildState({
        stage: "confirming",
        error: getBookingAgentServiceUnavailableMessage(),
        selectedOption: buildVehicleOption(),
        availableOptions: [],
        draft: {
          bookingType: "DAY",
          pickupDate: "2026-03-01",
          pickupTime: "09:00",
          pickupLocation: "Victoria Island",
          dropoffLocation: "Lekki",
        },
      });

      const response = await service.generateResponse(state);

      expect(response.text).toContain(getBookingAgentServiceUnavailableMessage());
      expect(response.text).toContain("Would you like me to try again or connect you to an agent?");
      expect(response.interactive?.type).toBe("buttons");
      if (response.interactive?.type === "buttons") {
        expect(response.interactive.buttons[0].id).toBe("retry_booking");
        expect(response.interactive.buttons[1].id).toBe("show_others");
        expect(response.interactive.buttons[2].id).toBe("agent");
      }
      expect(openaiMock.chat.completions.create).not.toHaveBeenCalled();
    });

    it("returns no interactive when both booking type and vehicle type are set", async () => {
      const state = buildState({
        stage: "collecting",
        draft: { bookingType: "DAY", vehicleType: "SUV" },
      });

      const response = await service.generateResponse(state);

      expect(response.interactive).toBeUndefined();
    });

    it("uses the model welcome response for greeting stage", async () => {
      openaiMock.chat.completions.create.mockResolvedValue({
        choices: [{ message: { content: "Hello!" } }],
      });

      const state = buildState({
        stage: "greeting",
      });

      const response = await service.generateResponse(state);

      expect(response.text).toBe("Hello!");
      expect(response.interactive).toBeUndefined();
      expect(openaiMock.chat.completions.create).toHaveBeenCalledOnce();
    });

    it("returns no interactive for empty options in presenting_options", async () => {
      openaiMock.chat.completions.create.mockResolvedValue({
        choices: [{ message: { content: "No vehicles found" } }],
      });

      const state = buildState({
        stage: "presenting_options",
        availableOptions: [],
      });

      const response = await service.generateResponse(state);

      expect(response.interactive).toBeUndefined();
    });

    it("returns no interactive for confirming without selection", async () => {
      openaiMock.chat.completions.create.mockResolvedValue({
        choices: [{ message: { content: "Please select an option first" } }],
      });

      const state = buildState({
        stage: "confirming",
        selectedOption: null,
      });

      const response = await service.generateResponse(state);

      expect(response.interactive).toBeUndefined();
    });

    it("limits list options to 10 items", async () => {
      openaiMock.chat.completions.create.mockResolvedValue({
        choices: [{ message: { content: "Many options:" } }],
      });

      const options = Array.from({ length: 15 }, (_, i) =>
        buildVehicleOption({ id: `v${i}`, make: `Make${i}` }),
      );

      const state = buildState({
        stage: "presenting_options",
        availableOptions: options,
      });

      const response = await service.generateResponse(state);

      expect(response.interactive).toBeUndefined();
    });
  });

  describe("context building", () => {
    it("includes draft info in context", async () => {
      openaiMock.chat.completions.create.mockResolvedValue({
        choices: [{ message: { content: "Got it" } }],
      });

      const state = buildState({
        draft: completeDraft,
      });

      await service.generateResponse(state);

      const callArgs = openaiMock.chat.completions.create.mock.calls[0][0].messages;
      const userContext = callArgs.find((m: { role: string }) => m.role === "user");
      expect(userContext.content).toContain("DAY");
      expect(userContext.content).toContain("2026-03-01");
      expect(userContext.content).toContain("Victoria Island");
    });

    it("includes extraction intent in context", async () => {
      openaiMock.chat.completions.create.mockResolvedValue({
        choices: [{ message: { content: "Let me help" } }],
      });

      const state = buildState({
        draft: completeDraft,
        extraction: {
          intent: "ask_question",
          draftPatch: {},
          question: "Is fuel included?",
          confidence: 0.9,
        },
      });

      await service.generateResponse(state);

      const callArgs = openaiMock.chat.completions.create.mock.calls[0][0].messages;
      const userContext = callArgs.find((m: { role: string }) => m.role === "user");
      expect(userContext.content).toContain("ask_question");
      expect(userContext.content).toContain("USER QUESTION: Is fuel included?");
    });

    it("includes available options in context", async () => {
      openaiMock.chat.completions.create.mockResolvedValue({
        choices: [{ message: { content: "Here are options" } }],
      });

      const options = [
        buildVehicleOption({ make: "Toyota", model: "Prado", estimatedTotalInclVat: 100000 }),
      ];

      const state = buildState({
        draft: completeDraft,
        availableOptions: options,
      });

      await service.generateResponse(state);

      const callArgs = openaiMock.chat.completions.create.mock.calls[0][0].messages;
      const userContext = callArgs.find((m: { role: string }) => m.role === "user");
      expect(userContext.content).toContain("Toyota Prado");
      expect(userContext.content).toContain("100,000");
    });

    it("includes turn count in context", async () => {
      openaiMock.chat.completions.create.mockResolvedValue({
        choices: [{ message: { content: "Response" } }],
      });

      const state = buildState({ draft: completeDraft, turnCount: 5 });

      await service.generateResponse(state);

      const callArgs = openaiMock.chat.completions.create.mock.calls[0][0].messages;
      const userContext = callArgs.find((m: { role: string }) => m.role === "user");
      expect(userContext.content).toContain("TURN: 5");
    });
  });

  describe("missing fields fallback", () => {
    it("returns deterministic response when collecting with missing fields", async () => {
      const state = buildState({
        stage: "collecting",
        draft: {
          bookingType: "DAY",
          vehicleType: "SUV",
        },
      });

      const response = await service.generateResponse(state);

      expect(response.text).toContain("To search for available vehicles");
      expect(response.text).toContain("pickup date");
      expect(response.text).toContain("pickup location");
      expect(openaiMock.chat.completions.create).not.toHaveBeenCalled();
    });

    it("returns deterministic response for airport pickup with missing fields", async () => {
      const state = buildState({
        stage: "collecting",
        draft: {
          bookingType: "AIRPORT_PICKUP",
          vehicleType: "SUV",
        },
      });

      const response = await service.generateResponse(state);

      expect(response.text).toContain("To search for available vehicles");
      expect(response.text).toContain("flight date");
      expect(response.text).toContain("flight number");
      expect(response.text).toContain("destination address");
      expect(openaiMock.chat.completions.create).not.toHaveBeenCalled();
    });

    it("asks for the flight number when it is the only missing airport field", async () => {
      const response = await service.generateResponse(
        buildState({
          stage: "collecting",
          draft: {
            bookingType: "AIRPORT_PICKUP",
            vehicleType: "SUV",
            pickupDate: "2026-10-30",
            dropoffLocation: "Lekki",
          },
        }),
      );

      expect(response.text).toContain("flight number");
      expect(openaiMock.chat.completions.create).not.toHaveBeenCalled();
    });

    it("does not trigger fallback when all required fields are present", async () => {
      openaiMock.chat.completions.create.mockResolvedValue({
        choices: [{ message: { content: "Response from OpenAI" } }],
      });

      const state = buildState({
        stage: "collecting",
        draft: completeDraft,
      });

      const response = await service.generateResponse(state);

      expect(openaiMock.chat.completions.create).toHaveBeenCalled();
      expect(response.text).toBe("Response from OpenAI");
    });

    it("includes booking service list when collecting without booking type", async () => {
      const state = buildState({
        stage: "collecting",
        draft: {},
      });

      const response = await service.generateResponse(state);

      expect(response.interactive?.type).toBe("list");
      if (response.interactive?.type === "list") {
        expect(response.interactive.sections[0]?.rows.map((row) => row.id)).toEqual([
          "day",
          "night",
          "fullday",
          "airport_pickup",
        ]);
      }
    });

    it("prevents hallucinating a search when fields are missing (airport pickup bug scenario)", async () => {
      const state = buildState({
        stage: "collecting",
        draft: {
          vehicleType: "SUV",
        },
        inboundMessage: "SUV",
        extraction: {
          intent: "provide_info",
          draftPatch: { vehicleType: "SUV" },
          confidence: 0.9,
        },
      });

      const response = await service.generateResponse(state);

      expect(response.text).not.toContain("One moment");
      expect(response.text).not.toContain("checking flight");
      expect(response.text).not.toContain("searching");
      expect(response.text).toContain("To search for available vehicles");
      expect(openaiMock.chat.completions.create).not.toHaveBeenCalled();
    });
  });
});
