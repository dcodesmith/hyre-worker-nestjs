import { Test, type TestingModule } from "@nestjs/testing";
import { WhatsAppLinkStatus } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockPinoLoggerToken } from "@/testing/nest-pino-logger.mock";
import { DatabaseService } from "../../database/database.service";
import { WhatsAppPersistenceService } from "./whatsapp-persistence.service";

describe("WhatsAppPersistenceService", () => {
  let moduleRef: TestingModule;
  let service: WhatsAppPersistenceService;
  let databaseService: {
    whatsAppConversation: {
      updateMany: ReturnType<typeof vi.fn>;
      update: ReturnType<typeof vi.fn>;
      upsert: ReturnType<typeof vi.fn>;
      findUnique: ReturnType<typeof vi.fn>;
      findFirst: ReturnType<typeof vi.fn>;
    };
    whatsAppMessage: {
      update: ReturnType<typeof vi.fn>;
      updateMany: ReturnType<typeof vi.fn>;
      findUnique: ReturnType<typeof vi.fn>;
      create: ReturnType<typeof vi.fn>;
      delete: ReturnType<typeof vi.fn>;
    };
    whatsAppOutbox: {
      updateMany: ReturnType<typeof vi.fn>;
      update: ReturnType<typeof vi.fn>;
      upsert: ReturnType<typeof vi.fn>;
      findUnique: ReturnType<typeof vi.fn>;
    };
    $transaction: ReturnType<typeof vi.fn>;
    $queryRaw: ReturnType<typeof vi.fn>;
    user: { findFirst: ReturnType<typeof vi.fn> };
  };

  beforeEach(async () => {
    databaseService = {
      whatsAppConversation: {
        updateMany: vi.fn(),
        update: vi.fn(),
        upsert: vi.fn(),
        findUnique: vi.fn(),
        findFirst: vi.fn(),
      },
      whatsAppMessage: {
        update: vi.fn(),
        updateMany: vi.fn(),
        findUnique: vi.fn(),
        create: vi.fn(),
        delete: vi.fn(),
      },
      whatsAppOutbox: {
        updateMany: vi.fn(),
        update: vi.fn(),
        upsert: vi.fn(),
        findUnique: vi.fn(),
      },
      $transaction: vi.fn(async (callback: (tx: typeof databaseService) => unknown) =>
        callback(databaseService),
      ),
      $queryRaw: vi.fn().mockResolvedValue([{ id: "conv-1" }]),
      user: { findFirst: vi.fn().mockResolvedValue(null) },
    };

    moduleRef = await Test.createTestingModule({
      providers: [
        WhatsAppPersistenceService,
        {
          provide: DatabaseService,
          useValue: databaseService,
        },
      ],
    })
      .useMocker(mockPinoLoggerToken)
      .compile();

    service = moduleRef.get(WhatsAppPersistenceService);
  });

  it("returns null inbound context for non-inbound messages", async () => {
    databaseService.whatsAppMessage.findUnique.mockResolvedValue({
      id: "msg-1",
      direction: "OUTBOUND",
    });

    await expect(service.getInboundMessageContext("msg-1")).resolves.toBeNull();
  });

  it("returns null inbound context when the message is already processed", async () => {
    databaseService.whatsAppMessage.findUnique.mockResolvedValue({
      id: "msg-1",
      direction: "INBOUND",
      status: "PROCESSED",
      body: "book me an suv",
    });

    await expect(service.getInboundMessageContext("msg-1")).resolves.toBeNull();
  });

  describe("synchronizeConversationIdentity", () => {
    const conversationId = "018f47a2-7b3c-7d4e-8f90-1234567894a1";

    it("links a verified phone and clears state before the database update", async () => {
      const order: string[] = [];
      databaseService.$transaction.mockImplementation(
        async (callback: (tx: typeof databaseService) => unknown) => {
          order.push("transaction");
          return callback(databaseService);
        },
      );
      databaseService.whatsAppConversation.findUnique.mockResolvedValue({
        phoneE164: "+2348012345678",
        linkedUserId: null,
        linkStatus: WhatsAppLinkStatus.UNLINKED,
        linkVerifiedAt: null,
        linkNotificationCompletedAt: null,
      });
      databaseService.user.findFirst.mockResolvedValue({ id: "user-verified" });
      databaseService.whatsAppConversation.update.mockImplementation(async () => {
        order.push("update");
        return { id: conversationId };
      });

      await expect(
        service.synchronizeConversationIdentity(conversationId, async () => {
          order.push("clear");
        }),
      ).resolves.toEqual({
        userId: "user-verified",
        linkedAt: expect.any(String),
      });

      expect(order).toEqual(["clear", "transaction", "update"]);
      expect(databaseService.$queryRaw).toHaveBeenCalled();
      expect(databaseService.user.findFirst).toHaveBeenCalledWith({
        where: {
          phoneNumber: "+2348012345678",
          phoneVerifiedAt: { not: null },
        },
        select: { id: true },
      });
      expect(databaseService.whatsAppConversation.update).toHaveBeenCalledWith({
        where: { id: conversationId },
        data: {
          linkedUserId: "user-verified",
          linkStatus: WhatsAppLinkStatus.LINKED,
          linkVerifiedAt: expect.any(Date),
          linkNotificationCompletedAt: null,
        },
      });
    });

    it("unlinks a conversation when the phone is no longer verified", async () => {
      databaseService.whatsAppConversation.findUnique.mockResolvedValue({
        phoneE164: "+2348012345678",
        linkedUserId: "user-old",
        linkStatus: WhatsAppLinkStatus.LINKED,
        linkVerifiedAt: new Date("2026-01-01T00:00:00.000Z"),
        linkNotificationCompletedAt: new Date("2026-01-02T00:00:00.000Z"),
      });
      databaseService.user.findFirst.mockResolvedValue(null);
      const clearState = vi.fn().mockResolvedValue(undefined);

      await expect(
        service.synchronizeConversationIdentity(conversationId, clearState),
      ).resolves.toBeNull();

      expect(clearState).toHaveBeenCalledOnce();
      expect(databaseService.whatsAppConversation.update).toHaveBeenCalledWith({
        where: { id: conversationId },
        data: {
          linkedUserId: null,
          linkStatus: WhatsAppLinkStatus.UNLINKED,
          linkVerifiedAt: null,
          linkNotificationCompletedAt: null,
        },
      });
    });

    it("relinks a conversation when a different verified user owns the phone", async () => {
      databaseService.whatsAppConversation.findUnique.mockResolvedValue({
        phoneE164: "+2348012345678",
        linkedUserId: "user-old",
        linkStatus: WhatsAppLinkStatus.LINKED,
        linkVerifiedAt: new Date("2026-01-01T00:00:00.000Z"),
        linkNotificationCompletedAt: new Date("2026-01-02T00:00:00.000Z"),
      });
      databaseService.user.findFirst.mockResolvedValue({ id: "user-new" });
      const clearState = vi.fn().mockResolvedValue(undefined);

      await expect(
        service.synchronizeConversationIdentity(conversationId, clearState),
      ).resolves.toEqual({
        userId: "user-new",
        linkedAt: expect.any(String),
      });

      expect(clearState).toHaveBeenCalledBefore(databaseService.whatsAppConversation.update);
      expect(databaseService.whatsAppConversation.update).toHaveBeenCalledWith({
        where: { id: conversationId },
        data: expect.objectContaining({
          linkedUserId: "user-new",
          linkStatus: WhatsAppLinkStatus.LINKED,
          linkNotificationCompletedAt: null,
        }),
      });
    });

    it("does nothing when the conversation row is missing", async () => {
      databaseService.whatsAppConversation.findUnique.mockResolvedValue(null);
      const clearState = vi.fn();

      await expect(
        service.synchronizeConversationIdentity(conversationId, clearState),
      ).resolves.toBeNull();

      expect(clearState).not.toHaveBeenCalled();
      expect(databaseService.whatsAppConversation.update).not.toHaveBeenCalled();
    });

    it("leaves a revoked conversation unchanged", async () => {
      databaseService.whatsAppConversation.findUnique.mockResolvedValue({
        phoneE164: "+2348012345678",
        linkedUserId: "user-old",
        linkStatus: WhatsAppLinkStatus.REVOKED,
        linkVerifiedAt: new Date("2026-01-01T00:00:00.000Z"),
        linkNotificationCompletedAt: null,
      });
      const clearState = vi.fn();

      await expect(
        service.synchronizeConversationIdentity(conversationId, clearState),
      ).resolves.toBeNull();

      expect(clearState).not.toHaveBeenCalled();
      expect(databaseService.user.findFirst).not.toHaveBeenCalled();
      expect(databaseService.whatsAppConversation.update).not.toHaveBeenCalled();
    });

    it("returns pending notification intent without clearing state when already linked", async () => {
      const linkVerifiedAt = new Date("2026-03-01T12:00:00.000Z");
      databaseService.whatsAppConversation.findUnique.mockResolvedValue({
        phoneE164: "+2348012345678",
        linkedUserId: "user-verified",
        linkStatus: WhatsAppLinkStatus.LINKED,
        linkVerifiedAt,
        linkNotificationCompletedAt: null,
      });
      databaseService.user.findFirst.mockResolvedValue({ id: "user-verified" });
      const clearState = vi.fn();

      await expect(
        service.synchronizeConversationIdentity(conversationId, clearState),
      ).resolves.toEqual({
        userId: "user-verified",
        linkedAt: linkVerifiedAt.toISOString(),
      });

      expect(clearState).not.toHaveBeenCalled();
      expect(databaseService.$transaction).not.toHaveBeenCalled();
      expect(databaseService.whatsAppConversation.update).not.toHaveBeenCalled();
    });

    it("returns null when link notification was already completed", async () => {
      databaseService.whatsAppConversation.findUnique.mockResolvedValue({
        phoneE164: "+2348012345678",
        linkedUserId: "user-verified",
        linkStatus: WhatsAppLinkStatus.LINKED,
        linkVerifiedAt: new Date("2026-03-01T12:00:00.000Z"),
        linkNotificationCompletedAt: new Date("2026-03-01T12:05:00.000Z"),
      });
      databaseService.user.findFirst.mockResolvedValue({ id: "user-verified" });
      const clearState = vi.fn();

      await expect(
        service.synchronizeConversationIdentity(conversationId, clearState),
      ).resolves.toBeNull();

      expect(clearState).not.toHaveBeenCalled();
      expect(databaseService.whatsAppConversation.update).not.toHaveBeenCalled();
    });

    it("does not link when no verified user matches the phone", async () => {
      databaseService.whatsAppConversation.findUnique.mockResolvedValue({
        phoneE164: "+2348012345678",
        linkedUserId: null,
        linkStatus: WhatsAppLinkStatus.UNLINKED,
        linkVerifiedAt: null,
        linkNotificationCompletedAt: null,
      });
      databaseService.user.findFirst.mockResolvedValue(null);
      const clearState = vi.fn();

      await expect(
        service.synchronizeConversationIdentity(conversationId, clearState),
      ).resolves.toBeNull();

      expect(clearState).not.toHaveBeenCalled();
      expect(databaseService.whatsAppConversation.update).not.toHaveBeenCalled();
    });

    it("does not update the conversation when clearing state fails", async () => {
      databaseService.whatsAppConversation.findUnique.mockResolvedValue({
        phoneE164: "+2348012345678",
        linkedUserId: null,
        linkStatus: WhatsAppLinkStatus.UNLINKED,
        linkVerifiedAt: null,
        linkNotificationCompletedAt: null,
      });
      databaseService.user.findFirst.mockResolvedValue({ id: "user-verified" });
      const clearError = new Error("redis unavailable");

      await expect(
        service.synchronizeConversationIdentity(conversationId, async () => {
          throw clearError;
        }),
      ).rejects.toBe(clearError);
      expect(databaseService.$transaction).not.toHaveBeenCalled();
      expect(databaseService.whatsAppConversation.update).not.toHaveBeenCalled();
    });

    it("preserves revocation when the row changes after state is cleared", async () => {
      databaseService.whatsAppConversation.findUnique
        .mockResolvedValueOnce({
          phoneE164: "+2348012345678",
          linkedUserId: null,
          linkStatus: WhatsAppLinkStatus.UNLINKED,
          linkVerifiedAt: null,
          linkNotificationCompletedAt: null,
        })
        .mockResolvedValueOnce({
          phoneE164: "+2348012345678",
          linkedUserId: null,
          linkStatus: WhatsAppLinkStatus.REVOKED,
          linkVerifiedAt: null,
          linkNotificationCompletedAt: null,
        });
      databaseService.user.findFirst.mockResolvedValue({ id: "user-verified" });
      const clearState = vi.fn().mockResolvedValue(undefined);

      await expect(
        service.synchronizeConversationIdentity(conversationId, clearState),
      ).resolves.toBeNull();

      expect(clearState).toHaveBeenCalledOnce();
      expect(databaseService.$transaction).toHaveBeenCalledOnce();
      expect(databaseService.whatsAppConversation.update).not.toHaveBeenCalled();
    });
  });

  describe("link notification persistence", () => {
    const jobData = {
      conversationId: "018f47a2-7b3c-7d4e-8f90-1234567894a1",
      userId: "user-verified",
      linkedAt: "2026-03-01T12:00:00.000Z",
    };

    it("loads pending notification email scoped to link timestamp and status", async () => {
      databaseService.whatsAppConversation.findFirst.mockResolvedValue({
        linkedUser: { email: "user@example.com" },
      });

      await expect(service.getPendingLinkNotificationEmail(jobData)).resolves.toBe(
        "user@example.com",
      );

      expect(databaseService.whatsAppConversation.findFirst).toHaveBeenCalledWith({
        where: {
          id: jobData.conversationId,
          linkedUserId: jobData.userId,
          linkStatus: WhatsAppLinkStatus.LINKED,
          linkVerifiedAt: new Date(jobData.linkedAt),
          linkNotificationCompletedAt: null,
        },
        select: { linkedUser: { select: { email: true } } },
      });
    });

    it("returns null when no pending notification row matches", async () => {
      databaseService.whatsAppConversation.findFirst.mockResolvedValue(null);

      await expect(service.getPendingLinkNotificationEmail(jobData)).resolves.toBeNull();
    });

    it("marks notification completed only for matching pending rows", async () => {
      databaseService.whatsAppConversation.updateMany.mockResolvedValue({ count: 1 });

      await service.markLinkNotificationCompleted(jobData);

      expect(databaseService.whatsAppConversation.updateMany).toHaveBeenCalledWith({
        where: {
          id: jobData.conversationId,
          linkedUserId: jobData.userId,
          linkStatus: WhatsAppLinkStatus.LINKED,
          linkVerifiedAt: new Date(jobData.linkedAt),
          linkNotificationCompletedAt: null,
        },
        data: { linkNotificationCompletedAt: expect.any(Date) },
      });
    });
  });

  it("returns null link state when conversation is missing", async () => {
    databaseService.whatsAppConversation.findUnique.mockResolvedValue(null);

    await expect(service.getConversationLinkState("conv-missing")).resolves.toEqual({
      linkedUserId: null,
      linkStatus: null,
    });
  });
});
