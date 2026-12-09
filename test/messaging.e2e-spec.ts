import { HttpStatus, type INestApplication } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Test, type TestingModule } from "@nestjs/testing";
import request from "supertest";
import twilio from "twilio";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AppModule } from "../src/app.module";
import type { EnvConfig } from "../src/config/env.config";
import { AuthEmailService } from "../src/modules/auth/auth-email.service";

describe("Messaging E2E Tests", () => {
  let app: INestApplication;
  let twilioAuthToken: string;
  let configuredWebhookUrl: string;
  let authBaseUrl: string;

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(AuthEmailService)
      .useValue({ sendOTPEmail: vi.fn().mockResolvedValue(undefined) })
      .compile();

    app = moduleFixture.createNestApplication({ logger: false });
    await app.init();

    const configService = app.get(ConfigService<EnvConfig>);
    twilioAuthToken = configService.getOrThrow("TWILIO_AUTH_TOKEN", { infer: true });
    authBaseUrl = configService.getOrThrow("AUTH_BASE_URL", { infer: true });
    configuredWebhookUrl = configService.get("TWILIO_WEBHOOK_URL", { infer: true }) ?? authBaseUrl;
  });

  afterAll(async () => {
    await app.close();
  });

  it("POST /api/messaging/webhook/twilio rejects invalid signature", async () => {
    const response = await request(app.getHttpServer())
      .post("/api/messaging/webhook/twilio")
      .type("form")
      .set("x-twilio-signature", "invalid-signature")
      .send({
        MessageSid: "SM0001",
        MessageStatus: "delivered",
      });

    expect(response.status).toBe(HttpStatus.FORBIDDEN);
  });

  it("POST /api/messaging/webhook/twilio accepts valid signature for its own route on TWILIO_WEBHOOK_URL origin", async () => {
    const params = {
      MessageSid: "SM0002",
      MessageStatus: "sent",
      To: "+2348000000000",
      From: "+2348111111111",
    };

    const statusCallbackUrl = new URL(
      "/api/messaging/webhook/twilio",
      configuredWebhookUrl,
    ).toString();
    const signature = twilio.getExpectedTwilioSignature(twilioAuthToken, statusCallbackUrl, params);

    const response = await request(app.getHttpServer())
      .post("/api/messaging/webhook/twilio")
      .type("form")
      .set("x-twilio-signature", signature)
      .send(params);

    expect(response.status).toBe(HttpStatus.OK);
    expect(response.text).toBe("<Response></Response>");
    expect(response.headers["content-type"]).toContain("application/xml");
  });

  it("POST /api/messaging/webhook/twilio accepts valid signature for its own route on AUTH_BASE_URL origin", async () => {
    const params = {
      MessageSid: "SM0003",
      MessageStatus: "delivered",
    };

    const statusCallbackUrl = new URL("/api/messaging/webhook/twilio", authBaseUrl).toString();
    const signature = twilio.getExpectedTwilioSignature(twilioAuthToken, statusCallbackUrl, params);

    const response = await request(app.getHttpServer())
      .post("/api/messaging/webhook/twilio")
      .type("form")
      .set("x-twilio-signature", signature)
      .send(params);

    expect(response.status).toBe(HttpStatus.OK);
    expect(response.text).toBe("<Response></Response>");
  });

  it("POST /api/messaging/webhook/twilio rejects a signature minted for a different webhook path", async () => {
    const params = {
      MessageSid: "SM0004",
      MessageStatus: "delivered",
    };

    const otherRouteUrl = new URL("/api/webhook/twilio", configuredWebhookUrl).toString();
    const wrongRouteSignature = twilio.getExpectedTwilioSignature(
      twilioAuthToken,
      otherRouteUrl,
      params,
    );

    const response = await request(app.getHttpServer())
      .post("/api/messaging/webhook/twilio")
      .type("form")
      .set("x-twilio-signature", wrongRouteSignature)
      .send(params);

    expect(response.status).toBe(HttpStatus.FORBIDDEN);
  });

  it("POST /api/webhook/twilio accepts valid signature for /api/webhook/twilio", async () => {
    const params = {
      MessageSid: "SM0005",
      MessageStatus: "delivered",
    };

    const inboundWebhookUrl = new URL("/api/webhook/twilio", configuredWebhookUrl).toString();
    const signature = twilio.getExpectedTwilioSignature(twilioAuthToken, inboundWebhookUrl, params);

    const response = await request(app.getHttpServer())
      .post("/api/webhook/twilio")
      .type("form")
      .set("x-twilio-signature", signature)
      .send(params);

    expect(response.status).toBe(HttpStatus.OK);
    expect(response.headers["content-type"]).toContain("application/xml");
  });
});
