import { getQueueToken } from "@nestjs/bullmq";
import { ConfigService } from "@nestjs/config";
import { Test } from "@nestjs/testing";
import { WhatsAppMessageKind } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockPinoLoggerToken } from "@/testing/nest-pino-logger.mock";
import { PROCESS_WHATSAPP_INBOUND_JOB, WHATSAPP_AGENT_QUEUE } from "../../../config/constants";
import { MetaWhatsAppClient } from "../../whatsapp/meta-whatsapp.client";
import type { MetaWebhookPayload } from "../booking-agent.interface";
import { BookingAgentWindowPolicyService } from "../booking-agent-window-policy.service";
import { WhatsAppIngressService } from "./whatsapp-ingress.service";
import { WhatsAppPersistenceService } from "./whatsapp-persistence.service";

describe("WhatsAppIngressService", () => {
  let service: WhatsAppIngressService;
  let persistence: Record<string, ReturnType<typeof vi.fn>>;
  let queueAdd: ReturnType<typeof vi.fn>;
  let markAsReadAndType: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    persistence = {
      hasInboundDedupeKey: vi.fn().mockResolvedValue(false),
      upsertConversationForInbound: vi.fn().mockResolvedValue({ id: "conv-1" }),
      createInboundMessage: vi.fn().mockResolvedValue({ id: "msg-1" }),
      deleteInboundMessage: vi.fn().mockResolvedValue(undefined),
      markInboundMessageQueued: vi.fn().mockResolvedValue(undefined),
      applyOutboundDeliveryStatus: vi.fn().mockResolvedValue(true),
      isUniqueViolation: vi.fn().mockReturnValue(false),
    };
    queueAdd = vi.fn().mockResolvedValue({ id: "job-1" });
    markAsReadAndType = vi.fn().mockResolvedValue(undefined);

    const module = await Test.createTestingModule({
      providers: [
        WhatsAppIngressService,
        BookingAgentWindowPolicyService,
        { provide: WhatsAppPersistenceService, useValue: persistence },
        { provide: MetaWhatsAppClient, useValue: { markAsReadAndType } },
        {
          provide: ConfigService,
          useValue: {
            get: vi.fn((key: string) =>
              key === "META_WHATSAPP_PHONE_NUMBER_ID" ? "109876543210" : undefined,
            ),
          },
        },
        { provide: getQueueToken(WHATSAPP_AGENT_QUEUE), useValue: { add: queueAdd } },
      ],
    })
      .useMocker(mockPinoLoggerToken)
      .compile();

    service = module.get(WhatsAppIngressService);
  });

  it("persists delivery status updates even when inbound booking-agent processing is disabled", async () => {
    const payload: MetaWebhookPayload = {
      object: "whatsapp_business_account",
      entry: [
        {
          id: "waba-1",
          changes: [
            {
              field: "messages",
              value: {
                statuses: [{ id: "wamid.out.1", status: "delivered", timestamp: "1760000000" }],
                messages: [
                  {
                    id: "wamid.in.1",
                    from: "2348012345678",
                    type: "text",
                    text: { body: "Hi" },
                  },
                ],
              },
            },
          ],
        },
      ],
    };

    await service.handleMetaWebhook(payload, { processInboundMessages: false });

    expect(persistence.applyOutboundDeliveryStatus).toHaveBeenCalledWith({
      id: "wamid.out.1",
      status: "delivered",
      timestamp: "1760000000",
    });
    expect(persistence.upsertConversationForInbound).not.toHaveBeenCalled();
    expect(queueAdd).not.toHaveBeenCalled();
  });

  it("ignores duplicate replayed webhooks BEFORE mutating conversation windowExpiresAt", async () => {
    persistence.hasInboundDedupeKey.mockResolvedValueOnce(true);

    await service.handleMetaWebhook({
      object: "whatsapp_business_account",
      entry: [
        {
          changes: [
            {
              field: "messages",
              value: {
                messages: [
                  {
                    id: "wamid.dup.1",
                    from: "2348012345678",
                    type: "text",
                    text: { body: "Replay" },
                  },
                ],
              },
            },
          ],
        },
      ],
    });

    expect(persistence.upsertConversationForInbound).not.toHaveBeenCalled();
    expect(persistence.createInboundMessage).not.toHaveBeenCalled();
    expect(queueAdd).not.toHaveBeenCalled();
  });

  it("persists inbound Meta messages, enqueues BullMQ job, and sends typing indicator", async () => {
    await service.handleMetaWebhook({
      object: "whatsapp_business_account",
      entry: [
        {
          changes: [
            {
              field: "messages",
              value: {
                contacts: [{ wa_id: "2348012345678", profile: { name: "Ada" } }],
                messages: [
                  {
                    id: "wamid.in.2",
                    from: "2348012345678",
                    type: "text",
                    text: { body: "Need a Prado" },
                  },
                ],
              },
            },
          ],
        },
      ],
    });

    expect(persistence.upsertConversationForInbound).toHaveBeenCalledWith(
      expect.objectContaining({
        phoneE164: "+2348012345678",
        waId: "2348012345678",
        profileName: "Ada",
      }),
    );
    expect(persistence.createInboundMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: "conv-1",
        providerMessageSid: "wamid.in.2",
        dedupeKey: "meta:inbound:id:wamid.in.2",
        kind: WhatsAppMessageKind.TEXT,
        body: "Need a Prado",
      }),
    );
    expect(queueAdd).toHaveBeenCalledWith(
      PROCESS_WHATSAPP_INBOUND_JOB,
      {
        conversationId: "conv-1",
        messageId: "msg-1",
        dedupeKey: "meta:inbound:id:wamid.in.2",
      },
      expect.objectContaining({ jobId: "meta_inbound_id_wamid.in.2" }),
    );
    expect(markAsReadAndType).toHaveBeenCalledExactlyOnceWith("wamid.in.2");
    expect(persistence.markInboundMessageQueued).toHaveBeenCalledWith("msg-1");
  });

  it("cleans up the persisted inbound message if BullMQ enqueue fails", async () => {
    queueAdd.mockRejectedValueOnce(new Error("Redis down"));

    await expect(
      service.handleMetaWebhook({
        entry: [
          {
            changes: [
              {
                field: "messages",
                value: {
                  messages: [
                    {
                      id: "wamid.in.3",
                      from: "2348012345678",
                      type: "text",
                      text: { body: "Hello" },
                    },
                  ],
                },
              },
            ],
          },
        ],
      }),
    ).rejects.toThrow("Redis down");

    expect(persistence.deleteInboundMessage).toHaveBeenCalledWith("msg-1");
    expect(markAsReadAndType).not.toHaveBeenCalled();
  });

  it("ignores webhook events addressed to a different WABA phone_number_id", async () => {
    await service.handleMetaWebhook({
      object: "whatsapp_business_account",
      entry: [
        {
          changes: [
            {
              field: "messages",
              value: {
                metadata: { phone_number_id: "999999999999" },
                messages: [
                  {
                    id: "wamid.other-num.1",
                    from: "2348012345678",
                    type: "text",
                    text: { body: "Wrong number" },
                  },
                ],
                statuses: [{ id: "wamid.other-status.1", status: "delivered" }],
              },
            },
          ],
        },
      ],
    });

    expect(persistence.applyOutboundDeliveryStatus).not.toHaveBeenCalled();
    expect(persistence.upsertConversationForInbound).not.toHaveBeenCalled();
    expect(queueAdd).not.toHaveBeenCalled();
  });
});
