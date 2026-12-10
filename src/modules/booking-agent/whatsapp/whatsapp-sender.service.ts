import { InjectQueue } from "@nestjs/bullmq";
import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { WhatsAppMessageKind, WhatsAppOutboxStatus } from "@prisma/client";
import type { Queue } from "bullmq";
import { PinoLogger } from "nestjs-pino";
import { PROCESS_WHATSAPP_OUTBOX_JOB, WHATSAPP_AGENT_QUEUE } from "../../../config/constants";
import type { EnvConfig } from "../../../config/env.config";
import { captureException } from "../../../sentry";
import { MetaWhatsAppClient } from "../../whatsapp/meta-whatsapp.client";
import { DEFAULT_META_TEMPLATE_LANGUAGE } from "../../whatsapp/whatsapp.const";
import {
  MetaWhatsAppApiError,
  MetaWhatsAppNotConfiguredError,
} from "../../whatsapp/whatsapp.error";
import type {
  MetaInteractiveMessagePayload,
  MetaWhatsAppSendResult,
} from "../../whatsapp/whatsapp.interface";
import {
  computeOutboxRetryDelayMs,
  WHATSAPP_OUTBOX_MAX_ATTEMPTS,
  WHATSAPP_OUTBOX_QUEUE_JOB_OPTIONS,
} from "../booking-agent.const";
import {
  WhatsAppOutboundMessageEmptyException,
  WhatsAppOutboundTemplateInvalidException,
} from "../booking-agent.error";
import type {
  CreateOutboxInput,
  OutboxDispatchPayload,
  ProcessWhatsAppOutboxJobData,
} from "../booking-agent.interface";
import { WhatsAppPersistenceService } from "./whatsapp-persistence.service";

@Injectable()
export class WhatsAppSenderService {
  private readonly templateLanguage: string;

  constructor(
    private readonly persistenceService: WhatsAppPersistenceService,
    private readonly metaClient: MetaWhatsAppClient,
    configService: ConfigService<EnvConfig>,
    private readonly logger: PinoLogger,
    @InjectQueue(WHATSAPP_AGENT_QUEUE)
    private readonly whatsappAgentQueue: Queue<ProcessWhatsAppOutboxJobData>,
  ) {
    this.logger.setContext(WhatsAppSenderService.name);
    this.templateLanguage =
      configService.get("META_WHATSAPP_TEMPLATE_LANGUAGE", { infer: true }) ||
      DEFAULT_META_TEMPLATE_LANGUAGE;
  }

  async enqueueOutbound(input: CreateOutboxInput): Promise<void> {
    const { id: outboxId } = await this.persistenceService.createOutboundOutbox(
      input,
      WHATSAPP_OUTBOX_MAX_ATTEMPTS,
    );

    await this.whatsappAgentQueue.add(
      PROCESS_WHATSAPP_OUTBOX_JOB,
      { outboxId },
      {
        ...WHATSAPP_OUTBOX_QUEUE_JOB_OPTIONS,
        jobId: `whatsapp-outbox_${outboxId}`,
      },
    );
  }

  /**
   * Persists all outbound messages for a turn and dispatches them sequentially
   * inside one BullMQ job so multi-message replies never arrive out of order.
   */
  async enqueueOutboundBatch(inputs: CreateOutboxInput[]): Promise<void> {
    if (inputs.length === 0) {
      return;
    }
    if (inputs.length === 1) {
      await this.enqueueOutbound(inputs[0]);
      return;
    }

    const outboxIds: string[] = [];
    for (const input of inputs) {
      const { id } = await this.persistenceService.createOutboundOutbox(
        input,
        WHATSAPP_OUTBOX_MAX_ATTEMPTS,
      );
      outboxIds.push(id);
    }

    await this.whatsappAgentQueue.add(
      PROCESS_WHATSAPP_OUTBOX_JOB,
      { outboxIds },
      {
        ...WHATSAPP_OUTBOX_QUEUE_JOB_OPTIONS,
        jobId: `whatsapp-outbox-batch_${outboxIds[0]}`,
      },
    );
  }

  async processOutboxBatch(outboxIds: string[]): Promise<void> {
    for (const outboxId of outboxIds) {
      await this.processOutbox(outboxId);
    }
  }

  async processOutbox(outboxId: string): Promise<void> {
    const claimTime = new Date();
    const claimed = await this.persistenceService.claimOutboxForProcessing(outboxId, claimTime);
    if (!claimed) {
      const existing = await this.persistenceService.getOutboxForDispatch(outboxId);
      if (
        existing &&
        !existing.providerMessageSid &&
        existing.status !== WhatsAppOutboxStatus.DEAD_LETTER
      ) {
        // Still locked (e.g. PROCESSING within TTL) or not yet retryable — fail the
        // BullMQ job so it retries after backoff instead of completing as a no-op.
        throw new Error(
          `WhatsApp outbox ${outboxId} could not be claimed (status=${existing.status}); retrying`,
        );
      }
      return;
    }

    const outbox = await this.persistenceService.getOutboxForDispatch(outboxId);
    if (!outbox) {
      this.logger.warn({ outboxId }, "Claimed outbox record missing for dispatch");
      return;
    }

    const attemptsMade = outbox.attempts;

    try {
      const result = await this.sendViaMeta(outbox.conversation.phoneE164, outbox);
      const sentAt = new Date();
      await this.persistenceService.markOutboxSent({
        outboxId: outbox.id,
        conversationId: outbox.conversationId,
        textBody: outbox.textBody,
        kind: this.deriveOutboundMessageKind(outbox),
        providerMessageId: result.messageId,
        sentAt,
      });
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      const nonRetryable =
        error instanceof MetaWhatsAppNotConfiguredError ||
        (error instanceof MetaWhatsAppApiError && !error.retryable) ||
        error instanceof WhatsAppOutboundMessageEmptyException ||
        error instanceof WhatsAppOutboundTemplateInvalidException;
      const isDeadLetter = nonRetryable || attemptsMade >= outbox.maxAttempts;

      await this.persistenceService.markOutboxFailed(
        outbox.id,
        isDeadLetter ? WhatsAppOutboxStatus.DEAD_LETTER : WhatsAppOutboxStatus.FAILED,
        errorMessage,
        isDeadLetter
          ? outbox.nextAttemptAt
          : new Date(claimTime.getTime() + computeOutboxRetryDelayMs(attemptsMade)),
      );

      if (!isDeadLetter) {
        throw error;
      }

      captureException(error, {
        message: "WhatsApp outbox message failed permanently",
        tags: {
          "error.source": "bullmq",
          "job.name": PROCESS_WHATSAPP_OUTBOX_JOB,
          "queue.name": WHATSAPP_AGENT_QUEUE,
        },
      });
      this.logger.error(
        {
          outboxId: outbox.id,
          attemptsMade,
          nonRetryable,
        },
        "Outbox moved to dead-letter",
      );
    }
  }

  private async sendViaMeta(
    toPhoneE164: string,
    outbox: OutboxDispatchPayload,
  ): Promise<MetaWhatsAppSendResult> {
    const interactive = this.extractMetaInteractive(outbox.payload);
    if (interactive) {
      return this.metaClient.sendInteractive({
        to: toPhoneE164,
        interactive,
      });
    }

    if (outbox.mode === "TEMPLATE") {
      if (!outbox.templateName?.trim()) {
        throw new WhatsAppOutboundTemplateInvalidException();
      }

      const bodyParameters = this.toOrderedTemplateParameters(outbox.templateVariables);
      return this.metaClient.sendTemplate({
        to: toPhoneE164,
        templateName: outbox.templateName,
        languageCode: this.templateLanguage,
        bodyParameters,
      });
    }

    if (!outbox.textBody?.trim()) {
      throw new WhatsAppOutboundMessageEmptyException(outbox.id);
    }

    return this.metaClient.sendText({
      to: toPhoneE164,
      body: outbox.textBody,
    });
  }

  private extractMetaInteractive(payload: unknown): MetaInteractiveMessagePayload | null {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return null;
    }
    const candidate = (payload as { interactive?: unknown }).interactive;
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
      return null;
    }
    return candidate as MetaInteractiveMessagePayload;
  }

  private toOrderedTemplateParameters(variables: unknown): Array<string | number> {
    if (!variables || typeof variables !== "object" || Array.isArray(variables)) {
      return [];
    }

    return Object.entries(variables as Record<string, unknown>)
      .map(([key, value]) => ({ index: Number(key), value }))
      .filter(
        (entry): entry is { index: number; value: string | number } =>
          Number.isInteger(entry.index) &&
          entry.index > 0 &&
          (typeof entry.value === "string" || typeof entry.value === "number"),
      )
      .sort((a, b) => a.index - b.index)
      .map((entry) => entry.value);
  }

  private deriveOutboundMessageKind(
    outbox: Pick<OutboxDispatchPayload, "textBody" | "payload">,
  ): WhatsAppMessageKind {
    if (this.extractMetaInteractive(outbox.payload) || outbox.textBody?.trim()) {
      return WhatsAppMessageKind.TEXT;
    }
    return WhatsAppMessageKind.UNKNOWN;
  }
}
