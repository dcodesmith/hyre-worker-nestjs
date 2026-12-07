import { randomUUID } from "node:crypto";
import { HttpStatus, type INestApplication } from "@nestjs/common";
import { Test, type TestingModule } from "@nestjs/testing";
import { BookingStatus, PaymentStatus } from "@prisma/client";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AppModule } from "../src/app.module";
import { AuthEmailService } from "../src/modules/auth/auth-email.service";
import { BookingConfirmationService } from "../src/modules/booking/booking-confirmation.service";
import { ExtensionConfirmationService } from "../src/modules/booking/extension-confirmation.service";
import { DatabaseService } from "../src/modules/database/database.service";
import { EmailService } from "../src/modules/email/email.service";
import { FlutterwaveService } from "../src/modules/flutterwave/flutterwave.service";
import { TestDataFactory, uniqueEmail, uniqueVerifiedPhone } from "./helpers";

function createBookingWindow(startDate: string, endDate: string) {
  return {
    startDate,
    endDate,
    pickupAddress: "123 Main St, Lagos",
    bookingType: "DAY" as const,
    pickupTime: "9:00 AM",
    sameLocation: true,
    requiresFullTank: false,
    useCredits: 0,
  };
}

type BookingWindow = ReturnType<typeof createBookingWindow>;

describe("Chauffeur capacity and manual assignment", () => {
  let app: INestApplication;
  let bookingConfirmationService: BookingConfirmationService;
  let extensionConfirmationService: ExtensionConfirmationService;
  let customerId: string;
  let databaseService: DatabaseService;
  let factory: TestDataFactory;
  let cookie: string;
  let ownerId: string;

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(AuthEmailService)
      .useValue({ sendOTPEmail: vi.fn().mockResolvedValue(undefined) })
      .overrideProvider(EmailService)
      .useValue({ sendEmail: vi.fn().mockResolvedValue({ id: "email-1" }) })
      .compile();

    app = moduleFixture.createNestApplication({ logger: false });
    bookingConfirmationService = app.get(BookingConfirmationService);
    extensionConfirmationService = app.get(ExtensionConfirmationService);
    databaseService = app.get(DatabaseService);
    factory = new TestDataFactory(databaseService, app);
    await app.init();
    await factory.createPlatformRates();

    const owner = await factory.createFleetOwner({
      isOwnerDriver: true,
      chauffeurApprovalStatus: "APPROVED",
      fleetOwnerStatus: "APPROVED",
      hasOnboarded: true,
    });
    ownerId = owner.id;
    const user = await factory.authenticateAndGetUser(uniqueEmail("capacity-hold"), "user");
    customerId = user.user.id;
    cookie = user.cookie;
    await databaseService.user.update({
      where: { id: customerId },
      data: {
        phoneNumber: uniqueVerifiedPhone(),
        phoneVerifiedAt: new Date(),
      },
    });

    vi.spyOn(app.get(FlutterwaveService), "createPaymentIntent").mockResolvedValue({
      paymentIntentId: "flw_pi_capacity",
      checkoutUrl: "https://checkout.flutterwave.com/pay/capacity",
    });
  });

  beforeEach(async () => {
    await factory.clearRateLimits();
    await databaseService.booking.updateMany({
      where: { userId: customerId, status: "PENDING", paymentStatus: "UNPAID" },
      data: { status: "EXPIRED" },
    });
  });

  afterAll(async () => {
    await app.close();
  });

  async function previewTotal(carId: string, window: BookingWindow): Promise<string> {
    const response = await request(app.getHttpServer())
      .post("/api/bookings/pricing-preview")
      .set("Cookie", cookie)
      .send({ ...window, carId });
    expect(response.status).toBe(HttpStatus.OK);
    return String(response.body.totalAmount);
  }

  function sendBooking(carId: string, window: BookingWindow, expectedTotalAmount: string) {
    return request(app.getHttpServer())
      .post("/api/bookings")
      .set("Cookie", cookie)
      .set("Idempotency-Key", randomUUID())
      .send({ ...window, carId, expectedTotalAmount });
  }

  it("lets only one of two overlapping bookings succeed when two cars share one chauffeur", async () => {
    const [carA, carB] = await Promise.all([
      factory.createCar(ownerId, { registrationNumber: `CAP-A-${randomUUID()}` }),
      factory.createCar(ownerId, { registrationNumber: `CAP-B-${randomUUID()}` }),
    ]);
    const window = createBookingWindow("2027-06-01T00:00:00.000Z", "2027-06-01T12:00:00.000Z");
    const expectedTotalAmount = await previewTotal(carA.id, window);
    const responses = await Promise.all([
      sendBooking(carA.id, window, expectedTotalAmount),
      sendBooking(carB.id, window, expectedTotalAmount),
    ]);
    const created = responses.filter((response) => response.status === HttpStatus.CREATED);
    const rejected = responses.filter((response) => response.status === HttpStatus.CONFLICT);

    expect(created).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.body.errorCode).toBe("CAR_NOT_AVAILABLE");

    const held = await databaseService.booking.findMany({
      where: { chauffeurId: ownerId, carId: { in: [carA.id, carB.id] } },
      select: { id: true, status: true, chauffeurId: true },
    });
    expect(held).toEqual([
      {
        id: created[0]?.body.bookingId,
        status: "PENDING",
        chauffeurId: ownerId,
      },
    ]);
  });

  it("does not name a chauffeur for a fleet owner who assigns drivers manually", async () => {
    const owner = await factory.createFleetOwner({
      isOwnerDriver: false,
      fleetOwnerStatus: "APPROVED",
      hasOnboarded: true,
    });
    await factory.createChauffeur({
      fleetOwnerId: owner.id,
      chauffeurApprovalStatus: "APPROVED",
      chauffeurDisabledAt: null,
    });
    await factory.createChauffeur({
      fleetOwnerId: owner.id,
      chauffeurApprovalStatus: "APPROVED",
      chauffeurDisabledAt: null,
    });
    const [carA, carB] = await Promise.all([
      factory.createCar(owner.id, { registrationNumber: `MAN-A-${randomUUID()}` }),
      factory.createCar(owner.id, { registrationNumber: `MAN-B-${randomUUID()}` }),
    ]);
    const window = createBookingWindow("2034-05-02T00:00:00.000Z", "2034-05-02T12:00:00.000Z");
    const expectedTotalAmount = await previewTotal(carA.id, window);
    const responses = await Promise.all([
      sendBooking(carA.id, window, expectedTotalAmount),
      sendBooking(carB.id, window, expectedTotalAmount),
    ]);
    expect(responses.map((response) => response.status).sort()).toEqual([
      HttpStatus.CREATED,
      HttpStatus.CREATED,
    ]);

    const held = await databaseService.booking.findMany({
      where: { carId: { in: [carA.id, carB.id] } },
      select: { chauffeurId: true, status: true },
    });
    expect(held).toEqual([
      { chauffeurId: null, status: "PENDING" },
      { chauffeurId: null, status: "PENDING" },
    ]);
  });

  it("keeps a free car hidden once unassigned trips use every chauffeur", async () => {
    const owner = await factory.createFleetOwner({
      isOwnerDriver: false,
      fleetOwnerStatus: "APPROVED",
      hasOnboarded: true,
    });
    await factory.createChauffeur({
      fleetOwnerId: owner.id,
      chauffeurApprovalStatus: "APPROVED",
      chauffeurDisabledAt: null,
    });
    const [carA, carB] = await Promise.all([
      factory.createCar(owner.id, { registrationNumber: `CAP-FLEET-A-${randomUUID()}` }),
      factory.createCar(owner.id, { registrationNumber: `CAP-FLEET-B-${randomUUID()}` }),
    ]);
    const window = createBookingWindow("2034-07-04T00:00:00.000Z", "2034-07-04T12:00:00.000Z");
    const expectedTotalAmount = await previewTotal(carA.id, window);
    const responses = await Promise.all([
      sendBooking(carA.id, window, expectedTotalAmount),
      sendBooking(carB.id, window, expectedTotalAmount),
    ]);
    const created = responses.filter((response) => response.status === HttpStatus.CREATED);
    const rejected = responses.filter((response) => response.status === HttpStatus.CONFLICT);

    expect(created).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.body.errorCode).toBe("CAR_NOT_AVAILABLE");

    const held = await databaseService.booking.findUniqueOrThrow({
      where: { id: created[0]?.body.bookingId },
      select: { chauffeurId: true, status: true },
    });
    expect(held).toEqual({ chauffeurId: null, status: "PENDING" });

    const search = await request(app.getHttpServer()).get(
      "/api/cars/search?page=1&limit=50&from=2034-07-04T00:00:00.000Z&to=2034-07-04T00:00:00.000Z&bookingType=DAY&pickupTime=9:00%20AM",
    );
    expect(search.status).toBe(HttpStatus.OK);
    const visibleIds = search.body.cars.map((car: { id: string }) => car.id);
    expect(visibleIds).not.toContain(carA.id);
    expect(visibleIds).not.toContain(carB.id);
  });

  it("counts multiple assigned trips for one chauffeur as one occupied slot", async () => {
    const owner = await factory.createFleetOwner({
      isOwnerDriver: false,
      fleetOwnerStatus: "APPROVED",
      hasOnboarded: true,
    });
    const assignedChauffeur = await factory.createChauffeur({
      fleetOwnerId: owner.id,
      chauffeurApprovalStatus: "APPROVED",
      chauffeurDisabledAt: null,
    });
    await factory.createChauffeur({
      fleetOwnerId: owner.id,
      chauffeurApprovalStatus: "APPROVED",
      chauffeurDisabledAt: null,
    });
    const [bookedCarA, bookedCarB, availableCar] = await Promise.all([
      factory.createCar(owner.id, { registrationNumber: `SLOT-A-${randomUUID()}` }),
      factory.createCar(owner.id, { registrationNumber: `SLOT-B-${randomUUID()}` }),
      factory.createCar(owner.id, { registrationNumber: `SLOT-C-${randomUUID()}` }),
    ]);
    await factory.createBooking(customerId, bookedCarA.id, {
      chauffeurId: assignedChauffeur.id,
      startDate: new Date("2035-01-10T06:00:00.000Z"),
      endDate: new Date("2035-01-10T09:00:00.000Z"),
      status: "CONFIRMED",
      paymentStatus: "PAID",
    });
    await factory.createBooking(customerId, bookedCarB.id, {
      chauffeurId: assignedChauffeur.id,
      startDate: new Date("2035-01-10T11:00:00.000Z"),
      endDate: new Date("2035-01-10T14:00:00.000Z"),
      status: "CONFIRMED",
      paymentStatus: "PAID",
    });

    const search = await request(app.getHttpServer()).get(
      "/api/cars/search?page=1&limit=50&from=2035-01-10T00:00:00.000Z&to=2035-01-10T00:00:00.000Z&bookingType=DAY&pickupTime=9:00%20AM",
    );
    expect(search.status).toBe(HttpStatus.OK);
    expect(search.body.cars.map((car: { id: string }) => car.id)).toContain(availableCar.id);

    const window = createBookingWindow("2035-01-10T00:00:00.000Z", "2035-01-10T12:00:00.000Z");
    const expectedTotalAmount = await previewTotal(availableCar.id, window);
    const response = await sendBooking(availableCar.id, window, expectedTotalAmount);

    expect(response.status).toBe(HttpStatus.CREATED);
    await expect(
      databaseService.booking.findUniqueOrThrow({
        where: { id: response.body.bookingId },
        select: { chauffeurId: true },
      }),
    ).resolves.toEqual({ chauffeurId: null });
  });

  it("completes checkout, payment confirmation, and idempotent manual assignment", async () => {
    const ownerAuth = await factory.authenticateAndGetUser(
      uniqueEmail("manual-assignment-owner"),
      "fleetOwner",
      "web",
    );
    await databaseService.user.update({
      where: { id: ownerAuth.user.id },
      data: {
        fleetOwnerStatus: "APPROVED",
        hasOnboarded: true,
        isOwnerDriver: false,
      },
    });
    const chauffeur = await factory.createChauffeur({
      fleetOwnerId: ownerAuth.user.id,
      chauffeurApprovalStatus: "APPROVED",
      chauffeurDisabledAt: null,
    });
    const car = await factory.createCar(ownerAuth.user.id, {
      registrationNumber: `MANUAL-${randomUUID()}`,
    });
    const window = createBookingWindow("2036-02-10T00:00:00.000Z", "2036-02-10T12:00:00.000Z");
    const expectedTotalAmount = await previewTotal(car.id, window);
    const checkout = await sendBooking(car.id, window, expectedTotalAmount);

    expect(checkout.status).toBe(HttpStatus.CREATED);
    const bookingId = checkout.body.bookingId as string;
    const assignmentEventWhere = {
      bookingId,
      OR: [
        { dedupeKey: { startsWith: `chauffeur-assigned:${bookingId}:` } },
        { dedupeKey: { startsWith: `chauffeur-booking-assigned:${bookingId}:` } },
      ],
    };
    await expect(
      databaseService.booking.findUniqueOrThrow({
        where: { id: bookingId },
        select: { chauffeurId: true, paymentStatus: true, status: true },
      }),
    ).resolves.toMatchObject({
      chauffeurId: null,
      paymentStatus: "UNPAID",
      status: "PENDING",
    });

    const payment = await factory.createPayment(bookingId, {
      amountExpected: checkout.body.totalAmount,
      amountCharged: checkout.body.totalAmount,
      status: "SUCCESSFUL",
    });
    const confirmedPayment = await databaseService.payment.findUniqueOrThrow({
      where: { id: payment.id },
    });
    await expect(bookingConfirmationService.confirmFromPayment(confirmedPayment)).resolves.toBe(
      true,
    );
    await expect(
      databaseService.booking.findUniqueOrThrow({
        where: { id: bookingId },
        select: { chauffeurId: true, paymentStatus: true, status: true },
      }),
    ).resolves.toMatchObject({
      chauffeurId: null,
      paymentStatus: "PAID",
      status: "CONFIRMED",
    });
    await expect(
      databaseService.notificationOutboxEvent.count({
        where: assignmentEventWhere,
      }),
    ).resolves.toBe(0);

    const assign = () =>
      request(app.getHttpServer())
        .patch(`/api/fleet-owner/bookings/${bookingId}/chauffeur`)
        .set("Cookie", ownerAuth.cookie)
        .send({ chauffeurId: chauffeur.id });

    const firstAssignment = await assign();
    expect(firstAssignment.status).toBe(HttpStatus.OK);
    expect(firstAssignment.body.chauffeur?.id ?? firstAssignment.body.chauffeurId).toBe(
      chauffeur.id,
    );
    await expect(
      databaseService.booking.findUniqueOrThrow({
        where: { id: bookingId },
        select: { chauffeurId: true },
      }),
    ).resolves.toEqual({ chauffeurId: chauffeur.id });

    const assignmentEvents = await databaseService.notificationOutboxEvent.findMany({
      where: assignmentEventWhere,
      select: { userId: true },
    });
    expect(assignmentEvents).toHaveLength(2);
    expect(new Set(assignmentEvents.map((event) => event.userId))).toEqual(
      new Set([customerId, chauffeur.id]),
    );

    const secondAssignment = await assign();
    expect(secondAssignment.status).toBe(HttpStatus.OK);
    await expect(
      databaseService.notificationOutboxEvent.count({
        where: assignmentEventWhere,
      }),
    ).resolves.toBe(2);
  });

  async function setupOneChauffeurTwoCarFleet(prefix: string) {
    const owner = await factory.createFleetOwner({
      isOwnerDriver: false,
      fleetOwnerStatus: "APPROVED",
      hasOnboarded: true,
    });
    const chauffeur = await factory.createChauffeur({
      fleetOwnerId: owner.id,
      chauffeurApprovalStatus: "APPROVED",
      chauffeurDisabledAt: null,
    });
    const [carA, carB] = await Promise.all([
      factory.createCar(owner.id, { registrationNumber: `${prefix}-A-${randomUUID()}` }),
      factory.createCar(owner.id, { registrationNumber: `${prefix}-B-${randomUUID()}` }),
    ]);
    const otherCustomer = await factory.createUser({
      email: uniqueEmail(`${prefix}-other`),
    });
    return { owner, chauffeur, carA, carB, otherCustomer };
  }

  it("blocks pickupTime reschedule when an unassigned booking would oversell fleet chauffeur capacity", async () => {
    const { owner, carA, carB, otherCustomer } = await setupOneChauffeurTwoCarFleet("resched-un");

    const startA = new Date(2036, 4, 15, 8, 0, 0, 0);
    const endA = new Date(2036, 4, 15, 20, 0, 0, 0);
    const startB = new Date(2036, 4, 15, 22, 0, 0, 0);
    const endB = new Date(2036, 4, 16, 4, 0, 0, 0);

    const bookingA = await factory.createBooking(customerId, carA.id, {
      status: BookingStatus.CONFIRMED,
      paymentStatus: PaymentStatus.PAID,
      startDate: startA,
      endDate: endA,
    });
    await factory.createBookingLeg(bookingA.id, {
      legDate: startA,
      legStartTime: startA,
      legEndTime: endA,
    });
    await databaseService.booking.create({
      data: {
        userId: otherCustomer.id,
        carId: carB.id,
        type: "NIGHT",
        status: BookingStatus.CONFIRMED,
        paymentStatus: PaymentStatus.PAID,
        startDate: startB,
        endDate: endB,
        totalAmount: 50000,
        pickupLocation: "Lagos Airport",
        returnLocation: "Victoria Island",
        bookingReference: `BOOK-SIBLING-${randomUUID().slice(0, 8)}`,
      },
    });

    const conflictRes = await request(app.getHttpServer())
      .patch(`/api/bookings/${bookingA.id}`)
      .set("Cookie", cookie)
      .send({ pickupTime: "10:30 AM" });

    expect(conflictRes.status).toBe(HttpStatus.CONFLICT);
    expect(conflictRes.body.errorCode).toBe("BOOKING_UPDATE_NOT_ALLOWED");

    const unchanged = await databaseService.booking.findUniqueOrThrow({
      where: { id: bookingA.id },
      select: { startDate: true, endDate: true },
    });
    expect(unchanged.startDate).toEqual(startA);
    expect(unchanged.endDate).toEqual(endA);

    // Location-only edits remain allowed even when the fleet is at capacity
    const addressRes = await request(app.getHttpServer())
      .patch(`/api/bookings/${bookingA.id}`)
      .set("Cookie", cookie)
      .send({ pickupAddress: "456 Victoria Island, Lagos" });
    expect(addressRes.status).toBe(HttpStatus.OK);

    // Once the fleet has a second approved chauffeur, the same reschedule succeeds
    await factory.createChauffeur({
      fleetOwnerId: owner.id,
      chauffeurApprovalStatus: "APPROVED",
      chauffeurDisabledAt: null,
    });
    const allowedRes = await request(app.getHttpServer())
      .patch(`/api/bookings/${bookingA.id}`)
      .set("Cookie", cookie)
      .send({ pickupTime: "10:30 AM" });
    expect(allowedRes.status).toBe(HttpStatus.OK);
  });

  it("blocks pickupTime reschedule when an assigned booking would starve an unassigned sibling booking on a 1-chauffeur fleet", async () => {
    const { chauffeur, carA, carB, otherCustomer } =
      await setupOneChauffeurTwoCarFleet("resched-as");

    const startA = new Date(2036, 5, 15, 8, 0, 0, 0);
    const endA = new Date(2036, 5, 15, 20, 0, 0, 0);
    const startB = new Date(2036, 5, 15, 22, 0, 0, 0);
    const endB = new Date(2036, 5, 16, 4, 0, 0, 0);

    const bookingA = await factory.createBooking(customerId, carA.id, {
      chauffeurId: chauffeur.id,
      status: BookingStatus.CONFIRMED,
      paymentStatus: PaymentStatus.PAID,
      startDate: startA,
      endDate: endA,
    });
    await factory.createBookingLeg(bookingA.id, {
      legDate: startA,
      legStartTime: startA,
      legEndTime: endA,
    });
    await databaseService.booking.create({
      data: {
        userId: otherCustomer.id,
        carId: carB.id,
        type: "NIGHT",
        status: BookingStatus.CONFIRMED,
        paymentStatus: PaymentStatus.PAID,
        startDate: startB,
        endDate: endB,
        totalAmount: 50000,
        pickupLocation: "Lagos Airport",
        returnLocation: "Victoria Island",
        bookingReference: `BOOK-SIBLING-${randomUUID().slice(0, 8)}`,
      },
    });

    const conflictRes = await request(app.getHttpServer())
      .patch(`/api/bookings/${bookingA.id}`)
      .set("Cookie", cookie)
      .send({ pickupTime: "10:30 AM" });

    expect(conflictRes.status).toBe(HttpStatus.CONFLICT);
    expect(conflictRes.body.errorCode).toBe("BOOKING_UPDATE_NOT_ALLOWED");

    const unchanged = await databaseService.booking.findUniqueOrThrow({
      where: { id: bookingA.id },
      select: { startDate: true, endDate: true },
    });
    expect(unchanged.startDate).toEqual(startA);
    expect(unchanged.endDate).toEqual(endA);
  });

  it("blocks DAY extension when it would oversell fleet chauffeur capacity across sibling cars", async () => {
    const { owner, carA, carB, otherCustomer } = await setupOneChauffeurTwoCarFleet("ext-cap");

    const startA = new Date("2036-06-15T07:00:00.000Z");
    const endA = new Date("2036-06-15T17:00:00.000Z");
    const startB = new Date("2036-06-15T19:00:00.000Z");
    const endB = new Date("2036-06-16T01:00:00.000Z");

    const bookingA = await factory.createBooking(customerId, carA.id, {
      status: BookingStatus.CONFIRMED,
      paymentStatus: PaymentStatus.PAID,
      startDate: startA,
      endDate: endA,
    });
    const legA = await factory.createBookingLeg(bookingA.id, {
      legDate: new Date("2036-06-15T00:00:00.000Z"),
      legStartTime: startA,
      legEndTime: endA,
    });
    await databaseService.booking.create({
      data: {
        userId: otherCustomer.id,
        carId: carB.id,
        type: "NIGHT",
        status: BookingStatus.CONFIRMED,
        paymentStatus: PaymentStatus.PAID,
        startDate: startB,
        endDate: endB,
        totalAmount: 50000,
        pickupLocation: "Lagos Airport",
        returnLocation: "Victoria Island",
        bookingReference: `BOOK-SIBLING-${randomUUID().slice(0, 8)}`,
      },
    });

    const blockedRes = await request(app.getHttpServer())
      .post(`/api/bookings/${bookingA.id}/extensions`)
      .set("Cookie", cookie)
      .set("Idempotency-Key", randomUUID())
      .send({
        hours: 3,
        bookingLegId: legA.id,
        callbackUrl: "http://localhost:3000/extension-payment-status",
      });

    expect(blockedRes.status).toBe(HttpStatus.BAD_REQUEST);
    expect(blockedRes.body.message).toBe("No chauffeur is available for the extended time");

    const unchangedBooking = await databaseService.booking.findUniqueOrThrow({
      where: { id: bookingA.id },
      select: { endDate: true },
    });
    expect(unchangedBooking.endDate).toEqual(endA);
    expect(await databaseService.extension.count({ where: { bookingLegId: legA.id } })).toBe(0);

    // Adding a second approved chauffeur frees capacity for the exact same extension
    await factory.createChauffeur({
      fleetOwnerId: owner.id,
      chauffeurApprovalStatus: "APPROVED",
      chauffeurDisabledAt: null,
    });

    const allowedRes = await request(app.getHttpServer())
      .post(`/api/bookings/${bookingA.id}/extensions`)
      .set("Cookie", cookie)
      .set("Idempotency-Key", randomUUID())
      .send({
        hours: 3,
        bookingLegId: legA.id,
        callbackUrl: "http://localhost:3000/extension-payment-status",
      });

    expect(allowedRes.status).toBe(HttpStatus.CREATED);
    const extendedBooking = await databaseService.booking.findUniqueOrThrow({
      where: { id: bookingA.id },
      select: { endDate: true },
    });
    expect(extendedBooking.endDate).toEqual(new Date("2036-06-15T20:00:00.000Z"));
  });

  it("refuses late confirmation of a cancelled extension when fleet chauffeur capacity is exhausted", async () => {
    const { carA, carB, otherCustomer } = await setupOneChauffeurTwoCarFleet("ext-confirm-cap");

    const startA = new Date("2036-07-15T07:00:00.000Z");
    const endA = new Date("2036-07-15T17:00:00.000Z");
    const extendedEndA = new Date("2036-07-15T20:00:00.000Z");
    const startB = new Date("2036-07-15T19:00:00.000Z");
    const endB = new Date("2036-07-16T01:00:00.000Z");

    const bookingA = await factory.createBooking(customerId, carA.id, {
      status: BookingStatus.CONFIRMED,
      paymentStatus: PaymentStatus.PAID,
      startDate: startA,
      endDate: endA,
    });
    const legA = await factory.createBookingLeg(bookingA.id, {
      legDate: new Date("2036-07-15T00:00:00.000Z"),
      legStartTime: startA,
      legEndTime: endA,
    });
    const cancelledExtension = await factory.createExtension(legA.id, {
      status: "CANCELLED",
      paymentStatus: PaymentStatus.UNPAID,
      extensionStartTime: endA,
      extensionEndTime: extendedEndA,
      extendedDurationHours: 3,
      totalAmount: 15000,
    });
    const payment = await databaseService.payment.create({
      data: {
        txRef: `ext-cap-late-${randomUUID()}`,
        extensionId: cancelledExtension.id,
        amountExpected: 15000,
        amountCharged: 15000,
        currency: "NGN",
        status: "SUCCESSFUL",
        confirmedAt: new Date(),
      },
    });
    await databaseService.booking.create({
      data: {
        userId: otherCustomer.id,
        carId: carB.id,
        type: "NIGHT",
        status: BookingStatus.CONFIRMED,
        paymentStatus: PaymentStatus.PAID,
        startDate: startB,
        endDate: endB,
        totalAmount: 50000,
        pickupLocation: "Lagos Airport",
        returnLocation: "Victoria Island",
        bookingReference: `BOOK-SIBLING-${randomUUID().slice(0, 8)}`,
      },
    });

    await expect(extensionConfirmationService.confirmFromPayment(payment)).resolves.toBe(false);

    const refreshedBooking = await databaseService.booking.findUniqueOrThrow({
      where: { id: bookingA.id },
      select: { endDate: true },
    });
    expect(refreshedBooking.endDate).toEqual(endA);
  });
});
