import { getQueueToken } from "@nestjs/bullmq";
import { HttpStatus, type INestApplication } from "@nestjs/common";
import { Test, type TestingModule } from "@nestjs/testing";
import {
  BookingStatus,
  DomainOutboxStatus,
  PaymentAttemptStatus,
  PaymentStatus,
} from "@prisma/client";
import type { Queue } from "bullmq";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AppModule } from "../src/app.module";
import { DOMAIN_OUTBOX_QUEUE } from "../src/config/constants";
import { AuthEmailService } from "../src/modules/auth/auth-email.service";
import { DatabaseService } from "../src/modules/database/database.service";
import { DomainOutboxProcessor } from "../src/modules/domain-outbox/domain-outbox.processor";
import { DomainOutboxScheduler } from "../src/modules/domain-outbox/domain-outbox.scheduler";
import { DomainOutboxService } from "../src/modules/domain-outbox/domain-outbox.service";
import { FlutterwaveService } from "../src/modules/flutterwave/flutterwave.service";
import { TestDataFactory, uniqueEmail } from "./helpers";

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

describe("Booking cancellation automatic refund (e2e)", () => {
  let app: INestApplication;
  let databaseService: DatabaseService;
  let flutterwaveService: FlutterwaveService;
  let domainOutboxService: DomainOutboxService;
  let domainOutboxProcessor: DomainOutboxProcessor;
  let domainOutboxQueue: Queue;
  let factory: TestDataFactory;

  let customerId: string;
  let customerCookie: string;
  let carId: string;
  const createdBookingIds: string[] = [];

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(AuthEmailService)
      .useValue({ sendOTPEmail: vi.fn().mockResolvedValue(undefined) })
      .overrideProvider(DomainOutboxScheduler)
      .useValue({ processDomainOutbox: vi.fn() })
      .compile();

    app = moduleFixture.createNestApplication({ logger: false });
    await app.init();

    databaseService = app.get(DatabaseService);
    flutterwaveService = app.get(FlutterwaveService);
    domainOutboxService = app.get(DomainOutboxService);
    domainOutboxProcessor = app.get(DomainOutboxProcessor);
    domainOutboxQueue = app.get(getQueueToken(DOMAIN_OUTBOX_QUEUE));
    factory = new TestDataFactory(databaseService, app);

    await domainOutboxQueue.pause();

    const customerAuth = await factory.authenticateAndGetUser(
      uniqueEmail("cancel-refund-customer"),
      "user",
      "mobile",
      { phoneVerified: true },
    );
    customerId = customerAuth.user.id;
    customerCookie = customerAuth.cookie;

    const owner = await factory.createFleetOwner({
      email: uniqueEmail("cancel-refund-owner"),
      fleetOwnerStatus: "APPROVED",
      hasOnboarded: true,
    });
    const car = await factory.createCar(owner.id, { status: "BOOKED" });
    carId = car.id;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    if (createdBookingIds.length > 0) {
      await databaseService.domainOutboxEvent.deleteMany({
        where: { aggregateId: { in: createdBookingIds } },
      });
    }
    await domainOutboxQueue.drain(true);
    await domainOutboxQueue.resume();
    await app.close();
  });

  async function processDomainOutboxForBooking(bookingId: string) {
    await domainOutboxService.processPendingEvents();
    const dispatchedEvents = await databaseService.domainOutboxEvent.findMany({
      where: {
        aggregateId: bookingId,
        status: DomainOutboxStatus.DISPATCHED,
      },
      orderBy: { createdAt: "asc" },
    });

    for (const event of dispatchedEvents) {
      const job = await domainOutboxQueue.getJob(`domain-outbox-${event.id}-${event.attempts}`);
      if (!job) {
        throw new Error(`Expected domain outbox job for event ${event.id}`);
      }
      await domainOutboxProcessor.process(job);
    }

    return databaseService.domainOutboxEvent.findMany({
      where: { aggregateId: bookingId },
      orderBy: { createdAt: "asc" },
    });
  }

  it("enqueues a durable outbox refund on cancellation, initiates Flutterwave refund for base payment, and stays idempotent on replay", async () => {
    const startDate = new Date(Date.now() + 3 * ONE_DAY_MS);
    const endDate = new Date(startDate.getTime() + 10 * 60 * 60 * 1000);
    const booking = await factory.createBooking(customerId, carId, {
      status: BookingStatus.CONFIRMED,
      paymentStatus: PaymentStatus.PAID,
      startDate,
      endDate,
      totalAmount: 50000,
    });
    createdBookingIds.push(booking.id);

    const failedAttempt = await factory.createPayment(booking.id, {
      status: PaymentAttemptStatus.FAILED,
      amountExpected: 50000,
      txRef: `tx-failed-${booking.id}`,
    });
    const basePayment = await factory.createPayment(booking.id, {
      status: PaymentAttemptStatus.SUCCESSFUL,
      amountExpected: 50000,
      amountCharged: 50000,
      flutterwaveTransactionId: "910001",
      txRef: `tx-base-${booking.id}`,
      confirmedAt: new Date(),
    });

    const initiateRefundSpy = vi.spyOn(flutterwaveService, "initiateRefund").mockResolvedValue({
      success: true,
      refundId: "flw-refund-base-1",
      status: "completed",
      amount: 50000,
    });

    const cancelRes = await request(app.getHttpServer())
      .patch(`/api/bookings/${booking.id}/cancel`)
      .set("Cookie", customerCookie)
      .send({ reason: "Plans changed" });
    expect(cancelRes.status).toBe(HttpStatus.OK);

    const pendingOutbox = await databaseService.domainOutboxEvent.findMany({
      where: { aggregateId: booking.id },
    });
    expect(pendingOutbox).toHaveLength(1);
    expect(pendingOutbox[0]?.status).toBe(DomainOutboxStatus.PENDING);

    const completedOutbox = await processDomainOutboxForBooking(booking.id);
    expect(completedOutbox).toHaveLength(1);
    expect(completedOutbox[0]?.status).toBe(DomainOutboxStatus.COMPLETED);

    expect(initiateRefundSpy).toHaveBeenCalledTimes(1);
    expect(initiateRefundSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        transactionId: "910001",
        amount: 50000,
        idempotencyKey: expect.stringContaining(basePayment.id),
      }),
    );

    const updatedBasePayment = await databaseService.payment.findUniqueOrThrow({
      where: { id: basePayment.id },
    });
    expect(updatedBasePayment.status).toBe(PaymentAttemptStatus.REFUND_PROCESSING);
    expect(updatedBasePayment.refundProviderId).toBe("flw-refund-base-1");
    expect(updatedBasePayment.refundRequestedAmount?.toNumber()).toBe(50000);
    expect(updatedBasePayment.refundRequestedAt).toBeInstanceOf(Date);
    expect(updatedBasePayment.refundIdempotencyKey).toBeTruthy();

    const untouchedFailed = await databaseService.payment.findUniqueOrThrow({
      where: { id: failedAttempt.id },
    });
    expect(untouchedFailed.status).toBe(PaymentAttemptStatus.FAILED);

    // Simulate duplicate outbox delivery: must NOT re-call Flutterwave
    await databaseService.domainOutboxEvent.update({
      where: { id: completedOutbox[0].id },
      data: {
        status: DomainOutboxStatus.PENDING,
        nextAttemptAt: new Date(0),
      },
    });
    const replayedOutbox = await processDomainOutboxForBooking(booking.id);
    expect(replayedOutbox[0]?.status).toBe(DomainOutboxStatus.COMPLETED);
    expect(initiateRefundSpy).toHaveBeenCalledTimes(1);
  });

  it("cancels and refunds both base booking payment and paid ACTIVE extensions while skipping cancelled/refunded extensions", async () => {
    const startDate = new Date(Date.now() + 6 * ONE_DAY_MS);
    const endDate = new Date(startDate.getTime() + 10 * 60 * 60 * 1000);
    const booking = await factory.createBooking(customerId, carId, {
      status: BookingStatus.CONFIRMED,
      paymentStatus: PaymentStatus.PAID,
      startDate,
      endDate,
      totalAmount: 50000,
    });
    createdBookingIds.push(booking.id);

    const leg = await factory.createBookingLeg(booking.id, {
      legDate: startDate,
      legStartTime: startDate,
      legEndTime: endDate,
    });

    const basePayment = await factory.createPayment(booking.id, {
      status: PaymentAttemptStatus.SUCCESSFUL,
      amountExpected: 50000,
      amountCharged: 50000,
      flutterwaveTransactionId: "910002",
      txRef: `tx-base-ext-${booking.id}`,
      confirmedAt: new Date(),
    });

    const ext1 = await factory.createExtension(leg.id, {
      status: "ACTIVE",
      paymentStatus: PaymentStatus.PAID,
      totalAmount: 10000,
      extendedDurationHours: 2,
      extensionStartTime: endDate,
      extensionEndTime: new Date(endDate.getTime() + 2 * 60 * 60 * 1000),
    });
    const ext1Payment = await databaseService.payment.create({
      data: {
        extensionId: ext1.id,
        txRef: `tx-ext1-${booking.id}`,
        status: PaymentAttemptStatus.SUCCESSFUL,
        amountExpected: 10000,
        amountCharged: 10000,
        currency: "NGN",
        flutterwaveTransactionId: "910003",
        confirmedAt: new Date(),
      },
    });

    const ext2 = await factory.createExtension(leg.id, {
      status: "ACTIVE",
      paymentStatus: PaymentStatus.PAID,
      totalAmount: 15000,
      extendedDurationHours: 3,
      extensionStartTime: new Date(endDate.getTime() + 2 * 60 * 60 * 1000),
      extensionEndTime: new Date(endDate.getTime() + 5 * 60 * 60 * 1000),
    });
    const ext2Payment = await databaseService.payment.create({
      data: {
        extensionId: ext2.id,
        txRef: `tx-ext2-${booking.id}`,
        status: PaymentAttemptStatus.SUCCESSFUL,
        amountExpected: 15000,
        amountCharged: 15000,
        currency: "NGN",
        flutterwaveTransactionId: "910004",
        confirmedAt: new Date(),
      },
    });

    const cancelledUnpaidExt = await factory.createExtension(leg.id, {
      status: "CANCELLED",
      paymentStatus: PaymentStatus.UNPAID,
      totalAmount: 5000,
      extendedDurationHours: 1,
      extensionStartTime: new Date(endDate.getTime() + 5 * 60 * 60 * 1000),
      extensionEndTime: new Date(endDate.getTime() + 6 * 60 * 60 * 1000),
    });

    const alreadyRefundedExt = await factory.createExtension(leg.id, {
      status: "CANCELLED",
      paymentStatus: PaymentStatus.REFUNDED,
      totalAmount: 5000,
      extendedDurationHours: 1,
      extensionStartTime: new Date(endDate.getTime() + 6 * 60 * 60 * 1000),
      extensionEndTime: new Date(endDate.getTime() + 7 * 60 * 60 * 1000),
    });
    const alreadyRefundedPayment = await databaseService.payment.create({
      data: {
        extensionId: alreadyRefundedExt.id,
        txRef: `tx-ext-refunded-${booking.id}`,
        status: PaymentAttemptStatus.REFUNDED,
        amountExpected: 5000,
        amountCharged: 5000,
        currency: "NGN",
        flutterwaveTransactionId: "910005",
        confirmedAt: new Date(),
      },
    });

    const initiateRefundSpy = vi
      .spyOn(flutterwaveService, "initiateRefund")
      .mockImplementation(async ({ transactionId, amount }) => ({
        success: true,
        refundId: `flw-refund-${transactionId}`,
        status: "completed",
        amount,
      }));

    const cancelRes = await request(app.getHttpServer())
      .patch(`/api/bookings/${booking.id}/cancel`)
      .set("Cookie", customerCookie)
      .send({ reason: "Cancel trip with extensions" });
    expect(cancelRes.status).toBe(HttpStatus.OK);

    // Paid ACTIVE extensions must be marked CANCELLED + REFUND_PROCESSING atomically
    const [updatedExt1, updatedExt2, updatedUnpaidExt, updatedRefundedExt] = await Promise.all([
      databaseService.extension.findUniqueOrThrow({ where: { id: ext1.id } }),
      databaseService.extension.findUniqueOrThrow({ where: { id: ext2.id } }),
      databaseService.extension.findUniqueOrThrow({ where: { id: cancelledUnpaidExt.id } }),
      databaseService.extension.findUniqueOrThrow({ where: { id: alreadyRefundedExt.id } }),
    ]);
    expect(updatedExt1.status).toBe("CANCELLED");
    expect(updatedExt1.paymentStatus).toBe(PaymentStatus.REFUND_PROCESSING);
    expect(updatedExt2.status).toBe("CANCELLED");
    expect(updatedExt2.paymentStatus).toBe(PaymentStatus.REFUND_PROCESSING);
    expect(updatedUnpaidExt.status).toBe("CANCELLED");
    expect(updatedUnpaidExt.paymentStatus).toBe(PaymentStatus.UNPAID);
    expect(updatedRefundedExt.paymentStatus).toBe(PaymentStatus.REFUNDED);

    const outboxAfter = await processDomainOutboxForBooking(booking.id);
    expect(outboxAfter).toHaveLength(1);
    expect(outboxAfter[0]?.status).toBe(DomainOutboxStatus.COMPLETED);

    expect(initiateRefundSpy).toHaveBeenCalledTimes(3);
    expect(initiateRefundSpy).toHaveBeenCalledWith(
      expect.objectContaining({ transactionId: "910002", amount: 50000 }),
    );
    expect(initiateRefundSpy).toHaveBeenCalledWith(
      expect.objectContaining({ transactionId: "910003", amount: 10000 }),
    );
    expect(initiateRefundSpy).toHaveBeenCalledWith(
      expect.objectContaining({ transactionId: "910004", amount: 15000 }),
    );

    const [pBase, pExt1, pExt2, pAlreadyRefunded] = await Promise.all([
      databaseService.payment.findUniqueOrThrow({ where: { id: basePayment.id } }),
      databaseService.payment.findUniqueOrThrow({ where: { id: ext1Payment.id } }),
      databaseService.payment.findUniqueOrThrow({ where: { id: ext2Payment.id } }),
      databaseService.payment.findUniqueOrThrow({ where: { id: alreadyRefundedPayment.id } }),
    ]);
    expect(pBase.status).toBe(PaymentAttemptStatus.REFUND_PROCESSING);
    expect(pBase.refundProviderId).toBe("flw-refund-910002");
    expect(pExt1.status).toBe(PaymentAttemptStatus.REFUND_PROCESSING);
    expect(pExt1.refundProviderId).toBe("flw-refund-910003");
    expect(pExt2.status).toBe(PaymentAttemptStatus.REFUND_PROCESSING);
    expect(pExt2.refundProviderId).toBe("flw-refund-910004");
    expect(pAlreadyRefunded.status).toBe(PaymentAttemptStatus.REFUNDED);
  });

  it("continues refunding remaining extension payments when one Flutterwave call fails with an uncertain error and does not double-refund on replay", async () => {
    const startDate = new Date(Date.now() + 9 * ONE_DAY_MS);
    const endDate = new Date(startDate.getTime() + 10 * 60 * 60 * 1000);
    const booking = await factory.createBooking(customerId, carId, {
      status: BookingStatus.CONFIRMED,
      paymentStatus: PaymentStatus.PAID,
      startDate,
      endDate,
      totalAmount: 50000,
    });
    createdBookingIds.push(booking.id);

    const leg = await factory.createBookingLeg(booking.id, {
      legDate: startDate,
      legStartTime: startDate,
      legEndTime: endDate,
    });

    const basePayment = await factory.createPayment(booking.id, {
      status: PaymentAttemptStatus.SUCCESSFUL,
      amountExpected: 50000,
      amountCharged: 50000,
      flutterwaveTransactionId: "910006",
      txRef: `tx-partial-base-${booking.id}`,
      confirmedAt: new Date(),
    });

    const ext = await factory.createExtension(leg.id, {
      status: "ACTIVE",
      paymentStatus: PaymentStatus.PAID,
      totalAmount: 10000,
      extendedDurationHours: 2,
      extensionStartTime: endDate,
      extensionEndTime: new Date(endDate.getTime() + 2 * 60 * 60 * 1000),
    });
    const extPayment = await databaseService.payment.create({
      data: {
        extensionId: ext.id,
        txRef: `tx-partial-ext-${booking.id}`,
        status: PaymentAttemptStatus.SUCCESSFUL,
        amountExpected: 10000,
        amountCharged: 10000,
        currency: "NGN",
        flutterwaveTransactionId: "910007",
        confirmedAt: new Date(),
      },
    });

    const initiateRefundSpy = vi
      .spyOn(flutterwaveService, "initiateRefund")
      .mockImplementation(async ({ transactionId, amount }) => {
        if (transactionId === "910006") {
          throw new Error("Flutterwave gateway timeout");
        }
        return {
          success: true,
          refundId: `flw-refund-${transactionId}`,
          status: "completed",
          amount,
        };
      });

    const cancelRes = await request(app.getHttpServer())
      .patch(`/api/bookings/${booking.id}/cancel`)
      .set("Cookie", customerCookie)
      .send({ reason: "Cancel with partial failure" });
    expect(cancelRes.status).toBe(HttpStatus.OK);

    const outboxAfter = await processDomainOutboxForBooking(booking.id);
    expect(outboxAfter).toHaveLength(1);
    expect(outboxAfter[0]?.status).toBe(DomainOutboxStatus.COMPLETED);

    expect(initiateRefundSpy).toHaveBeenCalledTimes(2);

    const [pBase, pExt] = await Promise.all([
      databaseService.payment.findUniqueOrThrow({ where: { id: basePayment.id } }),
      databaseService.payment.findUniqueOrThrow({ where: { id: extPayment.id } }),
    ]);
    expect(pBase.status).toBe(PaymentAttemptStatus.REFUND_ERROR);
    expect(pExt.status).toBe(PaymentAttemptStatus.REFUND_PROCESSING);
    expect(pExt.refundProviderId).toBe("flw-refund-910007");

    // Replay must skip both REFUND_ERROR and REFUND_PROCESSING
    await databaseService.domainOutboxEvent.update({
      where: { id: outboxAfter[0].id },
      data: {
        status: DomainOutboxStatus.PENDING,
        nextAttemptAt: new Date(0),
      },
    });
    await processDomainOutboxForBooking(booking.id);
    expect(initiateRefundSpy).toHaveBeenCalledTimes(2);
  });
});
