import { Test, TestingModule } from "@nestjs/testing";
import { WhatsAppDeliveryMode, WhatsAppMessageKind } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockPinoLoggerToken } from "@/testing/nest-pino-logger.mock";
import { BookingAgentOrchestratorService } from "./booking-agent-orchestrator.service";
import { BookingAgentWindowPolicyService } from "./booking-agent-window-policy.service";
import { BookingAgentStateService } from "./conversation/booking-agent-state.service";
import { BookingAgentTurnService } from "./conversation/booking-agent-turn.service";

describe("BookingAgentOrchestratorService", () => {
  let moduleRef: TestingModule;
  let service: BookingAgentOrchestratorService;
  let windowPolicyService: { resolveOutboundMode: ReturnType<typeof vi.fn> };
  let bookingAgentService: { invoke: ReturnType<typeof vi.fn> };
  let bookingAgentStateService: { clearState: ReturnType<typeof vi.fn> };

  const buildContext = (
    overrides?: Partial<Parameters<BookingAgentOrchestratorService["decide"]>[0]>,
  ) => ({
    messageId: "msg_1",
    conversationId: "conv_1",
    body: "Need an SUV tomorrow",
    kind: WhatsAppMessageKind.TEXT,
    windowExpiresAt: new Date("2026-02-26T12:00:00Z"),
    ...overrides,
  });

  beforeEach(async () => {
    windowPolicyService = {
      resolveOutboundMode: vi.fn().mockReturnValue(WhatsAppDeliveryMode.FREE_FORM),
    };
    bookingAgentService = {
      invoke: vi.fn(),
    };
    bookingAgentStateService = {
      clearState: vi.fn().mockResolvedValue(undefined),
    };

    moduleRef = await Test.createTestingModule({
      providers: [
        BookingAgentOrchestratorService,
        {
          provide: BookingAgentWindowPolicyService,
          useValue: windowPolicyService,
        },
        {
          provide: BookingAgentTurnService,
          useValue: bookingAgentService,
        },
        {
          provide: BookingAgentStateService,
          useValue: bookingAgentStateService,
        },
      ],
    })
      .useMocker(mockPinoLoggerToken)
      .compile();

    service = moduleRef.get(BookingAgentOrchestratorService);
  });

  it("routes explicit AGENT request to handoff", async () => {
    const result = await service.decide(buildContext({ body: "agent" }));

    expect(result.markAsHandoff).toEqual({ reason: "USER_REQUESTED_AGENT" });
    expect(result.enqueueOutbox).toHaveLength(1);
    expect(result.enqueueOutbox[0]?.textBody).toContain("support@tripdly.com");
    expect(result.enqueueOutbox[0]?.textBody).toContain("RESET");
    expect(bookingAgentService.invoke).not.toHaveBeenCalled();
  });

  it("returns media fallback for inbound audio/image/doc messages", async () => {
    const result = await service.decide(buildContext({ kind: WhatsAppMessageKind.AUDIO }));
    expect(result.enqueueOutbox[0]?.dedupeKey).toBe("media-fallback:msg_1");
    expect(bookingAgentService.invoke).not.toHaveBeenCalled();
  });

  it("clears booking-agent state when user requests reset", async () => {
    const result = await service.decide(buildContext({ body: "start over" }));

    expect(bookingAgentStateService.clearState).toHaveBeenCalledWith("conv_1");
    expect(result.enqueueOutbox[0]?.dedupeKey).toBe("reset-ack:msg_1");
    expect(bookingAgentService.invoke).not.toHaveBeenCalled();
  });

  it("marks conversation as handoff when BookingAgent returns handoff outbox", async () => {
    bookingAgentService.invoke.mockResolvedValue({
      outboxItems: [
        {
          conversationId: "conv_1",
          dedupeKey: "booking-agent:handoff:msg_1",
          mode: WhatsAppDeliveryMode.FREE_FORM,
          textBody:
            "A Tripdly agent will join this chat shortly. Please share your booking reference if available.",
        },
      ],
      response: {
        text: "A Tripdly agent will join this chat shortly. Please share your booking reference if available.",
      },
      stage: "cancelled",
      draft: {},
      error: null,
    });

    const result = await service.decide(buildContext({ body: "talk to agent" }));

    expect(result.enqueueOutbox).toHaveLength(1);
    expect(result.enqueueOutbox[0]?.dedupeKey).toBe("booking-agent:handoff:msg_1");
    expect(result.markAsHandoff).toEqual({ reason: "USER_REQUESTED_AGENT" });
  });

  it("returns fallback message when booking-agent turn fails", async () => {
    bookingAgentService.invoke.mockRejectedValue(new Error("Graph failed"));

    const result = await service.decide(buildContext({ body: "Need an SUV" }));

    expect(result.enqueueOutbox).toHaveLength(1);
    expect(result.enqueueOutbox[0]?.dedupeKey).toBe("booking-agent-error:msg_1");
    expect(result.enqueueOutbox[0]?.textBody).toContain("I'm having trouble processing");
  });

  it("keeps TEMPLATE mode when a Meta template name is provided", async () => {
    bookingAgentService.invoke.mockResolvedValue({
      outboxItems: [
        {
          conversationId: "conv_1",
          dedupeKey: "booking-agent:msg_1:template",
          mode: WhatsAppDeliveryMode.FREE_FORM,
          templateName: "booking_confirmation",
          templateVariables: { "1": "Toyota Prado" },
        },
      ],
      response: { text: "Here are your options" },
      stage: "presenting_options",
      draft: {},
      error: null,
    });

    const result = await service.decide(buildContext());

    expect(result.enqueueOutbox[0]?.mode).toBe(WhatsAppDeliveryMode.TEMPLATE);
    expect(result.enqueueOutbox[0]?.templateName).toBe("booking_confirmation");
    expect(windowPolicyService.resolveOutboundMode).not.toHaveBeenCalled();
  });

  it("preserves metaInteractive buttons and vehicle cards for outbound Meta delivery", async () => {
    const vehicleMetaInteractive = {
      type: "button" as const,
      header: {
        type: "image" as const,
        image: { link: "https://cdn.tripdly.com/airport-suv.jpg" },
      },
      body: { text: "Option 1: Toyota Prado · ₦150,000" },
      action: {
        buttons: [{ type: "reply" as const, reply: { id: "airport_suv", title: "Select" } }],
      },
    };
    bookingAgentService.invoke.mockResolvedValue({
      outboxItems: [
        {
          conversationId: "conv_1",
          dedupeKey: "booking-agent:msg_1:intro",
          mode: WhatsAppDeliveryMode.FREE_FORM,
          textBody: "Here are your options! Tap Select on the one you'd like to book.",
        },
        {
          conversationId: "conv_1",
          dedupeKey: "booking-agent:msg_1:vehicle:0",
          mode: WhatsAppDeliveryMode.FREE_FORM,
          textBody: "Option 1: Toyota Prado · ₦150,000",
          metaInteractive: vehicleMetaInteractive,
        },
      ],
      response: { text: "Here are your options" },
      stage: "presenting_options",
      draft: { bookingType: "AIRPORT_PICKUP", vehicleType: "SUV" },
      error: null,
    });

    const result = await service.decide(buildContext({ body: "SUV" }));

    expect(result.enqueueOutbox).toHaveLength(2);
    expect(result.enqueueOutbox[0]).toEqual(
      expect.objectContaining({
        dedupeKey: "booking-agent:msg_1:intro",
        mode: WhatsAppDeliveryMode.FREE_FORM,
      }),
    );
    expect(result.enqueueOutbox[1]).toEqual(
      expect.objectContaining({
        dedupeKey: "booking-agent:msg_1:vehicle:0",
        mode: WhatsAppDeliveryMode.FREE_FORM,
        metaInteractive: vehicleMetaInteractive,
      }),
    );
  });

  it("falls back to FREE_FORM without templateName when window is closed and no templateName is set", async () => {
    windowPolicyService.resolveOutboundMode.mockReturnValue(WhatsAppDeliveryMode.TEMPLATE);
    bookingAgentService.invoke.mockResolvedValue({
      outboxItems: [
        {
          conversationId: "conv_1",
          dedupeKey: "booking-agent:msg_1",
          mode: WhatsAppDeliveryMode.FREE_FORM,
          textBody: "Welcome back",
        },
      ],
      response: { text: "Welcome back" },
      stage: "collecting",
      draft: {},
      error: null,
    });

    const result = await service.decide(buildContext({ windowExpiresAt: null }));

    expect(windowPolicyService.resolveOutboundMode).toHaveBeenCalledWith(null);
    expect(result.enqueueOutbox).toEqual([
      expect.objectContaining({
        dedupeKey: "booking-agent:msg_1",
        mode: WhatsAppDeliveryMode.FREE_FORM,
        templateName: undefined,
      }),
    ]);
  });
});
