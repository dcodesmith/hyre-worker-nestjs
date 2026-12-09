import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import {
  type Booking,
  BookingStatus,
  ChauffeurApprovalStatus,
  PaymentStatus,
  Prisma,
} from "@prisma/client";
import { subMinutes } from "date-fns";
import { formatInTimeZone } from "date-fns-tz";
import Decimal from "decimal.js";
import { PinoLogger } from "nestjs-pino";
import { readClientRequest } from "../../common/client-request";
import { toLogError } from "../../common/logging/error-logging.helper";
import type { EnvConfig } from "../../config/env.config";
import { normalizeBookingTimeWindow } from "../../shared/booking-time-window.helper";
import { generateBookingReference } from "../../shared/helper";
import { AddonsException } from "../addons/addons.error";
import { AddonsService } from "../addons/addons.service";
import { resolveHttpAnalyticsChannel } from "../analytics/analytics-channel.helper";
import { ANALYTICS_MARKET } from "../analytics/analytics-event.schema";
import { AnalyticsIngestionService } from "../analytics/analytics-ingestion.service";
import type { AuthSession } from "../auth/guards/session.guard";
import { DatabaseService, lockCarRow, lockUserRow } from "../database/database.service";
import { FlightAwareApiException, FlightAwareException } from "../flightaware/flightaware.error";
import { FlightAwareService } from "../flightaware/flightaware.service";
import { MapsService } from "../maps/maps.service";
import {
  AIRPORT_PICKUP_BUFFER_MINUTES,
  BOOKING_IDEMPOTENCY_RETRY_AFTER_SECONDS,
  BOOKING_PAYMENT_SESSION_DURATION_MS,
  MAX_ACTIVE_PENDING_BOOKING_HOLDS,
} from "./booking.const";
import {
  BookingCreationFailedException,
  BookingException,
  BookingFlightWindowChangedException,
  BookingPaymentSyncFailedException,
  BookingPhoneVerificationRequiredException,
  BookingRequestInProgressException,
  BookingValidationException,
  CarNotAvailableException,
  PaymentIntentFailedException,
  TooManyPendingBookingsException,
} from "./booking.error";
import type {
  BookingCreationContext,
  CalculateBookingFinancialsParams,
  CreateBookingRequest,
  CreateBookingResponse,
  CreateBookingWithPaymentParams,
  CreatePaymentAndSyncParams,
  CustomerDetails,
  FlightDataForBooking,
  ResumeBookingPaymentParams,
  SyncPaymentIntentWithBookingParams,
  ValidateAndGetFlightDataParams,
} from "./booking.interface";
import { BookingCalculationService } from "./booking-calculation.service";
import {
  availableFleetChauffeurWhere,
  fleetChauffeurCapacityQuery,
  readFleetChauffeurCapacity,
} from "./booking-chauffeur-availability";
import { BookingCreationIdempotencyService } from "./booking-creation-idempotency.service";
import { validateCreditsRequireAuthentication } from "./booking-credits.auth";
import { BookingEligibilityService } from "./booking-eligibility.service";
import { BookingLegService } from "./booking-leg.service";
import { buildLegGenerationInput } from "./booking-leg-input.builder";
import { BookingPaymentService } from "./booking-payment.service";
import { createBookingPaymentStatusToken } from "./booking-payment-status-token.helper";
import { BookingPersistenceService } from "./booking-persistence.service";
import { BookingReservationService } from "./booking-reservation.service";
import { BookingValidationService } from "./booking-validation.service";
import type { CreateBookingInput, CreateGuestBookingDto } from "./dto/create-booking.dto";
import { isGuestBooking } from "./dto/create-booking.dto";
import { matchesGuestPhoneVerificationToken } from "./guest-phone-verification-token.helper";

/**
 * Service for orchestrating the complete booking creation flow.
 *
 * This service handles:
 * - Validation (dates, availability, guest email, flight)
 * - Leg generation
 * - Financial calculations
 * - Payment intent creation
 * - Booking record creation
 * - Flight alert setup (for airport pickups)
 * - Referral handling
 */
@Injectable()
export class BookingCreationService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly addonsService: AddonsService,
    private readonly analyticsIngestionService: AnalyticsIngestionService,
    private readonly validationService: BookingValidationService,
    private readonly legService: BookingLegService,
    private readonly calculationService: BookingCalculationService,
    private readonly flightAwareService: FlightAwareService,
    private readonly mapsService: MapsService,
    private readonly eligibilityService: BookingEligibilityService,
    private readonly paymentService: BookingPaymentService,
    private readonly persistenceService: BookingPersistenceService,
    private readonly reservationService: BookingReservationService,
    private readonly idempotencyService: BookingCreationIdempotencyService,
    private readonly configService: ConfigService<EnvConfig, true>,
    private readonly logger: PinoLogger,
  ) {
    this.logger.setContext(BookingCreationService.name);
  }

  /**
   * Create a new booking.
   *
   * @param request - Booking input + session metadata + invocation context
   * @returns Booking ID and checkout URL
   * @throws BookingValidationException for validation errors
   * @throws CarNotFoundException if car not found
   * @throws CarNotAvailableException if car is not available
   * @throws FlightAwareException for flight validation errors (from FlightAware module)
   * @throws PaymentIntentFailedException if payment creation fails
   * @throws BookingCreationFailedException for other errors
   */
  async createBooking(request: CreateBookingRequest): Promise<CreateBookingResponse> {
    const { input, sessionUser, idempotencyKey, context } = request;
    const client = readClientRequest(
      request.requestHeaders,
      this.configService.get("EDGE_CLIENT_SECRET", { infer: true }),
    );
    const analyticsChannel =
      context?.analyticsChannel ?? resolveHttpAnalyticsChannel(request.requestHeaders);
    const normalizedBooking = this.normalizeInput(input);
    this.validationService.validateGuestRequirements(normalizedBooking, sessionUser);
    validateCreditsRequireAuthentication(normalizedBooking.useCredits, sessionUser);
    const customerScope = this.idempotencyService.getCustomerScope(normalizedBooking, sessionUser);
    const requestHash = this.idempotencyService.createRequestHash(
      normalizedBooking,
      context ? { guestContactSource: context.guestContactSource } : undefined,
    );
    const claim = await this.idempotencyService.claim(customerScope, idempotencyKey, requestHash);
    if (claim.kind === "replay") {
      return claim.response;
    }
    if (claim.kind === "resume") {
      return this.resumeBookingPayment({
        idempotencyId: claim.id,
        bookingId: claim.bookingId,
        bookingInput: normalizedBooking,
        sessionUser,
      });
    }

    try {
      await this.ensureAuthenticatedPhoneVerified(sessionUser);
      this.ensureGuestPhoneVerified(normalizedBooking, sessionUser, context);
      this.logger.info(
        {
          carId: normalizedBooking.carId,
          bookingType: normalizedBooking.bookingType,
          startDate: normalizedBooking.startDate.toISOString(),
          endDate: normalizedBooking.endDate.toISOString(),
          isGuest: isGuestBooking(normalizedBooking),
          userId: sessionUser?.id,
        },
        "Starting booking creation",
      );

      if (isGuestBooking(normalizedBooking)) {
        await this.validationService.validateGuestEmail(normalizedBooking);
      }

      let flightData: FlightDataForBooking | null = null;
      if (normalizedBooking.bookingType === "AIRPORT_PICKUP") {
        if (!normalizedBooking.flightNumber || normalizedBooking.sameLocation !== false) {
          throw new BookingValidationException([
            {
              field: normalizedBooking.flightNumber ? "sameLocation" : "flightNumber",
              message: normalizedBooking.flightNumber
                ? "Airport pickup bookings require a different drop-off location"
                : "Flight number is required for AIRPORT_PICKUP bookings",
            },
          ]);
        }
        if (!normalizedBooking.dropOffAddress?.trim()) {
          throw new BookingValidationException([
            {
              field: "dropOffAddress",
              message: "Drop-off address is required for AIRPORT_PICKUP bookings",
            },
          ]);
        }
        flightData = await this.validateAndGetFlightData({
          flightNumber: normalizedBooking.flightNumber,
          pickupDate: normalizedBooking.startDate,
          dropOffAddress: normalizedBooking.dropOffAddress,
          flightDate: normalizedBooking.flightDate,
        });
      }

      const legs = this.legService.generateLegs(
        buildLegGenerationInput({
          bookingType: normalizedBooking.bookingType,
          startDate: normalizedBooking.startDate,
          endDate: normalizedBooking.endDate,
          pickupTime: normalizedBooking.pickupTime,
          flightArrivalTime: flightData?.arrivalTime,
          driveTimeMinutes: flightData?.driveTimeMinutes,
        }),
      );
      if (flightData) {
        const refreshedStartDate = legs[0].legStartTime;
        const refreshedEndDate = legs[legs.length - 1].legEndTime;
        if (
          context?.requireFlightWindowConfirmation &&
          (refreshedStartDate.getTime() !== normalizedBooking.startDate.getTime() ||
            refreshedEndDate.getTime() !== normalizedBooking.endDate.getTime())
        ) {
          throw new BookingFlightWindowChangedException(refreshedStartDate, refreshedEndDate);
        }
        normalizedBooking.startDate = refreshedStartDate;
        normalizedBooking.endDate = refreshedEndDate;
      }
      this.validationService.validateDates({
        startDate: normalizedBooking.startDate,
        endDate: normalizedBooking.endDate,
        bookingType: normalizedBooking.bookingType,
      });
      await this.validationService.checkCarAvailability({
        carId: normalizedBooking.carId,
        startDate: normalizedBooking.startDate,
        endDate: normalizedBooking.endDate,
      });

      const car = await this.persistenceService.fetchCarWithPricing(normalizedBooking.carId);
      const addons = await this.addonsService.resolveBookingAddons(
        normalizedBooking.addonIds,
        normalizedBooking.bookingType,
        legs.length,
      );
      const baseFinancials = await this.calculateFinancials({
        booking: normalizedBooking,
        car,
        legs,
        addons,
        referralDiscountAmount: new Decimal(0),
        userCreditsBalance: new Decimal(0),
      });
      const [preliminaryReferralEligibility, preliminaryReferralCreditBalance] = await Promise.all([
        this.eligibilityService.checkReferralEligibilityForPricing(
          sessionUser,
          baseFinancials.netTotal,
          normalizedBooking.bookingType,
          car.ownerId,
        ),
        normalizedBooking.useCredits > 0
          ? this.eligibilityService.getReferralCreditBalanceForPricing(
              sessionUser,
              baseFinancials.netTotal,
            )
          : Promise.resolve(new Decimal(0)),
      ]);
      const financials =
        preliminaryReferralEligibility.discountAmount.gt(0) ||
        preliminaryReferralCreditBalance.gt(0)
          ? await this.calculateFinancials({
              booking: normalizedBooking,
              car,
              legs,
              addons,
              referralDiscountAmount: preliminaryReferralEligibility.discountAmount,
              userCreditsBalance: preliminaryReferralCreditBalance,
            })
          : baseFinancials;

      this.validationService.validateExpectedPrice(
        normalizedBooking.expectedTotalAmount,
        financials,
      );
      const customerDetails = await this.getCustomerDetails(normalizedBooking, sessionUser);
      const result = await this.createBookingWithPayment({
        idempotencyId: claim.id,
        booking: normalizedBooking,
        sessionUser,
        context,
        legs,
        financials,
        customerDetails,
        flightData,
        preliminaryReferralEligibility,
        client,
        analyticsChannel,
      });

      this.logger.info({ bookingId: result.bookingId }, "Booking created successfully");
      return result;
    } catch (error) {
      await this.releaseIdempotencyClaim(claim.id);
      throw error;
    }
  }

  private normalizeInput(booking: CreateBookingInput): CreateBookingInput {
    const normalizedWindow = normalizeBookingTimeWindow({
      bookingType: booking.bookingType,
      startDate: booking.startDate,
      endDate: booking.endDate,
      pickupTime: booking.pickupTime,
    });

    return {
      ...booking,
      ...(isGuestBooking(booking) ? { guestEmail: booking.guestEmail.trim().toLowerCase() } : {}),
      startDate: normalizedWindow.startDate,
      endDate: normalizedWindow.endDate,
      addonIds: [...booking.addonIds].sort(),
    };
  }

  private async ensureAuthenticatedPhoneVerified(
    sessionUser: AuthSession["user"] | null,
  ): Promise<void> {
    if (!sessionUser) {
      return;
    }

    const user = await this.databaseService.user.findUnique({
      where: { id: sessionUser.id },
      select: { phoneNumber: true, phoneVerifiedAt: true },
    });
    if (!user?.phoneNumber || !user.phoneVerifiedAt) {
      throw new BookingPhoneVerificationRequiredException();
    }
  }

  private ensureGuestPhoneVerified(
    booking: CreateBookingInput,
    sessionUser: AuthSession["user"] | null,
    context: BookingCreationContext | undefined,
  ): void {
    if (
      sessionUser ||
      context?.guestContactSource === "WHATSAPP_AGENT" ||
      (isGuestBooking(booking) &&
        matchesGuestPhoneVerificationToken(
          booking.guestPhoneVerificationToken,
          booking.guestPhone,
          this.configService.get("HMAC_KEY", { infer: true }),
        ))
    ) {
      return;
    }

    throw new BookingPhoneVerificationRequiredException();
  }

  private calculateFinancials({
    booking,
    car,
    legs,
    addons,
    referralDiscountAmount,
    userCreditsBalance,
    tx,
  }: CalculateBookingFinancialsParams) {
    return this.calculationService.calculateBookingCost(
      {
        bookingType: booking.bookingType,
        legs,
        car,
        addons,
        requiresFullTank: booking.requiresFullTank,
        userCreditsBalance,
        creditsToUse: new Decimal(booking.useCredits),
        referralDiscountAmount,
      },
      tx,
    );
  }

  private async resumeBookingPayment({
    idempotencyId,
    bookingId,
    bookingInput,
    sessionUser,
  }: ResumeBookingPaymentParams): Promise<CreateBookingResponse> {
    const booking = await this.databaseService.booking.findUnique({ where: { id: bookingId } });
    if (!booking) {
      throw new BookingCreationFailedException("Idempotent booking could not be recovered.");
    }
    if (booking.paymentIntent) {
      // The marker is persisted before calling Flutterwave. With no checkpointed
      // response, the provider outcome is uncertain, so retrying could create a
      // second checkout. Keep the reservation and let reconciliation resolve it.
      throw new BookingRequestInProgressException(BOOKING_IDEMPOTENCY_RETRY_AFTER_SECONDS);
    }
    const customerDetails = await this.getCustomerDetails(bookingInput, sessionUser);
    return this.createPaymentAndSync({
      idempotencyId,
      createdBooking: booking,
      totalAmount: booking.totalAmount,
      customerDetails,
      callbackUrl: bookingInput.callbackUrl,
      isGuest: sessionUser === null,
    });
  }

  private async releaseIdempotencyClaim(idempotencyId: string): Promise<void> {
    try {
      await this.idempotencyService.release(idempotencyId);
    } catch (error) {
      this.logger.error(
        {
          idempotencyId,
          err: toLogError(error),
        },
        "Failed to release pre-side-effect booking idempotency claim",
      );
    }
  }

  /**
   * Validate flight and get flight data for airport pickup bookings.
   * FlightAwareService throws FlightAwareException if validation fails.
   */
  private async validateAndGetFlightData({
    flightNumber,
    pickupDate,
    dropOffAddress,
    flightDate,
  }: ValidateAndGetFlightDataParams): Promise<FlightDataForBooking> {
    const derivedFlightDate = subMinutes(pickupDate, AIRPORT_PICKUP_BUFFER_MINUTES);
    const pickupDateStr =
      flightDate ?? formatInTimeZone(derivedFlightDate, "Africa/Lagos", "yyyy-MM-dd");

    // Airport pickup search enforces Lagos destination via typed error codes.
    const { flight } = await this.flightAwareService.searchAirportPickupFlight(
      flightNumber,
      pickupDateStr,
      { skipCache: true },
    );

    // Calculate drive time if we have the drop-off address
    let driveTimeMinutes: number | undefined;
    if (dropOffAddress) {
      const driveTimeResult = await this.mapsService.calculateAirportTripDuration(dropOffAddress);
      this.validationService.validateAirportDropOff(driveTimeResult);
      driveTimeMinutes = driveTimeResult.durationMinutes;
    }

    const arrivalTime = new Date(flight.arrivalTime);
    const departureTime = new Date(flight.scheduledDeparture);
    const scheduledArrival = new Date(flight.scheduledArrival);
    const estimatedArrival = flight.estimatedArrival
      ? new Date(flight.estimatedArrival)
      : undefined;
    const actualArrival = flight.actualArrival ? new Date(flight.actualArrival) : undefined;
    if (Number.isNaN(arrivalTime.getTime()) || Number.isNaN(departureTime.getTime())) {
      throw new FlightAwareApiException("FlightAware returned invalid flight timing data");
    }

    return {
      flightId: flight.flightId,
      arrivalTime,
      departureTime,
      scheduledArrival: Number.isNaN(scheduledArrival.getTime()) ? arrivalTime : scheduledArrival,
      estimatedArrival:
        estimatedArrival && !Number.isNaN(estimatedArrival.getTime())
          ? estimatedArrival
          : undefined,
      actualArrival:
        actualArrival && !Number.isNaN(actualArrival.getTime()) ? actualArrival : undefined,
      delayMinutes: flight.delay,
      aircraftType: flight.aircraftType,
      isLive: flight.isLive,
      flightNumber: flight.flightNumber,
      originCode: flight.origin,
      originCodeIATA: flight.originIATA,
      originTimezone: flight.originTimezone,
      originName: flight.originName,
      destinationCode: flight.destination,
      destinationIATA: flight.destinationIATA,
      destinationName: flight.destinationName,
      destinationCity: flight.destinationCity,
      driveTimeMinutes,
    };
  }

  /**
   * Get customer details for payment intent.
   * Uses session user data for authenticated users, or guest booking fields for guests.
   */
  private async getCustomerDetails(
    booking: CreateBookingInput,
    sessionUser: AuthSession["user"] | null,
  ): Promise<CustomerDetails> {
    if (sessionUser) {
      // Fetch phone number from database (not in session)
      const user = await this.databaseService.user.findUnique({
        where: { id: sessionUser.id },
        select: { phoneNumber: true, email: true, name: true },
      });

      if (!user) {
        throw new BookingCreationFailedException("User not found for session");
      }

      return user;
    }

    const guestBooking = booking as CreateGuestBookingDto;

    return {
      email: guestBooking.guestEmail,
      name: guestBooking.guestName,
      phoneNumber: guestBooking.guestPhone,
    };
  }

  private resolveActivePendingHoldScope(
    userId: string | null,
    guestUser: { email: string; phoneNumber: string | null } | null,
  ): { lockKey: string; ownerFilter: Prisma.BookingWhereInput } | null {
    if (userId) {
      return {
        lockKey: `user:${userId}`,
        ownerFilter: { userId },
      };
    }
    if (guestUser?.phoneNumber) {
      return {
        lockKey: `guest-phone:${guestUser.phoneNumber}`,
        ownerFilter: {
          userId: null,
          guestUser: { path: ["phoneNumber"], equals: guestUser.phoneNumber },
        },
      };
    }
    if (guestUser?.email) {
      return {
        lockKey: `guest-email:${guestUser.email}`,
        ownerFilter: {
          userId: null,
          guestUser: { path: ["email"], equals: guestUser.email },
        },
      };
    }
    return null;
  }

  private async acquireBookingHoldCapLock(
    tx: Prisma.TransactionClient,
    lockKey: string,
  ): Promise<void> {
    await tx.$executeRaw`
      SELECT pg_advisory_xact_lock(
        hashtext('__hyre_booking_hold_cap__'::text),
        hashtext(${lockKey}::text)
      )
    `;
  }

  private async assertWithinActivePendingHoldLimit(
    tx: Prisma.TransactionClient,
    scope: { lockKey: string; ownerFilter: Prisma.BookingWhereInput } | null,
  ): Promise<void> {
    if (!scope) {
      return;
    }

    const now = new Date();
    const activePendingCount = await tx.booking.count({
      where: {
        status: BookingStatus.PENDING,
        paymentStatus: PaymentStatus.UNPAID,
        deletedAt: null,
        OR: [{ paymentSessionExpiresAt: null }, { paymentSessionExpiresAt: { gt: now } }],
        ...scope.ownerFilter,
      },
    });

    if (activePendingCount >= MAX_ACTIVE_PENDING_BOOKING_HOLDS) {
      throw new TooManyPendingBookingsException(MAX_ACTIVE_PENDING_BOOKING_HOLDS);
    }
  }

  /**
   * Owner-drivers are the only driver, so the trip holds them immediately.
   * Every other fleet leaves the chauffeur empty. The owner assigns someone
   * after the booking email, once they have confirmed who is actually free.
   * Those fleets still cannot sell more overlapping trips than they have
   * approved chauffeurs.
   */
  private async resolveChauffeurForNewBooking(
    tx: Prisma.TransactionClient,
    ownerId: string,
    booking: CreateBookingInput,
  ): Promise<string | null> {
    const owner = await tx.user.findUnique({
      where: { id: ownerId },
      select: { id: true, isOwnerDriver: true },
    });
    if (!owner) {
      throw new BookingCreationFailedException("Fleet owner not found during booking creation.");
    }

    if (owner.isOwnerDriver) {
      const chauffeur = await tx.user.findFirst({
        where: {
          id: owner.id,
          chauffeurApprovalStatus: ChauffeurApprovalStatus.APPROVED,
          ...availableFleetChauffeurWhere({
            ownerId: owner.id,
            startDate: booking.startDate,
            endDate: booking.endDate,
          }),
        },
        select: { id: true },
      });
      if (!chauffeur) {
        throw new CarNotAvailableException(
          booking.carId,
          "No chauffeur is available for the selected time. Please choose another vehicle or time.",
        );
      }
      return chauffeur.id;
    }

    const capacityRows = await tx.$queryRaw<
      Array<{ chauffeurCount: number; occupiedSlotCount: number }>
    >(
      fleetChauffeurCapacityQuery(ownerId, {
        startDate: booking.startDate,
        endDate: booking.endDate,
      }),
    );
    const capacity = readFleetChauffeurCapacity(capacityRows);
    if (capacity.occupiedSlotCount >= capacity.chauffeurCount) {
      throw new CarNotAvailableException(
        booking.carId,
        "No chauffeur is available for the selected time. Please choose another vehicle or time.",
      );
    }

    return null;
  }

  /**
   * Create the booking record with payment intent.
   *
   * This method separates DB operations from external HTTP calls:
   * 1. Transaction: Verify referral eligibility, create booking record, flight record, and referral reward
   * 2. After commit: Create payment intent (external HTTP call)
   * 3. Compensation: If payment fails, keep booking in UNPAID state and surface payment failure
   *
   * IMPORTANT: Referral eligibility is verified INSIDE the transaction with a fresh DB query
   * and pessimistic locking to prevent race conditions where concurrent requests could
   * all receive the one-time discount.
   */
  private async createBookingWithPayment(
    params: CreateBookingWithPaymentParams,
  ): Promise<CreateBookingResponse> {
    const {
      idempotencyId,
      booking,
      sessionUser,
      context,
      legs,
      financials,
      customerDetails,
      flightData,
      preliminaryReferralEligibility,
      client,
      analyticsChannel,
    } = params;

    const preferredNotificationChannel = this.resolvePreferredNotificationChannel(
      context,
      customerDetails.phoneNumber,
    );

    // Build guest user JSON from customerDetails (if guest booking)
    const guestUser = sessionUser
      ? null
      : {
          email: customerDetails.email,
          name: customerDetails.name,
          phoneNumber: customerDetails.phoneNumber ?? null,
          guestContactSource: context?.guestContactSource ?? "WEB_GUEST_FORM",
          preferredNotificationChannel,
        };

    let createdBooking: Booking;
    let finalizedFinancials = financials;

    const bookingReference = generateBookingReference();

    try {
      createdBooking = await this.databaseService.$transaction(async (tx) => {
        const pendingHoldScope = this.resolveActivePendingHoldScope(
          sessionUser?.id ?? null,
          guestUser,
        );
        if (pendingHoldScope) {
          await this.acquireBookingHoldCapLock(tx, pendingHoldScope.lockKey);
        }
        const carExists = await lockCarRow(tx, booking.carId);
        if (!carExists) {
          throw new BookingCreationFailedException("Car not found during booking creation.");
        }
        await this.validationService.checkCarAvailability(
          {
            carId: booking.carId,
            startDate: booking.startDate,
            endDate: booking.endDate,
          },
          tx,
        );
        const freshCar = await this.persistenceService.fetchCarWithPricing(booking.carId, tx);
        await lockUserRow(tx, freshCar.ownerId);
        const chauffeurId = await this.resolveChauffeurForNewBooking(tx, freshCar.ownerId, booking);
        const verifiedAddons = await this.addonsService.resolveBookingAddons(
          booking.addonIds,
          booking.bookingType,
          legs.length,
          tx,
        );
        const transactionBaseFinancials = await this.calculateFinancials({
          booking,
          car: freshCar,
          legs,
          addons: verifiedAddons,
          referralDiscountAmount: new Decimal(0),
          userCreditsBalance: new Decimal(0),
          tx,
        });

        const verifiedReferralEligibility = sessionUser
          ? await this.eligibilityService.verifyAndReserveReferralDiscountInTransaction(
              tx,
              sessionUser.id,
              preliminaryReferralEligibility,
              transactionBaseFinancials.netTotal,
              booking.bookingType,
              freshCar.ownerId,
            )
          : preliminaryReferralEligibility;
        const verifiedReferralCreditBalance = sessionUser
          ? await this.eligibilityService.verifyReferralCreditBalanceInTransaction(
              tx,
              sessionUser.id,
              booking.useCredits,
              transactionBaseFinancials.netTotal,
            )
          : new Decimal(0);

        const recalculatedFinancials = await this.calculateFinancials({
          booking,
          car: freshCar,
          legs,
          addons: verifiedAddons,
          referralDiscountAmount: verifiedReferralEligibility.discountAmount,
          userCreditsBalance: verifiedReferralCreditBalance,
          tx,
        });
        const appliedReferralEligibility =
          verifiedReferralEligibility.eligible &&
          recalculatedFinancials.referralDiscountAmount.gt(0)
            ? {
                ...verifiedReferralEligibility,
                discountAmount: recalculatedFinancials.referralDiscountAmount,
              }
            : {
                eligible: false,
                referrerUserId: null,
                discountAmount: new Decimal(0),
                rewardAmount: new Decimal(0),
              };

        const referralEligibilityChanged =
          appliedReferralEligibility.eligible !== preliminaryReferralEligibility.eligible ||
          appliedReferralEligibility.referrerUserId !==
            preliminaryReferralEligibility.referrerUserId ||
          !appliedReferralEligibility.discountAmount.eq(
            preliminaryReferralEligibility.discountAmount,
          ) ||
          !appliedReferralEligibility.rewardAmount.eq(preliminaryReferralEligibility.rewardAmount);

        if (referralEligibilityChanged) {
          this.logger.warn(
            {
              bookingReference,
              userId: sessionUser?.id,
              previousDiscountAmount: preliminaryReferralEligibility.discountAmount.toString(),
              updatedDiscountAmount: appliedReferralEligibility.discountAmount.toString(),
              previousRewardAmount: preliminaryReferralEligibility.rewardAmount.toString(),
              updatedRewardAmount: appliedReferralEligibility.rewardAmount.toString(),
            },
            "Referral eligibility changed during booking transaction",
          );
        }

        this.validationService.validateExpectedPrice(
          booking.expectedTotalAmount,
          recalculatedFinancials,
        );
        finalizedFinancials = recalculatedFinancials;

        await this.assertWithinActivePendingHoldLimit(tx, pendingHoldScope);

        const flightRecordId = await this.persistenceService.createFlightRecordIfNeeded(
          tx,
          booking,
          flightData,
        );

        const bookingRecord = await this.persistenceService.createBookingRecord(tx, {
          bookingReference,
          car: freshCar,
          chauffeurId,
          userId: sessionUser?.id ?? null,
          guestUser,
          booking,
          financials: finalizedFinancials,
          referralEligibility: appliedReferralEligibility,
          flightRecordId,
          legs,
          client,
        });

        await this.analyticsIngestionService.createBookingRequested(
          {
            actorUserId: sessionUser?.id ?? null,
            bookingId: bookingRecord.id,
            channel: analyticsChannel,
            occurredAt: bookingRecord.createdAt,
            searchId: booking.searchId ?? null,
            payload: {
              bookingType: booking.bookingType,
              startDate: booking.startDate.toISOString(),
              endDate: booking.endDate.toISOString(),
              carId: freshCar.id,
              vehicleType: freshCar.vehicleType,
              serviceTier: freshCar.serviceTier,
              amount: finalizedFinancials.totalAmount.toFixed(2),
              currency: "NGN",
              market: ANALYTICS_MARKET,
            },
          },
          tx,
        );

        // Create pending referral reward record for the reserved discount.
        await this.eligibilityService.createReferralRewardIfEligible(
          tx,
          bookingRecord.id,
          appliedReferralEligibility,
          sessionUser?.id ?? null,
        );
        await tx.booking.update({
          where: { id: bookingRecord.id },
          data: { paymentIntent: bookingRecord.id },
        });
        await this.idempotencyService.attachBooking(tx, idempotencyId, bookingRecord.id);

        return { ...bookingRecord, paymentIntent: bookingRecord.id };
      });
    } catch (error) {
      // Re-throw domain-specific exceptions (includes ReferralDiscountNoLongerAvailableException)
      if (
        error instanceof BookingException ||
        error instanceof FlightAwareException ||
        error instanceof AddonsException
      ) {
        throw error;
      }
      if (this.reservationService.isOverlapConstraintViolation(error)) {
        throw new CarNotAvailableException(booking.carId);
      }

      this.logger.error(
        {
          bookingReference,
          err: toLogError(error),
        },
        "Booking creation transaction failed",
      );

      throw new BookingCreationFailedException();
    }

    return this.createPaymentAndSync({
      idempotencyId,
      createdBooking,
      totalAmount: finalizedFinancials.totalAmount,
      customerDetails,
      callbackUrl: booking.callbackUrl,
      isGuest: sessionUser === null,
    });
  }

  private resolvePreferredNotificationChannel(
    context: BookingCreationContext | undefined,
    phoneNumber: string | null | undefined,
  ): "WHATSAPP_ONLY" | "EMAIL_AND_WHATSAPP" | "EMAIL_ONLY" {
    if (context?.guestContactSource === "WHATSAPP_AGENT") {
      return "WHATSAPP_ONLY";
    }
    if (phoneNumber) {
      return "EMAIL_AND_WHATSAPP";
    }
    return "EMAIL_ONLY";
  }

  private async createPaymentAndSync({
    idempotencyId,
    createdBooking,
    totalAmount,
    customerDetails,
    callbackUrl,
    isGuest = false,
  }: CreatePaymentAndSyncParams): Promise<CreateBookingResponse> {
    try {
      const paymentResult = await this.paymentService.createPaymentIntent(
        createdBooking,
        totalAmount,
        customerDetails,
        callbackUrl,
      );
      const reservationExpiresAt = new Date(Date.now() + BOOKING_PAYMENT_SESSION_DURATION_MS);
      const paymentStatusCredential = isGuest
        ? createBookingPaymentStatusToken(
            createdBooking.id,
            this.configService.get("SESSION_SECRET", { infer: true }),
          )
        : null;
      const response: CreateBookingResponse = {
        bookingId: createdBooking.id,
        txRef: paymentResult.paymentIntentId,
        checkoutUrl: paymentResult.checkoutUrl,
        totalAmount: totalAmount.toNumber(),
        currency: "NGN",
        bookingStatus: createdBooking.status,
        reservationExpiresAt: reservationExpiresAt.toISOString(),
        ...(paymentStatusCredential ? { paymentStatusToken: paymentStatusCredential.token } : {}),
      };
      await this.syncPaymentIntentWithBooking({
        idempotencyId,
        bookingId: createdBooking.id,
        paymentIntentId: paymentResult.paymentIntentId,
        reservationExpiresAt,
        paymentStatusTokenHash: paymentStatusCredential?.tokenHash ?? null,
        response,
      });
      return response;
    } catch (error) {
      if (
        error instanceof BookingPaymentSyncFailedException ||
        error instanceof BookingCreationFailedException
      ) {
        throw error;
      }

      await this.handlePaymentFailureCompensation(createdBooking, error);

      if (error instanceof PaymentIntentFailedException) {
        throw error;
      }
      throw new PaymentIntentFailedException();
    }
  }

  private async handlePaymentFailureCompensation(booking: Booking, originalError: unknown) {
    // Step 3: Compensation - keep booking in unpaid state if payment creation fails
    this.logger.warn(
      {
        bookingId: booking.id,
        bookingReference: booking.bookingReference,
        err: toLogError(originalError),
      },
      "Payment intent failed, keeping booking in UNPAID state",
    );

    try {
      await this.persistenceService.markBookingUnpaid(booking.id);
    } catch (markUnpaidError) {
      this.logger.error(
        {
          bookingId: booking.id,
          bookingReference: booking.bookingReference,
          err: toLogError(markUnpaidError),
        },
        "Failed to mark booking as UNPAID after payment failure",
      );

      throw new BookingCreationFailedException(
        "Payment failed and compensation failed to mark booking as UNPAID.",
      );
    }
  }

  private async syncPaymentIntentWithBooking({
    idempotencyId,
    bookingId,
    paymentIntentId,
    reservationExpiresAt,
    paymentStatusTokenHash,
    response,
  }: SyncPaymentIntentWithBookingParams): Promise<void> {
    try {
      await this.idempotencyService.checkpointPaymentResult({
        idempotencyId,
        bookingId,
        paymentIntentId,
        reservationExpiresAt,
        paymentStatusTokenHash,
        response,
      });
      await this.idempotencyService.complete(idempotencyId);
    } catch (updateError) {
      this.logger.error(
        {
          bookingId,
          paymentIntentId,
          err: toLogError(updateError),
        },
        "Payment created but booking update failed; manual reconciliation required",
      );
      throw new BookingPaymentSyncFailedException();
    }
  }
}
