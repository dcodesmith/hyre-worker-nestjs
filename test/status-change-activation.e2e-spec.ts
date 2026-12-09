import type { INestApplication } from "@nestjs/common";
import { Test, type TestingModule } from "@nestjs/testing";
import {
  BookingStatus,
  BookingType,
  NotificationOutboxEventType,
  PaymentStatus,
} from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AppModule } from "../src/app.module";
import { AuthEmailService } from "../src/modules/auth/auth-email.service";
import { DatabaseService } from "../src/modules/database/database.service";
import { StatusChangeService } from "../src/modules/status-change/status-change.service";
import { TestDataFactory, uniqueEmail } from "./helpers";

const HOUR_MS = 60 * 60 * 1000;

describe("StatusChangeService Activation Window E2E", () => {
  let app: INestApplication;
  let databaseService: DatabaseService;
  let statusChangeService: StatusChangeService;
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
    statusChangeService = app.get(StatusChangeService);
    factory = new TestDataFactory(databaseService, app);
  });

  afterAll(async () => {
    await app.close();
  });

  it("activates CONFIRMED PAID bookings whose startDate was 2 hours ago while skipping future and unassigned bookings", async () => {
    const user = await factory.createUser({ email: uniqueEmail("activation-window-user") });
    const owner = await factory.createFleetOwner();
    const chauffeurPast = await factory.createChauffeur({ fleetOwnerId: owner.id });
    const chauffeurFuture = await factory.createChauffeur({ fleetOwnerId: owner.id });
    const carPast = await factory.createCar(owner.id);
    const carFuture = await factory.createCar(owner.id);
    const carUnassigned = await factory.createCar(owner.id);

    const now = Date.now();
    const twoHoursAgo = new Date(now - 2 * HOUR_MS);
    const tenHoursFromNow = new Date(now + 10 * HOUR_MS);
    const twoHoursFromNow = new Date(now + 2 * HOUR_MS);
    const fourteenHoursFromNow = new Date(now + 14 * HOUR_MS);

    const missedWindowBooking = await factory.createBooking(user.id, carPast.id, {
      type: BookingType.DAY,
      startDate: twoHoursAgo,
      endDate: tenHoursFromNow,
      status: BookingStatus.CONFIRMED,
      paymentStatus: PaymentStatus.PAID,
      chauffeurId: chauffeurPast.id,
    });

    const futureBooking = await factory.createBooking(user.id, carFuture.id, {
      type: BookingType.DAY,
      startDate: twoHoursFromNow,
      endDate: fourteenHoursFromNow,
      status: BookingStatus.CONFIRMED,
      paymentStatus: PaymentStatus.PAID,
      chauffeurId: chauffeurFuture.id,
    });

    const unassignedPastBooking = await factory.createBooking(user.id, carUnassigned.id, {
      type: BookingType.DAY,
      startDate: twoHoursAgo,
      endDate: tenHoursFromNow,
      status: BookingStatus.CONFIRMED,
      paymentStatus: PaymentStatus.PAID,
    });

    await statusChangeService.updateBookingsFromConfirmedToActive();

    const [reloadedMissed, reloadedFuture, reloadedUnassigned] = await Promise.all([
      factory.getBookingById(missedWindowBooking.id),
      factory.getBookingById(futureBooking.id),
      factory.getBookingById(unassignedPastBooking.id),
    ]);

    expect(reloadedMissed?.status).toBe(BookingStatus.ACTIVE);
    expect(reloadedFuture?.status).toBe(BookingStatus.CONFIRMED);
    expect(reloadedUnassigned?.status).toBe(BookingStatus.CONFIRMED);

    const lifecycleNotifications = await databaseService.notificationOutboxEvent.findMany({
      where: {
        bookingId: {
          in: [missedWindowBooking.id, futureBooking.id, unassignedPastBooking.id],
        },
        eventType: NotificationOutboxEventType.BOOKING_LIFECYCLE,
      },
    });
    expect(lifecycleNotifications.map((row) => row.bookingId)).toEqual([missedWindowBooking.id]);
  });
});
