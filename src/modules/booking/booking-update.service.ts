import { Injectable, Optional } from "@nestjs/common";
import { EventEmitter2, EventEmitterReadinessWatcher } from "@nestjs/event-emitter";
import {
  BookingStatus,
  BookingType,
  ChauffeurApprovalStatus,
  PaymentStatus,
  Prisma,
} from "@prisma/client";
import { PinoLogger } from "nestjs-pino";
import { buildBookingConflictQueryInterval } from "../../shared/availability-buffer.helper";
import { BOOKING_CONFIRMED_EVENT } from "../../shared/events/airport-activation.events";
import { calculatePickupActivationTime } from "../../shared/flight-notification.helper";
import { DatabaseService, lockCarRow, lockUserRow } from "../database/database.service";
import { MapsService } from "../maps/maps.service";
import { BookingUpdatedHandler } from "../notification/handlers/booking-updated.handler";
import { ChauffeurAssignedHandler } from "../notification/handlers/chauffeur-assigned.handler";
import { NotificationOutboxService } from "../notification/notification-outbox.service";
import {
  AIRPORT_PICKUP_DRIVE_TIME_MULTIPLIER,
  ASSIGNABLE_BOOKING_PAYMENT_STATUSES,
  BLOCKING_BOOKING_STATUSES,
  isAssignableBookingPaymentStatus,
} from "./booking.const";
import {
  BookingChauffeurNotFoundException,
  BookingException,
  BookingNotFoundException,
  BookingStatusNotModifiableException,
  BookingUpdateFailedException,
  BookingUpdateNotAllowedException,
  BookingValidationException,
  CarNotAvailableException,
  ExtensionPaymentPendingException,
} from "./booking.error";
import type { BookingWindowedUpdateInput, CurrentBookingRecord } from "./booking.interface";
import {
  availableFleetChauffeurWhere,
  fleetChauffeurCapacityQuery,
  readFleetChauffeurCapacity,
} from "./booking-chauffeur-availability";
import { sanitizeBookingResponse } from "./booking-contact-privacy.helper";
import { getDatabaseNow } from "./booking-modification-policy.helper";
import type { BookingModificationPolicyInput } from "./booking-modification-policy.interface";
import { BookingModificationPolicyService } from "./booking-modification-policy.service";
import { BookingReservationService } from "./booking-reservation.service";
import { BookingValidationService } from "./booking-validation.service";
import type { UpdateBookingBodyDto } from "./dto/update-booking.dto";
import { findPendingExtensionLegId } from "./extension-reservation.service";

@Injectable()
export class BookingUpdateService {
  private readonly bookingDetailsInclude = {
    car: { include: { owner: true } },
    user: true,
    chauffeur: true,
    flight: true,
    addons: {
      orderBy: { name: "asc" },
      select: {
        code: true,
        name: true,
        pricingUnit: true,
        unitPrice: true,
        quantity: true,
        totalPrice: true,
      },
    },
    review: {
      include: {
        user: {
          select: {
            id: true,
            name: true,
            image: true,
          },
        },
      },
    },
    legs: {
      orderBy: { legDate: "asc" },
      include: {
        extensions: {
          where: { status: "ACTIVE", paymentStatus: PaymentStatus.PAID },
        },
      },
    },
  } as const;

  constructor(
    private readonly bookingValidationService: BookingValidationService,
    private readonly bookingModificationPolicyService: BookingModificationPolicyService,
    private readonly bookingReservationService: BookingReservationService,
    private readonly databaseService: DatabaseService,
    private readonly mapsService: MapsService,
    private readonly notificationOutboxService: NotificationOutboxService,
    private readonly chauffeurAssignedHandler: ChauffeurAssignedHandler,
    private readonly bookingUpdatedHandler: BookingUpdatedHandler,
    private readonly logger: PinoLogger,
    @Optional() private readonly eventEmitter?: EventEmitter2,
    @Optional() private readonly eventEmitterReadinessWatcher?: EventEmitterReadinessWatcher,
  ) {
    this.logger.setContext(BookingUpdateService.name);
  }

  async updateBooking(bookingId: string, userId: string, input: UpdateBookingBodyDto) {
    try {
      return await this.updateBookingInternal(bookingId, userId, input);
    } catch (error) {
      if (error instanceof BookingException) {
        throw error;
      }

      this.logger.error(
        {
          bookingId,
          userId,
          error: error instanceof Error ? error.message : String(error),
          stack: error instanceof Error ? error.stack : undefined,
        },
        "Failed to update booking",
      );
      throw new BookingUpdateFailedException();
    }
  }

  async assignChauffeur(bookingId: string, ownerId: string, chauffeurId: string) {
    try {
      const booking = await this.databaseService.$transaction(async (tx) => {
        const booking = await this.loadLockedAssignableBooking(tx, bookingId, ownerId);
        const reconciliation = await this.prepareAirportConflictReconciliation(tx, booking);
        const availabilityWindow = reconciliation ?? {
          startDate: booking.startDate,
          endDate: booking.endDate,
        };

        const chauffeur = await tx.user.findFirst({
          where: {
            ...availableFleetChauffeurWhere({
              bookingId: booking.id,
              chauffeurId,
              endDate: availabilityWindow.endDate,
              ownerId,
              startDate: availabilityWindow.startDate,
            }),
          },
          select: {
            id: true,
            chauffeurApprovalStatus: true,
          },
        });

        if (!chauffeur) {
          throw new BookingChauffeurNotFoundException();
        }

        if (chauffeur.chauffeurApprovalStatus !== ChauffeurApprovalStatus.APPROVED) {
          throw new BookingUpdateNotAllowedException(
            "Only approved chauffeurs can be assigned to a booking",
          );
        }

        const previousChauffeur =
          booking.chauffeurId && booking.chauffeurId !== chauffeur.id
            ? await tx.user.findUnique({
                where: { id: booking.chauffeurId },
                select: { id: true, name: true, email: true, phoneNumber: true },
              })
            : null;

        const updated = await tx.booking.updateMany({
          where: {
            id: booking.id,
            deletedAt: null,
            status: BookingStatus.CONFIRMED,
            paymentStatus: { in: [...ASSIGNABLE_BOOKING_PAYMENT_STATUSES] },
            chauffeurId: booking.chauffeurId,
            car: { ownerId },
          },
          data: {
            chauffeurId: chauffeur.id,
            ...(reconciliation
              ? {
                  startDate: reconciliation.startDate,
                  endDate: reconciliation.endDate,
                  airportScheduleConflictAt: null,
                }
              : {}),
          },
        });

        if (updated.count === 0) {
          throw new BookingUpdateNotAllowedException(
            "Booking changed during assignment. Please retry",
          );
        }

        if (reconciliation) {
          const legDate = new Date(
            Date.UTC(
              reconciliation.startDate.getUTCFullYear(),
              reconciliation.startDate.getUTCMonth(),
              reconciliation.startDate.getUTCDate(),
            ),
          );
          await tx.bookingLeg.update({
            where: { id: reconciliation.legId },
            data: {
              legDate,
              legStartTime: reconciliation.startDate,
              legEndTime: reconciliation.endDate,
            },
          });
        }

        const updatedBooking = await tx.booking.findUniqueOrThrow({
          where: { id: booking.id },
          include: this.bookingDetailsInclude,
        });
        if (booking.chauffeurId !== chauffeur.id) {
          await this.notificationOutboxService.create(
            this.chauffeurAssignedHandler,
            {
              booking: updatedBooking,
              chauffeurId: chauffeur.id,
              previousChauffeur,
            },
            tx,
          );
        }

        return {
          response: sanitizeBookingResponse(updatedBooking, { redactCustomerContacts: true }),
          airportActivation:
            updatedBooking.type === BookingType.AIRPORT_PICKUP &&
            updatedBooking.paymentStatus === PaymentStatus.PAID &&
            !updatedBooking.airportScheduleConflictAt
              ? {
                  bookingId: updatedBooking.id,
                  bookingType: updatedBooking.type,
                  activationAt: (
                    updatedBooking.legs[0]?.legStartTime ?? updatedBooking.startDate
                  ).toISOString(),
                }
              : null,
        };
      });

      if (booking.airportActivation && this.eventEmitter) {
        try {
          await this.eventEmitterReadinessWatcher?.waitUntilReady();
          this.eventEmitter.emit(BOOKING_CONFIRMED_EVENT, booking.airportActivation);
        } catch (error) {
          this.logger.error(
            {
              bookingId,
              error: error instanceof Error ? error.message : String(error),
            },
            "Failed to emit airport activation event after chauffeur assignment",
          );
        }
      }

      return booking.response;
    } catch (error) {
      if (this.bookingReservationService.isChauffeurOverlapConstraintViolation(error)) {
        throw new BookingUpdateNotAllowedException(
          "The selected chauffeur is not available for this booking",
        );
      }
      if (error instanceof BookingException) {
        throw error;
      }

      this.logger.error(
        {
          bookingId,
          ownerId,
          chauffeurId,
          error: error instanceof Error ? error.message : String(error),
          stack: error instanceof Error ? error.stack : undefined,
        },
        "Failed to assign chauffeur to booking",
      );
      throw new BookingUpdateFailedException();
    }
  }

  private async updateBookingInternal(
    bookingId: string,
    userId: string,
    input: UpdateBookingBodyDto,
  ) {
    const currentBooking = await this.getCurrentBookingForUser(bookingId, userId);
    this.bookingModificationPolicyService.assertEditableStatus(currentBooking);

    const { newStartDate, newEndDate } = this.resolveUpdatedDates(currentBooking, input.pickupTime);

    const { newPickupLocation, newReturnLocation } = this.resolveLocationUpdates(
      currentBooking,
      input,
    );
    this.validateUpdatedDates(currentBooking, newStartDate, newEndDate);
    const airportNewEndDate = await this.validateAndResolveAirportLocationUpdate(
      currentBooking,
      input,
      newPickupLocation,
      newReturnLocation,
    );
    const effectiveNewEndDate = newEndDate ?? airportNewEndDate;
    const hasScheduleChange = Boolean(newStartDate || effectiveNewEndDate);
    const scheduleStartDate = newStartDate ?? currentBooking.startDate;
    const scheduleEndDate = effectiveNewEndDate ?? currentBooking.endDate;

    const updateData = {
      ...(newStartDate ? { startDate: newStartDate } : {}),
      ...(effectiveNewEndDate ? { endDate: effectiveNewEndDate } : {}),
      ...(newPickupLocation ? { pickupLocation: newPickupLocation } : {}),
      ...(newReturnLocation ? { returnLocation: newReturnLocation } : {}),
    };

    if (Object.keys(updateData).length === 0) {
      const policyNow = await getDatabaseNow(this.databaseService);
      this.bookingModificationPolicyService.assertCanEdit(currentBooking, policyNow);
      const booking = await this.getBookingDetailsById(currentBooking.id);
      return booking ? this.withModificationEligibility(booking, policyNow) : booking;
    }

    try {
      return await this.databaseService.$transaction(async (tx) => {
        const scheduleTargetOwner = hasScheduleChange
          ? await this.lockCarAndOwnerForScheduleChange(tx, currentBooking.carId)
          : null;

        const lockedBooking = await this.lockEditableBookingState(
          tx,
          bookingId,
          userId,
          currentBooking.startDate,
          currentBooking.endDate,
        );
        if (!lockedBooking) {
          throw new BookingStatusNotModifiableException(
            "edit",
            "Booking state changed during the update. Please retry",
          );
        }
        if (hasScheduleChange) {
          const pendingExtensionLegId = await findPendingExtensionLegId(tx, bookingId);
          if (pendingExtensionLegId) {
            throw new ExtensionPaymentPendingException(pendingExtensionLegId);
          }
        }

        const policyNow = await getDatabaseNow(tx);
        this.bookingModificationPolicyService.assertCanEdit(currentBooking, policyNow);
        if (newStartDate) {
          this.bookingModificationPolicyService.assertWithinWindow(newStartDate, policyNow);
        }
        if (hasScheduleChange && scheduleTargetOwner) {
          await this.validateScheduleChangeAvailability(
            tx,
            { ...currentBooking, chauffeurId: lockedBooking.chauffeurId },
            scheduleTargetOwner,
            scheduleStartDate,
            scheduleEndDate,
          );
        }

        const effectiveStartDate =
          newStartDate && newStartDate < currentBooking.startDate
            ? newStartDate
            : currentBooking.startDate;
        const modificationCutoffAt =
          this.bookingModificationPolicyService.getModificationCutoffAt(effectiveStartDate);
        const updated = await this.updateBookingWithinWindow(tx, {
          bookingId,
          userId,
          currentStartDate: currentBooking.startDate,
          currentEndDate: currentBooking.endDate,
          modificationCutoffAt,
          newStartDate,
          newEndDate: effectiveNewEndDate,
          newPickupLocation,
          newReturnLocation,
        });
        if (!updated) {
          const rejectionNow = await getDatabaseNow(tx);
          this.bookingModificationPolicyService.assertWithinWindow(
            effectiveStartDate,
            rejectionNow,
          );
          throw new BookingStatusNotModifiableException(
            "edit",
            "Booking state changed during the update. Please retry",
          );
        }

        if (newStartDate) {
          const deltaMs = newStartDate.getTime() - currentBooking.startDate.getTime();
          if (deltaMs !== 0) {
            await tx.$executeRaw`
              UPDATE "BookingLeg"
              SET "legStartTime" = "legStartTime" + (${deltaMs} * INTERVAL '1 millisecond'),
                  "legEndTime" = "legEndTime" + (${deltaMs} * INTERVAL '1 millisecond'),
                  "updatedAt" = timezone('UTC', clock_timestamp())
              WHERE "bookingId" = ${bookingId}
            `;
            await tx.$executeRaw`
              UPDATE "Extension"
              SET "extensionStartTime" = "extensionStartTime" + (${deltaMs} * INTERVAL '1 millisecond'),
                  "extensionEndTime" = "extensionEndTime" + (${deltaMs} * INTERVAL '1 millisecond'),
                  "updatedAt" = timezone('UTC', clock_timestamp())
              WHERE "bookingLegId" IN (
                SELECT "id" FROM "BookingLeg" WHERE "bookingId" = ${bookingId}
              )
                AND "status" = 'ACTIVE'
                AND "paymentStatus" = ${PaymentStatus.PAID}::"PaymentStatus"
            `;
          }
        } else if (effectiveNewEndDate) {
          await tx.$executeRaw`
            UPDATE "BookingLeg"
            SET "legEndTime" = ${effectiveNewEndDate},
                "updatedAt" = timezone('UTC', clock_timestamp())
            WHERE "bookingId" = ${bookingId}
          `;
        }

        const updatedBooking = await tx.booking.findUniqueOrThrow({
          where: { id: bookingId },
          include: this.bookingDetailsInclude,
        });
        await this.notificationOutboxService.create(
          this.bookingUpdatedHandler,
          {
            booking: updatedBooking,
            actor: { type: "user", userId },
          },
          tx,
        );
        const responseNow = await getDatabaseNow(tx);
        return this.withModificationEligibility(updatedBooking, responseNow);
      });
    } catch (error) {
      if (this.bookingReservationService.isChauffeurOverlapConstraintViolation(error)) {
        throw new BookingUpdateNotAllowedException(
          "The assigned chauffeur is not available for the updated time",
        );
      }
      if (this.bookingReservationService.isOverlapConstraintViolation(error)) {
        throw new CarNotAvailableException(currentBooking.carId);
      }
      throw error;
    }
  }

  private async updateBookingWithinWindow(
    tx: Prisma.TransactionClient,
    input: BookingWindowedUpdateInput,
  ): Promise<boolean> {
    const assignments = [Prisma.sql`"updatedAt" = timezone('UTC', clock_timestamp())`];
    if (input.newStartDate) {
      assignments.push(Prisma.sql`"startDate" = ${input.newStartDate}`);
    }
    if (input.newEndDate) {
      assignments.push(Prisma.sql`"endDate" = ${input.newEndDate}`);
    }
    if (input.newPickupLocation) {
      assignments.push(Prisma.sql`"pickupLocation" = ${input.newPickupLocation}`);
    }
    if (input.newReturnLocation) {
      assignments.push(Prisma.sql`"returnLocation" = ${input.newReturnLocation}`);
    }

    const rows = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      UPDATE "Booking"
      SET ${Prisma.join(assignments, ", ")}
      WHERE "id" = ${input.bookingId}
        AND "userId" = ${input.userId}
        AND "deletedAt" IS NULL
        AND "status" = ${BookingStatus.CONFIRMED}::"BookingStatus"
        AND "startDate" = ${input.currentStartDate}
        AND "endDate" = ${input.currentEndDate}
        AND clock_timestamp() < ${input.modificationCutoffAt}
      RETURNING "id"
    `);

    return rows.length > 0;
  }

  private async lockEditableBookingState(
    tx: Prisma.TransactionClient,
    bookingId: string,
    userId: string,
    currentStartDate: Date,
    currentEndDate: Date,
  ): Promise<{ id: string; chauffeurId: string | null } | null> {
    const rows = await tx.$queryRaw<Array<{ id: string; chauffeurId: string | null }>>`
      SELECT booking."id", booking."chauffeurId"
      FROM "Booking" AS booking
      WHERE booking."id" = ${bookingId}
        AND booking."userId" = ${userId}
        AND booking."deletedAt" IS NULL
        AND booking."status" = ${BookingStatus.CONFIRMED}::"BookingStatus"
        AND booking."startDate" = ${currentStartDate}
        AND booking."endDate" = ${currentEndDate}
      FOR UPDATE OF booking
    `;

    return rows[0] ?? null;
  }

  private getBookingDetailsById(bookingId: string) {
    return this.databaseService.booking.findUnique({
      where: { id: bookingId },
      include: this.bookingDetailsInclude,
    });
  }

  private resolveLocationUpdates(
    currentBooking: CurrentBookingRecord,
    input: UpdateBookingBodyDto,
  ) {
    const newPickupLocation =
      input.pickupAddress && input.pickupAddress !== currentBooking.pickupLocation
        ? input.pickupAddress
        : undefined;
    const effectivePickupLocation = newPickupLocation ?? currentBooking.pickupLocation;

    const targetReturnLocation = this.resolveTargetReturnLocation(
      input,
      effectivePickupLocation,
      currentBooking.returnLocation,
    );
    const newReturnLocation =
      targetReturnLocation && targetReturnLocation !== currentBooking.returnLocation
        ? targetReturnLocation
        : undefined;

    return { newPickupLocation, newReturnLocation };
  }

  private async getCurrentBookingForUser(
    bookingId: string,
    userId: string,
  ): Promise<CurrentBookingRecord> {
    const currentBooking = await this.databaseService.booking.findFirst({
      where: { id: bookingId, userId, deletedAt: null },
      select: {
        id: true,
        userId: true,
        carId: true,
        chauffeurId: true,
        type: true,
        status: true,
        paymentStatus: true,
        startDate: true,
        endDate: true,
        pickupLocation: true,
        returnLocation: true,
      },
    });

    if (!currentBooking) {
      throw new BookingNotFoundException();
    }

    return currentBooking;
  }

  private async lockCarAndOwnerForScheduleChange(
    tx: Prisma.TransactionClient,
    carId: string,
  ): Promise<{ ownerId: string; isOwnerDriver: boolean }> {
    const carExists = await lockCarRow(tx, carId);
    if (!carExists) {
      throw new CarNotAvailableException(carId);
    }

    const car = await tx.car.findUnique({
      where: { id: carId },
      select: { ownerId: true },
    });
    if (!car) {
      throw new CarNotAvailableException(carId);
    }

    await lockUserRow(tx, car.ownerId);
    const owner = await tx.user.findUnique({
      where: { id: car.ownerId },
      select: { isOwnerDriver: true },
    });
    if (!owner) {
      throw new CarNotAvailableException(carId);
    }
    return { ownerId: car.ownerId, isOwnerDriver: owner.isOwnerDriver };
  }

  private async validateScheduleChangeAvailability(
    tx: Prisma.TransactionClient,
    booking: CurrentBookingRecord,
    scheduleTargetOwner: { ownerId: string; isOwnerDriver: boolean },
    newStartDate: Date,
    newEndDate: Date,
  ): Promise<void> {
    await this.bookingValidationService.checkCarAvailability(
      {
        carId: booking.carId,
        startDate: newStartDate,
        endDate: newEndDate,
        excludeBookingId: booking.id,
      },
      tx,
    );
    await this.assertAssignedChauffeurAvailability(tx, booking, newStartDate, newEndDate);
    await this.assertFleetChauffeurCapacityForUpdate(
      tx,
      {
        bookingId: booking.id,
        ownerId: scheduleTargetOwner.ownerId,
        isOwnerDriver: scheduleTargetOwner.isOwnerDriver,
      },
      newStartDate,
      newEndDate,
    );
  }

  private async assertAssignedChauffeurAvailability(
    tx: Prisma.TransactionClient,
    booking: CurrentBookingRecord,
    startDate: Date,
    endDate: Date,
  ): Promise<void> {
    if (!booking.chauffeurId) {
      return;
    }
    const { bufferedStart, bufferedEnd } = buildBookingConflictQueryInterval({
      startDate,
      endDate,
    });
    const conflict = await tx.booking.findFirst({
      where: {
        id: { not: booking.id },
        chauffeurId: booking.chauffeurId,
        deletedAt: null,
        status: { in: [...BLOCKING_BOOKING_STATUSES] },
        startDate: { lt: bufferedEnd },
        endDate: { gt: bufferedStart },
      },
      select: { id: true },
    });
    if (conflict) {
      throw new BookingUpdateNotAllowedException(
        "The assigned chauffeur is not available for the updated time",
      );
    }
  }

  private async assertFleetChauffeurCapacityForUpdate(
    tx: Prisma.TransactionClient,
    input: {
      bookingId: string;
      ownerId: string;
      isOwnerDriver: boolean;
    },
    startDate: Date,
    endDate: Date,
  ): Promise<void> {
    if (input.isOwnerDriver) {
      return;
    }

    const capacityRows = await tx.$queryRaw<
      Array<{ chauffeurCount: number; occupiedSlotCount: number }>
    >(
      fleetChauffeurCapacityQuery(
        input.ownerId,
        { startDate, endDate },
        { excludeBookingId: input.bookingId },
      ),
    );
    const capacity = readFleetChauffeurCapacity(capacityRows);
    if (capacity.occupiedSlotCount >= capacity.chauffeurCount) {
      throw new BookingUpdateNotAllowedException("No chauffeur is available for the updated time");
    }
  }

  private resolveTargetReturnLocation(
    input: UpdateBookingBodyDto,
    effectivePickupLocation: string,
    currentReturnLocation: string,
  ): string | undefined {
    if (input.sameLocation === true) {
      return effectivePickupLocation;
    }
    if (input.sameLocation === false) {
      return input.dropOffAddress;
    }
    return input.dropOffAddress ?? currentReturnLocation;
  }

  private async validateAndResolveAirportLocationUpdate(
    currentBooking: CurrentBookingRecord,
    input: UpdateBookingBodyDto,
    newPickupLocation?: string,
    newReturnLocation?: string,
  ): Promise<Date | undefined> {
    if (currentBooking.type !== "AIRPORT_PICKUP") {
      return undefined;
    }
    if (newPickupLocation !== undefined) {
      throw new BookingValidationException([
        {
          field: "pickupAddress",
          message: "Pickup address cannot be changed for airport pickup bookings",
        },
      ]);
    }
    if (input.sameLocation === true) {
      throw new BookingValidationException([
        {
          field: "sameLocation",
          message: "Airport pickup bookings require a different drop-off location",
        },
      ]);
    }
    if (!newReturnLocation) {
      return undefined;
    }

    const driveTimeResult = await this.mapsService.calculateAirportTripDuration(newReturnLocation);
    this.bookingValidationService.validateAirportDropOff(driveTimeResult);

    const bufferedDriveMinutes = Math.max(
      1,
      Math.ceil(driveTimeResult.durationMinutes * AIRPORT_PICKUP_DRIVE_TIME_MULTIPLIER),
    );
    const recomputedEndDate = new Date(
      currentBooking.startDate.getTime() + bufferedDriveMinutes * 60 * 1000,
    );

    return recomputedEndDate.getTime() !== currentBooking.endDate.getTime()
      ? recomputedEndDate
      : undefined;
  }

  private validateUpdatedDates(
    currentBooking: CurrentBookingRecord,
    newStartDate?: Date,
    newEndDate?: Date,
  ): void {
    if (!newStartDate || !newEndDate) {
      return;
    }

    this.bookingValidationService.validateDates({
      startDate: newStartDate,
      endDate: newEndDate,
      bookingType: currentBooking.type,
    });
  }

  private resolveUpdatedDates(
    currentBooking: { type: BookingType; startDate: Date; endDate: Date },
    pickupTime?: string,
  ): { newStartDate?: Date; newEndDate?: Date } {
    if (!pickupTime) {
      return {};
    }

    if (currentBooking.type !== "DAY" && currentBooking.type !== "FULL_DAY") {
      throw new BookingValidationException([
        {
          field: "pickupTime",
          message: "Pickup time can only be updated for DAY or FULL_DAY bookings",
        },
      ]);
    }

    const match = /^(1[0-2]|[1-9])(?::([0-5]\d))?\s?(AM|PM)$/i.exec(pickupTime.trim());
    if (!match) {
      throw new BookingValidationException([
        {
          field: "pickupTime",
          message: "Invalid pickup time format. Expected H:MM AM/PM",
        },
      ]);
    }

    let hour = Number.parseInt(match[1], 10);
    const minute = match[2] ? Number.parseInt(match[2], 10) : 0;
    const period = match[3].toUpperCase();

    if (period === "PM" && hour !== 12) {
      hour += 12;
    } else if (period === "AM" && hour === 12) {
      hour = 0;
    }

    const newStartDate = new Date(currentBooking.startDate);
    newStartDate.setHours(hour, minute, 0, 0);

    const deltaMs = newStartDate.getTime() - currentBooking.startDate.getTime();
    const newEndDate = new Date(currentBooking.endDate.getTime() + deltaMs);

    return { newStartDate, newEndDate };
  }

  private withModificationEligibility<T extends BookingModificationPolicyInput>(
    booking: T,
    now: Date,
  ) {
    return {
      ...sanitizeBookingResponse(booking, { redactCustomerContacts: false }),
      ...this.bookingModificationPolicyService.getEligibility(booking, true, now),
    };
  }

  private async loadLockedAssignableBooking(
    tx: Prisma.TransactionClient,
    bookingId: string,
    ownerId: string,
  ) {
    const bookingSelect = {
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
        orderBy: { legStartTime: "asc" as const },
      },
    };
    const initialBooking = await tx.booking.findFirst({
      where: {
        id: bookingId,
        deletedAt: null,
        car: { ownerId },
      },
      select: bookingSelect,
    });

    if (!initialBooking) {
      throw new BookingNotFoundException();
    }
    if (initialBooking.status !== BookingStatus.CONFIRMED) {
      throw new BookingUpdateNotAllowedException(
        "Only confirmed bookings can be assigned a chauffeur",
      );
    }
    if (!isAssignableBookingPaymentStatus(initialBooking.paymentStatus)) {
      throw new BookingUpdateNotAllowedException(
        "This booking cannot be assigned a chauffeur in its current payment state",
      );
    }
    if (!initialBooking.flightId) {
      return initialBooking;
    }

    await tx.$executeRaw`SELECT 1 FROM "Flight" WHERE "id" = ${initialBooking.flightId} FOR UPDATE`;
    const lockedBooking = await tx.booking.findFirst({
      where: { id: bookingId, deletedAt: null, car: { ownerId } },
      select: bookingSelect,
    });
    if (!lockedBooking) {
      throw new BookingNotFoundException();
    }
    if (
      lockedBooking.status !== BookingStatus.CONFIRMED ||
      !isAssignableBookingPaymentStatus(lockedBooking.paymentStatus)
    ) {
      throw new BookingUpdateNotAllowedException("Booking changed during assignment. Please retry");
    }
    return lockedBooking;
  }

  private async prepareAirportConflictReconciliation(
    tx: Prisma.TransactionClient,
    booking: {
      id: string;
      type?: BookingType;
      carId?: string;
      airportScheduleConflictAt?: Date | null;
      flight?: {
        actualArrival: Date | null;
        estimatedArrival: Date | null;
        scheduledArrival: Date;
      } | null;
      legs?: Array<{ id: string; legStartTime: Date; legEndTime: Date }>;
    },
  ): Promise<{ legId: string; startDate: Date; endDate: Date } | null> {
    if (
      booking.type !== BookingType.AIRPORT_PICKUP ||
      !booking.airportScheduleConflictAt ||
      !booking.carId ||
      !booking.flight ||
      !booking.legs ||
      booking.legs.length !== 1
    ) {
      return null;
    }

    await lockCarRow(tx, booking.carId);
    const [leg] = booking.legs;
    const expectedArrival =
      booking.flight.actualArrival ??
      booking.flight.estimatedArrival ??
      booking.flight.scheduledArrival;
    const reconciledStart = calculatePickupActivationTime(expectedArrival);
    const durationMs = leg.legEndTime.getTime() - leg.legStartTime.getTime();
    if (!reconciledStart || durationMs <= 0) {
      return null;
    }

    const reconciledEnd = new Date(reconciledStart.getTime() + durationMs);
    const turnaroundEnd = new Date(reconciledEnd.getTime() + 2 * 60 * 60 * 1000);
    const bufferedStart = new Date(reconciledStart.getTime() - 2 * 60 * 60 * 1000);
    const carConflict = await tx.booking.findFirst({
      where: {
        id: { not: booking.id },
        carId: booking.carId,
        deletedAt: null,
        status: {
          in: [BookingStatus.PENDING, BookingStatus.CONFIRMED, BookingStatus.ACTIVE],
        },
        startDate: { lt: turnaroundEnd },
        endDate: { gt: bufferedStart },
      },
      select: { id: true },
    });
    if (carConflict) {
      return null;
    }

    return {
      legId: leg.id,
      startDate: reconciledStart,
      endDate: reconciledEnd,
    };
  }
}
