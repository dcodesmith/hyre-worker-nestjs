import { Injectable } from "@nestjs/common";
import { BookingStatus, type Payment, PaymentStatus, type Prisma } from "@prisma/client";
import { PinoLogger } from "nestjs-pino";
import {
  DatabaseService,
  lockBookingLegRow,
  lockBookingRow,
  lockCarRow,
  lockExtensionRow,
  lockUserRow,
} from "../database/database.service";
import { BookingExtensionConfirmedHandler } from "../notification/handlers/booking-extension-confirmed.handler";
import { NotificationOutboxService } from "../notification/notification-outbox.service";
import {
  fleetChauffeurCapacityQuery,
  readFleetChauffeurCapacity,
} from "./booking-chauffeur-availability";
import { BookingReservationService } from "./booking-reservation.service";

@Injectable()
export class ExtensionConfirmationService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly logger: PinoLogger,
    private readonly notificationOutboxService: NotificationOutboxService,
    private readonly bookingExtensionConfirmedHandler: BookingExtensionConfirmedHandler,
    private readonly bookingReservationService: BookingReservationService,
  ) {
    this.logger.setContext(ExtensionConfirmationService.name);
  }

  async confirmFromPayment(payment: Payment): Promise<boolean> {
    const extensionId = payment.extensionId;
    if (!extensionId) {
      this.logger.warn(
        {
          paymentId: payment.id,
          txRef: payment.txRef,
        },
        "Payment has no associated extension, skipping confirmation",
      );
      return false;
    }

    const confirmation = await this.databaseService
      .$transaction(async (tx) => {
        const identity = await tx.extension.findUnique({
          where: { id: extensionId },
          select: {
            bookingLegId: true,
            bookingLeg: {
              select: {
                booking: {
                  select: {
                    id: true,
                    carId: true,
                  },
                },
              },
            },
          },
        });
        if (!identity) return null;

        const bookingId = identity.bookingLeg.booking.id;
        const owner = await this.lockCarAndOwnerForConfirmation(
          tx,
          identity.bookingLeg.booking.carId,
        );
        if (!owner) return null;
        if (!(await lockBookingRow(tx, bookingId))) return null;
        if (!(await lockBookingLegRow(tx, identity.bookingLegId))) return null;
        if (!(await lockExtensionRow(tx, extensionId))) return null;

        const currentExtension = await tx.extension.findUnique({
          where: { id: extensionId },
          select: {
            bookingLegId: true,
            extensionEndTime: true,
            extensionStartTime: true,
            paymentId: true,
            paymentStatus: true,
            status: true,
          },
        });
        if (!currentExtension) return null;
        if (
          currentExtension.status === "ACTIVE" &&
          currentExtension.paymentStatus === PaymentStatus.PAID
        ) {
          return currentExtension.paymentId === payment.id
            ? ({ kind: "already-confirmed" } as const)
            : null;
        }

        const parentBooking = await tx.booking.findUnique({
          where: { id: bookingId },
          select: { status: true, startDate: true, endDate: true },
        });
        if (
          !(await this.canActivateExtension(
            tx,
            extensionId,
            currentExtension,
            parentBooking?.status,
          ))
        ) {
          return null;
        }
        if (
          parentBooking &&
          !(await this.hasFleetChauffeurCapacityForExtension(tx, {
            bookingId,
            extensionId,
            paymentId: payment.id,
            ownerId: owner.ownerId,
            isOwnerDriver: owner.isOwnerDriver,
            startDate: parentBooking.startDate,
            currentEndDate: parentBooking.endDate,
            extensionEndTime: currentExtension.extensionEndTime,
          }))
        ) {
          return null;
        }

        const updateResult = await tx.extension.updateMany({
          where: {
            id: extensionId,
            status: { in: ["PENDING", "CANCELLED"] },
            paymentStatus: PaymentStatus.UNPAID,
          },
          data: {
            paymentId: payment.id,
            paymentStatus: PaymentStatus.PAID,
            status: "ACTIVE",
          },
        });

        const extension = await tx.extension.findUnique({
          where: { id: extensionId },
          include: {
            bookingLeg: {
              include: {
                booking: {
                  include: {
                    user: true,
                    car: { include: { owner: true } },
                    chauffeur: true,
                    legs: { include: { extensions: true } },
                  },
                },
              },
            },
          },
        });

        if (!extension) {
          return null;
        }

        if (updateResult.count === 0 && extension.status !== "ACTIVE") {
          return null;
        }

        // Advance legEndTime only if this extension pushes the window forward.
        // Using updateMany with a time guard keeps this safe under concurrent confirmations.
        await tx.bookingLeg.updateMany({
          where: {
            id: extension.bookingLegId,
            legEndTime: { lt: extension.extensionEndTime },
          },
          data: { legEndTime: extension.extensionEndTime },
        });
        const bookingUpdateResult = await tx.booking.updateMany({
          where: {
            id: extension.bookingLeg.booking.id,
            endDate: { lt: extension.extensionEndTime },
          },
          data: { endDate: extension.extensionEndTime },
        });
        if (bookingUpdateResult.count > 0) {
          extension.bookingLeg.booking.endDate = extension.extensionEndTime;
        }

        await this.notificationOutboxService.create(
          this.bookingExtensionConfirmedHandler,
          { extension },
          tx,
        );

        return { kind: "confirmed", extension } as const;
      })
      .catch((error: unknown) => {
        if (this.bookingReservationService.isOverlapConstraintViolation(error)) {
          this.logger.warn(
            { extensionId, paymentId: payment.id },
            "Paid extension could not be activated because its window is no longer available",
          );
          return null;
        }
        throw error;
      });

    if (!confirmation) {
      this.logger.info(
        {
          extensionId: payment.extensionId,
          paymentId: payment.id,
        },
        "Extension is already confirmed or not found, skipping",
      );
      return false;
    }

    if (confirmation.kind === "already-confirmed") {
      return true;
    }

    const { extension: updatedExtension } = confirmation;
    this.logger.info(
      {
        extensionId: updatedExtension.id,
        paymentId: payment.id,
        txRef: payment.txRef,
      },
      "Extension confirmed after payment",
    );

    return true;
  }

  private async canActivateExtension(
    tx: Prisma.TransactionClient,
    extensionId: string,
    extension: {
      bookingLegId: string;
      extensionEndTime: Date;
      extensionStartTime: Date;
      status: string;
    },
    parentStatus: BookingStatus | undefined,
  ): Promise<boolean> {
    if (parentStatus !== BookingStatus.CONFIRMED && parentStatus !== BookingStatus.ACTIVE) {
      return false;
    }
    if (extension.status !== "CANCELLED") return true;

    const replacement = await tx.extension.findFirst({
      where: {
        id: { not: extensionId },
        bookingLegId: extension.bookingLegId,
        extensionStartTime: { lt: extension.extensionEndTime },
        extensionEndTime: { gt: extension.extensionStartTime },
        OR: [
          {
            status: "PENDING",
            paymentStatus: PaymentStatus.UNPAID,
          },
          {
            status: "ACTIVE",
            paymentStatus: PaymentStatus.PAID,
          },
        ],
      },
      select: { id: true },
    });
    return replacement === null;
  }

  private async lockCarAndOwnerForConfirmation(
    tx: Prisma.TransactionClient,
    carId: string,
  ): Promise<{ ownerId: string; isOwnerDriver: boolean } | null> {
    if (!(await lockCarRow(tx, carId))) return null;

    const car = await tx.car.findUnique({
      where: { id: carId },
      select: { ownerId: true },
    });
    if (!car) return null;

    await lockUserRow(tx, car.ownerId);
    const owner = await tx.user.findUnique({
      where: { id: car.ownerId },
      select: { isOwnerDriver: true },
    });
    if (!owner) return null;

    return { ownerId: car.ownerId, isOwnerDriver: owner.isOwnerDriver };
  }

  private async hasFleetChauffeurCapacityForExtension(
    tx: Prisma.TransactionClient,
    input: {
      bookingId: string;
      extensionId: string;
      paymentId: string;
      ownerId: string;
      isOwnerDriver: boolean;
      startDate: Date;
      currentEndDate: Date;
      extensionEndTime: Date;
    },
  ): Promise<boolean> {
    if (input.isOwnerDriver || input.extensionEndTime <= input.currentEndDate) {
      return true;
    }

    const capacityRows = await tx.$queryRaw<
      Array<{ chauffeurCount: number; occupiedSlotCount: number }>
    >(
      fleetChauffeurCapacityQuery(
        input.ownerId,
        { startDate: input.startDate, endDate: input.extensionEndTime },
        { excludeBookingId: input.bookingId },
      ),
    );
    const capacity = readFleetChauffeurCapacity(capacityRows);
    if (capacity.occupiedSlotCount >= capacity.chauffeurCount) {
      this.logger.warn(
        { extensionId: input.extensionId, paymentId: input.paymentId },
        "Paid extension could not be activated because fleet chauffeur capacity is exhausted",
      );
      return false;
    }

    return true;
  }
}
