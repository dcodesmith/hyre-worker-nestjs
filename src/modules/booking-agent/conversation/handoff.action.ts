import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { EnvConfig } from "../../../config/env.config";
import { BOOKING_AGENT_OUTBOUND_MODE, getWhatsAppHandoffMessage } from "./conversation.const";
import type { BookingAgentState } from "./conversation.interface";

@Injectable()
export class HandoffAction {
  private readonly supportNumber?: string;

  constructor(configService: ConfigService<EnvConfig>) {
    this.supportNumber = configService.get("WHATSAPP_SUPPORT_NUMBER", { infer: true });
  }

  run(state: BookingAgentState): Partial<BookingAgentState> {
    const text = getWhatsAppHandoffMessage(this.supportNumber);
    return {
      response: {
        text,
      },
      outboxItems: [
        {
          conversationId: state.conversationId,
          dedupeKey: `booking-agent:handoff:${state.inboundMessageId}`,
          mode: BOOKING_AGENT_OUTBOUND_MODE.FREE_FORM,
          textBody: text,
        },
      ],
      stage: "cancelled",
    };
  }
}
