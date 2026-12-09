import { InjectQueue } from "@nestjs/bullmq";
import { Injectable, Optional } from "@nestjs/common";
import { Cron, CronExpression } from "@nestjs/schedule";
import { BookingStatus, BookingType, FlightStatus, PaymentStatus } from "@prisma/client";
import { Queue } from "bullmq";
import { PinoLogger } from "nestjs-pino";
import {
  observeBackgroundOperation,
  reportBackgroundFailure,
} from "../../common/observability/background-operation";
import { CREATE_FLIGHT_ALERT_JOB, FLIGHT_ALERTS_QUEUE } from "../../config/constants";
import { DatabaseService } from "../database/database.service";
import { FLIGHT_ALERT_LEAD_WINDOW_MS } from "./flightaware.const";
import type { FlightAlertJobData } from "./flightaware-alert.interface";
import {
  buildFlightAlertParamsFingerprint,
  FlightAwareCacheService,
} from "./flightaware-cache.service";

const RECONCILIATION_WINDOW_MS = 5 * 60 * 1000;
const DEPARTURE_RECOVERY_WINDOW_MS = 48 * 60 * 60 * 1000;
const ALERT_RETRY_BACKOFF_MS = 15 * 60 * 1000;
const RECONCILIATION_BATCH_SIZE = 100;
const MAX_RECONCILIATION_PAGES = 10;

@Injectable()
export class FlightAwareAlertScheduler {
  constructor(
    private readonly databaseService: DatabaseService,
    @InjectQueue(FLIGHT_ALERTS_QUEUE)
    private readonly flightAlertQueue: Queue<FlightAlertJobData>,
    private readonly logger: PinoLogger,
    @Optional() private readonly cacheService?: FlightAwareCacheService,
  ) {
    this.logger.setContext(FlightAwareAlertScheduler.name);
  }

  @Cron(CronExpression.EVERY_5_MINUTES)
  async reconcileMissingAlerts(): Promise<void> {
    return observeBackgroundOperation(
      "FlightAwareAlertScheduler.reconcileMissingAlerts",
      "scheduler",
      () => this.reconcileAlerts(),
    );
  }

  private async findReconcilableFlightsPage(now: Date, cursorId?: string) {
    const retryBefore = new Date(now.getTime() - ALERT_RETRY_BACKOFF_MS);
    return this.databaseService.flight.findMany({
      where: {
        alertEnabled: false,
        status: {
          notIn: [FlightStatus.LANDED, FlightStatus.CANCELLED, FlightStatus.DIVERTED],
        },
        OR: [{ alertLastAttemptAt: null }, { alertLastAttemptAt: { lte: retryBefore } }],
        scheduledDeparture: {
          gte: new Date(now.getTime() - DEPARTURE_RECOVERY_WINDOW_MS),
          lte: new Date(now.getTime() + FLIGHT_ALERT_LEAD_WINDOW_MS),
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
      take: RECONCILIATION_BATCH_SIZE,
      ...(cursorId ? { cursor: { id: cursorId }, skip: 1 } : {}),
    });
  }

  private async reconcileAlerts(): Promise<void> {
    const now = new Date();

    try {
      const reconciliationBucket = Math.floor(now.getTime() / RECONCILIATION_WINDOW_MS);
      let found = 0;
      let enqueued = 0;
      let failed = 0;
      let skipped = 0;
      let firstFailure: unknown;
      let cursorId: string | undefined;

      for (
        let page = 0;
        page < MAX_RECONCILIATION_PAGES && enqueued + failed < RECONCILIATION_BATCH_SIZE;
        page += 1
      ) {
        const flights = await this.findReconcilableFlightsPage(now, cursorId);
        if (flights.length === 0) {
          break;
        }
        found += flights.length;

        for (const flight of flights) {
          if (enqueued + failed >= RECONCILIATION_BATCH_SIZE) {
            break;
          }
          if (!flight.scheduledDeparture) {
            skipped += 1;
            continue;
          }

          const paramsFingerprint = buildFlightAlertParamsFingerprint({
            flightNumber: flight.flightNumber,
            departureTime: flight.scheduledDeparture,
            originCode: flight.originCode,
            originTimezone: flight.originTimezone,
            destinationCode: flight.destinationCode,
            destinationIATA: flight.destinationCodeIATA,
          });
          if (await this.cacheService?.hasPermanentAlertFailure(flight.id, paramsFingerprint)) {
            skipped += 1;
            continue;
          }

          try {
            await this.flightAlertQueue.add(
              CREATE_FLIGHT_ALERT_JOB,
              {
                flightId: flight.id,
                flightNumber: flight.flightNumber,
                departureTime: flight.scheduledDeparture.toISOString(),
                originCode: flight.originCode,
                originTimezone: flight.originTimezone ?? undefined,
                destinationCode: flight.destinationCode,
                destinationIATA: flight.destinationCodeIATA ?? undefined,
              },
              {
                jobId: `flight-alert-reconcile-${flight.id}-${reconciliationBucket}`,
              },
            );
            enqueued += 1;
          } catch (error) {
            failed += 1;
            firstFailure ??= error;
            this.logger.error(
              {
                flightId: flight.id,
                error: error instanceof Error ? error.message : String(error),
              },
              "Failed to requeue missing FlightAware alert",
            );
          }
        }

        if (flights.length < RECONCILIATION_BATCH_SIZE) {
          break;
        }
        cursorId = flights[flights.length - 1].id;
      }

      if (firstFailure) {
        reportBackgroundFailure(firstFailure, {
          message: "Failed to requeue one or more FlightAware alerts",
          operation: "FlightAwareAlertScheduler.reconcileMissingAlerts",
          source: "scheduler",
        });
      }

      this.logger.info(
        { found, enqueued, failed, skipped },
        "Reconciled missing FlightAware alerts",
      );
    } catch (error) {
      reportBackgroundFailure(error, {
        message: "Failed to reconcile missing FlightAware alerts",
        operation: "FlightAwareAlertScheduler.reconcileMissingAlerts",
        source: "scheduler",
      });
      this.logger.error(
        { error: error instanceof Error ? error.message : String(error) },
        "Failed to reconcile missing FlightAware alerts",
      );
    }
  }
}
