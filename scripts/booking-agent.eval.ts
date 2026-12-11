/**
 * On-demand golden prompt eval suite for the WhatsApp booking-agent extractor.
 *
 * Run whenever extractor prompts or schemas change:
 *   OPENAI_API_KEY=sk-... pnpm run eval:booking-agent
 *
 * Excluded from standard unit/E2E CI runs to keep CI fast, deterministic, and free.
 */
import { Test } from "@nestjs/testing";
import OpenAI from "openai";
import { beforeAll, describe, expect, it } from "vitest";
import { BookingAgentExtractorService } from "@/modules/booking-agent/conversation/booking-agent-extractor.service";
import {
  buildState,
  buildVehicleOption,
} from "@/modules/booking-agent/conversation/conversation.factory";
import type {
  BookingAgentState,
  ExtractionResult,
} from "@/modules/booking-agent/conversation/conversation.interface";
import { OPENAI_SDK_CLIENT } from "@/modules/openai-sdk/openai-sdk.tokens";
import { mockPinoLoggerToken } from "@/testing/nest-pino-logger.mock";

interface GoldenEvalCase {
  name: string;
  state: Partial<BookingAgentState>;
  assert: (result: ExtractionResult) => void;
}

const apiKey = process.env.OPENAI_API_KEY?.trim();
const describeEval = apiKey ? describe : describe.skip;

const SHOWN_OPTIONS = [
  buildVehicleOption({ id: "car_prado", make: "Toyota", model: "Prado", name: "Toyota Prado" }),
  buildVehicleOption({ id: "car_lx570", make: "Lexus", model: "LX 570", name: "Lexus LX 570" }),
];

const GOLDEN_CASES: GoldenEvalCase[] = [
  {
    name: "greeting intent",
    state: { stage: "greeting", inboundMessage: "Hi, good afternoon" },
    assert: (res) => expect(res.intent).toBe("greeting"),
  },
  {
    name: "full-day black SUV with Lagos pickup and drop-off",
    state: {
      stage: "collecting",
      inboundMessage:
        "I need a black SUV for full day tomorrow from Lekki Phase 1 to Victoria Island at 9am",
    },
    assert: (res) => {
      expect(res.intent).toBe("provide_info");
      expect(res.draftPatch.bookingType).toBe("FULL_DAY");
      expect(res.draftPatch.vehicleType).toBe("SUV");
      expect(res.draftPatch.color?.toLowerCase()).toBe("black");
      expect(res.draftPatch.pickupLocation?.toLowerCase()).toContain("lekki");
      expect(res.draftPatch.dropoffLocation?.toLowerCase()).toContain("victoria island");
    },
  },
  {
    name: "airport pickup with IATA flight number",
    state: {
      stage: "collecting",
      inboundMessage: "Airport pickup on Friday, flight BA74, dropping at Eko Hotel VI, SUV",
    },
    assert: (res) => {
      expect(res.draftPatch.bookingType).toBe("AIRPORT_PICKUP");
      expect(res.draftPatch.flightNumber?.replaceAll(/\s+/g, "").toUpperCase()).toBe("BA74");
      expect(res.draftPatch.vehicleType).toBe("SUV");
      expect(res.draftPatch.dropoffLocation?.toLowerCase()).toContain("eko hotel");
    },
  },
  {
    name: "informal Lagos/Pidgin multi-day executive sedan request",
    state: {
      stage: "collecting",
      inboundMessage:
        "Abeg I need executive sedan for 3 days starting Monday, pickup Ikeja GRA 10am drop Ikoyi",
    },
    assert: (res) => {
      expect(res.draftPatch.vehicleType).toBe("SEDAN");
      expect(res.draftPatch.serviceTier).toBe("EXECUTIVE");
      expect(res.draftPatch.durationDays).toBe(3);
      expect(res.draftPatch.pickupLocation?.toLowerCase()).toContain("ikeja");
      expect(res.draftPatch.dropoffLocation?.toLowerCase()).toContain("ikoyi");
    },
  },
  {
    name: "voice-note style run-on night service transcript",
    state: {
      stage: "collecting",
      inboundMessage:
        "Hello yeah I want to book a car for night service on Saturday um picking up from Banana Island around 11pm going to VI",
    },
    assert: (res) => {
      expect(res.draftPatch.bookingType).toBe("NIGHT");
      expect(res.draftPatch.pickupLocation?.toLowerCase()).toContain("banana island");
    },
  },
  {
    name: "selecting a vehicle from shown options",
    state: {
      stage: "presenting_options",
      lastShownOptions: SHOWN_OPTIONS,
      inboundMessage: "I'll take the Prado",
    },
    assert: (res) => {
      expect(res.intent).toBe("select_option");
      expect(res.selectionHint?.toLowerCase()).toContain("prado");
    },
  },
  {
    name: "rejecting shown options to see cheaper alternatives",
    state: {
      stage: "presenting_options",
      lastShownOptions: SHOWN_OPTIONS,
      inboundMessage: "Show me other cars, those are too expensive",
    },
    assert: (res) => {
      expect(["reject", "update_info"]).toContain(res.intent);
    },
  },
  {
    name: "updating pickup time on existing draft",
    state: {
      stage: "confirming",
      draft: {
        bookingType: "DAY",
        pickupDate: "2026-12-15",
        pickupTime: "09:00",
        pickupLocation: "Lekki Phase 1",
        dropoffLocation: "Victoria Island",
        vehicleType: "SUV",
      },
      inboundMessage: "Actually make pickup 11am instead",
    },
    assert: (res) => {
      expect(["update_info", "provide_info"]).toContain(res.intent);
      expect(res.draftPatch.pickupTime).toBe("11:00");
    },
  },
  {
    name: "cancelling during confirmation",
    state: { stage: "confirming", inboundMessage: "cancel this booking please" },
    assert: (res) => expect(res.intent).toBe("cancel"),
  },
  {
    name: "requesting a human support agent",
    state: { stage: "collecting", inboundMessage: "Let me speak to a human please" },
    assert: (res) => expect(res.intent).toBe("request_agent"),
  },
  {
    name: "asking a general service question",
    state: { stage: "collecting", inboundMessage: "Do your cars come with a driver and fuel?" },
    assert: (res) => expect(res.intent).toBe("ask_question"),
  },
  {
    name: "explicit no vehicle preference",
    state: {
      stage: "collecting",
      inboundMessage: "Night booking tomorrow from Ikoyi to Lekki, any car is fine",
    },
    assert: (res) => {
      expect(res.draftPatch.bookingType).toBe("NIGHT");
      expect(res.draftPatch.vehicleType).toBe("ANY");
    },
  },
];

describeEval("WhatsApp booking-agent golden extractor evals", () => {
  let extractor: BookingAgentExtractorService;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      providers: [
        BookingAgentExtractorService,
        { provide: OPENAI_SDK_CLIENT, useValue: new OpenAI({ apiKey }) },
      ],
    })
      .useMocker(mockPinoLoggerToken)
      .compile();

    extractor = module.get(BookingAgentExtractorService);
  });

  for (const evalCase of GOLDEN_CASES) {
    it(evalCase.name, async () => {
      const result = await extractor.extract(buildState(evalCase.state));
      evalCase.assert(result);
    }, 45_000);
  }
});
