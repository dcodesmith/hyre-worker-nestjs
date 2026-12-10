import { UTCDate } from "@date-fns/utc";
import { Injectable } from "@nestjs/common";
import { addDays, addHours } from "date-fns";
import { formatInTimeZone, fromZonedTime } from "date-fns-tz";
import { TIMEZONE } from "../../config/constants";
import {
  AIRPORT_PICKUP_BUFFER_MINUTES,
  AIRPORT_PICKUP_DRIVE_TIME_MULTIPLIER,
  DAY_BOOKING_DURATION_HOURS,
  FULL_DAY_DURATION_HOURS,
  NIGHT_END_HOUR,
  NIGHT_START_HOUR,
} from "./booking.const";
import { calculateFullDayLegCount, calculateNightLegCount, getDayLegDates } from "./booking.helper";
import { GeneratedLeg, LegGenerationInput } from "./booking.interface";

function zonedDateTime(dateKey: string, hours: number, minutes = 0): Date {
  const hh = String(hours).padStart(2, "0");
  const mm = String(minutes).padStart(2, "0");
  return fromZonedTime(`${dateKey}T${hh}:${mm}:00`, TIMEZONE);
}

function addCalendarDays(dateKey: string, days: number): string {
  return addDays(new UTCDate(`${dateKey}T00:00:00.000Z`), days)
    .toISOString()
    .slice(0, 10);
}

/**
 * Service for generating booking legs for different booking types.
 *
 * This service handles:
 * - DAY bookings: 12-hour legs based on pickup time, one per calendar day
 * - NIGHT bookings: 23:00 - 05:00 legs, one per night
 * - FULL_DAY bookings: 24-hour periods from pickup time
 * - AIRPORT_PICKUP bookings: Single leg based on flight arrival + buffer
 */
@Injectable()
export class BookingLegService {
  /**
   * Generate booking legs based on booking type.
   *
   * @param input - Leg generation parameters
   * @returns Array of generated legs
   * @throws Error if required parameters are missing for the booking type
   */
  generateLegs(input: LegGenerationInput): GeneratedLeg[] {
    const { bookingType } = input;

    switch (bookingType) {
      case "DAY":
        return this.generateDayLegs(input);
      case "NIGHT":
        return this.generateNightLegs(input);
      case "FULL_DAY":
        return this.generateFullDayLegs(input);
      case "AIRPORT_PICKUP":
        return this.generateAirportPickupLegs(input);
      default: {
        const exhaustiveCheck: never = bookingType;
        throw new Error(`Unknown booking type: ${exhaustiveCheck}`);
      }
    }
  }

  /**
   * Generate legs for DAY bookings.
   *
   * DAY bookings have:
   * - One leg per calendar day in the date range
   * - 12-hour duration starting at the pickup time hour
   * - Example: 9 AM pickup → 9 AM - 9 PM
   *
   * @param input - DAY leg input (pickupTime guaranteed by discriminated union)
   * @returns Array of 12-hour legs, one per day
   */
  private generateDayLegs(
    input: Extract<LegGenerationInput, { bookingType: "DAY" }>,
  ): GeneratedLeg[] {
    const { startDate, endDate, pickupTime } = input;

    const { hours, minutes } = this.parsePickupTime(pickupTime);
    const days = getDayLegDates(startDate, endDate);

    return days.map((day) => {
      const dateKey = day.toISOString().slice(0, 10);
      const legStartTime = zonedDateTime(dateKey, hours, minutes);
      const legEndTime = addHours(legStartTime, DAY_BOOKING_DURATION_HOURS);

      return {
        legDate: day,
        legStartTime,
        legEndTime,
      };
    });
  }

  /**
   * Generate legs for NIGHT bookings.
   *
   * NIGHT bookings have:
   * - Fixed hours: 23:00 (11 PM) to 05:00 (5 AM next day)
   * - One leg per night in the date range
   * - Number of nights = ceil((endDate - startDate) / 24 hours)
   *
   * @param input - NIGHT leg input
   * @returns Array of 6-hour legs from 11 PM to 5 AM
   */
  private generateNightLegs(
    input: Extract<LegGenerationInput, { bookingType: "NIGHT" }>,
  ): GeneratedLeg[] {
    const { startDate, endDate } = input;

    const legs: GeneratedLeg[] = [];
    const numberOfNights = calculateNightLegCount(startDate, endDate);
    const startDateKey = formatInTimeZone(startDate, TIMEZONE, "yyyy-MM-dd");

    for (let i = 0; i < numberOfNights; i++) {
      const nightDateKey = addCalendarDays(startDateKey, i);
      const nextDateKey = addCalendarDays(startDateKey, i + 1);

      // Leg starts at 11 PM Lagos time on the night date and ends at 5 AM Lagos time the next day
      const legStartTime = zonedDateTime(nightDateKey, NIGHT_START_HOUR);
      const legEndTime = zonedDateTime(nextDateKey, NIGHT_END_HOUR);

      legs.push({
        legDate: new Date(`${nightDateKey}T00:00:00.000Z`),
        legStartTime,
        legEndTime,
      });
    }

    return legs;
  }

  /**
   * Generate legs for FULL_DAY bookings.
   *
   * FULL_DAY bookings have:
   * - 24-hour periods starting from pickup time
   * - Number of legs = ceil(totalHours / 24)
   * - Each leg is exactly 24 hours
   *
   * @param input - FULL_DAY leg input (pickupTime guaranteed by discriminated union)
   * @returns Array of 24-hour legs
   */
  private generateFullDayLegs(
    input: Extract<LegGenerationInput, { bookingType: "FULL_DAY" }>,
  ): GeneratedLeg[] {
    const { startDate, endDate, pickupTime } = input;

    const { hours, minutes } = this.parsePickupTime(pickupTime);
    const startDateKey = formatInTimeZone(startDate, TIMEZONE, "yyyy-MM-dd");

    // Calculate base start time on the start date in Africa/Lagos
    const baseStartTime = zonedDateTime(startDateKey, hours, minutes);

    // Calculate total hours and number of legs
    const numberOfLegs = calculateFullDayLegCount(startDate, endDate, baseStartTime);

    const legs: GeneratedLeg[] = [];

    for (let i = 0; i < numberOfLegs; i++) {
      const legStartTime = addHours(baseStartTime, i * FULL_DAY_DURATION_HOURS);
      const legEndTime = addHours(legStartTime, FULL_DAY_DURATION_HOURS);

      legs.push({
        legDate: new Date(`${addCalendarDays(startDateKey, i)}T00:00:00.000Z`),
        legStartTime,
        legEndTime,
      });
    }

    return legs;
  }

  /**
   * Generate leg for AIRPORT_PICKUP bookings.
   *
   * AIRPORT_PICKUP bookings have:
   * - Single leg
   * - Start: flight arrival time + 40-minute buffer
   * - End: start time + (drive time × 1.2 buffer)
   * - Preserves exact minutes from flight arrival
   *
   * @param input - AIRPORT_PICKUP leg input
   * @returns Single-element array with the airport pickup leg
   */
  private generateAirportPickupLegs(
    input: Extract<LegGenerationInput, { bookingType: "AIRPORT_PICKUP" }>,
  ): GeneratedLeg[] {
    const { startDate, flightArrivalTime, driveTimeMinutes } = input;

    // API clients send startDate with the pickup buffer already applied.
    const legStartTime = flightArrivalTime
      ? new Date(flightArrivalTime.getTime() + AIRPORT_PICKUP_BUFFER_MINUTES * 60 * 1000)
      : new Date(startDate);

    // Calculate end time based on drive time with 20% buffer
    // Default to 2 hours if drive time is not provided
    const effectiveDriveTime = driveTimeMinutes ?? 120;
    const bufferedDriveTimeMs =
      Math.ceil(effectiveDriveTime * AIRPORT_PICKUP_DRIVE_TIME_MULTIPLIER) * 60 * 1000;
    const legEndTime = new Date(legStartTime.getTime() + bufferedDriveTimeMs);

    return [
      {
        legDate: legStartTime,
        legStartTime,
        legEndTime,
      },
    ];
  }

  /**
   * Parse pickup time string into hours and minutes.
   *
   * **Note:** This method assumes pickupTime has been validated by the DTO.
   * The DTO ensures the format matches: H:MM AM/PM (e.g., "9 AM", "9:30 PM")
   *
   * @param pickupTime - Pre-validated time string in H:MM AM/PM format
   * @returns Object with hours (0-23) and minutes (0-59)
   */
  private parsePickupTime(pickupTime: string): { hours: number; minutes: number } {
    const match = /^(\d{1,2})(?::(\d{2}))?\s*(AM|PM)$/i.exec(pickupTime.trim());

    const [, hourStr, minuteStr, period] = match;
    let hours = Number.parseInt(hourStr, 10);
    const minutes = minuteStr ? Number.parseInt(minuteStr, 10) : 0;
    const isPM = period.toUpperCase() === "PM";

    // Convert to 24-hour format
    if (isPM && hours !== 12) {
      hours += 12;
    } else if (!isPM && hours === 12) {
      hours = 0; // 12 AM is midnight (00:00)
    }

    return { hours, minutes };
  }
}
