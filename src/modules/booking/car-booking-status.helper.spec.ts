import { BookingStatus, PaymentStatus, Status } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { syncCarBookingStatus } from "./car-booking-status.helper";

describe("syncCarBookingStatus", () => {
  const findFirstMock = vi.fn();
  const updateManyMock = vi.fn();

  const txMock = {
    booking: { findFirst: findFirstMock },
    car: { updateMany: updateManyMock },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    updateManyMock.mockResolvedValue({ count: 1 });
  });

  it("queries non-deleted CONFIRMED, ACTIVE, and PENDING+PAID bookings when knownBlockingBooking is false", async () => {
    findFirstMock.mockResolvedValueOnce({ id: "booking-remaining" });

    const result = await syncCarBookingStatus(txMock, "car-1", {
      excludeBookingId: "booking-cancelled",
    });

    expect(findFirstMock).toHaveBeenCalledWith({
      where: {
        carId: "car-1",
        deletedAt: null,
        id: { not: "booking-cancelled" },
        OR: [
          { status: { in: [BookingStatus.CONFIRMED, BookingStatus.ACTIVE] } },
          { status: BookingStatus.PENDING, paymentStatus: PaymentStatus.PAID },
        ],
      },
      select: { id: true },
    });
    expect(updateManyMock).toHaveBeenCalledWith({
      where: {
        id: "car-1",
        status: Status.AVAILABLE,
      },
      data: { status: Status.BOOKED },
    });
    expect(result).toEqual({ targetStatus: Status.BOOKED, updated: true });
  });

  it("transitions BOOKED -> AVAILABLE when no blocking booking remains", async () => {
    findFirstMock.mockResolvedValueOnce(null);

    const result = await syncCarBookingStatus(txMock, "car-1");

    expect(updateManyMock).toHaveBeenCalledWith({
      where: {
        id: "car-1",
        status: Status.BOOKED,
      },
      data: { status: Status.AVAILABLE },
    });
    expect(result).toEqual({ targetStatus: Status.AVAILABLE, updated: true });
  });

  it("returns updated: false when car is already in target state or in HOLD/IN_SERVICE", async () => {
    findFirstMock.mockResolvedValueOnce(null);
    updateManyMock.mockResolvedValueOnce({ count: 0 });

    const result = await syncCarBookingStatus(txMock, "car-hold");

    expect(result).toEqual({ targetStatus: Status.AVAILABLE, updated: false });
  });

  it("skips booking query when knownBlockingBooking is true", async () => {
    const result = await syncCarBookingStatus(txMock, "car-1", {
      knownBlockingBooking: true,
    });

    expect(findFirstMock).not.toHaveBeenCalled();
    expect(updateManyMock).toHaveBeenCalledWith({
      where: {
        id: "car-1",
        status: Status.AVAILABLE,
      },
      data: { status: Status.BOOKED },
    });
    expect(result).toEqual({ targetStatus: Status.BOOKED, updated: true });
  });
});
