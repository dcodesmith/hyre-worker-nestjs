import { randomUUID } from "node:crypto";
import { HttpStatus, type INestApplication } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Test, type TestingModule } from "@nestjs/testing";
import {
  BookingStatus,
  BookingType,
  DomainOutboxEventType,
  NotificationOutboxEventType,
  PaymentStatus,
  Status,
} from "@prisma/client";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AppModule } from "../src/app.module";
import { AuthEmailService } from "../src/modules/auth/auth-email.service";
import type { CreateBookingDto } from "../src/modules/booking/dto/create-booking.dto";
import { DatabaseService } from "../src/modules/database/database.service";
import { DomainOutboxScheduler } from "../src/modules/domain-outbox/domain-outbox.scheduler";
import { FlutterwaveService } from "../src/modules/flutterwave/flutterwave.service";
import type { FlutterwaveChargeWebhookData } from "../src/modules/flutterwave/flutterwave-webhook.schema";
import { MapsService } from "../src/modules/maps/maps.service";
import { ReminderService } from "../src/modules/reminder/reminder.service";
import { StatusChangeService } from "../src/modules/status-change/status-change.service";
import { TestDataFactory, uniqueEmail } from "./helpers";

const ONE_HOUR_MS = 60 * 60 * 1000;
const TWELVE_HOURS_MS = 12 * ONE_HOUR_MS;
const ONE_DAY_MS = 24 * ONE_HOUR_MS;

type SameLocationCreateBookingDto = Extract<CreateBookingDto, { sameLocation: true }>;

describe("Booking cancellation & lifecycle resilience E2E", () => {
  let app: INestApplication;
  let databaseService: DatabaseService;
  let flutterwaveService: FlutterwaveService;
  let mapsService: MapsService;
  let reminderService: ReminderService;
  let statusChangeService: StatusChangeService;
  let factory: TestDataFactory;
  let webhookSecret: string;
  const createdBookingIds: string[] = [];

  beforeAll(async () => {
    process.env.FLUTTERWAVE_WEBHOOK_SECRET = "test-webhook-secret";

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(AuthEmailService)
      .useValue({ sendOTPEmail: vi.fn().mockResolvedValue(undefined) })
      .overrideProvider(DomainOutboxScheduler)
      .useValue({ processDomainOutbox: vi.fn() })
      .compile();

    app = moduleFixture.createNestApplication({ logger: false });
    databaseService = app.get(DatabaseService);
    flutterwaveService = app.get(FlutterwaveService);
    mapsService = app.get(MapsService);
    reminderService = app.get(ReminderService);
    statusChangeService = app.get(StatusChangeService);
    factory = new TestDataFactory(databaseService, app);

    const configService = app.get(ConfigService);
    webhookSecret = configService.get("FLUTTERWAVE_WEBHOOK_SECRET") ?? "test-webhook-secret";

    await app.init();
    await factory.createPlatformRates();
  });

  beforeEach(async () => {
    await factory.clearRateLimits();
    vi.restoreAllMocks();

    vi.spyOn(flutterwaveService, "createPaymentIntent").mockImplementation(async (options) => {
      const txRef =
        options.idempotencyKey ?? `flw_pi_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      return {
        paymentIntentId: txRef,
        checkoutUrl: `https://checkout.flutterwave.com/pay/${txRef}`,
      };
    });
    vi.spyOn(flutterwaveService, "verifyTransaction");
    vi.spyOn(mapsService, "calculateAirportTripDuration").mockResolvedValue({
      durationMinutes: 45,
      distanceMeters: 25000,
      isEstimate: false,
    });
  });

  afterAll(async () => {
    if (createdBookingIds.length > 0) {
      await databaseService.domainOutboxEvent.deleteMany({
        where: { aggregateId: { in: createdBookingIds } },
      });
    }
    await app.close();
  });

  async function createVerifiedCustomer(prefix: string) {
    return factory.authenticateAndGetUser(uniqueEmail(prefix), "user", "mobile", {
      phoneVerified: true,
    });
  }

  async function createStaffedCar() {
    const owner = await factory.createFleetOwner({
      isOwnerDriver: true,
      chauffeurApprovalStatus: "APPROVED",
      fleetOwnerStatus: "APPROVED",
      hasOnboarded: true,
    });
    const car = await factory.createCar(owner.id);
    return { ownerId: owner.id, carId: car.id };
  }

  async function createAndConfirmBooking(
    cookie: string,
    carId: string,
    daysFromNow: number,
  ): Promise<string> {
    const startDate = new Date(Date.now() + daysFromNow * ONE_DAY_MS);
    const endDate = new Date(startDate.getTime() + TWELVE_HOURS_MS);
    const draftPayload: SameLocationCreateBookingDto = {
      carId,
      startDate,
      endDate,
      pickupAddress: "123 Adeola Odeku, Victoria Island, Lagos",
      bookingType: "DAY",
      pickupTime: "9:00 AM",
      sameLocation: true,
      addonIds: [],
      requiresFullTank: false,
      useCredits: 0,
      expectedTotalAmount: "0",
    };

    const preview = await request(app.getHttpServer())
      .post("/api/bookings/pricing-preview")
      .set("Cookie", cookie)
      .send(draftPayload);
    expect(preview.status).toBe(HttpStatus.OK);
    draftPayload.expectedTotalAmount = String(preview.body.totalAmount);

    const createRes = await request(app.getHttpServer())
      .post("/api/bookings")
      .set("Cookie", cookie)
      .set("Idempotency-Key", randomUUID())
      .send(draftPayload);
    expect(createRes.status).toBe(HttpStatus.CREATED);

    const bookingId = String(createRes.body.bookingId);
    expect(bookingId).toBeTruthy();
    createdBookingIds.push(bookingId);
    const pendingBooking = await factory.getBookingById(bookingId);
    if (!pendingBooking?.paymentIntent) {
      throw new Error(`Missing paymentIntent on booking ${bookingId}`);
    }

    const expectedAmount = pendingBooking.totalAmount.toNumber();
    const flwTransactionId = Date.now() + Math.floor(Math.random() * 100_000);
    const webhookData: FlutterwaveChargeWebhookData = {
      id: flwTransactionId,
      tx_ref: pendingBooking.paymentIntent,
      status: "successful",
      charged_amount: expectedAmount,
      flw_ref: `FLW-CANCEL-REF-${flwTransactionId}`,
      device_fingerprint: "e2e-device",
      amount: expectedAmount,
      currency: "NGN",
      app_fee: 500,
      merchant_fee: 0,
      processor_response: "Approved",
      auth_model: "PIN",
      ip: "127.0.0.1",
      narration: "Booking payment",
      payment_type: "card",
      created_at: new Date().toISOString(),
      account_id: 123,
      customer: {
        id: 456,
        name: "Test Customer",
        phone_number: null,
        email: "customer@example.com",
        created_at: new Date().toISOString(),
      },
    };

    vi.mocked(flutterwaveService.verifyTransaction).mockResolvedValueOnce({
      status: "success",
      message: "Transaction verified",
      data: webhookData,
    });

    const webhookRes = await request(app.getHttpServer())
      .post("/api/payments/webhook/flutterwave")
      .set("verif-hash", webhookSecret)
      .send({ event: "charge.completed", data: webhookData });
    expect(webhookRes.status).toBe(HttpStatus.OK);

    return bookingId;
  }

  it("preserves car BOOKED status and full lifecycle + payout for remaining paid booking after another booking cancels", async () => {
    const { carId } = await createStaffedCar();
    const customerA = await createVerifiedCustomer("cancel-victim");
    const customerB = await createVerifiedCustomer("cancel-attacker");

    const bookingAId = await createAndConfirmBooking(customerA.cookie, carId, 2);
    const bookingBId = await createAndConfirmBooking(customerB.cookie, carId, 6);

    const carAfterBothPaid = await factory.getCarById(carId);
    expect(carAfterBothPaid?.status).toBe(Status.BOOKED);

    const cancelRes = await request(app.getHttpServer())
      .patch(`/api/bookings/${bookingBId}/cancel`)
      .set("Cookie", customerB.cookie)
      .send({ reason: "Change of plans" });
    expect(cancelRes.status).toBe(HttpStatus.OK);

    const cancelledB = await factory.getBookingById(bookingBId);
    expect(cancelledB?.status).toBe(BookingStatus.CANCELLED);
    expect(cancelledB?.paymentStatus).toBe(PaymentStatus.REFUND_PROCESSING);

    // Bug check 1: cancelling B must NOT force the car to AVAILABLE while A is still CONFIRMED + PAID
    const carAfterCancelB = await factory.getCarById(carId);
    expect(carAfterCancelB?.status).toBe(Status.BOOKED);

    // Move Booking A's first leg into a fixed midday 1-hour start reminder window and run reminders
    const fixedStartCheckNow = new Date("2026-08-10T10:30:30.000Z");
    const soonStart = new Date(fixedStartCheckNow.getTime() + 30 * 60 * 1000);
    await databaseService.booking.update({
      where: { id: bookingAId },
      data: { startDate: soonStart },
    });
    const firstLegA = await databaseService.bookingLeg.findFirstOrThrow({
      where: { bookingId: bookingAId },
      orderBy: { legDate: "asc" },
    });
    await databaseService.bookingLeg.update({
      where: { id: firstLegA.id },
      data: {
        legDate: fixedStartCheckNow,
        legStartTime: soonStart,
        legEndTime: new Date(soonStart.getTime() + TWELVE_HOURS_MS),
      },
    });

    vi.useFakeTimers({ toFake: ["Date"], now: fixedStartCheckNow });
    try {
      await reminderService.sendBookingStartReminders();
    } finally {
      vi.useRealTimers();
    }
    const startReminderEvents = await databaseService.notificationOutboxEvent.findMany({
      where: {
        bookingId: bookingAId,
        eventType: NotificationOutboxEventType.BOOKING_REMINDER,
      },
    });
    expect(startReminderEvents.length).toBeGreaterThan(0);

    // Activate Booking A when its start time arrives
    const activeStart = new Date(Date.now() - 60 * 1000);
    await databaseService.booking.update({
      where: { id: bookingAId },
      data: { startDate: activeStart },
    });
    await statusChangeService.updateBookingsFromConfirmedToActive(
      new Date(Date.now() + 60 * 1000).toISOString(),
    );
    const activeBookingA = await factory.getBookingById(bookingAId);
    expect(activeBookingA?.status).toBe(BookingStatus.ACTIVE);

    // Complete Booking A when its end time passes and verify payout is queued + car finally releases
    const pastEnd = new Date(Date.now() - 30 * 1000);
    await databaseService.booking.update({
      where: { id: bookingAId },
      data: { endDate: pastEnd },
    });
    await statusChangeService.updateBookingsFromActiveToCompleted(
      new Date(Date.now() + 30 * 1000).toISOString(),
    );

    const completedBookingA = await factory.getBookingById(bookingAId);
    expect(completedBookingA?.status).toBe(BookingStatus.COMPLETED);

    const payoutOutboxRows = await databaseService.domainOutboxEvent.findMany({
      where: {
        aggregateId: bookingAId,
        eventType: DomainOutboxEventType.PAYOUT_PROCESSING,
      },
    });
    expect(payoutOutboxRows).toHaveLength(1);

    const carAfterAllDone = await factory.getCarById(carId);
    expect(carAfterAllDone?.status).toBe(Status.AVAILABLE);
  });

  it("keeps end reminders, completion payouts, and airport activation working even if car.status drifted", async () => {
    const { ownerId, carId } = await createStaffedCar();
    const customerA = await createVerifiedCustomer("active-victim");
    const customerB = await createVerifiedCustomer("other-canceller");

    const targetEndTime = new Date(Date.now() + ONE_HOUR_MS);
    const activeStartTime = new Date(targetEndTime.getTime() - TWELVE_HOURS_MS);
    const booking1 = await factory.createBooking(customerA.user.id, carId, {
      status: BookingStatus.ACTIVE,
      paymentStatus: PaymentStatus.PAID,
      chauffeurId: ownerId,
      startDate: activeStartTime,
      endDate: targetEndTime,
    });
    createdBookingIds.push(booking1.id);
    await factory.createBookingLeg(booking1.id, {
      legDate: targetEndTime,
      legStartTime: activeStartTime,
      legEndTime: targetEndTime,
    });

    const booking2Id = await createAndConfirmBooking(customerB.cookie, carId, 6);

    const cancelRes = await request(app.getHttpServer())
      .patch(`/api/bookings/${booking2Id}/cancel`)
      .set("Cookie", customerB.cookie)
      .send({ reason: "Cancel second trip" });
    expect(cancelRes.status).toBe(HttpStatus.OK);

    const carAfterCancel = await factory.getCarById(carId);
    expect(carAfterCancel?.status).toBe(Status.BOOKED);

    // Simulate a drifted car.status = AVAILABLE and confirm end reminders, completion, and payout still execute
    await databaseService.car.update({
      where: { id: carId },
      data: { status: Status.AVAILABLE },
    });

    const fixedEndCheckNow = new Date("2026-08-10T10:30:30.000Z");
    const fixedEndTarget = new Date(fixedEndCheckNow.getTime() + ONE_HOUR_MS);
    await databaseService.booking.update({
      where: { id: booking1.id },
      data: {
        startDate: new Date(fixedEndTarget.getTime() - TWELVE_HOURS_MS),
        endDate: fixedEndTarget,
      },
    });
    await databaseService.bookingLeg.updateMany({
      where: { bookingId: booking1.id },
      data: {
        legDate: fixedEndCheckNow,
        legStartTime: new Date(fixedEndTarget.getTime() - TWELVE_HOURS_MS),
        legEndTime: fixedEndTarget,
      },
    });

    vi.useFakeTimers({ toFake: ["Date"], now: fixedEndCheckNow });
    try {
      await reminderService.sendBookingEndReminders();
    } finally {
      vi.useRealTimers();
    }
    const endReminderEvents = await databaseService.notificationOutboxEvent.findMany({
      where: {
        bookingId: booking1.id,
        eventType: NotificationOutboxEventType.BOOKING_REMINDER,
      },
    });
    expect(endReminderEvents.length).toBeGreaterThan(0);

    await databaseService.booking.update({
      where: { id: booking1.id },
      data: { endDate: new Date(Date.now() - 30 * 1000) },
    });
    await statusChangeService.updateBookingsFromActiveToCompleted(
      new Date(Date.now() + 30 * 1000).toISOString(),
    );

    const completedBooking1 = await factory.getBookingById(booking1.id);
    expect(completedBooking1?.status).toBe(BookingStatus.COMPLETED);

    const payoutRows1 = await databaseService.domainOutboxEvent.findMany({
      where: {
        aggregateId: booking1.id,
        eventType: DomainOutboxEventType.PAYOUT_PROCESSING,
      },
    });
    expect(payoutRows1).toHaveLength(1);

    // Confirmed + PAID airport booking activates even when car.status is AVAILABLE
    const { ownerId: airportOwnerId, carId: airportCarId } = await createStaffedCar();
    const airportCustomer = await createVerifiedCustomer("airport-victim");
    const airportBooking = await databaseService.booking.create({
      data: {
        userId: airportCustomer.user.id,
        carId: airportCarId,
        type: BookingType.AIRPORT_PICKUP,
        status: BookingStatus.CONFIRMED,
        paymentStatus: PaymentStatus.PAID,
        chauffeurId: airportOwnerId,
        startDate: new Date(Date.now() + 10 * 60 * 1000),
        endDate: new Date(Date.now() + 2 * ONE_HOUR_MS),
        totalAmount: 50000,
        pickupLocation: "Lagos Airport",
        returnLocation: "Victoria Island",
        bookingReference: `AIRPORT-E2E-${Date.now()}`,
      },
      select: { id: true },
    });
    createdBookingIds.push(airportBooking.id);

    await statusChangeService.activateAirportBooking(
      airportBooking.id,
      new Date(Date.now() + 60 * 1000).toISOString(),
    );

    const activatedAirport = await factory.getBookingById(airportBooking.id);
    expect(activatedAirport?.status).toBe(BookingStatus.ACTIVE);
  });
});
