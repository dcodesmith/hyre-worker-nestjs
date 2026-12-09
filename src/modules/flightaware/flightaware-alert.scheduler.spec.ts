import { getQueueToken } from "@nestjs/bullmq";
import { Test, type TestingModule } from "@nestjs/testing";
import { BookingStatus, BookingType, FlightStatus, PaymentStatus } from "@prisma/client";
import { PinoLogger } from "nestjs-pino";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockPinoLoggerToken } from "@/testing/nest-pino-logger.mock";
import { reportBackgroundFailure } from "../../common/observability/background-operation";
import { CREATE_FLIGHT_ALERT_JOB, FLIGHT_ALERTS_QUEUE } from "../../config/constants";
import { DatabaseService } from "../database/database.service";
import { FlightAwareAlertScheduler } from "./flightaware-alert.scheduler";
import { FlightAwareCacheService } from "./flightaware-cache.service";

const { reportBackgroundFailureMock, observeBackgroundOperationMock } = vi.hoisted(() => ({
  reportBackgroundFailureMock: vi.fn(),
  observeBackgroundOperationMock: vi.fn(
    async (_operation: string, _source: string, handler: () => Promise<unknown>) => handler(),
  ),
}));

vi.mock("../../common/observability/background-operation", () => ({
  reportBackgroundFailure: reportBackgroundFailureMock,
  observeBackgroundOperation: observeBackgroundOperationMock,
}));

describe("FlightAwareAlertScheduler", () => {
  let scheduler: FlightAwareAlertScheduler;
  let databaseService: { flight: { findMany: ReturnType<typeof vi.fn> } };
  let queue: { add: ReturnType<typeof vi.fn> };
  let cacheService: { hasPermanentAlertFailure: ReturnType<typeof vi.fn> };
  let logger: PinoLogger;

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2030-01-02T12:02:00.000Z"));
    databaseService = {
      flight: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "flight-1",
            flightNumber: "BA74",
            scheduledDeparture: new Date("2030-01-02T08:00:00.000Z"),
            originCode: "EGLL",
            originTimezone: "Europe/London",
            destinationCode: "DNMM",
            destinationCodeIATA: "LOS",
          },
        ]),
      },
    };
    queue = { add: vi.fn().mockResolvedValue({ id: "job-1" }) };
    cacheService = { hasPermanentAlertFailure: vi.fn().mockResolvedValue(false) };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        FlightAwareAlertScheduler,
        { provide: DatabaseService, useValue: databaseService },
        { provide: getQueueToken(FLIGHT_ALERTS_QUEUE), useValue: queue },
        { provide: FlightAwareCacheService, useValue: cacheService },
      ],
    })
      .useMocker(mockPinoLoggerToken)
      .compile();

    scheduler = module.get(FlightAwareAlertScheduler);
    logger = module.get(PinoLogger);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("requeues active-booking flights that are missing an alert", async () => {
    await scheduler.reconcileMissingAlerts();

    expect(databaseService.flight.findMany).toHaveBeenCalledWith({
      where: {
        alertEnabled: false,
        status: {
          notIn: [FlightStatus.LANDED, FlightStatus.CANCELLED, FlightStatus.DIVERTED],
        },
        OR: [
          { alertLastAttemptAt: null },
          { alertLastAttemptAt: { lte: new Date("2030-01-02T11:47:00.000Z") } },
        ],
        scheduledDeparture: {
          gte: new Date("2029-12-31T12:02:00.000Z"),
          lte: new Date("2030-01-05T12:02:00.000Z"),
        },
        bookings: {
          some: {
            deletedAt: null,
            type: BookingType.AIRPORT_PICKUP,
            paymentStatus: PaymentStatus.PAID,
            status: {
              in: [BookingStatus.CONFIRMED, BookingStatus.ACTIVE],
            },
          },
        },
      },
      select: {
        id: true,
        flightNumber: true,
        scheduledDeparture: true,
        originCode: true,
        originTimezone: true,
        destinationCode: true,
        destinationCodeIATA: true,
      },
      orderBy: [{ scheduledDeparture: "asc" }, { id: "asc" }],
      take: 100,
    });
    expect(queue.add).toHaveBeenCalledWith(
      CREATE_FLIGHT_ALERT_JOB,
      {
        flightId: "flight-1",
        flightNumber: "BA74",
        departureTime: "2030-01-02T08:00:00.000Z",
        originCode: "EGLL",
        originTimezone: "Europe/London",
        destinationCode: "DNMM",
        destinationIATA: "LOS",
      },
      {
        jobId: "flight-alert-reconcile-flight-1-6311952",
      },
    );
    expect(logger.info).toHaveBeenCalledWith(
      { found: 1, enqueued: 1, failed: 0, skipped: 0 },
      "Reconciled missing FlightAware alerts",
    );
  });

  it("continues after an enqueue failure", async () => {
    databaseService.flight.findMany.mockResolvedValueOnce([
      {
        id: "flight-1",
        flightNumber: "BA74",
        scheduledDeparture: new Date("2030-01-02T08:00:00.000Z"),
        originCode: "EGLL",
        originTimezone: "Europe/London",
        destinationCodeIATA: "LOS",
      },
      {
        id: "flight-2",
        flightNumber: "KQ532",
        scheduledDeparture: new Date("2030-01-02T09:00:00.000Z"),
        originCode: "HKJK",
        originTimezone: "Africa/Nairobi",
        destinationCodeIATA: "LOS",
      },
    ]);
    queue.add
      .mockRejectedValueOnce(new Error("Redis unavailable"))
      .mockResolvedValueOnce({ id: "job-2" });

    await scheduler.reconcileMissingAlerts();

    expect(queue.add).toHaveBeenCalledTimes(2);
    expect(logger.error).toHaveBeenCalledWith(
      { flightId: "flight-1", error: "Redis unavailable" },
      "Failed to requeue missing FlightAware alert",
    );
    expect(logger.info).toHaveBeenCalledWith(
      { found: 2, enqueued: 1, failed: 1, skipped: 0 },
      "Reconciled missing FlightAware alerts",
    );
    expect(reportBackgroundFailure).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Redis unavailable" }),
      expect.objectContaining({
        message: "Failed to requeue one or more FlightAware alerts",
      }),
    );
  });

  it("skips a defensive null departure without aborting reconciliation", async () => {
    databaseService.flight.findMany.mockResolvedValueOnce([
      {
        id: "flight-1",
        flightNumber: "BA74",
        scheduledDeparture: null,
        originCode: "EGLL",
        originTimezone: "Europe/London",
        destinationCodeIATA: "LOS",
      },
    ]);

    await scheduler.reconcileMissingAlerts();

    expect(queue.add).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith(
      { found: 1, enqueued: 0, failed: 0, skipped: 1 },
      "Reconciled missing FlightAware alerts",
    );
  });

  it("pages past a full batch of permanently suppressed flights to enqueue later eligible flights", async () => {
    const suppressedPage = Array.from({ length: 100 }, (_, index) => ({
      id: `suppressed-${index}`,
      flightNumber: `BA${100 + index}`,
      scheduledDeparture: new Date("2030-01-02T08:00:00.000Z"),
      originCode: "EGLL",
      originTimezone: "Europe/London",
      destinationCode: "DNMM",
      destinationCodeIATA: "LOS",
    }));
    const eligiblePage = [
      {
        id: "eligible-101",
        flightNumber: "LH568",
        scheduledDeparture: new Date("2030-01-02T10:00:00.000Z"),
        originCode: "EDDF",
        originTimezone: "Europe/Berlin",
        destinationCode: "DNMM",
        destinationCodeIATA: "LOS",
      },
    ];
    databaseService.flight.findMany
      .mockResolvedValueOnce(suppressedPage)
      .mockResolvedValueOnce(eligiblePage);
    cacheService.hasPermanentAlertFailure.mockImplementation(async (flightId: string) =>
      flightId.startsWith("suppressed-"),
    );

    await scheduler.reconcileMissingAlerts();

    expect(databaseService.flight.findMany).toHaveBeenCalledTimes(2);
    expect(databaseService.flight.findMany).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        cursor: { id: "suppressed-99" },
        skip: 1,
        take: 100,
      }),
    );
    expect(queue.add).toHaveBeenCalledTimes(1);
    expect(queue.add).toHaveBeenCalledWith(
      CREATE_FLIGHT_ALERT_JOB,
      expect.objectContaining({ flightId: "eligible-101" }),
      expect.any(Object),
    );
    expect(logger.info).toHaveBeenCalledWith(
      { found: 101, enqueued: 1, failed: 0, skipped: 100 },
      "Reconciled missing FlightAware alerts",
    );
  });

  it("logs query failures without rejecting the cron invocation", async () => {
    databaseService.flight.findMany.mockRejectedValueOnce(new Error("Database unavailable"));

    await expect(scheduler.reconcileMissingAlerts()).resolves.toBeUndefined();

    expect(logger.error).toHaveBeenCalledWith(
      { error: "Database unavailable" },
      "Failed to reconcile missing FlightAware alerts",
    );
    expect(reportBackgroundFailure).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Database unavailable" }),
      expect.objectContaining({
        message: "Failed to reconcile missing FlightAware alerts",
      }),
    );
  });
});
