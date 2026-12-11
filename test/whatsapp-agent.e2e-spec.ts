import type { INestApplication } from "@nestjs/common";
import { Test, type TestingModule } from "@nestjs/testing";
import { WhatsAppMessageKind } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AppModule } from "../src/app.module";
import { AuthEmailService } from "../src/modules/auth/auth-email.service";
import { BookingAgentOrchestratorService } from "../src/modules/booking-agent/booking-agent-orchestrator.service";
import { BookingAgentExtractorService } from "../src/modules/booking-agent/conversation/booking-agent-extractor.service";
import { BookingAgentStateService } from "../src/modules/booking-agent/conversation/booking-agent-state.service";
import {
  buildBookingAgentStateKey,
  isBookingAgentServiceUnavailableMessage,
} from "../src/modules/booking-agent/conversation/conversation.const";
import { BookingAgentStateLoadFailedException } from "../src/modules/booking-agent/conversation/conversation.error";
import type { BookingAgentState } from "../src/modules/booking-agent/conversation/conversation.interface";
import {
  BOOKING_AGENT_REDIS_CLIENT,
  type BookingAgentRedisClient,
} from "../src/modules/booking-agent/conversation/conversation.tokens";
import { DatabaseService } from "../src/modules/database/database.service";
import { GooglePlacesService } from "../src/modules/maps/google-places.service";
import { OPENAI_SDK_CLIENT } from "../src/modules/openai-sdk/openai-sdk.tokens";
import { StorageService } from "../src/modules/storage/storage.service";
import { TestDataFactory, uniqueEmail } from "./helpers";

describe("Booking Agent", () => {
  let app: INestApplication;
  let databaseService: DatabaseService;
  let orchestratorService: BookingAgentOrchestratorService;
  let realExtractorService: BookingAgentExtractorService;
  let extractorService: { extract: ReturnType<typeof vi.spyOn> };
  let openaiService: {
    chat: { completions: { create: ReturnType<typeof vi.fn> } };
    withOptions: ReturnType<typeof vi.fn>;
  };
  let googlePlacesService: { validateAddress: ReturnType<typeof vi.fn> };
  let factory: TestDataFactory;
  let ownerId: string;
  const DAY_IN_MS = 24 * 60 * 60 * 1000;
  const TEST_BASE_DATE_UTC = Date.UTC(2099, 2, 1, 10, 0, 0);
  const generateFutureDate = (daysAhead: number): string =>
    new Date(TEST_BASE_DATE_UTC + daysAhead * DAY_IN_MS).toISOString().slice(0, 10);
  const generateFutureDateTime = (daysAhead: number): Date =>
    new Date(TEST_BASE_DATE_UTC + daysAhead * DAY_IN_MS);
  const FUTURE_PICKUP_DATE = generateFutureDate(6);
  const FUTURE_DROPOFF_DATE = generateFutureDate(11);
  const FUTURE_NEXT_DAY_DROPOFF_DATE = generateFutureDate(7);
  const FUTURE_THREE_DAY_DROPOFF_DATE = generateFutureDate(8);
  const FUTURE_LATER_PICKUP_DATE = generateFutureDate(9);
  const FUTURE_WINDOW_EXPIRES_AT = generateFutureDateTime(5);
  const FUTURE_LATER_WINDOW_EXPIRES_AT = generateFutureDateTime(8);

  const seedCar = async (
    overrides?: Parameters<TestDataFactory["createCar"]>[1],
    imageUrls?: string[],
  ): Promise<{ id: string }> => {
    const car = await factory.createCar(ownerId, overrides);
    if (overrides?.vehicleType || overrides?.serviceTier) {
      await databaseService.car.update({
        where: { id: car.id },
        data: {
          vehicleType: overrides.vehicleType,
          serviceTier: overrides.serviceTier,
        },
      });
    }
    const urls = imageUrls?.length ? imageUrls : [`https://cdn.tripdly.test/${car.id}.jpg`];
    await databaseService.vehicleImage.createMany({
      data: urls.map((url) => ({
        carId: car.id,
        url,
      })),
    });
    return car;
  };

  const setDefaultValidateAddressMock = () => {
    googlePlacesService.validateAddress.mockImplementation(async (address: string) => ({
      isValid: true,
      normalizedAddress: address,
    }));
  };

  beforeAll(async () => {
    openaiService = {
      chat: {
        completions: {
          create: vi.fn().mockResolvedValue({
            choices: [{ message: { content: "Please share the missing booking details." } }],
          }),
        },
      },
      withOptions: vi.fn().mockReturnThis(),
    };

    googlePlacesService = {
      validateAddress: vi.fn(),
    };
    setDefaultValidateAddressMock();

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(AuthEmailService)
      .useValue({ sendOTPEmail: vi.fn().mockResolvedValue(undefined) })
      .overrideProvider(OPENAI_SDK_CLIENT)
      .useValue(openaiService)
      .overrideProvider(GooglePlacesService)
      .useValue(googlePlacesService)
      .overrideProvider(StorageService)
      .useValue({ ensurePublicJpeg: vi.fn(async (url: string) => url) })
      .compile();

    app = moduleFixture.createNestApplication({ logger: false });
    await app.init();

    databaseService = app.get(DatabaseService);
    orchestratorService = app.get(BookingAgentOrchestratorService);
    realExtractorService = app.get(BookingAgentExtractorService);
    extractorService = {
      extract: vi.spyOn(realExtractorService, "extract"),
    };
    factory = new TestDataFactory(databaseService);

    const owner = await factory.createFleetOwner({ email: uniqueEmail("wa-agent-owner") });
    ownerId = owner.id;

    await databaseService.user.update({
      where: { id: ownerId },
      data: {
        fleetOwnerStatus: "APPROVED",
        chauffeurApprovalStatus: "APPROVED",
        hasOnboarded: true,
        isOwnerDriver: true,
        emailVerified: true,
        phoneNumber: "+2348012345602",
        phoneVerifiedAt: new Date(),
      },
    });
  });

  beforeEach(async () => {
    await databaseService.car.deleteMany({ where: { ownerId } });
    extractorService.extract.mockRestore();
    extractorService.extract = vi.spyOn(realExtractorService, "extract");
    openaiService.chat.completions.create.mockReset();
    openaiService.chat.completions.create.mockResolvedValue({
      choices: [{ message: { content: "Please share the missing booking details." } }],
    });
    googlePlacesService.validateAddress.mockReset();
    setDefaultValidateAddressMock();
  });

  afterAll(async () => {
    await app.close();
  });

  it("Scenario 1: returns ranked alternatives when no exact match exists", async () => {
    await seedCar({
      make: "Toyota",
      model: "Prado",
      color: "White",
      dayRate: 65000,
      registrationNumber: "WA-S1-001",
    });
    await seedCar({
      make: "Toyota",
      model: "Land Cruiser",
      color: "Black",
      dayRate: 75000,
      registrationNumber: "WA-S1-002",
    });
    await seedCar({
      make: "Lexus",
      model: "GX 460",
      color: "Black",
      dayRate: 70000,
      registrationNumber: "WA-S1-003",
    });

    extractorService.extract.mockResolvedValue({
      intent: "provide_info",
      draftPatch: {
        make: "Toyota",
        model: "Prado",
        color: "Black",
        vehicleType: "SUV",
        bookingType: "DAY",
        pickupDate: FUTURE_PICKUP_DATE,
        dropoffDate: FUTURE_DROPOFF_DATE,
        pickupTime: "9:00 AM",
        pickupLocation: "Wheatbaker hotel, Ikoyi",
        dropoffLocation: "Wheatbaker hotel, Ikoyi",
      },
      preferenceHint: "show_alternatives",
      confidence: 0.95,
    });

    const result = await orchestratorService.decide({
      messageId: "msg_s1",
      conversationId: "conv_s1",
      body: "I need a black Toyota Prado from tomorrow for 5 days",
      kind: WhatsAppMessageKind.TEXT,
      windowExpiresAt: FUTURE_WINDOW_EXPIRES_AT,
    });

    expect(result.enqueueOutbox).toHaveLength(1);
    expect(result.enqueueOutbox[0]?.dedupeKey).toBe("booking-agent:msg_s1:carousel");
    const text = result.enqueueOutbox[0]?.textBody ?? "";
    expect(text).toContain("Here are your options");
    const outbox0 = result.enqueueOutbox[0];
    expect(outbox0?.mode).toBe("FREE_FORM");
    if (outbox0?.mode === "FREE_FORM") {
      expect(outbox0.metaInteractive?.type).toBe("carousel");
      if (outbox0.metaInteractive?.type === "carousel") {
        expect(outbox0.metaInteractive.action.cards).toHaveLength(3);
      }
    }
  });

  it("returns fallback unavailable message when extractor service is down", async () => {
    extractorService.extract.mockRejectedValueOnce(new Error("service unavailable"));

    const result = await orchestratorService.decide({
      messageId: "msg_outage_1",
      conversationId: "conv_outage_1",
      body: "I need a black Toyota Prado tomorrow",
      kind: WhatsAppMessageKind.TEXT,
      windowExpiresAt: FUTURE_WINDOW_EXPIRES_AT,
    });

    const text = result.enqueueOutbox[0]?.textBody ?? "";
    expect(isBookingAgentServiceUnavailableMessage(text)).toBe(true);
    expect(text).not.toContain("Here are your options");
    expect(extractorService.extract).toHaveBeenCalled();
    expect(openaiService.chat.completions.create).not.toHaveBeenCalled();
    expect(googlePlacesService.validateAddress).not.toHaveBeenCalled();
  });

  it("Scenario 2: asks for booking type when all other required fields are present", async () => {
    await seedCar({
      make: "Toyota",
      model: "Prado",
      color: "White",
      vehicleType: "SUV",
      registrationNumber: "WA-S2-001",
    });
    extractorService.extract.mockResolvedValue({
      intent: "provide_info",
      draftPatch: {
        make: "Toyota",
        model: "Prado",
        color: "White",
        vehicleType: "SUV",
        pickupDate: FUTURE_PICKUP_DATE,
        dropoffDate: FUTURE_NEXT_DAY_DROPOFF_DATE,
        pickupTime: "9:00 AM",
        pickupLocation: "Wheatbaker hotel, Ikoyi",
        dropoffLocation: "Wheatbaker hotel, Ikoyi",
      },
      confidence: 0.95,
    });

    const result = await orchestratorService.decide({
      messageId: "msg_s2",
      conversationId: "conv_s2",
      body: "Book me an SUV for next weekend",
      kind: WhatsAppMessageKind.TEXT,
      windowExpiresAt: FUTURE_WINDOW_EXPIRES_AT,
    });

    const text = result.enqueueOutbox[0]?.textBody ?? "";
    expect(result.enqueueOutbox[0]?.dedupeKey).toBe("booking-agent:msg_s2");
    expect(text).toContain("booking type (Day or Full Day)");
    expect(text).not.toContain("Airport Pickup");
    const outbox0 = result.enqueueOutbox[0];
    if (outbox0?.mode === "FREE_FORM") {
      expect(outbox0.metaInteractive?.type).toBe("button");
      if (outbox0.metaInteractive?.type === "button") {
        expect(outbox0.metaInteractive.action.buttons.map((b) => b.reply.id)).toEqual([
          "day",
          "fullday",
        ]);
      }
    }
  });

  it("Scenario 3: carries slot context across turns when follow-up provides only dates", async () => {
    await seedCar({
      make: "Toyota",
      model: "Prado",
      color: "Black",
      vehicleType: "SUV",
      dayRate: 65000,
      registrationNumber: "WA-S3-001",
    });

    extractorService.extract
      .mockResolvedValueOnce({
        intent: "provide_info",
        draftPatch: {
          make: "Toyota",
          model: "Prado",
          color: "Black",
          vehicleType: "SUV",
          bookingType: "DAY",
          pickupTime: "9:00 AM",
          pickupLocation: "Wheatbaker hotel, Ikoyi",
          dropoffLocation: "Wheatbaker hotel, Ikoyi",
        },
        confidence: 0.95,
      })
      .mockResolvedValueOnce({
        intent: "provide_info",
        draftPatch: {
          pickupDate: FUTURE_PICKUP_DATE,
          dropoffDate: FUTURE_THREE_DAY_DROPOFF_DATE,
        },
        confidence: 0.95,
      });

    const firstTurn = await orchestratorService.decide({
      messageId: "msg_s3_first",
      conversationId: "conv_s3",
      body: "I need a black Toyota SUV",
      kind: WhatsAppMessageKind.TEXT,
      windowExpiresAt: FUTURE_WINDOW_EXPIRES_AT,
    });
    expect(firstTurn.enqueueOutbox[0]?.dedupeKey).toBe("booking-agent:msg_s3_first");

    const secondTurn = await orchestratorService.decide({
      messageId: "msg_s3_second",
      conversationId: "conv_s3",
      body: "from tomorrow for 3 days",
      kind: WhatsAppMessageKind.TEXT,
      windowExpiresAt: FUTURE_WINDOW_EXPIRES_AT,
    });

    expect(secondTurn.enqueueOutbox[0]?.dedupeKey).toBe("booking-agent:msg_s3_second:intro");
    const text = secondTurn.enqueueOutbox[0]?.textBody ?? "";
    expect(text).toContain("Here are your options");
    expect(
      secondTurn.enqueueOutbox.some((item) =>
        item.dedupeKey.startsWith("booking-agent:msg_s3_second:vehicle:"),
      ),
    ).toBe(true);
  });

  it("Scenario 4: reset command clears slot memory before follow-up", async () => {
    await seedCar({
      make: "Toyota",
      model: "Prado",
      color: "Black",
      vehicleType: "SUV",
      dayRate: 65000,
      registrationNumber: "WA-S4-001",
    });

    extractorService.extract
      .mockResolvedValueOnce({
        intent: "provide_info",
        draftPatch: {
          make: "Toyota",
          model: "Prado",
          color: "Black",
          vehicleType: "SUV",
          bookingType: "DAY",
          pickupTime: "9:00 AM",
          pickupLocation: "Wheatbaker hotel, Ikoyi",
          dropoffLocation: "Wheatbaker hotel, Ikoyi",
        },
        confidence: 0.95,
      })
      .mockResolvedValueOnce({
        intent: "provide_info",
        draftPatch: {
          pickupDate: FUTURE_PICKUP_DATE,
          dropoffDate: FUTURE_THREE_DAY_DROPOFF_DATE,
        },
        confidence: 0.95,
      })
      .mockResolvedValueOnce({
        intent: "provide_info",
        draftPatch: {
          pickupDate: FUTURE_PICKUP_DATE,
          dropoffDate: FUTURE_THREE_DAY_DROPOFF_DATE,
        },
        confidence: 0.95,
      });

    await orchestratorService.decide({
      messageId: "msg_s4_seed",
      conversationId: "conv_s4",
      body: `I need a black Toyota Prado from ${FUTURE_PICKUP_DATE}`,
      kind: WhatsAppMessageKind.TEXT,
      windowExpiresAt: FUTURE_WINDOW_EXPIRES_AT,
    });

    const beforeResetFollowup = await orchestratorService.decide({
      messageId: "msg_s4_before_reset",
      conversationId: "conv_s4",
      body: `until ${FUTURE_THREE_DAY_DROPOFF_DATE}`,
      kind: WhatsAppMessageKind.TEXT,
      windowExpiresAt: FUTURE_WINDOW_EXPIRES_AT,
    });
    expect(beforeResetFollowup.enqueueOutbox[0]?.dedupeKey).toBe(
      "booking-agent:msg_s4_before_reset:intro",
    );
    expect(beforeResetFollowup.enqueueOutbox[0]?.textBody ?? "").toContain("Here are your options");

    const reset = await orchestratorService.decide({
      messageId: "msg_s4",
      conversationId: "conv_s4",
      body: "start over",
      kind: WhatsAppMessageKind.TEXT,
      windowExpiresAt: FUTURE_WINDOW_EXPIRES_AT,
    });

    expect(reset.enqueueOutbox).toHaveLength(1);
    expect(reset.enqueueOutbox[0]?.dedupeKey).toBe("reset-ack:msg_s4");
    expect(reset.enqueueOutbox[0]?.textBody).toContain("reset");

    const afterResetFollowup = await orchestratorService.decide({
      messageId: "msg_s4_after_reset",
      conversationId: "conv_s4",
      body: `until ${FUTURE_THREE_DAY_DROPOFF_DATE}`,
      kind: WhatsAppMessageKind.TEXT,
      windowExpiresAt: FUTURE_WINDOW_EXPIRES_AT,
    });
    expect(afterResetFollowup.enqueueOutbox[0]?.dedupeKey).toBe("booking-agent:msg_s4_after_reset");
    const afterResetText = afterResetFollowup.enqueueOutbox[0]?.textBody ?? "";
    expect(afterResetText).toContain("booking type");
    expect(afterResetText).toContain("vehicle type");
    expect(
      afterResetFollowup.enqueueOutbox.some((item) =>
        item.dedupeKey.startsWith("booking-agent:msg_s4_after_reset:vehicle:"),
      ),
    ).toBe(false);
  });

  it("Scenario 5: enforces hard precondition when pickup time format is invalid", async () => {
    extractorService.extract.mockResolvedValue({
      intent: "provide_info",
      draftPatch: {
        make: "Toyota",
        model: "Prado",
        color: "Black",
        vehicleType: "SUV",
        bookingType: "DAY",
        pickupDate: FUTURE_PICKUP_DATE,
        dropoffDate: FUTURE_THREE_DAY_DROPOFF_DATE,
        pickupTime: "25:99",
        pickupLocation: "Wheatbaker hotel, Ikoyi",
        dropoffLocation: "Wheatbaker hotel, Ikoyi",
      },
      confidence: 0.95,
    });

    const result = await orchestratorService.decide({
      messageId: "msg_s5",
      conversationId: "conv_s5",
      body: `I need a black Prado from tomorrow to ${FUTURE_THREE_DAY_DROPOFF_DATE} at 25:99`,
      kind: WhatsAppMessageKind.TEXT,
      windowExpiresAt: FUTURE_WINDOW_EXPIRES_AT,
    });

    expect(result.enqueueOutbox).toHaveLength(1);
    expect(result.enqueueOutbox[0]?.dedupeKey).toBe("booking-agent:msg_s5");
    const text = result.enqueueOutbox[0]?.textBody ?? "";
    expect(text).toContain("Please share pickup time in this format");
  });

  it("Scenario 6: booking type confirmation does not loop after clarification prompt", async () => {
    await seedCar({
      make: "Toyota",
      model: "Prado",
      color: "White",
      vehicleType: "SUV",
      dayRate: 65000,
      registrationNumber: "WA-S6-001",
    });

    extractorService.extract
      .mockResolvedValueOnce({
        intent: "provide_info",
        draftPatch: {
          make: "Toyota",
          model: "Prado",
          vehicleType: "SUV",
          color: "White",
          pickupDate: FUTURE_LATER_PICKUP_DATE,
          dropoffDate: FUTURE_DROPOFF_DATE,
          pickupTime: "9 AM",
          pickupLocation: "Wheatbaker hotel, Ikoyi",
          dropoffLocation: "Wheatbaker hotel, Ikoyi",
        },
        confidence: 0.95,
      })
      .mockResolvedValueOnce({
        intent: "provide_info",
        draftPatch: {
          bookingType: "DAY",
        },
        confidence: 0.95,
      });

    const firstTurn = await orchestratorService.decide({
      messageId: "msg_s6_first",
      conversationId: "conv_s6",
      body: "I'd like to book a white Toyota SUV for 2 days from tomorrow starting at 9am, pick up and drop off at Wheatbaker hotel, Ikoyi",
      kind: WhatsAppMessageKind.TEXT,
      windowExpiresAt: FUTURE_LATER_WINDOW_EXPIRES_AT,
    });
    expect(firstTurn.enqueueOutbox[0]?.dedupeKey).toBe("booking-agent:msg_s6_first");
    expect(firstTurn.enqueueOutbox[0]?.textBody ?? "").toContain("booking type");

    const secondTurn = await orchestratorService.decide({
      messageId: "msg_s6_second",
      conversationId: "conv_s6",
      body: "DAY",
      kind: WhatsAppMessageKind.TEXT,
      windowExpiresAt: FUTURE_LATER_WINDOW_EXPIRES_AT,
    });

    const secondTurnText = secondTurn.enqueueOutbox[0]?.textBody ?? "";
    expect(secondTurn.enqueueOutbox[0]?.dedupeKey).toBe("booking-agent:msg_s6_second:intro");
    expect(secondTurnText).toContain("Here are your options");
    expect(
      secondTurn.enqueueOutbox.some((item) =>
        item.dedupeKey.startsWith("booking-agent:msg_s6_second:vehicle:"),
      ),
    ).toBe(true);
  });

  it("Scenario 7: explicit DAY booking type in first message goes straight to options", async () => {
    await seedCar({
      make: "Toyota",
      model: "Prado",
      color: "White",
      vehicleType: "SUV",
      dayRate: 65000,
      registrationNumber: "WA-S7-001",
    });

    extractorService.extract.mockResolvedValue({
      intent: "provide_info",
      draftPatch: {
        make: "Toyota",
        model: "Prado",
        vehicleType: "SUV",
        color: "White",
        pickupDate: FUTURE_LATER_PICKUP_DATE,
        dropoffDate: FUTURE_DROPOFF_DATE,
        bookingType: "DAY",
        pickupTime: "9 AM",
        pickupLocation: "Wheatbaker hotel, Ikoyi",
        dropoffLocation: "Wheatbaker hotel, Ikoyi",
      },
      confidence: 0.95,
    });

    const result = await orchestratorService.decide({
      messageId: "msg_s7",
      conversationId: "conv_s7",
      body: "I'd like to book a white Toyota SUV for 2 days from tomorrow starting at 9am, day booking type, pick up and drop off at Wheatbaker hotel, Ikoyi",
      kind: WhatsAppMessageKind.TEXT,
      windowExpiresAt: FUTURE_LATER_WINDOW_EXPIRES_AT,
    });

    const text = result.enqueueOutbox[0]?.textBody ?? "";
    expect(result.enqueueOutbox[0]?.dedupeKey).toBe("booking-agent:msg_s7:intro");
    expect(text).toContain("Here are your options");
    expect(
      result.enqueueOutbox.some((item) =>
        item.dedupeKey.startsWith("booking-agent:msg_s7:vehicle:"),
      ),
    ).toBe(true);
  });

  it("Scenario 8: resolves same-as-pickup and searches when only vehicle type is provided", async () => {
    await seedCar({
      make: "Toyota",
      model: "Prado",
      vehicleType: "SUV",
      dayRate: 65000,
      registrationNumber: "WA-S8-001",
    });

    extractorService.extract
      .mockResolvedValueOnce({
        intent: "provide_info",
        draftPatch: {
          bookingType: "DAY",
          pickupDate: FUTURE_PICKUP_DATE,
          dropoffDate: FUTURE_NEXT_DAY_DROPOFF_DATE,
          durationDays: 2,
        },
        confidence: 0.95,
      })
      .mockResolvedValueOnce({
        intent: "provide_info",
        draftPatch: {
          pickupTime: "09:00",
          pickupLocation: "Mason Apartments, Ikoyi",
          dropoffLocation: "Same as pickup location",
        },
        confidence: 0.95,
      })
      .mockResolvedValueOnce({
        intent: "provide_info",
        draftPatch: {
          vehicleType: "SUV",
        },
        confidence: 0.95,
      });

    await orchestratorService.decide({
      messageId: "msg_s8_dates",
      conversationId: "conv_s8",
      body: "Day booking from tomorrow for 2 days",
      kind: WhatsAppMessageKind.TEXT,
      windowExpiresAt: FUTURE_WINDOW_EXPIRES_AT,
    });

    const locationsTurn = await orchestratorService.decide({
      messageId: "msg_s8_locations",
      conversationId: "conv_s8",
      body: "9am\nMason Apartments, Ikoyi\nSame as pickup location",
      kind: WhatsAppMessageKind.TEXT,
      windowExpiresAt: FUTURE_WINDOW_EXPIRES_AT,
    });

    const locationsState = await app.get(BookingAgentStateService).loadState("conv_s8");
    expect(locationsState?.draft.dropoffLocation).toBe(locationsState?.draft.pickupLocation);
    expect(locationsTurn.enqueueOutbox[0]?.dedupeKey).toBe("booking-agent:msg_s8_locations");
    expect(
      locationsTurn.enqueueOutbox.some((item) =>
        item.dedupeKey.startsWith("booking-agent:msg_s8_locations:vehicle:"),
      ),
    ).toBe(false);

    const vehicleTypeTurn = await orchestratorService.decide({
      messageId: "msg_s8_vehicle_type",
      conversationId: "conv_s8",
      body: "SUV",
      kind: WhatsAppMessageKind.TEXT,
      windowExpiresAt: FUTURE_WINDOW_EXPIRES_AT,
    });

    expect(vehicleTypeTurn.enqueueOutbox[0]?.dedupeKey).toBe(
      "booking-agent:msg_s8_vehicle_type:intro",
    );
    expect(
      vehicleTypeTurn.enqueueOutbox.some((item) =>
        item.dedupeKey.startsWith("booking-agent:msg_s8_vehicle_type:vehicle:"),
      ),
    ).toBe(true);
  });

  it("preserves draft and options when extract fails on a later turn", async () => {
    await seedCar({
      make: "Toyota",
      model: "Prado",
      color: "White",
      vehicleType: "SUV",
      dayRate: 65000,
      registrationNumber: "WA-OUTAGE-001",
    });

    extractorService.extract
      .mockResolvedValueOnce({
        intent: "provide_info",
        draftPatch: {
          make: "Toyota",
          model: "Prado",
          vehicleType: "SUV",
          color: "White",
          pickupDate: FUTURE_LATER_PICKUP_DATE,
          dropoffDate: FUTURE_DROPOFF_DATE,
          bookingType: "DAY",
          pickupTime: "9 AM",
          pickupLocation: "Wheatbaker hotel, Ikoyi",
          dropoffLocation: "Wheatbaker hotel, Ikoyi",
        },
        confidence: 0.95,
      })
      .mockRejectedValueOnce(new Error("service unavailable"));

    const firstTurn = await orchestratorService.decide({
      messageId: "msg_outage_preserve_1",
      conversationId: "conv_outage_preserve",
      body: "Book a white Prado day trip from Wheatbaker hotel, Ikoyi",
      kind: WhatsAppMessageKind.TEXT,
      windowExpiresAt: FUTURE_LATER_WINDOW_EXPIRES_AT,
    });
    expect(firstTurn.enqueueOutbox[0]?.textBody ?? "").toContain("Here are your options");
    const llmCallsBeforeOutage = openaiService.chat.completions.create.mock.calls.length;

    const outageTurn = await orchestratorService.decide({
      messageId: "msg_outage_preserve_2",
      conversationId: "conv_outage_preserve",
      body: "the white one",
      kind: WhatsAppMessageKind.TEXT,
      windowExpiresAt: FUTURE_LATER_WINDOW_EXPIRES_AT,
    });

    const outageText = outageTurn.enqueueOutbox.map((item) => item.textBody ?? "").join("\n");
    expect(isBookingAgentServiceUnavailableMessage(outageText)).toBe(true);
    expect(outageText).not.toContain("Here are your options");
    expect(openaiService.chat.completions.create).toHaveBeenCalledTimes(llmCallsBeforeOutage);

    const persisted = await app.get(BookingAgentStateService).loadState("conv_outage_preserve");
    expect(persisted?.draft.pickupLocation).toBe("Wheatbaker hotel, Ikoyi");
    expect(persisted?.availableOptions.length).toBeGreaterThan(0);
  });

  it("keeps paymentLink across a follow-up turn", async () => {
    const stateService = app.get(BookingAgentStateService);
    const paymentLink = "https://pay.example.com/invoice/phase1";
    const conversationId = "conv_payment_link_persist";
    const seeded: BookingAgentState = {
      messages: [],
      conversationId,
      customerId: null,
      inboundMessage: "confirm",
      inboundMessageId: "msg_payment_seed",
      draft: { pickupLocation: "Ikoyi" },
      stage: "awaiting_payment",
      turnCount: 3,
      extraction: null,
      availableOptions: [],
      lastShownOptions: [],
      selectedOption: null,
      holdId: null,
      holdExpiresAt: null,
      bookingId: "booking_phase1",
      paymentLink,
      preferences: {},
      response: null,
      outboxItems: [],
      nextAction: null,
      error: null,
      statusMessage: null,
    };
    await stateService.saveState(conversationId, seeded);

    extractorService.extract.mockResolvedValue({
      intent: "ask_question",
      draftPatch: {},
      confidence: 0.8,
    });

    const followUp = await orchestratorService.decide({
      messageId: "msg_payment_followup",
      conversationId,
      body: "how do I pay?",
      kind: WhatsAppMessageKind.TEXT,
      windowExpiresAt: FUTURE_WINDOW_EXPIRES_AT,
    });

    const followUpText = followUp.enqueueOutbox.map((item) => item.textBody ?? "").join("\n");
    expect(followUpText).not.toMatch(/HOLD ACTIVE/i);
    expect(followUpText).not.toMatch(/reserved/i);

    const persisted = await stateService.loadState(conversationId);
    expect(persisted?.paymentLink).toBe(paymentLink);
    expect(persisted?.bookingId).toBe("booking_phase1");
  });

  it("Scenario 9: runs full interactive tap flow (Service list -> Vehicle list -> Carousel -> More Photos gallery -> Select) with real extractor and zero LLM calls on taps", async () => {
    const prado = await seedCar(
      {
        make: "Toyota",
        model: "Prado",
        year: 2024,
        color: "Black",
        vehicleType: "SUV",
        dayRate: 150000,
        registrationNumber: "WA-S9-001",
      },
      [
        "https://cdn.tripdly.test/prado-exterior.jpg",
        "https://cdn.tripdly.test/prado-interior.jpg",
        "https://cdn.tripdly.test/prado-rear.jpg",
      ],
    );
    const lexus = await seedCar(
      {
        make: "Lexus",
        model: "LX 570",
        year: 2024,
        color: "White",
        vehicleType: "SUV",
        dayRate: 220000,
        registrationNumber: "WA-S9-002",
      },
      ["https://cdn.tripdly.test/lx570-exterior.jpg"],
    );

    const conversationId = "conv_s9_interactive_e2e";

    // Turn 1: customer types partial trip info (missing bookingType & vehicleType).
    extractorService.extract.mockResolvedValueOnce({
      intent: "provide_info",
      draftPatch: {
        pickupDate: FUTURE_PICKUP_DATE,
        dropoffDate: FUTURE_PICKUP_DATE,
        pickupTime: "09:00",
        pickupLocation: "Eko Hotel, Victoria Island",
        dropoffLocation: "Lekki Phase 1",
      },
      confidence: 0.95,
    });

    const turn1 = await orchestratorService.decide({
      messageId: "msg_s9_1",
      conversationId,
      body: "I need a car tomorrow at 9am from Eko Hotel VI to Lekki Phase 1",
      kind: WhatsAppMessageKind.TEXT,
      windowExpiresAt: FUTURE_WINDOW_EXPIRES_AT,
    });
    expect(turn1.enqueueOutbox).toHaveLength(1);
    const outbox1 = turn1.enqueueOutbox[0];
    expect(outbox1?.mode).toBe("FREE_FORM");
    if (outbox1?.mode === "FREE_FORM") {
      expect(outbox1.metaInteractive?.type).toBe("button");
      if (outbox1.metaInteractive?.type === "button") {
        expect(outbox1.metaInteractive.action.buttons.map((b) => b.reply.id)).toEqual([
          "day",
          "fullday",
        ]);
      }
    }

    // All remaining turns use the REAL BookingAgentExtractorService with ZERO LLM calls.
    openaiService.chat.completions.create.mockClear();

    // Turn 2: tap "Day (12hrs)" button -> receives "Choose Vehicle" list.
    const turn2 = await orchestratorService.decide({
      messageId: "msg_s9_2",
      conversationId,
      body: "Day (12hrs)",
      kind: WhatsAppMessageKind.TEXT,
      interactive: { type: "button", buttonId: "day", title: "Day (12hrs)" },
      windowExpiresAt: FUTURE_WINDOW_EXPIRES_AT,
    });
    const outbox2 = turn2.enqueueOutbox[0];
    expect(outbox2?.mode).toBe("FREE_FORM");
    if (outbox2?.mode === "FREE_FORM") {
      expect(outbox2.metaInteractive?.type).toBe("list");
      if (outbox2.metaInteractive?.type === "list") {
        expect(outbox2.metaInteractive.action.button).toBe("Choose Vehicle");
        expect(outbox2.metaInteractive.action.sections[0]?.rows.map((r) => r.id)).toEqual([
          "vehicle_suv",
          "vehicle_sedan",
          "vehicle_crossover",
          "vehicle_van",
          "vehicle_any",
        ]);
      }
    }

    // Turn 3: tap "SUV" from Vehicle list -> real Postgres search -> 1 swipeable 2-card carousel.
    const turn3 = await orchestratorService.decide({
      messageId: "msg_s9_3",
      conversationId,
      body: "SUV",
      kind: WhatsAppMessageKind.TEXT,
      interactive: { type: "list_reply", listRowId: "vehicle_suv", title: "SUV" },
      windowExpiresAt: FUTURE_WINDOW_EXPIRES_AT,
    });
    expect(turn3.enqueueOutbox).toHaveLength(1);
    const outbox3 = turn3.enqueueOutbox[0];
    expect(outbox3?.dedupeKey).toBe("booking-agent:msg_s9_3:carousel");
    if (outbox3?.mode === "FREE_FORM" && outbox3.metaInteractive?.type === "carousel") {
      const cards = outbox3.metaInteractive.action.cards;
      expect(cards).toHaveLength(2);
      const bodies = cards.map((c) => c.body.text);
      expect(bodies.some((b) => b.includes("*Toyota Prado 2024*"))).toBe(true);
      expect(bodies.some((b) => b.includes("*Lexus LX 570 2024*"))).toBe(true);
      expect(bodies.every((b) => !b.includes("Option "))).toBe(true);
      expect(cards.every((c) => c.action.buttons.length === 2)).toBe(true);
    } else {
      throw new Error("Expected carousel payload on turn 3");
    }

    // Turn 4: tap "More Photos" on the 3-photo Prado -> 3-card swipeable gallery carousel.
    const turn4 = await orchestratorService.decide({
      messageId: "msg_s9_4",
      conversationId,
      body: "More Photos",
      kind: WhatsAppMessageKind.TEXT,
      interactive: { type: "button", buttonId: `photos:${prado.id}`, title: "More Photos" },
      windowExpiresAt: FUTURE_WINDOW_EXPIRES_AT,
    });
    expect(turn4.resultingStage).toBe("presenting_options");
    expect(turn4.enqueueOutbox).toHaveLength(1);
    const outbox4 = turn4.enqueueOutbox[0];
    expect(outbox4?.dedupeKey).toBe("booking-agent:msg_s9_4:gallery");
    if (outbox4?.mode === "FREE_FORM" && outbox4.metaInteractive?.type === "carousel") {
      expect(outbox4.metaInteractive.action.cards).toHaveLength(3);
      expect(
        outbox4.metaInteractive.action.cards.map((c) => c.action.buttons[0]?.quick_reply.id),
      ).toEqual([
        `select_vehicle:${prado.id}#0`,
        `select_vehicle:${prado.id}#1`,
        `select_vehicle:${prado.id}#2`,
      ]);
    } else {
      throw new Error("Expected 3-photo gallery carousel on turn 4");
    }

    // Turn 5: tap "More Photos" on the 1-photo Lexus -> graceful single-photo fallback buttons.
    const turn5 = await orchestratorService.decide({
      messageId: "msg_s9_5",
      conversationId,
      body: "More Photos",
      kind: WhatsAppMessageKind.TEXT,
      interactive: { type: "button", buttonId: `photos:${lexus.id}`, title: "More Photos" },
      windowExpiresAt: FUTURE_WINDOW_EXPIRES_AT,
    });
    expect(turn5.resultingStage).toBe("presenting_options");
    const outbox5 = turn5.enqueueOutbox[0];
    expect(outbox5?.textBody).toContain("only photo currently available");
    if (outbox5?.mode === "FREE_FORM" && outbox5.metaInteractive?.type === "button") {
      expect(outbox5.metaInteractive.action.buttons.map((b) => b.reply.id)).toEqual([
        `select_vehicle:${lexus.id}`,
        "show_others",
      ]);
    } else {
      throw new Error("Expected fallback button payload for single-photo car");
    }

    // Turn 6: tap "✓ Select" from Prado photo #2 (#1) -> selects Prado and prepares quote.
    const turn6 = await orchestratorService.decide({
      messageId: "msg_s9_6",
      conversationId,
      body: "✓ Select",
      kind: WhatsAppMessageKind.TEXT,
      interactive: { type: "button", buttonId: `select_vehicle:${prado.id}#1`, title: "✓ Select" },
      windowExpiresAt: FUTURE_WINDOW_EXPIRES_AT,
    });
    expect(turn6.resultingStage).not.toBe("presenting_options");
    const persisted = await app.get(BookingAgentStateService).loadState(conversationId);
    expect(persisted?.selectedOption?.id).toBe(prado.id);
    expect(openaiService.chat.completions.create).not.toHaveBeenCalled();
  });

  it("Scenario 10: strict filter shows Show Alternatives / Change Search buttons and tapping Show Alternatives returns carousel", async () => {
    await seedCar({
      make: "Toyota",
      model: "Prado",
      year: 2024,
      color: "White",
      vehicleType: "SUV",
      dayRate: 150000,
      registrationNumber: "WA-S10-001",
    });
    await seedCar({
      make: "Lexus",
      model: "LX 570",
      year: 2024,
      color: "Black",
      vehicleType: "SUV",
      dayRate: 220000,
      registrationNumber: "WA-S10-002",
    });

    const conversationId = "conv_s10_strict_alternatives";
    extractorService.extract.mockResolvedValueOnce({
      intent: "provide_info",
      draftPatch: {
        bookingType: "DAY",
        vehicleType: "SUV",
        color: "Pink",
        pickupDate: FUTURE_PICKUP_DATE,
        dropoffDate: FUTURE_PICKUP_DATE,
        pickupTime: "09:00",
        pickupLocation: "Eko Hotel, Victoria Island",
        dropoffLocation: "Lekki Phase 1",
      },
      confidence: 0.95,
    });

    const strictTurn = await orchestratorService.decide({
      messageId: "msg_s10_1",
      conversationId,
      body: "I need a pink SUV day booking tomorrow 9am from Eko Hotel VI to Lekki",
      kind: WhatsAppMessageKind.TEXT,
      windowExpiresAt: FUTURE_WINDOW_EXPIRES_AT,
    });
    const strictOutbox = strictTurn.enqueueOutbox[0];
    expect(strictOutbox?.mode).toBe("FREE_FORM");
    if (strictOutbox?.mode === "FREE_FORM" && strictOutbox.metaInteractive?.type === "button") {
      expect(strictOutbox.metaInteractive.action.buttons.map((b) => b.reply.id)).toEqual([
        "show_alternatives",
        "change_search",
      ]);
    } else {
      throw new Error("Expected Show Alternatives / Change Search buttons");
    }

    openaiService.chat.completions.create.mockClear();

    const altTurn = await orchestratorService.decide({
      messageId: "msg_s10_2",
      conversationId,
      body: "Show Alternatives",
      kind: WhatsAppMessageKind.TEXT,
      interactive: {
        type: "button",
        buttonId: "show_alternatives",
        title: "Show Alternatives",
      },
      windowExpiresAt: FUTURE_WINDOW_EXPIRES_AT,
    });
    expect(altTurn.resultingStage).toBe("presenting_options");
    expect(altTurn.enqueueOutbox).toHaveLength(1);
    const altOutbox = altTurn.enqueueOutbox[0];
    if (altOutbox?.mode === "FREE_FORM" && altOutbox.metaInteractive?.type === "carousel") {
      expect(altOutbox.metaInteractive.action.cards).toHaveLength(2);
    } else {
      throw new Error("Expected alternatives carousel after tapping Show Alternatives");
    }
    const persisted = await app.get(BookingAgentStateService).loadState(conversationId);
    expect(persisted?.awaitingAlternativesConfirmation).toBe(false);
    expect(openaiService.chat.completions.create).not.toHaveBeenCalled();
  });

  it("Scenario 11: one-shot 2-day 9am street SUV request offers only Day/Full Day buttons and searches immediately on tap", async () => {
    await seedCar(
      {
        make: "Toyota",
        model: "Prado",
        year: 2024,
        color: "Black",
        vehicleType: "SUV",
        dayRate: 150000,
        registrationNumber: "WA-S11-001",
      },
      ["https://cdn.tripdly.test/s11-prado.jpg"],
    );
    await seedCar(
      {
        make: "Lexus",
        model: "LX 570",
        year: 2024,
        color: "White",
        vehicleType: "SUV",
        dayRate: 220000,
        registrationNumber: "WA-S11-002",
      },
      ["https://cdn.tripdly.test/s11-lx570.jpg"],
    );

    const conversationId = "conv_s11_oneshot_suv_service_filter";
    extractorService.extract.mockResolvedValueOnce({
      intent: "new_booking",
      draftPatch: {
        vehicleType: "SUV",
        pickupDate: FUTURE_PICKUP_DATE,
        pickupTime: "09:00",
        durationDays: 2,
        pickupLocation: "6 Gerrard Road, Ikoyi",
      },
      confidence: 0.95,
    });

    // Turn 1: one-shot message with street pickup, 9am, 2 days, "same place" drop-off, no bookingType.
    const turn1 = await orchestratorService.decide({
      messageId: "msg_s11_1",
      conversationId,
      body: "I'd like to book an SUV for tomorrow from 9am for 2 days. Pick me up at 6 Gerrard Road, Ikoyi, and drop me off at the same place",
      kind: WhatsAppMessageKind.TEXT,
      windowExpiresAt: FUTURE_WINDOW_EXPIRES_AT,
    });
    expect(turn1.resultingStage).toBe("collecting");
    const outbox1 = turn1.enqueueOutbox[0];
    expect(outbox1?.textBody).toContain("Day or Full Day");
    expect(outbox1?.textBody).not.toContain("Airport Pickup");
    expect(outbox1?.textBody).not.toContain("Night");
    if (outbox1?.mode === "FREE_FORM" && outbox1.metaInteractive?.type === "button") {
      expect(outbox1.metaInteractive.action.buttons.map((b) => b.reply.id)).toEqual([
        "day",
        "fullday",
      ]);
    } else {
      throw new Error("Expected Day / Full Day quick-reply buttons on turn 1");
    }

    openaiService.chat.completions.create.mockClear();

    // Turn 2: tap "Day (12hrs)" -> zero LLM calls -> derives 2-day DAY dropoffDate + same-place dropoff -> SUV carousel.
    const turn2 = await orchestratorService.decide({
      messageId: "msg_s11_2",
      conversationId,
      body: "Day (12hrs)",
      kind: WhatsAppMessageKind.TEXT,
      interactive: { type: "button", buttonId: "day", title: "Day (12hrs)" },
      windowExpiresAt: FUTURE_WINDOW_EXPIRES_AT,
    });
    expect(turn2.resultingStage).toBe("presenting_options");
    const outbox2 = turn2.enqueueOutbox[0];
    expect(outbox2?.dedupeKey).toBe("booking-agent:msg_s11_2:carousel");
    if (outbox2?.mode === "FREE_FORM" && outbox2.metaInteractive?.type === "carousel") {
      expect(outbox2.metaInteractive.action.cards).toHaveLength(2);
    } else {
      throw new Error("Expected SUV carousel immediately after tapping Day (12hrs)");
    }

    const persisted = await app.get(BookingAgentStateService).loadState(conversationId);
    expect(persisted?.draft.bookingType).toBe("DAY");
    expect(persisted?.draft.dropoffDate).toBe(FUTURE_NEXT_DAY_DROPOFF_DATE);
    expect(persisted?.draft.dropoffLocation).toBe(persisted?.draft.pickupLocation);
    expect(openaiService.chat.completions.create).not.toHaveBeenCalled();
  });

  it("handles media fallback and real-Redis booking reverse index, partial hydration, and corrupt-state errors", async () => {
    const conversationId = `conv_media_state_${Date.now()}`;
    const stateService = app.get(BookingAgentStateService);
    const redis = app.get<BookingAgentRedisClient>(BOOKING_AGENT_REDIS_CLIENT);

    // Media fallback bypasses extractor/LLM for untranscribed audio/image/document.
    const mediaResult = await orchestratorService.decide({
      messageId: "msg_media_1",
      conversationId,
      body: "",
      kind: WhatsAppMessageKind.AUDIO,
      windowExpiresAt: FUTURE_WINDOW_EXPIRES_AT,
    });
    expect(mediaResult.enqueueOutbox[0]?.dedupeKey).toBe("media-fallback:msg_media_1");
    expect(extractorService.extract).not.toHaveBeenCalled();

    // Real Redis saveState + reverse booking index + clearStateForBooking (matching vs newer draft).
    const baseState = stateService.createInitialState(conversationId, "msg_1", "book", null);
    await stateService.saveState(conversationId, {
      ...baseState,
      stage: "awaiting_payment",
      bookingId: "booking_old",
      holdId: "booking_old",
      paymentLink: "https://checkout.flutterwave.com/v3/hosted/pay/old",
    });
    expect(await stateService.findConversationIdByBookingId("booking_old")).toBe(conversationId);

    // Overwrite with a newer draft (bookingId = null): clearing booking_old keeps the newer draft.
    const newerMerged = stateService.mergeWithExisting(
      { stage: "collecting", draft: { pickupLocation: "Ikoyi" }, turnCount: 1 },
      conversationId,
      "msg_2",
      "new trip",
      null,
    );
    await stateService.saveState(conversationId, newerMerged);
    expect(await stateService.clearStateForBooking(conversationId, "booking_old")).toBe(false);
    expect(await stateService.findConversationIdByBookingId("booking_old")).toBeNull();
    expect((await stateService.loadState(conversationId))?.draft.pickupLocation).toBe("Ikoyi");

    // Matching bookingId deletes both conversation state and reverse index.
    await stateService.saveState(conversationId, {
      ...baseState,
      stage: "awaiting_payment",
      bookingId: "booking_match",
      holdId: "booking_match",
    });
    expect(await stateService.clearStateForBooking(conversationId, "booking_match")).toBe(true);
    expect(await stateService.loadState(conversationId)).toBeNull();
    expect(await stateService.findConversationIdByBookingId("booking_match")).toBeNull();

    // Partial locationValidation hydration + corrupt JSON error on real Redis.
    const stateKey = buildBookingAgentStateKey(conversationId);
    await redis.setex(
      stateKey,
      60,
      JSON.stringify({
        stage: "collecting",
        draft: { pickupLocation: "Ikoyi" },
        locationValidation: { pickup: { status: "valid", rawInput: "Ikoyi" } },
      }),
    );
    const hydrated = await stateService.loadState(conversationId);
    expect(hydrated?.locationValidation?.pickup.status).toBe("valid");
    expect(hydrated?.locationValidation?.dropoff.status).toBe("unvalidated");

    await redis.setex(stateKey, 60, "{corrupt json");
    await expect(stateService.loadState(conversationId)).rejects.toBeInstanceOf(
      BookingAgentStateLoadFailedException,
    );
    await stateService.clearState(conversationId);
  });
});
