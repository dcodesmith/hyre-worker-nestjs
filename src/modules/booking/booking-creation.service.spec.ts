import { ConfigService } from "@nestjs/config";
import { Test, TestingModule } from "@nestjs/testing";
import {
  BookingStatus,
  ChauffeurApprovalStatus,
  PaymentStatus,
  Prisma,
  ServiceTier,
  VehicleType,
} from "@prisma/client";
import Decimal from "decimal.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockPinoLoggerToken } from "@/testing/nest-pino-logger.mock";
import { normalizeBookingTimeWindow } from "../../shared/booking-time-window.helper";
import {
  createBooking,
  createBookingFinancials,
  createCar,
  createReferralProgram,
  createUser,
} from "../../shared/helper.fixtures";
import { InvalidBookingAddonsException } from "../addons/addons.error";
import { AddonsService } from "../addons/addons.service";
import { AnalyticsChannel } from "../analytics/analytics-event.schema";
import { AnalyticsIngestionService } from "../analytics/analytics-ingestion.service";
import type { AuthSession } from "../auth/guards/session.guard";
import { DatabaseService } from "../database/database.service";
import {
  FlightAlreadyLandedException,
  FlightNotFoundException,
} from "../flightaware/flightaware.error";
import type { ValidatedFlight } from "../flightaware/flightaware.interface";
import { FlightAwareService } from "../flightaware/flightaware.service";
import { FlutterwaveError } from "../flutterwave/flutterwave.interface";
import { FlutterwaveService } from "../flutterwave/flutterwave.service";
import { MapsService } from "../maps/maps.service";
import { ReferralProgramService } from "../referral/referral-program.service";
import {
  BookingCreationFailedException,
  BookingFlightWindowChangedException,
  BookingPaymentSyncFailedException,
  BookingPhoneVerificationRequiredException,
  BookingRequestInProgressException,
  BookingValidationException,
  CarNotAvailableException,
  CarNotFoundException,
  PaymentIntentFailedException,
  ReferralDiscountNoLongerAvailableException,
  TooManyPendingBookingsException,
} from "./booking.error";
import type { CreateBookingRequest } from "./booking.interface";
import { BookingCalculationService } from "./booking-calculation.service";
import { availableFleetChauffeurWhere } from "./booking-chauffeur-availability";
import { BookingCreationService } from "./booking-creation.service";
import { BookingCreationIdempotencyService } from "./booking-creation-idempotency.service";
import { BookingEligibilityService } from "./booking-eligibility.service";
import { BookingLegService } from "./booking-leg.service";
import { BookingPaymentService } from "./booking-payment.service";
import { BookingPersistenceService } from "./booking-persistence.service";
import { BookingReservationService } from "./booking-reservation.service";
import { BookingValidationService } from "./booking-validation.service";
import type { CreateBookingDto, CreateGuestBookingDto } from "./dto/create-booking.dto";
import { createGuestPhoneVerificationToken } from "./guest-phone-verification-token.helper";

// Helper to create valid booking input
const createBookingInput = (overrides: Partial<CreateBookingDto> = {}): CreateBookingDto => {
  const base = {
    carId: "car-123",
    startDate: new Date("2025-02-01T09:00:00Z"),
    endDate: new Date("2025-02-01T21:00:00Z"),
    pickupAddress: "Lagos Airport",
    bookingType: "DAY" as const,
    pickupTime: "9 AM",
    sameLocation: true as const,
    addonIds: [],
    requiresFullTank: false,
    useCredits: 0,
    expectedTotalAmount: "56437.50",
  };
  return { ...base, ...overrides } as CreateBookingDto;
};

const GUEST_PHONE_VERIFICATION_SECRET = "DNMM";

// Helper to create guest booking input
const createGuestBookingInput = (
  overrides: Partial<CreateGuestBookingDto> = {},
): CreateGuestBookingDto => {
  const guestPhone = overrides.guestPhone ?? "+2348012345678";
  const base = {
    ...createBookingInput(),
    guestEmail: "guest@example.com",
    guestName: "Guest User",
    guestPhone,
    guestPhoneVerificationToken: createGuestPhoneVerificationToken(
      guestPhone,
      GUEST_PHONE_VERIFICATION_SECRET,
    ),
  };
  return { ...base, ...overrides } as CreateGuestBookingDto;
};

// Helper to create session user context (AuthSession["user"] type from Better Auth)
const verifiedBookingUser = (overrides: Parameters<typeof createUser>[0] = {}) =>
  createUser({
    phoneNumber: "+2348012345678",
    phoneVerifiedAt: new Date("2026-01-01T00:00:00.000Z"),
    ...overrides,
  });

function mockTransactionUser(update: ReturnType<typeof vi.fn> = vi.fn()) {
  return {
    findUnique: vi.fn().mockResolvedValue({ id: "owner-123", isOwnerDriver: false }),
    findFirst: vi.fn().mockResolvedValue({ id: "chauffeur-hold" }),
    update,
  };
}

function mockQueryRaw(fallback: unknown = [{ id: "car-123" }]) {
  return vi.fn().mockImplementation((query: { strings?: readonly string[] }) => {
    const sql = query?.strings?.join(" ") ?? "";
    if (sql.includes("chauffeurCount")) {
      return [{ chauffeurCount: 2, occupiedSlotCount: 0 }];
    }
    return fallback;
  });
}

const createSessionUser = (overrides: Partial<AuthSession["user"]> = {}): AuthSession["user"] => ({
  id: "user-123",
  email: "user@example.com",
  name: "Test User",
  emailVerified: true,
  image: null,
  createdAt: new Date("2024-01-01T00:00:00Z"),
  updatedAt: new Date("2024-01-01T00:00:00Z"),
  roles: ["user"],
  ...overrides,
});

describe("BookingCreationService", () => {
  let service: {
    createBooking(
      request: Omit<CreateBookingRequest, "idempotencyKey">,
    ): Promise<Awaited<ReturnType<BookingCreationService["createBooking"]>>>;
  };
  let databaseService: DatabaseService;
  let validationService: BookingValidationService;
  let legService: BookingLegService;
  let calculationService: BookingCalculationService;
  let idempotencyService: BookingCreationIdempotencyService;
  let flutterwaveService: FlutterwaveService;
  let flightAwareService: FlightAwareService;
  let mapsService: MapsService;
  let addonsService: AddonsService;
  let analyticsIngestionService: { createBookingRequested: ReturnType<typeof vi.fn> };
  let referralProgramService: {
    getActiveProgram: ReturnType<typeof vi.fn>;
    getProgram: ReturnType<typeof vi.fn>;
    getActiveProgramForTransaction: ReturnType<typeof vi.fn>;
    getProgramForTransaction: ReturnType<typeof vi.fn>;
    calculateRefereeDiscount: ReturnType<typeof vi.fn>;
    calculateReferrerReward: ReturnType<typeof vi.fn>;
    calculateCreditsCap: ReturnType<typeof vi.fn>;
  };

  // Mock transaction function
  const mockTransaction = vi.fn();

  beforeEach(async () => {
    // Reset all mocks
    vi.clearAllMocks();
    mockTransaction.mockReset();
    referralProgramService = {
      getActiveProgram: vi.fn().mockResolvedValue(null),
      getProgram: vi.fn().mockResolvedValue(null),
      getActiveProgramForTransaction: vi.fn().mockResolvedValue(null),
      getProgramForTransaction: vi.fn().mockResolvedValue(null),
      calculateRefereeDiscount: vi.fn().mockReturnValue(new Decimal(0)),
      calculateReferrerReward: vi.fn().mockReturnValue(new Decimal(0)),
      calculateCreditsCap: vi.fn().mockReturnValue(new Decimal(30000)),
    };
    analyticsIngestionService = {
      createBookingRequested: vi.fn().mockResolvedValue(undefined),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BookingCreationService,
        { provide: ReferralProgramService, useValue: referralProgramService },
        {
          provide: AddonsService,
          useValue: {
            resolveBookingAddons: vi.fn().mockResolvedValue([]),
          },
        },
        { provide: AnalyticsIngestionService, useValue: analyticsIngestionService },
        {
          provide: DatabaseService,
          useValue: {
            car: { findUnique: vi.fn() },
            user: { findUnique: vi.fn(), update: vi.fn() },
            booking: {
              count: vi.fn().mockResolvedValue(0),
              create: vi.fn(),
              findFirst: vi.fn(),
              findUnique: vi.fn(),
              update: vi.fn(),
              updateMany: vi.fn(),
            },
            flight: { upsert: vi.fn(), updateMany: vi.fn() },
            referralProgram: { findMany: vi.fn(), findFirst: vi.fn() },
            referralReward: { create: vi.fn(), aggregate: vi.fn() },
            userReferralStats: { upsert: vi.fn() },
            $transaction: mockTransaction,
            $executeRaw: vi.fn().mockResolvedValue(0),
            $queryRaw: vi.fn(),
          },
        },
        {
          provide: BookingValidationService,
          useValue: {
            validateDates: vi.fn(),
            validateGuestRequirements: vi.fn(),
            validateAirportDropOff: vi.fn(),
            checkCarAvailability: vi.fn(),
            validateGuestEmail: vi.fn(),
            validateExpectedPrice: vi.fn(),
          },
        },
        {
          provide: BookingLegService,
          useValue: {
            generateLegs: vi.fn(),
          },
        },
        {
          provide: BookingCalculationService,
          useValue: {
            calculateBookingCost: vi.fn(),
          },
        },
        BookingEligibilityService,
        BookingPaymentService,
        BookingPersistenceService,
        BookingReservationService,
        {
          provide: BookingCreationIdempotencyService,
          useValue: {
            getCustomerScope: vi.fn().mockReturnValue("user:user-123"),
            createRequestHash: vi.fn().mockReturnValue("request-hash"),
            claim: vi.fn().mockResolvedValue({ kind: "claimed", id: "idempotency-123" }),
            attachBooking: vi.fn(),
            checkpointPaymentResult: vi.fn(),
            complete: vi.fn(),
            release: vi.fn(),
          },
        },
        {
          provide: ConfigService,
          useValue: {
            get: vi.fn().mockReturnValue("DNMM"),
          },
        },
        {
          provide: FlutterwaveService,
          useValue: {
            createPaymentIntent: vi.fn(),
            getWebhookUrl: vi.fn(),
          },
        },
        {
          provide: FlightAwareService,
          useValue: {
            searchAirportPickupFlight: vi.fn(),
          },
        },
        {
          provide: MapsService,
          useValue: {
            calculateAirportTripDuration: vi.fn(),
          },
        },
      ],
    })
      .useMocker(mockPinoLoggerToken)
      .compile();

    const bookingCreationService = module.get<BookingCreationService>(BookingCreationService);
    service = {
      createBooking: (request) =>
        bookingCreationService.createBooking({
          ...request,
          idempotencyKey: "test-idempotency-key",
        }),
    };
    databaseService = module.get<DatabaseService>(DatabaseService);
    validationService = module.get<BookingValidationService>(BookingValidationService);
    legService = module.get<BookingLegService>(BookingLegService);
    calculationService = module.get<BookingCalculationService>(BookingCalculationService);
    idempotencyService = module.get<BookingCreationIdempotencyService>(
      BookingCreationIdempotencyService,
    );
    flutterwaveService = module.get<FlutterwaveService>(FlutterwaveService);
    flightAwareService = module.get<FlightAwareService>(FlightAwareService);
    mapsService = module.get<MapsService>(MapsService);
    addonsService = module.get<AddonsService>(AddonsService);
  });
  describe("createBooking", () => {
    // Setup common mocks for successful booking flow
    // Validation methods now return void and throw on failure, so we just mock them to do nothing
    const setupSuccessfulMocks = () => {
      vi.mocked(validationService.validateDates).mockReturnValue(undefined);
      vi.mocked(validationService.validateGuestRequirements).mockReturnValue(undefined);
      vi.mocked(validationService.checkCarAvailability).mockResolvedValue(undefined);
      vi.mocked(validationService.validateGuestEmail).mockResolvedValue(undefined);
      vi.mocked(validationService.validateExpectedPrice).mockReturnValue(undefined);
      vi.mocked(addonsService.resolveBookingAddons).mockResolvedValue([]);

      vi.mocked(databaseService.car.findUnique).mockResolvedValue(createCar());
      vi.mocked(databaseService.user.findUnique).mockResolvedValue(verifiedBookingUser());

      vi.mocked(legService.generateLegs).mockReturnValue([
        {
          legDate: new Date("2025-02-01T00:00:00Z"),
          legStartTime: new Date("2025-02-01T09:00:00Z"),
          legEndTime: new Date("2025-02-01T21:00:00Z"),
        },
      ]);

      vi.mocked(calculationService.calculateBookingCost).mockResolvedValue(
        createBookingFinancials(),
      );

      vi.mocked(databaseService.referralProgram.findMany).mockResolvedValue([]);
      vi.mocked(databaseService.referralReward.aggregate).mockResolvedValue({
        _sum: { amount: new Decimal(10000) },
      } as never);
      vi.mocked(databaseService.$queryRaw).mockResolvedValue([{ amount: new Decimal(0) }] as never);

      vi.mocked(flutterwaveService.getWebhookUrl).mockReturnValue(
        "https://api.example.com/api/payments/callback",
      );

      // Setup transaction mock to execute the callback
      mockTransaction.mockImplementation(async (callback) => {
        const mockTx = {
          car: { findUnique: vi.fn().mockResolvedValue(createCar()) },
          flight: {
            upsert: vi.fn().mockResolvedValue({ id: "flight-123" }),
            updateMany: vi.fn(),
          },
          booking: {
            count: vi.fn().mockResolvedValue(0),
            create: vi.fn().mockResolvedValue({
              id: "booking-123",
              bookingReference: "BK-123456-ABC",
              totalAmount: new Decimal(56437.5),
              status: BookingStatus.PENDING,
            }),
            update: vi.fn(),
          },
          referralProgram: { findMany: vi.fn().mockResolvedValue([]) },
          referralReward: {
            create: vi.fn(),
            aggregate: vi.fn().mockResolvedValue({ _sum: { amount: new Decimal(10000) } }),
          },
          userReferralStats: { upsert: vi.fn() },
          user: mockTransactionUser(),
          $executeRaw: vi.fn().mockResolvedValue(0),
          $queryRaw: mockQueryRaw(),
        };

        return callback(mockTx);
      });

      vi.mocked(flutterwaveService.createPaymentIntent).mockResolvedValue({
        paymentIntentId: "pi-123",
        checkoutUrl: "https://checkout.flutterwave.com/pay/abc123",
      });
    };

    it("should create a booking successfully for authenticated user", async () => {
      setupSuccessfulMocks();

      const booking = createBookingInput();
      const user = createSessionUser();

      const result = await service.createBooking({ input: booking, sessionUser: user });

      expect(result).toEqual({
        bookingId: "booking-123",
        txRef: "pi-123",
        checkoutUrl: "https://checkout.flutterwave.com/pay/abc123",
        totalAmount: 56437.5,
        currency: "NGN",
        bookingStatus: BookingStatus.PENDING,
        reservationExpiresAt: expect.any(String),
      });

      expect(validationService.validateDates).toHaveBeenCalledWith({
        startDate: booking.startDate,
        endDate: booking.endDate,
        bookingType: booking.bookingType,
      });

      expect(validationService.checkCarAvailability).toHaveBeenCalledWith({
        carId: booking.carId,
        startDate: booking.startDate,
        endDate: booking.endDate,
      });

      expect(calculationService.calculateBookingCost).toHaveBeenCalled();
      expect(addonsService.resolveBookingAddons).toHaveBeenCalledWith([], "DAY", 1);
      expect(addonsService.resolveBookingAddons).toHaveBeenCalledWith(
        [],
        "DAY",
        1,
        expect.anything(),
      );
      expect(flutterwaveService.createPaymentIntent).toHaveBeenCalled();
      expect(idempotencyService.checkpointPaymentResult).toHaveBeenCalledWith({
        idempotencyId: "idempotency-123",
        bookingId: "booking-123",
        paymentIntentId: "pi-123",
        reservationExpiresAt: expect.any(Date),
        paymentStatusTokenHash: null,
        response: result,
      });
    });

    it("sorts addonIds before hashing the idempotency request", async () => {
      setupSuccessfulMocks();

      await service.createBooking({
        input: createBookingInput({ addonIds: ["addon-b", "addon-a"] }),
        sessionUser: createSessionUser(),
      });

      expect(idempotencyService.createRequestHash).toHaveBeenCalledWith(
        expect.objectContaining({ addonIds: ["addon-a", "addon-b"] }),
        undefined,
      );
    });

    it("records BOOKING_REQUESTED inside the booking transaction", async () => {
      setupSuccessfulMocks();
      const searchId = "01994a1d-4263-7000-8000-000000000010";
      let transactionClient: unknown;
      mockTransaction.mockImplementation(async (callback) => {
        const mockTx = {
          car: { findUnique: vi.fn().mockResolvedValue(createCar()) },
          flight: {
            upsert: vi.fn().mockResolvedValue({ id: "flight-123" }),
            updateMany: vi.fn(),
          },
          booking: {
            count: vi.fn().mockResolvedValue(0),
            create: vi.fn().mockResolvedValue({
              id: "booking-123",
              bookingReference: "BK-123456-ABC",
              totalAmount: new Decimal(56437.5),
              status: BookingStatus.PENDING,
              createdAt: new Date("2026-02-01T12:00:00.000Z"),
            }),
            update: vi.fn(),
          },
          referralProgram: { findMany: vi.fn().mockResolvedValue([]) },
          referralReward: {
            create: vi.fn(),
            aggregate: vi.fn().mockResolvedValue({ _sum: { amount: new Decimal(10000) } }),
          },
          userReferralStats: { upsert: vi.fn() },
          user: mockTransactionUser(),
          $executeRaw: vi.fn().mockResolvedValue(0),
          $queryRaw: mockQueryRaw(),
        };
        transactionClient = mockTx;
        return callback(mockTx);
      });

      await service.createBooking({
        input: createBookingInput({ searchId }),
        sessionUser: createSessionUser(),
      });

      expect(analyticsIngestionService.createBookingRequested).toHaveBeenCalledTimes(1);
      expect(analyticsIngestionService.createBookingRequested).toHaveBeenCalledWith(
        {
          actorUserId: "user-123",
          bookingId: "booking-123",
          channel: AnalyticsChannel.WEB,
          occurredAt: new Date("2026-02-01T12:00:00.000Z"),
          searchId,
          payload: {
            bookingType: "DAY",
            startDate: "2025-02-01T09:00:00.000Z",
            endDate: "2025-02-01T21:00:00.000Z",
            carId: "car-123",
            vehicleType: VehicleType.SEDAN,
            serviceTier: ServiceTier.STANDARD,
            amount: "56437.50",
            currency: "NGN",
            market: {
              countryCode: "NG",
              marketCode: "LAGOS",
              timezone: "Africa/Lagos",
            },
          },
        },
        transactionClient,
      );
      expect(analyticsIngestionService.createBookingRequested.mock.calls[0]?.[1]).toBe(
        transactionClient,
      );
    });

    it("records MOBILE_APP when the client type header is mobile", async () => {
      setupSuccessfulMocks();

      await service.createBooking({
        input: createBookingInput(),
        sessionUser: createSessionUser(),
        requestHeaders: { "x-client-type": "mobile" },
      });

      expect(analyticsIngestionService.createBookingRequested).toHaveBeenCalledWith(
        expect.objectContaining({ channel: AnalyticsChannel.MOBILE_APP }),
        expect.anything(),
      );
    });

    it("uses an explicit WhatsApp channel instead of the request header", async () => {
      setupSuccessfulMocks();

      await service.createBooking({
        input: createBookingInput(),
        sessionUser: createSessionUser(),
        requestHeaders: { "x-client-type": "mobile" },
        context: { analyticsChannel: AnalyticsChannel.WHATSAPP },
      });

      expect(analyticsIngestionService.createBookingRequested).toHaveBeenCalledWith(
        expect.objectContaining({ channel: AnalyticsChannel.WHATSAPP }),
        expect.anything(),
      );
    });

    it("fails the booking when the booking-requested event fails", async () => {
      setupSuccessfulMocks();
      analyticsIngestionService.createBookingRequested.mockRejectedValueOnce(
        new Error("analytics insert failed"),
      );

      await expect(
        service.createBooking({
          input: createBookingInput(),
          sessionUser: createSessionUser(),
        }),
      ).rejects.toBeInstanceOf(BookingCreationFailedException);

      expect(analyticsIngestionService.createBookingRequested).toHaveBeenCalledTimes(1);
      expect(idempotencyService.attachBooking).not.toHaveBeenCalled();
      expect(flutterwaveService.createPaymentIntent).not.toHaveBeenCalled();
      expect(idempotencyService.checkpointPaymentResult).not.toHaveBeenCalled();
    });

    it("replays an authenticated request before rechecking phone verification", async () => {
      setupSuccessfulMocks();
      vi.mocked(databaseService.user.findUnique).mockResolvedValue(
        createUser({ phoneNumber: "+2348012345678", phoneVerifiedAt: null }),
      );
      const replay = {
        bookingId: "booking-existing",
        txRef: "pi-existing",
        checkoutUrl: "https://checkout.example/existing",
        totalAmount: 100,
        currency: "NGN" as const,
        bookingStatus: BookingStatus.PENDING,
        reservationExpiresAt: "2026-08-02T20:10:00.000Z",
      };
      vi.mocked(idempotencyService.claim).mockResolvedValue({ kind: "replay", response: replay });

      await expect(
        service.createBooking({
          input: createBookingInput({
            searchId: "01994a1d-4263-7000-8000-000000000010",
          }),
          sessionUser: createSessionUser(),
        }),
      ).resolves.toEqual(replay);

      expect(databaseService.user.findUnique).not.toHaveBeenCalled();
      expect(analyticsIngestionService.createBookingRequested).not.toHaveBeenCalled();
      expect(mockTransaction).not.toHaveBeenCalled();
    });

    it("passes resolved add-ons into financial calculation", async () => {
      setupSuccessfulMocks();
      const resolvedAddons = [
        {
          id: "addon-wifi",
          code: "WIFI_HOTSPOT",
          name: "Wi-Fi Hotspot",
          pricingUnit: "PER_BOOKING" as const,
          financialTreatment: "PLATFORM" as const,
          unitPrice: new Decimal(10000),
          quantity: 1,
          totalPrice: new Decimal(10000),
        },
      ];
      vi.mocked(addonsService.resolveBookingAddons).mockResolvedValue(resolvedAddons);

      await service.createBooking({
        input: createBookingInput({ addonIds: ["addon-wifi"] }),
        sessionUser: createSessionUser(),
      });

      expect(vi.mocked(calculationService.calculateBookingCost).mock.calls[0][0]).toEqual(
        expect.objectContaining({ addons: resolvedAddons }),
      );
    });

    it("rethrows invalid booking add-ons from the create transaction", async () => {
      setupSuccessfulMocks();
      vi.mocked(addonsService.resolveBookingAddons)
        .mockResolvedValueOnce([])
        .mockRejectedValueOnce(new InvalidBookingAddonsException());

      await expect(
        service.createBooking({
          input: createBookingInput({ addonIds: ["addon-missing"] }),
          sessionUser: createSessionUser(),
        }),
      ).rejects.toBeInstanceOf(InvalidBookingAddonsException);
    });

    it("rethrows invalid booking add-ons before the create transaction", async () => {
      setupSuccessfulMocks();
      vi.mocked(addonsService.resolveBookingAddons).mockRejectedValue(
        new InvalidBookingAddonsException(),
      );

      await expect(
        service.createBooking({
          input: createBookingInput({ addonIds: ["addon-missing"] }),
          sessionUser: createSessionUser(),
        }),
      ).rejects.toBeInstanceOf(InvalidBookingAddonsException);
      expect(mockTransaction).not.toHaveBeenCalled();
    });

    it("rechecks and applies referral credits inside the booking transaction", async () => {
      setupSuccessfulMocks();
      const program = createReferralProgram();
      referralProgramService.getProgram.mockResolvedValue(program);
      referralProgramService.getProgramForTransaction.mockResolvedValue(program);
      referralProgramService.calculateCreditsCap.mockReturnValue(new Decimal(30000));

      await service.createBooking({
        input: createBookingInput({ useCredits: 5000 }),
        sessionUser: createSessionUser(),
      });

      expect(calculationService.calculateBookingCost).toHaveBeenLastCalledWith(
        expect.objectContaining({
          userCreditsBalance: new Decimal(10000),
          creditsToUse: new Decimal(5000),
        }),
        expect.anything(),
      );
    });

    it("rejects an authenticated booking when the phone is missing or unverified", async () => {
      setupSuccessfulMocks();
      vi.mocked(databaseService.user.findUnique).mockResolvedValue(
        createUser({ phoneNumber: "+2348012345678", phoneVerifiedAt: null }),
      );

      const error = await service
        .createBooking({ input: createBookingInput(), sessionUser: createSessionUser() })
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(BookingPhoneVerificationRequiredException);
      expect((error as BookingPhoneVerificationRequiredException).getErrorCode()).toBe(
        "BOOKING_PHONE_VERIFICATION_REQUIRED",
      );
      expect(mockTransaction).not.toHaveBeenCalled();
    });

    it("rejects an authenticated booking when the user has no phone number", async () => {
      setupSuccessfulMocks();
      vi.mocked(databaseService.user.findUnique).mockResolvedValue(
        createUser({
          phoneNumber: null,
          phoneVerifiedAt: new Date("2026-01-01T00:00:00.000Z"),
        }),
      );

      await expect(
        service.createBooking({ input: createBookingInput(), sessionUser: createSessionUser() }),
      ).rejects.toBeInstanceOf(BookingPhoneVerificationRequiredException);
    });

    it("should create a booking successfully for guest user", async () => {
      setupSuccessfulMocks();
      vi.mocked(databaseService.user.findUnique).mockResolvedValue(
        createUser({ phoneNumber: null, phoneVerifiedAt: null }),
      );

      const booking = createGuestBookingInput();

      const result = await service.createBooking({ input: booking, sessionUser: null });

      expect(databaseService.user.findUnique).not.toHaveBeenCalled();
      expect(result).toEqual({
        bookingId: "booking-123",
        txRef: "pi-123",
        checkoutUrl: "https://checkout.flutterwave.com/pay/abc123",
        totalAmount: 56437.5,
        currency: "NGN",
        bookingStatus: BookingStatus.PENDING,
        reservationExpiresAt: expect.any(String),
        paymentStatusToken: expect.any(String),
      });

      expect(validationService.validateGuestEmail).toHaveBeenCalledWith(booking);
      expect(idempotencyService.checkpointPaymentResult).toHaveBeenCalledWith({
        idempotencyId: "idempotency-123",
        bookingId: "booking-123",
        paymentIntentId: "pi-123",
        reservationExpiresAt: expect.any(Date),
        paymentStatusTokenHash: expect.any(String),
        response: result,
      });
    });

    it("rejects a guest booking without a valid phone proof", async () => {
      setupSuccessfulMocks();

      await expect(
        service.createBooking({
          input: createGuestBookingInput({ guestPhoneVerificationToken: undefined }),
          sessionUser: null,
        }),
      ).rejects.toBeInstanceOf(BookingPhoneVerificationRequiredException);
      await expect(
        service.createBooking({
          input: createGuestBookingInput({ guestPhoneVerificationToken: "forged-proof" }),
          sessionUser: null,
        }),
      ).rejects.toBeInstanceOf(BookingPhoneVerificationRequiredException);
      expect(validationService.validateGuestEmail).not.toHaveBeenCalled();
      expect(mockTransaction).not.toHaveBeenCalled();
    });

    it("replays or resumes a claimed guest booking before phone proof validation", async () => {
      const replay = {
        bookingId: "booking-existing",
        txRef: "pi-existing",
        checkoutUrl: "https://checkout.example/existing",
        totalAmount: 100,
        currency: "NGN" as const,
        bookingStatus: BookingStatus.PENDING,
        reservationExpiresAt: "2026-08-02T20:10:00.000Z",
      };
      const expiredProof = createGuestPhoneVerificationToken(
        "+2348012345678",
        GUEST_PHONE_VERIFICATION_SECRET,
        Date.now() - 31 * 60_000,
      );
      vi.mocked(idempotencyService.claim).mockResolvedValue({ kind: "replay", response: replay });

      await expect(
        service.createBooking({
          input: createGuestBookingInput({ guestPhoneVerificationToken: undefined }),
          sessionUser: null,
        }),
      ).resolves.toEqual(replay);
      await expect(
        service.createBooking({
          input: createGuestBookingInput({ guestPhoneVerificationToken: expiredProof }),
          sessionUser: null,
        }),
      ).resolves.toEqual(replay);

      vi.mocked(idempotencyService.claim).mockResolvedValueOnce({
        kind: "resume",
        id: "idempotency-123",
        bookingId: "booking-123",
      });
      vi.mocked(databaseService.booking.findUnique).mockResolvedValueOnce(
        createBooking({
          id: "booking-123",
          paymentIntent: "booking-123",
          status: BookingStatus.PENDING,
          paymentStatus: PaymentStatus.UNPAID,
        }),
      );

      await expect(
        service.createBooking({
          input: createGuestBookingInput({ guestPhoneVerificationToken: expiredProof }),
          sessionUser: null,
        }),
      ).rejects.toBeInstanceOf(BookingRequestInProgressException);

      expect(validationService.validateGuestEmail).not.toHaveBeenCalled();
      expect(mockTransaction).not.toHaveBeenCalled();
      expect(flutterwaveService.createPaymentIntent).not.toHaveBeenCalled();
      expect(analyticsIngestionService.createBookingRequested).not.toHaveBeenCalled();
    });

    it("allows a WhatsApp guest booking without a web phone proof", async () => {
      setupSuccessfulMocks();
      const booking = createGuestBookingInput({ guestPhoneVerificationToken: undefined });

      const result = await service.createBooking({
        input: booking,
        sessionUser: null,
        context: { guestContactSource: "WHATSAPP_AGENT" },
      });

      expect(result.bookingId).toBe("booking-123");
      expect(validationService.validateGuestEmail).toHaveBeenCalledWith(booking);
    });

    it("normalizes DAY booking window before validation", async () => {
      setupSuccessfulMocks();

      const booking = createBookingInput({
        startDate: new Date("2026-03-03T00:00:00.000Z"),
        endDate: new Date("2026-03-03T00:00:00.000Z"),
        bookingType: "DAY",
        pickupTime: "10 AM",
      });
      const user = createSessionUser();

      await service.createBooking({ input: booking, sessionUser: user });

      expect(validationService.validateDates).toHaveBeenCalledWith({
        startDate: new Date("2026-03-03T10:00:00.000Z"),
        endDate: new Date("2026-03-03T22:00:00.000Z"),
        bookingType: "DAY",
      });
      expect(validationService.checkCarAvailability).toHaveBeenCalledWith(
        expect.objectContaining({
          startDate: new Date("2026-03-03T10:00:00.000Z"),
          endDate: new Date("2026-03-03T22:00:00.000Z"),
        }),
      );
    });

    it("should throw BookingValidationException when date validation fails", async () => {
      vi.mocked(databaseService.user.findUnique).mockResolvedValue(verifiedBookingUser());
      vi.mocked(validationService.validateDates).mockImplementation(() => {
        throw new BookingValidationException([
          { field: "startDate", message: "Start date cannot be in the past" },
        ]);
      });

      const booking = createBookingInput();
      const user = createSessionUser();

      await expect(service.createBooking({ input: booking, sessionUser: user })).rejects.toThrow(
        BookingValidationException,
      );

      expect(validationService.checkCarAvailability).not.toHaveBeenCalled();
    });

    it("should throw CarNotAvailableException when car is not available", async () => {
      vi.mocked(databaseService.user.findUnique).mockResolvedValue(verifiedBookingUser());
      vi.mocked(validationService.validateDates).mockReturnValue(undefined);
      vi.mocked(validationService.checkCarAvailability).mockRejectedValue(
        new CarNotAvailableException("car-123", "Car is not available for the selected dates"),
      );

      const booking = createBookingInput();
      const user = createSessionUser();

      await expect(service.createBooking({ input: booking, sessionUser: user })).rejects.toThrow(
        CarNotAvailableException,
      );

      expect(databaseService.car.findUnique).not.toHaveBeenCalled();
    });

    it("maps the database overlap constraint to CarNotAvailableException", async () => {
      setupSuccessfulMocks();
      mockTransaction.mockRejectedValueOnce(
        new Prisma.PrismaClientUnknownRequestError(
          'Database error code: 23P01 constraint "Booking_car_active_window_excl"',
          { clientVersion: "test" },
        ),
      );

      await expect(
        service.createBooking({
          input: createBookingInput(),
          sessionUser: createSessionUser(),
        }),
      ).rejects.toThrow(CarNotAvailableException);
      expect(flutterwaveService.createPaymentIntent).not.toHaveBeenCalled();
    });

    it("leaves the chauffeur unassigned for a fleet owner who is not the driver", async () => {
      setupSuccessfulMocks();
      const createBooking = vi.fn().mockResolvedValue({
        id: "booking-123",
        bookingReference: "BK-123456-ABC",
        totalAmount: new Decimal(56437.5),
        status: BookingStatus.PENDING,
      });
      const findFirst = vi.fn();
      mockTransaction.mockImplementation(async (callback) =>
        callback({
          car: { findUnique: vi.fn().mockResolvedValue(createCar()) },
          $executeRaw: vi.fn().mockResolvedValue(0),
          $queryRaw: mockQueryRaw(),
          flight: {
            upsert: vi.fn().mockResolvedValue({ id: "flight-123" }),
            updateMany: vi.fn(),
          },
          booking: { count: vi.fn().mockResolvedValue(0), create: createBooking, update: vi.fn() },
          referralProgram: { findMany: vi.fn().mockResolvedValue([]) },
          referralReward: {
            create: vi.fn(),
            aggregate: vi.fn().mockResolvedValue({ _sum: { amount: new Decimal(10000) } }),
          },
          userReferralStats: { upsert: vi.fn() },
          user: {
            findUnique: vi.fn().mockResolvedValue({ id: "owner-123", isOwnerDriver: false }),
            findFirst,
            update: vi.fn(),
          },
        }),
      );

      await service.createBooking({
        input: createBookingInput(),
        sessionUser: createSessionUser(),
      });

      expect(findFirst).not.toHaveBeenCalled();
      expect(createBooking).toHaveBeenCalledWith({
        data: expect.objectContaining({
          status: BookingStatus.PENDING,
          paymentStatus: PaymentStatus.UNPAID,
          chauffeurId: null,
        }),
      });
    });

    it("assigns the owner-driver when that owner is the only driver", async () => {
      setupSuccessfulMocks();
      const booking = createBookingInput();
      const window = normalizeBookingTimeWindow({
        bookingType: booking.bookingType,
        startDate: booking.startDate,
        endDate: booking.endDate,
        pickupTime: booking.pickupTime,
      });
      const findFirst = vi.fn().mockResolvedValue({ id: "owner-123" });
      const createBooking = vi.fn().mockResolvedValue({
        id: "booking-123",
        bookingReference: "BK-123456-ABC",
        totalAmount: new Decimal(56437.5),
        status: BookingStatus.PENDING,
      });
      mockTransaction.mockImplementation(async (callback) =>
        callback({
          car: { findUnique: vi.fn().mockResolvedValue(createCar()) },
          $executeRaw: vi.fn().mockResolvedValue(0),
          $queryRaw: mockQueryRaw(),
          flight: {
            upsert: vi.fn().mockResolvedValue({ id: "flight-123" }),
            updateMany: vi.fn(),
          },
          booking: { count: vi.fn().mockResolvedValue(0), create: createBooking, update: vi.fn() },
          referralProgram: { findMany: vi.fn().mockResolvedValue([]) },
          referralReward: {
            create: vi.fn(),
            aggregate: vi.fn().mockResolvedValue({ _sum: { amount: new Decimal(10000) } }),
          },
          userReferralStats: { upsert: vi.fn() },
          user: {
            findUnique: vi.fn().mockResolvedValue({ id: "owner-123", isOwnerDriver: true }),
            findFirst,
            update: vi.fn(),
          },
        }),
      );

      await service.createBooking({ input: booking, sessionUser: createSessionUser() });

      expect(findFirst).toHaveBeenCalledWith({
        where: {
          id: "owner-123",
          chauffeurApprovalStatus: ChauffeurApprovalStatus.APPROVED,
          ...availableFleetChauffeurWhere({
            ownerId: "owner-123",
            startDate: window.startDate,
            endDate: window.endDate,
          }),
        },
        select: { id: true },
      });
      expect(createBooking).toHaveBeenCalledWith({
        data: expect.objectContaining({
          status: BookingStatus.PENDING,
          paymentStatus: PaymentStatus.UNPAID,
          chauffeurId: "owner-123",
        }),
      });
    });

    it("rejects a fleet booking when every chauffeur slot is already taken", async () => {
      setupSuccessfulMocks();
      const createBooking = vi.fn();
      mockTransaction.mockImplementation(async (callback) =>
        callback({
          car: { findUnique: vi.fn().mockResolvedValue(createCar()) },
          $executeRaw: vi.fn().mockResolvedValue(0),
          $queryRaw: vi.fn().mockImplementation((query: { strings?: readonly string[] }) => {
            const sql = query?.strings?.join(" ") ?? "";
            if (sql.includes("chauffeurCount")) {
              return [{ chauffeurCount: 1, occupiedSlotCount: 1 }];
            }
            return [{ id: "car-123" }];
          }),
          flight: { upsert: vi.fn(), updateMany: vi.fn() },
          booking: { count: vi.fn().mockResolvedValue(0), create: createBooking, update: vi.fn() },
          referralProgram: { findMany: vi.fn().mockResolvedValue([]) },
          referralReward: { create: vi.fn() },
          userReferralStats: { upsert: vi.fn() },
          user: {
            findUnique: vi.fn().mockResolvedValue({ id: "owner-123", isOwnerDriver: false }),
            findFirst: vi.fn(),
            update: vi.fn(),
          },
        }),
      );

      const error = await service
        .createBooking({ input: createBookingInput(), sessionUser: createSessionUser() })
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(CarNotAvailableException);
      expect((error as CarNotAvailableException).getErrorCode()).toBe("CAR_NOT_AVAILABLE");
      expect(createBooking).not.toHaveBeenCalled();
      expect(flutterwaveService.createPaymentIntent).not.toHaveBeenCalled();
    });

    it("rejects an owner-driver booking when that owner is not free", async () => {
      setupSuccessfulMocks();
      const createBooking = vi.fn();
      mockTransaction.mockImplementation(async (callback) =>
        callback({
          car: { findUnique: vi.fn().mockResolvedValue(createCar()) },
          $executeRaw: vi.fn().mockResolvedValue(0),
          $queryRaw: mockQueryRaw(),
          flight: { upsert: vi.fn(), updateMany: vi.fn() },
          booking: { count: vi.fn().mockResolvedValue(0), create: createBooking, update: vi.fn() },
          referralProgram: { findMany: vi.fn().mockResolvedValue([]) },
          referralReward: { create: vi.fn() },
          userReferralStats: { upsert: vi.fn() },
          user: {
            findUnique: vi.fn().mockResolvedValue({ id: "owner-123", isOwnerDriver: true }),
            findFirst: vi.fn().mockResolvedValue(null),
            update: vi.fn(),
          },
        }),
      );

      const error = await service
        .createBooking({ input: createBookingInput(), sessionUser: createSessionUser() })
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(CarNotAvailableException);
      expect((error as CarNotAvailableException).getErrorCode()).toBe("CAR_NOT_AVAILABLE");
      expect(createBooking).not.toHaveBeenCalled();
      expect(flutterwaveService.createPaymentIntent).not.toHaveBeenCalled();
    });

    it("should throw BookingValidationException when guest email is registered", async () => {
      vi.mocked(validationService.validateDates).mockReturnValue(undefined);
      vi.mocked(validationService.checkCarAvailability).mockResolvedValue(undefined);
      vi.mocked(validationService.validateGuestEmail).mockRejectedValue(
        new BookingValidationException([
          { field: "guestEmail", message: "This email is already registered" },
        ]),
      );

      const booking = createGuestBookingInput();

      await expect(service.createBooking({ input: booking, sessionUser: null })).rejects.toThrow(
        BookingValidationException,
      );
    });

    it("should throw BookingValidationException when user is null but booking lacks guest fields", async () => {
      vi.mocked(validationService.validateGuestRequirements).mockImplementation(() => {
        throw new BookingValidationException([
          { field: "guestEmail", message: "Guest email is required for unauthenticated bookings" },
        ]);
      });

      // Use a non-guest booking (no guestEmail, guestName, guestPhone)
      const booking = createBookingInput();

      // Pass user: null with a non-guest booking
      await expect(service.createBooking({ input: booking, sessionUser: null })).rejects.toThrow(
        BookingValidationException,
      );
      expect(validationService.checkCarAvailability).not.toHaveBeenCalled();
    });

    it("should throw CarNotFoundException when car does not exist", async () => {
      vi.mocked(databaseService.user.findUnique).mockResolvedValue(verifiedBookingUser());
      vi.mocked(validationService.validateDates).mockReturnValue(undefined);
      vi.mocked(validationService.checkCarAvailability).mockResolvedValue(undefined);
      vi.mocked(databaseService.car.findUnique).mockResolvedValue(null);

      const booking = createBookingInput();
      const user = createSessionUser();

      await expect(service.createBooking({ input: booking, sessionUser: user })).rejects.toThrow(
        CarNotFoundException,
      );
    });

    it("should throw BookingValidationException when price does not match", async () => {
      vi.mocked(databaseService.user.findUnique).mockResolvedValue(verifiedBookingUser());
      vi.mocked(validationService.validateDates).mockReturnValue(undefined);
      vi.mocked(validationService.checkCarAvailability).mockResolvedValue(undefined);
      vi.mocked(databaseService.car.findUnique).mockResolvedValue(createCar());
      vi.mocked(legService.generateLegs).mockReturnValue([
        {
          legDate: new Date("2025-02-01T00:00:00Z"),
          legStartTime: new Date("2025-02-01T09:00:00Z"),
          legEndTime: new Date("2025-02-01T21:00:00Z"),
        },
      ]);
      vi.mocked(calculationService.calculateBookingCost).mockResolvedValue(
        createBookingFinancials(),
      );
      vi.mocked(databaseService.referralProgram.findMany).mockResolvedValue([]);
      vi.mocked(validationService.validateExpectedPrice).mockImplementation(() => {
        throw new BookingValidationException([
          { field: "expectedTotalAmount", message: "Price mismatch" },
        ]);
      });

      const booking = createBookingInput({ expectedTotalAmount: "10000" });
      const user = createSessionUser();

      await expect(service.createBooking({ input: booking, sessionUser: user })).rejects.toThrow(
        BookingValidationException,
      );
    });

    it("should throw PaymentIntentFailedException and keep booking UNPAID when payment creation fails", async () => {
      setupSuccessfulMocks();

      // Override createPaymentIntent to throw after transaction commits
      vi.mocked(flutterwaveService.createPaymentIntent).mockRejectedValue(
        new FlutterwaveError("Payment failed", "PAYMENT_FAILED"),
      );

      const booking = createBookingInput();
      const user = createSessionUser();

      await expect(service.createBooking({ input: booking, sessionUser: user })).rejects.toThrow(
        PaymentIntentFailedException,
      );

      // Verify booking remained in UNPAID state (compensation logic)
      expect(databaseService.booking.updateMany).toHaveBeenCalledWith({
        where: { id: "booking-123", paymentStatus: { not: PaymentStatus.PAID } },
        data: { paymentStatus: PaymentStatus.UNPAID },
      });
    });

    it("preserves payment failure when markBookingUnpaid fails", async () => {
      setupSuccessfulMocks();

      vi.mocked(flutterwaveService.createPaymentIntent).mockRejectedValue(
        new FlutterwaveError("Payment failed", "PAYMENT_FAILED"),
      );
      vi.mocked(databaseService.booking.updateMany).mockRejectedValueOnce(
        new Error("db unavailable while marking unpaid"),
      );

      const booking = createBookingInput();
      const user = createSessionUser();

      await expect(service.createBooking({ input: booking, sessionUser: user })).rejects.toThrow(
        BookingCreationFailedException,
      );
    });

    it("throws BookingPaymentSyncFailedException when payment sync update fails", async () => {
      setupSuccessfulMocks();
      vi.mocked(idempotencyService.complete).mockRejectedValueOnce(
        new Error("failed to save payment intent"),
      );

      const booking = createBookingInput();
      const user = createSessionUser();

      await expect(service.createBooking({ input: booking, sessionUser: user })).rejects.toThrow(
        BookingPaymentSyncFailedException,
      );
      expect(databaseService.booking.updateMany).not.toHaveBeenCalled();
    });

    it("does not create another payment intent when resuming an uncertain provider result", async () => {
      vi.mocked(databaseService.user.findUnique).mockResolvedValue(verifiedBookingUser());
      vi.mocked(idempotencyService.claim).mockResolvedValueOnce({
        kind: "resume",
        id: "idempotency-123",
        bookingId: "booking-123",
      });
      vi.mocked(databaseService.booking.findUnique).mockResolvedValueOnce(
        createBooking({
          id: "booking-123",
          paymentIntent: "booking-123",
          status: BookingStatus.PENDING,
          paymentStatus: PaymentStatus.UNPAID,
        }),
      );

      await expect(
        service.createBooking({ input: createBookingInput(), sessionUser: createSessionUser() }),
      ).rejects.toThrow(BookingRequestInProgressException);

      expect(flutterwaveService.createPaymentIntent).not.toHaveBeenCalled();
    });

    it("should throw BookingCreationFailedException when numberOfLegs is zero", async () => {
      vi.mocked(databaseService.user.findUnique).mockResolvedValue(verifiedBookingUser());
      vi.mocked(validationService.validateDates).mockReturnValue(undefined);
      vi.mocked(validationService.checkCarAvailability).mockResolvedValue(undefined);
      vi.mocked(validationService.validateExpectedPrice).mockReturnValue(undefined);
      vi.mocked(databaseService.car.findUnique).mockResolvedValue(createCar());
      vi.mocked(databaseService.referralProgram.findMany).mockResolvedValue([]);

      // Return empty legs array (edge case regression scenario)
      vi.mocked(legService.generateLegs).mockReturnValue([]);

      // BookingCalculationService returns numberOfLegs: 0 for empty legs array
      vi.mocked(calculationService.calculateBookingCost).mockResolvedValue(
        createBookingFinancials({ numberOfLegs: 0, legPrices: [] }),
      );

      mockTransaction.mockImplementation(async (callback) => {
        const mockTx = {
          car: { findUnique: vi.fn().mockResolvedValue(createCar()) },
          $executeRaw: vi.fn().mockResolvedValue(0),
          $queryRaw: mockQueryRaw(),
          flight: {
            upsert: vi.fn().mockResolvedValue({ id: "flight-123" }),
            updateMany: vi.fn(),
          },
          booking: {
            count: vi.fn().mockResolvedValue(0),
            create: vi.fn().mockResolvedValue({
              id: "booking-123",
              bookingReference: "BK-123456-ABC",
              totalAmount: new Decimal(56437.5),
              status: BookingStatus.PENDING,
            }),
            update: vi.fn(),
          },
          referralProgram: { findMany: vi.fn().mockResolvedValue([]) },
          referralReward: { create: vi.fn() },
          userReferralStats: { upsert: vi.fn() },
          user: mockTransactionUser(),
        };

        return callback(mockTx);
      });

      const booking = createBookingInput();
      const user = createSessionUser();

      await expect(service.createBooking({ input: booking, sessionUser: user })).rejects.toThrow(
        BookingCreationFailedException,
      );

      // Validation now occurs in persistence layer inside transaction.
      expect(mockTransaction).toHaveBeenCalledTimes(1);
    });
  });

  describe("createBooking - Airport Pickup", () => {
    it("rejects invalid flight timing data before persistence", async () => {
      vi.mocked(databaseService.user.findUnique).mockResolvedValue(verifiedBookingUser());
      vi.mocked(validationService.validateDates).mockReturnValue(undefined);
      vi.mocked(flightAwareService.searchAirportPickupFlight).mockResolvedValue({
        flight: {
          flightNumber: "BA74",
          flightId: "BA74-20250201",
          origin: "EGLL",
          destination: "DNMM",
          scheduledDeparture: "invalid",
          scheduledArrival: "2025-02-01T14:30:00Z",
          arrivalTime: "2025-02-01T15:00:00Z",
          arrivalTimeSource: "estimated",
          status: "Delayed",
          isLive: true,
        },
      });
      vi.mocked(mapsService.calculateAirportTripDuration).mockResolvedValue({
        durationMinutes: 60,
        distanceMeters: 30000,
        isEstimate: false,
      });

      await expect(
        service.createBooking({
          input: createBookingInput({
            bookingType: "AIRPORT_PICKUP",
            flightNumber: "BA74",
            pickupTime: undefined,
            sameLocation: false,
            dropOffAddress: "Victoria Island, Lagos",
          }),
          sessionUser: createSessionUser(),
        }),
      ).rejects.toThrow("FlightAware returned invalid flight timing data");
      expect(mockTransaction).not.toHaveBeenCalled();
    });

    it("refreshes by scheduled flight date before requiring confirmation", async () => {
      vi.mocked(databaseService.user.findUnique).mockResolvedValue(verifiedBookingUser());
      vi.mocked(flightAwareService.searchAirportPickupFlight).mockResolvedValue({
        flight: {
          flightNumber: "BA74",
          flightId: "BA74-20250201",
          origin: "EGLL",
          destination: "DNMM",
          scheduledDeparture: "2025-02-01T15:00:00Z",
          scheduledArrival: "2025-02-01T22:30:00Z",
          estimatedArrival: "2025-02-01T23:30:00Z",
          arrivalTime: "2025-02-01T23:30:00Z",
          arrivalTimeSource: "estimated",
          isLive: true,
        },
      });
      vi.mocked(mapsService.calculateAirportTripDuration).mockResolvedValue({
        durationMinutes: 60,
        distanceMeters: 30000,
        isEstimate: false,
      });
      const refreshedStartDate = new Date("2025-02-02T00:10:00Z");
      const refreshedEndDate = new Date("2025-02-02T01:22:00Z");
      vi.mocked(legService.generateLegs).mockReturnValue([
        {
          legDate: refreshedStartDate,
          legStartTime: refreshedStartDate,
          legEndTime: refreshedEndDate,
        },
      ]);

      const error = await service
        .createBooking({
          input: createBookingInput({
            bookingType: "AIRPORT_PICKUP",
            flightNumber: "BA74",
            flightDate: "2025-02-01",
            startDate: new Date("2025-02-02T00:00:00Z"),
            endDate: new Date("2025-02-02T01:12:00Z"),
            pickupTime: undefined,
            sameLocation: false,
            dropOffAddress: "Victoria Island, Lagos",
          }),
          sessionUser: createSessionUser(),
          context: { requireFlightWindowConfirmation: true },
        })
        .catch((caughtError: unknown) => caughtError);

      expect(error).toBeInstanceOf(BookingFlightWindowChangedException);
      if (!(error instanceof BookingFlightWindowChangedException)) {
        throw new Error("Expected BookingFlightWindowChangedException");
      }
      expect(error.getDetails()).toEqual({
        currentStartDate: refreshedStartDate.toISOString(),
        currentEndDate: refreshedEndDate.toISOString(),
      });
      expect(flightAwareService.searchAirportPickupFlight).toHaveBeenCalledWith(
        "BA74",
        "2025-02-01",
        { skipCache: true },
      );
      expect(idempotencyService.release).toHaveBeenCalledWith("idempotency-123");
      expect(validationService.checkCarAvailability).not.toHaveBeenCalled();
      expect(mockTransaction).not.toHaveBeenCalled();
    });

    it("should validate flight for airport pickup bookings", async () => {
      vi.mocked(databaseService.user.findUnique).mockResolvedValue(verifiedBookingUser());
      // Validation methods now return void
      vi.mocked(validationService.validateDates).mockReturnValue(undefined);
      vi.mocked(validationService.checkCarAvailability).mockResolvedValue(undefined);
      vi.mocked(validationService.validateExpectedPrice).mockReturnValue(undefined);

      const validatedFlight: ValidatedFlight = {
        flightNumber: "BA74",
        flightId: "BA74-20250201",
        origin: "EGLL",
        originIATA: "LHR",
        originTimezone: "Europe/London",
        destination: "DNMM",
        destinationIATA: "LOS",
        scheduledDeparture: "2025-02-01T08:00:00Z",
        scheduledArrival: "2025-02-01T14:30:00Z",
        estimatedArrival: "2025-02-01T15:00:00Z",
        arrivalTime: "2025-02-01T15:00:00Z",
        arrivalTimeSource: "estimated",
        status: "Delayed",
        isLive: true,
      };
      vi.mocked(flightAwareService.searchAirportPickupFlight).mockResolvedValue({
        flight: validatedFlight,
      });

      vi.mocked(mapsService.calculateAirportTripDuration).mockResolvedValue({
        durationMinutes: 60,
        distanceMeters: 30000,
        isEstimate: false,
      });

      vi.mocked(databaseService.car.findUnique).mockResolvedValue(createCar());

      vi.mocked(legService.generateLegs).mockReturnValue([
        {
          legDate: new Date("2025-02-01T00:00:00Z"),
          legStartTime: new Date("2025-02-01T15:10:00Z"),
          legEndTime: new Date("2025-02-01T16:22:00Z"),
        },
      ]);

      vi.mocked(calculationService.calculateBookingCost).mockResolvedValue(
        createBookingFinancials(),
      );
      vi.mocked(databaseService.referralProgram.findMany).mockResolvedValue([]);
      vi.mocked(flutterwaveService.getWebhookUrl).mockReturnValue(
        "https://api.example.com/api/payments/callback",
      );

      const bookingCreate = vi.fn().mockResolvedValue({
        id: "booking-123",
        bookingReference: "BK-123456-ABC",
        totalAmount: new Decimal(56437.5),
        status: BookingStatus.PENDING,
      });
      const refreshedLegStart = new Date("2025-02-01T15:10:00Z");
      const refreshedLegEnd = new Date("2025-02-01T16:22:00Z");
      mockTransaction.mockImplementation(async (callback) => {
        const mockTx = {
          car: { findUnique: vi.fn().mockResolvedValue(createCar()) },
          $executeRaw: vi.fn().mockResolvedValue(0),
          $queryRaw: mockQueryRaw(),
          flight: {
            upsert: vi.fn().mockResolvedValue({ id: "BA74-20250201" }),
            updateMany: vi.fn(),
          },
          booking: {
            count: vi.fn().mockResolvedValue(0),
            create: bookingCreate,
            update: vi.fn(),
          },
          referralProgram: { findMany: vi.fn().mockResolvedValue([]) },
          referralReward: { create: vi.fn() },
          userReferralStats: { upsert: vi.fn() },
          user: mockTransactionUser(),
        };

        return callback(mockTx);
      });

      vi.mocked(flutterwaveService.createPaymentIntent).mockResolvedValue({
        paymentIntentId: "pi-123",
        checkoutUrl: "https://checkout.flutterwave.com/pay/abc123",
      });

      const booking = createBookingInput({
        bookingType: "AIRPORT_PICKUP",
        flightNumber: "BA74",
        startDate: refreshedLegStart,
        endDate: refreshedLegEnd,
        pickupTime: undefined,
        sameLocation: false as const,
        dropOffAddress: "Victoria Island, Lagos",
      });
      const user = createSessionUser();

      const result = await service.createBooking({ input: booking, sessionUser: user });

      expect(result.bookingId).toBe("booking-123");
      expect(flightAwareService.searchAirportPickupFlight).toHaveBeenCalledWith(
        "BA74",
        "2025-02-01",
        { skipCache: true },
      );
      expect(mapsService.calculateAirportTripDuration).toHaveBeenCalledWith(
        "Victoria Island, Lagos",
      );
      expect(legService.generateLegs).toHaveBeenCalledWith(
        expect.objectContaining({
          flightArrivalTime: new Date("2025-02-01T15:00:00Z"),
        }),
      );
      expect(validationService.validateDates).toHaveBeenCalledWith({
        startDate: refreshedLegStart,
        endDate: refreshedLegEnd,
        bookingType: "AIRPORT_PICKUP",
      });
      expect(validationService.checkCarAvailability).toHaveBeenCalledWith({
        carId: "car-123",
        startDate: refreshedLegStart,
        endDate: refreshedLegEnd,
      });
      expect(bookingCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({
          startDate: refreshedLegStart,
          endDate: refreshedLegEnd,
        }),
      });
    });

    it("requires a flight number and a different drop-off before calling FlightAware", async () => {
      vi.mocked(databaseService.user.findUnique).mockResolvedValue(verifiedBookingUser());

      await expect(
        service.createBooking({
          input: createBookingInput({
            bookingType: "AIRPORT_PICKUP",
            pickupTime: undefined,
          }),
          sessionUser: createSessionUser(),
        }),
      ).rejects.toSatisfy((error: BookingValidationException) => {
        expect(error).toBeInstanceOf(BookingValidationException);
        expect(error.getProblemDetails().errors).toEqual([
          {
            field: "flightNumber",
            message: "Flight number is required for AIRPORT_PICKUP bookings",
          },
        ]);
        return true;
      });

      await expect(
        service.createBooking({
          input: createBookingInput({
            bookingType: "AIRPORT_PICKUP",
            flightNumber: "BA74",
            pickupTime: undefined,
            sameLocation: true,
          }),
          sessionUser: createSessionUser(),
        }),
      ).rejects.toSatisfy((error: BookingValidationException) => {
        expect(error).toBeInstanceOf(BookingValidationException);
        expect(error.getProblemDetails().errors).toEqual([
          {
            field: "sameLocation",
            message: "Airport pickup bookings require a different drop-off location",
          },
        ]);
        return true;
      });
      expect(flightAwareService.searchAirportPickupFlight).not.toHaveBeenCalled();
    });

    it("should throw FlightNotFoundException when flight is not found", async () => {
      vi.mocked(databaseService.user.findUnique).mockResolvedValue(verifiedBookingUser());
      vi.mocked(validationService.validateDates).mockReturnValue(undefined);
      vi.mocked(validationService.checkCarAvailability).mockResolvedValue(undefined);

      vi.mocked(flightAwareService.searchAirportPickupFlight).mockRejectedValue(
        new FlightNotFoundException("INVALID123", "2025-02-01"),
      );

      const booking = createBookingInput({
        bookingType: "AIRPORT_PICKUP",
        flightNumber: "INVALID123",
        pickupTime: undefined,
        sameLocation: false as const,
        dropOffAddress: "Victoria Island, Lagos",
      });
      const user = createSessionUser();

      await expect(service.createBooking({ input: booking, sessionUser: user })).rejects.toThrow(
        FlightNotFoundException,
      );
    });

    it("should throw FlightAlreadyLandedException when flight has already landed", async () => {
      vi.mocked(databaseService.user.findUnique).mockResolvedValue(verifiedBookingUser());
      vi.mocked(validationService.validateDates).mockReturnValue(undefined);
      vi.mocked(validationService.checkCarAvailability).mockResolvedValue(undefined);

      vi.mocked(flightAwareService.searchAirportPickupFlight).mockRejectedValue(
        new FlightAlreadyLandedException("BA74", "2:30 PM", "2025-02-02"),
      );

      const booking = createBookingInput({
        bookingType: "AIRPORT_PICKUP",
        flightNumber: "BA74",
        pickupTime: undefined,
        sameLocation: false as const,
        dropOffAddress: "Victoria Island, Lagos",
      });
      const user = createSessionUser();

      await expect(service.createBooking({ input: booking, sessionUser: user })).rejects.toThrow(
        FlightAlreadyLandedException,
      );
    });

    it("validates airport drop-off location and aborts before DB transaction when out of Lagos", async () => {
      vi.mocked(databaseService.user.findUnique).mockResolvedValue(verifiedBookingUser());
      vi.mocked(flightAwareService.searchAirportPickupFlight).mockResolvedValue({
        flight: {
          flightNumber: "BA74",
          flightId: "BA74-20250201",
          origin: "EGLL",
          destination: "DNMM",
          scheduledDeparture: "2025-02-01T08:00:00Z",
          scheduledArrival: "2025-02-01T14:30:00Z",
          arrivalTime: "2025-02-01T15:00:00Z",
          arrivalTimeSource: "estimated",
          status: "Scheduled",
          isLive: true,
        },
      });
      const outOfBoundsResult = {
        durationMinutes: 420,
        distanceMeters: 600000,
        isEstimate: false,
        routeFound: true,
        destinationCoords: { latitude: 9.0765, longitude: 7.3986 },
      };
      vi.mocked(mapsService.calculateAirportTripDuration).mockResolvedValue(outOfBoundsResult);
      vi.mocked(validationService.validateAirportDropOff).mockImplementationOnce(() => {
        throw new BookingValidationException([
          { field: "dropOffAddress", message: "Airport pickup drop-off must be within Lagos" },
        ]);
      });

      await expect(
        service.createBooking({
          input: createBookingInput({
            bookingType: "AIRPORT_PICKUP",
            flightNumber: "BA74",
            pickupTime: undefined,
            sameLocation: false as const,
            dropOffAddress: "Wuse II, Abuja",
          }),
          sessionUser: createSessionUser(),
        }),
      ).rejects.toThrow(BookingValidationException);

      expect(validationService.validateAirportDropOff).toHaveBeenCalledWith(outOfBoundsResult);
      expect(mockTransaction).not.toHaveBeenCalled();
    });

    it("rejects blank dropOffAddress on AIRPORT_PICKUP before calling FlightAware or Maps", async () => {
      vi.mocked(databaseService.user.findUnique).mockResolvedValue(verifiedBookingUser());

      await expect(
        service.createBooking({
          input: createBookingInput({
            bookingType: "AIRPORT_PICKUP",
            flightNumber: "BA74",
            pickupTime: undefined,
            sameLocation: false as const,
            dropOffAddress: "   ",
          }),
          sessionUser: createSessionUser(),
        }),
      ).rejects.toSatisfy((error: BookingValidationException) => {
        expect(error).toBeInstanceOf(BookingValidationException);
        expect(error.getProblemDetails().errors).toEqual([
          {
            field: "dropOffAddress",
            message: "Drop-off address is required for AIRPORT_PICKUP bookings",
          },
        ]);
        return true;
      });

      expect(flightAwareService.searchAirportPickupFlight).not.toHaveBeenCalled();
      expect(mapsService.calculateAirportTripDuration).not.toHaveBeenCalled();
    });
  });

  describe("createBooking - Referral Handling", () => {
    const enableActiveProgram = () => {
      const program = createReferralProgram();
      referralProgramService.getActiveProgram.mockResolvedValue(program);
      referralProgramService.getActiveProgramForTransaction.mockResolvedValue(program);
      referralProgramService.calculateRefereeDiscount.mockReturnValue(new Decimal(5000));
      referralProgramService.calculateReferrerReward.mockReturnValue(new Decimal(2500));
      return program;
    };

    it("should apply referral discount for eligible users", async () => {
      // Mock user in database with referral info (fetched for preliminary check)
      vi.mocked(databaseService.user.findUnique).mockResolvedValue(
        verifiedBookingUser({
          referredByUserId: "referrer-123", // User was referred
          referralDiscountUsed: false, // Discount not yet used
        }),
      );
      vi.mocked(validationService.validateDates).mockReturnValue(undefined);
      vi.mocked(validationService.checkCarAvailability).mockResolvedValue(undefined);
      vi.mocked(validationService.validateExpectedPrice).mockReturnValue(undefined);

      vi.mocked(databaseService.car.findUnique).mockResolvedValue(createCar());

      vi.mocked(legService.generateLegs).mockReturnValue([
        {
          legDate: new Date("2025-02-01T00:00:00Z"),
          legStartTime: new Date("2025-02-01T09:00:00Z"),
          legEndTime: new Date("2025-02-01T21:00:00Z"),
        },
      ]);

      const program = enableActiveProgram();

      vi.mocked(calculationService.calculateBookingCost).mockResolvedValue(
        createBookingFinancials({ referralDiscountAmount: new Decimal(5000) }),
      );

      vi.mocked(flutterwaveService.getWebhookUrl).mockReturnValue(
        "https://api.example.com/api/payments/callback",
      );

      mockTransaction.mockImplementation(async (callback) => {
        const mockTx = {
          car: { findUnique: vi.fn().mockResolvedValue(createCar()) },
          // Mock for pessimistic locking query - returns fresh user data showing discount not used
          $executeRaw: vi.fn().mockResolvedValue(0),
          $queryRaw: mockQueryRaw([
            { id: "user-123", referredByUserId: "referrer-123", referralDiscountUsed: false },
          ]),
          flight: {
            upsert: vi.fn().mockResolvedValue({ id: "flight-123" }),
            updateMany: vi.fn(),
          },
          booking: {
            count: vi.fn().mockResolvedValue(0),
            findFirst: vi.fn().mockResolvedValue(null),
            findMany: vi.fn().mockResolvedValue([]),
            findUnique: vi.fn(),
            create: vi.fn().mockResolvedValue({
              id: "booking-123",
              bookingReference: "BK-123456-ABC",
              totalAmount: new Decimal(51437.5), // Reduced by discount
              status: BookingStatus.PENDING,
            }),
            update: vi.fn(),
          },
          referralReward: {
            create: vi.fn(),
            findMany: vi.fn().mockResolvedValue([]),
            updateMany: vi.fn(),
            updateManyAndReturn: vi.fn().mockResolvedValue([]),
          },
          userReferralStats: { upsert: vi.fn(), findUnique: vi.fn(), update: vi.fn() },
          user: mockTransactionUser(),
        };

        return callback(mockTx);
      });

      vi.mocked(flutterwaveService.createPaymentIntent).mockResolvedValue({
        paymentIntentId: "pi-123",
        checkoutUrl: "https://checkout.flutterwave.com/pay/abc123",
      });

      const booking = createBookingInput();
      // Session user only has Better Auth fields, not referral info
      const sessionUser = createSessionUser();

      const result = await service.createBooking({ input: booking, sessionUser });

      expect(result.bookingId).toBe("booking-123");

      // Verify referral discount was passed to calculation
      expect(calculationService.calculateBookingCost).toHaveBeenCalledWith(
        expect.objectContaining({
          referralDiscountAmount: new Decimal(5000),
        }),
        expect.anything(),
      );
      expect(referralProgramService.calculateRefereeDiscount).toHaveBeenCalledWith(
        program,
        new Decimal(50000),
      );
    });

    it("should reserve referral discount without marking it used before payment", async () => {
      // Mock user in database with referral info
      vi.mocked(databaseService.user.findUnique).mockResolvedValue(
        verifiedBookingUser({
          referredByUserId: "referrer-123",
          referralDiscountUsed: false,
        }),
      );
      vi.mocked(validationService.validateDates).mockReturnValue(undefined);
      vi.mocked(validationService.checkCarAvailability).mockResolvedValue(undefined);
      vi.mocked(validationService.validateExpectedPrice).mockReturnValue(undefined);

      vi.mocked(databaseService.car.findUnique).mockResolvedValue(createCar());

      vi.mocked(legService.generateLegs).mockReturnValue([
        {
          legDate: new Date("2025-02-01T00:00:00Z"),
          legStartTime: new Date("2025-02-01T09:00:00Z"),
          legEndTime: new Date("2025-02-01T21:00:00Z"),
        },
      ]);

      enableActiveProgram();

      vi.mocked(calculationService.calculateBookingCost).mockResolvedValue(
        createBookingFinancials({ referralDiscountAmount: new Decimal(5000) }),
      );

      vi.mocked(flutterwaveService.getWebhookUrl).mockReturnValue(
        "https://api.example.com/api/payments/callback",
      );

      const mockUserUpdate = vi.fn();

      mockTransaction.mockImplementation(async (callback) => {
        const mockTx = {
          car: { findUnique: vi.fn().mockResolvedValue(createCar()) },
          // Mock for pessimistic locking query - returns fresh user data showing discount not used
          $executeRaw: vi.fn().mockResolvedValue(0),
          $queryRaw: mockQueryRaw([
            { id: "user-123", referredByUserId: "referrer-123", referralDiscountUsed: false },
          ]),
          flight: {
            upsert: vi.fn().mockResolvedValue({ id: "flight-123" }),
            updateMany: vi.fn(),
          },
          booking: {
            count: vi.fn().mockResolvedValue(0),
            findFirst: vi.fn().mockResolvedValue(null),
            findMany: vi.fn().mockResolvedValue([]),
            findUnique: vi.fn(),
            create: vi.fn().mockResolvedValue({
              id: "booking-123",
              bookingReference: "BK-123456-ABC",
              totalAmount: new Decimal(51437.5),
              status: BookingStatus.PENDING,
            }),
            update: vi.fn(),
          },
          referralReward: {
            create: vi.fn(),
            findMany: vi.fn().mockResolvedValue([]),
            updateMany: vi.fn(),
            updateManyAndReturn: vi.fn().mockResolvedValue([]),
          },
          userReferralStats: { upsert: vi.fn(), findUnique: vi.fn(), update: vi.fn() },
          user: mockTransactionUser(mockUserUpdate),
        };

        return callback(mockTx);
      });

      vi.mocked(flutterwaveService.createPaymentIntent).mockResolvedValue({
        paymentIntentId: "pi-123",
        checkoutUrl: "https://checkout.flutterwave.com/pay/abc123",
      });

      const booking = createBookingInput();
      // Session user only has Better Auth fields
      const sessionUser = createSessionUser();

      await service.createBooking({ input: booking, sessionUser });

      expect(mockUserUpdate).not.toHaveBeenCalled();
    });

    it("creates no referral reward or reservation when the final discount is zero", async () => {
      vi.mocked(databaseService.user.findUnique).mockResolvedValue(
        verifiedBookingUser({
          referredByUserId: "referrer-123",
          referralDiscountUsed: false,
        }),
      );
      vi.mocked(validationService.validateDates).mockReturnValue(undefined);
      vi.mocked(validationService.checkCarAvailability).mockResolvedValue(undefined);
      vi.mocked(validationService.validateExpectedPrice).mockReturnValue(undefined);
      vi.mocked(databaseService.car.findUnique).mockResolvedValue(createCar());
      vi.mocked(legService.generateLegs).mockReturnValue([
        {
          legDate: new Date("2025-02-01T00:00:00Z"),
          legStartTime: new Date("2025-02-01T09:00:00Z"),
          legEndTime: new Date("2025-02-01T21:00:00Z"),
        },
      ]);
      enableActiveProgram();
      vi.mocked(calculationService.calculateBookingCost).mockResolvedValue(
        createBookingFinancials({ referralDiscountAmount: new Decimal(0) }),
      );
      vi.mocked(flutterwaveService.getWebhookUrl).mockReturnValue(
        "https://api.example.com/api/payments/callback",
      );

      const createBooking = vi.fn().mockResolvedValue({
        id: "booking-123",
        bookingReference: "BK-123456-ABC",
        totalAmount: new Decimal(56437.5),
        status: BookingStatus.PENDING,
      });
      const createReward = vi.fn();
      const upsertStats = vi.fn();

      mockTransaction.mockImplementation(async (callback) => {
        const mockTx = {
          car: { findUnique: vi.fn().mockResolvedValue(createCar()) },
          $executeRaw: vi.fn().mockResolvedValue(0),
          $queryRaw: mockQueryRaw([
            { id: "user-123", referredByUserId: "referrer-123", referralDiscountUsed: false },
          ]),
          flight: {
            upsert: vi.fn().mockResolvedValue({ id: "flight-123" }),
            updateMany: vi.fn(),
          },
          booking: {
            count: vi.fn().mockResolvedValue(0),
            findFirst: vi.fn().mockResolvedValue(null),
            findMany: vi.fn().mockResolvedValue([]),
            findUnique: vi.fn(),
            create: createBooking,
            update: vi.fn(),
          },
          referralReward: { create: createReward },
          userReferralStats: { upsert: upsertStats },
          user: mockTransactionUser(),
        };

        return callback(mockTx);
      });

      vi.mocked(flutterwaveService.createPaymentIntent).mockResolvedValue({
        paymentIntentId: "pi-123",
        checkoutUrl: "https://checkout.flutterwave.com/pay/abc123",
      });

      await service.createBooking({
        input: createBookingInput(),
        sessionUser: createSessionUser(),
      });

      expect(createBooking).toHaveBeenCalledWith({
        data: expect.objectContaining({
          referralReferrerUserId: null,
          referralStatus: "NONE",
          referralDiscountAmount: new Decimal(0),
        }),
      });
      expect(createReward).not.toHaveBeenCalled();
      expect(upsertStats).not.toHaveBeenCalled();
    });

    it("should throw ReferralDiscountNoLongerAvailableException when discount was already used (race condition)", async () => {
      // Mock user in database - preliminary check shows eligible
      vi.mocked(databaseService.user.findUnique).mockResolvedValue(
        verifiedBookingUser({
          referredByUserId: "referrer-123",
          referralDiscountUsed: false,
        }),
      );
      vi.mocked(validationService.validateDates).mockReturnValue(undefined);
      vi.mocked(validationService.checkCarAvailability).mockResolvedValue(undefined);
      vi.mocked(validationService.validateExpectedPrice).mockReturnValue(undefined);

      vi.mocked(databaseService.car.findUnique).mockResolvedValue(createCar());

      vi.mocked(legService.generateLegs).mockReturnValue([
        {
          legDate: new Date("2025-02-01T00:00:00Z"),
          legStartTime: new Date("2025-02-01T09:00:00Z"),
          legEndTime: new Date("2025-02-01T21:00:00Z"),
        },
      ]);

      enableActiveProgram();

      vi.mocked(calculationService.calculateBookingCost).mockResolvedValue(
        createBookingFinancials({ referralDiscountAmount: new Decimal(5000) }),
      );

      vi.mocked(flutterwaveService.getWebhookUrl).mockReturnValue(
        "https://api.example.com/api/payments/callback",
      );

      // Simulate race condition: fresh DB query shows discount was already used
      mockTransaction.mockImplementation(async (callback) => {
        const mockTx = {
          car: { findUnique: vi.fn().mockResolvedValue(createCar()) },
          // Fresh DB query with FOR UPDATE shows discount was already used by concurrent request
          $executeRaw: vi.fn().mockResolvedValue(0),
          $queryRaw: mockQueryRaw([
            { id: "user-123", referredByUserId: "referrer-123", referralDiscountUsed: true },
          ]),
          flight: { upsert: vi.fn(), updateMany: vi.fn() },
          booking: {
            count: vi.fn().mockResolvedValue(0),
            create: vi.fn(),
            update: vi.fn(),
            findFirst: vi.fn(),
            findMany: vi.fn(),
          },
          referralReward: { create: vi.fn() },
          userReferralStats: { upsert: vi.fn() },
          user: mockTransactionUser(),
        };

        return callback(mockTx);
      });

      const booking = createBookingInput();
      // Session user only has Better Auth fields
      const sessionUser = createSessionUser();

      // Should throw because fresh DB query shows discount was already used
      await expect(service.createBooking({ input: booking, sessionUser })).rejects.toThrow(
        ReferralDiscountNoLongerAvailableException,
      );
    });

    it("should not apply referral discount for guest users", async () => {
      vi.mocked(validationService.validateDates).mockReturnValue(undefined);
      vi.mocked(validationService.checkCarAvailability).mockResolvedValue(undefined);
      vi.mocked(validationService.validateGuestEmail).mockResolvedValue(undefined);
      vi.mocked(validationService.validateExpectedPrice).mockReturnValue(undefined);

      vi.mocked(databaseService.car.findUnique).mockResolvedValue(createCar());

      vi.mocked(legService.generateLegs).mockReturnValue([
        {
          legDate: new Date("2025-02-01T00:00:00Z"),
          legStartTime: new Date("2025-02-01T09:00:00Z"),
          legEndTime: new Date("2025-02-01T21:00:00Z"),
        },
      ]);

      vi.mocked(databaseService.referralProgram.findMany).mockResolvedValue([]);
      vi.mocked(calculationService.calculateBookingCost).mockResolvedValue(
        createBookingFinancials(),
      );

      vi.mocked(flutterwaveService.getWebhookUrl).mockReturnValue(
        "https://api.example.com/api/payments/callback",
      );

      mockTransaction.mockImplementation(async (callback) => {
        const mockTx = {
          car: { findUnique: vi.fn().mockResolvedValue(createCar()) },
          $executeRaw: vi.fn().mockResolvedValue(0),
          $queryRaw: mockQueryRaw(),
          flight: {
            upsert: vi.fn().mockResolvedValue({ id: "flight-123" }),
            updateMany: vi.fn(),
          },
          booking: {
            count: vi.fn().mockResolvedValue(0),
            create: vi.fn().mockResolvedValue({
              id: "booking-123",
              bookingReference: "BK-123456-ABC",
              totalAmount: new Decimal(56437.5),
              status: BookingStatus.PENDING,
            }),
            update: vi.fn(),
          },
          referralProgram: { findMany: vi.fn().mockResolvedValue([]) },
          referralReward: { create: vi.fn() },
          userReferralStats: { upsert: vi.fn() },
          user: mockTransactionUser(),
        };

        return callback(mockTx);
      });

      vi.mocked(flutterwaveService.createPaymentIntent).mockResolvedValue({
        paymentIntentId: "pi-123",
        checkoutUrl: "https://checkout.flutterwave.com/pay/abc123",
      });

      const booking = createGuestBookingInput();

      await service.createBooking({ input: booking, sessionUser: null });

      // Verify no referral discount was passed
      expect(calculationService.calculateBookingCost).toHaveBeenCalledWith(
        expect.objectContaining({
          referralDiscountAmount: new Decimal(0),
        }),
        expect.anything(),
      );
    });

    it("should not apply referral discount when user has already used it (preliminary check)", async () => {
      // User was referred but already used their one-time discount
      vi.mocked(databaseService.user.findUnique).mockResolvedValue(
        verifiedBookingUser({
          referredByUserId: "referrer-123",
          referralDiscountUsed: true, // ✅ Already used!
        }),
      );
      vi.mocked(validationService.validateDates).mockReturnValue(undefined);
      vi.mocked(validationService.checkCarAvailability).mockResolvedValue(undefined);
      vi.mocked(validationService.validateExpectedPrice).mockReturnValue(undefined);

      vi.mocked(databaseService.car.findUnique).mockResolvedValue(createCar());

      vi.mocked(legService.generateLegs).mockReturnValue([
        {
          legDate: new Date("2025-02-01T00:00:00Z"),
          legStartTime: new Date("2025-02-01T09:00:00Z"),
          legEndTime: new Date("2025-02-01T21:00:00Z"),
        },
      ]);

      // No referral config should be queried since preliminary check fails
      vi.mocked(databaseService.referralProgram.findMany).mockResolvedValue([]);

      vi.mocked(calculationService.calculateBookingCost).mockResolvedValue(
        createBookingFinancials(),
      );

      vi.mocked(flutterwaveService.getWebhookUrl).mockReturnValue(
        "https://api.example.com/api/payments/callback",
      );

      mockTransaction.mockImplementation(async (callback) => {
        const mockTx = {
          car: { findUnique: vi.fn().mockResolvedValue(createCar()) },
          $executeRaw: vi.fn().mockResolvedValue(0),
          $queryRaw: mockQueryRaw(),
          flight: {
            upsert: vi.fn().mockResolvedValue({ id: "flight-123" }),
            updateMany: vi.fn(),
          },
          booking: {
            count: vi.fn().mockResolvedValue(0),
            create: vi.fn().mockResolvedValue({
              id: "booking-123",
              bookingReference: "BK-123456-ABC",
              totalAmount: new Decimal(56437.5),
              status: BookingStatus.PENDING,
            }),
            update: vi.fn(),
          },
          referralProgram: { findMany: vi.fn().mockResolvedValue([]) },
          referralReward: { create: vi.fn() },
          userReferralStats: { upsert: vi.fn() },
          user: mockTransactionUser(),
        };

        return callback(mockTx);
      });

      vi.mocked(flutterwaveService.createPaymentIntent).mockResolvedValue({
        paymentIntentId: "pi-123",
        checkoutUrl: "https://checkout.flutterwave.com/pay/abc123",
      });

      const booking = createBookingInput();
      const user = createSessionUser();

      await service.createBooking({ input: booking, sessionUser: user });

      // CRITICAL: Verify NO discount was applied (user already used it)
      expect(calculationService.calculateBookingCost).toHaveBeenCalledWith(
        expect.objectContaining({
          referralDiscountAmount: new Decimal(0),
        }),
        expect.anything(),
      );

      expect(referralProgramService.getActiveProgram).not.toHaveBeenCalled();
    });
  });

  describe("pending hold cap and guest email normalization", () => {
    it("throws TooManyPendingBookingsException when an authenticated user reaches the active pending hold cap", async () => {
      vi.mocked(databaseService.car.findUnique).mockResolvedValue(createCar());
      vi.mocked(databaseService.user.findUnique).mockResolvedValue(verifiedBookingUser());
      vi.mocked(legService.generateLegs).mockReturnValue([
        {
          legDate: new Date("2025-02-01"),
          legStartTime: new Date("2025-02-01T09:00:00Z"),
          legEndTime: new Date("2025-02-01T21:00:00Z"),
        },
      ]);
      vi.mocked(databaseService.referralProgram.findMany).mockResolvedValue([]);
      vi.mocked(calculationService.calculateBookingCost).mockResolvedValue(
        createBookingFinancials(),
      );

      const bookingCount = vi.fn().mockResolvedValue(3);
      const bookingCreate = vi.fn();
      const executeRaw = vi.fn().mockResolvedValue(0);
      const queryRaw = mockQueryRaw();
      mockTransaction.mockImplementation(async (callback) =>
        callback({
          car: { findUnique: vi.fn().mockResolvedValue(createCar()) },
          $executeRaw: executeRaw,
          $queryRaw: queryRaw,
          booking: { count: bookingCount, create: bookingCreate, update: vi.fn() },
          referralProgram: { findMany: vi.fn().mockResolvedValue([]) },
          referralReward: { create: vi.fn() },
          userReferralStats: { upsert: vi.fn() },
          user: mockTransactionUser(),
        }),
      );

      await expect(
        service.createBooking({ input: createBookingInput(), sessionUser: createSessionUser() }),
      ).rejects.toThrow(TooManyPendingBookingsException);

      expect(executeRaw).toHaveBeenCalledOnce();
      expect(executeRaw.mock.calls[0]?.[0]?.join(" ")).toContain("pg_advisory_xact_lock");
      expect(executeRaw.mock.calls[0]?.[1]).toBe("user:user-123");
      expect(executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
        queryRaw.mock.invocationCallOrder[0],
      );
      expect(executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
        bookingCount.mock.invocationCallOrder[0],
      );
      expect(bookingCount).toHaveBeenCalledWith({
        where: expect.objectContaining({
          userId: "user-123",
          status: BookingStatus.PENDING,
          paymentStatus: PaymentStatus.UNPAID,
          deletedAt: null,
        }),
      });
      expect(bookingCreate).not.toHaveBeenCalled();
    });

    it("throws TooManyPendingBookingsException when a guest phone reaches the active pending hold cap", async () => {
      vi.mocked(databaseService.car.findUnique).mockResolvedValue(createCar());
      vi.mocked(legService.generateLegs).mockReturnValue([
        {
          legDate: new Date("2025-02-01"),
          legStartTime: new Date("2025-02-01T09:00:00Z"),
          legEndTime: new Date("2025-02-01T21:00:00Z"),
        },
      ]);
      vi.mocked(databaseService.referralProgram.findMany).mockResolvedValue([]);
      vi.mocked(calculationService.calculateBookingCost).mockResolvedValue(
        createBookingFinancials(),
      );

      const bookingCount = vi.fn().mockResolvedValue(3);
      const bookingCreate = vi.fn();
      const executeRaw = vi.fn().mockResolvedValue(0);
      const queryRaw = mockQueryRaw();
      mockTransaction.mockImplementation(async (callback) =>
        callback({
          car: { findUnique: vi.fn().mockResolvedValue(createCar()) },
          $executeRaw: executeRaw,
          $queryRaw: queryRaw,
          booking: { count: bookingCount, create: bookingCreate, update: vi.fn() },
          referralProgram: { findMany: vi.fn().mockResolvedValue([]) },
          referralReward: { create: vi.fn() },
          userReferralStats: { upsert: vi.fn() },
          user: mockTransactionUser(),
        }),
      );

      await expect(
        service.createBooking({
          input: createGuestBookingInput({ guestEmail: "  MixedCase@Example.COM " }),
          sessionUser: null,
        }),
      ).rejects.toThrow(TooManyPendingBookingsException);

      expect(executeRaw).toHaveBeenCalledOnce();
      expect(executeRaw.mock.calls[0]?.[0]?.join(" ")).toContain("pg_advisory_xact_lock");
      expect(executeRaw.mock.calls[0]?.[1]).toBe("guest-phone:+2348012345678");
      expect(executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
        queryRaw.mock.invocationCallOrder[0],
      );
      expect(validationService.validateGuestEmail).toHaveBeenCalledWith(
        expect.objectContaining({ guestEmail: "mixedcase@example.com" }),
      );
      expect(bookingCount).toHaveBeenCalledWith({
        where: expect.objectContaining({
          userId: null,
          guestUser: { path: ["phoneNumber"], equals: "+2348012345678" },
          status: BookingStatus.PENDING,
          paymentStatus: PaymentStatus.UNPAID,
          deletedAt: null,
        }),
      });
      expect(bookingCreate).not.toHaveBeenCalled();
    });
  });
});
