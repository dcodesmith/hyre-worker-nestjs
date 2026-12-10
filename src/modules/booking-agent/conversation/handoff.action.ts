import { Injectable } from "@nestjs/common";
import { BOOKING_AGENT_OUTBOUND_MODE, WHATSAPP_HANDOFF_MESSAGE } from "./conversation.const";
import type { BookingAgentState } from "./conversation.interface";

@Injectable()
export class HandoffAction {
  run(state: BookingAgentState): Partial<BookingAgentState> {
    return {
      response: {
        text: WHATSAPP_HANDOFF_MESSAGE,
      },
      outboxItems: [
        {
          conversationId: state.conversationId,
          dedupeKey: `booking-agent:handoff:${state.inboundMessageId}`,
          mode: BOOKING_AGENT_OUTBOUND_MODE.FREE_FORM,
          textBody: WHATSAPP_HANDOFF_MESSAGE,
        },
      ],
      stage: "cancelled",
    };
  }
}
