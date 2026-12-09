import { getQueueToken } from "@nestjs/bullmq";
import { Test, type TestingModule } from "@nestjs/testing";
import { BookingStatus, FlightStatus, PaymentStatus } from "@prisma/client";
import { beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import { mockPinoLoggerToken } from "@/testing/nest-pino-logger.mock";
import { STATUS_UPDATES_QUEUE } from "../../config/constants";
import { DatabaseService } from "../database/database.service";
import { StatusChangeSchedulingService } from "./status-change-scheduling.service";

describe("StatusChangeSchedulingService", () => {
  let service: StatusChangeSchedulingService;
  let databaseService: {
    booking: {
      findMany: Mock<() => Promise<Array<{ id: string }>>>;
      findUnique?: Mock;
    };
  };
  let statusUpdateQueue: {
    add: Mock;
    getJob: Mock;
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        StatusChangeSchedulingService,
        {
          provide: DatabaseService,
          useValue: {
            booking: {
              findMany: vi.fn(),
            },
          },
        },
        {
          provide: getQueueToken(STATUS_UPDATES_QUEUE),
          useValue: {
            add: vi.fn(),
            getJob: vi.fn().mockResolvedValue(null),
          },
        },
      ],
    })
      .useMocker(mockPinoLoggerToken)
      .compile();

    service = module.get<StatusChangeSchedulingService>(StatusChangeSchedulingService);
    databaseService = module.get(DatabaseService);
    statusUpdateQueue = module.get(getQueueToken(STATUS_UPDATES_QUEUE));
  });

  it("schedules airport activation with deterministic jobId", async () => {
    const activationAt = new Date(Date.now() + 60_000);

    await service.scheduleAirportActivation("booking-1", activationAt);

    expect(statusUpdateQueue.add).toHaveBeenCalledWith(
      "activate-airport-booking",
      {
        type: "activate-airport-booking",
        bookingId: "booking-1",
        activationAt: activationAt.toISOString(),
      },
      expect.objectContaining({
        jobId: "activate-airport-booking-booking-1",
      }),
    );
  });

  it("reschedules airport activation when existing job is present", async () => {
    const remove = vi.fn().mockResolvedValue(undefined);
    vi.mocked(statusUpdateQueue.getJob).mockResolvedValueOnce({ remove });
    const activationAt = new Date(Date.now() + 60_000);

    await service.scheduleAirportActivation("booking-2", activationAt);

    expect(remove).toHaveBeenCalledOnce();
    expect(statusUpdateQueue.add).toHaveBeenCalledOnce();
  });

  it("schedules activations for all eligible bookings on a flight", async () => {
    databaseService.booking.findMany.mockResolvedValueOnce([
      { id: "booking-a" },
      { id: "booking-b" },
    ]);
    const activationAt = new Date(Date.now() + 60_000);

    await service.scheduleAirportActivationsForFlight("flight-1", activationAt);

    expect(databaseService.booking.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          flightId: "flight-1",
        }),
      }),
    );
    expect(statusUpdateQueue.add).toHaveBeenCalledTimes(2);
  });

  it("preserves activation work with a fallback jobId when the existing job is active/locked", async () => {
    const remove = vi.fn().mockRejectedValueOnce(new Error("Job is locked"));
    vi.mocked(statusUpdateQueue.getJob).mockResolvedValueOnce({
      id: "activate-airport-booking-booking-active",
      remove,
    });
    const activationAt = new Date(Date.now() + 3_600_000);

    await service.scheduleAirportActivation("booking-active", activationAt);

    expect(statusUpdateQueue.add).toHaveBeenCalledWith(
      "activate-airport-booking",
      {
        type: "activate-airport-booking",
        bookingId: "booking-active",
        activationAt: activationAt.toISOString(),
      },
      expect.objectContaining({
        jobId: `activate-airport-booking-booking-active-${activationAt.getTime()}`,
      }),
    );
  });

  it("removes conflicted activation jobs based on persisted DB state and preserves cleared conflicts", async () => {
    const remove = vi.fn().mockResolvedValue(undefined);
    const persistedTime = new Date(Date.now() + 120_000);
    databaseService.booking.findUnique = vi
      .fn()
      .mockResolvedValueOnce({
        status: BookingStatus.CONFIRMED,
        paymentStatus: PaymentStatus.PAID,
        deletedAt: null,
        airportScheduleConflictAt: new Date(),
        startDate: persistedTime,
        flight: { status: FlightStatus.SCHEDULED },
        legs: [{ legStartTime: persistedTime }],
      })
      .mockResolvedValueOnce({
        status: BookingStatus.CONFIRMED,
        paymentStatus: PaymentStatus.PAID,
        deletedAt: null,
        airportScheduleConflictAt: null,
        startDate: persistedTime,
        flight: { status: FlightStatus.SCHEDULED },
        legs: [{ legStartTime: persistedTime }],
      });
    statusUpdateQueue.getJob.mockResolvedValueOnce({ remove }).mockResolvedValueOnce(null);
    databaseService.booking.findMany.mockResolvedValueOnce([
      { id: "booking-still-conflict" },
      { id: "booking-cleared-conflict" },
    ]);
    const activationAt = new Date(Date.now() + 60_000);

    await service.scheduleAirportActivationsForFlight("flight-1", activationAt, [
      "booking-still-conflict",
      "booking-cleared-conflict",
    ]);

    expect(remove).toHaveBeenCalledOnce();
    expect(statusUpdateQueue.add).toHaveBeenCalledOnce();
    expect(statusUpdateQueue.add).toHaveBeenCalledWith(
      "activate-airport-booking",
      expect.objectContaining({
        bookingId: "booking-cleared-conflict",
        activationAt: persistedTime.toISOString(),
      }),
      expect.any(Object),
    );
  });

  it("continues scheduling when a conflicted active job cannot be removed", async () => {
    const remove = vi.fn().mockRejectedValueOnce(new Error("Job is locked"));
    const persistedTime = new Date(Date.now() + 120_000);
    databaseService.booking.findUnique = vi
      .fn()
      .mockResolvedValueOnce({
        status: BookingStatus.CONFIRMED,
        paymentStatus: PaymentStatus.PAID,
        deletedAt: null,
        airportScheduleConflictAt: new Date(),
        startDate: persistedTime,
        flight: { status: FlightStatus.SCHEDULED },
        legs: [{ legStartTime: persistedTime }],
      })
      .mockResolvedValueOnce({
        status: BookingStatus.CONFIRMED,
        paymentStatus: PaymentStatus.PAID,
        deletedAt: null,
        airportScheduleConflictAt: null,
        startDate: persistedTime,
        flight: { status: FlightStatus.SCHEDULED },
        legs: [{ legStartTime: persistedTime }],
      });
    statusUpdateQueue.getJob.mockResolvedValueOnce({ remove }).mockResolvedValueOnce(null);
    databaseService.booking.findMany.mockResolvedValueOnce([
      { id: "booking-conflict" },
      { id: "booking-safe" },
    ]);

    await service.scheduleAirportActivationsForFlight("flight-1", new Date(), ["booking-conflict"]);

    expect(statusUpdateQueue.getJob).toHaveBeenNthCalledWith(
      1,
      "activate-airport-booking-booking-conflict",
    );
    expect(remove).toHaveBeenCalledOnce();
    expect(databaseService.booking.findMany).toHaveBeenCalledOnce();
    expect(statusUpdateQueue.add).toHaveBeenCalledWith(
      "activate-airport-booking",
      expect.objectContaining({ bookingId: "booking-safe" }),
      expect.any(Object),
    );
  });

  it("propagates errors when eligible flight bookings cannot be fetched", async () => {
    const databaseError = new Error("Database unavailable");
    databaseService.booking.findMany.mockRejectedValueOnce(databaseError);

    await expect(
      service.scheduleAirportActivationsForFlight("flight-1", new Date()),
    ).rejects.toThrow(databaseError);
  });

  it("throws when one or more flight booking activation schedules fail", async () => {
    databaseService.booking.findMany.mockResolvedValueOnce([
      { id: "booking-a" },
      { id: "booking-b" },
    ]);
    statusUpdateQueue.add
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("Queue error"));

    await expect(
      service.scheduleAirportActivationsForFlight("flight-1", new Date()),
    ).rejects.toThrow(
      "Failed to schedule 1 airport activations for flight flight-1: Failed to schedule activate-airport-booking job: Queue error",
    );
  });
});
