import { InjectQueue } from "@nestjs/bullmq";
import { Injectable } from "@nestjs/common";
import { EventEmitter2, EventEmitterReadinessWatcher } from "@nestjs/event-emitter";
import {
  BookingReferralStatus,
  BookingStatus,
  type Payment,
  PaymentStatus,
  Prisma,
} from "@prisma/client";
import type { Queue } from "bullmq";
import { PinoLogger } from "nestjs-pino";
import { CREATE_FLIGHT_ALERT_JOB, FLIGHT_ALERTS_QUEUE } from "../../config/constants";
import {
  BOOKING_CONFIRMED_EVENT,
  BOOKING_PAYMENT_CONFIRMED_EVENT,
} from "../../shared/events/airport-activation.events";
import type { BookingWithRelations } from "../../types";
import { DatabaseService, lockCarRow } from "../database/database.service";
import { FLIGHT_ALERT_LEAD_WINDOW_MS } from "../flightaware/flightaware.const";
import type { FlightAlertJobData } from "../flightaware/flightaware-alert.interface";
import { BookingConfirmedHandler } from "../notification/handlers/booking-confirmed.handler";
import { ChauffeurAssignedHandler } from "../notification/handlers/chauffeur-assigned.handler";
import { NotificationOutboxService } from "../notification/notification-outbox.service";
import { syncCarBookingStatus } from "./car-booking-status.helper";

/**
 * Service for confirming bookings after successful payment.
 *
 * This service handles:
 * - Updating booking status from PENDING to CONFIRMED
 * - Updating booking payment status to PAID
 * - Queueing notifications to inform the customer
 */
@Injectable()
export class BookingConfirmationService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly eventEmitter: EventEmitter2,
    private readonly eventEmitterReadinessWatcher: EventEmitterReadinessWatcher,
    private readonly logger: PinoLogger,
    private readonly notificationOutboxService: NotificationOutboxService,
    private readonly bookingConfirmedHandler: BookingConfirmedHandler,
    private readonly chauffeurAssignedHandler: ChauffeurAssignedHandler,
    @InjectQueue(FLIGHT_ALERTS_QUEUE)
    private readonly flightAlertQueue: Queue<FlightAlertJobData>,
  ) {
    this.logger.setContext(BookingConfirmationService.name);
  }

  /**
   * Confirm a booking after successful payment verification.
   *
   * Called by PaymentWebhookService when a charge.completed webhook
   * is verified as successful.
   *
   * @param payment - The payment record that was just confirmed
   * @returns true if booking was confirmed, false if confirmation was skipped
   */
  async confirmFromPayment(payment: Payment): Promise<boolean> {
    const { bookingId, txRef } = payment;

    if (!bookingId) {
      this.logger.warn(
        {
          paymentId: payment.id,
          txRef,
        },
        "Payment has no associated booking, skipping confirmation",
      );
      return false;
    }

    const updatedBooking = await this.databaseService.$transaction(async (tx) => {
      const [bookingIdentity] = await tx.$queryRaw<Array<{ carId: string }>>(Prisma.sql`
        SELECT "carId"
        FROM "Booking"
        WHERE id = ${bookingId}
      `);
      if (!bookingIdentity) return null;

      const carExists = await lockCarRow(tx, bookingIdentity.carId);
      if (!carExists) return null;

      const [pendingBooking] = await tx.$queryRaw<
        Array<{
          id: string;
          carId: string;
          chauffeurId: string | null;
          status: BookingStatus;
          referralStatus: BookingReferralStatus;
        }>
      >(
        Prisma.sql`
          SELECT id, "carId", "chauffeurId", status, "referralStatus"
          FROM "Booking"
          WHERE id = ${bookingId}
          FOR UPDATE
        `,
      );
      if (pendingBooking?.status !== BookingStatus.PENDING) {
        return null;
      }
      if (pendingBooking.carId !== bookingIdentity.carId) {
        return null;
      }
      if (pendingBooking.referralStatus === BookingReferralStatus.REVERSED) {
        return null;
      }

      // Atomic conditional update - only updates if booking exists and is still PENDING.
      // This prevents TOCTOU race conditions where status could change between read and update.
      const updateResult = await tx.booking.updateMany({
        where: {
          id: bookingId,
          status: BookingStatus.PENDING,
          referralStatus: { not: BookingReferralStatus.REVERSED },
        },
        data: {
          status: BookingStatus.CONFIRMED,
          paymentStatus: PaymentStatus.PAID,
          paymentId: payment.id,
        },
      });

      if (updateResult.count === 0) {
        return null;
      }

      const booking = await tx.booking.findUnique({
        where: { id: bookingId },
        include: {
          chauffeur: true,
          user: true,
          flight: true,
          car: { include: { owner: true } },
          legs: { include: { extensions: true } },
        },
      });

      let confirmedBooking = booking;
      if (
        booking?.referralStatus === BookingReferralStatus.RESERVED &&
        booking.userId &&
        booking.referralReferrerUserId
      ) {
        await tx.user.update({
          where: { id: booking.userId },
          data: { referralDiscountUsed: true },
        });
        await tx.booking.update({
          where: { id: booking.id },
          data: { referralStatus: BookingReferralStatus.APPLIED },
        });

        confirmedBooking = {
          ...booking,
          referralStatus: BookingReferralStatus.APPLIED,
        };
      }

      if (confirmedBooking) {
        await this.notificationOutboxService.create(
          this.bookingConfirmedHandler,
          { booking: confirmedBooking },
          tx,
        );
        if (pendingBooking.chauffeurId) {
          await this.notificationOutboxService.create(
            this.chauffeurAssignedHandler,
            {
              booking: confirmedBooking,
              chauffeurId: pendingBooking.chauffeurId,
              previousChauffeur: null,
            },
            tx,
          );
        }
      }

      await syncCarBookingStatus(tx, pendingBooking.carId, {
        knownBlockingBooking: true,
      });

      return confirmedBooking;
    });

    // If no records were updated, booking doesn't exist or is not in PENDING status
    if (!updatedBooking) {
      this.logger.info(
        {
          bookingId,
          paymentId: payment.id,
          txRef,
        },
        "Booking not found or not in PENDING status, skipping confirmation",
      );
      return false;
    }

    this.logger.info(
      {
        bookingId,
        newStatus: BookingStatus.CONFIRMED,
        paymentId: payment.id,
        txRef,
      },
      "Booking confirmed after payment",
    );

    void this.queuePaidBookingFlightAlert(updatedBooking);
    await this.emitPostConfirmationEvents(updatedBooking);

    return true;
  }

  private async emitPostConfirmationEvents(booking: BookingWithRelations): Promise<void> {
    let ready = false;
    try {
      await this.eventEmitterReadinessWatcher.waitUntilReady();
      ready = true;
    } catch (error) {
      this.logger.error(
        {
          bookingId: booking.id,
          error: error instanceof Error ? error.message : String(error),
        },
        "Event emitter not ready for post-confirmation events",
      );
    }
    if (!ready) {
      return;
    }

    try {
      this.eventEmitter.emit(BOOKING_PAYMENT_CONFIRMED_EVENT, { bookingId: booking.id });
    } catch (error) {
      this.logger.error(
        {
          bookingId: booking.id,
          error: error instanceof Error ? error.message : String(error),
        },
        "Failed to emit booking payment confirmed event",
      );
    }

    this.emitBookingConfirmedEvent(booking);
  }

  private async queuePaidBookingFlightAlert(booking: BookingWithRelations): Promise<void> {
    if (booking.type !== "AIRPORT_PICKUP" || !booking.flightId) {
      return;
    }

    try {
      const flight = await this.databaseService.flight.findUnique({
        where: { id: booking.flightId },
        select: {
          id: true,
          flightNumber: true,
          scheduledDeparture: true,
          originCode: true,
          originTimezone: true,
          destinationCode: true,
          destinationCodeIATA: true,
        },
      });
      if (!flight?.scheduledDeparture) {
        this.logger.warn(
          { bookingId: booking.id, flightId: booking.flightId },
          "Paid airport booking has no schedulable flight alert",
        );
        return;
      }

      if (flight.scheduledDeparture.getTime() > Date.now() + FLIGHT_ALERT_LEAD_WINDOW_MS) {
        this.logger.debug(
          {
            bookingId: booking.id,
            flightId: flight.id,
            scheduledDeparture: flight.scheduledDeparture.toISOString(),
          },
          "Deferring FlightAware alert creation until within lead window",
        );
        return;
      }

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
        { jobId: `flight-alert-${flight.id}` },
      );
    } catch (error) {
      this.logger.error(
        {
          bookingId: booking.id,
          flightId: booking.flightId,
          error: error instanceof Error ? error.message : String(error),
        },
        "Failed to queue paid booking flight alert; scheduler will reconcile",
      );
    }
  }

  private emitBookingConfirmedEvent(booking: BookingWithRelations): void {
    if (booking.type !== "AIRPORT_PICKUP") {
      return;
    }

    const activationAt = booking.legs.reduce<Date | null>((earliestLegStartTime, leg) => {
      if (!leg.legStartTime) {
        return earliestLegStartTime;
      }

      if (!earliestLegStartTime || leg.legStartTime < earliestLegStartTime) {
        return leg.legStartTime;
      }

      return earliestLegStartTime;
    }, null);
    if (!activationAt) {
      this.logger.warn(
        {
          bookingId: booking.id,
        },
        "Airport booking has no leg start time; skipping activation schedule",
      );
      return;
    }

    try {
      // Intentionally fire-and-forget: confirmation flow should not wait for listener processing.
      this.eventEmitter.emit(BOOKING_CONFIRMED_EVENT, {
        bookingId: booking.id,
        bookingType: booking.type,
        activationAt: activationAt.toISOString(),
      });
    } catch (error) {
      this.logger.error(
        {
          bookingId: booking.id,
          error: error instanceof Error ? error.message : String(error),
        },
        "Failed to emit booking confirmed event",
      );
    }
  }
}
