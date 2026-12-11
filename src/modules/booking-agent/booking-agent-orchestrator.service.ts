import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { WhatsAppDeliveryMode, WhatsAppMessageKind } from "@prisma/client";
import { PinoLogger } from "nestjs-pino";
import type { EnvConfig } from "../../config/env.config";
import type { InboundMessageContext, OrchestratorResult } from "./booking-agent.interface";
import { BookingAgentWindowPolicyService } from "./booking-agent-window-policy.service";
import { BookingAgentStateService } from "./conversation/booking-agent-state.service";
import { BookingAgentTurnService } from "./conversation/booking-agent-turn.service";
import { getWhatsAppHandoffMessage } from "./conversation/conversation.const";

const BOOKING_AGENT_ERROR_FALLBACK_TEXT =
  "I'm having trouble processing your request. Please try again or type AGENT to speak with someone.";

@Injectable()
export class BookingAgentOrchestratorService {
  private readonly supportNumber?: string;

  constructor(
    private readonly windowPolicyService: BookingAgentWindowPolicyService,
    private readonly turnService: BookingAgentTurnService,
    private readonly bookingAgentStateService: BookingAgentStateService,
    configService: ConfigService<EnvConfig>,
    private readonly logger: PinoLogger,
  ) {
    this.logger.setContext(BookingAgentOrchestratorService.name);
    this.supportNumber = configService.get("WHATSAPP_SUPPORT_NUMBER", { infer: true });
  }

  /**
   * Main orchestration entry point.
   */
  async decide(
    context: InboundMessageContext & {
      windowExpiresAt?: Date | null;
    },
  ): Promise<OrchestratorResult> {
    const body = context.body?.trim().toUpperCase() ?? "";

    // Always handle explicit commands directly
    if (body === "AGENT") {
      return {
        enqueueOutbox: [
          this.buildSingleOutboxReply(context, {
            dedupeKey: `handoff-ack:${context.messageId}`,
            textBody: getWhatsAppHandoffMessage(this.supportNumber),
          }),
        ],
        markAsHandoff: { reason: "USER_REQUESTED_AGENT" },
      };
    }

    if (body === "RESET" || body === "START OVER") {
      await this.bookingAgentStateService.clearState(context.conversationId);
      return {
        enqueueOutbox: [
          this.buildSingleOutboxReply(context, {
            dedupeKey: `reset-ack:${context.messageId}`,
            textBody:
              "Done - I have reset your current booking details. Please share your new request.",
          }),
        ],
      };
    }

    // Media fallback (only reached for audio when transcription failed/returned empty).
    if (
      context.kind === WhatsAppMessageKind.AUDIO ||
      context.kind === WhatsAppMessageKind.DOCUMENT ||
      context.kind === WhatsAppMessageKind.IMAGE
    ) {
      return {
        enqueueOutbox: [
          this.buildSingleOutboxReply(context, {
            dedupeKey: `media-fallback:${context.messageId}`,
            textBody:
              "Thanks. Please send your pickup and drop-off locations, date/time, booking type, and preferred vehicle type as text or a clear voice note.",
          }),
        ],
      };
    }

    return this.decideTurn(context);
  }

  private async decideTurn(
    context: InboundMessageContext & { windowExpiresAt?: Date | null },
  ): Promise<OrchestratorResult> {
    const { conversationId, messageId, body = "", customerId = null, interactive } = context;
    try {
      const result = await this.turnService.invoke({
        conversationId,
        messageId,
        message: body ?? "",
        customerId,
        interactive,
      });

      if (result.error) {
        this.logger.error(
          {
            conversationId: context.conversationId,
            error: result.error,
          },
          "Booking agent turn returned error",
        );
      }

      const outboxItems: OrchestratorResult["enqueueOutbox"] = result.outboxItems.map(
        (outboxItem) => this.normalizeOutboundItem(context.windowExpiresAt, outboxItem),
      );

      if (result.error && outboxItems.length === 0) {
        outboxItems.push(
          this.buildSingleOutboxReply(context, {
            dedupeKey: `booking-agent-error-fallback:${context.messageId}`,
            textBody: BOOKING_AGENT_ERROR_FALLBACK_TEXT,
          }),
        );
      }

      const hasHandoffOutbox = outboxItems.some((item) =>
        item.dedupeKey.startsWith("booking-agent:handoff:"),
      );

      return {
        enqueueOutbox: outboxItems,
        resultingStage: result.stage,
        ...(hasHandoffOutbox ? { markAsHandoff: { reason: "USER_REQUESTED_AGENT" } } : {}),
      };
    } catch (error) {
      this.logger.error(
        {
          conversationId: context.conversationId,
          error: error instanceof Error ? error.message : String(error),
        },
        "Booking agent turn failed, falling back to error response",
      );

      return {
        enqueueOutbox: [
          this.buildSingleOutboxReply(context, {
            dedupeKey: `booking-agent-error:${context.messageId}`,
            textBody: BOOKING_AGENT_ERROR_FALLBACK_TEXT,
          }),
        ],
      };
    }
  }

  private buildSingleOutboxReply(
    context: InboundMessageContext & { windowExpiresAt?: Date | null },
    input: {
      dedupeKey: string;
      textBody: string;
    },
  ): OrchestratorResult["enqueueOutbox"][number] {
    return this.normalizeOutboundItem(context.windowExpiresAt, {
      conversationId: context.conversationId,
      dedupeKey: input.dedupeKey,
      mode: WhatsAppDeliveryMode.FREE_FORM,
      textBody: input.textBody,
    });
  }

  private normalizeOutboundItem(
    windowExpiresAt: Date | null | undefined,
    item: OrchestratorResult["enqueueOutbox"][number],
  ): OrchestratorResult["enqueueOutbox"][number] {
    if (item.mode === WhatsAppDeliveryMode.TEMPLATE) {
      const trimmedTemplate = item.templateName.trim();
      if (trimmedTemplate) {
        return { ...item, templateName: trimmedTemplate };
      }
    }

    const windowMode = this.windowPolicyService.resolveOutboundMode(windowExpiresAt);
    if (windowMode === WhatsAppDeliveryMode.TEMPLATE) {
      this.logger.warn(
        { dedupeKey: item.dedupeKey },
        "Closed WhatsApp window requires a template; falling back to FREE_FORM",
      );
    }

    if (item.mode === WhatsAppDeliveryMode.TEMPLATE) {
      return {
        conversationId: item.conversationId,
        dedupeKey: item.dedupeKey,
        mode: WhatsAppDeliveryMode.FREE_FORM,
        textBody: item.textBody ?? BOOKING_AGENT_ERROR_FALLBACK_TEXT,
      };
    }

    return item;
  }
}
