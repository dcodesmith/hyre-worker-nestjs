import { randomUUID } from "node:crypto";
import { getQueueToken } from "@nestjs/bullmq";
import { HttpStatus, type INestApplication } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Test, type TestingModule } from "@nestjs/testing";
import {
  BookingStatus,
  BookingType,
  ChauffeurApprovalStatus,
  FlightStatus,
  NotificationOutboxStatus,
  PaymentStatus,
} from "@prisma/client";
import type { Job, Queue } from "bullmq";
import { startOfDay } from "date-fns";
import { PinoLogger } from "nestjs-pino";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AppModule } from "../src/app.module";
import { createHmacSignature } from "../src/common/security/webhook-signature.helper";
import { FLIGHT_ALERTS_QUEUE, NOTIFICATIONS_QUEUE } from "../src/config/constants";
import { AuthEmailService } from "../src/modules/auth/auth-email.service";
import { BookingCancellationService } from "../src/modules/booking/booking-cancellation.service";
import { BookingPersistenceService } from "../src/modules/booking/booking-persistence.service";
import { BookingUpdateService } from "../src/modules/booking/booking-update.service";
import { DatabaseService } from "../src/modules/database/database.service";
import { EmailService } from "../src/modules/email/email.service";
import { FlightAwareService } from "../src/modules/flightaware/flightaware.service";
import { FlightAwareAlertScheduler } from "../src/modules/flightaware/flightaware-alert.scheduler";
import { FlightAwareAlertService } from "../src/modules/flightaware/flightaware-alert.service";
import { FlightAwareCacheService } from "../src/modules/flightaware/flightaware-cache.service";
import { FLIGHT_SEARCH_THROTTLE_CONFIG } from "../src/modules/flightaware/flightaware-throttling.config";
import { HttpClientService } from "../src/modules/http-client/http-client.service";
import { NotificationProcessor } from "../src/modules/notification/notification.processor";
import { NotificationOutboxService } from "../src/modules/notification/notification-outbox.service";
import { WhatsAppService } from "../src/modules/notification/whatsapp.service";
import { ReminderService } from "../src/modules/reminder/reminder.service";
import { StatusChangeService } from "../src/modules/status-change/status-change.service";
import { TestDataFactory, uniqueEmail } from "./helpers";

vi.unmock("../src/templates/emails");

describe("FlightAware E2E Tests", () => {
  let app: INestApplication;
  let databaseService: DatabaseService;
  let factory: TestDataFactory;
  let flightAwareService: FlightAwareService;
  let flightAwareAlertService: FlightAwareAlertService;
  let flightAwareCacheService: FlightAwareCacheService;
  let bookingPersistenceService: BookingPersistenceService;
  let bookingCancellationService: BookingCancellationService;
  let statusChangeService: StatusChangeService;
  let notificationOutboxService: NotificationOutboxService;
  let notificationProcessor: NotificationProcessor;
  let emailService: EmailService;
  let whatsAppService: WhatsAppService;
  let notificationsQueue: Queue;
  let configService: ConfigService;
  let webhookSecret: string;

  const upcomingDate = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

  async function dispatchOutboxEvents(ids: string[]): Promise<void> {
    for (let attempt = 0; attempt < 20; attempt++) {
      await notificationOutboxService.processPendingEvents();
      const pendingCount = await databaseService.notificationOutboxEvent.count({
        where: {
          id: { in: ids },
          status: { not: NotificationOutboxStatus.DISPATCHED },
        },
      });
      if (pendingCount === 0) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`Outbox events were not dispatched: ${ids.join(", ")}`);
  }
  const buildWebhookPath = (flightId: string) =>
    `/api/webhooks/flightaware?flightId=${encodeURIComponent(flightId)}&signature=${createHmacSignature(flightId, webhookSecret)}`;

  beforeAll(async () => {
    const mockSendOtpEmail = vi.fn().mockResolvedValue(undefined);
    const mockFlightAwareService = {
      searchAirportPickupFlight: vi.fn(),
    };

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(AuthEmailService)
      .useValue({ sendOTPEmail: mockSendOtpEmail })
      .overrideProvider(FlightAwareService)
      .useValue(mockFlightAwareService)
      .compile();

    app = moduleFixture.createNestApplication({ logger: false });

    databaseService = app.get(DatabaseService);
    factory = new TestDataFactory(databaseService, app);
    flightAwareService = moduleFixture.get(FlightAwareService);
    flightAwareAlertService = moduleFixture.get(FlightAwareAlertService);
    flightAwareCacheService = moduleFixture.get(FlightAwareCacheService);
    bookingPersistenceService = moduleFixture.get(BookingPersistenceService);
    bookingCancellationService = moduleFixture.get(BookingCancellationService);
    statusChangeService = moduleFixture.get(StatusChangeService);
    notificationOutboxService = moduleFixture.get(NotificationOutboxService);
    notificationProcessor = moduleFixture.get(NotificationProcessor);
    emailService = moduleFixture.get(EmailService);
    whatsAppService = moduleFixture.get(WhatsAppService);
    notificationsQueue = moduleFixture.get(getQueueToken(NOTIFICATIONS_QUEUE));
    configService = app.get(ConfigService);
    webhookSecret = configService.getOrThrow("FLIGHTAWARE_WEBHOOK_SECRET");

    await app.init();
  });

  beforeEach(async () => {
    await factory.clearRateLimits();
    vi.clearAllMocks();
  });

  afterAll(async () => {
    await app.close();
  });

  it("GET /api/search-flight returns the authoritative delayed arrival without client caching", async () => {
    vi.mocked(flightAwareService.searchAirportPickupFlight).mockResolvedValueOnce({
      flight: {
        flightNumber: "DL54",
        flightId: "DAL54-20260720",
        origin: "KATL",
        originIATA: "ATL",
        destination: "DNMM",
        destinationIATA: "LOS",
        scheduledArrival: "2026-07-20T08:45:00.000Z",
        estimatedArrival: "2026-07-20T09:11:00.000Z",
        arrivalTime: "2026-07-20T09:11:00.000Z",
        arrivalTimeSource: "estimated",
        status: "On The Way! / Delayed",
        isLive: true,
      },
    });

    const response = await request(app.getHttpServer()).get(
      `/api/search-flight?flightNumber=DL54&date=${upcomingDate}`,
    );

    expect(response.status).toBe(HttpStatus.OK);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.body).toMatchObject({
      flight: {
        flightNumber: "DL54",
        scheduledArrival: "2026-07-20T08:45:00.000Z",
        estimatedArrival: "2026-07-20T09:11:00.000Z",
        arrivalTime: "2026-07-20T09:11:00.000Z",
        arrivalTimeSource: "estimated",
      },
    });
    expect(flightAwareService.searchAirportPickupFlight).toHaveBeenCalledWith("DL54", upcomingDate);
  });

  it("GET /api/search-flight returns 429 after exceeding the IP rate limit", async () => {
    vi.mocked(flightAwareService.searchAirportPickupFlight).mockResolvedValue({
      flight: {
        flightNumber: "DL54",
        flightId: "DAL54-rate-limit",
        origin: "KATL",
        originIATA: "ATL",
        destination: "DNMM",
        destinationIATA: "LOS",
        scheduledArrival: "2026-07-20T08:45:00.000Z",
        arrivalTime: "2026-07-20T08:45:00.000Z",
        arrivalTimeSource: "scheduled",
        status: "Scheduled",
        isLive: false,
      },
    });

    let response: request.Response | undefined;
    const maxAttempts = FLIGHT_SEARCH_THROTTLE_CONFIG.limit + 1;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      response = await request(app.getHttpServer())
        .get(`/api/search-flight?flightNumber=DL54&date=${upcomingDate}`)
        .set("fly-client-ip", "198.51.100.20");

      if (response.status === HttpStatus.TOO_MANY_REQUESTS) {
        break;
      }
    }

    expect(response?.status).toBe(HttpStatus.TOO_MANY_REQUESTS);
    expect(response?.body.detail).toBe(
      "Too many flight search requests. Please try again shortly.",
    );
    expect(response?.headers["retry-after"]).toBeDefined();
    expect(response?.headers["ratelimit-limit"]).toBe(String(FLIGHT_SEARCH_THROTTLE_CONFIG.limit));
    expect(response?.headers["ratelimit-remaining"]).toBe("0");
    expect(response?.headers["ratelimit-policy"]).toBe(
      `${FLIGHT_SEARCH_THROTTLE_CONFIG.limit};w=${FLIGHT_SEARCH_THROTTLE_CONFIG.ttlSeconds}`,
    );
  });

  it("GET /api/search-flight does not block a different IP after one IP is limited", async () => {
    vi.mocked(flightAwareService.searchAirportPickupFlight).mockResolvedValue({
      flight: {
        flightNumber: "DL54",
        flightId: "DAL54-rate-limit-other-ip",
        origin: "KATL",
        originIATA: "ATL",
        destination: "DNMM",
        destinationIATA: "LOS",
        scheduledArrival: "2026-07-20T08:45:00.000Z",
        arrivalTime: "2026-07-20T08:45:00.000Z",
        arrivalTimeSource: "scheduled",
        status: "Scheduled",
        isLive: false,
      },
    });

    const exhaustedIp = "198.51.100.40";
    const otherIp = "198.51.100.41";
    const path = `/api/search-flight?flightNumber=DL54&date=${upcomingDate}`;

    for (let attempt = 0; attempt < FLIGHT_SEARCH_THROTTLE_CONFIG.limit + 1; attempt += 1) {
      await request(app.getHttpServer()).get(path).set("fly-client-ip", exhaustedIp);
    }

    const blocked = await request(app.getHttpServer()).get(path).set("fly-client-ip", exhaustedIp);
    const allowed = await request(app.getHttpServer()).get(path).set("fly-client-ip", otherIp);

    expect(blocked.status).toBe(HttpStatus.TOO_MANY_REQUESTS);
    expect(allowed.status).toBe(HttpStatus.OK);
  });

  it("shares flight search results through Redis", async () => {
    const flight = {
      flightNumber: "DL54",
      flightId: "DAL54-redis-e2e",
      origin: "KATL",
      destination: "DNMM",
      scheduledArrival: "2030-01-01T08:45:00.000Z",
      estimatedArrival: "2030-01-01T09:11:00.000Z",
      arrivalTime: "2030-01-01T09:11:00.000Z",
      arrivalTimeSource: "estimated" as const,
      isLive: true,
    };

    await flightAwareCacheService.set("DL54", "2030-01-01", flight);

    await expect(flightAwareCacheService.get("dl54", "2030-01-01")).resolves.toEqual(flight);
  });

  it("POST /api/webhooks/flightaware rejects an invalid signature", async () => {
    const response = await request(app.getHttpServer())
      .post("/api/webhooks/flightaware?flightId=flight-1&signature=wrong-signature")
      .send({
        alert_id: 1,
        event_code: "arrival",
        long_description: "BA74 has arrived.",
        short_description: "BA74 arrived",
        summary: "Arrival",
        flight: {
          ident: "BA74",
          fa_flight_id: "fa-1",
          origin: "EGLL",
          destination: "DNMM",
        },
      });

    expect(response.status).toBe(HttpStatus.FORBIDDEN);
  });

  it("POST /api/webhooks/flightaware alerts the owner and assigned chauffeur for arrival", async () => {
    const user = await factory.createUser({ email: uniqueEmail("flight-webhook-user") });
    const owner = await factory.createFleetOwner({ phoneNumber: "+2348011111111" });
    const chauffeur = await factory.createChauffeur({ phoneNumber: "+2348022222222" });
    await databaseService.user.update({
      where: { id: owner.id },
      data: { phoneNumber: "+2348011111111" },
    });
    await databaseService.user.update({
      where: { id: chauffeur.id },
      data: { phoneNumber: "+2348022222222" },
    });
    const car = await factory.createCar(owner.id);

    const flight = await databaseService.flight.create({
      data: {
        flightNumber: "BA74",
        flightDate: new Date("2030-01-01"),
        flightAwareFlightId: "fa-1",
        originCode: "EGLL",
        originCodeIATA: "LHR",
        destinationCode: "DNMM",
        destinationCodeIATA: "LOS",
        scheduledArrival: new Date("2030-01-01T10:30:00.000Z"),
        status: FlightStatus.SCHEDULED,
        alertId: "98765",
        alertEnabled: true,
      },
    });

    const booking = await factory.createBooking(user.id, car.id, {
      startDate: new Date("2030-01-01T08:00:00.000Z"),
      endDate: new Date("2030-01-01T13:00:00.000Z"),
      status: BookingStatus.CONFIRMED,
      paymentStatus: PaymentStatus.PAID,
      chauffeurId: chauffeur.id,
    });

    await databaseService.booking.update({
      where: { id: booking.id },
      data: { flightId: flight.id, type: BookingType.AIRPORT_PICKUP },
    });

    const payload = {
      alert_id: 98765,
      event_code: "arrival",
      long_description: "BA74 has arrived.",
      short_description: "BA74 arrived",
      summary: "Arrival",
      flight: {
        ident: "BA74",
        fa_flight_id: "fa-1",
        estimated_in: "2030-01-01T10:40:00.000Z",
        actual_in: "2030-01-01T10:44:00.000Z",
        arrival_delay: 840,
        gate_destination: "G2",
        origin: "EGLL",
        origin_iata: "LHR",
        destination: "DNMM",
        destination_iata: "LOS",
      },
    };
    const mismatchedResponse = await request(app.getHttpServer())
      .post(buildWebhookPath(randomUUID()))
      .send(payload);
    expect(mismatchedResponse.status).toBe(HttpStatus.NOT_FOUND);

    const webhookPath = buildWebhookPath(flight.id);
    const response = await request(app.getHttpServer()).post(webhookPath).send(payload);

    expect(response.status).toBe(HttpStatus.OK);
    expect(response.body).toMatchObject({
      duplicate: false,
      flightId: flight.id,
      bookingCount: 1,
      newStatus: "LANDED",
    });

    const storedFlight = await databaseService.flight.findUnique({ where: { id: flight.id } });
    expect(storedFlight?.status).toBe("LANDED");

    const storedEvent = await databaseService.flightStatusEvent.findFirst({
      where: { flightId: flight.id, eventType: "arrival" },
    });
    expect(storedEvent?.processed).toBe(true);

    const ownerOutboxRow = await databaseService.notificationOutboxEvent.findUnique({
      where: {
        dedupeKey: `flight-update:${storedEvent?.id}:flight-arrived:${booking.id}:fleetOwner`,
      },
    });
    expect(ownerOutboxRow).toMatchObject({
      bookingId: booking.id,
      userId: owner.id,
      eventType: "BOOKING_LIFECYCLE",
    });
    expect(ownerOutboxRow?.payload).toMatchObject({
      subtype: "flight-arrived",
    });

    const chauffeurOutboxRow = await databaseService.notificationOutboxEvent.findUnique({
      where: {
        dedupeKey: `flight-update:${storedEvent?.id}:flight-arrived:${booking.id}:chauffeur`,
      },
    });
    expect(chauffeurOutboxRow).toMatchObject({
      bookingId: booking.id,
      userId: chauffeur.id,
      eventType: "BOOKING_LIFECYCLE",
    });
    await expect(
      databaseService.notificationInbox.count({
        where: { userId: user.id, type: "BOOKING_LIFECYCLE" },
      }),
    ).resolves.toBe(0);

    if (!ownerOutboxRow || !chauffeurOutboxRow) {
      throw new Error("Flight notification outbox rows were not written");
    }
    await dispatchOutboxEvents([ownerOutboxRow.id, chauffeurOutboxRow.id]);
    const ownerNotificationJob = await notificationsQueue.getJob(
      `notification-outbox-${ownerOutboxRow?.id}`,
    );
    expect(ownerNotificationJob?.data).toMatchObject({
      id: `flight-arrived-${storedEvent?.id}-${booking.id}-fleet-owner-${owner.id}`,
      type: "flight-arrived",
      audience: "fleet-owner",
      channels: ["email", "whatsapp"],
      bookingId: booking.id,
      recipients: {
        fleetOwner: {
          userId: owner.id,
          email: owner.email,
        },
      },
      templateData: {
        templateKind: "flightUpdate",
        flightNumber: "BA74",
        bookingReference: booking.bookingReference,
        updateTitle: "Pickup flight arrived",
      },
    });
    const chauffeurNotificationJob = await notificationsQueue.getJob(
      `notification-outbox-${chauffeurOutboxRow?.id}`,
    );
    expect(chauffeurNotificationJob?.data).toMatchObject({
      audience: "chauffeur",
      recipients: {
        chauffeur: {
          userId: chauffeur.id,
          email: chauffeur.email,
        },
      },
    });

    const duplicateResponse = await request(app.getHttpServer()).post(webhookPath).send(payload);
    expect(duplicateResponse.status).toBe(HttpStatus.OK);
    expect(duplicateResponse.body.duplicate).toBe(true);
    await expect(
      databaseService.flightStatusEvent.count({
        where: { flightId: flight.id, eventType: "arrival" },
      }),
    ).resolves.toBe(1);
    await expect(
      databaseService.notificationOutboxEvent.count({
        where: {
          bookingId: booking.id,
        },
      }),
    ).resolves.toBe(2);
  }, 60_000);

  it("GET /api/search-flight normalizes spaces/leading zeros and rejects all-numeric flight numbers", async () => {
    vi.mocked(flightAwareService.searchAirportPickupFlight).mockResolvedValueOnce({
      flight: {
        flightNumber: "BA74",
        flightId: "BAW74-norm",
        origin: "EGLL",
        originIATA: "LHR",
        destination: "DNMM",
        destinationIATA: "LOS",
        scheduledDeparture: `${upcomingDate}T08:00:00.000Z`,
        scheduledArrival: `${upcomingDate}T14:00:00.000Z`,
        arrivalTime: `${upcomingDate}T14:00:00.000Z`,
        arrivalTimeSource: "scheduled",
        status: "Scheduled",
        isLive: true,
      },
    });

    const normalized = await request(app.getHttpServer()).get(
      `/api/search-flight?flightNumber=${encodeURIComponent("ba 074")}&date=${upcomingDate}`,
    );
    expect(normalized.status).toBe(HttpStatus.OK);
    expect(flightAwareService.searchAirportPickupFlight).toHaveBeenCalledWith("BA74", upcomingDate);

    const numericOnly = await request(app.getHttpServer()).get(
      `/api/search-flight?flightNumber=123456&date=${upcomingDate}`,
    );
    expect(numericOnly.status).toBe(HttpStatus.BAD_REQUEST);
  });

  it("real FlightAwareService selects the matching scheduled day and caches airport lookups in Redis", async () => {
    const day0 = new Date(Date.now() + 9 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const day1 = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const day2 = new Date(Date.now() + 11 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const httpGet = vi.fn(async (url: string) => {
      if (url.startsWith("/schedules/")) {
        return {
          data: {
            scheduled: [
              {
                ident: "BAW74",
                ident_iata: "BA74",
                origin: "EGLL",
                origin_iata: "LHR",
                destination: "DNMM",
                destination_iata: "LOS",
                scheduled_out: `${day0}T08:00:00Z`,
                scheduled_in: `${day0}T14:00:00Z`,
              },
              {
                ident: "BAW74",
                ident_iata: "BA74",
                origin: "EGLL",
                origin_iata: "LHR",
                destination: "KJFK",
                destination_iata: "JFK",
                scheduled_out: `${day1}T09:00:00Z`,
                scheduled_in: `${day1}T15:00:00Z`,
              },
              {
                ident: "BAW74",
                ident_iata: "BA74",
                origin: "EGLL",
                origin_iata: "LHR",
                destination: "DNMM",
                destination_iata: "LOS",
                scheduled_out: `${day1}T08:00:00Z`,
                scheduled_in: `${day1}T14:00:00Z`,
              },
              {
                ident: "BAW74",
                ident_iata: "BA74",
                origin: "EGLL",
                origin_iata: "LHR",
                destination: "DNMM",
                destination_iata: "LOS",
                scheduled_out: `${day2}T08:00:00Z`,
                scheduled_in: `${day2}T14:00:00Z`,
              },
            ],
          },
        };
      }
      if (url === "/airports/DNMM") {
        return { data: { name: "Murtala Muhammed International Airport", city: "Lagos" } };
      }
      if (url === "/airports/EGLL") {
        return { data: { name: "London Heathrow", timezone: "Europe/London" } };
      }
      throw new Error(`Unexpected FlightAware URL: ${url}`);
    });

    const mockHttpClientService = {
      createClient: vi.fn().mockReturnValue({ get: httpGet }),
      handleError: vi.fn(),
    } as unknown as HttpClientService;
    const logger = new PinoLogger({});
    const realService = new FlightAwareService(
      configService,
      mockHttpClientService,
      flightAwareCacheService,
      logger,
    );

    const firstDay = await realService.searchAirportPickupFlight("BA 074", day1, {
      skipCache: true,
    });
    expect(firstDay.flight.scheduledArrival).toBe(`${day1}T14:00:00Z`);
    expect(firstDay.flight.destination).toBe("DNMM");
    expect(firstDay.flight.originTimezone).toBe("Europe/London");

    // Second scheduled search on another date reuses Redis-cached airport metadata (0 /airports calls).
    httpGet.mockClear();
    const secondDay = await realService.searchAirportPickupFlight("BA74", day2, {
      skipCache: true,
    });
    expect(secondDay.flight.scheduledArrival).toBe(`${day2}T14:00:00Z`);
    expect(secondDay.flight.originTimezone).toBe("Europe/London");
    expect(httpGet.mock.calls.filter(([url]) => String(url).startsWith("/airports/"))).toHaveLength(
      0,
    );
  });

  it("reuses the same Flight row across schedule-to-live transitions without P2002 and preserves scheduledArrival", async () => {
    const departure = new Date("2031-05-10T08:00:00.000Z");
    const scheduledArrival = new Date("2031-05-10T14:00:00.000Z");
    const delayedEta = new Date("2031-05-10T14:50:00.000Z");
    const baseInput = {
      carId: randomUUID(),
      bookingType: "AIRPORT_PICKUP" as const,
      startDate: new Date("2031-05-10T14:40:00.000Z"),
      endDate: new Date("2031-05-10T16:40:00.000Z"),
      pickupAddress: "Murtala Muhammed International Airport",
      pickupTime: "3:40 PM",
      dropOffAddress: "Victoria Island, Lagos",
      flightNumber: "BA74",
      sameLocation: false,
      addonIds: [],
      requiresFullTank: false,
      useCredits: 0,
      expectedTotalAmount: "50000",
    };

    const firstId = await bookingPersistenceService.createFlightRecordIfNeeded(
      databaseService,
      baseInput,
      {
        flightId: "BA74-20310510080000",
        flightNumber: "BA74",
        departureTime: departure,
        arrivalTime: scheduledArrival,
        scheduledArrival,
        originCode: "EGLL",
        originCodeIATA: "LHR",
        originTimezone: "Europe/London",
        originName: "London Heathrow",
        destinationCode: "DNMM",
        destinationIATA: "LOS",
        destinationName: "Murtala Muhammed International Airport",
        destinationCity: "Lagos",
        isLive: false,
      },
    );

    const secondId = await bookingPersistenceService.createFlightRecordIfNeeded(
      databaseService,
      baseInput,
      {
        flightId: "BAW74-live-20310510",
        flightNumber: "BA74",
        departureTime: departure,
        arrivalTime: delayedEta,
        scheduledArrival: new Date("2031-05-10T14:15:00.000Z"),
        estimatedArrival: delayedEta,
        delayMinutes: 50,
        aircraftType: "B77W",
        originCode: "EGLL",
        originCodeIATA: "LHR",
        originTimezone: "Europe/London",
        originName: "London Heathrow",
        destinationCode: "DNMM",
        destinationIATA: "LOS",
        destinationName: "Murtala Muhammed International Airport",
        destinationCity: "Lagos",
        isLive: true,
      },
    );

    // A later booking with an older cached ETA must NOT overwrite the already-live flight ETA.
    const thirdId = await bookingPersistenceService.createFlightRecordIfNeeded(
      databaseService,
      baseInput,
      {
        flightId: "BAW74-live-20310510",
        flightNumber: "BA74",
        departureTime: departure,
        arrivalTime: new Date("2031-05-10T14:10:00.000Z"),
        scheduledArrival: new Date("2031-05-10T14:10:00.000Z"),
        estimatedArrival: new Date("2031-05-10T14:10:00.000Z"),
        delayMinutes: 10,
        aircraftType: "B789",
        originCode: "EGLL",
        originCodeIATA: "LHR",
        originTimezone: "Europe/London",
        originName: "London Heathrow",
        destinationCode: "DNMM",
        destinationIATA: "LOS",
        destinationName: "Murtala Muhammed International Airport",
        destinationCity: "Lagos",
        isLive: true,
      },
    );

    expect(firstId).toBeTruthy();
    expect(secondId).toBe(firstId);
    expect(thirdId).toBe(firstId);
    if (!firstId) {
      throw new Error("Expected flight record ID");
    }
    const stored = await databaseService.flight.findUniqueOrThrow({ where: { id: firstId } });
    expect(stored.flightAwareFlightId).toBe("BAW74-live-20310510");
    expect(stored.isLive).toBe(true);
    expect(stored.scheduledArrival.toISOString()).toBe(scheduledArrival.toISOString());
    expect(stored.estimatedArrival?.toISOString()).toBe(delayedEta.toISOString());
    expect(stored.delayMinutes).toBe(50);
    expect(stored.aircraftType).toBe("B77W");
  });

  it("handles chauffeur schedule conflicts cleanly, scopes conflict notifications, and renders conflict email HTML", async () => {
    const user1 = await factory.createUser({ email: uniqueEmail("conflict-u1") });
    const user2 = await factory.createUser({ email: uniqueEmail("conflict-u2") });
    const owner = await factory.createFleetOwner({ phoneNumber: "+2348011111112" });
    const busyChauffeur = await factory.createChauffeur({ phoneNumber: "+2348022222221" });
    const freeChauffeur = await factory.createChauffeur({ phoneNumber: "+2348022222223" });
    const car1 = await factory.createCar(owner.id);
    const car2 = await factory.createCar(owner.id);
    const car3 = await factory.createCar(owner.id);

    const flight = await databaseService.flight.create({
      data: {
        flightNumber: "EK783",
        flightDate: new Date("2031-06-15"),
        flightAwareFlightId: "UAE783-conflict-e2e",
        originCode: "OMDB",
        originCodeIATA: "DXB",
        destinationCode: "DNMM",
        destinationCodeIATA: "LOS",
        scheduledArrival: new Date("2031-06-15T10:00:00.000Z"),
        status: FlightStatus.EN_ROUTE,
        alertId: "998877",
        alertEnabled: true,
      },
    });

    // Chauffeur already has a later booking on car3 from 15:00Z–17:00Z (safe before delay: 12:40Z+2h=14:40Z).
    // A 1-hour flight delay pushes conflictedBooking to 11:40Z–13:40Z (turnaround ends 15:40Z > 15:00Z).
    await factory.createBooking(user2.id, car3.id, {
      startDate: new Date("2031-06-15T15:00:00.000Z"),
      endDate: new Date("2031-06-15T17:00:00.000Z"),
      status: BookingStatus.CONFIRMED,
      paymentStatus: PaymentStatus.PAID,
      chauffeurId: busyChauffeur.id,
    });

    const conflictedBooking = await factory.createBooking(user1.id, car1.id, {
      startDate: new Date("2031-06-15T10:40:00.000Z"),
      endDate: new Date("2031-06-15T12:40:00.000Z"),
      status: BookingStatus.CONFIRMED,
      paymentStatus: PaymentStatus.PAID,
      chauffeurId: busyChauffeur.id,
    });
    await factory.createBookingLeg(conflictedBooking.id, {
      legDate: new Date("2031-06-15T00:00:00.000Z"),
      legStartTime: new Date("2031-06-15T10:40:00.000Z"),
      legEndTime: new Date("2031-06-15T12:40:00.000Z"),
    });
    await databaseService.booking.update({
      where: { id: conflictedBooking.id },
      data: { flightId: flight.id, type: BookingType.AIRPORT_PICKUP },
    });

    const clearBooking = await factory.createBooking(user2.id, car2.id, {
      startDate: new Date("2031-06-15T10:40:00.000Z"),
      endDate: new Date("2031-06-15T12:40:00.000Z"),
      status: BookingStatus.CONFIRMED,
      paymentStatus: PaymentStatus.PAID,
      chauffeurId: freeChauffeur.id,
    });
    await factory.createBookingLeg(clearBooking.id, {
      legDate: new Date("2031-06-15T00:00:00.000Z"),
      legStartTime: new Date("2031-06-15T10:40:00.000Z"),
      legEndTime: new Date("2031-06-15T12:40:00.000Z"),
    });
    await databaseService.booking.update({
      where: { id: clearBooking.id },
      data: { flightId: flight.id, type: BookingType.AIRPORT_PICKUP },
    });

    // Pause the queue and install spies before posting the webhook so the outbox worker cannot race manual assertions.
    const sendEmailSpy = vi
      .spyOn(emailService, "sendEmail")
      .mockResolvedValue({ data: { id: "conflict-email-ok" }, error: null, headers: {} });
    const sendWhatsAppSpy = vi.spyOn(whatsAppService, "sendMessage").mockResolvedValue(undefined);
    await notificationsQueue.pause();
    try {
      const response = await request(app.getHttpServer())
        .post(buildWebhookPath(flight.id))
        .send({
          alert_id: 998877,
          event_code: "change",
          long_description: "EK783 delayed by 60 minutes.",
          short_description: "EK783 delayed",
          summary: "Delay",
          flight: {
            ident: "EK783",
            fa_flight_id: "UAE783-conflict-e2e",
            scheduled_in: "2031-06-15T10:00:00.000Z",
            estimated_in: "2031-06-15T11:00:00.000Z",
            origin: "OMDB",
            origin_iata: "DXB",
            destination: "DNMM",
            destination_iata: "LOS",
          },
        });

      expect(response.status).toBe(HttpStatus.OK);

      const refreshedConflicted = await databaseService.booking.findUniqueOrThrow({
        where: { id: conflictedBooking.id },
      });
      const refreshedClear = await databaseService.booking.findUniqueOrThrow({
        where: { id: clearBooking.id },
      });
      expect(refreshedConflicted.airportScheduleConflictAt).not.toBeNull();
      expect(refreshedConflicted.startDate.toISOString()).toBe("2031-06-15T10:40:00.000Z");
      expect(refreshedClear.airportScheduleConflictAt).toBeNull();
      expect(refreshedClear.startDate.toISOString()).toBe("2031-06-15T11:40:00.000Z");

      const conflictOutboxRows = await databaseService.notificationOutboxEvent.findMany({
        where: {
          bookingId: { in: [conflictedBooking.id, clearBooking.id] },
          dedupeKey: { contains: "airport-schedule-conflict" },
        },
      });
      expect(conflictOutboxRows.length).toBeGreaterThan(0);
      expect(conflictOutboxRows.every((row) => row.bookingId === conflictedBooking.id)).toBe(true);

      await dispatchOutboxEvents(conflictOutboxRows.map((row) => row.id));
      const ownerConflictRow = conflictOutboxRows.find((row) =>
        row.dedupeKey.endsWith(":fleetOwner"),
      );
      expect(ownerConflictRow).toBeDefined();
      const job = await notificationsQueue.getJob(`notification-outbox-${ownerConflictRow?.id}`);
      expect(job).toBeDefined();

      await notificationProcessor.process(job as Job);
      expect(sendEmailSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          to: owner.email,
          html: expect.stringContaining("EK783"),
        }),
      );
      expect(sendWhatsAppSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          to: "+2348011111112",
        }),
      );
    } finally {
      await notificationsQueue.resume();
      sendEmailSpy.mockRestore();
      sendWhatsAppSpy.mockRestore();
    }

    // Reassigning conflictedBooking to a chauffeur busy at the stale 10:40Z window (07:00-09:00Z + 2h buffer)
    // but free at the revised 11:40Z window reconciles its window and clears the conflict.
    const backupChauffeur = await factory.createChauffeur({
      phoneNumber: "+2348022222229",
      fleetOwnerId: owner.id,
    });
    await databaseService.user.update({
      where: { id: backupChauffeur.id },
      data: { chauffeurApprovalStatus: ChauffeurApprovalStatus.APPROVED },
    });
    const backupCar = await factory.createCar(owner.id);
    await factory.createBooking(user2.id, backupCar.id, {
      startDate: new Date("2031-06-15T07:00:00.000Z"),
      endDate: new Date("2031-06-15T09:00:00.000Z"),
      status: BookingStatus.CONFIRMED,
      paymentStatus: PaymentStatus.PAID,
      chauffeurId: backupChauffeur.id,
    });
    const bookingUpdateService = app.get(BookingUpdateService);
    await bookingUpdateService.assignChauffeur(conflictedBooking.id, owner.id, backupChauffeur.id);

    const reconciled = await databaseService.booking.findUniqueOrThrow({
      where: { id: conflictedBooking.id },
    });
    expect(reconciled.chauffeurId).toBe(backupChauffeur.id);
    expect(reconciled.airportScheduleConflictAt).toBeNull();
    expect(reconciled.startDate.toISOString()).toBe("2031-06-15T11:40:00.000Z");

    // Stale activation job carrying the old 10:40Z pickup time must not activate early.
    const staleActivation = await statusChangeService.activateAirportBooking(
      conflictedBooking.id,
      "2031-06-15T10:40:00.000Z",
    );
    expect(staleActivation).toContain("Skipped airport activation");
  }, 60_000);

  it("blocks airport booking auto-activation when a change webhook marks the flight cancelled", async () => {
    const user = await factory.createUser({ email: uniqueEmail("cancel-act-user") });
    const owner = await factory.createFleetOwner();
    const chauffeur = await factory.createChauffeur();
    const car = await factory.createCar(owner.id);

    const flight = await databaseService.flight.create({
      data: {
        flightNumber: "LH568",
        flightDate: new Date("2031-07-01"),
        flightAwareFlightId: "DLH568-cancel-e2e",
        originCode: "EDDF",
        originCodeIATA: "FRA",
        destinationCode: "DNMM",
        destinationCodeIATA: "LOS",
        scheduledArrival: new Date("2031-07-01T18:00:00.000Z"),
        status: FlightStatus.SCHEDULED,
        alertId: "554433",
        alertEnabled: true,
      },
    });

    const booking = await factory.createBooking(user.id, car.id, {
      startDate: new Date("2031-07-01T18:40:00.000Z"),
      endDate: new Date("2031-07-01T20:40:00.000Z"),
      status: BookingStatus.CONFIRMED,
      paymentStatus: PaymentStatus.PAID,
      chauffeurId: chauffeur.id,
    });
    await databaseService.booking.update({
      where: { id: booking.id },
      data: { flightId: flight.id, type: BookingType.AIRPORT_PICKUP },
    });

    const webhookRes = await request(app.getHttpServer())
      .post(buildWebhookPath(flight.id))
      .send({
        alert_id: 554433,
        event_code: "change",
        long_description: "LH568 cancelled.",
        short_description: "LH568 cancelled",
        summary: "Cancelled",
        flight: {
          ident: "LH568",
          fa_flight_id: "DLH568-cancel-e2e",
          cancelled: true,
          origin: "EDDF",
          destination: "DNMM",
        },
      });
    expect(webhookRes.status).toBe(HttpStatus.OK);
    expect(webhookRes.body.newStatus).toBe("CANCELLED");

    const activationResult = await statusChangeService.activateAirportBooking(booking.id);
    expect(activationResult).toContain("Skipped airport activation");

    const unchanged = await databaseService.booking.findUniqueOrThrow({
      where: { id: booking.id },
    });
    expect(unchanged.status).toBe(BookingStatus.CONFIRMED);
    expect(unchanged.completionTokenHash).toBeNull();
  });

  it("disables the FlightAware alert when the last active paid airport booking is cancelled", async () => {
    const user = await factory.createUser({ email: uniqueEmail("cancel-alert-user") });
    const owner = await factory.createFleetOwner();
    const car = await factory.createCar(owner.id);

    const futureStart = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000);
    const futureEnd = new Date(futureStart.getTime() + 2 * 60 * 60 * 1000);
    const flight = await databaseService.flight.create({
      data: {
        flightNumber: "AF149",
        flightDate: new Date(futureStart.toISOString().slice(0, 10)),
        flightAwareFlightId: `AFR149-${randomUUID()}`,
        originCode: "LFPG",
        originCodeIATA: "CDG",
        destinationCode: "DNMM",
        destinationCodeIATA: "LOS",
        scheduledDeparture: new Date(futureStart.getTime() - 7 * 60 * 60 * 1000),
        scheduledArrival: new Date(futureStart.getTime() - 40 * 60 * 1000),
        status: FlightStatus.SCHEDULED,
        alertId: `alert-cancel-${randomUUID().slice(0, 8)}`,
        alertEnabled: true,
      },
    });

    const booking = await factory.createBooking(user.id, car.id, {
      startDate: futureStart,
      endDate: futureEnd,
      status: BookingStatus.CONFIRMED,
      paymentStatus: PaymentStatus.PAID,
    });
    await databaseService.booking.update({
      where: { id: booking.id },
      data: { flightId: flight.id, type: BookingType.AIRPORT_PICKUP },
    });

    const disableSpy = vi
      .spyOn(flightAwareAlertService, "disableFlightAlert")
      .mockResolvedValue(undefined);
    try {
      await bookingCancellationService.cancelBooking(booking.id, user.id, "Trip postponed");
      expect(disableSpy).toHaveBeenCalledWith(flight.alertId);
    } finally {
      disableSpy.mockRestore();
    }

    const updatedFlight = await databaseService.flight.findUniqueOrThrow({
      where: { id: flight.id },
    });
    expect(updatedFlight.alertEnabled).toBe(false);
    expect(updatedFlight.alertDisabledAt).not.toBeNull();
  });

  it("suppresses reconciliation after a permanent 422 alert error until alert parameters change", async () => {
    const user = await factory.createUser({ email: uniqueEmail("perm-fail-user") });
    const owner = await factory.createFleetOwner();
    const car = await factory.createCar(owner.id);

    const departure = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const arrival = new Date(departure.getTime() + 6 * 60 * 60 * 1000);
    const flight = await databaseService.flight.create({
      data: {
        flightNumber: "BA99",
        flightDate: new Date(departure.toISOString().slice(0, 10)),
        flightAwareFlightId: `BAW99-${randomUUID()}`,
        originCode: "EGLL",
        originCodeIATA: "LHR",
        originTimezone: "Europe/London",
        destinationCode: "DNMM",
        destinationCodeIATA: "LOS",
        scheduledDeparture: departure,
        scheduledArrival: arrival,
        status: FlightStatus.SCHEDULED,
        alertEnabled: false,
      },
    });
    const booking = await factory.createBooking(user.id, car.id, {
      startDate: new Date(arrival.getTime() + 40 * 60 * 1000),
      endDate: new Date(arrival.getTime() + 160 * 60 * 1000),
      status: BookingStatus.CONFIRMED,
      paymentStatus: PaymentStatus.PAID,
    });

    const httpClient = (
      flightAwareAlertService as unknown as {
        httpClient: { post: (...args: unknown[]) => Promise<unknown> };
      }
    ).httpClient;
    const postSpy = vi.spyOn(httpClient, "post").mockRejectedValueOnce({
      isAxiosError: true,
      message: "Unprocessable Entity",
      response: { status: HttpStatus.UNPROCESSABLE_ENTITY, data: { detail: "Invalid ident" } },
    });
    const alertQueue = app.get<Queue>(getQueueToken(FLIGHT_ALERTS_QUEUE));
    const addSpy = vi.spyOn(alertQueue, "add").mockResolvedValue({ id: "reconcile-job" } as Job);
    const scheduler = app.get(FlightAwareAlertScheduler);

    try {
      await databaseService.booking.update({
        where: { id: booking.id },
        data: { flightId: flight.id, type: BookingType.AIRPORT_PICKUP },
      });

      await expect(
        flightAwareAlertService.getOrCreateFlightAlert(flight.id, {
          flightNumber: flight.flightNumber,
          departureTime: departure,
          originCode: flight.originCode,
          originTimezone: flight.originTimezone ?? undefined,
          destinationCode: flight.destinationCode,
          destinationIATA: flight.destinationCodeIATA ?? undefined,
        }),
      ).rejects.toThrow("422");

      // Backdate alertLastAttemptAt past the 15-minute backoff so scheduler sees the row.
      await databaseService.flight.update({
        where: { id: flight.id },
        data: { alertLastAttemptAt: new Date(Date.now() - 20 * 60 * 1000) },
      });

      addSpy.mockClear();
      await scheduler.reconcileMissingAlerts();
      expect(addSpy).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ flightId: flight.id }),
        expect.anything(),
      );

      // Once alert parameters change (e.g. scheduledDeparture updated), reconciliation resumes.
      await databaseService.flight.update({
        where: { id: flight.id },
        data: { scheduledDeparture: new Date(departure.getTime() + 60 * 60 * 1000) },
      });
      await scheduler.reconcileMissingAlerts();
      expect(addSpy).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ flightId: flight.id }),
        expect.anything(),
      );
    } finally {
      postSpy.mockRestore();
      addSpy.mockRestore();
    }
  });

  it("delivers email and WhatsApp flight disruption alerts to both signed-in and guest customers", async () => {
    const signedInUser = await factory.createUser({
      email: uniqueEmail("disrupt-signedin"),
      phoneNumber: "+2348033333301",
    });
    const owner = await factory.createFleetOwner({ phoneNumber: "+2348033333302" });
    const car1 = await factory.createCar(owner.id);
    const car2 = await factory.createCar(owner.id);

    const flight = await databaseService.flight.create({
      data: {
        flightNumber: "VS411",
        flightDate: new Date("2031-08-10"),
        flightAwareFlightId: "VIR411-disrupt-e2e",
        originCode: "EGLL",
        originCodeIATA: "LHR",
        destinationCode: "DNMM",
        destinationCodeIATA: "LOS",
        scheduledArrival: new Date("2031-08-10T16:00:00.000Z"),
        status: FlightStatus.EN_ROUTE,
        alertId: "776655",
        alertEnabled: true,
      },
    });

    const signedInBooking = await factory.createBooking(signedInUser.id, car1.id, {
      startDate: new Date("2031-08-10T16:40:00.000Z"),
      endDate: new Date("2031-08-10T18:40:00.000Z"),
      status: BookingStatus.CONFIRMED,
      paymentStatus: PaymentStatus.PAID,
    });
    await databaseService.booking.update({
      where: { id: signedInBooking.id },
      data: { flightId: flight.id, type: BookingType.AIRPORT_PICKUP },
    });

    const guestEmail = uniqueEmail("disrupt-guest");
    const guestBooking = await databaseService.booking.create({
      data: {
        bookingReference: `GUEST-${randomUUID().slice(0, 8)}`,
        carId: car2.id,
        userId: null,
        guestUser: {
          name: "Tunde Guest",
          email: guestEmail,
          phoneNumber: "+2348033333309",
        },
        type: BookingType.AIRPORT_PICKUP,
        status: BookingStatus.CONFIRMED,
        paymentStatus: PaymentStatus.PAID,
        startDate: new Date("2031-08-10T16:40:00.000Z"),
        endDate: new Date("2031-08-10T18:40:00.000Z"),
        pickupLocation: "Murtala Muhammed International Airport",
        returnLocation: "Ikoyi, Lagos",
        totalAmount: 120000,
        flightId: flight.id,
        flightNumber: "VS411",
      },
    });

    const webhookRes = await request(app.getHttpServer())
      .post(buildWebhookPath(flight.id))
      .send({
        alert_id: 776655,
        event_code: "cancelled",
        long_description: "VS411 cancelled.",
        short_description: "VS411 cancelled",
        summary: "Cancelled",
        flight: {
          ident: "VS411",
          fa_flight_id: "VIR411-disrupt-e2e",
          cancelled: true,
          origin: "EGLL",
          origin_iata: "LHR",
          destination: "DNMM",
          destination_iata: "LOS",
        },
      });
    expect(webhookRes.status).toBe(HttpStatus.OK);

    const customerOutboxRows = await databaseService.notificationOutboxEvent.findMany({
      where: {
        bookingId: { in: [signedInBooking.id, guestBooking.id] },
        dedupeKey: { endsWith: ":client" },
      },
    });
    expect(customerOutboxRows).toHaveLength(2);

    const sendEmailSpy = vi
      .spyOn(emailService, "sendEmail")
      .mockResolvedValue({ data: { id: "customer-flight-email" }, error: null, headers: {} });
    const sendWhatsAppSpy = vi.spyOn(whatsAppService, "sendMessage").mockResolvedValue(undefined);
    await notificationsQueue.pause();
    try {
      await dispatchOutboxEvents(customerOutboxRows.map((row) => row.id));
      for (const row of customerOutboxRows) {
        const job = await notificationsQueue.getJob(`notification-outbox-${row.id}`);
        expect(job).toBeDefined();
        await notificationProcessor.process(job as Job);
      }

      expect(sendEmailSpy).toHaveBeenCalledWith(
        expect.objectContaining({ to: signedInUser.email, html: expect.stringContaining("VS411") }),
      );
      expect(sendEmailSpy).toHaveBeenCalledWith(
        expect.objectContaining({ to: guestEmail, html: expect.stringContaining("VS411") }),
      );
      expect(sendWhatsAppSpy).toHaveBeenCalledWith(
        expect.objectContaining({ to: "+2348033333301" }),
      );
      expect(sendWhatsAppSpy).toHaveBeenCalledWith(
        expect.objectContaining({ to: "+2348033333309" }),
      );
    } finally {
      await notificationsQueue.resume();
      sendEmailSpy.mockRestore();
      sendWhatsAppSpy.mockRestore();
    }

    const signedInInbox = await databaseService.notificationInbox.count({
      where: { userId: signedInUser.id },
    });
    expect(signedInInbox).toBeGreaterThan(0);
  }, 60_000);

  it("alerts fleet owner and chauffeur on minutes_out without spamming customer, and skips start reminders for cancelled flights", async () => {
    const user = await factory.createUser({ email: uniqueEmail("eta-user") });
    const owner = await factory.createFleetOwner({ phoneNumber: "+2348044444401" });
    const chauffeur = await factory.createChauffeur({ phoneNumber: "+2348044444402" });
    const car = await factory.createCar(owner.id);

    const soonStart = new Date(Date.now() + 30 * 60 * 1000);
    const soonEnd = new Date(soonStart.getTime() + 90 * 60 * 1000);

    const flight = await databaseService.flight.create({
      data: {
        flightNumber: "QR1405",
        flightDate: new Date(soonStart.toISOString().slice(0, 10)),
        flightAwareFlightId: `QTR1405-eta-${randomUUID()}`,
        originCode: "OTHH",
        originCodeIATA: "DOH",
        destinationCode: "DNMM",
        destinationCodeIATA: "LOS",
        scheduledArrival: new Date(soonStart.getTime() - 40 * 60 * 1000),
        status: FlightStatus.EN_ROUTE,
        alertId: "665544",
        alertEnabled: true,
      },
    });

    const booking = await factory.createBooking(user.id, car.id, {
      startDate: soonStart,
      endDate: soonEnd,
      status: BookingStatus.CONFIRMED,
      paymentStatus: PaymentStatus.PAID,
      chauffeurId: chauffeur.id,
    });
    await factory.createBookingLeg(booking.id, {
      legDate: startOfDay(new Date()),
      legStartTime: soonStart,
      legEndTime: soonEnd,
    });
    await databaseService.booking.update({
      where: { id: booking.id },
      data: { flightId: flight.id, type: BookingType.AIRPORT_PICKUP },
    });

    const etaRes = await request(app.getHttpServer())
      .post(buildWebhookPath(flight.id))
      .send({
        alert_id: 665544,
        event_code: "minutes_out",
        long_description: "QR1405 is 60 minutes from landing.",
        short_description: "QR1405 landing soon",
        summary: "60 minutes out",
        flight: {
          ident: "QR1405",
          fa_flight_id: flight.flightAwareFlightId,
          estimated_in: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
          origin: "OTHH",
          origin_iata: "DOH",
          destination: "DNMM",
          destination_iata: "LOS",
        },
      });
    expect(etaRes.status).toBe(HttpStatus.OK);

    const etaOutbox = await databaseService.notificationOutboxEvent.findMany({
      where: {
        bookingId: booking.id,
        dedupeKey: { contains: "flight-approaching" },
      },
    });
    expect(etaOutbox).toHaveLength(2);
    expect(etaOutbox.some((row) => row.dedupeKey.endsWith(":fleetOwner"))).toBe(true);
    expect(etaOutbox.some((row) => row.dedupeKey.endsWith(":chauffeur"))).toBe(true);
    expect(etaOutbox.some((row) => row.dedupeKey.endsWith(":client"))).toBe(false);

    // Positive control: while EN_ROUTE and within the 1-hour window, start reminders fire.
    const reminderService = app.get(ReminderService);
    const todayStart = startOfDay(new Date());
    await databaseService.bookingLeg.updateMany({
      where: { bookingId: booking.id },
      data: { legDate: todayStart, legStartTime: soonStart, legEndTime: soonEnd },
    });
    await reminderService.sendBookingStartReminders();
    const enRouteReminderOutbox = await databaseService.notificationOutboxEvent.findMany({
      where: {
        bookingId: booking.id,
        dedupeKey: { contains: "booking-reminder" },
      },
    });
    expect(enRouteReminderOutbox.length).toBeGreaterThan(0);

    // Negative control: once CANCELLED, start reminders skip this booking (even with a fresh updatedAt).
    await databaseService.notificationOutboxEvent.deleteMany({
      where: {
        bookingId: booking.id,
        dedupeKey: { contains: "booking-reminder" },
      },
    });
    await databaseService.flight.update({
      where: { id: flight.id },
      data: { status: FlightStatus.CANCELLED },
    });
    await databaseService.bookingLeg.updateMany({
      where: { bookingId: booking.id },
      data: {
        legDate: todayStart,
        legStartTime: new Date(soonStart.getTime() + 1000),
        legEndTime: soonEnd,
      },
    });
    await reminderService.sendBookingStartReminders();
    const startReminderOutbox = await databaseService.notificationOutboxEvent.findMany({
      where: {
        bookingId: booking.id,
        dedupeKey: { contains: "booking-reminder" },
      },
    });
    expect(startReminderOutbox).toHaveLength(0);
  }, 60_000);
});
