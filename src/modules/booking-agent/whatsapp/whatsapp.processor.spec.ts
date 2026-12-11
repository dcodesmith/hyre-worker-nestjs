import { getQueueToken } from "@nestjs/bullmq";
import { ConfigService } from "@nestjs/config";
import { Test, type TestingModule } from "@nestjs/testing";
import { WhatsAppDeliveryMode, WhatsAppMessageKind } from "@prisma/client";
import type { Job } from "bullmq";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockPinoLoggerToken } from "@/testing/nest-pino-logger.mock";
import {
  PROCESS_WHATSAPP_ACCOUNT_LINK_NOTIFICATION_JOB,
  PROCESS_WHATSAPP_INACTIVITY_CLEAR_JOB,
  PROCESS_WHATSAPP_INACTIVITY_NUDGE_JOB,
  PROCESS_WHATSAPP_INBOUND_JOB,
  PROCESS_WHATSAPP_OUTBOX_JOB,
  WHATSAPP_AGENT_QUEUE,
} from "../../../config/constants";
import { EmailService } from "../../email/email.service";
import { captureTerminalJobFailure } from "../../infra/queue-infra/bullmq-telemetry";

const { captureTerminalJobFailureMock } = vi.hoisted(() => ({
  captureTerminalJobFailureMock: vi.fn(),
}));

vi.mock("../../infra/queue-infra/bullmq-telemetry", () => ({
  captureTerminalJobFailure: captureTerminalJobFailureMock,
}));

import { WhatsAppProcessingLockAcquireFailedException } from "../booking-agent.error";
import type {
  ProcessWhatsAppAccountLinkNotificationJobData,
  WhatsAppAgentJobData,
} from "../booking-agent.interface";
import { BookingAgentOrchestratorService } from "../booking-agent-orchestrator.service";
import { BookingAgentStateService } from "../conversation/booking-agent-state.service";
import { WhatsAppProcessor } from "./whatsapp.processor";
import { WhatsAppAudioTranscriptionService } from "./whatsapp-audio-transcription.service";
import { WhatsAppPersistenceService } from "./whatsapp-persistence.service";
import { WhatsAppSenderService } from "./whatsapp-sender.service";

type ProcessorTestInternals = {
  acquireProcessingLockWithBackoff: (conversationId: string, lockToken: string) => Promise<boolean>;
};

function buildJob(
  name: string,
  data: WhatsAppAgentJobData,
): Job<WhatsAppAgentJobData, unknown, string> {
  return { name, data } as unknown as Job<WhatsAppAgentJobData, unknown, string>;
}

describe("WhatsAppProcessor", () => {
  let moduleRef: TestingModule;
  let processor: WhatsAppProcessor;
  let persistenceService: {
    acquireProcessingLock: ReturnType<typeof vi.fn>;
    getConversationActivity: ReturnType<typeof vi.fn>;
    getConversationLinkState: ReturnType<typeof vi.fn>;
    getInboundMessageContext: ReturnType<typeof vi.fn>;
    markConversationHandoff: ReturnType<typeof vi.fn>;
    clearConversationHandoff: ReturnType<typeof vi.fn>;
    markInboundMessageProcessed: ReturnType<typeof vi.fn>;
    markInboundMessageFailed: ReturnType<typeof vi.fn>;
    releaseProcessingLock: ReturnType<typeof vi.fn>;
    synchronizeConversationIdentity: ReturnType<typeof vi.fn>;
    getPendingLinkNotificationEmail: ReturnType<typeof vi.fn>;
    markLinkNotificationCompleted: ReturnType<typeof vi.fn>;
  };
  let orchestratorService: {
    decide: ReturnType<typeof vi.fn>;
  };
  let bookingAgentStateService: {
    loadState: ReturnType<typeof vi.fn>;
    clearState: ReturnType<typeof vi.fn>;
    findConversationIdByBookingId: ReturnType<typeof vi.fn>;
    clearStateForBooking: ReturnType<typeof vi.fn>;
  };
  let senderService: {
    enqueueOutbound: ReturnType<typeof vi.fn>;
    enqueueOutboundBatch: ReturnType<typeof vi.fn>;
    processOutbox: ReturnType<typeof vi.fn>;
    processOutboxBatch: ReturnType<typeof vi.fn>;
  };
  let audioTranscriptionService: {
    transcribeInboundAudio: ReturnType<typeof vi.fn>;
  };
  let whatsappAgentQueue: {
    add: ReturnType<typeof vi.fn>;
    getJob: ReturnType<typeof vi.fn>;
  };
  let emailService: {
    sendEmail: ReturnType<typeof vi.fn>;
  };
  let configService: {
    get: ReturnType<typeof vi.fn>;
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    persistenceService = {
      acquireProcessingLock: vi.fn(),
      getConversationActivity: vi.fn(),
      getConversationLinkState: vi
        .fn()
        .mockResolvedValue({ linkedUserId: null, linkStatus: "UNLINKED" }),
      getInboundMessageContext: vi.fn(),
      markConversationHandoff: vi.fn(),
      clearConversationHandoff: vi.fn(),
      markInboundMessageProcessed: vi.fn(),
      markInboundMessageFailed: vi.fn(),
      releaseProcessingLock: vi.fn(),
      synchronizeConversationIdentity: vi.fn().mockResolvedValue(null),
      getPendingLinkNotificationEmail: vi.fn(),
      markLinkNotificationCompleted: vi.fn(),
    };
    orchestratorService = {
      decide: vi.fn(),
    };
    bookingAgentStateService = {
      loadState: vi.fn(),
      clearState: vi.fn(),
      findConversationIdByBookingId: vi.fn().mockResolvedValue(null),
      clearStateForBooking: vi.fn().mockResolvedValue(true),
    };
    senderService = {
      enqueueOutbound: vi.fn(),
      enqueueOutboundBatch: vi.fn(),
      processOutbox: vi.fn(),
      processOutboxBatch: vi.fn(),
    };
    audioTranscriptionService = {
      transcribeInboundAudio: vi.fn(),
    };
    whatsappAgentQueue = {
      add: vi.fn().mockResolvedValue(undefined),
      getJob: vi.fn().mockResolvedValue(null),
    };
    emailService = {
      sendEmail: vi.fn().mockResolvedValue({ data: { id: "email-1" } }),
    };
    configService = {
      get: vi.fn().mockReturnValue("ops@example.com"),
    };

    moduleRef = await Test.createTestingModule({
      providers: [
        WhatsAppProcessor,
        {
          provide: WhatsAppPersistenceService,
          useValue: persistenceService,
        },
        {
          provide: BookingAgentOrchestratorService,
          useValue: orchestratorService,
        },
        {
          provide: BookingAgentStateService,
          useValue: bookingAgentStateService,
        },
        {
          provide: WhatsAppSenderService,
          useValue: senderService,
        },
        {
          provide: WhatsAppAudioTranscriptionService,
          useValue: audioTranscriptionService,
        },
        {
          provide: getQueueToken(WHATSAPP_AGENT_QUEUE),
          useValue: whatsappAgentQueue,
        },
        {
          provide: EmailService,
          useValue: emailService,
        },
        {
          provide: ConfigService,
          useValue: configService,
        },
      ],
    })
      .useMocker(mockPinoLoggerToken)
      .compile();

    processor = moduleRef.get(WhatsAppProcessor);
  });

  it("throws when lock cannot be acquired", async () => {
    persistenceService.acquireProcessingLock.mockResolvedValue(false);
    vi.spyOn(
      processor as unknown as ProcessorTestInternals,
      "acquireProcessingLockWithBackoff",
    ).mockResolvedValue(false);

    await expect(
      processor.process(
        buildJob(PROCESS_WHATSAPP_INBOUND_JOB, {
          conversationId: "conv-1",
          messageId: "msg-1",
          dedupeKey: "dedupe-1",
        }),
      ),
    ).rejects.toBeInstanceOf(WhatsAppProcessingLockAcquireFailedException);
  });

  it("processes inbound flow and releases lock", async () => {
    persistenceService.acquireProcessingLock.mockResolvedValue(true);
    persistenceService.getInboundMessageContext.mockResolvedValue({
      id: "msg-1",
      conversationId: "conv-1",
      body: "book me an suv",
      kind: WhatsAppMessageKind.TEXT,
      mediaUrl: null,
      mediaContentType: null,
      rawPayload: {},
      conversation: { windowExpiresAt: new Date("2026-03-01T00:00:00.000Z") },
    });
    persistenceService.getConversationLinkState.mockResolvedValue({
      linkedUserId: "user_linked_123",
      linkStatus: "LINKED",
    });
    orchestratorService.decide.mockResolvedValue({
      enqueueOutbox: [
        {
          conversationId: "conv-1",
          dedupeKey: "out-1",
          mode: WhatsAppDeliveryMode.FREE_FORM,
          textBody: "ok",
        },
      ],
      markAsHandoff: { reason: "USER_REQUESTED_AGENT" },
      resultingStage: "collecting",
    });

    await processor.process(
      buildJob(PROCESS_WHATSAPP_INBOUND_JOB, {
        conversationId: "conv-1",
        messageId: "msg-1",
        dedupeKey: "dedupe-1",
      }),
    );

    expect(senderService.enqueueOutboundBatch).toHaveBeenCalledTimes(1);
    expect(persistenceService.markConversationHandoff).toHaveBeenCalledWith(
      "conv-1",
      "USER_REQUESTED_AGENT",
    );
    expect(whatsappAgentQueue.add).not.toHaveBeenCalledWith(
      PROCESS_WHATSAPP_INACTIVITY_NUDGE_JOB,
      expect.anything(),
      expect.anything(),
    );
    expect(persistenceService.markInboundMessageProcessed).toHaveBeenCalledWith("msg-1");
    expect(persistenceService.releaseProcessingLock).toHaveBeenCalledWith(
      "conv-1",
      expect.any(String),
    );
    expect(persistenceService.synchronizeConversationIdentity).toHaveBeenCalledWith(
      "conv-1",
      expect.any(Function),
    );
    expect(
      persistenceService.synchronizeConversationIdentity.mock.invocationCallOrder[0],
    ).toBeLessThan(persistenceService.getInboundMessageContext.mock.invocationCallOrder[0]);
    expect(whatsappAgentQueue.add).not.toHaveBeenCalledWith(
      PROCESS_WHATSAPP_ACCOUNT_LINK_NOTIFICATION_JOB,
      expect.anything(),
      expect.anything(),
    );
  });

  it("enqueues both the options intro and vehicle card returned by the booking turn", async () => {
    persistenceService.acquireProcessingLock.mockResolvedValue(true);
    persistenceService.getInboundMessageContext.mockResolvedValue({
      id: "msg-vehicle-type",
      conversationId: "conv-airport",
      body: "SUV",
      kind: WhatsAppMessageKind.TEXT,
      mediaUrl: null,
      mediaContentType: null,
      rawPayload: {},
      conversation: { windowExpiresAt: new Date("2026-10-29T10:00:00.000Z") },
    });
    const intro = {
      conversationId: "conv-airport",
      dedupeKey: "booking-agent:msg-vehicle-type:intro",
      mode: WhatsAppDeliveryMode.FREE_FORM,
      textBody: "Here are your options! Tap Select on the one you'd like to book.",
    };
    const vehicleCard = {
      conversationId: "conv-airport",
      dedupeKey: "booking-agent:msg-vehicle-type:vehicle:0",
      mode: WhatsAppDeliveryMode.FREE_FORM,
      textBody: "Option 1: Toyota Prado · ₦150,000",
      metaInteractive: {
        type: "button" as const,
        header: {
          type: "image" as const,
          image: { link: "https://cdn.tripdly.com/airport-suv.jpg" },
        },
        body: { text: "Option 1: Toyota Prado · ₦150,000" },
        action: {
          buttons: [{ type: "reply" as const, reply: { id: "airport_suv", title: "Select" } }],
        },
      },
    };
    orchestratorService.decide.mockResolvedValue({
      enqueueOutbox: [intro, vehicleCard],
      resultingStage: "presenting_options",
    });

    await processor.process(
      buildJob(PROCESS_WHATSAPP_INBOUND_JOB, {
        conversationId: "conv-airport",
        messageId: "msg-vehicle-type",
        dedupeKey: "dedupe-vehicle-type",
      }),
    );

    expect(senderService.enqueueOutboundBatch).toHaveBeenCalledTimes(1);
    expect(senderService.enqueueOutboundBatch).toHaveBeenCalledWith([intro, vehicleCard]);
  });

  it("enqueues account-link notification after identity sync returns a pending link", async () => {
    persistenceService.acquireProcessingLock.mockResolvedValue(true);
    persistenceService.synchronizeConversationIdentity.mockResolvedValue({
      userId: "user-linked",
      linkedAt: "2026-03-01T12:00:00.000Z",
    });
    persistenceService.getInboundMessageContext.mockResolvedValue(null);

    await processor.process(
      buildJob(PROCESS_WHATSAPP_INBOUND_JOB, {
        conversationId: "conv-1",
        messageId: "msg-1",
        dedupeKey: "dedupe-1",
      }),
    );

    expect(whatsappAgentQueue.add).toHaveBeenCalledWith(
      PROCESS_WHATSAPP_ACCOUNT_LINK_NOTIFICATION_JOB,
      {
        conversationId: "conv-1",
        userId: "user-linked",
        linkedAt: "2026-03-01T12:00:00.000Z",
      },
      {
        jobId: "whatsapp-account-link_conv-1_msg-1",
      },
    );
  });

  it("retries the inbound message when clearing state for an identity change fails", async () => {
    persistenceService.acquireProcessingLock.mockResolvedValue(true);
    persistenceService.synchronizeConversationIdentity.mockImplementation(
      async (_conversationId: string, beforeIdentityChange: () => Promise<void>) => {
        await beforeIdentityChange();
      },
    );
    bookingAgentStateService.clearState.mockRejectedValue(new Error("redis unavailable"));

    await expect(
      processor.process(
        buildJob(PROCESS_WHATSAPP_INBOUND_JOB, {
          conversationId: "conv-1",
          messageId: "msg-1",
          dedupeKey: "dedupe-1",
        }),
      ),
    ).rejects.toThrow("redis unavailable");

    expect(bookingAgentStateService.clearState).toHaveBeenCalledWith("conv-1");
    expect(persistenceService.getInboundMessageContext).not.toHaveBeenCalled();
    expect(orchestratorService.decide).not.toHaveBeenCalled();
    expect(persistenceService.markInboundMessageFailed).toHaveBeenCalledWith(
      "msg-1",
      expect.stringContaining("redis unavailable"),
    );
    expect(persistenceService.releaseProcessingLock).toHaveBeenCalledWith(
      "conv-1",
      expect.any(String),
    );
  });

  it("marks handoff inbound processed without calling the orchestrator", async () => {
    persistenceService.acquireProcessingLock.mockResolvedValue(true);
    persistenceService.getInboundMessageContext.mockResolvedValue({
      id: "msg-1",
      conversationId: "conv-1",
      body: "still waiting",
      kind: WhatsAppMessageKind.TEXT,
      mediaUrl: null,
      mediaContentType: null,
      rawPayload: {},
      conversation: {
        status: "HANDOFF",
        windowExpiresAt: new Date("2026-03-01T00:00:00.000Z"),
      },
    });

    await processor.process(
      buildJob(PROCESS_WHATSAPP_INBOUND_JOB, {
        conversationId: "conv-1",
        messageId: "msg-1",
        dedupeKey: "dedupe-1",
      }),
    );

    expect(orchestratorService.decide).not.toHaveBeenCalled();
    expect(persistenceService.clearConversationHandoff).not.toHaveBeenCalled();
    expect(persistenceService.markInboundMessageProcessed).toHaveBeenCalledWith("msg-1");
    expect(persistenceService.releaseProcessingLock).toHaveBeenCalledWith(
      "conv-1",
      expect.any(String),
    );
  });

  it.each(["RESET", "start over", "  START OVER  "])(
    "runs the orchestrator and clears handoff for %s",
    async (body) => {
      persistenceService.acquireProcessingLock.mockResolvedValue(true);
      persistenceService.getInboundMessageContext.mockResolvedValue({
        id: "msg-1",
        conversationId: "conv-1",
        body,
        kind: WhatsAppMessageKind.TEXT,
        mediaUrl: null,
        mediaContentType: null,
        rawPayload: {},
        conversation: {
          status: "HANDOFF",
          windowExpiresAt: new Date("2026-03-01T00:00:00.000Z"),
        },
      });
      orchestratorService.decide.mockResolvedValue({
        enqueueOutbox: [],
        resultingStage: "greeting",
      });

      await processor.process(
        buildJob(PROCESS_WHATSAPP_INBOUND_JOB, {
          conversationId: "conv-1",
          messageId: "msg-1",
          dedupeKey: "dedupe-1",
        }),
      );

      expect(orchestratorService.decide).toHaveBeenCalledWith(
        expect.objectContaining({
          body,
          conversationId: "conv-1",
        }),
      );
      expect(orchestratorService.decide.mock.invocationCallOrder[0]).toBeLessThan(
        persistenceService.clearConversationHandoff.mock.invocationCallOrder[0],
      );
      expect(persistenceService.clearConversationHandoff).toHaveBeenCalledWith("conv-1");
      expect(persistenceService.markInboundMessageProcessed).toHaveBeenCalledWith("msg-1");
    },
  );

  it("forwards linked customerId from conversation context to orchestrator", async () => {
    persistenceService.acquireProcessingLock.mockResolvedValue(true);
    persistenceService.getInboundMessageContext.mockResolvedValue({
      id: "msg-1",
      conversationId: "conv-1",
      body: "book me an suv",
      kind: WhatsAppMessageKind.TEXT,
      mediaUrl: null,
      mediaContentType: null,
      rawPayload: {},
      conversation: {
        windowExpiresAt: new Date("2026-03-01T00:00:00.000Z"),
      },
    });
    persistenceService.getConversationLinkState.mockResolvedValue({
      linkedUserId: "user_linked_123",
      linkStatus: "LINKED",
    });
    orchestratorService.decide.mockResolvedValue({
      enqueueOutbox: [],
      resultingStage: "collecting",
    });

    await processor.process(
      buildJob(PROCESS_WHATSAPP_INBOUND_JOB, {
        conversationId: "conv-1",
        messageId: "msg-1",
        dedupeKey: "dedupe-1",
      }),
    );

    expect(persistenceService.getConversationLinkState).toHaveBeenCalledWith("conv-1");
    expect(orchestratorService.decide).toHaveBeenCalledWith(
      expect.objectContaining({
        customerId: "user_linked_123",
      }),
    );
  });

  it("marks message failed on orchestrator error and still releases lock", async () => {
    persistenceService.acquireProcessingLock.mockResolvedValue(true);
    persistenceService.getInboundMessageContext.mockResolvedValue({
      id: "msg-1",
      conversationId: "conv-1",
      body: "book me an suv",
      kind: WhatsAppMessageKind.TEXT,
      mediaUrl: null,
      mediaContentType: null,
      rawPayload: {},
      conversation: { windowExpiresAt: new Date("2026-03-01T00:00:00.000Z") },
    });
    orchestratorService.decide.mockRejectedValue(new Error("orchestrator failed"));

    await expect(
      processor.process(
        buildJob(PROCESS_WHATSAPP_INBOUND_JOB, {
          conversationId: "conv-1",
          messageId: "msg-1",
          dedupeKey: "dedupe-1",
        }),
      ),
    ).rejects.toThrow("orchestrator failed");

    expect(persistenceService.markInboundMessageFailed).toHaveBeenCalledWith(
      "msg-1",
      "orchestrator failed",
    );
    expect(persistenceService.releaseProcessingLock).toHaveBeenCalledWith(
      "conv-1",
      expect.any(String),
    );
  });

  it("transcribes audio and sends transcribed text to orchestrator", async () => {
    persistenceService.acquireProcessingLock.mockResolvedValue(true);
    persistenceService.getInboundMessageContext.mockResolvedValue({
      id: "msg-1",
      conversationId: "conv-1",
      body: null,
      kind: WhatsAppMessageKind.AUDIO,
      mediaUrl: "meta_media_123",
      mediaContentType: "audio/ogg",
      rawPayload: {},
      conversation: { windowExpiresAt: new Date("2026-03-01T00:00:00.000Z") },
    });
    audioTranscriptionService.transcribeInboundAudio.mockResolvedValue("book a camry tomorrow");
    orchestratorService.decide.mockResolvedValue({
      enqueueOutbox: [],
      resultingStage: "collecting",
    });

    await processor.process(
      buildJob(PROCESS_WHATSAPP_INBOUND_JOB, {
        conversationId: "conv-1",
        messageId: "msg-1",
        dedupeKey: "dedupe-1",
      }),
    );

    expect(audioTranscriptionService.transcribeInboundAudio).toHaveBeenCalledWith({
      mediaId: "meta_media_123",
      mediaContentType: "audio/ogg",
      traceId: "conv-1:msg-1",
    });
    expect(orchestratorService.decide).toHaveBeenCalledWith(
      expect.objectContaining({
        body: "book a camry tomorrow",
        kind: WhatsAppMessageKind.TEXT,
      }),
    );
  });

  it("falls back to audio kind when transcription fails", async () => {
    persistenceService.acquireProcessingLock.mockResolvedValue(true);
    persistenceService.getInboundMessageContext.mockResolvedValue({
      id: "msg-1",
      conversationId: "conv-1",
      body: null,
      kind: WhatsAppMessageKind.AUDIO,
      mediaUrl: "meta_media_fallback_123",
      mediaContentType: "audio/ogg",
      rawPayload: {},
      conversation: { windowExpiresAt: new Date("2026-03-01T00:00:00.000Z") },
    });
    audioTranscriptionService.transcribeInboundAudio.mockRejectedValue(new Error("timeout"));
    orchestratorService.decide.mockResolvedValue({
      enqueueOutbox: [],
      resultingStage: "collecting",
    });

    await processor.process(
      buildJob(PROCESS_WHATSAPP_INBOUND_JOB, {
        conversationId: "conv-1",
        messageId: "msg-1",
        dedupeKey: "dedupe-1",
      }),
    );

    expect(orchestratorService.decide).toHaveBeenCalledWith(
      expect.objectContaining({
        body: undefined,
        kind: WhatsAppMessageKind.AUDIO,
      }),
    );
  });

  it("schedules inactivity nudge after nudgeable stage response", async () => {
    persistenceService.acquireProcessingLock.mockResolvedValue(true);
    persistenceService.getInboundMessageContext.mockResolvedValue({
      id: "msg-1",
      conversationId: "conv-1",
      body: "book me an suv",
      kind: WhatsAppMessageKind.TEXT,
      mediaUrl: null,
      mediaContentType: null,
      rawPayload: {},
      conversation: { windowExpiresAt: new Date("2026-03-01T00:00:00.000Z") },
    });
    orchestratorService.decide.mockResolvedValue({
      enqueueOutbox: [],
      resultingStage: "awaiting_payment",
    });

    await processor.process(
      buildJob(PROCESS_WHATSAPP_INBOUND_JOB, {
        conversationId: "conv-1",
        messageId: "msg-1",
        dedupeKey: "dedupe-1",
      }),
    );

    expect(whatsappAgentQueue.add).toHaveBeenCalledWith(
      PROCESS_WHATSAPP_INACTIVITY_NUDGE_JOB,
      expect.objectContaining({
        conversationId: "conv-1",
        messageId: "msg-1",
      }),
      expect.objectContaining({
        jobId: "whatsapp-inactivity-nudge_conv-1",
        delay: 10 * 60 * 1000,
      }),
    );
  });

  it("schedules inactivity nudge when resulting stage is collecting", async () => {
    persistenceService.acquireProcessingLock.mockResolvedValue(true);
    persistenceService.getInboundMessageContext.mockResolvedValue({
      id: "msg-1",
      conversationId: "conv-1",
      body: "book me an suv",
      kind: WhatsAppMessageKind.TEXT,
      mediaUrl: null,
      mediaContentType: null,
      rawPayload: {},
      conversation: { windowExpiresAt: new Date("2026-03-01T00:00:00.000Z") },
    });
    orchestratorService.decide.mockResolvedValue({
      enqueueOutbox: [],
      resultingStage: "collecting",
    });

    await processor.process(
      buildJob(PROCESS_WHATSAPP_INBOUND_JOB, {
        conversationId: "conv-1",
        messageId: "msg-1",
        dedupeKey: "dedupe-1",
      }),
    );

    expect(whatsappAgentQueue.add).toHaveBeenCalledWith(
      PROCESS_WHATSAPP_INACTIVITY_NUDGE_JOB,
      expect.objectContaining({
        conversationId: "conv-1",
        messageId: "msg-1",
      }),
      expect.objectContaining({
        jobId: "whatsapp-inactivity-nudge_conv-1",
        delay: 10 * 60 * 1000,
      }),
    );
  });

  it("cancels pending inactivity jobs when a new inbound message arrives", async () => {
    const removeNudge = vi.fn().mockResolvedValue(undefined);
    const removeClear = vi.fn().mockResolvedValue(undefined);
    whatsappAgentQueue.getJob
      .mockResolvedValueOnce({ remove: removeNudge })
      .mockResolvedValueOnce({ remove: removeClear });

    persistenceService.acquireProcessingLock.mockResolvedValue(true);
    persistenceService.getInboundMessageContext.mockResolvedValue({
      id: "msg-1",
      conversationId: "conv-1",
      body: "hello",
      kind: WhatsAppMessageKind.TEXT,
      mediaUrl: null,
      mediaContentType: null,
      rawPayload: {},
      conversation: { windowExpiresAt: null },
    });
    orchestratorService.decide.mockResolvedValue({
      enqueueOutbox: [],
      resultingStage: "collecting",
    });

    await processor.process(
      buildJob(PROCESS_WHATSAPP_INBOUND_JOB, {
        conversationId: "conv-1",
        messageId: "msg-1",
        dedupeKey: "dedupe-1",
      }),
    );

    expect(whatsappAgentQueue.getJob).toHaveBeenCalledWith("whatsapp-inactivity-nudge_conv-1");
    expect(whatsappAgentQueue.getJob).toHaveBeenCalledWith("whatsapp-inactivity-clear_conv-1");
    expect(removeNudge).toHaveBeenCalledTimes(1);
    expect(removeClear).toHaveBeenCalledTimes(1);
  });

  it("continues inbound processing when removing an inactivity job races with activation", async () => {
    const removeNudge = vi
      .fn()
      .mockRejectedValue(new Error("Could not remove job because it is active"));
    const removeClear = vi.fn().mockResolvedValue(undefined);
    whatsappAgentQueue.getJob
      .mockResolvedValueOnce({ remove: removeNudge })
      .mockResolvedValueOnce({ remove: removeClear });

    persistenceService.acquireProcessingLock.mockResolvedValue(true);
    persistenceService.getInboundMessageContext.mockResolvedValue({
      id: "msg-1",
      conversationId: "conv-1",
      body: "hello",
      kind: WhatsAppMessageKind.TEXT,
      mediaUrl: null,
      mediaContentType: null,
      rawPayload: {},
      conversation: { windowExpiresAt: null },
    });
    orchestratorService.decide.mockResolvedValue({
      enqueueOutbox: [],
      resultingStage: "collecting",
    });

    await expect(
      processor.process(
        buildJob(PROCESS_WHATSAPP_INBOUND_JOB, {
          conversationId: "conv-1",
          messageId: "msg-1",
          dedupeKey: "dedupe-1",
        }),
      ),
    ).resolves.toEqual({ success: true });

    expect(removeNudge).toHaveBeenCalledTimes(1);
    expect(removeClear).toHaveBeenCalledTimes(1);
    expect(persistenceService.markInboundMessageProcessed).toHaveBeenCalledWith("msg-1");
    expect(persistenceService.markInboundMessageFailed).not.toHaveBeenCalled();
  });

  it("processes inactivity nudge job and schedules clear job", async () => {
    bookingAgentStateService.loadState.mockResolvedValue({ stage: "confirming" });

    await processor.process(
      buildJob(PROCESS_WHATSAPP_INACTIVITY_NUDGE_JOB, {
        conversationId: "conv-1",
        messageId: "msg-1",
        scheduledAtMs: 1000,
      }),
    );

    expect(senderService.enqueueOutbound).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: "conv-1",
        dedupeKey: "inactivity-nudge:conv-1:1000",
        mode: WhatsAppDeliveryMode.FREE_FORM,
      }),
    );
    expect(whatsappAgentQueue.add).toHaveBeenCalledWith(
      PROCESS_WHATSAPP_INACTIVITY_CLEAR_JOB,
      { conversationId: "conv-1", nudgeScheduledAtMs: 1000 },
      expect.objectContaining({
        jobId: "whatsapp-inactivity-clear_conv-1",
        delay: 5 * 60 * 1000,
      }),
    );
  });

  it("clears state when inactivity grace period elapses without reply", async () => {
    persistenceService.acquireProcessingLock.mockResolvedValue(true);
    bookingAgentStateService.loadState.mockResolvedValue({ stage: "confirming" });
    persistenceService.getConversationActivity.mockResolvedValue({
      lastInboundAt: new Date(1000),
    });

    await processor.process(
      buildJob(PROCESS_WHATSAPP_INACTIVITY_CLEAR_JOB, {
        conversationId: "conv-1",
        nudgeScheduledAtMs: 1000,
      }),
    );

    expect(bookingAgentStateService.clearState).toHaveBeenCalledWith("conv-1");
    expect(senderService.enqueueOutbound).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: "conv-1",
        dedupeKey: "inactivity-clear:conv-1:1000",
        mode: WhatsAppDeliveryMode.FREE_FORM,
      }),
    );
    expect(persistenceService.releaseProcessingLock).toHaveBeenCalledWith(
      "conv-1",
      expect.any(String),
    );
  });

  it("does not clear state when user replies during grace period", async () => {
    persistenceService.acquireProcessingLock.mockResolvedValue(true);
    bookingAgentStateService.loadState.mockResolvedValue({ stage: "confirming" });
    persistenceService.getConversationActivity.mockResolvedValue({
      lastInboundAt: new Date(3000),
    });

    await processor.process(
      buildJob(PROCESS_WHATSAPP_INACTIVITY_CLEAR_JOB, {
        conversationId: "conv-1",
        nudgeScheduledAtMs: 1000,
      }),
    );

    expect(bookingAgentStateService.clearState).not.toHaveBeenCalled();
    expect(senderService.enqueueOutbound).not.toHaveBeenCalled();
    expect(persistenceService.releaseProcessingLock).toHaveBeenCalledWith(
      "conv-1",
      expect.any(String),
    );
  });

  it("clears Redis state and cancels inactivity jobs under conversation lock when booking payment is confirmed", async () => {
    const removeNudge = vi.fn().mockResolvedValue(undefined);
    const removeClear = vi.fn().mockResolvedValue(undefined);
    persistenceService.acquireProcessingLock.mockResolvedValue(true);
    bookingAgentStateService.findConversationIdByBookingId.mockResolvedValue("conv-paid-1");
    whatsappAgentQueue.getJob
      .mockResolvedValueOnce({ remove: removeNudge })
      .mockResolvedValueOnce({ remove: removeClear });

    await processor.handleBookingPaymentConfirmed({ bookingId: "booking-paid-1" });

    expect(bookingAgentStateService.findConversationIdByBookingId).toHaveBeenCalledWith(
      "booking-paid-1",
    );
    expect(persistenceService.acquireProcessingLock).toHaveBeenCalledWith(
      "conv-paid-1",
      expect.any(String),
    );
    expect(removeNudge).toHaveBeenCalledTimes(1);
    expect(removeClear).toHaveBeenCalledTimes(1);
    expect(bookingAgentStateService.clearStateForBooking).toHaveBeenCalledWith(
      "conv-paid-1",
      "booking-paid-1",
    );
    expect(persistenceService.releaseProcessingLock).toHaveBeenCalledWith(
      "conv-paid-1",
      expect.any(String),
    );
  });

  it("dispatches sequential outbox batches via senderService.processOutboxBatch", async () => {
    await processor.process(
      buildJob(PROCESS_WHATSAPP_OUTBOX_JOB, {
        outboxIds: ["out-1", "out-2", "out-3"],
      }),
    );

    expect(senderService.processOutboxBatch).toHaveBeenCalledWith(["out-1", "out-2", "out-3"]);
    expect(senderService.processOutbox).not.toHaveBeenCalled();
  });

  describe("account-link notification job", () => {
    const linkedAt = "2026-03-01T12:00:00.000Z";
    const jobData: ProcessWhatsAppAccountLinkNotificationJobData = {
      conversationId: "conv-1",
      userId: "user-linked",
      linkedAt,
    };
    const notificationKey = `conv-1_user-linked_${Date.parse(linkedAt)}`;

    function buildAccountLinkJob(
      progress: unknown = {},
    ): Job<ProcessWhatsAppAccountLinkNotificationJobData, unknown, string> {
      return {
        name: PROCESS_WHATSAPP_ACCOUNT_LINK_NOTIFICATION_JOB,
        data: jobData,
        progress,
        updateProgress: vi.fn().mockResolvedValue(undefined),
      } as unknown as Job<ProcessWhatsAppAccountLinkNotificationJobData, unknown, string>;
    }

    it("exits when pending notification data is stale or missing", async () => {
      persistenceService.getPendingLinkNotificationEmail.mockResolvedValue(null);

      await processor.process(buildAccountLinkJob());

      expect(senderService.enqueueOutbound).not.toHaveBeenCalled();
      expect(emailService.sendEmail).not.toHaveBeenCalled();
      expect(persistenceService.markLinkNotificationCompleted).not.toHaveBeenCalled();
    });

    it("sends both channels and marks completion when pending", async () => {
      persistenceService.getPendingLinkNotificationEmail.mockResolvedValue("user@example.com");
      const job = buildAccountLinkJob();

      await processor.process(job);

      expect(senderService.enqueueOutbound).toHaveBeenCalledWith({
        conversationId: "conv-1",
        dedupeKey: `account-linked:${notificationKey}`,
        mode: WhatsAppDeliveryMode.FREE_FORM,
        textBody:
          "Welcome back! We matched this WhatsApp number to your verified Tripdly account. Eligible account benefits are available for this booking.",
      });
      expect(emailService.sendEmail).toHaveBeenCalledWith({
        to: "user@example.com",
        subject: "Your Tripdly account was linked to WhatsApp",
        html: expect.stringContaining("verified phone number"),
        idempotencyKey: `account-link_${notificationKey}`,
      });
      expect(job.updateProgress).toHaveBeenCalledWith({ emailSent: true });
      expect(persistenceService.markLinkNotificationCompleted).toHaveBeenCalledWith(jobData);
    });

    it("skips email on retry but still re-enqueues WhatsApp and completes", async () => {
      persistenceService.getPendingLinkNotificationEmail.mockResolvedValue("user@example.com");
      const job = buildAccountLinkJob({ emailSent: true });

      await processor.process(job);

      expect(senderService.enqueueOutbound).toHaveBeenCalledTimes(1);
      expect(emailService.sendEmail).not.toHaveBeenCalled();
      expect(job.updateProgress).not.toHaveBeenCalled();
      expect(persistenceService.markLinkNotificationCompleted).toHaveBeenCalledWith(jobData);
    });

    it("does not mark completion when email delivery fails", async () => {
      persistenceService.getPendingLinkNotificationEmail.mockResolvedValue("user@example.com");
      emailService.sendEmail.mockRejectedValue(new Error("resend down"));

      await expect(processor.process(buildAccountLinkJob())).rejects.toThrow("resend down");

      expect(senderService.enqueueOutbound).toHaveBeenCalledTimes(1);
      expect(persistenceService.markLinkNotificationCompleted).not.toHaveBeenCalled();
    });
  });

  it("delegates a missing-job worker failure to terminal capture", () => {
    const error = new Error("job lost");

    processor.onFailed(undefined, error);

    expect(captureTerminalJobFailure).toHaveBeenCalledExactlyOnceWith(
      undefined,
      error,
      WHATSAPP_AGENT_QUEUE,
    );
  });

  describe("handoff ops alert", () => {
    it("sends ops alert email on transition into HANDOFF and escapes HTML", async () => {
      persistenceService.acquireProcessingLock.mockResolvedValue(true);
      persistenceService.markConversationHandoff.mockResolvedValue(true);
      persistenceService.getInboundMessageContext.mockResolvedValue({
        id: "msg-handoff-1",
        conversationId: "conv-handoff-1",
        body: "AGENT <urgent>",
        kind: WhatsAppMessageKind.TEXT,
        mediaUrl: null,
        mediaContentType: null,
        rawPayload: {},
        conversation: {
          id: "conv-handoff-1",
          phoneE164: "+2348011112222",
          profileName: "Ada <VIP>",
          status: "ACTIVE",
          windowExpiresAt: new Date("2026-03-01T00:00:00.000Z"),
        },
      });
      orchestratorService.decide.mockResolvedValue({
        enqueueOutbox: [],
        markAsHandoff: { reason: "USER_REQUESTED_AGENT" },
      });

      await processor.process(
        buildJob(PROCESS_WHATSAPP_INBOUND_JOB, {
          conversationId: "conv-handoff-1",
          messageId: "msg-handoff-1",
          dedupeKey: "dedupe-handoff-1",
        }),
      );

      expect(emailService.sendEmail).toHaveBeenCalledWith({
        to: "ops@example.com",
        subject: "WhatsApp handoff requested (+2348011112222)",
        html: expect.stringContaining("Ada &lt;VIP&gt;"),
        idempotencyKey: "whatsapp-handoff_conv-handoff-1_msg-handoff-1",
      });
      expect(emailService.sendEmail.mock.calls[0]?.[0]?.html).toContain("AGENT &lt;urgent&gt;");
    });

    it("does not send ops alert email when conversation was already in HANDOFF", async () => {
      persistenceService.acquireProcessingLock.mockResolvedValue(true);
      persistenceService.markConversationHandoff.mockResolvedValue(false);
      persistenceService.getInboundMessageContext.mockResolvedValue({
        id: "msg-handoff-2",
        conversationId: "conv-handoff-1",
        body: "AGENT",
        kind: WhatsAppMessageKind.TEXT,
        mediaUrl: null,
        mediaContentType: null,
        rawPayload: {},
        conversation: {
          id: "conv-handoff-1",
          phoneE164: "+2348011112222",
          profileName: "Ada",
          status: "ACTIVE",
          windowExpiresAt: new Date("2026-03-01T00:00:00.000Z"),
        },
      });
      orchestratorService.decide.mockResolvedValue({
        enqueueOutbox: [],
        markAsHandoff: { reason: "USER_REQUESTED_AGENT" },
      });

      await processor.process(
        buildJob(PROCESS_WHATSAPP_INBOUND_JOB, {
          conversationId: "conv-handoff-1",
          messageId: "msg-handoff-2",
          dedupeKey: "dedupe-handoff-2",
        }),
      );

      expect(emailService.sendEmail).not.toHaveBeenCalled();
    });

    it("swallows ops alert email errors so handoff processing still completes", async () => {
      persistenceService.acquireProcessingLock.mockResolvedValue(true);
      persistenceService.markConversationHandoff.mockResolvedValue(true);
      emailService.sendEmail.mockRejectedValueOnce(new Error("smtp down"));
      persistenceService.getInboundMessageContext.mockResolvedValue({
        id: "msg-handoff-3",
        conversationId: "conv-handoff-1",
        body: "AGENT",
        kind: WhatsAppMessageKind.TEXT,
        mediaUrl: null,
        mediaContentType: null,
        rawPayload: {},
        conversation: {
          id: "conv-handoff-1",
          phoneE164: "+2348011112222",
          profileName: null,
          status: "ACTIVE",
          windowExpiresAt: new Date("2026-03-01T00:00:00.000Z"),
        },
      });
      orchestratorService.decide.mockResolvedValue({
        enqueueOutbox: [],
        markAsHandoff: { reason: "USER_REQUESTED_AGENT" },
      });

      await expect(
        processor.process(
          buildJob(PROCESS_WHATSAPP_INBOUND_JOB, {
            conversationId: "conv-handoff-1",
            messageId: "msg-handoff-3",
            dedupeKey: "dedupe-handoff-3",
          }),
        ),
      ).resolves.toEqual({ success: true });

      expect(persistenceService.markInboundMessageProcessed).toHaveBeenCalledWith("msg-handoff-3");
      expect(persistenceService.markInboundMessageFailed).not.toHaveBeenCalled();
    });
  });
});
