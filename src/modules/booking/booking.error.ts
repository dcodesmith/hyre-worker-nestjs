import { HttpStatus } from "@nestjs/common";
import { AppException } from "../../common/errors/app.exception";
import type { FieldError } from "../../common/errors/problem-details.interface";
import type { BookingPricingPreviewResponseDto } from "./dto/pricing-preview.dto";

/**
 * Error codes for booking-related errors.
 * These are machine-readable codes that can be used by clients.
 *
 * Note: Flight-related errors are defined in src/modules/flightaware/flightaware.error.ts
 */
export const BookingErrorCode = {
  VALIDATION_ERROR: "VALIDATION_ERROR",
  CAR_NOT_FOUND: "CAR_NOT_FOUND",
  CAR_NOT_AVAILABLE: "CAR_NOT_AVAILABLE",
  PAYMENT_INTENT_FAILED: "PAYMENT_INTENT_FAILED",
  BOOKING_CREATION_FAILED: "BOOKING_CREATION_FAILED",
  BOOKING_NOT_FOUND: "BOOKING_NOT_FOUND",
  BOOKING_CHAUFFEUR_NOT_FOUND: "BOOKING_CHAUFFEUR_NOT_FOUND",
  BOOKING_FETCH_FAILED: "BOOKING_FETCH_FAILED",
  BOOKING_UPDATE_FAILED: "BOOKING_UPDATE_FAILED",
  BOOKING_UPDATE_NOT_ALLOWED: "BOOKING_UPDATE_NOT_ALLOWED",
  BOOKING_NOT_CANCELLABLE: "BOOKING_NOT_CANCELLABLE",
  BOOKING_OUTSIDE_MODIFICATION_WINDOW: "BOOKING_OUTSIDE_MODIFICATION_WINDOW",
  BOOKING_STATUS_NOT_MODIFIABLE: "BOOKING_STATUS_NOT_MODIFIABLE",
  BOOKING_CANCELLATION_FAILED: "BOOKING_CANCELLATION_FAILED",
  BOOKING_PAYMENT_SYNC_FAILED: "BOOKING_PAYMENT_SYNC_FAILED",
  REFERRAL_DISCOUNT_NO_LONGER_AVAILABLE: "REFERRAL_DISCOUNT_NO_LONGER_AVAILABLE",
  BOOKING_PRICE_CHANGED: "BOOKING_PRICE_CHANGED",
  BOOKING_FLIGHT_WINDOW_CHANGED: "BOOKING_FLIGHT_WINDOW_CHANGED",
  BOOKING_PHONE_VERIFICATION_REQUIRED: "BOOKING_PHONE_VERIFICATION_REQUIRED",
  TOO_MANY_PENDING_BOOKINGS: "TOO_MANY_PENDING_BOOKINGS",
  IDEMPOTENCY_KEY_REUSED: "IDEMPOTENCY_KEY_REUSED",
  BOOKING_REQUEST_IN_PROGRESS: "BOOKING_REQUEST_IN_PROGRESS",
  EXTENSION_IDEMPOTENCY_KEY_REUSED: "EXTENSION_IDEMPOTENCY_KEY_REUSED",
  EXTENSION_REQUEST_IN_PROGRESS: "EXTENSION_REQUEST_IN_PROGRESS",
  EXTENSION_PAYMENT_PENDING: "EXTENSION_PAYMENT_PENDING",
  EXTENSION_ALREADY_CONFIRMED: "EXTENSION_ALREADY_CONFIRMED",
  EXTENSION_PAYMENT_SESSION_EXPIRED: "EXTENSION_PAYMENT_SESSION_EXPIRED",
  EXTENSION_STATE_CHANGED: "EXTENSION_STATE_CHANGED",
  EXTENSION_CREATION_FAILED: "EXTENSION_CREATION_FAILED",
  BOOKING_RECEIPT_NOT_AVAILABLE: "BOOKING_RECEIPT_NOT_AVAILABLE",
  BOOKING_RECEIPT_GENERATION_FAILED: "BOOKING_RECEIPT_GENERATION_FAILED",
} as const;

/**
 * Base exception for booking-related errors.
 */
export class BookingException extends AppException {}

/**
 * Exception for validation errors during booking creation.
 */
export class BookingValidationException extends BookingException {
  constructor(errors: FieldError[], detail?: string) {
    super(
      BookingErrorCode.VALIDATION_ERROR,
      detail ?? "One or more validation errors occurred",
      HttpStatus.BAD_REQUEST,
      { title: "Validation Failed", errors },
    );
  }
}

/**
 * Exception when a car is not available for booking.
 */
export class CarNotAvailableException extends BookingException {
  constructor(carId: string, reason?: string) {
    super(
      BookingErrorCode.CAR_NOT_AVAILABLE,
      reason ?? `Car ${carId} is not available for the selected dates`,
      HttpStatus.CONFLICT,
      { title: "Car Not Available" },
    );
  }
}

export class BookingPriceChangedException extends BookingException {
  constructor(expectedTotalAmount: string, currentPricing: BookingPricingPreviewResponseDto) {
    super(
      BookingErrorCode.BOOKING_PRICE_CHANGED,
      "The booking price changed. Review the updated price before continuing.",
      HttpStatus.CONFLICT,
      {
        title: "Booking Price Changed",
        details: { expectedTotalAmount, currentPricing },
      },
    );
  }
}

export class BookingFlightWindowChangedException extends BookingException {
  constructor(
    readonly currentStartDate: Date,
    readonly currentEndDate: Date,
  ) {
    super(
      BookingErrorCode.BOOKING_FLIGHT_WINDOW_CHANGED,
      "The flight pickup window changed. Review the updated times before continuing.",
      HttpStatus.CONFLICT,
      {
        title: "Flight Pickup Window Changed",
        details: {
          currentStartDate: currentStartDate.toISOString(),
          currentEndDate: currentEndDate.toISOString(),
        },
      },
    );
  }
}

export class BookingPhoneVerificationRequiredException extends BookingException {
  constructor() {
    super(
      BookingErrorCode.BOOKING_PHONE_VERIFICATION_REQUIRED,
      "Verify your phone number before creating a booking",
      HttpStatus.UNPROCESSABLE_ENTITY,
      { title: "Phone Verification Required" },
    );
  }
}

export class TooManyPendingBookingsException extends BookingException {
  constructor(maxPendingBookings: number) {
    super(
      BookingErrorCode.TOO_MANY_PENDING_BOOKINGS,
      `You already have ${maxPendingBookings} active unpaid bookings. Complete or wait for an existing checkout to expire before creating another.`,
      HttpStatus.TOO_MANY_REQUESTS,
      { title: "Too Many Pending Bookings" },
    );
  }
}

export class IdempotencyKeyReusedException extends BookingException {
  constructor() {
    super(
      BookingErrorCode.IDEMPOTENCY_KEY_REUSED,
      "This Idempotency-Key was already used with a different booking request.",
      HttpStatus.CONFLICT,
      { title: "Idempotency Key Reused" },
    );
  }
}

export class BookingRequestInProgressException extends BookingException {
  constructor(readonly retryAfterSeconds: number) {
    super(
      BookingErrorCode.BOOKING_REQUEST_IN_PROGRESS,
      "An identical booking request is still being processed.",
      HttpStatus.CONFLICT,
      {
        title: "Booking Request In Progress",
        details: { retryAfterSeconds },
      },
    );
  }
}

export class ExtensionIdempotencyKeyReusedException extends BookingException {
  constructor() {
    super(
      BookingErrorCode.EXTENSION_IDEMPOTENCY_KEY_REUSED,
      "This Idempotency-Key was already used with a different extension request.",
      HttpStatus.CONFLICT,
      { title: "Extension Idempotency Key Reused" },
    );
  }
}

export class ExtensionRequestInProgressException extends BookingException {
  constructor(readonly retryAfterSeconds: number) {
    super(
      BookingErrorCode.EXTENSION_REQUEST_IN_PROGRESS,
      "An identical extension request is still being processed.",
      HttpStatus.CONFLICT,
      {
        title: "Extension Request In Progress",
        details: { retryAfterSeconds },
      },
    );
  }
}

export class ExtensionPaymentPendingException extends BookingException {
  constructor(bookingLegId: string) {
    super(
      BookingErrorCode.EXTENSION_PAYMENT_PENDING,
      "A payment is already pending for this booking leg extension.",
      HttpStatus.CONFLICT,
      {
        title: "Extension Payment Pending",
        details: { bookingLegId },
      },
    );
  }
}

export class ExtensionAlreadyConfirmedException extends BookingException {
  constructor() {
    super(
      BookingErrorCode.EXTENSION_ALREADY_CONFIRMED,
      "This booking extension is already confirmed.",
      HttpStatus.CONFLICT,
      { title: "Extension Already Confirmed" },
    );
  }
}

export class ExtensionPaymentSessionExpiredException extends BookingException {
  constructor() {
    super(
      BookingErrorCode.EXTENSION_PAYMENT_SESSION_EXPIRED,
      "This extension payment session expired. Start a new request with a new Idempotency-Key.",
      HttpStatus.CONFLICT,
      { title: "Extension Payment Session Expired" },
    );
  }
}

export class ExtensionStateChangedException extends BookingException {
  constructor(bookingLegId: string) {
    super(
      BookingErrorCode.EXTENSION_STATE_CHANGED,
      "The booking leg changed while the extension request was processing. Try again.",
      HttpStatus.CONFLICT,
      {
        title: "Extension State Changed",
        details: { bookingLegId },
      },
    );
  }
}

export class ExtensionCreationFailedException extends BookingException {
  constructor(detail = "Booking extension creation failed.") {
    super(BookingErrorCode.EXTENSION_CREATION_FAILED, detail, HttpStatus.INTERNAL_SERVER_ERROR, {
      title: "Extension Creation Failed",
    });
  }
}

/**
 * Exception when a car is not found.
 */
export class CarNotFoundException extends BookingException {
  constructor(carId: string) {
    super(
      BookingErrorCode.CAR_NOT_FOUND,
      `Car with ID ${carId} was not found`,
      HttpStatus.NOT_FOUND,
      { title: "Car Not Found" },
    );
  }
}

/**
 * Exception when payment intent creation fails.
 */
export class PaymentIntentFailedException extends BookingException {
  constructor(detail?: string) {
    super(
      BookingErrorCode.PAYMENT_INTENT_FAILED,
      detail ?? "Failed to create payment intent. Please try again.",
      HttpStatus.BAD_GATEWAY,
      { title: "Payment Intent Failed" },
    );
  }
}

/**
 * Exception for general booking creation failures.
 */
export class BookingCreationFailedException extends BookingException {
  constructor(detail?: string) {
    super(
      BookingErrorCode.BOOKING_CREATION_FAILED,
      detail ?? "An unexpected error occurred while creating the booking",
      HttpStatus.INTERNAL_SERVER_ERROR,
      { title: "Booking Creation Failed" },
    );
  }
}

/**
 * Exception when payment intent sync to booking record fails.
 */
export class BookingPaymentSyncFailedException extends BookingException {
  constructor(detail?: string) {
    super(
      BookingErrorCode.BOOKING_PAYMENT_SYNC_FAILED,
      detail ?? "Booking created but payment intent sync failed. Please contact support.",
      HttpStatus.INTERNAL_SERVER_ERROR,
      { title: "Booking Payment Sync Failed" },
    );
  }
}

/**
 * Exception when a referral discount is no longer available.
 * This occurs when concurrent booking requests race to use the same one-time discount.
 */
export class ReferralDiscountNoLongerAvailableException extends BookingException {
  constructor() {
    super(
      BookingErrorCode.REFERRAL_DISCOUNT_NO_LONGER_AVAILABLE,
      "The referral discount is no longer available. It may have been used in another booking. Please retry without the discount.",
      HttpStatus.CONFLICT,
      { title: "Referral Discount No Longer Available" },
    );
  }
}

export class BookingNotFoundException extends BookingException {
  constructor() {
    super(
      BookingErrorCode.BOOKING_NOT_FOUND,
      "Booking not found or you do not have access to it",
      HttpStatus.NOT_FOUND,
      { title: "Booking Not Found" },
    );
  }
}

export class BookingChauffeurNotFoundException extends BookingException {
  constructor() {
    super(
      BookingErrorCode.BOOKING_CHAUFFEUR_NOT_FOUND,
      "Chauffeur not found for this fleet owner",
      HttpStatus.NOT_FOUND,
      { title: "Chauffeur Not Found" },
    );
  }
}

export class BookingFetchFailedException extends BookingException {
  constructor() {
    super(
      BookingErrorCode.BOOKING_FETCH_FAILED,
      "An unexpected error occurred while fetching bookings",
      HttpStatus.INTERNAL_SERVER_ERROR,
      { title: "Booking Fetch Failed" },
    );
  }
}

export class BookingReceiptNotAvailableException extends BookingException {
  constructor() {
    super(
      BookingErrorCode.BOOKING_RECEIPT_NOT_AVAILABLE,
      "A payment receipt is not available for this booking.",
      HttpStatus.CONFLICT,
      { title: "Booking Receipt Not Available" },
    );
  }
}

export class BookingReceiptGenerationFailedException extends BookingException {
  constructor() {
    super(
      BookingErrorCode.BOOKING_RECEIPT_GENERATION_FAILED,
      "The booking receipt could not be generated.",
      HttpStatus.INTERNAL_SERVER_ERROR,
      { title: "Booking Receipt Generation Failed" },
    );
  }
}

export class BookingUpdateFailedException extends BookingException {
  constructor() {
    super(
      BookingErrorCode.BOOKING_UPDATE_FAILED,
      "An unexpected error occurred while updating the booking",
      HttpStatus.INTERNAL_SERVER_ERROR,
      { title: "Booking Update Failed" },
    );
  }
}

export class BookingUpdateNotAllowedException extends BookingException {
  constructor(detail?: string) {
    super(
      BookingErrorCode.BOOKING_UPDATE_NOT_ALLOWED,
      detail ?? "This booking cannot be updated in its current state",
      HttpStatus.CONFLICT,
      { title: "Booking Update Not Allowed" },
    );
  }
}

export class BookingNotCancellableException extends BookingException {
  constructor() {
    super(
      BookingErrorCode.BOOKING_NOT_CANCELLABLE,
      "This booking cannot be cancelled in its current state",
      HttpStatus.CONFLICT,
      { title: "Booking Not Cancellable" },
    );
  }
}

export class BookingOutsideModificationWindowException extends BookingException {
  constructor(modificationCutoffAt: Date, policyHoursBeforeStart: number) {
    super(
      BookingErrorCode.BOOKING_OUTSIDE_MODIFICATION_WINDOW,
      `Bookings cannot be modified within ${policyHoursBeforeStart} hours of the start time`,
      HttpStatus.CONFLICT,
      {
        title: "Booking Modification Window Closed",
        details: {
          modificationCutoffAt: modificationCutoffAt.toISOString(),
          policyHoursBeforeStart,
        },
      },
    );
  }
}

export class BookingStatusNotModifiableException extends BookingException {
  constructor(action: "edit" | "cancel", detail: string) {
    super(BookingErrorCode.BOOKING_STATUS_NOT_MODIFIABLE, detail, HttpStatus.CONFLICT, {
      title: "Booking Status Not Modifiable",
      details: { action },
    });
  }
}

export class BookingCancellationFailedException extends BookingException {
  constructor() {
    super(
      BookingErrorCode.BOOKING_CANCELLATION_FAILED,
      "An unexpected error occurred while cancelling the booking",
      HttpStatus.INTERNAL_SERVER_ERROR,
      { title: "Booking Cancellation Failed" },
    );
  }
}
