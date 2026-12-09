import { Injectable } from "@nestjs/common";
import { BookingStatus, BookingType, FlightStatus, PaymentStatus } from "@prisma/client";
import { addHours, isValid, isWithinInterval } from "date-fns";
import { PinoLogger } from "nestjs-pino";
import pLimit from "p-limit";
import { toLogError } from "../../common/logging/error-logging.helper";
import { normaliseBookingLegDetails } from "../../shared/helper";
import { DatabaseService } from "../database/database.service";
import { BookingReminderHandler } from "../notification/handlers/booking-reminder.handler";
import { NotificationType } from "../notification/notification.interface";
import { NotificationOutboxService } from "../notification/notification-outbox.service";

const REMINDER_LABEL_BY_TYPE = {
  [NotificationType.BOOKING_REMINDER_START]: "start",
  [NotificationType.BOOKING_REMINDER_END]: "end",
} as const satisfies Record<
  NotificationType.BOOKING_REMINDER_START | NotificationType.BOOKING_REMINDER_END,
  "start" | "end"
>;

/**
 * Cap on concurrent leg-fan-out within a single reminder cron tick. Each leg
 * does up to 2 outbox writes (customer + chauffeur), so 8 concurrent legs ≈
 * 16 in-flight DB writes — well below pool size while reducing burst latency
 * versus sequential processing (Issue 14A).
 */
const REMINDER_CONCURRENCY = 8;

type ReminderLeg = Parameters<typeof normaliseBookingLegDetails>[0];

@Injectable()
export class ReminderService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly notificationOutboxService: NotificationOutboxService,
    private readonly bookingReminderHandler: BookingReminderHandler,
    private readonly logger: PinoLogger,
  ) {
    this.logger.setContext(ReminderService.name);
  }

  async sendBookingStartReminders() {
    try {
      const now = new Date();
      const oneHourFromNow = addHours(now, 1);

      this.logger.info(
        { now: now.toISOString(), oneHourFromNow: oneHourFromNow.toISOString() },
        "Checking for booking legs starting within the next hour",
      );

      // Fetch legs starting within the next hour across both CONFIRMED bookings
      // and already-ACTIVE multi-day bookings (Day 2+ legs).
      const legs = await this.databaseService.bookingLeg.findMany({
        where: {
          legStartTime: {
            gte: now,
            lte: oneHourFromNow,
          },
          booking: {
            status: { in: [BookingStatus.CONFIRMED, BookingStatus.ACTIVE] },
            paymentStatus: PaymentStatus.PAID,
            deletedAt: null,
            chauffeur: { isNot: null },
            OR: [
              { flightId: null },
              {
                flight: {
                  status: { notIn: [FlightStatus.CANCELLED, FlightStatus.DIVERTED] },
                },
              },
            ],
          },
        },
        include: {
          extensions: true,
          booking: {
            include: {
              user: true,
              chauffeur: true,
              car: { include: { owner: true } },
            },
          },
        },
      });

      if (legs.length === 0) {
        this.logger.info("No booking legs found matching start reminder window");
        return "No relevant booking legs today, so no start reminders to send.";
      }

      const limit = pLimit(REMINDER_CONCURRENCY);
      const results = await Promise.all(
        legs.map((leg) =>
          limit(() => {
            this.logger.info(
              { legId: leg.id, legStartTime: leg.legStartTime.toISOString() },
              "Processing booking leg start reminder",
            );
            return this.queueReminderForLeg(leg, NotificationType.BOOKING_REMINDER_START);
          }),
        ),
      );
      const queuedCount = results.filter(Boolean).length;

      this.logger.info({ queuedCount }, "Booking start reminder queue processing complete");
      return `Processed and queued start reminders for ${queuedCount} legs.`;
    } catch (error: unknown) {
      this.logger.error({ err: toLogError(error) }, "Error in sendBookingStartReminders");
      throw error;
    }
  }

  async sendBookingEndReminders() {
    try {
      const now = new Date();
      const oneHourFromNow = addHours(now, 1);
      const reminderInterval = {
        start: now,
        end: oneHourFromNow,
      };

      this.logger.info(
        {
          reminderWindowStart: now.toISOString(),
          reminderWindowEnd: oneHourFromNow.toISOString(),
        },
        "Checking for booking legs ending within the next hour",
      );

      // Query by actual legEndTime or active paid extensionEndTime so overnight
      // (NIGHT / FULL_DAY / afternoon DAY) and extended legs are never dropped.
      const candidateLegs = await this.databaseService.bookingLeg.findMany({
        where: {
          booking: {
            status: BookingStatus.ACTIVE,
            paymentStatus: PaymentStatus.PAID,
            type: { not: BookingType.AIRPORT_PICKUP },
            deletedAt: null,
          },
          OR: [
            {
              legEndTime: {
                gte: now,
                lte: oneHourFromNow,
              },
            },
            {
              extensions: {
                some: {
                  paymentStatus: PaymentStatus.PAID,
                  status: "ACTIVE",
                  extensionEndTime: {
                    gte: now,
                    lte: oneHourFromNow,
                  },
                },
              },
            },
          ],
        },
        include: {
          extensions: {
            where: {
              paymentStatus: PaymentStatus.PAID,
              status: "ACTIVE",
            },
            orderBy: { extensionEndTime: "desc" },
          },
          booking: {
            include: {
              user: true,
              chauffeur: true,
              car: { include: { owner: true } },
            },
          },
        },
      });

      if (candidateLegs.length === 0) {
        this.logger.info("No booking legs found matching end reminder window");
        return "No relevant booking legs today, so no end reminders to send.";
      }

      this.logger.info(
        { legsCount: candidateLegs.length },
        "Processing candidate legs for end reminders",
      );

      const dueLegs = candidateLegs.filter((leg) => {
        const effectiveEndTime = this.calculateEffectiveEndTime(leg);
        return effectiveEndTime !== null && isWithinInterval(effectiveEndTime, reminderInterval);
      });

      if (dueLegs.length === 0) {
        return "Processed and queued end reminders for 0 legs.";
      }

      const limit = pLimit(REMINDER_CONCURRENCY);
      const results = await Promise.all(
        dueLegs.map((leg) =>
          limit(() => {
            this.logger.info({ legId: leg.id }, "Processing booking leg end reminder");
            return this.queueReminderForLeg(leg, NotificationType.BOOKING_REMINDER_END);
          }),
        ),
      );
      const queuedCount = results.filter(Boolean).length;

      return `Processed and queued end reminders for ${queuedCount} legs.`;
    } catch (error: unknown) {
      this.logger.error({ err: toLogError(error) }, "Error in sendBookingEndReminders");
      throw error;
    }
  }

  private calculateEffectiveEndTime(leg: {
    extensions?: Array<{ extensionEndTime: Date | null }>;
    legEndTime: Date;
    booking: { id: string };
    id: string;
  }): Date | null {
    const effectiveEndTime = leg.extensions?.[0]?.extensionEndTime ?? leg.legEndTime;

    if (!isValid(effectiveEndTime)) {
      this.logger.warn(
        { legId: leg.id, bookingId: leg.booking.id },
        "Could not determine valid effective end time",
      );
      return null;
    }

    return effectiveEndTime;
  }

  private async queueReminderForLeg(
    leg: ReminderLeg,
    type: NotificationType.BOOKING_REMINDER_START | NotificationType.BOOKING_REMINDER_END,
  ): Promise<boolean> {
    return this.queueReminderNotification(
      leg.id,
      async () => {
        await this.notificationOutboxService.create(this.bookingReminderHandler, {
          bookingLeg: leg,
          type,
        });
      },
      REMINDER_LABEL_BY_TYPE[type],
    );
  }

  private async queueReminderNotification(
    legId: string,
    action: () => Promise<void>,
    reminderLabel: "start" | "end",
  ): Promise<boolean> {
    try {
      await action();
      return true;
    } catch (error) {
      this.logger.error(
        { reminderLabel, legId, err: toLogError(error) },
        "Failed to queue reminder",
      );
      return false;
    }
  }
}
