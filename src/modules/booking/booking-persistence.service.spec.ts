import { ConfigService } from "@nestjs/config";
import { Test, type TestingModule } from "@nestjs/testing";
import {
  BookingStatus,
  CarApprovalStatus,
  FleetOwnerStatus,
  PaymentStatus,
  type Prisma,
} from "@prisma/client";
import Decimal from "decimal.js";
import { describe, expect, it, vi } from "vitest";
import { createBookingFinancials, createCar } from "../../shared/helper.fixtures";
import { DatabaseService } from "../database/database.service";
import {
  BookingCreationFailedException,
  CarNotAvailableException,
  CarNotFoundException,
} from "./booking.error";
import { BookingPersistenceService } from "./booking-persistence.service";
import type { CreateBookingDto } from "./dto/create-booking.dto";

describe("BookingPersistenceService", () => {
  it("marks booking unpaid only when status is not PAID", async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const databaseService = {
      car: { findUnique: vi.fn() },
      booking: { updateMany },
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BookingPersistenceService,
        { provide: DatabaseService, useValue: databaseService },
        { provide: ConfigService, useValue: { get: vi.fn().mockReturnValue("DNMM") } },
      ],
    }).compile();

    const service = module.get<BookingPersistenceService>(BookingPersistenceService);
    await service.markBookingUnpaid("booking-1");

    expect(updateMany).toHaveBeenCalledWith({
      where: { id: "booking-1", paymentStatus: { not: PaymentStatus.PAID } },
      data: { paymentStatus: PaymentStatus.UNPAID },
    });
  });

  it("returns car with pricing fields when car and fleet owner are approved", async () => {
    const car = {
      id: "car-1",
      ownerId: "owner-123",
      serviceTier: "STANDARD",
      vehicleType: "SEDAN",
      dayRate: 15000,
      nightRate: 20000,
      fullDayRate: 25000,
      airportPickupRate: 30000,
      fuelUpgradeRate: 5000,
      pricingIncludesFuel: false,
    };
    const databaseService = {
      car: {
        findUnique: vi.fn().mockResolvedValue({
          ...car,
          approvalStatus: CarApprovalStatus.APPROVED,
          owner: {
            fleetOwnerStatus: FleetOwnerStatus.APPROVED,
            hasOnboarded: true,
          },
        }),
      },
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BookingPersistenceService,
        { provide: DatabaseService, useValue: databaseService },
        { provide: ConfigService, useValue: { get: vi.fn().mockReturnValue("DNMM") } },
      ],
    }).compile();

    const service = module.get<BookingPersistenceService>(BookingPersistenceService);
    await expect(service.fetchCarWithPricing("car-1")).resolves.toEqual(car);
    expect(databaseService.car.findUnique).toHaveBeenCalledWith({
      where: { id: "car-1" },
      select: {
        id: true,
        ownerId: true,
        approvalStatus: true,
        owner: {
          select: {
            fleetOwnerStatus: true,
            hasOnboarded: true,
          },
        },
        serviceTier: true,
        vehicleType: true,
        dayRate: true,
        nightRate: true,
        fullDayRate: true,
        airportPickupRate: true,
        fuelUpgradeRate: true,
        pricingIncludesFuel: true,
      },
    });
  });

  it.each([
    [
      "unapproved car",
      {
        approvalStatus: CarApprovalStatus.PENDING,
        owner: { fleetOwnerStatus: FleetOwnerStatus.APPROVED, hasOnboarded: true },
      },
    ],
    [
      "on-hold fleet owner",
      {
        approvalStatus: CarApprovalStatus.APPROVED,
        owner: { fleetOwnerStatus: FleetOwnerStatus.ON_HOLD, hasOnboarded: true },
      },
    ],
    [
      "unonboarded fleet owner",
      {
        approvalStatus: CarApprovalStatus.APPROVED,
        owner: { fleetOwnerStatus: FleetOwnerStatus.APPROVED, hasOnboarded: false },
      },
    ],
  ])("throws CarNotAvailableException for %s", async (_label, overrides) => {
    const databaseService = {
      car: {
        findUnique: vi.fn().mockResolvedValue({
          id: "car-1",
          ownerId: "owner-123",
          serviceTier: "STANDARD",
          vehicleType: "SEDAN",
          dayRate: 15000,
          nightRate: 20000,
          fullDayRate: 25000,
          airportPickupRate: 30000,
          fuelUpgradeRate: 5000,
          pricingIncludesFuel: false,
          ...overrides,
        }),
      },
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BookingPersistenceService,
        { provide: DatabaseService, useValue: databaseService },
        { provide: ConfigService, useValue: { get: vi.fn().mockReturnValue("DNMM") } },
      ],
    }).compile();

    const service = module.get<BookingPersistenceService>(BookingPersistenceService);
    await expect(service.fetchCarWithPricing("car-1")).rejects.toThrow(CarNotAvailableException);
  });

  it("throws CarNotFoundException when car is missing", async () => {
    const databaseService = {
      car: { findUnique: vi.fn().mockResolvedValue(null) },
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BookingPersistenceService,
        { provide: DatabaseService, useValue: databaseService },
        { provide: ConfigService, useValue: { get: vi.fn().mockReturnValue("DNMM") } },
      ],
    }).compile();

    const service = module.get<BookingPersistenceService>(BookingPersistenceService);
    await expect(service.fetchCarWithPricing("car-404")).rejects.toThrow(CarNotFoundException);
  });

  it("uses the external flight ID for lookup while preserving a UUID primary key", async () => {
    const flightRecordId = "0198f0d0-21e8-7000-8000-000000000001";
    const upsert = vi.fn().mockResolvedValue({ id: flightRecordId });
    const updateMany = vi.fn().mockResolvedValue({ count: 0 });
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BookingPersistenceService,
        { provide: DatabaseService, useValue: {} },
        { provide: ConfigService, useValue: { get: vi.fn().mockReturnValue("DNMM") } },
      ],
    }).compile();
    const service = module.get<BookingPersistenceService>(BookingPersistenceService);
    const departureTime = new Date("2030-01-01T22:00:00.000Z");
    const arrivalTime = new Date("2030-01-02T05:30:00.000Z");

    await expect(
      service.createFlightRecordIfNeeded(
        { flight: { upsert, updateMany } },
        {
          carId: "car-1",
          bookingType: "AIRPORT_PICKUP",
          startDate: new Date("2030-01-02T06:10:00.000Z"),
          endDate: new Date("2030-01-02T18:10:00.000Z"),
          pickupAddress: "Murtala Muhammed International Airport",
          pickupTime: "6:10 AM",
          dropOffAddress: "Victoria Island, Lagos",
          flightNumber: "BA74",
          sameLocation: false,
          addonIds: [],
          requiresFullTank: false,
          useCredits: 0,
          expectedTotalAmount: "10000",
        },
        {
          flightId: "fa-flight-1",
          flightNumber: "BA74",
          departureTime,
          arrivalTime,
          originCode: "EGLL",
          originCodeIATA: "LHR",
          originTimezone: "Europe/London",
          originName: "London Heathrow",
          destinationCode: "DNMM",
          destinationIATA: "LOS",
          destinationName: "Murtala Muhammed International Airport",
          destinationCity: "Lagos",
        },
      ),
    ).resolves.toBe(flightRecordId);
    expect(upsert).toHaveBeenCalledWith({
      where: {
        flightNumber_flightDate: {
          flightNumber: "BA74",
          flightDate: new Date("2030-01-01T00:00:00.000Z"),
        },
      },
      create: expect.objectContaining({
        flightAwareFlightId: "fa-flight-1",
        flightDate: new Date("2030-01-01T00:00:00.000Z"),
        scheduledDeparture: departureTime,
        scheduledArrival: arrivalTime,
        originTimezone: "Europe/London",
      }),
      update: {},
      select: { id: true },
    });
    expect(upsert.mock.calls[0]?.[0].create).not.toHaveProperty("id");
    expect(updateMany).toHaveBeenCalledWith({
      where: {
        id: flightRecordId,
        scheduledDeparture: null,
      },
      data: {
        flightDate: new Date("2030-01-01T00:00:00.000Z"),
        scheduledDeparture: departureTime,
        originTimezone: "Europe/London",
      },
    });
  });

  it("throws BookingCreationFailedException when number of legs is zero", async () => {
    const databaseService = {
      car: { findUnique: vi.fn() },
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BookingPersistenceService,
        { provide: DatabaseService, useValue: databaseService },
        { provide: ConfigService, useValue: { get: vi.fn().mockReturnValue("DNMM") } },
      ],
    }).compile();

    const service = module.get<BookingPersistenceService>(BookingPersistenceService);
    const bookingInput: CreateBookingDto = {
      carId: "car-1",
      bookingType: "DAY",
      startDate: new Date("2026-03-03T10:00:00.000Z"),
      endDate: new Date("2026-03-03T22:00:00.000Z"),
      pickupAddress: "Airport",
      pickupTime: "10 AM",
      sameLocation: true,
      addonIds: [],
      requiresFullTank: false,
      useCredits: 0,
      expectedTotalAmount: "10000",
    };

    await expect(
      service.createBookingRecord(
        {
          booking: { create: vi.fn() },
        } as unknown as Prisma.TransactionClient,
        {
          bookingReference: "BK-123",
          car: createCar(),
          chauffeurId: "chauffeur-hold",
          userId: "user-1",
          guestUser: null,
          booking: bookingInput,
          financials: createBookingFinancials({ numberOfLegs: 0, legPrices: [] }),
          referralEligibility: {
            eligible: false,
            referrerUserId: null,
            discountAmount: new Decimal(0),
            rewardAmount: new Decimal(0),
          },
          flightRecordId: null,
          client: { ipAddress: null, userAgent: null, country: null },
          legs: [],
        },
      ),
    ).rejects.toThrow(BookingCreationFailedException);
  });

  it("creates booking record for valid payload", async () => {
    const databaseService = {
      car: { findUnique: vi.fn() },
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BookingPersistenceService,
        { provide: DatabaseService, useValue: databaseService },
        { provide: ConfigService, useValue: { get: vi.fn().mockReturnValue("DNMM") } },
      ],
    }).compile();

    const service = module.get<BookingPersistenceService>(BookingPersistenceService);
    const createBooking = vi.fn().mockResolvedValue({ id: "booking-1" });
    const tx = {
      booking: { create: createBooking },
    } as unknown as Prisma.TransactionClient;

    const bookingInput: CreateBookingDto = {
      carId: "car-1",
      bookingType: "DAY",
      startDate: new Date("2026-03-03T10:00:00.000Z"),
      endDate: new Date("2026-03-03T22:00:00.000Z"),
      pickupAddress: "Airport",
      pickupTime: "10 AM",
      sameLocation: true,
      addonIds: ["addon-wifi"],
      requiresFullTank: false,
      useCredits: 0,
      expectedTotalAmount: "10000",
    };

    const wifiAddon = {
      id: "addon-wifi",
      code: "WIFI_HOTSPOT",
      name: "Wi-Fi Hotspot",
      pricingUnit: "PER_BOOKING" as const,
      financialTreatment: "PLATFORM" as const,
      unitPrice: new Decimal(10000),
      quantity: 1,
      totalPrice: new Decimal(10000),
    };
    const financials = createBookingFinancials({
      numberOfLegs: 1,
      addons: [wifiAddon],
      addonTotal: new Decimal(10000),
      legPrices: [
        {
          legDate: new Date("2026-03-03T00:00:00.000Z"),
          price: new Decimal(10000),
          basePrice: new Decimal(10000),
          promotion: null,
        },
      ],
    });
    const legs = [
      {
        legDate: new Date("2026-03-03T00:00:00.000Z"),
        legStartTime: new Date("2026-03-03T10:00:00.000Z"),
        legEndTime: new Date("2026-03-03T22:00:00.000Z"),
      },
    ];

    await expect(
      service.createBookingRecord(tx, {
        bookingReference: "BK-123",
        car: createCar(),
        chauffeurId: "chauffeur-hold",
        userId: "user-1",
        guestUser: null,
        booking: bookingInput,
        financials,
        referralEligibility: {
          eligible: false,
          referrerUserId: null,
          discountAmount: new Decimal(0),
          rewardAmount: new Decimal(0),
        },
        flightRecordId: null,
        client: { ipAddress: null, userAgent: null, country: null },
        legs,
      }),
    ).resolves.toEqual({ id: "booking-1" });

    expect(createBooking).toHaveBeenCalledTimes(1);
    expect(createBooking).toHaveBeenCalledWith({
      data: expect.objectContaining({
        status: BookingStatus.PENDING,
        paymentStatus: PaymentStatus.UNPAID,
        paymentSessionExpiresAt: expect.any(Date),
        chauffeurId: "chauffeur-hold",
        addons: {
          create: [
            {
              addonId: "addon-wifi",
              code: "WIFI_HOTSPOT",
              name: "Wi-Fi Hotspot",
              pricingUnit: "PER_BOOKING",
              financialTreatment: "PLATFORM",
              unitPrice: wifiAddon.unitPrice,
              quantity: 1,
              totalPrice: wifiAddon.totalPrice,
            },
          ],
        },
      }),
    });
  });

  it("allocates FLEET_OWNER add-ons onto each leg earning", async () => {
    const databaseService = {
      car: { findUnique: vi.fn() },
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BookingPersistenceService,
        { provide: DatabaseService, useValue: databaseService },
        { provide: ConfigService, useValue: { get: vi.fn().mockReturnValue("DNMM") } },
      ],
    }).compile();
    const service = module.get<BookingPersistenceService>(BookingPersistenceService);
    const createBooking = vi.fn().mockResolvedValue({ id: "booking-1" });
    const tx = { booking: { create: createBooking } } as unknown as Prisma.TransactionClient;

    const perBooking = {
      id: "addon-protocol",
      code: "PROTOCOL",
      name: "Protocol Service",
      pricingUnit: "PER_BOOKING" as const,
      financialTreatment: "FLEET_OWNER" as const,
      unitPrice: new Decimal(8000),
      quantity: 1,
      totalPrice: new Decimal(8000),
    };
    const perLeg = {
      id: "addon-security",
      code: "SECURITY",
      name: "Security Detail",
      pricingUnit: "PER_LEG" as const,
      financialTreatment: "FLEET_OWNER" as const,
      unitPrice: new Decimal(3000),
      quantity: 2,
      totalPrice: new Decimal(6000),
    };
    const platformAddon = {
      id: "addon-wifi",
      code: "WIFI",
      name: "Wi-Fi",
      pricingUnit: "PER_BOOKING" as const,
      financialTreatment: "PLATFORM" as const,
      unitPrice: new Decimal(10000),
      quantity: 1,
      totalPrice: new Decimal(10000),
    };

    const firstLeg = {
      legDate: new Date("2026-03-03T00:00:00.000Z"),
      legStartTime: new Date("2026-03-03T10:00:00.000Z"),
      legEndTime: new Date("2026-03-03T22:00:00.000Z"),
    };
    const secondLeg = {
      legDate: new Date("2026-03-04T00:00:00.000Z"),
      legStartTime: new Date("2026-03-04T10:00:00.000Z"),
      legEndTime: new Date("2026-03-04T22:00:00.000Z"),
    };

    await service.createBookingRecord(tx, {
      bookingReference: "BK-123",
      car: createCar(),
      chauffeurId: "chauffeur-hold",
      userId: "user-1",
      guestUser: null,
      booking: {
        carId: "car-1",
        bookingType: "DAY",
        startDate: new Date("2026-03-03T10:00:00.000Z"),
        endDate: new Date("2026-03-04T22:00:00.000Z"),
        pickupAddress: "Airport",
        pickupTime: "10 AM",
        sameLocation: true,
        addonIds: [perBooking.id, perLeg.id, platformAddon.id],
        requiresFullTank: false,
        useCredits: 0,
        expectedTotalAmount: "10000",
      },
      financials: createBookingFinancials({
        numberOfLegs: 2,
        netTotal: new Decimal(100000),
        platformFleetOwnerCommissionAmount: new Decimal(10000),
        fleetOwnerPayoutAmountNet: new Decimal(104000),
        addons: [perBooking, perLeg, platformAddon],
        addonTotal: new Decimal(24000),
        legPrices: [
          {
            legDate: firstLeg.legDate,
            price: new Decimal(50000),
            basePrice: new Decimal(50000),
            promotion: null,
          },
          {
            legDate: secondLeg.legDate,
            price: new Decimal(50000),
            basePrice: new Decimal(50000),
            promotion: null,
          },
        ],
      }),
      referralEligibility: {
        eligible: false,
        referrerUserId: null,
        discountAmount: new Decimal(0),
        rewardAmount: new Decimal(0),
      },
      flightRecordId: null,
      client: { ipAddress: null, userAgent: null, country: null },
      legs: [firstLeg, secondLeg],
    });

    const created = createBooking.mock.calls[0]?.[0].data;
    expect(created.fleetOwnerPayoutAmountNet.equals(new Decimal(104000))).toBe(true);
    expect(created.legs.create).toHaveLength(2);
    for (const leg of created.legs.create) {
      expect(leg.fleetOwnerEarningForLeg.equals(new Decimal(52000))).toBe(true);
    }
  });

  it("stores the selected chauffeur on the pending booking record", async () => {
    const databaseService = {
      car: { findUnique: vi.fn() },
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BookingPersistenceService,
        { provide: DatabaseService, useValue: databaseService },
        { provide: ConfigService, useValue: { get: vi.fn().mockReturnValue("DNMM") } },
      ],
    }).compile();
    const service = module.get<BookingPersistenceService>(BookingPersistenceService);
    const createBooking = vi.fn().mockResolvedValue({ id: "booking-1" });
    const tx = { booking: { create: createBooking } } as unknown as Prisma.TransactionClient;
    const bookingInput: CreateBookingDto = {
      carId: "car-1",
      bookingType: "DAY",
      startDate: new Date("2026-03-03T10:00:00.000Z"),
      endDate: new Date("2026-03-03T22:00:00.000Z"),
      pickupAddress: "Airport",
      pickupTime: "10 AM",
      sameLocation: true,
      addonIds: [],
      requiresFullTank: false,
      useCredits: 0,
      expectedTotalAmount: "10000",
    };
    const financials = createBookingFinancials({
      numberOfLegs: 1,
      legPrices: [
        {
          legDate: new Date("2026-03-03T00:00:00.000Z"),
          price: new Decimal(10000),
          basePrice: new Decimal(10000),
          promotion: null,
        },
      ],
    });

    await service.createBookingRecord(tx, {
      bookingReference: "BK-123",
      car: createCar(),
      chauffeurId: "chauffeur-selected",
      userId: "user-1",
      guestUser: null,
      booking: bookingInput,
      financials,
      referralEligibility: {
        eligible: false,
        referrerUserId: null,
        discountAmount: new Decimal(0),
        rewardAmount: new Decimal(0),
      },
      flightRecordId: null,
      client: { ipAddress: null, userAgent: null, country: null },
      legs: [
        {
          legDate: new Date("2026-03-03T00:00:00.000Z"),
          legStartTime: new Date("2026-03-03T10:00:00.000Z"),
          legEndTime: new Date("2026-03-03T22:00:00.000Z"),
        },
      ],
    });

    expect(createBooking).toHaveBeenCalledWith({
      data: expect.objectContaining({
        status: BookingStatus.PENDING,
        chauffeurId: "chauffeur-selected",
      }),
    });
  });

  it("throws when financials.numberOfLegs does not match legs length", async () => {
    const databaseService = {
      car: { findUnique: vi.fn() },
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BookingPersistenceService,
        { provide: DatabaseService, useValue: databaseService },
        { provide: ConfigService, useValue: { get: vi.fn().mockReturnValue("DNMM") } },
      ],
    }).compile();

    const service = module.get<BookingPersistenceService>(BookingPersistenceService);
    const bookingInput: CreateBookingDto = {
      carId: "car-1",
      bookingType: "DAY",
      startDate: new Date("2026-03-03T10:00:00.000Z"),
      endDate: new Date("2026-03-03T22:00:00.000Z"),
      pickupAddress: "Airport",
      pickupTime: "10 AM",
      sameLocation: true,
      addonIds: [],
      requiresFullTank: false,
      useCredits: 0,
      expectedTotalAmount: "10000",
    };

    await expect(
      service.createBookingRecord(
        { booking: { create: vi.fn() } } as unknown as Prisma.TransactionClient,
        {
          bookingReference: "BK-123",
          car: createCar(),
          chauffeurId: "chauffeur-hold",
          userId: "user-1",
          guestUser: null,
          booking: bookingInput,
          financials: createBookingFinancials({
            numberOfLegs: 2,
            legPrices: [
              {
                legDate: new Date("2026-03-03T00:00:00.000Z"),
                price: new Decimal(10000),
                basePrice: new Decimal(10000),
                promotion: null,
              },
            ],
          }),
          referralEligibility: {
            eligible: false,
            referrerUserId: null,
            discountAmount: new Decimal(0),
            rewardAmount: new Decimal(0),
          },
          flightRecordId: null,
          client: { ipAddress: null, userAgent: null, country: null },
          legs: [
            {
              legDate: new Date("2026-03-03T00:00:00.000Z"),
              legStartTime: new Date("2026-03-03T10:00:00.000Z"),
              legEndTime: new Date("2026-03-03T22:00:00.000Z"),
            },
          ],
        },
      ),
    ).rejects.toThrow(BookingCreationFailedException);
  });
});
