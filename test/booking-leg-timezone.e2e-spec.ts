import { randomUUID } from "node:crypto";
import { HttpStatus, type INestApplication } from "@nestjs/common";
import { Test, type TestingModule } from "@nestjs/testing";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AppModule } from "../src/app.module";
import { AuthEmailService } from "../src/modules/auth/auth-email.service";
import type { CreateBookingDto } from "../src/modules/booking/dto/create-booking.dto";
import { DatabaseService } from "../src/modules/database/database.service";
import { FlutterwaveService } from "../src/modules/flutterwave/flutterwave.service";
import { TestDataFactory, uniqueEmail } from "./helpers";

type SameLocationCreateBookingDto = Extract<CreateBookingDto, { sameLocation: true }>;

describe("Booking Leg Africa/Lagos Timezone E2E", () => {
  let app: INestApplication;
  let databaseService: DatabaseService;
  let flutterwaveService: FlutterwaveService;
  let factory: TestDataFactory;

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(AuthEmailService)
      .useValue({ sendOTPEmail: vi.fn().mockResolvedValue(undefined) })
      .compile();

    app = moduleFixture.createNestApplication({ logger: false });
    await app.init();

    databaseService = app.get(DatabaseService);
    flutterwaveService = app.get(FlutterwaveService);
    factory = new TestDataFactory(databaseService, app);

    await factory.createPlatformRates();
  });

  beforeEach(async () => {
    await factory.clearRateLimits();
    vi.restoreAllMocks();
    vi.spyOn(flutterwaveService, "createPaymentIntent").mockImplementation(async (options) => {
      const uniqueId =
        options.idempotencyKey ?? `flw_tz_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      return {
        paymentIntentId: uniqueId,
        checkoutUrl: `https://checkout.flutterwave.com/pay/${uniqueId}`,
      };
    });
  });

  afterAll(async () => {
    await app.close();
  });

  async function createBookingAndLoadLegs(
    overrides: Pick<
      SameLocationCreateBookingDto,
      "bookingType" | "startDate" | "endDate" | "pickupTime"
    >,
  ) {
    const owner = await factory.createFleetOwner({
      isOwnerDriver: true,
      chauffeurApprovalStatus: "APPROVED",
      fleetOwnerStatus: "APPROVED",
      hasOnboarded: true,
    });
    const car = await factory.createCar(owner.id);
    const { cookie } = await factory.authenticateAndGetUser(
      uniqueEmail(`leg-tz-${overrides.bookingType.toLowerCase()}`),
      "user",
    );

    const payload: SameLocationCreateBookingDto = {
      carId: car.id,
      pickupAddress: "Victoria Island, Lagos",
      sameLocation: true,
      addonIds: [],
      requiresFullTank: false,
      useCredits: 0,
      expectedTotalAmount: "0",
      ...overrides,
    };

    const preview = await request(app.getHttpServer())
      .post("/api/bookings/pricing-preview")
      .set("Cookie", cookie)
      .send(payload);
    expect(preview.status).toBe(HttpStatus.OK);
    payload.expectedTotalAmount = String(preview.body.totalAmount);

    const created = await request(app.getHttpServer())
      .post("/api/bookings")
      .set("Cookie", cookie)
      .set("Idempotency-Key", randomUUID())
      .send(payload);
    expect(created.status).toBe(HttpStatus.CREATED);

    const booking = await databaseService.booking.findUniqueOrThrow({
      where: { id: created.body.bookingId },
      include: {
        legs: {
          orderBy: { legStartTime: "asc" },
        },
      },
    });
    return booking;
  }

  it("persists exact Africa/Lagos leg timestamps for a 9:00 AM WAT DAY booking", async () => {
    const booking = await createBookingAndLoadLegs({
      bookingType: "DAY",
      startDate: new Date("2028-09-01T08:00:00.000Z"), // 9:00 AM WAT
      endDate: new Date("2028-09-01T20:00:00.000Z"), // 9:00 PM WAT
      pickupTime: "9:00 AM",
    });

    expect(booking.startDate.toISOString()).toBe("2028-09-01T08:00:00.000Z");
    expect(booking.endDate.toISOString()).toBe("2028-09-01T20:00:00.000Z");
    expect(booking.legs).toHaveLength(1);
    expect(booking.legs[0].legDate.toISOString()).toBe("2028-09-01T00:00:00.000Z");
    expect(booking.legs[0].legStartTime.toISOString()).toBe("2028-09-01T08:00:00.000Z");
    expect(booking.legs[0].legEndTime.toISOString()).toBe("2028-09-01T20:00:00.000Z");
  });

  it("persists exact Africa/Lagos leg timestamps for a multi-day DAY booking", async () => {
    const booking = await createBookingAndLoadLegs({
      bookingType: "DAY",
      startDate: new Date("2028-09-03T08:00:00.000Z"), // 9:00 AM WAT Day 1
      endDate: new Date("2028-09-04T20:00:00.000Z"), // 9:00 PM WAT Day 2
      pickupTime: "9:00 AM",
    });

    expect(booking.legs).toHaveLength(2);
    expect(booking.legs[0].legDate.toISOString()).toBe("2028-09-03T00:00:00.000Z");
    expect(booking.legs[0].legStartTime.toISOString()).toBe("2028-09-03T08:00:00.000Z");
    expect(booking.legs[0].legEndTime.toISOString()).toBe("2028-09-03T20:00:00.000Z");
    expect(booking.legs[1].legDate.toISOString()).toBe("2028-09-04T00:00:00.000Z");
    expect(booking.legs[1].legStartTime.toISOString()).toBe("2028-09-04T08:00:00.000Z");
    expect(booking.legs[1].legEndTime.toISOString()).toBe("2028-09-04T20:00:00.000Z");
  });

  it("persists exact Africa/Lagos leg timestamps for an 11:00 PM - 5:00 AM WAT NIGHT booking", async () => {
    const booking = await createBookingAndLoadLegs({
      bookingType: "NIGHT",
      startDate: new Date("2028-09-06T22:00:00.000Z"), // 11:00 PM WAT
      endDate: new Date("2028-09-07T04:00:00.000Z"), // 5:00 AM WAT
      pickupTime: "11:00 PM",
    });

    expect(booking.startDate.toISOString()).toBe("2028-09-06T22:00:00.000Z");
    expect(booking.endDate.toISOString()).toBe("2028-09-07T04:00:00.000Z");
    expect(booking.legs).toHaveLength(1);
    expect(booking.legs[0].legDate.toISOString()).toBe("2028-09-06T00:00:00.000Z");
    expect(booking.legs[0].legStartTime.toISOString()).toBe("2028-09-06T22:00:00.000Z");
    expect(booking.legs[0].legEndTime.toISOString()).toBe("2028-09-07T04:00:00.000Z");
  });

  it("persists exact Africa/Lagos leg timestamps for a 24-hour FULL_DAY booking", async () => {
    const booking = await createBookingAndLoadLegs({
      bookingType: "FULL_DAY",
      startDate: new Date("2028-09-10T08:00:00.000Z"), // 9:00 AM WAT
      endDate: new Date("2028-09-11T08:00:00.000Z"), // 9:00 AM WAT next day
      pickupTime: "9:00 AM",
    });

    expect(booking.startDate.toISOString()).toBe("2028-09-10T08:00:00.000Z");
    expect(booking.endDate.toISOString()).toBe("2028-09-11T08:00:00.000Z");
    expect(booking.legs).toHaveLength(1);
    expect(booking.legs[0].legDate.toISOString()).toBe("2028-09-10T00:00:00.000Z");
    expect(booking.legs[0].legStartTime.toISOString()).toBe("2028-09-10T08:00:00.000Z");
    expect(booking.legs[0].legEndTime.toISOString()).toBe("2028-09-11T08:00:00.000Z");
  });
});
