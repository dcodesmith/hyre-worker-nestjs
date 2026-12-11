import { createHmac } from "node:crypto";
import { getQueueToken } from "@nestjs/bullmq";
import { HttpStatus, type INestApplication } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Test, type TestingModule } from "@nestjs/testing";
import {
  WhatsAppConversationStatus,
  WhatsAppDeliveryMode,
  WhatsAppLinkStatus,
  WhatsAppMessageDirection,
  WhatsAppMessageKind,
  WhatsAppMessageStatus,
  WhatsAppOutboxStatus,
} from "@prisma/client";
import type { AxiosInstance } from "axios";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AppModule } from "../src/app.module";
import {
  PROCESS_WHATSAPP_INBOUND_JOB,
  PROCESS_WHATSAPP_OUTBOX_JOB,
  WHATSAPP_AGENT_QUEUE,
} from "../src/config/constants";
import type { EnvConfig } from "../src/config/env.config";
import { AuthEmailService } from "../src/modules/auth/auth-email.service";
import { WhatsAppProcessor } from "../src/modules/booking-agent/whatsapp/whatsapp.processor";
import { WhatsAppIngressService } from "../src/modules/booking-agent/whatsapp/whatsapp-ingress.service";
import { WhatsAppPersistenceService } from "../src/modules/booking-agent/whatsapp/whatsapp-persistence.service";
import { WhatsAppSenderService } from "../src/modules/booking-agent/whatsapp/whatsapp-sender.service";
import { DatabaseService } from "../src/modules/database/database.service";
import { createAxiosErrorWithResponse } from "../src/modules/http-client/http-client.fixtures";
import { NotificationProcessor } from "../src/modules/notification/notification.processor";
import { MetaWhatsAppClient } from "../src/modules/whatsapp/meta-whatsapp.client";
import type { MetaInteractiveMessagePayload } from "../src/modules/whatsapp/whatsapp.interface";

describe("Meta WhatsApp Webhook, Outbox & Persistence E2E Tests", () => {
  let app: INestApplication;
  let databaseService: DatabaseService;
  let ingressService: WhatsAppIngressService;
  let persistenceService: WhatsAppPersistenceService;
  let senderService: WhatsAppSenderService;
  let metaClient: MetaWhatsAppClient;
  let metaHttpClient: AxiosInstance;
  let metaPostSpy: ReturnType<typeof vi.spyOn>;
  let queueAdd: ReturnType<typeof vi.fn>;
  let appSecret: string;
  let verifyToken: string;

  const signPayload = (body: string) =>
    `sha256=${createHmac("sha256", appSecret).update(body).digest("hex")}`;

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(AuthEmailService)
      .useValue({ sendOTPEmail: vi.fn().mockResolvedValue(undefined) })
      .compile();

    app = moduleFixture.createNestApplication({ logger: false, rawBody: true });

    // Isolate Meta HTTP spy assertions from stale BullMQ jobs left in the
    // shared worker Redis DB by earlier E2E files.
    vi.spyOn(app.get(NotificationProcessor), "process").mockResolvedValue([]);
    vi.spyOn(app.get(WhatsAppProcessor), "process").mockResolvedValue({ success: true });

    await app.init();

    const whatsappQueue = app.get(getQueueToken(WHATSAPP_AGENT_QUEUE));
    queueAdd = vi.spyOn(whatsappQueue, "add").mockResolvedValue({ id: "job-1" });

    databaseService = app.get(DatabaseService);
    ingressService = app.get(WhatsAppIngressService);
    persistenceService = app.get(WhatsAppPersistenceService);
    senderService = app.get(WhatsAppSenderService);
    metaClient = app.get(MetaWhatsAppClient);
    metaHttpClient = (metaClient as unknown as { httpClient: AxiosInstance }).httpClient;
    metaPostSpy = vi.spyOn(metaHttpClient, "post");

    const configService = app.get(ConfigService<EnvConfig>);
    appSecret = configService.getOrThrow("META_WHATSAPP_APP_SECRET", { infer: true });
    verifyToken = configService.getOrThrow("META_WHATSAPP_VERIFY_TOKEN", { infer: true });
  });

  beforeEach(() => {
    queueAdd.mockClear();
    metaPostSpy.mockReset();
    metaPostSpy.mockResolvedValue({
      status: 200,
      data: { messages: [{ id: `wamid.meta.${Date.now()}` }] },
    });
  });

  afterAll(async () => {
    metaPostSpy.mockRestore();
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

  it("POST /api/webhook/whatsapp accepts signed status + inbound messages, progresses statuses monotonically, and deduplicates replays", async () => {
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
    expect(metaPostSpy).toHaveBeenCalledTimes(1);
    expect(metaPostSpy).toHaveBeenCalledWith(
      "/100000000000000/messages",
      expect.objectContaining({
        messaging_product: "whatsapp",
        status: "read",
        message_id: inboundWamid,
      }),
      expect.any(Object),
    );
  });

  it("enforces kill-switch, phone_number_id filtering, and queue-failure rollback in Postgres", async () => {
    const conv = await databaseService.whatsAppConversation.create({
      data: { phoneE164: "+2348011122233", waId: "2348011122233" },
    });
    const statusWamid = `wamid.e2e.ks.${Date.now()}`;
    const outbound = await databaseService.whatsAppMessage.create({
      data: {
        conversationId: conv.id,
        providerMessageSid: statusWamid,
        dedupeKey: `e2e:ks:${statusWamid}`,
        direction: "OUTBOUND",
        kind: "TEXT",
        status: "SENT",
        body: "Transactional message",
        rawPayload: { id: statusWamid },
      },
    });

    // 1. Kill switch off (processInboundMessages: false) still updates delivery statuses but ignores inbound messages.
    await ingressService.handleMetaWebhook(
      {
        object: "whatsapp_business_account",
        entry: [
          {
            id: "waba-1",
            changes: [
              {
                field: "messages",
                value: {
                  statuses: [
                    {
                      id: statusWamid,
                      status: "delivered",
                      timestamp: String(Math.floor(Date.now() / 1000)),
                    },
                  ],
                  messages: [
                    {
                      id: `wamid.ignored.${Date.now()}`,
                      from: "2348011122233",
                      type: "text",
                      text: { body: "Should be ignored" },
                    },
                  ],
                },
              },
            ],
          },
        ],
      },
      { processInboundMessages: false },
    );

    const updatedStatus = await databaseService.whatsAppMessage.findUniqueOrThrow({
      where: { id: outbound.id },
    });
    expect(updatedStatus.status).toBe("DELIVERED");
    expect(
      await databaseService.whatsAppMessage.count({
        where: { conversationId: conv.id, direction: "INBOUND" },
      }),
    ).toBe(0);
    expect(queueAdd).not.toHaveBeenCalled();

    // 2. Wrong WABA phone_number_id is ignored completely.
    await ingressService.handleMetaWebhook({
      object: "whatsapp_business_account",
      entry: [
        {
          id: "waba-other",
          changes: [
            {
              field: "messages",
              value: {
                metadata: { phone_number_id: "999999999999999" },
                messages: [
                  {
                    id: `wamid.wrongnum.${Date.now()}`,
                    from: "2348011122233",
                    type: "text",
                    text: { body: "Wrong WABA" },
                  },
                ],
              },
            },
          ],
        },
      ],
    });
    expect(queueAdd).not.toHaveBeenCalled();

    // 3. Queue failure deletes the persisted inbound message so Meta retry can recover cleanly.
    const failingWamid = `wamid.qfail.${Date.now()}`;
    queueAdd.mockRejectedValueOnce(new Error("Redis unavailable"));
    await expect(
      ingressService.handleMetaWebhook({
        object: "whatsapp_business_account",
        entry: [
          {
            id: "waba-1",
            changes: [
              {
                field: "messages",
                value: {
                  messages: [
                    {
                      id: failingWamid,
                      from: "2348011122233",
                      type: "text",
                      text: { body: "Retry me" },
                    },
                  ],
                },
              },
            ],
          },
        ],
      }),
    ).rejects.toThrow("Redis unavailable");

    expect(
      await databaseService.whatsAppMessage.findFirst({
        where: { providerMessageSid: failingWamid },
      }),
    ).toBeNull();
    expect(metaPostSpy).not.toHaveBeenCalled();
  });

  it("dispatches ordered Meta outbox batches (text, interactive buttons, list, carousel, cta_url, template), handles dead-letter vs retry, and reclaims stale PROCESSING locks", async () => {
    const conv = await databaseService.whatsAppConversation.create({
      data: { phoneE164: "+2348077766655", waId: "2348077766655" },
    });

    const interactiveButtons: MetaInteractiveMessagePayload = {
      type: "button",
      body: { text: "Confirm your Mercedes S-Class?" },
      action: {
        buttons: [{ type: "reply", reply: { id: "confirm", title: "Confirm Booking" } }],
      },
    };
    const interactiveList: MetaInteractiveMessagePayload = {
      type: "list",
      body: { text: "Please choose your booking service:" },
      action: {
        button: "Choose Service",
        sections: [
          {
            title: "Booking Services",
            rows: [
              { id: "day", title: "Day (12hrs)", description: "12 hours chauffeur service" },
              {
                id: "airport_pickup",
                title: "Airport Pickup",
                description: "Flight-tracked transfer",
              },
            ],
          },
        ],
      },
    };
    const interactiveCarousel: MetaInteractiveMessagePayload = {
      type: "carousel",
      body: { text: "Here are your options! Swipe to browse and tap Select." },
      action: {
        cards: [
          {
            card_index: 0,
            header: { type: "image", image: { link: "https://cdn.tripdly.com/prado.jpg" } },
            body: { text: "*Toyota Prado 2024*\nBlack · SUV · ₦150,000" },
            action: {
              buttons: [
                {
                  type: "quick_reply",
                  quick_reply: { id: "select_vehicle:car_1", title: "✓ Select" },
                },
                { type: "quick_reply", quick_reply: { id: "photos:car_1", title: "More Photos" } },
              ],
            },
          },
          {
            card_index: 1,
            header: { type: "image", image: { link: "https://cdn.tripdly.com/lx570.jpg" } },
            body: { text: "*Lexus LX 570 2024*\nWhite · SUV · ₦220,000" },
            action: {
              buttons: [
                {
                  type: "quick_reply",
                  quick_reply: { id: "select_vehicle:car_2", title: "✓ Select" },
                },
                { type: "quick_reply", quick_reply: { id: "photos:car_2", title: "More Photos" } },
              ],
            },
          },
        ],
      },
    };
    const ctaUrlPayload: MetaInteractiveMessagePayload = {
      type: "cta_url",
      body: { text: "Complete payment within 15 minutes." },
      action: {
        name: "cta_url",
        parameters: {
          display_text: "Pay Now",
          url: "https://checkout.flutterwave.com/v3/hosted/pay/e2e123",
        },
      },
    };

    const ts = Date.now();
    await senderService.enqueueOutboundBatch([
      {
        conversationId: conv.id,
        dedupeKey: `e2e:batch:text:${ts}`,
        mode: WhatsAppDeliveryMode.FREE_FORM,
        textBody: "Found 2 SUVs for you",
      },
      {
        conversationId: conv.id,
        dedupeKey: `e2e:batch:btn:${ts}`,
        mode: WhatsAppDeliveryMode.FREE_FORM,
        textBody: "Confirm your Mercedes S-Class?",
        metaInteractive: interactiveButtons,
      },
      {
        conversationId: conv.id,
        dedupeKey: `e2e:batch:list:${ts}`,
        mode: WhatsAppDeliveryMode.FREE_FORM,
        textBody: "Please choose your booking service:",
        metaInteractive: interactiveList,
      },
      {
        conversationId: conv.id,
        dedupeKey: `e2e:batch:carousel:${ts}`,
        mode: WhatsAppDeliveryMode.FREE_FORM,
        textBody: "Here are your options! Swipe to browse and tap Select.",
        metaInteractive: interactiveCarousel,
      },
      {
        conversationId: conv.id,
        dedupeKey: `e2e:batch:cta:${ts}`,
        mode: WhatsAppDeliveryMode.FREE_FORM,
        textBody: "Complete payment within 15 minutes.",
        metaInteractive: ctaUrlPayload,
      },
      {
        conversationId: conv.id,
        dedupeKey: `e2e:batch:tpl:${ts}`,
        mode: WhatsAppDeliveryMode.TEMPLATE,
        templateName: "booking_confirmation",
        templateVariables: { "1": "Ada", "2": "S-Class" },
      },
    ]);

    expect(queueAdd).toHaveBeenCalledTimes(1);
    const [jobName, jobData] = queueAdd.mock.calls[0] as [string, { outboxIds: string[] }];
    expect(jobName).toBe(PROCESS_WHATSAPP_OUTBOX_JOB);
    expect(jobData.outboxIds).toHaveLength(6);

    metaPostSpy
      .mockResolvedValueOnce({ status: 200, data: { messages: [{ id: "wamid.out.text" }] } })
      .mockResolvedValueOnce({ status: 200, data: { messages: [{ id: "wamid.out.btn" }] } })
      .mockResolvedValueOnce({ status: 200, data: { messages: [{ id: "wamid.out.list" }] } })
      .mockResolvedValueOnce({ status: 200, data: { messages: [{ id: "wamid.out.carousel" }] } })
      .mockResolvedValueOnce({ status: 200, data: { messages: [{ id: "wamid.out.cta" }] } })
      .mockResolvedValueOnce({ status: 200, data: { messages: [{ id: "wamid.out.tpl" }] } });

    await senderService.processOutboxBatch(jobData.outboxIds);

    expect(metaPostSpy).toHaveBeenCalledTimes(6);
    expect(metaPostSpy.mock.calls[0]?.[1]).toMatchObject({
      messaging_product: "whatsapp",
      to: "2348077766655",
      type: "text",
      text: { body: "Found 2 SUVs for you" },
    });
    expect(metaPostSpy.mock.calls[1]?.[1]).toMatchObject({
      type: "interactive",
      interactive: interactiveButtons,
    });
    expect(metaPostSpy.mock.calls[2]?.[1]).toMatchObject({
      type: "interactive",
      interactive: interactiveList,
    });
    expect(metaPostSpy.mock.calls[3]?.[1]).toMatchObject({
      type: "interactive",
      interactive: interactiveCarousel,
    });
    expect(metaPostSpy.mock.calls[4]?.[1]).toMatchObject({
      type: "interactive",
      interactive: ctaUrlPayload,
    });
    expect(metaPostSpy.mock.calls[5]?.[1]).toMatchObject({
      type: "template",
      template: {
        name: "booking_confirmation",
        language: { code: "en" },
        components: [
          {
            type: "body",
            parameters: [
              { type: "text", text: "Ada" },
              { type: "text", text: "S-Class" },
            ],
          },
        ],
      },
    });

    const sentOutboxes = await databaseService.whatsAppOutbox.findMany({
      where: { id: { in: jobData.outboxIds } },
    });
    expect(sentOutboxes.every((row) => row.status === WhatsAppOutboxStatus.SENT)).toBe(true);
    expect(sentOutboxes.map((row) => row.providerMessageSid).sort()).toEqual([
      "wamid.out.btn",
      "wamid.out.carousel",
      "wamid.out.cta",
      "wamid.out.list",
      "wamid.out.text",
      "wamid.out.tpl",
    ]);

    // Re-processing an already-SENT outbox is a safe idempotent no-op.
    await senderService.processOutbox(jobData.outboxIds[0]);
    expect(metaPostSpy).toHaveBeenCalledTimes(6);

    // Permanent Meta 401 -> DEAD_LETTER without rethrowing, with failureReason capped at 500 chars.
    const permanentOutbox = await persistenceService.createOutboundOutbox(
      {
        conversationId: conv.id,
        dedupeKey: `e2e:dead:${ts}`,
        mode: WhatsAppDeliveryMode.FREE_FORM,
        textBody: "Auth fail",
      },
      5,
    );
    metaPostSpy.mockRejectedValueOnce(
      createAxiosErrorWithResponse(401, {
        error: {
          message: `Invalid OAuth token: ${"x".repeat(600)}`,
          code: 190,
          fbtrace_id: "trace-401",
        },
      }),
    );
    await expect(senderService.processOutbox(permanentOutbox.id)).resolves.toBeUndefined();
    const deadRow = await databaseService.whatsAppOutbox.findUniqueOrThrow({
      where: { id: permanentOutbox.id },
    });
    expect(deadRow.status).toBe(WhatsAppOutboxStatus.DEAD_LETTER);
    expect(deadRow.failureReason).toHaveLength(500);

    // Retryable Meta 429 -> FAILED with future nextAttemptAt and rethrows for BullMQ backoff.
    const retryOutbox = await persistenceService.createOutboundOutbox(
      {
        conversationId: conv.id,
        dedupeKey: `e2e:retry:${ts}`,
        mode: WhatsAppDeliveryMode.FREE_FORM,
        textBody: "Rate limited",
      },
      5,
    );
    metaPostSpy.mockRejectedValueOnce(
      createAxiosErrorWithResponse(429, {
        error: { message: "Throughput limit reached", code: 130429, fbtrace_id: "trace-429" },
      }),
    );
    await expect(senderService.processOutbox(retryOutbox.id)).rejects.toThrow(
      "Throughput limit reached",
    );
    const failedRow = await databaseService.whatsAppOutbox.findUniqueOrThrow({
      where: { id: retryOutbox.id },
    });
    expect(failedRow.status).toBe(WhatsAppOutboxStatus.FAILED);
    expect(failedRow.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());

    // Fresh PROCESSING rows are NOT reclaimed; stale PROCESSING rows past TTL ARE reclaimed.
    const staleRow = await persistenceService.createOutboundOutbox(
      {
        conversationId: conv.id,
        dedupeKey: `e2e:stale:${ts}`,
        mode: WhatsAppDeliveryMode.FREE_FORM,
        textBody: "Recover me",
      },
      5,
    );
    await databaseService.whatsAppOutbox.update({
      where: { id: staleRow.id },
      data: {
        status: WhatsAppOutboxStatus.PROCESSING,
        lastAttemptAt: new Date(),
      },
    });
    expect(await persistenceService.claimOutboxForProcessing(staleRow.id, new Date())).toBe(false);

    await databaseService.whatsAppOutbox.update({
      where: { id: staleRow.id },
      data: {
        lastAttemptAt: new Date(Date.now() - 120_000),
      },
    });
    expect(await persistenceService.claimOutboxForProcessing(staleRow.id, new Date())).toBe(true);
  });

  it("enforces conversation lock exclusion, CLOSED reactivation, and one-shot HANDOFF transition in Postgres", async () => {
    const phone = `+23480555${String(Date.now()).slice(-6)}`;
    const now = new Date();
    const closed = await databaseService.whatsAppConversation.create({
      data: {
        phoneE164: phone,
        waId: phone.slice(1),
        status: WhatsAppConversationStatus.CLOSED,
      },
    });

    // Reactivates CLOSED -> ACTIVE on inbound.
    const reactivated = await persistenceService.upsertConversationForInbound({
      phoneE164: phone,
      waId: phone.slice(1),
      profileName: "Ada",
      now,
      windowExpiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1000),
    });
    expect(reactivated.id).toBe(closed.id);
    const reactivatedRow = await databaseService.whatsAppConversation.findUniqueOrThrow({
      where: { id: closed.id },
    });
    expect(reactivatedRow.status).toBe(WhatsAppConversationStatus.ACTIVE);

    // Lock succeeds once, rejects concurrent acquire, then succeeds after release.
    expect(await persistenceService.acquireProcessingLock(closed.id, "tok-1")).toBe(true);
    expect(await persistenceService.acquireProcessingLock(closed.id, "tok-2")).toBe(false);
    await persistenceService.releaseProcessingLock(closed.id, "tok-1");
    expect(await persistenceService.acquireProcessingLock(closed.id, "tok-2")).toBe(true);
    await persistenceService.releaseProcessingLock(closed.id, "tok-2");

    // HANDOFF transition returns true only once, and subsequent inbound does NOT overwrite HANDOFF.
    expect(
      await persistenceService.markConversationHandoff(closed.id, "customer requested agent"),
    ).toBe(true);
    expect(
      await persistenceService.markConversationHandoff(closed.id, "customer requested agent"),
    ).toBe(false);
    await persistenceService.upsertConversationForInbound({
      phoneE164: phone,
      waId: phone.slice(1),
      profileName: "Ada",
      now: new Date(now.getTime() + 1000),
      windowExpiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1000),
    });
    const handoffRow = await databaseService.whatsAppConversation.findUniqueOrThrow({
      where: { id: closed.id },
    });
    expect(handoffRow.status).toBe(WhatsAppConversationStatus.HANDOFF);
  });

  it("POST /api/webhook/whatsapp ingests signed interactive list_reply and carousel button_reply messages into Postgres", async () => {
    const phoneDigits = `23480666${String(Date.now()).slice(-6)}`;
    const listWamid = `wamid.e2e.list.${Date.now()}`;
    const btnWamid = `wamid.e2e.btn.${Date.now()}`;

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
                contacts: [{ wa_id: phoneDigits, profile: { name: "Tunde" } }],
                messages: [
                  {
                    id: listWamid,
                    from: phoneDigits,
                    type: "interactive",
                    interactive: {
                      type: "list_reply",
                      list_reply: {
                        id: "vehicle_suv",
                        title: "SUV",
                        description: "Spacious executive SUVs",
                      },
                    },
                  },
                  {
                    id: btnWamid,
                    from: phoneDigits,
                    type: "interactive",
                    interactive: {
                      type: "button_reply",
                      button_reply: {
                        id: "photos:car_prado_1",
                        title: "More Photos",
                      },
                    },
                  },
                ],
              },
            },
          ],
        },
      ],
    });

    const response = await request(app.getHttpServer())
      .post("/api/webhook/whatsapp")
      .set("Content-Type", "application/json")
      .set("x-hub-signature-256", signPayload(payload))
      .send(payload);

    expect(response.status).toBe(HttpStatus.OK);
    expect(queueAdd).toHaveBeenCalledTimes(2);

    const saved = await databaseService.whatsAppMessage.findMany({
      where: { providerMessageSid: { in: [listWamid, btnWamid] } },
      orderBy: { createdAt: "asc" },
    });
    expect(saved).toHaveLength(2);
    expect(saved.find((m) => m.providerMessageSid === listWamid)?.body).toBe("SUV");
    expect(saved.find((m) => m.providerMessageSid === btnWamid)?.body).toBe("More Photos");
  });

  it("synchronizes verified phone identity (link, relink, unlink, revoke), link notifications, and inbound context guards in Postgres", async () => {
    const suffix = String(Date.now()).slice(-6);
    const phone = `+23480777${suffix}`;
    const user1Email = `wa-sync-1-${suffix}@tripdly.test`;
    const user2Email = `wa-sync-2-${suffix}@tripdly.test`;

    const user1 = await databaseService.user.create({
      data: {
        email: user1Email,
        name: "Ada Verified",
        emailVerified: true,
        phoneNumber: phone,
        phoneVerifiedAt: new Date(),
      },
    });
    const conversation = await databaseService.whatsAppConversation.create({
      data: {
        phoneE164: phone,
        waId: phone.slice(1),
        status: WhatsAppConversationStatus.ACTIVE,
        linkStatus: WhatsAppLinkStatus.UNLINKED,
      },
    });

    // Clear-state failure aborts before mutating Postgres.
    await expect(
      persistenceService.synchronizeConversationIdentity(conversation.id, async () => {
        throw new Error("redis down");
      }),
    ).rejects.toThrow("redis down");
    expect(await persistenceService.getConversationLinkState(conversation.id)).toEqual({
      linkedUserId: null,
      linkStatus: WhatsAppLinkStatus.UNLINKED,
    });

    // Links to verified user1, clears state, and exposes pending link notification email.
    const clearState = vi.fn().mockResolvedValue(undefined);
    const linked = await persistenceService.synchronizeConversationIdentity(
      conversation.id,
      clearState,
    );
    expect(clearState).toHaveBeenCalledOnce();
    expect(linked).toEqual({ userId: user1.id, linkedAt: expect.any(String) });

    const jobData = {
      conversationId: conversation.id,
      userId: user1.id,
      linkedAt: linked?.linkedAt ?? "",
    };
    expect(await persistenceService.getPendingLinkNotificationEmail(jobData)).toBe(user1Email);

    // Re-sync while notification still pending does NOT clear state again.
    clearState.mockClear();
    expect(
      await persistenceService.synchronizeConversationIdentity(conversation.id, clearState),
    ).toEqual(linked);
    expect(clearState).not.toHaveBeenCalled();

    // Completing link notification clears pending state and subsequent sync returns null.
    await persistenceService.markLinkNotificationCompleted(jobData);
    expect(await persistenceService.getPendingLinkNotificationEmail(jobData)).toBeNull();
    expect(
      await persistenceService.synchronizeConversationIdentity(conversation.id, clearState),
    ).toBeNull();

    // Relinks to a new verified owner when phone transfers, then unlinks when unverified.
    await databaseService.user.update({
      where: { id: user1.id },
      data: { phoneVerifiedAt: null },
    });
    const user2 = await databaseService.user.create({
      data: {
        email: user2Email,
        name: "Bola Verified",
        emailVerified: true,
        phoneNumber: phone,
        phoneVerifiedAt: new Date(),
      },
    });
    const relinked = await persistenceService.synchronizeConversationIdentity(
      conversation.id,
      clearState,
    );
    expect(clearState).toHaveBeenCalledOnce();
    expect(relinked?.userId).toBe(user2.id);

    await databaseService.user.update({
      where: { id: user2.id },
      data: { phoneVerifiedAt: null },
    });
    expect(
      await persistenceService.synchronizeConversationIdentity(conversation.id, clearState),
    ).toBeNull();
    expect(await persistenceService.getConversationLinkState(conversation.id)).toEqual({
      linkedUserId: null,
      linkStatus: WhatsAppLinkStatus.UNLINKED,
    });

    // REVOKED conversation is never automatically re-linked.
    await databaseService.user.update({
      where: { id: user1.id },
      data: { phoneVerifiedAt: new Date() },
    });
    await databaseService.whatsAppConversation.update({
      where: { id: conversation.id },
      data: { linkStatus: WhatsAppLinkStatus.REVOKED },
    });
    clearState.mockClear();
    expect(
      await persistenceService.synchronizeConversationIdentity(conversation.id, clearState),
    ).toBeNull();
    expect(clearState).not.toHaveBeenCalled();

    // Missing conversation link state and outbound/processed inbound-context guards.
    expect(
      await persistenceService.getConversationLinkState("018f47a2-7b3c-7d4e-8f90-000000000000"),
    ).toEqual({ linkedUserId: null, linkStatus: null });
    const processedMsg = await databaseService.whatsAppMessage.create({
      data: {
        conversationId: conversation.id,
        dedupeKey: `e2e:processed:${suffix}`,
        direction: WhatsAppMessageDirection.INBOUND,
        kind: WhatsAppMessageKind.TEXT,
        status: WhatsAppMessageStatus.PROCESSED,
        body: "done",
        rawPayload: {},
      },
    });
    const outboundMsg = await databaseService.whatsAppMessage.create({
      data: {
        conversationId: conversation.id,
        dedupeKey: `e2e:outbound:${suffix}`,
        direction: WhatsAppMessageDirection.OUTBOUND,
        kind: WhatsAppMessageKind.TEXT,
        status: WhatsAppMessageStatus.SENT,
        body: "sent",
        rawPayload: {},
      },
    });
    expect(await persistenceService.getInboundMessageContext(processedMsg.id)).toBeNull();
    expect(await persistenceService.getInboundMessageContext(outboundMsg.id)).toBeNull();
  });
});
