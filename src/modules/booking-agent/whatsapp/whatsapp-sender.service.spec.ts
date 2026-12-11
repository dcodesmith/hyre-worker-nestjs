import { getQueueToken } from "@nestjs/bullmq";
import { ConfigService } from "@nestjs/config";
import { Test } from "@nestjs/testing";
import { WhatsAppDeliveryMode, WhatsAppOutboxStatus } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockPinoLoggerToken } from "@/testing/nest-pino-logger.mock";
import { PROCESS_WHATSAPP_OUTBOX_JOB, WHATSAPP_AGENT_QUEUE } from "../../../config/constants";
import { MetaWhatsAppClient } from "../../whatsapp/meta-whatsapp.client";
import { MetaWhatsAppApiError } from "../../whatsapp/whatsapp.error";
import type { MetaInteractiveMessagePayload } from "../../whatsapp/whatsapp.interface";
import { WhatsAppPersistenceService } from "./whatsapp-persistence.service";
import { WhatsAppSenderService } from "./whatsapp-sender.service";

describe("WhatsAppSenderService", () => {
  let service: WhatsAppSenderService;
  let persistence: Record<string, ReturnType<typeof vi.fn>>;
  let metaClient: Record<string, ReturnType<typeof vi.fn>>;
  let queueAdd: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    persistence = {
      createOutboundOutbox: vi
        .fn()
        .mockResolvedValueOnce({ id: "outbox-1" })
        .mockResolvedValueOnce({ id: "outbox-2" }),
      claimOutboxForProcessing: vi.fn().mockResolvedValue(true),
      getOutboxForDispatch: vi.fn(),
      markOutboxSent: vi.fn().mockResolvedValue(undefined),
      markOutboxFailed: vi.fn().mockResolvedValue(undefined),
    };
    metaClient = {
      sendText: vi.fn().mockResolvedValue({ messageId: "wamid.text.1" }),
      sendInteractive: vi.fn().mockResolvedValue({ messageId: "wamid.int.1" }),
      sendTemplate: vi.fn().mockResolvedValue({ messageId: "wamid.tpl.1" }),
    };
    queueAdd = vi.fn().mockResolvedValue({ id: "job-1" });

    const module = await Test.createTestingModule({
      providers: [
        WhatsAppSenderService,
        { provide: WhatsAppPersistenceService, useValue: persistence },
        { provide: MetaWhatsAppClient, useValue: metaClient },
        {
          provide: ConfigService,
          useValue: {
            get: vi.fn((key: string) =>
              key === "META_WHATSAPP_TEMPLATE_LANGUAGE" ? "en" : undefined,
            ),
          },
        },
        { provide: getQueueToken(WHATSAPP_AGENT_QUEUE), useValue: { add: queueAdd } },
      ],
    })
      .useMocker(mockPinoLoggerToken)
      .compile();

    service = module.get(WhatsAppSenderService);
  });

  it("enqueues multi-message turns as a single ordered batch job", async () => {
    await service.enqueueOutboundBatch([
      {
        conversationId: "conv-1",
        dedupeKey: "k1",
        mode: WhatsAppDeliveryMode.FREE_FORM,
        textBody: "First",
      },
      {
        conversationId: "conv-1",
        dedupeKey: "k2",
        mode: WhatsAppDeliveryMode.FREE_FORM,
        textBody: "Second",
      },
    ]);

    expect(queueAdd).toHaveBeenCalledExactlyOnceWith(
      PROCESS_WHATSAPP_OUTBOX_JOB,
      { outboxIds: ["outbox-1", "outbox-2"] },
      expect.objectContaining({ jobId: "whatsapp-outbox-batch_outbox-1" }),
    );
  });

  it("dispatches native Meta interactive payloads without stripping buttons", async () => {
    const interactive: MetaInteractiveMessagePayload = {
      type: "button",
      body: { text: "Confirm booking?" },
      action: {
        buttons: [{ type: "reply", reply: { id: "confirm", title: "Confirm Booking" } }],
      },
    };
    persistence.getOutboxForDispatch.mockResolvedValueOnce({
      id: "outbox-1",
      conversationId: "conv-1",
      mode: "FREE_FORM",
      textBody: "Confirm booking?",
      templateName: null,
      templateVariables: null,
      payload: { interactive },
      attempts: 1,
      maxAttempts: 5,
      nextAttemptAt: new Date(),
      conversation: { phoneE164: "+2348012345678" },
    });

    await service.processOutbox("outbox-1");

    expect(metaClient.sendInteractive).toHaveBeenCalledExactlyOnceWith({
      to: "+2348012345678",
      interactive,
    });
    expect(persistence.markOutboxSent).toHaveBeenCalledWith(
      expect.objectContaining({
        outboxId: "outbox-1",
        providerMessageId: "wamid.int.1",
      }),
    );
  });

  it("moves non-retryable Meta errors straight to DEAD_LETTER without rethrowing", async () => {
    persistence.getOutboxForDispatch.mockResolvedValueOnce({
      id: "outbox-1",
      conversationId: "conv-1",
      mode: "FREE_FORM",
      textBody: "Hello",
      templateName: null,
      templateVariables: null,
      payload: null,
      attempts: 1,
      maxAttempts: 5,
      nextAttemptAt: new Date(),
      conversation: { phoneE164: "+2348012345678" },
    });
    metaClient.sendText.mockRejectedValueOnce(
      new MetaWhatsAppApiError("Invalid token", { status: 401, code: 190, retryable: false }),
    );

    await expect(service.processOutbox("outbox-1")).resolves.toBeUndefined();
    expect(persistence.markOutboxFailed).toHaveBeenCalledWith(
      "outbox-1",
      WhatsAppOutboxStatus.DEAD_LETTER,
      "Invalid token",
      expect.any(Date),
    );
  });

  it("rethrows retryable Meta errors so BullMQ backs off and retries", async () => {
    persistence.getOutboxForDispatch.mockResolvedValueOnce({
      id: "outbox-1",
      conversationId: "conv-1",
      mode: "FREE_FORM",
      textBody: "Hello",
      templateName: null,
      templateVariables: null,
      payload: null,
      attempts: 1,
      maxAttempts: 5,
      nextAttemptAt: new Date(),
      conversation: { phoneE164: "+2348012345678" },
    });
    metaClient.sendText.mockRejectedValueOnce(
      new MetaWhatsAppApiError("Rate limit", { status: 429, code: 130429, retryable: true }),
    );

    await expect(service.processOutbox("outbox-1")).rejects.toThrow("Rate limit");
    expect(persistence.markOutboxFailed).toHaveBeenCalledWith(
      "outbox-1",
      WhatsAppOutboxStatus.FAILED,
      "Rate limit",
      expect.any(Date),
    );
  });
});
