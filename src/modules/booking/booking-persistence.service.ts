import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Cron } from "@nestjs/schedule";
import {
  Booking,
  BookingReferralStatus,
  BookingStatus,
  CarApprovalStatus,
  FleetOwnerStatus,
  FlightStatus,
  PaymentStatus,
  Prisma,
} from "@prisma/client";
import Decimal from "decimal.js";
import type { ClientRequestContext } from "../../common/client-request";
import { observeBackgroundOperation } from "../../common/observability/background-operation";
import type { EnvConfig } from "../../config/env.config";
import { DatabaseService } from "../database/database.service";
import {
  BOOKING_CLIENT_CONTEXT_RETENTION_MS,
  BOOKING_PAYMENT_SESSION_DURATION_MS,
} from "./booking.const";
import {
  BookingCreationFailedException,
  CarNotAvailableException,
  CarNotFoundException,
} from "./booking.error";
import type {
  BookingCar,
  CarWithPricing,
  FlightDataForBooking,
  GeneratedLeg,
  ReferralEligibility,
} from "./booking.interface";
import type { BookingFinancials } from "./booking-calculation.interface";
import type { CreateBookingInput } from "./dto/create-booking.dto";

type FlightRecordWriter = {
  flight: {
    findFirst?(args: Prisma.FlightFindFirstArgs): Promise<{
      id: string;
      flightAwareFlightId: string | null;
      isLive: boolean;
    } | null>;
    upsert(args: Prisma.FlightUpsertArgs): Promise<{ id: string }>;
    updateMany(args: Prisma.FlightUpdateManyArgs): Promise<{ count: number }>;
  };
};

@Injectable()
export class BookingPersistenceService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly configService: ConfigService<EnvConfig>,
  ) {}

  async fetchCarWithPricing(carId: string, tx?: Prisma.TransactionClient): Promise<BookingCar> {
    const reader = tx ?? this.databaseService;
    const car = await reader.car.findUnique({
      where: { id: carId },
      select: {
        id: true,
        ownerId: true,
        approvalStatus: true,
        owner: {
          select: {
            fleetOwnerStatus: true,
            hasOnboarded: true,
          },
        },
        serviceTier: true,
        vehicleType: true,
        dayRate: true,
        nightRate: true,
        fullDayRate: true,
        airportPickupRate: true,
        fuelUpgradeRate: true,
        pricingIncludesFuel: true,
      },
    });

    if (!car) {
      throw new CarNotFoundException(carId);
    }

    if (
      car.approvalStatus !== CarApprovalStatus.APPROVED ||
      car.owner.fleetOwnerStatus !== FleetOwnerStatus.APPROVED ||
      !car.owner.hasOnboarded
    ) {
      throw new CarNotAvailableException(carId, "This vehicle is not available for booking");
    }

    const { approvalStatus: _approvalStatus, owner: _owner, ...bookingCar } = car;
    return bookingCar;
  }

  async markBookingUnpaid(bookingId: string): Promise<void> {
    await this.databaseService.booking.updateMany({
      where: { id: bookingId, paymentStatus: { not: PaymentStatus.PAID } },
      data: { paymentStatus: PaymentStatus.UNPAID },
    });
  }

  async createFlightRecordIfNeeded(
    tx: FlightRecordWriter,
    booking: CreateBookingInput,
    flightData: FlightDataForBooking | null,
  ): Promise<string | null> {
    if (!flightData || booking.bookingType !== "AIRPORT_PICKUP") {
      return null;
    }

    const normalizedFlightNumber = flightData.flightNumber.toUpperCase();
    const flightDateOnly = new Date(
      Date.UTC(
        flightData.departureTime.getUTCFullYear(),
        flightData.departureTime.getUTCMonth(),
        flightData.departureTime.getUTCDate(),
      ),
    );
    const scheduledArrival = flightData.scheduledArrival ?? flightData.arrivalTime;
    const defaultDestinationCode =
      this.configService.get("DEFAULT_DESTINATION_CODE", { infer: true }) ?? "DNMM";

    const existing = tx.flight.findFirst
      ? await tx.flight.findFirst({
          where: {
            OR: [
              { flightAwareFlightId: flightData.flightId },
              { flightNumber: normalizedFlightNumber, flightDate: flightDateOnly },
            ],
          },
          select: { id: true, flightAwareFlightId: true, isLive: true },
        })
      : null;

    if (existing) {
      await this.enrichExistingFlightRecord(tx, existing, flightData, flightDateOnly);
      return existing.id;
    }

    const flightRecord = await tx.flight.upsert({
      where: {
        flightNumber_flightDate: {
          flightNumber: normalizedFlightNumber,
          flightDate: flightDateOnly,
        },
      },
      create: {
        flightNumber: normalizedFlightNumber,
        flightDate: flightDateOnly,
        flightAwareFlightId: flightData.flightId,
        originCode: flightData.originCode ?? "UNKNOWN",
        originCodeIATA: flightData.originCodeIATA,
        originTimezone: flightData.originTimezone,
        originName: flightData.originName,
        destinationCode: flightData.destinationCode ?? defaultDestinationCode,
        destinationCodeIATA: flightData.destinationIATA,
        destinationName: flightData.destinationName,
        destinationCity: flightData.destinationCity,
        scheduledDeparture: flightData.departureTime,
        scheduledArrival,
        estimatedArrival: flightData.estimatedArrival,
        actualArrival: flightData.actualArrival,
        delayMinutes: flightData.delayMinutes,
        aircraftType: flightData.aircraftType,
        isLive: flightData.isLive ?? false,
        status: FlightStatus.SCHEDULED,
        alertEnabled: false,
      },
      update: {},
      select: { id: true },
    });
    await tx.flight.updateMany({
      where: {
        id: flightRecord.id,
        scheduledDeparture: null,
      },
      data: {
        flightDate: flightDateOnly,
        scheduledDeparture: flightData.departureTime,
        originTimezone: flightData.originTimezone,
      },
    });

    return flightRecord.id;
  }

  async createBookingRecord(
    tx: Prisma.TransactionClient,
    params: {
      bookingReference: string;
      car: CarWithPricing;
      chauffeurId: string | null;
      userId: string | null;
      guestUser: {
        email: string;
        name: string;
        phoneNumber: string | null;
        guestContactSource: "WEB_GUEST_FORM" | "WHATSAPP_AGENT";
        preferredNotificationChannel: "EMAIL_AND_WHATSAPP" | "EMAIL_ONLY" | "WHATSAPP_ONLY";
      } | null;
      booking: CreateBookingInput;
      financials: BookingFinancials;
      referralEligibility: ReferralEligibility;
      flightRecordId: string | null;
      legs: GeneratedLeg[];
      client: ClientRequestContext;
    },
  ): Promise<Booking> {
    const data = this.buildBookingData(params);
    return tx.booking.create({ data });
  }

  private buildBookingData(params: {
    bookingReference: string;
    car: CarWithPricing;
    chauffeurId: string | null;
    userId: string | null;
    guestUser: {
      email: string;
      name: string;
      phoneNumber: string | null;
      guestContactSource: "WEB_GUEST_FORM" | "WHATSAPP_AGENT";
      preferredNotificationChannel: "EMAIL_AND_WHATSAPP" | "EMAIL_ONLY" | "WHATSAPP_ONLY";
    } | null;
    booking: CreateBookingInput;
    financials: BookingFinancials;
    referralEligibility: ReferralEligibility;
    flightRecordId: string | null;
    legs: GeneratedLeg[];
    client: ClientRequestContext;
  }) {
    const {
      bookingReference,
      car,
      chauffeurId,
      userId,
      guestUser,
      booking,
      financials,
      referralEligibility,
      flightRecordId,
      legs,
      client,
    } = params;

    if (!financials.numberOfLegs) {
      throw new BookingCreationFailedException(
        "Cannot create booking: number of legs must be greater than zero",
      );
    }

    return {
      bookingReference,
      carId: car.id,
      userId,
      guestUser,
      type: booking.bookingType,
      status: BookingStatus.PENDING,
      paymentStatus: PaymentStatus.UNPAID,
      paymentSessionExpiresAt: new Date(Date.now() + BOOKING_PAYMENT_SESSION_DURATION_MS),
      chauffeurId,
      startDate: booking.startDate,
      endDate: booking.endDate,
      pickupLocation: booking.pickupAddress,
      returnLocation:
        booking.sameLocation === false ? booking.dropOffAddress : booking.pickupAddress,
      specialRequests: booking.specialRequests ?? null,
      flightNumber: booking.flightNumber ?? null,
      ipAddress: client.ipAddress,
      userAgent: client.userAgent,
      country: client.country,
      flightId: flightRecordId,
      totalAmount: financials.totalAmount,
      netTotal: financials.netTotal,
      fuelUpgradeCost: financials.fuelUpgradeCost.gt(0) ? financials.fuelUpgradeCost : null,
      platformCustomerServiceFeeRatePercent: financials.platformCustomerServiceFeeRatePercent,
      platformCustomerServiceFeeAmount: financials.platformCustomerServiceFeeAmount,
      subtotalBeforeVat: financials.subtotalAfterDiscounts,
      vatRatePercent: financials.vatRatePercent,
      vatAmount: financials.vatAmount,
      platformFleetOwnerCommissionRatePercent: financials.platformFleetOwnerCommissionRatePercent,
      platformFleetOwnerCommissionAmount: financials.platformFleetOwnerCommissionAmount,
      fleetOwnerPayoutAmountNet: financials.fleetOwnerPayoutAmountNet,
      referralReferrerUserId: referralEligibility.eligible
        ? referralEligibility.referrerUserId
        : null,
      referralDiscountAmount: financials.referralDiscountAmount,
      referralStatus: referralEligibility.eligible
        ? BookingReferralStatus.RESERVED
        : BookingReferralStatus.NONE,
      referralCreditsUsed: financials.creditsUsed,
      referralCreditsReserved: financials.creditsUsed,
      addons: {
        create: financials.addons.map((addon) => ({
          addonId: addon.id,
          code: addon.code,
          name: addon.name,
          pricingUnit: addon.pricingUnit,
          financialTreatment: addon.financialTreatment,
          unitPrice: addon.unitPrice,
          quantity: addon.quantity,
          totalPrice: addon.totalPrice,
        })),
      },
      legs: this.buildBookingLegsData({ legs, financials }),
    };
  }

  private buildBookingLegsData(params: { legs: GeneratedLeg[]; financials: BookingFinancials }) {
    const { legs, financials } = params;
    if (legs.length !== financials.legPrices.length) {
      throw new BookingCreationFailedException(
        `Cannot create booking: legs/legPrices mismatch (${legs.length} vs ${financials.legPrices.length})`,
      );
    }

    if (financials.numberOfLegs !== legs.length) {
      throw new BookingCreationFailedException(
        `Cannot create booking: financials.numberOfLegs (${financials.numberOfLegs}) does not match legs.length (${legs.length})`,
      );
    }

    const numberOfLegs = financials.numberOfLegs;
    const commissionPerLeg = financials.platformFleetOwnerCommissionAmount.div(numberOfLegs);
    const netPerLeg = financials.netTotal.div(numberOfLegs);
    const fleetOwnerAddonPerLeg = financials.addons
      .filter((addon) => addon.financialTreatment === "FLEET_OWNER")
      .reduce((sum, addon) => sum.add(addon.totalPrice), new Decimal(0))
      .div(numberOfLegs);
    const earningsPerLeg = netPerLeg.sub(commissionPerLeg).add(fleetOwnerAddonPerLeg);

    return {
      create: legs.map((leg, index) => ({
        legDate: leg.legDate,
        legStartTime: leg.legStartTime,
        legEndTime: leg.legEndTime,
        totalDailyPrice: financials.legPrices[index]?.price ?? new Decimal(0),
        itemsNetValueForLeg: netPerLeg,
        platformCommissionRateOnLeg: financials.platformFleetOwnerCommissionRatePercent,
        platformCommissionAmountOnLeg: commissionPerLeg,
        fleetOwnerEarningForLeg: earningsPerLeg,
      })),
    };
  }

  @Cron("30 3 * * *")
  async clearExpiredClientContext(): Promise<number> {
    return observeBackgroundOperation(
      "BookingPersistenceService.clearExpiredClientContext",
      "scheduler",
      () => this.deleteExpiredClientContext(),
    );
  }

  private async deleteExpiredClientContext(): Promise<number> {
    const cutoff = new Date(Date.now() - BOOKING_CLIENT_CONTEXT_RETENTION_MS);
    const result = await this.databaseService.booking.updateMany({
      where: {
        OR: [{ endDate: { lt: cutoff } }, { cancelledAt: { lt: cutoff } }],
        AND: {
          OR: [
            { ipAddress: { not: null } },
            { userAgent: { not: null } },
            { country: { not: null } },
          ],
        },
      },
      data: { ipAddress: null, userAgent: null, country: null },
    });
    return result.count;
  }

  private isSyntheticFlightAwareId(flightId: string): boolean {
    return /^[A-Z0-9]+-\d+$/i.test(flightId);
  }

  private async enrichExistingFlightRecord(
    tx: FlightRecordWriter,
    existing: { id: string; flightAwareFlightId: string; isLive: boolean },
    flightData: FlightDataForBooking,
    flightDateOnly: Date,
  ): Promise<void> {
    if (flightData.isLive && !existing.isLive) {
      await tx.flight.updateMany({
        where: { id: existing.id, isLive: false },
        data: {
          flightAwareFlightId: flightData.flightId,
          isLive: true,
          ...(flightData.estimatedArrival ? { estimatedArrival: flightData.estimatedArrival } : {}),
          ...(flightData.actualArrival ? { actualArrival: flightData.actualArrival } : {}),
          ...(flightData.delayMinutes !== undefined
            ? { delayMinutes: flightData.delayMinutes }
            : {}),
          ...(flightData.aircraftType ? { aircraftType: flightData.aircraftType } : {}),
        },
      });
    } else {
      if (
        flightData.isLive &&
        existing.flightAwareFlightId !== flightData.flightId &&
        this.isSyntheticFlightAwareId(existing.flightAwareFlightId) &&
        !this.isSyntheticFlightAwareId(flightData.flightId)
      ) {
        await tx.flight.updateMany({
          where: { id: existing.id, flightAwareFlightId: existing.flightAwareFlightId },
          data: { flightAwareFlightId: flightData.flightId },
        });
      }
      await this.backfillMissingFlightFields(tx, existing.id, flightData);
    }

    await tx.flight.updateMany({
      where: { id: existing.id, scheduledDeparture: null },
      data: {
        flightDate: flightDateOnly,
        scheduledDeparture: flightData.departureTime,
        originTimezone: flightData.originTimezone,
      },
    });
  }

  private async backfillMissingFlightFields(
    tx: FlightRecordWriter,
    flightId: string,
    flightData: FlightDataForBooking,
  ): Promise<void> {
    if (flightData.estimatedArrival) {
      await tx.flight.updateMany({
        where: { id: flightId, estimatedArrival: null },
        data: { estimatedArrival: flightData.estimatedArrival },
      });
    }
    if (flightData.actualArrival) {
      await tx.flight.updateMany({
        where: { id: flightId, actualArrival: null },
        data: { actualArrival: flightData.actualArrival },
      });
    }
    if (flightData.aircraftType) {
      await tx.flight.updateMany({
        where: { id: flightId, aircraftType: null },
        data: { aircraftType: flightData.aircraftType },
      });
    }
  }
}
