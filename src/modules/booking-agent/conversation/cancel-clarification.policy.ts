import { isBareCancelControl, normalizeControlText } from "./control-intent.policy";
import type { BookingAgentState } from "./conversation.interface";

export const CANCEL_CLARIFICATION_CONFIDENCE_THRESHOLD = 0.85;

export function isAwaitingCancelClarification(messages: BookingAgentState["messages"]): boolean {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role === "assistant") {
      return messages[index].content.toLowerCase().includes("cancel this booking request");
    }
  }
  return false;
}

export function shouldClarifyCancelIntent(state: BookingAgentState): boolean {
  if (state.stage !== "confirming" || !state.selectedOption || !state.extraction) {
    return false;
  }

  if (state.extraction.intent !== "cancel") {
    return false;
  }

  if (state.extraction.confidence >= CANCEL_CLARIFICATION_CONFIDENCE_THRESHOLD) {
    return false;
  }

  if (isAwaitingCancelClarification(state.messages)) {
    return false;
  }

  return isBareCancelControl(normalizeControlText(state.inboundMessage));
}
