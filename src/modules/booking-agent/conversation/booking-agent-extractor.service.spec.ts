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
    it("handles confirm button", async () => {
      const interactive: InteractiveReply = {
        type: "button",
        buttonId: "confirm",
        title: "✓ Confirm",
      };
      const state = buildState({ inboundInteractive: interactive });

      const result = await service.extract(state);

      expect(result.intent).toBe("confirm");
      expect(result.confidence).toBe(1);
      expect(result.draftPatch).toEqual({});
      expect(openaiMock.chat.completions.create).not.toHaveBeenCalled();
    });

    it("handles yes button", async () => {
      const interactive: InteractiveReply = {
        type: "button",
        buttonId: "yes",
        title: "Yes",
      };
      const state = buildState({ inboundInteractive: interactive });

      const result = await service.extract(state);

      expect(result.intent).toBe("confirm");
      expect(result.confidence).toBe(1);
    });

    it("handles no button as reject", async () => {
      const interactive: InteractiveReply = {
        type: "button",
        buttonId: "no",
        title: "✕ No",
      };
      const state = buildState({ inboundInteractive: interactive });

      const result = await service.extract(state);

      expect(result.intent).toBe("reject");
      expect(result.confidence).toBe(1);
    });

    it("handles reject button", async () => {
      const interactive: InteractiveReply = {
        type: "button",
        buttonId: "reject",
      };
      const state = buildState({ inboundInteractive: interactive });

      const result = await service.extract(state);

      expect(result.intent).toBe("reject");
    });

    it("handles change details as a question", async () => {
      const result = await service.extract(
        buildState({
          inboundInteractive: { type: "button", buttonId: "change_details" },
        }),
      );

      expect(result.intent).toBe("ask_question");
      expect(result.question).toBe("What booking detail would you like to change?");
      expect(openaiMock.chat.completions.create).not.toHaveBeenCalled();
    });

    it("handles show_others button", async () => {
      const interactive: InteractiveReply = {
        type: "button",
        buttonId: "show_others",
      };
      const state = buildState({ inboundInteractive: interactive });

      const result = await service.extract(state);

      expect(result.intent).toBe("reject");
      expect(result.preferenceHint).toBe("show_alternatives");
    });

    it("handles more_options button", async () => {
      const interactive: InteractiveReply = {
        type: "button",
        buttonId: "more_options",
      };
      const state = buildState({ inboundInteractive: interactive });

      const result = await service.extract(state);

      expect(result.intent).toBe("reject");
      expect(result.preferenceHint).toBe("show_alternatives");
    });

    it.each([
      { buttonId: "day", bookingType: "DAY" },
      { buttonId: "night", bookingType: "NIGHT" },
      { buttonId: "fullday", bookingType: "FULL_DAY" },
    ] as const)("handles $bookingType booking type button", async ({ buttonId, bookingType }) => {
      const interactive: InteractiveReply = {
        type: "button",
        buttonId,
      };
      const state = buildState({ inboundInteractive: interactive });

      const result = await service.extract(state);

      expect(result.intent).toBe("provide_info");
      expect(result.draftPatch.bookingType).toBe(bookingType);
      expect(result.confidence).toBe(1);
    });

    it("handles cancel button", async () => {
      const interactive: InteractiveReply = {
        type: "button",
        buttonId: "cancel",
      };
      const state = buildState({ inboundInteractive: interactive });

      const result = await service.extract(state);

      expect(result.intent).toBe("cancel");
      expect(result.confidence).toBe(1);
    });

    it("handles agent request button", async () => {
      const interactive: InteractiveReply = {
        type: "button",
        buttonId: "agent",
      };
      const state = buildState({ inboundInteractive: interactive });

      const result = await service.extract(state);

      expect(result.intent).toBe("request_agent");
      expect(result.confidence).toBe(1);
    });

    it("handles vehicle list selection", async () => {
      const vehicle = buildVehicleOption({
        id: "veh_abc",
        make: "Lexus",
        model: "GX460",
        color: "white",
      });
      const interactive: InteractiveReply = {
        type: "list_reply",
        listRowId: "vehicle:veh_abc",
        title: "Lexus GX460",
      };
      const state = buildState({
        inboundInteractive: interactive,
        lastShownOptions: [vehicle],
      });

      const result = await service.extract(state);

      expect(result.intent).toBe("select_option");
      expect(result.selectionHint).toBe("veh_abc");
      expect(result.draftPatch.make).toBe("Lexus");
      expect(result.draftPatch.model).toBe("GX460");
      expect(result.draftPatch.color).toBe("white");
      expect(result.confidence).toBe(1);
    });

    it("handles select_vehicle button", async () => {
      const vehicle = buildVehicleOption({
        id: "veh_xyz",
        make: "Audi",
        model: "Q7",
        color: "silver",
      });
      const interactive: InteractiveReply = {
        type: "button",
        buttonId: "select_vehicle:veh_xyz",
        title: "✓ Select Audi Q7",
      };
      const state = buildState({
        inboundInteractive: interactive,
        lastShownOptions: [vehicle],
      });

      const result = await service.extract(state);

      expect(result.intent).toBe("select_option");
      expect(result.selectionHint).toBe("veh_xyz");
      expect(result.draftPatch.make).toBe("Audi");
      expect(result.draftPatch.model).toBe("Q7");
      expect(result.draftPatch.color).toBe("silver");
      expect(result.confidence).toBe(1);
    });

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

    it("extracts greeting intent", async () => {
      openaiMock.chat.completions.create.mockResolvedValue({
        choices: [
          {
            message: {
              content: JSON.stringify({
                intent: "greeting",
                draftPatch: {},
                confidence: 0.95,
              }),
            },
          },
        ],
      });

      const state = buildState({ inboundMessage: "Hello" });

      const result = await service.extract(state);

      expect(result.intent).toBe("greeting");
      expect(result.confidence).toBe(0.95);
      expect(openaiMock.chat.completions.create).toHaveBeenCalledOnce();
    });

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

    it("extracts booking info from message", async () => {
      openaiMock.chat.completions.create.mockResolvedValue({
        choices: [
          {
            message: {
              content: JSON.stringify({
                intent: "provide_info",
                draftPatch: {
                  bookingType: "DAY",
                  pickupDate: "2026-03-01",
                  pickupTime: "09:00",
                  pickupLocation: "Victoria Island",
                },
                confidence: 0.9,
              }),
            },
          },
        ],
      });

      const state = buildState({
        inboundMessage: "I need a day booking for tomorrow at 9am from Victoria Island",
      });

      const result = await service.extract(state);

      expect(result.intent).toBe("provide_info");
      expect(result.draftPatch.bookingType).toBe("DAY");
      expect(result.draftPatch.pickupDate).toBe("2026-03-01");
      expect(result.draftPatch.pickupTime).toBe("09:00");
      expect(result.draftPatch.pickupLocation).toBe("Victoria Island");
    });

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

    it("uses make when extractor returns explicit brand from message", async () => {
      openaiMock.chat.completions.create.mockResolvedValue({
        choices: [
          {
            message: {
              content: JSON.stringify({
                intent: "provide_info",
                draftPatch: {
                  vehicleType: "SUV",
                  make: "Toyota",
                },
                confidence: 0.9,
              }),
            },
          },
        ],
      });

      const state = buildState({
        inboundMessage: "I need a Toyota SUV for today",
      });

      const result = await service.extract(state);

      expect(result.intent).toBe("provide_info");
      expect(result.draftPatch.vehicleType).toBe("SUV");
      expect(result.draftPatch.make).toBe("Toyota");
      expect(result.draftPatch.model).toBeUndefined();
      expect(openaiMock.chat.completions.create).toHaveBeenCalledTimes(1);
    });

    it("does not force make or model when none is explicitly mentioned", async () => {
      openaiMock.chat.completions.create.mockResolvedValue({
        choices: [
          {
            message: {
              content: JSON.stringify({
                intent: "provide_info",
                draftPatch: {
                  vehicleType: "SUV",
                },
                confidence: 0.9,
              }),
            },
          },
        ],
      });

      const state = buildState({
        inboundMessage: "I need an SUV for today",
      });

      const result = await service.extract(state);

      expect(result.intent).toBe("provide_info");
      expect(result.draftPatch.vehicleType).toBe("SUV");
      expect(result.draftPatch.make).toBeUndefined();
      expect(result.draftPatch.model).toBeUndefined();
    });

    it("uses make and model when extractor returns both explicitly", async () => {
      openaiMock.chat.completions.create.mockResolvedValue({
        choices: [
          {
            message: {
              content: JSON.stringify({
                intent: "provide_info",
                draftPatch: {
                  vehicleType: "SUV",
                  make: "Toyota",
                  model: "Highlander",
                },
                confidence: 0.9,
              }),
            },
          },
        ],
      });

      const state = buildState({
        inboundMessage: "Please find a Toyota Highlander SUV",
      });

      const result = await service.extract(state);

      expect(result.draftPatch.make).toBe("Toyota");
      expect(result.draftPatch.model).toBe("Highlander");
      expect(result.draftPatch.vehicleType).toBe("SUV");
      expect(openaiMock.chat.completions.create).toHaveBeenCalledTimes(1);
    });

    it("extracts selection hint when selecting option", async () => {
      openaiMock.chat.completions.create.mockResolvedValue({
        choices: [
          {
            message: {
              content: JSON.stringify({
                intent: "select_option",
                draftPatch: {},
                selectionHint: "cheapest",
                confidence: 0.85,
              }),
            },
          },
        ],
      });

      const state = buildState({ inboundMessage: "Give me the cheapest one" });

      const result = await service.extract(state);

      expect(result.intent).toBe("select_option");
      expect(result.selectionHint).toBe("cheapest");
    });

    it("extracts preference hint", async () => {
      openaiMock.chat.completions.create.mockResolvedValue({
        choices: [
          {
            message: {
              content: JSON.stringify({
                intent: "provide_info",
                draftPatch: { color: "black" },
                preferenceHint: "black",
                confidence: 0.8,
              }),
            },
          },
        ],
      });

      const state = buildState({ inboundMessage: "I prefer black cars" });

      const result = await service.extract(state);

      expect(result.preferenceHint).toBe("black");
      expect(result.draftPatch.color).toBe("black");
    });

    it("extracts question from user", async () => {
      openaiMock.chat.completions.create.mockResolvedValue({
        choices: [
          {
            message: {
              content: JSON.stringify({
                intent: "ask_question",
                draftPatch: {},
                question: "What are the prices?",
                confidence: 0.9,
              }),
            },
          },
        ],
      });

      const state = buildState({ inboundMessage: "What are the prices?" });

      const result = await service.extract(state);

      expect(result.intent).toBe("ask_question");
      expect(result.question).toBe("What are the prices?");
    });

    it("handles text response from LLM", async () => {
      openaiMock.chat.completions.create.mockResolvedValue({
        choices: [
          {
            message: {
              content: JSON.stringify({
                intent: "provide_info",
                draftPatch: { vehicleType: "SUV" },
                confidence: 0.85,
              }),
            },
          },
        ],
      });

      const state = buildState({ inboundMessage: "I want an SUV" });

      const result = await service.extract(state);

      expect(result.intent).toBe("provide_info");
      expect(result.draftPatch.vehicleType).toBe("SUV");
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

    it("extracts reset intent", async () => {
      openaiMock.chat.completions.create.mockResolvedValue({
        choices: [
          {
            message: {
              content: JSON.stringify({
                intent: "reset",
                draftPatch: {},
                confidence: 1,
              }),
            },
          },
        ],
      });

      const state = buildState({ inboundMessage: "RESET" });

      const result = await service.extract(state);

      expect(result.intent).toBe("reset");
      expect(result.draftPatch).toEqual({});
      expect(result.confidence).toBe(1);
    });

    it("extracts new_booking intent with vehicle preference", async () => {
      openaiMock.chat.completions.create.mockResolvedValue({
        choices: [
          {
            message: {
              content: JSON.stringify({
                intent: "new_booking",
                draftPatch: { vehicleType: "SEDAN" },
                confidence: 0.9,
              }),
            },
          },
        ],
      });

      const state = buildState({ inboundMessage: "I need a sedan" });

      const result = await service.extract(state);

      expect(result.intent).toBe("new_booking");
      expect(result.draftPatch.vehicleType).toBe("SEDAN");
    });

    it("extracts new_booking intent for generic car request", async () => {
      openaiMock.chat.completions.create.mockResolvedValue({
        choices: [
          {
            message: {
              content: JSON.stringify({
                intent: "new_booking",
                draftPatch: {},
                confidence: 0.85,
              }),
            },
          },
        ],
      });

      const state = buildState({ inboundMessage: "I want to book a car" });

      const result = await service.extract(state);

      expect(result.intent).toBe("new_booking");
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

    it("accepts vehicleType ANY from the OpenAI extraction path", async () => {
      openaiMock.chat.completions.create.mockResolvedValue({
        choices: [
          {
            message: {
              content: JSON.stringify({
                intent: "provide_info",
                draftPatch: { vehicleType: "ANY" },
                confidence: 0.82,
              }),
            },
          },
        ],
      });

      const result = await service.extract(
        buildState({
          inboundMessage: "honestly anything works for me on this trip",
          stage: "collecting",
          draft: airportPickupAwaitingVehicle,
        }),
      );

      expect(result.intent).toBe("provide_info");
      expect(result.draftPatch).toEqual({ vehicleType: "ANY" });
      expect(result.confidence).toBe(0.82);
      expect(openaiMock.chat.completions.create).toHaveBeenCalledTimes(1);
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

    it("uses the OpenAI result for SUV when the draft is empty", async () => {
      openaiMock.chat.completions.create.mockResolvedValue({
        choices: [
          {
            message: {
              content: JSON.stringify({
                intent: "new_booking",
                draftPatch: { vehicleType: "SUV" },
                confidence: 0.9,
              }),
            },
          },
        ],
      });

      const result = await service.extract(
        buildState({
          inboundMessage: "SUV",
          stage: "collecting",
          draft: {},
        }),
      );

      expect(result.intent).toBe("new_booking");
      expect(result.draftPatch).toEqual({ vehicleType: "SUV" });
      expect(result.confidence).toBe(0.9);
      expect(openaiMock.chat.completions.create).toHaveBeenCalledTimes(1);
    });

    it("uses the OpenAI result for SUV when another required field is also missing", async () => {
      openaiMock.chat.completions.create.mockResolvedValue({
        choices: [
          {
            message: {
              content: JSON.stringify({
                intent: "new_booking",
                draftPatch: { vehicleType: "SUV" },
                confidence: 0.4,
              }),
            },
          },
        ],
      });

      const result = await service.extract(
        buildState({
          inboundMessage: "SUV",
          stage: "collecting",
          draft: {
            bookingType: "AIRPORT_PICKUP",
            pickupDate: "2026-03-01",
            flightNumber: "BA74",
          },
        }),
      );

      expect(result.intent).toBe("new_booking");
      expect(result.draftPatch).toEqual({ vehicleType: "SUV" });
      expect(result.confidence).toBe(0.4);
      expect(openaiMock.chat.completions.create).toHaveBeenCalledTimes(1);
    });
  });

  describe("extract - with existing options", () => {
    it("includes options in system prompt context", async () => {
      const options = [
        buildVehicleOption({ id: "1", make: "Toyota", model: "Prado" }),
        buildVehicleOption({ id: "2", make: "Lexus", model: "GX460" }),
      ];

      openaiMock.chat.completions.create.mockResolvedValue({
        choices: [
          {
            message: {
              content: JSON.stringify({
                intent: "select_option",
                draftPatch: {},
                selectionHint: "1",
                confidence: 0.9,
              }),
            },
          },
        ],
      });

      const state = buildState({
        inboundMessage: "The first one",
        lastShownOptions: options,
      });

      await service.extract(state);

      expect(openaiMock.chat.completions.create).toHaveBeenCalledWith(
        expect.objectContaining({
          model: "gpt-4o-mini",
          response_format: { type: "json_object" },
          messages: expect.arrayContaining([
            expect.objectContaining({
              role: "system",
              content: expect.stringContaining("Toyota Prado"),
            }),
          ]),
        }),
        { timeout: 10_000, maxRetries: 1 },
      );
    });
  });

  describe("extract - with conversation history", () => {
    it("includes conversation history in system prompt for context", async () => {
      openaiMock.chat.completions.create.mockResolvedValue({
        choices: [
          {
            message: {
              content: JSON.stringify({
                intent: "confirm",
                draftPatch: {},
                confidence: 0.95,
              }),
            },
          },
        ],
      });

      const state = buildState({
        inboundMessage: "Absolutely, that works",
        stage: "confirming",
        messages: [
          { role: "user", content: "I want a car tomorrow", timestamp: "2026-02-28T10:00:00Z" },
          {
            role: "assistant",
            content: "Ready to confirm this booking?",
            timestamp: "2026-02-28T10:01:00Z",
          },
        ],
      });

      await service.extract(state);

      expect(openaiMock.chat.completions.create).toHaveBeenCalledWith(
        expect.objectContaining({
          messages: expect.arrayContaining([
            expect.objectContaining({
              role: "system",
              content: expect.stringContaining("PRIOR CONVERSATION HISTORY"),
            }),
          ]),
        }),
        { timeout: 10_000, maxRetries: 1 },
      );

      // Verify the conversation history is included
      const systemCall = openaiMock.chat.completions.create.mock.calls[0][0].messages;
      const systemPrompt = systemCall.find((m: { role: string }) => m.role === "system")?.content;
      expect(systemPrompt).toContain("Ready to confirm this booking?");
    });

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

    it("extracts confirm intent when user says yes to confirmation question", async () => {
      openaiMock.chat.completions.create.mockResolvedValue({
        choices: [
          {
            message: {
              content: JSON.stringify({
                intent: "confirm",
                draftPatch: {},
                confidence: 0.95,
              }),
            },
          },
        ],
      });

      const state = buildState({
        inboundMessage:
          "Yes this works, and please keep everything exactly as shown in the summary",
        stage: "confirming",
        messages: [
          {
            role: "assistant",
            content: "Ready to confirm this booking? Toyota Prado for tomorrow at 9am",
            timestamp: "2026-02-28T10:01:00Z",
          },
        ],
      });

      const result = await service.extract(state);

      expect(result.intent).toBe("confirm");
      expect(result.confidence).toBe(0.95);
      expect(openaiMock.chat.completions.create).toHaveBeenCalled();
    });
  });
});
