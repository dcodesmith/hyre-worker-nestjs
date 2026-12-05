import { HttpStatus, type INestApplication } from "@nestjs/common";
import { Test, type TestingModule } from "@nestjs/testing";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AppModule } from "../src/app.module";
import { AuthEmailService } from "../src/modules/auth/auth-email.service";
import { DatabaseService } from "../src/modules/database/database.service";
import { REFERRAL_THROTTLE_CONFIG } from "../src/modules/referral/referral-throttling.config";
import { TestDataFactory, uniqueEmail } from "./helpers";

describe("Referrals E2E Tests", () => {
  let app: INestApplication;
  let databaseService: DatabaseService;
  let factory: TestDataFactory;
  let userCookie: string;
  let userId: string;

  beforeAll(async () => {
    const mockSendOtpEmail = vi.fn().mockResolvedValue(undefined);

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(AuthEmailService)
      .useValue({ sendOTPEmail: mockSendOtpEmail })
      .compile();

    app = moduleFixture.createNestApplication({ logger: false });

    databaseService = app.get(DatabaseService);
    factory = new TestDataFactory(databaseService, app);

    await app.init();

    const auth = await factory.authenticateAndGetUser(uniqueEmail("referral-user"), "user");
    userCookie = auth.cookie;
    userId = auth.user.id;
  });

  beforeEach(async () => {
    await factory.clearRateLimits();
  });

  afterAll(async () => {
    await app.close();
  });

  describe("GET /api/referrals/validate/:code", () => {
    it("requires authentication", async () => {
      const response = await request(app.getHttpServer()).get("/api/referrals/validate/ABCD1234");

      expect(response.status).toBe(HttpStatus.UNAUTHORIZED);
    });

    it("returns 429 after exceeding validation attempts from same IP", async () => {
      let response: request.Response | undefined;
      const maxAttempts = REFERRAL_THROTTLE_CONFIG.userLimit + 5;

      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        response = await request(app.getHttpServer())
          .get("/api/referrals/validate/INVAL123")
          .set("Cookie", userCookie)
          .set("fly-client-ip", "10.10.10.10");

        if (response.status === HttpStatus.TOO_MANY_REQUESTS) {
          break;
        }
      }

      expect(response?.status).toBe(HttpStatus.TOO_MANY_REQUESTS);
      expect(response.body.detail).toBe("Too many validation attempts. Please try again later.");
      expect(response.headers["retry-after"]).toBeDefined();
      expect(response.headers["ratelimit-limit"]).toBe(String(REFERRAL_THROTTLE_CONFIG.userLimit));
      expect(response.headers["ratelimit-remaining"]).toBe("0");
      expect(response.headers["ratelimit-policy"]).toBe(
        `${REFERRAL_THROTTLE_CONFIG.userLimit};w=${REFERRAL_THROTTLE_CONFIG.ttlSeconds}`,
      );
    });

    it("returns valid payload for an existing referral code", async () => {
      await factory.enableReferralProgram();
      const program = await databaseService.referralProgram.findUnique({
        where: { id: "default" },
      });
      expect(program?.status).toBe("ACTIVE");

      const freshAuth = await factory.authenticateAndGetUser(
        uniqueEmail("referral-validate"),
        "user",
      );

      await databaseService.user.update({
        where: { id: freshAuth.user.id },
        data: { referralCode: "VALIDR01" },
      });

      const response = await request(app.getHttpServer())
        .get("/api/referrals/validate/VALIDR01")
        .set("Cookie", userCookie)
        .set("fly-client-ip", "10.10.10.11");

      expect(response.status).toBe(HttpStatus.OK);
      expect(response.body.valid).toBe(true);
      expect(response.body.referrer.name).toBeDefined();
      expect(response.body.message).toBe("Valid referral code.");

      const selfResponse = await request(app.getHttpServer())
        .get("/api/referrals/validate/VALIDR01")
        .set("Cookie", freshAuth.cookie)
        .set("fly-client-ip", "10.10.10.12")
        .query({ email: uniqueEmail("referral-validate-new") });

      expect(selfResponse.status).toBe(HttpStatus.BAD_REQUEST);
    });
  });

  describe("GET /api/referrals/eligibility", () => {
    it("requires authentication", async () => {
      const response = await request(app.getHttpServer()).get(
        "/api/referrals/eligibility?amount=50000&type=DAY",
      );

      expect(response.status).toBe(HttpStatus.UNAUTHORIZED);
    });
  });

  describe("GET /api/referrals/user", () => {
    it("returns referral user summary payload", async () => {
      await databaseService.user.update({
        where: { id: userId },
        data: {
          referralCode: "USRREF01",
          referralDiscountUsed: false,
          referralSignupAt: new Date("2030-01-01T00:00:00.000Z"),
        },
      });

      const referredUser = await factory.createUser();
      await databaseService.user.update({
        where: { id: referredUser.id },
        data: {
          referredByUserId: userId,
        },
      });

      const booking = await factory.createBookingWithDependencies(referredUser.id, {
        booking: { status: "COMPLETED", paymentStatus: "PAID" },
      });

      await databaseService.referralReward.create({
        data: {
          referrerUserId: userId,
          refereeUserId: referredUser.id,
          bookingId: booking.id,
          amount: 1200,
          status: "RELEASED",
          processedAt: new Date(),
        },
      });

      await databaseService.userReferralStats.upsert({
        where: { userId },
        create: {
          userId,
          totalReferrals: 1,
          totalRewardsGranted: 1200,
          totalRewardsPending: 0,
        },
        update: {
          totalReferrals: 1,
          totalRewardsGranted: 1200,
          totalRewardsPending: 0,
        },
      });

      const paidBooking = await factory.createBookingWithDependencies(userId, {
        booking: { paymentStatus: "PAID", status: "COMPLETED" },
      });
      await databaseService.booking.update({
        where: { id: paidBooking.id },
        data: { referralCreditsUsed: 200 },
      });

      const unpaidBooking = await factory.createBookingWithDependencies(userId, {
        booking: { paymentStatus: "UNPAID", status: "PENDING" },
      });
      await databaseService.booking.update({
        where: { id: unpaidBooking.id },
        data: { referralCreditsReserved: 100 },
      });

      const response = await request(app.getHttpServer())
        .get("/api/referrals/user")
        .set("Cookie", userCookie);

      expect(response.status).toBe(HttpStatus.OK);
      expect(response.body.referralCode).toBe("USRREF01");
      expect(response.body.shareLink).toContain("/auth?ref=USRREF01");
      expect(response.body.stats.totalEarned).toBe(1200);
      expect(response.body.stats.totalUsed).toBe(200);
      expect(response.body.stats.availableCredits).toBe(900);
      expect(Array.isArray(response.body.referrals)).toBe(true);
      expect(Array.isArray(response.body.rewards)).toBe(true);
    });
  });
});
