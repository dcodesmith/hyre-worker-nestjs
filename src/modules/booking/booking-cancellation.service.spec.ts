import { Test, type TestingModule } from "@nestjs/testing";
import { BookingStatus, DomainOutboxEventType, PaymentStatus, Status } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockPinoLoggerToken } from "@/testing/nest-pino-logger.mock";
import { DatabaseService } from "../database/database.service";
import { BookingCancellationHandler } from "../notification/handlers/booking-cancellation.handler";
import { NotificationOutboxService } from "../notification/notification-outbox.service";
import {
  BookingCancellationFailedException,
  BookingNotFoundException,
  BookingOutsideModificationWindowException,
  BookingStatusNotModifiableException,
  ExtensionPaymentPendingException,
} from "./booking.error";
import { BookingCancellationService } from "./booking-cancellation.service";
import { BookingEligibilityService } from "./booking-eligibility.service";
import { BookingModificationPolicyService } from "./booking-modification-policy.service";

function getQueryText(query: unknown): string {
  if (Array.isArray(query)) {
    return query.join("");
  }
  return String(
    query && typeof query === "object" && "strings" in query
      ? (query as { strings: string[] }).strings.join("")
      : query,
  );
}

describe("BookingCancellationService", () => {
  let service: BookingCancellationService;

  const txMock = {
    booking: {
      findUnique: vi.fn(),
      findUniqueOrThrow: vi.fn(),
      findFirst: vi.fn().mockResolvedValue(null),
    },
    car: {
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    extension: {
      findFirst: vi.fn(),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    domainOutboxEvent: {
      createMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    $queryRaw: vi.fn(),
  };

  const databaseServiceMock = {
    $transaction: vi.fn(),
  };
  const notificationOutboxServiceMock = {
    create: vi.fn(),
  };
  const bookingCancellationHandlerMock = {
    eventType: "BOOKING_LIFECYCLE" as const,
    buildEvents: vi.fn(),
  };
  const bookingEligibilityServiceMock = {
    reversePendingReferralRewards: vi.fn(),
  };
  const bookingModificationPolicyServiceMock = {
    assertCancellableStatus: vi.fn(),
    assertCanCancel: vi.fn(),
    assertWithinWindow: vi.fn(),
    getModificationCutoffAt: vi.fn(
      (startDate: Date) => new Date(startDate.getTime() - 12 * 60 * 60 * 1000),
    ),
    getEligibility: vi.fn().mockReturnValue({
      canEdit: false,
      canCancel: false,
      modificationCutoffAt: "2026-08-02T00:00:00.000Z",
      policyHoursBeforeStart: 12,
    }),
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    txMock.extension.findFirst.mockResolvedValue(null);
    txMock.extension.updateMany.mockResolvedValue({ count: 0 });
    txMock.domainOutboxEvent.createMany.mockResolvedValue({ count: 1 });
    txMock.booking.findFirst.mockResolvedValue(null);
    txMock.car.updateMany.mockResolvedValue({ count: 1 });
    bookingModificationPolicyServiceMock.assertCancellableStatus.mockImplementation(
      (booking: { status: BookingStatus; paymentStatus: PaymentStatus }) => {
        if (
          booking.status !== BookingStatus.CONFIRMED ||
          booking.paymentStatus !== PaymentStatus.PAID
        ) {
          throw new BookingStatusNotModifiableException(
            "cancel",
            "Only paid confirmed bookings can be cancelled",
          );
        }
      },
    );
    bookingModificationPolicyServiceMock.assertCanCancel.mockImplementation(
      (
        booking: { status: BookingStatus; paymentStatus: PaymentStatus; startDate: Date },
        now = new Date(),
      ) => {
        if (
          booking.status !== BookingStatus.CONFIRMED ||
          booking.paymentStatus !== PaymentStatus.PAID
        ) {
          throw new BookingStatusNotModifiableException(
            "cancel",
            "Only paid confirmed bookings can be cancelled",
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
      async (callback: (transaction: typeof txMock) => unknown) => callback(txMock),
    );
    txMock.$queryRaw.mockImplementation((query: unknown) => {
      const queryText = getQueryText(query);
      if (queryText.includes('UPDATE "Booking"')) {
        return [{ id: "booking-1" }];
      }
      return queryText.includes('SELECT clock_timestamp() AS "policyNow"')
        ? [{ policyNow: new Date() }]
        : [{ id: "booking-1" }];
    });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BookingCancellationService,
        { provide: DatabaseService, useValue: databaseServiceMock },
        { provide: NotificationOutboxService, useValue: notificationOutboxServiceMock },
        { provide: BookingCancellationHandler, useValue: bookingCancellationHandlerMock },
        { provide: BookingEligibilityService, useValue: bookingEligibilityServiceMock },
        {
          provide: BookingModificationPolicyService,
          useValue: bookingModificationPolicyServiceMock,
        },
      ],
    })
      .useMocker(mockPinoLoggerToken)
      .compile();

    service = module.get<BookingCancellationService>(BookingCancellationService);
  });

  it("cancels a paid booking and marks payment as refund processing", async () => {
    const policyNow = new Date("2026-08-01T23:59:58.000Z");
    const responseNow = new Date("2026-08-01T23:59:59.000Z");
    txMock.booking.findUnique.mockResolvedValueOnce({
      id: "booking-1",
      userId: "user-1",
      status: BookingStatus.CONFIRMED,
      paymentStatus: PaymentStatus.PAID,
      startDate: new Date(Date.now() + 24 * 60 * 60 * 1000),
      carId: "car-1",
    });
    txMock.booking.findUniqueOrThrow.mockResolvedValueOnce({
      id: "booking-1",
      status: BookingStatus.CANCELLED,
      completionTokenHash: "completion-hash",
      guestAccessTokenHash: "guest-hash",
      paymentStatusTokenHash: "payment-hash",
      car: {
        owner: {
          id: "owner-1",
          name: "Fleet Co",
          email: "owner@private.test",
          phoneNumber: "+2348099999999",
          chauffeurs: [{ id: "ch-1", name: "Driver", phoneNumber: "+2348011111111" }],
        },
      },
      user: { id: "user-1", name: "Ada", email: "ada@example.com", address: "Private St" },
      legs: [],
    });
    txMock.car.updateMany.mockResolvedValueOnce({ count: 1 });
    txMock.$queryRaw
      .mockResolvedValueOnce([{ id: "car-1" }])
      .mockResolvedValueOnce([{ id: "booking-1" }])
      .mockResolvedValueOnce([{ policyNow }])
      .mockResolvedValueOnce([{ id: "booking-1" }])
      .mockResolvedValueOnce([{ policyNow: responseNow }]);

    const result = await service.cancelBooking(
      "booking-1",
      "user-1",
      "User requested cancellation",
    );

    expect(result).toEqual(
      expect.objectContaining({
        id: "booking-1",
        status: BookingStatus.CANCELLED,
        car: { owner: { id: "owner-1", name: "Fleet Co" } },
        user: { id: "user-1", name: "Ada", email: "ada@example.com" },
      }),
    );
    expect(result).not.toHaveProperty("completionTokenHash");
    expect(result).not.toHaveProperty("guestAccessTokenHash");
    expect(result).not.toHaveProperty("paymentStatusTokenHash");
    expect((result.car as { owner?: Record<string, unknown> }).owner).not.toHaveProperty(
      "chauffeurs",
    );
    expect((result.car as { owner?: Record<string, unknown> }).owner).not.toHaveProperty("email");
    const updateQuery = txMock.$queryRaw.mock.calls[3]?.[0];
    expect(getQueryText(updateQuery)).toContain("clock_timestamp() <");
    expect(getQueryText(updateQuery)).toContain('"referralCreditsReserved" = 0');
    expect(getQueryText(updateQuery)).not.toContain("referralCreditsUsed");
    expect(txMock.$queryRaw.mock.calls[3]?.slice(1)).toEqual(
      expect.arrayContaining([
        BookingStatus.CANCELLED,
        PaymentStatus.REFUND_PROCESSING,
        "User requested cancellation",
        "booking-1",
        "user-1",
      ]),
    );
    expect(txMock.booking.findFirst).toHaveBeenCalledWith({
      where: {
        carId: "car-1",
        deletedAt: null,
        id: { not: "booking-1" },
        OR: [
          { status: { in: [BookingStatus.CONFIRMED, BookingStatus.ACTIVE] } },
          { status: BookingStatus.PENDING, paymentStatus: PaymentStatus.PAID },
        ],
      },
      select: { id: true },
    });
    expect(txMock.car.updateMany).toHaveBeenCalledWith({
      where: { id: "car-1", status: Status.BOOKED },
      data: { status: Status.AVAILABLE },
    });
    expect(bookingEligibilityServiceMock.reversePendingReferralRewards).toHaveBeenCalledWith(
      txMock,
      "booking-1",
      "BOOKING_CANCELLED",
    );
    expect(txMock.extension.updateMany).toHaveBeenCalledWith({
      where: {
        bookingLeg: { bookingId: "booking-1" },
        status: "ACTIVE",
        paymentStatus: PaymentStatus.PAID,
      },
      data: {
        status: "CANCELLED",
        paymentStatus: PaymentStatus.REFUND_PROCESSING,
      },
    });
    expect(txMock.domainOutboxEvent.createMany).toHaveBeenCalledWith({
      data: [
        {
          eventType: DomainOutboxEventType.REFUND_PROCESSING,
          aggregateId: "booking-1",
          dedupeKey: `${DomainOutboxEventType.REFUND_PROCESSING}:booking-1`,
        },
      ],
      skipDuplicates: true,
    });
    expect(notificationOutboxServiceMock.create).toHaveBeenCalledWith(
      bookingCancellationHandlerMock,
      { booking: expect.objectContaining({ id: "booking-1", status: BookingStatus.CANCELLED }) },
      txMock,
    );
    expect(bookingModificationPolicyServiceMock.assertCanCancel).toHaveBeenCalledOnce();
    expect(bookingModificationPolicyServiceMock.getEligibility).toHaveBeenCalledWith(
      expect.objectContaining({ id: "booking-1" }),
      true,
      responseNow,
    );
  });

  it("preserves car BOOKED status when cancelling one booking while another blocking booking remains", async () => {
    const policyNow = new Date("2026-08-01T23:59:58.000Z");
    const responseNow = new Date("2026-08-01T23:59:59.000Z");
    txMock.booking.findUnique.mockResolvedValueOnce({
      id: "booking-1",
      userId: "user-1",
      status: BookingStatus.CONFIRMED,
      paymentStatus: PaymentStatus.PAID,
      startDate: new Date(Date.now() + 24 * 60 * 60 * 1000),
      carId: "car-1",
    });
    txMock.booking.findUniqueOrThrow.mockResolvedValueOnce({
      id: "booking-1",
      status: BookingStatus.CANCELLED,
      car: { owner: { id: "owner-1", name: "Fleet Co", chauffeurs: [] } },
      user: { id: "user-1", name: "Ada", email: "ada@example.com" },
      legs: [],
    });
    txMock.booking.findFirst.mockResolvedValueOnce({ id: "booking-remaining" });
    txMock.$queryRaw
      .mockResolvedValueOnce([{ id: "car-1" }])
      .mockResolvedValueOnce([{ id: "booking-1" }])
      .mockResolvedValueOnce([{ policyNow }])
      .mockResolvedValueOnce([{ id: "booking-1" }])
      .mockResolvedValueOnce([{ policyNow: responseNow }]);

    await service.cancelBooking("booking-1", "user-1", "User requested cancellation");

    expect(txMock.car.updateMany).toHaveBeenCalledWith({
      where: { id: "car-1", status: Status.AVAILABLE },
      data: { status: Status.BOOKED },
    });
  });

  it("rejects cancellation while an extension payment is pending", async () => {
    txMock.booking.findUnique.mockResolvedValueOnce({
      id: "booking-1",
      userId: "user-1",
      status: BookingStatus.CONFIRMED,
      paymentStatus: PaymentStatus.PAID,
      startDate: new Date(Date.now() + 24 * 60 * 60 * 1000),
      carId: "car-1",
    });
    txMock.$queryRaw
      .mockResolvedValueOnce([{ id: "car-1" }])
      .mockResolvedValueOnce([{ id: "booking-1" }]);
    txMock.extension.findFirst.mockResolvedValueOnce({ bookingLegId: "leg-1" });

    await expect(
      service.cancelBooking("booking-1", "user-1", "User requested cancellation"),
    ).rejects.toBeInstanceOf(ExtensionPaymentPendingException);

    expect(txMock.booking.findUniqueOrThrow).not.toHaveBeenCalled();
  });

  it("uses the database clock when the application clock is past the cutoff", async () => {
    const startDate = new Date("2026-08-03T12:00:00.000Z");
    const databaseNow = new Date("2026-08-02T23:59:59.999Z");
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-03T00:00:00.001Z"));

    try {
      txMock.booking.findUnique.mockResolvedValueOnce({
        id: "booking-1",
        userId: "user-1",
        status: BookingStatus.CONFIRMED,
        paymentStatus: PaymentStatus.PAID,
        startDate,
        carId: "car-1",
      });
      txMock.$queryRaw
        .mockResolvedValueOnce([{ id: "car-1" }])
        .mockResolvedValueOnce([{ id: "booking-1" }])
        .mockResolvedValueOnce([{ policyNow: databaseNow }])
        .mockResolvedValueOnce([{ id: "booking-1" }])
        .mockResolvedValueOnce([{ policyNow: databaseNow }]);
      txMock.booking.findUniqueOrThrow.mockResolvedValueOnce({
        id: "booking-1",
        status: BookingStatus.CANCELLED,
        car: { owner: {} },
        user: {},
        legs: [],
      });
      txMock.car.updateMany.mockResolvedValueOnce({ count: 1 });

      await expect(
        service.cancelBooking("booking-1", "user-1", "User requested cancellation"),
      ).resolves.toEqual(expect.objectContaining({ status: BookingStatus.CANCELLED }));
      expect(bookingModificationPolicyServiceMock.assertCanCancel).toHaveBeenCalledWith(
        expect.objectContaining({ id: "booking-1" }),
        databaseNow,
      );
      expect(bookingModificationPolicyServiceMock.getEligibility).toHaveBeenCalledWith(
        expect.objectContaining({ id: "booking-1" }),
        true,
        databaseNow,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("throws BookingNotFoundException when booking is missing or not owned by user", async () => {
    txMock.booking.findUnique.mockResolvedValueOnce(null);

    await expect(
      service.cancelBooking("missing-booking", "user-1", "User requested cancellation"),
    ).rejects.toBeInstanceOf(BookingNotFoundException);
  });

  it("throws BookingNotFoundException when booking is soft-deleted", async () => {
    txMock.booking.findUnique.mockResolvedValueOnce({
      id: "booking-1",
      userId: "user-1",
      status: BookingStatus.CONFIRMED,
      paymentStatus: PaymentStatus.PAID,
      startDate: new Date(Date.now() + 24 * 60 * 60 * 1000),
      carId: "car-1",
      deletedAt: new Date("2026-03-01T00:00:00.000Z"),
    });

    await expect(
      service.cancelBooking("booking-1", "user-1", "User requested cancellation"),
    ).rejects.toBeInstanceOf(BookingNotFoundException);
  });

  it("throws BookingStatusNotModifiableException when booking status is not cancellable", async () => {
    txMock.booking.findUnique.mockResolvedValueOnce({
      id: "booking-1",
      userId: "user-1",
      status: BookingStatus.COMPLETED,
      paymentStatus: PaymentStatus.PAID,
      carId: "car-1",
    });

    await expect(
      service.cancelBooking("booking-1", "user-1", "User requested cancellation"),
    ).rejects.toBeInstanceOf(BookingStatusNotModifiableException);
  });

  it("rejects cancellation when booking state changes before persistence", async () => {
    txMock.booking.findUnique.mockResolvedValueOnce({
      id: "booking-1",
      userId: "user-1",
      status: BookingStatus.CONFIRMED,
      paymentStatus: PaymentStatus.PAID,
      startDate: new Date(Date.now() + 24 * 60 * 60 * 1000),
      carId: "car-1",
    });
    txMock.$queryRaw.mockResolvedValueOnce([{ id: "car-1" }]).mockResolvedValueOnce([]);

    await expect(
      service.cancelBooking("booking-1", "user-1", "User requested cancellation"),
    ).rejects.toBeInstanceOf(BookingStatusNotModifiableException);
    expect(txMock.booking.findUniqueOrThrow).not.toHaveBeenCalled();
  });

  it("rejects cancellation when the database cutoff expires inside the guarded write", async () => {
    const startDate = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const modificationCutoffAt = new Date(startDate.getTime() - 12 * 60 * 60 * 1000);
    txMock.booking.findUnique.mockResolvedValueOnce({
      id: "booking-1",
      userId: "user-1",
      status: BookingStatus.CONFIRMED,
      paymentStatus: PaymentStatus.PAID,
      startDate,
      carId: "car-1",
    });
    txMock.$queryRaw
      .mockResolvedValueOnce([{ id: "car-1" }])
      .mockResolvedValueOnce([{ id: "booking-1" }])
      .mockResolvedValueOnce([{ policyNow: new Date(modificationCutoffAt.getTime() - 1) }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ policyNow: modificationCutoffAt }]);

    await expect(
      service.cancelBooking("booking-1", "user-1", "User requested cancellation"),
    ).rejects.toBeInstanceOf(BookingOutsideModificationWindowException);
    const updateQuery = txMock.$queryRaw.mock.calls[3]?.[0];
    expect(getQueryText(updateQuery)).toContain("clock_timestamp() <");
  });

  it("throws BookingCancellationFailedException when transaction fails unexpectedly", async () => {
    databaseServiceMock.$transaction.mockRejectedValueOnce(new Error("Transaction failed"));

    await expect(
      service.cancelBooking("booking-1", "user-1", "User requested cancellation"),
    ).rejects.toBeInstanceOf(BookingCancellationFailedException);
  });
});
