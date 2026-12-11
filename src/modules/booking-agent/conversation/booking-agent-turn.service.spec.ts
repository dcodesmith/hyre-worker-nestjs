import { ConfigService } from "@nestjs/config";
import { Test, TestingModule } from "@nestjs/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockPinoLoggerToken } from "@/testing/nest-pino-logger.mock";
import { AddonsService } from "../../addons/addons.service";
import { BookingCreationService } from "../../booking/booking-creation.service";
import { BookingLegService } from "../../booking/booking-leg.service";
import { BookingPricingPreviewService } from "../../booking/booking-pricing-preview.service";
import { DatabaseService } from "../../database/database.service";
import { FlightAwareService } from "../../flightaware/flightaware.service";
import { GooglePlacesService } from "../../maps/google-places.service";
import { MapsService } from "../../maps/maps.service";
import { BookingReservationExpirationService } from "../../payment/booking-reservation-expiration.service";
import { BookingAgentSearchService } from "../booking-agent-search.service";
import { BookingAgentWindowPolicyService } from "../booking-agent-window-policy.service";
import { WhatsAppPersistenceService } from "../whatsapp/whatsapp-persistence.service";
import { BookingAgentExtractorService } from "./booking-agent-extractor.service";
import { BookingAgentResponderService } from "./booking-agent-responder.service";
import { BookingAgentStateService } from "./booking-agent-state.service";
import { BookingAgentTurnService } from "./booking-agent-turn.service";
import { buildPricingPreview, buildVehicleOption } from "./conversation.factory";
import type { BookingAgentState } from "./conversation.interface";
import { createDefaultLocationValidationState } from "./conversation.interface";
import { CreateBookingAction } from "./create-booking.action";
import { ExtractAction } from "./extract.action";
import { HandoffAction } from "./handoff.action";
import { MergeAction } from "./merge.action";
import { PrepareQuoteAction } from "./prepare-quote.action";
import { RespondAction } from "./respond.action";
import { RouteAction } from "./route.action";
import { SearchAction } from "./search.action";

describe("BookingAgentTurnService", () => {
  let moduleRef: TestingModule;
  let service: BookingAgentTurnService;
  let stateServiceMock: {
    loadState: ReturnType<typeof vi.fn>;
    saveState: ReturnType<typeof vi.fn>;
    createInitialState: ReturnType<typeof vi.fn>;
    mergeWithExisting: ReturnType<typeof vi.fn>;
    addMessage: ReturnType<typeof vi.fn>;
  };
  let extractorServiceMock: {
    extract: ReturnType<typeof vi.fn>;
  };
  let responderServiceMock: {
    generateResponse: ReturnType<typeof vi.fn>;
  };
  let toolExecutorServiceMock: {
    searchVehiclesFromExtracted: ReturnType<typeof vi.fn>;
  };
  let windowPolicyServiceMock: {
    resolveOutboundMode: ReturnType<typeof vi.fn>;
  };
  let bookingCreationServiceMock: {
    createBooking: ReturnType<typeof vi.fn>;
  };
  let databaseServiceMock: {
    whatsAppConversation: {
      findUnique: ReturnType<typeof vi.fn>;
    };
  };
  let googlePlacesServiceMock: {
    validateAddress: ReturnType<typeof vi.fn>;
  };
  let flightAwareServiceMock: {
    searchAirportPickupFlight: ReturnType<typeof vi.fn>;
  };
  let mapsServiceMock: {
    calculateAirportTripDuration: ReturnType<typeof vi.fn>;
  };
  let bookingLegServiceMock: {
    generateLegs: ReturnType<typeof vi.fn>;
  };
  let whatsAppPersistenceServiceMock: {
    getConversationLinkState: ReturnType<typeof vi.fn>;
  };
  let bookingReservationExpirationServiceMock: {
    reconcileExpiredReservation: ReturnType<typeof vi.fn>;
  };

  const conversationId = "conv_test";
  const messageId = "msg_test";

  const buildInitialState = (): BookingAgentState => ({
    conversationId,
    inboundMessage: "",
    inboundMessageId: messageId,
    customerId: null,
    stage: "greeting",
    turnCount: 0,
    messages: [],
    draft: {},
    availableOptions: [],
    lastShownOptions: [],
    selectedOption: null,
    holdId: null,
    holdExpiresAt: null,
    bookingId: null,
    paymentLink: null,
    preferences: {},
    response: null,
    outboxItems: [],
    extraction: null,
    nextAction: null,
    error: null,
    statusMessage: null,
    locationValidation: createDefaultLocationValidationState(),
  });

  beforeEach(async () => {
    vi.stubEnv("WEBSITE_URL", "https://tripdly.com");
    stateServiceMock = {
      loadState: vi.fn().mockResolvedValue(null),
      saveState: vi.fn().mockResolvedValue(undefined),
      createInitialState: vi.fn().mockImplementation(buildInitialState),
      mergeWithExisting: vi.fn().mockImplementation((existing) => ({ ...existing })),
      addMessage: vi.fn(),
    };

    extractorServiceMock = {
      extract: vi.fn().mockResolvedValue({
        intent: "greeting",
        draftPatch: {},
        confidence: 0.9,
      }),
    };

    responderServiceMock = {
      generateResponse: vi.fn().mockResolvedValue({
        text: "Hello! How can I help you today?",
      }),
    };

    toolExecutorServiceMock = {
      searchVehiclesFromExtracted: vi.fn().mockResolvedValue({
        exactMatches: [],
        alternatives: [],
      }),
    };

    windowPolicyServiceMock = {
      resolveOutboundMode: vi.fn().mockReturnValue("FREEFORM"),
    };

    bookingCreationServiceMock = {
      createBooking: vi.fn().mockResolvedValue({
        bookingId: "booking_123",
        checkoutUrl: "https://pay.tripdly.com/checkout/booking_123",
      }),
    };

    databaseServiceMock = {
      whatsAppConversation: {
        findUnique: vi.fn().mockImplementation(() => {
          return Promise.resolve({
            phoneE164: "+2348012345678",
            profileName: "Test Customer",
          });
        }),
      },
    };

    whatsAppPersistenceServiceMock = {
      getConversationLinkState: vi
        .fn()
        .mockResolvedValue({ linkedUserId: null, linkStatus: "UNLINKED" }),
    };

    googlePlacesServiceMock = {
      validateAddress: vi.fn().mockResolvedValue({
        isValid: true,
        normalizedAddress: "Victoria Island, Lagos, Nigeria",
      }),
    };
    flightAwareServiceMock = {
      searchAirportPickupFlight: vi.fn(),
    };
    mapsServiceMock = {
      calculateAirportTripDuration: vi.fn(),
    };
    bookingLegServiceMock = {
      generateLegs: vi.fn(),
    };

    bookingReservationExpirationServiceMock = {
      reconcileExpiredReservation: vi.fn().mockResolvedValue("retained"),
    };

    moduleRef = await Test.createTestingModule({
      providers: [
        BookingAgentTurnService,
        { provide: BookingAgentStateService, useValue: stateServiceMock },
        { provide: BookingAgentExtractorService, useValue: extractorServiceMock },
        { provide: BookingAgentResponderService, useValue: responderServiceMock },
        { provide: BookingAgentSearchService, useValue: toolExecutorServiceMock },
        { provide: BookingAgentWindowPolicyService, useValue: windowPolicyServiceMock },
        { provide: BookingCreationService, useValue: bookingCreationServiceMock },
        {
          provide: BookingReservationExpirationService,
          useValue: bookingReservationExpirationServiceMock,
        },
        {
          provide: BookingPricingPreviewService,
          useValue: {
            preview: vi.fn().mockResolvedValue(buildPricingPreview()),
          },
        },
        {
          provide: AddonsService,
          useValue: {
            listPublic: vi.fn().mockResolvedValue({ addons: [] }),
          },
        },
        { provide: DatabaseService, useValue: databaseServiceMock },
        { provide: WhatsAppPersistenceService, useValue: whatsAppPersistenceServiceMock },
        { provide: GooglePlacesService, useValue: googlePlacesServiceMock },
        { provide: FlightAwareService, useValue: flightAwareServiceMock },
        { provide: MapsService, useValue: mapsServiceMock },
        { provide: BookingLegService, useValue: bookingLegServiceMock },
        ExtractAction,
        MergeAction,
        RouteAction,
        SearchAction,
        PrepareQuoteAction,
        CreateBookingAction,
        RespondAction,
        {
          provide: ConfigService,
          useValue: {
            get: (key: string) => (key === "APP_ENV" ? "development" : undefined),
          },
        },
        HandoffAction,
      ],
    })
      .useMocker(mockPinoLoggerToken)
      .compile();

    service = moduleRef.get(BookingAgentTurnService);
  });

  afterEach(async () => {
    await moduleRef?.close();
    vi.resetAllMocks();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  describe("expireElapsedHold", () => {
    const pastExpiry = "2020-01-01T00:00:00.000Z";
    const futureExpiry = "2099-01-01T00:00:00.000Z";
    const paymentLink = "https://pay.example.com/booking_123";
    const expiredStatusMessage =
      "Your previous payment window expired. Please confirm the booking again to generate a new payment link.";

    const seedAwaitingPayment = (overrides: Partial<BookingAgentState> = {}) => {
      const existingState: BookingAgentState = {
        ...buildInitialState(),
        stage: "awaiting_payment",
        bookingId: "booking_123",
        holdId: "hold_456",
        holdExpiresAt: pastExpiry,
        paymentLink,
        statusMessage: "Payment link is ready",
        ...overrides,
      };
      stateServiceMock.loadState.mockResolvedValue(existingState);
      stateServiceMock.mergeWithExisting.mockReturnValue({ ...existingState });
      return existingState;
    };

    const invokeAndCaptureStateAfterHoldCheck = async (): Promise<BookingAgentState> => {
      let captured: BookingAgentState | undefined;
      extractorServiceMock.extract.mockImplementation(async (state: BookingAgentState) => {
        captured = state;
        return { intent: "greeting", draftPatch: {}, confidence: 0.9 };
      });

      await service.invoke({
        conversationId,
        messageId,
        message: "Hi",
      });

      if (!captured) {
        throw new Error("Expected extract to receive state after hold expiry check");
      }

      return captured;
    };

    it("clears hold and payment fields when the elapsed reservation is cancelled", async () => {
      seedAwaitingPayment();
      bookingReservationExpirationServiceMock.reconcileExpiredReservation.mockResolvedValue(
        "cancelled",
      );

      const stateAfterHoldCheck = await invokeAndCaptureStateAfterHoldCheck();

      expect(
        bookingReservationExpirationServiceMock.reconcileExpiredReservation,
      ).toHaveBeenCalledWith("booking_123");
      expect(stateAfterHoldCheck.stage).toBe("confirming");
      expect(stateAfterHoldCheck.holdId).toBeNull();
      expect(stateAfterHoldCheck.holdExpiresAt).toBeNull();
      expect(stateAfterHoldCheck.bookingId).toBeNull();
      expect(stateAfterHoldCheck.paymentLink).toBeNull();
      expect(stateAfterHoldCheck.statusMessage).toBe(expiredStatusMessage);
      expect(responderServiceMock.generateResponse).toHaveBeenCalledWith(
        expect.objectContaining({
          statusMessage: expiredStatusMessage,
        }),
      );
    });

    it("falls back from bookingId to holdId when reconciling an expired hold", async () => {
      seedAwaitingPayment({ bookingId: null, holdId: "hold_only" });
      bookingReservationExpirationServiceMock.reconcileExpiredReservation.mockResolvedValue(
        "cancelled",
      );

      const stateAfterHoldCheck = await invokeAndCaptureStateAfterHoldCheck();

      expect(
        bookingReservationExpirationServiceMock.reconcileExpiredReservation,
      ).toHaveBeenCalledWith("hold_only");
      expect(stateAfterHoldCheck.stage).toBe("confirming");
      expect(stateAfterHoldCheck.holdId).toBeNull();
      expect(stateAfterHoldCheck.bookingId).toBeNull();
      expect(stateAfterHoldCheck.paymentLink).toBeNull();
      expect(stateAfterHoldCheck.statusMessage).toBe(expiredStatusMessage);
    });

    it("sends a confirmation when the elapsed reservation is confirmed", async () => {
      seedAwaitingPayment();
      bookingReservationExpirationServiceMock.reconcileExpiredReservation.mockResolvedValue(
        "confirmed",
      );
      const confirmation = "Payment confirmed — your booking is confirmed.";
      const responder = new BookingAgentResponderService(
        { messages: { create: vi.fn() } } as never,
        { setContext: vi.fn() } as never,
      );
      responderServiceMock.generateResponse.mockImplementation((state: BookingAgentState) =>
        responder.generateResponse(state),
      );

      const result = await service.invoke({
        conversationId,
        messageId,
        message: "Did my payment go through?",
      });

      expect(
        bookingReservationExpirationServiceMock.reconcileExpiredReservation,
      ).toHaveBeenCalledWith("booking_123");
      expect(extractorServiceMock.extract).not.toHaveBeenCalled();
      expect(toolExecutorServiceMock.searchVehiclesFromExtracted).not.toHaveBeenCalled();
      expect(bookingCreationServiceMock.createBooking).not.toHaveBeenCalled();
      expect(responderServiceMock.generateResponse).toHaveBeenCalledWith(
        expect.objectContaining({
          stage: "completed",
          bookingId: "booking_123",
          holdId: null,
          holdExpiresAt: null,
          paymentLink: null,
          statusMessage: confirmation,
        }),
      );
      expect(result.stage).toBe("completed");
      expect(result.response?.text).toBe(confirmation);
      expect(result.outboxItems).toEqual([
        expect.objectContaining({
          conversationId,
          mode: "FREE_FORM",
          textBody: confirmation,
          dedupeKey: `booking-agent:${messageId}`,
        }),
      ]);
      expect(stateServiceMock.saveState).toHaveBeenCalledWith(
        conversationId,
        expect.objectContaining({
          stage: "completed",
          bookingId: "booking_123",
          holdId: null,
          holdExpiresAt: null,
          paymentLink: null,
          statusMessage: confirmation,
        }),
      );
    });

    it("leaves state unchanged when reconciliation retains the reservation", async () => {
      const existingState = seedAwaitingPayment();
      bookingReservationExpirationServiceMock.reconcileExpiredReservation.mockResolvedValue(
        "retained",
      );

      const stateAfterHoldCheck = await invokeAndCaptureStateAfterHoldCheck();

      expect(
        bookingReservationExpirationServiceMock.reconcileExpiredReservation,
      ).toHaveBeenCalledWith("booking_123");
      expect(stateAfterHoldCheck.stage).toBe(existingState.stage);
      expect(stateAfterHoldCheck.holdId).toBe(existingState.holdId);
      expect(stateAfterHoldCheck.holdExpiresAt).toBe(existingState.holdExpiresAt);
      expect(stateAfterHoldCheck.bookingId).toBe(existingState.bookingId);
      expect(stateAfterHoldCheck.paymentLink).toBe(existingState.paymentLink);
      expect(stateAfterHoldCheck.statusMessage).toBe(existingState.statusMessage);
    });

    it("leaves state unchanged when cancelling the elapsed reservation throws", async () => {
      const existingState = seedAwaitingPayment();
      bookingReservationExpirationServiceMock.reconcileExpiredReservation.mockRejectedValue(
        new Error("database unavailable"),
      );

      const stateAfterHoldCheck = await invokeAndCaptureStateAfterHoldCheck();

      expect(
        bookingReservationExpirationServiceMock.reconcileExpiredReservation,
      ).toHaveBeenCalledWith("booking_123");
      expect(stateAfterHoldCheck.stage).toBe(existingState.stage);
      expect(stateAfterHoldCheck.holdId).toBe(existingState.holdId);
      expect(stateAfterHoldCheck.holdExpiresAt).toBe(existingState.holdExpiresAt);
      expect(stateAfterHoldCheck.bookingId).toBe(existingState.bookingId);
      expect(stateAfterHoldCheck.paymentLink).toBe(existingState.paymentLink);
      expect(stateAfterHoldCheck.statusMessage).toBe(existingState.statusMessage);
    });

    it("leaves a future hold unchanged and does not reconcile it", async () => {
      // A hold that has not elapsed stays untouched. Immediate customer confirmation
      // is delivered by the payment success notification, not by this expiry check.
      const existingState = seedAwaitingPayment({ holdExpiresAt: futureExpiry });

      const stateAfterHoldCheck = await invokeAndCaptureStateAfterHoldCheck();

      expect(
        bookingReservationExpirationServiceMock.reconcileExpiredReservation,
      ).not.toHaveBeenCalled();
      expect(stateAfterHoldCheck.stage).toBe("awaiting_payment");
      expect(stateAfterHoldCheck.holdId).toBe(existingState.holdId);
      expect(stateAfterHoldCheck.holdExpiresAt).toBe(futureExpiry);
      expect(stateAfterHoldCheck.bookingId).toBe(existingState.bookingId);
      expect(stateAfterHoldCheck.paymentLink).toBe(existingState.paymentLink);
    });
  });

  describe("conversation flow - collecting info", () => {
    it("updates draft with extracted info", async () => {
      extractorServiceMock.extract.mockResolvedValueOnce({
        intent: "provide_info",
        draftPatch: {
          bookingType: "DAY",
          pickupDate: "2026-03-01",
          pickupLocation: "Lagos",
        },
        confidence: 0.9,
      });

      // Explicitly stub the geocoding lookup for this test
      googlePlacesServiceMock.validateAddress.mockResolvedValueOnce({
        isValid: true,
        normalizedAddress: "Victoria Island, Lagos, Nigeria",
      });

      const result = await service.invoke({
        conversationId,
        messageId,
        message: "I need a day booking tomorrow in Lagos",
      });

      // Verify normalization lookup was called with the raw pickupLocation
      expect(googlePlacesServiceMock.validateAddress).toHaveBeenCalledWith("Lagos");
      expect(result.draft.bookingType).toBe("DAY");
      expect(result.draft.pickupDate).toBe("2026-03-01");
      expect(result.draft.pickupLocation).toBe("Victoria Island, Lagos, Nigeria");
    });

    it("replays the airport pickup request and dispatches search after the SUV reply", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-10-29T09:34:00.000Z"));
      stateServiceMock.createInitialState.mockImplementation(
        (
          nextConversationId: string,
          nextMessageId: string,
          nextMessage: string,
          nextCustomerId: string | null,
        ) => ({
          ...buildInitialState(),
          conversationId: nextConversationId,
          inboundMessageId: nextMessageId,
          inboundMessage: nextMessage,
          customerId: nextCustomerId,
        }),
      );
      const openaiCreate = vi
        .fn()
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
      const extractor = new BookingAgentExtractorService(
        { chat: { completions: { create: openaiCreate } } } as never,
        {
          setContext: vi.fn(),
          debug: vi.fn(),
          warn: vi.fn(),
          error: vi.fn(),
        } as never,
      );
      extractorServiceMock.extract.mockImplementation((state: BookingAgentState) =>
        extractor.extract(state),
      );
      const responder = new BookingAgentResponderService(
        { messages: { create: vi.fn() } } as never,
        { setContext: vi.fn() } as never,
      );
      responderServiceMock.generateResponse.mockImplementation((state: BookingAgentState) =>
        responder.generateResponse(state),
      );

      let savedState: BookingAgentState | null = null;
      stateServiceMock.saveState.mockImplementation((_id: string, state: BookingAgentState) => {
        savedState = state;
        return Promise.resolve();
      });

      const firstTurn = await service.invoke({
        conversationId,
        messageId: "msg_airport_details",
        message: "airport pickup for tomorrow, flight BA75, going to Mason Apartments, Ikoyi",
      });

      expect(firstTurn.stage).toBe("collecting");
      expect(firstTurn.draft).toEqual(
        expect.objectContaining({
          bookingType: "AIRPORT_PICKUP",
          pickupDate: "2026-10-30",
          flightNumber: "BA75",
          dropoffLocation: "Mason Apartments, Ikoyi",
        }),
      );
      expect(firstTurn.draft.pickupLocation).toBeUndefined();
      expect(firstTurn.draft.pickupTime).toBeUndefined();
      expect(firstTurn.response?.text).toContain("vehicle type");
      expect(firstTurn.response?.text).not.toMatch(/one moment|let me check|searching now/i);
      expect(toolExecutorServiceMock.searchVehiclesFromExtracted).not.toHaveBeenCalled();
      expect(openaiCreate).toHaveBeenCalledTimes(2);

      if (!savedState) {
        throw new Error("Expected the first airport pickup turn to be persisted");
      }
      const stateAfterFirstTurn: BookingAgentState = savedState;
      stateServiceMock.loadState.mockResolvedValue(stateAfterFirstTurn);
      stateServiceMock.mergeWithExisting.mockImplementation((existing) => ({
        ...existing,
        inboundMessage: "SUV",
        inboundMessageId: "msg_vehicle_type",
        response: null,
        outboxItems: [],
        extraction: null,
        nextAction: null,
      }));

      googlePlacesServiceMock.validateAddress.mockResolvedValue({
        isValid: true,
        normalizedAddress: "Mason Apartments, Ikoyi, Lagos, Nigeria",
      });
      flightAwareServiceMock.searchAirportPickupFlight.mockResolvedValue({
        warning: null,
        flight: {
          flightNumber: "BA75",
          destination: "LOS",
          destinationIATA: "LOS",
          destinationName: "Murtala Muhammed International Airport",
          destinationCity: "Lagos",
          arrivalTime: "2026-10-30T09:00:00.000Z",
        },
      });
      mapsServiceMock.calculateAirportTripDuration.mockResolvedValue({
        durationMinutes: 45,
        distanceMeters: 25_000,
        isEstimate: false,
      });
      bookingLegServiceMock.generateLegs.mockReturnValue([
        {
          legDate: new Date("2026-10-30T09:40:00.000Z"),
          legStartTime: new Date("2026-10-30T09:40:00.000Z"),
          legEndTime: new Date("2026-10-30T10:34:00.000Z"),
        },
      ]);
      toolExecutorServiceMock.searchVehiclesFromExtracted.mockResolvedValue({
        exactMatches: [
          buildVehicleOption({
            id: "airport_suv",
            imageUrl: "https://cdn.tripdly.com/airport-suv.jpg",
          }),
        ],
        alternatives: [],
      });

      const secondTurn = await service.invoke({
        conversationId,
        messageId: "msg_vehicle_type",
        message: "SUV",
      });

      expect(flightAwareServiceMock.searchAirportPickupFlight).toHaveBeenCalledWith(
        "BA75",
        "2026-10-30",
      );
      expect(toolExecutorServiceMock.searchVehiclesFromExtracted).toHaveBeenCalledTimes(1);
      expect(openaiCreate).toHaveBeenCalledTimes(2);
      expect(secondTurn.stage).toBe("presenting_options");
      expect(secondTurn.draft.vehicleType).toBe("SUV");
      expect(secondTurn.response?.text).toContain("Here are your options");
      expect(secondTurn.outboxItems).toEqual([
        expect.objectContaining({
          dedupeKey: "booking-agent:msg_vehicle_type:intro",
          mode: "FREE_FORM",
          textBody: expect.stringContaining("Here are your options"),
        }),
        expect.objectContaining({
          dedupeKey: "booking-agent:msg_vehicle_type:vehicle:0",
          mode: "FREE_FORM",
          textBody: expect.stringContaining("Toyota Prado"),
          metaInteractive: expect.objectContaining({
            type: "button",
            header: {
              type: "image",
              image: { link: "https://cdn.tripdly.com/airport-suv.jpg" },
            },
            action: {
              buttons: expect.arrayContaining([
                expect.objectContaining({
                  type: "reply",
                  reply: expect.objectContaining({ id: "airport_suv" }),
                }),
              ]),
            },
          }),
        }),
      ]);
    });

    it("triggers search when all required fields collected", async () => {
      const existingState = buildInitialState();
      existingState.stage = "collecting";
      existingState.draft = {
        bookingType: "DAY",
        vehicleType: "SUV",
        pickupDate: "2026-03-01",
        pickupTime: "09:00",
        dropoffDate: "2026-03-01",
        pickupLocation: "Victoria Island",
      };
      stateServiceMock.loadState.mockResolvedValue(existingState);
      stateServiceMock.mergeWithExisting.mockReturnValue({
        ...existingState,
        inboundMessage: "No",
        inboundMessageId: messageId,
      });

      extractorServiceMock.extract.mockResolvedValue({
        intent: "provide_info",
        draftPatch: { dropoffLocation: "Lekki" },
        confidence: 0.9,
      });

      toolExecutorServiceMock.searchVehiclesFromExtracted.mockResolvedValue({
        exactMatches: [buildVehicleOption()],
        alternatives: [],
      });

      await service.invoke({
        conversationId,
        messageId,
        message: "Drop me off in Lekki",
      });

      expect(toolExecutorServiceMock.searchVehiclesFromExtracted).toHaveBeenCalled();
    });

    it("fills dropoffLocation when user says same place explicitly", async () => {
      const existingState = buildInitialState();
      existingState.stage = "collecting";
      existingState.draft = {
        bookingType: "DAY",
        vehicleType: "SUV",
        pickupDate: "2026-03-01",
        pickupTime: "09:00",
        dropoffDate: "2026-03-01",
        pickupLocation: "5 Glover Road, Ikoyi",
      };
      stateServiceMock.loadState.mockResolvedValue(existingState);
      stateServiceMock.mergeWithExisting.mockReturnValue({
        ...existingState,
        inboundMessage: "Drop me off at the same place",
        inboundMessageId: messageId,
      });

      extractorServiceMock.extract.mockResolvedValue({
        intent: "provide_info",
        draftPatch: { dropoffLocation: "Same as pickup location" },
        confidence: 0.9,
      });

      // Mock Google Places to return the same address (already specific enough)
      googlePlacesServiceMock.validateAddress.mockResolvedValue({
        isValid: true,
        normalizedAddress: "5 Glover Road, Ikoyi",
      });

      toolExecutorServiceMock.searchVehiclesFromExtracted.mockResolvedValue({
        exactMatches: [buildVehicleOption()],
        alternatives: [],
      });

      const result = await service.invoke({
        conversationId,
        messageId,
        message: "Drop me off at the same place",
      });

      expect(result.draft.dropoffLocation).toBe("5 Glover Road, Ikoyi");
      expect(googlePlacesServiceMock.validateAddress).toHaveBeenCalledTimes(1);
    });

    it("keeps dropoffLocation in sync when pickupLocation is normalized and they were equal", async () => {
      const existingState = buildInitialState();
      existingState.stage = "collecting";
      existingState.draft = {
        bookingType: "DAY",
        vehicleType: "SUV",
        pickupDate: "2026-03-01",
        pickupTime: "09:00",
        dropoffDate: "2026-03-01",
        pickupLocation: "Glover Road Ikoyi",
        dropoffLocation: "Glover Road Ikoyi", // Same as pickup (via "same location" instruction)
      };
      stateServiceMock.loadState.mockResolvedValue(existingState);
      stateServiceMock.mergeWithExisting.mockReturnValue({
        ...existingState,
        inboundMessage: "Yes",
        inboundMessageId: messageId,
      });

      extractorServiceMock.extract.mockResolvedValue({
        intent: "confirm",
        draftPatch: {},
        confidence: 0.9,
      });

      // Google Places normalizes the address
      googlePlacesServiceMock.validateAddress.mockResolvedValue({
        isValid: true,
        normalizedAddress: "12 Glover Road, Ikoyi, Lagos, Nigeria",
      });

      toolExecutorServiceMock.searchVehiclesFromExtracted.mockResolvedValue({
        exactMatches: [buildVehicleOption()],
        alternatives: [],
      });

      const result = await service.invoke({
        conversationId,
        messageId,
        message: "Yes",
      });

      // Both pickup and dropoff should be normalized to the same address
      expect(result.draft.pickupLocation).toBe("12 Glover Road, Ikoyi, Lagos, Nigeria");
      expect(result.draft.dropoffLocation).toBe("12 Glover Road, Ikoyi, Lagos, Nigeria");
    });

    it("normalizes dropoffLocation separately when it differs from pickupLocation", async () => {
      const existingState = buildInitialState();
      existingState.stage = "collecting";
      existingState.draft = {
        bookingType: "DAY",
        vehicleType: "SUV",
        pickupDate: "2026-03-01",
        pickupTime: "09:00",
        dropoffDate: "2026-03-01",
        pickupLocation: "Glover Road Ikoyi",
        dropoffLocation: "Lekki Phase 1", // Different from pickup
      };
      stateServiceMock.loadState.mockResolvedValue(existingState);
      stateServiceMock.mergeWithExisting.mockReturnValue({
        ...existingState,
        inboundMessage: "Yes",
        inboundMessageId: messageId,
      });

      extractorServiceMock.extract.mockResolvedValue({
        intent: "confirm",
        draftPatch: {},
        confidence: 0.9,
      });

      googlePlacesServiceMock.validateAddress
        .mockResolvedValueOnce({
          isValid: true,
          normalizedAddress: "12 Glover Road, Ikoyi, Lagos, Nigeria",
        })
        .mockResolvedValueOnce({
          isValid: true,
          normalizedAddress: "Lekki Phase 1, Lagos, Nigeria",
        });

      toolExecutorServiceMock.searchVehiclesFromExtracted.mockResolvedValue({
        exactMatches: [buildVehicleOption()],
        alternatives: [],
      });

      const result = await service.invoke({
        conversationId,
        messageId,
        message: "Yes",
      });

      // Pickup and dropoff should both be normalized independently.
      expect(result.draft.pickupLocation).toBe("12 Glover Road, Ikoyi, Lagos, Nigeria");
      expect(result.draft.dropoffLocation).toBe("Lekki Phase 1, Lagos, Nigeria");
    });

    it("validates dropoffLocation when it differs from pickupLocation", async () => {
      const existingState = buildInitialState();
      existingState.stage = "collecting";
      existingState.draft = {
        bookingType: "DAY",
        vehicleType: "SUV",
        pickupDate: "2026-03-01",
        pickupTime: "09:00",
        dropoffDate: "2026-03-01",
        pickupLocation: "Wheatbaker Hotel, Ikoyi",
        dropoffLocation: "Fagba",
      };
      stateServiceMock.loadState.mockResolvedValue(existingState);
      stateServiceMock.mergeWithExisting.mockReturnValue({ ...existingState });

      extractorServiceMock.extract.mockResolvedValue({
        intent: "confirm",
        draftPatch: {},
        confidence: 0.9,
      });

      googlePlacesServiceMock.validateAddress
        .mockResolvedValueOnce({
          isValid: true,
          normalizedAddress: "Wheatbaker Hotel, Ikoyi, Lagos, Nigeria",
        })
        .mockResolvedValueOnce({
          isValid: false,
          failureReason: "AREA_ONLY",
        });

      const result = await service.invoke({
        conversationId,
        messageId,
        message: "Yes",
      });

      expect(googlePlacesServiceMock.validateAddress).toHaveBeenNthCalledWith(
        1,
        "Wheatbaker Hotel, Ikoyi",
      );
      expect(googlePlacesServiceMock.validateAddress).toHaveBeenNthCalledWith(2, "Fagba");
      expect(toolExecutorServiceMock.searchVehiclesFromExtracted).not.toHaveBeenCalled();
      expect(result.stage).toBe("collecting");
      expect(result.draft.pickupLocation).toBe("Wheatbaker Hotel, Ikoyi, Lagos, Nigeria");
      expect(result.outboxItems[1]?.dedupeKey).toContain(":dropoff-address-suggestions");
      expect(result.outboxItems[1]?.textBody).toContain("drop-off address");
      expect(result.outboxItems[1]?.textBody).not.toContain("Did you mean one of these?");
    });

    it("skips dropoff validation when dropoff matches pickup", async () => {
      const existingState = buildInitialState();
      existingState.stage = "collecting";
      existingState.draft = {
        bookingType: "DAY",
        vehicleType: "SUV",
        pickupDate: "2026-03-01",
        pickupTime: "09:00",
        dropoffDate: "2026-03-01",
        pickupLocation: "Glover Road Ikoyi",
        dropoffLocation: "Glover Road Ikoyi",
      };
      stateServiceMock.loadState.mockResolvedValue(existingState);
      stateServiceMock.mergeWithExisting.mockReturnValue({ ...existingState });

      extractorServiceMock.extract.mockResolvedValue({
        intent: "confirm",
        draftPatch: {},
        confidence: 0.9,
      });

      googlePlacesServiceMock.validateAddress.mockResolvedValue({
        isValid: true,
        normalizedAddress: "12 Glover Road, Ikoyi, Lagos, Nigeria",
      });

      toolExecutorServiceMock.searchVehiclesFromExtracted.mockResolvedValue({
        exactMatches: [buildVehicleOption()],
        alternatives: [],
      });

      await service.invoke({
        conversationId,
        messageId,
        message: "Proceed",
      });

      expect(googlePlacesServiceMock.validateAddress).toHaveBeenCalledTimes(1);
    });

    it("passes availableOptions to responder after search", async () => {
      const vehicle = buildVehicleOption({ id: "veh_search_result" });
      const existingState = buildInitialState();
      existingState.stage = "collecting";
      existingState.draft = {
        bookingType: "DAY",
        vehicleType: "SUV",
        pickupDate: "2026-03-01",
        pickupTime: "09:00",
        dropoffDate: "2026-03-01",
        pickupLocation: "Victoria Island",
        dropoffLocation: "Lekki",
      };
      stateServiceMock.loadState.mockResolvedValue(existingState);
      stateServiceMock.mergeWithExisting.mockReturnValue({
        ...existingState,
        inboundMessage: "Yes",
        inboundMessageId: messageId,
      });

      extractorServiceMock.extract.mockResolvedValue({
        intent: "confirm",
        draftPatch: {},
        confidence: 0.9,
      });

      toolExecutorServiceMock.searchVehiclesFromExtracted.mockResolvedValue({
        exactMatches: [vehicle],
        alternatives: [],
      });

      await service.invoke({
        conversationId,
        messageId,
        message: "Yes, find me options",
      });

      // Verify responder was called with the search results
      expect(responderServiceMock.generateResponse).toHaveBeenCalled();
      const responderArg = responderServiceMock.generateResponse.mock.calls[0][0];
      expect(responderArg.availableOptions).toHaveLength(1);
      expect(responderArg.availableOptions[0].id).toBe("veh_search_result");
      expect(responderArg.stage).toBe("presenting_options");
    });

    it("validates pickup immediately in collecting stage when user provides vague area", async () => {
      const existingState = buildInitialState();
      existingState.stage = "collecting";
      existingState.draft = {
        bookingType: "DAY",
        pickupDate: "2026-03-01",
        pickupTime: "09:00",
        dropoffDate: "2026-03-01",
      };
      stateServiceMock.loadState.mockResolvedValue(existingState);
      stateServiceMock.mergeWithExisting.mockReturnValue({
        ...existingState,
        inboundMessage: "pick me up from Ikoyi",
        inboundMessageId: messageId,
      });

      extractorServiceMock.extract.mockResolvedValue({
        intent: "provide_info",
        draftPatch: { pickupLocation: "Ikoyi" },
        confidence: 0.9,
      });

      googlePlacesServiceMock.validateAddress.mockResolvedValue({
        isValid: false,
        failureReason: "AREA_ONLY",
      });

      const result = await service.invoke({
        conversationId,
        messageId,
        message: "pick me up from Ikoyi",
      });

      expect(googlePlacesServiceMock.validateAddress).toHaveBeenCalledWith("Ikoyi");
      expect(toolExecutorServiceMock.searchVehiclesFromExtracted).not.toHaveBeenCalled();
      expect(result.outboxItems).toHaveLength(2);
      expect(result.outboxItems[0]?.dedupeKey).toContain(":address-checking");
      expect(result.outboxItems[1]?.dedupeKey).toContain(":address-suggestions");
      expect(result.outboxItems[1]?.textBody).toContain("Please share the full pickup address");
      expect(result.outboxItems[1]?.textBody).not.toContain("Did you mean one of these?");
    });
  });
});
