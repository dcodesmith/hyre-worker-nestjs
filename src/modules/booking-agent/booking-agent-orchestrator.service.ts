import { Injectable } from "@nestjs/common";
import { WhatsAppDeliveryMode, WhatsAppMessageKind } from "@prisma/client";
import { PinoLogger } from "nestjs-pino";
import type { InboundMessageContext, OrchestratorResult } from "./booking-agent.interface";
import { BookingAgentWindowPolicyService } from "./booking-agent-window-policy.service";
import { BookingAgentStateService } from "./conversation/booking-agent-state.service";
import { BookingAgentTurnService } from "./conversation/booking-agent-turn.service";
import { WHATSAPP_HANDOFF_MESSAGE } from "./conversation/conversation.const";

const BOOKING_AGENT_ERROR_FALLBACK_TEXT =
  "I'm having trouble processing your request. Please try again or type AGENT to speak with someone.";

@Injectable()
export class BookingAgentOrchestratorService {
  constructor(
    private readonly windowPolicyService: BookingAgentWindowPolicyService,
    private readonly turnService: BookingAgentTurnService,
    private readonly bookingAgentStateService: BookingAgentStateService,
    private readonly logger: PinoLogger,
  ) {
    this.logger.setContext(BookingAgentOrchestratorService.name);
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
            textBody: WHATSAPP_HANDOFF_MESSAGE,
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
        (outboxItem) => {
          const delivery = this.resolveOutboundDelivery(
            context.windowExpiresAt,
            outboxItem.templateName,
            outboxItem.dedupeKey,
          );
          return {
            ...outboxItem,
            mode: delivery.mode,
            templateName: delivery.templateName,
          };
        },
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
    const delivery = this.resolveOutboundDelivery(
      context.windowExpiresAt,
      undefined,
      input.dedupeKey,
    );
    return {
      conversationId: context.conversationId,
      dedupeKey: input.dedupeKey,
      mode: delivery.mode,
      textBody: input.textBody,
      templateName: delivery.templateName,
      templateVariables: undefined,
    };
  }

  private resolveOutboundDelivery(
    windowExpiresAt: Date | null | undefined,
    templateName: string | undefined,
    dedupeKey: string,
  ): { mode: WhatsAppDeliveryMode; templateName: string | undefined } {
    if (templateName?.trim()) {
      return {
        mode: WhatsAppDeliveryMode.TEMPLATE,
        templateName: templateName.trim(),
      };
    }

    const windowMode = this.windowPolicyService.resolveOutboundMode(windowExpiresAt);
    if (windowMode === WhatsAppDeliveryMode.TEMPLATE) {
      this.logger.warn(
        {
          dedupeKey,
          strippedTemplateName: templateName,
        },
        "Closed WhatsApp window requires a template; falling back to FREE_FORM",
      );
    }

    return {
      mode: WhatsAppDeliveryMode.FREE_FORM,
      templateName: undefined,
    };
  }
}
