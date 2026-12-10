import { HttpStatus, type INestApplication } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Test, type TestingModule } from "@nestjs/testing";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AppModule } from "../src/app.module";
import { type EnvConfig, validateEnvironment } from "../src/config/env.config";
import { AuthEmailService } from "../src/modules/auth/auth-email.service";
import { DatabaseService } from "../src/modules/database/database.service";
import { TestDataFactory, uniqueEmail } from "./helpers";

const REVIEWER_EMAIL = "reviewer-e2e@tripdly.com";
const REVIEWER_EMAIL_RAW = "  Reviewer-E2E@Tripdly.com  ";
const REVIEWER_OTP = "042917";
const TRUSTED_WEB_ORIGIN = "http://localhost:5173";

function createTestConfigService(overrides: {
  APP_REVIEW_EMAIL?: string;
  APP_REVIEW_OTP?: string;
}): ConfigService<EnvConfig> {
  const env: Record<string, string | undefined> = { ...process.env };
  delete env.APP_REVIEW_EMAIL;
  delete env.APP_REVIEW_OTP;
  if (overrides.APP_REVIEW_EMAIL !== undefined) {
    env.APP_REVIEW_EMAIL = overrides.APP_REVIEW_EMAIL;
  }
  if (overrides.APP_REVIEW_OTP !== undefined) {
    env.APP_REVIEW_OTP = overrides.APP_REVIEW_OTP;
  }
  const validated = validateEnvironment(env);
  const configService = new ConfigService<EnvConfig>(validated);
  Reflect.set(configService, "skipProcessEnv", true);
  return configService;
}

describe("Reviewer Static OTP Auth (e2e)", () => {
  describe("when APP_REVIEW_EMAIL and APP_REVIEW_OTP are configured", () => {
    let app: INestApplication;
    let databaseService: DatabaseService;
    let factory: TestDataFactory;
    let mockSendOTPEmail: ReturnType<typeof vi.fn>;

    beforeAll(async () => {
      mockSendOTPEmail = vi.fn().mockResolvedValue(undefined);
      const configService = createTestConfigService({
        APP_REVIEW_EMAIL: REVIEWER_EMAIL_RAW,
        APP_REVIEW_OTP: REVIEWER_OTP,
      });

      const moduleFixture: TestingModule = await Test.createTestingModule({
        imports: [AppModule],
      })
        .overrideProvider(ConfigService)
        .useValue(configService)
        .overrideProvider(AuthEmailService)
        .useValue({ sendOTPEmail: mockSendOTPEmail })
        .compile();

      app = moduleFixture.createNestApplication({ logger: false });
      databaseService = app.get(DatabaseService);
      factory = new TestDataFactory(databaseService, app);
      await app.init();
      await factory.clearRateLimits();
    });

    beforeEach(async () => {
      mockSendOTPEmail.mockClear();
      await factory.clearRateLimits();
      await databaseService.verification.deleteMany({
        where: { identifier: { contains: REVIEWER_EMAIL } },
      });
      await databaseService.user.deleteMany({
        where: { email: REVIEWER_EMAIL },
      });
    });

    afterAll(async () => {
      await app.close();
    });

    it("signs in the configured reviewer email (case-insensitive) with static OTP without sending real email", async () => {
      const sendResponse = await request(app.getHttpServer())
        .post("/api/auth/email-otp/send-verification-otp")
        .set("X-Client-Type", "mobile")
        .send({ email: REVIEWER_EMAIL.toUpperCase(), type: "sign-in" });

      expect(sendResponse.status).toBe(HttpStatus.OK);
      expect(sendResponse.body).toEqual({ success: true });
      expect(mockSendOTPEmail).not.toHaveBeenCalled();

      const verifyResponse = await request(app.getHttpServer())
        .post("/api/auth/sign-in/email-otp")
        .set("X-Client-Type", "mobile")
        .send({ email: REVIEWER_EMAIL, otp: REVIEWER_OTP });

      expect(verifyResponse.status).toBe(HttpStatus.OK);
      expect(verifyResponse.body.user?.email).toBe(REVIEWER_EMAIL);
      expect(verifyResponse.body.user?.roles).toContain("user");
      expect(verifyResponse.body.token).toEqual(expect.any(String));

      const cookies = verifyResponse.headers["set-cookie"];
      expect(cookies).toBeDefined();
      const sessionCookie = Array.isArray(cookies) ? cookies.join("; ") : cookies;

      const sessionResponse = await request(app.getHttpServer())
        .get("/auth/session")
        .set("Cookie", sessionCookie);

      expect(sessionResponse.status).toBe(HttpStatus.OK);
      expect(sessionResponse.body.user?.email).toBe(REVIEWER_EMAIL);
      expect(sessionResponse.body.user?.roles).toContain("user");
    });

    it("rejects wrong OTP for the configured reviewer email", async () => {
      const sendResponse = await request(app.getHttpServer())
        .post("/api/auth/email-otp/send-verification-otp")
        .set("X-Client-Type", "mobile")
        .send({ email: REVIEWER_EMAIL, type: "sign-in" });

      expect(sendResponse.status).toBe(HttpStatus.OK);
      expect(mockSendOTPEmail).not.toHaveBeenCalled();

      const verifyResponse = await request(app.getHttpServer())
        .post("/api/auth/sign-in/email-otp")
        .set("X-Client-Type", "mobile")
        .send({ email: REVIEWER_EMAIL, otp: "999999" });

      expect(verifyResponse.status).toBe(HttpStatus.BAD_REQUEST);
      expect(verifyResponse.body).toEqual({ code: "INVALID_OTP", message: "Invalid OTP" });
    });

    it("rejects redeeming static reviewer OTP as fleetOwner for a new reviewer account", async () => {
      const sendResponse = await request(app.getHttpServer())
        .post("/api/auth/email-otp/send-verification-otp")
        .set("X-Client-Type", "mobile")
        .send({ email: REVIEWER_EMAIL, type: "sign-in" });

      expect(sendResponse.status).toBe(HttpStatus.OK);
      expect(mockSendOTPEmail).not.toHaveBeenCalled();

      const verifyResponse = await request(app.getHttpServer())
        .post("/api/auth/sign-in/email-otp")
        .set("Origin", TRUSTED_WEB_ORIGIN)
        .set("Referer", `${TRUSTED_WEB_ORIGIN}/fleet-owner/login`)
        .send({ email: REVIEWER_EMAIL, otp: REVIEWER_OTP, role: "fleetOwner" });

      expect(verifyResponse.status).toBe(HttpStatus.BAD_REQUEST);
      expect(verifyResponse.body).toEqual({ code: "INVALID_OTP", message: "Invalid OTP" });

      const createdUser = await databaseService.user.findUnique({
        where: { email: REVIEWER_EMAIL },
      });
      expect(createdUser).toBeNull();
    });

    it("blocks static reviewer OTP for a dual-role [user, admin] account even when requesting as user, while allowing ordinary emailed OTP sign-in", async () => {
      await factory.createUser({
        email: REVIEWER_EMAIL,
        name: "Reviewer Dual Role",
        roles: ["user", "admin"],
      });

      const sendUserResponse = await request(app.getHttpServer())
        .post("/api/auth/email-otp/send-verification-otp")
        .set("X-Client-Type", "mobile")
        .send({ email: REVIEWER_EMAIL, type: "sign-in" });

      expect(sendUserResponse.status).toBe(HttpStatus.OK);
      expect(mockSendOTPEmail).toHaveBeenCalledTimes(1);
      expect(mockSendOTPEmail).toHaveBeenCalledWith(
        REVIEWER_EMAIL,
        expect.stringMatching(/^\d{6}$/),
      );

      const userOtp = mockSendOTPEmail.mock.calls[0]?.[1] as string;
      expect(userOtp).not.toBe(REVIEWER_OTP);

      const userStaticRedeem = await request(app.getHttpServer())
        .post("/api/auth/sign-in/email-otp")
        .set("X-Client-Type", "mobile")
        .send({ email: REVIEWER_EMAIL, otp: REVIEWER_OTP });

      expect(userStaticRedeem.status).toBe(HttpStatus.BAD_REQUEST);
      expect(userStaticRedeem.body).toEqual({ code: "INVALID_OTP", message: "Invalid OTP" });

      const adminStaticRedeem = await request(app.getHttpServer())
        .post("/api/auth/sign-in/email-otp")
        .set("Origin", TRUSTED_WEB_ORIGIN)
        .set("Referer", `${TRUSTED_WEB_ORIGIN}/admin/login`)
        .send({ email: REVIEWER_EMAIL, otp: REVIEWER_OTP, role: "admin" });

      expect(adminStaticRedeem.status).toBe(HttpStatus.BAD_REQUEST);
      expect(adminStaticRedeem.body).toEqual({ code: "INVALID_OTP", message: "Invalid OTP" });

      const userVerifyResponse = await request(app.getHttpServer())
        .post("/api/auth/sign-in/email-otp")
        .set("X-Client-Type", "mobile")
        .send({ email: REVIEWER_EMAIL, otp: userOtp });

      expect(userVerifyResponse.status).toBe(HttpStatus.OK);
      expect(userVerifyResponse.body.user?.email).toBe(REVIEWER_EMAIL);

      mockSendOTPEmail.mockClear();

      const sendAdminResponse = await request(app.getHttpServer())
        .post("/api/auth/email-otp/send-verification-otp")
        .set("Origin", TRUSTED_WEB_ORIGIN)
        .set("Referer", `${TRUSTED_WEB_ORIGIN}/admin/login`)
        .send({ email: REVIEWER_EMAIL, type: "sign-in", role: "admin" });

      expect(sendAdminResponse.status).toBe(HttpStatus.OK);
      expect(mockSendOTPEmail).toHaveBeenCalledTimes(1);
      expect(mockSendOTPEmail).toHaveBeenCalledWith(
        REVIEWER_EMAIL,
        expect.stringMatching(/^\d{6}$/),
      );

      const adminOtp = mockSendOTPEmail.mock.calls[0]?.[1] as string;
      expect(adminOtp).not.toBe(REVIEWER_OTP);

      const adminVerifyResponse = await request(app.getHttpServer())
        .post("/api/auth/sign-in/email-otp")
        .set("Origin", TRUSTED_WEB_ORIGIN)
        .set("Referer", `${TRUSTED_WEB_ORIGIN}/admin/login`)
        .send({ email: REVIEWER_EMAIL, otp: adminOtp, role: "admin" });

      expect(adminVerifyResponse.status).toBe(HttpStatus.OK);
      expect(adminVerifyResponse.body.user?.email).toBe(REVIEWER_EMAIL);
      expect(adminVerifyResponse.body.user?.roles).toContain("admin");
    });

    it("blocks static reviewer OTP for a dual-role [user, fleetOwner] account even when requesting as user", async () => {
      await factory.createUser({
        email: REVIEWER_EMAIL,
        name: "Reviewer Fleet Owner",
        roles: ["user", "fleetOwner"],
      });

      const sendResponse = await request(app.getHttpServer())
        .post("/api/auth/email-otp/send-verification-otp")
        .set("X-Client-Type", "mobile")
        .send({ email: REVIEWER_EMAIL, type: "sign-in" });

      expect(sendResponse.status).toBe(HttpStatus.OK);
      expect(mockSendOTPEmail).toHaveBeenCalledTimes(1);

      const issuedOtp = mockSendOTPEmail.mock.calls[0]?.[1] as string;
      expect(issuedOtp).not.toBe(REVIEWER_OTP);

      const staticRedeem = await request(app.getHttpServer())
        .post("/api/auth/sign-in/email-otp")
        .set("X-Client-Type", "mobile")
        .send({ email: REVIEWER_EMAIL, otp: REVIEWER_OTP });

      expect(staticRedeem.status).toBe(HttpStatus.BAD_REQUEST);
      expect(staticRedeem.body).toEqual({ code: "INVALID_OTP", message: "Invalid OTP" });

      const validRedeem = await request(app.getHttpServer())
        .post("/api/auth/sign-in/email-otp")
        .set("X-Client-Type", "mobile")
        .send({ email: REVIEWER_EMAIL, otp: issuedOtp });

      expect(validRedeem.status).toBe(HttpStatus.OK);
      expect(validRedeem.body.user?.email).toBe(REVIEWER_EMAIL);
    });

    it("rejects redeeming an already-issued static reviewer OTP as user if an excluded role is added before redemption", async () => {
      await factory.createUser({
        email: REVIEWER_EMAIL,
        name: "Reviewer User Only",
        roles: ["user"],
      });

      const sendResponse = await request(app.getHttpServer())
        .post("/api/auth/email-otp/send-verification-otp")
        .set("X-Client-Type", "mobile")
        .send({ email: REVIEWER_EMAIL, type: "sign-in" });

      expect(sendResponse.status).toBe(HttpStatus.OK);
      expect(mockSendOTPEmail).not.toHaveBeenCalled();

      await databaseService.user.update({
        where: { email: REVIEWER_EMAIL },
        data: { roles: { connect: { name: "admin" } } },
      });

      const redeemResponse = await request(app.getHttpServer())
        .post("/api/auth/sign-in/email-otp")
        .set("X-Client-Type", "mobile")
        .send({ email: REVIEWER_EMAIL, otp: REVIEWER_OTP });

      expect(redeemResponse.status).toBe(HttpStatus.BAD_REQUEST);
      expect(redeemResponse.body).toEqual({ code: "INVALID_OTP", message: "Invalid OTP" });
    });

    it("keeps non-reviewer emails unaffected: sends real OTP email and rejects APP_REVIEW_OTP", async () => {
      const otherEmail = uniqueEmail("non-reviewer");

      const sendResponse = await request(app.getHttpServer())
        .post("/api/auth/email-otp/send-verification-otp")
        .set("X-Client-Type", "mobile")
        .send({ email: otherEmail, type: "sign-in" });

      expect(sendResponse.status).toBe(HttpStatus.OK);
      expect(mockSendOTPEmail).toHaveBeenCalledTimes(1);
      expect(mockSendOTPEmail).toHaveBeenCalledWith(otherEmail, expect.stringMatching(/^\d{6}$/));

      const issuedOtp = mockSendOTPEmail.mock.calls[0]?.[1] as string;
      const wrongOtp = issuedOtp === REVIEWER_OTP ? "999999" : REVIEWER_OTP;

      const wrongOtpResponse = await request(app.getHttpServer())
        .post("/api/auth/sign-in/email-otp")
        .set("X-Client-Type", "mobile")
        .send({ email: otherEmail, otp: wrongOtp });

      expect(wrongOtpResponse.status).toBe(HttpStatus.BAD_REQUEST);
      expect(wrongOtpResponse.body).toEqual({ code: "INVALID_OTP", message: "Invalid OTP" });

      const validResponse = await request(app.getHttpServer())
        .post("/api/auth/sign-in/email-otp")
        .set("X-Client-Type", "mobile")
        .send({ email: otherEmail, otp: issuedOtp });

      expect(validResponse.status).toBe(HttpStatus.OK);
      expect(validResponse.body.user?.email).toBe(otherEmail);
    });
  });

  describe("when APP_REVIEW_EMAIL and APP_REVIEW_OTP are unset", () => {
    let app: INestApplication;
    let databaseService: DatabaseService;
    let factory: TestDataFactory;
    let mockSendOTPEmail: ReturnType<typeof vi.fn>;

    beforeAll(async () => {
      mockSendOTPEmail = vi.fn().mockResolvedValue(undefined);
      const configService = createTestConfigService({});

      const moduleFixture: TestingModule = await Test.createTestingModule({
        imports: [AppModule],
      })
        .overrideProvider(ConfigService)
        .useValue(configService)
        .overrideProvider(AuthEmailService)
        .useValue({ sendOTPEmail: mockSendOTPEmail })
        .compile();

      app = moduleFixture.createNestApplication({ logger: false });
      databaseService = app.get(DatabaseService);
      factory = new TestDataFactory(databaseService, app);
      await app.init();
      await factory.clearRateLimits();
    });

    beforeEach(async () => {
      mockSendOTPEmail.mockClear();
      await factory.clearRateLimits();
      await databaseService.verification.deleteMany({
        where: { identifier: { contains: REVIEWER_EMAIL } },
      });
      await databaseService.user.deleteMany({
        where: { email: REVIEWER_EMAIL },
      });
    });

    afterAll(async () => {
      await app.close();
    });

    it("sends a real OTP email and rejects static reviewer OTP even for REVIEWER_EMAIL when disabled", async () => {
      const sendResponse = await request(app.getHttpServer())
        .post("/api/auth/email-otp/send-verification-otp")
        .set("X-Client-Type", "mobile")
        .send({ email: REVIEWER_EMAIL, type: "sign-in" });

      expect(sendResponse.status).toBe(HttpStatus.OK);
      expect(mockSendOTPEmail).toHaveBeenCalledTimes(1);

      const issuedOtp = mockSendOTPEmail.mock.calls[0]?.[1] as string;
      const wrongOtp = issuedOtp === REVIEWER_OTP ? "999999" : REVIEWER_OTP;

      const verifyResponse = await request(app.getHttpServer())
        .post("/api/auth/sign-in/email-otp")
        .set("X-Client-Type", "mobile")
        .send({ email: REVIEWER_EMAIL, otp: wrongOtp });

      expect(verifyResponse.status).toBe(HttpStatus.BAD_REQUEST);
      expect(verifyResponse.body).toEqual({ code: "INVALID_OTP", message: "Invalid OTP" });
    });
  });
});
