import { Test } from "@nestjs/testing";
import { addHours } from "date-fns";
import { formatInTimeZone } from "date-fns-tz";
import Decimal from "decimal.js";
import fc from "fast-check";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { mockPinoLoggerToken } from "@/testing/nest-pino-logger.mock";
import { TIMEZONE } from "../../config/constants";
import { PromotionService } from "../promotion/promotion.service";
import { RatesService } from "../rates/rates.service";
import { BookingCalculationService } from "./booking-calculation.service";
import { BookingLegService } from "./booking-leg.service";

describe("Booking financials and Lagos leg-generation property tests", () => {
  let calcService: BookingCalculationService;
  let legService: BookingLegService;
  let getRatesMock: ReturnType<typeof vi.fn>;

  beforeAll(async () => {
    getRatesMock = vi.fn();

    const module = await Test.createTestingModule({
      providers: [
        BookingCalculationService,
        BookingLegService,
        { provide: RatesService, useValue: { getRates: getRatesMock } },
        {
          provide: PromotionService,
          useValue: { findOverlappingPromotions: vi.fn().mockResolvedValue([]) },
        },
      ],
    })
      .useMocker(mockPinoLoggerToken)
      .compile();

    calcService = module.get(BookingCalculationService);
    legService = module.get(BookingLegService);
  });

  it("maintains exact Decimal accounting invariants and owner-payout isolation across random pricing inputs", async () => {
    const scenarioArb = fc.record({
      bookingType: fc.constantFrom("DAY", "NIGHT", "FULL_DAY", "AIRPORT_PICKUP") as fc.Arbitrary<
        "DAY" | "NIGHT" | "FULL_DAY" | "AIRPORT_PICKUP"
      >,
      legCount: fc.integer({ min: 1, max: 10 }),
      baseRate: fc.integer({ min: 10_000, max: 500_000 }),
      fuelUpgradeRate: fc.integer({ min: 0, max: 50_000 }),
      requiresFullTank: fc.boolean(),
      pricingIncludesFuel: fc.boolean(),
      platformAddonPrice: fc.integer({ min: 0, max: 50_000 }),
      ownerAddonPrice: fc.integer({ min: 0, max: 50_000 }),
      platformFeePct: fc.integer({ min: 0, max: 20 }),
      vatPct: fc.constantFrom(0, 7.5, 10),
      commissionPct: fc.integer({ min: 0, max: 30 }),
      referralDiscount: fc.integer({ min: 0, max: 200_000 }),
      creditBalance: fc.integer({ min: 0, max: 200_000 }),
      requestedCredits: fc.integer({ min: 0, max: 200_000 }),
    });

    await fc.assert(
      fc.asyncProperty(scenarioArb, async (s) => {
        getRatesMock.mockResolvedValue({
          platformCustomerServiceFeeRatePercent: new Decimal(s.platformFeePct),
          vatRatePercent: new Decimal(s.vatPct),
          platformFleetOwnerCommissionRatePercent: new Decimal(s.commissionPct),
        });

        const legCount = s.bookingType === "AIRPORT_PICKUP" ? 1 : s.legCount;
        const legs = Array.from({ length: legCount }, (_, i) => {
          const start = new Date(Date.UTC(2026, 6, 1 + i, 8, 0, 0));
          return {
            legDate: new Date(Date.UTC(2026, 6, 1 + i)),
            legStartTime: start,
            legEndTime: addHours(start, 12),
          };
        });

        const addons = [
          ...(s.platformAddonPrice > 0
            ? [
                {
                  id: "addon-plat",
                  code: "SECURITY_ESCORT",
                  name: "Security Escort",
                  pricingUnit: "PER_BOOKING" as const,
                  financialTreatment: "PLATFORM" as const,
                  unitPrice: new Decimal(s.platformAddonPrice),
                  quantity: 1,
                  totalPrice: new Decimal(s.platformAddonPrice),
                },
              ]
            : []),
          ...(s.ownerAddonPrice > 0
            ? [
                {
                  id: "addon-owner",
                  code: "CHILD_SEAT",
                  name: "Child Seat",
                  pricingUnit: "PER_BOOKING" as const,
                  financialTreatment: "FLEET_OWNER" as const,
                  unitPrice: new Decimal(s.ownerAddonPrice),
                  quantity: 1,
                  totalPrice: new Decimal(s.ownerAddonPrice),
                },
              ]
            : []),
        ];

        const baseInput = {
          bookingType: s.bookingType,
          legs,
          car: {
            dayRate: s.baseRate,
            nightRate: s.baseRate,
            fullDayRate: s.baseRate,
            airportPickupRate: s.baseRate,
            fuelUpgradeRate: s.fuelUpgradeRate,
            pricingIncludesFuel: s.pricingIncludesFuel,
          },
          addons,
          requiresFullTank: s.requiresFullTank,
        };

        const result = await calcService.calculateBookingCost({
          ...baseInput,
          referralDiscountAmount: new Decimal(s.referralDiscount),
          userCreditsBalance: new Decimal(s.creditBalance),
          creditsToUse: new Decimal(s.requestedCredits),
        });

        // Non-negativity & minimum payable invariant
        expect(result.netTotal.gte(0)).toBe(true);
        expect(result.fuelUpgradeCost.gte(0)).toBe(true);
        expect(result.subtotalAfterDiscounts.gte(1)).toBe(true);
        expect(result.totalAmount.gte(1)).toBe(true);
        expect(result.fleetOwnerPayoutAmountNet.gte(0)).toBe(true);

        // Exact accounting identities
        expect(
          result.netTotalWithAddons.equals(
            result.netTotal.add(result.addonTotal).add(result.fuelUpgradeCost),
          ),
        ).toBe(true);
        expect(
          result.subtotalBeforeDiscounts.equals(
            result.netTotalWithAddons.add(result.platformCustomerServiceFeeAmount),
          ),
        ).toBe(true);
        expect(
          result.subtotalAfterDiscounts.equals(
            result.subtotalBeforeDiscounts
              .sub(result.referralDiscountAmount)
              .sub(result.creditsUsed),
          ),
        ).toBe(true);
        expect(result.totalAmount.equals(result.subtotalAfterDiscounts.add(result.vatAmount))).toBe(
          true,
        );

        // Credits cannot exceed balance or applicable cap
        expect(result.creditsUsed.lte(s.creditBalance)).toBe(true);
        expect(result.creditsUsed.lte(result.creditsApplicable)).toBe(true);
        expect(result.creditsUsed.lte(s.requestedCredits)).toBe(true);

        // Tripdly funds referral discounts & credits, so owner payout never drops when discounts apply
        const undiscounted = await calcService.calculateBookingCost(baseInput);
        expect(
          result.fleetOwnerPayoutAmountNet.equals(undiscounted.fleetOwnerPayoutAmountNet),
        ).toBe(true);
      }),
      { numRuns: 100 },
    );
  });

  it("generates strictly ordered Africa/Lagos legs with exact durations across random dates and booking types", () => {
    const dateSpanArb = fc.record({
      bookingType: fc.constantFrom("DAY", "NIGHT", "FULL_DAY") as fc.Arbitrary<
        "DAY" | "NIGHT" | "FULL_DAY"
      >,
      dayOffset: fc.integer({ min: 0, max: 365 }),
      spanDays: fc.integer({ min: 1, max: 7 }),
      pickupHour: fc.integer({ min: 6, max: 21 }),
    });

    fc.assert(
      fc.property(dateSpanArb, ({ bookingType, dayOffset, spanDays, pickupHour }) => {
        const startDate = new Date(Date.UTC(2026, 0, 1 + dayOffset));
        const endDate = new Date(Date.UTC(2026, 0, 1 + dayOffset + spanDays));
        const hour12 = pickupHour % 12 === 0 ? 12 : pickupHour % 12;
        const period = pickupHour < 12 ? "AM" : "PM";
        const pickupTime = `${hour12}:00 ${period}`;
        const expectedHour24 = `${String(pickupHour).padStart(2, "0")}:00`;

        const legs =
          bookingType === "NIGHT"
            ? legService.generateLegs({ bookingType, startDate, endDate })
            : legService.generateLegs({ bookingType, startDate, endDate, pickupTime });

        expect(legs.length).toBeGreaterThanOrEqual(1);

        const expectedDurationMs =
          (bookingType === "DAY" ? 12 : bookingType === "NIGHT" ? 6 : 24) * 60 * 60 * 1000;

        for (let i = 0; i < legs.length; i += 1) {
          const leg = legs[i];
          expect(leg.legEndTime.getTime() - leg.legStartTime.getTime()).toBe(expectedDurationMs);
          if (i > 0) {
            expect(leg.legStartTime.getTime()).toBeGreaterThan(legs[i - 1].legStartTime.getTime());
          }
          if (bookingType === "NIGHT") {
            expect(formatInTimeZone(leg.legStartTime, TIMEZONE, "HH:mm")).toBe("23:00");
            expect(formatInTimeZone(leg.legEndTime, TIMEZONE, "HH:mm")).toBe("05:00");
          } else {
            expect(formatInTimeZone(leg.legStartTime, TIMEZONE, "HH:mm")).toBe(expectedHour24);
          }
        }
      }),
      { numRuns: 100 },
    );
  });
});
