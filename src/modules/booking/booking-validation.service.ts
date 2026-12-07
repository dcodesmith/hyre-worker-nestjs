import { Injectable } from "@nestjs/common";
import { CarApprovalStatus, FleetOwnerStatus, Prisma, Status } from "@prisma/client";
import { isSameDay } from "date-fns";
import Decimal from "decimal.js";
import { PinoLogger } from "nestjs-pino";
import type { FieldError } from "src/common/errors/problem-details.interface";
import { maskEmail } from "src/shared/helper";
import { buildBookingConflictQueryInterval } from "../../shared/availability-buffer.helper";
import { DatabaseService } from "../database/database.service";
import { LAGOS_VIEWPORT_BOUNDS, MAX_AIRPORT_PICKUP_DRIVE_TIME_MINUTES } from "../maps/maps.const";
import type { DriveTimeResult, LatLng } from "../maps/maps.interface";
import {
  AIRPORT_PICKUP_MIN_ADVANCE_MS,
  BLOCKING_BOOKING_STATUSES,
  DAY_END_HOUR,
  DAY_START_HOUR,
  FULL_DAY_END_HOUR,
  FULL_DAY_START_HOUR,
  PRICE_TOLERANCE,
  SAME_DAY_BOOKING_CUTOFF_HOUR,
} from "./booking.const";
import {
  BookingPriceChangedException,
  BookingValidationException,
  CarNotAvailableException,
  CarNotFoundException,
} from "./booking.error";
import type { CarAvailabilityInput, DateValidationInput } from "./booking.interface";
import type { BookingFinancials } from "./booking-calculation.interface";
import { BookingPricingPreviewService } from "./booking-pricing-preview.service";
import type { CreateBookingInput } from "./dto/create-booking.dto";
import { isGuestBooking } from "./dto/create-booking.dto";

/**
 * Service for validating booking creation requests.
 *
 * This service handles:
 * - Date/time validation (past bookings, same-day rules, airport lead time)
 * - Car availability checking with buffer zones
 * - Guest email validation (prevent duplicate accounts)
 * - Price validation (client vs server calculation)
 */
@Injectable()
export class BookingValidationService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly logger: PinoLogger,
  ) {
    this.logger.setContext(BookingValidationService.name);
  }

  /**
   * Validate booking dates and times based on business rules.
   *
   * Rules:
   * - End date must be >= start date (already validated in DTO)
   * - Cannot book in the past
   * - Airport pickup: minimum 1-hour advance notice
   * - Same-day DAY bookings: not allowed after 11 AM
   *
   * @param input - Date validation input
   * @throws BookingValidationException if any date rules are violated
   */
  validateDates(input: DateValidationInput): void {
    const now = new Date();
    const errors: FieldError[] = [
      ...this.validateDateOrder(input.startDate, input.endDate),
      ...(input.bookingType === "AIRPORT_PICKUP"
        ? this.validateAirportPickupAdvanceNotice(input.startDate, now)
        : this.validateNonAirportDates(input.startDate, input.bookingType, now)),
    ];

    if (errors.length > 0) {
      throw new BookingValidationException(errors);
    }
  }

  private validateDateOrder(startDate: Date, endDate: Date): FieldError[] {
    if (endDate > startDate) {
      return [];
    }

    return [
      {
        field: "endDate",
        message: "End date must be after start date",
      },
    ];
  }

  private validateAirportPickupAdvanceNotice(startDate: Date, now: Date): FieldError[] {
    const oneHourFromNow = new Date(now.getTime() + AIRPORT_PICKUP_MIN_ADVANCE_MS);
    if (startDate >= oneHourFromNow) {
      return [];
    }

    return [
      {
        field: "startDate",
        message: "Airport pickup bookings require at least 1 hour advance notice",
      },
    ];
  }

  private validateNonAirportDates(
    startDate: Date,
    bookingType: DateValidationInput["bookingType"],
    now: Date,
  ): FieldError[] {
    const errors: FieldError[] = [];
    if (startDate < now) {
      errors.push({
        field: "startDate",
        message: "Booking start time cannot be in the past",
      });
    }

    this.validateBookingTypeStartWindow(startDate, bookingType, errors);

    if (bookingType === "DAY" && isSameDay(startDate, now) && this.isAfterSameDayCutoff(now)) {
      errors.push({
        field: "startDate",
        message: "Same-day DAY bookings cannot be made after 11 AM",
      });
    }

    return errors;
  }

  private validateBookingTypeStartWindow(
    startDate: Date,
    bookingType: DateValidationInput["bookingType"],
    errors: FieldError[],
  ): void {
    if (
      bookingType === "DAY" &&
      !this.isTimeWithinWindow(startDate, {
        startHour: DAY_START_HOUR,
        startMinute: 0,
        endHour: DAY_END_HOUR,
        endMinute: 0,
      })
    ) {
      errors.push({
        field: "startDate",
        message: "DAY bookings must start between 7:00 AM and 11:00 AM",
      });
    }

    if (
      bookingType === "FULL_DAY" &&
      !this.isTimeWithinWindow(startDate, {
        startHour: FULL_DAY_START_HOUR,
        startMinute: 0,
        endHour: FULL_DAY_END_HOUR,
        endMinute: 0,
      })
    ) {
      errors.push({
        field: "startDate",
        message: "FULL_DAY bookings must start between 6:00 AM and 11:00 PM",
      });
    }
  }

  private isTimeWithinWindow(
    date: Date,
    window: {
      startHour: number;
      startMinute: number;
      endHour: number;
      endMinute: number;
    },
  ): boolean {
    const minutesSinceMidnight = date.getHours() * 60 + date.getMinutes();
    const windowStart = window.startHour * 60 + window.startMinute;
    const windowEnd = window.endHour * 60 + window.endMinute;

    return minutesSinceMidnight >= windowStart && minutesSinceMidnight <= windowEnd;
  }

  private isAfterSameDayCutoff(now: Date): boolean {
    return (
      now.getHours() > SAME_DAY_BOOKING_CUTOFF_HOUR ||
      (now.getHours() === SAME_DAY_BOOKING_CUTOFF_HOUR &&
        (now.getMinutes() > 0 || now.getSeconds() > 0 || now.getMilliseconds() > 0))
    );
  }

  /**
   * Check if a car is available for the requested booking period.
   *
   * A car is unavailable for paid active bookings and all PENDING reservations.
   * Expired reservations remain blocking until payment reconciliation explicitly
   * confirms or cancels them.
   *
   * A 2-hour buffer is applied between bookings for car preparation.
   *
   * @param input - Car availability check input
   * @throws CarNotFoundException if car does not exist
   * @throws CarNotAvailableException if car is not approved, not available, or has conflicts
   */
  async checkCarAvailability(
    input: CarAvailabilityInput,
    tx?: Prisma.TransactionClient,
  ): Promise<void> {
    const { carId, startDate, endDate, excludeBookingId } = input;
    const reader = tx ?? this.databaseService;

    // Verify car exists and is bookable
    const car = await reader.car.findUnique({
      where: { id: carId },
      select: {
        id: true,
        status: true,
        approvalStatus: true,
        owner: {
          select: {
            fleetOwnerStatus: true,
            hasOnboarded: true,
          },
        },
      },
    });

    if (!car) {
      throw new CarNotFoundException(carId);
    }

    // Check car approval status and fleet owner eligibility - only approved cars owned by
    // onboarded, approved fleet owners can be booked
    if (
      car.approvalStatus !== CarApprovalStatus.APPROVED ||
      car.owner.fleetOwnerStatus !== FleetOwnerStatus.APPROVED ||
      !car.owner.hasOnboarded
    ) {
      this.logger.info(
        {
          carId,
          approvalStatus: car.approvalStatus,
          fleetOwnerStatus: car.owner.fleetOwnerStatus,
          hasOnboarded: car.owner.hasOnboarded,
        },
        "Attempt to book unapproved car or unapproved fleet owner vehicle",
      );
      throw new CarNotAvailableException(carId, "This vehicle is not available for booking");
    }

    // Check hard-unavailable statuses first. BOOKED is handled by overlap checks
    // below so cars can become bookable immediately after buffer windows.
    if (car.status === Status.HOLD || car.status === Status.IN_SERVICE) {
      this.logger.info(
        {
          carId,
          status: car.status,
        },
        "Attempt to book unavailable car",
      );
      const statusMessages: Record<"HOLD" | "IN_SERVICE", string> = {
        [Status.HOLD]: "This vehicle is temporarily unavailable",
        [Status.IN_SERVICE]: "This vehicle is currently under maintenance",
      };

      throw new CarNotAvailableException(
        carId,
        statusMessages[car.status] || "This vehicle is not available for booking",
      );
    }

    // Match the exclusion constraint, which buffers both stored and candidate rows.
    const { bufferedStart, bufferedEnd } = buildBookingConflictQueryInterval({
      startDate,
      endDate,
    });

    // Find conflicting bookings
    const conflictingBookings = await reader.booking.findMany({
      where: {
        carId,
        deletedAt: null,
        status: { in: [...BLOCKING_BOOKING_STATUSES] },
        // Exclude current booking if this is an update
        ...(excludeBookingId && { id: { not: excludeBookingId } }),
        // Check for overlap with buffer
        startDate: { lt: bufferedEnd },
        endDate: { gt: bufferedStart },
      },
      select: {
        id: true,
        startDate: true,
        endDate: true,
        bookingReference: true,
      },
    });

    if (conflictingBookings.length > 0) {
      this.logger.info(
        {
          carId,
          requestedStart: startDate.toISOString(),
          requestedEnd: endDate.toISOString(),
          conflictingBookings: conflictingBookings.map((b) => ({
            id: b.id,
            reference: b.bookingReference,
            start: b.startDate.toISOString(),
            end: b.endDate.toISOString(),
          })),
        },
        "Car availability conflict found",
      );

      throw new CarNotAvailableException(
        carId,
        "Car is not available for the selected dates. Please choose different dates or another vehicle.",
      );
    }
  }

  /**
   * Validate that a guest email is not already registered as a user.
   *
   * This prevents guest bookings from users who should log in instead.
   *
   * @param input - Booking input (guest or authenticated)
   * @throws BookingValidationException if the guest email is already registered
   */
  async validateGuestEmail(input: CreateBookingInput): Promise<void> {
    // Only validate if this is a guest booking
    if (!isGuestBooking(input)) {
      return;
    }

    const existingUser = await this.databaseService.user.findFirst({
      where: {
        email: {
          equals: input.guestEmail.trim(),
          mode: "insensitive",
        },
      },
      select: { id: true },
    });

    if (existingUser) {
      this.logger.info(
        {
          email: maskEmail(input.guestEmail),
        },
        "Guest email already registered",
      );

      throw new BookingValidationException([
        {
          field: "guestEmail",
          message: "This email is already registered. Please log in to make a booking.",
        },
      ]);
    }
  }

  /**
   * Validate that the accepted preview total matches server calculation.
   *
   * This prevents price manipulation attacks where the client sends
   * a lower amount than the actual calculated price.
   *
   * @throws BookingPriceChangedException if prices don't match
   */
  validateExpectedPrice(expectedTotal: string, financials: BookingFinancials): void {
    let expectedDecimal: Decimal;
    try {
      expectedDecimal = new Decimal(expectedTotal);
    } catch {
      throw new BookingValidationException([
        {
          field: "expectedTotalAmount",
          message: "Invalid price format",
        },
      ]);
    }

    const difference = expectedDecimal.minus(financials.totalAmount).abs();
    if (difference.greaterThan(PRICE_TOLERANCE)) {
      this.logger.warn(
        {
          expectedTotal: expectedDecimal.toString(),
          serverTotal: financials.totalAmount.toString(),
          difference: difference.toString(),
        },
        "Price mismatch detected",
      );

      throw new BookingPriceChangedException(
        expectedDecimal.toFixed(2),
        BookingPricingPreviewService.mapFinancials(financials),
      );
    }
  }

  /**
   * Validate that unauthenticated users provide required guest fields.
   */
  validateGuestRequirements(input: CreateBookingInput, sessionUser: { id: string } | null): void {
    if (!sessionUser && !isGuestBooking(input)) {
      throw new BookingValidationException(
        [
          { field: "guestEmail", message: "Guest email is required for unauthenticated bookings" },
          { field: "guestName", message: "Guest name is required for unauthenticated bookings" },
          { field: "guestPhone", message: "Guest phone is required for unauthenticated bookings" },
        ],
        "Guest information is required when booking without authentication",
      );
    }
  }

  /**
   * Ensure AIRPORT_PICKUP drop-off addresses resolve to a routable destination within Lagos.
   * Transient provider outages (isEstimate without routeFound/destinationCoords) pass safely.
   */
  validateAirportDropOff(driveTimeResult: DriveTimeResult): void {
    const isOutOfBounds =
      driveTimeResult.destinationCoords !== undefined &&
      !this.isWithinLagosBounds(driveTimeResult.destinationCoords);
    const exceedsMaxDriveTime =
      !driveTimeResult.isEstimate &&
      driveTimeResult.durationMinutes > MAX_AIRPORT_PICKUP_DRIVE_TIME_MINUTES;

    if (driveTimeResult.routeFound === false || isOutOfBounds || exceedsMaxDriveTime) {
      throw new BookingValidationException([
        {
          field: "dropOffAddress",
          message: "Airport pickup drop-off must be within Lagos",
        },
      ]);
    }
  }

  private isWithinLagosBounds(coords: LatLng): boolean {
    return (
      coords.latitude >= LAGOS_VIEWPORT_BOUNDS.low.latitude &&
      coords.latitude <= LAGOS_VIEWPORT_BOUNDS.high.latitude &&
      coords.longitude >= LAGOS_VIEWPORT_BOUNDS.low.longitude &&
      coords.longitude <= LAGOS_VIEWPORT_BOUNDS.high.longitude
    );
  }
}
