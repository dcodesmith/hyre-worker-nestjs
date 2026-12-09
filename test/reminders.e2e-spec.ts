import type { INestApplication } from "@nestjs/common";
import { Test, type TestingModule } from "@nestjs/testing";
import {
  BookingStatus,
  BookingType,
  NotificationOutboxEventType,
  PaymentStatus,
} from "@prisma/client";
import { subDays, subHours } from "date-fns";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AppModule } from "../src/app.module";
import { AuthEmailService } from "../src/modules/auth/auth-email.service";
import { DatabaseService } from "../src/modules/database/database.service";
import { ReminderService } from "../src/modules/reminder/reminder.service";
import { TestDataFactory, uniqueEmail } from "./helpers";

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;

describe("Booking Reminders E2E", () => {
  let app: INestApplication;
  let databaseService: DatabaseService;
  let reminderService: ReminderService;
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
    reminderService = app.get(ReminderService);
    factory = new TestDataFactory(databaseService, app);
  });

  afterAll(async () => {
    await app.close();
  });

  it("sends start reminders for Day 2 legs of an already ACTIVE multi-day booking", async () => {
    const user = await factory.createUser({ email: uniqueEmail("multiday-start-user") });
    const owner = await factory.createFleetOwner();
    const chauffeur = await factory.createChauffeur({ fleetOwnerId: owner.id });
    const car = await factory.createCar(owner.id);

    const now = new Date();
    const day1Start = subHours(now, 23);
    const day1End = subHours(now, 11);
    const day2Start = new Date(now.getTime() + 45 * MINUTE_MS);
    const day2End = new Date(day2Start.getTime() + 12 * HOUR_MS);

    const booking = await factory.createBooking(user.id, car.id, {
      startDate: day1Start,
      endDate: day2End,
      status: BookingStatus.ACTIVE,
      paymentStatus: PaymentStatus.PAID,
      chauffeurId: chauffeur.id,
    });
    await factory.createBookingLeg(booking.id, {
      legDate: subDays(now, 1),
      legStartTime: day1Start,
      legEndTime: day1End,
    });
    await factory.createBookingLeg(booking.id, {
      legDate: day2Start,
      legStartTime: day2Start,
      legEndTime: day2End,
    });

    await reminderService.sendBookingStartReminders();

    const outboxRows = await databaseService.notificationOutboxEvent.findMany({
      where: {
        bookingId: booking.id,
        eventType: NotificationOutboxEventType.BOOKING_REMINDER,
        dedupeKey: { contains: "booking-reminder-start" },
      },
    });
    expect(outboxRows.length).toBeGreaterThanOrEqual(2);
  });

  it("sends end reminders for NIGHT, FULL_DAY, delayed-worker DAY, and extended legs ending within 1 hour", async () => {
    const user = await factory.createUser({ email: uniqueEmail("end-reminder-user") });
    const owner = await factory.createFleetOwner();
    const chauffeur1 = await factory.createChauffeur({ fleetOwnerId: owner.id });
    const chauffeur2 = await factory.createChauffeur({ fleetOwnerId: owner.id });
    const chauffeur3 = await factory.createChauffeur({ fleetOwnerId: owner.id });
    const chauffeur4 = await factory.createChauffeur({ fleetOwnerId: owner.id });
    const car1 = await factory.createCar(owner.id);
    const car2 = await factory.createCar(owner.id);
    const car3 = await factory.createCar(owner.id);
    const car4 = await factory.createCar(owner.id);

    const now = new Date();
    const endsIn45m = new Date(now.getTime() + 45 * MINUTE_MS);
    const yesterday = subDays(now, 1);

    // 1. NIGHT booking started yesterday, ends in 45m
    const nightStart = new Date(endsIn45m.getTime() - 6 * HOUR_MS);
    const nightBooking = await factory.createBooking(user.id, car1.id, {
      startDate: nightStart,
      endDate: endsIn45m,
      status: BookingStatus.ACTIVE,
      paymentStatus: PaymentStatus.PAID,
      chauffeurId: chauffeur1.id,
    });
    await databaseService.booking.update({
      where: { id: nightBooking.id },
      data: { type: BookingType.NIGHT },
    });
    await factory.createBookingLeg(nightBooking.id, {
      legDate: yesterday,
      legStartTime: nightStart,
      legEndTime: endsIn45m,
    });

    // 2. FULL_DAY (24h) booking started yesterday, ends in 45m
    const fullDayStart = new Date(endsIn45m.getTime() - 24 * HOUR_MS);
    const fullDayBooking = await factory.createBooking(user.id, car2.id, {
      startDate: fullDayStart,
      endDate: endsIn45m,
      status: BookingStatus.ACTIVE,
      paymentStatus: PaymentStatus.PAID,
      chauffeurId: chauffeur2.id,
    });
    await databaseService.booking.update({
      where: { id: fullDayBooking.id },
      data: { type: BookingType.FULL_DAY },
    });
    await factory.createBookingLeg(fullDayBooking.id, {
      legDate: yesterday,
      legStartTime: fullDayStart,
      legEndTime: endsIn45m,
    });

    // 3. DAY booking ending in 45m (tests resilience beyond a 1-minute window)
    const dayStart = new Date(endsIn45m.getTime() - 12 * HOUR_MS);
    const dayBooking = await factory.createBooking(user.id, car3.id, {
      startDate: dayStart,
      endDate: endsIn45m,
      status: BookingStatus.ACTIVE,
      paymentStatus: PaymentStatus.PAID,
      chauffeurId: chauffeur3.id,
    });
    await factory.createBookingLeg(dayBooking.id, {
      legDate: dayStart,
      legStartTime: dayStart,
      legEndTime: endsIn45m,
    });

    // 4. Extended DAY booking whose original legEndTime already passed, active paid extension ends in 45m
    const origEnd = new Date(now.getTime() - 15 * MINUTE_MS);
    const extDayStart = new Date(origEnd.getTime() - 12 * HOUR_MS);
    const extendedBooking = await factory.createBooking(user.id, car4.id, {
      startDate: extDayStart,
      endDate: endsIn45m,
      status: BookingStatus.ACTIVE,
      paymentStatus: PaymentStatus.PAID,
      chauffeurId: chauffeur4.id,
    });
    const extendedLeg = await factory.createBookingLeg(extendedBooking.id, {
      legDate: yesterday,
      legStartTime: extDayStart,
      legEndTime: origEnd,
    });
    await databaseService.extension.create({
      data: {
        bookingLegId: extendedLeg.id,
        eventType: "HOURLY_ADDITION",
        extendedDurationHours: 1,
        extensionStartTime: origEnd,
        extensionEndTime: endsIn45m,
        status: "ACTIVE",
        paymentStatus: PaymentStatus.PAID,
        totalAmount: 10000,
      },
    });

    await reminderService.sendBookingEndReminders();

    for (const bookingId of [
      nightBooking.id,
      fullDayBooking.id,
      dayBooking.id,
      extendedBooking.id,
    ]) {
      const outboxRows = await databaseService.notificationOutboxEvent.findMany({
        where: {
          bookingId,
          eventType: NotificationOutboxEventType.BOOKING_REMINDER,
          dedupeKey: { contains: "booking-reminder-end" },
        },
      });
      expect(outboxRows.length, `expected end reminder for booking ${bookingId}`).toBeGreaterThan(
        0,
      );
    }
  });
});
