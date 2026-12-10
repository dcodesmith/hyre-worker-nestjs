import { randomUUID } from "node:crypto";
import { getQueueToken } from "@nestjs/bullmq";
import type { INestApplication } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { ModuleRef } from "@nestjs/core";
import { Test, type TestingModule } from "@nestjs/testing";
import { BookingType, FlightStatus, NotificationOutboxStatus, type Prisma } from "@prisma/client";
import type { Queue } from "bullmq";
import React from "react";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AppModule } from "../src/app.module";
import { NOTIFICATIONS_QUEUE } from "../src/config/constants";
import type { EnvConfig } from "../src/config/env.config";
import { AuthEmailService } from "../src/modules/auth/auth-email.service";
import { GuestBookingAccessService } from "../src/modules/booking/guest-booking-access.service";
import { ChauffeurService } from "../src/modules/chauffeur/chauffeur.service";
import { DatabaseService } from "../src/modules/database/database.service";
import { EMAIL_TRANSPORT_TOKEN } from "../src/modules/email/email.const";
import { EmailProviderResponseException } from "../src/modules/email/email.error";
import { getFromAddress } from "../src/modules/email/email.helper";
import type { EmailPayload, EmailTransport } from "../src/modules/email/email.interface";
import { ResendEmailTransport } from "../src/modules/email/resend-email.transport";
import { ChauffeurDecisionEmailService } from "../src/modules/intervention/chauffeur-decision-email.service";
import { BookingCancellationHandler } from "../src/modules/notification/handlers/booking-cancellation.handler";
import { BookingConfirmedHandler } from "../src/modules/notification/handlers/booking-confirmed.handler";
import { BookingExtensionConfirmedHandler } from "../src/modules/notification/handlers/booking-extension-confirmed.handler";
import { BookingReminderHandler } from "../src/modules/notification/handlers/booking-reminder.handler";
import { BookingStatusChangedHandler } from "../src/modules/notification/handlers/booking-status-changed.handler";
import { ChauffeurAssignedHandler } from "../src/modules/notification/handlers/chauffeur-assigned.handler";
import type { OutboxEventHandler } from "../src/modules/notification/handlers/outbox-event-handler.interface";
import { PayoutStatusChangedHandler } from "../src/modules/notification/handlers/payout-status-changed.handler";
import { RefundStatusChangedHandler } from "../src/modules/notification/handlers/refund-status-changed.handler";
import { ReviewReceivedHandler } from "../src/modules/notification/handlers/review-received.handler";
import { NotificationType } from "../src/modules/notification/notification.interface";
import { NotificationOutboxService } from "../src/modules/notification/notification-outbox.service";
import { PushService } from "../src/modules/notification/push.service";
import { WhatsAppService } from "../src/modules/notification/whatsapp.service";
import { TestDataFactory, uniqueEmail } from "./helpers";

// Re-enable real React Email templates for this suite (globally mocked in setup.e2e.ts).
vi.unmock("../src/templates/emails");

interface CapturedEmail extends EmailPayload {
  from: string;
}

const GMAIL_CLIP_LIMIT_BYTES = 102 * 1024;
const CURRENT_YEAR = new Date().getFullYear();

function htmlToPlainText(html: string): string {
  return html
    .replaceAll(/<style[\s\S]*?<\/style>/gi, " ")
    .replaceAll(/<!--[\s\S]*?-->/g, "")
    .replaceAll(/<\/?(?:span|strong|b|i|em|a|small)\b[^>]*>/gi, "")
    .replaceAll(/<[^>]+>/g, " ")
    .replaceAll("&nbsp;", " ")
    .replaceAll("&amp;", "&")
    .replaceAll("&apos;", "'")
    .replaceAll("&#x27;", "'")
    .replaceAll("&#39;", "'")
    .replaceAll("&quot;", '"')
    .replaceAll("&middot;", "·")
    .replaceAll("&copy;", "©")
    .replaceAll(/\s+/g, " ")
    .trim();
}

function assertValidDeliveredEmail(
  email: CapturedEmail,
  options: {
    expectedTo: string;
    mustContain: string[];
    mustNotContain?: string[];
  },
): void {
  const expectedAppName = process.env.APP_NAME ?? "Tripdly";

  expect(email.to).toBe(options.expectedTo);
  expect(email.from).toBe(`Yomide from ${expectedAppName} <test@example.com>`);
  expect(email.subject.trim().length).toBeGreaterThan(0);

  // Full React Email output, not a stub, within Gmail clip limit.
  expect(email.html).toContain("<!DOCTYPE html");
  expect(Buffer.byteLength(email.html, "utf8")).toBeLessThan(GMAIL_CLIP_LIMIT_BYTES);

  // Brand logo, app name, and support footer integrity.
  expect(email.html).toContain("email-logo-pill-400x112.png");
  expect(email.html).toContain(`alt="${expectedAppName}"`);
  expect(email.html).toContain("support@tripdly.com");
  expect(email.html).not.toContain("Dancing Script");
  expect(email.html).not.toContain("Mocked");

  // No broken attributes or unresolved runtime values.
  expect(email.html).not.toMatch(/\bhref=(["'])(?:|#)\1/i);
  expect(email.html).not.toMatch(/\bsrc=(["'])\1/i);

  const plainText = htmlToPlainText(email.html);
  expect(plainText).toContain(`© ${CURRENT_YEAR} ${expectedAppName}`);
  expect(plainText).not.toMatch(/\bundefined\b/);
  expect(plainText).not.toMatch(/\bNaN\b/);
  expect(plainText).not.toContain("[object Object]");
  expect(plainText).not.toContain("Invalid Date");
  expect(plainText).not.toMatch(/\bTotal\s+—/);

  // Validate every <img> tag has an absolute URL, alt text, and numeric dimensions.
  const imgTags = [...email.html.matchAll(/<img\b[^>]*>/gi)];
  expect(imgTags.length).toBeGreaterThan(0);
  for (const [imgTag] of imgTags) {
    expect(imgTag).toMatch(/\bsrc="https?:\/\/[^"]+"/i);
    expect(imgTag).toMatch(/\balt="[^"]+"/i);
    expect(imgTag).toMatch(/\bwidth="\d+"/i);
    expect(imgTag).toMatch(/\bheight="\d+"/i);
  }

  // Validate every <a> tag uses http(s) or mailto.
  const hrefMatches = [...email.html.matchAll(/<a\b[^>]*\bhref="([^"]*)"/gi)];
  expect(hrefMatches.length).toBeGreaterThan(0);
  for (const [, href] of hrefMatches) {
    expect(href).toMatch(/^(https?:\/\/|mailto:)/i);
  }

  for (const expected of options.mustContain) {
    const found = plainText.includes(expected) || email.html.includes(expected);
    expect(
      found,
      `Expected email "${email.subject}" (to ${email.to}) to contain ${JSON.stringify(expected)}.\nPlain text: ${plainText}`,
    ).toBe(true);
  }

  for (const forbidden of options.mustNotContain ?? []) {
    expect(email.html).not.toContain(forbidden);
    expect(plainText).not.toContain(forbidden);
  }
}

describe("Email rendering end-to-end (all 16 templates)", () => {
  let app: INestApplication;
  let databaseService: DatabaseService;
  let outboxService: NotificationOutboxService;
  let notificationsQueue: Queue;
  let factory: TestDataFactory;

  let authEmailService: AuthEmailService;
  let chauffeurService: ChauffeurService;
  let chauffeurDecisionEmailService: ChauffeurDecisionEmailService;
  let guestBookingAccessService: GuestBookingAccessService;

  let bookingConfirmedHandler: BookingConfirmedHandler;
  let bookingStatusChangedHandler: BookingStatusChangedHandler;
  let chauffeurAssignedHandler: ChauffeurAssignedHandler;
  let bookingReminderHandler: BookingReminderHandler;
  let bookingCancellationHandler: BookingCancellationHandler;
  let bookingExtensionConfirmedHandler: BookingExtensionConfirmedHandler;
  let reviewReceivedHandler: ReviewReceivedHandler;
  let payoutStatusChangedHandler: PayoutStatusChangedHandler;
  let refundStatusChangedHandler: RefundStatusChangedHandler;

  const capturedEmails: CapturedEmail[] = [];

  async function waitForCapturedEmail(
    predicate: (email: CapturedEmail) => boolean,
    description: string,
    timeoutMs = 10_000,
  ): Promise<CapturedEmail> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const match = capturedEmails.find(predicate);
      if (match) {
        return match;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(
      `Timed out waiting for email (${description}). Captured ${capturedEmails.length} email(s): ${capturedEmails
        .map((e) => `${e.to} [${e.subject}]`)
        .join(", ")}`,
    );
  }

  async function dispatchThroughOutbox<TInput>(
    handler: OutboxEventHandler<TInput>,
    input: TInput,
  ): Promise<void> {
    const createdBefore = await databaseService.notificationOutboxEvent.findMany({
      select: { id: true },
    });
    const beforeIds = new Set(createdBefore.map((row) => row.id));

    await databaseService.$transaction(async (tx: Prisma.TransactionClient) => {
      await outboxService.create(handler, input, tx);
    });

    const createdAfter = await databaseService.notificationOutboxEvent.findMany({
      where: { id: { notIn: [...beforeIds] } },
      select: { id: true },
    });
    const newIds = createdAfter.map((row) => row.id);
    expect(newIds.length).toBeGreaterThan(0);

    for (let attempt = 0; attempt < 10; attempt++) {
      await outboxService.processPendingEvents();
      const pendingCount = await databaseService.notificationOutboxEvent.count({
        where: {
          id: { in: newIds },
          status: { not: NotificationOutboxStatus.DISPATCHED },
        },
      });
      if (pendingCount === 0) {
        return;
      }
    }

    const remaining = await databaseService.notificationOutboxEvent.findMany({
      where: {
        id: { in: newIds },
        status: { not: NotificationOutboxStatus.DISPATCHED },
      },
      select: { id: true, status: true, lastError: true },
    });

    throw new Error(`Outbox events did not reach DISPATCHED: ${JSON.stringify(remaining)}`);
  }

  async function fetchBookingWithRelations(bookingId: string) {
    return databaseService.booking.findUniqueOrThrow({
      where: { id: bookingId },
      include: {
        user: true,
        chauffeur: true,
        car: { include: { owner: true } },
        flight: true,
      },
    });
  }

  beforeAll(async () => {
    (globalThis as { React?: typeof React }).React = React;

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(EMAIL_TRANSPORT_TOKEN)
      .useFactory({
        inject: [ConfigService],
        factory: (configService: ConfigService<EnvConfig>): EmailTransport => ({
          sendEmail: async (payload: EmailPayload) => {
            capturedEmails.push({
              ...payload,
              from: getFromAddress(configService),
            });
            return { data: { id: `captured-${capturedEmails.length}` } };
          },
        }),
      })
      .overrideProvider(WhatsAppService)
      .useValue({
        isConfigured: vi.fn().mockReturnValue(true),
        sendMessage: vi.fn().mockResolvedValue({ messageId: "wamid.mock" }),
      })
      .overrideProvider(PushService)
      .useValue({
        isValidPushToken: vi.fn().mockReturnValue(true),
        sendPushNotifications: vi.fn().mockResolvedValue({
          sent: 0,
          failed: 0,
          invalidTokens: [],
          errors: [],
        }),
      })
      .compile();

    app = moduleFixture.createNestApplication({ logger: false });

    databaseService = app.get(DatabaseService);
    outboxService = app.get(NotificationOutboxService);
    notificationsQueue = app.get(getQueueToken(NOTIFICATIONS_QUEUE));
    factory = new TestDataFactory(databaseService, app);

    authEmailService = app.get(AuthEmailService);
    chauffeurService = app.get(ChauffeurService);
    chauffeurDecisionEmailService = app.get(ChauffeurDecisionEmailService);
    guestBookingAccessService = app.get(GuestBookingAccessService);

    bookingConfirmedHandler = app.get(BookingConfirmedHandler);
    bookingStatusChangedHandler = app.get(BookingStatusChangedHandler);
    chauffeurAssignedHandler = app.get(ChauffeurAssignedHandler);
    bookingReminderHandler = app.get(BookingReminderHandler);
    bookingCancellationHandler = app.get(BookingCancellationHandler);
    bookingExtensionConfirmedHandler = app.get(BookingExtensionConfirmedHandler);
    reviewReceivedHandler = app.get(ReviewReceivedHandler);
    payoutStatusChangedHandler = app.get(PayoutStatusChangedHandler);
    refundStatusChangedHandler = app.get(RefundStatusChangedHandler);

    await app.init();
  });

  beforeEach(() => {
    capturedEmails.length = 0;
  });

  afterAll(async () => {
    await app.close();
    await notificationsQueue.obliterate({ force: true }).catch(() => {});
  });

  it("renders AuthOTPEmail via AuthEmailService", async () => {
    const recipient = uniqueEmail("otp");
    await authEmailService.sendOTPEmail(recipient, "482913");

    const email = await waitForCapturedEmail((e) => e.to === recipient, "AuthOTPEmail");
    assertValidDeliveredEmail(email, {
      expectedTo: recipient,
      mustContain: ["Your Verification Code", "482913", "expire in 10 minutes"],
    });
  });

  it("renders BookingConfirmationEmail and FleetOwnerNewBookingEmail in Africa/Lagos time", async () => {
    const customer = await factory.createUser({
      email: uniqueEmail("confirm-customer"),
      name: "ADAORA Okonkwo",
    });
    const owner = await factory.createFleetOwner({
      email: uniqueEmail("confirm-owner"),
      name: "Victoria Fleet",
    });
    const car = await factory.createCar(owner.id, {
      make: "Toyota",
      model: "Land Cruiser Prado",
      year: 2024,
    });
    const booking = await factory.createBooking(customer.id, car.id, {
      status: "CONFIRMED",
      paymentStatus: "PAID",
      totalAmount: 245000,
      pickupLocation: "Eko Hotel, Victoria Island",
      returnLocation: "Ikoyi Club 1938",
      startDate: new Date("2026-10-15T08:00:00.000Z"), // 9:00 AM WAT
      endDate: new Date("2026-10-15T20:00:00.000Z"), // 9:00 PM WAT
    });

    const bookingWithRelations = await fetchBookingWithRelations(booking.id);
    await dispatchThroughOutbox(bookingConfirmedHandler, { booking: bookingWithRelations });

    const customerEmail = await waitForCapturedEmail(
      (e) => e.to === customer.email,
      "BookingConfirmationEmail",
    );
    assertValidDeliveredEmail(customerEmail, {
      expectedTo: customer.email,
      mustContain: [
        "See you soon, Adaora.",
        "Toyota Land Cruiser Prado (2024)",
        "October 15th, 2026 at 9:00 AM",
        "October 15th, 2026 at 9:00 PM",
        "Eko Hotel, Victoria Island",
        "Ikoyi Club 1938",
        "₦245,000.00",
        `Ref ${booking.bookingReference}`,
        `/bookings/${booking.id}`,
        "Need to make a change? Email support@tripdly.com or manage your booking online.",
        'href="mailto:support@tripdly.com"',
      ],
      mustNotContain: ["Reply to this email"],
    });

    const ownerEmail = await waitForCapturedEmail(
      (e) => e.to === owner.email,
      "FleetOwnerNewBookingEmail",
    );
    assertValidDeliveredEmail(ownerEmail, {
      expectedTo: owner.email,
      mustContain: [
        "Assign a chauffeur, Victoria.",
        "Customer: ADAORA Okonkwo",
        "Toyota Land Cruiser Prado (2024)",
        "₦245,000.00",
        `Ref ${booking.bookingReference}`,
        `/fleet-owner/bookings/${booking.id}`,
      ],
    });
  });

  it("renders BookingStatusUpdateEmail for client (with review CTA) and chauffeur (without price or customer links)", async () => {
    const customer = await factory.createUser({
      email: uniqueEmail("status-customer"),
      name: "Tunde Bakare",
    });
    const owner = await factory.createFleetOwner({
      email: uniqueEmail("status-owner"),
      name: "Lekki Executive Fleet",
    });
    const chauffeur = await factory.createChauffeur({
      email: uniqueEmail("status-chauffeur"),
      name: "OYEWOLE Adeyemi",
    });
    const car = await factory.createCar(owner.id, {
      make: "Mercedes-Benz",
      model: "E-Class",
      year: 2023,
    });
    const booking = await factory.createBooking(customer.id, car.id, {
      status: "COMPLETED",
      paymentStatus: "PAID",
      chauffeurId: chauffeur.id,
      totalAmount: 185000,
      startDate: new Date("2026-10-16T09:00:00.000Z"), // 10:00 AM WAT
      endDate: new Date("2026-10-16T19:00:00.000Z"), // 8:00 PM WAT
    });

    const bookingWithRelations = await fetchBookingWithRelations(booking.id);
    await dispatchThroughOutbox(bookingStatusChangedHandler, {
      booking: bookingWithRelations,
      oldStatus: "ACTIVE",
      newStatus: "COMPLETED",
      showReviewRequest: true,
    });
    await dispatchThroughOutbox(chauffeurAssignedHandler, {
      booking: bookingWithRelations,
      chauffeurId: chauffeur.id,
    });

    const clientStatusEmail = await waitForCapturedEmail(
      (e) => e.to === customer.email && e.subject === "Your booking has ended",
      "BookingStatusUpdateEmail (client)",
    );
    assertValidDeliveredEmail(clientStatusEmail, {
      expectedTo: customer.email,
      mustContain: [
        "Hi Tunde, your trip is completed.",
        "Mercedes-Benz E-Class (2023)",
        "₦185,000.00",
        `Ref ${booking.bookingReference}`,
        `/bookings/${booking.id}`,
        `/bookings/${booking.id}#review`,
        "Leave your review",
      ],
    });

    const chauffeurAssignedEmail = await waitForCapturedEmail(
      (e) => e.to === chauffeur.email && e.subject === "You have been assigned a booking",
      "BookingStatusUpdateEmail (chauffeur)",
    );
    assertValidDeliveredEmail(chauffeurAssignedEmail, {
      expectedTo: chauffeur.email,
      mustContain: [
        `Hi Oyewole, booking ${booking.bookingReference} is assigned.`,
        "Mercedes-Benz E-Class (2023)",
        `Ref ${booking.bookingReference}`,
      ],
      mustNotContain: [
        "₦185,000.00",
        "View booking",
        "Leave your review",
        `/bookings/${booking.id}`,
        customer.email,
      ],
    });
  });

  it("renders BookingReminderEmail (start & end for client & chauffeur) without Total dash or customer email PII leak", async () => {
    const privateCustomerEmail = uniqueEmail("ijeehenry-private");
    const customer = await factory.createUser({
      email: privateCustomerEmail,
    });
    // Explicitly null out name/username in Postgres (TestDataFactory defaults nullish name to "Test User").
    await databaseService.user.update({
      where: { id: customer.id },
      data: { name: null, username: null },
    });
    const owner = await factory.createFleetOwner({
      email: uniqueEmail("reminder-owner"),
      name: "Allen Fleet",
    });
    const chauffeur = await factory.createChauffeur({
      email: uniqueEmail("reminder-chauffeur"),
      name: "OYEWOLE Chauffeur",
    });
    const car = await factory.createCar(owner.id, {
      make: "Toyota",
      model: "Highlander",
      year: 2021,
    });
    const startUtc = new Date("2026-10-15T08:00:00.000Z"); // 9:00 AM WAT
    const endUtc = new Date("2026-10-15T20:00:00.000Z"); // 9:00 PM WAT
    const booking = await factory.createBooking(customer.id, car.id, {
      status: "CONFIRMED",
      paymentStatus: "PAID",
      chauffeurId: chauffeur.id,
      pickupLocation: "4 Alh. Muili Street, Allen, Ikeja",
      returnLocation: "4 Alh. Muili Street, Allen, Ikeja",
      startDate: startUtc,
      endDate: endUtc,
    });
    const leg = await factory.createBookingLeg(booking.id, {
      legDate: startUtc,
      legStartTime: startUtc,
      legEndTime: endUtc,
    });

    const legWithRelations = await databaseService.bookingLeg.findUniqueOrThrow({
      where: { id: leg.id },
      include: {
        booking: {
          include: {
            user: true,
            chauffeur: true,
            car: { include: { owner: true } },
          },
        },
      },
    });

    await dispatchThroughOutbox(bookingReminderHandler, {
      bookingLeg: legWithRelations,
      type: NotificationType.BOOKING_REMINDER_START,
    });
    await dispatchThroughOutbox(bookingReminderHandler, {
      bookingLeg: legWithRelations,
      type: NotificationType.BOOKING_REMINDER_END,
    });

    const chauffeurStart = await waitForCapturedEmail(
      (e) => e.to === chauffeur.email && e.subject.includes("starting in approximately 1 hour"),
      "BookingReminderEmail (chauffeur start)",
    );
    assertValidDeliveredEmail(chauffeurStart, {
      expectedTo: chauffeur.email,
      mustContain: [
        "Hi Oyewole, your booking starts in about an hour.",
        "Toyota Highlander (2021)",
        "October 15th, 2026 at 9:00 AM",
        "October 15th, 2026 at 9:00 PM",
        "4 Alh. Muili Street, Allen, Ikeja",
        "Pickup with your client at the scheduled location.",
        `Ref ${booking.bookingReference}`,
      ],
      mustNotContain: [privateCustomerEmail, "Total", "—", "Extend booking"],
    });

    const chauffeurEnd = await waitForCapturedEmail(
      (e) => e.to === chauffeur.email && e.subject.includes("ends in approximately 1 hour"),
      "BookingReminderEmail (chauffeur end)",
    );
    assertValidDeliveredEmail(chauffeurEnd, {
      expectedTo: chauffeur.email,
      mustContain: [
        "Hi Oyewole, your booking ends in about an hour.",
        "Coordinate return timing with your client.",
        `Ref ${booking.bookingReference}`,
      ],
      mustNotContain: [privateCustomerEmail, "Total", "—", "Extend booking"],
    });

    const clientStart = await waitForCapturedEmail(
      (e) => e.to === customer.email && e.subject.includes("starts in approximately 1 hour"),
      "BookingReminderEmail (client start)",
    );
    assertValidDeliveredEmail(clientStart, {
      expectedTo: customer.email,
      mustContain: [
        "Hi Customer, your booking starts in about an hour.",
        "Your chauffeur (OYEWOLE Chauffeur) will meet you at pickup.",
        `Ref ${booking.bookingReference}`,
      ],
      mustNotContain: ["Total", "—"],
    });

    const clientEnd = await waitForCapturedEmail(
      (e) => e.to === customer.email && e.subject.includes("ends in approximately 1 hour"),
      "BookingReminderEmail (client end)",
    );
    assertValidDeliveredEmail(clientEnd, {
      expectedTo: customer.email,
      mustContain: [
        "Hi Customer, your booking ends in about an hour.",
        "Extend booking",
        `/bookings/${booking.id}/extend`,
        `Ref ${booking.bookingReference}`,
      ],
      mustNotContain: ["Total", "—"],
    });
  });

  it("renders UserBookingCancellationEmail and FleetOwnerBookingCancellationEmail (with and without reason)", async () => {
    const customer = await factory.createUser({
      email: uniqueEmail("cancel-customer"),
      name: "Chidi Eze",
    });
    const owner = await factory.createFleetOwner({
      email: uniqueEmail("cancel-owner"),
      name: "Ikoyi Motors",
    });
    const car = await factory.createCar(owner.id, {
      make: "Lexus",
      model: "GX 460",
      year: 2023,
    });
    const bookingWithReason = await factory.createBooking(customer.id, car.id, {
      status: "CANCELLED",
      paymentStatus: "PAID",
      totalAmount: 310000,
    });
    await databaseService.booking.update({
      where: { id: bookingWithReason.id },
      data: { cancellationReason: "Flight rescheduled", cancelledAt: new Date() },
    });

    const withReasonRelations = await fetchBookingWithRelations(bookingWithReason.id);
    await dispatchThroughOutbox(bookingCancellationHandler, { booking: withReasonRelations });

    const customerCancelWithReason = await waitForCapturedEmail(
      (e) => e.to === customer.email && e.html.includes(bookingWithReason.bookingReference),
      "UserBookingCancellationEmail (with reason)",
    );
    assertValidDeliveredEmail(customerCancelWithReason, {
      expectedTo: customer.email,
      mustContain: [
        "We've cancelled your trip, Chidi.",
        "Lexus GX 460 (2023)",
        "₦310,000.00",
        "Cancellation reason",
        "Flight rescheduled",
        `Ref ${bookingWithReason.bookingReference}`,
      ],
    });

    const ownerCancelWithReason = await waitForCapturedEmail(
      (e) => e.to === owner.email && e.html.includes(bookingWithReason.bookingReference),
      "FleetOwnerBookingCancellationEmail (with reason)",
    );
    assertValidDeliveredEmail(ownerCancelWithReason, {
      expectedTo: owner.email,
      mustContain: [
        "Booking cancelled, Ikoyi.",
        "cancelled by Chidi Eze",
        "Booking amount",
        "₦310,000.00",
        "Flight rescheduled",
        `Ref ${bookingWithReason.bookingReference}`,
      ],
    });

    // Also verify null cancellationReason cleanly omits the redundant reason card.
    const bookingNoReason = await factory.createBooking(customer.id, car.id, {
      status: "CANCELLED",
      paymentStatus: "PAID",
      totalAmount: 120000,
    });
    await databaseService.booking.update({
      where: { id: bookingNoReason.id },
      data: { cancellationReason: null, cancelledAt: new Date() },
    });
    const noReasonRelations = await fetchBookingWithRelations(bookingNoReason.id);
    await dispatchThroughOutbox(bookingCancellationHandler, { booking: noReasonRelations });

    const customerCancelNoReason = await waitForCapturedEmail(
      (e) => e.to === customer.email && e.html.includes(bookingNoReason.bookingReference),
      "UserBookingCancellationEmail (no reason)",
    );
    assertValidDeliveredEmail(customerCancelNoReason, {
      expectedTo: customer.email,
      mustContain: [`Ref ${bookingNoReason.bookingReference}`, "₦120,000.00"],
      mustNotContain: ["Cancellation reason", "No reason provided"],
    });
  });

  it("renders BookingExtensionConfirmationEmail in Africa/Lagos time", async () => {
    const customer = await factory.createUser({
      email: uniqueEmail("ext-customer"),
      name: "Folake Adeola",
    });
    const owner = await factory.createFleetOwner();
    const car = await factory.createCar(owner.id, {
      make: "Toyota",
      model: "Camry",
      year: 2024,
    });
    const booking = await factory.createBooking(customer.id, car.id, {
      status: "ACTIVE",
      paymentStatus: "PAID",
    });
    const legDate = new Date("2026-10-15T08:00:00.000Z");
    const leg = await factory.createBookingLeg(booking.id, {
      legDate,
      legStartTime: legDate,
      legEndTime: new Date("2026-10-15T20:00:00.000Z"),
    });
    const extension = await factory.createExtension(leg.id, {
      status: "ACTIVE",
      paymentStatus: "PAID",
      extendedDurationHours: 2,
      extensionStartTime: new Date("2026-10-15T20:00:00.000Z"), // 9:00 PM WAT
      extensionEndTime: new Date("2026-10-15T22:00:00.000Z"), // 11:00 PM WAT
    });

    const extensionWithRelations = await databaseService.extension.findUniqueOrThrow({
      where: { id: extension.id },
      include: {
        bookingLeg: {
          include: {
            booking: {
              include: {
                user: true,
                chauffeur: true,
                car: { include: { owner: true } },
              },
            },
          },
        },
      },
    });

    await dispatchThroughOutbox(bookingExtensionConfirmedHandler, {
      extension: extensionWithRelations,
    });

    const email = await waitForCapturedEmail(
      (e) => e.to === customer.email,
      "BookingExtensionConfirmationEmail",
    );
    assertValidDeliveredEmail(email, {
      expectedTo: customer.email,
      mustContain: [
        "Your trip was extended, Folake.",
        "Toyota Camry (2024)",
        "2 hours",
        "9:00 PM - 11:00 PM",
        "Thursday, October 15th, 2026",
      ],
    });
  });

  it("renders ChauffeurInvitationEmail via ChauffeurService", async () => {
    const owner = await factory.createFleetOwner({
      email: uniqueEmail("invite-owner"),
      name: "Premier Fleet Lagos",
      isOwnerDriver: false,
    });
    const chauffeurEmail = uniqueEmail("invited-chauffeur");

    await chauffeurService.createInvitation(owner.id, `invite-${Date.now()}`, {
      firstName: "Seyi",
      lastName: "Balogun",
      email: chauffeurEmail,
      phoneNumber: "+2348091234567",
    });

    const email = await waitForCapturedEmail(
      (e) => e.to === chauffeurEmail,
      "ChauffeurInvitationEmail",
    );
    assertValidDeliveredEmail(email, {
      expectedTo: chauffeurEmail,
      mustContain: [
        "You have been invited, Seyi",
        "Premier Fleet Lagos invited you to join their chauffeur team on Tripdly.",
        "Start chauffeur verification",
        "/chauffeur/onboarding?token=",
      ],
    });
  });

  it("renders ChauffeurDecisionEmail for APPROVED and REJECTED decisions", async () => {
    const approvedRecipient = uniqueEmail("decision-approved");
    const rejectedRecipient = uniqueEmail("decision-rejected");

    await chauffeurDecisionEmailService.send("verif-approved-1", {
      email: approvedRecipient,
      decision: "APPROVED",
      recipientName: "Bola Tinubu-Driver",
    });
    await chauffeurDecisionEmailService.send("verif-rejected-1", {
      email: rejectedRecipient,
      decision: "REJECTED",
      recipientName: "Kemi Ade",
    });

    const approvedEmail = await waitForCapturedEmail(
      (e) => e.to === approvedRecipient,
      "ChauffeurDecisionEmail (APPROVED)",
    );
    assertValidDeliveredEmail(approvedEmail, {
      expectedTo: approvedRecipient,
      mustContain: ["You are approved, Bola", "chauffeur verification is complete"],
    });

    const rejectedEmail = await waitForCapturedEmail(
      (e) => e.to === rejectedRecipient,
      "ChauffeurDecisionEmail (REJECTED)",
    );
    assertValidDeliveredEmail(rejectedEmail, {
      expectedTo: rejectedRecipient,
      mustContain: ["We could not approve your application, Kemi", "Contact Tripdly support"],
    });
  });

  it("renders ReviewReceivedEmailForOwner and ReviewReceivedEmailForChauffeur", async () => {
    const customer = await factory.createUser({
      email: uniqueEmail("rev-customer"),
      name: "Zainab Musa",
    });
    const owner = await factory.createFleetOwner({
      email: uniqueEmail("rev-owner"),
      name: "Mainland Luxury",
    });
    const chauffeur = await factory.createChauffeur({
      email: uniqueEmail("rev-chauffeur"),
      name: "Emeka Okafor",
    });
    const car = await factory.createCar(owner.id, {
      make: "Range Rover",
      model: "Velar",
      year: 2024,
    });
    const booking = await factory.createBooking(customer.id, car.id, {
      status: "COMPLETED",
      chauffeurId: chauffeur.id,
    });

    await dispatchThroughOutbox(reviewReceivedHandler, {
      reviewId: `rev-${Date.now()}`,
      bookingId: booking.id,
      owner: { userId: owner.id, email: owner.email, name: owner.name ?? "Fleet Owner" },
      chauffeur: {
        userId: chauffeur.id,
        email: chauffeur.email,
        name: chauffeur.name ?? "Chauffeur",
      },
      review: {
        customerName: "Zainab Musa",
        bookingReference: booking.bookingReference,
        carName: "Range Rover Velar (2024)",
        overallRating: 4.5,
        carRating: 5,
        chauffeurRating: 4,
        serviceRating: 4.5,
        comment: "Spotless car and punctual pickup at MMIA.",
        reviewDate: new Date("2026-10-15T10:30:00.000Z"), // 11:30 AM WAT
      },
    });

    const ownerReviewEmail = await waitForCapturedEmail(
      (e) => e.to === owner.email,
      "ReviewReceivedEmailForOwner",
    );
    assertValidDeliveredEmail(ownerReviewEmail, {
      expectedTo: owner.email,
      mustContain: [
        "Great news, Mainland",
        "Zainab Musa",
        "4.5-star review",
        "Range Rover Velar (2024)",
        "Spotless car and punctual pickup at MMIA.",
        `Ref ${booking.bookingReference}`,
        "October 15th, 2026 at 11:30 AM",
      ],
    });

    const chauffeurReviewEmail = await waitForCapturedEmail(
      (e) => e.to === chauffeur.email,
      "ReviewReceivedEmailForChauffeur",
    );
    assertValidDeliveredEmail(chauffeurReviewEmail, {
      expectedTo: chauffeur.email,
      mustContain: [
        "Great news, Emeka",
        "Zainab Musa",
        "4.0-star review",
        "Spotless car and punctual pickup at MMIA.",
        `Ref ${booking.bookingReference}`,
        "October 15th, 2026 at 11:30 AM",
      ],
    });
  });

  it("renders FlightOperationalUpdateEmail for airport pickup chauffeur briefing", async () => {
    const customer = await factory.createUser({
      email: uniqueEmail("flight-customer"),
      name: "Damilola Ogunleye",
    });
    const owner = await factory.createFleetOwner({
      email: uniqueEmail("flight-owner"),
      name: "Airport Exec Fleet",
    });
    const chauffeur = await factory.createChauffeur({
      email: uniqueEmail("flight-chauffeur"),
      name: "Ibrahim Garba",
    });
    const car = await factory.createCar(owner.id, {
      make: "Mercedes-Benz",
      model: "V-Class",
      year: 2024,
    });
    const arrivalUtc = new Date("2026-10-18T14:00:00.000Z"); // 3:00 PM WAT
    const flight = await databaseService.flight.create({
      data: {
        flightNumber: "BA75",
        flightDate: new Date("2026-10-18T00:00:00.000Z"),
        originCode: "EGLL",
        originCodeIATA: "LHR",
        destinationCode: "DNMM",
        destinationCodeIATA: "LOS",
        scheduledArrival: arrivalUtc,
        estimatedArrival: arrivalUtc,
        status: FlightStatus.EN_ROUTE,
        delayMinutes: 25,
        arrivalTerminal: "2",
        arrivalGate: "D4",
      },
    });
    const booking = await factory.createBooking(customer.id, car.id, {
      type: BookingType.AIRPORT_PICKUP,
      status: "CONFIRMED",
      paymentStatus: "PAID",
      chauffeurId: chauffeur.id,
    });
    await databaseService.booking.update({
      where: { id: booking.id },
      data: { flightId: flight.id, flightNumber: "BA75" },
    });

    const bookingWithRelations = await fetchBookingWithRelations(booking.id);
    await dispatchThroughOutbox(chauffeurAssignedHandler, {
      booking: bookingWithRelations,
      chauffeurId: chauffeur.id,
    });

    const flightEmail = await waitForCapturedEmail(
      (e) => e.to === chauffeur.email && e.subject === "Airport pickup flight briefing",
      "FlightOperationalUpdateEmail",
    );
    assertValidDeliveredEmail(flightEmail, {
      expectedTo: chauffeur.email,
      mustContain: [
        "Airport pickup flight briefing",
        "Hi Ibrahim,",
        "BA75",
        booking.bookingReference,
        "LOS, Terminal 2, Gate D4",
        "18 Oct 2026, 3:00 PM",
        "18 Oct 2026, 3:40 PM",
        "delayed by 25 minutes",
      ],
    });
  });

  it("renders PayoutStatusEmail for PAID_OUT (fleet owner) and FAILED (operations)", async () => {
    const ownerEmail = uniqueEmail("payout-owner");
    const opsEmail = process.env.OPERATIONS_EMAIL ?? "support@tripdly.com";

    await dispatchThroughOutbox(payoutStatusChangedHandler, {
      payoutTransactionId: "payout-tx-paid-1",
      bookingId: randomUUID(),
      bookingReference: "BK-PAY001",
      status: "PAID_OUT",
      amount: 195000,
      fleetOwner: {
        userId: randomUUID(),
        name: "Babatunde Adesina",
        email: ownerEmail,
        phoneNumber: null,
      },
    });
    await dispatchThroughOutbox(payoutStatusChangedHandler, {
      payoutTransactionId: "payout-tx-fail-1",
      bookingId: randomUUID(),
      bookingReference: "BK-PAY002",
      status: "FAILED",
      amount: 88000,
      failureReason: "Invalid destination account number",
      fleetOwner: {
        userId: randomUUID(),
        name: "Babatunde Adesina",
        email: ownerEmail,
        phoneNumber: null,
      },
    });

    const paidEmail = await waitForCapturedEmail(
      (e) => e.to === ownerEmail,
      "PayoutStatusEmail (PAID_OUT)",
    );
    assertValidDeliveredEmail(paidEmail, {
      expectedTo: ownerEmail,
      mustContain: [
        "Your payout has been sent.",
        "Hi Babatunde,",
        "₦195,000.00",
        "BK-PAY001",
        "payout-tx-paid-1",
      ],
      mustNotContain: ["Reason:"],
    });

    const failedEmail = await waitForCapturedEmail(
      (e) => e.to === opsEmail && e.html.includes("BK-PAY002"),
      "PayoutStatusEmail (FAILED)",
    );
    assertValidDeliveredEmail(failedEmail, {
      expectedTo: opsEmail,
      mustContain: [
        "A payout needs attention.",
        "₦88,000.00",
        "BK-PAY002",
        "payout-tx-fail-1",
        "Invalid destination account number",
      ],
    });
  });

  it("renders RefundStatusEmail across REFUNDED, PARTIALLY_REFUNDED, REFUND_REVIEW_REQUIRED, and REFUND_FAILED", async () => {
    const clientEmail = uniqueEmail("refund-client");
    const opsEmail = process.env.OPERATIONS_EMAIL ?? "support@tripdly.com";

    await dispatchThroughOutbox(refundStatusChangedHandler, {
      refundId: "ref-full-1",
      paymentId: "pay-full-1",
      bookingId: randomUUID(),
      bookingReference: "BK-REF001",
      status: "REFUNDED",
      amount: 150000,
      customer: {
        userId: randomUUID(),
        name: "Yemi Alade",
        email: clientEmail,
        phoneNumber: null,
      },
    });
    await dispatchThroughOutbox(refundStatusChangedHandler, {
      refundId: "ref-part-1",
      paymentId: "pay-part-1",
      bookingId: randomUUID(),
      bookingReference: "BK-REF002",
      status: "PARTIALLY_REFUNDED",
      amount: 75000,
      customer: {
        userId: randomUUID(),
        name: "Yemi Alade",
        email: clientEmail,
        phoneNumber: null,
      },
    });
    await dispatchThroughOutbox(refundStatusChangedHandler, {
      refundId: "ref-review-1",
      paymentId: "pay-review-1",
      bookingId: randomUUID(),
      bookingReference: "BK-REF003",
      status: "REFUND_REVIEW_REQUIRED",
      amount: 90000,
      failureReason: "Provider timeout during reconciliation",
      customer: {
        userId: randomUUID(),
        name: "Yemi Alade",
        email: clientEmail,
        phoneNumber: null,
      },
    });
    await dispatchThroughOutbox(refundStatusChangedHandler, {
      refundId: "ref-fail-1",
      paymentId: "pay-fail-1",
      bookingId: randomUUID(),
      bookingReference: "BK-REF004",
      status: "REFUND_FAILED",
      amount: 60000,
      failureReason: "Insufficient settlement balance",
      customer: {
        userId: randomUUID(),
        name: "Yemi Alade",
        email: clientEmail,
        phoneNumber: null,
      },
    });

    const fullRefund = await waitForCapturedEmail(
      (e) => e.to === clientEmail && e.html.includes("BK-REF001"),
      "RefundStatusEmail (REFUNDED)",
    );
    assertValidDeliveredEmail(fullRefund, {
      expectedTo: clientEmail,
      mustContain: [
        "Your refund is complete.",
        "Hi Yemi,",
        "₦150,000.00",
        "pay-full-1",
        "ref-full-1",
      ],
      mustNotContain: ["Reason:"],
    });

    const partialRefund = await waitForCapturedEmail(
      (e) => e.to === clientEmail && e.html.includes("BK-REF002"),
      "RefundStatusEmail (PARTIALLY_REFUNDED)",
    );
    assertValidDeliveredEmail(partialRefund, {
      expectedTo: clientEmail,
      mustContain: ["Your partial refund is complete.", "₦75,000.00", "ref-part-1"],
      mustNotContain: ["Reason:"],
    });

    const reviewRefund = await waitForCapturedEmail(
      (e) => e.to === opsEmail && e.html.includes("BK-REF003"),
      "RefundStatusEmail (REFUND_REVIEW_REQUIRED)",
    );
    assertValidDeliveredEmail(reviewRefund, {
      expectedTo: opsEmail,
      mustContain: [
        "A refund needs attention.",
        "could not be reconciled automatically",
        "Provider timeout during reconciliation",
        "BK-REF003",
      ],
    });

    const failedRefund = await waitForCapturedEmail(
      (e) => e.to === opsEmail && e.html.includes("BK-REF004"),
      "RefundStatusEmail (REFUND_FAILED)",
    );
    assertValidDeliveredEmail(failedRefund, {
      expectedTo: opsEmail,
      mustContain: ["A refund needs attention.", "Insufficient settlement balance", "BK-REF004"],
    });
  });

  it("renders GuestBookingAccessEmail via GuestBookingAccessService", async () => {
    const owner = await factory.createFleetOwner();
    const car = await factory.createCar(owner.id);
    const guestEmail = uniqueEmail("guest-access");
    const guestBooking = await databaseService.booking.create({
      data: {
        carId: car.id,
        startDate: new Date("2026-11-01T09:00:00.000Z"),
        endDate: new Date("2026-11-01T18:00:00.000Z"),
        totalAmount: 95000,
        pickupLocation: "Lekki Phase 1",
        returnLocation: "Victoria Island",
        status: "CONFIRMED",
        paymentStatus: "PAID",
        bookingReference: `BK-GUEST${Date.now().toString().slice(-4)}`,
        guestUser: {
          name: "Ngozi Okafor",
          email: guestEmail,
          phoneNumber: "+2348011122233",
          preferredNotificationChannel: "EMAIL_AND_WHATSAPP",
        },
      },
      select: { id: true, bookingReference: true },
    });

    await guestBookingAccessService.requestAccess({
      bookingReference: guestBooking.bookingReference,
      email: guestEmail,
    });

    const email = await waitForCapturedEmail((e) => e.to === guestEmail, "GuestBookingAccessEmail");
    assertValidDeliveredEmail(email, {
      expectedTo: guestEmail,
      mustContain: [
        "View your booking",
        "Hi Ngozi,",
        guestBooking.bookingReference,
        "/bookings/guest?token=",
        "expires in 15 minutes",
      ],
    });
  });

  it("extracts Resend error name, statusCode, and message from real Resend SDK error responses", async () => {
    const transport = await app.get(ModuleRef).create(ResendEmailTransport);
    const originalFetch = globalThis.fetch;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith("https://api.resend.com/emails")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              statusCode: 422,
              name: "validation_error",
              message: "The from field is invalid",
            }),
            {
              status: 422,
              headers: { "content-type": "application/json" },
            },
          ),
        );
      }
      return originalFetch(input, init);
    });

    try {
      let thrown: unknown;
      try {
        await transport.sendEmail({
          to: "customer@example.com",
          subject: "Booking confirmed",
          html: "<p>Confirmed</p>",
        });
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toBeInstanceOf(EmailProviderResponseException);
      expect((thrown as EmailProviderResponseException).getDetails()).toMatchObject({
        providerErrorCode: "validation_error",
        statusCode: 422,
        errorMessage: "The from field is invalid",
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
