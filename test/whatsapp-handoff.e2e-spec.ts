import { getQueueToken } from "@nestjs/bullmq";
import type { INestApplication } from "@nestjs/common";
import { Test, type TestingModule } from "@nestjs/testing";
import { WhatsAppMessageKind } from "@prisma/client";
import type { Job } from "bullmq";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AppModule } from "../src/app.module";
import { PROCESS_WHATSAPP_INBOUND_JOB, WHATSAPP_AGENT_QUEUE } from "../src/config/constants";
import { AuthEmailService } from "../src/modules/auth/auth-email.service";
import type { ProcessWhatsAppInboundJobData } from "../src/modules/booking-agent/booking-agent.interface";
import { BookingAgentExtractorService } from "../src/modules/booking-agent/conversation/booking-agent-extractor.service";
import { WhatsAppProcessor } from "../src/modules/booking-agent/whatsapp/whatsapp.processor";
import { WhatsAppPersistenceService } from "../src/modules/booking-agent/whatsapp/whatsapp-persistence.service";
import { WhatsAppSenderService } from "../src/modules/booking-agent/whatsapp/whatsapp-sender.service";
import { DatabaseService } from "../src/modules/database/database.service";
import { EMAIL_TRANSPORT_TOKEN } from "../src/modules/email/email.const";
import type { EmailPayload } from "../src/modules/email/email.interface";
import { OPENAI_SDK_CLIENT } from "../src/modules/openai-sdk/openai-sdk.tokens";

const TEST_OPS_EMAIL = "ops-handoff-e2e@tripdly.com";

function buildInboundJob(
  data: ProcessWhatsAppInboundJobData,
): Job<ProcessWhatsAppInboundJobData, unknown, string> {
  return {
    id: `job-${data.messageId}`,
    name: PROCESS_WHATSAPP_INBOUND_JOB,
    data,
  } as unknown as Job<ProcessWhatsAppInboundJobData, unknown, string>;
}

describe("WhatsApp Handoff Alert (e2e)", () => {
  let app: INestApplication;
  let databaseService: DatabaseService;
  let persistenceService: WhatsAppPersistenceService;
  let senderService: WhatsAppSenderService;
  let processor: WhatsAppProcessor;
  let extractorService: { extract: ReturnType<typeof vi.fn> };
  let emailTransport: { sendEmail: ReturnType<typeof vi.fn> };
  const previousOperationsEmail = process.env.OPERATIONS_EMAIL;

  beforeAll(async () => {
    process.env.OPERATIONS_EMAIL = TEST_OPS_EMAIL;

    extractorService = { extract: vi.fn() };
    emailTransport = {
      sendEmail: vi.fn().mockResolvedValue({ data: { id: "email-handoff-1" } }),
    };

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(AuthEmailService)
      .useValue({ sendOTPEmail: vi.fn().mockResolvedValue(undefined) })
      .overrideProvider(EMAIL_TRANSPORT_TOKEN)
      .useValue(emailTransport)
      .overrideProvider(BookingAgentExtractorService)
      .useValue(extractorService)
      .overrideProvider(OPENAI_SDK_CLIENT)
      .useValue({
        chat: { completions: { create: vi.fn() } },
        withOptions: vi.fn().mockReturnThis(),
      })
      .compile();

    app = moduleFixture.createNestApplication({ logger: false });
    await app.init();

    const whatsappQueue = app.get(getQueueToken(WHATSAPP_AGENT_QUEUE));
    vi.spyOn(whatsappQueue, "add").mockResolvedValue(undefined);
    vi.spyOn(whatsappQueue, "getJob").mockResolvedValue(null);

    databaseService = app.get(DatabaseService);
    persistenceService = app.get(WhatsAppPersistenceService);
    senderService = app.get(WhatsAppSenderService);
    processor = app.get(WhatsAppProcessor);

    vi.spyOn(senderService, "processOutbox").mockResolvedValue(undefined);
    vi.spyOn(senderService, "processOutboxBatch").mockResolvedValue(undefined);
  });

  beforeEach(async () => {
    await databaseService.whatsAppOutbox.deleteMany({});
    await databaseService.whatsAppMessage.deleteMany({});
    await databaseService.whatsAppConversation.deleteMany({});
    extractorService.extract.mockReset();
    emailTransport.sendEmail.mockReset();
    emailTransport.sendEmail.mockResolvedValue({ data: { id: "email-handoff-1" } });
  });

  afterAll(async () => {
    await app.close();
    if (previousOperationsEmail === undefined) {
      delete process.env.OPERATIONS_EMAIL;
    } else {
      process.env.OPERATIONS_EMAIL = previousOperationsEmail;
    }
  });

  async function seedInboundMessage(params: {
    phoneE164: string;
    profileName?: string;
    body: string;
    dedupeKey: string;
  }) {
    const now = new Date();
    const windowExpiresAt = new Date(now.getTime() + 24 * 60 * 60 * 1000);
    const waId = params.phoneE164.replace(/^\+/, "");
    const rawPayload = {
      id: `wamid.${params.dedupeKey}`,
      from: waId,
      type: "text",
      text: { body: params.body },
    };
    const conversation = await persistenceService.upsertConversationForInbound({
      phoneE164: params.phoneE164,
      waId,
      profileName: params.profileName,
      now,
      windowExpiresAt,
    });
    const message = await persistenceService.createInboundMessage({
      conversationId: conversation.id,
      providerMessageSid: `wamid.${params.dedupeKey}`,
      dedupeKey: params.dedupeKey,
      kind: WhatsAppMessageKind.TEXT,
      body: params.body,
      rawPayload,
      now,
    });
    return { conversationId: conversation.id, messageId: message.id };
  }

  it("alerts OPERATIONS_EMAIL once on explicit AGENT handoff, includes support@tripdly.com + RESET in customer copy, and supports RESET recovery", async () => {
    const first = await seedInboundMessage({
      phoneE164: "+2348099990001",
      profileName: "Ada <Ops>",
      body: "AGENT",
      dedupeKey: "handoff-agent-1",
    });

    await processor.process(
      buildInboundJob({
        conversationId: first.conversationId,
        messageId: first.messageId,
        dedupeKey: "handoff-agent-1",
      }),
    );

    const conversation = await databaseService.whatsAppConversation.findUniqueOrThrow({
      where: { id: first.conversationId },
    });
    expect(conversation.status).toBe("HANDOFF");
    expect(conversation.handoffReason).toBe("USER_REQUESTED_AGENT");
    expect(conversation.handoffAt).toBeInstanceOf(Date);

    const outbox = await databaseService.whatsAppOutbox.findFirstOrThrow({
      where: { conversationId: first.conversationId },
    });
    expect(outbox.textBody).toContain("https://wa.me/2349135003350");
    expect(outbox.textBody).toContain("support@tripdly.com");
    expect(outbox.textBody).toContain("RESET");

    const getOpsEmails = () =>
      emailTransport.sendEmail.mock.calls
        .map((call) => call[0] as EmailPayload)
        .filter((payload) => payload.to === TEST_OPS_EMAIL);

    expect(getOpsEmails()).toHaveLength(1);
    const sentEmail = getOpsEmails()[0];
    expect(sentEmail.to).toBe(TEST_OPS_EMAIL);
    expect(sentEmail.subject).toMatch(/whatsapp|handoff/i);
    expect(sentEmail.html).toContain("+2348099990001");
    expect(sentEmail.html).toContain(first.conversationId);
    expect(sentEmail.html).toContain("Ada &lt;Ops&gt;");
    expect(sentEmail.html).not.toContain("<Ops>");
    expect(sentEmail.idempotencyKey).toBeTruthy();

    // Subsequent message while already in HANDOFF must NOT trigger another ops email
    const followUp = await seedInboundMessage({
      phoneE164: "+2348099990001",
      profileName: "Ada <Ops>",
      body: "My booking reference is TRP-1234",
      dedupeKey: "handoff-followup-2",
    });

    await processor.process(
      buildInboundJob({
        conversationId: followUp.conversationId,
        messageId: followUp.messageId,
        dedupeKey: "handoff-followup-2",
      }),
    );

    expect(getOpsEmails()).toHaveLength(1);
    const followUpMessage = await databaseService.whatsAppMessage.findUniqueOrThrow({
      where: { id: followUp.messageId },
    });
    expect(followUpMessage.status).toBe("PROCESSED");

    // Typing RESET clears handoff so the automated assistant resumes
    const reset = await seedInboundMessage({
      phoneE164: "+2348099990001",
      profileName: "Ada <Ops>",
      body: "RESET",
      dedupeKey: "handoff-reset-3",
    });

    await processor.process(
      buildInboundJob({
        conversationId: reset.conversationId,
        messageId: reset.messageId,
        dedupeKey: "handoff-reset-3",
      }),
    );

    const resetConversation = await databaseService.whatsAppConversation.findUniqueOrThrow({
      where: { id: first.conversationId },
    });
    expect(resetConversation.status).toBe("ACTIVE");
    expect(resetConversation.handoffAt).toBeNull();
  });

  it("alerts OPERATIONS_EMAIL and sends updated copy on natural-language HandoffAction", async () => {
    extractorService.extract.mockResolvedValue({
      intent: "request_agent",
      draftPatch: {},
      confidence: 1,
    });

    const inbound = await seedInboundMessage({
      phoneE164: "+2348099990002",
      profileName: "Chidi",
      body: "I need to speak with a human agent",
      dedupeKey: "handoff-nl-1",
    });

    await processor.process(
      buildInboundJob({
        conversationId: inbound.conversationId,
        messageId: inbound.messageId,
        dedupeKey: "handoff-nl-1",
      }),
    );

    const conversation = await databaseService.whatsAppConversation.findUniqueOrThrow({
      where: { id: inbound.conversationId },
    });
    expect(conversation.status).toBe("HANDOFF");

    const outbox = await databaseService.whatsAppOutbox.findFirstOrThrow({
      where: { conversationId: inbound.conversationId },
    });
    expect(outbox.textBody).toContain("https://wa.me/2349135003350");
    expect(outbox.textBody).toContain("support@tripdly.com");
    expect(outbox.textBody).toContain("RESET");

    const opsEmails = emailTransport.sendEmail.mock.calls
      .map((call) => call[0] as EmailPayload)
      .filter((payload) => payload.to === TEST_OPS_EMAIL);
    expect(opsEmails).toHaveLength(1);
    const sentEmail = opsEmails[0];
    expect(sentEmail.to).toBe(TEST_OPS_EMAIL);
    expect(sentEmail.html).toContain("+2348099990002");
  });

  it("treats ops alert email failure as non-fatal and still completes handoff", async () => {
    emailTransport.sendEmail.mockRejectedValueOnce(new Error("Resend unavailable"));

    const inbound = await seedInboundMessage({
      phoneE164: "+2348099990003",
      profileName: "Tunde",
      body: "AGENT",
      dedupeKey: "handoff-email-fail-1",
    });

    await expect(
      processor.process(
        buildInboundJob({
          conversationId: inbound.conversationId,
          messageId: inbound.messageId,
          dedupeKey: "handoff-email-fail-1",
        }),
      ),
    ).resolves.toEqual({ success: true });

    const conversation = await databaseService.whatsAppConversation.findUniqueOrThrow({
      where: { id: inbound.conversationId },
    });
    expect(conversation.status).toBe("HANDOFF");

    const message = await databaseService.whatsAppMessage.findUniqueOrThrow({
      where: { id: inbound.messageId },
    });
    expect(message.status).toBe("PROCESSED");

    const outbox = await databaseService.whatsAppOutbox.findFirstOrThrow({
      where: { conversationId: inbound.conversationId },
    });
    expect(outbox.textBody).toContain("https://wa.me/2349135003350");
    expect(outbox.textBody).toContain("support@tripdly.com");
    expect(outbox.textBody).toContain("RESET");
  });
});
