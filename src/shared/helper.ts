import { randomBytes } from "node:crypto";
import { BookingStatus, Prisma } from "@prisma/client";
import { formatInTimeZone } from "date-fns-tz";
import {
  BookingLegWithRelations,
  BookingWithRelations,
  GuestUserDetails,
  NormalisedBookingDetails,
  NormalisedBookingLegDetails,
  NormalisedExtensionDetails,
} from "../types";

// Alphabet for booking reference generation (0-9, A-Z, avoiding ambiguous chars like 0/O, 1/I)
const BOOKING_REFERENCE_ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const OPERATIONS_TIME_ZONE = "Africa/Lagos";

function sanitizeDisplayName(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed || trimmed.includes("@")) {
    return null;
  }
  return trimmed;
}

/**
 * Masks an email address for safe logging (PII protection).
 * Example: "user@example.com" -> "u***@example.com"
 * Example: "ab@test.org" -> "a***@test.org"
 */
export function maskEmail(email: string): string {
  const [localPart, domain] = email.split("@");
  if (!domain) return "***";
  const maskedLocal = localPart.length > 0 ? `${localPart[0]}***` : "***";
  return `${maskedLocal}@${domain}`;
}

/**
 * Masks a phone number for safe logging (PII protection), preserving only the last 4 digits.
 * Example: "+2348012345678" -> "*********5678"
 */
export function maskPhone(value: string): string {
  const digits = value.replaceAll(/\D/g, "");
  if (digits.length <= 4) {
    return "****";
  }
  return `${"*".repeat(digits.length - 4)}${digits.slice(-4)}`;
}

// Helper to generate a user-friendly display name without leaking email addresses (PII)
export function getUserDisplayName(
  booking: Partial<Omit<BookingWithRelations, "legs">>,
  target: "user" | "owner" | "chauffeur" = "user",
): string {
  if (target === "user") {
    const guestDetails =
      booking.guestUser && typeof booking.guestUser === "object" && booking.guestUser !== null
        ? (booking.guestUser as GuestUserDetails)
        : null;

    return (
      sanitizeDisplayName(booking.user?.name) ||
      sanitizeDisplayName(booking.user?.username) ||
      sanitizeDisplayName(guestDetails?.name) ||
      "Customer"
    );
  }

  if (target === "owner") {
    return (
      sanitizeDisplayName(booking.car?.owner?.name) ||
      sanitizeDisplayName(booking.car?.owner?.username) ||
      "Fleet Owner"
    );
  }

  if (target === "chauffeur") {
    return sanitizeDisplayName(booking.chauffeur?.name) || "Chauffeur";
  }

  return "User";
}

export function formatDate(date: string | Date) {
  return formatInTimeZone(new Date(date), OPERATIONS_TIME_ZONE, "do MMM yyyy '@' hh:mm a");
}

export const formatCurrency = (amount: number) => {
  return new Intl.NumberFormat("en-NG", {
    style: "currency",
    currency: "NGN",
    maximumFractionDigits: 2,
    minimumFractionDigits: 2,
  }).format(amount);
};

export function getCustomerDetails(booking: {
  guestUser: Prisma.JsonValue | null;
  user?: { email?: string | null; name?: string | null; phoneNumber?: string | null } | null;
}): { email: string; name: string; phone_number: string } {
  const guestDetails =
    booking.guestUser && typeof booking.guestUser === "object" && !Array.isArray(booking.guestUser)
      ? (booking.guestUser as GuestUserDetails)
      : null;
  const preferredNotificationChannel =
    guestDetails?.preferredNotificationChannel ?? "EMAIL_AND_WHATSAPP";

  return {
    email:
      preferredNotificationChannel === "WHATSAPP_ONLY"
        ? ""
        : booking.user?.email || guestDetails?.email || "",
    phone_number:
      preferredNotificationChannel === "EMAIL_ONLY"
        ? ""
        : booking.user?.phoneNumber || guestDetails?.phoneNumber || "",
    name: booking.user?.name || guestDetails?.name || "",
  };
}

export function normaliseBookingDetails(booking: BookingWithRelations): NormalisedBookingDetails {
  const customerName = getUserDisplayName(booking, "user");
  const ownerName = getUserDisplayName(booking, "owner");
  const chauffeurName = getUserDisplayName(booking, "chauffeur");
  const customerDetails = getCustomerDetails(booking);
  const carName = `${booking.car.make} ${booking.car.model} (${booking.car.year})`;
  const { pickupLocation, returnLocation, id, bookingReference } = booking;

  let title: string;
  let status: string;

  if (booking.status === BookingStatus.ACTIVE) {
    title = "started";
    status = "active";
  } else if (booking.status === BookingStatus.COMPLETED) {
    title = "ended";
    status = "completed";
  } else {
    title = `status is ${booking.status.toLowerCase()}`;
    status = booking.status.toLowerCase();
  }

  return {
    bookingReference,
    id,
    customerPhone: customerDetails.phone_number || undefined,
    customerEmail: customerDetails.email || undefined,
    ownerName,
    customerName,
    chauffeurName,
    chauffeurPhoneNumber: booking.chauffeur?.phoneNumber ?? "",
    carName,
    title,
    status,
    cancellationReason: booking.cancellationReason ?? "No reason provided",
    pickupLocation,
    returnLocation,
    startDate: formatInTimeZone(booking.startDate, OPERATIONS_TIME_ZONE, "PPPp"),
    endDate: formatInTimeZone(booking.endDate, OPERATIONS_TIME_ZONE, "PPPp"),
    totalAmount: formatCurrency(Number(booking.totalAmount.toFixed(2))),
  };
}

export function normaliseBookingLegDetails(
  bookingLeg: BookingLegWithRelations,
): NormalisedBookingLegDetails {
  const { booking } = bookingLeg;
  const customerName = getUserDisplayName(booking, "user");
  const chauffeurName = getUserDisplayName(booking, "chauffeur");
  const carName = `${booking.car.make} ${booking.car.model} (${booking.car.year})`;
  const customerDetails = getCustomerDetails(booking);

  return {
    bookingLegId: bookingLeg.id,
    bookingId: booking.id,
    bookingReference: booking.bookingReference,
    customerName,
    customerPhone: customerDetails.phone_number || undefined,
    customerEmail: customerDetails.email || undefined,
    chauffeurName,
    legDate: formatInTimeZone(bookingLeg.legDate, OPERATIONS_TIME_ZONE, "PPPP"),
    legStartTime: formatInTimeZone(bookingLeg.legStartTime, OPERATIONS_TIME_ZONE, "PPPp"),
    legEndTime: formatInTimeZone(bookingLeg.legEndTime, OPERATIONS_TIME_ZONE, "PPPp"),
    chauffeurPhone: booking.chauffeur?.phoneNumber || undefined,
    chauffeurEmail: booking.chauffeur?.email || undefined,
    pickupLocation: booking.pickupLocation,
    returnLocation: booking.returnLocation,
    carName,
  };
}

export function normaliseExtensionDetails(
  extension: Prisma.ExtensionGetPayload<{
    include: {
      bookingLeg: {
        include: {
          booking: {
            include: {
              car: { include: { owner: true } };
              user: true;
            };
          };
        };
      };
    };
  }>,
): NormalisedExtensionDetails {
  const { bookingLeg } = extension;
  const { booking } = bookingLeg;
  const customerDetails = getCustomerDetails(booking);

  return {
    bookingId: booking.id,
    customerName: getUserDisplayName(booking, "user"),
    customerEmail: customerDetails.email || undefined,
    customerPhoneNumber: customerDetails.phone_number || undefined,
    carName: `${booking.car.make} ${booking.car.model} (${booking.car.year})`,
    legDate: formatInTimeZone(bookingLeg.legDate, OPERATIONS_TIME_ZONE, "PPPP"),
    extensionHours: extension.extendedDurationHours,
    from: formatInTimeZone(extension.extensionStartTime, OPERATIONS_TIME_ZONE, "p"),
    to: formatInTimeZone(extension.extensionEndTime, OPERATIONS_TIME_ZONE, "p"),
  };
}

/**
 * Generate a unique booking reference.
 * Format: BK-{8 random chars}
 * Example: BK-4U9A1V8Z
 */
export function generateBookingReference(): string {
  const randomBytesArray = randomBytes(8);
  const randomString = Array.from(randomBytesArray)
    .map((byte) => BOOKING_REFERENCE_ALPHABET[byte % BOOKING_REFERENCE_ALPHABET.length])
    .join("");
  return `BK-${randomString}`;
}
