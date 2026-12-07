import { Test, TestingModule } from "@nestjs/testing";
import {
  BookingStatus,
  CarApprovalStatus,
  FleetOwnerStatus,
  PaymentStatus,
  Status,
} from "@prisma/client";
import Decimal from "decimal.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockPinoLoggerToken } from "@/testing/nest-pino-logger.mock";
import {
  createBooking,
  createBookingFinancials,
  createCar,
  createOwner,
  createUser,
} from "../../shared/helper.fixtures";
import { DatabaseService } from "../database/database.service";
import {
  BLOCKING_BOOKING_STATUSES,
  DAY_END_HOUR,
  DAY_START_HOUR,
  FULL_DAY_END_HOUR,
  FULL_DAY_START_HOUR,
  SAME_DAY_BOOKING_CUTOFF_HOUR,
} from "./booking.const";
import {
  BookingPriceChangedException,
  BookingValidationException,
  CarNotAvailableException,
  CarNotFoundException,
} from "./booking.error";
import { BookingPricingPreviewService } from "./booking-pricing-preview.service";
import { BookingValidationService } from "./booking-validation.service";
import type { CreateBookingDto, CreateGuestBookingDto } from "./dto/create-booking.dto";

describe("BookingValidationService", () => {
  let service: BookingValidationService;
  let databaseService: DatabaseService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BookingValidationService,
        {
          provide: DatabaseService,
          useValue: {
            car: {
              findUnique: vi.fn(),
            },
            booking: {
              findMany: vi.fn(),
            },
            user: {
              findFirst: vi.fn(),
              findUnique: vi.fn(),
            },
          },
        },
      ],
    })
      .useMocker(mockPinoLoggerToken)
      .compile();

    service = module.get<BookingValidationService>(BookingValidationService);
    databaseService = module.get<DatabaseService>(DatabaseService);
  });

  afterEach(() => {
    vi.useRealTimers();
  });
  describe("validateDates", () => {
    it("should not throw for valid future booking", () => {
      const tomorrow = new Date();
      tomorrow.setDate(tomorrow.getDate() + 1);
      tomorrow.setHours(10, 0, 0, 0);

      const dayAfterTomorrow = new Date(tomorrow);
      dayAfterTomorrow.setDate(dayAfterTomorrow.getDate() + 1);

      expect(() =>
        service.validateDates({
          startDate: tomorrow,
          endDate: dayAfterTomorrow,
          bookingType: "DAY",
        }),
      ).not.toThrow();
    });

    it("should throw BookingValidationException when end date is before start date", () => {
      const tomorrow = new Date();
      tomorrow.setDate(tomorrow.getDate() + 1);

      const yesterday = new Date();
      yesterday.setDate(yesterday.getDate() - 1);

      expect(() =>
        service.validateDates({
          startDate: tomorrow,
          endDate: yesterday,
          bookingType: "DAY",
        }),
      ).toThrow(BookingValidationException);
    });

    it("should throw BookingValidationException when end date equals start date (zero-duration)", () => {
      const tomorrow = new Date();
      tomorrow.setDate(tomorrow.getDate() + 1);
      tomorrow.setHours(10, 0, 0, 0);

      expect(() =>
        service.validateDates({
          startDate: tomorrow,
          endDate: new Date(tomorrow), // Same time
          bookingType: "DAY",
        }),
      ).toThrow(BookingValidationException);
    });

    it("should throw BookingValidationException when booking start is in the past", () => {
      const yesterday = new Date();
      yesterday.setDate(yesterday.getDate() - 1);

      const today = new Date();

      expect(() =>
        service.validateDates({
          startDate: yesterday,
          endDate: today,
          bookingType: "DAY",
        }),
      ).toThrow(BookingValidationException);
    });

    it("should throw BookingValidationException for same-day DAY booking after 11 AM", () => {
      // Mock current time to be after 11 AM
      vi.useFakeTimers();
      const now = new Date();
      now.setHours(SAME_DAY_BOOKING_CUTOFF_HOUR, 1, 0, 0);
      vi.setSystemTime(now);

      const startDate = new Date(now);
      startDate.setHours(14, 0, 0, 0); // 2 PM same day

      const endDate = new Date(startDate);
      endDate.setHours(18, 0, 0, 0); // 6 PM same day

      expect(() =>
        service.validateDates({
          startDate,
          endDate,
          bookingType: "DAY",
        }),
      ).toThrow(BookingValidationException);

      vi.useRealTimers();
    });

    it("should allow same-day DAY booking exactly at 11:00 AM cutoff", () => {
      vi.useFakeTimers();
      const now = new Date();
      now.setHours(SAME_DAY_BOOKING_CUTOFF_HOUR, 0, 0, 0);
      vi.setSystemTime(now);

      const startDate = new Date(now);
      startDate.setHours(SAME_DAY_BOOKING_CUTOFF_HOUR, 0, 0, 0);

      const endDate = new Date(startDate);
      endDate.setHours(FULL_DAY_END_HOUR, 0, 0, 0);

      expect(() =>
        service.validateDates({
          startDate,
          endDate,
          bookingType: "DAY",
        }),
      ).not.toThrow();

      vi.useRealTimers();
    });

    it("should not throw when DAY booking starts exactly at 7:00 AM", () => {
      const startDate = new Date();
      startDate.setDate(startDate.getDate() + 1);
      startDate.setHours(DAY_START_HOUR, 0, 0, 0);

      const endDate = new Date(startDate);
      endDate.setHours(DAY_END_HOUR, 0, 0, 0);

      expect(() =>
        service.validateDates({
          startDate,
          endDate,
          bookingType: "DAY",
        }),
      ).not.toThrow();
    });

    it("should not throw when FULL_DAY booking starts exactly at 6:00 AM", () => {
      const startDate = new Date();
      startDate.setDate(startDate.getDate() + 1);
      startDate.setHours(FULL_DAY_START_HOUR, 0, 0, 0);

      const endDate = new Date(startDate);
      endDate.setDate(endDate.getDate() + 1);

      expect(() =>
        service.validateDates({
          startDate,
          endDate,
          bookingType: "FULL_DAY",
        }),
      ).not.toThrow();
    });

    it("should not throw for same-day DAY booking before 11 AM", () => {
      // Mock current time to be 9 AM
      vi.useFakeTimers();
      const now = new Date();
      now.setHours(9, 0, 0, 0);
      vi.setSystemTime(now);

      const startDate = new Date(now);
      startDate.setHours(10, 0, 0, 0); // 10 AM same day

      const endDate = new Date(startDate);
      endDate.setHours(22, 0, 0, 0); // 10 PM same day

      expect(() =>
        service.validateDates({
          startDate,
          endDate,
          bookingType: "DAY",
        }),
      ).not.toThrow();

      vi.useRealTimers();
    });

    it("should throw BookingValidationException when DAY booking starts before 7 AM", () => {
      const startDate = new Date();
      startDate.setDate(startDate.getDate() + 1);
      startDate.setHours(DAY_START_HOUR - 1, 30, 0, 0);

      const endDate = new Date(startDate);
      endDate.setHours(18, 30, 0, 0);

      expect(() =>
        service.validateDates({
          startDate,
          endDate,
          bookingType: "DAY",
        }),
      ).toThrow(BookingValidationException);
    });

    it("should throw BookingValidationException when DAY booking starts after 11 AM", () => {
      const startDate = new Date();
      startDate.setDate(startDate.getDate() + 1);
      startDate.setHours(DAY_END_HOUR, 1, 0, 0);

      const endDate = new Date(startDate);
      endDate.setHours(FULL_DAY_END_HOUR, 1, 0, 0);

      expect(() =>
        service.validateDates({
          startDate,
          endDate,
          bookingType: "DAY",
        }),
      ).toThrow(BookingValidationException);
    });

    it("should not throw when FULL_DAY booking starts within 6 AM to 11 PM", () => {
      const startDate = new Date();
      startDate.setDate(startDate.getDate() + 1);
      startDate.setHours(FULL_DAY_END_HOUR, 0, 0, 0);

      const endDate = new Date(startDate);
      endDate.setDate(endDate.getDate() + 1);

      expect(() =>
        service.validateDates({
          startDate,
          endDate,
          bookingType: "FULL_DAY",
        }),
      ).not.toThrow();
    });

    it("should throw BookingValidationException when FULL_DAY booking starts before 6 AM", () => {
      const startDate = new Date();
      startDate.setDate(startDate.getDate() + 1);
      startDate.setHours(5, 59, 0, 0);

      const endDate = new Date(startDate);
      endDate.setDate(endDate.getDate() + 1);

      expect(() =>
        service.validateDates({
          startDate,
          endDate,
          bookingType: "FULL_DAY",
        }),
      ).toThrow(BookingValidationException);
    });

    it("should throw BookingValidationException when FULL_DAY booking starts after 11 PM", () => {
      const startDate = new Date();
      startDate.setDate(startDate.getDate() + 1);
      startDate.setHours(FULL_DAY_END_HOUR, 1, 0, 0);

      const endDate = new Date(startDate);
      endDate.setDate(endDate.getDate() + 1);

      expect(() =>
        service.validateDates({
          startDate,
          endDate,
          bookingType: "FULL_DAY",
        }),
      ).toThrow(BookingValidationException);
    });

    it("should throw BookingValidationException for airport pickup without 1-hour advance notice", () => {
      const now = new Date();
      const thirtyMinutesFromNow = new Date(now.getTime() + 30 * 60 * 1000);
      const twoHoursFromNow = new Date(now.getTime() + 2 * 60 * 60 * 1000);

      expect(() =>
        service.validateDates({
          startDate: thirtyMinutesFromNow,
          endDate: twoHoursFromNow,
          bookingType: "AIRPORT_PICKUP",
        }),
      ).toThrow(BookingValidationException);
    });

    it("should not throw for airport pickup with sufficient advance notice", () => {
      const now = new Date();
      const twoHoursFromNow = new Date(now.getTime() + 2 * 60 * 60 * 1000);
      const threeHoursFromNow = new Date(now.getTime() + 3 * 60 * 60 * 1000);

      expect(() =>
        service.validateDates({
          startDate: twoHoursFromNow,
          endDate: threeHoursFromNow,
          bookingType: "AIRPORT_PICKUP",
        }),
      ).not.toThrow();
    });

    it("should not apply same-day restriction to NIGHT bookings", () => {
      // Mock current time to be 2 PM
      vi.useFakeTimers();
      const now = new Date();
      now.setHours(14, 0, 0, 0);
      vi.setSystemTime(now);

      const startDate = new Date(now);
      startDate.setHours(FULL_DAY_END_HOUR, 0, 0, 0); // 11 PM same day

      const endDate = new Date(startDate);
      endDate.setDate(endDate.getDate() + 1);
      endDate.setHours(5, 0, 0, 0); // 5 AM next day

      expect(() =>
        service.validateDates({
          startDate,
          endDate,
          bookingType: "NIGHT",
        }),
      ).not.toThrow();

      vi.useRealTimers();
    });
  });

  describe("checkCarAvailability", () => {
    it("should not throw when car exists, is approved, available, and no conflicting bookings", async () => {
      vi.mocked(databaseService.car.findUnique).mockResolvedValueOnce(
        createCar({
          id: "car-123",
          status: Status.AVAILABLE,
          approvalStatus: CarApprovalStatus.APPROVED,
        }),
      );
      vi.mocked(databaseService.booking.findMany).mockResolvedValueOnce([]);

      const tomorrow = new Date();
      tomorrow.setDate(tomorrow.getDate() + 1);

      const dayAfterTomorrow = new Date(tomorrow);
      dayAfterTomorrow.setDate(dayAfterTomorrow.getDate() + 1);

      await expect(
        service.checkCarAvailability({
          carId: "car-123",
          startDate: tomorrow,
          endDate: dayAfterTomorrow,
        }),
      ).resolves.toBeUndefined();
    });

    it("should allow BOOKED status when there are no overlapping paid active bookings", async () => {
      vi.mocked(databaseService.car.findUnique).mockResolvedValueOnce(
        createCar({
          id: "car-123",
          status: Status.BOOKED,
          approvalStatus: CarApprovalStatus.APPROVED,
        }),
      );
      vi.mocked(databaseService.booking.findMany).mockResolvedValueOnce([]);

      await expect(
        service.checkCarAvailability({
          carId: "car-123",
          startDate: new Date("2026-05-05T06:00:00Z"),
          endDate: new Date("2026-05-05T18:00:00Z"),
        }),
      ).resolves.toBeUndefined();
      expect(databaseService.booking.findMany).toHaveBeenCalled();
    });

    it("should block an overlapping active booking regardless of payment status", async () => {
      vi.mocked(databaseService.car.findUnique).mockResolvedValueOnce(
        createCar({
          id: "car-123",
          status: Status.BOOKED,
          approvalStatus: CarApprovalStatus.APPROVED,
        }),
      );
      vi.mocked(databaseService.booking.findMany).mockResolvedValueOnce([
        createBooking({
          id: "existing-booking-refund-processing",
          startDate: new Date("2026-05-05T06:00:00Z"),
          endDate: new Date("2026-05-05T18:00:00Z"),
          bookingReference: "BK-REFUND-PROCESSING",
          status: BookingStatus.ACTIVE,
          paymentStatus: PaymentStatus.REFUND_PROCESSING,
        }),
      ]);

      await expect(
        service.checkCarAvailability({
          carId: "car-123",
          startDate: new Date("2026-05-05T06:00:00Z"),
          endDate: new Date("2026-05-05T18:00:00Z"),
        }),
      ).rejects.toThrow(CarNotAvailableException);
      expect(databaseService.booking.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            carId: "car-123",
            deletedAt: null,
            status: { in: [...BLOCKING_BOOKING_STATUSES] },
            startDate: expect.objectContaining({ lt: expect.any(Date) }),
            endDate: expect.objectContaining({ gt: expect.any(Date) }),
          }),
        }),
      );
    });

    it("should throw CarNotAvailableException when car status is IN_SERVICE", async () => {
      vi.mocked(databaseService.car.findUnique).mockResolvedValueOnce(
        createCar({
          id: "car-123",
          status: Status.IN_SERVICE,
          approvalStatus: CarApprovalStatus.APPROVED,
        }),
      );

      await expect(
        service.checkCarAvailability({
          carId: "car-123",
          startDate: new Date(),
          endDate: new Date(),
        }),
      ).rejects.toThrow(CarNotAvailableException);

      expect(databaseService.booking.findMany).not.toHaveBeenCalled();
    });

    it("should throw CarNotFoundException when car does not exist", async () => {
      vi.mocked(databaseService.car.findUnique).mockResolvedValueOnce(null);

      await expect(
        service.checkCarAvailability({
          carId: "non-existent-car",
          startDate: new Date(),
          endDate: new Date(),
        }),
      ).rejects.toThrow(CarNotFoundException);
    });

    it("should throw CarNotAvailableException when car approval status is PENDING", async () => {
      vi.mocked(databaseService.car.findUnique).mockResolvedValueOnce(
        createCar({
          id: "car-123",
          status: Status.AVAILABLE,
          approvalStatus: CarApprovalStatus.PENDING,
        }),
      );

      await expect(
        service.checkCarAvailability({
          carId: "car-123",
          startDate: new Date(),
          endDate: new Date(),
        }),
      ).rejects.toThrow(CarNotAvailableException);

      // Should not check for conflicting bookings if car is not approved
      expect(databaseService.booking.findMany).not.toHaveBeenCalled();
    });

    it.each([
      [
        "on-hold fleet owner",
        createOwner({ fleetOwnerStatus: FleetOwnerStatus.ON_HOLD, hasOnboarded: true }),
      ],
      [
        "unonboarded fleet owner",
        createOwner({ fleetOwnerStatus: FleetOwnerStatus.APPROVED, hasOnboarded: false }),
      ],
    ])("should throw CarNotAvailableException for %s", async (_label, owner) => {
      vi.mocked(databaseService.car.findUnique).mockResolvedValueOnce(
        createCar({
          id: "car-123",
          status: Status.AVAILABLE,
          approvalStatus: CarApprovalStatus.APPROVED,
          owner,
        }),
      );

      await expect(
        service.checkCarAvailability({
          carId: "car-123",
          startDate: new Date(),
          endDate: new Date(),
        }),
      ).rejects.toThrow(CarNotAvailableException);

      expect(databaseService.booking.findMany).not.toHaveBeenCalled();
    });

    it("should throw CarNotAvailableException when car status is HOLD", async () => {
      vi.mocked(databaseService.car.findUnique).mockResolvedValueOnce(
        createCar({
          id: "car-123",
          status: Status.HOLD,
          approvalStatus: CarApprovalStatus.APPROVED,
        }),
      );

      await expect(
        service.checkCarAvailability({
          carId: "car-123",
          startDate: new Date(),
          endDate: new Date(),
        }),
      ).rejects.toThrow(CarNotAvailableException);

      expect(databaseService.booking.findMany).not.toHaveBeenCalled();
    });

    it("should throw CarNotAvailableException when there are conflicting bookings", async () => {
      vi.mocked(databaseService.car.findUnique).mockResolvedValueOnce(
        createCar({
          id: "car-123",
          status: Status.AVAILABLE,
          approvalStatus: CarApprovalStatus.APPROVED,
        }),
      );
      vi.mocked(databaseService.booking.findMany).mockResolvedValueOnce([
        createBooking({
          id: "existing-booking",
          startDate: new Date("2025-02-01T09:00:00Z"),
          endDate: new Date("2025-02-01T21:00:00Z"),
          bookingReference: "BK-EXISTING",
        }),
      ]);

      await expect(
        service.checkCarAvailability({
          carId: "car-123",
          startDate: new Date("2025-02-01T10:00:00Z"),
          endDate: new Date("2025-02-01T18:00:00Z"),
        }),
      ).rejects.toThrow(CarNotAvailableException);
    });

    it("should exclude specified booking when checking availability", async () => {
      vi.mocked(databaseService.car.findUnique).mockResolvedValueOnce(
        createCar({
          id: "car-123",
          status: Status.AVAILABLE,
          approvalStatus: CarApprovalStatus.APPROVED,
        }),
      );
      vi.mocked(databaseService.booking.findMany).mockResolvedValueOnce([]);

      await service.checkCarAvailability({
        carId: "car-123",
        startDate: new Date(),
        endDate: new Date(),
        excludeBookingId: "booking-to-exclude",
      });

      expect(databaseService.booking.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            id: { not: "booking-to-exclude" },
          }),
        }),
      );
    });

    it("should check paid bookings and every pending reservation", async () => {
      vi.mocked(databaseService.car.findUnique).mockResolvedValueOnce(
        createCar({
          id: "car-123",
          status: Status.AVAILABLE,
          approvalStatus: CarApprovalStatus.APPROVED,
        }),
      );
      vi.mocked(databaseService.booking.findMany).mockResolvedValueOnce([]);

      await service.checkCarAvailability({
        carId: "car-123",
        startDate: new Date(),
        endDate: new Date(),
      });

      expect(databaseService.booking.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            deletedAt: null,
            status: { in: [...BLOCKING_BOOKING_STATUSES] },
          }),
        }),
      );
    });

    it("should use strict inequality to allow exactly two hours between bookings", async () => {
      vi.mocked(databaseService.car.findUnique).mockResolvedValueOnce(
        createCar({
          id: "car-123",
          status: Status.AVAILABLE,
          approvalStatus: CarApprovalStatus.APPROVED,
        }),
      );
      vi.mocked(databaseService.booking.findMany).mockResolvedValueOnce([]);

      const startDate = new Date("2025-03-01T14:00:00Z");
      const endDate = new Date("2025-03-01T18:00:00Z");

      await service.checkCarAvailability({
        carId: "car-123",
        startDate,
        endDate,
      });

      // A two-hour turnaround gap may meet exactly at the range boundary.
      expect(databaseService.booking.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            startDate: { lt: new Date("2025-03-01T20:00:00.000Z") },
            endDate: { gt: new Date("2025-03-01T12:00:00.000Z") },
          }),
        }),
      );
    });
  });

  describe("validateGuestEmail", () => {
    it("should not throw for authenticated user booking (no guest email)", async () => {
      const input: CreateBookingDto = {
        carId: "car-123",
        startDate: new Date(),
        endDate: new Date(),
        pickupAddress: "123 Main St",
        bookingType: "DAY",
        pickupTime: "9 AM",
        sameLocation: true,
        addonIds: [],
        requiresFullTank: false,
        useCredits: 0,
        expectedTotalAmount: "10000",
      };

      await expect(service.validateGuestEmail(input)).resolves.toBeUndefined();
      expect(databaseService.user.findFirst).not.toHaveBeenCalled();
    });

    it("should not throw for guest booking with unregistered email", async () => {
      vi.mocked(databaseService.user.findFirst).mockResolvedValueOnce(null);

      const input: CreateGuestBookingDto = {
        carId: "car-123",
        startDate: new Date(),
        endDate: new Date(),
        pickupAddress: "123 Main St",
        bookingType: "DAY",
        pickupTime: "9 AM",
        sameLocation: true,
        addonIds: [],
        requiresFullTank: false,
        useCredits: 0,
        expectedTotalAmount: "10000",
        guestEmail: "newuser@example.com",
        guestName: "John Doe",
        guestPhone: "1234567890",
      };

      await expect(service.validateGuestEmail(input)).resolves.toBeUndefined();
      expect(databaseService.user.findFirst).toHaveBeenCalledWith({
        where: {
          email: {
            equals: "newuser@example.com",
            mode: "insensitive",
          },
        },
        select: { id: true },
      });
    });

    it("should throw BookingValidationException for guest booking with already registered email (case-insensitive)", async () => {
      vi.mocked(databaseService.user.findFirst).mockResolvedValueOnce(
        createUser({ id: "existing-user" }),
      );

      const input: CreateGuestBookingDto = {
        carId: "car-123",
        startDate: new Date(),
        endDate: new Date(),
        pickupAddress: "123 Main St",
        bookingType: "DAY",
        pickupTime: "9 AM",
        sameLocation: true,
        addonIds: [],
        requiresFullTank: false,
        useCredits: 0,
        expectedTotalAmount: "10000",
        guestEmail: "  Existing@Example.com  ",
        guestName: "John Doe",
        guestPhone: "1234567890",
      };

      await expect(service.validateGuestEmail(input)).rejects.toThrow(BookingValidationException);
      expect(databaseService.user.findFirst).toHaveBeenCalledWith({
        where: {
          email: {
            equals: "Existing@Example.com",
            mode: "insensitive",
          },
        },
        select: { id: true },
      });
    });
  });

  describe("validateExpectedPrice", () => {
    it("should not throw when prices match exactly", () => {
      expect(() =>
        service.validateExpectedPrice(
          "10000",
          createBookingFinancials({ totalAmount: new Decimal("10000") }),
        ),
      ).not.toThrow();
    });

    it("should not throw when prices are within tolerance", () => {
      expect(() =>
        service.validateExpectedPrice(
          "10000.005",
          createBookingFinancials({ totalAmount: new Decimal("10000") }),
        ),
      ).not.toThrow();
    });

    it("should throw BookingPriceChangedException when prices differ significantly", () => {
      expect(() =>
        service.validateExpectedPrice(
          "9000",
          createBookingFinancials({ totalAmount: new Decimal("10000") }),
        ),
      ).toThrow(BookingPriceChangedException);
    });

    it("should throw BookingValidationException for invalid price format", () => {
      expect(() =>
        service.validateExpectedPrice(
          "not-a-number",
          createBookingFinancials({ totalAmount: new Decimal("10000") }),
        ),
      ).toThrow(BookingValidationException);
    });

    it("should preserve server-side pricing mapping failures", () => {
      const mappingError = new Error("pricing mapping failed");
      vi.spyOn(BookingPricingPreviewService, "mapFinancials").mockImplementationOnce(() => {
        throw mappingError;
      });

      expect(() =>
        service.validateExpectedPrice(
          "9000",
          createBookingFinancials({ totalAmount: new Decimal("10000") }),
        ),
      ).toThrow(mappingError);
    });
  });

  describe("validateGuestRequirements", () => {
    it("should throw for unauthenticated booking without guest fields", () => {
      const input: CreateBookingDto = {
        carId: "car-123",
        startDate: new Date(),
        endDate: new Date(Date.now() + 60 * 60 * 1000),
        pickupAddress: "123 Main St",
        bookingType: "DAY",
        pickupTime: "9 AM",
        sameLocation: true,
        addonIds: [],
        requiresFullTank: false,
        useCredits: 0,
        expectedTotalAmount: "10000",
      };

      expect(() => service.validateGuestRequirements(input, null)).toThrow(
        BookingValidationException,
      );
    });

    it("should not throw for guest booking without session", () => {
      const input: CreateGuestBookingDto = {
        carId: "car-123",
        startDate: new Date(),
        endDate: new Date(Date.now() + 60 * 60 * 1000),
        pickupAddress: "123 Main St",
        bookingType: "DAY",
        pickupTime: "9 AM",
        sameLocation: true,
        addonIds: [],
        requiresFullTank: false,
        useCredits: 0,
        expectedTotalAmount: "10000",
        guestEmail: "guest@example.com",
        guestName: "Guest User",
        guestPhone: "08012345678",
      };

      expect(() => service.validateGuestRequirements(input, null)).not.toThrow();
    });

    it("should not throw for authenticated user without guest fields", () => {
      const input: CreateBookingDto = {
        carId: "car-123",
        startDate: new Date(),
        endDate: new Date(Date.now() + 60 * 60 * 1000),
        pickupAddress: "123 Main St",
        bookingType: "DAY",
        pickupTime: "9 AM",
        sameLocation: true,
        addonIds: [],
        requiresFullTank: false,
        useCredits: 0,
        expectedTotalAmount: "10000",
      };

      const sessionUser = { id: "user-123" };
      expect(() => service.validateGuestRequirements(input, sessionUser)).not.toThrow();
    });
  });

  describe("validateAirportDropOff", () => {
    it("allows a valid routable Lagos destination within drive time limit", () => {
      expect(() =>
        service.validateAirportDropOff({
          durationMinutes: 60,
          distanceMeters: 25000,
          isEstimate: false,
          routeFound: true,
          destinationCoords: { latitude: 6.4281, longitude: 3.4219 },
        }),
      ).not.toThrow();
    });

    it("allows destinations across all of Lagos State including Badagry, Epe, and viewport boundaries", () => {
      for (const destinationCoords of [
        { latitude: 6.415, longitude: 2.8813 }, // Badagry
        { latitude: 6.5841, longitude: 3.9834 }, // Epe
        { latitude: 6.67179, longitude: 3.99622 }, // Ibonwon, Epe
        { latitude: 6.23, longitude: 4.35 }, // Outer boundary
      ]) {
        expect(() =>
          service.validateAirportDropOff({
            durationMinutes: 180,
            distanceMeters: 45000,
            isEstimate: false,
            routeFound: true,
            destinationCoords,
          }),
        ).not.toThrow();
      }
    });

    it("rejects out-of-Lagos coordinates including neighboring Ogun State towns inside the viewport rectangle", () => {
      for (const destinationCoords of [
        { latitude: 7.3775, longitude: 3.947 }, // Ibadan
        { latitude: 6.6319, longitude: 2.7472 }, // Idiroko, Ogun State
      ]) {
        expect(() =>
          service.validateAirportDropOff({
            durationMinutes: 90,
            distanceMeters: 95000,
            isEstimate: false,
            routeFound: true,
            destinationCoords,
          }),
        ).toThrow(BookingValidationException);
      }
    });

    it("rejects unroutable addresses (routeFound: false)", () => {
      expect(() =>
        service.validateAirportDropOff({
          durationMinutes: 180,
          distanceMeters: 0,
          isEstimate: true,
          routeFound: false,
        }),
      ).toThrow(BookingValidationException);
    });

    it("rejects verified drive times exceeding 180 minutes", () => {
      expect(() =>
        service.validateAirportDropOff({
          durationMinutes: 181,
          distanceMeters: 80000,
          isEstimate: false,
          routeFound: true,
          destinationCoords: { latitude: 6.5, longitude: 3.4 },
        }),
      ).toThrow(BookingValidationException);
    });

    it("allows transient provider outage fallback without rejecting", () => {
      expect(() =>
        service.validateAirportDropOff({
          durationMinutes: 180,
          distanceMeters: 0,
          isEstimate: true,
        }),
      ).not.toThrow();
    });
  });
});
