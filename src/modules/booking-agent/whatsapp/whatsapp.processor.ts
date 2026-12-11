import { randomInt, randomUUID } from "node:crypto";
import { InjectQueue, OnWorkerEvent, Processor, WorkerHost } from "@nestjs/bullmq";
import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { OnEvent } from "@nestjs/event-emitter";
import { WhatsAppDeliveryMode, WhatsAppMessageKind } from "@prisma/client";
import { Job, type Queue } from "bullmq";
import { PinoLogger } from "nestjs-pino";
import { toLogError, toPersistedErrorMessage } from "../../../common/logging/error-logging.helper";
import {
  PROCESS_WHATSAPP_ACCOUNT_LINK_NOTIFICATION_JOB,
  PROCESS_WHATSAPP_INACTIVITY_CLEAR_JOB,
  PROCESS_WHATSAPP_INACTIVITY_NUDGE_JOB,
  PROCESS_WHATSAPP_INBOUND_JOB,
  PROCESS_WHATSAPP_OUTBOX_JOB,
  WHATSAPP_AGENT_QUEUE,
} from "../../../config/constants";
import type { EnvConfig } from "../../../config/env.config";
import {
  BOOKING_PAYMENT_CONFIRMED_EVENT,
  type BookingPaymentConfirmedEventPayload,
} from "../../../shared/events/airport-activation.events";
import { EmailService } from "../../email/email.service";
import { captureTerminalJobFailure } from "../../infra/queue-infra/bullmq-telemetry";
import {
  WHATSAPP_INACTIVITY_CLEAR_DELAY_MS,
  WHATSAPP_INACTIVITY_NUDGE_DELAY_MS,
  WHATSAPP_LOCK_ACQUIRE_INITIAL_BACKOFF_MS,
  WHATSAPP_LOCK_ACQUIRE_JITTER_MS,
  WHATSAPP_LOCK_ACQUIRE_MAX_BACKOFF_MS,
  WHATSAPP_LOCK_ACQUIRE_MAX_WAIT_MS,
} from "../booking-agent.const";
import {
  WhatsAppAgentUnknownJobTypeException,
  WhatsAppProcessingLockAcquireFailedException,
} from "../booking-agent.error";
import type {
  InboundMessageContext,
  OrchestratorResult,
  ProcessWhatsAppAccountLinkNotificationJobData,
  ProcessWhatsAppInactivityClearJobData,
  ProcessWhatsAppInactivityNudgeJobData,
  ProcessWhatsAppInboundJobData,
  ProcessWhatsAppOutboxJobData,
  WhatsAppAgentJobData,
} from "../booking-agent.interface";
import { BookingAgentOrchestratorService } from "../booking-agent-orchestrator.service";
import { BookingAgentStateService } from "../conversation/booking-agent-state.service";
import { parseInteractiveReply } from "./whatsapp-agent.utils";
import { WhatsAppAudioTranscriptionService } from "./whatsapp-audio-transcription.service";
import type { InboundMessageContextRecord } from "./whatsapp-persistence.service";
import { WhatsAppPersistenceService } from "./whatsapp-persistence.service";
import { WhatsAppSenderService } from "./whatsapp-sender.service";

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

@Injectable()
@Processor(WHATSAPP_AGENT_QUEUE, { concurrency: 10 })
export class WhatsAppProcessor extends WorkerHost {
  private readonly operationsEmail: string;

  constructor(
    private readonly persistenceService: WhatsAppPersistenceService,
    private readonly bookingAgentOrchestratorService: BookingAgentOrchestratorService,
    private readonly bookingAgentStateService: BookingAgentStateService,
    private readonly senderService: WhatsAppSenderService,
    private readonly audioTranscriptionService: WhatsAppAudioTranscriptionService,
    private readonly emailService: EmailService,
    configService: ConfigService<EnvConfig>,
    private readonly logger: PinoLogger,
    @InjectQueue(WHATSAPP_AGENT_QUEUE)
    private readonly whatsappAgentQueue: Queue<WhatsAppAgentJobData>,
  ) {
    super();
    this.operationsEmail = configService.get("OPERATIONS_EMAIL", { infer: true }) ?? "";
    this.logger.setContext(WhatsAppProcessor.name);
  }

  /**
   * When payment settles asynchronously (e.g. Flutterwave webhook), clear active
   * Redis chat state and cancel pending inactivity expiry jobs so paid customers
   * never receive "session expiring / booking details cleared" messages.
   */
  @OnEvent(BOOKING_PAYMENT_CONFIRMED_EVENT, { async: true })
  async handleBookingPaymentConfirmed(payload: BookingPaymentConfirmedEventPayload): Promise<void> {
    try {
      const conversationId = await this.bookingAgentStateService.findConversationIdByBookingId(
        payload.bookingId,
      );
      if (!conversationId) {
        return;
      }

      const lockToken = randomUUID();
      const lockAcquired = await this.acquireProcessingLockWithBackoff(conversationId, lockToken);
      if (!lockAcquired) {
        this.logger.warn(
          { conversationId, bookingId: payload.bookingId },
          "Skipped WhatsApp booking-agent cleanup after payment confirmation; conversation lock busy",
        );
        return;
      }

      try {
        const cleared = await this.bookingAgentStateService.clearStateForBooking(
          conversationId,
          payload.bookingId,
        );
        if (!cleared) {
          return;
        }
        await this.cancelPendingInactivityJobs(conversationId);
        this.logger.info(
          { conversationId, bookingId: payload.bookingId },
          "Cleared WhatsApp booking-agent state and inactivity timers after payment confirmation",
        );
      } finally {
        await this.persistenceService.releaseProcessingLock(conversationId, lockToken);
      }
    } catch (error) {
      this.logger.warn(
        { bookingId: payload.bookingId, err: toLogError(error) },
        "Failed to clear WhatsApp booking-agent state after payment confirmation",
      );
    }
  }

  async process(job: Job<WhatsAppAgentJobData, unknown, string>): Promise<{ success: boolean }> {
    switch (job.name) {
      case PROCESS_WHATSAPP_INBOUND_JOB:
        await this.processInbound(job as Job<ProcessWhatsAppInboundJobData, unknown, string>);
        return { success: true };

      case PROCESS_WHATSAPP_OUTBOX_JOB:
        await this.processOutbox(job as Job<ProcessWhatsAppOutboxJobData, unknown, string>);
        return { success: true };

      case PROCESS_WHATSAPP_ACCOUNT_LINK_NOTIFICATION_JOB:
        await this.processAccountLinkNotification(
          job as Job<ProcessWhatsAppAccountLinkNotificationJobData, unknown, string>,
        );
        return { success: true };

      case PROCESS_WHATSAPP_INACTIVITY_NUDGE_JOB:
        await this.processInactivityNudge(
          job as Job<ProcessWhatsAppInactivityNudgeJobData, unknown, string>,
        );
        return { success: true };

      case PROCESS_WHATSAPP_INACTIVITY_CLEAR_JOB:
        await this.processInactivityClear(
          job as Job<ProcessWhatsAppInactivityClearJobData, unknown, string>,
        );
        return { success: true };

      default:
        throw new WhatsAppAgentUnknownJobTypeException(job.name);
    }
  }

  private async processInbound(
    job: Job<ProcessWhatsAppInboundJobData, unknown, string>,
  ): Promise<void> {
    const lockToken = randomUUID();
    const { conversationId, messageId } = job.data;
    const startedAt = Date.now();
    const traceId = `${conversationId}:${messageId}`;

    const lockAcquired = await this.acquireProcessingLockWithBackoff(conversationId, lockToken);
    if (!lockAcquired) {
      throw new WhatsAppProcessingLockAcquireFailedException(conversationId);
    }

    try {
      const linkedAccount = await this.persistenceService.synchronizeConversationIdentity(
        conversationId,
        () => this.bookingAgentStateService.clearState(conversationId),
      );
      if (linkedAccount) {
        await this.whatsappAgentQueue.add(
          PROCESS_WHATSAPP_ACCOUNT_LINK_NOTIFICATION_JOB,
          {
            conversationId,
            userId: linkedAccount.userId,
            linkedAt: linkedAccount.linkedAt,
          },
          {
            jobId: `whatsapp-account-link_${conversationId}_${messageId}`,
          },
        );
      }
      const context = await this.persistenceService.getInboundMessageContext(messageId);
      if (!context) {
        return;
      }

      await this.cancelPendingInactivityJobs(conversationId);
      const isHandoffReset =
        context.conversation.status === "HANDOFF" && this.isResetCommand(context.body);

      if (context.conversation.status === "HANDOFF" && !isHandoffReset) {
        await this.persistenceService.markInboundMessageProcessed(messageId);
        this.logger.info(
          {
            traceId,
            durationMs: Date.now() - startedAt,
          },
          "Processed inbound WhatsApp message during agent handoff",
        );
        return;
      }

      const orchestratorContext = await this.buildOrchestratorContext(context, traceId);

      const result = await this.bookingAgentOrchestratorService.decide(orchestratorContext);
      await this.handleInboundOrchestratorResult(result, context);
      if (isHandoffReset) {
        await this.persistenceService.clearConversationHandoff(conversationId);
      }

      await this.persistenceService.markInboundMessageProcessed(messageId);
      this.logger.info(
        {
          traceId,
          outboundCount: result.enqueueOutbox.length,
          durationMs: Date.now() - startedAt,
        },
        "Processed inbound WhatsApp message",
      );
    } catch (error) {
      const errorMessage = toPersistedErrorMessage(error);
      await this.persistenceService.markInboundMessageFailed(messageId, errorMessage);
      throw error;
    } finally {
      await this.persistenceService.releaseProcessingLock(conversationId, lockToken);
    }
  }

  private async buildOrchestratorContext(
    context: InboundMessageContextRecord,
    traceId: string,
  ): Promise<InboundMessageContext & { windowExpiresAt?: Date | null }> {
    const interactive = parseInteractiveReply(context.rawPayload);
    const resolvedInbound = await this.resolveInboundMessageContent(context, traceId);
    const conversationLinkState = await this.persistenceService.getConversationLinkState(
      context.conversationId,
    );

    return {
      messageId: context.id,
      conversationId: context.conversationId,
      customerId:
        conversationLinkState.linkStatus === "LINKED" ? conversationLinkState.linkedUserId : null,
      body: resolvedInbound.body,
      kind: resolvedInbound.kind,
      windowExpiresAt: context.conversation.windowExpiresAt,
      interactive: interactive ?? undefined,
    };
  }

  private async resolveInboundMessageContent(
    context: InboundMessageContextRecord,
    traceId: string,
  ): Promise<{ body?: string; kind: WhatsAppMessageKind }> {
    if (context.kind !== WhatsAppMessageKind.AUDIO) {
      return { body: context.body ?? undefined, kind: context.kind };
    }

    try {
      const transcript = await this.audioTranscriptionService.transcribeInboundAudio({
        mediaId: context.mediaUrl,
        mediaContentType: context.mediaContentType,
        traceId,
      });
      if (!transcript) {
        return { body: context.body ?? undefined, kind: context.kind };
      }

      return { body: transcript, kind: WhatsAppMessageKind.TEXT };
    } catch (error) {
      this.logger.warn(
        {
          traceId,
          err: toLogError(error),
        },
        "Audio transcription failed; falling back to media flow",
      );
      return { body: context.body ?? undefined, kind: context.kind };
    }
  }

  private async handleInboundOrchestratorResult(
    result: OrchestratorResult,
    context: InboundMessageContextRecord,
  ): Promise<void> {
    if (result.enqueueOutbox.length > 0) {
      await this.senderService.enqueueOutboundBatch(result.enqueueOutbox);
    }

    if (result.markAsHandoff) {
      const transitioned = await this.persistenceService.markConversationHandoff(
        context.conversationId,
        result.markAsHandoff.reason,
      );
      if (transitioned) {
        await this.notifyOperationsOfHandoff(context, result.markAsHandoff.reason);
      }
    }

    if (!result.markAsHandoff && this.isNudgeableStage(result.resultingStage)) {
      await this.scheduleInactivityNudge(context.conversationId, context.id);
    }
  }

  private async notifyOperationsOfHandoff(
    context: InboundMessageContextRecord,
    reason: string,
  ): Promise<void> {
    if (!this.operationsEmail) {
      this.logger.warn(
        { conversationId: context.conversationId, reason },
        "Skipping WhatsApp handoff ops alert because OPERATIONS_EMAIL is not configured",
      );
      return;
    }

    const phone = escapeHtml(context.conversation.phoneE164);
    const profileName = context.conversation.profileName
      ? escapeHtml(context.conversation.profileName)
      : "Unknown";
    const messageText = context.body ? escapeHtml(context.body) : "(no text)";
    const escapedReason = escapeHtml(reason);
    const escapedConversationId = escapeHtml(context.conversationId);

    try {
      await this.emailService.sendEmail({
        to: this.operationsEmail,
        subject: `WhatsApp handoff requested (${context.conversation.phoneE164})`,
        html: `<p>A customer requested human assistance on WhatsApp.</p><ul><li><strong>Phone:</strong> ${phone}</li><li><strong>Name:</strong> ${profileName}</li><li><strong>Reason:</strong> ${escapedReason}</li><li><strong>Message:</strong> ${messageText}</li><li><strong>Conversation ID:</strong> ${escapedConversationId}</li></ul>`,
        idempotencyKey: `whatsapp-handoff_${context.conversationId}_${context.id}`,
      });
    } catch (error) {
      this.logger.warn(
        {
          conversationId: context.conversationId,
          messageId: context.id,
          reason,
          err: toLogError(error),
        },
        "Failed to send WhatsApp handoff ops alert email",
      );
    }
  }

  private async acquireProcessingLockWithBackoff(
    conversationId: string,
    lockToken: string,
  ): Promise<boolean> {
    const startedAt = Date.now();
    let delayMs = WHATSAPP_LOCK_ACQUIRE_INITIAL_BACKOFF_MS;

    while (Date.now() - startedAt < WHATSAPP_LOCK_ACQUIRE_MAX_WAIT_MS) {
      const lockAcquired = await this.persistenceService.acquireProcessingLock(
        conversationId,
        lockToken,
      );
      if (lockAcquired) {
        return true;
      }

      const elapsedMs = Date.now() - startedAt;
      const remainingMs = WHATSAPP_LOCK_ACQUIRE_MAX_WAIT_MS - elapsedMs;
      if (remainingMs <= 0) {
        break;
      }

      const jitterMs = randomInt(WHATSAPP_LOCK_ACQUIRE_JITTER_MS);
      const sleepMs = Math.min(delayMs + jitterMs, remainingMs);
      await this.sleep(sleepMs);
      delayMs = Math.min(delayMs * 2, WHATSAPP_LOCK_ACQUIRE_MAX_BACKOFF_MS);
    }

    return false;
  }

  private async sleep(ms: number): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  private async processOutbox(
    job: Job<ProcessWhatsAppOutboxJobData, unknown, string>,
  ): Promise<void> {
    if (job.data.outboxIds && job.data.outboxIds.length > 0) {
      await this.senderService.processOutboxBatch(job.data.outboxIds);
      return;
    }
    if (job.data.outboxId) {
      await this.senderService.processOutbox(job.data.outboxId);
    }
  }

  private async processAccountLinkNotification(
    job: Job<ProcessWhatsAppAccountLinkNotificationJobData, unknown, string>,
  ): Promise<void> {
    const email = await this.persistenceService.getPendingLinkNotificationEmail(job.data);
    if (!email) {
      return;
    }

    const notificationKey = `${job.data.conversationId}_${job.data.userId}_${Date.parse(
      job.data.linkedAt,
    )}`;
    const progress =
      typeof job.progress === "object" && job.progress !== null
        ? (job.progress as { emailSent?: boolean })
        : {};

    await this.senderService.enqueueOutbound({
      conversationId: job.data.conversationId,
      dedupeKey: `account-linked:${notificationKey}`,
      mode: WhatsAppDeliveryMode.FREE_FORM,
      textBody:
        "Welcome back! We matched this WhatsApp number to your verified Tripdly account. Eligible account benefits are available for this booking.",
    });

    if (!progress.emailSent) {
      await this.emailService.sendEmail({
        to: email,
        subject: "Your Tripdly account was linked to WhatsApp",
        html: "<p>Your verified phone number was used to link a WhatsApp conversation to your Tripdly account.</p><p>If this was not you, contact Tripdly support immediately.</p>",
        idempotencyKey: `account-link_${notificationKey}`,
      });
      progress.emailSent = true;
      await job.updateProgress(progress);
    }

    await this.persistenceService.markLinkNotificationCompleted(job.data);
  }

  private async processInactivityNudge(
    job: Job<ProcessWhatsAppInactivityNudgeJobData, unknown, string>,
  ): Promise<void> {
    const { conversationId, messageId, scheduledAtMs } = job.data;
    const state = await this.bookingAgentStateService.loadState(conversationId);
    if (!this.isNudgeableStage(state?.stage)) {
      return;
    }

    await this.senderService.enqueueOutbound({
      conversationId,
      dedupeKey: `inactivity-nudge:${conversationId}:${scheduledAtMs}`,
      mode: WhatsAppDeliveryMode.FREE_FORM,
      textBody:
        "Still there? Your session will expire in 5 minutes. Reply to continue or your booking details will be cleared.",
    });

    await this.whatsappAgentQueue.add(
      PROCESS_WHATSAPP_INACTIVITY_CLEAR_JOB,
      { conversationId, nudgeScheduledAtMs: scheduledAtMs },
      {
        jobId: this.getInactivityClearJobId(conversationId),
        delay: WHATSAPP_INACTIVITY_CLEAR_DELAY_MS,
        removeOnComplete: true,
      },
    );

    this.logger.info(
      {
        conversationId,
        messageId,
        nudgeScheduledAtMs: scheduledAtMs,
      },
      "Scheduled inactivity clear after nudge",
    );
  }

  private async processInactivityClear(
    job: Job<ProcessWhatsAppInactivityClearJobData, unknown, string>,
  ): Promise<void> {
    const { conversationId, nudgeScheduledAtMs } = job.data;
    const lockToken = randomUUID();
    const lockAcquired = await this.acquireProcessingLockWithBackoff(conversationId, lockToken);
    if (!lockAcquired) {
      throw new WhatsAppProcessingLockAcquireFailedException(conversationId);
    }

    try {
      const state = await this.bookingAgentStateService.loadState(conversationId);
      if (!this.isNudgeableStage(state?.stage)) {
        return;
      }

      const activity = await this.persistenceService.getConversationActivity(conversationId);
      const lastInboundMs = activity?.lastInboundAt
        ? new Date(activity.lastInboundAt).getTime()
        : null;

      if (lastInboundMs && lastInboundMs > nudgeScheduledAtMs) {
        this.logger.debug("Skipping inactivity clear because user responded during grace period", {
          conversationId,
          lastInboundMs,
          nudgeScheduledAtMs,
        });
        return;
      }

      await this.bookingAgentStateService.clearState(conversationId);
      await this.senderService.enqueueOutbound({
        conversationId,
        dedupeKey: `inactivity-clear:${conversationId}:${nudgeScheduledAtMs}`,
        mode: WhatsAppDeliveryMode.FREE_FORM,
        textBody:
          "Your previous booking details have been cleared due to inactivity. Send a message when you're ready to start again.",
      });

      this.logger.info(
        {
          conversationId,
          nudgeScheduledAtMs,
        },
        "Cleared booking-agent state after inactivity grace period elapsed",
      );
    } finally {
      await this.persistenceService.releaseProcessingLock(conversationId, lockToken);
    }
  }

  private async scheduleInactivityNudge(conversationId: string, messageId: string): Promise<void> {
    const scheduledAtMs = Date.now();
    await this.whatsappAgentQueue.add(
      PROCESS_WHATSAPP_INACTIVITY_NUDGE_JOB,
      {
        conversationId,
        messageId,
        scheduledAtMs,
      },
      {
        jobId: this.getInactivityNudgeJobId(conversationId),
        delay: WHATSAPP_INACTIVITY_NUDGE_DELAY_MS,
        removeOnComplete: true,
      },
    );
  }

  private async cancelPendingInactivityJobs(conversationId: string): Promise<void> {
    const nudgeJob = await this.whatsappAgentQueue.getJob(
      this.getInactivityNudgeJobId(conversationId),
    );
    if (nudgeJob) {
      await this.removeJobSafely(nudgeJob, conversationId);
    }

    const clearJob = await this.whatsappAgentQueue.getJob(
      this.getInactivityClearJobId(conversationId),
    );
    if (clearJob) {
      await this.removeJobSafely(clearJob, conversationId);
    }
  }

  private async removeJobSafely(
    job: Pick<Job, "id" | "name" | "remove">,
    conversationId: string,
  ): Promise<void> {
    try {
      await job.remove();
    } catch (error) {
      if (this.isBullMqActiveRemoveRace(error)) {
        this.logger.debug("Skipping inactivity job removal because it is already active", {
          conversationId,
          jobId: job.id,
          jobName: job.name,
          err: toLogError(error),
        });
        return;
      }
      throw error;
    }
  }

  private isBullMqActiveRemoveRace(error: unknown): boolean {
    if (!(error instanceof Error)) {
      return false;
    }

    const message = error.message.toLowerCase();
    return message.includes("active") || message.includes("locked");
  }

  private isNudgeableStage(stage?: string): boolean {
    return (
      stage === "collecting" ||
      stage === "presenting_options" ||
      stage === "selecting_addons" ||
      stage === "selecting_fuel" ||
      stage === "selecting_credits" ||
      stage === "confirming" ||
      stage === "awaiting_payment"
    );
  }

  private isResetCommand(body: string | null): boolean {
    const command = body?.trim().toUpperCase();
    return command === "RESET" || command === "START OVER";
  }

  private getInactivityNudgeJobId(conversationId: string): string {
    return `whatsapp-inactivity-nudge_${conversationId}`;
  }

  private getInactivityClearJobId(conversationId: string): string {
    return `whatsapp-inactivity-clear_${conversationId}`;
  }

  @OnWorkerEvent("failed")
  onFailed(job: Job<WhatsAppAgentJobData> | undefined, error: Error): void {
    captureTerminalJobFailure(job, error, WHATSAPP_AGENT_QUEUE);
    if (!job) {
      this.logger.error({ err: error }, "WhatsApp agent job failed without context");
      return;
    }
    this.logger.error(
      {
        jobName: job.name,
        jobId: job.id,
        err: error,
      },
      "WhatsApp agent job failed",
    );
  }
}
