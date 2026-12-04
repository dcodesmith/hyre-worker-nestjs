import { BookingStatus, PaymentStatus } from "@prisma/client";
import Decimal from "decimal.js";

/**
 * Cutoff hour for same-day DAY bookings (11 AM Lagos time).
 * Same-day DAY bookings are not allowed at or after this hour.
 */
export const SAME_DAY_BOOKING_CUTOFF_HOUR = 11;

/**
 * Minimum advance notice required for airport pickup bookings (in milliseconds).
 * Airport pickups require at least 1 hour advance notice.
 */
export const AIRPORT_PICKUP_MIN_ADVANCE_MS = 60 * 60 * 1000; // 1 hour

/**
 * Tolerance for price validation between client and server amounts.
 * Allows for minor rounding differences in Decimal calculations.
 */
export const PRICE_TOLERANCE = new Decimal("0.01");
export const BOOKING_PAYMENT_SESSION_DURATION_MINUTES = 10;
export const BOOKING_PAYMENT_SESSION_DURATION_MS =
  BOOKING_PAYMENT_SESSION_DURATION_MINUTES * 60 * 1000;
export const MAX_ACTIVE_PENDING_BOOKING_HOLDS = 3;
export const BOOKING_CREATION_THROTTLE_LIMIT = 20;
export const BOOKING_CREATION_THROTTLE_TTL_MS = 10 * 60 * 1000;
export const BOOKING_PAYMENT_STATUS_TOKEN_GRACE_MS = 60 * 60 * 1000;
export const BOOKING_IDEMPOTENCY_RETENTION_MS = 24 * 60 * 60 * 1000;
export const BOOKING_CLIENT_CONTEXT_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
export const BOOKING_IDEMPOTENCY_PROCESSING_LEASE_MS = 60 * 1000;
export const BOOKING_IDEMPOTENCY_RETRY_AFTER_SECONDS = 5;
export const EXTENSION_IDEMPOTENCY_RETENTION_MS = 24 * 60 * 60 * 1000;
export const EXTENSION_IDEMPOTENCY_PROCESSING_LEASE_MS = 60 * 1000;
export const EXTENSION_IDEMPOTENCY_RETRY_AFTER_SECONDS = 5;
export const BLOCKING_BOOKING_STATUSES = [
  BookingStatus.PENDING,
  BookingStatus.CONFIRMED,
  BookingStatus.ACTIVE,
] as const;
export const ASSIGNABLE_BOOKING_PAYMENT_STATUSES = [
  PaymentStatus.PAID,
  PaymentStatus.PARTIALLY_REFUNDED,
  PaymentStatus.REFUND_FAILED,
] as const;
export const isAssignableBookingPaymentStatus = (paymentStatus: PaymentStatus) =>
  ASSIGNABLE_BOOKING_PAYMENT_STATUSES.some((status) => status === paymentStatus);

/**
 * Constants for leg generation
 */
export const DAY_BOOKING_DURATION_HOURS = 12;
export const NIGHT_START_HOUR = 23; // 11 PM
export const NIGHT_END_HOUR = 5; // 5 AM
export const FULL_DAY_DURATION_HOURS = 24;
export const AIRPORT_PICKUP_BUFFER_MINUTES = 40;
export const AIRPORT_PICKUP_DRIVE_TIME_MULTIPLIER = 1.2;

/** Maximum number of legs eligible for fuel upgrade */
export const MAX_LEGS_FOR_FUEL_UPGRADE = 2;

export const DAY_START_HOUR = 7;
export const DAY_END_HOUR = 11;
export const FULL_DAY_START_HOUR = 6;
export const FULL_DAY_END_HOUR = 23;
