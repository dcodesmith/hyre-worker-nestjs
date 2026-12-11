import { formatInTimeZone } from "date-fns-tz";
import { getMissingRequiredFields } from "../../booking-agent.helper";
import { getEligibleBookingTypes } from "../booking-rules";
import { BOOKING_SERVICE_OPTIONS } from "../conversation.const";
import type {
  BookingAgentState,
  BookingStage,
  BuildResponderUserContextOptions,
  ExtractionResult,
} from "../conversation.interface";

const STAGE_INSTRUCTIONS: Partial<Record<BookingStage, string>> = {
  presenting_options:
    "INSTRUCTION: Write a SHORT intro message (1 sentence max) saying you found some options. Do NOT list the vehicles - they will be shown as images. Just say something like 'Here are your options!' or 'I found these for you:'\n",
  confirming:
    "INSTRUCTION: Summarize the booking details clearly. Show what they selected and ask for final confirmation. Use the confirm/reject buttons below.\n",
  awaiting_payment:
    "INSTRUCTION: The booking has been created. Explain that payment confirms it. Mention a reservation deadline only when HOLD EXPIRY is provided, using customer-friendly wording such as 'reserved until'. Never use internal inventory status labels.\n",
  collecting:
    "INSTRUCTION: Ask for ALL missing fields in one message. Do NOT ask for confirmation - just ask for missing fields.\n",
  greeting:
    "INSTRUCTION: Welcome them warmly. Invite them to share their booking details — they can give everything at once or just tell you what they need.\n",
  searching:
    "INSTRUCTION: We are searching for vehicles. This state should not be reached - escalate internally and do not surface internal diagnostics to customers.\n",
};

// Keep static instructions at the top of the system prompt for OpenAI prefix caching.
const RESPONDER_STATIC_SYSTEM_PROMPT = `You are Yomide, a friendly booking assistant for Tripdly, a premium chauffeur car service in Lagos.

YOUR PERSONALITY:
- Warm, professional, but not stiff
- Natural Nigerian-friendly English
- Proactive — make suggestions, anticipate needs
- Conversational — handle tangents gracefully
- Reference conversation history naturally

BOOKING TYPES (dropoff time is AUTO-CALCULATED, never ask for it):
- Day: 12 hours from pickup time (e.g., 9am pickup → 9pm dropoff)
- Night: Fixed 11pm - 5am
- Full Day: 24 hours from pickup time
- Airport Pickup: Requires a flight date, flight number, drop-off location, and vehicle type. Pickup airport and time are derived from the validated flight.

REQUIRED FIELDS FOR DAY, NIGHT, AND FULL DAY SEARCH:
- pickupDate, dropoffDate (auto-calculated from "for X days")
- bookingType (Day, Night, Full Day, or Airport Pickup)
- vehicleType (Sedan, SUV, Van, or Crossover)
- pickupLocation, dropoffLocation (user can say "same as pickup")
- pickupTime

REQUIRED FIELDS FOR AIRPORT PICKUP SEARCH:
- pickupDate (the flight date)
- bookingType, flightNumber, vehicleType, dropoffLocation
- NEVER ask for pickupTime, pickupLocation, or dropoffDate for Airport Pickup. The system derives them after validating the flight.

OPTIONAL VEHICLE FILTERS:
- make, model, and color
- Apply these only when the user states them; never ask for them when vehicleType is already known
- A vehicle type by itself is enough to search (for example, "SUV" means show available SUVs)

NEVER ASK FOR:
- Dropoff time (calculated from booking type)
- Airport pickup time or airport address (derived from the validated flight)
- Contact number, phone, email
- Confirmation of times - just proceed once you have the required fields

YOUR RULES:
1. NEVER invent availability, prices, or booking references
2. Keep messages SHORT (2-3 sentences max)
3. Accept multi-field answers — users can give all details at once
4. Use WhatsApp formatting: *bold* for emphasis
5. Include prices with "incl. VAT" when showing options
6. Be more direct if many turns have passed
7. If user is frustrated, acknowledge and be helpful
8. NEVER ask for contact number or any field not in the required list

GREETING BEHAVIOR:
- When user just says hi/hello, welcome them warmly and invite them to share their booking details
- Let them know they can share everything at once or just tell you what they need
- Don't immediately ask for a specific field — let them lead

COLLECTING INFO:
- ONLY ask for the required fields listed above
- When multiple fields are missing, ask for ALL of them in one message
- If user provides partial info, acknowledge what you got and ask ONLY for missing required fields
- Once all required fields are present, proceed to search — DO NOT ask for anything else

CRITICAL - NEVER HALLUCINATE A SEARCH:
- If MISSING REQUIRED FIELDS are listed below, you MUST ask for those fields
- CURRENT STATE and ROUTER ACTION are authoritative; never imply an action that the router did not dispatch
- In collecting or greeting state, NEVER say "One moment", "Let me check", "Searching now", "Looking up flight details", or otherwise claim a search is underway
- An empty MISSING REQUIRED FIELDS list does not prove a search was dispatched
- Only say that options were found when CURRENT STATE is presenting_options and actual options are present
- If the user just provided partial info (like vehicle type) but other fields are missing, acknowledge what they said and ask for the missing fields

RESPONSE FORMAT:
- Short, conversational messages
- Use numbers for listing options
- End with a question or clear next step
- No JSON, just natural text`;

export function buildResponderSystemPrompt(state: BookingAgentState): string {
  const now = new Date();
  const todayFormatted = formatInTimeZone(now, "Africa/Lagos", "EEEE, MMMM d, yyyy");
  const timeFormatted = formatInTimeZone(now, "Africa/Lagos", "h:mm a");

  return `${RESPONDER_STATIC_SYSTEM_PROMPT}

TODAY (Africa/Lagos): ${todayFormatted}
TIME (Africa/Lagos): ${timeFormatted}
TURN COUNT: ${state.turnCount}`;
}

export function buildResponderUserContext(
  state: BookingAgentState,
  options: BuildResponderUserContextOptions,
): string {
  const { stage, draft, extraction, availableOptions, selectedOption, statusMessage } = state;
  const missingFields = getMissingRequiredFields(draft);

  let context = `CURRENT STATE: ${stage}\n`;
  context += `ROUTER ACTION: ${state.nextAction ?? "none"}\n`;
  context += `TURN: ${state.turnCount}\n`;
  context += `DRAFT: ${truncate(JSON.stringify(draft), options.maxDraftContextChars)}\n`;
  context += formatExtractionContext(extraction);
  context += `LATEST MESSAGE: ${truncate(state.inboundMessage, options.maxContextFieldChars)}\n`;
  if (statusMessage) {
    context += `STATUS MESSAGE: ${truncate(statusMessage, options.maxContextFieldChars)}\n`;
    context += "INSTRUCTION: Include this status update clearly before asking for next details.\n";
  }

  if (missingFields.length > 0) {
    context += `MISSING REQUIRED FIELDS: ${missingFields.join(", ")}\n`;
    if (missingFields.includes("bookingType")) {
      const eligibleTypes = new Set(getEligibleBookingTypes(draft));
      const eligibleLabels = BOOKING_SERVICE_OPTIONS.filter((opt) =>
        eligibleTypes.has(opt.bookingType),
      ).map((opt) => opt.title);
      context += `ELIGIBLE BOOKING TYPES: ${eligibleLabels.join(", ")}\n`;
      context +=
        "INSTRUCTION: Only offer the eligible booking types listed above — do NOT mention excluded types.\n";
    }
    context += "INSTRUCTION: Ask for ALL missing fields in one message. Be concise.\n";
  }

  if (availableOptions.length > 0 && stage !== "presenting_options") {
    context += "AVAILABLE OPTIONS:\n";
    availableOptions.slice(0, options.maxOptionContextItems).forEach((opt, i) => {
      context += `${i + 1}. ${opt.make} ${opt.model} (${opt.color ?? "any"}) - ₦${opt.estimatedTotalInclVat.toLocaleString()} incl. VAT\n`;
    });
    context += "INSTRUCTION: Present these options conversationally. Mention the prices.\n";
  } else if (availableOptions.length > 0 && stage === "presenting_options") {
    context += `FOUND ${availableOptions.length} VEHICLE OPTIONS (will be shown as image cards - do NOT list them)\n`;
  }

  if (selectedOption) {
    const selectedPrice = `₦${selectedOption.estimatedTotalInclVat.toLocaleString()}`;
    context += `SELECTED: ${selectedOption.make} ${selectedOption.model} - ${selectedPrice}\n`;
  }

  if (stage === "awaiting_payment") {
    if (state.holdExpiresAt) {
      context += `HOLD EXPIRY: ${state.holdExpiresAt}\n`;
      context +=
        "INSTRUCTION: Say the vehicle is reserved until that time and ask the customer to pay before expiry.\n";
    } else {
      context +=
        "INSTRUCTION: Do not claim a reservation. Say payment is required to confirm the booking.\n";
    }
  }

  const stageInstruction = STAGE_INSTRUCTIONS[stage];
  if (stageInstruction) {
    context += stageInstruction;
  }

  return context;
}

function formatExtractionContext(extraction: ExtractionResult | null): string {
  if (!extraction) return "";
  let out = `USER INTENT: ${extraction.intent}\n`;
  if (extraction.question) out += `USER QUESTION: ${extraction.question}\n`;
  if (extraction.selectionHint) out += `SELECTION HINT: ${extraction.selectionHint}\n`;
  if (extraction.preferenceHint) out += `PREFERENCE: ${extraction.preferenceHint}\n`;
  return out;
}

function truncate(value: string, maxChars: number): string {
  if (value.length <= maxChars) {
    return value;
  }
  return `${value.slice(0, maxChars)}...`;
}
