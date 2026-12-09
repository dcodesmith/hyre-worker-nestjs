import { Test, type TestingModule } from "@nestjs/testing";
import { BookingStatus, ChauffeurApprovalStatus, PaymentStatus } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockPinoLoggerToken } from "@/testing/nest-pino-logger.mock";
import { DatabaseService } from "../database/database.service";
import { MapsService } from "../maps/maps.service";
import { BookingUpdatedHandler } from "../notification/handlers/booking-updated.handler";
import { ChauffeurAssignedHandler } from "../notification/handlers/chauffeur-assigned.handler";
import { NotificationOutboxService } from "../notification/notification-outbox.service";
import { BLOCKING_BOOKING_STATUSES } from "./booking.const";
import {
  BookingChauffeurNotFoundException,
  BookingNotFoundException,
  BookingOutsideModificationWindowException,
  BookingStatusNotModifiableException,
  BookingUpdateFailedException,
  BookingUpdateNotAllowedException,
  BookingValidationException,
  CarNotAvailableException,
  ExtensionPaymentPendingException,
} from "./booking.error";
import { BookingModificationPolicyService } from "./booking-modification-policy.service";
import { BookingReservationService } from "./booking-reservation.service";
import { BookingUpdateService } from "./booking-update.service";
import { BookingValidationService } from "./booking-validation.service";

function getQueryText(query: unknown): string {
  if (Array.isArray(query)) {
    return query.join("");
  }
  if (query && typeof query === "object" && "strings" in query) {
    return (query as { strings: string[] }).strings.join("");
  }
  return String(query);
}

const bookingAddonProjection = {
  orderBy: { name: "asc" as const },
  select: {
    code: true,
    name: true,
    pricingUnit: true,
    unitPrice: true,
    quantity: true,
    totalPrice: true,
  },
};

const selectedAddons = [
  {
    code: "WIFI_HOTSPOT",
    name: "Wi-Fi Hotspot",
    pricingUnit: "PER_BOOKING" as const,
    unitPrice: 10000,
    quantity: 1,
    totalPrice: 10000,
  },
];

describe("BookingUpdateService", () => {
  let service: BookingUpdateService;

  const databaseServiceMock = {
    booking: {
      findFirst: vi.fn(),
      findUnique: vi.fn(),
      findUniqueOrThrow: vi.fn(),
    },
    car: {
      findUnique: vi.fn(),
    },
    user: {
      findFirst: vi.fn(),
      findUnique: vi.fn(),
    },
    extension: {
      findFirst: vi.fn(),
    },
    $executeRaw: vi.fn(),
    $queryRaw: vi.fn(),
    $transaction: vi.fn(),
  };
  const transactionMock = {
    booking: databaseServiceMock.booking,
    car: databaseServiceMock.car,
    user: databaseServiceMock.user,
    extension: databaseServiceMock.extension,
    $executeRaw: databaseServiceMock.$executeRaw,
    $queryRaw: databaseServiceMock.$queryRaw,
  };

  const bookingValidationServiceMock = {
    validateDates: vi.fn(),
    validateAirportDropOff: vi.fn(),
    checkCarAvailability: vi.fn(),
  };
  const mapsServiceMock = {
    calculateAirportTripDuration: vi.fn(),
  };
  const bookingReservationServiceMock = {
    isOverlapConstraintViolation: vi.fn().mockReturnValue(false),
    isChauffeurOverlapConstraintViolation: vi.fn().mockReturnValue(false),
  };

  const notificationOutboxServiceMock = {
    create: vi.fn(),
  };

  const chauffeurAssignedHandlerMock = {
    eventType: "BOOKING_ASSIGNMENT" as const,
    buildEvents: vi.fn(),
  };

  const bookingUpdatedHandlerMock = {
    eventType: "BOOKING_LIFECYCLE" as const,
    buildEvents: vi.fn(),
  };
  const bookingModificationPolicyServiceMock = {
    assertEditableStatus: vi.fn(),
    assertCanEdit: vi.fn(),
    assertWithinWindow: vi.fn(),
    getModificationCutoffAt: vi.fn(
      (startDate: Date) => new Date(startDate.getTime() - 12 * 60 * 60 * 1000),
    ),
    getEligibility: vi.fn().mockReturnValue({
      canEdit: true,
      canCancel: true,
      modificationCutoffAt: "2026-08-02T00:00:00.000Z",
      policyHoursBeforeStart: 12,
    }),
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    databaseServiceMock.car.findUnique.mockResolvedValue({
      ownerId: "owner-1",
    });
    databaseServiceMock.user.findUnique.mockResolvedValue({
      isOwnerDriver: false,
    });
    databaseServiceMock.extension.findFirst.mockResolvedValue(null);
    bookingModificationPolicyServiceMock.assertEditableStatus.mockImplementation(
      (booking: { status: BookingStatus }) => {
        if (booking.status !== BookingStatus.CONFIRMED) {
          throw new BookingStatusNotModifiableException(
            "edit",
            "Only confirmed bookings can be edited",
          );
        }
      },
    );
    bookingModificationPolicyServiceMock.assertCanEdit.mockImplementation(
      (booking: { status: BookingStatus; startDate: Date }, now = new Date()) => {
        if (booking.status !== BookingStatus.CONFIRMED) {
          throw new BookingStatusNotModifiableException(
            "edit",
            "Only confirmed bookings can be edited",
          );
        }
        if (now.getTime() >= booking.startDate.getTime() - 12 * 60 * 60 * 1000) {
          throw new BookingOutsideModificationWindowException(
            new Date(booking.startDate.getTime() - 12 * 60 * 60 * 1000),
            12,
          );
        }
      },
    );
    bookingModificationPolicyServiceMock.assertWithinWindow.mockImplementation(
      (startDate: Date, now = new Date()) => {
        if (now.getTime() >= startDate.getTime() - 12 * 60 * 60 * 1000) {
          throw new BookingOutsideModificationWindowException(
            new Date(startDate.getTime() - 12 * 60 * 60 * 1000),
            12,
          );
        }
      },
    );
    databaseServiceMock.$transaction.mockImplementation(
      (callback: (trx: typeof transactionMock) => Promise<unknown>) => callback(transactionMock),
    );
    databaseServiceMock.$executeRaw.mockResolvedValue(1);
    databaseServiceMock.$queryRaw.mockImplementation((query: unknown) => {
      const queryText = getQueryText(query);
      if (queryText.includes('"chauffeurCount"')) {
        return [{ chauffeurCount: 2, occupiedSlotCount: 0 }];
      }
      if (queryText.includes('FROM "User"')) {
        return [{ id: "owner-1" }];
      }
      if (queryText.includes("FOR UPDATE OF booking")) {
        return [{ id: "booking-1", chauffeurId: null }];
      }
      if (queryText.includes('UPDATE "Booking"')) {
        return [{ id: "booking-1" }];
      }
      return queryText.includes('SELECT clock_timestamp() AS "policyNow"')
        ? [{ policyNow: new Date() }]
        : [{ id: "booking-1" }];
    });
    notificationOutboxServiceMock.create.mockResolvedValue(1);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BookingUpdateService,
        { provide: DatabaseService, useValue: databaseServiceMock },
        { provide: MapsService, useValue: mapsServiceMock },
        { provide: BookingValidationService, useValue: bookingValidationServiceMock },
        { provide: BookingReservationService, useValue: bookingReservationServiceMock },
        {
          provide: BookingModificationPolicyService,
          useValue: bookingModificationPolicyServiceMock,
        },
        { provide: NotificationOutboxService, useValue: notificationOutboxServiceMock },
        { provide: ChauffeurAssignedHandler, useValue: chauffeurAssignedHandlerMock },
        { provide: BookingUpdatedHandler, useValue: bookingUpdatedHandlerMock },
      ],
    })
      .useMocker(mockPinoLoggerToken)
      .compile();

    service = module.get<BookingUpdateService>(BookingUpdateService);
  });

  it("updates booking pickup location", async () => {
    const policyNow = new Date("2026-08-01T23:59:58.000Z");
    const responseNow = new Date("2026-08-01T23:59:59.000Z");
    databaseServiceMock.booking.findFirst.mockResolvedValueOnce({
      id: "booking-1",
      userId: "user-1",
      carId: "car-1",
      type: "DAY",
      status: BookingStatus.CONFIRMED,
      startDate: new Date(Date.now() + 24 * 60 * 60 * 1000),
      endDate: new Date(Date.now() + 36 * 60 * 60 * 1000),
      pickupLocation: "Old pickup",
      returnLocation: "Old return",
    });
    databaseServiceMock.booking.findUniqueOrThrow.mockResolvedValueOnce({ id: "booking-1" });
    databaseServiceMock.$queryRaw
      .mockResolvedValueOnce([{ id: "booking-1" }])
      .mockResolvedValueOnce([{ policyNow }])
      .mockResolvedValueOnce([{ id: "booking-1" }])
      .mockResolvedValueOnce([{ policyNow: responseNow }]);

    await service.updateBooking("booking-1", "user-1", {
      pickupAddress: "New pickup",
    });

    const updateQuery = databaseServiceMock.$queryRaw.mock.calls.find(([query]) =>
      getQueryText(query).includes('UPDATE "Booking"'),
    )?.[0];
    expect(getQueryText(updateQuery)).toContain("clock_timestamp() <");
    expect(updateQuery).toEqual(
      expect.objectContaining({
        values: expect.arrayContaining([
          "booking-1",
          "user-1",
          BookingStatus.CONFIRMED,
          "New pickup",
        ]),
      }),
    );
    expect(bookingModificationPolicyServiceMock.getEligibility).toHaveBeenCalledWith(
      { id: "booking-1" },
      true,
      responseNow,
    );
    expect(notificationOutboxServiceMock.create).toHaveBeenCalledWith(
      bookingUpdatedHandlerMock,
      {
        booking: { id: "booking-1" },
        actor: { type: "user", userId: "user-1" },
      },
      transactionMock,
    );
  });

  it("updates booking pickup time for DAY and checks availability", async () => {
    const startDate = new Date(Date.now() + 48 * 60 * 60 * 1000);
    databaseServiceMock.booking.findFirst.mockResolvedValueOnce({
      id: "booking-1",
      userId: "user-1",
      carId: "car-1",
      type: "DAY",
      status: BookingStatus.CONFIRMED,
      startDate,
      endDate: new Date(startDate.getTime() + 12 * 60 * 60 * 1000),
      pickupLocation: "Old pickup",
      returnLocation: "Old return",
    });
    databaseServiceMock.booking.findUniqueOrThrow.mockResolvedValueOnce({ id: "booking-1" });

    await service.updateBooking("booking-1", "user-1", {
      pickupTime: "10:30 AM",
    });

    expect(bookingValidationServiceMock.validateDates).toHaveBeenCalled();
    expect(bookingValidationServiceMock.checkCarAvailability).toHaveBeenCalledWith(
      expect.objectContaining({
        carId: "car-1",
        excludeBookingId: "booking-1",
      }),
      transactionMock,
    );
    expect(bookingModificationPolicyServiceMock.assertCanEdit).toHaveBeenCalledOnce();
    expect(bookingModificationPolicyServiceMock.assertWithinWindow).toHaveBeenCalledOnce();
    expect(databaseServiceMock.booking.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "booking-1", userId: "user-1", deletedAt: null },
      }),
    );
  });

  it("preserves multi-day duration and shifts legs when updating pickupTime", async () => {
    const startDate = new Date("2030-06-10T09:00:00.000Z");
    const endDate = new Date("2030-06-12T21:00:00.000Z");
    const expectedStart = new Date(startDate);
    expectedStart.setHours(10, 30, 0, 0);
    const deltaMs = expectedStart.getTime() - startDate.getTime();
    const expectedEnd = new Date(endDate.getTime() + deltaMs);

    databaseServiceMock.booking.findFirst.mockResolvedValueOnce({
      id: "booking-multi",
      userId: "user-1",
      carId: "car-1",
      type: "DAY",
      status: BookingStatus.CONFIRMED,
      startDate,
      endDate,
      pickupLocation: "Old pickup",
      returnLocation: "Old return",
    });
    databaseServiceMock.booking.findUniqueOrThrow.mockResolvedValueOnce({ id: "booking-multi" });

    await service.updateBooking("booking-multi", "user-1", {
      pickupTime: "10:30 AM",
    });

    expect(bookingValidationServiceMock.validateDates).toHaveBeenCalledWith({
      startDate: expectedStart,
      endDate: expectedEnd,
      bookingType: "DAY",
    });
    expect(bookingValidationServiceMock.checkCarAvailability).toHaveBeenCalledWith(
      expect.objectContaining({
        carId: "car-1",
        startDate: expectedStart,
        endDate: expectedEnd,
        excludeBookingId: "booking-multi",
      }),
      transactionMock,
    );
    if (deltaMs !== 0) {
      expect(databaseServiceMock.$executeRaw).toHaveBeenCalledTimes(2);
      const [legUpdateCall, extensionUpdateCall] = databaseServiceMock.$executeRaw.mock.calls;
      expect(legUpdateCall?.[0]?.join(" ")).toContain('UPDATE "BookingLeg"');
      expect(extensionUpdateCall?.[0]?.join(" ")).toContain('UPDATE "Extension"');
      expect(extensionUpdateCall?.[0]?.join(" ")).toContain("extensionStartTime");
      expect(extensionUpdateCall?.[0]?.join(" ")).toContain("extensionEndTime");
    }

    const lockQuery = databaseServiceMock.$queryRaw.mock.calls.find(([query]) =>
      getQueryText(query).includes("FOR UPDATE OF booking"),
    )?.[0];
    const updateQuery = databaseServiceMock.$queryRaw.mock.calls.find(([query]) =>
      getQueryText(query).includes('UPDATE "Booking"'),
    )?.[0];
    expect(getQueryText(lockQuery)).toContain('booking."endDate" =');
    expect(getQueryText(updateQuery)).toContain('"endDate" =');
    expect(updateQuery).toEqual(
      expect.objectContaining({
        values: expect.arrayContaining([startDate, endDate]),
      }),
    );
  });

  it("rejects a reschedule when the assigned chauffeur already has a conflicting booking", async () => {
    const startDate = new Date(Date.now() + 48 * 60 * 60 * 1000);
    databaseServiceMock.$queryRaw.mockImplementation((query: unknown) => {
      const queryText = getQueryText(query);
      if (queryText.includes('"chauffeurCount"')) {
        return [{ chauffeurCount: 2, occupiedSlotCount: 0 }];
      }
      if (queryText.includes('FROM "User"')) {
        return [{ id: "owner-1" }];
      }
      if (queryText.includes("FOR UPDATE OF booking")) {
        return [{ id: "booking-1", chauffeurId: "chauffeur-1" }];
      }
      return queryText.includes('SELECT clock_timestamp() AS "policyNow"')
        ? [{ policyNow: new Date() }]
        : [{ id: "booking-1" }];
    });
    databaseServiceMock.booking.findFirst
      .mockResolvedValueOnce({
        id: "booking-1",
        userId: "user-1",
        carId: "car-1",
        chauffeurId: "chauffeur-1",
        type: "DAY",
        status: BookingStatus.CONFIRMED,
        startDate,
        endDate: new Date(startDate.getTime() + 12 * 60 * 60 * 1000),
        pickupLocation: "Old pickup",
        returnLocation: "Old return",
      })
      .mockResolvedValueOnce({ id: "booking-busy" });

    await expect(
      service.updateBooking("booking-1", "user-1", { pickupTime: "10:30 AM" }),
    ).rejects.toThrow("The assigned chauffeur is not available for the updated time");
    expect(databaseServiceMock.booking.findUniqueOrThrow).not.toHaveBeenCalled();
  });

  it("locks the fleet owner and rejects reschedule when fleet chauffeur capacity is exhausted", async () => {
    const startDate = new Date(Date.now() + 48 * 60 * 60 * 1000);
    databaseServiceMock.booking.findFirst.mockResolvedValueOnce({
      id: "booking-1",
      userId: "user-1",
      carId: "car-1",
      chauffeurId: null,
      type: "DAY",
      status: BookingStatus.CONFIRMED,
      startDate,
      endDate: new Date(startDate.getTime() + 12 * 60 * 60 * 1000),
      pickupLocation: "Old pickup",
      returnLocation: "Old return",
    });
    databaseServiceMock.$queryRaw.mockImplementation((query: unknown) => {
      const queryText = getQueryText(query);
      if (queryText.includes('"chauffeurCount"')) {
        return [{ chauffeurCount: 1, occupiedSlotCount: 1 }];
      }
      if (queryText.includes('FROM "User"')) {
        return [{ id: "owner-1" }];
      }
      if (queryText.includes("FOR UPDATE OF booking")) {
        return [{ id: "booking-1", chauffeurId: null }];
      }
      return queryText.includes('SELECT clock_timestamp() AS "policyNow"')
        ? [{ policyNow: new Date() }]
        : [{ id: "booking-1" }];
    });

    await expect(
      service.updateBooking("booking-1", "user-1", { pickupTime: "10:30 AM" }),
    ).rejects.toThrow("No chauffeur is available for the updated time");

    const queries = databaseServiceMock.$queryRaw.mock.calls.map(([q]) => getQueryText(q));
    const userLockIndex = queries.findIndex((text) => text.includes('FROM "User"'));
    const bookingLockIndex = queries.findIndex((text) => text.includes("FOR UPDATE OF booking"));
    expect(userLockIndex).toBeGreaterThan(-1);
    expect(bookingLockIndex).toBeGreaterThan(userLockIndex);
    const capacityCall = databaseServiceMock.$queryRaw.mock.calls.find(([q]) =>
      getQueryText(q).includes('"chauffeurCount"'),
    )?.[0];
    expect(getQueryText(capacityCall)).toContain('booking."id" <>');
    expect(databaseServiceMock.booking.findUniqueOrThrow).not.toHaveBeenCalled();
  });

  it("skips fleet chauffeur capacity query for owner-driver bookings", async () => {
    const startDate = new Date(Date.now() + 48 * 60 * 60 * 1000);
    databaseServiceMock.car.findUnique.mockResolvedValueOnce({
      ownerId: "owner-driver-1",
    });
    databaseServiceMock.user.findUnique.mockResolvedValueOnce({
      isOwnerDriver: true,
    });
    databaseServiceMock.booking.findFirst.mockResolvedValueOnce({
      id: "booking-od",
      userId: "user-1",
      carId: "car-1",
      chauffeurId: "owner-driver-1",
      type: "DAY",
      status: BookingStatus.CONFIRMED,
      startDate,
      endDate: new Date(startDate.getTime() + 12 * 60 * 60 * 1000),
      pickupLocation: "Old pickup",
      returnLocation: "Old return",
    });
    databaseServiceMock.booking.findUniqueOrThrow.mockResolvedValueOnce({ id: "booking-od" });

    await service.updateBooking("booking-od", "user-1", { pickupTime: "10:30 AM" });
    const lockOwnerCallIndex = databaseServiceMock.$queryRaw.mock.calls.findIndex(([q]) =>
      getQueryText(q).includes('FROM "User"'),
    );
    expect(lockOwnerCallIndex).toBeGreaterThanOrEqual(0);
    expect(databaseServiceMock.user.findUnique).toHaveBeenCalledWith({
      where: { id: "owner-driver-1" },
      select: { isOwnerDriver: true },
    });
    const lockOrder = databaseServiceMock.$queryRaw.mock.invocationCallOrder[lockOwnerCallIndex];
    const readOwnerOrder = databaseServiceMock.user.findUnique.mock.invocationCallOrder[0];
    expect(readOwnerOrder).toBeGreaterThan(lockOrder);
    expect(
      databaseServiceMock.$queryRaw.mock.calls.some(([q]) =>
        getQueryText(q).includes('"chauffeurCount"'),
      ),
    ).toBe(false);
  });

  it("skips user lock and fleet chauffeur capacity query on address-only updates", async () => {
    const startDate = new Date(Date.now() + 48 * 60 * 60 * 1000);
    databaseServiceMock.booking.findFirst.mockResolvedValueOnce({
      id: "booking-addr",
      userId: "user-1",
      carId: "car-1",
      chauffeurId: null,
      type: "DAY",
      status: BookingStatus.CONFIRMED,
      startDate,
      endDate: new Date(startDate.getTime() + 12 * 60 * 60 * 1000),
      pickupLocation: "Old pickup",
      returnLocation: "Old return",
    });
    databaseServiceMock.booking.findUniqueOrThrow.mockResolvedValueOnce({ id: "booking-addr" });

    await service.updateBooking("booking-addr", "user-1", { pickupAddress: "New pickup" });
    expect(
      databaseServiceMock.$queryRaw.mock.calls.some(([q]) =>
        getQueryText(q).includes('FROM "User"'),
      ),
    ).toBe(false);
    expect(
      databaseServiceMock.$queryRaw.mock.calls.some(([q]) =>
        getQueryText(q).includes('"chauffeurCount"'),
      ),
    ).toBe(false);
  });

  it("maps a chauffeur exclusion race during reschedule before the car overlap", async () => {
    const startDate = new Date(Date.now() + 48 * 60 * 60 * 1000);
    databaseServiceMock.booking.findFirst.mockResolvedValueOnce({
      id: "booking-1",
      userId: "user-1",
      carId: "car-1",
      chauffeurId: "chauffeur-1",
      type: "DAY",
      status: BookingStatus.CONFIRMED,
      startDate,
      endDate: new Date(startDate.getTime() + 12 * 60 * 60 * 1000),
      pickupLocation: "Old pickup",
      returnLocation: "Old return",
    });
    bookingReservationServiceMock.isChauffeurOverlapConstraintViolation.mockReturnValueOnce(true);
    databaseServiceMock.$transaction.mockRejectedValueOnce(new Error("23P01 chauffeur"));

    await expect(
      service.updateBooking("booking-1", "user-1", { pickupTime: "10:30 AM" }),
    ).rejects.toThrow("The assigned chauffeur is not available for the updated time");
    expect(bookingReservationServiceMock.isOverlapConstraintViolation).not.toHaveBeenCalled();
  });

  it("rejects date changes while an extension payment is pending", async () => {
    const startDate = new Date(Date.now() + 48 * 60 * 60 * 1000);
    databaseServiceMock.booking.findFirst.mockResolvedValueOnce({
      id: "booking-1",
      userId: "user-1",
      carId: "car-1",
      type: "DAY",
      status: BookingStatus.CONFIRMED,
      startDate,
      endDate: new Date(startDate.getTime() + 12 * 60 * 60 * 1000),
      pickupLocation: "Old pickup",
      returnLocation: "Old return",
    });
    databaseServiceMock.extension.findFirst.mockResolvedValueOnce({ bookingLegId: "leg-1" });

    await expect(
      service.updateBooking("booking-1", "user-1", { pickupTime: "10:30 AM" }),
    ).rejects.toBeInstanceOf(ExtensionPaymentPendingException);

    expect(bookingValidationServiceMock.checkCarAvailability).not.toHaveBeenCalled();
    expect(databaseServiceMock.booking.findUniqueOrThrow).not.toHaveBeenCalled();
  });

  it("throws when booking does not exist for user", async () => {
    databaseServiceMock.booking.findFirst.mockResolvedValueOnce(null);

    await expect(
      service.updateBooking("missing", "user-1", { pickupAddress: "New pickup" }),
    ).rejects.toBeInstanceOf(BookingNotFoundException);
  });

  it("throws when booking is not confirmed", async () => {
    databaseServiceMock.booking.findFirst.mockResolvedValueOnce({
      id: "booking-1",
      userId: "user-1",
      carId: "car-1",
      type: "DAY",
      status: BookingStatus.COMPLETED,
      startDate: new Date(Date.now() + 24 * 60 * 60 * 1000),
      endDate: new Date(Date.now() + 36 * 60 * 60 * 1000),
      pickupLocation: "Old pickup",
      returnLocation: "Old return",
    });

    await expect(
      service.updateBooking("booking-1", "user-1", { pickupAddress: "New pickup" }),
    ).rejects.toBeInstanceOf(BookingStatusNotModifiableException);
  });

  it("rejects the update when booking state changes before persistence", async () => {
    databaseServiceMock.booking.findFirst.mockResolvedValueOnce({
      id: "booking-1",
      userId: "user-1",
      carId: "car-1",
      type: "DAY",
      status: BookingStatus.CONFIRMED,
      startDate: new Date(Date.now() + 24 * 60 * 60 * 1000),
      endDate: new Date(Date.now() + 36 * 60 * 60 * 1000),
      pickupLocation: "Old pickup",
      returnLocation: "Old return",
    });
    databaseServiceMock.$queryRaw.mockResolvedValueOnce([]);

    await expect(
      service.updateBooking("booking-1", "user-1", { pickupAddress: "New pickup" }),
    ).rejects.toBeInstanceOf(BookingStatusNotModifiableException);
    expect(databaseServiceMock.booking.findUniqueOrThrow).not.toHaveBeenCalled();
  });

  it("rejects the update when the database cutoff expires inside the guarded write", async () => {
    const startDate = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const modificationCutoffAt = new Date(startDate.getTime() - 12 * 60 * 60 * 1000);
    databaseServiceMock.booking.findFirst.mockResolvedValueOnce({
      id: "booking-1",
      userId: "user-1",
      carId: "car-1",
      type: "DAY",
      status: BookingStatus.CONFIRMED,
      startDate,
      endDate: new Date(startDate.getTime() + 12 * 60 * 60 * 1000),
      pickupLocation: "Old pickup",
      returnLocation: "Old return",
    });
    databaseServiceMock.$queryRaw
      .mockResolvedValueOnce([{ id: "booking-1" }])
      .mockResolvedValueOnce([{ policyNow: new Date(modificationCutoffAt.getTime() - 1) }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ policyNow: modificationCutoffAt }]);

    await expect(
      service.updateBooking("booking-1", "user-1", { pickupAddress: "New pickup" }),
    ).rejects.toBeInstanceOf(BookingOutsideModificationWindowException);
    const updateQuery = databaseServiceMock.$queryRaw.mock.calls[2]?.[0];
    expect(getQueryText(updateQuery)).toContain("clock_timestamp() <");
  });

  it("throws validation error for pickupTime on unsupported booking type", async () => {
    databaseServiceMock.booking.findFirst.mockResolvedValueOnce({
      id: "booking-1",
      userId: "user-1",
      carId: "car-1",
      type: "NIGHT",
      status: BookingStatus.CONFIRMED,
      startDate: new Date(Date.now() + 24 * 60 * 60 * 1000),
      endDate: new Date(Date.now() + 36 * 60 * 60 * 1000),
      pickupLocation: "Old pickup",
      returnLocation: "Old return",
    });

    await expect(
      service.updateBooking("booking-1", "user-1", { pickupTime: "10 AM" }),
    ).rejects.toBeInstanceOf(BookingValidationException);
  });

  it("throws booking update failed for unexpected errors", async () => {
    databaseServiceMock.booking.findFirst.mockRejectedValueOnce(new Error("DB unavailable"));

    await expect(
      service.updateBooking("booking-1", "user-1", { pickupAddress: "New pickup" }),
    ).rejects.toBeInstanceOf(BookingUpdateFailedException);
  });

  it("maps a database overlap constraint to car not available", async () => {
    const startDate = new Date(Date.now() + 48 * 60 * 60 * 1000);
    databaseServiceMock.booking.findFirst.mockResolvedValueOnce({
      id: "booking-1",
      userId: "user-1",
      carId: "car-1",
      type: "DAY",
      status: BookingStatus.CONFIRMED,
      startDate,
      endDate: new Date(startDate.getTime() + 12 * 60 * 60 * 1000),
      pickupLocation: "Old pickup",
      returnLocation: "Old return",
    });
    bookingReservationServiceMock.isOverlapConstraintViolation.mockReturnValueOnce(true);
    databaseServiceMock.$transaction.mockRejectedValueOnce(new Error("23P01"));

    await expect(
      service.updateBooking("booking-1", "user-1", { pickupTime: "10:30 AM" }),
    ).rejects.toBeInstanceOf(CarNotAvailableException);
  });

  it("fails the update transaction when durable notification creation fails", async () => {
    databaseServiceMock.booking.findFirst.mockResolvedValueOnce({
      id: "booking-1",
      userId: "user-1",
      carId: "car-1",
      type: "DAY",
      status: BookingStatus.CONFIRMED,
      startDate: new Date(Date.now() + 24 * 60 * 60 * 1000),
      endDate: new Date(Date.now() + 36 * 60 * 60 * 1000),
      pickupLocation: "Old pickup",
      returnLocation: "Old return",
    });
    databaseServiceMock.booking.findUniqueOrThrow.mockResolvedValueOnce({ id: "booking-1" });
    notificationOutboxServiceMock.create.mockRejectedValueOnce(new Error("Outbox unavailable"));

    await expect(
      service.updateBooking("booking-1", "user-1", { pickupAddress: "New pickup" }),
    ).rejects.toBeInstanceOf(BookingUpdateFailedException);
  });

  it("returns current booking when no changes detected", async () => {
    const policyNow = new Date("2026-08-01T23:59:59.999Z");
    const baseBooking = {
      id: "booking-1",
      userId: "user-1",
      carId: "car-1",
      type: "DAY",
      status: BookingStatus.CONFIRMED,
      startDate: new Date(Date.now() + 24 * 60 * 60 * 1000),
      endDate: new Date(Date.now() + 36 * 60 * 60 * 1000),
      pickupLocation: "Old pickup",
      returnLocation: "Old return",
    };
    databaseServiceMock.booking.findFirst.mockResolvedValueOnce(baseBooking);
    databaseServiceMock.booking.findUnique.mockResolvedValueOnce({
      id: "booking-1",
      paymentStatus: PaymentStatus.PAID,
    });
    databaseServiceMock.$queryRaw.mockResolvedValueOnce([{ policyNow }]);

    const result = await service.updateBooking("booking-1", "user-1", {
      pickupAddress: "Old pickup",
    });

    expect(
      databaseServiceMock.$queryRaw.mock.calls.some(([query]) =>
        getQueryText(query).includes('UPDATE "Booking"'),
      ),
    ).toBe(false);
    expect(bookingModificationPolicyServiceMock.getEligibility).toHaveBeenCalledWith(
      expect.objectContaining({ id: "booking-1" }),
      true,
      policyNow,
    );
    expect(result).toEqual({
      id: "booking-1",
      paymentStatus: PaymentStatus.PAID,
      canEdit: true,
      canCancel: true,
      modificationCutoffAt: "2026-08-02T00:00:00.000Z",
      policyHoursBeforeStart: 12,
    });
  });

  it("includes selected add-ons in the update response projection", async () => {
    databaseServiceMock.booking.findFirst.mockResolvedValueOnce({
      id: "booking-1",
      userId: "user-1",
      carId: "car-1",
      type: "DAY",
      status: BookingStatus.CONFIRMED,
      startDate: new Date(Date.now() + 24 * 60 * 60 * 1000),
      endDate: new Date(Date.now() + 36 * 60 * 60 * 1000),
      pickupLocation: "Old pickup",
      returnLocation: "Old return",
    });
    databaseServiceMock.booking.findUniqueOrThrow.mockResolvedValueOnce({
      id: "booking-1",
      addons: selectedAddons,
    });

    const result = await service.updateBooking("booking-1", "user-1", {
      pickupAddress: "New pickup",
    });

    expect(databaseServiceMock.booking.findUniqueOrThrow).toHaveBeenCalledWith({
      where: { id: "booking-1" },
      include: expect.objectContaining({ addons: bookingAddonProjection }),
    });
    expect(result).toEqual(
      expect.objectContaining({
        id: "booking-1",
        addons: selectedAddons,
        canEdit: true,
        canCancel: true,
      }),
    );
  });

  describe("assignChauffeur", () => {
    const bookingWindow = {
      paymentStatus: PaymentStatus.PAID,
      startDate: new Date("2026-09-20T08:00:00.000Z"),
      endDate: new Date("2026-09-20T20:00:00.000Z"),
    };
    const assignablePaymentStatuses = {
      in: [PaymentStatus.PAID, PaymentStatus.PARTIALLY_REFUNDED, PaymentStatus.REFUND_FAILED],
    };

    it("assigns approved chauffeur belonging to fleet owner", async () => {
      const tx = {
        booking: {
          findFirst: vi.fn().mockResolvedValue({
            id: "booking-1",
            chauffeurId: null,
            flightId: "flight-1",
            status: BookingStatus.CONFIRMED,
            ...bookingWindow,
          }),
          updateMany: vi.fn().mockResolvedValue({ count: 1 }),
          findUniqueOrThrow: vi.fn().mockResolvedValue({
            id: "booking-1",
            chauffeurId: "chauffeur-1",
            status: BookingStatus.CONFIRMED,
            addons: selectedAddons,
          }),
        },
        user: {
          findFirst: vi.fn().mockResolvedValue({
            id: "chauffeur-1",
            chauffeurApprovalStatus: ChauffeurApprovalStatus.APPROVED,
          }),
          findUnique: vi.fn(),
        },
        $executeRaw: vi.fn().mockResolvedValue(1),
      };
      databaseServiceMock.$transaction.mockImplementationOnce(
        (callback: (trx: typeof tx) => Promise<unknown>) => callback(tx),
      );

      const result = await service.assignChauffeur("booking-1", "owner-1", "chauffeur-1");

      expect(result).toEqual({
        id: "booking-1",
        chauffeurId: "chauffeur-1",
        status: BookingStatus.CONFIRMED,
        addons: selectedAddons,
      });
      expect(tx.booking.findFirst).toHaveBeenCalledWith({
        where: {
          id: "booking-1",
          deletedAt: null,
          car: { ownerId: "owner-1" },
        },
        select: {
          id: true,
          carId: true,
          type: true,
          chauffeurId: true,
          flightId: true,
          status: true,
          paymentStatus: true,
          startDate: true,
          endDate: true,
          airportScheduleConflictAt: true,
          flight: {
            select: {
              actualArrival: true,
              estimatedArrival: true,
              scheduledArrival: true,
            },
          },
          legs: {
            select: { id: true, legStartTime: true, legEndTime: true },
            orderBy: { legStartTime: "asc" },
          },
        },
      });
      expect(tx.user.findFirst).toHaveBeenCalledWith({
        where: {
          id: "chauffeur-1",
          OR: [{ fleetOwnerId: "owner-1" }, { id: "owner-1", isOwnerDriver: true }],
          chauffeurDisabledAt: null,
          bookingsAsChauffeur: {
            none: {
              id: { not: "booking-1" },
              deletedAt: null,
              status: { in: [...BLOCKING_BOOKING_STATUSES] },
              startDate: { lt: new Date("2026-09-20T22:00:00.000Z") },
              endDate: { gt: new Date("2026-09-20T06:00:00.000Z") },
            },
          },
        },
        select: {
          id: true,
          chauffeurApprovalStatus: true,
        },
      });
      expect(tx.booking.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            id: "booking-1",
            deletedAt: null,
            status: BookingStatus.CONFIRMED,
            paymentStatus: assignablePaymentStatuses,
            chauffeurId: null,
            car: { ownerId: "owner-1" },
          },
          data: { chauffeurId: "chauffeur-1" },
        }),
      );
      expect(tx.booking.findUniqueOrThrow).toHaveBeenCalledWith({
        where: { id: "booking-1" },
        include: expect.objectContaining({ addons: bookingAddonProjection }),
      });
      expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
      expect(notificationOutboxServiceMock.create).toHaveBeenCalledWith(
        chauffeurAssignedHandlerMock,
        { booking: result, chauffeurId: "chauffeur-1", previousChauffeur: null },
        tx,
      );
    });

    it("allows an approved owner-driver to assign themselves", async () => {
      const tx = {
        booking: {
          findFirst: vi.fn().mockResolvedValue({
            id: "booking-1",
            chauffeurId: null,
            flightId: null,
            status: BookingStatus.CONFIRMED,
            ...bookingWindow,
          }),
          updateMany: vi.fn().mockResolvedValue({ count: 1 }),
          findUniqueOrThrow: vi.fn().mockResolvedValue({
            id: "booking-1",
            chauffeurId: "owner-1",
          }),
        },
        user: {
          findFirst: vi.fn().mockResolvedValue({
            id: "owner-1",
            chauffeurApprovalStatus: ChauffeurApprovalStatus.APPROVED,
          }),
          findUnique: vi.fn(),
        },
      };
      databaseServiceMock.$transaction.mockImplementationOnce(
        (callback: (trx: typeof tx) => Promise<unknown>) => callback(tx),
      );

      await expect(service.assignChauffeur("booking-1", "owner-1", "owner-1")).resolves.toEqual({
        id: "booking-1",
        chauffeurId: "owner-1",
      });
      expect(tx.user.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            id: "owner-1",
            OR: [{ fleetOwnerId: "owner-1" }, { id: "owner-1", isOwnerDriver: true }],
            chauffeurDisabledAt: null,
          }),
        }),
      );
    });

    it("notifies the previous chauffeur when the assignment changes", async () => {
      const previousChauffeur = {
        id: "chauffeur-old",
        name: "Old Driver",
        email: "old@example.com",
        phoneNumber: "+2348011111111",
      };
      const tx = {
        booking: {
          findFirst: vi.fn().mockResolvedValue({
            id: "booking-1",
            chauffeurId: "chauffeur-old",
            flightId: null,
            status: BookingStatus.CONFIRMED,
            ...bookingWindow,
          }),
          updateMany: vi.fn().mockResolvedValue({ count: 1 }),
          findUniqueOrThrow: vi.fn().mockResolvedValue({
            id: "booking-1",
            chauffeurId: "chauffeur-1",
          }),
        },
        user: {
          findFirst: vi.fn().mockResolvedValue({
            id: "chauffeur-1",
            chauffeurApprovalStatus: ChauffeurApprovalStatus.APPROVED,
          }),
          findUnique: vi.fn().mockResolvedValue(previousChauffeur),
        },
      };
      databaseServiceMock.$transaction.mockImplementationOnce(
        (callback: (trx: typeof tx) => Promise<unknown>) => callback(tx),
      );

      const result = await service.assignChauffeur("booking-1", "owner-1", "chauffeur-1");

      expect(tx.user.findUnique).toHaveBeenCalledWith({
        where: { id: "chauffeur-old" },
        select: { id: true, name: true, email: true, phoneNumber: true },
      });
      expect(notificationOutboxServiceMock.create).toHaveBeenCalledWith(
        chauffeurAssignedHandlerMock,
        { booking: result, chauffeurId: "chauffeur-1", previousChauffeur },
        tx,
      );
    });

    it("redacts customer phone and email from a fleet-owner assignment response", async () => {
      const tx = {
        booking: {
          findFirst: vi.fn().mockResolvedValue({
            id: "booking-1",
            chauffeurId: "chauffeur-1",
            flightId: null,
            status: BookingStatus.CONFIRMED,
            ...bookingWindow,
          }),
          updateMany: vi.fn().mockResolvedValue({ count: 1 }),
          findUniqueOrThrow: vi.fn().mockResolvedValue({
            id: "booking-1",
            chauffeurId: "chauffeur-1",
            user: { name: "Ada", email: "ada@example.com", phoneNumber: "+2348012345678" },
            guestUser: {
              name: "Guest",
              guestEmail: "guest@example.com",
              guestPhone: "08012345678",
            },
          }),
        },
        user: {
          findFirst: vi.fn().mockResolvedValue({
            id: "chauffeur-1",
            chauffeurApprovalStatus: ChauffeurApprovalStatus.APPROVED,
          }),
          findUnique: vi.fn(),
        },
      };
      databaseServiceMock.$transaction.mockImplementationOnce(
        (callback: (trx: typeof tx) => Promise<unknown>) => callback(tx),
      );

      await expect(service.assignChauffeur("booking-1", "owner-1", "chauffeur-1")).resolves.toEqual(
        {
          id: "booking-1",
          chauffeurId: "chauffeur-1",
          user: { name: "Ada" },
          guestUser: { name: "Guest" },
        },
      );
    });

    it("returns booking details for idempotent chauffeur assignment", async () => {
      const tx = {
        booking: {
          findFirst: vi.fn().mockResolvedValue({
            id: "booking-1",
            chauffeurId: "chauffeur-1",
            flightId: null,
            status: BookingStatus.CONFIRMED,
            paymentStatus: PaymentStatus.PAID,
            startDate: new Date("2026-09-20T08:00:00.000Z"),
            endDate: new Date("2026-09-20T20:00:00.000Z"),
          }),
          updateMany: vi.fn().mockResolvedValue({ count: 1 }),
          findUniqueOrThrow: vi.fn().mockResolvedValue({
            id: "booking-1",
            chauffeurId: "chauffeur-1",
          }),
        },
        user: {
          findFirst: vi.fn().mockResolvedValue({
            id: "chauffeur-1",
            chauffeurApprovalStatus: ChauffeurApprovalStatus.APPROVED,
          }),
          findUnique: vi.fn(),
        },
      };
      databaseServiceMock.$transaction.mockImplementationOnce(
        (callback: (trx: typeof tx) => Promise<unknown>) => callback(tx),
      );

      const result = await service.assignChauffeur("booking-1", "owner-1", "chauffeur-1");

      expect(result).toEqual({ id: "booking-1", chauffeurId: "chauffeur-1" });
      expect(tx.booking.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            id: "booking-1",
            deletedAt: null,
            status: BookingStatus.CONFIRMED,
            paymentStatus: assignablePaymentStatuses,
            chauffeurId: "chauffeur-1",
            car: { ownerId: "owner-1" },
          },
          data: { chauffeurId: "chauffeur-1" },
        }),
      );
      expect(tx.booking.findUniqueOrThrow).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: "booking-1" },
        }),
      );
      expect(notificationOutboxServiceMock.create).not.toHaveBeenCalled();
    });

    it("throws when guarded write fails due to concurrent booking change", async () => {
      const tx = {
        booking: {
          findFirst: vi.fn().mockResolvedValue({
            id: "booking-1",
            chauffeurId: null,
            flightId: null,
            status: BookingStatus.CONFIRMED,
            paymentStatus: PaymentStatus.PAID,
            startDate: new Date("2026-09-20T08:00:00.000Z"),
            endDate: new Date("2026-09-20T20:00:00.000Z"),
          }),
          updateMany: vi.fn().mockResolvedValue({ count: 0 }),
          findUniqueOrThrow: vi.fn(),
        },
        user: {
          findFirst: vi.fn().mockResolvedValue({
            id: "chauffeur-1",
            chauffeurApprovalStatus: ChauffeurApprovalStatus.APPROVED,
          }),
          findUnique: vi.fn(),
        },
      };
      databaseServiceMock.$transaction.mockImplementationOnce(
        (callback: (trx: typeof tx) => Promise<unknown>) => callback(tx),
      );

      await expect(
        service.assignChauffeur("booking-1", "owner-1", "chauffeur-1"),
      ).rejects.toBeInstanceOf(BookingUpdateNotAllowedException);
      expect(tx.booking.findUniqueOrThrow).not.toHaveBeenCalled();
    });

    it("throws when booking is not owned by fleet owner", async () => {
      const tx = {
        booking: {
          findFirst: vi.fn().mockResolvedValue(null),
          updateMany: vi.fn(),
          findUniqueOrThrow: vi.fn(),
        },
        user: { findFirst: vi.fn() },
      };
      databaseServiceMock.$transaction.mockImplementationOnce(
        (callback: (trx: typeof tx) => Promise<unknown>) => callback(tx),
      );

      await expect(
        service.assignChauffeur("booking-1", "owner-1", "chauffeur-1"),
      ).rejects.toBeInstanceOf(BookingNotFoundException);
    });

    it.each([PaymentStatus.UNPAID, PaymentStatus.REFUNDED, PaymentStatus.REFUND_PROCESSING])(
      "blocks chauffeur assignment when payment status is %s",
      async (paymentStatus) => {
        const tx = {
          booking: {
            findFirst: vi.fn().mockResolvedValue({
              id: "booking-1",
              chauffeurId: null,
              flightId: null,
              status: BookingStatus.CONFIRMED,
              ...bookingWindow,
              paymentStatus,
            }),
            updateMany: vi.fn(),
            findUniqueOrThrow: vi.fn(),
          },
          user: { findFirst: vi.fn(), findUnique: vi.fn() },
        };
        databaseServiceMock.$transaction.mockImplementationOnce(
          (callback: (trx: typeof tx) => Promise<unknown>) => callback(tx),
        );

        await expect(
          service.assignChauffeur("booking-1", "owner-1", "chauffeur-1"),
        ).rejects.toThrow(
          "This booking cannot be assigned a chauffeur in its current payment state",
        );
        expect(tx.user.findFirst).not.toHaveBeenCalled();
        expect(tx.booking.updateMany).not.toHaveBeenCalled();
      },
    );

    it.each([PaymentStatus.PAID, PaymentStatus.PARTIALLY_REFUNDED, PaymentStatus.REFUND_FAILED])(
      "assigns a chauffeur when payment status is %s",
      async (paymentStatus) => {
        const tx = {
          booking: {
            findFirst: vi.fn().mockResolvedValue({
              id: "booking-1",
              chauffeurId: null,
              flightId: null,
              status: BookingStatus.CONFIRMED,
              ...bookingWindow,
              paymentStatus,
            }),
            updateMany: vi.fn().mockResolvedValue({ count: 1 }),
            findUniqueOrThrow: vi.fn().mockResolvedValue({
              id: "booking-1",
              chauffeurId: "chauffeur-1",
            }),
          },
          user: {
            findFirst: vi.fn().mockResolvedValue({
              id: "chauffeur-1",
              chauffeurApprovalStatus: ChauffeurApprovalStatus.APPROVED,
            }),
            findUnique: vi.fn(),
          },
        };
        databaseServiceMock.$transaction.mockImplementationOnce(
          (callback: (trx: typeof tx) => Promise<unknown>) => callback(tx),
        );

        await expect(
          service.assignChauffeur("booking-1", "owner-1", "chauffeur-1"),
        ).resolves.toEqual({
          id: "booking-1",
          chauffeurId: "chauffeur-1",
        });
        expect(tx.booking.updateMany).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({
              status: BookingStatus.CONFIRMED,
              paymentStatus: assignablePaymentStatuses,
            }),
          }),
        );
      },
    );

    it("throws when booking is not in confirmed status", async () => {
      const tx = {
        booking: {
          findFirst: vi.fn().mockResolvedValue({
            id: "booking-1",
            chauffeurId: null,
            status: BookingStatus.ACTIVE,
          }),
          updateMany: vi.fn(),
          findUniqueOrThrow: vi.fn(),
        },
        user: { findFirst: vi.fn() },
      };
      databaseServiceMock.$transaction.mockImplementationOnce(
        (callback: (trx: typeof tx) => Promise<unknown>) => callback(tx),
      );

      await expect(
        service.assignChauffeur("booking-1", "owner-1", "chauffeur-1"),
      ).rejects.toBeInstanceOf(BookingUpdateNotAllowedException);
      expect(tx.user.findFirst).not.toHaveBeenCalled();
      expect(tx.booking.updateMany).not.toHaveBeenCalled();
    });

    it("throws when chauffeur is not found for fleet owner", async () => {
      const tx = {
        booking: {
          findFirst: vi.fn().mockResolvedValue({
            id: "booking-1",
            chauffeurId: null,
            flightId: null,
            status: BookingStatus.CONFIRMED,
            paymentStatus: PaymentStatus.PAID,
            startDate: new Date("2026-09-20T08:00:00.000Z"),
            endDate: new Date("2026-09-20T20:00:00.000Z"),
          }),
          updateMany: vi.fn(),
          findUniqueOrThrow: vi.fn(),
        },
        user: { findFirst: vi.fn().mockResolvedValue(null), findUnique: vi.fn() },
      };
      databaseServiceMock.$transaction.mockImplementationOnce(
        (callback: (trx: typeof tx) => Promise<unknown>) => callback(tx),
      );

      await expect(
        service.assignChauffeur("booking-1", "owner-1", "chauffeur-2"),
      ).rejects.toBeInstanceOf(BookingChauffeurNotFoundException);
      expect(tx.booking.updateMany).not.toHaveBeenCalled();
    });

    it("throws when chauffeur is not approved", async () => {
      const tx = {
        booking: {
          findFirst: vi.fn().mockResolvedValue({
            id: "booking-1",
            chauffeurId: null,
            flightId: null,
            status: BookingStatus.CONFIRMED,
            paymentStatus: PaymentStatus.PAID,
            startDate: new Date("2026-09-20T08:00:00.000Z"),
            endDate: new Date("2026-09-20T20:00:00.000Z"),
          }),
          updateMany: vi.fn(),
          findUniqueOrThrow: vi.fn(),
        },
        user: {
          findFirst: vi.fn().mockResolvedValue({
            id: "chauffeur-2",
            chauffeurApprovalStatus: ChauffeurApprovalStatus.PENDING,
          }),
          findUnique: vi.fn(),
        },
      };
      databaseServiceMock.$transaction.mockImplementationOnce(
        (callback: (trx: typeof tx) => Promise<unknown>) => callback(tx),
      );

      await expect(
        service.assignChauffeur("booking-1", "owner-1", "chauffeur-2"),
      ).rejects.toBeInstanceOf(BookingUpdateNotAllowedException);
      expect(tx.booking.updateMany).not.toHaveBeenCalled();
    });

    it("maps a concurrent chauffeur exclusion violation during assignment", async () => {
      bookingReservationServiceMock.isChauffeurOverlapConstraintViolation.mockReturnValueOnce(true);
      databaseServiceMock.$transaction.mockRejectedValueOnce(new Error("23P01 chauffeur"));

      await expect(service.assignChauffeur("booking-1", "owner-1", "chauffeur-1")).rejects.toThrow(
        "The selected chauffeur is not available for this booking",
      );
      expect(bookingReservationServiceMock.isOverlapConstraintViolation).not.toHaveBeenCalled();
    });
  });

  describe("AIRPORT_PICKUP location updates", () => {
    it("rejects out-of-Lagos dropOffAddress update before starting a DB transaction", async () => {
      databaseServiceMock.booking.findFirst.mockResolvedValueOnce({
        id: "booking-1",
        userId: "user-1",
        carId: "car-1",
        type: "AIRPORT_PICKUP",
        status: BookingStatus.CONFIRMED,
        startDate: new Date(Date.now() + 24 * 60 * 60 * 1000),
        endDate: new Date(Date.now() + 26 * 60 * 60 * 1000),
        pickupLocation: "Murtala Muhammed Airport",
        returnLocation: "Victoria Island, Lagos",
      });
      const outOfBoundsResult = {
        durationMinutes: 240,
        distanceMeters: 130000,
        isEstimate: false,
        routeFound: true,
        destinationCoords: { latitude: 7.3775, longitude: 3.947 },
      };
      mapsServiceMock.calculateAirportTripDuration.mockResolvedValueOnce(outOfBoundsResult);
      bookingValidationServiceMock.validateAirportDropOff.mockImplementationOnce(() => {
        throw new BookingValidationException([
          { field: "dropOffAddress", message: "Airport pickup drop-off must be within Lagos" },
        ]);
      });

      await expect(
        service.updateBooking("booking-1", "user-1", {
          dropOffAddress: "Ibadan, Oyo",
        }),
      ).rejects.toThrow(BookingValidationException);

      expect(mapsServiceMock.calculateAirportTripDuration).toHaveBeenCalledWith("Ibadan, Oyo");
      expect(bookingValidationServiceMock.validateAirportDropOff).toHaveBeenCalledWith(
        outOfBoundsResult,
      );
      expect(databaseServiceMock.$transaction).not.toHaveBeenCalled();
    });

    it("rejects sameLocation=true on AIRPORT_PICKUP before calling Maps or transaction", async () => {
      databaseServiceMock.booking.findFirst.mockResolvedValueOnce({
        id: "booking-1",
        userId: "user-1",
        carId: "car-1",
        type: "AIRPORT_PICKUP",
        status: BookingStatus.CONFIRMED,
        startDate: new Date(Date.now() + 24 * 60 * 60 * 1000),
        endDate: new Date(Date.now() + 26 * 60 * 60 * 1000),
        pickupLocation: "Murtala Muhammed Airport",
        returnLocation: "Victoria Island, Lagos",
      });

      await expect(
        service.updateBooking("booking-1", "user-1", {
          sameLocation: true,
        }),
      ).rejects.toThrow(BookingValidationException);

      expect(mapsServiceMock.calculateAirportTripDuration).not.toHaveBeenCalled();
      expect(databaseServiceMock.$transaction).not.toHaveBeenCalled();
    });

    it("rejects pickupAddress change on AIRPORT_PICKUP before calling Maps or transaction", async () => {
      databaseServiceMock.booking.findFirst.mockResolvedValueOnce({
        id: "booking-1",
        userId: "user-1",
        carId: "car-1",
        type: "AIRPORT_PICKUP",
        status: BookingStatus.CONFIRMED,
        startDate: new Date(Date.now() + 24 * 60 * 60 * 1000),
        endDate: new Date(Date.now() + 26 * 60 * 60 * 1000),
        pickupLocation: "Murtala Muhammed Airport",
        returnLocation: "Victoria Island, Lagos",
      });

      await expect(
        service.updateBooking("booking-1", "user-1", {
          pickupAddress: "Lekki Phase 1, Lagos",
        }),
      ).rejects.toThrow(BookingValidationException);

      expect(mapsServiceMock.calculateAirportTripDuration).not.toHaveBeenCalled();
      expect(databaseServiceMock.$transaction).not.toHaveBeenCalled();
    });

    it("allows in-Lagos dropOffAddress update on AIRPORT_PICKUP, checks availability, and updates legEndTime", async () => {
      const startDate = new Date("2026-08-03T10:00:00.000Z");
      const endDate = new Date("2026-08-03T12:00:00.000Z");
      const policyNow = new Date("2026-08-01T23:59:58.000Z");
      const responseNow = new Date("2026-08-01T23:59:59.000Z");
      databaseServiceMock.booking.findFirst.mockResolvedValueOnce({
        id: "booking-1",
        userId: "user-1",
        carId: "car-1",
        type: "AIRPORT_PICKUP",
        status: BookingStatus.CONFIRMED,
        startDate,
        endDate,
        pickupLocation: "Murtala Muhammed Airport",
        returnLocation: "Victoria Island, Lagos",
      });
      const inLagosResult = {
        durationMinutes: 45,
        distanceMeters: 22000,
        isEstimate: false,
        routeFound: true,
        destinationCoords: { latitude: 6.4474, longitude: 3.4723 },
      };
      mapsServiceMock.calculateAirportTripDuration.mockResolvedValueOnce(inLagosResult);
      databaseServiceMock.booking.findUniqueOrThrow.mockResolvedValueOnce({ id: "booking-1" });
      databaseServiceMock.$queryRaw
        .mockResolvedValueOnce([{ id: "booking-1" }])
        .mockResolvedValueOnce([{ policyNow }])
        .mockResolvedValueOnce([{ id: "booking-1" }])
        .mockResolvedValueOnce([{ policyNow: responseNow }]);

      await service.updateBooking("booking-1", "user-1", {
        dropOffAddress: "Lekki Phase 1, Lagos",
      });

      const expectedEndDate = new Date(startDate.getTime() + Math.ceil(45 * 1.2) * 60 * 1000);
      expect(mapsServiceMock.calculateAirportTripDuration).toHaveBeenCalledWith(
        "Lekki Phase 1, Lagos",
      );
      expect(bookingValidationServiceMock.validateAirportDropOff).toHaveBeenCalledWith(
        inLagosResult,
      );
      expect(bookingValidationServiceMock.checkCarAvailability).toHaveBeenCalledWith(
        {
          carId: "car-1",
          startDate,
          endDate: expectedEndDate,
          excludeBookingId: "booking-1",
        },
        expect.anything(),
      );
      expect(databaseServiceMock.$executeRaw).toHaveBeenCalledTimes(1);
      expect(databaseServiceMock.$transaction).toHaveBeenCalledTimes(1);
    });

    it("does not validate airport Lagos bounds when updating dropOffAddress on a DAY booking", async () => {
      const policyNow = new Date("2026-08-01T23:59:58.000Z");
      const responseNow = new Date("2026-08-01T23:59:59.000Z");
      databaseServiceMock.booking.findFirst.mockResolvedValueOnce({
        id: "booking-1",
        userId: "user-1",
        carId: "car-1",
        type: "DAY",
        status: BookingStatus.CONFIRMED,
        startDate: new Date(Date.now() + 24 * 60 * 60 * 1000),
        endDate: new Date(Date.now() + 36 * 60 * 60 * 1000),
        pickupLocation: "Victoria Island, Lagos",
        returnLocation: "Victoria Island, Lagos",
      });
      databaseServiceMock.booking.findUniqueOrThrow.mockResolvedValueOnce({ id: "booking-1" });
      databaseServiceMock.$queryRaw
        .mockResolvedValueOnce([{ id: "booking-1" }])
        .mockResolvedValueOnce([{ policyNow }])
        .mockResolvedValueOnce([{ id: "booking-1" }])
        .mockResolvedValueOnce([{ policyNow: responseNow }]);

      await service.updateBooking("booking-1", "user-1", {
        dropOffAddress: "Lekki Phase 1, Lagos",
      });

      expect(mapsServiceMock.calculateAirportTripDuration).not.toHaveBeenCalled();
      expect(bookingValidationServiceMock.validateAirportDropOff).not.toHaveBeenCalled();
    });
  });
});
