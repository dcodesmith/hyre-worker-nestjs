import { InjectQueue } from "@nestjs/bullmq";
import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { Queue } from "bullmq";
import { PinoLogger } from "nestjs-pino";
import { toLogError } from "../../../common/logging/error-logging.helper";
import { PROCESS_WHATSAPP_INBOUND_JOB, WHATSAPP_AGENT_QUEUE } from "../../../config/constants";
import type { EnvConfig } from "../../../config/env.config";
import { MetaWhatsAppClient } from "../../whatsapp/meta-whatsapp.client";
import { WHATSAPP_QUEUE_DEFAULT_JOB_OPTIONS } from "../booking-agent.const";
import type {
  MetaWebhookPayload,
  MetaWebhookStatus,
  NormalizedMetaInboundMessage,
  ProcessWhatsAppInboundJobData,
} from "../booking-agent.interface";
import { BookingAgentWindowPolicyService } from "../booking-agent-window-policy.service";
import { extractMetaWebhookEvents } from "./whatsapp-agent.utils";
import { WhatsAppPersistenceService } from "./whatsapp-persistence.service";

@Injectable()
export class WhatsAppIngressService {
  private readonly phoneNumberId?: string;

  constructor(
    private readonly persistenceService: WhatsAppPersistenceService,
    private readonly windowPolicyService: BookingAgentWindowPolicyService,
    private readonly metaClient: MetaWhatsAppClient,
    configService: ConfigService<EnvConfig>,
    private readonly logger: PinoLogger,
    @InjectQueue(WHATSAPP_AGENT_QUEUE)
    private readonly whatsappAgentQueue: Queue<ProcessWhatsAppInboundJobData>,
  ) {
    this.logger.setContext(WhatsAppIngressService.name);
    this.phoneNumberId =
      configService.get("META_WHATSAPP_PHONE_NUMBER_ID", { infer: true })?.trim() || undefined;
  }

  async handleMetaWebhook(
    payload: MetaWebhookPayload,
    options: { processInboundMessages?: boolean } = {},
  ): Promise<void> {
    const { messages, statuses } = extractMetaWebhookEvents(payload, this.phoneNumberId);

    for (const status of statuses) {
      await this.handleStatusUpdate(status);
    }

    if (options.processInboundMessages === false) {
      return;
    }

    for (const message of messages) {
      await this.handleInboundMessage(message);
    }
  }

  private async handleStatusUpdate(status: MetaWebhookStatus): Promise<void> {
    if (!status.id || !status.status) {
      return;
    }

    try {
      const updated = await this.persistenceService.applyOutboundDeliveryStatus(status);
      if (status.status === "failed") {
        this.logger.warn(
          {
            providerMessageSid: status.id,
            updated,
            errorCode: status.errors?.[0]?.code ?? null,
            errorTitle: status.errors?.[0]?.title ?? null,
          },
          "Meta WhatsApp reported outbound message delivery failure",
        );
      }
    } catch (error) {
      this.logger.warn(
        {
          providerMessageSid: status.id,
          status: status.status,
          err: toLogError(error),
        },
        "Failed to persist Meta WhatsApp delivery status update",
      );
      throw error;
    }
  }

  async handleInboundMessage(message: NormalizedMetaInboundMessage): Promise<void> {
    // Check dedupe BEFORE mutating conversation windowExpiresAt so replayed
    // webhooks cannot artificially extend the 24-hour free-form window.
    if (await this.persistenceService.hasInboundDedupeKey(message.dedupeKey)) {
      this.logger.debug({ dedupeKey: message.dedupeKey }, "Duplicate Meta inbound webhook ignored");
      return;
    }

    const now = new Date();
    const windowExpiresAt = this.windowPolicyService.computeWindowExpiry(now);

    const conversation = await this.persistenceService.upsertConversationForInbound({
      phoneE164: message.phoneE164,
      waId: message.waId,
      profileName: message.profileName,
      now,
      windowExpiresAt,
    });

    let messageId: string;
    try {
      const created = await this.persistenceService.createInboundMessage({
        conversationId: conversation.id,
        providerMessageSid: message.providerMessageId,
        rawPayload: message.rawPayload,
        dedupeKey: message.dedupeKey,
        kind: message.kind,
        body: message.body,
        mediaUrl: message.mediaId,
        mediaContentType: message.mediaContentType,
        now,
      });
      messageId = created.id;
    } catch (error) {
      if (this.persistenceService.isUniqueViolation(error)) {
        this.logger.debug({ dedupeKey: message.dedupeKey }, "Duplicate inbound webhook ignored");
        return;
      }
      throw error;
    }

    try {
      await this.whatsappAgentQueue.add(
        PROCESS_WHATSAPP_INBOUND_JOB,
        {
          conversationId: conversation.id,
          messageId,
          dedupeKey: message.dedupeKey,
        },
        {
          ...WHATSAPP_QUEUE_DEFAULT_JOB_OPTIONS,
          jobId: message.dedupeKey.replaceAll(":", "_"),
        },
      );
    } catch (error) {
      try {
        await this.persistenceService.deleteInboundMessage(messageId);
      } catch (cleanupError) {
        this.logger.error(
          {
            messageId,
            dedupeKey: message.dedupeKey,
            err: toLogError(cleanupError),
          },
          "Failed to cleanup inbound message after enqueue failure",
        );
      }
      throw error;
    }

    if (message.providerMessageId) {
      void this.metaClient.markAsReadAndType(message.providerMessageId);
    }

    try {
      await this.persistenceService.markInboundMessageQueued(messageId);
    } catch (error) {
      this.logger.error(
        {
          messageId,
          dedupeKey: message.dedupeKey,
          err: toLogError(error),
        },
        "Failed to mark inbound message as queued after successful enqueue",
      );
    }
  }
}
