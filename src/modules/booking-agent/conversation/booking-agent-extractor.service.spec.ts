import { Test, TestingModule } from "@nestjs/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockPinoLoggerToken } from "@/testing/nest-pino-logger.mock";
import { OPENAI_SDK_CLIENT } from "../../openai-sdk/openai-sdk.tokens";
import { BookingAgentExtractorService } from "./booking-agent-extractor.service";
import { buildState, buildVehicleOption } from "./conversation.factory";
import type { InteractiveReply } from "./conversation.interface";

describe("BookingAgentExtractorService", () => {
  let moduleRef: TestingModule;
  let service: BookingAgentExtractorService;
  let openaiMock: {
    chat: { completions: { create: ReturnType<typeof vi.fn> } };
  };

  beforeEach(async () => {
    openaiMock = {
      chat: { completions: { create: vi.fn() } },
    };

    moduleRef = await Test.createTestingModule({
      providers: [
        BookingAgentExtractorService,
        {
          provide: OPENAI_SDK_CLIENT,
          useValue: openaiMock,
        },
      ],
    })
      .useMocker(mockPinoLoggerToken)
      .compile();

    service = moduleRef.get(BookingAgentExtractorService);
  });

  afterEach(async () => {
    await moduleRef?.close();
    vi.resetAllMocks();
    vi.useRealTimers();
  });

  describe("extract - interactive replies", () => {
    it("handles raw vehicle ID button from Content Template", async () => {
      const vehicle = buildVehicleOption({
        id: "01994a1d-4263-7000-8000-000000000001",
        make: "Land Rover",
        model: "Range Rover",
        color: "white",
      });
      const interactive: InteractiveReply = {
        type: "button",
        buttonId: "01994a1d-4263-7000-8000-000000000001",
        title: "Select",
      };
      const state = buildState({
        inboundInteractive: interactive,
        lastShownOptions: [vehicle],
      });

      const result = await service.extract(state);

      expect(result.intent).toBe("select_option");
      expect(result.selectionHint).toBe("01994a1d-4263-7000-8000-000000000001");
      expect(result.draftPatch.make).toBe("Land Rover");
      expect(result.draftPatch.model).toBe("Range Rover");
      expect(result.draftPatch.color).toBe("white");
      expect(result.confidence).toBe(1);
    });

    it("returns unknown for select_vehicle button with nonexistent vehicle", async () => {
      const interactive: InteractiveReply = {
        type: "button",
        buttonId: "select_vehicle:nonexistent",
      };
      const state = buildState({
        inboundInteractive: interactive,
        lastShownOptions: [buildVehicleOption()],
      });

      const result = await service.extract(state);

      expect(result.intent).toBe("unknown");
    });

    it("returns unknown for unrecognized list selection", async () => {
      const interactive: InteractiveReply = {
        type: "list_reply",
        listRowId: "vehicle:nonexistent",
      };
      const state = buildState({
        inboundInteractive: interactive,
        lastShownOptions: [buildVehicleOption()],
      });

      const result = await service.extract(state);

      expect(result.intent).toBe("unknown");
      expect(result.confidence).toBe(0.5);
    });

    it("handles vehicle with undefined color", async () => {
      const vehicle = buildVehicleOption({ id: "veh_1", color: undefined });
      const interactive: InteractiveReply = {
        type: "list_reply",
        listRowId: "vehicle:veh_1",
      };
      const state = buildState({
        inboundInteractive: interactive,
        lastShownOptions: [vehicle],
      });

      const result = await service.extract(state);

      expect(result.intent).toBe("select_option");
      expect(result.draftPatch.color).toBeUndefined();
    });
  });

  describe("extract - text messages", () => {
    it.each([
      {
        name: "confirm intent in confirming stage",
        inboundMessage: "yes",
        intent: "confirm",
        confidence: 1,
      },
      {
        name: "reject intent in confirming stage",
        inboundMessage: "no",
        intent: "reject",
        confidence: 1,
      },
      {
        name: "confirm intent for conversational affirmative message",
        inboundMessage: "yes please, go ahead",
        intent: "confirm",
        confidence: 1,
      },
      {
        name: "reject intent for conversational negative message",
        inboundMessage: "no, show me another option",
        intent: "reject",
        confidence: 1,
      },
      {
        name: "low-confidence cancel intent for bare cancel",
        inboundMessage: "cancel",
        intent: "cancel",
        confidence: 0.6,
      },
    ] as const)(
      "uses deterministic $name without LLM call",
      async ({ inboundMessage, intent, confidence }) => {
        const state = buildState({
          inboundMessage,
          stage: "confirming",
        });

        const result = await service.extract(state);

        expect(result.intent).toBe(intent);
        expect(result.confidence).toBe(confidence);
        expect(openaiMock.chat.completions.create).not.toHaveBeenCalled();
      },
    );

    it.each([
      {
        name: "standard booking",
        inboundMessage: "Hi, I need an SUV day booking tomorrow at 9am from Ikoyi to Lekki",
        draftPatch: {
          bookingType: "DAY" as const,
          vehicleType: "SUV" as const,
          pickupDate: "2026-10-30",
          pickupTime: "09:00",
          pickupLocation: "Ikoyi",
          dropoffDate: "2026-10-30",
          dropoffLocation: "Lekki",
        },
      },
      {
        name: "airport booking",
        inboundMessage: "Hi, I need an SUV from the airport tomorrow, flight BA75, to Lekki",
        draftPatch: {
          bookingType: "AIRPORT_PICKUP" as const,
          vehicleType: "SUV" as const,
          pickupDate: "2026-10-30",
          flightNumber: "BA75",
          dropoffLocation: "Lekki",
        },
      },
    ])(
      "keeps details when a $name is mislabeled as greeting",
      async ({ inboundMessage, draftPatch }) => {
        openaiMock.chat.completions.create.mockResolvedValue({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  intent: "greeting",
                  draftPatch,
                  confidence: 0.8,
                }),
              },
            },
          ],
        });

        const result = await service.extract(buildState({ inboundMessage }));

        expect(result.intent).toBe("provide_info");
        expect(result.draftPatch).toEqual(draftPatch);
        expect(openaiMock.chat.completions.create).toHaveBeenCalledOnce();
      },
    );

    it("retries the incident airport extraction when booking type is omitted", async () => {
      openaiMock.chat.completions.create
        .mockResolvedValueOnce({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  intent: "greeting",
                  draftPatch: { flightNumber: "BA75" },
                  confidence: 0.3,
                }),
              },
            },
          ],
        })
        .mockResolvedValueOnce({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  intent: "provide_info",
                  draftPatch: {
                    bookingType: "AIRPORT_PICKUP",
                    pickupDate: "2026-10-30",
                    flightNumber: "BA75",
                    dropoffLocation: "Mason Apartments, Ikoyi",
                  },
                  confidence: 0.95,
                }),
              },
            },
          ],
        });

      const result = await service.extract(
        buildState({
          inboundMessage:
            "airport pickup for tomorrow, flight BA75, going to Mason Apartments, Ikoyi",
        }),
      );

      expect(result.intent).toBe("provide_info");
      expect(result.draftPatch).toEqual({
        bookingType: "AIRPORT_PICKUP",
        pickupDate: "2026-10-30",
        flightNumber: "BA75",
        dropoffLocation: "Mason Apartments, Ikoyi",
      });
      expect(result.draftPatch.pickupLocation).toBeUndefined();
      expect(result.draftPatch.pickupTime).toBeUndefined();
      expect(openaiMock.chat.completions.create).toHaveBeenCalledTimes(2);
      expect(openaiMock.chat.completions.create.mock.calls[1][0].messages[0]?.content).toContain(
        "extraction was incomplete",
      );
    });

    it("uses the initial extraction when the airport retry fails", async () => {
      openaiMock.chat.completions.create
        .mockResolvedValueOnce({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  intent: "provide_info",
                  draftPatch: { flightNumber: "BA75" },
                  confidence: 0.7,
                }),
              },
            },
          ],
        })
        .mockRejectedValueOnce(new Error("retry unavailable"));

      const result = await service.extract(
        buildState({
          inboundMessage: "airport pickup, flight BA75",
        }),
      );

      expect(result.intent).toBe("provide_info");
      expect(result.draftPatch).toEqual({ flightNumber: "BA75" });
      expect(openaiMock.chat.completions.create).toHaveBeenCalledTimes(2);
    });

    it("retries an airport extraction when the flight number is still missing", async () => {
      const incompleteExtraction = {
        intent: "provide_info",
        draftPatch: {
          bookingType: "AIRPORT_PICKUP",
          pickupDate: "2026-10-30",
          vehicleType: "SUV",
          dropoffLocation: "Lekki",
        },
        confidence: 0.9,
      };
      openaiMock.chat.completions.create
        .mockResolvedValueOnce({
          choices: [{ message: { content: JSON.stringify(incompleteExtraction) } }],
        })
        .mockResolvedValueOnce({
          choices: [{ message: { content: JSON.stringify(incompleteExtraction) } }],
        });

      const result = await service.extract(
        buildState({
          inboundMessage: "Airport pickup tomorrow in an SUV to Lekki",
        }),
      );

      expect(result.draftPatch.bookingType).toBe("AIRPORT_PICKUP");
      expect(result.draftPatch.flightNumber).toBeUndefined();
      expect(openaiMock.chat.completions.create).toHaveBeenCalledTimes(2);
    });

    it("preserves an explicit day booking from the airport without retrying", async () => {
      openaiMock.chat.completions.create.mockResolvedValue({
        choices: [
          {
            message: {
              content: JSON.stringify({
                intent: "provide_info",
                draftPatch: {
                  bookingType: "DAY",
                  pickupDate: "2026-10-30",
                  pickupTime: "09:00",
                  pickupLocation: "Murtala Muhammed International Airport",
                },
                confidence: 0.95,
              }),
            },
          },
        ],
      });

      const result = await service.extract(
        buildState({
          inboundMessage: "Day booking from the airport tomorrow at 9am",
        }),
      );

      expect(result.intent).toBe("provide_info");
      expect(result.draftPatch.bookingType).toBe("DAY");
      expect(result.draftPatch.pickupTime).toBe("09:00");
      expect(result.draftPatch.pickupLocation).toBe("Murtala Muhammed International Airport");
      expect(openaiMock.chat.completions.create).toHaveBeenCalledOnce();
    });

    it("does not retry airport control intents", async () => {
      openaiMock.chat.completions.create.mockResolvedValue({
        choices: [
          {
            message: {
              content: JSON.stringify({
                intent: "cancel",
                draftPatch: {},
                confidence: 0.95,
              }),
            },
          },
        ],
      });

      const result = await service.extract(
        buildState({ inboundMessage: "Cancel the airport pickup" }),
      );

      expect(result.intent).toBe("cancel");
      expect(openaiMock.chat.completions.create).toHaveBeenCalledOnce();
    });

    it("does not override an explicit model correction away from airport pickup", async () => {
      openaiMock.chat.completions.create.mockResolvedValue({
        choices: [
          {
            message: {
              content: JSON.stringify({
                intent: "update_info",
                draftPatch: { bookingType: "DAY" },
                confidence: 0.9,
              }),
            },
          },
        ],
      });

      const result = await service.extract(
        buildState({
          inboundMessage: "Change the airport pickup to a day booking",
          draft: { bookingType: "AIRPORT_PICKUP" },
        }),
      );

      expect(result.intent).toBe("update_info");
      expect(result.draftPatch.bookingType).toBe("DAY");
      expect(openaiMock.chat.completions.create).toHaveBeenCalledOnce();
    });

    it("requests clarification for conflicting booking type and duration units", async () => {
      openaiMock.chat.completions.create.mockResolvedValue({
        choices: [
          {
            message: {
              content: JSON.stringify({
                intent: "provide_info",
                draftPatch: {
                  bookingType: "DAY",
                  pickupDate: "2026-10-03",
                  durationDays: 2,
                  dropoffDate: "2026-10-04",
                },
                confidence: 0.9,
              }),
            },
          },
        ],
      });

      const result = await service.extract(
        buildState({ inboundMessage: "Day booking from tomorrow for 2 nights" }),
      );

      expect(result.clarificationPrompt).toContain(
        "Do you want a Day booking for 2 days, or a Night booking for 2 nights?",
      );
      expect(result.draftPatch).toEqual({
        bookingType: "DAY",
        pickupDate: "2026-10-03",
      });
    });

    it("throws on extraction failure", async () => {
      openaiMock.chat.completions.create.mockRejectedValue(new Error("API error"));

      const state = buildState({ inboundMessage: "test" });

      await expect(service.extract(state)).rejects.toThrow();
    });

    it("throws on invalid JSON response", async () => {
      openaiMock.chat.completions.create.mockResolvedValue({
        choices: [
          {
            message: {
              content: "not valid json",
            },
          },
        ],
      });

      const state = buildState({ inboundMessage: "test" });

      await expect(service.extract(state)).rejects.toThrow();
    });

    it("throws on schema validation failure", async () => {
      openaiMock.chat.completions.create.mockResolvedValue({
        choices: [
          {
            message: {
              content: JSON.stringify({
                intent: "invalid_intent",
                draftPatch: {},
                confidence: 0.5,
              }),
            },
          },
        ],
      });

      const state = buildState({ inboundMessage: "test" });

      await expect(service.extract(state)).rejects.toThrow();
    });
  });

  describe("extract - vehicle type continuation", () => {
    const airportPickupAwaitingVehicle = {
      bookingType: "AIRPORT_PICKUP" as const,
      pickupDate: "2026-03-01",
      flightNumber: "BA74",
      dropoffLocation: "Victoria Island",
    };

    it.each([
      { reply: "Any vehicle type would do", vehicleType: "ANY" as const },
      { reply: "I don't have a preference", vehicleType: "ANY" as const },
    ] as const)(
      "maps no-preference reply $reply to ANY when vehicleType is the only missing field",
      async ({ reply, vehicleType }) => {
        const result = await service.extract(
          buildState({
            inboundMessage: reply,
            stage: "collecting",
            draft: airportPickupAwaitingVehicle,
          }),
        );

        expect(result.intent).toBe("provide_info");
        expect(result.draftPatch).toEqual({ vehicleType });
        expect(result.confidence).toBe(1);
        expect(openaiMock.chat.completions.create).not.toHaveBeenCalled();
      },
    );

    it("does not map an explicit sedan reply to ANY", async () => {
      const result = await service.extract(
        buildState({
          inboundMessage: "sedan",
          stage: "collecting",
          draft: airportPickupAwaitingVehicle,
        }),
      );

      expect(result.intent).toBe("provide_info");
      expect(result.draftPatch).toEqual({ vehicleType: "SEDAN" });
      expect(result.draftPatch.vehicleType).not.toBe("ANY");
      expect(openaiMock.chat.completions.create).not.toHaveBeenCalled();
    });

    it.each([
      { reply: "SUV", vehicleType: "SUV" },
      { reply: "sedan", vehicleType: "SEDAN" },
      { reply: "van", vehicleType: "VAN" },
      { reply: "crossover", vehicleType: "CROSSOVER" },
    ] as const)(
      "maps exact $reply to provide_info when vehicleType is the only missing field",
      async ({ reply, vehicleType }) => {
        const result = await service.extract(
          buildState({
            inboundMessage: reply,
            stage: "collecting",
            draft: airportPickupAwaitingVehicle,
          }),
        );

        expect(result.intent).toBe("provide_info");
        expect(result.draftPatch).toEqual({ vehicleType });
        expect(result.confidence).toBe(1);
        expect(openaiMock.chat.completions.create).not.toHaveBeenCalled();
      },
    );

    it("does not treat an inherited object key as a vehicle type", async () => {
      openaiMock.chat.completions.create.mockResolvedValue({
        choices: [
          {
            message: {
              content: JSON.stringify({
                intent: "unknown",
                draftPatch: {},
                confidence: 0.2,
              }),
            },
          },
        ],
      });

      const result = await service.extract(
        buildState({
          inboundMessage: "constructor",
          stage: "collecting",
          draft: airportPickupAwaitingVehicle,
        }),
      );

      expect(result.intent).toBe("unknown");
      expect(result.draftPatch).toEqual({});
      expect(openaiMock.chat.completions.create).toHaveBeenCalledTimes(1);
    });
  });

  describe("extract - JSON normalization", () => {
    it("tolerates null JSON fields from the LLM and preserves serviceTier", async () => {
      openaiMock.chat.completions.create.mockResolvedValue({
        choices: [
          {
            message: {
              content: JSON.stringify({
                intent: "provide_info",
                draftPatch: {
                  vehicleType: "SUV",
                  serviceTier: "LUXURY",
                  make: null,
                  model: null,
                  pickupDate: null,
                },
                selectionHint: null,
                preferenceHint: null,
                question: null,
                confidence: 0.9,
              }),
            },
          },
        ],
      });

      const result = await service.extract(
        buildState({
          inboundMessage: "I want a luxury SUV",
          stage: "collecting",
        }),
      );

      expect(result.intent).toBe("provide_info");
      expect(result.draftPatch).toEqual({
        vehicleType: "SUV",
        serviceTier: "LUXURY",
      });
    });
  });
});
