import { InjectQueue } from "@nestjs/bullmq";
import { Injectable } from "@nestjs/common";
import { BookingStatus, BookingType, FlightStatus, PaymentStatus } from "@prisma/client";
import { Queue } from "bullmq";
import { PinoLogger } from "nestjs-pino";
import { ACTIVATE_AIRPORT_BOOKING, STATUS_UPDATES_QUEUE } from "../../config/constants";
import { DatabaseService } from "../database/database.service";
import { StatusUpdateSchedulingFailedException } from "./status-change.error";
import type { ActivateAirportBookingJobData, StatusUpdateJobData } from "./status-change.interface";

@Injectable()
export class StatusChangeSchedulingService {
  constructor(
    private readonly databaseService: DatabaseService,
    @InjectQueue(STATUS_UPDATES_QUEUE)
    private readonly statusUpdateQueue: Queue<StatusUpdateJobData>,
    private readonly logger: PinoLogger,
  ) {
    this.logger.setContext(StatusChangeSchedulingService.name);
  }

  async scheduleAirportActivation(bookingId: string, activationAt: Date): Promise<void> {
    const jobId = this.getAirportActivationJobId(bookingId);
    let effectiveActivationAt = activationAt;

    if (this.databaseService.booking?.findUnique) {
      const booking = await this.databaseService.booking.findUnique({
        where: { id: bookingId },
        select: {
          status: true,
          paymentStatus: true,
          deletedAt: true,
          airportScheduleConflictAt: true,
          startDate: true,
          flight: { select: { status: true } },
          legs: {
            select: { legStartTime: true },
            orderBy: { legStartTime: "asc" },
            take: 1,
          },
        },
      });
      if (booking) {
        const flightCancelledOrDiverted =
          booking.flight?.status === FlightStatus.CANCELLED ||
          booking.flight?.status === FlightStatus.DIVERTED;
        if (
          booking.deletedAt !== null ||
          booking.status !== BookingStatus.CONFIRMED ||
          booking.paymentStatus !== PaymentStatus.PAID ||
          booking.airportScheduleConflictAt !== null ||
          flightCancelledOrDiverted
        ) {
          const existingJob = await this.statusUpdateQueue.getJob(jobId);
          await this.removeJobIfNotActive(existingJob);
          return;
        }
        effectiveActivationAt = booking.legs[0]?.legStartTime ?? booking.startDate;
      }
    }

    const delay = Math.max(0, effectiveActivationAt.getTime() - Date.now());
    const payload: ActivateAirportBookingJobData = {
      type: ACTIVATE_AIRPORT_BOOKING,
      bookingId,
      activationAt: effectiveActivationAt.toISOString(),
    };

    try {
      const existingJob = await this.statusUpdateQueue.getJob(jobId);
      const removedExisting = existingJob ? await this.removeJobIfNotActive(existingJob) : true;
      const targetJobId = removedExisting ? jobId : `${jobId}-${effectiveActivationAt.getTime()}`;

      await this.statusUpdateQueue.add(ACTIVATE_AIRPORT_BOOKING, payload, {
        jobId: targetJobId,
        delay,
        removeOnComplete: 100,
        removeOnFail: 50,
        attempts: 3,
        backoff: { type: "exponential", delay: 1000 },
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const wrappedError = new StatusUpdateSchedulingFailedException(
        ACTIVATE_AIRPORT_BOOKING,
        reason,
      );
      this.logger.error(
        {
          bookingId,
          activationAt: activationAt.toISOString(),
          error: wrappedError.message,
        },
        "Airport activation scheduling failed",
      );
      throw wrappedError;
    }
  }

  async scheduleAirportActivationsForFlight(
    flightId: string,
    activationAt: Date,
    _conflictedBookingIds: string[] = [],
  ): Promise<void> {
    let bookings: Array<{ id: string }>;
    try {
      bookings = await this.databaseService.booking.findMany({
        where: {
          flightId,
          type: BookingType.AIRPORT_PICKUP,
          status: BookingStatus.CONFIRMED,
          paymentStatus: PaymentStatus.PAID,
          deletedAt: null,
        },
        select: { id: true },
      });
    } catch (error) {
      this.logger.error(
        {
          flightId,
          error: error instanceof Error ? error.message : String(error),
        },
        "Failed to prepare airport bookings for flight activation scheduling",
      );
      throw error;
    }

    if (bookings.length === 0) {
      return;
    }

    const schedulingResults = await Promise.allSettled(
      bookings.map((booking) => this.scheduleAirportActivation(booking.id, activationAt)),
    );
    const failedSchedulingResults = schedulingResults.filter(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );

    if (failedSchedulingResults.length > 0) {
      const firstFailure = failedSchedulingResults[0].reason;
      const reason = firstFailure instanceof Error ? firstFailure.message : String(firstFailure);
      throw new Error(
        `Failed to schedule ${failedSchedulingResults.length} airport activations for flight ${flightId}: ${reason}`,
      );
    }
  }

  private async removeJobIfNotActive(
    job: Awaited<ReturnType<Queue<StatusUpdateJobData>["getJob"]>>,
  ): Promise<boolean> {
    if (!job) {
      return true;
    }
    const state = typeof job.getState === "function" ? await job.getState() : undefined;
    if (state === "active") {
      return false;
    }
    try {
      await job.remove();
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.toLowerCase().includes("lock")) {
        this.logger.warn(
          { jobId: job.id, error: message },
          "Existing airport activation job locked",
        );
        return false;
      }
      throw error;
    }
  }

  private getAirportActivationJobId(bookingId: string): string {
    return `activate-airport-booking-${bookingId}`;
  }
}
