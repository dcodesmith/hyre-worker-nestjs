import { Test, TestingModule } from "@nestjs/testing";
import { beforeEach, describe, expect, it } from "vitest";
import {
  AIRPORT_PICKUP_BUFFER_MINUTES,
  AIRPORT_PICKUP_DRIVE_TIME_MULTIPLIER,
} from "./booking.const";
import { LegGenerationInput } from "./booking.interface";
import { BookingLegService } from "./booking-leg.service";

describe("BookingLegService", () => {
  let service: BookingLegService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [BookingLegService],
    }).compile();

    service = module.get<BookingLegService>(BookingLegService);
  });
  describe("DAY bookings", () => {
    it("should generate one leg for single-day booking in Africa/Lagos time", () => {
      const input: LegGenerationInput = {
        startDate: new Date("2025-03-01T08:00:00Z"), // 9:00 AM WAT
        endDate: new Date("2025-03-01T20:00:00Z"), // 9:00 PM WAT
        bookingType: "DAY",
        pickupTime: "9 AM",
      };

      const legs = service.generateLegs(input);

      expect(legs).toHaveLength(1);
      expect(legs[0].legDate.toISOString().startsWith("2025-03-01")).toBe(true);
      expect(legs[0].legStartTime.toISOString()).toBe("2025-03-01T08:00:00.000Z"); // 9:00 AM WAT
      expect(legs[0].legEndTime.toISOString()).toBe("2025-03-01T20:00:00.000Z"); // 9:00 PM WAT
    });

    it("should generate multiple legs for multi-day booking in Africa/Lagos time", () => {
      const input: LegGenerationInput = {
        startDate: new Date("2025-03-01T09:00:00Z"), // 10:00 AM WAT
        endDate: new Date("2025-03-03T21:00:00Z"), // 10:00 PM WAT
        bookingType: "DAY",
        pickupTime: "10 AM",
      };

      const legs = service.generateLegs(input);

      expect(legs).toHaveLength(3);
      expect(legs[0].legDate.toISOString().startsWith("2025-03-01")).toBe(true);
      expect(legs[1].legDate.toISOString().startsWith("2025-03-02")).toBe(true);
      expect(legs[2].legDate.toISOString().startsWith("2025-03-03")).toBe(true);

      for (const leg of legs) {
        expect(leg.legStartTime.getUTCHours()).toBe(9); // 10:00 AM WAT
        expect(leg.legEndTime.getUTCHours()).toBe(21); // 10:00 PM WAT
      }
    });

    it("should handle PM pickup time correctly", () => {
      const input: LegGenerationInput = {
        startDate: new Date("2025-03-01T13:00:00Z"), // 2:00 PM WAT
        endDate: new Date("2025-03-01T22:59:59Z"), // 11:59:59 PM WAT
        bookingType: "DAY",
        pickupTime: "2 PM",
      };

      const legs = service.generateLegs(input);

      expect(legs).toHaveLength(1);
      expect(legs[0].legStartTime.toISOString()).toBe("2025-03-01T13:00:00.000Z"); // 2:00 PM WAT
      expect(legs[0].legEndTime.toISOString()).toBe("2025-03-02T01:00:00.000Z"); // 2:00 AM WAT
    });

    it("should handle pickup time with minutes", () => {
      const input: LegGenerationInput = {
        startDate: new Date("2025-03-01T08:30:00Z"), // 9:30 AM WAT
        endDate: new Date("2025-03-01T20:30:00Z"), // 9:30 PM WAT
        bookingType: "DAY",
        pickupTime: "9:30 AM",
      };

      const legs = service.generateLegs(input);

      expect(legs).toHaveLength(1);
      expect(legs[0].legStartTime.toISOString()).toBe("2025-03-01T08:30:00.000Z"); // 9:30 AM WAT
      expect(legs[0].legEndTime.toISOString()).toBe("2025-03-01T20:30:00.000Z"); // 9:30 PM WAT
    });

    it("should handle Lagos midnight end date edge case", () => {
      // End date at exactly Lagos midnight (00:00:00.000 WAT = 23:00:00.000Z) should not add an extra day
      const input: LegGenerationInput = {
        startDate: new Date("2025-02-28T23:00:00.000Z"), // 2025-03-01 00:00 WAT
        endDate: new Date("2025-03-01T23:00:00.000Z"), // 2025-03-02 00:00 WAT
        bookingType: "DAY",
        pickupTime: "9 AM",
      };

      const legs = service.generateLegs(input);

      // Should only be 1 leg (March 1st), not 2
      expect(legs).toHaveLength(1);
      expect(legs[0].legDate.toISOString().startsWith("2025-03-01")).toBe(true);
      expect(legs[0].legStartTime.toISOString()).toBe("2025-03-01T08:00:00.000Z");
      expect(legs[0].legEndTime.toISOString()).toBe("2025-03-01T20:00:00.000Z");
    });
  });

  describe("NIGHT bookings", () => {
    it("should generate one leg for single-night booking in Africa/Lagos time", () => {
      const input: LegGenerationInput = {
        startDate: new Date("2025-03-01T22:00:00Z"), // 11:00 PM WAT
        endDate: new Date("2025-03-02T04:00:00Z"), // 5:00 AM WAT
        bookingType: "NIGHT",
      };

      const legs = service.generateLegs(input);

      expect(legs).toHaveLength(1);
      expect(legs[0].legStartTime.toISOString()).toBe("2025-03-01T22:00:00.000Z"); // 11:00 PM WAT
      expect(legs[0].legEndTime.toISOString()).toBe("2025-03-02T04:00:00.000Z"); // 5:00 AM WAT
    });

    it("should generate multiple legs for multi-night booking in Africa/Lagos time", () => {
      const input: LegGenerationInput = {
        startDate: new Date("2025-03-01T22:00:00Z"), // 11:00 PM WAT
        endDate: new Date("2025-03-04T04:00:00Z"), // 5:00 AM WAT
        bookingType: "NIGHT",
      };

      const legs = service.generateLegs(input);

      expect(legs).toHaveLength(3);

      for (const leg of legs) {
        expect(leg.legStartTime.getUTCHours()).toBe(22); // 11:00 PM WAT
        expect(leg.legEndTime.getUTCHours()).toBe(4); // 5:00 AM WAT
      }
    });

    it("should have leg end time on the next day", () => {
      const input: LegGenerationInput = {
        startDate: new Date("2025-03-01T22:00:00Z"),
        endDate: new Date("2025-03-02T04:00:00Z"),
        bookingType: "NIGHT",
      };

      const legs = service.generateLegs(input);

      const legStartDay = legs[0].legStartTime.getUTCDate();
      const legEndDay = legs[0].legEndTime.getUTCDate();

      expect(legEndDay).toBe(legStartDay + 1);
    });

    it("should generate at least one leg even for very short booking", () => {
      const input: LegGenerationInput = {
        startDate: new Date("2025-03-01T22:00:00Z"),
        endDate: new Date("2025-03-01T23:00:00Z"),
        bookingType: "NIGHT",
      };

      const legs = service.generateLegs(input);

      expect(legs.length).toBeGreaterThanOrEqual(1);
    });
  });

  describe("FULL_DAY bookings", () => {
    it("should generate one leg for single 24-hour period in Africa/Lagos time", () => {
      const input: LegGenerationInput = {
        startDate: new Date("2025-03-01T09:00:00Z"), // 10:00 AM WAT
        endDate: new Date("2025-03-02T09:00:00Z"), // 10:00 AM WAT
        bookingType: "FULL_DAY",
        pickupTime: "10 AM",
      };

      const legs = service.generateLegs(input);

      expect(legs).toHaveLength(1);
      expect(legs[0].legStartTime.toISOString()).toBe("2025-03-01T09:00:00.000Z"); // 10:00 AM WAT
      expect(legs[0].legEndTime.toISOString()).toBe("2025-03-02T09:00:00.000Z"); // 10:00 AM WAT

      const durationMs = legs[0].legEndTime.getTime() - legs[0].legStartTime.getTime();
      const durationHours = durationMs / (1000 * 60 * 60);
      expect(durationHours).toBe(24);
    });

    it("should generate multiple legs for multi-day booking", () => {
      const input: LegGenerationInput = {
        startDate: new Date("2025-03-01T09:00:00Z"),
        endDate: new Date("2025-03-03T12:00:00Z"),
        bookingType: "FULL_DAY",
        pickupTime: "10 AM",
      };

      const legs = service.generateLegs(input);

      expect(legs.length).toBeGreaterThanOrEqual(2);

      // All legs should be exactly 24 hours
      for (const leg of legs) {
        const durationMs = leg.legEndTime.getTime() - leg.legStartTime.getTime();
        const durationHours = durationMs / (1000 * 60 * 60);
        expect(durationHours).toBe(24);
      }
    });

    it("should chain legs consecutively (each starts when previous ends)", () => {
      const input: LegGenerationInput = {
        startDate: new Date("2025-03-01T07:00:00Z"),
        endDate: new Date("2025-03-04T07:00:00Z"),
        bookingType: "FULL_DAY",
        pickupTime: "8 AM",
      };

      const legs = service.generateLegs(input);

      for (let i = 1; i < legs.length; i++) {
        const previousLegEnd = legs[i - 1].legEndTime.getTime();
        const currentLegStart = legs[i].legStartTime.getTime();
        expect(currentLegStart).toBe(previousLegEnd);
      }
    });

    it("should handle PM pickup times", () => {
      const input: LegGenerationInput = {
        startDate: new Date("2025-03-01T17:00:00Z"), // 6:00 PM WAT
        endDate: new Date("2025-03-02T17:00:00Z"), // 6:00 PM WAT
        bookingType: "FULL_DAY",
        pickupTime: "6 PM",
      };

      const legs = service.generateLegs(input);

      expect(legs[0].legStartTime.toISOString()).toBe("2025-03-01T17:00:00.000Z"); // 6:00 PM WAT
    });
  });

  describe("AIRPORT_PICKUP bookings", () => {
    it("should generate single leg with 40-minute buffer after flight arrival", () => {
      const flightArrival = new Date("2025-03-01T14:00:00Z"); // 2 PM

      const input: LegGenerationInput = {
        startDate: new Date("2025-03-01T14:00:00Z"),
        endDate: new Date("2025-03-01T18:00:00Z"),
        bookingType: "AIRPORT_PICKUP",
        flightArrivalTime: flightArrival,
        driveTimeMinutes: 60,
      };

      const legs = service.generateLegs(input);

      expect(legs).toHaveLength(1);

      // Leg should start 40 minutes after flight arrival
      const expectedStartMs = flightArrival.getTime() + 40 * 60 * 1000;
      expect(legs[0].legStartTime.getTime()).toBe(expectedStartMs);
    });

    it("should calculate end time with 20% buffer on drive time", () => {
      const flightArrival = new Date("2025-03-01T14:00:00Z");
      const driveTimeMinutes = 60;

      const input: LegGenerationInput = {
        startDate: new Date("2025-03-01T14:00:00Z"),
        endDate: new Date("2025-03-01T18:00:00Z"),
        bookingType: "AIRPORT_PICKUP",
        flightArrivalTime: flightArrival,
        driveTimeMinutes,
      };

      const legs = service.generateLegs(input);

      // Expected: start + (driveTime × 1.2)
      // Start = 14:40 (arrival + 40min buffer)
      // End = 14:40 + (60 × 1.2) = 14:40 + 72min = 15:52
      const expectedStartMs = flightArrival.getTime() + AIRPORT_PICKUP_BUFFER_MINUTES * 60 * 1000;
      const expectedEndMs = expectedStartMs + driveTimeMinutes * 1.2 * 60 * 1000;

      expect(legs[0].legEndTime.getTime()).toBe(expectedEndMs);
    });

    it("should use 2-hour default drive time if not provided", () => {
      const flightArrival = new Date("2025-03-01T14:00:00Z");

      const input: LegGenerationInput = {
        startDate: new Date("2025-03-01T14:00:00Z"),
        endDate: new Date("2025-03-01T18:00:00Z"),
        bookingType: "AIRPORT_PICKUP",
        flightArrivalTime: flightArrival,
      };

      const legs = service.generateLegs(input);

      // Default drive time is 120 minutes with 1.2× buffer = 144 minutes
      const expectedStartMs = flightArrival.getTime() + AIRPORT_PICKUP_BUFFER_MINUTES * 60 * 1000;
      const expectedEndMs = expectedStartMs + 120 * 1.2 * 60 * 1000;

      expect(legs[0].legEndTime.getTime()).toBe(expectedEndMs);
    });

    it("treats startDate as already buffered when flight arrival is absent", () => {
      const startDate = new Date("2025-03-01T14:40:00Z");

      const input: LegGenerationInput = {
        startDate,
        endDate: new Date("2025-03-01T18:00:00Z"),
        bookingType: "AIRPORT_PICKUP",
        driveTimeMinutes: 60,
      };

      const legs = service.generateLegs(input);

      expect(legs[0].legStartTime).toEqual(startDate);
      expect(legs[0].legDate).toEqual(startDate);
      expect(legs[0].legEndTime).toEqual(
        new Date(
          startDate.getTime() + Math.ceil(60 * AIRPORT_PICKUP_DRIVE_TIME_MULTIPLIER) * 60 * 1000,
        ),
      );
    });

    it("ceils the drive buffer to whole minutes and dates the leg from the buffered start", () => {
      const flightArrival = new Date("2025-03-01T14:00:00Z");

      const input: LegGenerationInput = {
        startDate: flightArrival,
        endDate: flightArrival,
        bookingType: "AIRPORT_PICKUP",
        flightArrivalTime: flightArrival,
        driveTimeMinutes: 61,
      };

      const legs = service.generateLegs(input);
      const expectedStart = new Date(
        flightArrival.getTime() + AIRPORT_PICKUP_BUFFER_MINUTES * 60 * 1000,
      );

      expect(legs[0].legStartTime).toEqual(expectedStart);
      expect(legs[0].legDate).toEqual(expectedStart);
      expect(legs[0].legEndTime).toEqual(
        new Date(
          expectedStart.getTime() +
            Math.ceil(61 * AIRPORT_PICKUP_DRIVE_TIME_MULTIPLIER) * 60 * 1000,
        ),
      );
    });

    it("should preserve exact minutes from flight arrival time", () => {
      // Flight arrives at 14:25 (not on the hour)
      const flightArrival = new Date("2025-03-01T14:25:00Z");

      const input: LegGenerationInput = {
        startDate: new Date("2025-03-01T14:25:00Z"),
        endDate: new Date("2025-03-01T18:00:00Z"),
        bookingType: "AIRPORT_PICKUP",
        flightArrivalTime: flightArrival,
        driveTimeMinutes: 45,
      };

      const legs = service.generateLegs(input);

      // Start should be 14:25 + 40min = 15:05
      expect(legs[0].legStartTime.getUTCHours()).toBe(15);
      expect(legs[0].legStartTime.getUTCMinutes()).toBe(5);
    });
  });

  describe("getEffectiveEndDate (midnight edge case)", () => {
    it("should subtract 1ms from exact Lagos midnight", () => {
      const input: LegGenerationInput = {
        startDate: new Date("2025-02-28T23:00:00.000Z"), // 2025-03-01 00:00 WAT
        endDate: new Date("2025-03-02T23:00:00.000Z"), // 2025-03-03 00:00 WAT (exact Lagos midnight)
        bookingType: "DAY",
        pickupTime: "9 AM",
      };

      const legs = service.generateLegs(input);

      // Should be 2 days (Mar 1, Mar 2), not 3
      expect(legs).toHaveLength(2);
    });

    it("should not modify non-midnight end dates", () => {
      const input: LegGenerationInput = {
        startDate: new Date("2025-03-01T08:00:00.000Z"),
        endDate: new Date("2025-03-03T12:00:00.000Z"), // Not midnight
        bookingType: "DAY",
        pickupTime: "9 AM",
      };

      const legs = service.generateLegs(input);

      // Should be 3 days (Mar 1, Mar 2, Mar 3)
      expect(legs).toHaveLength(3);
    });

    it("should not crash when startDate equals endDate at Lagos midnight (defensive)", () => {
      // This edge case is now blocked by DTO validation (endDate > startDate),
      // but the service handles it defensively to avoid RangeError from eachDayOfInterval
      const input: LegGenerationInput = {
        startDate: new Date("2025-02-28T23:00:00.000Z"), // 2025-03-01 00:00 WAT
        endDate: new Date("2025-02-28T23:00:00.000Z"), // Same as startDate, both Lagos midnight
        bookingType: "DAY",
        pickupTime: "9 AM",
      };

      // Should not throw, instead generates 1 leg for that day
      const legs = service.generateLegs(input);

      expect(legs).toHaveLength(1);
      expect(legs[0].legDate.toISOString().startsWith("2025-03-01")).toBe(true);
    });
  });
});
