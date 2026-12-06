import { BookingStatus, PaymentStatus, type Prisma, Status } from "@prisma/client";

export interface SyncCarBookingStatusOptions {
  /**
   * Optional booking ID excluded from blocking check (e.g. a booking just cancelled or completed).
   */
  excludeBookingId?: string;
  /**
   * Skip the blocking-booking query when the caller already created/confirmed a blocking booking
   * inside the same transaction under lockCarRow.
   */
  knownBlockingBooking?: boolean;
}

export interface SyncCarBookingStatusResult {
  targetStatus: Status;
  updated: boolean;
}

export interface CarStatusSyncTransactionClient {
  booking: {
    findFirst: (args: {
      where: Prisma.BookingWhereInput;
      select: { id: true };
    }) => Promise<{ id: string } | null>;
  };
  car: {
    updateMany: (args: {
      where: Prisma.CarWhereInput;
      data: { status: Status };
    }) => Promise<{ count: number }>;
  };
}

/**
 * Synchronize Car.status between AVAILABLE and BOOKED based on whether any non-deleted
 * blocking booking exists for the car.
 *
 * Callers must already hold `lockCarRow(tx, carId)` in the same transaction so concurrent
 * confirmations, cancellations, and completions serialize cleanly on the car row.
 * Administrative statuses (HOLD, IN_SERVICE) are never overwritten.
 */
export async function syncCarBookingStatus(
  tx: CarStatusSyncTransactionClient,
  carId: string,
  options?: SyncCarBookingStatusOptions,
): Promise<SyncCarBookingStatusResult> {
  let hasBlockingBooking = options?.knownBlockingBooking ?? false;

  if (!hasBlockingBooking) {
    const blockingBooking = await tx.booking.findFirst({
      where: {
        carId,
        deletedAt: null,
        ...(options?.excludeBookingId ? { id: { not: options.excludeBookingId } } : {}),
        OR: [
          { status: { in: [BookingStatus.CONFIRMED, BookingStatus.ACTIVE] } },
          { status: BookingStatus.PENDING, paymentStatus: PaymentStatus.PAID },
        ],
      },
      select: { id: true },
    });
    hasBlockingBooking = blockingBooking !== null;
  }

  const targetStatus = hasBlockingBooking ? Status.BOOKED : Status.AVAILABLE;
  const expectedCurrentStatus = targetStatus === Status.BOOKED ? Status.AVAILABLE : Status.BOOKED;

  const result = await tx.car.updateMany({
    where: {
      id: carId,
      status: expectedCurrentStatus,
    },
    data: { status: targetStatus },
  });

  return {
    targetStatus,
    updated: result.count > 0,
  };
}
