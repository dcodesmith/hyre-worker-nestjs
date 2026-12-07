import { z } from "zod";
import { callbackUrlSchema } from "../../../common/validation/callback-url";
import { e164PhoneNumberSchema } from "../../../common/validation/phone-number";
import { pickupTimeRegex } from "./pickup-time.regex";

const nonNegativeDecimalStringRegex = /^(?:0|[1-9]\d*)(?:\.\d+)?$/;
export const bookingCreditsSchema = z
  .number()
  .min(0)
  .max(99_999_999.99)
  .multipleOf(0.01)
  .default(0);
export const bookingAddonIdsSchema = z
  .array(z.uuid())
  .max(10, "A booking cannot have more than 10 add-ons")
  .refine((ids) => new Set(ids).size === ids.length, {
    message: "Add-on IDs must be unique",
  })
  .default([]);

/**
 * Booking type enum values matching Prisma schema
 */
export const BOOKING_TYPES = ["DAY", "NIGHT", "FULL_DAY", "AIRPORT_PICKUP"] as const;
export type BookingType = (typeof BOOKING_TYPES)[number];

/**
 * Core booking fields shared between logged-in and guest bookings
 */
const coreBookingFields = z
  .object({
    carId: z.uuid("Car ID must be a valid UUID"),
    searchId: z.uuid("Search ID must be a valid UUID").optional(),
    startDate: z.coerce.date("Invalid start date format"),
    endDate: z.coerce.date("Invalid end date format"),
    pickupAddress: z
      .string()
      .trim()
      .min(1, "Pickup address is required")
      .max(500, "Pickup address must be at most 500 characters"),
    callbackUrl: callbackUrlSchema.optional(),
    bookingType: z.enum(BOOKING_TYPES, {
      message: "Booking type must be DAY, NIGHT, FULL_DAY, or AIRPORT_PICKUP",
    }),
    pickupTime: z.string().min(1, "Pickup time is required"),
    flightNumber: z.string().optional(),
    flightDate: z.iso.date().optional(),
    addonIds: bookingAddonIdsSchema,
    requiresFullTank: z.boolean().default(false),
    specialRequests: z.string().optional(),
    useCredits: bookingCreditsSchema,
    expectedTotalAmount: z
      .string()
      .regex(nonNegativeDecimalStringRegex, "Expected total amount must be a non-negative decimal"),
  })
  .strict();

/**
 * Drop-off address schema (required when sameLocation is false)
 */
const dropOffSchema = z.object({
  dropOffAddress: z
    .string()
    .trim()
    .min(1, "Drop-off address is required")
    .max(500, "Drop-off address must be at most 500 characters"),
});

/**
 * Guest booking fields (when user is not authenticated)
 */
const guestInfoSchema = z.object({
  guestEmail: z.string().trim().pipe(z.email("Invalid email address")),
  guestName: z.string().min(2, "Name must be at least 2 characters"),
  guestPhone: e164PhoneNumberSchema,
  guestPhoneVerificationToken: z.string().min(1).max(128).optional(),
});

/**
 * Logged-in user booking schema with same location
 */
const bookingSchemaSameLocation = coreBookingFields.extend({
  sameLocation: z.literal(true),
});

/**
 * Logged-in user booking schema with different location
 */
const bookingSchemaDifferentLocation = coreBookingFields
  .extend({
    sameLocation: z.literal(false),
  })
  .extend(dropOffSchema.shape);

/**
 * Guest booking schema with same location
 */
const guestSchemaSameLocation = bookingSchemaSameLocation.extend(guestInfoSchema.shape);

/**
 * Guest booking schema with different location
 */
const guestSchemaDifferentLocation = bookingSchemaDifferentLocation.extend(guestInfoSchema.shape);

/**
 * Discriminated union for logged-in user bookings
 */
const loggedInUserBookingSchema = z.discriminatedUnion("sameLocation", [
  bookingSchemaSameLocation,
  bookingSchemaDifferentLocation,
]);

/**
 * Discriminated union for guest bookings
 */
const guestUserBookingSchema = z.discriminatedUnion("sameLocation", [
  guestSchemaSameLocation,
  guestSchemaDifferentLocation,
]);

/**
 * Pickup time validation refinement
 */
function validatePickupTime(data: { pickupTime: string }): boolean {
  return pickupTimeRegex.test(data.pickupTime.trim());
}

/**
 * Flight number validation refinement
 */
function validateFlightNumber(data: { bookingType: BookingType; flightNumber?: string }): boolean {
  if (data.bookingType === "AIRPORT_PICKUP") {
    return typeof data.flightNumber === "string" && data.flightNumber.trim() !== "";
  }
  return true;
}

/**
 * Airport pickup requires a different drop-off location.
 * When sameLocation is true, drive time would be calculated from airport to airport,
 * resulting in meaningless duration and incorrect pricing.
 */
function validateAirportPickupRequiresDifferentLocation(data: {
  bookingType: BookingType;
  sameLocation: boolean;
}): boolean {
  if (data.bookingType === "AIRPORT_PICKUP") {
    return data.sameLocation === false;
  }
  return true;
}

/**
 * Apply common booking refinements to a schema
 */
function withBookingRefinements<
  T extends z.ZodType<{
    bookingType: BookingType;
    pickupTime: string;
    flightNumber?: string;
    startDate: Date;
    endDate: Date;
    sameLocation: boolean;
  }>,
>(schema: T) {
  return schema
    .refine(validatePickupTime, {
      message: "Pickup time is required for all bookings (format: H[:MM] AM/PM)",
      path: ["pickupTime"],
    })
    .refine(validateFlightNumber, {
      message: "Flight number is required for AIRPORT_PICKUP bookings",
      path: ["flightNumber"],
    })
    .refine((data) => data.endDate > data.startDate, {
      message: "End date must be after start date",
      path: ["endDate"],
    })
    .refine(validateAirportPickupRequiresDifferentLocation, {
      message: "Airport pickup bookings require a different drop-off location",
      path: ["sameLocation"],
    });
}

/**
 * Full booking schema for logged-in users (with refinements)
 */
export const createBookingSchema = withBookingRefinements(loggedInUserBookingSchema);

/**
 * Full booking schema for guest users (with refinements)
 */
export const createGuestBookingSchema = withBookingRefinements(guestUserBookingSchema);

/**
 * Type inference for logged-in user booking DTO
 */
export type CreateBookingDto = z.infer<typeof loggedInUserBookingSchema>;

/**
 * Type inference for guest booking DTO
 */
export type CreateGuestBookingDto = z.infer<typeof guestUserBookingSchema>;

/**
 * Union type for both booking types
 */
export type CreateBookingInput = CreateBookingDto | CreateGuestBookingDto;

/**
 * Type guard to check if booking input is a guest booking
 */
export function isGuestBooking(input: CreateBookingInput): input is CreateGuestBookingDto {
  return "guestEmail" in input && "guestName" in input && "guestPhone" in input;
}
