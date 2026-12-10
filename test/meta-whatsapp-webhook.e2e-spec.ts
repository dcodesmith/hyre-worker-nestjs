import { createHmac } from "node:crypto";
import { getQueueToken } from "@nestjs/bullmq";
import { HttpStatus, type INestApplication } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Test, type TestingModule } from "@nestjs/testing";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AppModule } from "../src/app.module";
import { PROCESS_WHATSAPP_INBOUND_JOB, WHATSAPP_AGENT_QUEUE } from "../src/config/constants";
import type { EnvConfig } from "../src/config/env.config";
import { AuthEmailService } from "../src/modules/auth/auth-email.service";
import { DatabaseService } from "../src/modules/database/database.service";
import { MetaWhatsAppClient } from "../src/modules/whatsapp/meta-whatsapp.client";

describe("Meta WhatsApp Webhook E2E Tests", () => {
  let app: INestApplication;
  let databaseService: DatabaseService;
  let queueAdd: ReturnType<typeof vi.fn>;
  let markAsReadAndType: ReturnType<typeof vi.fn>;
  let appSecret: string;
  let verifyToken: string;

  const signPayload = (body: string) =>
    `sha256=${createHmac("sha256", appSecret).update(body).digest("hex")}`;

  beforeAll(async () => {
    markAsReadAndType = vi.fn().mockResolvedValue(undefined);

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(AuthEmailService)
      .useValue({ sendOTPEmail: vi.fn().mockResolvedValue(undefined) })
      .overrideProvider(MetaWhatsAppClient)
      .useValue({ markAsReadAndType })
      .compile();

    app = moduleFixture.createNestApplication({ logger: false, rawBody: true });
    await app.init();

    const whatsappQueue = app.get(getQueueToken(WHATSAPP_AGENT_QUEUE));
    queueAdd = vi.spyOn(whatsappQueue, "add").mockResolvedValue({ id: "job-1" });

    databaseService = app.get(DatabaseService);
    const configService = app.get(ConfigService<EnvConfig>);
    appSecret = configService.getOrThrow("META_WHATSAPP_APP_SECRET", { infer: true });
    verifyToken = configService.getOrThrow("META_WHATSAPP_VERIFY_TOKEN", { infer: true });
  });

  beforeEach(() => {
    queueAdd.mockClear();
    markAsReadAndType.mockClear();
  });

  afterAll(async () => {
    await app.close();
  });

  it("GET /api/webhook/whatsapp returns hub.challenge for valid verify token and rejects invalid tokens", async () => {
    const valid = await request(app.getHttpServer()).get("/api/webhook/whatsapp").query({
      "hub.mode": "subscribe",
      "hub.verify_token": verifyToken,
      "hub.challenge": "meta-challenge-123",
    });

    expect(valid.status).toBe(HttpStatus.OK);
    expect(valid.text).toBe("meta-challenge-123");

    const invalid = await request(app.getHttpServer()).get("/api/webhook/whatsapp").query({
      "hub.mode": "subscribe",
      "hub.verify_token": "wrong-token",
      "hub.challenge": "meta-challenge-123",
    });

    expect(invalid.status).toBe(HttpStatus.FORBIDDEN);
  });

  it("POST /api/webhook/whatsapp rejects missing or invalid x-hub-signature-256", async () => {
    const body = JSON.stringify({ object: "whatsapp_business_account", entry: [] });

    const missingSig = await request(app.getHttpServer())
      .post("/api/webhook/whatsapp")
      .set("Content-Type", "application/json")
      .send(body);
    expect(missingSig.status).toBe(HttpStatus.FORBIDDEN);

    const badSig = await request(app.getHttpServer())
      .post("/api/webhook/whatsapp")
      .set("Content-Type", "application/json")
      .set("x-hub-signature-256", `sha256=${"0".repeat(64)}`)
      .send(body);
    expect(badSig.status).toBe(HttpStatus.FORBIDDEN);
  });

  it("POST /api/webhook/whatsapp accepts signed status + inbound messages and deduplicates replays", async () => {
    const conversation = await databaseService.whatsAppConversation.create({
      data: {
        phoneE164: "+2348099988877",
        waId: "2348099988877",
      },
    });
    const wamid = `wamid.e2e.status.${Date.now()}`;
    const inboundWamid = `wamid.e2e.in.${Date.now()}`;
    const outbound = await databaseService.whatsAppMessage.create({
      data: {
        conversationId: conversation.id,
        providerMessageSid: wamid,
        dedupeKey: `e2e:outbox:${wamid}`,
        direction: "OUTBOUND",
        kind: "TEXT",
        status: "SENT",
        body: "Hello from Tripdly",
        rawPayload: { id: wamid },
      },
    });

    const payload = JSON.stringify({
      object: "whatsapp_business_account",
      entry: [
        {
          id: "waba-1",
          changes: [
            {
              field: "messages",
              value: {
                messaging_product: "whatsapp",
                statuses: [
                  {
                    id: wamid,
                    status: "delivered",
                    timestamp: String(Math.floor(Date.now() / 1000)),
                    recipient_id: "2348099988877",
                  },
                ],
                messages: [
                  {
                    id: inboundWamid,
                    from: "2348099988877",
                    type: "text",
                    text: { body: "Hi, I need an SUV tomorrow" },
                  },
                ],
              },
            },
          ],
        },
      ],
    });

    const sig = signPayload(payload);
    const response = await request(app.getHttpServer())
      .post("/api/webhook/whatsapp")
      .set("Content-Type", "application/json")
      .set("x-hub-signature-256", sig)
      .send(payload);

    expect(response.status).toBe(HttpStatus.OK);
    expect(response.body).toEqual({ received: true });

    // Replaying the exact same signed Meta webhook must be idempotent.
    const replay = await request(app.getHttpServer())
      .post("/api/webhook/whatsapp")
      .set("Content-Type", "application/json")
      .set("x-hub-signature-256", sig)
      .send(payload);
    expect(replay.status).toBe(HttpStatus.OK);

    const updated = await databaseService.whatsAppMessage.findUniqueOrThrow({
      where: { id: outbound.id },
    });
    expect(updated.status).toBe("DELIVERED");
    expect(updated.providerStatus).toBe("delivered");

    // Delivery statuses progress forward (DELIVERED -> READ) and ignore stale downgrades (READ -> SENT).
    const readPayload = JSON.stringify({
      object: "whatsapp_business_account",
      entry: [
        {
          id: "waba-1",
          changes: [
            {
              field: "messages",
              value: {
                messaging_product: "whatsapp",
                statuses: [
                  { id: wamid, status: "read", timestamp: String(Math.floor(Date.now() / 1000)) },
                  { id: wamid, status: "sent", timestamp: String(Math.floor(Date.now() / 1000)) },
                ],
              },
            },
          ],
        },
      ],
    });
    const readRes = await request(app.getHttpServer())
      .post("/api/webhook/whatsapp")
      .set("Content-Type", "application/json")
      .set("x-hub-signature-256", signPayload(readPayload))
      .send(readPayload);
    expect(readRes.status).toBe(HttpStatus.OK);

    const afterRead = await databaseService.whatsAppMessage.findUniqueOrThrow({
      where: { id: outbound.id },
    });
    expect(afterRead.status).toBe("READ");
    expect(afterRead.providerStatus).toBe("read");

    const inboundMessages = await databaseService.whatsAppMessage.findMany({
      where: { conversationId: conversation.id, direction: "INBOUND" },
    });
    expect(inboundMessages).toHaveLength(1);
    expect(inboundMessages[0]?.providerMessageSid).toBe(inboundWamid);
    expect(inboundMessages[0]?.body).toBe("Hi, I need an SUV tomorrow");
    expect(queueAdd).toHaveBeenCalledTimes(1);
    expect(queueAdd).toHaveBeenCalledWith(
      PROCESS_WHATSAPP_INBOUND_JOB,
      expect.objectContaining({ conversationId: conversation.id }),
      expect.any(Object),
    );
    expect(markAsReadAndType).toHaveBeenCalledExactlyOnceWith(inboundWamid);
  });
});
