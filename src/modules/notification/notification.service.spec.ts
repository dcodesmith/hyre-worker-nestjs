import { getQueueToken } from "@nestjs/bullmq";
import { ConfigService } from "@nestjs/config";
import { Test, TestingModule } from "@nestjs/testing";
import { BookingReferralStatus, BookingStatus } from "@prisma/client";
import { Queue } from "bullmq";
import Decimal from "decimal.js";
import { normaliseBookingLegDetails } from "src/shared/helper";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockPinoLoggerToken } from "@/testing/nest-pino-logger.mock";
import { NOTIFICATIONS_QUEUE } from "../../config/constants";
import {
  createBooking,
  createBookingLeg,
  createCar,
  createChauffeur,
  createExtension,
  createOwner,
  createUser,
} from "../../shared/helper.fixtures";
import type { ExtensionWithNotificationRelations } from "../../types";
import {
  CHAUFFEUR_RECIPIENT_TYPE,
  CLIENT_RECIPIENT_TYPE,
  FLEET_OWNER_RECIPIENT_TYPE,
  OPERATIONS_RECIPIENT_TYPE,
} from "./notification.const";
import {
  NotificationAudience,
  NotificationChannel,
  NotificationJobData,
  NotificationType,
} from "./notification.interface";
import { NotificationService } from "./notification.service";
import { RecipientChannelResolverService } from "./recipient-channel-resolver.service";
import {
  BOOKING_CONFIRMED_TEMPLATE_KIND,
  BOOKING_EXTENSION_CONFIRMED_TEMPLATE_KIND,
  BOOKING_REMINDER_TEMPLATE_KIND,
  BOOKING_STATUS_TEMPLATE_KIND,
  FLEET_OWNER_NEW_BOOKING_TEMPLATE_KIND,
  FLIGHT_UPDATE_TEMPLATE_KIND,
  PAYOUT_STATUS_TEMPLATE_KIND,
  REFUND_STATUS_TEMPLATE_KIND,
  REVIEW_RECEIVED_TEMPLATE_KIND,
} from "./template-data.interface";
import { WhatsAppService } from "./whatsapp.service";

describe("NotificationService", () => {
  let service: NotificationService;
  let mockQueue: Partial<Queue<NotificationJobData>>;

  beforeEach(async () => {
    vi.clearAllMocks();

    mockQueue = {
      add: vi.fn().mockResolvedValue({ id: "job-123" }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        NotificationService,
        {
          provide: getQueueToken(NOTIFICATIONS_QUEUE),
          useValue: mockQueue,
        },
        {
          provide: RecipientChannelResolverService,
          useClass: RecipientChannelResolverService,
        },
        {
          provide: WhatsAppService,
          useValue: {
            isConfigured: vi.fn().mockReturnValue(true),
          },
        },
        {
          provide: ConfigService,
          useValue: {
            get: vi.fn((key: string) =>
              key === "OPERATIONS_EMAIL" ? "operations@tripdly.com" : undefined,
            ),
          },
        },
      ],
    })
      .useMocker(mockPinoLoggerToken)
      .compile();

    service = module.get<NotificationService>(NotificationService);
  });
  describe("buildPayoutStatusChangedJobData", () => {
    const fleetOwner = {
      userId: "owner-123",
      name: "Fleet Owner",
      email: "owner@example.com",
      phoneNumber: "+2348012345678",
    };

    it("targets the fleet owner over configured email and WhatsApp on success", () => {
      expect(
        service.buildPayoutStatusChangedJobData({
          payoutTransactionId: "payout-123",
          bookingId: "booking-123",
          bookingReference: "BR-123",
          status: "PAID_OUT",
          amount: 15000,
          fleetOwner,
        }),
      ).toMatchObject({
        type: NotificationType.PAYOUT_STATUS_CHANGED,
        audience: NotificationAudience.FLEET_OWNER,
        channels: [NotificationChannel.EMAIL, NotificationChannel.WHATSAPP],
        recipients: {
          [FLEET_OWNER_RECIPIENT_TYPE]: {
            userId: "owner-123",
            email: "owner@example.com",
            phoneNumber: "+2348012345678",
          },
        },
        templateData: {
          templateKind: PAYOUT_STATUS_TEMPLATE_KIND,
          status: "PAID_OUT",
          amount: "₦15,000.00",
        },
      });
    });

    it("targets only operations email on failure", () => {
      expect(
        service.buildPayoutStatusChangedJobData({
          payoutTransactionId: "payout-123",
          bookingId: "booking-123",
          bookingReference: "BR-123",
          status: "FAILED",
          amount: 15000,
          failureReason: "Account blocked",
          fleetOwner,
        }),
      ).toMatchObject({
        type: NotificationType.PAYOUT_STATUS_CHANGED,
        audience: NotificationAudience.OPERATIONS,
        channels: [NotificationChannel.EMAIL],
        recipients: {
          [OPERATIONS_RECIPIENT_TYPE]: {
            email: "operations@tripdly.com",
          },
        },
        templateData: {
          templateKind: PAYOUT_STATUS_TEMPLATE_KIND,
          status: "FAILED",
          failureReason: "Account blocked",
        },
      });
    });
  });

  describe("buildRefundStatusChangedJobData", () => {
    const customer = {
      userId: "customer-123",
      name: "Customer",
      email: "customer@example.com",
      phoneNumber: "+2348012345678",
    };

    it("targets the customer over configured email, WhatsApp, and push on success", () => {
      expect(
        service.buildRefundStatusChangedJobData({
          refundId: "refund-123",
          paymentId: "payment-123",
          bookingId: "booking-123",
          bookingReference: "BR-123",
          status: "REFUNDED",
          amount: 15000,
          customer,
        }),
      ).toMatchObject({
        type: NotificationType.REFUND_STATUS_CHANGED,
        audience: NotificationAudience.CUSTOMER,
        channels: [
          NotificationChannel.EMAIL,
          NotificationChannel.WHATSAPP,
          NotificationChannel.PUSH,
        ],
        recipients: {
          [CLIENT_RECIPIENT_TYPE]: {
            userId: "customer-123",
            email: "customer@example.com",
            phoneNumber: "+2348012345678",
          },
        },
        pushPayload: {
          title: "Refund completed",
          body: "₦15,000.00 has been refunded for booking BR-123.",
        },
        templateData: {
          templateKind: REFUND_STATUS_TEMPLATE_KIND,
          status: "REFUNDED",
          amount: "₦15,000.00",
        },
      });
    });

    it("labels a partial refund accurately", () => {
      expect(
        service.buildRefundStatusChangedJobData({
          refundId: "refund-123",
          paymentId: "payment-123",
          bookingId: "booking-123",
          bookingReference: "BR-123",
          status: "PARTIALLY_REFUNDED",
          amount: 5000,
          customer,
        }),
      ).toMatchObject({
        pushPayload: {
          title: "Partial refund completed",
        },
        templateData: {
          subject: "Partial refund completed for booking BR-123",
        },
      });
    });

    it("targets only operations email on failure", () => {
      expect(
        service.buildRefundStatusChangedJobData({
          refundId: "refund-123",
          paymentId: "payment-123",
          bookingId: "booking-123",
          bookingReference: "BR-123",
          status: "REFUND_FAILED",
          amount: 15000,
          failureReason: "Provider rejected refund",
          customer,
        }),
      ).toMatchObject({
        type: NotificationType.REFUND_STATUS_CHANGED,
        audience: NotificationAudience.OPERATIONS,
        channels: [NotificationChannel.EMAIL],
        recipients: {
          [OPERATIONS_RECIPIENT_TYPE]: {
            email: "operations@tripdly.com",
          },
        },
        templateData: {
          templateKind: REFUND_STATUS_TEMPLATE_KIND,
          status: "REFUND_FAILED",
          failureReason: "Provider rejected refund",
        },
      });
    });

    it("targets only operations email when manual reconciliation is required", () => {
      expect(
        service.buildRefundStatusChangedJobData({
          refundId: "refund-123",
          paymentId: "payment-123",
          bookingId: "booking-123",
          bookingReference: "BR-123",
          status: "REFUND_REVIEW_REQUIRED",
          amount: 15000,
          failureReason: "Refund exceeded provider SLA",
          customer,
        }),
      ).toMatchObject({
        audience: NotificationAudience.OPERATIONS,
        channels: [NotificationChannel.EMAIL],
        recipients: {
          [OPERATIONS_RECIPIENT_TYPE]: {
            email: "operations@tripdly.com",
          },
        },
        templateData: {
          status: "REFUND_REVIEW_REQUIRED",
          subject: "Refund requires manual review for booking BR-123",
          failureReason: "Refund exceeded provider SLA",
        },
      });
    });

    it("returns null when a successful refund has no deliverable customer channel", () => {
      expect(
        service.buildRefundStatusChangedJobData({
          refundId: "refund-123",
          paymentId: "payment-123",
          bookingId: "booking-123",
          bookingReference: "BR-123",
          status: "REFUNDED",
          amount: 15000,
          customer: {},
        }),
      ).toBeNull();
    });
  });

  describe("buildBookingStatusChangeJobData", () => {
    it("returns email + whatsapp + push channels for a registered customer", async () => {
      const booking = createBooking({
        status: BookingStatus.ACTIVE,
        car: createCar({ owner: createOwner() }),
        chauffeur: createChauffeur(),
        user: createUser(),
      });

      const jobData = await service.buildBookingStatusChangeJobData({
        booking,
        oldStatus: BookingStatus.CONFIRMED,
        newStatus: BookingStatus.ACTIVE,
      });

      expect(jobData).toMatchObject({
        type: NotificationType.BOOKING_STATUS_CHANGE,
        audience: NotificationAudience.CUSTOMER,
        channels: [
          NotificationChannel.EMAIL,
          NotificationChannel.WHATSAPP,
          NotificationChannel.PUSH,
        ],
        bookingId: booking.id,
        templateData: expect.objectContaining({
          templateKind: BOOKING_STATUS_TEMPLATE_KIND,
        }),
        recipients: expect.objectContaining({
          [CLIENT_RECIPIENT_TYPE]: expect.objectContaining({
            email: "john@example.com",
            phoneNumber: "1234567890",
          }),
        }),
      });
    });

    it("returns whatsapp-only for a WhatsApp-agent guest", async () => {
      const booking = createBooking({
        status: BookingStatus.ACTIVE,
        car: createCar({ owner: createOwner() }),
        chauffeur: createChauffeur(),
        user: null,
        userId: null,
        guestUser: {
          name: "WhatsApp Guest",
          email: "whatsapp.2348012345678@tripdly.com",
          phoneNumber: "+2348012345678",
          guestContactSource: "WHATSAPP_AGENT",
          preferredNotificationChannel: "WHATSAPP_ONLY",
        },
      });

      const jobData = await service.buildBookingStatusChangeJobData({
        booking,
        oldStatus: BookingStatus.CONFIRMED,
        newStatus: BookingStatus.ACTIVE,
      });

      expect(jobData).toMatchObject({
        channels: [NotificationChannel.WHATSAPP],
        recipients: expect.objectContaining({
          [CLIENT_RECIPIENT_TYPE]: expect.objectContaining({
            email: undefined,
            phoneNumber: "+2348012345678",
          }),
        }),
      });
    });

    it("returns email-only when the guest prefers email", async () => {
      const booking = createBooking({
        status: BookingStatus.ACTIVE,
        car: createCar({ owner: createOwner() }),
        chauffeur: createChauffeur(),
        user: null,
        userId: null,
        guestUser: {
          name: "Email Guest",
          email: "guest@example.com",
          phoneNumber: "+2348012345678",
          guestContactSource: "WEB_GUEST_FORM",
          preferredNotificationChannel: "EMAIL_ONLY",
        },
      });

      const jobData = await service.buildBookingStatusChangeJobData({
        booking,
        oldStatus: BookingStatus.CONFIRMED,
        newStatus: BookingStatus.ACTIVE,
      });

      expect(jobData).toMatchObject({
        channels: [NotificationChannel.EMAIL],
        recipients: expect.objectContaining({
          [CLIENT_RECIPIENT_TYPE]: expect.objectContaining({
            email: "guest@example.com",
            phoneNumber: undefined,
          }),
        }),
      });
    });

    it("returns null when the customer has no deliverable channels", async () => {
      const booking = createBooking({
        status: BookingStatus.ACTIVE,
        car: createCar({ owner: createOwner() }),
        chauffeur: createChauffeur(),
        user: null,
        userId: null,
        guestUser: {
          name: "No Contact Guest",
          email: null,
          phoneNumber: null,
          guestContactSource: "WEB_GUEST_FORM",
          preferredNotificationChannel: "EMAIL_AND_WHATSAPP",
        },
      });

      const jobData = await service.buildBookingStatusChangeJobData({
        booking,
        oldStatus: BookingStatus.CONFIRMED,
        newStatus: BookingStatus.ACTIVE,
      });

      expect(jobData).toBeNull();
    });

    it("stores the customer user ID instead of a push-token snapshot", async () => {
      const booking = createBooking({
        status: BookingStatus.ACTIVE,
        car: createCar({ owner: createOwner() }),
        chauffeur: createChauffeur(),
        user: createUser({ id: "status-user-1" }),
        userId: "status-user-1",
      });
      const jobData = await service.buildBookingStatusChangeJobData({
        booking,
        oldStatus: BookingStatus.CONFIRMED,
        newStatus: BookingStatus.ACTIVE,
      });

      expect(jobData).toMatchObject({
        audience: NotificationAudience.CUSTOMER,
        channels: [
          NotificationChannel.EMAIL,
          NotificationChannel.WHATSAPP,
          NotificationChannel.PUSH,
        ],
        recipients: expect.objectContaining({
          [CLIENT_RECIPIENT_TYPE]: expect.objectContaining({
            userId: "status-user-1",
          }),
        }),
      });
      expect(jobData?.recipients[CLIENT_RECIPIENT_TYPE]).not.toHaveProperty("pushTokens");
    });
  });

  describe("buildBookingUpdatedJobData", () => {
    const booking = createBooking({
      id: "booking-updated-1",
      userId: "customer-1",
      user: createUser({ id: "customer-1" }),
      car: createCar({ owner: createOwner() }),
      updatedAt: new Date("2026-07-28T18:00:00.000Z"),
    });

    it("uses email and WhatsApp without push for the customer's own update", async () => {
      const jobData = await service.buildBookingUpdatedJobData(booking, false);

      expect(jobData).toMatchObject({
        type: NotificationType.BOOKING_UPDATED,
        audience: NotificationAudience.CUSTOMER,
        channels: [NotificationChannel.EMAIL, NotificationChannel.WHATSAPP],
        bookingId: "booking-updated-1",
        recipients: {
          [CLIENT_RECIPIENT_TYPE]: expect.objectContaining({
            phoneNumber: "1234567890",
          }),
        },
        pushPayload: {
          title: "Booking updated",
          data: {
            type: NotificationType.BOOKING_UPDATED,
            target: {
              kind: "booking",
              bookingId: "booking-updated-1",
            },
          },
        },
        templateData: expect.objectContaining({
          templateKind: BOOKING_STATUS_TEMPLATE_KIND,
          subject: "Booking Updated",
          title: "been updated",
          status: "updated",
        }),
      });
    });

    it("adds push for a system or another-user update", async () => {
      const jobData = await service.buildBookingUpdatedJobData(booking, true);

      expect(jobData?.channels).toEqual([
        NotificationChannel.EMAIL,
        NotificationChannel.WHATSAPP,
        NotificationChannel.PUSH,
      ]);
    });
  });

  describe("buildBookingConfirmedJobData", () => {
    it("builds customer push/email/whatsapp and fleet-owner email jobs", async () => {
      const booking = createBooking({
        id: "booking-confirmed-1",
        userId: "customer-1",
        user: createUser({ id: "customer-1" }),
        car: createCar({
          owner: createOwner({
            id: "owner-1",
            email: "owner@example.com",
            phoneNumber: null,
          }),
        }),
      });

      const { customer, owner } = await service.buildBookingConfirmedJobData(booking);

      expect(customer).toMatchObject({
        type: NotificationType.BOOKING_CONFIRMED,
        audience: NotificationAudience.CUSTOMER,
        channels: [
          NotificationChannel.EMAIL,
          NotificationChannel.WHATSAPP,
          NotificationChannel.PUSH,
        ],
        recipients: {
          [CLIENT_RECIPIENT_TYPE]: expect.objectContaining({ userId: "customer-1" }),
        },
        pushPayload: {
          title: "Booking confirmed",
          body: "Your booking for BMW X5 (2023) has been confirmed.",
          data: {
            type: NotificationType.BOOKING_CONFIRMED,
            target: {
              kind: "booking",
              bookingId: "booking-confirmed-1",
            },
          },
        },
        templateData: expect.objectContaining({
          templateKind: BOOKING_CONFIRMED_TEMPLATE_KIND,
        }),
      });
      expect(owner).toMatchObject({
        type: NotificationType.FLEET_OWNER_NEW_BOOKING,
        audience: NotificationAudience.FLEET_OWNER,
        channels: [NotificationChannel.EMAIL],
        recipients: {
          [FLEET_OWNER_RECIPIENT_TYPE]: expect.objectContaining({
            userId: "owner-1",
            email: "owner@example.com",
          }),
        },
        templateData: expect.objectContaining({
          templateKind: FLEET_OWNER_NEW_BOOKING_TEMPLATE_KIND,
        }),
      });
    });

    it("includes an applied referral discount in the existing customer confirmation", async () => {
      const booking = createBooking({
        id: "booking-confirmed-referral",
        referralStatus: BookingReferralStatus.APPLIED,
        referralDiscountAmount: new Decimal(5000),
        userId: "customer-1",
        user: createUser({ id: "customer-1" }),
        car: createCar({ owner: createOwner() }),
      });

      const { customer } = await service.buildBookingConfirmedJobData(booking);

      expect(customer?.pushPayload?.body).toBe(
        "Your booking is confirmed. You saved ₦5,000.00 with your referral discount.",
      );
    });

    it("does not mention a discount before it is applied", async () => {
      const booking = createBooking({
        id: "booking-confirmed-reserved",
        referralStatus: BookingReferralStatus.RESERVED,
        referralDiscountAmount: new Decimal(5000),
        userId: "customer-1",
        user: createUser({ id: "customer-1" }),
        car: createCar({ owner: createOwner() }),
      });

      const { customer } = await service.buildBookingConfirmedJobData(booking);

      expect(customer?.pushPayload?.body).toBe(
        "Your booking for BMW X5 (2023) has been confirmed.",
      );
    });

    it("returns null jobs when a guest and fleet owner have no delivery channels", async () => {
      const booking = createBooking({
        userId: null,
        user: null,
        guestUser: {
          name: "No Contact Guest",
          email: null,
          phoneNumber: null,
          guestContactSource: "WEB_GUEST_FORM",
          preferredNotificationChannel: "EMAIL_AND_WHATSAPP",
        },
        car: createCar({
          owner: createOwner({ email: null, phoneNumber: null }),
        }),
      });

      await expect(service.buildBookingConfirmedJobData(booking)).resolves.toEqual({
        customer: null,
        owner: null,
      });
    });
  });

  describe("buildReferralRewardReleasedJobData", () => {
    it("builds a push-only customer job targeting referrals", () => {
      expect(
        service.buildReferralRewardReleasedJobData({
          rewardId: "reward-1",
          bookingId: "booking-1",
          referrerUserId: "referrer-1",
          amount: 2500,
          releasedAt: new Date("2026-07-29T12:00:00.000Z"),
        }),
      ).toEqual({
        id: "referral-reward-released-reward-1",
        type: NotificationType.REFERRAL_REWARD_RELEASED,
        audience: NotificationAudience.CUSTOMER,
        channels: [NotificationChannel.PUSH],
        bookingId: "booking-1",
        recipients: {
          [CLIENT_RECIPIENT_TYPE]: {
            userId: "referrer-1",
          },
        },
        pushPayload: {
          title: "Referral reward earned",
          body: "₦2,500.00 has been added to your referral balance.",
          data: {
            type: NotificationType.REFERRAL_REWARD_RELEASED,
            target: {
              kind: "referrals",
            },
          },
        },
        templateData: {
          templateKind: "pushOnly",
          subject: "Referral reward earned",
        },
      });
    });
  });

  describe("buildBookingExtensionConfirmedJobData", () => {
    it("builds email, WhatsApp and push delivery for a registered customer", async () => {
      const booking = createBooking({
        id: "booking-1",
        userId: "customer-1",
        user: createUser({ id: "customer-1" }),
        car: createCar({ owner: createOwner() }),
      });
      const extension = {
        ...createExtension({ id: "extension-1" }),
        bookingLeg: { ...createBookingLeg(), booking },
      } as ExtensionWithNotificationRelations;

      const jobData = await service.buildBookingExtensionConfirmedJobData(extension);

      expect(jobData).toMatchObject({
        id: "booking-extension-confirmed-extension-1",
        type: NotificationType.BOOKING_EXTENSION_CONFIRMED,
        audience: NotificationAudience.CUSTOMER,
        channels: [
          NotificationChannel.EMAIL,
          NotificationChannel.WHATSAPP,
          NotificationChannel.PUSH,
        ],
        bookingId: "booking-1",
        recipients: {
          [CLIENT_RECIPIENT_TYPE]: expect.objectContaining({ userId: "customer-1" }),
        },
        pushPayload: {
          title: "Booking extension confirmed",
          body: "Your booking has been extended by 2 hours.",
          data: {
            type: NotificationType.BOOKING_EXTENSION_CONFIRMED,
            target: {
              kind: "booking",
              bookingId: "booking-1",
            },
          },
        },
        templateData: expect.objectContaining({
          templateKind: BOOKING_EXTENSION_CONFIRMED_TEMPLATE_KIND,
          subject: "Booking Extension Confirmed",
        }),
      });
    });

    it("builds WhatsApp-only delivery for a WhatsApp-agent guest", async () => {
      const booking = createBooking({
        id: "booking-2",
        userId: null,
        user: null,
        guestUser: {
          name: "WhatsApp Guest",
          email: "whatsapp.2348012345678@tripdly.com",
          phoneNumber: "+2348012345678",
          guestContactSource: "WHATSAPP_AGENT",
          preferredNotificationChannel: "WHATSAPP_ONLY",
        },
        car: createCar({ owner: createOwner() }),
      });
      const extension = {
        ...createExtension({ id: "extension-2" }),
        bookingLeg: { ...createBookingLeg(), booking },
      } as ExtensionWithNotificationRelations;

      const jobData = await service.buildBookingExtensionConfirmedJobData(extension);

      expect(jobData).toMatchObject({
        channels: [NotificationChannel.WHATSAPP],
        recipients: {
          [CLIENT_RECIPIENT_TYPE]: expect.objectContaining({
            userId: undefined,
            email: undefined,
            phoneNumber: "+2348012345678",
          }),
        },
      });
    });
  });

  describe("buildBookingReminderJobData", () => {
    it("builds one job per recipient (customer + chauffeur)", async () => {
      const booking = createBooking({
        car: createCar({ owner: createOwner() }),
        chauffeur: createChauffeur(),
        user: createUser(),
      });
      const bookingLeg = { ...createBookingLeg(), booking };

      const jobs = await service.buildBookingReminderJobData(
        normaliseBookingLegDetails(bookingLeg),
        NotificationType.BOOKING_REMINDER_START,
        {
          customerUserId: "client-11",
          chauffeurUserId: "chauffeur-22",
        },
      );

      expect(jobs).toHaveLength(2);
      expect(jobs[0]).toMatchObject({
        type: NotificationType.BOOKING_REMINDER_START,
        audience: NotificationAudience.CUSTOMER,
        channels: [
          NotificationChannel.EMAIL,
          NotificationChannel.WHATSAPP,
          NotificationChannel.PUSH,
        ],
        bookingId: booking.id,
        recipients: expect.objectContaining({
          [CLIENT_RECIPIENT_TYPE]: expect.objectContaining({
            userId: "client-11",
            email: "john@example.com",
            phoneNumber: "1234567890",
          }),
        }),
        templateData: expect.objectContaining({
          templateKind: BOOKING_REMINDER_TEMPLATE_KIND,
          recipientType: CLIENT_RECIPIENT_TYPE,
          subject: "Booking Reminder - Your service starts in approximately 1 hour",
        }),
      });
      expect(jobs[1]).toMatchObject({
        type: NotificationType.BOOKING_REMINDER_START,
        audience: NotificationAudience.CHAUFFEUR,
        channels: [NotificationChannel.EMAIL, NotificationChannel.WHATSAPP],
        recipients: expect.objectContaining({
          [CHAUFFEUR_RECIPIENT_TYPE]: expect.objectContaining({
            userId: "chauffeur-22",
            email: "chauffeur@example.com",
            phoneNumber: "0987654321",
          }),
        }),
        templateData: expect.objectContaining({
          recipientType: CHAUFFEUR_RECIPIENT_TYPE,
          subject: "Booking Reminder - You have a service starting in approximately 1 hour",
        }),
      });
    });

    it("schedules customer push but keeps chauffeur push disabled", async () => {
      const booking = createBooking({
        car: createCar({ owner: createOwner() }),
        chauffeur: createChauffeur({ id: "chauffeur-22" }),
        chauffeurId: "chauffeur-22",
        user: createUser({ id: "client-11" }),
        userId: "client-11",
      });
      const bookingLeg = { ...createBookingLeg(), booking };

      const jobs = await service.buildBookingReminderJobData(
        normaliseBookingLegDetails(bookingLeg),
        NotificationType.BOOKING_REMINDER_START,
        {
          customerUserId: "client-11",
          chauffeurUserId: "chauffeur-22",
        },
      );

      expect(jobs[0]).toMatchObject({
        channels: [
          NotificationChannel.EMAIL,
          NotificationChannel.WHATSAPP,
          NotificationChannel.PUSH,
        ],
        recipients: expect.objectContaining({
          [CLIENT_RECIPIENT_TYPE]: expect.objectContaining({
            userId: "client-11",
          }),
        }),
      });
      expect(jobs[1]).toMatchObject({
        channels: [NotificationChannel.EMAIL, NotificationChannel.WHATSAPP],
        recipients: expect.objectContaining({
          [CHAUFFEUR_RECIPIENT_TYPE]: expect.objectContaining({
            userId: "chauffeur-22",
          }),
        }),
      });
      expect(jobs[0]?.recipients[CLIENT_RECIPIENT_TYPE]).not.toHaveProperty("pushTokens");
      expect(jobs[1]?.recipients[CHAUFFEUR_RECIPIENT_TYPE]).not.toHaveProperty("pushTokens");
    });
  });

  describe("buildChauffeurAssignedJobData", () => {
    it("builds the chauffeur-assigned job for the customer", async () => {
      const booking = createBooking({
        status: BookingStatus.CONFIRMED,
        car: createCar({ owner: createOwner() }),
        chauffeur: createChauffeur(),
        user: createUser(),
      });

      const jobData = await service.buildChauffeurAssignedJobData(booking);

      expect(jobData).toMatchObject({
        type: NotificationType.CHAUFFEUR_ASSIGNED,
        audience: NotificationAudience.CUSTOMER,
        channels: [
          NotificationChannel.EMAIL,
          NotificationChannel.WHATSAPP,
          NotificationChannel.PUSH,
        ],
        bookingId: booking.id,
        recipients: expect.objectContaining({
          [CLIENT_RECIPIENT_TYPE]: expect.objectContaining({
            email: "john@example.com",
            phoneNumber: "1234567890",
          }),
        }),
        templateData: expect.objectContaining({
          templateKind: BOOKING_STATUS_TEMPLATE_KIND,
          title: "been assigned a chauffeur",
          status: "chauffeur assigned",
          subject: "Your chauffeur has been assigned",
        }),
      });
    });

    it("stores the customer user ID for delivery-time push resolution", async () => {
      const booking = createBooking({
        status: BookingStatus.CONFIRMED,
        car: createCar({ owner: createOwner() }),
        chauffeur: createChauffeur(),
        user: createUser(),
      });
      const jobData = await service.buildChauffeurAssignedJobData(booking);

      expect(jobData).toMatchObject({
        type: NotificationType.CHAUFFEUR_ASSIGNED,
        channels: [
          NotificationChannel.EMAIL,
          NotificationChannel.WHATSAPP,
          NotificationChannel.PUSH,
        ],
        recipients: expect.objectContaining({
          [CLIENT_RECIPIENT_TYPE]: expect.objectContaining({
            userId: booking.userId,
          }),
        }),
        pushPayload: expect.objectContaining({
          title: "Your chauffeur has been assigned",
        }),
      });
      expect(jobData?.recipients[CLIENT_RECIPIENT_TYPE]).not.toHaveProperty("pushTokens");
    });

    it("returns null when the customer has no deliverable channels", async () => {
      const booking = createBooking({
        status: BookingStatus.CONFIRMED,
        car: createCar({ owner: createOwner() }),
        chauffeur: createChauffeur(),
        user: null,
        userId: null,
        guestUser: {
          name: "No Contact Guest",
          email: null,
          phoneNumber: null,
          guestContactSource: "WEB_GUEST_FORM",
          preferredNotificationChannel: "EMAIL_AND_WHATSAPP",
        },
      });

      const jobData = await service.buildChauffeurAssignedJobData(booking);

      expect(jobData).toBeNull();
    });
  });

  describe("buildChauffeurAssignmentRecipientJobData", () => {
    it("builds an assigned job for the chauffeur", () => {
      const booking = createBooking({
        status: BookingStatus.CONFIRMED,
        car: createCar({ owner: createOwner() }),
        chauffeur: createChauffeur(),
        user: createUser(),
      });
      const recipient = createChauffeur({ id: "chauffeur-9", email: "driver@example.com" });

      const jobData = service.buildChauffeurAssignmentRecipientJobData(booking, recipient, true);

      expect(jobData).toMatchObject({
        type: NotificationType.CHAUFFEUR_ASSIGNED,
        audience: NotificationAudience.CHAUFFEUR,
        bookingId: booking.id,
        recipients: expect.objectContaining({
          [CHAUFFEUR_RECIPIENT_TYPE]: expect.objectContaining({
            userId: "chauffeur-9",
            email: "driver@example.com",
          }),
        }),
        templateData: expect.objectContaining({
          subject: "You have been assigned a booking",
          status: "assigned",
          recipientType: CHAUFFEUR_RECIPIENT_TYPE,
          recipientName: recipient.name,
        }),
      });
    });

    it("falls back to chauffeur when the recipient has no name", () => {
      const booking = createBooking({
        status: BookingStatus.CONFIRMED,
        car: createCar({ owner: createOwner() }),
        chauffeur: createChauffeur(),
        user: createUser(),
      });
      const recipient = createChauffeur({
        id: "chauffeur-anon",
        name: null,
        email: "anon@example.com",
      });

      const jobData = service.buildChauffeurAssignmentRecipientJobData(booking, recipient, true);

      expect(jobData?.templateData).toMatchObject({ recipientName: "chauffeur" });
    });

    it("builds a removed job when the chauffeur is reassigned away", () => {
      const booking = createBooking({
        status: BookingStatus.CONFIRMED,
        car: createCar({ owner: createOwner() }),
        chauffeur: createChauffeur(),
        user: createUser(),
      });
      const recipient = createChauffeur({ id: "chauffeur-old", email: "old@example.com" });

      const jobData = service.buildChauffeurAssignmentRecipientJobData(booking, recipient, false);

      expect(jobData).toMatchObject({
        type: NotificationType.CHAUFFEUR_ASSIGNED,
        audience: NotificationAudience.CHAUFFEUR,
        templateData: expect.objectContaining({
          subject: "Booking reassigned",
          status: "reassigned",
          recipientType: CHAUFFEUR_RECIPIENT_TYPE,
          recipientName: recipient.name,
        }),
      });
    });
  });

  describe("buildBookingCancellationJobData", () => {
    it("builds customer + owner jobs when both recipients have channels", async () => {
      const booking = createBooking({
        status: BookingStatus.CONFIRMED,
        car: createCar({ owner: createOwner() }),
        chauffeur: createChauffeur(),
        user: createUser(),
      });

      const { customer, owner } = await service.buildBookingCancellationJobData(booking);

      expect(customer).toMatchObject({
        type: NotificationType.BOOKING_CANCELLED,
        audience: NotificationAudience.CUSTOMER,
        channels: [
          NotificationChannel.EMAIL,
          NotificationChannel.WHATSAPP,
          NotificationChannel.PUSH,
        ],
        bookingId: booking.id,
        templateData: expect.objectContaining({
          subject: "Your booking has been cancelled",
        }),
      });
      expect(owner).toMatchObject({
        type: NotificationType.BOOKING_CANCELLED,
        audience: NotificationAudience.FLEET_OWNER,
        channels: [NotificationChannel.EMAIL, NotificationChannel.WHATSAPP],
        bookingId: booking.id,
        templateData: expect.objectContaining({
          subject: "A booking for your vehicle has been cancelled",
        }),
      });
    });

    it("returns null customer when the customer has no channels", async () => {
      const booking = createBooking({
        status: BookingStatus.CONFIRMED,
        car: createCar({ owner: createOwner() }),
        chauffeur: createChauffeur(),
        user: null,
        userId: null,
        guestUser: {
          name: "No Contact Guest",
          email: null,
          phoneNumber: null,
          guestContactSource: "WEB_GUEST_FORM",
          preferredNotificationChannel: "EMAIL_AND_WHATSAPP",
        },
      });

      const { customer, owner } = await service.buildBookingCancellationJobData(booking);

      expect(customer).toBeNull();
      expect(owner).not.toBeNull();
    });

    it("returns null owner when the fleet owner has no email, phone, or push tokens", async () => {
      const booking = createBooking({
        status: BookingStatus.CONFIRMED,
        car: createCar({ owner: createOwner({ email: null, phoneNumber: null }) }),
        chauffeur: createChauffeur(),
        user: createUser(),
      });

      const { customer, owner } = await service.buildBookingCancellationJobData(booking);

      expect(customer).not.toBeNull();
      expect(owner).toBeNull();
    });

    it("includes customer PUSH without storing a token snapshot", async () => {
      const booking = createBooking({
        status: BookingStatus.CONFIRMED,
        car: createCar({ owner: createOwner() }),
        chauffeur: createChauffeur(),
        user: createUser({ id: "cancel-user-1" }),
        userId: "cancel-user-1",
      });
      const { customer } = await service.buildBookingCancellationJobData(booking);

      expect(customer).toMatchObject({
        type: NotificationType.BOOKING_CANCELLED,
        channels: [
          NotificationChannel.EMAIL,
          NotificationChannel.WHATSAPP,
          NotificationChannel.PUSH,
        ],
        recipients: expect.objectContaining({
          [CLIENT_RECIPIENT_TYPE]: expect.objectContaining({
            userId: "cancel-user-1",
          }),
        }),
        pushPayload: expect.objectContaining({
          title: "Your booking has been cancelled",
        }),
      });
      expect(customer?.recipients[CLIENT_RECIPIENT_TYPE]).not.toHaveProperty("pushTokens");
    });

    it("schedules PUSH-only for a registered customer with no email or phone", async () => {
      const booking = createBooking({
        status: BookingStatus.CONFIRMED,
        car: createCar({ owner: createOwner() }),
        chauffeur: createChauffeur(),
        user: createUser({ id: "cancel-user-2", email: "", phoneNumber: null }),
        userId: "cancel-user-2",
      });
      const { customer } = await service.buildBookingCancellationJobData(booking);

      expect(customer).toMatchObject({
        channels: [NotificationChannel.PUSH],
        recipients: expect.objectContaining({
          [CLIENT_RECIPIENT_TYPE]: expect.objectContaining({
            userId: "cancel-user-2",
          }),
        }),
      });
    });

    it("does not schedule PUSH for fleet owners before their client is supported", async () => {
      const booking = createBooking({
        status: BookingStatus.CONFIRMED,
        car: createCar({ owner: createOwner({ id: "cancel-owner-1" }) }),
        chauffeur: createChauffeur(),
        user: createUser(),
      });
      const { owner } = await service.buildBookingCancellationJobData(booking);

      expect(owner).toMatchObject({
        type: NotificationType.BOOKING_CANCELLED,
        audience: NotificationAudience.FLEET_OWNER,
        channels: [NotificationChannel.EMAIL, NotificationChannel.WHATSAPP],
        recipients: expect.objectContaining({
          [FLEET_OWNER_RECIPIENT_TYPE]: expect.objectContaining({
            userId: "cancel-owner-1",
          }),
        }),
        pushPayload: expect.objectContaining({
          title: "A booking for your vehicle has been cancelled",
        }),
      });
      expect(owner?.recipients[FLEET_OWNER_RECIPIENT_TYPE]).not.toHaveProperty("pushTokens");
    });

    it("does not create a push-only fleet-owner job before their client is supported", async () => {
      const booking = createBooking({
        status: BookingStatus.CONFIRMED,
        car: createCar({
          owner: createOwner({ id: "cancel-owner-2", email: null, phoneNumber: null }),
        }),
        chauffeur: createChauffeur(),
        user: createUser(),
      });
      const { owner } = await service.buildBookingCancellationJobData(booking);

      expect(owner).toBeNull();
    });
  });

  describe("buildReviewReceivedJobData", () => {
    it("builds deterministic email jobs for the fleet owner and chauffeur", () => {
      const reviewDate = new Date("2026-07-28T12:00:00.000Z");

      const jobs = service.buildReviewReceivedJobData({
        reviewId: "review-1",
        bookingId: "booking-1",
        owner: {
          userId: "owner-1",
          name: "Owner",
          email: "owner@example.com",
        },
        chauffeur: {
          userId: "chauffeur-1",
          name: "Chauffeur",
          email: "chauffeur@example.com",
        },
        review: {
          customerName: "Customer",
          bookingReference: "BK-12345678",
          carName: "Toyota Camry (2023)",
          overallRating: 5,
          carRating: 5,
          chauffeurRating: 4,
          serviceRating: 5,
          comment: "Excellent trip",
          reviewDate,
        },
      });

      expect(jobs.owner).toMatchObject({
        id: "review-received-owner-review-1",
        type: NotificationType.REVIEW_RECEIVED,
        audience: NotificationAudience.FLEET_OWNER,
        channels: [NotificationChannel.EMAIL],
        bookingId: "booking-1",
        recipients: {
          [FLEET_OWNER_RECIPIENT_TYPE]: {
            userId: "owner-1",
            email: "owner@example.com",
          },
        },
        templateData: {
          templateKind: REVIEW_RECEIVED_TEMPLATE_KIND,
          ownerName: "Owner",
          chauffeurName: "Chauffeur",
          reviewDate,
          subject: "New 5-star review received for Toyota Camry (2023)",
        },
      });
      expect(jobs.chauffeur).toMatchObject({
        id: "review-received-chauffeur-review-1",
        type: NotificationType.REVIEW_RECEIVED,
        audience: NotificationAudience.CHAUFFEUR,
        channels: [NotificationChannel.EMAIL],
        bookingId: "booking-1",
        recipients: {
          [CHAUFFEUR_RECIPIENT_TYPE]: {
            userId: "chauffeur-1",
            email: "chauffeur@example.com",
          },
        },
        templateData: {
          templateKind: REVIEW_RECEIVED_TEMPLATE_KIND,
          ownerName: "Owner",
          chauffeurName: "Chauffeur",
          reviewDate,
          subject: "New 4-star review received for your service",
        },
      });
      expect(mockQueue.add).not.toHaveBeenCalled();
    });
  });

  describe("buildFlightUpdateJobData", () => {
    const booking = createBooking({
      id: "booking-1",
      bookingReference: "HYR-001",
      userId: "user-1",
      user: createUser({ id: "user-1", name: "Customer" }),
      chauffeur: createChauffeur({ id: "chauffeur-1" }),
      car: createCar({
        owner: createOwner({
          id: "owner-1",
          name: "Fleet Owner",
          email: "owner@example.com",
          phoneNumber: "+2348012345678",
        }),
      }),
    });
    const flightDetails = {
      flightNumber: "BA74",
      expectedArrival: "29 Jul 2026, 4:00 PM WAT",
      pickupActivationTime: "29 Jul 2026, 4:40 PM WAT",
      arrivalLocation: "LOS, Terminal 2, Gate G2",
    };

    it("builds email, WhatsApp, and push delivery for signed-in customers", () => {
      const job = service.buildFlightUpdateJobData({
        statusEventId: "event-1",
        booking,
        recipientType: CLIENT_RECIPIENT_TYPE,
        type: NotificationType.FLIGHT_DELAYED,
        title: "Flight delayed",
        body: "BA74 is delayed by 45 minutes.",
        ...flightDetails,
      });

      expect(job).toEqual({
        id: "flight-delayed-event-1-booking-1-customer-user-1",
        type: NotificationType.FLIGHT_DELAYED,
        audience: NotificationAudience.CUSTOMER,
        channels: [
          NotificationChannel.EMAIL,
          NotificationChannel.WHATSAPP,
          NotificationChannel.PUSH,
        ],
        bookingId: "booking-1",
        recipients: {
          [CLIENT_RECIPIENT_TYPE]: {
            userId: "user-1",
            name: "Customer",
            email: "john@example.com",
            phoneNumber: "1234567890",
          },
        },
        pushPayload: {
          title: "Flight delayed",
          body: "BA74 is delayed by 45 minutes.",
          data: {
            type: NotificationType.FLIGHT_DELAYED,
            target: {
              kind: "booking",
              bookingId: "booking-1",
            },
          },
        },
        templateData: {
          templateKind: FLIGHT_UPDATE_TEMPLATE_KIND,
          subject: "Flight delayed",
          recipientName: "Customer",
          bookingReference: "HYR-001",
          updateTitle: "Flight delayed",
          updateBody: "BA74 is delayed by 45 minutes.",
          ...flightDetails,
        },
      });
      expect(mockQueue.add).not.toHaveBeenCalled();
    });

    it("builds email and WhatsApp delivery without push for guest bookings", () => {
      const guestBooking = createBooking({
        id: "booking-guest-1",
        bookingReference: "HYR-GUEST-1",
        userId: null,
        user: null,
        guestUser: {
          name: "Ada Guest",
          email: "ada@example.com",
          phoneNumber: "+2348099999999",
        },
        car: booking.car,
      });
      const job = service.buildFlightUpdateJobData({
        statusEventId: "event-2",
        booking: guestBooking,
        recipientType: CLIENT_RECIPIENT_TYPE,
        type: NotificationType.FLIGHT_CANCELLED,
        title: "Your pickup flight was cancelled",
        body: "BA74 has been cancelled.",
        ...flightDetails,
      });

      expect(job).toMatchObject({
        id: "flight-cancelled-event-2-booking-guest-1-customer-guest",
        audience: NotificationAudience.CUSTOMER,
        channels: [NotificationChannel.EMAIL, NotificationChannel.WHATSAPP],
        pushPayload: undefined,
        recipients: {
          [CLIENT_RECIPIENT_TYPE]: {
            name: "Ada Guest",
            email: "ada@example.com",
            phoneNumber: "+2348099999999",
          },
        },
      });
    });

    it("builds operational email and WhatsApp delivery for the fleet owner", () => {
      const job = service.buildFlightUpdateJobData({
        statusEventId: "event-1",
        booking,
        recipientType: FLEET_OWNER_RECIPIENT_TYPE,
        type: NotificationType.FLIGHT_GATE_CHANGED,
        title: "Arrival gate updated",
        body: "BA74 will arrive at gate G2.",
        ...flightDetails,
      });

      expect(job).toMatchObject({
        id: "flight-gate-changed-event-1-booking-1-fleet-owner-owner-1",
        audience: NotificationAudience.FLEET_OWNER,
        channels: [NotificationChannel.EMAIL, NotificationChannel.WHATSAPP],
        recipients: {
          [FLEET_OWNER_RECIPIENT_TYPE]: {
            userId: "owner-1",
            name: "Fleet Owner",
            email: "owner@example.com",
            phoneNumber: "+2348012345678",
          },
        },
      });
      expect(job?.pushPayload).toBeUndefined();
    });

    it("omits WhatsApp when Meta WhatsApp Cloud API is not configured", async () => {
      const module = await Test.createTestingModule({
        providers: [
          NotificationService,
          { provide: getQueueToken(NOTIFICATIONS_QUEUE), useValue: mockQueue },
          RecipientChannelResolverService,
          {
            provide: WhatsAppService,
            useValue: { isConfigured: vi.fn().mockReturnValue(false) },
          },
          { provide: ConfigService, useValue: { get: vi.fn() } },
        ],
      })
        .useMocker(mockPinoLoggerToken)
        .compile();
      const emailOnlyService = module.get(NotificationService);

      const job = emailOnlyService.buildFlightUpdateJobData({
        statusEventId: "event-1",
        booking,
        recipientType: FLEET_OWNER_RECIPIENT_TYPE,
        type: NotificationType.FLIGHT_GATE_CHANGED,
        title: "Arrival gate updated",
        body: "BA74 will arrive at gate G2.",
        ...flightDetails,
      });

      expect(job?.channels).toEqual([NotificationChannel.EMAIL]);
    });
  });
});
