import type { NormalisedBookingLegDetails } from "../types";
import type { TripCardData } from "./booking-email-cards";

export function firstNameFrom(fullName: string): string {
  const trimmed = fullName.trim();
  if (!trimmed) {
    return "";
  }
  const firstToken = trimmed.split(/\s+/)[0] || trimmed;
  if (firstToken.length >= 2 && /^[A-Z]+$/.test(firstToken)) {
    return `${firstToken[0]}${firstToken.slice(1).toLowerCase()}`;
  }
  return firstToken;
}

/** Maps a booking leg to the trip card shape (route + booking reference). */
export function bookingLegToTripCardData(leg: NormalisedBookingLegDetails): TripCardData {
  return {
    bookingReference: leg.bookingReference,
    carName: leg.carName,
    pickupLocation: leg.pickupLocation,
    returnLocation: leg.returnLocation,
    startDate: leg.legStartTime,
    endDate: leg.legEndTime,
  };
}
