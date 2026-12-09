import { HttpStatus, type INestApplication } from "@nestjs/common";
import { Test, type TestingModule } from "@nestjs/testing";
import { BookingStatus, PaymentStatus, PayoutTransactionStatus } from "@prisma/client";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AppModule } from "../src/app.module";
import { AuthEmailService } from "../src/modules/auth/auth-email.service";
import { DatabaseService } from "../src/modules/database/database.service";
import { FlutterwaveService } from "../src/modules/flutterwave/flutterwave.service";
import { PaymentService } from "../src/modules/payment/payment.service";
import { TestDataFactory, uniqueEmail } from "./helpers";

describe("Extension payouts and earnings (e2e)", () => {
  let app: INestApplication;
  let databaseService: DatabaseService;
  let paymentService: PaymentService;
  let flutterwaveService: FlutterwaveService;
  let factory: TestDataFactory;

  let ownerId: string;
  let ownerCookie: string;
  let customerId: string;
  let carId: string;
  let multiExtBookingId: string;
  let zeroBaseBookingId: string;

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(AuthEmailService)
      .useValue({ sendOTPEmail: async () => undefined })
      .compile();

    app = moduleFixture.createNestApplication({ logger: false });
    await app.init();

    databaseService = app.get(DatabaseService);
    paymentService = app.get(PaymentService);
    flutterwaveService = app.get(FlutterwaveService);
    factory = new TestDataFactory(databaseService, app);

    const ownerAuth = await factory.authenticateAndGetUser(
      uniqueEmail("ext-payout-owner"),
      "fleetOwner",
      "web",
    );
    ownerId = ownerAuth.user.id;
    ownerCookie = ownerAuth.cookie;

    await databaseService.user.update({
      where: { id: ownerId },
      data: {
        fleetOwnerStatus: "APPROVED",
        hasOnboarded: true,
        emailVerified: true,
      },
    });

    await databaseService.bankDetails.create({
      data: {
        userId: ownerId,
        bankName: "Access Bank",
        bankCode: "044",
        accountNumber: "1234567890",
        accountName: "Test Fleet Owner",
        isVerified: true,
        lastVerifiedAt: new Date(),
      },
    });

    const customer = await factory.createUser({
      email: uniqueEmail("ext-payout-customer"),
    });
    customerId = customer.id;

    const car = await factory.createCar(ownerId);
    carId = car.id;

    // Booking 1: base payout + 2 paid ACTIVE extensions across 2 legs + non-payable extensions
    const booking1 = await factory.createBooking(customerId, carId, {
      status: BookingStatus.COMPLETED,
      paymentStatus: PaymentStatus.PAID,
      startDate: new Date("2026-03-01T08:00:00.000Z"),
      endDate: new Date("2026-03-02T18:00:00.000Z"),
    });
    multiExtBookingId = booking1.id;

    await databaseService.booking.update({
      where: { id: booking1.id },
      data: {
        fleetOwnerPayoutAmountNet: 50000,
        platformFleetOwnerCommissionAmount: 5000,
      },
    });

    const leg1 = await factory.createBookingLeg(booking1.id, {
      legDate: new Date("2026-03-01T00:00:00.000Z"),
      legStartTime: new Date("2026-03-01T08:00:00.000Z"),
      legEndTime: new Date("2026-03-01T18:00:00.000Z"),
    });
    const leg2 = await factory.createBookingLeg(booking1.id, {
      legDate: new Date("2026-03-02T00:00:00.000Z"),
      legStartTime: new Date("2026-03-02T08:00:00.000Z"),
      legEndTime: new Date("2026-03-02T18:00:00.000Z"),
    });

    // Paid ACTIVE extension on leg 1 -> included
    await factory.createExtension(leg1.id, {
      status: "ACTIVE",
      paymentStatus: PaymentStatus.PAID,
      totalAmount: 11825,
      fleetOwnerPayoutAmountNet: 8500,
      platformFleetOwnerCommissionAmount: 1500,
      extensionStartTime: new Date("2026-03-01T18:00:00.000Z"),
      extensionEndTime: new Date("2026-03-01T20:00:00.000Z"),
      extendedDurationHours: 2,
    });
    // Unpaid PENDING extension on leg 1 -> excluded
    await factory.createExtension(leg1.id, {
      status: "PENDING",
      paymentStatus: PaymentStatus.UNPAID,
      totalAmount: 5912.5,
      fleetOwnerPayoutAmountNet: 4250,
      platformFleetOwnerCommissionAmount: 750,
      extensionStartTime: new Date("2026-03-01T20:00:00.000Z"),
      extensionEndTime: new Date("2026-03-01T21:00:00.000Z"),
      extendedDurationHours: 1,
    });
    // Cancelled unpaid extension on leg 1 -> excluded
    await factory.createExtension(leg1.id, {
      status: "CANCELLED",
      paymentStatus: PaymentStatus.UNPAID,
      totalAmount: 5912.5,
      fleetOwnerPayoutAmountNet: 4250,
      platformFleetOwnerCommissionAmount: 750,
      extensionStartTime: new Date("2026-03-01T21:00:00.000Z"),
      extensionEndTime: new Date("2026-03-01T22:00:00.000Z"),
      extendedDurationHours: 1,
    });
    // Paid ACTIVE extension on leg 2 with decimal kobo -> included
    await factory.createExtension(leg2.id, {
      status: "ACTIVE",
      paymentStatus: PaymentStatus.PAID,
      totalAmount: 17737.5,
      fleetOwnerPayoutAmountNet: 12750.5,
      platformFleetOwnerCommissionAmount: 2249.5,
      extensionStartTime: new Date("2026-03-02T18:00:00.000Z"),
      extensionEndTime: new Date("2026-03-02T21:00:00.000Z"),
      extendedDurationHours: 3,
    });
    // Refunded extension on leg 2 -> excluded
    await factory.createExtension(leg2.id, {
      status: "ACTIVE",
      paymentStatus: PaymentStatus.REFUNDED,
      totalAmount: 4138.75,
      fleetOwnerPayoutAmountNet: 3000,
      platformFleetOwnerCommissionAmount: 500,
      extensionStartTime: new Date("2026-03-02T21:00:00.000Z"),
      extensionEndTime: new Date("2026-03-02T22:00:00.000Z"),
      extendedDurationHours: 1,
    });

    // Booking 2: zero base payout, but has a paid ACTIVE extension
    const booking2 = await factory.createBooking(customerId, carId, {
      status: BookingStatus.COMPLETED,
      paymentStatus: PaymentStatus.PAID,
      startDate: new Date("2026-03-03T08:00:00.000Z"),
      endDate: new Date("2026-03-03T18:00:00.000Z"),
    });
    zeroBaseBookingId = booking2.id;

    await databaseService.booking.update({
      where: { id: booking2.id },
      data: {
        fleetOwnerPayoutAmountNet: 0,
        platformFleetOwnerCommissionAmount: 0,
      },
    });

    const booking2Leg = await factory.createBookingLeg(booking2.id, {
      legDate: new Date("2026-03-03T00:00:00.000Z"),
      legStartTime: new Date("2026-03-03T08:00:00.000Z"),
      legEndTime: new Date("2026-03-03T18:00:00.000Z"),
    });

    await factory.createExtension(booking2Leg.id, {
      status: "ACTIVE",
      paymentStatus: PaymentStatus.PAID,
      totalAmount: 11825,
      fleetOwnerPayoutAmountNet: 8500,
      platformFleetOwnerCommissionAmount: 1500,
      extensionStartTime: new Date("2026-03-03T18:00:00.000Z"),
      extensionEndTime: new Date("2026-03-03T20:00:00.000Z"),
      extendedDurationHours: 2,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await app.close();
  });

  it("pays out base booking net plus all paid ACTIVE extensions and excludes unpaid/cancelled/refunded extensions", async () => {
    const initiatePayoutSpy = vi.spyOn(flutterwaveService, "initiatePayout").mockResolvedValueOnce({
      success: true,
      data: {
        id: 1001,
        account_number: "1234567890",
        bank_code: "044",
        full_name: "Test Fleet Owner",
        created_at: new Date().toISOString(),
        currency: "NGN",
        debit_currency: "NGN",
        amount: 71250.5,
        fee: 0,
        status: "NEW",
        reference: "payout_ref",
        meta: {},
        narration: "Payout for booking",
        complete_message: "",
        requires_approval: 0,
        is_approved: 1,
        bank_name: "Access Bank",
      },
    });

    await paymentService.processPayoutForBooking(multiExtBookingId);

    expect(initiatePayoutSpy).toHaveBeenCalledTimes(1);
    expect(initiatePayoutSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        bookingId: multiExtBookingId,
        amount: 71250.5,
      }),
    );

    const payoutTx = await databaseService.payoutTransaction.findUniqueOrThrow({
      where: { bookingId: multiExtBookingId },
    });
    expect(payoutTx.amountToPay.toNumber()).toBe(71250.5);
    expect(payoutTx.status).toBe(PayoutTransactionStatus.PROCESSING);
  });

  it("initiates payout when base fleetOwnerPayoutAmountNet is zero but a paid ACTIVE extension exists", async () => {
    const initiatePayoutSpy = vi.spyOn(flutterwaveService, "initiatePayout").mockResolvedValueOnce({
      success: true,
      data: {
        id: 1002,
        account_number: "1234567890",
        bank_code: "044",
        full_name: "Test Fleet Owner",
        created_at: new Date().toISOString(),
        currency: "NGN",
        debit_currency: "NGN",
        amount: 8500,
        fee: 0,
        status: "NEW",
        reference: "payout_ref_zero_base",
        meta: {},
        narration: "Payout for booking",
        complete_message: "",
        requires_approval: 0,
        is_approved: 1,
        bank_name: "Access Bank",
      },
    });

    await paymentService.processPayoutForBooking(zeroBaseBookingId);

    expect(initiatePayoutSpy).toHaveBeenCalledTimes(1);
    expect(initiatePayoutSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        bookingId: zeroBaseBookingId,
        amount: 8500,
      }),
    );

    const payoutTx = await databaseService.payoutTransaction.findUniqueOrThrow({
      where: { bookingId: zeroBaseBookingId },
    });
    expect(payoutTx.amountToPay.toNumber()).toBe(8500);
    expect(payoutTx.status).toBe(PayoutTransactionStatus.PROCESSING);
  });

  it("GET /api/dashboard/earnings includes paid ACTIVE extensions in net, fees, and gross while keeping ride count accurate", async () => {
    const response = await request(app.getHttpServer())
      .get("/api/dashboard/earnings?range=custom&groupBy=day&from=2026-03-01&to=2026-03-31")
      .set("Cookie", ownerCookie);

    expect(response.status).toBe(HttpStatus.OK);
    expect(response.body.totals).toEqual({
      gross: 90000,
      net: 79750.5,
      fees: 10249.5,
      refunds: 0,
      rides: 2,
    });
    expect(response.body.series).toEqual([
      {
        bucketStart: "2026-03-02T00:00:00.000Z",
        gross: 80000,
        net: 71250.5,
        fees: 8749.5,
        refunds: 0,
        rides: 1,
      },
      {
        bucketStart: "2026-03-03T00:00:00.000Z",
        gross: 10000,
        net: 8500,
        fees: 1500,
        refunds: 0,
        rides: 1,
      },
    ]);
  });
});
