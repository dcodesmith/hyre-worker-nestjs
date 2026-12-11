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
import { buildPricingPreview } from "./conversation.factory";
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
  let bookingCreationServiceMock: {
    createBooking: ReturnType<typeof vi.fn>;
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

    bookingCreationServiceMock = {
      createBooking: vi.fn().mockResolvedValue({
        bookingId: "booking_123",
        checkoutUrl: "https://pay.tripdly.com/checkout/booking_123",
      }),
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
        {
          provide: BookingAgentWindowPolicyService,
          useValue: { resolveOutboundMode: vi.fn().mockReturnValue("FREEFORM") },
        },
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
        {
          provide: DatabaseService,
          useValue: {
            whatsAppConversation: {
              findUnique: vi.fn().mockResolvedValue({
                phoneE164: "+2348012345678",
                profileName: "Test Customer",
              }),
            },
          },
        },
        {
          provide: WhatsAppPersistenceService,
          useValue: {
            getConversationLinkState: vi
              .fn()
              .mockResolvedValue({ linkedUserId: null, linkStatus: "UNLINKED" }),
          },
        },
        {
          provide: GooglePlacesService,
          useValue: {
            validateAddress: vi.fn().mockResolvedValue({
              isValid: true,
              normalizedAddress: "Victoria Island, Lagos, Nigeria",
            }),
          },
        },
        { provide: FlightAwareService, useValue: { searchAirportPickupFlight: vi.fn() } },
        { provide: MapsService, useValue: { calculateAirportTripDuration: vi.fn() } },
        { provide: BookingLegService, useValue: { generateLegs: vi.fn() } },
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
});
